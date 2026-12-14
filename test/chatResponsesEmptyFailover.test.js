import './support/bymOfflinePreload.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'

// 回归：普通对话 OpenAI Responses 流仅返回空文本/推理时，不应被当成成功回复。
// 走真实 ChannelManager 选路、真实 OpenAI SDK，只用 fetch 合成 SSE。

globalThis.logger = { debug() {}, info() {}, warn() {}, error() {} }

const { default: config } = await import('../config/config.js')
const { channelManager } = await import('../src/services/llm/ChannelManager.js')
const { delegateRequest } = await import('../src/services/llm/LlmDelegator.js')
const { LlmService } = await import('../src/services/llm/LlmService.js')

const MAIN = 'fixture-luna'
const RESERVE = 'fixture-reserve'
const BASE = 'https://offline.invalid/v1'

function channel(id, priority, model = MAIN) {
    return {
        id,
        name: id,
        priority,
        enabled: true,
        models: [model],
        baseUrl: BASE,
        adapterType: 'openai',
        apiInterface: 'responses',
        apiKey: `fixture-key-${id}`
    }
}

function responsesFrames(text, { reasoning = false } = {}) {
    return [
        ...(reasoning ? [{ type: 'response.reasoning_summary_text.delta', delta: 'private thought' }] : []),
        ...(text ? [{ type: 'response.output_text.delta', delta: text }] : []),
        {
            type: 'response.completed',
            response: {
                status: 'completed',
                model: MAIN,
                output: [],
                usage: { input_tokens: 120, output_tokens: 9 }
            }
        }
    ]
}

function sse(frames) {
    return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' }
    })
}

async function setup(
    t,
    { channels, frames, fallback = { enabled: true, models: [RESERVE], maxRetries: 3, emptyRetries: 1 } }
) {
    const sent = []
    t.mock.method(channelManager, 'init', async () => {})
    t.mock.property(channelManager, 'channels', new Map(channels.map(ch => [ch.id, ch])))
    t.mock.method(config, 'get', key => (key === 'llm.fallback' ? fallback : undefined))
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const headers = new Headers(init.headers)
        const body = JSON.parse(init.body)
        const label = headers.get('authorization')?.replace('Bearer ', '') || ''
        sent.push({ host: new URL(url).hostname, model: body.model, key: label, stream: body.stream === true })
        return sse(frames(label, body.model))
    })
    const primary = channels[0]
    const initial = channelManager.getChannelKey(primary)
    const baseOptions = {
        apiKey: initial.key,
        baseUrl: primary.baseUrl,
        keyIndex: initial.keyIndex,
        apiInterface: 'responses',
        adapterType: 'openai',
        enableTools: false
    }
    const initialClient = await LlmService.createClient(baseOptions)
    return { sent, primary, baseOptions, initialClient }
}

function run(env) {
    let trace
    const promise = delegateRequest({
        source: 'chat',
        initialChannel: env.primary,
        initialClient: env.initialClient,
        clientBaseOptions: env.baseOptions,
        initialModel: MAIN,
        userMessage: { role: 'user', content: [{ type: 'text', text: 'offline probe' }] },
        requestOptions: { stream: true, model: MAIN },
        testMode: true,
        recordChatStreamUsage: true,
        onRouteTrace: value => {
            trace = value
        }
    })
    return { promise, getTrace: () => trace }
}

test('普通 Responses 空流：原地重试后用下一把 Key 成功', async t => {
    const primary = {
        ...channel('primary', 99),
        strategy: 'failover',
        apiKeys: [
            { key: 'fixture-key-first', name: 'First' },
            { key: 'fixture-key-disabled', enabled: false },
            { key: 'fixture-key-second', name: 'Second' }
        ]
    }
    const env = await setup(t, {
        channels: [primary, channel('next', 100), channel('last', 105)],
        frames: label => responsesFrames(label === 'fixture-key-second' ? 'second key reply' : '')
    })
    const { promise, getTrace } = run(env)
    const result = await promise

    assert.equal(result.response.contents[0].text, 'second key reply')
    assert.deepEqual(
        env.sent.map(item => item.key),
        ['fixture-key-first', 'fixture-key-first', 'fixture-key-second']
    )
    assert.ok(env.sent.every(item => item.host === 'offline.invalid' && item.stream))
    const trace = getTrace()
    assert.equal(trace.keyIndex, 2)
    assert.equal(trace.channelSwitched, false)
    assert.equal(trace.fallbackUsed, false)
    assert.deepEqual(
        trace.switchChain.filter(step => step.type === 'key').map(step => [step.fromKey, step.toKey]),
        [[1, 3]]
    )
    assert.equal(trace.switchChain.at(-1).type, 'success')
})

test('普通 Responses 空流：同模型低优先级渠道优先于备用模型', async t => {
    const primary = {
        ...channel('primary', 99),
        strategy: 'failover',
        apiKeys: ['fixture-key-first', { key: 'fixture-key-second' }]
    }
    const next = { ...channel('next', 100), strategy: 'failover', apiKeys: ['fixture-key-next'] }
    const last = { ...channel('last', 105), strategy: 'failover', apiKeys: ['fixture-key-last'] }
    const env = await setup(t, {
        channels: [primary, last, next],
        frames: label => responsesFrames(label === 'fixture-key-next' ? 'lower priority reply' : '')
    })
    const { promise, getTrace } = run(env)
    const result = await promise

    assert.equal(result.response.contents[0].text, 'lower priority reply')
    assert.ok(env.sent.some(item => item.key === 'fixture-key-next'))
    assert.ok(!env.sent.some(item => item.key === 'fixture-key-last'))
    const trace = getTrace()
    assert.equal(trace.channelSwitched, true)
    assert.equal(trace.fallbackUsed, false)
    assert.equal(trace.usedChannel.name, 'next')
    assert.equal(trace.switchChain.find(step => step.type === 'channel')?.to, 'next')
})

test('普通 Responses 全渠道空流：主模型耗尽后使用备用模型', async t => {
    const primary = { ...channel('primary', 99), strategy: 'failover', apiKeys: ['fixture-key-first'] }
    const next = { ...channel('next', 100), strategy: 'failover', apiKeys: ['fixture-key-next'] }
    const backup = {
        ...channel('backup', 1, RESERVE),
        apiInterface: 'chat',
        strategy: 'failover',
        apiKeys: ['fixture-key-backup']
    }
    const env = await setup(t, {
        channels: [primary, next, backup],
        frames: (label, model) =>
            model === RESERVE
                ? [
                      { choices: [{ delta: { content: 'backup reply' }, finish_reason: 'stop' }] },
                      { choices: [], usage: { prompt_tokens: 33, completion_tokens: 4 } }
                  ]
                : responsesFrames('')
    })
    const { promise, getTrace } = run(env)
    const result = await promise

    assert.equal(result.response.contents[0].text, 'backup reply')
    const trace = getTrace()
    assert.equal(trace.fallbackUsed, true)
    assert.equal(trace.usedModel, RESERVE)
    assert.ok(env.sent.some(item => item.model === RESERVE))
    assert.equal(trace.switchChain.at(-1).type, 'success')
})

test('普通 Responses 只有推理和用量：不算成功，按空响应失败结算并保留用量', async t => {
    const primary = { ...channel('primary', 99), strategy: 'failover', apiKeys: ['fixture-key-first'] }
    const env = await setup(t, {
        channels: [primary],
        frames: () => responsesFrames('', { reasoning: true }),
        fallback: { enabled: false, models: [] }
    })
    const { promise, getTrace } = run(env)
    await assert.rejects(promise, /无有效响应/)
    assert.ok(env.sent.length >= 2)
    assert.ok(env.sent.every(item => item.key === 'fixture-key-first'))
    const trace = getTrace()
    assert.equal(trace.switchChain.at(-1).type, 'failure')
    assert.equal(trace.emptyUsage.prompt_tokens, 120)
})

test('普通 Responses 正常正文：只发一次，不触发重试或切换', async t => {
    const primary = {
        ...channel('primary', 99),
        strategy: 'failover',
        apiKeys: ['fixture-key-first', 'fixture-key-second']
    }
    const env = await setup(t, {
        channels: [primary, channel('next', 100)],
        frames: () => responsesFrames('normal reply')
    })
    const { promise, getTrace } = run(env)
    const result = await promise
    assert.equal(result.response.contents[0].text, 'normal reply')
    assert.equal(env.sent.length, 1)
    assert.equal(getTrace().switchChain.length, 2)
})
test('普通 Responses 纯空流失败不触发自动结清，真实 500 错误仍会结清', async () => {
    const { createBymFixture, event } = await import('./support/bymPromptCacheFixture.js')
    const fixture = providerFetch =>
        createBymFixture({
            directStream: true,
            channel: { apiInterface: 'responses' },
            ...(providerFetch ? { providerFetch } : {}),
            settings: {
                'features.autoCleanOnError': { enabled: true, notifyUser: true },
                'llm.fallback': { enabled: false, models: [], maxRetries: 0, emptyRetries: 0 }
            }
        })

    const empty = fixture()
    empty.state.forceDirectStream = true
    empty.state.sseFrames = [
        {
            type: 'response.completed',
            response: {
                status: 'completed',
                model: 'fixture-model',
                output: [],
                usage: { input_tokens: 88, output_tokens: 2 }
            }
        }
    ]
    let emptyNotices = 0
    const emptyEvent = event('A')
    emptyEvent.reply = async () => {
        emptyNotices++
    }
    await assert.rejects(empty.send({ skipStats: false, event: emptyEvent, stream: true }), /无有效响应/)
    assert.deepEqual([empty.clears.length, emptyNotices], [0, 0])
    assert.deepEqual([empty.usageRecords.length, empty.usageRecords[0].success], [1, false])
    assert.deepEqual(
        [empty.usageRecords[0].inputTokens, empty.usageRecords[0].outputTokens, empty.usageRecords[0].channelId],
        [88, 2, empty.channel.id]
    )

    const failed = fixture(async () => new Response('upstream boom', { status: 500 }))
    failed.state.forceDirectStream = true
    let errorNotices = 0
    const errorEvent = event('A')
    errorEvent.reply = async () => {
        errorNotices++
    }
    await assert.rejects(failed.send({ skipStats: false, event: errorEvent, stream: true }))
    assert.ok(failed.clears.length > 0)
    assert.equal(errorNotices, 1)
    assert.deepEqual([failed.usageRecords.length, failed.usageRecords[0].success], [1, false])
})

test('普通 Responses 空流之后遇到真实 500：仍按异常结清', async () => {
    const { createBymFixture, event } = await import('./support/bymPromptCacheFixture.js')
    const f = createBymFixture({
        directStream: true,
        channel: { apiInterface: 'responses' },
        alternativeChannels: [{ id: 'backup', name: 'backup', models: [RESERVE], apiInterface: 'chat' }],
        providerFetch: async (url, payload) => {
            if (payload.model === RESERVE) return new Response('upstream boom', { status: 500 })
            return new Response(
                `data: ${JSON.stringify({
                    type: 'response.completed',
                    response: {
                        status: 'completed',
                        model: MAIN,
                        output: [],
                        usage: { input_tokens: 64, output_tokens: 1 }
                    }
                })}\n\ndata: [DONE]\n\n`,
                { headers: { 'content-type': 'text/event-stream' } }
            )
        },
        settings: {
            'features.autoCleanOnError': { enabled: true, notifyUser: true },
            'llm.fallback': { enabled: true, models: [RESERVE], maxRetries: 1, emptyRetries: 0 }
        }
    })
    f.state.forceDirectStream = true
    let notices = 0
    const e = event('A')
    e.reply = async () => {
        notices++
    }
    await assert.rejects(f.send({ skipStats: false, event: e, stream: true }), /500/)
    assert.ok(f.clears.length > 0)
    assert.equal(notices, 1)
    assert.deepEqual([f.usageRecords.length, f.usageRecords[0].success], [1, false])
})
