import assert from 'node:assert/strict'
import test from 'node:test'
import { ClaudeClient } from '../src/core/adapters/claude/ClaudeClient.js'
import { createBymFixture, event } from './support/bymPromptCacheFixture.js'

const actualModel = 'claude-haiku-5-5'
const fallbackModel = 'fixture-claude-alias'
const primaryTemperature = 0.42

for (const [scope, temperatureOverride] of [
    ['channel', { disableTemperature: true }],
    ['mapped model', { modelTemperatures: { [actualModel]: { disableTemperature: true } } }]
]) {
    test('BYM Claude fallback omits temperature disabled by the ' + scope, async () => {
        const claudeRequests = []
        const client = new ClaudeClient({ apiKey: 'fixture-key' })
        client.buildClaudeClientOptions = apiKey => ({
            apiKey,
            baseURL: 'https://offline.invalid',
            maxRetries: 0,
            async fetch(_url, init) {
                const request = JSON.parse(init.body)
                claudeRequests.push(request)
                if (Object.hasOwn(request, 'temperature')) {
                    return Response.json(
                        { error: { message: 'claude-haiku-5-5 does not support non-default temperature' } },
                        { status: 400 }
                    )
                }
                const frame = {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'text_delta', text: 'Fallback reply' }
                }
                return new Response('event: content_block_delta\ndata: ' + JSON.stringify(frame) + '\n\n', {
                    headers: { 'content-type': 'text/event-stream' }
                })
            }
        })
        const fixture = createBymFixture({
            settings: {
                'bym.enable': true,
                'bym.inheritPersonality': false,
                'bym.probability': 1,
                'render.mathFormula': false,
                'llm.fallback': { enabled: true, models: [fallbackModel], maxRetries: 1, emptyRetries: 0 }
            },
            channel: {
                apiInterface: 'chat',
                advanced: { streaming: { enabled: true } },
                overrides: { temperature: primaryTemperature }
            },
            alternativeChannels: [
                {
                    id: 'fixture-claude',
                    name: 'Offline Claude',
                    adapterType: 'claude',
                    models: [fallbackModel],
                    overrides: { modelMapping: { [fallbackModel]: actualModel }, ...temperatureOverride }
                }
            ],
            createAlternateClient: options => (options.adapterType === 'claude' ? client : undefined)
        })
        fixture.state.jsonReply = () => Response.json({ error: { message: 'Fixture primary failed' } }, { status: 400 })

        const group = Object.create({
            getChatHistory: async () => [{ message_id: 'earlier', message: [{ type: 'text', text: 'Earlier chat' }] }]
        })
        const incoming = { ...event('fixture-user'), isGroup: true, msg: 'hello', message_id: 'current', group }
        const replies = []
        await fixture.runBym(incoming, text => replies.push(text))

        assert.deepEqual(
            fixture.wires.map(body => body.temperature),
            [primaryTemperature, primaryTemperature]
        )
        assert.ok(claudeRequests.length > 0, 'Claude fallback reached the SDK')
        for (const request of claudeRequests) {
            assert.equal(request.model, actualModel)
            assert.equal(request.stream, true)
            assert.equal(Object.hasOwn(request, 'temperature'), false, 'Claude request omits temperature')
        }
        assert.equal(claudeRequests.length, 1)
        assert.deepEqual(replies, ['Fallback reply'])
    })
}
