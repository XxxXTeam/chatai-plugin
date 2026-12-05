import assert from 'node:assert/strict'
import test from 'node:test'
import { createBymFixture, event } from './support/bymPromptCacheFixture.js'

const usage = {
    prompt_tokens: 11000,
    completion_tokens: 12,
    prompt_tokens_details: { cached_tokens: 9000, cache_creation_tokens: 100 }
}

function fixture(stream, channel = {}) {
    return createBymFixture({
        settings: {
            'bym.enable': true,
            'bym.inheritPersonality': false,
            'bym.probability': 1,
            'render.mathFormula': false
        },
        channel: { apiInterface: 'chat', advanced: { streaming: { enabled: stream } }, ...channel }
    })
}

function groupEvent() {
    // A prototype method behaves like the framework object and stays out of request snapshots.
    const group = Object.create({
        getChatHistory: async () => [{ message_id: 'earlier', message: [{ type: 'text', text: 'Earlier chat' }] }]
    })
    return { ...event('fixture-user'), isGroup: true, msg: 'hello', message_id: 'current', group }
}

for (const { stream, reportedUsage, reply } of [
    { stream: true, reportedUsage: usage, reply: 'hello world' },
    { stream: true, reportedUsage: null, reply: 'hello world' },
    { stream: false, reportedUsage: usage, reply: 'OK' }
]) {
    test(`BYM records one API call (stream=${stream}, usage=${Boolean(reportedUsage)})`, async () => {
        const f = fixture(stream)
        f.state.chatUsage = reportedUsage
        const replies = []
        assert.equal(await f.runBym(groupEvent(), text => replies.push(text)), true)
        assert.deepEqual(replies, [reply])
        assert.equal(f.wires.length, 1)
        assert.equal(f.wires[0].stream, stream)
        if (stream) assert.deepEqual(f.wires[0].stream_options, { include_usage: true })
        assert.equal(f.usageRecords.length, 1, 'ChatService must not write a second row')
        const [record] = f.usageRecords
        const {
            stream: recordedStream,
            source,
            channelId,
            inputTokens,
            outputTokens,
            cacheReadTokens,
            cacheWriteTokens,
            isEstimated
        } = record
        assert.deepEqual(
            { source, channelId, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, isEstimated },
            {
                source: 'bym',
                channelId: f.channel.id,
                inputTokens: reportedUsage ? 11000 : 7,
                outputTokens: reportedUsage ? 12 : 3,
                cacheReadTokens: reportedUsage ? 9000 : 0,
                cacheWriteTokens: reportedUsage ? 100 : 0,
                isEstimated: !reportedUsage
            }
        )
        assert.equal(recordedStream, stream)
    })
}

test('normal chat records the existing OpenAI terminal usage without changing its reply', async () => {
    const f = fixture(true)
    f.state.chatUsage = usage
    const result = await f.send({ skipStats: false })
    assert.equal(
        result.response
            .filter(c => c.type === 'text')
            .map(c => c.text)
            .join(''),
        'hello world'
    )
    assert.equal(f.usageRecords.length, 1)
    const record = f.usageRecords[0]
    assert.deepEqual(
        [
            record.source,
            record.inputTokens,
            record.outputTokens,
            record.cacheReadTokens,
            record.isEstimated,
            record.stream
        ],
        ['chat', 11000, 12, 9000, false, true]
    )
})

for (const [label, details, expected] of [
    ['NewAPI cache_write_tokens', { cache_write_tokens: 7723 }, 7723],
    ['existing normalized counter takes precedence', { cache_write_tokens: 7723, cache_creation_tokens: 100 }, 100],
    ['malformed cache write count is ignored', { cache_write_tokens: { toString: null, valueOf: null } }, 0]
]) {
    test(`BYM OpenAI stream: ${label}`, async () => {
        const f = fixture(true)
        f.state.chatUsage = {
            prompt_tokens: 7726,
            completion_tokens: 4,
            prompt_tokens_details: details
        }
        const replies = []
        assert.equal(await f.runBym(groupEvent(), text => replies.push(text)), true)
        assert.deepEqual(replies, ['hello world'])
        assert.equal(f.usageRecords.length, 1)
        const r = f.usageRecords[0]
        assert.deepEqual(
            [r.inputTokens, r.outputTokens, r.cacheWriteTokens, r.cacheWriteCount, r.isEstimated, r.stream],
            [7726, 4, expected, expected > 0 ? 1 : 0, false, true]
        )
    })
}
