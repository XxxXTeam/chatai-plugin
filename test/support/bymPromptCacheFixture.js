// Execute complete current-worktree classes, never import production services.
// Provider, config, filesystem/DB writes, timers and external services are isolated.
import assert from 'node:assert/strict'
import { resolveTemperature } from '../../src/services/llm/TemperatureResolver.js'
import { EMPTY_USAGE_REPLY, formatUsageProviderError } from '../../src/services/stats/UsageFailure.js'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import crypto from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import OpenAI from 'openai'
import { StandardBotApi } from '../../src/core/platform/StandardBotApi.js'
import { detectImageMagicBytes } from '../../src/core/utils/imageMagic.js'
import { ProactiveChatService } from '../../src/services/group/ProactiveChatService.js'
import { classifyRetryError, expectRetryable, pickChannelRetryPolicy } from '../../src/services/llm/BackoffPolicy.js'
import { buildGroupAttention } from '../../src/services/llm/GroupAttention.js'
import {
    ENFORCE_MEMORY_OUTPUT_LIMIT,
    USAGE_REQUEST_SNAPSHOT,
    observeProviderFetch,
    projectProviderUsage,
    providerRequestOptions
} from '../../src/core/adapters/providerAttempt.js'
import { normalizeInlineImageContent } from '../../src/services/llm/InlineImageDataUrl.js'
import { projectLogError } from '../../src/services/stats/LogMetadata.js'
import { normalizeToolExecutionResult, sanitizeToolResultForLog } from '../../src/core/utils/toolResult.js'

const root = new URL('../../', import.meta.url)
const quiet = { debug() {}, info() {}, warn() {}, error() {}, mark() {}, level: 'info' }
const noop = () => {}
const failIO = () => {
    throw new Error('Production IO is forbidden in the BYM fixture')
}

export function createBymFixture({
    settings: overrides = {},
    history = [],
    channel: channelOverrides = {},
    managed = true,
    tools = [],
    providerFetch,
    alternativeChannels = [],
    clientForChannel,
    directStream = false,
    probeSimplifiedStream = false,
    readPersistedHistory = false,
    debugLogging = false,
    record = noop,
    sdkFetch = false,
    sdkStream = false
} = {}) {
    const safety = { blockedImports: 0, memoryAccessUpdates: 0 }
    function load(file, names, bindings = {}, transform = value => value) {
        const source = transform(fs.readFileSync(new URL(file, root), 'utf8'))
            .replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '')
            .replace(/^import\s+['"][^'"]+['"]\s*$/gm, '')
            .replace(/^export\s+(?=class |const |function |async function )/gm, '')
            .replace(/^export default\s*\{[\s\S]*?^\}/gm, '')
            .replace(/^export default[^\n]*$/gm, '')
            .replace(/^export\s*\{\s*\}\s*$/gm, '')
        const context = vm.createContext({
            crypto,
            createHash: crypto.createHash,
            structuredClone,
            console: quiet,
            logger: quiet,
            global: {},
            URL,
            Buffer,
            setTimeout,
            clearTimeout,
            ...bindings
        })
        new vm.Script(source + '\n;globalThis.result={' + names.join(',') + '}', {
            filename: new URL(file, root).pathname,
            importModuleDynamically() {
                safety.blockedImports++
                return Promise.reject(new Error('Dynamic imports forbidden'))
            }
        }).runInContext(context)
        return context.result
    }
    const state = {
        history: structuredClone(history),
        persisted: structuredClone(history),
        memories: [],
        groupMemory: null,
        graph: '',
        skill: '',
        tag: '',
        knowledge: 'STATIC_KNOWLEDGE',
        systemPrompt: 'STATIC_PERSONA TAG_DEFINITION',
        provider: null,
        chatUsage: { prompt_tokens: 10, completion_tokens: 1 },
        chatError: null,
        logFailure: false,
        bodyOverride: null,
        presetPrompts: {},
        fetchForwardImage: failIO,
        providerFetch: failIO
    }
    const wires = [],
        saves = [],
        reads = [],
        selectedReads = [],
        locks = [],
        clears = [],
        finalOptions = [],
        apiStats = [],
        logs = [],
        resolverStates = [],
        apiErrorStatuses = [],
        imageFetches = [],
        parserLogs = [],
        diagnostics = [],
        reports = [],
        toolRecords = [],
        toolLogs = []
    const usageRecords = []
    const logger = debugLogging
        ? Object.fromEntries([
              ...['debug', 'info', 'warn', 'error', 'mark'].map(level => [
                  level,
                  (...args) => diagnostics.push(inspect(args, { depth: null }))
              ]),
              ['level', 'debug']
          ])
        : quiet
    const testStatsService = {
        recordApiCall(value) {
            apiStats.push(structuredClone(value))
        },
        recordToolCallFull(value) {
            toolRecords.push(structuredClone(value))
            record('tool', value)
        }
    }
    const logService = {
        apiError: (_adapter, _model, error, request) => {
            apiErrorStatuses.push(error.status)
            if (debugLogging) diagnostics.push(inspect([error, request?.model], { depth: null }))
        },
        write(...args) {
            if (state.logFailure) throw new Error('Sensitive logger failure must not escape')
            logs.push(structuredClone(args))
        }
    }
    const settings = {
        'llm.defaultModel': 'fixture-model',
        'llm.defaultChatPresetId': 'default',
        'llm.fallback': { enabled: false, models: [], maxRetries: 1, emptyRetries: 0 },
        'context.autoContext.maxHistoryMessages': 3,
        'context.groupContextSharing': true,
        'memory.enabled': false,
        ...overrides
    }
    const config = { get: key => settings[key] }
    const tooling = load('src/core/adapters/tooling.js', [
        'attachToolMetadata',
        'getToolDefinitionName',
        'getToolIdentity',
        'normalizeToolChoice',
        'normalizeAnyToolCallId',
        'mergeToolDefinitions',
        'resolveToolChoice',
        'toOpenAIChatTool'
    ])
    const converters = load('src/core/utils/converter.js', [
        'registerIntoChaiteConverter',
        'getIntoChaiteConverter',
        'registerFromChaiteConverter',
        'getFromChaiteConverter',
        'registerFromChaiteToolConverter',
        'getFromChaiteToolConverter'
    ])
    load('src/core/adapters/openai/converter.js', [], { ...converters, ...tooling, console: logger })
    const { SendMessageOption } = load('src/core/types/adapter.js', ['SendMessageOption'])
    const asyncLocalStorage = new AsyncLocalStorage()
    const abstract = load(
        'src/core/adapters/AbstractClient.js',
        [
            'AbstractClient',
            'preprocessImageUrls',
            'needsImageBase64Preprocess',
            'parseXmlToolCalls',
            'resolveModelName'
        ],
        {
            ...tooling,
            config,
            SendMessageOption,
            asyncLocalStorage,
            getKey: async () => 'fixture-key',
            logService,
            logger,
            chatLogger: logger,
            detectImageMagicBytes,
            normalizeToolExecutionResult,
            sanitizeToolResultForLog,
            testStats: testStatsService,
            toolApprovalService: {
                preflight: async calls => ({ approvedToolCalls: calls, blockedResults: [] })
            }
        },
        source =>
            source.replace("await import('../../services/stats/StatsService.js')", '({ statsService: testStats })')
    )
    const traceFile = 'src/services/llm/BymPromptCacheTrace.js'
    // An absent helper is a no-op only during RED; integration assertions must fail, not module loading.
    const traceHelper = fs.existsSync(new URL(traceFile, root))
        ? load(traceFile, ['traceBymResponsesPayload'], { logService })
        : { traceBymResponsesPayload: noop }
    const switchChainFile = 'src/services/stats/UsageSwitchChain.js'
    const switchChainBindings = fs.existsSync(new URL(switchChainFile, root))
        ? load(switchChainFile, ['formatUsageSwitchChain'])
        : {}
    function response(output = [{ type: 'message', content: [{ type: 'output_text', text: 'OK' }] }]) {
        return {
            id: crypto.randomUUID(),
            status: 'completed',
            model: 'fixture-model',
            output,
            usage: { input_tokens: 10, output_tokens: 1 }
        }
    }
    const offlineFetch = async (url, init) => {
        const parsedUrl = new URL(url)
        const payload = JSON.parse(init.body)
        wires.push(payload)
        if (providerFetch) return providerFetch(parsedUrl, payload)
        assert.equal(parsedUrl.hostname, 'offline.invalid')
        if (sdkFetch) return state.providerFetch(payload, wires.length, parsedUrl.pathname)
        if (state.jsonReply) {
            const reply = await state.jsonReply(payload, wires.length, parsedUrl.pathname)
            return reply instanceof Response ? reply : Response.json(reply)
        }
        assert.equal(payload.stream, true)
        const frames = typeof state.sseFrames === 'function' ? state.sseFrames(wires.length) : state.sseFrames
        const body = frames
            .map(frame => `${frame.type ? `event: ${frame.type}\n` : ''}data: ${JSON.stringify(frame)}\n\n`)
            .join('')
        return new Response(body + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    }
    class FakeSDK {
        constructor(options) {
            if (state.sseFrames || providerFetch || state.jsonReply || sdkFetch) {
                return new OpenAI({
                    ...options,
                    ...(debugLogging && { logLevel: options.logLevel ?? 'debug', logger }),
                    // Keep the adapter's observed/custom-endpoint wrapper over the same offline transport.
                    fetch: options.fetch ?? offlineFetch,
                    maxRetries: 0 // Count plugin retries, not retries hidden inside the SDK.
                })
            }
            this.responses = {
                create: async payload => {
                    wires.push(structuredClone(payload))
                    const data = state.provider ? await state.provider(payload, wires.length) : response()
                    if (!payload.stream) return data
                    return (async function* () {
                        yield { type: 'response.output_text.delta', delta: 'OK' }
                        yield { type: 'response.completed', response: data }
                    })()
                }
            }
            this.chat = {
                completions: {
                    create: async payload => {
                        wires.push(structuredClone(payload))
                        if (payload.stream) {
                            return (async function* () {
                                yield { choices: [{ delta: { content: 'hello ' } }] }
                                if (state.chatError) throw state.chatError
                                yield { choices: [{ delta: { content: 'world' }, finish_reason: 'stop' }] }
                                if (state.chatUsage) yield { choices: [], usage: state.chatUsage }
                            })()
                        }
                        if (state.chatError) throw state.chatError
                        return {
                            id: 'chat-fixture',
                            model: 'fixture-model',
                            choices: [{ message: { role: 'assistant', content: 'OK' } }],
                            usage: state.chatUsage
                        }
                    }
                }
            }
        }
    }
    const { OpenAIClient } = load(
        'src/core/adapters/openai/OpenAIClient.js',
        ['OpenAIClient'],
        {
            ...abstract,
            ...tooling,
            ...converters,
            ...traceHelper,
            ENFORCE_MEMORY_OUTPUT_LIMIT,
            USAGE_REQUEST_SNAPSHOT,
            observeProviderFetch,
            projectProviderUsage,
            providerRequestOptions,
            fetch: offlineFetch,
            OpenAI: FakeSDK,
            chatLogger: logger,
            projectLogError,
            logService,
            proxyService: { getChannelProxyAgent: () => null },
            requestTemplateService: {
                buildHeaders: () => ({}),
                buildRequestBody: () => state.bodyOverride
            },
            __testGetKey: async () => 'fixture-key'
        },
        source =>
            source.replace(
                "await import('../../utils/helpers.js').then(m => m.getKey(this.apiKey, this.multipleKeyStrategy))",
                'await __testGetKey()'
            )
    )
    const { DefaultHistoryManager } = load('src/core/utils/history.js', ['DefaultHistoryManager'], {
        databaseService: {
            init: noop,
            getMessages: (_conversationId, limit) => structuredClone(state.persisted).slice(-limit),
            saveMessage: (conversationId, value) => {
                saves.push({ message: structuredClone(value), conversationId })
                state.persisted.push(structuredClone(value))
                record('history', value)
            },
            deleteConversation: failIO
        }
    })
    const actualHistoryManager = new DefaultHistoryManager()
    const historyManager = {
        getHistory: async (...args) => {
            reads.push(args)
            return actualHistoryManager.getHistory(...args)
        },
        saveHistory: (...args) => actualHistoryManager.saveHistory(...args),
        deleteConversation: async key => clears.push(['history', key])
    }
    const realClient = Object.create(OpenAIClient.prototype)
    Object.assign(realClient, {
        name: 'openai',
        tools: [],
        features: [],
        baseUrl: 'http://offline.invalid/v1',
        endpoints: {},
        apiKey: 'fixture-key',
        logger,
        historyManager,
        options: {
            apiInterface: channelOverrides.apiInterface ?? 'responses',
            imageConfig: { transferMode: 'url' },
            ready: async () => {}
        },
        context: {
            setOptions(options) {
                this.options = options
            },
            getOptions() {
                return this.options
            },
            setHistoryMessages(messages) {
                this.history = messages
            },
            getHistoryMessages() {
                return this.history
            },
            setClient: noop
        }
    })
    const { ContextManager, buildGroupEnvironmentPrompt } = load(
        'src/services/llm/ContextManager.js',
        ['ContextManager', 'buildGroupEnvironmentPrompt'],
        { chatLogger: quiet, config, historyManager }
    )
    const { resolveChannelSystemPrompt } = load('src/services/llm/SystemPromptConfig.js', [
        'resolveChannelSystemPrompt'
    ])
    const memoryTypes = load('src/services/memory/MemoryTypes.js', ['MemoryCategory', 'getCategoryLabel'])
    const { memoryService } = load('src/services/memory/MemoryService.js', ['memoryService'], {
        chatLogger: quiet,
        ...memoryTypes,
        databaseService: {
            init: failIO,
            db: {
                prepare(sql) {
                    assert.ok(sql.includes('UPDATE structured_memories SET access_count'))
                    return {
                        run() {
                            safety.memoryAccessUpdates++
                        }
                    }
                }
            }
        }
    })
    memoryService.ensureInit = async () => {}
    memoryService.getMemoriesByUser = async () => structuredClone(state.memories)
    const memoryManager = {
        getGroupMemoryContext: async () => state.groupMemory,
        getMemoryContext: async () => '',
        extractMemoryFromConversation: async () => {}
    }
    const memoryAssembly = load(
        'src/services/llm/MemoryContextAssembly.js',
        ['buildMemoryBlock', 'buildKnowledgeGraphBlock', 'getMemoryToolGuides'],
        {
            chatLogger: quiet,
            __testImport: async name => {
                if (name === '../memory/MemoryService.js') return { memoryService }
                if (name === '../storage/MemoryManager.js') return { memoryManager }
                if (name === '../storage/KnowledgeGraphService.js')
                    return {
                        knowledgeGraphService: { init: async () => {}, getKnowledgeContext: () => state.graph }
                    }
                throw new Error(`Unexpected isolated dependency: ${name}`)
            }
        },
        source => source.replaceAll(/await import\(('.*?')\)/g, 'await __testImport($1)')
    )
    const { PromptCacheService } = load('src/services/llm/PromptCacheService.js', ['PromptCacheService'], {
        chatLogger: quiet
    })
    const channel = {
        id: 'bym-fixture',
        name: 'Offline BYM',
        adapterType: 'openai',
        models: ['fixture-model'],
        enabled: true,
        apiInterface: 'responses',
        baseUrl: 'http://offline.invalid/v1',
        advanced: { llm: {}, streaming: {} },
        ...channelOverrides
    }
    // Preserve the adapter identity but expose only sendMessage on the Responses path.
    const wiredClient = Object.create(realClient)
    wiredClient.sendMessage = (message, options) => {
        const { event: _event, _beforeStreamChatEffects: _callback, ...snapshot } = options
        finalOptions.push(structuredClone(snapshot))
        return realClient.sendMessage(message, options)
    }
    wiredClient.setOnMessageWithToolCall = noop
    Object.defineProperty(wiredClient, 'streamMessage', {
        configurable: true,
        get() {
            if (state._streamMessageOverride) return state._streamMessageOverride
            if (state.forceDirectStream) return realClient.streamMessage.bind(realClient)
            // 显式 SSE 帧 fixtures 走 sendMessage 路径，交由 SDK fetch 消费帧。
            if (state.sseFrames) return undefined
            if (providerFetch || sdkStream || directStream || channel.apiInterface === 'chat') {
                return realClient.streamMessage.bind(realClient)
            }
            return undefined
        },
        set(value) {
            state._streamMessageOverride = value
        }
    })
    if (directStream) wiredClient.applyTextOnlyFilter = realClient.applyTextOnlyFilter.bind(realClient)
    if (probeSimplifiedStream) {
        wiredClient.name = 'openai'
        wiredClient.streamMessage = async function* () {
            yield { type: 'text', text: 'BYM simplified stream' }
            yield { type: 'usage', usage: { prompt_tokens: 10, completion_tokens: 2 } }
        }
    }
    const channels = [channel, ...alternativeChannels.map(ch => ({ ...channel, ...ch }))]
    const available = model => channels.filter(ch => ch.models.includes(model))
    const channelManager = {
        channels: new Map(channels.map(ch => [ch.id, ch])),
        init: async () => {},
        getBestChannel: model => (managed ? (available(model)[0] ?? null) : null),
        getAvailableChannels: (model, { excludeChannelId } = {}) =>
            managed ? available(model).filter(candidate => candidate.id !== excludeChannelId) : [],
        getNextAvailableKey: () => null,
        getChannelKey: () => ({ key: 'fixture-key', keyIndex: 0 }),
        getCurrentBaseUrl: () => undefined,
        getActualModel: (id, model) => {
            const actualModel = channelManager.channels.get(id)?.overrides?.modelMapping?.[model]
            return { actualModel: actualModel || model, mapped: Boolean(actualModel) }
        },
        startRequest: noop,
        endRequest: noop,
        reportUsage: noop,
        reportSuccess: noop,
        reportError: (_channelId, data) => reports.push(structuredClone(data)),
        resetChannelError: noop
    }
    const LlmService = {
        getModel: () => 'fixture-model',
        getSystemPrompt: id => state.presetPrompts[id],
        getChatClient: async () => wiredClient,
        createClient: async options => {
            const client = clientForChannel?.(options.channel ?? channel)
            if (client) return client
            Object.assign(realClient.options, options)
            realClient.tools = options.preSelectedTools || []
            return wiredClient
        }
    }
    const retryPolicy = load(
        'src/services/llm/BackoffPolicy.js',
        ['classifyRetryError', 'expectRetryable', 'pickChannelRetryPolicy'],
        { chatLogger: quiet }
    )
    const { delegateRequest } = load('src/services/llm/LlmDelegator.js', ['delegateRequest'], {
        chatLogger: logger,
        projectLogError,
        formatUsageProviderError,
        EMPTY_USAGE_REPLY,
        USAGE_REQUEST_SNAPSHOT,
        normalizeToolChoice: tooling.normalizeToolChoice,
        config,
        OpenAIClient,
        channelManager,
        LlmService,
        PromptCacheService,
        ...retryPolicy,
        computeDelay: () => 0
    })
    const scope = {
        init: async () => {},
        getGroupSettings: async () => ({}),
        checkUsageLimit: async () => ({ allowed: true }),
        isGlobalModelForbidden: async () => false,
        getGroupSettings: async () => ({}),
        getGroupChannelConfig: async () => null,
        getEffectiveSettings: async () => ({}),
        getIndependentPrompt: async (_g, _u, prompt) => ({ prompt }),
        incrementUsage: async () => ({ success: true })
    }
    const contextManager = {
        init: async () => {},
        acquireLock: async key => {
            locks.push(key)
            return { release: noop }
        },
        getConversationId: ContextManager.prototype.getConversationId,
        getContextHistory: async (...args) => {
            selectedReads.push(args)
            if (readPersistedHistory) return ContextManager.prototype.getContextHistory(...args)
            return structuredClone(state.history).slice(-args[1])
        },
        getIsolationMode: ContextManager.prototype.getIsolationMode,
        buildLabeledContext: value =>
            ContextManager.prototype.buildLabeledContext.call(ContextManager.prototype, value),
        addUserLabelToContent: (...args) => ContextManager.prototype.addUserLabelToContent(...args),
        recordRequest: () => 1,
        clearSessionState: key => clears.push(['session', key]),
        clearQueue: key => clears.push(['queue', key]),
        clearGroupContextCache: key => clears.push(['groupCache', key]),
        updateContext: async () => {},
        checkAutoEnd: async () => ({ shouldEnd: false })
    }
    const preset = { id: 'default', tools: { enableBuiltinTools: true } }
    const statsFile = 'src/services/stats/StatsService.js'
    const { statsService } = load(
        statsFile,
        ['statsService'],
        {
            chatLogger: quiet,
            fs: { existsSync: () => false },
            path,
            fileURLToPath,
            moduleUrl: new URL(statsFile, root).href,
            telemetryService: { recordUsage: noop },
            usageStats: {
                record: async row => usageRecords.push(structuredClone(row)),
                estimateMessagesTokens: () => 7,
                estimateTokens: () => 3
            }
        },
        source => source.replace('import.meta.url', 'moduleUrl')
    )
    statsService.markDirty = noop // No filesystem flush; retain recordApiCall and its normalization.
    const originalRecordApiCall = statsService.recordApiCall.bind(statsService)
    statsService.recordApiCall = async value => {
        apiStats.push(structuredClone(value))
        return originalRecordApiCall(value)
    }
    const { chatService } = load(
        'src/services/llm/ChatService.js',
        ['chatService'],
        {
            chatLogger: logger,
            projectLogError,
            config,
            contextManager,
            LlmService,
            channelManager,
            PromptCacheService,
            ...memoryAssembly,
            memoryManager,
            delegateRequest: args => {
                resolverStates.push({
                    base: args.requestOptions.systemOverride,
                    resolved: args.resolveChannelPrompt(channel).systemPrompt,
                    alternate: args.resolveChannelPrompt({
                        systemPromptConfig: { mode: 'inherit', suffix: 'ALTERNATE_SUFFIX' }
                    }).systemPrompt
                })
                return delegateRequest(args)
            },
            buildGroupEnvironmentPrompt,
            buildGroupAttention,
            AUTO_CLEAN_NOTICE: '',
            normalizeInlineImageContent,
            imageService: {
                prepareImageForApi: async url => ({ url })
            },
            historyManager,
            presetManager: {
                init: async () => {},
                get: id => (id === 'default' ? preset : undefined),
                isContextCleared: () => false,
                markContextCleared: key => clears.push(['marker', key]),
                buildSystemPrompt: () => state.systemPrompt,
                replaceVariables: value => value
            },
            getScopeManager: () => scope,
            databaseService: { initialized: true },
            setToolContext: noop,
            getAllTools: async () => tools,
            applySkillToolConstraints: value => value,
            resolveToolPermission: () => 'user',
            getSkillToolConstraints: () => ({}),
            resolveConfiguredThinkingOptions: () => ({}),
            resolveConfiguredToolChoice: () => (tools.length ? { type: 'auto' } : { type: 'none' }),
            resolveTemperature,
            resolveChannelSystemPrompt,
            parsePersonalTagDefinitions: prompt =>
                prompt.includes('TAG_DEFINITION') ? new Map([['tag', {}]]) : new Map(),
            buildPersonalTagContext: () => state.tag,
            parsePersonalTagChanges: text => ({ text, changes: [] }),
            enforceMaxCharacters: noop,
            ...switchChainBindings,
            statsService,
            global: {
                chatAiSkillsLoader: {
                    getSkillDocumentInstructions: input =>
                        typeof state.skill === 'function' ? state.skill(input) : state.skill
                }
            },
            __testImport: async name => {
                if (name === '../../core/cache/RedisClient.js') {
                    return {
                        redisClient: {
                            isConnected: true,
                            del: async key => clears.push(['redis', key]),
                            client: { srem: async (set, key) => clears.push([set, key]) }
                        }
                    }
                }
                assert.equal(name, '../storage/KnowledgeService.js')
                return { knowledgeService: { init: async () => {}, buildKnowledgePrompt: () => state.knowledge } }
            }
        },
        source => source.replaceAll(/await import\(('[^']+')\)/g, 'await __testImport($1)')
    )
    return {
        root: root.pathname,
        state,
        settings,
        channel,
        wires,
        usageRecords,
        saves,
        reads,
        selectedReads,
        locks,
        clears,
        clearHistory: (...args) => chatService.clearHistory(...args),
        chatService,
        wiredClient,
        contextManager,
        sendUnmanaged(stream) {
            return delegateRequest({
                initialClient: wiredClient,
                initialModel: 'fixture-model',
                userMessage: { role: 'user', content: [{ type: 'text', text: 'hi' }] },
                requestOptions: { model: 'fixture-model', stream, disableHistoryRead: true, disableHistorySave: true },
                testMode: true
            })
        },
        finalOptions,
        apiStats,
        logs,
        apiErrorStatuses,
        diagnostics,
        reports,
        apiStats,
        toolRecords,
        toolLogs,
        imageFetches,
        parserLogs,
        resolverStates,
        realClient,
        SendMessageOption,
        safety,
        response,
        logService,
        enableDirectStream() {
            state.forceDirectStream = true
        },
        useEchoTool(name, handler) {
            const definition = {
                name,
                description: 'Fixture echo',
                inputSchema: { type: 'object', properties: { value: { type: 'string' } } },
                serverName: 'builtin',
                isBuiltin: true
            }
            const { BuiltinMcpServer, resolveDangerousTools } = load(
                'src/mcp/BuiltinMcpServer.js',
                ['BuiltinMcpServer', 'resolveDangerousTools'],
                {
                    chatLogger: logger,
                    config,
                    isContextBoundMemoryTool: () => false,
                    validateParams: () => ({ valid: true }),
                    testStorage: asyncLocalStorage
                },
                source =>
                    source
                        .slice(0, source.indexOf('export const builtinMcpServer ='))
                        .replace(/const __filename = .*\nconst __dirname = .*\n/, '')
                        .replaceAll("await import('../core/utils/helpers.js')", '({ asyncLocalStorage: testStorage })')
            )
            const builtinMcpServer = Object.assign(Object.create(BuiltinMcpServer.prototype), {
                jsTools: new Map(),
                getCustomTools: () => [],
                modularTools: [{ ...definition, handler }],
                createRequestContext: () => ({}),
                buildChaiteToolContext: () => ({}),
                formatResult: value => value
            })
            const { McpManager } = load(
                'src/mcp/McpManager.js',
                ['McpManager'],
                {
                    chatLogger: logger,
                    config,
                    builtinMcpServer,
                    resolveDangerousTools,
                    getAdapterToolIdentity: tooling.getToolIdentity,
                    sanitizeToolResultForLog,
                    isContextBoundMemoryTool: () => false,
                    testStats: testStatsService
                },
                source =>
                    source
                        .slice(0, source.indexOf('export const mcpManager ='))
                        .replace(/const __filename = .*\nconst __dirname = .*\n/, '')
                        .replace(/^const MCP_SERVERS_FILE = .*\n/m, '')
                        .replace(/^export \{[\s\S]*?\} from '[^']+'\n/m, '')
                        .replace("await import('../services/stats/StatsService.js')", '({ statsService: testStats })')
            )
            const mcpManager = Object.assign(Object.create(McpManager.prototype), {
                toolAttemptSequence: 0,
                getTool: () => definition,
                withToolSourceMeta: value => value,
                addToolLog: value => toolLogs.push(value)
            })
            const { SkillsAgent } = load('src/services/agent/SkillsAgent.js', ['SkillsAgent'], {
                chatLogger: logger,
                mcpManager,
                getToolIdentity: tooling.getToolIdentity,
                resolveToolPermission: () => 'user',
                normalizeToolExecutionResult,
                isToolResultError: value => value?.isError === true,
                toolFilterService: { checkToolAccess: () => ({ allowed: true }) }
            })
            const agent = Object.assign(new SkillsAgent(), {
                initialized: true,
                getVisibleSkills: () => [{ ...definition, source: 'builtin' }],
                getSkill: () => definition,
                _getExecutionConfig: () => ({ timeout: 0 })
            })
            tools.push(...agent.getExecutableSkills())
            return agent.executionLog
        },
        async runBym(e, reply) {
            state.bymError = undefined
            const parserFile = 'src/utils/messageParser.js'
            const parser = load(
                parserFile,
                ['cleanCQCode', 'buildEventTextWithAt', 'renderSegmentsToText', 'parseForwardMessage'],
                {
                    moduleUrl: new URL(parserFile, root).href,
                    createRequire: () => failIO,
                    performance,
                    AbortSignal,
                    StandardBotApi,
                    detectImageMagicBytes,
                    logger: Object.fromEntries(
                        ['debug', 'info', 'warn', 'error'].map(level => [level, (...args) => parserLogs.push(args)])
                    ),
                    fetchWithLimit: async (...args) => {
                        imageFetches.push(args[0])
                        return state.fetchForwardImage(...args)
                    }
                },
                source => source.replace('import.meta.url', 'moduleUrl').replace(/^export \{ cleanCQCode \}$/m, '')
            )
            const { bym } = load(
                'apps/bym.js',
                ['bym'],
                {
                    config,
                    plugin: class {},
                    ProactiveChatService,
                    StandardBotApi,
                    logger: {
                        ...logger,
                        error: (message, error) => {
                            logger.error(message, error)
                            if (message === '[BYM] Error:') state.bymError = error
                        }
                    },
                    ensureScopeManager: async () => scope,
                    isSelfMessage: () => false,
                    isMessageProcessed: () => false,
                    markMessageProcessed: noop,
                    checkTriggerAccess: () => true,
                    ...parser,
                    emojiThiefService: { tryTrigger: noop },
                    statsService,
                    setTimeout: callback => callback(),
                    __testImport: async name => {
                        if (name === '../src/services/llm/LlmService.js') return { LlmService }
                        assert.equal(name, '../src/services/llm/ChatService.js')
                        return { chatService }
                    }
                },
                source => source.replaceAll(/await import\(('[^']+')\)/g, 'await __testImport($1)')
            )
            return Object.assign(new bym(), { e, reply }).bym()
        },
        async send(extras = {}) {
            return chatService.sendMessage({
                userId: 'fixture-user',
                groupId: 'fixture-group',
                event: event('SENDER_A'),
                model: 'fixture-model',
                message: 'CURRENT',
                disableTools: tools.length === 0,
                skipStats: true,
                maxTokens: 256,
                ...extras
            })
        }
    }
}

export function event(sender) {
    return {
        user_id: sender,
        group_id: 'fixture-group',
        group_name: 'Fixture Group',
        sender: { card: sender },
        bot: {}
    }
}
export function text(item) {
    return (item?.content || []).map(part => part.text || '').join('')
}
export function system(payload) {
    return (
        payload.input
            .filter(item => ['system', 'developer'].includes(item.role))
            .map(text)
            .join('\n') + (payload.instructions || '')
    )
}
export function background(payload) {
    return payload.input.filter(item => item.role === 'user' && text(item).startsWith('【本轮群聊背景】'))
}
export function user(text) {
    return { role: 'user', content: [{ type: 'text', text }] }
}
