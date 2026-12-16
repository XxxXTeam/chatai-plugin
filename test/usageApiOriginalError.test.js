import assert from 'node:assert/strict'
import test from 'node:test'
import { createBymFixture, event } from './support/bymPromptCacheFixture.js'
import { formatUsageProviderError } from '../src/services/stats/UsageFailure.js'
import { observeProviderFetch } from '../src/core/adapters/providerAttempt.js'

for (const source of ['chat', 'bym']) {
    for (const [status, message] of [
        [400, "Unsupported parameter: 'temperature' is not supported with this model."],
        [403, 'The model is not available for this API key.'],
        [500, 'upstream error: do request failed']
    ]) {
        test(`${source} retains actual API ${status} error rather than a local omission label`, async () => {
            const f = createBymFixture({
                settings: { 'bym.enable': true, 'bym.inheritPersonality': false, 'bym.probability': 1 },
                channel: { apiInterface: 'chat', advanced: { streaming: { enabled: true } } }
            })
            f.enableDirectStream()
            f.state.jsonReply = () =>
                Response.json(
                    { error: { message } },
                    {
                        status,
                        headers: { 'x-request-id': 'req-original-api-error-42' }
                    }
                )
            if (source === 'chat') await assert.rejects(f.send({ skipStats: false }), { status })
            else
                assert.equal(
                    await f.runBym(
                        {
                            ...event('fixture-user'),
                            isGroup: true,
                            group: Object.create({ getChatHistory: async () => [] }),
                            msg: 'Hello fixture world',
                            message_id: 'original-api-error'
                        },
                        () => assert.fail('failed model must not send a reply')
                    ),
                    false
                )
            assert.equal(f.usageRecords.length, 1)
            assert.equal(f.usageRecords[0].error, `${status} ${message} (request id: req-original-api-error-42)`)
            assert.ok(!JSON.stringify(f.usageRecords[0].switchChain).includes(message))
        })
    }
}

test('provider error text is preserved without a request body snapshot', () => {
    assert.equal(
        formatUsageProviderError({
            status: 400,
            error: { message: 'Invalid max_tokens: expected a positive integer.' }
        }),
        '400 Invalid max_tokens: expected a positive integer.'
    )
})

test('ordinary multiline API diagnostics are not replaced by a local label', () => {
    const message = 'Request validation failed:\n- temperature must be 1\n- field: top_p'
    assert.equal(formatUsageProviderError({ status: 400, error: { message } }), `400 ${message}`)
})
for (const [name, error] of [
    ['nested error', { error: { error: { message: 'HTTP 400 invalid field' } }, status: 400 }],
    ['response.data.error', { response: { status: 400, data: { error: { message: 'HTTP 400 invalid field' } } } }],
    ['response.data', { response: { status: 400, data: { message: 'HTTP 400 invalid field' } } }],
    ['top-level message', { status: 400, message: 'HTTP 400 invalid field' }]
]) {
    test(`${name} retains actual text and does not duplicate status`, () => {
        assert.equal(formatUsageProviderError(error), 'HTTP 400 invalid field')
    })
}

test('credential redaction is literal, preserves ordinary words and works without a body', () => {
    const key = 'offline-key-exact-42'
    const message = `Bearer ordinaryword sk-not-a-configured-credential\n${key}; ${encodeURIComponent(key)}; ordinaryword`
    assert.equal(
        formatUsageProviderError({ status: 401, message }, { channel: { apiKey: key } }),
        `401 Bearer ordinaryword sk-not-a-configured-credential\n[已脱敏]; [已脱敏]; ordinaryword`
    )
})

test('body request ID is retained and identical HTTP ID is not appended twice', () => {
    const message = 'invalid field (request id: req-identical-42)'
    assert.equal(
        formatUsageProviderError({
            status: 400,
            error: { message },
            headers: new Headers({ 'request-id': 'req-identical-42' })
        }),
        `400 ${message}`
    )
})

test('actual resolved headers are redacted even when the body snapshot is skipped', async () => {
    const snapshot = {}
    const key = 'resolved-private-wire-42'
    const fetch = observeProviderFetch(async () => Response.json({}, { status: 400 }), null, undefined, snapshot)
    await fetch('https://offline.invalid', {
        body: 'x'.repeat(2 * 1024 * 1024 + 1),
        headers: { 'X-Fixture-Token': key, authorization: `Bearer ${key}` }
    })
    assert.equal(snapshot.request, null)
    assert.equal(
        formatUsageProviderError({ status: 400, message: `invalid field; ${key}; Bearer ${key}` }, { snapshot }),
        '400 invalid field; [已脱敏]; [已脱敏]'
    )
})
