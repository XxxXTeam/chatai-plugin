// Fit inside UsageStats.truncateResponse's 2,000-character limit, including JSON escapes.
const MAX_ERROR_DETAIL_BYTES = 2000

function errorDetail(error) {
    const suffix = '…'
    let remaining = MAX_ERROR_DETAIL_BYTES - Buffer.byteLength(JSON.stringify({ error: suffix }))
    let end = 0
    for (const char of error) {
        remaining -= Buffer.byteLength(JSON.stringify(char)) - 2 // Exclude the framing quotes.
        if (remaining < 0) return { error: error.slice(0, end) + suffix }
        end += char.length
    }
    return { error }
}

function credentialLiterals(channel) {
    const keys = Array.isArray(channel.apiKeys) ? channel.apiKeys : []
    const values = [channel.apiKey, ...keys.map(entry => entry?.key ?? entry)]
    let headersTemplate = channel.headersTemplate
    if (typeof headersTemplate === 'string') {
        try {
            headersTemplate = JSON.parse(headersTemplate)
        } catch {
            headersTemplate = null
        }
    }
    for (const headers of [channel.customHeaders, headersTemplate]) {
        for (const [name, value] of Object.entries(headers || {})) {
            if (typeof value !== 'string' || !/auth|key|token|secret|cookie/i.test(name)) continue
            values.push(value, value.replace(/^(?:Bearer|Basic)\s+/i, ''))
            if (/^cookie2?$/i.test(name)) {
                for (const pair of value.split(';')) {
                    const separator = pair.indexOf('=')
                    if (separator < 0) continue
                    const cookieValue = pair.slice(separator + 1).trim()
                    values.push(cookieValue, cookieValue.replace(/^"(.*)"$/, '$1'))
                }
            }
        }
    }
    return [...new Set(values.filter(value => typeof value === 'string' && value))].sort((a, b) => b.length - a.length)
}

// One usage write per model that reached an adapter send, independent of HTTP/SSE delivery.
export function createModelTestUsage(
    statsService,
    { channelId, channelName, model, source = 'test', saved = true, stream = false, isClosed = () => false }
) {
    let sent = false
    let pendingWrite
    let keyInfo
    let lastReportedModel
    let lastUsage
    let credentials = []

    async function write({ success, delegated, responseText, error, duration }) {
        try {
            const response = delegated?.response
            const safeError =
                typeof error === 'string'
                    ? credentials.reduce((text, credential) => text.replaceAll(credential, '[redacted]'), error)
                    : undefined
            await statsService.recordApiCall({
                channelId,
                channelName,
                model,
                reportedModel: (success ? response?.model : lastReportedModel) || null,
                apiUsage: success ? response?.usage : lastUsage,
                retryCount: delegated?.totalRetryCount,
                ...keyInfo,
                duration,
                success,
                stream: Boolean(stream),
                source,
                responseText,
                error: safeError,
                ...(!success && safeError ? { response: errorDetail(safeError) } : {})
            })
        } catch {
            // A failed or partially completed write must not change the test result or be retried.
        }
    }

    return {
        dispatch(delegateRequest, options) {
            const channel = options.initialChannel
            if (options?.requestOptions?.stream !== undefined) {
                stream = Boolean(options.requestOptions.stream)
            }
            credentials = credentialLiterals(channel)
            const modelTestObserver = {
                shouldCancelBeforeSend: () => !sent && isClosed(),
                onSend({ keyIndex, keyName, strategy } = {}) {
                    sent = true
                    keyInfo = undefined
                    if (!saved || !Number.isInteger(keyIndex) || keyIndex < 0) return
                    keyInfo = {
                        keyIndex,
                        keyName:
                            typeof keyName === 'string' && keyName && !credentials.some(key => keyName.includes(key))
                                ? keyName
                                : `Key#${keyIndex + 1}`,
                        strategy:
                            typeof strategy === 'string' && !credentials.some(key => strategy.includes(key))
                                ? strategy
                                : ''
                    }
                },
                onResponse(reportedModel, usage) {
                    if (reportedModel) lastReportedModel = reportedModel
                    // Empty/identity-only usage on a later attempt must not erase real token data.
                    if (
                        usage &&
                        Object.entries(usage).some(
                            ([key, value]) => value != null && key !== 'model' && key !== 'responseModel'
                        )
                    ) {
                        lastUsage = usage
                    }
                }
            }
            return delegateRequest({ ...options, modelTestObserver })
        },
        record(outcome) {
            // Lock in the first model outcome before health/config updates or sending the response.
            if (sent) return (pendingWrite ??= Promise.resolve().then(() => write(outcome)))
        }
    }
}
