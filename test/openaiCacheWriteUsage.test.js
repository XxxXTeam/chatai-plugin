import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import test from 'node:test'

// Execute the complete adapter source with imports/IO isolated: no live DB, config or network initialization.
const file = new URL('../src/core/adapters/openai/OpenAIClient.js', import.meta.url)
const source = fs
    .readFileSync(file, 'utf8')
    .replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '')
    .replace(/^import\s+['"][^'"]+['"]\s*$/gm, '')
    .replace(/^export\s+(?=class |const |function |async function )/gm, '')
const quiet = { debug() {}, info() {}, warn() {}, error() {} }
const context = vm.createContext({ chatLogger: quiet, AbstractClient: class {} })
new vm.Script(`${source}\n;globalThis.exports = { normalizeOpenAIUsage, OpenAIClient }`, {
    filename: file.pathname
}).runInContext(context)
const { normalizeOpenAIUsage, OpenAIClient } = context.exports
const plain = value => JSON.parse(JSON.stringify(value))
const baseUsage = () => ({ input_tokens: 1000, output_tokens: 8, total_tokens: 1008 })
function checkWrite(usage, expected) {
    const before = structuredClone(usage)
    const actual = normalizeOpenAIUsage(usage)
    for (const key of ['cacheWriteTokens', 'cacheCreationTokens', 'cache_creation_input_tokens']) {
        assert.equal(actual[key], expected, key)
    }
    assert.equal(actual.prompt_tokens_details.cache_creation_tokens, expected)
    assert.equal(actual.input_tokens_details.cache_creation_tokens, expected)
    assert.equal(actual.cacheWriteCount, expected > 0 ? 1 : 0)
    assert.deepEqual(usage, before, 'normalization must not mutate raw provider usage')
    assert.deepEqual(plain(normalizeOpenAIUsage(actual)), plain(actual), 'normalization must be idempotent')
    return actual
}

for (const detailsKey of ['input_tokens_details', 'prompt_tokens_details']) {
    for (const [label, details, expected] of [
        ['30m only', { ttl_30m_tokens: 25 }, 25],
        ['12h only', { ttl_12h_tokens: 75 }, 75],
        ['both TTLs including numeric strings', { ttl_30m_tokens: '25', ttl_12h_tokens: 75 }, 100],
        ['invalid values do not cancel valid tokens', { ttl_30m_tokens: -25, ttl_12h_tokens: 75 }, 75],
        ['nonfinite values are ignored', { ttl_30m_tokens: Infinity, ttl_12h_tokens: 'bad' }, 0]
    ]) {
        test(`${detailsKey}: ${label}`, () => {
            const actual = checkWrite(
                { ...baseUsage(), [detailsKey]: { cached_tokens: 700, cache_write_tokens_details: details } },
                expected
            )
            assert.equal(actual.cacheReadTokens, 700)
            assert.equal(actual.prompt_tokens, 1000)
            assert.equal(actual.completion_tokens, 8)
            assert.equal(actual.total_tokens, 1008)
        })
    }
}

for (const [label, aggregate] of [
    ['prompt aggregate', { prompt_tokens_details: { cache_creation_tokens: 400 } }],
    ['input aggregate', { input_tokens_details: { cache_creation_tokens: 400 } }],
    ...['cache_creation_input_tokens', 'cacheWriteTokens', 'cacheCreationTokens', 'cache_creation_tokens'].map(key => [
        key,
        { [key]: 400 }
    ])
]) {
    test(`existing ${label} takes precedence without adding TTL tokens again`, () => {
        const usage = { ...baseUsage(), ...aggregate }
        usage.input_tokens_details = {
            ...usage.input_tokens_details,
            cache_write_tokens_details: { ttl_30m_tokens: 25, ttl_12h_tokens: 75 }
        }
        checkWrite(usage, 400)
    })
}

test('empty prompt details and zero aggregates do not hide Responses TTL values', () => {
    checkWrite(
        {
            ...baseUsage(),
            prompt_tokens_details: {},
            cacheWriteTokens: 0,
            cacheCreationTokens: 0,
            input_tokens_details: {
                cache_creation_tokens: 0,
                cache_write_tokens_details: { ttl_30m_tokens: 25, ttl_12h_tokens: 75 }
            }
        },
        100
    )
})

test('mirrored prompt/input TTL details are alternatives, not additive duplicates', () => {
    const details = { cache_write_tokens_details: { ttl_30m_tokens: 25, ttl_12h_tokens: 75 } }
    checkWrite({ ...baseUsage(), input_tokens_details: structuredClone(details), prompt_tokens_details: details }, 100)
})

test('absent or null TTL details remain zero and retain reasoning and read tokens', () => {
    const actual = checkWrite(
        {
            ...baseUsage(),
            input_tokens_details: { cached_tokens: 700, cache_write_tokens_details: null },
            output_tokens_details: { reasoning_tokens: 3 }
        },
        0
    )
    assert.equal(actual.cacheReadTokens, 700)
    assert.equal(actual.reasoningTokens, 3)
    checkWrite({}, 0)
})

// Redacted usage shapes observed from the active Responses relay, not fabricated provider responses.
for (const [label, read, write] of [
    ['cold write', 0, 20905],
    ['warm incremental write', 20867, 38]
]) {
    test(`observed relay ${label} survives non-streaming Responses conversion`, () => {
        const client = Object.create(OpenAIClient.prototype)
        const usage = {
            input_tokens: 20908,
            output_tokens: 5,
            total_tokens: 20913,
            input_tokens_details: {
                cached_tokens: read,
                cache_write_tokens_details: { ttl_30m_tokens: write, ttl_12h_tokens: 0 }
            }
        }
        const converted = client.responsesOutputToChatCompletion({
            id: 'response-fixture',
            model: 'relay-fixture',
            status: 'completed',
            output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
            usage
        })
        assert.equal(converted.usage.cacheReadTokens, read)
        assert.equal(converted.usage.cacheWriteTokens, write)
        assert.equal(converted.model, 'relay-fixture')
        assert.equal(converted.choices[0].message.content, 'OK')
    })
    test(`observed relay ${label} survives streaming Responses conversion`, async () => {
        const client = Object.create(OpenAIClient.prototype)
        const usage = {
            input_tokens: 20908,
            output_tokens: 5,
            total_tokens: 20913,
            input_tokens_details: {
                cached_tokens: read,
                cache_write_tokens_details: { ttl_30m_tokens: write, ttl_12h_tokens: 0 }
            }
        }
        async function* events() {
            yield { type: 'response.output_text.delta', delta: 'OK' }
            yield {
                type: 'response.completed',
                response: { id: 'response-fixture', model: 'relay-fixture', status: 'completed', output: [], usage }
            }
        }
        const converted = await client.collectResponsesStream(events())
        assert.equal(converted.usage.cacheReadTokens, read)
        assert.equal(converted.usage.cacheWriteTokens, write)
        assert.equal(converted.model, 'relay-fixture')
        assert.equal(converted.choices[0].message.content, 'OK')
    })
}
