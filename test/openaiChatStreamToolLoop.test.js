import './support/bymOfflinePreload.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'

// Load production modules after the offline guard has installed its loader hooks.
const { default: config } = await import('../config/config.js')
const { OpenAIClient } = await import('../src/core/adapters/openai/OpenAIClient.js')
const { channelManager } = await import('../src/services/llm/ChannelManager.js')
const { delegateRequest } = await import('../src/services/llm/LlmDelegator.js')
globalThis.logger = { debug() {}, warn() {}, error() {} }

const model = 'fixture-chat-model'
const upstreamModel = 'fixture-upstream-model'
const baseUrl = 'https://offline.invalid/v1'
const toolName = 'get_fixture_echo' // Low risk under the real auto-approval policy.
const toolId = 'call_fixture_echo'
const toolResultText = 'fixture echo: hello'

function usage(prompt, completion) {
    return {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
        prompt_tokens_details: { cached_tokens: 4 }
    }
}

const delta = (value, finishReason = null) => ({
    choices: [{ index: 0, delta: value, finish_reason: finishReason }]
})
const usageFrame = value => ({ choices: [], usage: value })
const callTool = [
    delta({
        role: 'assistant',
        tool_calls: [
            {
                index: 0,
                id: toolId,
                type: 'function',
                function: {
                    name: toolName,
                    arguments: '{"text":'
                }
            }
        ]
    }),
    delta({ tool_calls: [{ index: 0, function: { arguments: '"hello"}' } }] }),
    delta({}, 'tool_calls'),
    usageFrame(usage(12, 3))
]
const reply = [
    delta({ role: 'assistant', content: '最终' }),
    delta({ content: '回复' }),
    delta({}, 'stop'),
    usageFrame(usage(27, 5))
]
const usageOnly = [usageFrame(usage(12, 0))]

function fixture(
    t,
    {
        tools = false,
        frames,
        source = 'chat',
        lockChannel = false,
        emptyRetries = 0,
        toolChoice,
        requestBodyTemplate,
        historyError
    }
) {
    const requests = [],
        executions = [],
        history = []
    const client = new OpenAIClient({
        baseUrl,
        apiKey: 'offline-fixture',
        apiInterface: 'chat',
        requestBodyTemplate,
        tools: tools
            ? [
                  {
                      name: toolName,
                      description: 'Echo a fixture string',
                      parameters: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
                      async run(args) {
                          executions.push(args)
                          return { content: [{ type: 'text', text: `fixture echo: ${args.text}` }] }
                      }
                  }
              ]
            : [],
        historyManager: {
            getHistory: async () => structuredClone(history),
            saveHistory: async message => {
                if (historyError && message.role === 'assistant') {
                    const error = historyError
                    historyError = undefined
                    throw error
                }
                history.push(structuredClone(message))
            }
        }
    })
    const sdkOptions = client.buildOpenAIClientOptions.bind(client)
    client.buildOpenAIClientOptions = (...args) => ({
        ...sdkOptions(...args),
        maxRetries: 0,
        fetch: async (url, init) => {
            assert.equal(String(url), `${baseUrl}/chat/completions`)
            assert.equal(init.method, 'POST')
            const body = JSON.parse(init.body)
            requests.push(body)
            assert.equal(body.stream, true)
            assert.deepEqual(body.stream_options, { include_usage: true })
            const response = frames[requests.length - 1]
            assert.ok(response, `unexpected request #${requests.length}`)
            if (response instanceof Error) {
                const broken = new ReadableStream({ start: stream => stream.error(response) })
                return new Response(broken, { headers: { 'content-type': 'text/event-stream' } })
            }
            const data = response
                .map(
                    frame =>
                        `data: ${JSON.stringify({
                            id: `chatcmpl-fixture-${requests.length}`,
                            object: 'chat.completion.chunk',
                            model: upstreamModel,
                            ...frame
                        })}\n\n`
                )
                .join('')
            return new Response(`${data}data: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
        }
    })
    t.mock.method(channelManager, 'init', async () => {})
    const reportSuccess = t.mock.method(channelManager, 'reportSuccess', () => {})
    const getConfig = config.get.bind(config)
    t.mock.method(config, 'get', name =>
        name === 'llm.fallback'
            ? {
                  enabled: false,
                  maxRetries: 1,
                  emptyRetries,
                  enableChannelSwitch: false,
                  enableKeyRotation: false
              }
            : getConfig(name)
    )
    const channel = { id: 'fixture-chat-channel', name: 'Offline Chat', models: [model], adapterType: 'openai' }
    return {
        requests,
        executions,
        history,
        reportSuccess,
        run: () =>
            delegateRequest({
                userMessage: { role: 'user', content: [{ type: 'text', text: 'fixture question' }] },
                initialChannel: channel,
                initialClient: client,
                initialModel: model,
                clientBaseOptions: { keyIndex: 0 },
                requestOptions: {
                    model,
                    stream: true,
                    conversationId: 'fixture-chat',
                    toolApprovalMode: 'auto',
                    toolChoice
                },
                source,
                lockChannel,
                testMode: true
            })
    }
}

test('regular streamed chat executes the tool and sends its result in a second SSE request', async t => {
    const f = fixture(t, { tools: true, frames: [callTool, reply] })
    const result = await f.run()
    assert.deepEqual(f.executions, [{ text: 'hello' }])
    assert.deepEqual(
        f.requests.map(request => request.stream),
        [true, true]
    )
    assert.equal(f.requests[0].tools[0].function.name, toolName)
    assert.deepEqual(
        f.requests[1].messages.map(message => message.role),
        ['user', 'assistant', 'tool']
    )
    assert.equal(f.requests[1].messages[1].tool_calls[0].id, toolId)
    assert.equal(f.requests[1].messages[2].tool_call_id, toolId)
    assert.ok(f.requests[1].messages[2].content.includes(toolResultText))
    assert.deepEqual(
        f.history.map(message => message.role),
        ['user', 'assistant', 'tool', 'assistant']
    )
    assert.deepEqual(result.response.contents, [{ type: 'text', text: '最终回复' }])
    assert.equal(result.toolCallLogs.length, 1)
    assert.equal(result.toolCallLogs[0].name, toolName)
    assert.equal(result.toolCallLogs[0].isError, false)
    assert.equal(result.retryStats.totalAttempts, 1)
    assert.equal(result.reportedModel, upstreamModel)
    assert.equal(result.usage, result.response.usage)
    assert.deepEqual(
        [result.usage.prompt_tokens, result.usage.completion_tokens, result.usage.totalTokens],
        [27, 5, 32]
    )
    assert.equal(result.usage.cacheReadTokens, 4)
})

test('empty final SSE after an executed tool retains the log without replaying the turn', async t => {
    const f = fixture(t, { tools: true, frames: [callTool, usageOnly], emptyRetries: 1 })
    const result = await f.run()
    assert.deepEqual(f.executions, [{ text: 'hello' }])
    assert.equal(f.requests.length, 2)
    assert.deepEqual(result.response.contents, [])
    assert.equal(result.toolCallLogs.length, 1)
    assert.equal(result.retryStats.totalAttempts, 1)
})

test('an SSE read error after a tool does not replay the turn', async t => {
    const f = fixture(t, {
        tools: true,
        frames: [callTool, new Error('ECONNRESET reading fixture SSE'), callTool, reply]
    })
    await assert.rejects(f.run(), /ECONNRESET reading fixture SSE/)
    assert.deepEqual(f.executions, [{ text: 'hello' }])
    assert.equal(f.requests.length, 2)
    assert.equal(f.reportSuccess.mock.callCount(), 0)
})

test('an SSE read error before any tool call still retries', async t => {
    const f = fixture(t, { tools: true, frames: [new Error('ECONNRESET before fixture tool'), reply] })
    const result = await f.run()
    assert.deepEqual(result.response.contents, [{ type: 'text', text: '最终回复' }])
    assert.equal(f.requests.length, 2)
    assert.deepEqual(f.executions, [])
    assert.deepEqual(
        f.history.map(entry => entry.role),
        ['user', 'assistant']
    )
})

test('a partial history write failure after a usable SSE response does not replay the user turn', async t => {
    const error = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' })
    const f = fixture(t, { tools: true, frames: [callTool, callTool, reply], historyError: error })
    const outcome = await f.run().catch(error => error)
    assert.deepEqual(
        f.history.map(message => message.role),
        ['user']
    )
    assert.equal(f.requests.length, 1)
    assert.deepEqual(f.executions, [])
    assert.equal(outcome, error)
})

for (const [kind, frames] of [
    ['native', [delta({ content: 'Fixture answer.' }), ...callTool]],
    [
        'in-text',
        [
            delta({
                content: `Fixture answer.\n<tool_call>{"name":"${toolName}","arguments":{"text":"hello"}}</tool_call>`
            }),
            delta({}, 'stop'),
            usageFrame(usage(12, 3))
        ]
    ]
]) {
    test(`SSE request template disabling tools ignores unsolicited ${kind} calls`, async t => {
        const f = fixture(t, {
            tools: true,
            frames: [frames, reply],
            requestBodyTemplate: '{"tool_choice":"none"}'
        })
        const result = await f.run()
        assert.equal(f.requests[0].tool_choice, 'none')
        assert.equal(f.requests[0].tools[0].function.name, toolName)
        assert.deepEqual(f.executions, [])
        assert.equal(f.requests.length, 1)
        assert.deepEqual(result.toolCallLogs, [])
        assert.equal(result.reportedModel, upstreamModel)
        assert.equal(result.usage.prompt_tokens, 12)
        assert.deepEqual(result.response.contents, [{ type: 'text', text: 'Fixture answer.' }])
        assert.deepEqual(
            f.history.map(message => message.role),
            ['user', 'assistant']
        )
        assert.deepEqual(f.history[1].toolCalls, [])
    })
}

for (const [label, frame] of [
    ['usage-only', usageOnly],
    ['whitespace', [delta({ content: ' \t\n' }), delta({}, 'stop')]],
    ['reasoning-only', [delta({ reasoning_content: 'not a reply' }), ...usageOnly]]
]) {
    for (const tools of [false, true]) {
        test(`regular stream rejects ${label} after empty retry budget (tools=${tools})`, async t => {
            const f = fixture(t, { tools, frames: [frame, frame] })
            await assert.rejects(f.run(), /模型 fixture-chat-model 无有效响应/)
            assert.equal(f.requests.length, 2)
            assert.equal(f.reportSuccess.mock.callCount(), 0)
            assert.deepEqual(f.executions, [])
            assert.deepEqual(f.history, [], 'unusable attempts must not write duplicate turns')
        })
    }
}

test('a usable retry wins without writing the empty attempt to history', async t => {
    const f = fixture(t, { frames: [usageOnly, reply], emptyRetries: 1 })
    const result = await f.run()
    assert.deepEqual(result.response.contents, [{ type: 'text', text: '最终回复' }])
    assert.equal(f.requests.length, 2)
    assert.deepEqual(f.history, [])
})

for (const [label, options] of [
    ['regular chat without tools', {}],
    ['BYM with tools', { tools: true, source: 'bym' }],
    ['explicitly disabled tools', { tools: true, toolChoice: { type: 'none' } }],
    ['locked channel with tools', { tools: true, lockChannel: true }]
]) {
    test(`${label} retains simplified streaming`, async t => {
        const f = fixture(t, { frames: [reply], ...options })
        const result = await f.run()
        assert.deepEqual(result.response.contents, [{ type: 'text', text: '最终回复' }])
        assert.equal(f.requests.length, 1)
        assert.deepEqual(f.history, [], 'simplified streaming does not write conversation history')
        assert.deepEqual(f.executions, [])
        assert.deepEqual(result.toolCallLogs, [])
        assert.equal(result.reportedModel, model)
    })
}
