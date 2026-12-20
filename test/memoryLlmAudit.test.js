import './support/bymOfflinePreload.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import yaml from 'yaml'

const { Config, default: config } = await import('../config/config.js')
const originalConfigGet = config.get
const { redisClient } = await import('../src/core/cache/RedisClient.js')
const { channelManager } = await import('../src/services/llm/ChannelManager.js')
const { delegateRequest } = await import('../src/services/llm/LlmDelegator.js')
const { LlmService } = await import('../src/services/llm/LlmService.js')
const { default: MemoryLlmScheduler, memoryLlmScheduler } = await import('../src/services/memory/MemoryLlmScheduler.js')
const { memorySummarizer } = await import('../src/services/memory/MemorySummarizer.js')
const { memoryExtractor } = await import('../src/services/memory/MemoryExtractor.js')
const { memoryManager } = await import('../src/services/storage/MemoryManager.js')
const { databaseService } = await import('../src/services/storage/DatabaseService.js')
const { statsService } = await import('../src/services/stats/StatsService.js')
const { default: statsRouter } = await import('../src/services/routes/statsRoutes.js')

const primary = 'fixture-primary'
const backup = 'fixture-backup'
const globalBackup = 'fixture-global'
const marker = 'private fixture prompt must not be persisted'
const fixtureKey = id => `offline-fixture-${id}`

test.after(() => {
    assert.ok(config.get === originalConfigGet, 'memory SDK fixtures must restore the original config getter')
})

function channel(id, models, extra = {}) {
    return {
        id,
        name: `Fixture ${id}`,
        models,
        apiKey: fixtureKey(id),
        adapterType: 'openai',
        baseUrl: `https://${id}.invalid/v1`,
        priority: 1,
        enabled: true,
        ...extra
    }
}

function reply({
    text = '用户长期住在上海。',
    model = 'fixture-reported',
    input = 17,
    output = 3,
    id = 'req-fixture'
} = {}) {
    return Response.json(
        {
            model,
            usage: { prompt_tokens: input, completion_tokens: output },
            choices: [{ message: { role: 'assistant', content: text } }]
        },
        { headers: { 'x-request-id': id } }
    )
}

function fail(id = 'req-failed') {
    return Response.json(
        { error: { message: `${marker} ${fixtureKey('alpha')}` } },
        { status: 429, headers: { 'x-request-id': id } }
    )
}

async function route(path, request) {
    const handler = statsRouter.stack.find(layer => layer.route?.path === path).route.stack[0].handle
    let result
    const res = {
        statusCode: 200,
        setHeader() {},
        status(code) {
            this.statusCode = code
            return this
        },
        json(body) {
            result = body
        }
    }
    await handler(request, res)
    assert.equal(res.statusCode, 200, JSON.stringify(result))
    return result.data
}

function fixture(
    t,
    {
        channels,
        sequence,
        summaryFallback = '',
        fallbackEnabled = true,
        retryDelay = 1,
        maxOutputTokens = 0,
        readMaxOutputTokens = () => maxOutputTokens
    }
) {
    const raw = []
    const sent = []
    const writes = []
    const pendingAudit = new Set()
    const recordApiCall = statsService.recordApiCall.bind(statsService)
    t.mock.method(statsService, 'recordApiCall', options => {
        const pending = recordApiCall(options).finally(() => pendingAudit.delete(pending))
        pendingAudit.add(pending)
        return pending
    })
    t.after(async () => {
        while (pendingAudit.size) {
            await Promise.allSettled(pendingAudit)
            await new Promise(resolve => setImmediate(resolve))
        }
    })
    const originalGet = config.get.bind(config)
    const overrides = {
        'memory.enabled': true,
        'memory.model': primary,
        get 'memory.maxOutputTokens'() {
            return readMaxOutputTokens()
        },
        'memory.summaryFallbackModel': summaryFallback,
        'llm.fallback': {
            enabled: fallbackEnabled,
            models: [globalBackup],
            maxRetries: 1,
            emptyRetries: 0,
            retryDelay,
            retryJitter: 0,
            backoff: 'fixed'
        }
    }
    t.mock.method(config, 'get', name => (Object.hasOwn(overrides, name) ? overrides[name] : originalGet(name)))
    t.mock.method(channelManager, 'init', async () => {})
    t.mock.method(channelManager, 'reportSuccess', () => {})
    t.mock.method(channelManager, 'reportError', async () => {})
    t.mock.property(channelManager, 'channels', new Map(channels.map(ch => [ch.id, ch])))
    t.mock.method(databaseService, 'getMemories', () => [])
    t.mock.method(databaseService, 'getMemoriesByPrefix', () => [])
    t.mock.method(memoryManager, 'replaceUserMemories', async (...args) => {
        writes.push(args)
        return true
    })
    t.mock.method(statsService, 'markDirty', () => {})
    t.mock.property(statsService, 'loaded', true)
    t.mock.property(redisClient, 'isConnected', true)
    t.mock.method(redisClient, 'lpush', async (key, value) => {
        assert.equal(key, 'chaite:usage_list')
        raw.unshift(value)
        return raw.length
    })
    t.mock.method(redisClient, 'ltrim', async () => 'OK')
    t.mock.method(redisClient, 'llen', async () => raw.length)
    t.mock.method(redisClient, 'lrange', async (key, start, end) => {
        assert.equal(key, 'chaite:usage_list')
        return raw.slice(start, end + 1)
    })
    for (const method of ['hincrby', 'hset', 'expire']) t.mock.method(redisClient, method, async () => 1)
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const target = new URL(url)
        assert.equal(target.protocol, 'https:')
        assert.ok(target.hostname.endsWith('.invalid'))
        const headers = new Headers(init.headers)
        const request = {
            body: JSON.parse(init.body),
            target,
            signal: init.signal,
            authorization: headers.get('authorization'),
            headers
        }
        sent.push(request)
        const step = sequence[sent.length - 1]
        assert.ok(step, `unexpected provider send #${sent.length}: ${request.body.model}`)
        return step(request)
    })
    // Allow the legacy sendMessage path to run offline, even if it needlessly reads/writes history.
    const getClient = LlmService.getChatClient.bind(LlmService)
    const createClient = LlmService.createClient.bind(LlmService)
    function withOfflineHistory(client) {
        if (client)
            client.historyManager = {
                getHistory: async () => [],
                saveHistory: async () => {},
                deleteConversation: async () => {}
            }
        return client
    }
    t.mock.method(LlmService, 'getChatClient', async options => withOfflineHistory(await getClient(options)))
    t.mock.method(LlmService, 'createClient', async options => withOfflineHistory(await createClient(options)))
    return {
        sent,
        writes,
        raw,
        records: () => raw.map(value => JSON.parse(value)).reverse(),
        async waitForRecords(count) {
            const deadline = performance.now() + 2000
            while (raw.length < count && performance.now() < deadline) await sleep(1)
            assert.equal(raw.length, count)
        }
    }
}

const groupMessages = [1, 2, 3].map(i => ({
    nickname: `Fixture ${i}`,
    content: `${marker} ${marker}`,
    userId: `user${i}`
}))
const good = () => reply()

test('audited Gemini sends the same request as the installed Google SDK', async t => {
    const f = fixture(t, {
        maxOutputTokens: 1764,
        channels: [
            channel('gemini-comparison', [primary], {
                adapterType: 'gemini',
                baseUrl: 'https://gemini-comparison.invalid/provider',
                endpoints: { chat: '/custom' }
            })
        ],
        sequence: Array.from(
            { length: 2 },
            () => () =>
                Response.json({
                    candidates: [{ content: { role: 'model', parts: [{ text: '上海' }] }, finishReason: 'STOP' }],
                    usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5 }
                })
        )
    })
    const client = await LlmService.getChatClient({ model: primary })
    assert.equal(await memorySummarizer.callLLM(marker, client), '上海')
    const [audited] = f.sent
    assert.equal(audited.body.generationConfig.maxOutputTokens, 1764)
    // The same adapter's ordinary path calls GoogleGenerativeAI.generateContent directly.
    const nativeResult = await client.sendMessage(
        { role: 'user', content: [{ type: 'text', text: marker }] },
        { model: primary, temperature: 0.3, maxToken: 1764, disableHistoryRead: true, disableHistorySave: true }
    )
    assert.equal(nativeResult.contents[0].text, '上海')
    const [, native] = f.sent
    assert.equal(audited.target.href, native.target.href)
    assert.deepEqual(audited.body, native.body)
    await f.waitForRecords(1)
})

// Real MemoryManager -> Delegator -> OpenAI SDK -> in-memory Redis -> stats routes.
test('group memory default stays on the primary model and audits only actual sends', async t => {
    const f = fixture(t, {
        channels: [channel('alpha', [primary]), channel('global', [globalBackup])],
        sequence: [() => fail('req-first'), () => fail('req-second'), good]
    })
    await memoryManager.analyzeGroupContext('group-fixture', groupMessages)
    assert.deepEqual(
        f.sent.map(({ body }) => body.model),
        [primary, primary]
    )
    assert.deepEqual(
        f.sent.map(({ body }) => body.max_tokens),
        [600, 600]
    )
    await f.waitForRecords(2)
    const recent = await route('/usage/recent', {
        query: { page: '1', channelId: 'alpha', source: '群记忆总结', status: 'failed' }
    })
    assert.equal(recent.pagination.total, 2)
    const [first, second] = await Promise.all(
        f.records().map(({ id }) => route('/usage/record/:id', { params: { id } }))
    )
    assert.equal(first.groupId, 'group-fixture')
    assert.equal(first.request.requestId, 'req-first')
    assert.equal(second.request.requestId, 'req-second')
    assert.ok(first.request.logicalRequestId)
    assert.equal(first.request.logicalRequestId, second.request.logicalRequestId)
    assert.deepEqual([first.request.attempt, second.request.attempt], [1, 2])
    assert.deepEqual([first.retryCount, second.retryCount], [0, 1])
    assert.ok([first, second].every(row => !row.fallbackUsed && Number.isFinite(row.duration) && row.duration >= 0))
    assert.doesNotMatch(JSON.stringify([first, second]), /offline-fixture-alpha/)
    assert.ok(first.error.includes(marker))
})

test('memory SDK failure writes and reads full multiline detail beyond 8192 characters', async t => {
    const key = 'fixture-custom-header-value'
    const catalog = Array.from({ length: 400 }, (_, index) => `"relay-supported-model-${index}"`).join(', ')
    const message = `分组内没有账号支持模型 "${primary}"（当前可用：${catalog}）\nInvalid temperature; fixture-custom-header-value (request id: original-memory-id)`
    const failure = () =>
        Response.json(
            { error: { message } },
            {
                status: 404,
                headers: { 'New-Api-Request-Id': 'newapi-memory-detail' }
            }
        )
    const f = fixture(t, {
        channels: [channel('alpha', [primary], { customHeaders: { 'X-Gateway-Token': key } })],
        sequence: [failure, failure]
    })
    const client = await LlmService.getChatClient({ model: primary })
    await assert.rejects(memorySummarizer.callLLM(marker, client, { groupId: 'group-fixture' }))
    await f.waitForRecords(2)
    const rows = f.records()
    const detail = await route('/usage/record/:id', { params: { id: rows[1].id } })
    assert.equal(detail.error, `404 ${message.replace(key, '[已脱敏]')} (request id: newapi-memory-detail)`)
    assert.ok(detail.error.length > 8192)
    const recent = await route('/usage/recent', { query: { page: '1' } })
    assert.ok(recent.records.every(row => !row.error || row.error.length <= 500))
    assert.ok(!JSON.stringify(rows).includes(key))
    assert.match(detail.switchChain.at(-1), /^失败:/)
})

test('memory detail omits both message and ID containing a resolved private header', async t => {
    const failure = ({ headers }) => {
        const value = headers.get('x-fixture-token')
        assert.match(value, /^fixture-\d+-token$/)
        return Response.json(
            { error: { message: `unavailable; ${value}` } },
            {
                status: 503,
                headers: { 'Request-Id': value }
            }
        )
    }
    const f = fixture(t, {
        channels: [
            channel('alpha', [primary], { customHeaders: { 'X-Fixture-Token': 'fixture-{{TIMESTAMP}}-token' } })
        ],
        sequence: [failure, failure]
    })
    const client = await LlmService.getChatClient({ model: primary })
    await assert.rejects(memorySummarizer.callLLM(marker, client))
    assert.equal(f.sent.length, 2)
    await f.waitForRecords(2)
    for (const row of f.records()) {
        assert.equal(row.error, '503 unavailable; [已脱敏]')
        assert.equal(row.request.requestId, null)
    }
})

test('group memory usage never stores a private marker echoed only in an HTTP request ID', async t => {
    const id = 'SYNTHETIC_PRIVATE_GROUP_MEMORY_MARKER'
    const message = 'unrelated provider quota diagnosis'
    const failure = ({ body }) => {
        assert.ok(JSON.stringify(body).includes(id))
        return Response.json({ error: { message } }, { status: 429, headers: { 'X-Request-Id': id } })
    }
    const f = fixture(t, { channels: [channel('alpha', [primary])], sequence: [failure, failure] })
    await memoryManager.analyzeGroupContext(
        'group-fixture',
        groupMessages.map(entry => ({ ...entry, content: id }))
    )
    assert.equal(f.sent.length, 2)
    await f.waitForRecords(2)
    for (const { id: rowId } of f.records()) {
        const detail = await route('/usage/record/:id', { params: { id: rowId } })
        assert.equal(detail.error, '429 unrelated provider quota diagnosis')
        assert.equal(detail.request.requestId, null)
    }
})

test('explicit summary backup is the only fallback, with mapped sent model, returned model and usage', async t => {
    const f = fixture(t, {
        summaryFallback: backup,
        fallbackEnabled: false,
        channels: [
            channel('alpha', [primary]),
            channel('backup', [backup], { overrides: { modelMapping: { [backup]: 'fixture-mapped' } } }),
            channel('global', [globalBackup])
        ],
        sequence: [fail, fail, () => reply({ id: 'req-backup' })]
    })
    const client = await LlmService.getChatClient({ model: primary })
    const result = await memorySummarizer
        .callLLM(marker, client, { userId: 'reader', groupId: 'group-fixture' })
        .catch(error => error.message)
    assert.deepEqual(
        f.sent.map(({ body }) => body.model),
        [primary, primary, 'fixture-mapped']
    )
    assert.match(result, /上海/)
    assert.deepEqual(
        f.sent.map(({ body }) => body.max_tokens),
        [800, 800, 800]
    )
    await f.waitForRecords(3)
    const [first, second, third] = f.records()
    assert.deepEqual([first.channelId, second.channelId, third.channelId], ['alpha', 'alpha', 'backup'])
    assert.equal(third.source, '记忆总结')
    assert.equal(third.userId, 'reader')
    assert.equal(third.groupId, 'group-fixture')
    assert.equal(third.requestedModel, primary)
    assert.equal(third.request.model, backup)
    assert.equal(third.request.effectiveModel, 'fixture-mapped')
    assert.equal(third.reportedModel, 'fixture-reported')
    assert.equal(third.model, 'fixture-reported')
    assert.equal(third.request.requestId, 'req-backup')
    assert.equal(third.inputTokens, 17)
    assert.equal(third.outputTokens, 3)
    assert.equal(third.isEstimated, false)
    assert.equal(third.fallbackUsed, true)
    assert.deepEqual(third.switchChain, [
        `初始: Fixture alpha @ ${primary}`,
        '重试: Fixture alpha #1 (quota)',
        `渠道耗尽: ${primary} (1/1)`,
        `备选模型: ${backup} @ Fixture backup (路由选择)`,
        '成功: Fixture backup @ fixture-mapped'
    ])
    const recent = await route('/usage/recent', { query: { page: '1', channelId: 'backup', source: '记忆总结' } })
    assert.equal(recent.pagination.total, 1)
    assert.deepEqual(recent.records[0].switchChain, third.switchChain)
    assert.equal(third.request.logicalRequestId, first.request.logicalRequestId)
    assert.equal(third.request.attempt, 3)
})

test('a positive memory limit reaches the primary, same-model retry and backup SDK requests', async t => {
    const maxOutputTokens = Number.MAX_SAFE_INTEGER
    const f = fixture(t, {
        maxOutputTokens,
        summaryFallback: backup,
        channels: [channel('alpha', [primary]), channel('backup', [backup])],
        sequence: [fail, fail, good]
    })
    const client = await LlmService.getChatClient({ model: primary })
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    assert.deepEqual(
        f.sent.map(({ body }) => [body.model, body.max_tokens]),
        [
            [primary, maxOutputTokens],
            [primary, maxOutputTokens],
            [backup, maxOutputTokens]
        ]
    )
})

test('OpenAI Chat keeps the template limit field but uses the explicit memory limit value', async t => {
    let limit = 1234
    const f = fixture(t, {
        readMaxOutputTokens: () => limit,
        channels: [
            channel('alpha', [primary], {
                requestBodyTemplate: JSON.stringify({ max_completion_tokens: 432, user: 'template-user' })
            })
        ],
        sequence: [good, good, good, good]
    })
    const client = await LlmService.getChatClient({ model: primary })
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    await delegateRequest({
        userMessage: { role: 'user', content: [{ type: 'text', text: marker }] },
        initialChannel: client._channelInfo.channel,
        initialClient: client,
        initialModel: primary,
        requestOptions: { maxToken: 765 },
        source: 'chat',
        testMode: true
    })
    for (const value of [0, undefined]) {
        limit = value
        assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    }
    assert.deepEqual(
        f.sent.map(({ body }) => [body.max_completion_tokens, body.max_tokens, body.user]),
        [
            [1234, undefined, 'template-user'],
            [432, 765, 'template-user'],
            [432, 800, 'template-user'],
            [432, 800, 'template-user']
        ]
    )
})

test('OpenAI reasoning Chat sends only max_completion_tokens for the explicit memory limit', async t => {
    const f = fixture(t, {
        maxOutputTokens: 654,
        channels: [channel('reasoning', [primary], { experimental: { supportsReasoningParams: true } })],
        sequence: [good]
    })
    const client = await LlmService.getChatClient({ model: primary })
    client.options.enableReasoning = true
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    assert.equal(f.sent[0].target.pathname, '/v1/chat/completions')
    const payload = f.sent[0].body
    assert.deepEqual(
        Object.entries(payload).filter(([key]) => /^max_/.test(key)),
        [['max_completion_tokens', 654]]
    )
    assert.equal(payload.reasoning_effort, 'low')
})

test('invalid YAML limit values fall back to the entrance limit without coercion', async t => {
    const literals = ['"1500"', '1.5', '-1', '9007199254740992', '.nan', '.inf', 'null', 'true', '{}', '[]']
    const settings = new Config()
    const f = fixture(t, {
        channels: [channel('alpha', [primary])],
        sequence: literals.map(() => good),
        readMaxOutputTokens: () => settings.get('memory.maxOutputTokens')
    })
    const client = await LlmService.getChatClient({ model: primary })
    for (const literal of literals) {
        settings.config = yaml.parse(`memory:\n  maxOutputTokens: ${literal}\n`)
        assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    }
    assert.deepEqual(
        f.sent.map(({ body }) => body.max_tokens),
        literals.map(() => 800)
    )
})

test('timed-out transport retains its slot until it settles, then waiting tasks resume in order', async t => {
    const scheduler = new MemoryLlmScheduler()
    t.mock.method(scheduler, 'getConcurrency', () => 1)
    const transport = Promise.withResolvers()
    const order = []
    let signal
    const first = scheduler.run(
        s => {
            signal = s
            order.push('first')
            return transport.promise
        },
        { timeoutMs: 15 }
    )
    const second = scheduler.run(() => order.push('second'))
    await assert.rejects(first, { name: 'TimeoutError' })
    const third = scheduler.run(() => order.push('third'))
    assert.equal(signal.aborted, true)
    try {
        assert.equal(scheduler.active, 1)
        assert.deepEqual(order, ['first'])
    } finally {
        transport.resolve()
        await Promise.all([second, third])
    }
    assert.deepEqual(order, ['first', 'second', 'third'])
    assert.equal(scheduler.active, 0)
})

test('an explicit summary primary from client resolution is not replaced by the shared memory default', async t => {
    const explicitModel = 'fixture-explicit'
    const f = fixture(t, {
        channels: [channel('alpha', [primary]), channel('explicit', [explicitModel])],
        sequence: [good]
    })
    const client = await memorySummarizer.resolveLLMClient({ model: explicitModel })
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    assert.deepEqual(
        f.sent.map(({ body }) => body.model),
        [explicitModel]
    )
    await f.waitForRecords(1)
    assert.equal(f.records()[0].requestedModel, explicitModel)
})

test('group memory uses the same ranked initial channel as chat rather than configuration order', async t => {
    const f = fixture(t, {
        channels: [
            channel('listed-first', [primary], { priority: 100 }),
            channel('preferred', [primary], { priority: 5 })
        ],
        sequence: [good]
    })
    await memoryManager.analyzeGroupContext('group-fixture', groupMessages)
    assert.deepEqual(
        f.sent.map(({ target }) => target.hostname),
        ['preferred.invalid']
    )
    await f.waitForRecords(1)
    assert.equal(f.records()[0].channelId, 'preferred')
})

test('a stalled memory primary is cancelled in time to actually send the configured summary backup', async t => {
    let primarySignal
    let transportSettled = false
    const f = fixture(t, {
        summaryFallback: backup,
        channels: [channel('alpha', [primary]), channel('backup', [backup]), channel('global', [globalBackup])],
        sequence: [
            async ({ signal }) => {
                primarySignal = signal
                try {
                    await sleep(10000, undefined, { signal })
                } finally {
                    await sleep(10)
                    transportSettled = true
                }
            },
            () => {
                assert.equal(
                    transportSettled,
                    true,
                    'backup must wait for transport settlement, not just abort dispatch'
                )
                return good()
            }
        ]
    })
    t.mock.method(memoryLlmScheduler, 'getTimeoutMs', () => 600)
    const client = await memorySummarizer.resolveLLMClient()
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    assert.equal(primarySignal.aborted, true)
    assert.deepEqual(
        f.sent.map(({ body }) => body.model),
        [primary, backup]
    )
    await f.waitForRecords(2)
    const [first, second] = f.records()
    assert.deepEqual(
        f.records().map(({ success, request }) => [success, request.aborted]),
        [
            [false, true],
            [true, false]
        ]
    )
    assert.equal(first.request.logicalRequestId, second.request.logicalRequestId)
    assert.match(first.switchChain.join(' → '), /^初始: Fixture alpha.*超时/)
    assert.match(
        second.switchChain.join(' → '),
        /初始: Fixture alpha.*超时.*备选模型: fixture-backup @ Fixture backup.*成功: Fixture backup/
    )
    const secondDetail = await route('/usage/record/:id', { params: { id: second.id } })
    assert.deepEqual(secondDetail.switchChain, second.switchChain)
})

test('an unavailable summary backup does not shorten the primary deadline or use the global list', async t => {
    const f = fixture(t, {
        summaryFallback: backup,
        channels: [channel('alpha', [primary]), channel('global', [globalBackup])],
        sequence: [
            async ({ signal }) => {
                await sleep(320, undefined, { signal })
                return reply()
            }
        ]
    })
    t.mock.method(memoryLlmScheduler, 'getTimeoutMs', () => 540)
    const client = await memorySummarizer.resolveLLMClient()
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    assert.deepEqual(
        f.sent.map(({ body }) => body.model),
        [primary]
    )
    await f.waitForRecords(1)
    assert.equal(f.records()[0].success, true)
})

test('a summary backup with only its legacy single key still receives reserved time', async t => {
    const f = fixture(t, {
        summaryFallback: backup,
        channels: [
            channel('alpha', [primary]),
            channel('backup', [backup], { apiKeys: [{ key: fixtureKey('disabled'), enabled: false }] })
        ],
        sequence: [({ signal }) => sleep(10000, undefined, { signal }), good]
    })
    t.mock.method(memoryLlmScheduler, 'getTimeoutMs', () => 600)
    const client = await memorySummarizer.resolveLLMClient()
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    assert.deepEqual(
        f.sent.map(({ body, authorization }) => [body.model, authorization]),
        [
            [primary, `Bearer ${fixtureKey('alpha')}`],
            [backup, `Bearer ${fixtureKey('backup')}`]
        ]
    )
    await f.waitForRecords(2)
    assert.deepEqual(
        f.records().map(row => [row.channelId, row.keyIndex, row.success]),
        [
            ['alpha', -1, false],
            ['backup', -1, true]
        ]
    )
})

test('a slow attempt audit cannot make an already successful primary send its backup', async t => {
    const f = fixture(t, {
        summaryFallback: backup,
        channels: [channel('alpha', [primary]), channel('backup', [backup])],
        sequence: [good, good]
    })
    t.mock.method(memoryLlmScheduler, 'getTimeoutMs', () => 760)
    const recordApiCall = statsService.recordApiCall.bind(statsService)
    t.mock.method(statsService, 'recordApiCall', async options => {
        await sleep(435)
        return recordApiCall(options)
    })
    const client = await memorySummarizer.resolveLLMClient()
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    assert.deepEqual(
        f.sent.map(({ body }) => body.model),
        [primary]
    )
    await f.waitForRecords(1)
    assert.deepEqual(
        f.records().map(row => row.success),
        [true]
    )
})

test('total memory deadline still cancels a stalled backup and bars a third send', async t => {
    const waitForAbort = ({ signal }) => sleep(10000, undefined, { signal })
    const f = fixture(t, {
        summaryFallback: backup,
        channels: [channel('alpha', [primary]), channel('backup', [backup]), channel('global', [globalBackup])],
        sequence: [waitForAbort, waitForAbort]
    })
    t.mock.method(memoryLlmScheduler, 'getTimeoutMs', () => 500)
    t.mock.method(memoryLlmScheduler, 'getConcurrency', () => 1)
    const client = await memorySummarizer.resolveLLMClient()
    await assert.rejects(memorySummarizer.callLLM(marker, client), /调用超时/)
    // Its slot is released only after the SDK rejects; audit persistence is separate.
    await memoryLlmScheduler.run(async () => {}, { timeoutMs: 1000 })
    assert.deepEqual(
        f.sent.map(({ body }) => body.model),
        [primary, backup]
    )
    assert.ok(f.sent.every(({ signal }) => signal.aborted))
    await f.waitForRecords(2)
    assert.deepEqual(
        f.records().map(({ success, request }) => [success, request.aborted]),
        [
            [false, true],
            [false, true]
        ]
    )
})

for (const structured of [false, true]) {
    for (const configured of [false, true]) {
        test(`${structured ? 'structured' : 'automatic'} extraction shares summary backup (configured=${configured})`, async t => {
            const text = '用户长期住在上海。'
            const xml = `<result><memory category="profile" sub_type="location"><![CDATA[${text}]]></memory></result>`
            const groupId = 'extract-group'
            const userId = 'extract-author'
            const f = fixture(t, {
                summaryFallback: configured ? backup : '',
                channels: [channel('alpha', [primary]), channel('backup', [backup]), channel('global', [globalBackup])],
                sequence: [fail, fail, () => reply({ text: structured ? xml : text, id: 'req-extract' })]
            })
            let extracted
            if (structured) {
                memoryExtractor.setLLMClient(await LlmService.getChatClient({ model: primary }))
                t.after(() => memoryExtractor.setLLMClient(null))
                const result = await memoryExtractor.extractFromConversation(
                    userId,
                    [{ role: 'user', content: marker }],
                    {
                        groupId,
                        saveImmediately: false
                    }
                )
                extracted = result[0]?.content ?? null
                assert.deepEqual(f.writes, [])
            } else {
                extracted = await memoryManager.extractMemoryFromConversation(userId, `我喜欢${marker}`, '好的', {
                    groupId
                })
            }
            assert.deepEqual(
                f.sent.map(({ body }) => body.model),
                configured ? [primary, primary, backup] : [primary, primary]
            )
            assert.ok(f.sent.every(({ body }) => body.max_tokens === (structured ? 1000 : 400)))
            assert.equal(extracted, configured ? text : null)
            if (!structured) assert.equal(f.writes.length, configured ? 1 : 0)
            await f.waitForRecords(configured ? 3 : 2)
            const rows = f.records()
            assert.equal(rows.length, f.sent.length)
            assert.ok(rows.every(r => r.source === '记忆提取' && r.userId === userId && r.groupId === groupId))
            assert.deepEqual(
                rows.map(r => [r.channelId, r.success, r.fallbackUsed, r.request.attempt]),
                configured
                    ? [
                          ['alpha', false, false, 1],
                          ['alpha', false, false, 2],
                          ['backup', true, true, 3]
                      ]
                    : [
                          ['alpha', false, false, 1],
                          ['alpha', false, false, 2]
                      ]
            )
            assert.equal(new Set(rows.map(r => r.request.logicalRequestId)).size, 1)
            if (configured) assert.equal(rows.at(-1).request.requestId, 'req-extract')
        })
    }
}

test('same-model recovery actually sends using the selected backup key before another channel', async t => {
    const f = fixture(t, {
        channels: [
            channel('alpha', [primary], { strategy: 'failover', apiKeys: [fixtureKey('first'), fixtureKey('second')] }),
            channel('second', [primary], { priority: 2 })
        ],
        sequence: [() => fail('req-key-first'), () => fail('req-key-second'), good]
    })
    await memoryManager.analyzeGroupContext('group-fixture', groupMessages)
    assert.deepEqual(
        f.sent.map(({ target, authorization }) => [target.hostname, authorization]),
        [
            ['alpha.invalid', `Bearer ${fixtureKey('first')}`],
            ['alpha.invalid', `Bearer ${fixtureKey('second')}`],
            ['second.invalid', `Bearer ${fixtureKey('second')}`]
        ]
    )
    await f.waitForRecords(3)
    assert.deepEqual(
        f.records().map(row => [row.channelId, row.keyIndex, row.fallbackUsed]),
        [
            ['alpha', 0, false],
            ['alpha', 1, false],
            ['second', -1, false]
        ]
    )
    assert.doesNotMatch(JSON.stringify(f.records()), /offline-fixture/)
})

test('timeout aborts an in-flight send and prevents retries, even with a late successful response', async t => {
    let outboundSignal
    const f = fixture(t, {
        summaryFallback: backup,
        channels: [channel('alpha', [primary]), channel('backup', [backup]), channel('global', [globalBackup])],
        sequence: [
            async ({ signal }) => {
                outboundSignal = signal
                await sleep(70)
                return reply({ id: 'req-late' })
            },
            good
        ]
    })
    t.mock.method(memoryLlmScheduler, 'getTimeoutMs', () => 25)
    const client = await LlmService.getChatClient({ model: primary })
    await assert.rejects(memorySummarizer.callLLM(marker, client), /调用超时/)
    const abortedAtReturn = outboundSignal?.aborted
    await f.waitForRecords(1)
    assert.equal(abortedAtReturn, true)
    assert.equal(f.sent.length, 1)
    assert.equal(f.records().length, 1)
    assert.equal(f.records()[0].request.aborted, true)
    // The SDK may reject even if a late response arrives; capture provider correlation either way.
    assert.equal(f.records()[0].request.requestId, 'req-late')
})

test('timeout during adapter readiness records no attempt and prevents late dispatch', async t => {
    const f = fixture(t, { channels: [channel('alpha', [primary])], sequence: [good] })
    t.mock.method(memoryLlmScheduler, 'getTimeoutMs', () => 15)
    const client = await LlmService.getChatClient({ model: primary })
    t.mock.method(client.options, 'ready', () => sleep(45))
    await assert.rejects(memorySummarizer.callLLM(marker, client), /调用超时/)
    await sleep(75)
    assert.equal(f.sent.length, 0)
    assert.equal(f.records().length, 0)
})

test('timeout during retry backoff does not dispatch a retry', async t => {
    const f = fixture(t, { retryDelay: 100, channels: [channel('alpha', [primary])], sequence: [fail, good] })
    t.mock.method(memoryLlmScheduler, 'getTimeoutMs', () => 30)
    const client = await LlmService.getChatClient({ model: primary })
    await assert.rejects(memorySummarizer.callLLM(marker, client), /调用超时/)
    await sleep(120)
    assert.equal(f.sent.length, 1)
    assert.equal(f.records().length, 1)
})

test('no eligible channel or SDK rejection before fetch does not create a phantom attempt', async t => {
    const f = fixture(t, {
        channels: [channel('alpha', [primary], { apiKey: '' }), channel('global', [globalBackup])],
        sequence: [good]
    })
    await memoryManager.analyzeGroupContext('group-fixture', groupMessages)
    assert.equal(f.sent.length, 0)
    assert.equal(f.records().length, 0)
})

test('empty paid response preserves reported usage and is not recorded as successful', async t => {
    const f = fixture(t, {
        channels: [channel('alpha', [primary])],
        sequence: [() => reply({ text: '' }), () => reply({ text: '' })]
    })
    await memoryManager.analyzeGroupContext('group-fixture', groupMessages)
    assert.equal(f.sent.length, 2)
    await f.waitForRecords(2)
    const rows = f.records()
    assert.equal(rows.length, 2)
    assert.ok(rows.every(row => !row.success && row.inputTokens === 17 && row.outputTokens === 3 && !row.isEstimated))
})

test('a failed audit write does not resend or prevent the next ordered audit write', async t => {
    const f = fixture(t, { channels: [channel('alpha', [primary])], sequence: [fail, good] })
    const attempts = []
    const recordApiCall = statsService.recordApiCall.bind(statsService)
    t.mock.method(statsService, 'recordApiCall', async options => {
        attempts.push(options.request.attempt)
        if (options.request.attempt === 1) throw new Error(marker)
        return recordApiCall(options)
    })
    const client = await LlmService.getChatClient({ model: primary })
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    await f.waitForRecords(1)
    assert.equal(f.sent.length, 2)
    assert.deepEqual(attempts, [1, 2])
    assert.equal(f.records()[0].success, true)
})

test('ordinary delegate without override still uses global fallback, with no memory usage row', async t => {
    const f = fixture(t, {
        channels: [channel('alpha', [primary]), channel('global', [globalBackup])],
        sequence: [fail, fail, good]
    })
    const client = await LlmService.getChatClient({ model: primary })
    const result = await delegateRequest({
        userMessage: { role: 'user', content: [{ type: 'text', text: marker }] },
        initialChannel: client._channelInfo.channel,
        initialClient: client,
        initialModel: primary,
        source: 'chat',
        testMode: true
    })
    assert.equal(result.usedModel, globalBackup)
    assert.deepEqual(
        f.sent.map(({ body }) => body.model),
        [primary, primary, globalBackup]
    )
    assert.equal(f.raw.length, 0)
})

test('summary prompt is never written to conversation history, even temporarily', async t => {
    const f = fixture(t, { channels: [channel('alpha', [primary])], sequence: [good] })
    const client = await LlmService.getChatClient({ model: primary })
    const history = ['getHistory', 'saveHistory', 'deleteConversation'].map(key =>
        t.mock.method(client.historyManager, key)
    )
    assert.match(await memorySummarizer.callLLM(marker, client), /上海/)
    assert.equal(f.sent.length, 1)
    assert.deepEqual(
        history.map(spy => spy.mock.callCount()),
        [0, 0, 0]
    )
})

test('user and time-range summaries use the configured backup and record their own scope', async t => {
    const f = fixture(t, {
        summaryFallback: backup,
        channels: [channel('alpha', [primary]), channel('backup', [backup])],
        sequence: [fail, fail, good, fail, fail, () => reply({ text: '无' })]
    })
    t.mock.method(databaseService, 'listUserConversations', () => [{ conversationId: 'group:group-user-scope' }])
    t.mock.method(databaseService, 'getMessagesForUser', () => [
        { role: 'user', content: marker.repeat(3) },
        { role: 'assistant', content: '了解。' }
    ])
    t.mock.method(databaseService, 'getMessages', () => [])
    t.mock.method(memoryManager, 'init', async () => {})
    t.mock.method(memoryManager, 'getGroupMessageBuffer', () =>
        groupMessages.map(m => ({ ...m, timestamp: Date.now() }))
    )
    const user = await memoryManager.analyzeUserConversations('author-fixture', { groupId: 'group-user-scope' })
    const timed = await memoryManager.summarizeByTimeRange('group-timed-scope', { minMessages: 1 })
    assert.equal(user.success, true)
    assert.equal(timed.success, true)
    assert.deepEqual(
        f.sent.map(({ body }) => body.model),
        [primary, primary, backup, primary, primary, backup]
    )
    assert.deepEqual(
        f.sent.map(({ body }) => body.max_tokens),
        [500, 500, 500, 800, 800, 800]
    )
    await f.waitForRecords(6)
    assert.deepEqual(
        f.records().map(row => [row.source, row.userId, row.groupId, row.fallbackUsed]),
        [
            ['记忆总结', 'author-fixture', 'group-user-scope', false],
            ['记忆总结', 'author-fixture', 'group-user-scope', false],
            ['记忆总结', 'author-fixture', 'group-user-scope', true],
            ['时间段记忆总结', null, 'group-timed-scope', false],
            ['时间段记忆总结', null, 'group-timed-scope', false],
            ['时间段记忆总结', null, 'group-timed-scope', true]
        ]
    )
})

test('structured extractor sends through the audited path as extraction', async t => {
    const f = fixture(t, {
        channels: [channel('alpha', [primary])],
        sequence: [() => reply({ text: '<result></result>' })]
    })
    const client = await LlmService.getChatClient({ model: primary })
    memoryExtractor.setLLMClient(client)
    t.after(() => memoryExtractor.setLLMClient(null))
    await memoryExtractor.extractFromConversation('structured-author', [{ role: 'user', content: marker }], {
        groupId: 'structured-group',
        saveImmediately: false
    })
    assert.equal(f.sent.length, 1)
    await f.waitForRecords(1)
    assert.deepEqual(
        f.records().map(row => [row.source, row.userId, row.groupId]),
        [['记忆提取', 'structured-author', 'structured-group']]
    )
})

test('OpenAI Responses uses its HTTP endpoint and audits mapped model plus normalized usage', async t => {
    const f = fixture(t, {
        maxOutputTokens: 1234,
        channels: [
            channel('responses', [primary], {
                apiInterface: 'responses',
                responsePath: '/custom/responses',
                overrides: { modelMapping: { [primary]: 'responses-mapped' } },
                requestBodyTemplate: JSON.stringify({ max_tokens: 432, max_output_tokens: 900 })
            })
        ],
        sequence: [
            () =>
                Response.json(
                    {
                        id: 'resp-fixture',
                        model: 'responses-reported',
                        status: 'completed',
                        output: [
                            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '上海' }] }
                        ],
                        usage: { input_tokens: 12, output_tokens: 5, total_tokens: 17 }
                    },
                    { headers: { 'x-request-id': 'req-responses' } }
                )
        ]
    })
    const client = await LlmService.getChatClient({ model: primary })
    client.options.openaiResponses = { ...client.options.openaiResponses, tool_choice: 'required' }
    assert.equal(await memorySummarizer.callLLM(marker, client), '上海')
    assert.equal(f.sent.length, 1)
    assert.equal(f.sent[0].target.pathname, '/v1/custom/responses')
    assert.equal(f.sent[0].body.stream, false)
    assert.equal(f.sent[0].body.tools, undefined)
    assert.equal(f.sent[0].body.tool_choice, undefined)
    assert.deepEqual(
        Object.entries(f.sent[0].body).filter(([key]) => /^max_/.test(key)),
        [['max_output_tokens', 1234]]
    )
    await f.waitForRecords(1)
    const [row] = f.records()
    assert.deepEqual(
        [row.request.requestId, row.request.effectiveModel, row.reportedModel, row.inputTokens, row.outputTokens],
        ['req-responses', 'responses-mapped', 'responses-reported', 12, 5]
    )
})

for (const fieldName of ['max_tokens', 'max_completion_tokens']) {
    test(`OpenAI Responses does not leak ${fieldName} from a top-level field collision with an explicit memory limit`, async t => {
        const f = fixture(t, {
            maxOutputTokens: 321,
            channels: [
                channel('responses-collision', [primary], {
                    apiInterface: 'responses',
                    systemPromptConfig: { target: 'top_level_text', fieldName },
                    requestBodyTemplate: JSON.stringify({ [fieldName]: 92 })
                })
            ],
            sequence: [
                () =>
                    Response.json({
                        id: 'resp-collision',
                        model: primary,
                        status: 'completed',
                        output: [
                            { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '上海' }] }
                        ]
                    })
            ]
        })
        const client = await LlmService.getChatClient({ model: primary })
        assert.equal(await memorySummarizer.callLLM(marker, client), '上海')
        assert.equal(f.sent.length, 1)
        assert.deepEqual(
            Object.entries(f.sent[0].body).filter(([key]) => /^max_/.test(key)),
            [['max_output_tokens', 321]]
        )
    })
}

for (const provider of ['claude', 'gemini']) {
    const isClaude = provider === 'claude'
    const providerReply = () =>
        Response.json(
            isClaude
                ? {
                      id: 'msg-fixture',
                      type: 'message',
                      role: 'assistant',
                      model: 'claude-reported',
                      content: [{ type: 'text', text: '上海' }],
                      stop_reason: 'end_turn',
                      usage: { input_tokens: 12, output_tokens: 5, cache_read_input_tokens: 7 }
                  }
                : {
                      responseId: 'req-gemini-body',
                      modelVersion: 'gemini-reported',
                      candidates: [{ content: { role: 'model', parts: [{ text: '上海' }] }, finishReason: 'STOP' }],
                      usageMetadata: { promptTokenCount: 12, candidatesTokenCount: 5, cachedContentTokenCount: 7 }
                  },
            { headers: isClaude ? { 'request-id': 'req-claude' } : {} }
        )

    test(`${provider} audits actual error and successful sends (request ID, model, usage)`, async t => {
        const routeChannel = channel(provider, [primary], {
            adapterType: provider,
            baseUrl: `https://${provider}.invalid/provider`,
            endpoints: { chat: '/custom' },
            overrides: { modelMapping: { [primary]: 'provider-mapped' } }
        })
        const f = fixture(t, {
            maxOutputTokens: 1234,
            channels: [routeChannel],
            sequence: [() => fail('req-provider-failure'), providerReply]
        })
        const client = await LlmService.getChatClient({ model: primary })
        assert.equal(await memorySummarizer.callLLM(marker, client), '上海')
        assert.equal(f.sent.length, 2)
        const pathname = isClaude
            ? '/provider/custom'
            : '/provider/custom/v1beta/models/provider-mapped:generateContent'
        assert.deepEqual(
            f.sent.map(({ target, signal }) => [target.pathname, signal instanceof AbortSignal]),
            [
                [pathname, true],
                [pathname, true]
            ]
        )
        assert.deepEqual(
            f.sent.map(({ body }) => (isClaude ? body.max_tokens : body.generationConfig.maxOutputTokens)),
            [1234, 1234]
        )
        await f.waitForRecords(2)
        const [first, second] = f.records()
        assert.deepEqual([first.success, first.request.requestId], [false, 'req-provider-failure'])
        assert.equal(
            first.error,
            isClaude
                ? `429 ${marker} ${fixtureKey('alpha')} (request id: req-provider-failure)`
                : 'Gemini HTTP 429 (request id: req-provider-failure)'
        )
        assert.match(first.switchChain.at(-1), /\(quota\)$/)
        assert.deepEqual(
            [second.success, second.request.effectiveModel, second.reportedModel, second.request.requestId],
            [true, 'provider-mapped', `${provider}-reported`, isClaude ? 'req-claude' : 'req-gemini-body']
        )
        assert.deepEqual([second.inputTokens, second.outputTokens, second.cacheReadTokens], [12, 5, 7])
        assert.doesNotMatch(JSON.stringify(f.records()), /offline-fixture-(?:claude|gemini)/)
    })

    test(`${provider} aborts a dispatched request at the total deadline when no backup is configured`, async t => {
        const f = fixture(t, {
            channels: [channel(provider, [primary], { adapterType: provider }), channel('backup', [backup])],
            sequence: [
                ({ signal }) =>
                    new Promise((_, reject) => {
                        signal.addEventListener('abort', () => reject(signal.reason), { once: true })
                    })
            ]
        })
        t.mock.method(memoryLlmScheduler, 'getTimeoutMs', () => 60)
        const client = await LlmService.getChatClient({ model: primary })
        await assert.rejects(memorySummarizer.callLLM(marker, client), /调用超时/)
        await sleep(25)
        assert.equal(f.sent.length, 1)
        assert.equal(f.sent[0].signal?.aborted, true)
        await f.waitForRecords(1)
        assert.deepEqual(
            f.records().map(row => [row.request.aborted, row.success, row.error]),
            [[true, false, 'timeout']]
        )
    })
}
