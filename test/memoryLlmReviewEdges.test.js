import './support/bymOfflinePreload.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'

const { default: config } = await import('../config/config.js')
const { redisClient } = await import('../src/core/cache/RedisClient.js')
const { channelManager } = await import('../src/services/llm/ChannelManager.js')
const { LlmService } = await import('../src/services/llm/LlmService.js')
const { callMemoryLLM, sendMemoryLlm } = await import('../src/services/memory/llmHelper.js')
const { statsService } = await import('../src/services/stats/StatsService.js')
const { memoryLlmScheduler } = await import('../src/services/memory/MemoryLlmScheduler.js')

// Independent first-review SDK-fetch regression fixtures.
const scope = { caller: 'review', model: 'review-main' }
const memoryPrompt = 'synthetic-review-prompt'
const message = { role: 'user', content: [{ type: 'text', text: memoryPrompt }] }
const key = 'synthetic-review-key-one'
const mk = (extra = {}) => ({
    id: 'main',
    name: 'review',
    adapterType: 'openai',
    models: ['review-main'],
    baseUrl: 'https://review.invalid/v1',
    apiKey: key,
    enabled: true,
    priority: 1,
    ...extra
})
const chat = (model = 'review-main', usage = { prompt_tokens: 2, completion_tokens: 3 }) =>
    Response.json({ model, usage, choices: [{ message: { role: 'assistant', content: 'offline' } }] })
const response = (overrides = {}, headers) =>
    Response.json(
        {
            id: 'review',
            model: 'review-main',
            status: 'completed',
            object: 'response',
            output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'offline' }] }],
            usage: { input_tokens: 2, output_tokens: 3 },
            ...overrides
        },
        { headers }
    )
const google = () =>
    Response.json({ candidates: [{ content: { role: 'model', parts: [{ text: 'offline' }] }, finishReason: 'STOP' }] })

function setup(t, channels, responder = chat, options = {}) {
    const sent = [],
        rows = [],
        pending = new Set()
    const record = statsService.recordApiCall.bind(statsService)
    t.mock.method(statsService, 'recordApiCall', options => {
        const work = record(options).finally(() => pending.delete(work))
        pending.add(work)
        return work
    })
    t.after(async () => {
        while (pending.size) {
            await Promise.allSettled(pending)
            await new Promise(resolve => setImmediate(resolve))
        }
    })
    const originalGet = config.get.bind(config)
    const values = {
        'memory.model': scope.model,
        'memory.summaryFallbackModel': 'review-backup',
        'memory.maxOutputTokens': 500,
        'llm.fallback': { maxRetries: 1, retryDelay: 1, retryJitter: 0, emptyRetries: 0, backoff: 'fixed' },
        ...options
    }
    t.mock.method(config, 'get', name => (Object.hasOwn(values, name) ? values[name] : originalGet(name)))
    t.mock.property(channelManager, 'channels', new Map(channels.map(c => [c.id, c])))
    t.mock.method(channelManager, 'init', async () => {})
    t.mock.method(channelManager, 'reportError', async () => {})
    t.mock.method(channelManager, 'reportSuccess', () => {})
    t.mock.property(statsService, 'loaded', true)
    t.mock.method(statsService, 'markDirty', () => {})
    t.mock.property(redisClient, 'isConnected', true)
    t.mock.method(redisClient, 'lpush', async (k, v) => {
        assert.equal(k, 'chaite:usage_list')
        rows.push(JSON.parse(v))
        return rows.length
    })
    for (const m of ['ltrim', 'hincrby', 'hset', 'expire']) t.mock.method(redisClient, m, async () => 1)
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.equal(new URL(url).hostname, 'review.invalid')
        sent.push({
            url: String(url),
            headers: Object.fromEntries(new Headers(init.headers)),
            body: JSON.parse(init.body),
            signal: init.signal
        })
        return responder(sent.at(-1), sent.length)
    })
    return {
        sent,
        rows,
        async waitForRows(count) {
            const deadline = performance.now() + 2000
            while (rows.length < count && performance.now() < deadline) await sleep(1)
            assert.equal(rows.length, count)
        }
    }
}

async function client() {
    return LlmService.getChatClient({ model: scope.model, preferRankedChannel: true })
}

test('Gemini audited transport preserves SDK request headers and custom auth', async t => {
    const f = setup(
        t,
        [
            mk({
                adapterType: 'gemini',
                baseUrl: 'https://review.invalid/provider',
                endpoints: { chat: '/custom' },
                customHeaders: {
                    Authorization: 'Bearer synthetic-gateway-auth',
                    'X-Tenant': 'review',
                    'x-goog-api-client': 'ignored-custom-client'
                },
                headersTemplate: '{"X-Template":"ignored-by-native-gemini"}'
            })
        ],
        google
    )
    const c = await client()
    c.historyManager = { getHistory: async () => [], saveHistory: async () => {}, deleteConversation: async () => {} }
    await c.sendMessage(message, {
        model: scope.model,
        maxToken: 500,
        temperature: 0.3,
        disableHistoryRead: true,
        disableHistorySave: true
    })
    await callMemoryLLM(c, memoryPrompt, scope)
    const [native, audited] = f.sent
    assert.equal(audited.url, native.url)
    assert.deepEqual(audited.body, native.body)
    assert.equal(audited.headers.authorization, native.headers.authorization)
    assert.equal(audited.headers['x-goog-api-key'], native.headers['x-goog-api-key'])
    assert.equal(audited.headers['x-tenant'], native.headers['x-tenant'])
    assert.deepEqual(audited.headers, native.headers)
    assert.match(audited.headers['x-goog-api-client'], /^genai-js\/\d+\.\d+\.\d+$/)
    assert.equal(audited.headers['x-template'], undefined)
    await f.waitForRows(1)
    assert.equal(f.rows[0].keyIndex, null)
})

test('memory Responses protects its own input against old state, template and prompt routing', async t => {
    const templateInput = [{ role: 'user', content: 'synthetic-other-dialogue' }]
    const f = setup(
        t,
        [
            mk({
                apiInterface: 'responses',
                openaiResponses: {
                    previous_response_id: 'resp_synthetic_other_turn',
                    store: true,
                    background: true,
                    conversation: 'previous-chat',
                    tool_choice: 'auto'
                },
                systemPromptConfig: { target: 'top_level_text', fieldName: 'input' },
                requestBodyTemplate: JSON.stringify({ input: templateInput, temperature: 0.45, max_output_tokens: 777 })
            })
        ],
        () => response()
    )
    const c = await client()
    c.historyManager = { getHistory: async () => [], saveHistory: async () => {}, deleteConversation: async () => {} }
    await c.sendMessage(message, {
        model: scope.model,
        systemOverride: 'ordinary-system',
        disableHistoryRead: true,
        disableHistorySave: true
    })
    const result = await sendMemoryLlm(c, message, { model: scope.model, systemOverride: 'memory-system' }, scope)
    assert.equal(result.response.contents[0].text, 'offline')
    const [{ body: normal }, { body }] = f.sent
    assert.equal(normal.previous_response_id, 'resp_synthetic_other_turn')
    assert.deepEqual(
        [normal.conversation, normal.store, normal.background, normal.input],
        ['previous-chat', true, true, templateInput]
    )
    for (const field of ['previous_response_id', 'conversation', 'tools', 'tool_choice', 'messages'])
        assert.equal(body[field], undefined, field)
    assert.deepEqual(
        body.input.map(({ role, content }) => [role, content[0].text]),
        [
            ['system', 'memory-system'],
            ['user', memoryPrompt]
        ]
    )
    assert.deepEqual(
        [body.background, body.store, body.stream, body.temperature, body.max_output_tokens],
        [false, false, false, 0.45, 500]
    )
    await f.waitForRows(1)
})

test('memory Chat templates cannot override current-only messages or restore legacy or modern tools', async t => {
    const template = {
        messages: [
            { role: 'user', content: 'synthetic-other-dialogue' },
            { role: 'assistant', content: 'synthetic-old-reply' }
        ],
        input: 'old-input',
        functions: [{ name: 'legacy_func', parameters: { type: 'object' } }],
        function_call: 'auto',
        tools: [{ type: 'function', function: { name: 'tool' } }],
        tool_choice: 'auto',
        temperature: 0.4,
        max_completion_tokens: 877
    }
    const f = setup(t, [mk({ requestBodyTemplate: JSON.stringify(template) })], () => chat())
    const c = await client()
    c.historyManager = { getHistory: async () => [], saveHistory: async () => {}, deleteConversation: async () => {} }
    await c.sendMessage(message, { model: scope.model, disableHistoryRead: true, disableHistorySave: true })
    await sendMemoryLlm(
        c,
        message,
        {
            model: scope.model,
            systemOverride: 'memory-system',
            systemPromptConfig: { target: 'top_level_object', fieldName: 'messages' },
            transientContextMessages: [{ role: 'assistant', content: [{ type: 'text', text: 'not-this-turn' }] }]
        },
        scope
    )
    const [{ body: normal }, { body }] = f.sent
    for (const field of ['messages', 'input', 'functions', 'function_call', 'tools', 'tool_choice']) {
        assert.deepEqual(normal[field], template[field], field)
        if (field !== 'messages') assert.equal(body[field], undefined, field)
    }
    assert.deepEqual(body.messages, [
        { role: 'system', content: 'memory-system' },
        { role: 'user', content: memoryPrompt }
    ])
    assert.deepEqual(
        [body.stream, body.temperature, body.max_completion_tokens, body.max_tokens],
        [false, 0.4, 500, undefined]
    )
    await f.waitForRows(1)
})

test('unroutable primary reaches apiKeys-only backup without consuming a Key for bootstrap', async t => {
    const keys = [{ key: 'synthetic-backup-key-one' }, { key: 'synthetic-backup-key-two' }]
    const f = setup(
        t,
        [mk({ status: 'disabled' }), mk({ id: 'backup', models: ['review-backup'], apiKey: '', apiKeys: keys })],
        () => chat('review-backup')
    )
    const c = await client()
    assert.equal(f.sent.length, 0)
    assert.deepEqual(
        keys.map(k => k.usageCount),
        [undefined, undefined]
    )
    assert.equal(await callMemoryLLM(c, memoryPrompt, scope), 'offline')
    assert.deepEqual(
        f.sent.map(({ body, headers }) => [body.model, headers.authorization]),
        [['review-backup', `Bearer ${keys[0].key}`]]
    )
    assert.deepEqual(
        keys.map(k => k.usageCount),
        [1, undefined]
    )
    await f.waitForRows(1)
    assert.deepEqual([f.rows[0].keyIndex, f.rows[0].fallbackUsed], [0, true])
})

test('provider-reported model and malformed usage cannot carry the synthetic Key or prompt into persisted audit', async t => {
    const f = setup(t, [mk()], () => chat(key, { prompt_tokens: 'synthetic-review-prompt', completion_tokens: 2 }))
    assert.equal(await callMemoryLLM(await client(), memoryPrompt, scope), 'offline')
    await f.waitForRows(1)
    const [r] = f.rows
    assert.deepEqual(
        { keyLeaked: r.reportedModel === key, promptLeaked: r.inputTokens === memoryPrompt },
        { keyLeaked: false, promptLeaked: false }
    )
})

test('audit attributes the actual transmitted OpenAI authentication after channel headers override', async t => {
    const old = 'synthetic-review-key-legacy',
        other = 'synthetic-review-key-two'
    const f = setup(
        t,
        [
            mk({
                apiKey: old,
                apiKeys: [
                    { key, enabled: true },
                    { key: other, enabled: true }
                ],
                customHeaders: { Authorization: `Bearer ${other}` }
            })
        ],
        () => chat()
    )
    assert.equal(await callMemoryLLM(await client(), memoryPrompt, scope), 'offline')
    assert.equal(f.sent[0].headers.authorization, `Bearer ${other}`)
    await f.waitForRows(1)
    assert.equal(f.rows[0].keyIndex, 1)
})

test('Gemini fallback waits for cancellation of the failed primary HTTP response body', async t => {
    const events = []
    let release
    const bodyDone = new Promise(resolve => {
        release = resolve
    })
    const stream = new ReadableStream({
        cancel() {
            events.push('primary-cancel-begin')
            return bodyDone.then(() => events.push('primary-cancel-end'))
        }
    })
    const f = setup(
        t,
        [
            mk({ adapterType: 'gemini', baseUrl: 'https://review.invalid/primary' }),
            mk({ id: 'backup', models: ['review-backup'] })
        ],
        (req, i) => {
            if (new URL(req.url).pathname.includes('/primary/')) {
                if (i === 1) return new Response(stream, { status: 400 })
                events.push('primary-retry-fetch')
                return new Response(null, { status: 400 })
            }
            events.push('backup-fetch')
            return chat('review-backup')
        }
    )
    const c = await client()
    const releaseTimer = setTimeout(release, 90)
    try {
        await callMemoryLLM(c, memoryPrompt, { ...scope, timeoutMs: 500 })
    } finally {
        await bodyDone
        clearTimeout(releaseTimer)
    }
    assert.equal(f.sent.length, 3)
    assert.deepEqual(events, ['primary-cancel-begin', 'primary-cancel-end', 'primary-retry-fetch', 'backup-fetch'])
    await f.waitForRows(3)
})

test('blocked Redis cannot time out a reply, hold the only slot or delay fallback; rows write in order', async t => {
    // IDs must not overlap the synthetic memory input/model in this ordering test.
    const requestId = index => `relay-9a0cc9-${index}`
    const f = setup(t, [mk(), mk({ id: 'backup', models: ['review-backup'] })], (_, index) => {
        const headers = { 'x-request-id': requestId(index) }
        if (index === 1 || index === 4)
            return new Response(chat(index === 1 ? scope.model : 'review-backup').body, {
                headers: { ...headers, 'Content-Type': 'application/json' }
            })
        return new Response(null, { status: 400, headers })
    })
    t.mock.method(memoryLlmScheduler, 'getConcurrency', () => 1)
    const firstGate = Promise.withResolvers(),
        secondGate = Promise.withResolvers(),
        started = Promise.withResolvers()
    const lpush = redisClient.lpush.bind(redisClient)
    const startedWrites = []
    t.mock.method(redisClient, 'lpush', async (list, value) => {
        const id = JSON.parse(value).request.requestId
        startedWrites.push(id)
        if (id === requestId(1)) {
            started.resolve()
            await firstGate.promise
        }
        if (id === requestId(2)) await secondGate.promise
        return lpush(list, value)
    })
    const c = await client()
    const first = callMemoryLLM(c, memoryPrompt, { ...scope, timeoutMs: 120 }).catch(error => error.name)
    let second
    try {
        await Promise.race([started.promise, first.then(value => assert.fail(`first write did not start: ${value}`))])
        second = callMemoryLLM(c, memoryPrompt, { ...scope, timeoutMs: 400 }).catch(error => error.name)
        assert.equal(await first, 'offline')
        assert.equal(await second, 'offline')
        assert.deepEqual(
            f.sent.map(({ body }) => body.model),
            [scope.model, scope.model, scope.model, 'review-backup']
        )
        assert.deepEqual(startedWrites, [requestId(1), requestId(2)])
        assert.equal(f.rows.length, 0)
        firstGate.resolve()
        await f.waitForRows(1)
        assert.equal(f.rows[0].request.requestId, requestId(1))
        secondGate.resolve()
        await f.waitForRows(4)
        assert.deepEqual(
            f.rows.map(({ request, success }) => [request.requestId, request.attempt, success]),
            [
                [requestId(1), 1, true],
                [requestId(2), 1, false],
                [requestId(3), 2, false],
                [requestId(4), 3, true]
            ]
        )
        assert.equal(new Set(f.rows.slice(1).map(r => r.request.logicalRequestId)).size, 1)
        assert.notEqual(f.rows[0].request.logicalRequestId, f.rows[1].request.logicalRequestId)
    } finally {
        firstGate.resolve()
        secondGate.resolve()
        await Promise.all([first, second])
    }
})

test('memory audit reports a real channel-level SDK abort even when the model pass itself has time left', async t => {
    const f = setup(t, [mk({ timeout: { read: 40 } })], (req, i) => {
        if (i !== 1) return chat()
        return new Promise((_, reject) =>
            req.signal.addEventListener('abort', () => reject(req.signal.reason), { once: true })
        )
    })
    assert.equal(await callMemoryLLM(await client(), memoryPrompt, { ...scope, timeoutMs: 500 }), 'offline')
    assert.equal(f.sent[0].signal.aborted, true)
    await f.waitForRows(2)
    assert.deepEqual(
        f.rows.map(r => [r.request.aborted, r.error, r.success]),
        [
            [true, 'timeout', false],
            [false, null, true]
        ]
    )
})

test('Responses filters real custom credentials and synthesized text echoes, but retains valid deep counters', async t => {
    const gateway = 'synthetic-gateway-credential'
    const f = setup(
        t,
        [mk({ apiInterface: 'responses', headersTemplate: JSON.stringify({ Authorization: `Bearer ${gateway}` }) })],
        (_, index) =>
            index === 1
                ? response(
                      {
                          id: `reply_${memoryPrompt}`,
                          model: `proxy_${gateway}`,
                          usage: {
                              input_tokens: { text: memoryPrompt },
                              output_tokens: 5,
                              input_tokens_details: {
                                  cached_tokens: '8',
                                  cache_write_tokens_details: { ttl_30m_tokens: '12', ttl_12h_tokens: 4 }
                              },
                              output_tokens_details: { reasoning_tokens: [-3] },
                              model: gateway,
                              responseModel: memoryPrompt
                          }
                      },
                      { 'x-request-id': `echo_${gateway}` }
                  )
                : response({
                      id: 'resp_trusted',
                      model: 'vendor/actual-model:v2',
                      usage: {
                          input_tokens: 12,
                          output_tokens: 3,
                          input_tokens_details: { cached_tokens: 2 },
                          output_tokens_details: { reasoning_tokens: 1 }
                      }
                  })
    )
    const c = await client()
    assert.equal(await callMemoryLLM(c, memoryPrompt, scope), 'offline')
    assert.equal(await callMemoryLLM(c, memoryPrompt, scope), 'offline')
    await f.waitForRows(2)
    assert.ok(f.sent.every(({ headers }) => headers.authorization === `Bearer ${gateway}`))
    const [first, second] = f.rows
    assert.deepEqual(
        [
            first.reportedModel,
            first.request.requestId,
            first.keyIndex,
            first.inputTokens,
            first.outputTokens,
            first.cacheReadTokens,
            first.cacheWriteTokens,
            first.reasoningTokens
        ],
        [null, null, null, 0, 5, 0, 4, 0]
    )
    assert.ok(!JSON.stringify(f.rows).includes(gateway) && !JSON.stringify(f.rows).includes(memoryPrompt))
    assert.deepEqual(
        [
            second.reportedModel,
            second.request.requestId,
            second.inputTokens,
            second.outputTokens,
            second.cacheReadTokens,
            second.reasoningTokens
        ],
        ['vendor/actual-model:v2', 'resp_trusted', 12, 3, 2, 1]
    )
})

test('audit attributes an overridden Claude x-api-key to the known transmitted Key', async t => {
    const other = 'synthetic-claude-key-two'
    const f = setup(
        t,
        [mk({ adapterType: 'claude', apiKeys: [{ key }, { key: other }], customHeaders: { 'x-api-key': other } })],
        () =>
            Response.json({
                id: 'msg_review',
                model: 'claude-review',
                role: 'assistant',
                content: [{ type: 'text', text: 'offline' }],
                usage: { input_tokens: 3, output_tokens: 1 }
            })
    )
    assert.equal(await callMemoryLLM(await client(), memoryPrompt, scope), 'offline')
    await f.waitForRows(1)
    assert.equal(f.sent[0].headers['x-api-key'], other)
    assert.equal(f.rows[0].keyIndex, 1)
})

test('memory audit redacts each transmitted Cookie value and does not guess the route Key', async t => {
    const session = 'synthetic-gateway-cookie-session-42'
    const affinity = 'ab=synthetic-gateway-affinity-42'
    const cookie = `session=${session}; affinity="${affinity}"`
    const f = setup(t, [mk({ customHeaders: { Cookie: cookie } })], (_, index) => {
        const model = index === 1 ? `proxy_${session}` : 'vendor/actual-model:v2'
        const requestId = index === 1 ? `req_${affinity}` : 'req_vendor_current_42'
        return new Response(chat(model).body, {
            headers: { 'Content-Type': 'application/json', 'x-request-id': requestId }
        })
    })
    const c = await client()
    assert.equal(await callMemoryLLM(c, memoryPrompt, scope), 'offline')
    assert.equal(await callMemoryLLM(c, memoryPrompt, scope), 'offline')
    assert.ok(f.sent.every(({ headers }) => headers.cookie === cookie && headers.authorization === `Bearer ${key}`))
    await f.waitForRows(2)
    assert.deepEqual(
        f.rows.map(r => [r.keyIndex, r.reportedModel, r.request.requestId]),
        [
            [null, null, null],
            [null, 'vendor/actual-model:v2', 'req_vendor_current_42']
        ]
    )
    assert.ok(!JSON.stringify(f.rows).includes(session) && !JSON.stringify(f.rows).includes(affinity))
})

test('memory Responses keeps current instructions, never template or channel defaults', async t => {
    const systemOverride = 'synthetic-current-memory-instruction'
    const templateInstructions = 'synthetic-template-instruction'
    const channelInstructions = 'synthetic-channel-instruction'
    const channel = mk({
        apiInterface: 'responses',
        systemPromptConfig: { target: 'top_level_text', fieldName: 'instructions' },
        openaiResponses: { instructions: channelInstructions },
        requestBodyTemplate: JSON.stringify({ instructions: templateInstructions })
    })
    const f = setup(t, [channel], () => response())
    const c = await client()
    c.historyManager = { getHistory: async () => [], saveHistory: async () => {}, deleteConversation: async () => {} }
    await c.sendMessage(message, {
        model: scope.model,
        systemOverride,
        disableHistoryRead: true,
        disableHistorySave: true
    })
    await sendMemoryLlm(c, message, { model: scope.model, systemOverride }, scope)
    await callMemoryLLM(c, memoryPrompt, scope)
    t.mock.property(channel, 'requestBodyTemplate', null)
    await callMemoryLLM(c, memoryPrompt, scope)
    await f.waitForRows(3)
    assert.deepEqual(
        f.sent.map(({ body }) => body.instructions),
        [templateInstructions, systemOverride, undefined, undefined]
    )
})

test('only ordinary Responses requests can send explicit prompt cache retention', async t => {
    const cacheKey = 'synthetic-shared-chat-cache'
    const f = setup(
        t,
        [
            mk({
                apiInterface: 'responses',
                openaiResponses: { prompt_cache_retention: '24h', prompt_cache_key: cacheKey }
            })
        ],
        () => response()
    )
    const c = await client()
    c.historyManager = { getHistory: async () => [], saveHistory: async () => {}, deleteConversation: async () => {} }
    const options = { model: scope.model, disableHistoryRead: true, disableHistorySave: true }
    await c.sendMessage(message, options)
    await callMemoryLLM(c, memoryPrompt, scope)
    const routed = {
        ...options,
        systemOverride: '24h',
        systemPromptConfig: { target: 'top_level_text', fieldName: 'prompt_cache_retention' },
        prompt_cache_retention: 'in-memory'
    }
    await c.sendMessage(message, routed)
    await sendMemoryLlm(c, message, routed, scope)
    await f.waitForRows(2)
    const [{ body: normal }, { body: memory }, { body: normalRouted }, { body: memoryRouted }] = f.sent
    assert.deepEqual(
        [normal.prompt_cache_retention, normal.prompt_cache_key, normalRouted.prompt_cache_retention],
        ['24h', cacheKey, '24h']
    )
    assert.deepEqual([memory.prompt_cache_retention, memoryRouted.prompt_cache_retention], [undefined, undefined])
})
