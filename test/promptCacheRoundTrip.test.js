import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import crypto from 'node:crypto'
import test from 'node:test'
import { buildGroupAttention } from '../src/services/llm/GroupAttention.js'
import { formatUsageSwitchChain } from '../src/services/stats/UsageSwitchChain.js'
import { projectLogError } from '../src/services/stats/LogMetadata.js'
import { createBymFixture, event } from './support/bymPromptCacheFixture.js'
import { EMPTY_USAGE_REPLY, formatUsageProviderError } from '../src/services/stats/UsageFailure.js'
import { USAGE_REQUEST_SNAPSHOT } from '../src/core/adapters/providerAttempt.js'
import {
    getChannelConfigSignature,
    isRealDelegateSuccessSource
} from '../src/services/health/ChannelDisplayHealthStore.js'

const root = new URL('../', import.meta.url)
const quiet = { debug() {}, info() {}, warn() {}, error() {}, mark() {} }
const noop = () => {}

test('the existing OpenAI streaming path still delivers and estimates when it supplies no settled usage', async () => {
    const f = createBymFixture({
        settings: {
            'bym.enable': true,
            'bym.inheritPersonality': false,
            'bym.probability': 1,
            'render.mathFormula': false
        },
        channel: { apiInterface: 'chat', advanced: { streaming: { enabled: true } } },
        sdkFetch: true,
        sdkStream: true
    })
    f.state.providerFetch = (wire, _attempt, pathname) => {
        assert.equal(pathname, '/v1/chat/completions')
        assert.equal(wire.stream, true)
        const frames = [
            { choices: [{ delta: { content: 'offline ' } }] },
            { choices: [{ delta: { content: 'reply' }, finish_reason: 'stop' }] }
        ]
        return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n', {
            headers: { 'content-type': 'text/event-stream' }
        })
    }
    const replies = []
    const group = { ...event('fixture-user'), isGroup: true, msg: 'hello', message_id: 'current' }
    assert.equal(await f.runBym(group, text => replies.push(text)), true, String(f.state.bymError))
    const chat = await f.send({ skipStats: false })
    assert.deepEqual(replies, ['offline reply'])
    assert.equal(chat.response[0].text, 'offline reply')
    assert.equal(f.wires.length, 2)
    assert.deepEqual(
        f.usageRecords.map(r => [r.source, r.stream, r.success, r.isEstimated, r.inputTokens, r.outputTokens]),
        [
            ['bym', true, true, true, 7, 3],
            ['chat', true, true, true, 7, 3]
        ]
    )
})

function load(file, names, bindings) {
    const source = fs
        .readFileSync(new URL(file, root), 'utf8')
        .replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '')
        .replace(/^import\s+['"][^'"]+['"]\s*$/gm, '')
        .replace(/^export\s+(?=class |const |function |async function )/gm, '')
        .replace(/^export default[^\n]*$/gm, '')
    const context = vm.createContext({
        crypto,
        structuredClone,
        setTimeout,
        clearTimeout,
        console: quiet,
        global: {},
        ...bindings
    })
    new vm.Script(source + '\n;globalThis.result={' + names.join(',') + '}', {
        filename: file,
        importModuleDynamically() {
            throw new Error('unexpected dynamic import; production IO must remain isolated')
        }
    }).runInContext(context)
    return context.result
}

// Real ChatService -> real LlmDelegator -> key service -> Responses converter -> ChatService.noteUsage.
// Only environment, history/config persistence and provider transport are injected. No live imports or database writes.
export function createCacheRoundTripFixture({
    provider,
    systemPrompt = 'STABLE_SYSTEM',
    model = 'fixture-model',
    recordRealDelegateSuccess = noop
} = {}) {
    const settings = {
        'llm.defaultModel': model,
        'llm.defaultChatPresetId': 'default',
        'llm.fallback': { enabled: false, models: [], maxRetries: 1, emptyRetries: 0 },
        'context.autoContext.maxHistoryMessages': 3,
        'context.groupContextSharing': true,
        'memory.enabled': false
    }
    const config = { get: key => settings[key] }
    const { PromptCacheService } = load('src/services/llm/PromptCacheService.js', ['PromptCacheService'], {
        chatLogger: quiet
    })
    const { OpenAIClient } = load('src/core/adapters/openai/OpenAIClient.js', ['OpenAIClient'], {
        chatLogger: quiet,
        AbstractClient: class {}
    })
    const converter = Object.create(OpenAIClient.prototype)
    converter.options = {}
    const channel = {
        id: 'round-trip-fixture',
        name: 'Round trip fixture',
        adapterType: 'openai',
        models: [model],
        enabled: true,
        baseUrl: 'http://127.0.0.1',
        advanced: { llm: {}, streaming: {} }
    }
    const calls = []
    const client = {
        options: { keyIndex: 0 },
        tools: [],
        setOnMessageWithToolCall: noop,
        async sendMessage(message, options) {
            const payload = converter.buildResponsesPayload({
                model: options.model,
                messages: [
                    { role: 'system', content: options.systemOverride },
                    { role: message.role, content: message.content }
                ],
                stream: options.stream === true,
                max_tokens: options.maxToken,
                prompt_cache_key: options.promptCacheKey
            })
            const captured = { payload: structuredClone(payload) }
            calls.push(captured)
            const data = await provider(payload, calls.length - 1)
            let converted
            if (payload.stream) {
                async function* events() {
                    yield { type: 'response.output_text.delta', delta: 'OK' }
                    yield { type: 'response.completed', response: data }
                }
                converted = await converter.collectResponsesStream(events())
            } else converted = converter.responsesOutputToChatCompletion(data)
            captured.usage = structuredClone(converted.usage)
            return {
                contents: [{ type: 'text', text: converted.choices[0].message.content || 'OK' }],
                usage: converted.usage,
                model: converted.model
            }
        }
    }
    const channelManager = {
        channels: new Map([[channel.id, channel]]),
        init: async () => {},
        get: id => (id === channel.id ? channel : undefined),
        getBestChannel: () => channel,
        peekUsableChannelKey: () => ({ keyIndex: 0 }),
        getChannelKey: () => ({ key: 'fixture-key', keyIndex: 0 }),
        getActualModel: () => ({ actualModel: model, mapped: false }),
        startRequest: noop,
        endRequest: noop,
        reportUsage: noop,
        reportSuccess: noop,
        resetChannelError: noop
    }
    const LlmService = { getModel: () => model, createClient: async () => client }
    const { delegateRequest } = load('src/services/llm/LlmDelegator.js', ['delegateRequest'], {
        formatUsageProviderError,
        USAGE_REQUEST_SNAPSHOT,
        EMPTY_USAGE_REPLY,
        chatLogger: quiet,
        config,
        channelManager,
        LlmService,
        PromptCacheService,
        getChannelConfigSignature,
        isRealDelegateSuccessSource,
        channelDisplayHealthStore: { recordRealDelegateSuccess },
        computeDelay: () => 0,
        classifyRetryError: () => ({ type: 'fatal' }),
        expectRetryable: () => false,
        pickChannelRetryPolicy: () => ({})
    })
    const scope = {
        init: async () => {},
        checkUsageLimit: async () => ({ allowed: true }),
        isGlobalModelForbidden: async () => false,
        getGroupChannelConfig: async () => null,
        getEffectiveSettings: async () => ({}),
        getIndependentPrompt: async (_g, _u, prompt) => ({ prompt }),
        incrementUsage: async () => ({ success: true })
    }
    const contextManager = {
        init: async () => {},
        acquireLock: async () => ({ release: noop }),
        getConversationId: (u, g) => (g ? `group:${g}` : `user:${u}`),
        getContextHistory: async () => [],
        getIsolationMode: () => ({ groupUserIsolation: false }),
        buildLabeledContext: value => value,
        addUserLabelToContent: value => value,
        recordRequest: () => 1,
        updateContext: async () => {},
        checkAutoEnd: async () => ({ shouldEnd: false })
    }
    const preset = { id: 'default', systemPrompt, tools: { enableBuiltinTools: false } }
    const { chatService } = load('src/services/llm/ChatService.js', ['chatService'], {
        chatLogger: quiet,
        config,
        contextManager,
        LlmService,
        channelManager,
        delegateRequest,
        formatUsageSwitchChain,
        projectLogError,
        PromptCacheService,
        buildGroupEnvironmentPrompt: () => '',
        buildGroupAttention,
        AUTO_CLEAN_NOTICE: '',
        imageService: {},
        historyManager: {},
        presetManager: {
            init: async () => {},
            get: () => preset,
            isContextCleared: () => false,
            buildSystemPrompt: () => systemPrompt,
            replaceVariables: value => value
        },
        getScopeManager: () => scope,
        databaseService: { initialized: true },
        setToolContext: noop,
        resolveToolPermission: () => 'user',
        getSkillToolConstraints: () => ({}),
        resolveConfiguredThinkingOptions: () => ({}),
        resolveConfiguredToolChoice: () => ({ type: 'none' }),
        resolveTemperature: () => ({ temperature: 0.7, source: 'fixture' }),
        resolveChannelSystemPrompt: value => ({ systemPrompt: value }),
        parsePersonalTagDefinitions: () => new Map(),
        enforceMaxCharacters: noop,
        statsService: { recordApiCall: async () => {} }
    })
    return {
        calls,
        channel,
        PromptCacheService,
        channelId: channel.id,
        async send({ stream = false, message = 'CURRENT' } = {}) {
            const result = await chatService.sendMessage({
                userId: 'fixture-user',
                groupId: 'fixture-group',
                event: { user_id: 'fixture-user', group_id: 'fixture-group', sender: { card: 'Fixture' }, bot: {} },
                model,
                message,
                stream,
                disableTools: true,
                skipStats: true,
                maxTokens: 256
            })
            calls.at(-1).keyAfterUsage = PromptCacheService.getPromptCacheKey(channel.id)
            return result
        }
    }
}

if (!process.env.CHATAI_CACHE_PROBE_ONLY) {
    test('successful response does not record display evidence against a changed in-flight configuration', async () => {
        const recorded = []
        const fixture = createCacheRoundTripFixture({
            recordRealDelegateSuccess: channel => recorded.push(channel.baseUrl),
            provider: async (_payload, index) => {
                if (index === 1) fixture.channel.baseUrl = 'https://different.example.invalid/v1'
                return {
                    model: 'fixture-model',
                    status: 'completed',
                    output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }]
                }
            }
        })
        await fixture.send()
        assert.deepEqual(recorded, ['http://127.0.0.1'])
        await fixture.send()
        assert.equal(fixture.calls.length, 2)
        assert.deepEqual(recorded, ['http://127.0.0.1'])
    })

    for (const stream of [false, true]) {
        test(`real chat/delegator round trip keeps the key through first and incremental TTL writes (stream=${stream})`, async () => {
            const cache = new Map()
            const fixture = createCacheRoundTripFixture({
                provider: async payload => {
                    const before = cache.get(payload.prompt_cache_key) || 0
                    const write = before ? 100 : 10000
                    cache.set(payload.prompt_cache_key, before + write)
                    return {
                        id: 'fixture-response',
                        model: 'fixture-model',
                        status: 'completed',
                        output: [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }],
                        usage: {
                            input_tokens: before + write + 3,
                            output_tokens: 1,
                            input_tokens_details: {
                                cached_tokens: before,
                                cache_write_tokens_details: { ttl_30m_tokens: write, ttl_12h_tokens: 0 }
                            }
                        }
                    }
                }
            })
            for (let i = 0; i < 3; i++) await fixture.send({ stream })
            const keys = fixture.calls.map(c => c.payload.prompt_cache_key)
            assert.equal(new Set(keys).size, 1, 'production get-key/send/noteUsage flow must preserve one key')
            assert.deepEqual(
                fixture.calls.map(c => c.usage.cacheReadTokens),
                [0, 10000, 10100]
            )
            assert.deepEqual(
                fixture.calls.map(c => c.usage.cacheWriteTokens),
                [10000, 100, 100]
            )
            assert.ok(fixture.calls.every(c => c.keyAfterUsage === c.payload.prompt_cache_key))
            fixture.PromptCacheService.clearChannel(fixture.channelId)
            await fixture.send({ stream })
            assert.notEqual(
                fixture.calls[3].payload.prompt_cache_key,
                keys[0],
                'explicit invalidation must create a new key'
            )
            assert.equal(fixture.calls[3].usage.cacheReadTokens, 0)
            assert.equal(fixture.calls[3].usage.cacheWriteTokens, 10000)
        })
    }
}
