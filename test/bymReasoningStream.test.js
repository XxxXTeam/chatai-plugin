import assert from 'node:assert/strict'
import test from 'node:test'
import { createBymFixture, event } from './support/bymPromptCacheFixture.js'

const reasoning = 'private fixture reasoning'
const reasoningFrame = { choices: [{ delta: { reasoning_content: reasoning } }] }
const textFrame = content => ({ choices: [{ delta: { content } }] })
const stopFrame = { choices: [{ delta: {}, finish_reason: 'stop' }] }
const usageFrame = { choices: [], usage: { prompt_tokens: 10, completion_tokens: 3, total_tokens: 13 } }
const noResponseMessage = '模型 fixture-model 无有效响应'

function fixture(...attempts) {
    let attempt = 0
    return createBymFixture({
        channel: { apiInterface: 'chat', advanced: { streaming: { enabled: true } } },
        settings: {
            'features.autoCleanOnError': { enabled: true },
            'llm.fallback': { enabled: false, models: [], maxRetries: 1, emptyRetries: 0, enableKeyRotation: false }
        },
        providerFetch(url, payload) {
            assert.equal(url.href, 'http://offline.invalid/v1/chat/completions')
            assert.equal(payload.stream, true)
            const frames = attempts[Math.min(attempt++, attempts.length - 1)]
            const body = [...frames, stopFrame, usageFrame].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')
            return new Response(body + 'data: [DONE]\n\n', {
                headers: { 'content-type': 'text/event-stream' }
            })
        }
    })
}

function assertReply(result, text) {
    assert.deepEqual(structuredClone(result.response), [{ type: 'text', text }])
}

function observeReplies() {
    const replies = []
    return {
        replies,
        options: { mode: 'bym', event: { ...event('SENDER_A'), reply: (...args) => replies.push(args) } }
    }
}

test('BYM mode returns only visible text from a Chat Completions SSE stream', async () => {
    const f = fixture([reasoningFrame, textFrame(' hello '), textFrame('world ')])
    // Leave the stats source at its default: the request mode must drive filtering.
    assertReply(await f.send({ mode: 'bym' }), ' hello world ')
    assert.equal(f.wires.length, 1)
})

test('BYM also ignores reasoning_delta chunks from the adapter boundary', async t => {
    const f = fixture([textFrame('hello world')])
    const streamMessage = f.realClient.streamMessage.bind(f.realClient)
    // The OpenAI direct stream emits terminal reasoning, not reasoning_delta.
    t.mock.method(f.realClient, 'streamMessage', async function* (...args) {
        yield { type: 'reasoning_delta', text: 'private fixture delta' }
        yield* await streamMessage(...args)
    })
    assertReply(await f.send({ mode: 'bym' }), 'hello world')
    assert.equal(f.wires.length, 1)
})

for (const [label, frames] of [
    ['only reasoning', [reasoningFrame]],
    ['only whitespace', [textFrame(' \t\n'.repeat(4))]]
]) {
    test(`BYM with ${label} rejects after retries without clearing the conversation or notifying`, async () => {
        const f = fixture(frames, frames, [textFrame('next visible answer')])
        const { replies, options } = observeReplies()
        await assert.rejects(f.send(options), { message: noResponseMessage })
        assert.equal(f.wires.length, 2)
        assert.deepEqual({ clears: f.clears, replies, saves: f.saves }, { clears: [], replies: [], saves: [] })
        assertReply(await f.send(options), 'next visible answer')
        assert.equal(f.wires.length, 3)
    })
}

const upstreamError = { message: noResponseMessage, code: 'EMPTY_BYM_DIRECT_STREAM' }
const emptyAttempt = [reasoningFrame]
const errorAttempt = [{ error: upstreamError }]
for (const [label, attempts] of [
    ['after an empty stream', [emptyAttempt, errorAttempt]],
    ['before an empty stream', [errorAttempt, emptyAttempt]]
]) {
    test(`an upstream BYM stream error ${label} still clears the conversation and notifies`, async () => {
        const f = fixture(...attempts)
        const { replies, options } = observeReplies()
        await assert.rejects(f.send(options), upstreamError)
        assert.equal(f.wires.length, 2)
        assert.ok(f.clears.some(([operation]) => operation === 'history'))
        assert.equal(replies.length, 1)
    })
}

test('BYM returns a visible answer on retry after an empty stream', async () => {
    const f = fixture(emptyAttempt, [textFrame('visible on retry')])
    const { replies, options } = observeReplies()
    assertReply(await f.send(options), 'visible on retry')
    assert.equal(f.wires.length, 2)
    assert.deepEqual({ clears: f.clears, replies }, { clears: [], replies: [] })
})

test('ordinary direct streaming still returns visible text', async () => {
    const f = fixture([textFrame('hello world')])
    assertReply(await f.send(), 'hello world')
    assert.equal(f.wires.length, 1)
})
