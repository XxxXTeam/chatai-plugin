const REASONS = new Set([
    'empty',
    'empty_response',
    'auth',
    'quota',
    'timeout',
    'network',
    'server',
    'client',
    'unknown',
    'model-mismatch',
    'no-channel',
    'no-usable-key',
    'content-filter',
    'aborted',
    'failover',
    'probe',
    'auto-failback',
    'manual-switch'
])

const REASON_LABELS = {
    timeout: '超时',
    failover: '故障切换',
    probe: '恢复试用',
    'auto-failback': '自动回切',
    'manual-switch': '手动切回',
    'no-usable-key': '无可用 Key'
}

const reasonLabel = value => REASON_LABELS[value] || (REASONS.has(value) ? value : 'unknown')
const label = (value, fallback) =>
    typeof value === 'string' && value ? value.replace(/[\r\n\u2028\u2029]/g, ' ') : fallback
const count = value => (Number.isSafeInteger(value) && value >= 0 ? value : '?')
const keyLabel = value => (value === 0 ? '默认 Key' : `#${count(value)}`)

/** Record routing decisions, not a count of outbound provider calls. Only project known event fields. */
export function formatUsageSwitchChain(events) {
    if (!Array.isArray(events)) return null
    const chain = []
    for (const event of events) {
        const channel = label(event?.channel, '无渠道')
        const model = label(event?.model, '未知模型')
        switch (event?.type) {
            case 'init':
                chain.push(`初始: ${channel}${event.model ? ` @ ${model}` : ''}`)
                break
            case 'retry':
                chain.push(`重试: ${channel} #${count(event.attempt)} (${reasonLabel(event.reason)})`)
                break
            case 'key':
                chain.push(
                    event.fromKey === event.toKey
                        ? `原 Key 重试: ${channel} ${keyLabel(event.toKey)} (${reasonLabel(event.reason)})`
                        : `Key切换: ${channel} ${keyLabel(event.fromKey)}->${keyLabel(event.toKey)} (${reasonLabel(event.reason)})`
                )
                break
            case 'key-failover':
                chain.push(
                    `故障切换: ${channel} ${keyLabel(event.fromKey)}->${keyLabel(event.toKey)} (${reasonLabel(event.reason || 'failover')})`
                )
                break
            case 'key-probe':
                chain.push(`恢复试用: ${channel} ${keyLabel(event.key)} (${reasonLabel(event.reason || 'probe')})`)
                break
            case 'key-failback':
                chain.push(
                    `自动回切: ${channel} ${keyLabel(event.key)} (${reasonLabel(event.reason || 'auto-failback')})`
                )
                break
            case 'key-manual-switch':
                chain.push(
                    `手动切回: ${channel} ${keyLabel(event.key)} (${reasonLabel(event.reason || 'manual-switch')})`
                )
                break
            case 'channel':
                chain.push(
                    `渠道切换: ${label(event.from, '无渠道')}->${label(event.to, '无渠道')} (${reasonLabel(event.reason)})`
                )
                break
            case 'fallback':
                chain.push(`备选模型: ${model} @ ${channel} (${event.channel ? '路由选择' : '无可用渠道'})`)
                break
            case 'exhausted':
                chain.push(`渠道耗尽: ${model} (${count(event.channelsTried)}/${count(event.totalChannels)})`)
                break
            case 'model-timeout':
                chain.push(`模型阶段超时: ${model}`)
                break
            case 'success':
                chain.push(`成功: ${channel} @ ${model}`)
                break
            case 'failure':
                chain.push(
                    `失败: ${channel} @ ${model} (${event.reason === 'no-usable-response' ? '无可用回复' : reasonLabel(event.reason)})`
                )
                break
            case 'unmanaged':
                chain.push(event.channel ? `复用初始客户端: ${channel} @ ${model}` : `无渠道直发: ${model}`)
                break
        }
    }
    return chain.length > 1 ? chain : null
}
