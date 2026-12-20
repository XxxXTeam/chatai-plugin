import assert from 'node:assert/strict'
import test from 'node:test'
import { formatUsageSwitchChain } from '../src/services/stats/UsageSwitchChain.js'
import { createBymFixture, event } from './support/bymPromptCacheFixture.js'

const usage = {
    prompt_tokens: 11200,
    completion_tokens: 12,
    prompt_tokens_details: { cached_tokens: 9200, cache_creation_tokens: 101 }
}
const retryMarker = 'offline sensitive provider error marker'

function fixture(channel = {}, options = {}) {
    return createBymFixture({
        settings: {
            'bym.enable': true,
            'bym.inheritPersonality': false,
            'bym.probability': 1,
            'render.mathFormula': false
        },
        channel: { apiInterface: 'chat', ...channel },
        sdkFetch: true,
        ...options
    })
}

function groupEvent() {
    return { ...event('fixture-user'), isGroup: true, msg: 'hello', message_id: 'current' }
}

test('usage switch chain only renders known route fields and keeps one-based key labels', () => {
    const raw = { message: retryMarker }
    raw.cycle = raw
    assert.equal(
        formatUsageSwitchChain([
            { type: 'init', channel: 'Route A' },
            { type: 'unexpected', raw }
        ]),
        null
    )
    assert.deepEqual(
        formatUsageSwitchChain([
            { type: 'init', channel: 'Route A' },
            { type: 'key', channel: 'Route A', fromKey: 1, toKey: 2, reason: 'quota', raw },
            { type: 'channel', from: 'Route A', to: 'Route B', reason: 'server' },
            { type: 'fallback', model: 'candidate', reason: raw },
            { type: 'unmanaged', model: 'original' },
            { type: 'failure', model: 'original', reason: retryMarker, raw }
        ]),
        [
            '初始: Route A',
            'Key切换: Route A #1->#2 (quota)',
            '渠道切换: Route A->Route B (server)',
            '备选模型: candidate @ 无渠道 (无可用渠道)',
            '无渠道直发: original',
            '失败: 无渠道 @ original (unknown)'
        ]
    )
})

function providerError() {
    return Response.json({ error: { message: retryMarker } }, { status: 400 })
}

function providerReply(text, model = 'fixture-model', reportedUsage = usage) {
    return Response.json({
        id: 'offline-chat',
        model,
        choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
        ...(reportedUsage ? { usage: reportedUsage } : {})
    })
}

for (const source of ['chat', 'bym']) {
    test(`${source} call-chain outcome matches a row whose provider text was filtered`, async () => {
        const f = fixture()
        f.state.providerFetch = () =>
            providerReply('{"user_id":"fixture","nickname":"Offline","message":"tool result"}')
        if (source === 'bym') {
            await f.runBym(groupEvent(), () => assert.fail('filtered text must not be delivered'))
        } else {
            const result = await f.send({ skipStats: false, debugMode: true })
            assert.equal(result.response.length, 0)
            assert.deepEqual(structuredClone(result.debugInfo.switchChain), f.usageRecords[0].switchChain)
        }
        assert.equal(f.wires.length, 1)
        assert.equal(f.usageRecords.length, 1)
        assert.equal(f.usageRecords[0].success, false)
        assert.match(f.usageRecords[0].switchChain.at(-1), /^失败: .*无可用回复/)
    })

    test(`${source} keeps one successful usage row and a readable chain after an HTTP failure`, async () => {
        const f = fixture()
        f.state.providerFetch = (_payload, attempt) =>
            attempt === 1 ? providerError() : providerReply('retried reply')
        const replies = []
        if (source === 'bym') {
            assert.equal(await f.runBym(groupEvent(), text => replies.push(text)), true)
        } else {
            const result = await f.send({ skipStats: false, debugMode: true })
            replies.push(result.response[0].text)
            assert.deepEqual(structuredClone(result.debugInfo.switchChain), f.usageRecords[0].switchChain)
        }
        assert.deepEqual(replies, ['retried reply'])
        assert.deepEqual(
            f.wires.map(wire => [wire.model, wire.stream]),
            [
                ['fixture-model', false],
                ['fixture-model', false]
            ]
        )
        assert.equal(f.usageRecords.length, 1)
        const [r] = f.usageRecords
        assert.deepEqual(
            [r.source, r.success, r.retryCount, r.inputTokens, r.outputTokens, r.cacheReadTokens],
            [source, true, 1, 11200, 12, 9200]
        )
        assert.deepEqual(r.switchChain, [
            '初始: Offline BYM @ fixture-model',
            '重试: Offline BYM #1 (client)',
            '成功: Offline BYM @ fixture-model'
        ])
    })

    test(`${source} keeps one terminal failure row with actual provider text but not in the switch chain`, async () => {
        const f = fixture()
        f.state.providerFetch = payload => {
            assert.ok(JSON.stringify(payload.messages).includes(retryMarker))
            return providerError()
        }
        if (source === 'bym') {
            assert.equal(
                await f.runBym({ ...groupEvent(), msg: retryMarker }, () => assert.fail('must not post a reply')),
                false
            )
        } else {
            await assert.rejects(f.send({ skipStats: false, message: retryMarker }), { status: 400 })
        }
        assert.equal(f.wires.length, 2)
        assert.equal(f.usageRecords.length, 1)
        const [r] = f.usageRecords
        assert.deepEqual(
            [r.source, r.success, r.channelId, r.requestedModel, r.stream, r.retryCount],
            [source, false, f.channel.id, 'fixture-model', false, 1]
        )
        assert.equal(r.error, `400 ${retryMarker}`)
        assert.ok(!JSON.stringify(r.switchChain).includes(retryMarker))
        assert.deepEqual(r.switchChain, [
            '初始: Offline BYM @ fixture-model',
            '重试: Offline BYM #1 (client)',
            '渠道耗尽: fixture-model (1/1)',
            '失败: Offline BYM @ fixture-model (client)'
        ])
    })
}

for (const success of [true, false]) {
    test(`BYM attributes the terminal row to the routed fallback (success=${success})`, async () => {
        const f = fixture(
            {},
            {
                alternativeChannels: [
                    {
                        id: 'fixture-reserve',
                        name: 'Offline Reserve',
                        models: ['reserve-model'],
                        overrides: { modelMapping: { 'reserve-model': 'wire-reserve' } }
                    }
                ]
            }
        )
        f.settings['llm.fallback'] = { enabled: true, models: ['reserve-model'], maxRetries: 1, emptyRetries: 0 }
        f.state.providerFetch = payload =>
            payload.model === 'wire-reserve' && success
                ? providerReply('fallback reply', 'reported-reserve')
                : providerError()
        assert.equal(await f.runBym(groupEvent(), () => {}), success)
        assert.deepEqual(
            f.wires.map(wire => wire.model),
            success
                ? ['fixture-model', 'fixture-model', 'wire-reserve']
                : ['fixture-model', 'fixture-model', 'wire-reserve', 'wire-reserve']
        )
        assert.equal(f.usageRecords.length, 1)
        const [r] = f.usageRecords
        assert.deepEqual(
            [r.channelId, r.model, r.reportedModel, r.fallbackUsed, r.channelSwitched, r.previousChannelId],
            [
                'fixture-reserve',
                success ? 'reported-reserve' : 'wire-reserve',
                success ? 'reported-reserve' : null,
                true,
                true,
                f.channel.id
            ]
        )
        assert.ok(r.switchChain.includes('备选模型: reserve-model @ Offline Reserve (路由选择)'))
        assert.equal(
            r.switchChain.at(-1),
            success ? '成功: Offline Reserve @ wire-reserve' : '失败: Offline Reserve @ wire-reserve (client)'
        )
    })
}

test('BYM does not attribute a compatibility resend to a fallback with no usable channel', async () => {
    const f = fixture(
        {},
        {
            alternativeChannels: [{ id: 'unrelated-channel', name: 'Unrelated', models: ['unrelated'] }]
        }
    )
    f.settings['llm.fallback'] = { enabled: true, models: ['missing-model'], maxRetries: 1, emptyRetries: 0 }
    f.state.providerFetch = (_payload, attempt) =>
        attempt <= 2 ? providerError() : providerReply('compatibility reply')
    const replies = []
    const result = await f.runBym(groupEvent(), text => replies.push(text))
    assert.equal(result, true, String(f.state.bymError))
    assert.deepEqual(replies, ['compatibility reply'])
    assert.deepEqual(
        f.wires.map(wire => wire.model),
        ['fixture-model', 'fixture-model', 'fixture-model']
    )
    assert.equal(f.usageRecords.length, 1)
    const [r] = f.usageRecords
    assert.deepEqual(
        [r.channelId, r.requestedModel, r.fallbackUsed, r.channelSwitched],
        [f.channel.id, 'fixture-model', false, false]
    )
    assert.deepEqual(r.switchChain.slice(-3), [
        '备选模型: missing-model @ 无渠道 (无可用渠道)',
        '复用初始客户端: Offline BYM @ fixture-model',
        '成功: Offline BYM @ fixture-model'
    ])
})

for (const [source, reportedUsage] of [
    ['chat', usage],
    ['bym', usage],
    ['chat', null],
    ['bym', null]
]) {
    test(`${source} keeps successful model settlement when context rejects (usage=${Boolean(reportedUsage)})`, async t => {
        const f = fixture()
        const contextError = new Error('offline context update rejected')
        const updateContext = t.mock.method(f.contextManager, 'updateContext', async () => {
            throw contextError
        })
        f.state.providerFetch = () =>
            providerReply(
                'This reply is long enough to require updating the conversation context.',
                'fixture-model',
                reportedUsage
            )
        const deliveries = []
        const reply = text => deliveries.push(text)
        const e = { ...groupEvent(), reply }
        if (source === 'bym') {
            assert.equal(await f.runBym(e, reply), false)
            assert.equal(f.state.bymError, contextError)
        } else {
            await assert.rejects(f.send({ event: e, skipStats: false }), error => error === contextError)
        }
        assert.equal(updateContext.mock.callCount(), 1)
        assert.deepEqual(deliveries, [])
        assert.deepEqual(
            f.wires.map(wire => [wire.model, wire.stream]),
            [['fixture-model', false]]
        )
        assert.equal(f.usageRecords.length, 1)
        const [r] = f.usageRecords
        assert.equal(r.switchChain.at(-1), '成功: Offline BYM @ fixture-model')
        assert.deepEqual(
            [r.source, r.success, r.error, r.stream, r.retryCount, r.isEstimated],
            [source, true, null, false, 0, !reportedUsage]
        )
        assert.deepEqual(
            [r.inputTokens, r.outputTokens, r.cacheReadTokens, r.cacheWriteTokens],
            reportedUsage ? [11200, 12, 9200, 101] : [7, 3, 0, 0]
        )
    })
}

test('BYM still records a failure if chat throws before model settlement', async t => {
    const f = fixture()
    const initError = new Error('offline context init failed')
    t.mock.method(f.contextManager, 'init', () => {
        throw initError
    })
    const deliveries = []
    assert.equal(await f.runBym(groupEvent(), text => deliveries.push(text)), false)
    assert.equal(f.state.bymError, initError)
    assert.deepEqual(deliveries, [])
    assert.equal(f.wires.length, 0)
    assert.equal(f.usageRecords.length, 1)
    const [r] = f.usageRecords
    assert.deepEqual([r.source, r.success, r.error, r.switchChain], ['bym', false, initError.message, null])
})

test('BYM does not record an API failure or resend after QQ delivery rejects', async () => {
    const f = fixture()
    f.state.providerFetch = () => providerReply('delivery test')
    let deliveries = 0
    assert.equal(
        await f.runBym(groupEvent(), async text => {
            assert.equal(text, 'delivery test')
            deliveries++
            throw new Error('offline QQ delivery rejected')
        }),
        false
    )
    assert.equal(deliveries, 1)
    assert.equal(f.wires.length, 1)
    assert.equal(f.usageRecords.length, 1)
    const [r] = f.usageRecords
    assert.equal(r.success, true)
    assert.equal(r.inputTokens, 11200)
    assert.equal(r.switchChain?.at(-1), '成功: Offline BYM @ fixture-model')
})
