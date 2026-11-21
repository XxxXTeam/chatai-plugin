const SECOND = 1000
const MINUTE = 60 * SECOND
const HOUR = 60 * MINUTE
const MAX_MESSAGES = 1000

function numberOr(value, fallback, max = Infinity) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= max ? value : fallback
}

function includes(list, id) {
    return Array.isArray(list) && list.some(item => String(item) === id)
}

function permits(list, id) {
    return !Array.isArray(list) || list.length === 0 || includes(list, id)
}

function containsHour(hour, start, end) {
    return start < end ? hour >= start && hour < end : start > end && (hour >= start || hour < end)
}

function dayKey(time) {
    return new Date(time).toDateString()
}

/** Resolve group overrides in the units exposed by the group admin API. */
export function getProactiveGroupOptions(config, settings = {}) {
    return {
        enabled: settings.proactiveChatEnabled === true,
        probability: numberOr(settings.proactiveChatProbability, numberOr(config.baseProbability, 0.05, 1), 1),
        cooldown: numberOr(settings.proactiveChatCooldown, numberOr(config.cooldownMinutes, 30) * 60),
        maxDaily: Math.floor(numberOr(settings.proactiveChatMaxDaily, numberOr(config.maxDailyMessages, 20))),
        minMessages: Math.max(
            1,
            Math.ceil(numberOr(settings.proactiveChatMinMessages, numberOr(config.minMessagesBeforeTrigger, 10)))
        ),
        timeRange: {
            start: Math.floor(numberOr(settings.proactiveChatTimeStart, 8, 23)),
            end: Math.floor(numberOr(settings.proactiveChatTimeEnd, 23, 23))
        }
    }
}

function groupAllowed(id, config, trigger, settings) {
    return (
        config.enabled === true &&
        !includes(config.blacklistGroups, id) &&
        permits(config.enabledGroups, id) &&
        !includes(trigger.blacklistGroups, id) &&
        permits(trigger.whitelistGroups, id) &&
        settings?.proactiveChatEnabled === true &&
        settings.enabled !== false &&
        settings.chatEnabled !== false
    )
}

function userAllowed(id, trigger, settings) {
    return (
        !!id &&
        !includes(trigger.blacklistUsers, id) &&
        permits(trigger.whitelistUsers, id) &&
        (settings.listMode !== 'blacklist' || !includes(settings.blacklist, id)) &&
        (settings.listMode !== 'whitelist' || includes(settings.whitelist, id))
    )
}

function activityWindow(config) {
    return (
        Math.min(numberOr(config.deadMinutesWithoutMessage, 120), numberOr(config.inactiveMinutesLimit, 180)) * MINUTE
    )
}

/** Single in-process poller. Only observed group events supply a send target. */
export class ProactiveChatService {
    constructor({ getConfig, getTrigger, getSettings, generate, send, onError, now = Date.now, random = Math.random }) {
        Object.assign(this, { getConfig, getTrigger, getSettings, generate, send, onError, now, random })
        this.groups = new Map()
        this.timer = null
        this.running = false
    }

    async observe({ groupId, bot, botId, userId, messageId, timestamp, text }) {
        if (
            !groupId ||
            !bot ||
            !botId ||
            !userId ||
            userId === botId ||
            !messageId ||
            !text ||
            this.getConfig().enabled !== true
        )
            return
        const settings = await this.getSettings(groupId)
        const config = this.getConfig()
        const trigger = this.getTrigger()
        if (!groupAllowed(groupId, config, trigger, settings) || !userAllowed(userId, trigger, settings)) return
        const now = this.now()
        if (!Number.isFinite(timestamp) || timestamp < now - activityWindow(config)) return
        let group = this.groups.get(groupId)
        if (!group) {
            group = { bot, botId, rows: new Map(), sequence: 0, usedThrough: 0, lastSentAt: null, sent: [] }
            this.groups.set(groupId, group)
        }
        // Do not mix content or routes between bot accounts observing the same group ID.
        if (group.botId !== botId) {
            if ([...group.rows.values()].some(row => row.time >= now - activityWindow(config))) return
            group.rows.clear()
        }
        if (group.rows.has(messageId)) return
        group.bot = bot
        group.botId = botId
        group.rows.set(messageId, {
            userId,
            text: text.slice(0, 1000),
            time: Math.min(timestamp, now),
            sequence: ++group.sequence
        })
        if (group.rows.size > MAX_MESSAGES) group.rows.delete(group.rows.keys().next().value)
        this.schedule()
    }

    schedule() {
        const config = this.getConfig()
        if (
            this.timer ||
            this.running ||
            config.enabled !== true ||
            ![...this.groups.values()].some(group => group.rows.size)
        )
            return
        const interval = Math.max(1000, Math.min(2 ** 31 - 1, numberOr(config.pollInterval, 5) * MINUTE))
        this.timer = setTimeout(async () => {
            this.timer = null
            try {
                await this.poll()
            } catch (err) {
                this.onError?.(err)
            } finally {
                this.schedule()
            }
        }, interval)
        this.timer.unref?.()
    }

    async evaluate(groupId, group) {
        const settings = await this.getSettings(groupId)
        const config = this.getConfig()
        const trigger = this.getTrigger()
        const now = this.now()
        if (!groupAllowed(groupId, config, trigger, settings)) {
            group.rows.clear()
            return null
        }
        const options = getProactiveGroupOptions(config, settings)
        const hour = new Date(now).getHours()
        const quietStart = Math.floor(numberOr(config.quietHoursStart, 0, 23))
        const quietEnd = Math.floor(numberOr(config.quietHoursEnd, 6, 23))
        if (config.allowQuietHoursOverride !== true && containsHour(hour, quietStart, quietEnd)) return null
        const { start, end } = options.timeRange
        if (start !== end && !containsHour(hour, start, end)) return null
        if (group.lastSentAt !== null && now - group.lastSentAt < options.cooldown * SECOND) return null
        const today = dayKey(now)
        group.sent = group.sent.filter(time => dayKey(time) === today || now - time < HOUR)
        if (
            group.sent.filter(time => dayKey(time) === today).length >= options.maxDaily ||
            group.sent.filter(time => now - time < HOUR).length >= Math.floor(numberOr(config.maxHourlyMessages, 5))
        )
            return null
        const rows = [...group.rows.values()].filter(
            row => row.time >= now - activityWindow(config) && userAllowed(row.userId, trigger, settings)
        )
        const pending = rows.filter(row => row.sequence > group.usedThrough)
        if (pending.length < options.minMessages) return null
        const count = Math.floor(numberOr(config.contextMessageCount, 20, MAX_MESSAGES))
        const context = config.useGroupContext === false || count === 0 ? [] : rows.slice(-count)
        const probability = Math.min(options.probability, numberOr(config.maxProbability, 0.5, 1))
        return { config, settings, rows, context, pending, probability, minMessages: options.minMessages }
    }

    async poll() {
        const config = this.getConfig()
        if (this.running) return
        if (config.enabled !== true) {
            for (const group of this.groups.values()) group.rows.clear()
            return
        }
        this.running = true
        try {
            let attempts = 0
            const limit = Math.floor(numberOr(config.maxConcurrentTriggers, 3))
            for (const [groupId, group] of [...this.groups]) {
                const oldest = this.now() - activityWindow(config)
                for (const [id, row] of group.rows) {
                    if (row.time < oldest) group.rows.delete(id)
                }
                if (group.rows.size === 0) {
                    group.bot = null
                    group.botId = ''
                    if (group.lastSentAt === null) this.groups.delete(groupId)
                }
                if (!group.rows.size || attempts >= limit || this.getConfig().enabled !== true) continue
                try {
                    const plan = await this.evaluate(groupId, group)
                    if (!plan || this.random() >= plan.probability) continue
                    attempts++
                    const bot = group.bot
                    const authorize = async () => {
                        const current = await this.evaluate(groupId, group)
                        if (
                            !(current?.probability > 0) ||
                            bot !== group.bot ||
                            plan.context.length > current.context.length
                        )
                            return false
                        const allowedRows = new Set(current.rows)
                        return (
                            plan.pending.filter(row => allowedRows.has(row)).length >= current.minMessages &&
                            plan.context.every(row => allowedRows.has(row))
                        )
                    }
                    let text
                    let authorized
                    try {
                        text = await this.generate({
                            groupId,
                            config: plan.config,
                            settings: plan.settings,
                            messages: plan.context,
                            authorize
                        })
                        authorized = typeof text === 'string' && !!text.trim() && (await authorize())
                    } finally {
                        group.usedThrough = plan.pending.at(-1).sequence
                    }
                    if (!authorized) continue
                    const result = await this.send({ bot, groupId, text: text.trim() })
                    if (result?.success === true) {
                        group.lastSentAt = this.now()
                        group.sent.push(group.lastSentAt)
                    }
                } catch (err) {
                    this.onError?.(err)
                }
            }
        } finally {
            this.running = false
        }
    }
}
