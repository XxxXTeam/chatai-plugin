import './support/bymOfflinePreload.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'

globalThis.logger = { debug() {}, info() {}, warn() {}, error() {} }
const { default: config } = await import('../config/config.js')
const { channelManager } = await import('../src/services/llm/ChannelManager.js')
const { delegateRequest } = await import('../src/services/llm/LlmDelegator.js')
const { LlmService } = await import('../src/services/llm/LlmService.js')
const MAIN = 'http-main'
const BACKUP = 'http-backup'
const messages = { 400: 'Upstream request failed', 403: 'Permission denied' }
const ch = (id, priority, model = MAIN, keys = [id]) => ({
    id,
    name: id,
    priority,
    models: [model],
    enabled: true,
    baseUrl: `https://${id}.offline.invalid/v1`,
    adapterType: 'openai',
    apiInterface: 'responses',
    strategy: 'failover',
    apiKeys: keys.map(key => ({ key: `fixture-${key}` }))
})
const ok = () =>
    new Response(
        [
            { type: 'response.output_text.delta', delta: 'recovered' },
            {
                type: 'response.completed',
                response: { status: 'completed', output: [], usage: { input_tokens: 8, output_tokens: 2 } }
            }
        ]
            .map(frame => `data: ${JSON.stringify(frame)}\n\n`)
            .join(''),
        { headers: { 'content-type': 'text/event-stream' } }
    )

async function setup(
    t,
    { status, bym = false, channels, successKey, enabled = true, lockChannel = false, controller, abortAt }
) {
    const sent = []
    const fallback = { enabled, models: [BACKUP], maxRetries: 3, retryDelay: 1, retryJitter: 0 }
    t.mock.method(channelManager, 'init', async () => {})
    t.mock.property(channelManager, 'channels', new Map(channels.map(channel => [channel.id, channel])))
    t.mock.method(config, 'get', key => (key === 'llm.fallback' ? fallback : undefined))
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        const body = JSON.parse(init.body)
        const key = new Headers(init.headers).get('authorization')
        sent.push({ url: String(url), key, model: body.model })
        if (abortAt === sent.length) controller.abort(new Error('fixture aborted'))
        if (key === `Bearer fixture-${successKey}`) return ok()
        return Response.json({ error: { message: messages[status] } }, { status })
    })
    const primary = channels[0]
    const initial = channelManager.getChannelKey(primary)
    const baseOptions = {
        apiKey: initial.key,
        keyIndex: initial.keyIndex,
        baseUrl: primary.baseUrl,
        adapterType: 'openai',
        apiInterface: 'responses',
        enableTools: false
    }
    const initialClient = await LlmService.createClient(baseOptions)
    let trace
    return {
        sent,
        run: () =>
            delegateRequest({
                source: bym ? 'bym' : 'chat',
                isBym: bym,
                initialChannel: primary,
                initialClient,
                clientBaseOptions: baseOptions,
                initialModel: MAIN,
                userMessage: { role: 'user', content: [{ type: 'text', text: 'offline HTTP probe' }] },
                requestOptions: { model: MAIN, stream: true },
                signal: controller?.signal,
                testMode: true,
                lockChannel,
                onRouteTrace: value => {
                    trace = value
                }
            }),
        trace: () => trace
    }
}
const repeat = (value, count = 4) => Array(count).fill(value)
const keys = env => env.sent.map(item => item.key.replace('Bearer fixture-', ''))

for (const status of [400, 403])
    for (const bym of [false, true]) {
        const label = `${bym ? 'BYM' : '普通'} HTTP ${status}`
        test(`${label}: 有限原地预算→下一可用Key→priority同精确模型渠道→备用`, async t => {
            const primary = ch('primary', 99, MAIN, ['first', 'second'])
            primary.apiKeys.splice(1, 0, { key: 'fixture-disabled', enabled: false })
            const env = await setup(t, {
                status,
                bym,
                channels: [
                    primary,
                    ch('last', 105),
                    ch('backup', 1, BACKUP),
                    ch('next', 100),
                    ch('wrong', 2, MAIN + '-suffix')
                ],
                successKey: 'backup'
            })
            const result = await env.run()
            assert.equal(result.response.contents[0].text, 'recovered')
            assert.deepEqual(keys(env), [
                ...repeat('first'),
                ...repeat('second'),
                ...repeat('next'),
                ...repeat('last'),
                'backup'
            ])
            assert.deepEqual(
                env.sent.map(item => new URL(item.url).hostname),
                [
                    ...repeat('primary.offline.invalid', 8),
                    ...repeat('next.offline.invalid'),
                    ...repeat('last.offline.invalid'),
                    'backup.offline.invalid'
                ]
            )
            assert.ok(env.sent.every(item => new URL(item.url).pathname === '/v1/responses'))
            assert.deepEqual(
                env.sent.map(item => item.model),
                [...repeat(MAIN, 16), BACKUP]
            )
            assert.equal(env.trace().fallbackUsed, true)
        })
        test(`${label}: 单Key且禁用备用仍必须尝试同模型渠道`, async t => {
            const env = await setup(t, {
                status,
                bym,
                enabled: false,
                channels: [ch('single', 99), ch('next', 100), ch('backup', 1, BACKUP)],
                successKey: 'next'
            })
            await env.run()
            assert.deepEqual(keys(env), [...repeat('single'), 'next'])
            assert.equal(env.trace().fallbackUsed, false)
        })
        test(`${label}: 所有路由失败含备用均有限且保留原文`, async t => {
            const env = await setup(t, {
                status,
                bym,
                channels: [ch('single', 99), ch('next', 100), ch('backup', 1, BACKUP)]
            })
            await assert.rejects(env.run(), new RegExp(messages[status]))
            assert.deepEqual(keys(env), [...repeat('single'), ...repeat('next'), ...repeat('backup')])
        })
        test(`${label}: 锁渠道不得切Key/渠道/模型`, async t => {
            const env = await setup(t, {
                status,
                bym,
                lockChannel: true,
                channels: [ch('locked', 99, MAIN, ['first', 'second']), ch('next', 100), ch('backup', 1, BACKUP)]
            })
            await assert.rejects(env.run(), new RegExp(messages[status]))
            assert.deepEqual(keys(env), repeat('first'))
        })
        test(`${label}: abort 后不再发送`, async t => {
            const env = await setup(t, {
                status,
                bym,
                controller: new AbortController(),
                abortAt: 1,
                channels: [ch('abort', 99), ch('next', 100), ch('backup', 1, BACKUP)]
            })
            await assert.rejects(env.run(), /fixture aborted/)
            assert.equal(env.sent.length, 1)
        })
    }

test('HTTP 403 工具副作用开始后不重放、不换路', async t => {
    const { OpenAIClient } = await import('../src/core/adapters/openai/OpenAIClient.js')
    let executions = 0
    const sent = []
    const primary = ch('tools', 99)
    const client = new OpenAIClient({
        apiKey: 'fixture-tools',
        baseUrl: primary.baseUrl,
        apiInterface: 'chat',
        tools: [
            {
                name: 'get_fixture_echo',
                description: 'offline echo',
                parameters: { type: 'object', properties: {} },
                async run() {
                    executions++
                    return { content: [{ type: 'text', text: 'effect' }] }
                }
            }
        ],
        historyManager: { getHistory: async () => [], saveHistory: async () => {} }
    })
    const sdkOptions = client.buildOpenAIClientOptions.bind(client)
    client.buildOpenAIClientOptions = (...args) => ({
        ...sdkOptions(...args),
        maxRetries: 0,
        fetch: async (url, init) => {
            sent.push({ url: String(url), body: JSON.parse(init.body) })
            if (sent.length > 1) return Response.json({ error: { message: messages[403] } }, { status: 403 })
            return new Response(
                `data: ${JSON.stringify({
                    id: 'fixture-tool',
                    object: 'chat.completion.chunk',
                    model: MAIN,
                    choices: [
                        {
                            index: 0,
                            delta: {
                                tool_calls: [
                                    {
                                        index: 0,
                                        id: 'call_fixture',
                                        type: 'function',
                                        function: { name: 'get_fixture_echo', arguments: '{}' }
                                    }
                                ]
                            },
                            finish_reason: 'tool_calls'
                        }
                    ]
                })}\n\ndata: [DONE]\n\n`,
                { headers: { 'content-type': 'text/event-stream' } }
            )
        }
    })
    t.mock.method(channelManager, 'init', async () => {})
    t.mock.property(
        channelManager,
        'channels',
        new Map([primary, ch('next', 100), ch('backup', 1, BACKUP)].map(c => [c.id, c]))
    )
    t.mock.method(config, 'get', key =>
        key === 'llm.fallback' ? { enabled: true, models: [BACKUP], maxRetries: 3 } : undefined
    )
    await assert.rejects(
        delegateRequest({
            source: 'chat',
            initialChannel: primary,
            initialClient: client,
            initialModel: MAIN,
            clientBaseOptions: { keyIndex: 0 },
            testMode: true,
            userMessage: { role: 'user', content: [{ type: 'text', text: 'offline tool' }] },
            requestOptions: { model: MAIN, stream: true, toolApprovalMode: 'auto' }
        }),
        /Permission denied/
    )
    assert.equal(executions, 1)
    assert.equal(sent.length, 2)
    assert.ok(sent.every(item => new URL(item.url).hostname === 'tools.offline.invalid'))
})

test('HTTP 换路仅限当前请求，下一请求仍由原首选及冷却策略选路', async t => {
    const channels = [ch('preferred', 99), ch('next', 100)]
    const env = await setup(t, { status: 400, channels, successKey: 'next', enabled: false })
    await env.run()
    // 沿用真实管理器的错误冷却；恢复后原首选仍生效。
    assert.equal(channelManager.getBestChannel(MAIN).id, 'next')
    channelManager.resetChannelError('preferred')
    assert.equal(channelManager.getBestChannel(MAIN).id, 'preferred')
    // 单请求内错误上报没有改优先级/配置，也没有把局部已试集合持久化成下一请求排除集。
    assert.deepEqual(
        channels.map(channel => channel.priority),
        [99, 100]
    )
    assert.deepEqual(
        channels.map(channel => channel.enabled),
        [true, true]
    )
    const before = env.sent.length
    await env.run()
    assert.equal(keys(env)[before], 'preferred')
})

test('BYM 业务最终失败统计保留 HTTP 状态且只结算一次', async () => {
    const { createBymFixture, event } = await import('./support/bymPromptCacheFixture.js')
    const f = createBymFixture({
        directStream: true,
        channel: { apiInterface: 'responses' },
        providerFetch: async () => Response.json({ error: { message: messages[403] } }, { status: 403 }),
        settings: { 'llm.fallback': { enabled: false, models: [], maxRetries: 3, retryDelay: 1 } }
    })
    f.state.forceDirectStream = true
    await assert.rejects(
        f.send({ skipStats: false, event: event('A'), stream: true, mode: 'bym', source: 'bym' }),
        /Permission denied/
    )
    assert.equal(f.usageRecords.length, 1)
    assert.equal(f.usageRecords[0].success, false)
    // 此 PR 只约束路由与结算；管理员错误正文由独立统计 PR 验证。
    assert.match(f.usageRecords[0].error, /^403\b/)
})
