/**
 * @fileoverview 渠道管理模块
 * @module services/llm/ChannelManager
 * @description 管理多个API渠道，支持负载均衡、故障转移和APIKey轮询
 */

import { chatLogger } from '../../core/utils/logger.js'
const logger = chatLogger
import config from '../../../config/config.js'
import crypto from 'node:crypto'
import { redisClient } from '../../core/cache/RedisClient.js'
import { statsService } from '../stats/StatsService.js'
import { normalizeAdvancedToolsConfig } from '../tools/ToolChoiceService.js'
import { normalizeSystemPromptConfig } from './SystemPromptConfig.js'
import { delegateRequest } from './LlmDelegator.js'
import { errorNotifier } from '../ErrorNotifier.js'

/**
 * @constant {Object} DEFAULT_BASE_URLS
 * @description 各适配器的默认API地址
 */
const DEFAULT_BASE_URLS = {
    openai: 'https://api.openai.com/v1',
    claude: 'https://api.anthropic.com/v1',
    gemini: 'https://generativelanguage.googleapis.com'
}

/*
 * @param {string} url
 * @returns {boolean}
 */
function hasCustomPath(url) {
    try {
        const parsed = new URL(url)
        const path = parsed.pathname.replace(/\/+$/, '')
        return path && path !== ''
    } catch (e) {
        return /\/v\d+/.test(url) || /\/api\//.test(url) || /\/openai\//.test(url)
    }
}

/**
 * 规范化 API Base URL
 * 默认添加 /v1，除非用户已指定自定义路径
 * @param {string|string[]} baseUrl - 单个URL或URL数组
 * @param {string} adapterType
 * @returns {string|string[]} 规范化后的URL或URL数组
 */
export function normalizeBaseUrl(baseUrl, adapterType) {
    // 如果为空，使用默认地址
    if (!baseUrl) {
        return DEFAULT_BASE_URLS[adapterType] || ''
    }

    // 处理数组格式
    if (Array.isArray(baseUrl)) {
        return baseUrl.map(url => normalizeSingleBaseUrl(url, adapterType)).filter(Boolean)
    }

    return normalizeSingleBaseUrl(baseUrl, adapterType)
}

/**
 * 规范化单个 Base URL
 * @param {string} baseUrl
 * @param {string} adapterType
 * @returns {string}
 */
function normalizeSingleBaseUrl(baseUrl, adapterType) {
    if (!baseUrl || !baseUrl.trim()) {
        return DEFAULT_BASE_URLS[adapterType] || ''
    }

    // 移除末尾斜杠
    let url = baseUrl.trim().replace(/\/+$/, '')
    if (hasCustomPath(url)) {
        return url
    }
    if (adapterType === 'openai') {
        url = url + '/v1'
    }
    if (adapterType === 'claude') {
        url = url + '/v1'
    }

    return url
}

/**
 * 从原始配置解析 baseUrls 列表。
 * saveToConfig 会写入 baseUrls；旧数据或仅单地址时可能为 [] 但仍带 baseUrl，此时必须回退到 baseUrl，否则会误用 DEFAULT_BASE_URLS。
 */
function resolveChannelBaseUrls(raw) {
    let urls = []
    if (Array.isArray(raw.baseUrls) && raw.baseUrls.length > 0) {
        urls = raw.baseUrls.filter(u => u != null && String(u).trim())
    } else if (raw.baseUrl != null && String(raw.baseUrl).trim()) {
        urls = [String(raw.baseUrl).trim()]
    }
    return urls
}

function normalizeModelMappingTarget(target) {
    if (Array.isArray(target)) {
        return target.map(item => String(item || '').trim()).filter(Boolean)
    }
    if (typeof target === 'string') {
        const value = target.trim()
        return value ? [value] : []
    }
    return []
}

function normalizeModelMapping(mapping) {
    if (!mapping || typeof mapping !== 'object' || Array.isArray(mapping)) return {}
    const normalized = {}
    for (const [fromModel, target] of Object.entries(mapping)) {
        const key = String(fromModel || '').trim()
        if (!key) continue
        const targets = normalizeModelMappingTarget(target)
        if (targets.length === 1) {
            normalized[key] = targets[0]
        } else if (targets.length > 1) {
            normalized[key] = targets
        }
    }
    return normalized
}

/**
 * 规范化单层温度覆盖配置
 * @param {Object} layer - 单层覆盖配置（含 disableTemperature / temperature）
 * @returns {Object} 规范化后的覆盖配置；空配置返回 null 以避免污染存储
 */
function normalizeTemperatureOverrideLayer(layer) {
    if (!layer || typeof layer !== 'object' || Array.isArray(layer)) return null
    const result = {}
    if (layer.disableTemperature === true) {
        result.disableTemperature = true
    }
    const numericTemperature = Number(layer.temperature)
    if (Number.isFinite(numericTemperature)) {
        result.temperature = numericTemperature
    }
    return Object.keys(result).length > 0 ? result : null
}

/**
 * 规范化模型级温度覆盖映射
 * @param {Object} modelTemperatures - 模型到覆盖配置的映射
 * @returns {Object|null} 规范化后的映射；空则返回 null
 */
function normalizeModelTemperatures(modelTemperatures) {
    if (!modelTemperatures || typeof modelTemperatures !== 'object' || Array.isArray(modelTemperatures)) {
        return null
    }
    const normalized = {}
    for (const [modelName, layer] of Object.entries(modelTemperatures)) {
        const key = String(modelName || '').trim()
        if (!key) continue
        const normalizedLayer = normalizeTemperatureOverrideLayer(layer)
        if (normalizedLayer) {
            normalized[key] = normalizedLayer
        }
    }
    return Object.keys(normalized).length > 0 ? normalized : null
}

/**
 * 规范化渠道级官方搜索配置。
 *
 * `enabled: true` 表示该渠道强制使用官方搜索接口（失败不降级第三方），
 * `enabled: false` 表示该渠道禁用官方搜索（只用免费引擎），未设置则跟随全局 auto。
 *
 * @param {Record<string, any>|undefined|null} input
 * @returns {{enabled?: boolean, maxUses?: number}|null} 规范化后的配置；无有效字段返回 null
 */
function normalizeNativeSearch(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null
    const result = {}
    if (typeof input.enabled === 'boolean') result.enabled = input.enabled
    const maxUses = Number(input.maxUses)
    if (Number.isFinite(maxUses) && maxUses > 0) {
        result.maxUses = Math.min(Math.max(Math.trunc(maxUses), 1), 20)
    }
    return Object.keys(result).length > 0 ? result : null
}

function pickModelMappingTarget(channel, mappingKey, target) {
    const targets = normalizeModelMappingTarget(target)
    if (targets.length === 0) return null
    if (targets.length === 1) return targets[0]

    if (!channel._modelMappingIndexes || typeof channel._modelMappingIndexes !== 'object') {
        channel._modelMappingIndexes = {}
    }
    const index = channel._modelMappingIndexes[mappingKey] || 0
    const selected = targets[index % targets.length]
    channel._modelMappingIndexes[mappingKey] = (index + 1) % targets.length
    return selected
}

// APIKey轮询策略
export const KeyStrategy = {
    ROUND_ROBIN: 'round-robin', // 轮询
    RANDOM: 'random', // 随机
    WEIGHTED: 'weighted', // 权重
    LEAST_USED: 'least-used', // 最少使用
    FAILOVER: 'failover' // 故障转移（按顺序，失败后换下一个）
}

// 渠道状态
export const ChannelStatus = {
    IDLE: 'idle',
    ACTIVE: 'active',
    ERROR: 'error',
    DISABLED: 'disabled',
    QUOTA_EXCEEDED: 'quota_exceeded'
}

/** 多 Key 故障转移的恢复策略 */
export const KeyRecoveryPolicy = {
    AUTO_FAILBACK: 'auto-failback', // 自动回切：冷却到期后在后续真实请求中受控试用高优先级 Key
    KEEP_BACKUP: 'keep-backup' // 保持备用：当前工作 Key 正常时持续使用，需手动切回
}

/** 多 Key 临时熔断状态 */
export const KeyCircuitState = {
    NORMAL: 'normal', // 正常候选
    COOLING: 'cooling', // 冷却中，暂不参与选择
    HALF_OPEN: 'half-open' // 恢复试用，有限并发探测
}

const KEY_RECOVERY_POLICIES = new Set(Object.values(KeyRecoveryPolicy))
const KEY_CIRCUIT_STATES = new Set(Object.values(KeyCircuitState))
const KEY_FAILURE_TYPES = new Set(['timeout', 'network', 'server', 'quota', 'quota-exhausted', 'credential', 'empty'])

/** 多 Key 熔断默认参数（与 config/config.js 默认值保持一致） */
const DEFAULT_KEY_CIRCUIT_CONFIG = Object.freeze({
    failureThreshold: 3,
    initialCooldownMs: 60000,
    maxCooldownMs: 1800000,
    probeTimeoutMs: 60000,
    maxConcurrentProbes: 1,
    quotaCooldownMs: 3600000
})

/** 故障通知去重记录保留时长（毫秒） */
const KEY_FAILOVER_NOTIFY_DEDUP_TTL = 24 * 60 * 60 * 1000

/**
 * 规范化恢复策略值，未知值回退默认自动回切（兼容旧配置）。
 * @param {string} value
 * @returns {string}
 */
function normalizeKeyRecoveryPolicy(value) {
    return KEY_RECOVERY_POLICIES.has(value) ? value : KeyRecoveryPolicy.AUTO_FAILBACK
}

/**
 * 规范化安全原因分类，未知值置空避免把原始错误写入展示/通知。
 * @param {string} value
 * @returns {string|null}
 */
function normalizeFailureType(value) {
    return KEY_FAILURE_TYPES.has(value) ? value : null
}

/**
 * 将配置值钳制为范围内的整数。
 * @param {any} value
 * @param {number} fallback
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function clampInt(value, fallback, min, max) {
    const number = Number(value)
    if (!Number.isFinite(number)) return fallback
    return Math.min(max, Math.max(min, Math.floor(number)))
}

/**
 * 生成 Key 稳定身份标识（用于重排/编辑后绑定故障状态）。
 * @returns {string}
 */
function generateKeyId() {
    return `key-${crypto.randomBytes(6).toString('hex')}`
}

/**
 * 生成一次故障周期的去重标识。
 * @returns {string}
 */
function generateFaultCycleId() {
    return `fc-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}`
}

/**
 * 从错误消息中解析 HTTP 状态码。
 * @param {string} message
 * @returns {number}
 */
function parseHttpStatusFromMessage(message) {
    const match = String(message || '').match(/\b(?:http\s*)?(400|401|403|404|408|409|422|429|5\d\d)\b/i)
    return match ? Number(match[1]) : 0
}

/**
 * 把带单位的时长转换为毫秒。
 * @param {string|number} value
 * @param {string} [unit='s']
 * @returns {number}
 */
function parseDurationMs(value, unit = 's') {
    const number = Number(value)
    if (!Number.isFinite(number) || number <= 0) return 0
    const normalized = String(unit || 's').toLowerCase()
    if (normalized.startsWith('ms') || normalized.startsWith('millisecond')) return Math.ceil(number)
    if (normalized.startsWith('h')) return Math.ceil(number * 60 * 60 * 1000)
    if (normalized.startsWith('m') && !normalized.startsWith('ms')) return Math.ceil(number * 60 * 1000)
    return Math.ceil(number * 1000)
}

/**
 * 解析 Retry-After / 额度重置时间（显式毫秒值、Retry-After 秒数、自然语言时长或 ISO 时间）。
 * @param {string} message
 * @param {number} retryAfterMs
 * @returns {number} 毫秒数；无法解析返回 0
 */
function parseRetryAfterMs(message, retryAfterMs) {
    const explicit = Number(retryAfterMs)
    if (Number.isFinite(explicit) && explicit > 0) return explicit
    const text = String(message || '')
    if (!text) return 0
    const headerMatch = text.match(
        /retry[-\s]?after\s*[:=]?\s*(\d+(?:\.\d+)?)(?:\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hours?))?/i
    )
    if (headerMatch) return parseDurationMs(headerMatch[1], headerMatch[2] || 's')
    const durationMatch = text.match(
        /(?:try again in|retry in|resets? (?:in|after)|reset after|available in)\s*(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|sec(?:ond)?s?|m|min(?:ute)?s?|h|hours?)/i
    )
    if (durationMatch) return parseDurationMs(durationMatch[1], durationMatch[2])
    const isoMatch = text.match(/(?:resets? at|reset at)\s*([0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9:.]+Z?)/i)
    if (isoMatch) {
        const timestamp = Date.parse(isoMatch[1].replace(' ', 'T'))
        if (Number.isFinite(timestamp) && timestamp > Date.now()) return timestamp - Date.now()
    }
    return 0
}

/**
 * @class ChannelManager
 * @classdesc 渠道管理器 - 负责管理API渠道的选择、负载均衡和故障转移
 *
 * @description
 * @example
 * // 获取适合请求的渠道
 * const channel = await channelManager.selectChannel({ model: 'gpt-4o' })
 *
 * // 获取所有可用模型
 * const models = channelManager.getAllModels()
 */
export class ChannelManager {
    constructor() {
        /** @type {Map<string, Object>} 渠道ID -> 渠道配置 */
        this.channels = new Map()
        /** @type {Map<string, Object>} 活跃请求追踪 */
        this.activeRequests = new Map()
        /** @type {Map<string, Object>} 渠道使用统计 */
        this.channelStats = new Map()
        /** @type {Map<string, Object>} APIKey使用统计 */
        this.keyStats = new Map()
        /** @type {Map<string, Promise<Array>>} 模型列表请求去重 */
        this.modelFetchPromises = new Map()
        /** @type {Map<string, number>} 故障切换通知去重记录（渠道:Key:周期 -> 时间戳） */
        this.keyFailoverNotifyDedup = new Map()
        /** @type {boolean} 是否已初始化 */
        this.initialized = false
        /** @type {NodeJS.Timeout|null} 健康检查定时器 */
        this.healthCheckInterval = null
    }

    async init() {
        if (this.initialized) return

        await this.loadChannels()
        await redisClient.init()
        this.initialized = true
        logger.info('[ChannelManager] Initialized')
    }

    /**
     * 测试baseUrl的延迟（HTTP GET）
     * @param {string} baseUrl - 要测试的baseUrl
     * @param {Object} options - 选项
     * @param {number} options.timeout - 超时时间(ms)，默认5000
     * @returns {Promise<{latency: number, success: boolean, error?: string}>}
     */
    async testBaseUrlLatency(baseUrl, options = {}) {
        const { timeout = 5000 } = options

        if (!baseUrl || !baseUrl.trim()) {
            return { latency: Infinity, success: false, error: 'BaseUrl为空' }
        }

        try {
            // 构建测试URL（使用健康检查端点或根路径）
            let testUrl = baseUrl.replace(/\/+$/, '')

            // 根据适配器类型选择测试端点
            // 对于OpenAI兼容API，尝试/models端点
            // 对于其他API，尝试根路径
            if (testUrl.includes('/v1')) {
                testUrl = testUrl + '/models'
            } else {
                testUrl = testUrl + '/'
            }

            const startTime = Date.now()
            const controller = new AbortController()
            const timeoutId = setTimeout(() => controller.abort(), timeout)

            try {
                const response = await fetch(testUrl, {
                    method: 'GET',
                    signal: controller.signal,
                    headers: {
                        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36',
                        Accept: 'application/json'
                    }
                })
                clearTimeout(timeoutId)

                const latency = Date.now() - startTime

                // 即使返回错误状态码，也记录延迟（说明网络可达）
                return {
                    latency,
                    success: response.ok || response.status === 401 || response.status === 403, // 401/403表示API可达但需要认证
                    status: response.status
                }
            } catch (fetchError) {
                clearTimeout(timeoutId)
                if (fetchError.name === 'AbortError') {
                    return { latency: timeout, success: false, error: '请求超时' }
                }
                throw fetchError
            }
        } catch (error) {
            logger.debug(`[ChannelManager] BaseUrl延迟测试失败: ${baseUrl}, 错误: ${error.message}`)
            return { latency: Infinity, success: false, error: error.message }
        }
    }

    /**
     * 测试所有baseUrl的延迟并选择最优的
     * @param {string} channelId - 渠道ID
     * @param {Object} options - 选项
     * @param {boolean} options.forceRetest - 强制重新测试，默认false
     * @returns {Promise<{selectedIndex: number, latencies: Object, selectedUrl: string}>}
     */
    async testAndSelectBestBaseUrl(channelId, options = {}) {
        const { forceRetest = false } = options
        const channel = this.channels.get(channelId)
        if (!channel) {
            throw new Error('Channel not found')
        }

        const baseUrls = channel.baseUrls || []
        if (baseUrls.length === 0) {
            return { selectedIndex: 0, latencies: {}, selectedUrl: channel.baseUrl || '' }
        }

        // 如果已有测试结果且不强制重测，直接使用
        if (!forceRetest && channel.baseUrlLatencies && Object.keys(channel.baseUrlLatencies).length > 0) {
            const bestIndex = this.selectBestBaseUrlIndex(channel)
            return {
                selectedIndex: bestIndex,
                latencies: channel.baseUrlLatencies,
                selectedUrl: baseUrls[bestIndex] || ''
            }
        }

        // 并行测试所有baseUrl
        logger.info(`[ChannelManager] 开始测试渠道 ${channel.name} 的 ${baseUrls.length} 个baseUrl延迟`)
        const testResults = await Promise.allSettled(baseUrls.map(url => this.testBaseUrlLatency(url)))

        const latencies = {}
        const validResults = []

        for (let i = 0; i < baseUrls.length; i++) {
            const result = testResults[i]
            if (result.status === 'fulfilled' && result.value.success) {
                latencies[baseUrls[i]] = result.value.latency
                validResults.push({
                    index: i,
                    url: baseUrls[i],
                    latency: result.value.latency
                })
                logger.debug(`[ChannelManager] BaseUrl ${baseUrls[i]} 延迟: ${result.value.latency}ms`)
            } else {
                latencies[baseUrls[i]] = Infinity
                logger.warn(
                    `[ChannelManager] BaseUrl ${baseUrls[i]} 测试失败: ${result.status === 'rejected' ? result.reason?.message : result.value?.error}`
                )
            }
        }

        // 选择延迟最低的baseUrl
        if (validResults.length === 0) {
            logger.warn(`[ChannelManager] 所有baseUrl测试失败，使用第一个作为默认`)
            const selectedIndex = 0
            channel.baseUrlLatencies = latencies
            channel.selectedBaseUrlIndex = selectedIndex
            channel.baseUrl = baseUrls[selectedIndex] || ''
            await this.saveToConfig()
            return { selectedIndex, latencies, selectedUrl: baseUrls[selectedIndex] || '' }
        }

        // 按延迟排序，选择最快的
        validResults.sort((a, b) => a.latency - b.latency)
        const bestResult = validResults[0]

        channel.baseUrlLatencies = latencies
        channel.selectedBaseUrlIndex = bestResult.index
        channel.baseUrl = bestResult.url
        await this.saveToConfig()

        logger.info(
            `[ChannelManager] 渠道 ${channel.name} 选择最优baseUrl: ${bestResult.url} (延迟: ${bestResult.latency}ms)`
        )

        return {
            selectedIndex: bestResult.index,
            latencies,
            selectedUrl: bestResult.url
        }
    }

    /**
     * 根据延迟测试结果选择最优baseUrl索引
     * @param {Object} channel - 渠道对象
     * @returns {number} 选中的baseUrl索引
     */
    selectBestBaseUrlIndex(channel) {
        const baseUrls = channel.baseUrls || []
        if (baseUrls.length === 0) return 0

        const latencies = channel.baseUrlLatencies || {}
        let bestIndex = 0
        let bestLatency = Infinity

        for (let i = 0; i < baseUrls.length; i++) {
            const latency = latencies[baseUrls[i]]
            if (latency !== undefined && latency < bestLatency) {
                bestLatency = latency
                bestIndex = i
            }
        }

        return bestIndex
    }

    /**
     * 获取当前渠道的最佳baseUrl（自动选择）
     * @param {string} channelId - 渠道ID
     * @returns {string} 当前使用的baseUrl
     */
    getCurrentBaseUrl(channelId) {
        const channel = this.channels.get(channelId)
        if (!channel) return ''

        const baseUrls = channel.baseUrls || []
        if (baseUrls.length === 0) return channel.baseUrl || ''

        const selectedIndex =
            channel.selectedBaseUrlIndex !== undefined
                ? channel.selectedBaseUrlIndex
                : this.selectBestBaseUrlIndex(channel)

        return baseUrls[selectedIndex] || baseUrls[0] || channel.baseUrl || ''
    }

    /**
     * 从配置加载渠道
     */
    async loadChannels() {
        const channels = config.get('channels') || []

        for (const channelConfig of channels) {
            let baseUrls = resolveChannelBaseUrls(channelConfig)
            if (baseUrls.length === 0) {
                baseUrls = [DEFAULT_BASE_URLS[channelConfig.adapterType] || '']
            }

            // 规范化所有baseUrl
            const normalizedUrls = baseUrls
                .map(url => normalizeSingleBaseUrl(url, channelConfig.adapterType))
                .filter(Boolean)

            // 加载baseUrl延迟测试结果
            const baseUrlLatencies = channelConfig.baseUrlLatencies || {}
            const selectedBaseUrlIndex =
                channelConfig.selectedBaseUrlIndex !== undefined
                    ? channelConfig.selectedBaseUrlIndex
                    : normalizedUrls.length > 0
                      ? 0
                      : null

            const normalizedApiKeys = this.normalizeApiKeys(channelConfig.apiKeys || [])
            const persistedWorkingKeyId =
                typeof channelConfig.workingKeyId === 'string' &&
                normalizedApiKeys.some(k => k && k.id === channelConfig.workingKeyId)
                    ? channelConfig.workingKeyId
                    : null

            this.channels.set(channelConfig.id, {
                ...channelConfig,
                baseUrl: normalizedUrls[selectedBaseUrlIndex] || normalizedUrls[0] || '', // 兼容旧代码
                baseUrls: normalizedUrls, // 多baseUrl数组
                baseUrlLatencies: baseUrlLatencies, // 延迟测试结果 { url: latency }
                selectedBaseUrlIndex: selectedBaseUrlIndex, // 当前选中的baseUrl索引
                // 规范化高级配置，确保新增字段有默认值
                advanced: this.normalizeAdvanced(channelConfig.advanced),
                status: channelConfig.status || ChannelStatus.IDLE,
                lastHealthCheck: channelConfig.lastHealthCheck || null,
                testedAt: channelConfig.testedAt || null,
                // 自定义请求头
                customHeaders: channelConfig.customHeaders || {},
                headersTemplate: channelConfig.headersTemplate || '',
                requestBodyTemplate: channelConfig.requestBodyTemplate || '',
                systemPromptConfig: normalizeSystemPromptConfig(
                    channelConfig.systemPromptConfig,
                    channelConfig.overrides
                ),
                apiInterface: channelConfig.apiInterface || channelConfig.openaiApiInterface || 'chat',
                openaiApiInterface: channelConfig.apiInterface || channelConfig.openaiApiInterface || 'chat',
                responsePath: channelConfig.responsePath || channelConfig.endpoints?.responses || '',
                experimental: channelConfig.experimental || {},
                openaiResponses: channelConfig.openaiResponses || {},
                // 自定义路径配置
                chatPath: channelConfig.chatPath || '',
                modelsPath: channelConfig.modelsPath || '',
                // 多APIKey支持（含稳定 id 与持久化的临时熔断状态）
                apiKeys: normalizedApiKeys,
                strategy: channelConfig.strategy || KeyStrategy.ROUND_ROBIN,
                // 恢复策略：自动回切（默认，保持旧用户行为）或保持备用
                keyRecoveryPolicy: normalizeKeyRecoveryPolicy(channelConfig.keyRecoveryPolicy),
                workingKeyId: persistedWorkingKeyId,
                keyFaultCycleId: channelConfig.keyFaultCycleId || null,
                allKeysUnavailableNotifiedAt: channelConfig.allKeysUnavailableNotifiedAt || null,
                // 拓展覆盖配置
                overrides: {
                    ...(channelConfig.overrides || {}),
                    modelMapping: normalizeModelMapping(channelConfig.overrides?.modelMapping || {}),
                    disableTemperature: channelConfig.overrides?.disableTemperature === true,
                    modelTemperatures: normalizeModelTemperatures(channelConfig.overrides?.modelTemperatures)
                },
                endpoints: channelConfig.endpoints || {},
                auth: channelConfig.auth || { type: 'bearer' },
                // 图片处理配置
                imageConfig: channelConfig.imageConfig || {},
                // 高级配置
                timeout: channelConfig.timeout || { connect: 10000, read: 60000, maxTimeout: 0 },
                retry: channelConfig.retry || { maxAttempts: 3, delay: 1000, backoff: 'exponential' },
                quota: channelConfig.quota || { daily: 0, hourly: 0, perMinute: 0 }, // 0表示无限制
                weight: channelConfig.weight || 100, // 权重 1-100
                // 运行时状态
                modelsCached: false,
                keyIndex: 0,
                errorCount: channelConfig.errorCount || 0,
                lastErrorTime: channelConfig.lastErrorTime || null
            })
        }
    }

    /**
     * 规范化多 Key 列表，并为每把 Key 分配/沿用稳定 id。
     *
     * 修改 Key 列表时传入旧列表作为 previousKeys：按 id 优先、凭据值次之匹配旧身份，
     * 重排不会让故障/粘滞状态串到另一把 Key；凭据变化会清除该 Key 的故障状态并允许重新尝试。
     * 旧数据中历史累计 errorCount 仅作为统计保留，不再永久排除临时故障恢复后的 Key。
     *
     * @param {Array} keys - 原始key数组
     * @param {Array} [previousKeys=[]] - 变更前的 Key 列表（用于稳定身份与状态迁移）
     * @returns {Array} 标准化后的key对象数组
     */
    normalizeApiKeys(keys, previousKeys = []) {
        if (!Array.isArray(keys)) return []
        const now = Date.now()
        const cfg = this.getKeyCircuitConfig()
        const previousList = Array.isArray(previousKeys) ? previousKeys.filter(k => k && typeof k === 'object') : []
        const previousById = new Map()
        const previousByKey = new Map()
        for (const prev of previousList) {
            if (typeof prev.id === 'string' && prev.id) previousById.set(prev.id, prev)
            if (typeof prev.key === 'string' && prev.key) {
                if (!previousByKey.has(prev.key)) previousByKey.set(prev.key, [])
                previousByKey.get(prev.key).push(prev)
            }
        }
        const claimed = new Set()
        const usedIds = new Set()
        const normalized = []

        keys.forEach((raw, index) => {
            const src = typeof raw === 'string' ? { key: raw } : raw && typeof raw === 'object' ? raw : null
            if (!src) return
            const explicitId = typeof src.id === 'string' && src.id ? src.id : null
            let prev = explicitId ? previousById.get(explicitId) || null : null
            if (prev && claimed.has(prev)) prev = null
            if (!prev && typeof src.key === 'string' && src.key) {
                const candidates = (previousByKey.get(src.key) || []).filter(item => !claimed.has(item))
                if (candidates.length > 0) prev = candidates[0]
            }
            if (prev) claimed.add(prev)

            let id = prev?.id || explicitId || generateKeyId()
            if (usedIds.has(id)) id = generateKeyId()
            usedIds.add(id)

            const credentialChanged = Boolean(prev && prev.key !== src.key)
            const stateSource = prev && !credentialChanged ? prev : src
            const legacyErrorCount = Number(stateSource.errorCount) || 0
            const legacyLastError = Number(stateSource.lastError) || 0
            const hasCircuitState = KEY_CIRCUIT_STATES.has(stateSource.circuitState)
            let circuitState = hasCircuitState ? stateSource.circuitState : KeyCircuitState.NORMAL
            let cooldownUntil =
                Number.isFinite(Number(stateSource.cooldownUntil)) && Number(stateSource.cooldownUntil) > 0
                    ? Number(stateSource.cooldownUntil)
                    : null
            let cooldownLevel = clampInt(stateSource.cooldownLevel, 0, 0, 20)
            let consecutiveFailures = clampInt(stateSource.consecutiveFailures, 0, 0, 100000)
            let credentialInvalid = stateSource.credentialInvalid === true
            let lastFailureAt =
                Number.isFinite(Number(stateSource.lastFailureAt)) && Number(stateSource.lastFailureAt) > 0
                    ? Number(stateSource.lastFailureAt)
                    : null
            let lastFailureType = normalizeFailureType(stateSource.lastFailureType)
            let faultCycleId =
                typeof stateSource.faultCycleId === 'string' && stateSource.faultCycleId
                    ? stateSource.faultCycleId
                    : null
            let notifiedCycleId =
                typeof stateSource.notifiedCycleId === 'string' && stateSource.notifiedCycleId
                    ? stateSource.notifiedCycleId
                    : null

            if (credentialChanged) {
                circuitState = KeyCircuitState.NORMAL
                cooldownUntil = null
                cooldownLevel = 0
                consecutiveFailures = 0
                credentialInvalid = false
                lastFailureAt = null
                lastFailureType = null
                faultCycleId = null
                notifiedCycleId = null
            } else if (!hasCircuitState && legacyErrorCount >= 10 && legacyLastError > 0) {
                // 旧版“累计 10 次永久排除”迁移：仅在最近错误仍处于初始冷却窗口内时短暂隔离，否则允许受控重试
                if (now - legacyLastError < cfg.initialCooldownMs) {
                    circuitState = KeyCircuitState.COOLING
                    cooldownUntil = legacyLastError + cfg.initialCooldownMs
                }
            }

            if (credentialInvalid) {
                circuitState = KeyCircuitState.COOLING
                cooldownUntil = null
            } else if (circuitState === KeyCircuitState.COOLING) {
                if (cooldownUntil === null) {
                    circuitState = KeyCircuitState.HALF_OPEN
                } else if (cooldownUntil <= now) {
                    circuitState = KeyCircuitState.HALF_OPEN
                    cooldownUntil = null
                }
            }
            if (circuitState === KeyCircuitState.HALF_OPEN) {
                cooldownUntil = null
            }
            if (circuitState === KeyCircuitState.NORMAL && !credentialInvalid) {
                consecutiveFailures = Math.min(consecutiveFailures, Math.max(0, cfg.failureThreshold - 1))
            }

            const usageCountValue = Number(src.usageCount)
            const errorCountValue = Number(src.errorCount)
            const lastUsedValue = Number(src.lastUsed)
            const lastErrorValue = Number(src.lastError)
            const name =
                (typeof src.name === 'string' && src.name) ||
                (typeof prev?.name === 'string' && prev.name) ||
                `Key ${index + 1}`

            normalized.push({
                id,
                key: src.key,
                name,
                enabled: typeof src.enabled === 'boolean' ? src.enabled : prev ? prev.enabled !== false : true,
                weight:
                    Number.isFinite(Number(src.weight)) && Number(src.weight) > 0
                        ? Number(src.weight)
                        : prev?.weight || 100,
                usageCount: Number.isFinite(usageCountValue) ? usageCountValue : prev?.usageCount || 0,
                errorCount: Number.isFinite(errorCountValue) ? errorCountValue : prev?.errorCount || 0,
                lastUsed: Number.isFinite(lastUsedValue) && lastUsedValue > 0 ? lastUsedValue : prev?.lastUsed || null,
                lastError:
                    Number.isFinite(lastErrorValue) && lastErrorValue > 0 ? lastErrorValue : prev?.lastError || null,
                consecutiveFailures,
                circuitState,
                cooldownUntil,
                cooldownLevel,
                lastFailureAt,
                lastFailureType,
                credentialInvalid,
                faultCycleId,
                notifiedCycleId,
                _probeInFlight: 0,
                _probeStartedAt: null,
                _manualSwitchPending: false
            })
        })

        return normalized
    }

    /**
     * 读取多 Key 熔断配置（llm.keyCircuitBreaker），非法值回退默认值。
     * @returns {{failureThreshold: number, initialCooldownMs: number, maxCooldownMs: number, probeTimeoutMs: number, maxConcurrentProbes: number, quotaCooldownMs: number}}
     */
    getKeyCircuitConfig() {
        const raw = config.get('llm.keyCircuitBreaker') || {}
        const maxBound = 7 * 24 * 60 * 60 * 1000
        const failureThreshold = clampInt(raw.failureThreshold, DEFAULT_KEY_CIRCUIT_CONFIG.failureThreshold, 1, 100)
        const initialCooldownMs = clampInt(
            raw.initialCooldownMs,
            DEFAULT_KEY_CIRCUIT_CONFIG.initialCooldownMs,
            1000,
            maxBound
        )
        const maxCooldownMs = Math.max(
            initialCooldownMs,
            clampInt(raw.maxCooldownMs, DEFAULT_KEY_CIRCUIT_CONFIG.maxCooldownMs, 1000, maxBound)
        )
        const probeTimeoutMs = clampInt(
            raw.probeTimeoutMs,
            DEFAULT_KEY_CIRCUIT_CONFIG.probeTimeoutMs,
            1000,
            60 * 60 * 1000
        )
        const maxConcurrentProbes = clampInt(
            raw.maxConcurrentProbes,
            DEFAULT_KEY_CIRCUIT_CONFIG.maxConcurrentProbes,
            1,
            10
        )
        const quotaCooldownMs = clampInt(
            raw.quotaCooldownMs,
            DEFAULT_KEY_CIRCUIT_CONFIG.quotaCooldownMs,
            60000,
            30 * 24 * 60 * 60 * 1000
        )
        return {
            failureThreshold,
            initialCooldownMs,
            maxCooldownMs,
            probeTimeoutMs,
            maxConcurrentProbes,
            quotaCooldownMs
        }
    }

    /**
     * 按错误原因分类 Key 健康影响。
     *
     * - 超时/连接/临时 5xx/空响应：计入连续失败，可自动恢复；
     * - 429：计入并尊重 Retry-After，区分短期限流与额度耗尽；
     * - 401/明确无效凭据：标记凭据待人工处理；403 仅在明确凭据无效时计入；
     * - 400 参数错误/模型不兼容/用户取消/本地异常：不计入 Key 健康失败。
     *
     * @param {string} errorType - LlmDelegator 分类的错误类型
     * @param {string} [errorMessage=''] - 错误消息（仅用于安全分类，不落盘/不通知原文）
     * @param {number} [statusCode=0] - HTTP 状态码
     * @param {number} [retryAfterMs=0] - 上游 Retry-After 转换后的毫秒数
     * @returns {{counts: boolean, kind: string, reason: string, credential: boolean, retryAfterMs: number}}
     */
    classifyKeyFailure(errorType, errorMessage = '', statusCode = 0, retryAfterMs = 0) {
        const message = String(errorMessage || '').toLowerCase()
        const explicitStatus = Number(statusCode)
        const status =
            Number.isFinite(explicitStatus) && explicitStatus > 0 ? explicitStatus : parseHttpStatusFromMessage(message)
        const retryAfter = parseRetryAfterMs(message, retryAfterMs)

        if (status === 429 || errorType === 'quota') {
            const exhausted =
                /insufficient[_\s-]?quota|exhausted your current quota|billing|balance|余额|额度.*(?:耗尽|用尽|不足)/.test(
                    message
                ) && !/rate[_\s-]?limit/.test(message)
            return exhausted
                ? {
                      counts: true,
                      kind: 'quota-exhausted',
                      reason: 'quota-exhausted',
                      credential: false,
                      retryAfterMs: retryAfter
                  }
                : { counts: true, kind: 'quota', reason: 'quota', credential: false, retryAfterMs: retryAfter }
        }

        if (status === 403) {
            // 403 可能是权限/模型范围/临时拦截，默认不熔断整把 Key；仅明确凭据无效才标记待处理
            const credential =
                /invalid[_\s-]?api[_\s-]?key|incorrect api key|unauthorized|account.*(?:disabled|deactivated|suspended)|invalid.*credential|凭据.*无效/.test(
                    message
                )
            return credential
                ? { counts: true, kind: 'credential', reason: 'credential', credential: true, retryAfterMs: retryAfter }
                : { counts: false, kind: 'forbidden', reason: 'forbidden', credential: false, retryAfterMs: retryAfter }
        }

        if (status === 401 || errorType === 'auth') {
            return {
                counts: true,
                kind: 'credential',
                reason: 'credential',
                credential: true,
                retryAfterMs: retryAfter
            }
        }

        if (
            status === 400 ||
            status === 404 ||
            status === 422 ||
            errorType === 'client' ||
            errorType === 'model-mismatch' ||
            errorType === 'aborted' ||
            errorType === 'content-filter'
        ) {
            return { counts: false, kind: 'client', reason: errorType || 'client', credential: false, retryAfterMs: 0 }
        }

        if (errorType === 'timeout' || status === 408 || /timeout|timed out|etimedout/.test(message)) {
            return { counts: true, kind: 'timeout', reason: 'timeout', credential: false, retryAfterMs: retryAfter }
        }
        if (errorType === 'network' || /econnreset|econnrefused|enotfound|socket hang up|network/.test(message)) {
            return { counts: true, kind: 'network', reason: 'network', credential: false, retryAfterMs: retryAfter }
        }
        if (errorType === 'server' || status >= 500) {
            return { counts: true, kind: 'server', reason: 'server', credential: false, retryAfterMs: retryAfter }
        }
        if (errorType === 'empty') {
            return { counts: true, kind: 'empty', reason: 'empty', credential: false, retryAfterMs: retryAfter }
        }
        return { counts: false, kind: 'ignored', reason: 'ignored', credential: false, retryAfterMs: 0 }
    }

    /**
     * 计算本次冷却时长：普通临时故障按初始冷却指数递增并有上限；429 尊重 Retry-After；额度耗尽使用长冷却；凭据无效不自动恢复。
     * @param {number} level - 递增冷却级别（从 1 开始）
     * @param {{kind: string, credential: boolean, retryAfterMs: number}} classification
     * @param {Object} cfg - 熔断配置
     * @returns {number|null} 冷却毫秒数；null 表示需人工处理
     */
    computeKeyCooldownMs(level, classification, cfg) {
        if (classification.credential) return null
        const retryAfter = Math.max(0, Number(classification.retryAfterMs) || 0)
        const exponent = Math.max(0, Math.floor(level) - 1)
        if (classification.kind === 'quota-exhausted') {
            const base = Math.max(cfg.quotaCooldownMs, cfg.initialCooldownMs)
            const capped = Math.min(Math.max(cfg.maxCooldownMs, cfg.quotaCooldownMs), base * 2 ** exponent)
            return Math.max(retryAfter, capped)
        }
        const base =
            classification.kind === 'quota' ? Math.max(cfg.initialCooldownMs, retryAfter) : cfg.initialCooldownMs
        const capped = Math.min(cfg.maxCooldownMs, base * 2 ** exponent)
        return Math.max(capped, retryAfter)
    }

    /**
     * 只读判断单把 Key 当前可用性（不占用恢复试用名额）。
     * @param {string|Object} key
     * @param {number} now
     * @param {Object} cfg
     * @returns {{available: boolean, probe: boolean, reason: string, nextAt?: number}}
     */
    getKeyAvailability(key, now = Date.now(), cfg = this.getKeyCircuitConfig()) {
        if (typeof key === 'string') return { available: true, probe: false, reason: 'available' }
        if (!key || key.enabled === false) return { available: false, probe: false, reason: 'manual-disabled' }
        if (key.credentialInvalid) return { available: false, probe: false, reason: 'credential' }
        const state = key.circuitState || KeyCircuitState.NORMAL
        if (state === KeyCircuitState.COOLING) {
            const until = Number(key.cooldownUntil) || 0
            if (until > now) return { available: false, probe: false, reason: 'cooling', nextAt: until }
            return { available: true, probe: true, reason: 'cooldown-expired' }
        }
        if (state === KeyCircuitState.HALF_OPEN) {
            const started = Number(key._probeStartedAt) || 0
            const inFlight = Number(key._probeInFlight) || 0
            if (started && now - started >= cfg.probeTimeoutMs) {
                return { available: true, probe: true, reason: 'probe-timeout' }
            }
            if (inFlight >= cfg.maxConcurrentProbes) {
                return { available: false, probe: false, reason: 'probing' }
            }
            return { available: true, probe: true, reason: 'probe' }
        }
        return { available: true, probe: false, reason: 'available' }
    }

    /**
     * 释放超时的恢复试用名额，避免探测请求永久占用。
     * @param {Object} key
     * @param {Object} cfg
     * @param {number} now
     * @returns {boolean} 是否释放了名额
     */
    releaseExpiredProbe(key, cfg, now = Date.now()) {
        if (!key || typeof key !== 'object') return false
        const inFlight = Number(key._probeInFlight) || 0
        if (inFlight <= 0) return false
        const started = Number(key._probeStartedAt) || 0
        if (started && now - started >= cfg.probeTimeoutMs) {
            key._probeInFlight = 0
            key._probeStartedAt = null
            return true
        }
        return false
    }

    /**
     * 尝试占用恢复试用名额（单飞/并发上限），冷却到期时转为 half-open。
     * @param {string|Object} key
     * @param {Object} cfg
     * @param {number} now
     * @returns {{ok: boolean, probe: boolean, nextAt?: number}}
     */
    acquireKeyProbe(key, cfg, now = Date.now()) {
        if (typeof key === 'string') return { ok: true, probe: false }
        if (!key || key.enabled === false || key.credentialInvalid) return { ok: false, probe: false }
        const state = key.circuitState || KeyCircuitState.NORMAL
        if (state === KeyCircuitState.NORMAL) return { ok: true, probe: false }
        if (state === KeyCircuitState.COOLING) {
            const until = Number(key.cooldownUntil) || 0
            if (until > now) return { ok: false, probe: false, nextAt: until }
            key.circuitState = KeyCircuitState.HALF_OPEN
            key.cooldownUntil = null
            key._probeInFlight = 1
            key._probeStartedAt = now
            return { ok: true, probe: true }
        }
        // half-open：超时先释放，再按并发上限分配名额
        this.releaseExpiredProbe(key, cfg, now)
        if ((Number(key._probeInFlight) || 0) >= cfg.maxConcurrentProbes) {
            return { ok: false, probe: false }
        }
        key._probeInFlight = (Number(key._probeInFlight) || 0) + 1
        if (!key._probeStartedAt) key._probeStartedAt = now
        return { ok: true, probe: true }
    }

    /**
     * 释放单把 Key 的恢复试用名额。
     * @param {Object} key
     */
    releaseKeyProbeByKey(key) {
        if (!key || typeof key !== 'object') return
        const inFlight = Number(key._probeInFlight) || 0
        if (inFlight <= 0) {
            key._probeInFlight = 0
            key._probeStartedAt = null
            return
        }
        key._probeInFlight = inFlight - 1
        if (key._probeInFlight === 0) key._probeStartedAt = null
    }

    /**
     * 按渠道与索引（或稳定 id）释放恢复试用名额。
     * @param {string} channelId
     * @param {number} keyIndex
     * @param {string|null} [keyId=null]
     */
    releaseKeyProbe(channelId, keyIndex, keyId = null) {
        const channel = this.channels.get(channelId)
        if (!channel?.apiKeys) return
        let key = null
        if (keyId) key = channel.apiKeys.find(item => item && typeof item === 'object' && item.id === keyId) || null
        if (!key && Number.isInteger(keyIndex) && keyIndex >= 0) key = channel.apiKeys[keyIndex] || null
        if (key) this.releaseKeyProbeByKey(key)
    }

    /**
     * 判断 Key 是否仍属于候选池（启用、凭据可用且未处于未到期的冷却中）。
     * @param {string|Object} key
     * @param {number} now
     * @param {Object} cfg
     * @returns {boolean}
     */
    isKeyEligible(key, now = Date.now(), cfg = this.getKeyCircuitConfig()) {
        if (typeof key === 'string') return true
        if (!key || key.enabled === false || key.credentialInvalid) return false
        if (key.circuitState === KeyCircuitState.COOLING) {
            const until = Number(key.cooldownUntil) || 0
            return until <= now
        }
        return true
    }

    /**
     * 渠道是否至少有一把可恢复/可用的 Key；旧单 Key 渠道按 apiKey 判断。
     * @param {Object} channel
     * @param {number} [now]
     * @param {Object} [cfg]
     * @returns {boolean}
     */
    hasUsableKey(channel, now = Date.now(), cfg = this.getKeyCircuitConfig()) {
        if (!channel || channel.enabled === false) return false
        if (!Array.isArray(channel.apiKeys) || channel.apiKeys.length === 0) return Boolean(channel.apiKey)
        return channel.apiKeys.some(key => this.isKeyEligible(key, now, cfg))
    }

    /**
     * 取渠道原主 Key（列表第一把，含临时冷却/凭据待处理，保证稳定指向原主 Key）。
     * 手动禁用不会移除原主 Key 身份；是否参与选路由可用性决定。
     * @param {Object} channel
     * @returns {{key: string|Object, index: number}|null}
     */
    getPrimaryKeyEntry(channel) {
        if (!Array.isArray(channel?.apiKeys) || channel.apiKeys.length === 0) return null
        return { key: channel.apiKeys[0], index: 0 }
    }

    /**
     * 获取 Key 展示名称（不包含凭据值）。
     * @param {Object} channel
     * @param {string|Object} key
     * @param {number} index
     * @returns {string}
     */
    getKeyDisplayName(channel, key, index) {
        if (key && typeof key === 'object' && typeof key.name === 'string' && key.name) return key.name
        return `Key#${index + 1}`
    }

    /**
     * 按稳定 id 或索引查找 Key 索引。
     * @param {Object} channel
     * @param {string|number} keyIdOrIndex
     * @returns {number} 未找到返回 -1
     */
    findKeyIndex(channel, keyIdOrIndex) {
        if (!Array.isArray(channel?.apiKeys)) return -1
        if (typeof keyIdOrIndex === 'string' && keyIdOrIndex) {
            const byId = channel.apiKeys.findIndex(k => k && typeof k === 'object' && k.id === keyIdOrIndex)
            if (byId >= 0) return byId
            const numeric = Number(keyIdOrIndex)
            if (Number.isInteger(numeric) && numeric >= 0 && numeric < channel.apiKeys.length) return numeric
            return -1
        }
        const index = Number(keyIdOrIndex)
        return Number.isInteger(index) && index >= 0 && index < channel.apiKeys.length ? index : -1
    }

    /**
     * 判断原主 Key 是否处于故障状态（用于区分故障切换与正常选择）。
     * @param {Object|null} keyObj
     * @returns {boolean}
     */
    isKeyFaulted(keyObj) {
        if (!keyObj || typeof keyObj !== 'object') return false
        return (
            keyObj.enabled === false ||
            keyObj.credentialInvalid === true ||
            keyObj.circuitState === KeyCircuitState.COOLING ||
            keyObj.circuitState === KeyCircuitState.HALF_OPEN
        )
    }

    /**
     * 在候选池内按渠道策略选择一把 Key，并占用必要的恢复试用名额。
     * @param {Object} channel
     * @param {number} now
     * @param {Object} cfg
     * @param {Object} [options]
     * @param {boolean} [options.skipProbeAcquire=false] - 只读预览/测试选 Key：不占用恢复试用名额
     * @returns {{key: string|Object, index: number, probe: boolean, selectionReason: string}|null}
     */
    selectKeyCandidate(channel, now, cfg, options = {}) {
        const { skipProbeAcquire = false } = options
        const apiKeys = channel.apiKeys || []
        const eligible = []
        apiKeys.forEach((key, index) => {
            const availability = this.getKeyAvailability(key, now, cfg)
            if (availability.available) eligible.push({ key, index, availability })
        })
        if (eligible.length === 0) return null

        const strategy = channel.strategy || KeyStrategy.ROUND_ROBIN
        const policy = normalizeKeyRecoveryPolicy(channel.keyRecoveryPolicy)
        const primaryEntry = this.getPrimaryKeyEntry(channel)
        const primaryId = primaryEntry?.key && typeof primaryEntry.key === 'object' ? primaryEntry.key.id : null
        const workingId = typeof channel.workingKeyId === 'string' ? channel.workingKeyId : null

        let ordered = eligible.slice()
        if (strategy === KeyStrategy.FAILOVER) {
            // 保持备用：当前工作 Key 可用时持续优先使用，不自动抢回主 Key
            if (policy === KeyRecoveryPolicy.KEEP_BACKUP && workingId) {
                const workingIndex = ordered.findIndex(item => item.key && item.key.id === workingId)
                if (workingIndex > 0) {
                    const [working] = ordered.splice(workingIndex, 1)
                    ordered.unshift(working)
                }
            }
        } else if (strategy === KeyStrategy.RANDOM) {
            for (let i = ordered.length - 1; i > 0; i--) {
                const j = Math.floor(Math.random() * (i + 1))
                ;[ordered[i], ordered[j]] = [ordered[j], ordered[i]]
            }
        } else if (strategy === KeyStrategy.WEIGHTED) {
            // 加权随机排列（无放回），保留原有加权语义
            ordered = ordered
                .map(item => ({
                    item,
                    score: Math.random() ** (1 / Math.max(1, Number(item.key?.weight) || 100))
                }))
                .sort((a, b) => b.score - a.score)
                .map(entry => entry.item)
        } else if (strategy === KeyStrategy.LEAST_USED) {
            ordered.sort((a, b) => (Number(a.key?.usageCount) || 0) - (Number(b.key?.usageCount) || 0))
        } else {
            // round-robin：按可用候选旋转起始位置
            const start = Math.max(0, Number(channel.keyIndex) || 0) % ordered.length
            ordered = [...ordered.slice(start), ...ordered.slice(0, start)]
        }
        // 手动切回的 Key 必须优先进入下一次受控恢复试用，不能被正常 Key 抢占
        const manualIndex = ordered.findIndex(
            item => item.key && typeof item.key === 'object' && item.key._manualSwitchPending === true
        )
        if (manualIndex > 0) {
            const [manual] = ordered.splice(manualIndex, 1)
            ordered.unshift(manual)
        }

        for (const entry of ordered) {
            const keyObj = entry.key && typeof entry.key === 'object' ? entry.key : null
            const isPrimary = Boolean(primaryId && keyObj?.id === primaryId)
            const isWorking = Boolean(workingId && keyObj?.id === workingId)
            const manualPending = keyObj?._manualSwitchPending === true
            const permit = skipProbeAcquire
                ? { ok: true, probe: Boolean(entry.availability.probe) }
                : this.acquireKeyProbe(entry.key, cfg, now)
            if (!permit.ok) continue
            if (keyObj && manualPending && permit.probe) keyObj._manualSwitchPending = false

            let selectionReason = 'normal'
            if (strategy === KeyStrategy.FAILOVER) {
                if (permit.probe) {
                    if (manualPending) {
                        selectionReason = 'manual-switch'
                    } else if (
                        policy === KeyRecoveryPolicy.AUTO_FAILBACK &&
                        isPrimary &&
                        workingId &&
                        workingId !== primaryId
                    ) {
                        selectionReason = 'failback'
                    } else {
                        selectionReason = 'probe'
                    }
                } else if (policy === KeyRecoveryPolicy.KEEP_BACKUP) {
                    if (isWorking) {
                        selectionReason = 'sticky'
                    } else if (isPrimary && workingId && workingId !== primaryId) {
                        // 备用故障后重新选路，不属于自动回切
                        selectionReason = 'reselect'
                    } else if (!isPrimary && primaryId) {
                        const primaryKey = apiKeys.find(k => k && typeof k === 'object' && k.id === primaryId)
                        selectionReason = this.isKeyFaulted(primaryKey) ? 'failover' : 'normal'
                    }
                } else if (!isPrimary && primaryId) {
                    const primaryKey = apiKeys.find(k => k && typeof k === 'object' && k.id === primaryId)
                    selectionReason = this.isKeyFaulted(primaryKey) ? 'failover' : 'normal'
                } else if (isPrimary && workingId && workingId !== primaryId) {
                    selectionReason = 'failback'
                }
            } else if (permit.probe) {
                selectionReason = manualPending ? 'manual-switch' : 'probe'
            }

            if (strategy === KeyStrategy.ROUND_ROBIN) {
                const position = eligible.findIndex(item => item.index === entry.index)
                if (position >= 0) channel.keyIndex = (position + 1) % eligible.length
            }
            return {
                key: entry.key,
                index: entry.index,
                probe: permit.probe,
                selectionReason
            }
        }
        return null
    }

    /**
     * 收集当前 Key 运行状态（面板展示/API 使用，不含凭据明文）。
     * @param {Object} channel
     * @returns {Object}
     */
    getChannelKeyStatus(channel) {
        const cfg = this.getKeyCircuitConfig()
        const now = Date.now()
        const policy = normalizeKeyRecoveryPolicy(channel?.keyRecoveryPolicy)
        const primaryEntry = this.getPrimaryKeyEntry(channel)
        const primaryKey = primaryEntry?.key && typeof primaryEntry.key === 'object' ? primaryEntry.key : null
        const primaryId = primaryKey?.id || null
        const keys = []
        for (let index = 0; index < (channel?.apiKeys?.length || 0); index++) {
            const key = channel.apiKeys[index]
            const keyObj = key && typeof key === 'object' ? key : null
            const availability = this.getKeyAvailability(key, now, cfg)
            const name = this.getKeyDisplayName(channel, key, index)
            const previewValue = typeof key === 'string' ? key : keyObj?.key || ''
            keys.push({
                id: keyObj?.id || null,
                index,
                name,
                keyPreview: previewValue ? `${previewValue.slice(0, 8)}...${previewValue.slice(-4)}` : 'N/A',
                enabled: keyObj ? keyObj.enabled !== false : true,
                weight: keyObj?.weight || 100,
                usageCount: keyObj?.usageCount || 0,
                errorCount: keyObj?.errorCount || 0,
                lastUsed: keyObj?.lastUsed || null,
                lastError: keyObj?.lastError || null,
                consecutiveFailures: keyObj?.consecutiveFailures || 0,
                circuitState: keyObj?.circuitState || KeyCircuitState.NORMAL,
                cooldownUntil: keyObj?.cooldownUntil || null,
                cooldownLevel: keyObj?.cooldownLevel || 0,
                lastFailureAt: keyObj?.lastFailureAt || null,
                lastFailureType: normalizeFailureType(keyObj?.lastFailureType),
                credentialInvalid: keyObj?.credentialInvalid === true,
                availability: availability.available
                    ? availability.probe
                        ? 'probe-ready'
                        : 'available'
                    : availability.reason,
                nextRetryAt:
                    keyObj?.circuitState === KeyCircuitState.COOLING && keyObj.cooldownUntil > now
                        ? keyObj.cooldownUntil
                        : availability.available && availability.probe
                          ? now
                          : null,
                isWorking: Boolean(keyObj?.id && channel.workingKeyId === keyObj.id),
                isPrimary: Boolean(keyObj?.id && primaryId && keyObj.id === primaryId)
            })
        }
        const workingKey = keys.find(item => item.isWorking) || null
        const coolingKeys = keys.filter(
            item =>
                item.enabled &&
                !item.credentialInvalid &&
                item.circuitState === KeyCircuitState.COOLING &&
                item.cooldownUntil &&
                item.cooldownUntil > now
        )
        const hasEligible = keys.some(
            item => item.enabled && !item.credentialInvalid && item.availability !== 'cooling'
        )
        const allUnavailable = keys.length > 0 && !hasEligible
        let nextRecoveryAt = null
        if (coolingKeys.length > 0) {
            nextRecoveryAt = Math.min(...coolingKeys.map(item => item.cooldownUntil))
        } else if (
            keys.some(
                item => item.enabled && !item.credentialInvalid && item.circuitState === KeyCircuitState.HALF_OPEN
            )
        ) {
            nextRecoveryAt = now
        }
        return {
            channelId: channel?.id || null,
            policy: {
                value: policy,
                label: policy === KeyRecoveryPolicy.KEEP_BACKUP ? '保持备用' : '自动回切'
            },
            workingKeyId: workingKey?.id || null,
            workingKeyName: workingKey?.name || null,
            primaryKeyId: primaryId,
            primaryKeyName: primaryEntry ? this.getKeyDisplayName(channel, primaryEntry.key, primaryEntry.index) : null,
            nextRecoveryAt,
            allUnavailable,
            keys
        }
    }

    /**
     * 单 Key 渠道的错误冷却时长（沿用历史动态冷却：1 次 30s、2 次 60s、3 次及以上 5min）。
     * @param {Object} channel
     * @returns {number} 毫秒
     */
    getChannelErrorCooldownMs(channel) {
        const errorCount = Number(channel?.errorCount) || 0
        if (errorCount <= 0) return 0
        if (errorCount === 1) return 30 * 1000
        if (errorCount === 2) return 60 * 1000
        return 5 * 60 * 1000
    }

    /**
     * 单 Key 渠道的错误冷却是否仍在生效。
     * @param {Object} channel
     * @param {number} [now]
     * @returns {boolean}
     */
    isChannelErrorCooldownActive(channel, now = Date.now()) {
        const lastErrorTime = Number(channel?.lastErrorTime) || 0
        const cooldownMs = this.getChannelErrorCooldownMs(channel)
        return Boolean(lastErrorTime && cooldownMs > 0 && now - lastErrorTime < cooldownMs)
    }

    /**
     * 渠道是否可参与选路。
     *
     * - 手动禁用（enabled=false）或 status=disabled 的渠道永不自动恢复；
     * - 多 Key 渠道由 Key 级熔断状态决定，旧 status=error/quota 不永久挡住可恢复的 Key；
     * - 单 Key 渠道保留渠道级冷却，但冷却到期后可恢复，不因旧 error 状态被永久排除。
     *
     * @param {Object} channel
     * @param {number} [now]
     * @param {Object} [cfg]
     * @returns {boolean}
     */
    isChannelSelectable(channel, now = Date.now(), cfg = this.getKeyCircuitConfig()) {
        if (!channel || channel.enabled === false) return false
        if (channel.status === ChannelStatus.DISABLED) return false
        const hasMultiKey = Array.isArray(channel.apiKeys) && channel.apiKeys.length > 1
        if (hasMultiKey) {
            // 多 Key 渠道由 Key 级熔断决定；旧渠道级 error/quota 状态不永久挡住可恢复的 Key
            return this.hasUsableKey(channel, now, cfg)
        }
        if (Array.isArray(channel.apiKeys) && channel.apiKeys.length === 1) {
            if (!this.hasUsableKey(channel, now, cfg)) return false
        } else if (!channel.apiKey) {
            return false
        }
        if (channel.status === ChannelStatus.QUOTA_EXCEEDED) {
            const lastErrorTime = Number(channel.lastErrorTime) || 0
            if (lastErrorTime && now - lastErrorTime < cfg.quotaCooldownMs) return false
            return true
        }
        return !this.isChannelErrorCooldownActive(channel, now)
    }

    /**
     * 重置指定 Key 的临时故障状态（保留历史 errorCount；不自动恢复手动禁用）。
     * @param {string} channelId
     * @param {string|number} keyIdOrIndex
     * @param {Object} [options]
     * @param {boolean} [options.clearCredential=false] - 是否同时清除凭据待处理标记
     * @returns {Object|null} 更新后的 Key 运行状态
     */
    resetChannelKey(channelId, keyIdOrIndex, options = {}) {
        const channel = this.channels.get(channelId)
        if (!channel) return null
        const index = this.findKeyIndex(channel, keyIdOrIndex)
        if (index < 0) return null
        const key = channel.apiKeys[index]
        if (key && typeof key === 'object') {
            key.consecutiveFailures = 0
            // 保留凭据待处理时维持冷却态（不可自动恢复），其余恢复为正常候选
            key.circuitState =
                key.credentialInvalid && options.clearCredential !== true
                    ? KeyCircuitState.COOLING
                    : KeyCircuitState.NORMAL
            key.cooldownUntil = null
            key.cooldownLevel = 0
            key.lastFailureAt = null
            key.lastFailureType = null
            key.faultCycleId = null
            key.notifiedCycleId = null
            key._probeInFlight = 0
            key._probeStartedAt = null
            key._manualSwitchPending = false
            if (options.clearCredential === true) key.credentialInvalid = false
            if (channel.keyFaultCycleId) channel.keyFaultCycleId = null
            channel.allKeysUnavailableNotifiedAt = null
            this.scheduleRuntimeStatePersist()
        }
        return this.getChannelKeyStatus(channel)
    }

    /**
     * 手动切回到指定 Key：设为当前工作 Key 并进入受控恢复试用（不直接标记健康）。
     * @param {string} channelId
     * @param {string|number} keyIdOrIndex
     * @returns {{ok: boolean, status?: Object, error?: string, message?: string}}
     */
    switchChannelKey(channelId, keyIdOrIndex) {
        const channel = this.channels.get(channelId)
        if (!channel) return { ok: false, error: 'channel-not-found', message: '渠道不存在' }
        const index = this.findKeyIndex(channel, keyIdOrIndex)
        if (index < 0) return { ok: false, error: 'key-not-found', message: 'Key 不存在' }
        const key = channel.apiKeys[index]
        if (key && typeof key === 'object') {
            if (key.enabled === false) {
                return { ok: false, error: 'key-manually-disabled', message: '手动禁用的 Key 不能切回，请先启用' }
            }
            if (key.credentialInvalid) {
                return { ok: false, error: 'credential-invalid', message: '凭据待处理，请先修改凭据后再切回' }
            }
            channel.workingKeyId = key.id
            // 手动切回不直接标记健康：统一进入受控恢复试用（half-open），下一次真实请求作为探测
            key.circuitState = KeyCircuitState.HALF_OPEN
            key.cooldownUntil = null
            key._probeInFlight = 0
            key._probeStartedAt = null
            key._manualSwitchPending = true
        } else {
            return { ok: false, error: 'key-not-found', message: 'Key 不存在' }
        }
        this.scheduleRuntimeStatePersist()
        return { ok: true, status: this.getChannelKeyStatus(channel) }
    }

    /**
     * 记录一次 Key 成功：清除当前连续失败/熔断/冷却，保留历史 errorCount。
     * @param {string} channelId
     * @param {number} keyIndex
     * @param {Object} [options]
     * @param {string|null} [options.keyId=null]
     * @returns {{recovered: boolean, keyId: string|null}|null}
     */
    reportKeySuccess(channelId, keyIndex, options = {}) {
        const channel = this.channels.get(channelId)
        if (!channel?.apiKeys) return null
        let index = Number.isInteger(keyIndex) && keyIndex >= 0 ? keyIndex : -1
        if (options.keyId) {
            const byId = channel.apiKeys.findIndex(k => k && typeof k === 'object' && k.id === options.keyId)
            if (byId >= 0) index = byId
        }
        const key = index >= 0 ? channel.apiKeys[index] : null
        if (!key || typeof key !== 'object') return null
        const wasFaulted =
            key.circuitState === KeyCircuitState.HALF_OPEN ||
            key.circuitState === KeyCircuitState.COOLING ||
            (key.consecutiveFailures || 0) > 0 ||
            key.credentialInvalid === true
        this.releaseKeyProbeByKey(key)
        key.consecutiveFailures = 0
        key.circuitState = KeyCircuitState.NORMAL
        key.cooldownUntil = null
        key.cooldownLevel = 0
        key.lastFailureAt = null
        key.lastFailureType = null
        key.faultCycleId = null
        key.notifiedCycleId = null
        key.credentialInvalid = false
        key._probeInFlight = 0
        key._probeStartedAt = null
        key._manualSwitchPending = false
        const policy = normalizeKeyRecoveryPolicy(channel.keyRecoveryPolicy)
        if (
            policy === KeyRecoveryPolicy.AUTO_FAILBACK ||
            channel.strategy !== KeyStrategy.FAILOVER ||
            !channel.workingKeyId ||
            channel.workingKeyId === key.id
        ) {
            channel.workingKeyId = key.id
        }
        if (channel.keyFaultCycleId) channel.keyFaultCycleId = null
        channel.allKeysUnavailableNotifiedAt = null
        this.scheduleRuntimeStatePersist()
        return { recovered: wasFaulted, keyId: key.id }
    }

    /**
     * 故障切换通知去重：按渠道 + 原主 Key + 故障周期只允许一次。
     * @param {string} channelId
     * @param {string} keyId
     * @param {string} cycleId
     * @returns {boolean} true 表示本次可以发送
     */
    claimKeyFailoverNotification(channelId, keyId, cycleId) {
        const now = Date.now()
        for (const [key, at] of this.keyFailoverNotifyDedup) {
            if (now - at > KEY_FAILOVER_NOTIFY_DEDUP_TTL) this.keyFailoverNotifyDedup.delete(key)
        }
        const dedupKey = `${channelId}:${keyId}:${cycleId}`
        if (this.keyFailoverNotifyDedup.has(dedupKey)) return false
        this.keyFailoverNotifyDedup.set(dedupKey, now)
        return true
    }

    /**
     * 原主 Key 故障退出正常候选且实际改用备用 Key 时，按故障周期私聊通知主人（异步，不阻塞选路）。
     * @param {Object} channel
     * @param {Object|null} primaryEntry
     * @param {Object} selectedEntry
     */
    maybeNotifyKeyFailover(channel, primaryEntry, selectedEntry) {
        try {
            if (!primaryEntry || !selectedEntry) return
            const primaryKey = primaryEntry.key
            const selectedKey = selectedEntry.key
            if (!primaryKey || typeof primaryKey !== 'object' || !selectedKey || typeof selectedKey !== 'object') return
            if (primaryKey.id === selectedKey.id) return
            if (!primaryKey.faultCycleId) return
            const primaryFaulted =
                primaryKey.circuitState === KeyCircuitState.COOLING ||
                primaryKey.circuitState === KeyCircuitState.HALF_OPEN ||
                primaryKey.credentialInvalid === true
            if (!primaryFaulted) return
            if (primaryKey.notifiedCycleId === primaryKey.faultCycleId) return
            if (!errorNotifier.isKeyFailoverEnabled()) return
            if (!this.claimKeyFailoverNotification(channel.id, primaryKey.id, primaryKey.faultCycleId)) return
            primaryKey.notifiedCycleId = primaryKey.faultCycleId
            this.scheduleRuntimeStatePersist()
            const policy = normalizeKeyRecoveryPolicy(channel.keyRecoveryPolicy)
            const payload = {
                channelId: channel.id,
                channelName: channel.name || channel.id,
                primaryKeyName: this.getKeyDisplayName(channel, primaryKey, primaryEntry.index),
                primaryKeyIndex: primaryEntry.index + 1,
                backupKeyName: this.getKeyDisplayName(channel, selectedKey, selectedEntry.index),
                backupKeyIndex: selectedEntry.index + 1,
                consecutiveFailures: primaryKey.consecutiveFailures || 0,
                errorCount: primaryKey.errorCount || 0,
                failureType: normalizeFailureType(primaryKey.lastFailureType),
                credentialInvalid: primaryKey.credentialInvalid === true,
                policy,
                nextRecoveryAt:
                    primaryKey.circuitState === KeyCircuitState.COOLING ? primaryKey.cooldownUntil || null : null,
                switchedAt: Date.now()
            }
            void errorNotifier.notifyKeyFailover(payload).catch(error => {
                logger.warn(`[ChannelManager] 多 Key 故障通知发送失败: ${error?.message || 'unknown'}`)
            })
        } catch (error) {
            logger.debug(`[ChannelManager] 多 Key 故障通知处理失败: ${error?.message || 'unknown'}`)
        }
    }

    /**
     * 所有 Key 均不可用时按渠道故障周期通知主人（异步，不阻塞回退）。
     * @param {Object} channel
     */
    maybeNotifyAllKeysUnavailable(channel) {
        try {
            if (!channel || !Array.isArray(channel.apiKeys) || channel.apiKeys.length === 0) return
            const status = this.getChannelKeyStatus(channel)
            if (!status.allUnavailable) return
            if (!errorNotifier.isKeyFailoverEnabled()) return
            if (!channel.keyFaultCycleId) channel.keyFaultCycleId = generateFaultCycleId()
            if (channel.allKeysUnavailableNotifiedAt) return
            channel.allKeysUnavailableNotifiedAt = Date.now()
            this.scheduleRuntimeStatePersist()
            const payload = {
                channelId: channel.id,
                channelName: channel.name || channel.id,
                policy: status.policy,
                keyCount: channel.apiKeys.length,
                nextRecoveryAt: status.nextRecoveryAt,
                notifiedAt: Date.now()
            }
            void errorNotifier.notifyAllKeysUnavailable(payload).catch(error => {
                logger.warn(`[ChannelManager] 无可用 Key 通知发送失败: ${error?.message || 'unknown'}`)
            })
        } catch (error) {
            logger.debug(`[ChannelManager] 无可用 Key 通知处理失败: ${error?.message || 'unknown'}`)
        }
    }

    /**
     * 提取可持久化的 Key 运行时状态（剔除临时探测标记）。
     * @param {Object|string} key
     * @returns {Object|string}
     */
    serializeKeyForConfig(key) {
        if (!key || typeof key !== 'object') return key
        const { _probeInFlight, _probeStartedAt, _manualSwitchPending, ...rest } = key
        return rest
    }

    /**
     * 防抖持久化 Key 运行时状态：只更新配置中已存在的渠道，避免测试/临时渠道污染配置。
     * @returns {void}
     */
    scheduleRuntimeStatePersist() {
        if (this._runtimePersistTimer) return
        this._runtimePersistTimer = setTimeout(() => {
            this._runtimePersistTimer = null
            try {
                this.persistRuntimeKeyState()
            } catch (error) {
                logger.debug(`[ChannelManager] 持久化 Key 运行时状态失败: ${error?.message || 'unknown'}`)
            }
        }, 2000)
        this._runtimePersistTimer.unref?.()
    }

    /**
     * 把内存中的 Key 熔断状态/工作 Key/恢复策略写回配置（仅限配置里已登记的渠道）。
     * @returns {void}
     */
    persistRuntimeKeyState() {
        const configured = config.get('channels')
        if (!Array.isArray(configured) || configured.length === 0) return
        let changed = false
        const next = configured.map(entry => {
            const channel = this.channels.get(entry?.id)
            if (!channel) return entry
            const nextKeys = (channel.apiKeys || []).map(key => this.serializeKeyForConfig(key))
            const prevKeys = Array.isArray(entry.apiKeys) ? entry.apiKeys : []
            const policy = normalizeKeyRecoveryPolicy(channel.keyRecoveryPolicy)
            const workingKeyId = channel.workingKeyId || null
            const keysChanged = JSON.stringify(prevKeys) !== JSON.stringify(nextKeys)
            const policyChanged = normalizeKeyRecoveryPolicy(entry.keyRecoveryPolicy) !== policy
            const workingChanged = (entry.workingKeyId || null) !== workingKeyId
            const faultCycleChanged = (entry.keyFaultCycleId || null) !== (channel.keyFaultCycleId || null)
            const unavailableNotifiedChanged =
                (entry.allKeysUnavailableNotifiedAt || null) !== (channel.allKeysUnavailableNotifiedAt || null)
            if (!keysChanged && !policyChanged && !workingChanged && !faultCycleChanged && !unavailableNotifiedChanged)
                return entry
            changed = true
            return {
                ...entry,
                apiKeys: nextKeys,
                keyRecoveryPolicy: policy,
                workingKeyId,
                keyFaultCycleId: channel.keyFaultCycleId || null,
                allKeysUnavailableNotifiedAt: channel.allKeysUnavailableNotifiedAt || null
            }
        })
        if (changed) config.set('channels', next)
    }

    /**
     * 规范化渠道高级配置，确保所有字段都有默认值
     * @param {Object} advanced - 原始高级配置
     * @returns {Object} 标准化后的高级配置
     */
    normalizeAdvanced(advanced) {
        const src = advanced || {}
        return {
            streaming: {
                // 未显式配置时默认启用流式请求（显式传 false 才关闭）
                enabled: src.streaming?.enabled !== false,
                chunkSize: src.streaming?.chunkSize || 1024
            },
            thinking: {
                enableReasoning: src.thinking?.enableReasoning || false,
                defaultLevel: src.thinking?.defaultLevel || 'medium',
                adaptThinking: src.thinking?.adaptThinking !== false,
                sendThinkingAsMessage: src.thinking?.sendThinkingAsMessage || false,
                reasoningBudgetTokens:
                    Number.isFinite(Number(src.thinking?.reasoningBudgetTokens)) &&
                    Number(src.thinking.reasoningBudgetTokens) > 0
                        ? Number(src.thinking.reasoningBudgetTokens)
                        : undefined,
                /** auto: 按 baseUrl 识别 BigModel/智谱并附加 thinking.type；glm: 始终附加；off: 不附加 */
                vendorThinkingControl: ['auto', 'off', 'glm'].includes(src.thinking?.vendorThinkingControl)
                    ? src.thinking.vendorThinkingControl
                    : 'auto'
            },
            llm: {
                temperature: src.llm?.temperature ?? 0.7,
                maxTokens: src.llm?.maxTokens || 4000,
                topP: src.llm?.topP ?? 1,
                frequencyPenalty: src.llm?.frequencyPenalty ?? 0,
                presencePenalty: src.llm?.presencePenalty ?? 0,
                /* 字符上限，0 表示不限制 */
                maxCharacters: src.llm?.maxCharacters || 0
            },
            tools: normalizeAdvancedToolsConfig(src.tools)
        }
    }

    /**
     * 获取所有渠道
     * @returns {Array} 渠道列表
     */
    getAll() {
        return Array.from(this.channels.values())
    }

    /**
     * 根据ID获取渠道
     * @param {string} id - 渠道ID
     * @returns {Object|null} 渠道对象或null
     */
    get(id) {
        return this.channels.get(id) || null
    }

    /**
     * 创建新渠道
     * @param {Object} channelData - 渠道数据
     * @returns {Object} 创建的渠道
     */
    async create(channelData) {
        const id = channelData.id || `${channelData.adapterType}-${crypto.randomBytes(4).toString('hex')}`

        let baseUrls = resolveChannelBaseUrls(channelData)
        if (baseUrls.length === 0) {
            baseUrls = [DEFAULT_BASE_URLS[channelData.adapterType] || '']
        }

        // 规范化所有baseUrl
        const normalizedUrls = baseUrls.map(url => normalizeSingleBaseUrl(url, channelData.adapterType)).filter(Boolean)

        // 自动测试延迟并选择最优的
        let selectedIndex = 0
        let baseUrlLatencies = {}
        if (normalizedUrls.length > 1) {
            try {
                const testResults = await Promise.allSettled(normalizedUrls.map(url => this.testBaseUrlLatency(url)))

                const validResults = []
                for (let i = 0; i < normalizedUrls.length; i++) {
                    const result = testResults[i]
                    if (result.status === 'fulfilled' && result.value.success) {
                        baseUrlLatencies[normalizedUrls[i]] = result.value.latency
                        validResults.push({ index: i, latency: result.value.latency })
                    } else {
                        baseUrlLatencies[normalizedUrls[i]] = Infinity
                    }
                }

                if (validResults.length > 0) {
                    validResults.sort((a, b) => a.latency - b.latency)
                    selectedIndex = validResults[0].index
                }
            } catch (error) {
                logger.warn(`[ChannelManager] 创建渠道时测试baseUrl延迟失败: ${error.message}`)
            }
        }

        const channel = {
            id,
            name: channelData.name,
            adapterType: channelData.adapterType,
            baseUrl: normalizedUrls[selectedIndex] || normalizedUrls[0] || '', // 兼容旧代码
            baseUrls: normalizedUrls, // 多baseUrl数组
            baseUrlLatencies: baseUrlLatencies, // 延迟测试结果
            selectedBaseUrlIndex: selectedIndex, // 当前选中的baseUrl索引
            apiKey: channelData.apiKey,
            models: channelData.models || [],
            priority: channelData.priority || 100,
            enabled: channelData.enabled !== false,
            advanced: this.normalizeAdvanced(channelData.advanced),
            apiKeys: this.normalizeApiKeys(channelData.apiKeys || []),
            strategy: channelData.strategy || KeyStrategy.ROUND_ROBIN,
            // 恢复策略：默认自动回切（保持旧用户行为）
            keyRecoveryPolicy: normalizeKeyRecoveryPolicy(channelData.keyRecoveryPolicy),
            workingKeyId: null,
            keyFaultCycleId: null,
            allKeysUnavailableNotifiedAt: null,
            customHeaders: channelData.customHeaders || {},
            headersTemplate: channelData.headersTemplate || '',
            requestBodyTemplate: channelData.requestBodyTemplate || '',
            systemPromptConfig: normalizeSystemPromptConfig(channelData.systemPromptConfig, channelData.overrides),
            apiInterface: channelData.apiInterface || channelData.openaiApiInterface || 'chat',
            openaiApiInterface: channelData.apiInterface || channelData.openaiApiInterface || 'chat',
            responsePath: channelData.responsePath || channelData.endpoints?.responses || '',
            experimental: channelData.experimental || {},
            openaiResponses: channelData.openaiResponses || {},
            // 渠道级官方搜索覆盖：enabled=true 强制官方且失败不降级
            nativeSearch: normalizeNativeSearch(channelData.nativeSearch),
            chatPath: channelData.chatPath || '',
            modelsPath: channelData.modelsPath || '',
            overrides: {
                temperature: channelData.overrides?.temperature, // 温度 0-2
                maxTokens: channelData.overrides?.maxTokens, // 最大输出token
                topP: channelData.overrides?.topP, // Top-P采样
                topK: channelData.overrides?.topK, // Top-K采样
                frequencyPenalty: channelData.overrides?.frequencyPenalty, // 频率惩罚
                presencePenalty: channelData.overrides?.presencePenalty, // 存在惩罚
                stopSequences: channelData.overrides?.stopSequences || [], // 停止序列
                systemPromptPrefix: channelData.overrides?.systemPromptPrefix || '', // 系统提示前缀
                systemPromptSuffix: channelData.overrides?.systemPromptSuffix || '', // 系统提示后缀
                ...(channelData.overrides || {}),
                modelMapping: normalizeModelMapping(channelData.overrides?.modelMapping || {}),
                disableTemperature: channelData.overrides?.disableTemperature === true,
                modelTemperatures: normalizeModelTemperatures(channelData.overrides?.modelTemperatures)
            },
            endpoints: {
                chat: channelData.endpoints?.chat || '', // 聊天端点，如 /chat/completions
                models: channelData.endpoints?.models || '', // 模型列表端点
                embeddings: channelData.endpoints?.embeddings || '', // 嵌入端点
                images: channelData.endpoints?.images || '', // 图像生成端点
                responses: channelData.endpoints?.responses || channelData.responsePath || '', // Responses API 端点
                ...(channelData.endpoints || {})
            },
            // 认证方式覆盖
            auth: {
                type: channelData.auth?.type || 'bearer', // bearer/api-key/custom
                headerName: channelData.auth?.headerName || '', // 自定义认证头名称
                prefix: channelData.auth?.prefix || '', // 认证值前缀
                ...(channelData.auth || {})
            },
            // 图片处理配置
            imageConfig: {
                // 图片传递方式: 'base64' | 'url' | 'auto'
                transferMode: channelData.imageConfig?.transferMode || 'auto',
                // 是否转换图片格式 (gif/webp -> png/jpg)
                convertFormat: channelData.imageConfig?.convertFormat !== false,
                // 目标格式: 'png' | 'jpeg' | 'auto'
                targetFormat: channelData.imageConfig?.targetFormat || 'auto',
                // 是否压缩图片
                compress: channelData.imageConfig?.compress !== false,
                // 压缩质量 (0-100)
                quality: channelData.imageConfig?.quality || 85,
                // 最大尺寸 (像素)
                maxSize: channelData.imageConfig?.maxSize || 4096,
                // 是否处理动图 (gif)
                processAnimated: channelData.imageConfig?.processAnimated !== false,
                ...(channelData.imageConfig || {})
            },
            // 高级配置
            timeout: channelData.timeout || { connect: 10000, read: 60000, maxTimeout: 0 },
            retry: channelData.retry || { maxAttempts: 3, delay: 1000, backoff: 'exponential' },
            quota: channelData.quota || { daily: 0, hourly: 0, perMinute: 0 },
            weight: channelData.weight || 100,
            // 运行时状态
            status: ChannelStatus.IDLE,
            lastHealthCheck: null,
            modelsCached: false,
            keyIndex: 0,
            errorCount: 0,
            lastErrorTime: null
        }

        this.channels.set(id, channel)
        await this.saveToConfig()

        return channel
    }

    /**
     * 更新渠道
     * @param {string} id - 渠道ID
     * @param {Object} updates - 更新内容
     * @returns {Object|null} 更新后的渠道或null
     */
    async update(id, updates) {
        const channel = this.channels.get(id)
        if (!channel) return null

        // 更新允许的字段
        const allowedFields = [
            'name',
            'adapterType',
            'baseUrl',
            'baseUrls',
            'baseUrlLatencies',
            'selectedBaseUrlIndex',
            'apiKey',
            'apiKeys',
            'strategy',
            'keyRecoveryPolicy',
            'models',
            'priority',
            'enabled',
            'advanced',
            'customHeaders',
            'headersTemplate',
            'requestBodyTemplate',
            'systemPromptConfig',
            'apiInterface',
            'openaiApiInterface',
            'responsePath',
            'experimental',
            'openaiResponses',
            'nativeSearch',
            'timeout',
            'retry',
            'quota',
            'weight',
            'overrides',
            'endpoints',
            'auth',
            'imageConfig',
            'chatPath', // 自定义对话路径
            'modelsPath' // 自定义模型列表路径
        ]
        const previousLegacyKey = channel.apiKey
        const previousKeySignature = (Array.isArray(channel.apiKeys) ? channel.apiKeys : [])
            .map(item => (typeof item === 'string' ? item : item?.key))
            .filter(Boolean)
            .sort()
            .join('\u0000')

        for (const field of allowedFields) {
            if (updates[field] !== undefined) {
                // 处理baseUrls更新
                if (field === 'baseUrls') {
                    const adapterType = updates.adapterType || channel.adapterType
                    const baseUrls = Array.isArray(updates.baseUrls) ? updates.baseUrls : [updates.baseUrls]
                    channel.baseUrls = baseUrls.map(url => normalizeSingleBaseUrl(url, adapterType)).filter(Boolean)
                    // 更新baseUrl为第一个（兼容旧代码）
                    channel.baseUrl = channel.baseUrls[0] || ''
                    // 清除延迟测试结果，需要重新测试
                    channel.baseUrlLatencies = {}
                    channel.selectedBaseUrlIndex = 0
                } else if (field === 'baseUrl') {
                    // 兼容旧格式：单个baseUrl转换为数组
                    const adapterType = updates.adapterType || channel.adapterType
                    const normalizedUrl = normalizeSingleBaseUrl(updates.baseUrl, adapterType)
                    channel.baseUrl = normalizedUrl
                    if (!channel.baseUrls || channel.baseUrls.length === 0) {
                        channel.baseUrls = [normalizedUrl]
                        channel.selectedBaseUrlIndex = 0
                    }
                } else if (field === 'advanced') {
                    channel.advanced = this.normalizeAdvanced(updates.advanced)
                } else if (field === 'systemPromptConfig') {
                    channel.systemPromptConfig = normalizeSystemPromptConfig(
                        updates.systemPromptConfig,
                        updates.overrides || channel.overrides
                    )
                } else if (field === 'overrides') {
                    channel.overrides = {
                        ...(updates.overrides || {}),
                        modelMapping: normalizeModelMapping(updates.overrides?.modelMapping || {}),
                        disableTemperature: updates.overrides?.disableTemperature === true,
                        modelTemperatures: normalizeModelTemperatures(updates.overrides?.modelTemperatures)
                    }
                } else if (field === 'nativeSearch') {
                    /* null（或全部字段非法）表示清除渠道级覆盖，回到全局 auto */
                    const normalized = normalizeNativeSearch(updates.nativeSearch)
                    if (normalized) channel.nativeSearch = normalized
                    else delete channel.nativeSearch
                } else if (field === 'apiKeys') {
                    // 按稳定 id / 凭据值迁移旧 Key 的故障状态；重排不串位，凭据变化自动重置该 Key 状态
                    const previousKeys = Array.isArray(channel.apiKeys) ? channel.apiKeys : []
                    channel.apiKeys = this.normalizeApiKeys(updates.apiKeys, previousKeys)
                } else if (field === 'keyRecoveryPolicy') {
                    channel.keyRecoveryPolicy = normalizeKeyRecoveryPolicy(updates.keyRecoveryPolicy)
                } else {
                    channel[field] = updates[field]
                }
            }
        }

        channel.apiInterface = channel.apiInterface || channel.openaiApiInterface || 'chat'
        channel.openaiApiInterface = channel.apiInterface
        channel.endpoints = {
            ...(channel.endpoints || {}),
            responses: channel.responsePath || channel.endpoints?.responses || ''
        }
        channel.responsePath = channel.responsePath || channel.endpoints.responses || ''
        channel.experimental = channel.experimental || {}
        channel.openaiResponses = channel.openaiResponses || {}
        if (channel.apiInterface !== 'responses' && channel.experimental.ws?.enabled) {
            channel.experimental = {
                ...channel.experimental,
                ws: { ...channel.experimental.ws, enabled: false }
            }
        }

        // 工作 Key 被删除/改写后清空，等待下一次选路按策略重建
        if (channel.workingKeyId) {
            const workingKey = (channel.apiKeys || []).find(
                k => k && typeof k === 'object' && k.id === channel.workingKeyId
            )
            if (!workingKey) channel.workingKeyId = null
        }

        const nextKeySignature = (Array.isArray(channel.apiKeys) ? channel.apiKeys : [])
            .map(item => (typeof item === 'string' ? item : item?.key))
            .filter(Boolean)
            .sort()
            .join('\u0000')
        const credentialChanged =
            (updates.apiKey !== undefined && updates.apiKey !== previousLegacyKey) ||
            (updates.apiKeys !== undefined && nextKeySignature !== previousKeySignature)

        // 如果凭据或适配器类型变更，清除模型缓存
        if (updates.apiKey || updates.baseUrl || updates.baseUrls || updates.apiKeys || updates.adapterType) {
            channel.modelsCached = false
            channel.status = ChannelStatus.IDLE
            await redisClient.del(`models:${id}`)
        }

        // 凭据变更后清除渠道级错误冷却，允许立即重试（Key 级状态由 normalizeApiKeys 按凭据变化重置）
        if (credentialChanged) {
            channel.errorCount = 0
            channel.lastErrorTime = null
            channel.lastErrorType = null
            channel.lastErrorMessage = null
        }

        this.channels.set(id, channel)
        await this.saveToConfig()

        return channel
    }

    /**
     * 删除渠道
     * @param {string} id - 渠道ID
     * @returns {boolean} 是否删除成功
     */
    async delete(id) {
        // 不允许删除默认渠道，只能禁用
        if (id.endsWith('-default')) {
            const channel = this.channels.get(id)
            if (channel) {
                channel.enabled = false
                await this.saveToConfig()
                return true
            }
            return false
        }

        const deleted = this.channels.delete(id)
        if (deleted) {
            await redisClient.del(`models:${id}`)
            await this.saveToConfig()
        }
        return deleted
    }

    /**
     * 从渠道API获取模型列表
     * @param {string} id - 渠道ID
     * @returns {Promise<Array>} 模型列表
     */
    async fetchModels(id) {
        const channel = this.channels.get(id)
        if (!channel) {
            throw new Error('Channel not found')
        }

        const cached = await redisClient.get(`models:${id}`)
        if (cached) {
            try {
                return JSON.parse(cached)
            } catch (e) {}
        }

        if (this.modelFetchPromises.has(id)) {
            return await this.modelFetchPromises.get(id)
        }

        const fetchPromise = (async () => {
            let models
            try {
                if (channel.adapterType === 'openai') {
                    models = await this.fetchOpenAIModels(channel)
                } else if (channel.adapterType === 'gemini') {
                    models = await this.fetchGeminiModels(channel)
                } else if (channel.adapterType === 'claude') {
                    models = await this.fetchClaudeModels(channel)
                } else {
                    throw new Error(`未知适配器类型: ${channel.adapterType || '未配置'}`)
                }

                await redisClient.set(`models:${id}`, JSON.stringify(models), 3600)

                channel.models = models
                channel.modelsCached = true
                channel.status = 'active'
                this.channels.set(id, channel)

                return models
            } catch (error) {
                channel.status = 'error'
                channel.lastError = error.message
                channel.lastErrorTime = Date.now()
                this.channels.set(id, channel)
                throw error
            } finally {
                this.modelFetchPromises.delete(id)
            }
        })()

        this.modelFetchPromises.set(id, fetchPromise)
        return await fetchPromise
    }

    /**
     * 获取OpenAI模型列表
     */
    async fetchOpenAIModels(channel) {
        const OpenAI = (await import('openai')).default
        // 使用当前选中的baseUrl
        const currentBaseUrl =
            channel.baseUrls && channel.baseUrls.length > 0
                ? channel.baseUrls[channel.selectedBaseUrlIndex] || channel.baseUrls[0]
                : channel.baseUrl

        // 支持自定义模型列表端点
        const customModelsPath = channel.endpoints?.models || channel.modelsPath
        const clientOptions = {
            apiKey: channel.apiKey,
            baseURL: currentBaseUrl,
            defaultHeaders: {
                'User-Agent':
                    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
                Accept: 'application/json, text/plain, */*',
                'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8'
            }
        }

        // 如果配置了自定义模型列表端点，使用自定义fetch
        if (customModelsPath) {
            const baseUrlClean = currentBaseUrl?.replace(/\/+$/, '') || ''
            const modelsEndpoint = customModelsPath.startsWith('/') ? customModelsPath : '/' + customModelsPath
            clientOptions.fetch = async (url, init) => {
                let newUrl = url.toString()
                if (newUrl.includes('/models')) {
                    newUrl = baseUrlClean + modelsEndpoint
                    logger.debug(`[ChannelManager] 使用自定义模型列表端点: ${newUrl}`)
                }
                return fetch(newUrl, init)
            }
        }

        const openai = new OpenAI(clientOptions)

        const modelsList = await openai.models.list()
        const models = modelsList.data.map(m => m.id).sort()

        return models
    }

    /**
     * 获取Gemini模型列表
     */
    async fetchGeminiModels(channel) {
        const { GeminiClient } = await import('../../core/adapters/index.js')
        const keyInfo = this.getChannelKey(channel, { recordUsage: false })
        const client = new GeminiClient({
            apiKey: keyInfo.key,
            baseUrl: this.getCurrentBaseUrl(channel.id) || channel.baseUrl,
            modelsPath: channel.modelsPath || '',
            endpoints: channel.endpoints || {},
            channelId: channel.id,
            channelName: channel.name,
            features: ['chat']
        })
        return await client.listModels()
    }

    /**
     * 获取Claude模型列表
     */
    async fetchClaudeModels(channel) {
        const { ClaudeClient } = await import('../../core/adapters/index.js')
        const keyInfo = this.getChannelKey(channel, { recordUsage: false })
        const client = new ClaudeClient({
            apiKey: keyInfo.key,
            baseUrl: this.getCurrentBaseUrl(channel.id) || channel.baseUrl,
            modelsPath: channel.modelsPath || '',
            endpoints: channel.endpoints || {},
            channelId: channel.id,
            channelName: channel.name,
            features: ['chat']
        })
        return await client.listModels()
    }

    /**
     * Get API key for channel (handles rotation with multiple strategies)
     * @param {Object} channel
     * @param {Object} options - 选项
     * @param {boolean} options.recordUsage - 是否记录使用
     * @returns {{ key: string, keyIndex: number, keyObj: Object }}
     */
    getChannelKey(channel, options = {}) {
        const { recordUsage = true } = options
        const strategy = channel?.strategy || KeyStrategy.ROUND_ROBIN

        // 旧版/单个key渠道：仍使用 channel.apiKey
        if (!channel || !channel.apiKeys || channel.apiKeys.length === 0) {
            return {
                key: channel?.apiKey || null,
                keyIndex: -1,
                keyObj: null,
                keyName: null,
                keyId: null,
                strategy,
                selectionReason: channel?.apiKey ? 'single-key' : 'no-key',
                probe: false
            }
        }

        const cfg = this.getKeyCircuitConfig()
        const now = Date.now()
        // 预览/测试选 Key 不占用恢复试用名额；真实业务请求占用并受单飞限制
        const selected = this.selectKeyCandidate(channel, now, cfg, { skipProbeAcquire: !recordUsage })
        if (!selected) {
            // 所有 Key 不可用：绝不隐式退回旧 channel.apiKey，交给上层换渠道/备用模型或返回暂时不可用
            this.maybeNotifyAllKeysUnavailable(channel)
            return {
                key: null,
                keyIndex: -1,
                keyObj: null,
                keyName: null,
                keyId: null,
                strategy,
                selectionReason: 'all-unavailable',
                probe: false,
                unavailable: true
            }
        }

        const keyValue = typeof selected.key === 'string' ? selected.key : selected.key.key
        const keyObj = selected.key && typeof selected.key === 'object' ? selected.key : null
        const keyDisplay = this.getKeyDisplayName(channel, selected.key, selected.index)
        this.recordSelectedKey(channel, selected.index, selected.key, recordUsage)

        // 原主 Key 达到故障阈值退出候选且实际改用备用 Key 时，按故障周期通知主人
        if (selected.selectionReason === 'failover') {
            const primaryEntry = this.getPrimaryKeyEntry(channel)
            this.maybeNotifyKeyFailover(channel, primaryEntry, selected)
        }

        const keyPreview = keyValue ? `${keyValue.slice(0, 8)}...${keyValue.slice(-4)}` : 'N/A'
        if (channel.apiKeys.length > 1) {
            logger.info(
                `[ChannelManager] 使用 ${channel.name} 的 ${keyDisplay} (${keyPreview}), 策略: ${strategy}, 选择: ${selected.selectionReason}`
            )
        } else {
            logger.debug(`[ChannelManager] 使用 ${channel.name} 的 ${keyDisplay} (${keyPreview})`)
        }

        return {
            key: keyValue,
            keyIndex: selected.index, // 返回原始数组中的索引
            keyObj: selected.key,
            keyName: keyDisplay, // 返回key名称
            keyId: keyObj?.id || null,
            strategy, // 返回使用的策略
            selectionReason: selected.selectionReason,
            probe: selected.probe
        }
    }

    /**
     * 记录本次实际使用的 Key（复用已选 Key 时调用，不再执行选择策略）。
     * @param {Object} channel
     * @param {number} keyIndex - apiKeys 中的真实索引
     * @param {string|Object} [key] - 已选 Key
     * @param {boolean} [recordUsage=true] - 是否累加使用次数
     */
    recordSelectedKey(channel, keyIndex, key = channel.apiKeys?.[keyIndex], recordUsage = true) {
        if (!channel) return
        if (recordUsage && key && typeof key === 'object') {
            key.usageCount = (key.usageCount || 0) + 1
            key.lastUsed = Date.now()
        }
        const keyObj = key && typeof key === 'object' ? key : null
        // 记录当前工作 Key（多 Key 面板展示与保持备用策略粘滞依据）
        if (recordUsage && keyObj?.id) {
            channel.workingKeyId = keyObj.id
        }
        channel.lastUsedKey = {
            keyIndex,
            keyId: keyObj?.id || null,
            keyName: keyObj?.name || (keyIndex >= 0 ? `Key#${keyIndex + 1}` : null),
            strategy: channel.strategy || KeyStrategy.ROUND_ROBIN
        }
    }

    /**
     * 报告APIKey错误，并按错误原因更新临时熔断状态。
     *
     * 兼容旧调用签名 reportKeyError(channelId, keyIndex)；新调用可传 options 提供错误分类信息。
     * 历史累计 errorCount 始终累加，当前连续失败 consecutiveFailures 仅在可恢复故障时累加；
     * 400 参数错误/模型不兼容/用户取消/本地异常不改变 Key 健康。
     *
     * @param {string} channelId
     * @param {number} keyIndex - apiKeys 中的索引
     * @param {Object} [options]
     * @param {string} [options.errorType='unknown'] - 错误分类（timeout/network/server/quota/auth/client/...）
     * @param {string} [options.errorMessage=''] - 错误消息（仅用于安全分类，不落盘）
     * @param {number} [options.statusCode=0] - HTTP 状态码
     * @param {number} [options.retryAfterMs=0] - 上游 Retry-After 毫秒数
     * @param {string|null} [options.keyId=null] - Key 稳定 id（优先于索引定位）
     * @returns {{counted: boolean, kind: string, credential: boolean, state?: string, cooldownUntil?: number|null, keyId?: string|null}|null}
     */
    reportKeyError(channelId, keyIndex, options = {}) {
        const channel = this.channels.get(channelId)
        if (!channel) return null
        let index = Number.isInteger(keyIndex) && keyIndex >= 0 ? keyIndex : -1
        if (options.keyId) {
            const byId = this.findKeyIndex(channel, options.keyId)
            if (byId >= 0) index = byId
        }
        if (index < 0 || !channel.apiKeys?.[index]) return null
        const keyObj = channel.apiKeys[index]
        if (!keyObj || typeof keyObj !== 'object') return null

        const cfg = this.getKeyCircuitConfig()
        const now = Date.now()
        const classification = this.classifyKeyFailure(
            options.errorType || 'unknown',
            options.errorMessage || '',
            options.statusCode || 0,
            options.retryAfterMs || 0
        )

        // 历史累计错误次数（面板统计）始终递增
        keyObj.errorCount = (keyObj.errorCount || 0) + 1
        keyObj.lastError = now
        // 无论是否计入健康失败，都释放本次占用的恢复试用名额，避免单飞名额泄漏
        this.releaseKeyProbeByKey(keyObj)

        // 用户取消/参数错误/模型不兼容等不计入 Key 健康失败
        if (!classification.counts) {
            return {
                counted: false,
                kind: classification.kind,
                credential: false,
                state: keyObj.circuitState || KeyCircuitState.NORMAL,
                keyId: keyObj.id || null
            }
        }

        keyObj.consecutiveFailures = (keyObj.consecutiveFailures || 0) + 1
        keyObj.lastFailureAt = now
        keyObj.lastFailureType = normalizeFailureType(classification.kind)

        // 凭据无效：标记待人工处理，不自动恢复；修改凭据后状态自动清除
        if (classification.credential) {
            keyObj.credentialInvalid = true
            keyObj.circuitState = KeyCircuitState.COOLING
            keyObj.cooldownUntil = null
            keyObj._probeInFlight = 0
            keyObj._probeStartedAt = null
            keyObj._manualSwitchPending = false
            if (!keyObj.faultCycleId) keyObj.faultCycleId = generateFaultCycleId()
            this.scheduleRuntimeStatePersist()
            return {
                counted: true,
                kind: classification.kind,
                credential: true,
                state: keyObj.circuitState,
                cooldownUntil: null,
                keyId: keyObj.id || null
            }
        }

        // 限流/额度耗尽按单次触发冷却（尊重 Retry-After/额度重置时间）；普通临时故障达到阈值才冷却
        const threshold =
            classification.kind === 'quota' || classification.kind === 'quota-exhausted'
                ? 1
                : Math.max(1, cfg.failureThreshold)
        const wasHalfOpen = keyObj.circuitState === KeyCircuitState.HALF_OPEN

        if (wasHalfOpen || keyObj.consecutiveFailures >= threshold) {
            keyObj.cooldownLevel = Math.min(20, (keyObj.cooldownLevel || 0) + 1)
            const cooldownMs = this.computeKeyCooldownMs(keyObj.cooldownLevel, classification, cfg)
            keyObj.circuitState = KeyCircuitState.COOLING
            keyObj.cooldownUntil = now + (cooldownMs || cfg.initialCooldownMs)
            keyObj._probeInFlight = 0
            keyObj._probeStartedAt = null
            keyObj._manualSwitchPending = false
            if (!keyObj.faultCycleId) keyObj.faultCycleId = generateFaultCycleId()
        }

        this.scheduleRuntimeStatePersist()
        return {
            counted: true,
            kind: classification.kind,
            credential: false,
            state: keyObj.circuitState || KeyCircuitState.NORMAL,
            cooldownUntil: keyObj.cooldownUntil || null,
            keyId: keyObj.id || null
        }
    }

    /**
     * 重置APIKey错误计数与临时熔断状态（保留手动禁用与凭据待处理标记）。
     * @param {string} channelId
     * @param {number} keyIndex - -1表示重置所有
     */
    resetKeyErrors(channelId, keyIndex = -1) {
        const channel = this.channels.get(channelId)
        if (!channel || !channel.apiKeys) return

        const resetOne = k => {
            if (!k || typeof k !== 'object') return
            k.errorCount = 0
            k.lastError = null
            k.consecutiveFailures = 0
            k.circuitState = k.credentialInvalid ? KeyCircuitState.COOLING : KeyCircuitState.NORMAL
            k.cooldownUntil = null
            k.cooldownLevel = 0
            k.lastFailureAt = null
            k.lastFailureType = null
            k.faultCycleId = null
            k.notifiedCycleId = null
            k._probeInFlight = 0
            k._probeStartedAt = null
            k._manualSwitchPending = false
        }

        if (keyIndex === -1) {
            channel.apiKeys.forEach(resetOne)
        } else if (channel.apiKeys[keyIndex]) {
            resetOne(channel.apiKeys[keyIndex])
        }
        this.scheduleRuntimeStatePersist()
    }

    /**
     * 获取APIKey统计信息
     * @param {string} channelId
     * @returns {Array}
     */
    getKeyStats(channelId) {
        const channel = this.channels.get(channelId)
        if (!channel || !channel.apiKeys) return []
        const status = this.getChannelKeyStatus(channel)
        const statusByIndex = new Map(status.keys.map(item => [item.index, item]))

        return channel.apiKeys.map((k, i) => {
            const keyObj = typeof k === 'string' ? null : k
            const runtime = statusByIndex.get(i) || {}
            const keyValue = typeof k === 'string' ? k : k.key
            return {
                index: i,
                id: keyObj?.id || null,
                name: k.name || `Key ${i + 1}`,
                enabled: typeof k === 'string' ? true : k.enabled !== false,
                weight: k.weight || 100,
                usageCount: k.usageCount || 0,
                errorCount: k.errorCount || 0,
                lastUsed: k.lastUsed,
                lastError: k.lastError,
                consecutiveFailures: keyObj?.consecutiveFailures || 0,
                circuitState: keyObj?.circuitState || KeyCircuitState.NORMAL,
                cooldownUntil: keyObj?.cooldownUntil || null,
                cooldownLevel: keyObj?.cooldownLevel || 0,
                lastFailureAt: keyObj?.lastFailureAt || null,
                lastFailureType: normalizeFailureType(keyObj?.lastFailureType),
                credentialInvalid: keyObj?.credentialInvalid === true,
                isWorking: runtime.isWorking === true,
                isPrimary: runtime.isPrimary === true,
                // 隐藏key的大部分内容
                keyPreview:
                    typeof k === 'string'
                        ? `${k.substring(0, 8)}...${k.slice(-4)}`
                        : `${String(keyValue || '').substring(0, 8)}...${String(keyValue || '').slice(-4)}`
            }
        })
    }

    /**
     * Test channel connection
     * @param {string} id
     * @param {Object} options - 测试选项
     * @param {string} options.model - 指定测试模型
     * @param {boolean} options.skipModelCheck - 跳过模型列表检查
     * @returns {Promise<Object>}
     */
    async testConnection(id, options = {}) {
        const channel = this.channels.get(id)
        if (!channel) {
            throw new Error('Channel not found')
        }

        const { model } = options

        try {
            if (channel.adapterType === 'openai') {
                const { OpenAIClient } = await import('../../core/adapters/index.js')
                const { key: apiKey } = this.getChannelKey(channel)

                // 选择测试模型：优先使用指定模型，其次使用渠道配置的第一个模型，最后使用默认模型
                const testModel = model || channel.models?.[0] || 'gpt-3.5-turbo'
                // 应用模型映射/重定向
                const mapping = this.getActualModel(id, testModel)
                const actualModel = mapping.actualModel
                if (mapping.mapped) {
                    logger.info(`[ChannelManager] 健康检查模型重定向: ${testModel} -> ${actualModel}`)
                }

                // 使用当前选中的baseUrl
                const currentBaseUrl = this.getCurrentBaseUrl(id) || channel.baseUrl

                const client = new OpenAIClient({
                    apiKey: apiKey,
                    baseUrl: currentBaseUrl,
                    chatPath: channel.chatPath, // 自定义对话路径（兼容旧格式）
                    modelsPath: channel.modelsPath, // 自定义模型列表路径（兼容旧格式）
                    endpoints: channel.endpoints || {}, // 自定义端点配置
                    responsePath: channel.responsePath || channel.endpoints?.responses || '',
                    apiInterface: channel.apiInterface || channel.openaiApiInterface || 'chat',
                    openaiApiInterface: channel.apiInterface || channel.openaiApiInterface || 'chat',
                    experimental: channel.experimental || {},
                    imageConfig: channel.imageConfig || {},
                    features: ['chat'],
                    tools: [],
                    // 健康检查同样受渠道超时约束（含 maxTimeout），与主链路保持一致
                    ...(channel.timeout ? { timeout: channel.timeout } : {})
                })

                try {
                    const testStartTime = Date.now()
                    // 健康检查经统一委托执行：锁定渠道，只测当前渠道/当前 Key，不切渠道不切模型
                    const delegateResult = await delegateRequest({
                        userMessage: { role: 'user', content: [{ type: 'text', text: '说一声你好' }] },
                        initialModel: testModel,
                        initialChannel: channel,
                        initialClient: client,
                        requestOptions: { model: actualModel, maxToken: 20 },
                        event: null,
                        source: 'channel-health-check',
                        lockChannel: true
                    })
                    const response = delegateResult.response

                    const replyText =
                        response.contents
                            ?.filter(c => c.type === 'text')
                            ?.map(c => c.text)
                            ?.join('') || ''
                    try {
                        await statsService.recordApiCall({
                            channelId: id,
                            channelName: channel.name,
                            model: testModel,
                            reportedModel: response.model || null,
                            duration: Date.now() - testStartTime,
                            success: true,
                            source: 'health_check',
                            responseText: replyText,
                            apiUsage: response.usage,
                            request: { messages: [{ role: 'user', content: '说一声你好' }], model: testModel }
                        })
                    } catch (e) {
                        /* 统计失败不影响主流程 */
                    }

                    channel.status = 'active'
                    channel.lastHealthCheck = Date.now()
                    channel.testedAt = Date.now()
                    channel.errorCount = 0 // 重置错误计数
                    this.channels.set(id, channel)
                    await this.saveToConfig() // 持久化状态

                    return {
                        success: true,
                        message: replyText ? `连接成功！AI回复：${replyText}` : '连接成功！',
                        testResponse: replyText,
                        model: testModel
                    }
                } catch (chatError) {
                    if (chatError.message?.includes('401') || chatError.message?.includes('Unauthorized')) {
                        try {
                            // 尝试获取模型列表
                            const models = await this.fetchModels(id)
                            if (models && models.length > 0) {
                                channel.status = 'active'
                                channel.lastHealthCheck = Date.now()
                                channel.testedAt = Date.now()
                                channel.errorCount = 0
                                this.channels.set(id, channel)
                                await this.saveToConfig() // 持久化状态

                                return {
                                    success: true,
                                    message: `连接验证成功（通过模型列表）！可用模型数: ${models.length}`,
                                    models: models.slice(0, 5),
                                    note: '聊天测试返回401，但API Key有效。请确认使用正确的模型名称。'
                                }
                            }
                        } catch (modelError) {
                            logger.warn(`[ChannelManager] 获取模型列表也失败: ${modelError.message}`)
                        }
                    }
                    throw chatError
                }
            } else if (channel.adapterType === 'gemini') {
                // Gemini 测试
                const { GeminiClient } = await import('../../core/adapters/index.js')
                const currentBaseUrl = this.getCurrentBaseUrl(id) || channel.baseUrl

                const client = new GeminiClient({
                    apiKey: this.getChannelKey(channel).key,
                    baseUrl: currentBaseUrl,
                    chatPath: channel.chatPath, // 自定义对话路径（兼容旧格式）
                    modelsPath: channel.modelsPath, // 自定义模型列表路径（兼容旧格式）
                    endpoints: channel.endpoints || {}, // 自定义端点配置
                    imageConfig: channel.imageConfig || {},
                    features: ['chat'],
                    tools: [],
                    // 健康检查同样受渠道超时约束（含 maxTimeout），与主链路保持一致
                    ...(channel.timeout ? { timeout: channel.timeout } : {})
                })

                const testModel = model || channel.models?.[0] || 'gemini-pro'
                // 应用模型映射/重定向
                const mapping = this.getActualModel(id, testModel)
                const actualModel = mapping.actualModel

                const geminiStartTime = Date.now()
                /*
                 * 与 OpenAI 分支不同，此处 401/Unauthorized 不回退 fetchModels：
                 * Gemini 客户端的 listModels 失败时不抛错、返回内置模型列表兜底
                 * （src/core/adapters/gemini/GeminiClient.js#listModels），Key 无效
                 * 导致的 401 与模型接口正常退化的兜底结果无法区分，回退会把
                 * 无效 Key 的渠道误置为 active。故聊天测试 401 时照旧抛错、
                 * 由外层置渠道为 error。
                 */
                // 健康检查经统一委托执行：锁定渠道，只测当前渠道/当前 Key，不切渠道不切模型
                const delegateResult = await delegateRequest({
                    userMessage: { role: 'user', content: [{ type: 'text', text: '你好' }] },
                    initialModel: testModel,
                    initialChannel: channel,
                    initialClient: client,
                    requestOptions: { model: actualModel, maxToken: 20 },
                    event: null,
                    source: 'channel-health-check',
                    lockChannel: true
                })
                const response = delegateResult.response

                const replyText =
                    response.contents
                        ?.filter(c => c.type === 'text')
                        ?.map(c => c.text)
                        ?.join('') || ''

                // 记录统计
                try {
                    await statsService.recordApiCall({
                        channelId: id,
                        channelName: channel.name,
                        model: testModel,
                        reportedModel: response.model || null,
                        duration: Date.now() - geminiStartTime,
                        success: true,
                        source: 'health_check',
                        responseText: replyText,
                        apiUsage: response.usage,
                        request: { messages: [{ role: 'user', content: '说一声你好' }], model: testModel }
                    })
                } catch (e) {
                    /* 统计失败不影响主流程 */
                }

                channel.status = 'active'
                channel.lastHealthCheck = Date.now()
                channel.testedAt = Date.now()
                this.channels.set(id, channel)
                await this.saveToConfig() // 持久化状态
                return {
                    success: true,
                    message: replyText ? `连接成功！AI回复：${replyText}` : '连接成功！',
                    testResponse: replyText
                }
            } else if (channel.adapterType === 'claude') {
                // Claude 测试
                const { ClaudeClient } = await import('../../core/adapters/index.js')
                const currentBaseUrl = this.getCurrentBaseUrl(id) || channel.baseUrl

                const client = new ClaudeClient({
                    apiKey: this.getChannelKey(channel).key,
                    baseUrl: currentBaseUrl,
                    chatPath: channel.chatPath, // 自定义对话路径（兼容旧格式）
                    endpoints: channel.endpoints || {}, // 自定义端点配置
                    imageConfig: channel.imageConfig || {},
                    features: ['chat'],
                    tools: [],
                    // 健康检查同样受渠道超时约束（含 maxTimeout），与主链路保持一致
                    ...(channel.timeout ? { timeout: channel.timeout } : {})
                })

                const testModel = model || channel.models?.[0] || 'claude-3-haiku-20240307'
                // 应用模型映射/重定向
                const mapping = this.getActualModel(id, testModel)
                const actualModel = mapping.actualModel

                const claudeStartTime = Date.now()
                try {
                    // 健康检查经统一委托执行：锁定渠道，只测当前渠道/当前 Key，不切渠道不切模型
                    const delegateResult = await delegateRequest({
                        userMessage: { role: 'user', content: [{ type: 'text', text: '说一声你好' }] },
                        initialModel: testModel,
                        initialChannel: channel,
                        initialClient: client,
                        requestOptions: { model: actualModel, maxToken: 20 },
                        event: null,
                        source: 'channel-health-check',
                        lockChannel: true
                    })
                    const response = delegateResult.response

                    const replyText =
                        response.contents
                            ?.filter(c => c.type === 'text')
                            ?.map(c => c.text)
                            ?.join('') || ''

                    // 记录统计
                    try {
                        await statsService.recordApiCall({
                            channelId: id,
                            channelName: channel.name,
                            model: testModel,
                            reportedModel: response.model || null,
                            duration: Date.now() - claudeStartTime,
                            success: true,
                            source: 'health_check',
                            responseText: replyText,
                            apiUsage: response.usage,
                            request: { messages: [{ role: 'user', content: '说一声你好' }], model: testModel }
                        })
                    } catch (e) {
                        /* 统计失败不影响主流程 */
                    }

                    channel.status = 'active'
                    channel.lastHealthCheck = Date.now()
                    channel.testedAt = Date.now()
                    this.channels.set(id, channel)
                    await this.saveToConfig() // 持久化状态

                    return {
                        success: true,
                        message: replyText ? `连接成功！AI回复：${replyText}` : '连接成功！',
                        testResponse: replyText
                    }
                } catch (chatError) {
                    // 与 OpenAI 分支同语义：401/Unauthorized 时回退模型列表验证 Key 是否有效。
                    // Claude 客户端 listModels 失败时返回的是内置模型列表（非空），
                    // 故「模型列表非空」只能作弱信号，仍按 OpenAI 语义置 active 并注明原因。
                    if (chatError.message?.includes('401') || chatError.message?.includes('Unauthorized')) {
                        try {
                            const models = await this.fetchModels(id)
                            if (models && models.length > 0) {
                                channel.status = 'active'
                                channel.lastHealthCheck = Date.now()
                                channel.testedAt = Date.now()
                                channel.errorCount = 0
                                this.channels.set(id, channel)
                                await this.saveToConfig() // 持久化状态

                                return {
                                    success: true,
                                    message: `连接验证成功（通过模型列表）！可用模型数: ${models.length}`,
                                    models: models.slice(0, 5),
                                    note: '聊天测试返回401，但API Key有效。请确认使用正确的模型名称。'
                                }
                            }
                        } catch (modelError) {
                            logger.warn(`[ChannelManager] 获取模型列表也失败: ${modelError.message}`)
                        }
                    }
                    throw chatError
                }
            }

            // 未知适配器类型
            return { success: true, message: '该适配器类型暂不支持完整测试' }
        } catch (error) {
            channel.status = 'error'
            channel.lastHealthCheck = Date.now()
            channel.errorCount = (channel.errorCount || 0) + 1
            this.channels.set(id, channel)
            await this.saveToConfig() // 持久化错误状态
            throw error
        }
    }

    /**
     * Read a usable credential without advancing rotation or recording a selection.
     * Only for memory route availability/bootstrap; actual sends use getChannelKey.
     */
    peekUsableChannelKey(channel) {
        if (!channel || channel.enabled === false || channel.status === ChannelStatus.DISABLED) return undefined
        if (!Array.isArray(channel.apiKeys) || channel.apiKeys.length === 0) return channel.apiKey
        const cfg = this.getKeyCircuitConfig()
        const now = Date.now()
        for (const key of channel.apiKeys) {
            if (!this.isKeyEligible(key, now, cfg)) continue
            const value = typeof key === 'string' ? key : key?.key
            if (value) return value
        }
        // 全部 Key 冷却/待处理/禁用：绝不回退旧 channel.apiKey
        return undefined
    }

    /**
     * @param {string} model
     * @param {Object} options - 选项
     * @param {boolean} options.ignoreErrorCooldown - 忽略错误冷却时间，默认false
     * @param {boolean} options.requireUsableKey - 记忆路由只考虑可实际选 Key 的渠道
     * @returns {Object|null}
     */
    getBestChannel(model, options = {}) {
        const { ignoreErrorCooldown = false, requireUsableKey = false } = options
        const strategy = config.get('loadBalancing.strategy') || 'priority'
        const cfg = this.getKeyCircuitConfig()
        const now = Date.now()
        const allChannels = Array.from(this.channels.values()).filter(
            channel => !requireUsableKey || this.peekUsableChannelKey(channel)
        )
        const modelChannels = allChannels.filter(ch => {
            const hasModel = ch.models?.includes(model) || ch.models?.includes('*')
            const isEnabled = ch.enabled !== false
            return hasModel && isEnabled
        })
        // Key 可恢复时不被渠道旧 error/quota 状态永久挡住；手动禁用渠道与无可用 Key 的渠道不参与
        let candidates = modelChannels.filter(ch => {
            if (ch.status === ChannelStatus.DISABLED) {
                logger.debug(`[ChannelManager] 渠道 ${ch.id} 被过滤: status=disabled`)
                return false
            }
            const hasMultiKey = Array.isArray(ch.apiKeys) && ch.apiKeys.length > 1
            if (hasMultiKey) {
                // 多 Key 渠道由 Key 级熔断决定；全部 Key 冷却/待处理时排除，不回退旧 channel.apiKey
                return this.hasUsableKey(ch, now, cfg)
            }
            if (Array.isArray(ch.apiKeys) && ch.apiKeys.length === 1) {
                if (!this.hasUsableKey(ch, now, cfg)) return false
            } else if (!ch.apiKey) {
                return false
            }
            if (ignoreErrorCooldown) return true
            // 单 Key 渠道保留渠道级冷却，但冷却到期后可恢复，不因旧 error 状态被永久排除
            if (ch.status === ChannelStatus.QUOTA_EXCEEDED) {
                const lastErrorTime = Number(ch.lastErrorTime) || 0
                if (lastErrorTime && now - lastErrorTime < cfg.quotaCooldownMs) {
                    logger.debug(`[ChannelManager] 渠道 ${ch.id} 被过滤: 额度冷却中`)
                    return false
                }
                return true
            }
            if (!this.isChannelErrorCooldownActive(ch, now)) return true
            const errorCount = ch.errorCount || 0
            const cooldownMs = this.getChannelErrorCooldownMs(ch)
            logger.debug(
                `[ChannelManager] 渠道 ${ch.id} 在冷却中: 错误${errorCount}次, 剩余${Math.ceil((cooldownMs - (now - (ch.lastErrorTime || now))) / 1000)}秒`
            )
            return false
        })
        candidates = candidates.filter(ch => {
            if (ch.quota && ch.usage && ch.quota.daily > 0) {
                const today = new Date().toISOString().split('T')[0]
                if (ch.usage.date === today && ch.usage.count >= ch.quota.daily) {
                    logger.debug(
                        `[ChannelManager] 渠道 ${ch.id} 因超出每日配额被过滤: ${ch.usage.count}/${ch.quota.daily}`
                    )
                    return false
                }
            }
            return true
        })

        if (candidates.length === 0) return null

        let result = null
        if (strategy === 'priority') {
            result = candidates.sort((a, b) => a.priority - b.priority)[0]
        } else if (strategy === 'round-robin') {
            result = candidates.sort((a, b) => (a.lastUsed || 0) - (b.lastUsed || 0))[0]
        } else if (strategy === 'random') {
            result = candidates[Math.floor(Math.random() * candidates.length)]
        } else if (strategy === 'least-connection') {
            result = candidates.sort((a, b) => {
                const countA = this.activeRequests.get(a.id) || 0
                const countB = this.activeRequests.get(b.id) || 0
                return countA - countB
            })[0]
        } else {
            result = candidates[0]
        }
        return result
    }

    /**
     * 为群组解析最佳渠道（优先群独立渠道，回退全局渠道）
     * 统一的群独立渠道选择逻辑，供 ChatService / ChatAgent / LlmService 等复用
     *
     * @param {Object} groupChannelConfig - 群渠道配置（来自 ScopeManager.getGroupChannelConfig）
     * @param {string} model - 当前请求的模型名称
     * @param {string} groupId - 群组ID（仅用于日志）
     * @returns {{ channel: Object|null, source: string, model: string }}
     *   channel: 解析后的渠道对象（或 null），source: 渠道来源标识，model: 可能被修改的模型名
     */
    resolveGroupChannel(groupChannelConfig, model, groupId) {
        if (!groupChannelConfig) {
            return { channel: null, source: 'global', model }
        }

        let resolvedModel = model

        /* 多独立渠道优先 */
        const independentChannels = groupChannelConfig.independentChannels || []
        const enabled = independentChannels.filter(ch => ch.enabled !== false && ch.baseUrl && ch.apiKey)

        if (enabled.length > 0) {
            /* models 兼容数组和逗号分隔字符串两种格式 */
            const modelsList = ch => {
                const raw = ch.models
                if (Array.isArray(raw)) return raw.map(m => String(m).trim()).filter(Boolean)
                return (raw || '')
                    .split(',')
                    .map(m => m.trim())
                    .filter(Boolean)
            }

            let matched = enabled
                .filter(ch => {
                    const m = modelsList(ch)
                    return m.length === 0 || m.includes(model) || m.includes('*')
                })
                .sort((a, b) => (a.priority || 100) - (b.priority || 100))

            if (matched.length === 0) {
                matched = enabled.sort((a, b) => (a.priority || 100) - (b.priority || 100))
            }

            const best = matched[0]
            const channel = {
                id: best.id || `group-${groupId}-ch-0`,
                name: best.name || `群${groupId}独立渠道`,
                adapterType: best.adapterType || 'openai',
                baseUrl: best.baseUrl,
                apiKey: best.apiKey,
                enabled: true,
                priority: best.priority || 100,
                models: modelsList(best),
                chatPath: best.chatPath || '',
                modelsPath: best.modelsPath || '',
                responsePath: best.responsePath || best.endpoints?.responses || '',
                apiInterface: best.apiInterface || best.openaiApiInterface || 'chat',
                openaiApiInterface: best.apiInterface || best.openaiApiInterface || 'chat',
                endpoints: best.endpoints || {},
                experimental: best.experimental || {},
                openaiResponses: best.openaiResponses || {},
                customHeaders: best.customHeaders || {},
                headersTemplate: best.headersTemplate || '',
                requestBodyTemplate: best.requestBodyTemplate || '',
                imageConfig: best.imageConfig || {},
                advanced: this.normalizeAdvanced(best.advanced),
                overrides: {
                    ...(best.overrides || {}),
                    modelMapping: normalizeModelMapping(best.overrides?.modelMapping || {}),
                    disableTemperature: best.overrides?.disableTemperature === true,
                    modelTemperatures: normalizeModelTemperatures(best.overrides?.modelTemperatures)
                },
                auth: best.auth || { type: 'bearer' },
                timeout: best.timeout || { connect: 10000, read: 60000, maxTimeout: 0 },
                retry: best.retry || { maxAttempts: 3, delay: 1000, backoff: 'exponential' },
                quota: best.quota || { daily: 0, hourly: 0, perMinute: 0 },
                weight: best.weight || 100,
                systemPromptConfig: normalizeSystemPromptConfig(best.systemPromptConfig, best.overrides)
            }
            logger.info(`[ChannelManager] 群 ${groupId} 使用独立渠道: ${channel.name} (${channel.baseUrl})`)
            return { channel, source: 'group-independent-multi', model: resolvedModel }
        }

        /* 遗留单渠道兼容 */
        if (groupChannelConfig.baseUrl && groupChannelConfig.apiKey) {
            const channel = {
                id: `group-${groupId}-independent`,
                name: `群${groupId}独立渠道`,
                adapterType: groupChannelConfig.adapterType || 'openai',
                baseUrl: groupChannelConfig.baseUrl,
                apiKey: groupChannelConfig.apiKey,
                enabled: true,
                priority: 1000,
                models: groupChannelConfig.modelId ? [groupChannelConfig.modelId] : [],
                chatPath: groupChannelConfig.chatPath || '',
                modelsPath: groupChannelConfig.modelsPath || '',
                responsePath: groupChannelConfig.responsePath || groupChannelConfig.endpoints?.responses || '',
                apiInterface: groupChannelConfig.apiInterface || groupChannelConfig.openaiApiInterface || 'chat',
                openaiApiInterface: groupChannelConfig.apiInterface || groupChannelConfig.openaiApiInterface || 'chat',
                endpoints: groupChannelConfig.endpoints || {},
                experimental: groupChannelConfig.experimental || {},
                openaiResponses: groupChannelConfig.openaiResponses || {},
                customHeaders: groupChannelConfig.customHeaders || {},
                headersTemplate: groupChannelConfig.headersTemplate || '',
                requestBodyTemplate: groupChannelConfig.requestBodyTemplate || '',
                imageConfig: groupChannelConfig.imageConfig || {},
                advanced: this.normalizeAdvanced(groupChannelConfig.advanced),
                overrides: {
                    ...(groupChannelConfig.overrides || {}),
                    modelMapping: normalizeModelMapping(groupChannelConfig.overrides?.modelMapping || {}),
                    disableTemperature: groupChannelConfig.overrides?.disableTemperature === true,
                    modelTemperatures: normalizeModelTemperatures(groupChannelConfig.overrides?.modelTemperatures)
                },
                auth: groupChannelConfig.auth || { type: 'bearer' },
                timeout: groupChannelConfig.timeout || { connect: 10000, read: 60000, maxTimeout: 0 },
                retry: groupChannelConfig.retry || { maxAttempts: 3, delay: 1000, backoff: 'exponential' },
                quota: groupChannelConfig.quota || { daily: 0, hourly: 0, perMinute: 0 },
                weight: groupChannelConfig.weight || 100,
                systemPromptConfig: normalizeSystemPromptConfig(
                    groupChannelConfig.systemPromptConfig,
                    groupChannelConfig.overrides
                )
            }
            if (groupChannelConfig.modelId) {
                resolvedModel = groupChannelConfig.modelId
            }
            logger.info(`[ChannelManager] 群 ${groupId} 使用遗留独立渠道`)
            return { channel, source: 'group-independent', model: resolvedModel }
        }

        /* 检查 forbidGlobal */
        if (groupChannelConfig.forbidGlobal === true) {
            return { channel: null, source: 'forbidden', model: resolvedModel }
        }

        return { channel: null, source: 'global', model: resolvedModel }
    }

    /**
     * 获取实际请求的模型名称
     * @param {string} channelId - 渠道ID
     * @param {string} requestedModel - 请求的模型名称
     * @returns {Object} { actualModel: 实际请求的模型, originalModel: 原始请求模型, mapped: 是否进行了映射 }
     */
    getActualModel(channelId, requestedModel) {
        const channel = this.channels.get(channelId)
        if (!channel) {
            logger.debug(`[ChannelManager] getActualModel: 渠道 ${channelId} 不存在`)
            return { actualModel: requestedModel, originalModel: requestedModel, mapped: false }
        }

        const modelMapping = channel.overrides?.modelMapping || {}
        const mappingKeys = Object.keys(modelMapping)
        if (mappingKeys.length > 0) {
            logger.debug(
                `[ChannelManager] 渠道 ${channel.name} 模型映射配置: ${JSON.stringify(modelMapping)}, 请求模型: ${requestedModel}`
            )
        }

        if (modelMapping[requestedModel]) {
            const actualModel = pickModelMappingTarget(channel, requestedModel, modelMapping[requestedModel])
            if (actualModel) {
                logger.debug(`[ChannelManager] 模型映射: ${requestedModel} -> ${actualModel} (渠道: ${channel.name})`)
                return { actualModel, originalModel: requestedModel, mapped: true }
            }
        }
        for (const [pattern, target] of Object.entries(modelMapping)) {
            if (pattern.includes('*')) {
                const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$', 'i')
                if (regex.test(requestedModel)) {
                    const actualModel = pickModelMappingTarget(channel, pattern, target)
                    if (!actualModel) continue
                    logger.debug(
                        `[ChannelManager] 模型映射(通配符): ${requestedModel} -> ${actualModel} (渠道: ${channel.name})`
                    )
                    return { actualModel, originalModel: requestedModel, mapped: true }
                }
            }
        }

        return { actualModel: requestedModel, originalModel: requestedModel, mapped: false }
    }

    /**
     * 获取渠道的模型映射配置
     * @param {string} channelId - 渠道ID
     * @returns {Object} 模型映射配置
     */
    getModelMapping(channelId) {
        const channel = this.channels.get(channelId)
        return channel?.overrides?.modelMapping || {}
    }

    /**
     * 设置渠道的模型映射配置
     * @param {string} channelId - 渠道ID
     * @param {Object} mapping - 模型映射配置，如 { "glm4": "gemini-1.5-pro" }
     * @returns {boolean} 是否成功
     */
    async setModelMapping(channelId, mapping) {
        const channel = this.channels.get(channelId)
        if (!channel) return false

        if (!channel.overrides) {
            channel.overrides = {}
        }
        channel.overrides.modelMapping = normalizeModelMapping(mapping || {})

        await this.saveToConfig()
        logger.info(`[ChannelManager] 更新渠道 ${channel.name} 的模型映射: ${JSON.stringify(mapping)}`)
        return true
    }

    /**
     * 添加单个模型映射
     * @param {string} channelId - 渠道ID
     * @param {string} fromModel - 源模型名称（框架内使用）
     * @param {string} toModel - 目标模型名称（实际API请求）
     * @returns {boolean} 是否成功
     */
    async addModelMapping(channelId, fromModel, toModel) {
        const channel = this.channels.get(channelId)
        if (!channel) return false

        if (!channel.overrides) {
            channel.overrides = {}
        }
        if (!channel.overrides.modelMapping) {
            channel.overrides.modelMapping = {}
        }

        const key = String(fromModel || '').trim()
        if (!key) return false
        const targets = normalizeModelMappingTarget(toModel)
        if (targets.length === 0) return false
        channel.overrides.modelMapping[key] = targets.length === 1 ? targets[0] : targets
        await this.saveToConfig()
        logger.info(`[ChannelManager] 渠道 ${channel.name} 添加模型映射: ${fromModel} -> ${toModel}`)
        return true
    }

    /**
     * 删除单个模型映射
     * @param {string} channelId - 渠道ID
     * @param {string} fromModel - 源模型名称
     * @returns {boolean} 是否成功
     */
    async removeModelMapping(channelId, fromModel) {
        const channel = this.channels.get(channelId)
        if (!channel?.overrides?.modelMapping) return false

        delete channel.overrides.modelMapping[fromModel]
        await this.saveToConfig()
        logger.info(`[ChannelManager] 渠道 ${channel.name} 删除模型映射: ${fromModel}`)
        return true
    }

    /**
     * Start tracking a request for a channel
     * @param {string} channelId
     */
    startRequest(channelId) {
        const count = this.activeRequests.get(channelId) || 0
        this.activeRequests.set(channelId, count + 1)
    }

    /**
     * End tracking a request for a channel
     * @param {string} channelId
     */
    endRequest(channelId) {
        const count = this.activeRequests.get(channelId) || 0
        if (count > 0) {
            this.activeRequests.set(channelId, count - 1)
        }
    }

    /**
     * Report channel usage
     * @param {string} channelId
     * @param {number} tokens
     */
    async reportUsage(channelId, tokens = 0) {
        const channel = this.channels.get(channelId)
        if (!channel) return

        channel.lastUsed = Date.now()

        // Update usage stats
        const today = new Date().toISOString().split('T')[0]
        if (!channel.usage || channel.usage.date !== today) {
            channel.usage = { date: today, count: 0, tokens: 0 }
        }

        channel.usage.count++
        channel.usage.tokens += tokens

        // Persist changes (mock)
        // await this.saveChannels()
    }

    /**
     * Report channel error
     * @param {string} channelId
     * @param {Object} options - 错误选项
     * @param {number} options.keyIndex - 出错的key索引
     * @param {string} options.errorType - 错误类型: 'auth' | 'quota' | 'timeout' | 'network' | 'empty' | 'unknown'
     * @param {string} options.errorMessage - 错误信息
     * @param {boolean} options.isRetry - 是否为重试请求（重试时不增加错误计数）
     */
    async reportError(channelId, options = {}) {
        const channel = this.channels.get(channelId)
        if (!channel) return

        const {
            keyIndex = -1,
            keyId = null,
            errorType = 'unknown',
            errorMessage = '',
            isRetry = false,
            statusCode = 0,
            retryAfterMs = 0
        } = options

        channel.lastErrorType = errorType
        channel.lastErrorMessage = errorMessage

        // 如果指定了key索引/稳定 id，记录key级别的错误并更新临时熔断状态
        if (keyIndex >= 0 || keyId) {
            this.reportKeyError(channelId, keyIndex, {
                errorType,
                errorMessage,
                statusCode,
                retryAfterMs,
                keyId
            })
        }

        // 重试请求不增加渠道级别的错误计数
        if (!isRetry) {
            channel.lastErrorTime = Date.now()
            channel.errorCount = (channel.errorCount || 0) + 1
        }

        // 与选路口径一致：只有两把及以上 Key 才由 Key 级熔断完全接管；单 Key（含 apiKeys 仅一把）保留渠道级冷却
        const hasMultiKey = Array.isArray(channel.apiKeys) && channel.apiKeys.length > 1
        if (hasMultiKey) {
            /*
             * 多 Key 渠道的可用性由 Key 级熔断状态决定：旧渠道级 error/quota 状态不能永久挡住
             * 仍可恢复的 Key，因此这里不把渠道整体标记为 ERROR/QUOTA_EXCEEDED。
             */
            if (channel.status === ChannelStatus.ERROR || channel.status === ChannelStatus.QUOTA_EXCEEDED) {
                channel.status = ChannelStatus.IDLE
            }
            if (!this.hasUsableKey(channel)) {
                this.maybeNotifyAllKeysUnavailable(channel)
            }
        } else if (errorType === 'auth') {
            // 单 Key 渠道：认证错误，5次后标记为error（冷却到期后仍可按冷却恢复）
            if (channel.errorCount >= 5) {
                channel.status = ChannelStatus.ERROR
                logger.warn(`[ChannelManager] 渠道 ${channel.name} 认证错误次数过多，已标记异常`)
            }
        } else if (errorType === 'quota') {
            // 单 Key 渠道：配额超限
            channel.status = ChannelStatus.QUOTA_EXCEEDED
            logger.warn(`[ChannelManager] 渠道 ${channel.name} 配额超限`)
        } else if (channel.errorCount >= 10) {
            // 单 Key 渠道：非认证错误需要更多次数才标记异常
            channel.status = ChannelStatus.ERROR
            logger.warn(`[ChannelManager] 渠道 ${channel.name} 错误次数过多(${channel.errorCount})，已标记异常`)
        }

        logger.debug(`[ChannelManager] 渠道 ${channel.name} 错误: ${errorType}, 累计${channel.errorCount}次`)
    }

    /**
     * 报告渠道请求成功，重置错误计数
     * @param {string} channelId
     */
    reportSuccess(channelId) {
        const channel = this.channels.get(channelId)
        if (!channel) return

        // 成功时重置错误计数
        if (channel.errorCount > 0) {
            channel.errorCount = 0
            channel.lastErrorTime = null
            channel.lastErrorType = null
            channel.lastErrorMessage = null
            logger.debug(`[ChannelManager] 渠道 ${channel.name} 请求成功，重置错误计数`)
        }

        // 如果之前是 error/quota 状态，恢复为 idle
        if (channel.status === ChannelStatus.ERROR || channel.status === ChannelStatus.QUOTA_EXCEEDED) {
            channel.status = ChannelStatus.IDLE
            logger.info(`[ChannelManager] 渠道 ${channel.name} 恢复正常`)
        }
    }

    /**
     * 重置渠道错误状态
     * @param {string} channelId
     */
    resetChannelError(channelId) {
        const channel = this.channels.get(channelId)
        if (!channel) return

        channel.errorCount = 0
        channel.lastErrorTime = null
        channel.lastErrorType = null
        channel.lastErrorMessage = null
        if (channel.status === ChannelStatus.ERROR || channel.status === ChannelStatus.QUOTA_EXCEEDED) {
            channel.status = ChannelStatus.IDLE
        }
    }

    /**
     * 获取指定模型的所有可用渠道（用于重试）
     * @param {string} model - 模型名称
     * @param {Object} options - 选项
     * @param {string} options.excludeChannelId - 排除的渠道ID
     * @param {boolean} options.includeErrorChannels - 是否包含错误状态的渠道
     * @returns {Array} 可用渠道列表
     */
    getAvailableChannels(model, options = {}) {
        const { excludeChannelId = null, includeErrorChannels = false } = options
        const now = Date.now()
        const cfg = this.getKeyCircuitConfig()

        let candidates = Array.from(this.channels.values()).filter(ch => {
            // 基础过滤
            if (!ch.enabled) return false
            if (excludeChannelId && ch.id === excludeChannelId) return false

            // 模型支持检查
            const hasModel = ch.models?.includes(model) || ch.models?.includes('*')
            if (!hasModel) return false

            const hasMultiKey = Array.isArray(ch.apiKeys) && ch.apiKeys.length > 1
            if (hasMultiKey) {
                // 多 Key 渠道：只要还有可用/可恢复的 Key 就保留，旧渠道级 error/quota 不永久挡住
                if (!this.hasUsableKey(ch, now, cfg)) return false
                return true
            }

            // 单 Key 渠道（apiKeys 列表仅一把或旧版 apiKey）：Key 可用性 + 渠道级冷却（冷却到期后允许恢复）
            if (Array.isArray(ch.apiKeys) && ch.apiKeys.length === 1) {
                if (!this.hasUsableKey(ch, now, cfg)) return false
            } else if (!ch.apiKey) {
                return false
            }
            if (ch.status === ChannelStatus.QUOTA_EXCEEDED) {
                const lastErrorTime = Number(ch.lastErrorTime) || 0
                if (lastErrorTime && now - lastErrorTime < cfg.quotaCooldownMs) return false
            } else if (!includeErrorChannels && this.isChannelErrorCooldownActive(ch, now)) {
                return false
            }

            return true
        })

        return candidates.sort((a, b) => {
            // 优先级排序：priority > 错误次数少 > 最近未使用
            if (a.priority !== b.priority) return a.priority - b.priority
            if ((a.errorCount || 0) !== (b.errorCount || 0)) return (a.errorCount || 0) - (b.errorCount || 0)
            return (a.lastUsed || 0) - (b.lastUsed || 0)
        })
    }

    /**
     * 获取渠道中可用的APIKey数量（启用、凭据可用且未处于未到期冷却）
     * @param {Object} channel
     * @returns {number}
     */
    getAvailableKeysCount(channel) {
        if (!channel || !channel.apiKeys || channel.apiKeys.length === 0) {
            return channel?.apiKey ? 1 : 0
        }
        const cfg = this.getKeyCircuitConfig()
        const now = Date.now()
        return channel.apiKeys.filter(key => this.isKeyEligible(key, now, cfg)).length
    }

    /**
     * 尝试获取下一个可用的Key（同一渠道内切换）
     * @param {string} channelId
     * @param {number} currentKeyIndex - 当前失败的key索引
     * @param {Set<number>} [excludeKeyIndexes] - 本次请求中已尝试过的key索引集合，避免在少数几个key之间来回循环重复计费
     * @returns {{ key: string, keyIndex: number, keyObj: Object, selectionReason?: string } | null}
     */
    getNextAvailableKey(channelId, currentKeyIndex, excludeKeyIndexes = null) {
        const channel = this.channels.get(channelId)
        if (!channel || !channel.apiKeys || channel.apiKeys.length <= 1) {
            return null
        }

        const cfg = this.getKeyCircuitConfig()
        const now = Date.now()
        const activeKeys = []
        channel.apiKeys.forEach((key, index) => {
            if (index === currentKeyIndex) return // 排除当前失败的key
            if (excludeKeyIndexes && excludeKeyIndexes.has(index)) return // 排除本次请求已试过的key
            const availability = this.getKeyAvailability(key, now, cfg)
            if (!availability.available) return
            activeKeys.push({ key, index, availability })
        })

        if (activeKeys.length === 0) return null

        // 优先选择当前连续失败次数最少的key（避免再次选中正在恢复的故障 Key）
        activeKeys.sort((a, b) => {
            const failA = typeof a.key === 'object' ? a.key.consecutiveFailures || 0 : 0
            const failB = typeof b.key === 'object' ? b.key.consecutiveFailures || 0 : 0
            if (failA !== failB) return failA - failB
            const errA = typeof a.key === 'object' ? a.key.errorCount || 0 : 0
            const errB = typeof b.key === 'object' ? b.key.errorCount || 0 : 0
            return errA - errB
        })

        for (const candidate of activeKeys) {
            const permit = this.acquireKeyProbe(candidate.key, cfg, now)
            if (!permit.ok) continue
            const keyValue = typeof candidate.key === 'string' ? candidate.key : candidate.key.key
            const keyName = this.getKeyDisplayName(channel, candidate.key, candidate.index)
            const selectionReason = permit.probe ? 'probe' : 'failover'
            logger.info(
                `[ChannelManager] 渠道 ${channel.name} 切换到备用Key ${keyName} (#${candidate.index + 1})${permit.probe ? '（恢复试用）' : ''}`
            )
            if (selectionReason === 'failover') {
                const primaryEntry = this.getPrimaryKeyEntry(channel)
                this.maybeNotifyKeyFailover(channel, primaryEntry, {
                    key: candidate.key,
                    index: candidate.index
                })
            }
            return {
                key: keyValue,
                keyIndex: candidate.index,
                keyObj: candidate.key,
                keyName,
                keyId: candidate.key && typeof candidate.key === 'object' ? candidate.key.id || null : null,
                probe: permit.probe,
                selectionReason
            }
        }
        return null
    }

    /**
     * Save channels to config
     */
    async saveToConfig() {
        const channelsArray = Array.from(this.channels.values())
            .filter(ch => !ch.id.endsWith('-default')) // Don't save default channels
            .map(ch => ({
                id: ch.id,
                name: ch.name,
                adapterType: ch.adapterType,
                baseUrl: ch.baseUrl, // 保留兼容性
                baseUrls: ch.baseUrls || (ch.baseUrl ? [ch.baseUrl] : []), // 多baseUrl数组
                baseUrlLatencies: ch.baseUrlLatencies || {}, // 延迟测试结果
                selectedBaseUrlIndex: ch.selectedBaseUrlIndex !== undefined ? ch.selectedBaseUrlIndex : 0, // 选中的索引
                apiKey: ch.apiKey,
                models: ch.models,
                priority: ch.priority,
                enabled: ch.enabled,
                advanced: ch.advanced,
                // 持久化稳定 Key id 与运行时熔断状态（剔除临时探测标记）
                apiKeys: (ch.apiKeys || []).map(key => this.serializeKeyForConfig(key)),
                strategy: ch.strategy,
                // 渠道级恢复策略与当前工作 Key（重启后按持久化状态恢复）
                keyRecoveryPolicy: normalizeKeyRecoveryPolicy(ch.keyRecoveryPolicy),
                workingKeyId: ch.workingKeyId || null,
                keyFaultCycleId: ch.keyFaultCycleId || null,
                allKeysUnavailableNotifiedAt: ch.allKeysUnavailableNotifiedAt || null,
                // 自定义请求头
                customHeaders: ch.customHeaders,
                // 请求头/请求体JSON模板
                headersTemplate: ch.headersTemplate,
                requestBodyTemplate: ch.requestBodyTemplate,
                systemPromptConfig: ch.systemPromptConfig,
                apiInterface: ch.apiInterface,
                openaiApiInterface: ch.openaiApiInterface,
                responsePath: ch.responsePath,
                experimental: ch.experimental,
                openaiResponses: ch.openaiResponses,
                // 渠道级官方搜索覆盖（enabled=true 强制官方且失败不降级）
                nativeSearch: ch.nativeSearch,
                overrides: ch.overrides,
                imageConfig: ch.imageConfig,
                // 自定义路径配置
                chatPath: ch.chatPath,
                modelsPath: ch.modelsPath,
                endpoints: ch.endpoints,
                // 认证方式
                auth: ch.auth,
                // 高级配置
                timeout: ch.timeout,
                retry: ch.retry,
                quota: ch.quota,
                weight: ch.weight,
                // 状态
                status: ch.status,
                lastHealthCheck: ch.lastHealthCheck,
                testedAt: ch.testedAt,
                errorCount: ch.errorCount,
                lastErrorTime: ch.lastErrorTime
            }))

        config.set('channels', channelsArray)
    }

    /**
     * 记录渠道使用
     * @param {string} channelId
     * @param {Object} usage { tokens, success, duration, model, keyIndex, switched, previousChannelId }
     */
    recordUsage(channelId, usage = {}) {
        let stats = this.channelStats.get(channelId)
        if (!stats) {
            stats = {
                totalCalls: 0,
                successCalls: 0,
                failedCalls: 0,
                totalTokens: 0,
                totalDuration: 0,
                avgDuration: 0,
                lastUsed: null,
                // 新增统计项
                modelUsage: {}, // 按模型统计
                keyUsage: {}, // 按Key统计
                switchCount: 0, // 切换次数
                errorTypes: {}, // 错误类型统计
                hourlyStats: {}, // 按小时统计
                dailyStats: {} // 按日统计
            }
            this.channelStats.set(channelId, stats)
        }

        const now = Date.now()
        const hour = new Date().getHours()
        const day = new Date().toISOString().split('T')[0]

        stats.totalCalls++
        if (usage.success !== false) {
            stats.successCalls++
        } else {
            stats.failedCalls++
            // 记录错误类型
            if (usage.errorType) {
                stats.errorTypes[usage.errorType] = (stats.errorTypes[usage.errorType] || 0) + 1
            }
        }
        if (usage.tokens) {
            stats.totalTokens += usage.tokens
        }
        if (usage.duration) {
            stats.totalDuration += usage.duration
            stats.avgDuration = Math.round(stats.totalDuration / stats.totalCalls)
        }
        stats.lastUsed = now

        // 按模型统计
        if (usage.model) {
            if (!stats.modelUsage[usage.model]) {
                stats.modelUsage[usage.model] = { calls: 0, tokens: 0, success: 0, failed: 0 }
            }
            stats.modelUsage[usage.model].calls++
            if (usage.tokens) stats.modelUsage[usage.model].tokens += usage.tokens
            if (usage.success !== false) {
                stats.modelUsage[usage.model].success++
            } else {
                stats.modelUsage[usage.model].failed++
            }
        }

        // 按Key统计
        if (usage.keyIndex !== undefined && usage.keyIndex >= 0) {
            const keyId = `key_${usage.keyIndex}`
            if (!stats.keyUsage[keyId]) {
                stats.keyUsage[keyId] = { calls: 0, success: 0, failed: 0, errors: 0 }
            }
            stats.keyUsage[keyId].calls++
            if (usage.success !== false) {
                stats.keyUsage[keyId].success++
            } else {
                stats.keyUsage[keyId].failed++
            }
        }

        // 记录渠道切换
        if (usage.switched) {
            stats.switchCount++
        }

        // 按小时统计（保留最近24小时）
        if (!stats.hourlyStats[hour]) {
            stats.hourlyStats[hour] = { calls: 0, success: 0, tokens: 0 }
        }
        stats.hourlyStats[hour].calls++
        if (usage.success !== false) stats.hourlyStats[hour].success++
        if (usage.tokens) stats.hourlyStats[hour].tokens += usage.tokens

        // 按日统计（保留最近7天）
        if (!stats.dailyStats[day]) {
            stats.dailyStats[day] = { calls: 0, success: 0, tokens: 0 }
            // 清理旧数据（保留7天）
            const days = Object.keys(stats.dailyStats).sort()
            if (days.length > 7) {
                delete stats.dailyStats[days[0]]
            }
        }
        stats.dailyStats[day].calls++
        if (usage.success !== false) stats.dailyStats[day].success++
        if (usage.tokens) stats.dailyStats[day].tokens += usage.tokens
    }

    /**
     * 获取渠道统计
     * @param {string} channelId
     * @returns {Object|null}
     */
    getStats(channelId) {
        if (channelId) {
            const stats = this.channelStats.get(channelId)
            if (!stats) return null

            // 计算成功率
            const successRate = stats.totalCalls > 0 ? Math.round((stats.successCalls / stats.totalCalls) * 100) : 0

            return {
                ...stats,
                successRate,
                avgTokensPerCall: stats.totalCalls > 0 ? Math.round(stats.totalTokens / stats.totalCalls) : 0
            }
        }
        // 返回所有统计（带计算字段）
        const allStats = {}
        for (const [id, stats] of this.channelStats) {
            const successRate = stats.totalCalls > 0 ? Math.round((stats.successCalls / stats.totalCalls) * 100) : 0
            allStats[id] = {
                ...stats,
                successRate,
                avgTokensPerCall: stats.totalCalls > 0 ? Math.round(stats.totalTokens / stats.totalCalls) : 0
            }
        }
        return allStats
    }

    /**
     * 获取渠道负载均衡统计摘要
     * @returns {Object}
     */
    getLoadBalanceSummary() {
        const channels = Array.from(this.channels.values())
        const stats = this.getStats()

        const summary = {
            totalChannels: channels.length,
            enabledChannels: channels.filter(ch => ch.enabled !== false).length,
            healthyChannels: channels.filter(ch => ch.status !== 'error' && ch.status !== 'disabled').length,
            totalCalls: 0,
            totalSuccess: 0,
            totalFailed: 0,
            totalTokens: 0,
            totalSwitches: 0,
            avgSuccessRate: 0,
            channelBreakdown: [],
            topModels: [],
            errorSummary: {}
        }

        // 聚合统计
        for (const ch of channels) {
            const chStats = stats[ch.id] || {}
            summary.totalCalls += chStats.totalCalls || 0
            summary.totalSuccess += chStats.successCalls || 0
            summary.totalFailed += chStats.failedCalls || 0
            summary.totalTokens += chStats.totalTokens || 0
            summary.totalSwitches += chStats.switchCount || 0

            // 错误类型聚合
            if (chStats.errorTypes) {
                for (const [type, count] of Object.entries(chStats.errorTypes)) {
                    summary.errorSummary[type] = (summary.errorSummary[type] || 0) + count
                }
            }

            // 渠道详情
            summary.channelBreakdown.push({
                id: ch.id,
                name: ch.name,
                status: ch.status || 'idle',
                calls: chStats.totalCalls || 0,
                successRate: chStats.successRate || 0,
                tokens: chStats.totalTokens || 0,
                avgDuration: chStats.avgDuration || 0,
                errorCount: ch.errorCount || 0
            })
        }

        // 计算平均成功率
        summary.avgSuccessRate =
            summary.totalCalls > 0 ? Math.round((summary.totalSuccess / summary.totalCalls) * 100) : 0

        // 按调用量排序
        summary.channelBreakdown.sort((a, b) => b.calls - a.calls)

        // 聚合模型使用统计
        const modelStats = new Map()
        for (const chStats of Object.values(stats)) {
            if (chStats.modelUsage) {
                for (const [model, mStats] of Object.entries(chStats.modelUsage)) {
                    if (!modelStats.has(model)) {
                        modelStats.set(model, { calls: 0, tokens: 0 })
                    }
                    const existing = modelStats.get(model)
                    existing.calls += mStats.calls || 0
                    existing.tokens += mStats.tokens || 0
                }
            }
        }
        summary.topModels = Array.from(modelStats.entries())
            .map(([model, s]) => ({ model, ...s }))
            .sort((a, b) => b.calls - a.calls)
            .slice(0, 10)

        return summary
    }

    /**
     * 获取所有渠道及其统计
     */
    getAllWithStats() {
        return Array.from(this.channels.values()).map(ch => ({
            ...ch,
            keyRuntime: this.getChannelKeyStatus(ch),
            stats: this.getStats(ch.id) || {
                totalCalls: 0,
                successCalls: 0,
                failedCalls: 0,
                totalTokens: 0,
                successRate: 0
            }
        }))
    }

    /**
     * 清空统计
     * @param {string} [channelId] - 指定渠道ID，不传则清空所有
     */
    clearStats(channelId) {
        if (channelId) {
            this.channelStats.delete(channelId)
        } else {
            this.channelStats.clear()
        }
    }
}

// Export singleton
export const channelManager = new ChannelManager()
