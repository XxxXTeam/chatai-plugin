// Internal options; Symbols are not serialized into request payloads.
export const ENFORCE_MEMORY_OUTPUT_LIMIT = Symbol('enforceMemoryOutputLimit')
export const USAGE_REQUEST_SNAPSHOT = Symbol('usageRequestSnapshot')

// Reuse the serialized string without copying it. Large tool catalogs can exceed 256 KiB.
// Skip very large bodies and never consume streams solely to keep an error detail.
const MAX_USAGE_BODY = 2 * 1024 * 1024

export function observeProviderFetch(fetchFn, attempt, describe = describeJsonRequest, snapshot) {
    if (!attempt && !snapshot) return fetchFn
    return async (url, init) => {
        const request = url instanceof Request ? url : undefined
        const headers = init?.headers ?? request?.headers
        if (attempt) {
            const transportSignal = init?.signal ?? request?.signal
            attempt.signal?.throwIfAborted()
            transportSignal?.throwIfAborted()
            attempt.start(describe(url, init), headers, init?.body, () => transportSignal?.aborted === true)
        }
        // Continuations reuse the hook; a failed fetch must not inherit the previous response's ID.
        if (snapshot) {
            const body = init?.body
            snapshot.headers = headers
            snapshot.request = typeof body === 'string' && body.length <= MAX_USAGE_BODY ? { body, headers } : null
            snapshot.status = snapshot.requestId = null
        }
        const response = await fetchFn(url, init)
        const requestId =
            response.headers.get('x-request-id') ||
            response.headers.get('request-id') ||
            response.headers.get('x-goog-request-id')
        if (snapshot) {
            snapshot.status = response.status
            snapshot.requestId = normalizeProviderRequestId(
                requestId || response.headers.get('new-api-request-id') || response.headers.get('x-oneapi-request-id')
            )
        }
        attempt?.metadata({ status: response.status, requestId })
        return response
    }
}

export function normalizeProviderRequestId(value) {
    return typeof value === 'string' && /^[a-z\d][\w.-]{5,199}$/i.test(value) ? value : null
}

const AUTH_HEADER = /(?:^|[-_])(?:authorization|auth|token|key|credential)(?:[-_]|$)/i
const MODEL_LABEL = /^[a-z0-9][\w.:/@+-]{0,159}$/i
const REQUEST_ID = /^[a-z0-9][\w.:/+=-]{0,199}$/i
const canonical = text =>
    text
        .normalize('NFKC')
        .toLowerCase()
        .replace(/[^\p{L}\p{N}]/gu, '')

function textSources(value) {
    if (typeof value === 'string') return [value]
    if (Array.isArray(value)) return value.flatMap(textSources)
    if (!value || typeof value !== 'object') return []
    return textSources(value.text ?? value.content ?? value.parts)
}

function requestText(body) {
    if (typeof body !== 'string') return []
    try {
        const { messages, input, contents, system, systemInstruction, instructions } = JSON.parse(body)
        return textSources([messages, input, contents, system, systemInstruction, instructions])
    } catch {
        return []
    }
}

function headerCredential(value) {
    return value.replace(/^(?:Bearer|Token)\s+/i, '')
}

export function inspectProviderRequest(headers, body, channel, localText) {
    const routeKeys = (channel?.apiKeys || []).map(entry => (typeof entry === 'string' ? entry : entry?.key))
    const secrets = [channel?.apiKey, ...routeKeys]
    const outgoingHeaders = new Headers(headers)
    const cookie = outgoingHeaders.get('cookie')
    if (cookie) {
        secrets.push(cookie)
        for (const pair of cookie.split(';')) {
            const separator = pair.indexOf('=')
            if (separator > 0) secrets.push(pair.slice(separator + 1).trim())
        }
    }
    const transmitted = new Set()
    for (const [name, value] of outgoingHeaders) {
        if (!value || !AUTH_HEADER.test(name)) continue
        const credential = headerCredential(value)
        secrets.push(value, credential, value.replace(/^\w+\s+/, ''))
        if (name !== 'proxy-authorization' && name !== 'idempotency-key') transmitted.add(credential)
    }
    const [credential] = transmitted
    const matches = routeKeys.flatMap((key, index) => (key && key === credential ? [index] : []))
    // Cookies may authenticate a gateway, but cannot establish which route Key it used.
    // Multiple other credentials or duplicate pool entries also leave attribution ambiguous.
    const keyIndex =
        cookie || transmitted.size !== 1 || matches.length > 1
            ? null
            : matches.length === 1
              ? matches[0]
              : credential === channel?.apiKey
                ? -1
                : null
    const secretValues = secrets
        .filter(value => typeof value === 'string' && value)
        .map(canonical)
        .filter(Boolean)
    const sentText = [...requestText(body), ...textSources(localText)]

    return (metadata, reply) => {
        const text = [...sentText, ...textSources(reply)].filter(Boolean)
        const textValues = text.flatMap(value => [
            canonical(value),
            ...Array.from(value.matchAll(/[\p{L}\p{N}_.:/+=@-]{8,}/gu), match => canonical(match[0]))
        ])
        const safeLabel = (value, shape) => {
            if (typeof value !== 'string' || !shape.test(value) || value.includes('://')) return null
            const folded = canonical(value)
            if (!folded || textValues.includes(folded)) return null
            if (secretValues.some(secret => folded === secret || (secret.length >= 6 && folded.includes(secret)))) {
                return null
            }
            if (
                textValues.some(
                    part => part.length >= 8 && (folded.includes(part) || (folded.length >= 8 && part.includes(folded)))
                )
            ) {
                return null
            }
            return value
        }
        return {
            keyIndex,
            effectiveModel: safeLabel(metadata.effectiveModel, MODEL_LABEL),
            reportedModel: safeLabel(metadata.reportedModel, MODEL_LABEL),
            requestId: safeLabel(metadata.requestId, REQUEST_ID) || safeLabel(metadata.responseId, REQUEST_ID),
            usage: projectProviderUsage(metadata.usage)
        }
    }
}

const USAGE_COUNTS = [
    'prompt_tokens',
    'promptTokens',
    'input_tokens',
    'completion_tokens',
    'completionTokens',
    'output_tokens',
    'total_tokens',
    'totalTokens',
    'cache_read_input_tokens',
    'cacheReadTokens',
    'cachedTokens',
    'cached_tokens',
    'cachedContentTokenCount',
    'cache_creation_input_tokens',
    'cache_creation_tokens',
    'cacheCreationTokens',
    'cacheWriteTokens',
    'cacheReadCount',
    'cacheWriteCount',
    'reasoning_tokens',
    'reasoningTokens'
]

function pickCounts(source, keys) {
    if (!source || typeof source !== 'object' || Array.isArray(source)) return {}
    return Object.fromEntries(
        keys.flatMap(key => {
            const value = source[key]
            return Number.isSafeInteger(value) && value >= 0 ? [[key, value]] : []
        })
    )
}

// Project only recognized counters before any adapter normalization can coerce invalid values.
export function projectProviderUsage(usage) {
    const result = pickCounts(usage, USAGE_COUNTS)
    for (const field of ['prompt_tokens_details', 'input_tokens_details']) {
        const details = usage?.[field]
        result[field] = pickCounts(details, ['cached_tokens', 'cache_creation_tokens'])
        result[field].cache_write_tokens_details = pickCounts(details?.cache_write_tokens_details, [
            'ttl_30m_tokens',
            'ttl_12h_tokens'
        ])
    }
    for (const field of ['completion_tokens_details', 'output_tokens_details']) {
        result[field] = pickCounts(usage?.[field], ['reasoning_tokens'])
    }
    return result
}

function describeJsonRequest(_url, init) {
    try {
        const { model, stream } = JSON.parse(init.body)
        return { effectiveModel: typeof model === 'string' ? model : undefined, stream: stream === true }
    } catch {
        return {}
    }
}

export function providerRequestOptions(options, channelTimeout) {
    const timeout = options.providerTimeoutMs
    return {
        signal: options.signal,
        ...(options.providerAttempt || timeout > 0 ? { maxRetries: 0 } : {}),
        ...(timeout > 0 ? { timeout: channelTimeout > 0 ? Math.min(timeout, channelTimeout) : timeout } : {})
    }
}
