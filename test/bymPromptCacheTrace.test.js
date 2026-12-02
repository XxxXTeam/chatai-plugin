import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import test from 'node:test'
import { createBymFixture, user } from './support/bymPromptCacheFixture.js'

const hash = value => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex')
function assertTrace(f, index = 0) {
    const payload = f.wires[index]
    const [category, event, fields] = f.logs[index]
    assert.equal(category, 'bym-cache')
    assert.equal(event, 'BYM_CACHE_TRACE')
    assert.ok(Number.isFinite(Date.parse(fields.timestamp)))
    assert.equal(fields.model, payload.model)
    assert.equal(fields.stream, payload.stream === true)
    assert.equal(fields.conversationHash, hash('group:fixture-group'))
    assert.equal(fields.inputHash, hash(payload.input))
    assert.equal(fields.promptCacheKeyHash, hash(payload.prompt_cache_key ?? null))
    assert.equal(
        fields.systemHash,
        hash({
            messages: payload.input.filter(item => ['system', 'developer'].includes(item.role)),
            instructions: payload.instructions ?? null
        })
    )
    assert.equal(fields.instructionsHash, hash(payload.instructions ?? null))
    assert.equal(fields.inputCount, payload.input.length)
    assert.ok(fields.backgroundMessages >= 0)
    assert.ok(fields.backgroundChars >= 0)
    for (const key of ['bymCacheTrace', 'transientContextMessages', 'requestSource'])
        assert.ok(!Object.hasOwn(payload, key))
    return fields
}

for (const stream of [false, true]) {
    test(`only BYM logs a redacted fingerprint of the final Responses payload (stream=${stream})`, async () => {
        const f = createBymFixture()
        await f.send({ dynamicContext: 'PRIVATE_NORMAL' })
        assert.equal(f.logs.length, 0)
        f.wires.length = 0
        await f.send({
            mode: 'bym',
            stream,
            dynamicContext: 'PRIVATE_BACKGROUND',
            message: 'PRIVATE_CHAT',
            images: ['data:image/png;base64,PRIVATE_IMAGE']
        })
        assert.equal(f.logs.length, 1, 'BYM must write the dedicated rotation-controlled trace log')
        const fields = assertTrace(f)
        assert.equal(fields.backgroundMessages, 1)
        assert.ok(fields.backgroundChars > 'PRIVATE_BACKGROUND'.length)
        const serialized = JSON.stringify(f.logs)
        for (const privateValue of [
            'PRIVATE_NORMAL',
            'PRIVATE_BACKGROUND',
            'PRIVATE_CHAT',
            'PRIVATE_IMAGE',
            'SENDER_A',
            'fixture-group',
            'fixture-key',
            'offline.invalid',
            'STATIC_PERSONA',
            'STATIC_KNOWLEDGE',
            'Authorization',
            'baseUrl',
            'data:image'
        ])
            assert.ok(!serialized.includes(privateValue), privateValue)
    })
}

for (const stream of [false, true]) {
    test(`template/routing changes are reflected in final hashes, not pre-template options (stream=${stream})`, async () => {
        const f = createBymFixture({
            channel: {
                requestBodyTemplate: 'offline-template',
                systemPromptConfig: { mode: 'inherit', target: 'instructions' }
            }
        })
        f.state.bodyOverride = {
            instructions: 'TEMPLATE_SECRET_A',
            prompt_cache_key: 'TEMPLATE_KEY_A',
            messages: [
                { role: 'developer', content: 'DEVELOPER_SECRET_A' },
                { role: 'user', content: 'FINAL_INPUT_A' }
            ]
        }
        await f.send({ mode: 'bym', stream, dynamicContext: 'REMOVED_BACKGROUND' })
        assert.equal(f.logs.length, 1)
        const a = assertTrace(f)
        assert.equal(a.backgroundMessages, 0, 'count the final payload, not a discarded transient option')
        f.state.bodyOverride = {
            instructions: 'TEMPLATE_SECRET_B',
            prompt_cache_key: 'TEMPLATE_KEY_B',
            messages: [
                { role: 'developer', content: 'DEVELOPER_SECRET_B' },
                { role: 'user', content: 'FINAL_INPUT_B' }
            ]
        }
        await f.send({ mode: 'bym', stream, dynamicContext: 'REMOVED_BACKGROUND' })
        const b = assertTrace(f, 1)
        for (const key of ['systemHash', 'instructionsHash', 'inputHash', 'promptCacheKeyHash'])
            assert.notEqual(a[key], b[key])
        assert.equal(a.conversationHash, b.conversationHash)
        assert.ok(!JSON.stringify(f.logs).includes('SECRET'))
        assert.ok(!JSON.stringify(f.logs).includes('TEMPLATE_KEY'))
        assert.ok(!JSON.stringify(f.logs).includes('FINAL_INPUT'))
    })
}

test('dedicated streamMessage builder traces the actual final streamed payload too', async () => {
    const f = createBymFixture()
    const generator = await f.realClient.streamMessage([user('STREAM_PRIVATE')], {
        model: 'fixture-model',
        conversationId: 'group:fixture-group',
        bymCacheTrace: true,
        systemOverride: 'STREAM_SYSTEM'
    })
    for await (const _chunk of generator) {
        /* consume the real Responses stream converter */
    }
    assert.equal(f.logs.length, 1)
    assertTrace(f)
    assert.ok(!JSON.stringify(f.logs).includes('STREAM_PRIVATE'))
})

test('ordinary direct streaming and non-Responses requests create no trace logs', async () => {
    const f = createBymFixture()
    const generator = await f.realClient.streamMessage([user('NORMAL_STREAM')], { model: 'fixture-model' })
    for await (const _chunk of generator) {
        /* consume */
    }
    await f.send({ mode: 'chat' })
    f.channel.apiInterface = 'chat'
    await f.send({ mode: 'bym', dynamicContext: 'CHAT_PROTOCOL_BACKGROUND' })
    assert.equal(f.logs.length, 0)
})

test('logger failure never changes a BYM response or prevents provider transport', async () => {
    const f = createBymFixture()
    f.state.logFailure = true
    const result = await f.send({ mode: 'bym', dynamicContext: 'PRIVATE_BACKGROUND' })
    assert.ok(JSON.stringify(result).includes('OK'))
    assert.equal(f.wires.length, 1)
})

test('BYM mode with tools and the default source retains the simplified stream', async () => {
    const f = createBymFixture({
        channel: { apiInterface: 'chat' },
        probeSimplifiedStream: true,
        tools: [{ name: 'get_fixture_echo', description: 'Test tool', parameters: { type: 'object' } }]
    })
    const result = await f.send({ mode: 'bym', stream: true })
    assert.equal(result.response[0].text, 'BYM simplified stream')
    assert.equal(f.finalOptions.length, 0, 'the client never enters sendMessage')
})
