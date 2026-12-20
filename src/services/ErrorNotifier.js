/**
 * @fileoverview 错误通知服务
 * API 调用报错时将错误信息转发到配置的群聊、用户或主人，而非直接回复触发者
 */

import config from '../../config/config.js'
import { chatLogger } from '../core/utils/logger.js'
import { StandardBotApi } from '../core/platform/index.js'

const logger = chatLogger

/**
 * 从错误消息中提取错误类型标识，用于冷却去重
 * @param {string} msg - 错误消息
 * @returns {string} 错误类型 key
 */
function classifyError(msg) {
    if (msg.includes('429') || msg.includes('Too Many Requests') || msg.includes('quota')) return 'rate_limit'
    if (msg.includes('401') || msg.includes('Unauthorized') || msg.includes('API key')) return 'auth'
    if (msg.includes('404') || msg.includes('not found') || msg.includes('does not exist')) return 'model_not_found'
    if (msg.includes('insufficient') || msg.includes('balance') || msg.includes('billing')) return 'billing'
    if (msg.includes('timeout') || msg.includes('ETIMEDOUT') || msg.includes('ECONNRESET')) return 'timeout'
    if (msg.includes('ENOTFOUND') || msg.includes('network') || msg.includes('fetch')) return 'network'
    if (msg.includes('content') && (msg.includes('filter') || msg.includes('block') || msg.includes('safety')))
        return 'content_filter'
    return 'unknown'
}

/** 安全原因分类中文标签（只接受白名单值，不输出原始错误文本） */
const KEY_FAILURE_LABELS = {
    timeout: '请求超时',
    network: '连接/网络故障',
    server: '上游服务异常(5xx)',
    quota: '限流/额度不足(429)',
    'quota-exhausted': '额度耗尽',
    credential: '凭据无效（需人工处理）',
    empty: '上游返回空响应'
}

/** 恢复策略中文标签 */
const KEY_RECOVERY_POLICY_LABELS = {
    'auto-failback': '自动回切',
    'keep-backup': '保持备用（需手动切回）'
}

/**
 * 清洗展示用名称：去除换行并限制长度，避免通知被注入额外行。
 * @param {any} value
 * @param {string} fallback
 * @returns {string}
 */
function safeLabelText(value, fallback) {
    const text = typeof value === 'string' || typeof value === 'number' ? String(value) : ''
    const cleaned = text.replace(/[\r\n\u2028\u2029]+/g, ' ').trim()
    if (!cleaned) return fallback
    return cleaned.length > 80 ? `${cleaned.slice(0, 80)}...` : cleaned
}

/**
 * 格式化通知时间。
 * @param {number|string|Date|null|undefined} value
 * @returns {string}
 */
function formatNotifyTime(value) {
    if (value === null || value === undefined || value === '') return '未知'
    const date = value instanceof Date ? value : new Date(value)
    if (Number.isNaN(date.getTime())) return '未知'
    return date.toLocaleString('zh-CN', { hour12: false })
}

class ErrorNotifier {
    constructor() {
        /** @type {Map<string, number>} 错误类型 -> 上次通知时间戳 */
        this.cooldownMap = new Map()
    }

    /**
     * 获取多 Key 故障转移主人通知配置
     * @returns {object} keyFailoverNotify 配置
     */
    getKeyFailoverConfig() {
        return config.get('keyFailoverNotify') || {}
    }

    /**
     * 判断多 Key 故障转移主人通知是否启用（默认开启；至少配置了一位主人/管理员才发送）
     * @returns {boolean}
     */
    isKeyFailoverEnabled() {
        const cfg = this.getKeyFailoverConfig()
        if (cfg.enabled === false) return false
        return this._getMasterQQList().length > 0
    }

    /**
     * 只向主人/管理员私聊发送通知；投递失败仅记录安全日志，不影响选路。
     * @param {string} message - 已脱敏的通知正文
     * @param {string} [tag='KeyFailover'] - 日志标签
     * @returns {Promise<boolean>} 是否至少成功送达一位主人
     */
    async _sendToMasters(message, tag = 'KeyFailover') {
        const masters = this._getMasterQQList()
        if (masters.length === 0) return false
        const api = new StandardBotApi({ event: null, bot: globalThis.Bot })
        let sent = false
        for (const masterId of masters) {
            try {
                await api.sendPrivate(masterId, message)
                sent = true
            } catch (err) {
                logger.debug(`[ErrorNotifier] ${tag} 通知主人 ${masterId} 失败: ${err?.message || 'unknown'}`)
            }
        }
        if (!sent) logger.warn(`[ErrorNotifier] ${tag} 通知未送达任何主人（不影响业务选路）`)
        return sent
    }

    /**
     * 原主 Key 达到故障阈值退出正常候选且实际改用备用 Key 时通知主人。
     * 不包含 Key 值/凭据片段/原始请求响应/聊天正文。
     * @param {Object} payload
     * @returns {Promise<boolean>}
     */
    async notifyKeyFailover(payload = {}) {
        if (!this.isKeyFailoverEnabled()) return false
        try {
            const channelName = safeLabelText(payload.channelName || payload.channelId, '未知渠道')
            const primaryName = safeLabelText(payload.primaryKeyName, '原主 Key')
            const backupName = safeLabelText(payload.backupKeyName, '备用 Key')
            const primaryIndex = Number(payload.primaryKeyIndex) > 0 ? Number(payload.primaryKeyIndex) : null
            const backupIndex = Number(payload.backupKeyIndex) > 0 ? Number(payload.backupKeyIndex) : null
            const consecutiveFailures = Math.max(0, Number(payload.consecutiveFailures) || 0)
            const totalErrors = Math.max(0, Number(payload.errorCount) || 0)
            const failureLabel = KEY_FAILURE_LABELS[payload.failureType] || '临时故障'
            const policyLabel =
                KEY_RECOVERY_POLICY_LABELS[payload.policy] || KEY_RECOVERY_POLICY_LABELS['auto-failback']
            const lines = ['🔁 多 Key 故障转移通知']
            lines.push(`渠道: ${channelName}`)
            lines.push(`原主 Key: ${primaryName}${primaryIndex ? ` (#${primaryIndex})` : ''}`)
            lines.push(`备用 Key: ${backupName}${backupIndex ? ` (#${backupIndex})` : ''}`)
            lines.push(`错误次数: 连续 ${consecutiveFailures} 次（累计 ${totalErrors} 次）`)
            lines.push(`原因: ${failureLabel}`)
            lines.push(`切换时间: ${formatNotifyTime(payload.switchedAt)}`)
            lines.push(`回切策略: ${policyLabel}`)
            if (payload.credentialInvalid) {
                lines.push('恢复方式: 凭据待人工处理，请更新该 Key 凭据后重试')
            } else if (payload.nextRecoveryAt) {
                lines.push(`下次允许恢复: ${formatNotifyTime(payload.nextRecoveryAt)}`)
            } else {
                lines.push('恢复方式: 冷却结束后将按恢复策略受控试用')
            }
            lines.push('说明: 已改用备用 Key 处理后续请求，原主 Key 是否恢复以真实请求结果为准。')
            return await this._sendToMasters(lines.join('\n'), 'KeyFailover')
        } catch (err) {
            logger.warn(`[ErrorNotifier] 构建多 Key 故障转移通知失败: ${err?.message || 'unknown'}`)
            return false
        }
    }

    /**
     * 渠道所有 Key 均不可用时通知主人（提示已尝试进一步回退）。
     * @param {Object} payload
     * @returns {Promise<boolean>}
     */
    async notifyAllKeysUnavailable(payload = {}) {
        if (!this.isKeyFailoverEnabled()) return false
        try {
            const channelName = safeLabelText(payload.channelName || payload.channelId, '未知渠道')
            const keyCount = Math.max(0, Number(payload.keyCount) || 0)
            const policyValue =
                typeof payload.policy === 'string' ? payload.policy : payload.policy?.value || 'auto-failback'
            const policyLabel = KEY_RECOVERY_POLICY_LABELS[policyValue] || KEY_RECOVERY_POLICY_LABELS['auto-failback']
            const lines = ['⚠️ 渠道无可用 Key 通知']
            lines.push(`渠道: ${channelName}`)
            lines.push(`Key 数量: ${keyCount}`)
            lines.push(`回切策略: ${policyLabel}`)
            lines.push('状态: 所有 Key 均处于冷却/凭据待处理/手动禁用状态，无可用 Key')
            lines.push('处理: 已尝试进一步回退（同模型其他渠道或备用模型）；若均不可用将返回暂时不可用。')
            if (payload.nextRecoveryAt) {
                lines.push(`下次允许恢复: ${formatNotifyTime(payload.nextRecoveryAt)}`)
            } else {
                lines.push('后续操作: 请检查 Key 状态或手动重置/切回')
            }
            lines.push(`时间: ${formatNotifyTime(payload.notifiedAt || Date.now())}`)
            return await this._sendToMasters(lines.join('\n'), 'AllKeysUnavailable')
        } catch (err) {
            logger.warn(`[ErrorNotifier] 构建无可用 Key 通知失败: ${err?.message || 'unknown'}`)
            return false
        }
    }

    /**
     * 获取错误通知配置
     * @returns {object} errorNotify 配置
     */
    getConfig() {
        return config.get('errorNotify') || {}
    }

    /**
     * 判断错误通知功能是否启用
     * @returns {boolean}
     */
    isEnabled() {
        const cfg = this.getConfig()
        return cfg.enabled === true
    }

    /**
     * 检查冷却是否已过
     * @param {string} errorType - 错误类型 key
     * @param {number} cooldownSeconds - 冷却秒数
     * @returns {boolean} true 表示可以发送（冷却已过）
     */
    _checkCooldown(errorType, cooldownSeconds) {
        if (cooldownSeconds <= 0) return true
        const lastTime = this.cooldownMap.get(errorType) || 0
        const now = Date.now()
        if (now - lastTime < cooldownSeconds * 1000) return false
        this.cooldownMap.set(errorType, now)
        return true
    }

    /**
     * 获取主人目标列表；保留协议端原始标识，QQBot OpenID 不得转成数字。
     * @returns {(string|number)[]}
     */
    _getMasterQQList() {
        const result = []
        const seen = new Set()
        const append = value => {
            if (value === null || value === undefined || value === '') return
            const key = String(value)
            if (seen.has(key)) return
            seen.add(key)
            result.push(value)
        }
        const pluginMasters = config.get('admin.masterQQ') || []
        for (const id of Array.isArray(pluginMasters) ? pluginMasters : []) append(id)

        try {
            const bot = globalThis.Bot
            const botMasters = bot?.config?.masterQQ || bot?.config?.master || []
            for (const id of Array.isArray(botMasters) ? botMasters : []) append(id)
        } catch {}

        return result
    }

    /**
     * 构建通知消息
     * @param {Error|string} error - 错误对象
     * @param {object} context - 上下文信息
     * @param {boolean} [allowDetail=true] - 仅私聊目标可接收原始详情
     * @returns {string}
     */
    _buildMessage(error, context = {}, allowDetail = true) {
        const cfg = this.getConfig()
        const msg = error?.message || String(error)
        const errorType = classifyError(msg)
        const now = new Date().toLocaleString('zh-CN', { hour12: false })

        const lines = [`⚠️ API 错误通知`]
        lines.push(`时间: ${now}`)
        lines.push(`类型: ${errorType}`)

        if (context.userId) lines.push(`用户: ${context.userId}`)
        if (context.groupId) lines.push(`群聊: ${context.groupId}`)
        if (context.model) lines.push(`模型: ${context.model}`)

        if (allowDetail && cfg.includeDetail !== false) {
            const detail = msg.length > 200 ? msg.slice(0, 200) + '...' : msg
            lines.push(`详情: ${detail}`)
        }

        return lines.join('\n')
    }

    /**
     * 发送错误通知到配置的目标
     * @param {Error|string} error - 错误对象
     * @param {object} context - 上下文 { e, userId, groupId, model }
     * @returns {Promise<boolean>} 是否已处理（true = 调用方应静默）
     */
    async notify(error, context = {}) {
        if (!this.isEnabled()) return false

        const cfg = this.getConfig()
        const msg = error?.message || String(error)
        const errorType = classifyError(msg)

        const cooldown = Number(cfg.cooldown) || 60
        if (!this._checkCooldown(errorType, cooldown)) {
            logger.debug(`[ErrorNotifier] 错误类型 ${errorType} 在冷却中，跳过通知`)
            return true
        }

        const message = this._buildMessage(error, context)
        const e = context.e || null
        const api = new StandardBotApi({ event: e, bot: e?.bot || globalThis.Bot })
        const targets = cfg.targets || []
        let sent = false

        if (targets.length === 0) {
            logger.warn('[ErrorNotifier] 错误通知已启用但未配置任何目标（targets），错误详情将只记录在日志中')
        }

        for (const target of targets) {
            try {
                if (target.type === 'group' && target.id) {
                    await api.sendGroup(target.id, this._buildMessage(error, context, false))
                    sent = true
                    logger.debug(`[ErrorNotifier] 已通知群 ${target.id}`)
                } else if (target.type === 'user' && target.id) {
                    await api.sendPrivate(target.id, message)
                    sent = true
                    logger.debug(`[ErrorNotifier] 已通知用户 ${target.id}`)
                } else if (target.type === 'master') {
                    const masters = this._getMasterQQList()
                    for (const masterId of masters) {
                        try {
                            await api.sendPrivate(masterId, message)
                            sent = true
                        } catch (err) {
                            logger.debug(`[ErrorNotifier] 通知主人 ${masterId} 失败: ${err.message}`)
                        }
                    }
                    if (masters.length > 0) {
                        logger.debug(`[ErrorNotifier] 已通知 ${masters.length} 位主人`)
                    }
                }
            } catch (err) {
                logger.warn(`[ErrorNotifier] 发送通知失败 (${target.type}:${target.id}): ${err.message}`)
            }
        }

        if (!sent) {
            logger.warn(`[ErrorNotifier] 错误类型 ${errorType} 的通知未送达任何目标（按配置静默，不回触发者）`)
        }
        return true
    }
}

export const errorNotifier = new ErrorNotifier()
export default ErrorNotifier
