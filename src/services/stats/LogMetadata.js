import { createHash } from 'node:crypto'

const EVENTS = Object.freeze({
    error: 'LOG_ERROR',
    warn: 'LOG_WARNING',
    info: 'LOG_INFO',
    debug: 'LOG_DEBUG',
    api: 'API_EVENT',
    tool: 'TOOL_CALL',
    channel: 'CHANNEL_EVENT',
    dispatch: 'DISPATCH_EVENT',
    conversation: 'CONVERSATION_EVENT',
    'bym-cache': 'BYM_CACHE_TRACE'
})
const ERROR_CODES = new Set([
    'ETIMEDOUT',
    'ECONNRESET',
    'ECONNREFUSED',
    'ENOTFOUND',
    'EAI_AGAIN',
    'ABORT_ERR',
    'ENOENT',
    'EACCES',
    'EPERM',
    'ENOSPC',
    'ELOOP',
    'invalid_api_key',
    'rate_limit_exceeded',
    'insufficient_quota',
    'context_length_exceeded',
    'invalid_request_error',
    'model_not_found'
])
const ERROR_TYPES = new Set([
    'invalid_request_error',
    'authentication_error',
    'permission_error',
    'rate_limit_error',
    'server_error',
    'api_error'
])
const CATEGORIES = new Set(['auth', 'quota', 'timeout', 'network', 'server', 'client', 'unknown'])
const NUMBER_FIELDS = [
    'duration',
    'inputTokens',
    'outputTokens',
    'toolCalls',
    'keyIndex',
    'messagesCount',
    'toolsCount',
    'temperature',
    'maxTokens'
]
const IDENTIFIER_FIELDS = [
    'adapter',
    'model',
    'tool',
    'userId',
    'groupId',
    'conversationId',
    'channelId',
    'previousChannel'
]
const HASH_FIELDS = ['conversationHash', 'systemHash', 'instructionsHash', 'promptCacheKeyHash', 'inputHash']
const TRACE_COUNTS = [
    'inputCount',
    'messageCount',
    'systemMessages',
    'developerMessages',
    'toolCount',
    'backgroundMessages',
    'backgroundChars'
]

/**
 * 仅读取数据属性，日志投影不执行 getter 或 toJSON。
 * @param {*} value
 * @param {string} key
 * @returns {*}
 */
function field(value, key) {
    if (!value || typeof value !== 'object') return undefined
    try {
        return Object.getOwnPropertyDescriptor(value, key)?.value
    } catch {
        return undefined
    }
}

/**
 * 错误仅保留固定分类、已知错误码和有效 HTTP 状态码。
 * @param {*} error
 * @returns {Object}
 */
export function projectLogError(error) {
    const nested = field(error, 'error')
    const rawStatus = field(error, 'status') ?? field(field(error, 'response'), 'status') ?? field(nested, 'status')
    const status =
        typeof rawStatus === 'number'
            ? rawStatus
            : typeof rawStatus === 'string' && /^\d{3}$/.test(rawStatus)
              ? Number(rawStatus)
              : undefined
    const code = field(error, 'code') ?? field(nested, 'code') ?? field(field(error, 'cause'), 'code')
    const type = field(error, 'type') ?? field(nested, 'type')
    const result = { category: 'unknown' }
    if (Number.isInteger(status) && status >= 100 && status <= 599) result.status = status
    if (ERROR_CODES.has(code)) result.code = code
    if (ERROR_TYPES.has(type)) result.type = type
    const message = typeof error === 'string' ? error : field(error, 'message')
    const hint = [result.code, result.type, typeof message === 'string' ? message.slice(0, 2048) : '']
        .join(' ')
        .toLowerCase()
    if (status === 401 || status === 403) result.category = 'auth'
    else if (status === 429) result.category = 'quota'
    else if (status === 408 || status === 504 || /timeout|etimedout|timed out|abort_err/.test(hint))
        result.category = 'timeout'
    else if (status >= 500 && status <= 599) result.category = 'server'
    else if (/invalid_api_key|authentication_error|permission_error/.test(hint)) result.category = 'auth'
    else if (/rate_limit|insufficient_quota/.test(hint)) result.category = 'quota'
    else if (/econnreset|econnrefused|enotfound|eai_again|network|connection error/.test(hint))
        result.category = 'network'
    else if (
        (status >= 400 && status <= 499) ||
        result.type === 'invalid_request_error' ||
        ['context_length_exceeded', 'invalid_request_error', 'model_not_found'].includes(result.code)
    )
        result.category = 'client'
    else if (CATEGORIES.has(field(error, 'category'))) result.category = field(error, 'category')
    return result
}

/**
 * 仅记录类型及长度/数量，不保留键名、嵌套值或正文，也不序列化原始对象。
 * @param {*} value
 * @returns {Object}
 */
export function describeLogValue(value) {
    if (value === null) return { type: 'null' }
    if (Array.isArray(value)) return { type: 'array', count: value.length }
    if (typeof value === 'string') return { type: 'string', length: value.length }
    if (typeof value === 'object') {
        try {
            return { type: 'object', count: Object.keys(value).length }
        } catch {
            return { type: 'object' }
        }
    }
    return { type: typeof value }
}

/**
 * 日志类型使用固定集合，不允许调用方提供任意文件名前缀。
 * @param {*} type
 * @returns {string}
 */
export function normalizeLogType(type) {
    return typeof type === 'string' && Object.hasOwn(EVENTS, type) ? type : 'debug'
}

/**
 * 仅识别本服务的已知类型、有效日期及时间戳轮转文件。
 * @param {string} name
 * @returns {boolean}
 */
export function isManagedLogFile(name) {
    const match = name.match(
        /^(?:error|warn|info|debug|api|tool|channel|dispatch|conversation|bym-cache)-(\d{4}-\d{2}-\d{2})(?:-\d+(?:-\d+)?)?\.log$/
    )
    return (
        !!match &&
        Number.isFinite(Date.parse(match[1] + 'T00:00:00.000Z')) &&
        new Date(match[1] + 'T00:00:00.000Z').toISOString().slice(0, 10) === match[1]
    )
}

/**
 * 仅投影数值统计及标识摘要，不复制任意字符串。
 * @param {*} source
 * @returns {Object}
 */
function metadata(source) {
    const result = {}
    for (const key of NUMBER_FIELDS) {
        const value = field(source, key)
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) result[key] = value
    }
    for (const key of ['success', 'stream']) {
        const value = field(source, key)
        if (typeof value === 'boolean') result[key] = value
    }
    for (const key of IDENTIFIER_FIELDS) {
        const value = field(source, key)
        const hashKey = key + 'Hash'
        const hash = field(source, hashKey)
        if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) {
            result[hashKey] = createHash('sha256').update(String(value)).digest('hex')
        } else if (typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)) result[hashKey] = hash
    }
    return result
}

/**
 * 文件和控制台统一采用固定事件及有界结构化元数据，不携带请求或响应正文。
 * @param {*} type
 * @param {*} message
 * @param {*} data
 * @param {string} timestamp
 * @returns {Object}
 */
export function projectLogEntry(type, message, data, timestamp = new Date().toISOString()) {
    type = normalizeLogType(type)
    const result = metadata(data)
    const error = field(data, 'error')
    if (error !== undefined && error !== null) result.error = projectLogError(error)
    const context = field(data, 'context')
    if (context && typeof context === 'object') {
        result.context = metadata(context)
        const request = field(context, 'request')
        if (request && typeof request === 'object') result.context.request = metadata(request)
        const mediaType = field(context, 'mediaType')
        if (['image', 'video', 'audio', 'file', 'url', 'media'].includes(mediaType))
            result.context.mediaType = mediaType
    }
    if (type === 'tool') {
        result.args = describeLogValue(field(data, 'args'))
        result.result = describeLogValue(field(data, 'result'))
    }
    if (type === 'channel') {
        const action = field(data, 'action')
        if (['select', 'switch', 'error', 'success'].includes(action)) result.action = action
    }
    if (type === 'dispatch') {
        const phase = field(data, 'phase')
        if (['dispatch', 'parse', 'execute'].includes(phase)) result.phase = phase
        for (const key of ['tasks', 'toolGroups']) {
            const value = field(data, key)
            if (Array.isArray(value)) result[key + 'Count'] = value.length
            else if (typeof value === 'number' && Number.isFinite(value) && value >= 0) result[key + 'Count'] = value
        }
    }
    if (type === 'bym-cache') {
        const traceTimestamp = field(data, 'timestamp')
        if (
            typeof traceTimestamp === 'string' &&
            /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(traceTimestamp) &&
            Number.isFinite(Date.parse(traceTimestamp))
        )
            result.timestamp = traceTimestamp
        for (const key of HASH_FIELDS) {
            const value = field(data, key)
            if (typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)) result[key] = value
        }
        for (const key of TRACE_COUNTS) {
            const value = field(data, key)
            if (Number.isSafeInteger(value) && value >= 0) result[key] = value
        }
    }
    const event = ['API_REQUEST_FAILED', 'MEDIA_PROCESSING_FAILED'].includes(message) ? message : EVENTS[type]
    return { timestamp, type, message: event, data: result }
}
