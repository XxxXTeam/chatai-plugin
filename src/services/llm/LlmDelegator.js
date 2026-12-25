/**
 * @fileoverview LLM 请求委托器
 * @module services/llm/LlmDelegator
 * @description 完整的 LLM 发送执行器（完全委托模式的核心）。
 *
 * 调用方（对话/Agent/旁路）只负责组装 userMessage 与 requestOptions 模板；
 * 渠道管理、Key 轮换、渠道切换、模型切换、错误分类、退避与审计追踪全部由
 * 本委托器接管，不再各自内联重试实现。
 *
 * 语义基线（与 ChatService 原重试循环同口径，配置以 llm.fallback 为准）：
 * 1. 模型 → 渠道 → Key 三级迭代；备选模型只在主模型所有渠道耗尽后启用；
 * 2. 候选渠道全程做模型过滤（models 包含 / 通配符 `*` / 模型映射目标），
 *    不支持该模型的渠道一律不参与，避免向渠道发出它没有的模型请求；
 * 3. 空响应独立预算 emptyRetries；重试/切换不重复计费：已试 Key 与已试渠道
 *    集合共同防循环，Key 切换独立预算 maxKeySwitches = max(2, maxRetries*2)；
 * 4. 错误分类与可重试白名单与 BackoffPolicy 同口径（403 不归 auth、client/unknown
 *    不触发切换）；同一请求内同一渠道只累加一次渠道级 errorCount；
 * 5. 兼容旧路径的空文本收场；普通 OpenAI 流式对话没有可用内容或工具日志时按空响应处理；
 * 6. lockChannel（渠道健康检查/连通性测试专用）：锁定初始渠道，跳过渠道模型过滤
 *    检查、禁止渠道切换、忽略备选模型，仅在该渠道内按重试预算重试，避免测到别的渠道。
 */

import { setTimeout as sleep } from 'node:timers/promises'
import { inspectProviderRequest, USAGE_REQUEST_SNAPSHOT } from '../../core/adapters/providerAttempt.js'
import { chatLogger } from '../../core/utils/logger.js'
import { LlmService } from './LlmService.js'
import { channelManager } from './ChannelManager.js'
import { computeDelay, classifyRetryError, expectRetryable, pickChannelRetryPolicy } from './BackoffPolicy.js'
import { startModelPassBudget } from './ModelPassBudget.js'
import { projectLogError } from '../stats/LogMetadata.js'
import { PromptCacheService } from './PromptCacheService.js'
import { EMPTY_USAGE_REPLY, formatUsageProviderError, inspectUsageRequest } from '../stats/UsageFailure.js'
import config from '../../../config/config.js'
import { channelDisplayHealthStore } from '../health/channelDisplayHealth.js'
import { getChannelConfigSignature, isRealDelegateSuccessSource } from '../health/ChannelDisplayHealthStore.js'
import { normalizeToolChoice } from '../../core/adapters/tooling.js'

const logger = chatLogger

/** 模型不匹配专用错误标识：与普通 API 错误区分，不重试直接换渠道 */
const MODEL_MISMATCH = 'LLM_DELEGATOR_MODEL_MISMATCH'
/** 渠道所有 Key 暂不可用专用错误标识：不计 Key 健康失败，直接换渠道 */
const ALL_KEYS_UNAVAILABLE = 'LLM_DELEGATOR_ALL_KEYS_UNAVAILABLE'
const routeChannelLabel = channel => channel?.name || channel?.id || null
const routeChannelRef = channel => (channel ? { id: channel.id, name: channel.name } : null)
const traceErrorCategory = error => {
    if (error?.code === MODEL_MISMATCH) return 'model-mismatch'
    const message = typeof error === 'string' ? error : error?.message
    return typeof message === 'string' ? classifyRetryError(message).type : 'unknown'
}
/**
 * 判断选 Key 结果是否表示渠道当前没有可用 Key（兼容只返回 keyIndex 的测试替身）。
 * @param {any} keyInfo
 * @returns {boolean}
 */
const isKeyInfoUnavailable = keyInfo => Boolean(keyInfo) && (keyInfo.unavailable === true || keyInfo.key === null)
/**
 * 从错误对象提取 Retry-After（毫秒），供 Key 熔断冷却尊重上游限流/额度重置时间。
 * @param {any} error
 * @returns {number}
 */
function extractRetryAfterMs(error) {
    if (!error || typeof error !== 'object') return 0
    const direct = Number(error.retryAfterMs ?? error.retry_after_ms)
    if (Number.isFinite(direct) && direct > 0) return direct
    const seconds = Number(error.retryAfter ?? error.retry_after)
    if (Number.isFinite(seconds) && seconds > 0) return Math.ceil(seconds * 1000)
    const readHeader = headers => {
        try {
            if (!headers) return null
            if (typeof headers.get === 'function') {
                return headers.get('retry-after') ?? headers.get('x-ratelimit-reset-requests') ?? null
            }
            for (const [name, value] of Object.entries(headers)) {
                if (String(name).toLowerCase() === 'retry-after') return value
            }
        } catch {}
        return null
    }
    const header = readHeader(error.headers) ?? readHeader(error.response?.headers)
    if (header === null || header === undefined) return 0
    const text = String(header).trim()
    if (/^\d+(?:\.\d+)?$/.test(text)) return Math.ceil(Number(text) * 1000)
    const timestamp = Date.parse(text)
    if (Number.isFinite(timestamp) && timestamp > Date.now()) return timestamp - Date.now()
    return 0
}
const hasTraceReply = result => {
    try {
        return (
            hasTextContent(result) ||
            Boolean(
                result?.contents?.some(c => c.type !== 'text' && c.type !== 'reasoning') || result?.toolCallLogs?.length
            )
        )
    } catch {
        // 路由展示不重新验证、也不改变旧客户端的返回契约。
        return false
    }
}

// History selection can omit either side of a tool exchange. Keep only pairs within the selected window.
function pairDirectStreamHistory(history) {
    const paired = []
    for (let i = 0; i < history.length; i++) {
        const message = history[i]
        if (message.role === 'tool') continue
        if (message.role !== 'assistant' || !Array.isArray(message.toolCalls) || !message.toolCalls.length) {
            paired.push(message)
            continue
        }

        const calls = message.toolCalls.filter(
            call =>
                typeof call?.id === 'string' &&
                call.id.trim() &&
                typeof call.function?.name === 'string' &&
                call.function.name.trim()
        )
        const pending = new Set(calls.map(call => call.id))
        const matched = new Set()
        const results = []
        while (history[i + 1]?.role === 'tool') {
            const toolMessage = history[++i]
            if (!Array.isArray(toolMessage.content)) continue
            const content = []
            for (const result of toolMessage.content) {
                const id = result?.tool_call_id
                if (!pending.delete(id)) continue
                matched.add(id)
                // Text-only filtering requires the content-part tag even on older stored results.
                content.push(result.type === 'tool' ? result : { ...result, type: 'tool' })
            }
            if (content.length) results.push({ ...toolMessage, content })
        }

        const toolCalls = calls.filter(call => matched.delete(call.id))
        if (toolCalls.length || message.content?.length) paired.push({ ...message, toolCalls }, ...results)
    }
    return paired
}

/**
 * 判断渠道是否支持指定模型。
 * 口径与 getBestChannel / getAvailableChannels 的 models 匹配一致（包含或通配符 `*`）；
 * 此外透传模型映射目标：若渠道对源模型存在映射，且映射目标在渠道 models 内，也视为支持。
 *
 * @param {Object|null} channel - 渠道对象（可能为 null）
 * @param {string} model - 目标模型名称
 * @returns {boolean} 渠道是否支持该模型
 */
export function channelSupportsModel(channel, model) {
    if (!channel || !model) return false
    const models = channel.models
    if (Array.isArray(models)) {
        const list = models.map(m => String(m).trim()).filter(Boolean)
        if (list.includes(model) || list.includes('*')) return true
    }
    const mappingKeys = Object.keys(channel.overrides?.modelMapping || {})
    if (mappingKeys.length > 0) {
        const resolved = channelManager.getActualModel(channel.id, model)
        if (resolved.mapped && resolved.actualModel && resolved.actualModel !== model) {
            return channelSupportsModel(channel, resolved.actualModel)
        }
    }
    return false
}

/**
 * 从渠道构造发送客户端。
 * 客户端选项统一由渠道对象生成；baseOptions 只补充非渠道字段
 * （tools/event/preset/thinking/toolChoice 等）。
 *
 * @param {Object} channel - 渠道对象
 * @param {Object} [baseOptions] - 基底客户端选项（不含渠道字段）
 * @param {Object} [requestMeta] - 请求元信息 { model }
 * @returns {Promise<{client: Object|null, keyIndex: number, keyName?: string, strategy?: string}>}
 */
export async function buildClientForChannel(channel, baseOptions = {}, requestMeta = {}) {
    try {
        const index = requestMeta.keyIndex
        const hasMultiKey = Array.isArray(channel.apiKeys) && channel.apiKeys.length > 0
        const selected = index >= 0 ? channel.apiKeys?.[index] : null
        const selectedKeyObj = selected && typeof selected === 'object' ? selected : null
        const keyInfo = selected
            ? {
                  key: typeof selected === 'string' ? selected : selected.key,
                  keyIndex: index,
                  keyObj: selected,
                  keyName: selectedKeyObj?.name || `Key#${index + 1}`,
                  keyId: selectedKeyObj?.id || null,
                  strategy: channel.strategy,
                  selectionReason: 'selected',
                  probe: false
              }
            : index === -1 && !hasMultiKey
              ? {
                    key: channel.apiKey,
                    keyIndex: -1,
                    keyObj: null,
                    keyName: null,
                    keyId: null,
                    strategy: channel.strategy,
                    selectionReason: channel.apiKey ? 'single-key' : 'no-key',
                    probe: false
                }
              : channelManager.getChannelKey(channel)
        if (isKeyInfoUnavailable(keyInfo) || (index !== undefined && !keyInfo?.key)) {
            return {
                client: null,
                keyIndex: keyInfo?.keyIndex ?? -1,
                reason: keyInfo?.selectionReason || 'no-key'
            }
        }
        const clientOptions = {
            ...baseOptions,
            apiKey: keyInfo.key,
            keyIndex: keyInfo.keyIndex,
            baseUrl: channelManager.getCurrentBaseUrl(channel.id) || channel.baseUrl,
            chatPath: channel.chatPath || '',
            modelsPath: channel.modelsPath || '',
            responsePath: channel.responsePath || channel.endpoints?.responses || '',
            endpoints: channel.endpoints || {},
            apiInterface: channel.apiInterface || channel.openaiApiInterface || 'chat',
            openaiApiInterface: channel.apiInterface || channel.openaiApiInterface || 'chat',
            experimental: channel.experimental || {},
            openaiResponses: channel.openaiResponses || {},
            customHeaders: channel.customHeaders || {},
            headersTemplate: channel.headersTemplate || '',
            requestBodyTemplate: channel.requestBodyTemplate || '',
            systemPromptConfig: channel.systemPromptConfig || null,
            channelId: channel.id,
            channelName: channel.name,
            features: ['chat'],
            tools: [],
            imageConfig: channel.imageConfig || {},
            ...(channel.timeout ? { timeout: channel.timeout } : {}),
            ...(channel.userAgent ? { userAgent: channel.userAgent } : {}),
            ...(channel.xff ? { xff: channel.xff } : {}),
            /*
             * 官方搜索按「实际发送渠道」解析：回退链路会复用同一份 baseOptions，
             * 若沿用调用方缓存的主渠道配置，会让回退后的渠道套用错误的开关。
             */
            nativeSearchChannel: channel
        }
        const mapped = channelManager.getActualModel(channel.id, requestMeta.model)
        if (mapped.actualModel) {
            clientOptions.model = mapped.actualModel
        }
        const client = await LlmService.createClient({
            ...clientOptions,
            adapterType: channel.adapterType,
            channel,
            enableTools: baseOptions.enableTools !== false && !!baseOptions.preSelectedTools?.length
        })
        return {
            client,
            keyIndex: keyInfo.keyIndex,
            keyName: keyInfo.keyName,
            keyId: keyInfo.keyId || null,
            strategy: keyInfo.strategy,
            selectionReason: keyInfo.selectionReason || 'selected',
            probe: keyInfo.probe === true
        }
    } catch (error) {
        logger.debug(`[LlmDelegator] 构造渠道客户端失败: ${channel?.name}, ${error.message}`)
        return { client: null, keyIndex: -1 }
    }
}

/**
 * 从渠道模型映射解析实际请求模型。
 *
 * @param {Object|null} channel - 渠道对象
 * @param {string} model - 请求模型名称
 * @returns {string} 实际请求模型
 */
export function resolveActualModel(channel, model) {
    return channel ? channelManager.getActualModel(channel.id, model).actualModel || model : model
}

/**
 * 判断响应是否含可用内容（内容块或工具调用日志）。
 *
 * @param {Object|null} response - 客户端响应
 * @param {boolean} [requireReply=false] - 普通流式对话需要有效文本、媒体或工具日志
 * @returns {boolean} 是否可用
 */
function isUsableResponse(response, requireReply = false) {
    if (response?.toolCallLogs?.length > 0) return true
    if (!requireReply) return Boolean(response?.contents?.length)
    return Boolean(
        hasTextContent(response) ||
        response?.contents?.some(
            part =>
                (part?.type === 'image' && part.image) ||
                (part?.type === 'audio' && part.data) ||
                (part?.type === 'video' && (part.url || part.data))
        )
    )
}

/** Only project normalized counters from the existing OpenAI usage event. */
function readChatStreamUsage(usage) {
    if (!usage || typeof usage !== 'object') return null
    const { prompt_tokens, completion_tokens } = usage
    const isCount = value => Number.isSafeInteger(value) && value >= 0
    if (!isCount(prompt_tokens) || !isCount(completion_tokens)) return null
    const totalTokens = prompt_tokens + completion_tokens
    if (!isCount(totalTokens)) return null

    const counts = { prompt_tokens, completion_tokens, totalTokens }
    for (const key of ['cacheReadTokens', 'cacheWriteTokens', 'cacheReadCount', 'cacheWriteCount', 'reasoningTokens']) {
        if (isCount(usage[key])) counts[key] = usage[key]
    }
    // NewAPI forwards this alternate field in the Chat Completions usage event.
    const cacheWriteTokens = usage.prompt_tokens_details?.cache_write_tokens
    if (!counts.cacheWriteTokens && isCount(cacheWriteTokens)) {
        counts.cacheWriteTokens = cacheWriteTokens
    }
    return counts
}

/**
 * 判断响应是否含非空文本。
 *
 * @param {Object|null} response - 客户端响应
 * @returns {boolean} 是否含非空文本
 */
function hasTextContent(response) {
    return Boolean(response?.contents?.some(c => c?.type === 'text' && c.text?.trim()))
}

/**
 * LLM 委托请求核心。
 *
 * @param {Object} params - 委托参数
 * @param {Object} params.userMessage - 用户消息（内部格式 { role, content }）
 * @param {Object|null} [params.initialChannel] - 初始渠道对象（调用方已选定）
 * @param {Object|null} [params.initialClient] - 初始客户端（可选，避免首轮重建）
 * @param {string} params.initialModel - 初始请求模型
 * @param {Object} [params.clientBaseOptions] - 基底客户端选项（不含渠道字段）
 * @param {Object} [params.requestOptions] - 请求选项模板（model/maxToken/temperature 等）
 * @param {Function} [params.resolveChannelPrompt] - (channel) => { systemPrompt, systemPromptConfig, transientContextMessages? }
 * @param {Function} [params.resolveThinkingOptions] - (channel) => thinking 选项
 * @param {Function} [params.resolveToolChoiceForChannel] - (channel) => toolChoice
 * @param {Function} [params.resolveTemperatureForChannel] - (channel, actualModel) => temperature，返回 undefined 时省略
 * @param {Function} [params.resolveChannelForModel] - (model) => Promise<Object|null>，备选/主模型选渠
 * @param {Function} [params.onClientBuilt] - (channel, client) => void，委托器重建客户端后回调
 *   （供调用方补挂中间消息回调等一次性注册逻辑；初始客户端复用时不触发）
 * @param {Object} [params.modelTestObserver] - locked tests only; synchronous, non-throwing hooks.
 *   shouldCancelBeforeSend() can stop an unsent test (null result); onSend({ keyIndex, keyName, strategy }) and
 *   onResponse(model, usage) observe only adapter send metadata, never the client or response body.
 * @param {Function} [params.clientFactory] - (channel, baseOptions, { model }) => Promise<{client, keyIndex}>，
 *   自定义客户端构造器（默认 buildClientForChannel；测试/特殊场景可注入 mock 客户端）
 * @param {Object} [params.event] - Yunzai 事件对象（notifyOnFallback / reply 使用）
 * @param {string} [params.source='delegate'] - 统计/日志来源标签
 * @param {boolean} [params.isBym=false] - BYM 直接流式请求只聚合正文；无正文按空响应处理；可能共用 chat 统计标签
 * @param {boolean} [params.testMode=false] - 测试模式：跳过退避等待
 * @param {boolean} [params.lockChannel=false] - 锁定初始渠道（渠道健康检查/连通性测试专用）：
 *   跳过渠道模型过滤检查、禁止切换渠道与切换模型、仅锁定渠道内切 Key 与原地重试
 * @param {Function} [params.onRouteTrace] - 结算观察器；只反映委托路由，不代表实际 HTTP 出站
 * @param {number} [params.modelPassDeadline] - performance.now() 时间基准的总截止时刻；为可用的备选保留时间
 * @returns {Promise<Object>} 委托结果（response/usage/usedModel/usedChannel/switchChain/retryStats 等）
 */
export async function delegateRequest(params) {
    const {
        userMessage,
        initialChannel = null,
        initialClient = null,
        initialModel,
        clientBaseOptions = {},
        requestOptions = {},
        resolveChannelPrompt = null,
        resolveThinkingOptions = null,
        resolveToolChoiceForChannel = null,
        resolveTemperatureForChannel = null,
        resolveChannelForModel = null,
        onClientBuilt = null,
        modelTestObserver = null,
        recordChatStreamUsage = false,
        clientFactory = null,
        event = null,
        source = 'delegate',
        isBym = false,
        testMode = false,
        lockChannel = false,
        fallbackModels: explicitFallbackModels,
        signal: requestSignal,
        modelPassDeadline,
        onProviderAttempt,
        onRouteTrace
    } = params
    // Model passes are sequential; a cancelled adapter must settle before this changes again.
    let signal = requestSignal

    const sensitive = Array.isArray(requestOptions.historyUserContent)
    // 原始异常只用于当前尝试的分类；不要把 provider 回显交给日志、渠道或上层。
    const safeError = (error, category) => {
        const { status, code, type } = projectLogError(error)
        return Object.assign(new Error(`模型请求失败 (${category}${status ? `, HTTP ${status}` : ''})`), {
            status,
            code,
            type
        })
    }
    const testObserver = lockChannel ? modelTestObserver : null
    const chatRoute = !lockChannel && (source === 'chat' || isBym)
    // 调用方未显式给模型时，从请求选项/初始客户端渠道信息兜底
    // （如测试进程 config 为空、总结入口只传 requestOptions 的场景）
    let resolvedInitialModel = initialModel
    if (!resolvedInitialModel) {
        resolvedInitialModel =
            requestOptions?.model || initialClient?._channelInfo?.model || initialChannel?.models?.[0] || null
    }

    // 选择过的路由与最后进入适配器的路由分开；构造失败也不算出站。
    const switchChain = [{ type: 'init', channel: routeChannelLabel(initialChannel), model: resolvedInitialModel }]
    let target = { channel: initialChannel, model: resolvedInitialModel }
    let lastAdapterRoute
    let routeFailureReason
    let latestUsageFailure = null
    let currentUsageFailure = null
    let routeReportedModel = null
    let settledWithResponse = false
    // Responses 直流全程只有空正文时，用于让上层区分合成失败与真实请求异常。
    let onlyEmptyResponses = true
    let emptyResponsesError
    // 跨尝试保留最近一次带用量的空流用量，避免最后一次无 usage 时丢失。
    let emptyUsageForTrace
    let channelSwitched = false
    let keyRotationReason
    const publishRoute = () => {
        switchChain.push({
            type: settledWithResponse ? 'success' : 'failure',
            channel: routeChannelLabel(target.channel),
            model: target.effectiveModel || target.model,
            ...(!settledWithResponse && { reason: signal?.aborted ? 'aborted' : routeFailureReason || 'unknown' })
        })
        if (typeof onRouteTrace !== 'function') return
        const usedChannel = routeChannelRef(lastAdapterRoute?.channel)
        try {
            void Promise.resolve(
                onRouteTrace({
                    switchChain: switchChain.map(step => ({ ...step })),
                    initialChannel: routeChannelRef(initialChannel),
                    usedChannel,
                    usedModel: lastAdapterRoute?.model ?? resolvedInitialModel,
                    effectiveModel: lastAdapterRoute?.effectiveModel ?? null,
                    reportedModel: routeReportedModel,
                    usageError:
                        settledWithResponse || signal?.aborted
                            ? null
                            : currentUsageFailure ||
                              (routeFailureReason === 'empty'
                                  ? EMPTY_USAGE_REPLY +
                                    (latestUsageFailure ? `；最近一次上游错误：${latestUsageFailure}` : '')
                                  : null),
                    priorUsageError: settledWithResponse && !signal?.aborted ? latestUsageFailure : null,
                    keyIndex: lastAdapterRoute?.keyIndex,
                    keyName: lastAdapterRoute?.keyName ?? null,
                    keyId: lastAdapterRoute?.keyId ?? null,
                    strategy: lastAdapterRoute?.strategy ?? null,
                    ...(emptyResponsesError && { emptyResponsesError }),
                    ...(routeFailureReason === 'empty' && emptyUsageForTrace ? { emptyUsage: emptyUsageForTrace } : {}),
                    fallbackUsed: Boolean(lastAdapterRoute?.fallbackUsed),
                    channelSwitched:
                        channelSwitched ||
                        Boolean(initialChannel && usedChannel && initialChannel.id !== usedChannel.id),
                    // 这里只数实际排入下一轮的同渠道重试；Key/渠道/模型切换单独展示。
                    totalRetryCount: switchChain.filter(
                        step => step.type === 'retry' || (step.type === 'key' && step.fromKey === step.toKey)
                    ).length
                })
            ).catch(() => {})
        } catch {
            // 结算观察器不能覆盖业务结果或错误，也不能触发重发。
        }
    }
    try {
        signal?.throwIfAborted()
        await channelManager.init()
        signal?.throwIfAborted()
    } catch (error) {
        routeFailureReason = traceErrorCategory(error)
        publishRoute()
        throw error
    }
    if (testObserver?.shouldCancelBeforeSend?.()) return null

    const fallbackConfig = config.get('llm.fallback') || {}
    const fallbackModels = Array.isArray(explicitFallbackModels)
        ? explicitFallbackModels
        : fallbackConfig.enabled === false
          ? []
          : fallbackConfig.models || []
    const maxRetries = fallbackConfig.maxRetries || 3
    const retryDelay = fallbackConfig.retryDelay || 500
    const notifyOnFallback = fallbackConfig.notifyOnFallback
    const enableChannelSwitch = fallbackConfig.enableChannelSwitch !== false
    const enableKeyRotation = fallbackConfig.enableKeyRotation !== false
    const emptyRetries = fallbackConfig.emptyRetries ?? 2
    const retryJitter = Math.max(0, Math.min(0.8, Number(fallbackConfig.retryJitter ?? 0.3)))
    const fallbackBackoff = fallbackConfig.backoff || 'exponential'

    const modelsToTry = [
        resolvedInitialModel ?? initialModel,
        ...new Set(fallbackModels.filter(m => m && m !== (resolvedInitialModel ?? initialModel)))
    ]

    // 审计追踪
    const retryStats = {
        totalAttempts: 0,
        channelsTriedForMainModel: new Set(),
        keysTriedPerChannel: new Map(),
        channelsErrorReported: new Set(),
        keySwitchCount: 0,
        errors: [],
        mainModelExhausted: false
    }
    const maxKeySwitches = Math.max(2, maxRetries * 2)
    const startedChannels = new Set() // 已 startRequest 的渠道，结束时统一 endRequest

    let response = null
    let finalUsage = null
    let usedModel = resolvedInitialModel ?? initialModel
    let usedChannel = null
    let fallbackUsed = false
    let totalRetryCount = 0
    let lastError = null
    let noResponseError = null
    let upstreamReportedModel = null
    let allToolLogs = []
    const emptyBymDirectStream = Symbol('emptyBymDirectStream')
    let providerAttemptCount = 0
    let previousProviderChannel
    let previousProviderKey
    let providerAuditWrites

    const sendMessage = async (client, options, { channel, model, isMainModel, keyRotationReason }) => {
        signal?.throwIfAborted()
        if (!onProviderAttempt) return client.sendMessage(userMessage, signal ? { ...options, signal } : options)

        let sent
        let result
        let failure
        let inspectTransport
        let transportAborted
        const providerAttempt = {
            signal,
            start(metadata, headers, body, isAborted) {
                inspectTransport = inspectProviderRequest(headers, body, channel, [userMessage, options.systemOverride])
                transportAborted = isAborted
                sent = {
                    ...metadata,
                    startedAt: Date.now(),
                    attempt: ++providerAttemptCount,
                    channelSwitched: previousProviderChannel !== undefined && previousProviderChannel !== channel?.id,
                    previousChannelId: previousProviderChannel
                }
                previousProviderChannel = channel?.id
            },
            metadata(update) {
                if (sent) Object.assign(sent, update)
            }
        }
        try {
            result = await client.sendMessage(userMessage, { ...options, signal, providerAttempt })
            signal?.throwIfAborted()
            if (transportAborted?.()) throw new DOMException('Provider request timed out', 'TimeoutError')
            return result
        } catch (error) {
            failure = error
            throw error
        } finally {
            if (sent) {
                const aborted = Boolean(signal?.aborted || transportAborted())
                const success = !aborted && !failure && hasTextContent(result)
                const error = success
                    ? null
                    : aborted
                      ? 'timeout'
                      : failure
                        ? classifyRetryError(failure).type
                        : 'empty_response'
                const { keyIndex, effectiveModel, reportedModel, requestId, usage } = inspectTransport(
                    sent,
                    result?.contents
                )
                const snapshot = options[USAGE_REQUEST_SNAPSHOT]
                const inspection = !success ? inspectUsageRequest(snapshot, { channel, client, options }) : null
                const channelName = routeChannelLabel(channel) || client._channelInfo?.name
                if (
                    keyRotationReason &&
                    !sent.channelSwitched &&
                    Number.isInteger(previousProviderKey) &&
                    previousProviderKey >= 0 &&
                    Number.isInteger(keyIndex) &&
                    keyIndex >= 0
                ) {
                    switchChain.push({
                        type: 'key',
                        channel: channelName,
                        fromKey: previousProviderKey + 1,
                        toKey: keyIndex + 1,
                        reason: keyRotationReason
                    })
                }
                previousProviderKey = keyIndex
                const entry = {
                    attempt: sent.attempt,
                    channelSwitched: sent.channelSwitched,
                    previousChannelId: sent.previousChannelId,
                    stream: sent.stream === true,
                    status: sent.status,
                    channelId: channel?.id || client._channelInfo?.id,
                    channelName: channel?.name || client._channelInfo?.name,
                    requestedModel: resolvedInitialModel,
                    model,
                    keyIndex,
                    effectiveModel,
                    reportedModel,
                    requestId: !success && requestId ? (inspection?.requestId(requestId) ?? null) : requestId,
                    usage,
                    fallbackUsed: !isMainModel,
                    duration: Date.now() - sent.startedAt,
                    aborted,
                    success,
                    error,
                    usageError:
                        !aborted && failure
                            ? formatUsageProviderError(failure, { snapshot, inspection, channel, client, options })
                            : null,
                    switchChain: [
                        ...switchChain.map(step => ({ ...step })),
                        {
                            type: success ? 'success' : 'failure',
                            channel: channelName,
                            model: effectiveModel || model,
                            reason: error
                        }
                    ]
                }
                // Keep attempt rows ordered, without consuming the current model's retry budget on Redis IO.
                providerAuditWrites = (providerAuditWrites || Promise.resolve())
                    .then(() => onProviderAttempt(entry))
                    .catch(() => logger.debug(`[LlmDelegator] ${source} 尝试统计写入失败`))
            }
        }
    }

    /**
     * 记录某渠道本次请求已尝试的 Key 索引（防多 Key 循环重复计费）
     * @param {string} channelId - 渠道ID
     * @param {number} keyIndex - Key 索引
     * @returns {void}
     */
    const markKeyTried = (channelId, keyIndex) => {
        if (!channelId || !(keyIndex >= 0)) return
        if (!retryStats.keysTriedPerChannel.has(channelId)) {
            retryStats.keysTriedPerChannel.set(channelId, new Set())
        }
        retryStats.keysTriedPerChannel.get(channelId).add(keyIndex)
    }

    /** @type {(channelId: string) => Set<number>|null} 渠道已试 Key 集合 */
    const getTriedKeys = channelId => retryStats.keysTriedPerChannel.get(channelId) || null

    /**
     * 标记渠道活跃（委托器统一管理 start/end 配对）
     * @param {Object} channel - 渠道对象
     * @returns {void}
     */
    const markChannelActive = channel => {
        if (channel && !startedChannels.has(channel.id)) {
            channelManager.startRequest(channel.id)
            startedChannels.add(channel.id)
        }
    }

    /**
     * 按渠道级/全局策略计算退避并等待
     * @param {number} attempt - 重试序号（从 1 开始）
     * @param {Object} channel - 当前渠道
     * @returns {Promise<void>}
     */
    const waitBackoff = async (attempt, channel) => {
        signal?.throwIfAborted()
        const retryPolicy = pickChannelRetryPolicy(channel, retryDelay, fallbackBackoff)
        const delay = computeDelay(attempt, {
            backoff: retryPolicy.backoff,
            baseDelay: retryPolicy.delay,
            maxDelay: 10000,
            jitterRatio: retryJitter
        })
        logger.debug(`[LlmDelegator] ${source} 退避 ${delay}ms (${retryPolicy.backoff})`)
        if (!testMode && delay > 0) {
            try {
                await sleep(delay, undefined, { signal })
            } catch (error) {
                signal?.throwIfAborted()
                throw error
            }
        }
    }

    /** 模型不匹配错误构造（带标识，catch 里识别为立即换渠道） */
    const modelMismatchError = channelName => {
        const error = new Error(`渠道 ${channelName} 不支持模型，已跳过`)
        error.code = MODEL_MISMATCH
        return error
    }

    /**
     * 记录 Key 选择事件（故障切换/恢复试用/自动回切/手动切回），供调用记录展示。
     * @param {Object} channel - 渠道对象
     * @param {Object} keyInfo - getChannelKey/getNextAvailableKey 返回的选择结果
     */
    const recordKeySelectionEvent = (channel, keyInfo) => {
        if (!channel || !keyInfo || !Number.isInteger(keyInfo.keyIndex) || keyInfo.keyIndex < 0) return
        const reason = keyInfo.selectionReason
        const channelLabel = routeChannelLabel(channel)
        const key = keyInfo.keyIndex + 1
        const keyId = keyInfo.keyId || keyInfo.keyObj?.id || null
        if (reason === 'failover') {
            const primary =
                typeof channelManager.getPrimaryKeyEntry === 'function'
                    ? channelManager.getPrimaryKeyEntry(channel)
                    : null
            switchChain.push({
                type: 'key-failover',
                channel: channelLabel,
                fromKey: primary ? primary.index + 1 : null,
                toKey: key,
                keyId,
                reason: 'failover'
            })
        } else if (reason === 'probe') {
            switchChain.push({ type: 'key-probe', channel: channelLabel, key, keyId, reason: 'probe' })
        } else if (reason === 'failback') {
            switchChain.push({ type: 'key-failback', channel: channelLabel, key, keyId, reason: 'auto-failback' })
        } else if (reason === 'manual-switch') {
            switchChain.push({
                type: 'key-manual-switch',
                channel: channelLabel,
                key,
                keyId,
                reason: 'manual-switch'
            })
        }
    }

    /**
     * 切换 Key：选择下一可用 Key 并重建 client。
     * @param {Object} channel - 渠道对象
     * @param {number} currentKeyIndex - 当前 Key 索引
     * @param {string} reason - 切换原因
     * @returns {Promise<{keyIndex: number}|null>} 新 Key 索引；无可切换返回 null
     */
    const tryRotateKey = async (channel, currentKeyIndex, reason) => {
        // lockChannel：健康检查/连通性测试只测当前 Key，不做 Key 轮换，避免稀释真实错误
        if (
            lockChannel ||
            !enableKeyRotation ||
            !channel ||
            currentKeyIndex < 0 ||
            retryStats.keySwitchCount >= maxKeySwitches
        ) {
            return null
        }
        const nextKey = channelManager.getNextAvailableKey(channel.id, currentKeyIndex, getTriedKeys(channel.id))
        if (!nextKey) return null
        logger.info(
            `[LlmDelegator] ${source} ${reason}后切换Key: ${channel.name} Key#${currentKeyIndex + 1} -> Key#${nextKey.keyIndex + 1}${nextKey.probe ? '（恢复试用）' : ''}`
        )
        if (nextKey.probe) {
            switchChain.push({
                type: 'key-probe',
                channel: routeChannelLabel(channel),
                key: nextKey.keyIndex + 1,
                keyId: nextKey.keyId || nextKey.keyObj?.id || null,
                reason
            })
        } else if (nextKey.selectionReason === 'failover') {
            switchChain.push({
                type: 'key-failover',
                channel: routeChannelLabel(channel),
                fromKey: currentKeyIndex + 1,
                toKey: nextKey.keyIndex + 1,
                keyId: nextKey.keyId || nextKey.keyObj?.id || null,
                reason: 'failover'
            })
        }
        keyRotationReason = reason
        retryStats.keySwitchCount++
        markKeyTried(channel.id, nextKey.keyIndex)
        return { keyIndex: nextKey.keyIndex, keyName: nextKey.keyName || null, keyId: nextKey.keyId || null }
    }

    /**
     * 切换渠道：选择渠道并返回其起始 Key。
     * @param {Object} channel - 当前渠道
     * @param {string} model - 请求模型
     * @param {string} reason - 切换原因
     * @param {Set<string>} triedSet - 本模型迭代内已尝试的渠道集合（按模型隔离）
     * @returns {Promise<{channel: Object, keyIndex: number}|null>} 新渠道与起始 Key；无可切换返回 null
     */
    const tryRotateChannel = async (channel, model, reason, triedSet) => {
        if (!enableChannelSwitch) return null
        const candidates = channelManager
            .getAvailableChannels(model, { excludeChannelId: channel?.id })
            .filter(ch => ch.id !== channel?.id)
            .filter(ch => !triedSet.has(ch.id))
            .filter(ch => channelSupportsModel(ch, model))
            .filter(
                ch =>
                    !onProviderAttempt ||
                    typeof channelManager.peekUsableChannelKey !== 'function' ||
                    channelManager.peekUsableChannelKey(ch)
            )
        if (candidates.length === 0) return null
        for (const altChannel of candidates) {
            const keyInfo = channelManager.getChannelKey(altChannel)
            // 目标渠道所有 Key 不可用（并发冷却等竞态）：跳过，避免携带空 Key 发送
            if (isKeyInfoUnavailable(keyInfo)) {
                logger.debug(`[LlmDelegator] ${source} 渠道 ${altChannel.name} 无可用 Key，跳过切换`)
                triedSet.add(altChannel.id)
                continue
            }
            logger.info(`[LlmDelegator] ${source} ${reason}后切换渠道: ${channel?.name} -> ${altChannel.name}`)
            switchChain.push({
                type: 'channel',
                from: routeChannelLabel(channel),
                to: routeChannelLabel(altChannel),
                reason
            })
            recordKeySelectionEvent(altChannel, keyInfo)
            triedSet.add(altChannel.id)
            // 全局统计口径保留（主模型耗尽判定与审计报表读取该集合）
            retryStats.channelsTriedForMainModel.add(altChannel.id)
            channelSwitched = true
            markKeyTried(altChannel.id, keyInfo.keyIndex)
            return { channel: altChannel, keyIndex: keyInfo.keyIndex, keyInfo }
        }
        return null
    }

    /**
     * 单模型迭代：主模型/备选模型共用。
     * @param {string} model - 请求模型
     * @param {boolean} isMainModel - 是否主模型
     * @returns {Promise<boolean|symbol|null>} 成败、BYM 直接流式无正文或取消
     */
    const runModelPass = async (model, isMainModel) => {
        signal?.throwIfAborted()
        // 渠道切换仅主模型可用（维持原 ChatService 语义：备选模型只切 Key + 原地重试）
        // lockChannel 场景渠道切换恒无效：健康检查/连通性测试只测锁定渠道
        // 切换候选集按模型迭代隔离（runModelPass 每次新建）：每个模型的重试链独立循环其支持渠道
        const modelTriedChannels = new Set()
        const trySwitchChannel = async (ch, mdl, reason) =>
            lockChannel
                ? null
                : isMainModel
                  ? tryRotateChannel(ch, mdl, reason, modelTriedChannels)
                  : tryRotateChannel(ch, mdl, reason, modelTriedChannels)
        const channelFailStreak = new Map() // 渠道连续失败计数（抛错与空返回均计入）
        const bumpStreak = ch => {
            if (ch) channelFailStreak.set(ch.id, (channelFailStreak.get(ch.id) || 0) + 1)
        }
        let retryCount = 0
        let emptyRetryCount = 0
        // HTTP 400/403 可能只是当前上游不兼容/无权限；每条渠道+Key 独立有限原地预算。
        // 不占整个模型的旧预算，避免最后切到的路由没有真正发送就退出。
        const httpRouteRetries = new Map()

        // 确定起始渠道：主模型用调用方选定渠道，备选模型按模型选渠
        // lockChannel 场景只允许使用锁定渠道，缺失时直接失败（不自动选渠）
        let currentChannel = null
        let currentKeyIndex = -1
        let builtKeyInfo
        let currentClient = null
        let clientChannelSignature = null
        const captureChannelSignature = channel => {
            try {
                return isRealDelegateSuccessSource({ source, lockChannel, testMode })
                    ? getChannelConfigSignature(channel)
                    : null
            } catch {
                return null
            }
        }
        const recordDisplayCall = success => {
            if (!clientChannelSignature || requestSignal?.aborted) return
            // 仅记录实际使用且配置未变的渠道，展示状态异常不能触发重试。
            try {
                const savedChannel = channelManager.get(currentChannel.id)
                if (!savedChannel || getChannelConfigSignature(savedChannel) !== clientChannelSignature) return
                if (success) channelDisplayHealthStore.recordRealDelegateSuccess(savedChannel, Date.now())
                else channelDisplayHealthStore.recordRealDelegateFailure(savedChannel, Date.now())
            } catch (error) {
                logger.debug('[LlmDelegator] 渠道展示状态记录失败:', error.message)
            }
        }
        target = { channel: null, model }
        routeFailureReason = undefined
        keyRotationReason = undefined
        const fallbackStep = !isMainModel ? { type: 'fallback', channel: null, model } : null
        if (fallbackStep) switchChain.push(fallbackStep)
        if (isMainModel && initialChannel) {
            currentChannel = initialChannel
            currentClient = initialClient
            if (currentClient) clientChannelSignature = captureChannelSignature(currentChannel)
            currentKeyIndex =
                clientBaseOptions?.keyIndex ??
                initialClient?.options?.keyIndex ??
                (onProviderAttempt ? initialClient?._channelInfo?.keyIndex : undefined) ??
                -1
        } else if (lockChannel) {
            currentChannel = null
        } else {
            const resolved = resolveChannelForModel ? await resolveChannelForModel(model) : null
            signal?.throwIfAborted()
            currentChannel =
                resolved ||
                (onProviderAttempt
                    ? channelManager.getBestChannel(model, { requireUsableKey: true })
                    : channelManager.getBestChannel(model))
        }

        target.channel = currentChannel
        if (fallbackStep) fallbackStep.channel = routeChannelLabel(currentChannel)

        if (!currentChannel) {
            // 无任何渠道可用且调用方直接提供了可发送客户端（mock/外部客户端，未归属渠道）：
            // 委托器统一收口发送一次——无渠道/Key/模型切换语义，但保证所有 LLM 请求都经委托器
            if (
                !lockChannel &&
                (!onProviderAttempt || isMainModel) &&
                initialClient &&
                typeof initialClient.sendMessage === 'function'
            ) {
                logger.debug(`[LlmDelegator] ${source} 无渠道归属客户端，委托器收口直发: model=${model}`)
                const privateOptions = { ...requestOptions }
                const snapshot =
                    onRouteTrace || onProviderAttempt ? (privateOptions[USAGE_REQUEST_SNAPSHOT] = {}) : null
                // 兼容入口复用原请求选项，不保证按候选模型发出。
                const effectiveModel =
                    privateOptions.model || initialClient?._channelInfo?.model || resolvedInitialModel
                target = { channel: initialChannel, model: resolvedInitialModel, effectiveModel }
                lastAdapterRoute = {
                    ...target,
                    keyIndex: clientBaseOptions?.keyIndex ?? initialClient?.options?.keyIndex
                }
                routeReportedModel = null
                switchChain.push({
                    type: 'unmanaged',
                    channel: routeChannelLabel(initialChannel),
                    model: effectiveModel
                })
                let result
                try {
                    result = await sendMessage(initialClient, privateOptions, { model, isMainModel })
                } catch (error) {
                    if (onRouteTrace) {
                        currentUsageFailure = formatUsageProviderError(error, {
                            channel: initialChannel,
                            client: initialClient,
                            options: privateOptions,
                            snapshot
                        })
                    }
                    throw error
                } finally {
                    if (snapshot) snapshot.request = snapshot.requestId = snapshot.status = null
                }
                routeReportedModel = result?.model || null
                if (result?.model) {
                    upstreamReportedModel = result.model
                }
                usedModel = model
                usedChannel = initialChannel
                response = result
                finalUsage = result?.usage || {}
                allToolLogs = result?.toolCallLogs || []
                return true
            }
            routeFailureReason = 'no-channel'
            currentUsageFailure = null
            lastError = new Error(lockChannel ? '未找到被测试的锁定渠道' : `未找到支持模型 ${model} 的可用渠道`)
            logger.warn(`[LlmDelegator] ${source} ${lastError.message}`)
            return false
        }

        // 本模型迭代的起始渠道入试集（切换候选按模型隔离，防跨模型误判耗尽）
        modelTriedChannels.add(currentChannel.id)

        // 首选渠道模型过滤：调用方选渠的兜底口径（如 getChatClient 的"首个启用渠道"）
        // 不校验模型，可能选出不含该模型的渠道；这里兜住并换到真正支持该模型的渠道。
        // 仅当渠道未在渠道管理器登记（无 models 定义，如 getChannelKey 无记录的测试注入渠道）
        // 时跳过：私域渠道无法做模型匹配，放行以保留旧有旁路契约。
        const channelRegistered = currentChannel.models !== undefined || channelManager.channels.has(currentChannel.id)
        if (!lockChannel && channelRegistered && !channelSupportsModel(currentChannel, model)) {
            const replacement = await trySwitchChannel(currentChannel, model, 'model-mismatch')
            if (!replacement) {
                lastError = modelMismatchError(currentChannel.name)
                routeFailureReason = 'model-mismatch'
                currentUsageFailure = null
                logger.warn(
                    `[LlmDelegator] ${source} 首选渠道 ${currentChannel.name} 不支持模型 ${model}，且无其他支持渠道`
                )
                return false
            }
            logger.info(
                `[LlmDelegator] ${source} 首选渠道 ${currentChannel.name} 不支持模型 ${model}，改用 ${replacement.channel.name}`
            )
            currentChannel = replacement.channel
            currentKeyIndex = replacement.keyIndex
            currentClient = null
        }

        if (currentKeyIndex < 0 && !(onProviderAttempt && currentClient)) {
            const keyInfo = channelManager.getChannelKey(currentChannel)
            if (isKeyInfoUnavailable(keyInfo)) {
                // 当前渠道所有 Key 暂不可用：尝试同模型其他渠道，绝不携带空 Key 发送
                const replacement = await trySwitchChannel(currentChannel, model, 'no-usable-key')
                if (!replacement) {
                    lastError = new Error(`渠道 ${currentChannel.name} 暂无可用 API Key`)
                    routeFailureReason = 'no-channel'
                    currentUsageFailure = null
                    logger.warn(`[LlmDelegator] ${source} ${lastError.message}，且无其他可用渠道`)
                    return false
                }
                logger.info(
                    `[LlmDelegator] ${source} 渠道 ${currentChannel.name} 暂无可用 Key，改用 ${replacement.channel.name}`
                )
                currentChannel = replacement.channel
                currentKeyIndex = replacement.keyIndex
                currentClient = null
                builtKeyInfo = replacement.keyInfo
                    ? {
                          keyIndex: replacement.keyIndex,
                          keyName: replacement.keyInfo.keyName,
                          keyId: replacement.keyInfo.keyId || null,
                          strategy: replacement.keyInfo.strategy,
                          selectionReason: replacement.keyInfo.selectionReason
                      }
                    : undefined
            } else {
                currentKeyIndex = keyInfo.keyIndex
                recordKeySelectionEvent(currentChannel, keyInfo)
            }
        }
        retryStats.channelsTriedForMainModel.add(currentChannel.id)
        markKeyTried(currentChannel.id, currentKeyIndex)
        markChannelActive(currentChannel)

        // 预算：主模型与回落模型均使用统一重试预算（llm.fallback.maxRetries）；每个模型
        // 的重试链在其自己筛选出的渠道集合上独立运转（用户口径：主模型重试 n 次 →
        // 回落模型1 按模型筛渠道重试 → 回落模型2 按模型筛渠道重试）
        const retryBudget = maxRetries
        const traceRetry = (attempt, reason) => {
            switchChain.push({ type: 'retry', channel: routeChannelLabel(currentChannel), attempt, reason })
        }
        // 单独跟踪客户端实际拿到的 Key，不改变原路由选 Key 的方式。
        let routeKeyIndex = currentKeyIndex

        while (retryCount <= retryBudget) {
            signal?.throwIfAborted()
            if (testObserver?.shouldCancelBeforeSend?.()) return null
            retryStats.totalAttempts++
            let turnEffectsStarted = false
            let awaitingResponse = false
            target = { channel: currentChannel, model }
            currentUsageFailure = null
            let statsOptions
            let snapshot
            try {
                if (!lockChannel && channelRegistered && !channelSupportsModel(currentChannel, model)) {
                    throw modelMismatchError(currentChannel.name)
                }
                if (!currentClient) {
                    clientChannelSignature = captureChannelSignature(currentChannel)
                    // 选 Key 已在进入渠道或轮换时完成；已确定的 keyIndex 一律显式传入，避免重建时重新选到故障 Key
                    const requestMeta =
                        onProviderAttempt || chatRoute ? { model, keyIndex: currentKeyIndex } : { model }
                    const built = await (clientFactory || buildClientForChannel)(
                        currentChannel,
                        clientBaseOptions,
                        requestMeta
                    )
                    signal?.throwIfAborted()
                    if (!built.client) {
                        const buildError = new Error(
                            built.reason === 'all-unavailable'
                                ? `渠道 ${currentChannel.name} 暂无可用 API Key`
                                : `渠道 ${currentChannel.name} 客户端构造失败`
                        )
                        if (built.reason === 'all-unavailable') buildError.code = ALL_KEYS_UNAVAILABLE
                        throw buildError
                    }
                    currentClient = built.client
                    routeKeyIndex = built.keyIndex ?? currentKeyIndex
                    if (Number.isInteger(built.keyIndex)) {
                        currentKeyIndex = built.keyIndex
                        markKeyTried(currentChannel.id, currentKeyIndex)
                    }
                    builtKeyInfo = {
                        keyIndex: built.keyIndex,
                        keyName: built.keyName,
                        keyId: built.keyId || null,
                        strategy: built.strategy,
                        selectionReason: built.selectionReason || null
                    }
                    if (onClientBuilt) {
                        try {
                            await onClientBuilt(currentChannel, currentClient)
                        } catch (hookErr) {
                            logger.debug(`[LlmDelegator] ${source} 客户端构建回调失败: ${hookErr.message}`)
                        }
                    }
                }

                const promptState = resolveChannelPrompt ? resolveChannelPrompt(currentChannel) : {}
                const thinkingPatch = resolveThinkingOptions ? resolveThinkingOptions(currentChannel) : {}
                const toolChoicePatch = resolveToolChoiceForChannel
                    ? resolveToolChoiceForChannel(currentChannel)
                    : undefined
                const actualModel = resolveActualModel(currentChannel, model)
                const finalOptions = {
                    ...requestOptions,
                    ...thinkingPatch,
                    ...(signal ? { signal } : {}),
                    model: actualModel,
                    ...(typeof resolveTemperatureForChannel === 'function'
                        ? { temperature: resolveTemperatureForChannel(currentChannel, actualModel) }
                        : {}),
                    ...(promptState?.systemPrompt !== undefined ? { systemOverride: promptState.systemPrompt } : {}),
                    ...(promptState?.systemPromptConfig !== undefined
                        ? { systemPromptConfig: promptState.systemPromptConfig }
                        : {}),
                    ...(Array.isArray(promptState?.transientContextMessages)
                        ? { transientContextMessages: promptState.transientContextMessages }
                        : {}),
                    ...(toolChoicePatch !== undefined ? { toolChoice: toolChoicePatch } : {}),
                    ...(currentChannel?.id
                        ? { promptCacheKey: PromptCacheService.getPromptCacheKey(currentChannel.id) }
                        : {})
                }
                logger.debug(
                    `[LlmDelegator] ${source} 发送: channel=${currentChannel.name}, model=${finalOptions.model}, key=${currentKeyIndex}`
                )
                signal?.throwIfAborted()
                if (testObserver?.shouldCancelBeforeSend?.()) return null
                testObserver?.onSend?.(builtKeyInfo)
                const isRegularOpenAIStream =
                    source === 'chat' &&
                    !isBym &&
                    !lockChannel &&
                    currentClient.name === 'openai' &&
                    finalOptions.stream === true
                // Responses 与 Chat Completions 都需要有效正文；仅后者使用流式工具循环。
                const isResponsesStream =
                    isRegularOpenAIStream && currentClient.shouldUseOpenAIResponses?.(finalOptions)
                const useToolLoop =
                    isRegularOpenAIStream &&
                    !isResponsesStream &&
                    currentClient.tools?.length > 0 &&
                    normalizeToolChoice(
                        finalOptions.tool_choice ?? finalOptions.toolChoice ?? currentClient.options?.toolChoice
                    )?.type !== 'none'
                const useStream = Boolean(finalOptions?.stream) && typeof currentClient.streamMessage === 'function'
                if (!useStream || !isResponsesStream) onlyEmptyResponses = false
                target.effectiveModel = finalOptions.model
                const previousKeyIndex = lastAdapterRoute?.keyIndex
                if (
                    keyRotationReason &&
                    !onProviderAttempt &&
                    lastAdapterRoute?.channel?.id === currentChannel.id &&
                    Number.isInteger(previousKeyIndex) &&
                    Number.isInteger(routeKeyIndex)
                ) {
                    if (
                        typeof channelManager.recordSelectedKey === 'function' &&
                        !clientFactory &&
                        currentChannel.apiKeys?.[routeKeyIndex]
                    ) {
                        channelManager.recordSelectedKey(currentChannel, routeKeyIndex)
                    }
                    switchChain.push({
                        type: 'key',
                        channel: routeChannelLabel(currentChannel),
                        fromKey: previousKeyIndex + 1,
                        toKey: routeKeyIndex + 1,
                        reason: keyRotationReason
                    })
                }
                const dispatchedKeyRotation = keyRotationReason
                keyRotationReason = undefined
                lastAdapterRoute = {
                    ...target,
                    keyIndex: routeKeyIndex,
                    keyName: builtKeyInfo?.keyName ?? null,
                    keyId: builtKeyInfo?.keyId ?? null,
                    strategy: builtKeyInfo?.strategy ?? currentChannel?.strategy ?? null,
                    selectionReason: builtKeyInfo?.selectionReason ?? null,
                    fallbackUsed: !isMainModel
                }
                statsOptions = finalOptions
                if (onRouteTrace || onProviderAttempt) snapshot = finalOptions[USAGE_REQUEST_SNAPSHOT] = {}
                routeReportedModel = null
                let result
                if (useStream && !useToolLoop) {
                    const currentMessages = Array.isArray(userMessage) ? userMessage : [userMessage]
                    const { transientContextMessages, prebuiltHistory, disableHistoryRead } = finalOptions
                    // For ordinary chat, an explicit context array (even a channel override of []) opts in.
                    // Forward only the caller's selected history; direct streams must not read or save history.
                    const hasPreparedContext = Array.isArray(transientContextMessages)
                    let streamHistory = currentMessages
                    if (!lockChannel && (source === 'bym' || (source === 'chat' && hasPreparedContext))) {
                        const selectedHistory =
                            !disableHistoryRead && Array.isArray(prebuiltHistory)
                                ? pairDirectStreamHistory(prebuiltHistory)
                                : []
                        const priorMessages = structuredClone([
                            ...(hasPreparedContext ? transientContextMessages : []),
                            ...selectedHistory
                        ])
                        const currentSnapshot = structuredClone(currentMessages)
                        if (typeof currentClient.applyTextOnlyFilter === 'function') {
                            const filteredCurrent = currentClient.applyTextOnlyFilter(currentSnapshot)
                            if (currentSnapshot.length > 0 && filteredCurrent.length === 0) {
                                // Do not let a background or old user message take over as the reply target.
                                throw new Error('当前渠道仅支持文本，无法处理没有文本内容的消息')
                            }
                            streamHistory = [...currentClient.applyTextOnlyFilter(priorMessages), ...filteredCurrent]
                        } else {
                            streamHistory = [...priorMessages, ...currentSnapshot]
                        }
                    }

                    awaitingResponse = true
                    const stream = await currentClient.streamMessage(streamHistory, finalOptions)
                    const isClaudeStream = currentClient.name === 'claude'
                    const captureUsage =
                        recordChatStreamUsage && !lockChannel && (currentClient.name === 'openai' || isClaudeStream)
                    let streamText = ''
                    let streamUsage = {}
                    for await (const chunk of stream) {
                        if (
                            (isRegularOpenAIStream || isBym || sensitive) &&
                            (chunk?.type === 'reasoning' || chunk?.type === 'reasoning_delta')
                        ) {
                            continue
                        }
                        if (typeof chunk === 'string') {
                            streamText += chunk
                        } else if (chunk && typeof chunk === 'object') {
                            if (sensitive && (chunk.type === 'reasoning' || chunk.type === 'reasoning_delta')) continue
                            if (chunk.type === 'usage') {
                                if (captureUsage) {
                                    // Claude emits one sanitized snapshot that can contain only some counters.
                                    streamUsage =
                                        (isClaudeStream ? chunk.usage : readChatStreamUsage(chunk.usage)) || streamUsage
                                }
                                continue
                            }
                            const piece = chunk.text ?? chunk.content ?? chunk.delta?.content ?? ''
                            if (typeof piece === 'string') streamText += piece
                        }
                    }
                    result = {
                        contents:
                            (isRegularOpenAIStream || isBym) && !streamText.trim()
                                ? []
                                : [{ type: 'text', text: streamText }],
                        model: finalOptions.model,
                        usage: streamUsage
                    }
                    // 空流耗尽会抛错；只保留最后一次发送的规范化用量，不能带到下一渠道。
                    if (isResponsesStream && !result.contents.length && streamUsage.prompt_tokens !== undefined) {
                        emptyUsageForTrace = streamUsage
                    }
                } else {
                    if (useToolLoop) {
                        finalOptions.streamChatToolLoop = true
                        finalOptions._beforeStreamChatEffects = () => {
                            turnEffectsStarted = true
                        }
                    }
                    awaitingResponse = typeof currentClient.sendMessage === 'function'
                    result = await sendMessage(currentClient, finalOptions, {
                        channel: currentChannel,
                        model,
                        isMainModel,
                        keyRotationReason: dispatchedKeyRotation
                    })
                }
                signal?.throwIfAborted()
                awaitingResponse = false
                testObserver?.onResponse?.(result?.model, result?.usage)
                routeReportedModel = result?.model || null
                if (result?.model) {
                    upstreamReportedModel = result.model
                }

                const hasToolCalls = result?.toolCallLogs?.length > 0
                const hasAnyContent = onProviderAttempt
                    ? hasTextContent(result)
                    : isUsableResponse(result, isRegularOpenAIStream)
                if (result && hasAnyContent) {
                    if (
                        !isRegularOpenAIStream &&
                        !hasToolCalls &&
                        !hasTextContent(result) &&
                        emptyRetryCount < emptyRetries
                    ) {
                        recordDisplayCall(false)
                        // 空文本：独立预算内原地退避重试
                        bumpStreak(currentChannel)
                        emptyRetryCount++
                        logger.warn(`[LlmDelegator] ${source} 模型 ${model} 返回空文本，重试第${emptyRetryCount}次...`)
                        await waitBackoff(emptyRetryCount, currentChannel)
                        traceRetry(emptyRetryCount, 'empty')
                        continue
                    }
                    // 成功
                    recordDisplayCall(true)
                    usedModel = model
                    usedChannel = currentChannel
                    response = result
                    finalUsage = result.usage || {}
                    allToolLogs = result.toolCallLogs || []
                    if (!isMainModel) {
                        fallbackUsed = true
                        logger.info(`[LlmDelegator] ${source} 使用备选模型成功: ${model}`)
                        if (notifyOnFallback && event?.reply) {
                            try {
                                await event.reply(`[已切换至备选模型: ${model}]`, false)
                            } catch {}
                        }
                    }
                    onlyEmptyResponses = false
                    channelManager.resetChannelError(currentChannel.id)
                    channelManager.reportSuccess(currentChannel.id)
                    if (typeof channelManager.reportKeySuccess === 'function') {
                        channelManager.reportKeySuccess(currentChannel.id, routeKeyIndex, {
                            keyId: builtKeyInfo?.keyId ?? null
                        })
                    }
                    return true
                }

                recordDisplayCall(false)
                routeFailureReason = 'empty'

                // 空响应：先原地退避，再切 Key → 切渠道 → 渠道连续失败强制切换 → 原地重试
                bumpStreak(currentChannel)
                emptyRetryCount++
                if (emptyRetryCount <= emptyRetries) {
                    logger.warn(`[LlmDelegator] ${source} 模型 ${model} 返回空响应，重试第${emptyRetryCount}次...`)
                    await waitBackoff(emptyRetryCount, currentChannel)
                    traceRetry(emptyRetryCount, 'empty')
                    continue
                }

                const rotatedKey = await tryRotateKey(currentChannel, currentKeyIndex, 'empty')
                if (rotatedKey) {
                    currentKeyIndex = rotatedKey.keyIndex
                    currentClient = null
                    emptyRetryCount = 0
                    continue
                }
                const rotatedChannel = await trySwitchChannel(currentChannel, model, 'empty')
                if (rotatedChannel) {
                    currentChannel = rotatedChannel.channel
                    currentKeyIndex = rotatedChannel.keyIndex
                    currentClient = null
                    emptyRetryCount = 0
                    markChannelActive(currentChannel)
                    continue
                }

                // 渠道级 retry.maxAttempts 连续失败强制切换
                emptyRetryCount = 0
                const channelMaxAttempts = currentChannel?.retry?.maxAttempts ?? maxRetries
                const streak = channelFailStreak.get(currentChannel.id) || 0
                if (streak >= channelMaxAttempts) {
                    logger.warn(
                        `[LlmDelegator] ${source} 渠道 ${currentChannel.name} 连续失败 ${streak} 次(阈值 ${channelMaxAttempts})，优先尝试切换`
                    )
                    const forcedKey = await tryRotateKey(currentChannel, currentKeyIndex, 'empty')
                    if (forcedKey) {
                        currentKeyIndex = forcedKey.keyIndex
                        currentClient = null
                        continue
                    }
                    const forcedChannel = await trySwitchChannel(currentChannel, model, 'empty')
                    if (forcedChannel) {
                        currentChannel = forcedChannel.channel
                        currentKeyIndex = forcedChannel.keyIndex
                        currentClient = null
                        markChannelActive(currentChannel)
                        continue
                    }
                }

                // 无可切换：原地退避重试（消耗 retryCount）
                retryCount++
                totalRetryCount++
                if (retryCount <= retryBudget) {
                    logger.info(
                        `[LlmDelegator] ${source} 空响应，无可切换选项，延迟后重试 (${retryCount}/${retryBudget})`
                    )
                    await waitBackoff(retryCount, currentChannel)
                    traceRetry(retryCount, 'empty')
                    emptyRetryCount = 0
                    continue
                }
                if (isBym && useStream) return emptyBymDirectStream
                break
            } catch (error) {
                onlyEmptyResponses = false
                if (awaitingResponse && (error?.name !== 'AbortError' || signal?.aborted)) recordDisplayCall(false)
                if (signal?.aborted) {
                    // 用户取消：释放恢复试用名额，不计入 Key 健康失败
                    try {
                        channelManager.releaseKeyProbe(currentChannel?.id, currentKeyIndex, builtKeyInfo?.keyId ?? null)
                    } catch {}
                    signal?.throwIfAborted()
                }
                if (testObserver?.shouldCancelBeforeSend?.()) return null
                const httpStatus = Number(error.status ?? error.statusCode ?? error.response?.status)
                const retryAfterMs = extractRetryAfterMs(error)
                const isAbortError = error?.name === 'AbortError'
                const errorType = error.code === MODEL_MISMATCH ? 'model-mismatch' : classifyRetryError(error).type
                routeFailureReason = error.code === ALL_KEYS_UNAVAILABLE ? 'no-channel' : errorType
                if (onRouteTrace && statsOptions) {
                    currentUsageFailure = formatUsageProviderError(error, {
                        channel: currentChannel,
                        client: currentClient,
                        options: statsOptions,
                        snapshot
                    })
                    if (currentUsageFailure) latestUsageFailure = currentUsageFailure
                }
                lastError = sensitive || onProviderAttempt ? safeError(error, errorType) : error
                const errorMsg = lastError.message || ''

                if (error.code === ALL_KEYS_UNAVAILABLE) {
                    // 渠道所有 Key 暂不可用：不计 Key 健康失败，直接换同模型渠道
                    logger.warn(`[LlmDelegator] ${source} ${errorMsg}，尝试切换渠道`)
                    if (turnEffectsStarted) throw error
                    const rotatedChannel = await trySwitchChannel(currentChannel, model, 'no-usable-key')
                    if (rotatedChannel) {
                        currentChannel = rotatedChannel.channel
                        currentKeyIndex = rotatedChannel.keyIndex
                        currentClient = null
                        builtKeyInfo = rotatedChannel.keyInfo
                            ? {
                                  keyIndex: rotatedChannel.keyIndex,
                                  keyName: rotatedChannel.keyInfo.keyName,
                                  keyId: rotatedChannel.keyInfo.keyId || null,
                                  strategy: rotatedChannel.keyInfo.strategy,
                                  selectionReason: rotatedChannel.keyInfo.selectionReason
                              }
                            : undefined
                        markChannelActive(currentChannel)
                        continue
                    }
                    break
                }

                if (error.code !== MODEL_MISMATCH && !isAbortError) {
                    logger.error(`[LlmDelegator] ${source} 模型 ${model} 请求失败 (${errorType}): ${errorMsg}`)
                    bumpStreak(currentChannel)
                    // 同一请求内同一渠道只累加一次渠道级 errorCount
                    if (currentChannel) {
                        const alreadyReported = retryStats.channelsErrorReported.has(currentChannel.id)
                        retryStats.channelsErrorReported.add(currentChannel.id)
                        const failedKeyIndex =
                            Number.isInteger(routeKeyIndex) && routeKeyIndex >= 0 ? routeKeyIndex : currentKeyIndex
                        try {
                            await channelManager.reportError(currentChannel.id, {
                                keyIndex: failedKeyIndex,
                                keyId: builtKeyInfo?.keyId ?? null,
                                errorType,
                                errorMessage: errorMsg,
                                isRetry: alreadyReported,
                                statusCode: Number.isFinite(httpStatus) && httpStatus > 0 ? httpStatus : 0,
                                retryAfterMs
                            })
                        } catch (reportErr) {
                            logger.debug(
                                '[LlmDelegator] 上报渠道错误失败:',
                                sensitive ? projectLogError(reportErr) : reportErr.message
                            )
                        }
                    }
                }

                if (turnEffectsStarted) throw error

                // 模型不匹配：不重试，仅换渠道；无可换则放弃该模型
                // lockChannel 场景本分支不会出现（循环内已跳过模型过滤），兜底直接放弃
                if (error.code === MODEL_MISMATCH) {
                    // 模型不匹配不计 Key 健康失败，释放可能占用的恢复试用名额
                    try {
                        channelManager.releaseKeyProbe(currentChannel?.id, routeKeyIndex, builtKeyInfo?.keyId ?? null)
                    } catch {}
                    if (lockChannel) {
                        logger.warn(`[LlmDelegator] ${source} 锁定渠道 ${currentChannel?.name} 不满足条件，放弃`)
                        break
                    }
                    const rotatedChannel = await trySwitchChannel(currentChannel, model, 'model-mismatch')
                    if (rotatedChannel) {
                        currentChannel = rotatedChannel.channel
                        currentKeyIndex = rotatedChannel.keyIndex
                        currentClient = null
                        markChannelActive(currentChannel)
                        continue
                    }
                    break
                }

                // 仅对 HTTP 400/403 改选路策略，保留瞬态错误与空响应的原有切换顺序。
                const retryHttpRoute = httpStatus === 400 || httpStatus === 403
                if (retryHttpRoute) {
                    const routeId = JSON.stringify([currentChannel.id, currentKeyIndex])
                    const attempt = httpRouteRetries.get(routeId) || 0
                    if (attempt < retryBudget) {
                        httpRouteRetries.set(routeId, attempt + 1)
                        totalRetryCount++
                        retryStats.errors.push({
                            model,
                            channel: currentChannel.name,
                            errorType,
                            errorMessage: errorMsg,
                            attempt: attempt + 1
                        })
                        await waitBackoff(attempt + 1, currentChannel)
                        traceRetry(attempt + 1, errorType)
                        continue
                    }
                }

                // 可重试类别沿用先切 Key 再切渠道；400/403 在原地预算耗尽后也允许换路。
                const shouldTrySwitch = retryHttpRoute || expectRetryable(errorType)
                if (shouldTrySwitch) {
                    const rotatedKey = await tryRotateKey(currentChannel, currentKeyIndex, errorType)
                    if (rotatedKey) {
                        currentKeyIndex = rotatedKey.keyIndex
                        currentClient = null
                        continue
                    }
                    const rotatedChannel = await trySwitchChannel(currentChannel, model, errorType)
                    if (rotatedChannel) {
                        currentChannel = rotatedChannel.channel
                        currentKeyIndex = rotatedChannel.keyIndex
                        currentClient = null
                        markChannelActive(currentChannel)
                        continue
                    }
                }

                // HTTP 路由预算已耗尽且无下一路由，交给外层判断同模型耗尽/备用模型。
                if (retryHttpRoute) break

                // 无可切换：原地退避重试
                retryCount++
                totalRetryCount++
                retryStats.errors.push({
                    model,
                    channel: currentChannel?.name,
                    errorType,
                    errorMessage: errorMsg,
                    attempt: retryCount
                })
                if (retryCount <= retryBudget) {
                    logger.info(
                        `[LlmDelegator] ${source} 无可切换选项，${errorType}后重试 (${retryCount}/${retryBudget})`
                    )
                    await waitBackoff(retryCount, currentChannel)
                    traceRetry(retryCount, errorType)
                }
            } finally {
                if (snapshot) snapshot.request = snapshot.requestId = snapshot.status = null
            }
        }

        return false
    }

    let modelPassResult
    let cancelledBeforeSend = false
    let mainModelBudgetExpired = false
    try {
        // lockChannel：只允许初始模型一轮（忽略备选模型，不得切换模型）
        const passCount = lockChannel ? 1 : modelsToTry.length
        for (let modelIndex = 0; modelIndex < passCount; modelIndex++) {
            const model = modelsToTry[modelIndex]
            const isMainModel = modelIndex === 0

            if (!isMainModel && !retryStats.mainModelExhausted && !mainModelBudgetExpired) {
                logger.debug(`[LlmDelegator] ${source} 主模型渠道未耗尽，跳过备选模型 ${model}`)
                continue
            }

            const laterRoutableModels = Number.isFinite(modelPassDeadline)
                ? modelsToTry.slice(modelIndex + 1, passCount).filter(candidate => {
                      return channelManager.getBestChannel(candidate, { requireUsableKey: true })
                  }).length
                : 0
            const budget =
                laterRoutableModels > 0
                    ? startModelPassBudget(requestSignal, modelPassDeadline, laterRoutableModels)
                    : null
            signal = budget?.signal ?? requestSignal
            try {
                modelPassResult = await runModelPass(model, isMainModel)
            } catch (error) {
                if (!budget?.expired() || requestSignal?.aborted) throw error
                routeFailureReason = 'timeout'
                currentUsageFailure = null
                lastError = safeError(error, 'timeout')
                switchChain.push({ type: 'model-timeout', model })
                if (isMainModel) mainModelBudgetExpired = true
            } finally {
                budget?.dispose()
                signal = requestSignal
            }
            if (modelPassResult === null) {
                cancelledBeforeSend = true
                return null
            }
            if (modelPassResult === true) {
                settledWithResponse = hasTraceReply(response)
                if (!settledWithResponse) routeFailureReason = 'empty'
                break
            }

            if (routeFailureReason !== 'empty') onlyEmptyResponses = false
            if (!response && !lastError) {
                lastError = noResponseError = new Error(`模型 ${model} 无有效响应`)
            }

            // 主模型渠道耗尽判定：为后续备选模型启用标记
            if (isMainModel && !response && !mainModelBudgetExpired) {
                let allChannelsForMainModel = channelManager.getAvailableChannels(model) || []
                if (onProviderAttempt) {
                    allChannelsForMainModel = allChannelsForMainModel.filter(channel =>
                        channelManager.peekUsableChannelKey(channel)
                    )
                }
                const triedAllChannels =
                    allChannelsForMainModel.length === 0 ||
                    allChannelsForMainModel.every(ch => retryStats.channelsTriedForMainModel.has(ch.id))
                if (triedAllChannels) {
                    retryStats.mainModelExhausted = true
                    logger.info(
                        `[LlmDelegator] ${source} 主模型 ${model} 所有渠道已耗尽 (尝试了 ${retryStats.channelsTriedForMainModel.size} 个渠道)`
                    )
                    switchChain.push({
                        type: 'exhausted',
                        model,
                        channelsTried: retryStats.channelsTriedForMainModel.size,
                        totalChannels: allChannelsForMainModel.length
                    })
                }
            }
        }
        if (onlyEmptyResponses && !signal?.aborted) emptyResponsesError = lastError
    } catch (error) {
        routeFailureReason ||= traceErrorCategory(error)
        throw sensitive || onProviderAttempt ? safeError(error, classifyRetryError(error).type) : error
    } finally {
        for (const channelId of startedChannels) {
            channelManager.endRequest(channelId)
        }
        if (!cancelledBeforeSend) publishRoute()
    }

    // 仅最终一轮的 BYM 直接流式空响应可返回给调用方；真实异常始终优先抛出。
    if (!response && modelPassResult === emptyBymDirectStream && lastError === noResponseError) {
        return { response, terminalEmptyBymDirectStream: true, lastError }
    }
    if (!response && lastError) {
        throw lastError
    }
    if (!response) {
        logger.warn(`[LlmDelegator] ${source} 所有模型和渠道尝试后仍无有效响应`)
    }

    return {
        response,
        usage: finalUsage || {},
        reportedModel: upstreamReportedModel,
        toolCallLogs: allToolLogs,
        usedModel,
        usedChannel,
        fallbackUsed,
        channelSwitched,
        totalRetryCount,
        switchChain,
        retryStats,
        lastError
    }
}

export default { delegateRequest, channelSupportsModel, buildClientForChannel, resolveActualModel }
