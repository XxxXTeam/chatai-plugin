import './support/bymOfflinePreload.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'

const { default: config } = await import('../config/config.js')
const { ClaudeClient } = await import('../src/core/adapters/claude/ClaudeClient.js')
const { GeminiClient } = await import('../src/core/adapters/gemini/GeminiClient.js')
const { OpenAIClient } = await import('../src/core/adapters/openai/OpenAIClient.js')
const { default: storedHistory } = await import('../src/core/utils/history.js')
const { channelManager } = await import('../src/services/llm/ChannelManager.js')
const { contextManager } = await import('../src/services/llm/ContextManager.js')
const { delegateRequest } = await import('../src/services/llm/LlmDelegator.js')
const { resolveChannelSystemPrompt } = await import('../src/services/llm/SystemPromptConfig.js')
globalThis.logger = { debug() {}, info() {}, warn() {}, error() {} }

const model = 'fixture-chat-model'
const upstreamModel = 'fixture-upstream-model'
const baseUrl = 'https://offline.invalid/v1'
const answer = 'fixture streamed answer'
const baseSystem = 'stable persona'
const selectedTurn = 'selected conversation history'
const currentTurn = 'current user question'
const background = 'per-turn group background'
const user = text => ({ role: 'user', content: [{ type: 'text', text }] })
const clients = { openai: OpenAIClient, claude: ClaudeClient, gemini: GeminiClient }

function streamResponse(frames, done = '') {
    const data = frames
        .map(frame => `${frame.type ? `event: ${frame.type}\n` : ''}data: ${JSON.stringify(frame)}\n\n`)
        .join('')
    return new Response(data + done, { headers: { 'content-type': 'text/event-stream' } })
}

function fixture(
    t,
    { alternate, emitToolCall = false, apiInterface = 'chat', adapter = 'openai', textOnly, alternateTextOnly } = {}
) {
    const requests = []
    const responses = apiInterface === 'responses'
    const channel = { id: 'primary', name: 'Primary', models: [model], adapterType: adapter }
    t.mock.method(config, 'get', key =>
        key === 'llm.fallback'
            ? {
                  enabled: false,
                  maxRetries: 1,
                  emptyRetries: 0,
                  enableChannelSwitch: Boolean(alternate),
                  enableKeyRotation: false
              }
            : undefined
    )
    t.mock.method(channelManager, 'init', async () => {})
    t.mock.method(channelManager, 'getAvailableChannels', () => (alternate ? [alternate] : []))
    t.mock.method(channelManager, 'getChannelKey', () => ({ keyIndex: 0 }))
    t.mock.method(channelManager, 'reportSuccess', () => {})
    t.mock.method(channelManager, 'reportError', () => {})

    const forbidden = operation => t.mock.fn(() => assert.fail(`direct stream must not ${operation}`))
    const historyManager = { getHistory: forbidden('read history'), saveHistory: forbidden('save history') }
    const runTool = forbidden('execute a tool')
    const sdkFetch = async (url, init) => {
        const path = {
            claude: 'messages',
            gemini: `v1beta/models/${model}:streamGenerateContent?alt=sse`,
            openai: responses ? 'responses' : 'chat/completions'
        }
        assert.equal(String(url), `${baseUrl}/${path[adapter]}`)
        assert.equal(init.method, 'POST')
        const payload = JSON.parse(init.body)
        requests.push(payload)
        if (adapter === 'gemini') {
            return streamResponse([{ candidates: [{ content: { role: 'model', parts: [{ text: answer }] } }] }])
        }
        assert.equal(payload.stream, true)
        if (adapter === 'claude') {
            return streamResponse([
                { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: answer } }
            ])
        }
        assert.deepEqual(payload.stream_options, responses ? undefined : { include_usage: true })
        if (alternate && requests.length === 1) {
            return Response.json({ error: { message: 'temporarily unavailable' } }, { status: 503 })
        }
        const delta = { role: 'assistant', content: answer }
        if (emitToolCall) {
            delta.tool_calls = [
                { index: 0, id: 'call_fresh', type: 'function', function: { name: 'get_fixture', arguments: '{}' } }
            ]
        }
        const frames = responses
            ? [
                  { type: 'response.output_text.delta', delta: answer },
                  {
                      type: 'response.completed',
                      response: {
                          id: 'resp_fixture',
                          model: upstreamModel,
                          status: 'completed',
                          usage: { input_tokens: 80, output_tokens: 7, input_tokens_details: { cached_tokens: 52 } }
                      }
                  }
              ]
            : [
                  { choices: [{ index: 0, delta, finish_reason: emitToolCall ? 'tool_calls' : 'stop' }] },
                  {
                      choices: [],
                      usage: {
                          prompt_tokens: 80,
                          completion_tokens: 7,
                          total_tokens: 87,
                          prompt_tokens_details: { cached_tokens: 52, cache_write_tokens: 16 }
                      }
                  }
              ].map(frame => ({ id: 'chatcmpl-fixture', model: upstreamModel, ...frame }))
        return streamResponse(frames, 'data: [DONE]\n\n')
    }
    const sendMessage = forbidden('enter the sendMessage loop')
    const makeClient = textOnly => {
        const client = new clients[adapter]({
            baseUrl,
            apiKey: 'offline-fixture',
            apiInterface,
            historyManager,
            imageConfig: { textOnly },
            tools: emitToolCall ? [{ name: 'get_fixture', description: 'Fixture', run: runTool }] : []
        })
        t.mock.method(client, 'sendMessage', sendMessage)
        if (adapter !== 'gemini') {
            const buildOptions = adapter === 'claude' ? 'buildClaudeClientOptions' : 'buildOpenAIClientOptions'
            const sdkOptions = client[buildOptions].bind(client)
            t.mock.method(client, buildOptions, (...args) => ({
                ...sdkOptions(...args),
                maxRetries: 0,
                fetch: sdkFetch
            }))
        }
        return client
    }
    // The Gemini SDK has no per-request fetch override; socket guards remain active.
    if (adapter === 'gemini') t.mock.method(globalThis, 'fetch', sdkFetch)
    const client = makeClient(textOnly)
    const alternateClient = alternateTextOnly === undefined ? client : makeClient(alternateTextOnly)

    const run = async ({ requestOptions = {}, ...params } = {}) => {
        const result = await delegateRequest({
            userMessage: user(currentTurn),
            initialChannel: channel,
            initialClient: client,
            initialModel: model,
            clientFactory: async () => ({ client: alternateClient, keyIndex: 0 }),
            clientBaseOptions: { keyIndex: 0 },
            source: 'bym',
            testMode: true,
            requestOptions: { model, systemOverride: baseSystem, stream: true, ...requestOptions },
            ...params
        })
        assert.deepEqual(result.response?.contents, [{ type: 'text', text: answer }], result.lastError?.message)
        for (const operation of [sendMessage, historyManager.getHistory, historyManager.saveHistory, runTool]) {
            assert.equal(operation.mock.callCount(), 0)
        }
        assert.equal(result.toolCallLogs.length, 0)
        return result
    }
    return { client, requests, run }
}

const textSequence = payload => payload.messages.map(({ role, content }) => [role, content])

test('BYM sends background and selected tool history in order through the real streaming SDK', async t => {
    const f = fixture(t, { emitToolCall: true })
    const toolName = 'get_fixture'
    const callId = 'call_selected_fixture'
    const toolCall = { id: callId, type: 'function', function: { name: toolName, arguments: '{}' } }
    await f.run({
        requestOptions: {
            transientContextMessages: [user(background)],
            prebuiltHistory: [
                user(selectedTurn),
                { role: 'assistant', content: [], toolCalls: [toolCall] },
                { role: 'tool', content: [{ name: toolName, tool_call_id: callId, content: 'selected tool result' }] }
            ]
        }
    })
    assert.equal(f.requests.length, 1)
    const [request] = f.requests
    assert.equal(request.tools[0].function.name, toolName)
    assert.deepEqual(textSequence(request), [
        ['system', baseSystem],
        ['user', background],
        ['user', selectedTurn],
        ['assistant', null],
        ['tool', 'selected tool result'],
        ['user', currentTurn]
    ])
    assert.deepEqual(request.messages[3].tool_calls, [toolCall])
    assert.equal(request.messages[4].tool_call_id, callId)
})

test('BYM keeps selected history even with no transient context', async t => {
    const f = fixture(t)
    await f.run({ requestOptions: { prebuiltHistory: [user(selectedTurn)] } })
    assert.equal(f.requests.length, 1)
    assert.deepEqual(textSequence(f.requests[0]), [
        ['system', baseSystem],
        ['user', selectedTurn],
        ['user', currentTurn]
    ])
})

const call = name => ({ id: `call_${name}`, type: 'function', function: { name, arguments: '{}' } })
const assistant = (text, ...toolCalls) => ({ role: 'assistant', content: text ? user(text).content : [], toolCalls })
const toolRecord = (name, content = name, extra = {}) => ({
    type: 'tool',
    name,
    tool_call_id: call(name).id,
    content,
    ...extra
})
const tool = (...content) => ({ role: 'tool', content })
const wireParts = (request, adapter) =>
    adapter === 'claude'
        ? request.messages.flatMap(message => message.content)
        : request.contents.flatMap(message => message.parts)

for (const adapter of ['claude', 'gemini']) {
    test(`${adapter} preserves selected assistant text without orphan calls when tool history defaults off`, async t => {
        const f = fixture(t, { adapter })
        const saved = [user(selectedTurn), assistant('text survives', call('hidden')), tool(toolRecord('hidden'))]
        t.mock.method(storedHistory, 'getHistory', async () => saved)
        const prebuiltHistory = await contextManager.getContextHistory('fixture-conversation', 30)
        assert.deepEqual(prebuiltHistory, saved.slice(0, 2))
        await f.run({ requestOptions: { prebuiltHistory, transientContextMessages: [user(background)] } })
        assert.equal(f.requests.length, 1)
        const parts = wireParts(f.requests[0], adapter)
        assert.deepEqual(
            parts.filter(p => p.functionCall || p.functionResponse || p.type?.startsWith('tool_')),
            []
        )
        assert.deepEqual(
            parts.map(p => p.text),
            [background, selectedTurn, 'text survives', currentTurn]
        )
        assert.deepEqual(saved[1].toolCalls, [call('hidden')])
    })

    test(`${adapter} keeps only matched consecutive tool records after the history cap`, async t => {
        const f = fixture(t, { adapter, textOnly: true })
        const saved = [
            assistant('', call('capped')),
            tool(toolRecord('capped')),
            user(selectedTurn),
            assistant('partial parallel exchange', call('matched'), call('missing')),
            tool(toolRecord('matched'), toolRecord('stray'), toolRecord('matched', 'duplicate')),
            assistant('interrupted exchange', call('late')),
            user('interrupting user'),
            tool(toolRecord('late')),
            assistant('', call('empty')),
            assistant('', call('complete'), call('failed')),
            tool(toolRecord('complete')),
            // Legacy results can carry a valid call ID without a content-part type.
            tool({ name: 'failed', tool_call_id: call('failed').id, content: 'recovery instructions', isError: true })
        ]
        const snapshot = structuredClone(saved)
        t.mock.method(storedHistory, 'getHistory', async () => saved)
        const historyLimit = saved.length - 1
        const prebuiltHistory = await contextManager.getContextHistory('fixture-conversation', historyLimit, {
            includeToolCalls: true
        })
        assert.equal(prebuiltHistory[0].role, 'tool')
        await f.run({
            source: 'chat',
            isBym: false,
            requestOptions: { prebuiltHistory, historyLimit, transientContextMessages: [] }
        })
        assert.equal(f.requests.length, 1)
        const [request] = f.requests
        const parts = wireParts(request, adapter)
        assert.deepEqual(parts.map(p => p.text).filter(Boolean), [
            selectedTurn,
            'partial parallel exchange',
            'interrupted exchange',
            'interrupting user',
            currentTurn
        ])
        const messages = adapter === 'claude' ? request.messages : request.contents
        assert.ok(messages.every(m => (m.content ?? m.parts).length > 0))
        const toolParts = parts.filter(p => p.functionCall || p.functionResponse || p.type?.startsWith('tool_'))
        assert.deepEqual(
            toolParts,
            adapter === 'claude'
                ? [
                      { type: 'tool_use', id: 'call_matched', name: 'matched', input: {} },
                      { type: 'tool_result', tool_use_id: 'call_matched', content: 'matched' },
                      { type: 'tool_use', id: 'call_complete', name: 'complete', input: {} },
                      { type: 'tool_use', id: 'call_failed', name: 'failed', input: {} },
                      { type: 'tool_result', tool_use_id: 'call_complete', content: 'complete' },
                      {
                          type: 'tool_result',
                          tool_use_id: 'call_failed',
                          content: 'recovery instructions',
                          is_error: true
                      }
                  ]
                : [
                      { functionCall: { name: 'matched', args: {} } },
                      { functionResponse: { name: 'matched', response: { content: 'matched' } } },
                      { functionCall: { name: 'complete', args: {} } },
                      { functionCall: { name: 'failed', args: {} } },
                      { functionResponse: { name: 'complete', response: { content: 'complete' } } },
                      {
                          functionResponse: {
                              name: 'failed',
                              response: { content: 'recovery instructions', isError: true }
                          }
                      }
                  ]
        )
        assert.deepEqual(saved, snapshot)
    })
}

const imageUrl = data => `data:image/png;base64,${data}`
const imageUser = (text, data) => ({
    role: 'user',
    content: [...user(text).content, { type: 'image', image: imageUrl(data) }]
})

for (const textOnly of [true, false]) {
    test(`BYM with textOnly=${textOnly} applies channel image policy to background, history and current input`, async t => {
        const f = fixture(t, { textOnly })
        const userMessage = imageUser(currentTurn, 'Yw==')
        const requestOptions = {
            transientContextMessages: [imageUser(background, 'Yg==')],
            prebuiltHistory: [
                {
                    role: 'user',
                    content: [
                        ...user(selectedTurn).content,
                        { type: 'image_url', image_url: { url: imageUrl('aA==') } }
                    ]
                }
            ]
        }
        const snapshot = structuredClone({ userMessage, requestOptions })
        await f.run({ userMessage, requestOptions })
        assert.equal(f.requests.length, 1)
        const request = f.requests[0]
        const parts = request.messages.flatMap(({ content }) =>
            typeof content === 'string' ? [{ text: content }] : content
        )
        assert.deepEqual(parts.map(p => p.text).filter(Boolean), [baseSystem, background, selectedTurn, currentTurn])
        assert.deepEqual(
            parts.filter(p => p.type === 'image_url').map(p => p.image_url.url),
            textOnly ? [] : ['Yg==', 'aA==', 'Yw=='].map(imageUrl)
        )
        assert.deepEqual({ userMessage, requestOptions }, snapshot)
    })
}

test('ordinary group direct stream applies the active channel image policy on failover', async t => {
    const alternate = { id: 'alternate', name: 'Alternate', models: [model] }
    const f = fixture(t, { alternate, textOnly: false, alternateTextOnly: true })
    const result = await f.run({
        source: 'chat',
        userMessage: imageUser(currentTurn, 'Yw=='),
        requestOptions: { transientContextMessages: [], prebuiltHistory: [imageUser(selectedTurn, 'aA==')] }
    })
    assert.equal(result.usedChannel, alternate)
    assert.equal(f.requests.length, 2)
    assert.deepEqual(
        f.requests[0].messages.slice(1).map(({ content }) => content[1].image_url.url),
        ['aA==', 'Yw=='].map(imageUrl)
    )
    assert.deepEqual(textSequence(f.requests[1]), [
        ['system', baseSystem],
        ['user', selectedTurn],
        ['user', currentTurn]
    ])
})

test('a text-only direct stream never sends previous dialogue as the reply target for an image-only turn', async t => {
    const f = fixture(t, { textOnly: true })
    await assert.rejects(
        f.run({
            userMessage: { role: 'user', content: [{ type: 'image', image: imageUrl('Yw==') }] },
            requestOptions: { transientContextMessages: [user(background)], prebuiltHistory: [user(selectedTurn)] }
        }),
        /当前渠道仅支持文本/
    )
    assert.equal(f.requests.length, 0)
})

test('BYM delivers ordered context through the real Responses streaming SDK', async t => {
    const f = fixture(t, { apiInterface: 'responses' })
    await f.run({
        requestOptions: { transientContextMessages: [user(background)], prebuiltHistory: [user(selectedTurn)] }
    })
    assert.equal(f.requests.length, 1)
    assert.deepEqual(
        f.requests[0].input.map(({ role, content }) => [role, content[0].text]),
        [
            ['system', baseSystem],
            ['user', background],
            ['user', selectedTurn],
            ['user', currentTurn]
        ]
    )
})

test('a direct adapter cannot mutate shared nested message snapshots', async t => {
    const f = fixture(t)
    const userMessage = user(currentTurn)
    const requestOptions = { transientContextMessages: [user(background)], prebuiltHistory: [user(selectedTurn)] }
    const originals = structuredClone({ userMessage, requestOptions })
    const send = f.client.streamMessage.bind(f.client)
    t.mock.method(f.client, 'streamMessage', async (messages, options) => {
        const stream = await send(messages, options)
        for (const message of messages) message.content[0].text = 'adapter-local transformation'
        return stream
    })
    await f.run({ userMessage, requestOptions })
    assert.equal(f.requests.length, 1)
    assert.deepEqual({ userMessage, requestOptions }, originals)
})

test('BYM history isolation suppresses old history without dropping current context', async t => {
    const f = fixture(t)
    await f.run({
        requestOptions: {
            disableHistoryRead: true,
            transientContextMessages: [user(background)],
            prebuiltHistory: [user(selectedTurn)]
        }
    })
    assert.equal(f.requests.length, 1)
    assert.deepEqual(textSequence(f.requests[0]), [
        ['system', baseSystem],
        ['user', background],
        ['user', currentTurn]
    ])
})

for (const mode of ['replace', 'disable']) {
    test(`ordinary group direct stream respects the ${mode} channel prompt policy on failover`, async t => {
        const alternate = {
            id: 'alternate',
            name: 'Alternate',
            models: [model],
            systemPromptConfig: { mode, override: 'alternate persona' }
        }
        const f = fixture(t, { alternate })
        const requestOptions = { prebuiltHistory: [user(selectedTurn)], transientContextMessages: [user(background)] }
        const result = await f.run({
            source: 'chat',
            requestOptions,
            resolveChannelPrompt: channel => ({
                ...resolveChannelSystemPrompt(baseSystem, channel),
                transientContextMessages: channel === alternate ? [] : requestOptions.transientContextMessages
            })
        })
        assert.equal(result.usedChannel, alternate)
        assert.equal(f.requests.length, 2)
        assert.deepEqual(textSequence(f.requests[0]), [
            ['system', baseSystem],
            ['user', background],
            ['user', selectedTurn],
            ['user', currentTurn]
        ])
        assert.deepEqual(textSequence(f.requests[1]), [
            ...(mode === 'replace' ? [['system', 'alternate persona']] : []),
            ['user', selectedTurn],
            ['user', currentTurn]
        ])
    })
}

for (const [name, params, transientContextMessages] of [
    ['ordinary private chat', { source: 'chat' }, undefined],
    ['locked channel', { lockChannel: true }, [user(background)]],
    ['channel connectivity test', { lockChannel: true, source: 'channel-test' }, [user(background)]],
    ['non-chat caller', { source: 'memory' }, [user(background)]]
]) {
    test(`${name} retains current-only direct streaming`, async t => {
        const f = fixture(t, { textOnly: true })
        await f.run({
            ...params,
            userMessage: imageUser(currentTurn, 'Yw=='),
            requestOptions: { prebuiltHistory: [user(selectedTurn)], transientContextMessages }
        })
        assert.equal(f.requests.length, 1)
        assert.deepEqual(textSequence(f.requests[0]), [
            ['system', baseSystem],
            [
                'user',
                [
                    { type: 'text', text: currentTurn },
                    { type: 'image_url', image_url: { url: imageUrl('Yw==') } }
                ]
            ]
        ])
    })
}
