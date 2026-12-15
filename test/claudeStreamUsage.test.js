import assert from 'node:assert/strict'
import test from 'node:test'
import { ClaudeClient } from '../src/core/adapters/claude/ClaudeClient.js'
import { createBymFixture, event } from './support/bymPromptCacheFixture.js'

const start = usage => ({
    type: 'message_start',
    message: { id: 'msg_test', model: 'fixture-claude', role: 'assistant', type: 'message', content: [], usage }
})
const delta = usage => ({ type: 'message_delta', delta: {}, usage })
const text = { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude answer' } }
const stop = { type: 'message_stop' }
const firstUsage = {
    input_tokens: 4,
    output_tokens: 1,
    cache_read_input_tokens: 33640,
    cache_creation_input_tokens: 58260
}

function fixture(usageFrames, { fallback = false } = {}) {
    const requests = []
    const claude = new ClaudeClient({ apiKey: 'offline-fixture', baseUrl: 'https://offline.invalid/v1' })
    claude.buildClaudeClientOptions = apiKey => ({
        apiKey,
        baseURL: 'https://offline.invalid',
        maxRetries: 0,
        fetch: async (url, init) => {
            assert.equal(new URL(url).pathname, '/v1/messages')
            requests.push(JSON.parse(init.body))
            return new Response(
                usageFrames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''),
                { headers: { 'content-type': 'text/event-stream' } }
            )
        }
    })
    const f = createBymFixture({
        settings: {
            'bym.enable': true,
            'bym.inheritPersonality': false,
            'bym.probability': 1,
            'render.mathFormula': false,
            'llm.fallback': { enabled: fallback, models: ['fixture-claude'], maxRetries: 1, emptyRetries: 0 }
        },
        directStream: true,
        channel: {
            adapterType: fallback ? 'openai' : 'claude',
            apiInterface: 'chat',
            advanced: { streaming: { enabled: true } }
        },
        alternativeChannels: fallback
            ? [{ id: 'fixture-claude', name: 'Offline Claude', adapterType: 'claude', models: ['fixture-claude'] }]
            : [],
        clientForChannel: channel => (channel?.adapterType === 'claude' ? claude : undefined)
    })
    f.state.jsonReply = () => Response.json({ error: { message: 'Offline primary failed' } }, { status: 400 })
    return { ...f, requests }
}

function columns({ inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, isEstimated }) {
    return { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, isEstimated }
}

test('ordinary Claude chat keeps cache counts from message_start and the latest valid cumulative output', async () => {
    const f = fixture([
        start(firstUsage),
        text,
        delta({ output_tokens: 12 }),
        delta({ output_tokens: 370, cache_read_input_tokens: null }),
        delta({ output_tokens: -1, cache_creation_input_tokens: 'invalid' }),
        stop
    ])
    const result = await f.send({ skipStats: false })
    assert.equal(result.response[0]?.text, 'Claude answer')
    assert.equal(f.requests.length, 1)
    assert.equal(f.requests[0].stream, true)
    assert.equal(f.usageRecords.length, 1)
    assert.deepEqual(columns(f.usageRecords[0]), {
        inputTokens: 4,
        outputTokens: 370,
        cacheReadTokens: 33640,
        cacheWriteTokens: 58260,
        isEstimated: false
    })
})

test('BYM Claude fallback keeps valid zero and updates cache counts from message_delta', async () => {
    const f = fixture(
        [
            start(firstUsage),
            text,
            delta({
                input_tokens: 0,
                output_tokens: 0,
                cache_read_input_tokens: 91900,
                cache_creation_input_tokens: 0
            }),
            stop
        ],
        { fallback: true }
    )
    const group = Object.create({ getChatHistory: async () => [] })
    const replies = []
    await f.runBym({ ...event('fixture-user'), isGroup: true, msg: 'hello', message_id: 'current', group }, t =>
        replies.push(t)
    )
    assert.deepEqual(replies, ['Claude answer'])
    assert.equal(f.wires.length, 2)
    assert.equal(f.requests.length, 1)
    assert.equal(f.usageRecords.length, 1)
    const [record] = f.usageRecords
    assert.equal(record.channelId, 'fixture-claude')
    assert.equal(record.fallbackUsed, true)
    assert.equal(record.stream, true)
    assert.deepEqual(columns(record), {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 91900,
        cacheWriteTokens: 0,
        isEstimated: false
    })
})

test('missing Claude completion usage retains real input and cache but estimates output', async () => {
    const f = fixture([start(firstUsage), text, delta(undefined), stop])
    const result = await f.send({ skipStats: false })
    assert.equal(result.response[0]?.text, 'Claude answer')
    assert.equal(f.usageRecords.length, 1)
    const [record] = f.usageRecords
    assert.deepEqual([record.inputTokens, record.cacheReadTokens, record.cacheWriteTokens], [4, 33640, 58260])
    assert.equal(record.isEstimated, true)
    assert.ok(record.outputTokens > 1)
})

test('Claude stream without usage still returns text and relies on estimation', async () => {
    const f = fixture([start(undefined), text, delta(undefined), stop])
    const result = await f.send({ skipStats: false })
    assert.equal(result.response[0]?.text, 'Claude answer')
    const [record] = f.usageRecords
    assert.equal(record.isEstimated, true)
    assert.equal(record.cacheReadTokens, 0)
    assert.equal(record.cacheWriteTokens, 0)
})
