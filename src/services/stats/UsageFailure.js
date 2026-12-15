import { normalizeProviderRequestId } from '../../core/adapters/providerAttempt.js'

// Usage details are visible to panel administrators, not part of the retry chain or diagnostic logs.
const MAX_DETAIL = 2000
// Bound parsed values, while allowing hundreds of tools with nested JSON schemas.
const MAX_REQUEST_VALUES = 64 * 1024
// Limit native substring searches for each untrusted diagnostic, not just parsed JSON size.
const MAX_ECHO_SEARCH = 192 * 1024 * 1024
const NAMED_FIELDS = new Set([
    'properties',
    'patternProperties',
    '$defs',
    'definitions',
    'dependentSchemas',
    'metadata'
])
export const EMPTY_USAGE_REPLY = '上游未返回正文（空响应）'
const REDACTED = '[已脱敏]'
const OMITTED = '上游错误正文可能包含请求内容，已省略'
const TOKEN = /[\p{L}\p{N}_]+/gu
const SHORT_DISTINCTIVE = /^(?=.{3,7}$)(?=.*[0-9_])[a-z0-9_]+$/
const SHORT_FRAGMENT_TOKEN = /[a-zA-Z0-9]+|\p{Script=Han}+/gu
const HAN = /^\p{Script=Han}+$/u
const PUBLIC_MODEL = /^[a-z0-9][\w.:@+-]{0,127}(?:\/[a-z0-9][\w.:@+-]{0,127})*$/i
const MODEL_CATALOG = /^"[a-z0-9][\w.:/@+-]{0,159}"(?:, "[a-z0-9][\w.:/@+-]{0,159}")*$/i
const PUBLIC_HEADER =
    /^(?:accept(?:-language|-encoding)?|content-(?:type|length)|user-agent|host|connection|transfer-encoding|anthropic-version|x-goog-api-client|x-stainless-.+)$/i

export function usageFailureLabel(value) {
    if (value === 'empty') return '旧记录标记为空响应；未保存上游错误详情'
    if (value === 'empty_response') return EMPTY_USAGE_REPLY
    if (value === 'no-usable-response') return '模型未返回可用回复'
    return value
}

function credentialValues(wireHeaders, { channel, client, options }) {
    const headers = [
        channel?.customHeaders,
        channel?.headersTemplate,
        client?.options?.customHeaders,
        client?.options?.headersTemplate,
        options?.customHeaders,
        options?.headersTemplate,
        options?.headers
    ]
    const keys = Array.isArray(channel?.apiKeys) ? channel.apiKeys : []
    const values = [
        channel?.apiKey,
        client?.apiKey,
        client?.options?.apiKey,
        options?.apiKey,
        ...keys.map(entry => entry?.key ?? entry)
    ]
    const addHeader = (name, value, onWire) => {
        if (typeof value !== 'string' || !value) return
        // Resolved private headers may use arbitrary provider-defined names.
        if (onWire || value.length >= 12 || /auth|key|token|secret|cookie/i.test(name)) values.push(value)
        if (/auth/i.test(name)) values.push(value.replace(/^(?:Bearer|Basic)\s+/i, ''))
        if (/^cookie2?$/i.test(name)) {
            for (const pair of value.split(';')) {
                const separator = pair.indexOf('=')
                if (separator < 0) continue
                const cookie = pair.slice(separator + 1).trim()
                values.push(cookie, cookie.replace(/^"(.*)"$/, '$1'))
            }
        }
    }
    let headerBudget = 16 * 1024
    for (const [name, value] of wireHeaders) {
        headerBudget -= name.length + value.length + 1
        if (headerBudget < 0) return null
        if (!PUBLIC_HEADER.test(name)) addHeader(name, value, true)
    }
    for (let set of headers) {
        if (typeof set === 'string') {
            try {
                set = JSON.parse(set)
            } catch {
                continue
            }
        }
        for (const [name, value] of Object.entries(set || {})) addHeader(name, value, false)
    }
    return [...new Set(values.filter(value => typeof value === 'string' && value))].sort((a, b) => b.length - a.length)
}

function normalizeEcho(value) {
    if (value.includes('%')) {
        try {
            value = decodeURIComponent(value)
        } catch {
            /* not a URI */
        }
    }
    return value
        .replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/\\[nrt]/g, ' ')
        .replace(/\\(["/])/g, '$1')
        .normalize('NFKC')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase()
}

function redact(value, credentials) {
    for (const credential of credentials) {
        for (const literal of new Set([
            credential,
            JSON.stringify(credential).slice(1, -1),
            encodeURIComponent(credential)
        ])) {
            value = value.replaceAll(literal, REDACTED)
        }
    }
    return value
        .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, `Bearer ${REDACTED}`)
        .replace(/\bsk-[A-Za-z0-9_-]{12,}\b/gi, REDACTED)
}

export function inspectUsageRequest(snapshot, context = {}) {
    try {
        if (!snapshot?.request) return null
        const { body, headers } = snapshot.request
        const payload = JSON.parse(body)
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
        const credentials = credentialValues(headers instanceof Headers ? headers : new Headers(headers), context)
        if (!credentials) return null
        // A model chosen by the route is public in usage. A template override need not be.
        const publicModel =
            typeof payload.model === 'string' && payload.model === context.options?.model ? payload.model : null
        const inputs = new Set(credentials)
        const pending = [payload]
        // Iterate JSON values rather than recursing over arbitrary nesting. The transport caps body size.
        for (let i = 0; i < pending.length; i++) {
            if (pending.length > MAX_REQUEST_VALUES) return null
            const value = pending[i]
            if (typeof value === 'string') inputs.add(value)
            else if (typeof value === 'number' && Number.isFinite(value)) inputs.add(String(value))
            else if (Array.isArray(value)) for (const item of value) pending.push(item)
            else if (value && typeof value === 'object') {
                for (const [key, item] of Object.entries(value)) {
                    if (i === 0 && key === 'model' && publicModel) continue
                    // These maps expose user-defined names as keys, not just string values.
                    if (NAMED_FIELDS.has(key) && item && typeof item === 'object' && !Array.isArray(item)) {
                        for (const name of Object.keys(item)) inputs.add(name)
                    }
                    pending.push(item)
                }
            }
        }
        const values = new Set([...inputs].map(normalizeEcho))
        const exactValues = [...values].filter(
            value =>
                (value.length < 8 && (value.length >= 5 || SHORT_DISTINCTIVE.test(value))) ||
                (value.length >= 8 && !/[\p{L}\p{N}]/u.test(value))
        )
        // Keep binary/image data in a one-byte string; CJK needles cannot occur in it.
        const ascii = []
        const unicode = []
        for (const value of values) (/[^\x00-\x7f]/.test(value) ? unicode : ascii).push(value)
        const asciiCorpus = ascii.join('\0')
        const unicodeCorpus = unicode.join('\0')
        const echoes = text => {
            const sample = normalizeEcho(text)
            const tokens = new Set(sample.match(TOKEN) || [])
            if ([...tokens].some(token => token.length >= 3 && values.has(token))) return true
            if (exactValues.some(value => sample.includes(value))) return true
            const needles = new Set([...tokens].filter(token => SHORT_DISTINCTIVE.test(token)))
            for (const token of sample.match(SHORT_FRAGMENT_TOKEN) || []) {
                if (
                    token.length < 8 &&
                    (token.length >= 4 || (token.length >= 3 && (HAN.test(token) || /^\d+$/.test(token))))
                ) {
                    needles.add(token)
                }
            }
            for (let i = 0; i + 8 <= sample.length; i++) {
                const chunk = sample.slice(i, i + 8)
                if (/[\p{L}\p{N}]/u.test(chunk)) needles.add(chunk)
            }
            const asciiNeedles = [...needles].filter(needle => !/[^\x00-\x7f]/.test(needle))
            if (needles.size * unicodeCorpus.length + asciiNeedles.length * asciiCorpus.length > MAX_ECHO_SEARCH)
                return true
            const matches = (keywords, corpus) =>
                keywords.length > 0 &&
                corpus.length > 0 &&
                new RegExp(keywords.map(keyword => keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')).test(
                    corpus
                )
            // Escaped literal alternatives let the regex engine search once, not once per needle.
            if (matches([...needles], unicodeCorpus) || matches(asciiNeedles, asciiCorpus)) return true
            return false
        }
        return {
            message: (text, status) => {
                // Reject malformed text instead of deleting controls and joining credential fragments.
                if (/[\u0000-\u001f\u007f]/.test(text) || redact(text, credentials) !== text) return OMITTED
                const normalizedText = normalizeEcho(text)
                if (credentials.some(value => normalizedText.includes(normalizeEcho(value) || value))) return OMITTED
                const routeMatches = model =>
                    model &&
                    PUBLIC_MODEL.test(model) &&
                    publicModel &&
                    (model === publicModel || model === publicModel.slice(publicModel.lastIndexOf('/') + 1))

                // Free-form text cannot be verified by substring matching. Retain only complete
                // routing diagnostics, bound to the requested public model, never appended prose.
                if (status === 503) {
                    const noAccount = /^模型 (\S+) 无可用账号（全部冷却或额度耗尽），请检查账号状态$/.exec(text)
                    if (routeMatches(noAccount?.[1])) return text
                    const noChannel = /^分组 ([\w.-]{1,80}) 下模型 (\S+) 无可用渠道（distributor）$/.exec(text)
                    if (routeMatches(noChannel?.[2]) && !echoes(noChannel[1])) return text
                }
                if (status === 404) {
                    const catalog = /^分组内没有账号支持模型 "([^"\s]+)"（当前可用：(.+)）$/.exec(text)
                    if (
                        routeMatches(catalog?.[1]) &&
                        MODEL_CATALOG.test(catalog[2]) &&
                        catalog[2].split(', ').every(label => PUBLIC_MODEL.test(label.slice(1, -1))) &&
                        !echoes(catalog[2])
                    )
                        return text
                }
                return text ? OMITTED : ''
            },
            requestId(id) {
                try {
                    return normalizeProviderRequestId(id) && redact(id, credentials) === id && !echoes(id) ? id : null
                } catch {
                    return null
                }
            }
        }
    } catch {
        return null
    }
}

export function formatUsageProviderError(error, { snapshot, inspection, ...context } = {}) {
    try {
        const body = error?.error?.error || error?.error || error?.response?.data?.error
        const rawStatus = error?.status ?? error?.response?.status ?? body?.status ?? snapshot?.status
        const code = typeof rawStatus === 'string' && /^[45]\d\d$/.test(rawStatus) ? Number(rawStatus) : rawStatus
        const status = Number.isInteger(code) && code >= 400 && code <= 599 ? code : null
        let message = (typeof body?.message === 'string' ? body.message : typeof body === 'string' ? body : '').trim()
        const statusOnly = status ? `HTTP ${status}（上游未提供错误正文）` : null
        if (!message && !status) return null
        const guard = inspection === undefined ? inspectUsageRequest(snapshot, context) : inspection
        if (!guard) return status && message ? `HTTP ${status}（未保留上游错误正文）` : statusOnly || OMITTED

        const bodyId = message.length <= 8192 && message.match(/\(request id:\s*([^()\r\n]{1,300})\)\s*$/i)
        if (bodyId) message = message.slice(0, bodyId.index).trimEnd()
        const rawBodyId = bodyId?.[1]?.trim()
        const safeMessage = message.length <= 8192 ? guard.message(message, status) : OMITTED
        // Do not derive an ID from arbitrary upstream prose; a recognized routing diagnostic can
        // carry an ID in its standard suffix. Otherwise trust only checked transport headers.
        const bodyRequestId = safeMessage && safeMessage !== OMITTED ? guard.requestId(rawBodyId) : null
        const headerRequestId = [
            ...new Set([
                snapshot?.requestId,
                ...['x-request-id', 'request-id', 'x-goog-request-id', 'new-api-request-id', 'x-oneapi-request-id'].map(
                    header => error?.headers?.get?.(header)
                )
            ])
        ].find(id => id && guard.requestId(id))
        message = safeMessage
        let detail = message
        if (status && !new RegExp(`^(?:HTTP )?${status}(?:\\s|:|$)`, 'i').test(message)) {
            detail = message ? `${status} ${message}` : statusOnly
        }
        // Keep distinct safe IDs even if the provider message must be clipped.
        const tail = [...new Set([bodyRequestId, headerRequestId].filter(Boolean))]
            .map(id => ` (request id: ${id})`)
            .join('')
        const max = MAX_DETAIL - tail.length
        return (detail.length > max ? detail.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '') + '…' : detail) + tail
    } catch {
        // A diagnostic must never change request settlement or retry behavior.
        return OMITTED
    }
}
