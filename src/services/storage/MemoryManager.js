/**
 * @fileoverview 记忆管理模块
 * @module services/storage/MemoryManager
 * @description 管理AI的长期记忆，支持自动提取、存储和检索用户信息
 */

import { chatLogger } from '../../core/utils/logger.js'
const logger = chatLogger
import config from '../../../config/config.js'
import { databaseService } from './DatabaseService.js'
import { LlmService } from '../llm/LlmService.js'
import { delegateRequest } from '../llm/LlmDelegator.js'
import { statsService } from '../stats/StatsService.js'
import { resolveClientTemperature } from '../llm/TemperatureResolver.js'
import { formatUserMemoryBlock } from '../memory/MemoryService.js'
import { memoryLlmScheduler } from '../memory/MemoryLlmScheduler.js'

/** 时间戳 Map 的条目上限 */
const TIME_MAP_MAX_SIZE = 5000
/** 时间戳 Map 的条目最大存活时长(ms) */
const TIME_MAP_MAX_AGE = 7 * 24 * 60 * 60 * 1000
/** 轮询游标在 kv_store 中的键前缀，进程重启后据此恢复上次处理时间 */
const POLL_KV_PREFIX = 'memory:poll:last:'

/**
 * 构建群聊记忆提取提示词。
 *
 * 定时增量分析（analyzeGroupContext）与按时间范围手动总结（summarizeGroupMemoryByTimeRange）
 * 原本各写一份几乎相同的提示词，仅条数上限不同，措辞漂移会让两条路径产出不同风格的记忆。
 *
 * 输出格式与 analyzeGroupContext / summarizeGroupMemoryByTimeRange 中的
 * `/【用户[:：](.+?)】(.+)/`、`/【话题】(.+)/`、`/【关系】(.+)/` 三个正则严格耦合，禁止改动括号与标签文字。
 *
 * @param {Object} options - 构建选项
 * @param {string} options.dialogText - 群聊记录文本，每行形如 `[昵称]: 内容`
 * @param {string} options.existingMemoryText - 现有记忆文本，无则传空串
 * @param {number} options.maxItems - 输出条数上限
 * @param {string} [options.scopeHint] - 记录范围描述，如“过去30分钟内的120条消息”
 * @param {string} [options.analysisTypes] - 分析维度描述，缺省为“用户特征、话题、关系”
 * @returns {string} 完整提示词
 */
function buildGroupMemoryPrompt(options = {}) {
    const {
        dialogText,
        existingMemoryText,
        maxItems,
        scopeHint = '以下群聊记录',
        analysisTypes = '用户特征、话题、关系'
    } = options

    return `你是群聊记忆管理专家。分析${scopeHint}，提取值得长期保留的信息。

【重要规则】
- 每条消息格式为 [昵称]: 内容，方括号里的昵称就是该用户的群名片
- 只记录用户自己说出口的具体信息，不要从语气、话题或他人发言推测
- 按昵称区分用户，不要把不同人的信息混到一起
- 忽略无实质内容的日常对话（如“哈哈”“好的”“在吗”）

【分析维度】${analysisTypes}

【现有记忆】
${existingMemoryText || '暂无'}

【群聊记录】
${dialogText}

【总结要求】
1. 把现有记忆与新记录合并成一份完整记忆，删除重复、过时或已被推翻的条目
2. 用户信息必须写明是谁，例如“小明喜欢打游戏”，不能写“有人喜欢打游戏”
3. 话题必须是具体主题，例如“讨论原神3.0版本”，不能写“聊游戏”
4. 关系必须写明双方，例如“小明和小红是好友”
5. 不要输出分析过程、小标题或编号，只输出结果行

【输出格式】
每行一条，必须严格使用下面三种前缀之一，前缀外不加任何字符：
【用户:昵称】该用户的具体信息
【话题】具体话题内容
【关系】A和B：关系描述

最多${maxItems}条。没有任何值得记录的信息时，只输出一个字：无`
}

/**
 * @class MemoryManager
 * @classdesc 记忆管理器 - 使用数据库存储和管理AI的长期记忆
 *
 * @description
 * @example
 * // 获取用户记忆
 * const memories = await memoryManager.getMemories(userId)
 *
 * // 添加记忆
 * await memoryManager.addMemory(userId, '喜欢编程', 'preference')
 *
 * // 搜索记忆
 * const results = await memoryManager.searchMemories('编程', { userId })
 */
export class MemoryManager {
    constructor() {
        this.initialized = false
        this.pollInterval = null
        /** @type {boolean} 轮询重入守卫：上一轮未结束时跳过本轮 */
        this._pollRunning = false
        this.lastPollTime = new Map() // userId -> timestamp
        this.lastSummarizeTime = new Map() // groupId/userId -> timestamp 记录上次总结时间
    }

    /**
     * 获取单目标的查询游标。
     *
     * 先取内存 Map 快路径，落在本轮进程内即改用内存值；重启后内存记录丢失，
     * 再用 kv_store 持久化游标兜底。碰撞窗口方案（写入 `处理前时间点`）保证重启后
     * 同一批对话会被重新处理一遍，且所有关于 minPollInterval 的最新信息仍由
     * pollAndSummarize 限于 KV 值所在轮次之内。
     *
     * @param {string} pollKey - 目标标识（私聊为用户，群聊为 `group:<gid>:user:<uid>`）
     * @returns {{memoryTs: number, kvTs: number, effectiveTs: number}} 游标三元组
     */
    _resolvePollCursor(pollKey) {
        const memoryTs = this.lastPollTime.get(pollKey) || 0
        let kvTs = 0
        try {
            const raw = databaseService.getKV(`${POLL_KV_PREFIX}${pollKey}`)
            if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) kvTs = raw
        } catch (err) {
            logger.debug('[MemoryManager] 读取轮询 KV 游标失败，回退内存值:', err.message)
        }
        return { memoryTs, kvTs, effectiveTs: Math.max(memoryTs, kvTs) }
    }

    /**
     * 限制时间戳 Map 的规模：先清理过期条目，仍超限则淘汰最旧的
     * 这两个 Map 按 userId / groupId 累积且原先永不删除
     * @param {Map<string, number>} map - 键到时间戳的映射
     * @returns {void}
     */
    _capTimeMap(map) {
        if (!map || map.size <= TIME_MAP_MAX_SIZE) return

        const now = Date.now()
        for (const [key, ts] of map) {
            if (now - ts > TIME_MAP_MAX_AGE) map.delete(key)
        }

        if (map.size <= TIME_MAP_MAX_SIZE) return
        const sorted = [...map.entries()].sort((a, b) => a[1] - b[1])
        for (const [key] of sorted.slice(0, map.size - TIME_MAP_MAX_SIZE)) {
            map.delete(key)
        }
    }

    /**
     * Initialize memory manager
     */
    async init() {
        if (this.initialized) return
        databaseService.init()
        this.initialized = true

        // 启动周期性轮询
        this.startPolling()
        logger.debug('[MemoryManager] Initialized')
    }

    /**
     * 启动周期性轮询
     */
    startPolling() {
        if (!config.get('memory.enabled')) return

        // 定时器间隔不小于 minPollInterval：config.yaml 可能残留较旧的 pollInterval（如 5 分钟），
        // 逐目标频率由 minPollInterval 把守，定时器没必要更密集，只会空转并放大触发频率。
        const configuredIntervalMinutes = config.get('memory.pollInterval') || 5
        const minPollIntervalMinutes = config.get('memory.minPollInterval') || 180
        const intervalMinutes = Math.max(configuredIntervalMinutes, minPollIntervalMinutes)
        const intervalMs = intervalMinutes * 60 * 1000

        // 清除旧的定时器
        if (this.pollInterval) {
            clearInterval(this.pollInterval)
        }

        // 启动新的定时器
        this.pollInterval = setInterval(() => {
            this.pollAndSummarize().catch(e => logger.warn('[MemoryManager] 轮询分析失败:', e.message))
        }, intervalMs)

        logger.debug(`[MemoryManager] 启动周期轮询: ${intervalMinutes}分钟`)

        // 启动群聊上下文采集
        this.startGroupContextCollection()
    }

    /**
     * 启动群聊上下文采集
     */
    startGroupContextCollection() {
        const groupConfig = config.get('memory.groupContext') || {}
        if (!groupConfig.enabled) return

        const intervalMinutes = groupConfig.collectInterval || 10
        const intervalMs = intervalMinutes * 60 * 1000

        // 清除旧的定时器
        if (this.groupContextInterval) {
            clearInterval(this.groupContextInterval)
        }

        // 启动新的定时器
        this.groupContextInterval = setInterval(() => {
            this.collectAndAnalyzeGroupContext().catch(e =>
                logger.warn('[MemoryManager] 群聊上下文分析失败:', e.message)
            )
        }, intervalMs)

        logger.debug(`[MemoryManager] 启动群聊上下文采集: ${intervalMinutes}分钟`)
    }

    /**
     * 采集并分析群聊上下文
     */
    async collectAndAnalyzeGroupContext() {
        const groupConfig = config.get('memory.groupContext') || {}
        if (!groupConfig.enabled) return

        try {
            // 获取所有活跃群聊
            const groupMessages = this.groupMessageBuffer || new Map()

            for (const [groupId, messages] of groupMessages) {
                const threshold = groupConfig.analyzeThreshold || 20
                if (messages.length < threshold) continue

                // 分析群聊上下文
                await this.analyzeGroupContext(groupId, messages)

                // 清空已分析的消息
                groupMessages.delete(groupId)
            }
        } catch (error) {
            logger.warn('[MemoryManager] 群聊上下文分析失败:', error.message)
        }
    }

    /**
     * 收集群聊消息（由监听器调用）
     * @param {string} groupId - 群ID
     * @param {Object} message - 消息对象
     */
    collectGroupMessage(groupId, message) {
        if (!this.groupMessageBuffer) {
            this.groupMessageBuffer = new Map()
        }

        if (!this.groupMessageBuffer.has(groupId)) {
            this.groupMessageBuffer.set(groupId, [])
        }

        const messages = this.groupMessageBuffer.get(groupId)
        const maxMessages = 100 // 内存保留100条

        const msgData = {
            userId: message.user_id,
            nickname: message.sender?.nickname || message.sender?.card || '未知',
            content: message.msg || message.raw_message || '',
            timestamp: Date.now()
        }

        // 添加到内存缓冲区
        messages.push(msgData)

        // 限制内存消息数量
        while (messages.length > maxMessages) {
            messages.shift()
        }

        // 同时持久化到数据库（用于群聊总结的保底数据）
        try {
            databaseService.init()
            const conversationId = `group_summary_${groupId}`
            databaseService.saveMessage(conversationId, {
                role: 'user',
                content: `[${msgData.nickname}]: ${msgData.content}`,
                timestamp: msgData.timestamp,
                metadata: { userId: msgData.userId, nickname: msgData.nickname }
            })
            // 保留最近100条
            databaseService.trimMessages(conversationId, 100)
        } catch (e) {
            // 静默失败，不影响主流程
        }
    }

    /**
     * 分析群聊上下文，提取记忆
     * @param {string} groupId - 群ID
     * @param {Array} messages - 消息列表
     */
    async analyzeGroupContext(groupId, messages) {
        const groupConfig = config.get('memory.groupContext') || {}

        let startTime = null
        let channelInfo = null
        let model = null

        try {
            // 构建对话文本
            const dialogText = messages.map(m => `[${m.nickname}]: ${m.content.substring(0, 100)}`).join('\n')

            if (dialogText.length < 100) return
            const existingTopics = databaseService.getMemories(`group:${groupId}:topics`, 20)
            const existingRelations = databaseService.getMemories(`group:${groupId}:relations`, 20)
            const existingUserInfos = databaseService.getMemoriesByPrefix(`group:${groupId}:user:`, 30)

            const existingMemoryText = [
                existingTopics.length > 0 ? `话题: ${existingTopics.map(t => t.content).join('; ')}` : '',
                existingRelations.length > 0 ? `关系: ${existingRelations.map(r => r.content).join('; ')}` : '',
                existingUserInfos.length > 0 ? `用户信息: ${existingUserInfos.map(u => u.content).join('; ')}` : ''
            ]
                .filter(Boolean)
                .join('\n')
            const analysisTypes = []
            if (groupConfig.extractUserInfo) analysisTypes.push('用户特征和偏好')
            if (groupConfig.extractTopics) analysisTypes.push('讨论话题')
            if (groupConfig.extractRelations) analysisTypes.push('社交关系')

            // 覆盖式总结prompt，与 summarizeGroupMemoryByTimeRange 共用同一份模板
            const prompt = buildGroupMemoryPrompt({
                dialogText,
                existingMemoryText,
                maxItems: 15,
                analysisTypes: analysisTypes.join('、') || undefined
            })

            const startTime = Date.now()
            const memoryModel = config.get('memory.model')
            const client = await LlmService.getChatClient({ model: memoryModel || undefined })
            channelInfo = client._channelInfo || {}
            model = channelInfo.model || config.get('llm.defaultModel')
            const _temp = resolveClientTemperature(client, 0.3)
            const result = await this._sendMemoryLlm(
                client,
                { role: 'user', content: [{ type: 'text', text: prompt }] },
                {
                    model,
                    maxToken: 600,
                    disableHistorySave: true,
                    ...(_temp !== undefined ? { temperature: _temp } : {})
                },
                'MemoryGroupContext',
                `group:${groupId}`
            )

            const responseText = result.contents?.[0]?.text?.trim() || ''
            // 记录统计
            try {
                const recordSuccess = typeof responseText === 'string' && responseText.length > 0
                await statsService.recordApiCall({
                    channelId: channelInfo.id || 'memory',
                    channelName: channelInfo.name || '记忆服务',
                    model,
                    reportedModel: result.model || null,
                    duration: Date.now() - startTime,
                    success: recordSuccess,
                    source: '群记忆总结',
                    groupId,
                    responseText,
                    apiUsage: result.usage,
                    request: { messages: [{ role: 'user', content: prompt }], model },
                    response: !recordSuccess ? { error: '响应为空' } : null
                })
            } catch (e) {
                /* 统计失败不影响主流程 */
            }

            if (!responseText || responseText === '无' || responseText.length < 10) return

            // 解析并覆盖保存记忆
            const lines = responseText.split('\n').filter(line => line.trim())

            // 收集新记忆
            const newTopics = []
            const newRelations = []
            const newUserInfos = new Map() // nickname -> info

            for (const line of lines) {
                // 过滤无效行
                if (this._isInvalidMemoryLine(line)) continue

                // 提取用户记忆
                const userMatch = line.match(/【用户[:：](.+?)】(.+)/)
                if (userMatch) {
                    const nickname = userMatch[1].trim()
                    const info = userMatch[2].trim()
                    if (info.length > 3 && info.length < 100) {
                        // 同一用户可能有多条信息，合并
                        const existing = newUserInfos.get(nickname) || []
                        existing.push(info)
                        newUserInfos.set(nickname, existing)
                    }
                    continue
                }

                // 提取话题记忆
                const topicMatch = line.match(/【话题】(.+)/)
                if (topicMatch) {
                    const topic = topicMatch[1].trim()
                    if (topic.length > 3 && topic.length < 100) {
                        newTopics.push(topic)
                    }
                    continue
                }

                // 提取关系记忆
                const relationMatch = line.match(/【关系】(.+)/)
                if (relationMatch) {
                    const relation = relationMatch[1].trim()
                    if (relation.length > 3 && relation.length < 100) {
                        newRelations.push(relation)
                    }
                }
            }

            // 覆盖式替换群记忆（清空 + 写入在同一事务内，避免中途失败丢失旧记忆）
            if (newTopics.length > 0) {
                databaseService.replaceMemories(
                    `group:${groupId}:topics`,
                    newTopics.slice(0, 10).map(topic => ({ content: topic, source: 'group_context' }))
                )
            }

            if (newRelations.length > 0) {
                databaseService.replaceMemories(
                    `group:${groupId}:relations`,
                    newRelations.slice(0, 10).map(relation => ({ content: relation, source: 'group_context' }))
                )
            }

            if (newUserInfos.size > 0) {
                // 清除旧用户信息并保存新的
                for (const [nickname, infos] of newUserInfos) {
                    databaseService.replaceMemories(
                        `group:${groupId}:user:${nickname}`,
                        infos.slice(0, 3).map(info => ({ content: info, source: 'group_context' }))
                    )
                }
            }

            logger.debug(
                `[MemoryManager] 群 ${groupId} 覆盖式总结完成: 话题${newTopics.length} 关系${newRelations.length} 用户${newUserInfos.size}`
            )
        } catch (error) {
            logger.debug(`[MemoryManager] 分析群 ${groupId} 上下文失败:`, error.message)
            try {
                await statsService.recordApiCall({
                    channelId: channelInfo?.id || 'memory',
                    channelName: channelInfo?.name || '记忆服务',
                    model: model || config.get('llm.defaultModel'),
                    duration: startTime ? Date.now() - startTime : 0,
                    success: false,
                    error: error.message || String(error),
                    source: '群记忆总结',
                    groupId
                })
            } catch (e) {
                /* 统计失败不影响主流程 */
            }
        }
    }

    /**
     * 检查是否是无效的记忆行
     * @param {string} line
     * @returns {boolean}
     */
    _isInvalidMemoryLine(line) {
        const trimmed = line.trim()

        // 长度检查
        if (trimmed.length < 3 || trimmed.length > 200) return true

        const invalidPatterns = [
            // 英文分析标题
            /^(identifying|understanding|pinpointing|interpreting|decoding|analyzing)/i,
            /^(personal data|user goals|user identity|user intent|dialogue structure)/i,
            /^(summary|conclusion|analysis|result|output|note)/i,
            // 中文分析标题
            /^(提取|分析|总结|理解|识别|归纳|整理|梳理)/,
            /^(步骤|第[一二三四五六七八九十]|\d+\.|\d+、|\d+\))/,
            /^(以下是|根据|综合|结合|通过|经过)/,
            /^(用户信息|话题|关系|记忆|内容)[:：]?\s*$/,
            // 分隔符和空内容
            /^[-=*#]{3,}/,
            /^[【\[].+[】\]][:：]?\s*$/, // 纯标题行如【用户信息】
            /^无$/,
            /^暂无$/,
            /^没有/,
            /^无有效/,
            // AI常见废话
            /^好的|^明白|^收到|^了解/,
            /^根据对话|^从对话中|^在对话中/,
            // 引用AI回复的错误记忆
            /^助手[:：]/,
            /^AI[:：]/,
            /^机器人[:：]/
        ]

        for (const pattern of invalidPatterns) {
            if (pattern.test(trimmed)) return true
        }
        return false
    }

    /**
     * 获取群聊相关记忆
     * @param {string} groupId - 群ID
     * @param {string} [userId] - 可选的用户ID
     * @param {Object} [options] - 选项
     * @param {string} [options.nickname] - 用户昵称（用于按昵称查找记忆）
     * @returns {Object} 群聊记忆上下文
     */
    async getGroupMemoryContext(groupId, userId = null, options = {}) {
        await this.init()
        const { nickname } = options

        const result = {
            userInfo: [],
            topics: [],
            relations: []
        }

        try {
            // 获取用户信息记忆（按userId）
            if (userId) {
                const userMemories = databaseService.getMemories(`group:${groupId}:user:${userId}`, 5)
                result.userInfo.push(...userMemories.map(m => m.content))
            }

            // 获取用户信息记忆（按昵称）- 支持按昵称存储的记忆格式
            if (nickname) {
                const nicknameMemories = databaseService.getMemories(`group:${groupId}:user:${nickname}`, 5)
                for (const m of nicknameMemories) {
                    if (!result.userInfo.includes(m.content)) {
                        result.userInfo.push(m.content)
                    }
                }
            }

            // 获取话题记忆
            const topicMemories = databaseService.getMemories(`group:${groupId}:topics`, 5)
            result.topics = topicMemories.map(m => m.content)

            // 获取关系记忆
            const relationMemories = databaseService.getMemories(`group:${groupId}:relations`, 5)
            result.relations = relationMemories.map(m => m.content)
        } catch (error) {
            logger.debug(`[MemoryManager] 获取群 ${groupId} 记忆失败:`, error.message)
        }

        return result
    }

    /**
     * 获取群聊上下文
     * @param {string} groupId - 群ID
     * @param {Object} [options] - 查询选项
     * @param {boolean} [options.exactUserPrefix=false] - 按字面群标识匹配用户记忆
     * @returns {Object} 群聊记忆
     */
    async getGroupContext(groupId, { exactUserPrefix = false } = {}) {
        await this.init()

        const result = {
            topics: [],
            relations: [],
            userInfos: []
        }

        try {
            // 获取话题记忆
            result.topics = databaseService.getMemories(`group:${groupId}:topics`, 20)

            // 获取关系记忆
            result.relations = databaseService.getMemories(`group:${groupId}:relations`, 20)

            // 获取群内用户记忆（按前缀查询）
            result.userInfos = databaseService.getMemoriesByPrefix(`group:${groupId}:user:`, 30, {
                exact: exactUserPrefix
            })
        } catch (error) {
            logger.debug(`[MemoryManager] 获取群 ${groupId} 上下文失败:`, error.message)
        }

        return result
    }

    /**
     * 停止轮询
     */
    stopPolling() {
        if (this.pollInterval) {
            clearInterval(this.pollInterval)
            this.pollInterval = null
            logger.debug('[MemoryManager] 停止周期轮询')
        }
        if (this.groupContextInterval) {
            clearInterval(this.groupContextInterval)
            this.groupContextInterval = null
            logger.debug('[MemoryManager] 停止群聊上下文采集')
        }
    }

    /**
     * 轮询所有活跃用户，分析对话并提取记忆
     */
    async pollAndSummarize() {
        if (!config.get('memory.enabled')) return

        // 重入保护：上一轮尚未结束时不启动新一轮。轮询路径是记忆 LLM 请求的最大来源之一，
        // 单轮最多处理批上限个目标 × 每目标最多一次 LLM，慢渠道（含多次重试）很容易让单轮
        // 耗时超过 pollInterval，无守卫会导致多个轮次并行叠加。
        if (this._pollRunning) {
            logger.debug('[MemoryManager] 上一轮轮询尚未结束，跳过本轮')
            return
        }
        this._pollRunning = true
        try {
            // 获取最近有对话的用户
            const conversations = databaseService.getConversations()
            // 私聊按用户去重；共享群必须按「群 + 持久化发送者」去重，不能把群 ID 当用户 ID。
            const processedUsers = new Set()
            const minPollInterval = (config.get('memory.minPollInterval') || 180) * 60 * 1000 // 默认180分钟
            const pollBatchSize =
                (config.get('memory.pollBatchSize') || 20) <= 0 ? 20 : config.get('memory.pollBatchSize')
            const now = Date.now()

            for (const conv of conversations) {
                const sharedGroupConversation = typeof conv.id === 'string' && /^group:[^:]+$/.test(conv.id)
                const targets = []

                if (sharedGroupConversation) {
                    const groupId = conv.id.slice('group:'.length)
                    const senderIds = new Set()
                    const history = databaseService.getMessages(conv.id, 1000)

                    // 只信任落库时保存的 sender.user_id。旧记录没有 sender 时无法确认归属，必须跳过。
                    for (let index = history.length - 1; index >= 0; index--) {
                        const message = history[index]
                        if (message.role !== 'user') continue
                        const senderId = message.sender?.user_id
                        if (senderId === null || senderId === undefined || String(senderId) === '') continue
                        senderIds.add(String(senderId))
                    }

                    if (senderIds.size === 0) {
                        logger.debug(`[MemoryManager] 共享群会话缺少可确认 sender，跳过自动记忆总结: ${conv.id}`)
                        continue
                    }

                    for (const userId of senderIds) {
                        targets.push({
                            userId,
                            pollKey: `group:${groupId}:user:${userId}`,
                            options: { groupId }
                        })
                    }
                } else {
                    const userId = String(conv.userId ?? '')
                    if (!userId) continue
                    targets.push({ userId, pollKey: userId, options: undefined })
                }

                for (const target of targets) {
                    if (processedUsers.has(target.pollKey)) continue
                    processedUsers.add(target.pollKey)

                    // 合并内存（快路径）与 kv_store（跨进程重启）游标，见 _resolvePollCursor
                    const { effectiveTs: lastPoll } = this._resolvePollCursor(target.pollKey)
                    if (now - lastPoll < minPollInterval) continue

                    // 检查对话是否有新消息（距离上次轮询后是否有新对话）
                    const convTime = conv.updatedAt || conv.timestamp || 0
                    if (convTime <= lastPoll) continue

                    // 共享群携带精确 groupId，使 listUserConversations 只读取当前群并按 sender 归属轮次。
                    await this.analyzeUserConversations(target.userId, target.options)
                    this.lastPollTime.set(target.pollKey, now)
                    this._capTimeMap(this.lastPollTime)
                    try {
                        databaseService.setKV(`${POLL_KV_PREFIX}${target.pollKey}`, now)
                    } catch (err) {
                        logger.debug('[MemoryManager] 写入轮询 KV 游标失败:', err.message)
                    }

                    // 避免一次处理太多用户
                    if (processedUsers.size >= pollBatchSize) break
                }

                // 单次轮询的目标数上限，避免一次打满渠道
                if (processedUsers.size >= pollBatchSize) {
                    logger.debug(`[MemoryManager] 单次轮询处理了 ${processedUsers.size} 个用户，等待下次轮询`)
                    break
                }
            }

            if (processedUsers.size > 0) {
                logger.debug(`[MemoryManager] 本次轮询处理了 ${processedUsers.size} 个用户`)
            }
        } catch (error) {
            logger.warn('[MemoryManager] 轮询处理失败:', error.message)
        } finally {
            this._pollRunning = false
        }
    }

    /**
     * 分析用户最近的对话，提取并总结记忆
     * @param {string} userId
     */
    async analyzeUserConversations(userId, options = {}) {
        let startTime2 = null
        let channelInfo2 = null
        let model2 = null
        let groupId = undefined

        try {
            const analysisOptions = { groupId: undefined, ...options }
            groupId = analysisOptions.groupId
            const memoryUserId = this.getScopedMemoryUserId(userId, groupId)

            const conversations = databaseService.listUserConversations(userId, {
                ...(groupId !== undefined ? { groupId } : {})
            })
            if (conversations.length === 0) {
                return { success: false, error: '没有找到可总结的对话记录', reason: 'no_conversation' }
            }

            let recentConv = null
            let messages = []
            for (const conversation of conversations) {
                const userMessages = databaseService.getMessagesForUser(conversation.conversationId, userId, 30)
                if (
                    userMessages.filter(message => message.role === 'user' || message.role === 'assistant').length >= 2
                ) {
                    recentConv = conversation
                    messages = userMessages
                    break
                }
            }
            if (!recentConv) {
                return {
                    success: false,
                    error: '对话记录缺少可确认归属的用户消息，无法安全总结',
                    reason: 'insufficient_attributed_messages'
                }
            }

            const isGroupConversation = recentConv.conversationId.startsWith('group:')
            const dialogText = messages
                .filter(m => m.role === 'user' || m.role === 'assistant')
                .map(m => {
                    const content = Array.isArray(m.content)
                        ? m.content
                              .filter(c => c.type === 'text')
                              .map(c => c.text)
                              .join('')
                        : typeof m.content === 'string'
                          ? m.content
                          : ''
                    return `${m.role === 'user' ? '用户' : '助手'}: ${content.substring(0, 200)}`
                })
                .join('\n')

            if (dialogText.length < 50) {
                return { success: false, error: '可总结的对话内容不足', reason: 'insufficient_content' }
            }

            // 获取现有记忆用于合并总结
            const existingMemories = databaseService.getMemories(memoryUserId, 50)
            const existingMemoryList = existingMemories.map(m => `- ${m.content}`).join('\n')

            const botName = global.Bot?.nickname || config.get('basic.botName') || '助手'
            const contextHint = isGroupConversation
                ? `这是【群聊】中的对话记录。
- "用户:"后面是与机器人直接对话的那个人说的话
- 消息中的[某某]:xxx格式表示其他群友的发言，不是当前用户
- 只提取与机器人直接对话的"用户"本人透露的信息
- 不要把其他群友的信息当成当前用户的信息`
                : `这是【私聊】对话。"用户:"后面是用户本人说的话。`

            // 覆盖式总结prompt - 改进版：更准确区分用户身份
            const prompt = `你是用户记忆管理专家。分析对话，提取用户透露的个人信息。

【重要规则】
${contextHint}
- "助手:"或"${botName}"是机器人/AI的回复，绝对不是用户信息
- 只记录用户自己明确说出的具体信息
- 不要推测或臆断用户信息
- 不要把AI回复的内容当成用户信息

【现有记忆】
${existingMemoryList || '暂无'}

【最新对话】
${dialogText}

【提取类型】
- 基本信息：姓名、年龄、职业、所在地等
- 偏好习惯：喜欢/不喜欢的事物
- 重要事件：生日、纪念日、计划等
- 个性特点：兴趣爱好、性格等

【总结要求】
1. 合并现有记忆和新信息，删除重复、过时或已被推翻的条目
2. 每条必须是用户明确说过的具体事实，不超过50字
3. 全部用中文书写

【输出格式（必须严格遵守）】
每行一条记忆，最多10条。
每行只写记忆本身，行首不要加“-”“•”或“1.”之类的符号和编号。
不要输出小标题、分隔线、步骤说明或任何形式的思考过程。
没有任何值得记录的信息时，只输出一个字：无`

            startTime2 = Date.now()
            const memoryModel2 = config.get('memory.model')
            const client = await LlmService.getChatClient({
                model: memoryModel2 || undefined,
                ...(groupId !== null && groupId !== undefined && groupId !== '' ? { groupId: String(groupId) } : {})
            })
            channelInfo2 = client._channelInfo || {}
            model2 = channelInfo2.model || config.get('llm.defaultModel')
            const _temp2 = resolveClientTemperature(client, 0.3)
            const result = await this._sendMemoryLlm(
                client,
                { role: 'user', content: [{ type: 'text', text: prompt }] },
                {
                    model: model2,
                    maxToken: 500,
                    disableHistorySave: true,
                    ...(_temp2 !== undefined ? { temperature: _temp2 } : {})
                },
                'MemoryAnalyzeUser',
                memoryUserId
            )

            const responseText = result.contents?.[0]?.text?.trim() || ''

            // 覆写旧 memories 表前，不是纯文本就原样解析；语言字数不够则按现状读取
            const memoryLines = responseText
                .split(/\r?\n/)
                .map(line =>
                    String(line || '')
                        .trim()
                        .replace(/^[-*•+]+\s*/, '')
                        .replace(/^\d+[.)、]\s*/, '')
                )
                .filter(
                    line =>
                        line &&
                        line !== '无' &&
                        !/^(?:注意|所以|因此|我们|需要|应该|可以|首先|其次|最后|综上|接下来|说明|备注|输出|整理|合并)/.test(
                            line
                        )
                )
            // 记录统计
            try {
                const recordSuccess = typeof responseText === 'string' && responseText.length > 0
                await statsService.recordApiCall({
                    channelId: channelInfo2.id || 'memory',
                    channelName: channelInfo2.name || '记忆服务',
                    model: model2,
                    reportedModel: result.model || null,
                    duration: Date.now() - startTime2,
                    success: recordSuccess,
                    source: '记忆总结',
                    userId,
                    responseText,
                    apiUsage: result.usage,
                    request: { messages: [{ role: 'user', content: prompt }], model: model2 },
                    response: !recordSuccess ? { error: '响应为空' } : null
                })
            } catch (e) {
                /* 统计失败不影响主流程 */
            }

            if (!responseText || responseText === '无' || responseText.length < 5) {
                return { success: false, error: '总结模型未返回有效记忆', reason: 'empty_summary' }
            }

            // 解析新记忆列表
            const newMemories = this._parseMemoryResponse(
                memoryLines.length > 0 ? memoryLines.join('\n') : responseText
            )

            if (newMemories.length === 0) {
                return { success: false, error: '总结结果没有可保存的记忆条目', reason: 'invalid_summary' }
            }

            // 覆盖式替换：清除旧记忆，保存新记忆
            const replaced = await this.replaceUserMemories(userId, newMemories, 'poll_summary', { groupId })
            if (!replaced) {
                return { success: false, error: '写入总结结果失败', reason: 'replace_failed' }
            }
            logger.debug(`[MemoryManager] 覆盖式总结完成 [${userId}]: ${newMemories.length}条记忆`)
            return {
                success: true,
                conversationId: recentConv.conversationId,
                memoryCount: newMemories.length
            }
        } catch (error) {
            logger.debug(`[MemoryManager] 分析用户 ${userId} 对话失败:`, error.message)
            try {
                await statsService.recordApiCall({
                    channelId: channelInfo2?.id || 'memory',
                    channelName: channelInfo2?.name || '记忆服务',
                    model: model2 || config.get('llm.defaultModel'),
                    duration: startTime2 ? Date.now() - startTime2 : 0,
                    success: false,
                    error: error.message || String(error),
                    source: '记忆总结',
                    userId,
                    ...(groupId !== undefined && groupId !== null && groupId !== '' ? { groupId } : {})
                })
            } catch (e) {
                /* 统计失败不影响主流程 */
            }
            return { success: false, error: error.message, reason: 'exception' }
        }
    }

    /**
     * 解析记忆响应文本，过滤无效内容
     * @param {string} responseText
     * @returns {string[]}
     */
    _parseMemoryResponse(responseText) {
        // 无效内容的特征模式
        const invalidPatterns = [
            /^(identifying|understanding|pinpointing|interpreting|decoding|analyzing)/i,
            /^(personal data|user goals|user identity|user intent|dialogue structure)/i,
            /^(提取|分析|总结|理解|识别)/,
            /^(步骤|第[一二三四五]|\d+\.|\d+、)/,
            /^(以下是|根据|综合|结合)/,
            /^[-=]{3,}/, // 分隔线
            /^[【\[].+[】\]]:?$/, // 纯标题行
            /^(?:注意|所以|因此|我们|需要|应该|可以|首先|其次|最后|综上|接下来|说明|备注|输出|整理|合并)/ // 思考/元叙述引导语
        ]

        return responseText
            .split('\n')
            .map(line => line.replace(/^[-•\*\d.)、\s]+/, '').trim())
            .filter(line => {
                // 长度检查
                if (line.length < 5 || line.length > 100) return false
                if (line === '无') return false
                // 无效模式检查
                for (const pattern of invalidPatterns) {
                    if (pattern.test(line)) return false
                }
                return true
            })
            .slice(0, 15) // 最多15条
    }

    /**
     * 生成旧版 memories 表使用的作用域键。
     * 群内记忆沿用历史固定前缀，QQBot OpenID 与频道标识按原值保留。
     * @param {string|number} userId - 用户标识
     * @param {string|number|null|undefined} groupId - 群或频道标识
     * @returns {string} memories 表中的用户键
     */
    getScopedMemoryUserId(userId, groupId = undefined) {
        const normalizedUserId = String(userId ?? '')
        if (groupId === undefined || groupId === null || groupId === '') return normalizedUserId
        return `group:${String(groupId)}:user:${normalizedUserId}`
    }

    /**
     * 覆盖式替换用户记忆
     * @param {string} userId
     * @param {string[]} memories - 新记忆列表
     * @param {string} source - 来源标记
     */
    async replaceUserMemories(userId, memories, source = 'summary', options = {}) {
        try {
            await this.init()
            const storageUserId = this.getScopedMemoryUserId(userId, options?.groupId)

            // 清除旧记忆与写入新记忆在同一事务内完成，
            // 否则中途失败会导致旧记忆已删、新记忆未写，用户记忆永久丢失
            const replacedAt = Date.now()
            const written = databaseService.replaceMemories(
                storageUserId,
                (memories || []).map(content => ({
                    content,
                    source,
                    importance: 6,
                    metadata: { replacedAt }
                }))
            )

            logger.debug(`[MemoryManager] 替换记忆 [${storageUserId}]: ${written}条`)
            return true
        } catch (error) {
            logger.error(`[MemoryManager] 替换记忆失败 [${userId}]:`, error.message)
            return false
        }
    }

    /**
     * 从对话中自动提取记忆
     * @param {string} userId
     * @param {string} userMessage
     * @param {string} assistantResponse
     */
    async extractMemoryFromConversation(userId, userMessage, assistantResponse, options = {}) {
        if (!config.get('memory.enabled')) return

        let startTime3 = null
        let channelInfo3 = null
        let model3 = null

        try {
            const storageUserId = this.getScopedMemoryUserId(userId, options?.groupId)
            // 判断是否包含值得记忆的信息（放宽触发门槛，让自然陈述也能进入 LLM 兜底判定）
            const importantPatterns = [
                /我(是|叫|住在|喜欢|讨厌|不喜欢|今年|的生日|工作|最近|觉得|需要|想|要|养|做过)/,
                /我的(名字|职业|年龄|爱好|家人|兴趣|习惯)/,
                /记住/,
                /别忘了/,
                /以后/,
                /(不再|改主意|其实|更正)/,
                /刚(买|换|搬|找到|进)/
            ]

            const shouldExtract = importantPatterns.some(p => p.test(userMessage))
            if (!shouldExtract) return null

            // 获取现有记忆用于合并
            const existingMemories = databaseService.getMemories(storageUserId, 20)
            const existingMemoryList = existingMemories.map(m => `- ${m.content}`).join('\n')

            const botName = global.Bot?.nickname || config.get('basic.botName') || '助手'

            // 校验现有记忆，识别否定/纠正（改主意）的情况，避免覆盖式提取丢条或保留矛盾信息
            const mergePrompt = `你是用户记忆管理专家。请综合现有记忆和新对话，生成更新后的完整记忆列表。

【现有记忆】
${existingMemoryList || '暂无'}

【新对话】
用户说：${userMessage}
助手回复：${assistantResponse}

【规则】
1. 只记录用户（人类）透露的具体个人信息
2. 助手/${botName}是机器人，不要记录机器人的信息
3. 合并现有记忆和新信息，删除重复项
4. 用户推翻旧信息（如"其实我不喜欢X了""我改主意了"）时，用新信息替换旧信息
5. 每条记忆必须是具体事实，不超过50字
6. 不要输出标题、序号或格式说明

【输出格式】
直接输出记忆内容，每行一条，最多10条。无有效信息则输出"无"：`

            startTime3 = Date.now()
            const memoryModel3 = config.get('memory.model')
            const client = await LlmService.getChatClient({
                model: memoryModel3 || undefined,
                ...(options?.groupId !== undefined && options?.groupId !== null && options?.groupId !== ''
                    ? { groupId: String(options.groupId) }
                    : {})
            })
            channelInfo3 = client._channelInfo || {}
            model3 = channelInfo3.model || config.get('llm.defaultModel')
            const _temp3 = resolveClientTemperature(client, 0.3)
            const result = await this._sendMemoryLlm(
                client,
                { role: 'user', content: [{ type: 'text', text: mergePrompt }] },
                {
                    model: model3,
                    maxToken: 400,
                    disableHistorySave: true,
                    ...(_temp3 !== undefined ? { temperature: _temp3 } : {})
                },
                'MemoryAutoExtract',
                this.getScopedMemoryUserId(userId, options?.groupId)
            )

            const responseText = result.contents?.[0]?.text?.trim()
            try {
                const recordSuccess = typeof responseText === 'string' && responseText.length > 0
                await statsService.recordApiCall({
                    channelId: channelInfo3.id || 'memory',
                    channelName: channelInfo3.name || '记忆服务',
                    model: model3,
                    reportedModel: result.model || null,
                    duration: Date.now() - startTime3,
                    success: recordSuccess,
                    source: '记忆提取',
                    userId,
                    responseText: responseText || '',
                    apiUsage: result.usage,
                    request: { messages: [{ role: 'user', content: mergePrompt }], model: model3 },
                    response: !recordSuccess ? { error: '响应为空' } : null
                })
            } catch (e) {
                /* 统计失败不影响主流程 */
            }

            if (!responseText || responseText === '无' || responseText.length < 5) return null

            // 解析并覆盖替换记忆
            const newMemories = this._parseMemoryResponse(responseText)
            if (newMemories.length > 0) {
                await this.replaceUserMemories(userId, newMemories, 'auto_extract', options)
                logger.debug(`[MemoryManager] 自动提取并合并记忆: ${newMemories.length}条`)
                return newMemories.join('; ')
            }
        } catch (error) {
            logger.warn('[MemoryManager] 自动提取记忆失败:', error.message)
            try {
                await statsService.recordApiCall({
                    channelId: channelInfo3?.id || 'memory',
                    channelName: channelInfo3?.name || '记忆服务',
                    model: model3 || config.get('llm.defaultModel'),
                    duration: startTime3 ? Date.now() - startTime3 : 0,
                    success: false,
                    error: error.message || String(error),
                    source: '记忆提取',
                    userId,
                    ...(options?.groupId !== undefined && options?.groupId !== null && options?.groupId !== ''
                        ? { groupId: options.groupId }
                        : {})
                })
            } catch (e) {
                /* 统计失败不影响主流程 */
            }
        }
        return null
    }

    /**
     * 带渠道委托的旁路调用：统一经 LlmDelegator 调度
     * 仅接受内部统一客户端
     * 其他客户端直接拒绝，不再保留直连路径。
     * @param {Object} client - LLM 客户端
     * @param {Object} message - 用户消息（内部格式）
     * @param {Object} requestOptions - 请求选项（含 model/maxToken/temperature 等）
     * @param {string} caller - 调用者标签
     * @returns {Promise<Object>} 客户端响应
     */
    /**
     * 通过委托器发送记忆 LLM 请求。
     * 统一经记忆模块并发闸门，避免轮询/手动入口同时占满渠道。
     *
     * @param {Object} client - LlmService.getChatClient 构造的内部客户端
     * @param {Object} message - 用户消息
     * @param {Object} requestOptions - 请求选项
     * @param {string} [caller] - 调用者标识
     * @param {string} [scopeKey] - 作用域标识（用于日志与限流归因）
     * @returns {Promise<Object>} 原始响应
     */
    async _sendMemoryLlm(client, message, requestOptions, caller, scopeKey = null) {
        const isInternalClient =
            typeof client?._channelInfo?.id === 'string' &&
            (typeof client?.sendMessage === 'function' || typeof client?.sendMessageWithHistory === 'function')
        if (!isInternalClient) {
            throw new Error('[MemoryManager] 非内部客户端无法委托调度，请使用 getChatClient 构造客户端')
        }
        const result = await memoryLlmScheduler.run(
            () =>
                delegateRequest({
                    userMessage: message,
                    initialModel: requestOptions.model || client._channelInfo?.model,
                    initialChannel: client._channelInfo?.channel || null,
                    initialClient: client,
                    clientBaseOptions: {},
                    requestOptions,
                    event: null,
                    source: caller || 'memory'
                }),
            { caller: caller || 'memory', scopeKey }
        )
        return result.response
    }

    /**
     * 获取用户记忆上下文
     * @param {string} userId
     * @param {string} query
     * @param {Object} options - 选项
     * @param {Object} options.event - 事件对象
     * @param {string} options.groupId - 群ID（用于获取群相关记忆）
     * @param {boolean} options.includeProfile - 是否包含用户画像
     * @returns {string} 格式化的记忆上下文
     */
    async getMemoryContext(userId, query, options = {}) {
        if (!config.get('memory.enabled')) return ''

        await this.init()
        const { groupId } = options
        // QQBot/OpenID 与频道标识可以合法包含下划线；不能再把最后一段猜成 QQ 号。
        // 调用方传入的 userId 已是存储键，必须原样读取。
        const pureUserId = String(userId ?? '')
        let allMemories = []

        // 1. 获取用户基础记忆
        const userMemories = databaseService.getMemories(pureUserId, 10)
        allMemories.push(...userMemories)

        // 2. 如果在群聊中，尝试获取群内用户记忆
        if (groupId) {
            const groupUserKey = `group:${groupId}:user:${pureUserId}`
            const groupUserMemories = databaseService.getMemories(groupUserKey, 5)
            for (const gm of groupUserMemories) {
                if (!allMemories.find(m => m.id === gm.id)) {
                    allMemories.push(gm)
                }
            }
            logger.debug(`[MemoryManager] 群 ${groupId} 用户 ${pureUserId} 加载 ${groupUserMemories.length} 条群内记忆`)
        }

        // 3. 搜索相关记忆
        if (query && query.trim()) {
            const searchedMemories = databaseService.searchMemories(pureUserId, query, 5)
            for (const sm of searchedMemories) {
                if (!allMemories.find(m => m.id === sm.id)) {
                    allMemories.push(sm)
                }
            }
            // 群内搜索
            if (groupId) {
                const groupUserKey = `group:${groupId}:user:${pureUserId}`
                const groupSearched = databaseService.searchMemories(groupUserKey, query, 3)
                for (const gs of groupSearched) {
                    if (!allMemories.find(m => m.id === gs.id)) {
                        allMemories.push(gs)
                    }
                }
            }
        }

        // 4. 兼容旧格式的组合ID
        if (String(userId ?? '').includes('_')) {
            const combinedMemories = databaseService.getMemories(String(userId), 5)
            for (const cm of combinedMemories) {
                if (!allMemories.find(m => m.id === cm.id)) {
                    allMemories.push(cm)
                }
            }
        }

        if (allMemories.length === 0) {
            logger.debug(`[MemoryManager] 用户 ${pureUserId} 无记忆数据`)
            return ''
        }

        // 按重要性和时间排序
        allMemories.sort((a, b) => {
            const importanceA = a.importance || 5
            const importanceB = b.importance || 5
            if (importanceB !== importanceA) return importanceB - importanceA
            return (b.timestamp || 0) - (a.timestamp || 0)
        })

        // 最多取15条
        const selectedMemories = allMemories.slice(0, 15)

        const memoryLines = selectedMemories.map(m => `- ${m.content}`)
        logger.info(
            `[MemoryManager] 为用户 ${pureUserId}${groupId ? ` (群${groupId})` : ''} 加载 ${selectedMemories.length} 条记忆`
        )
        logger.debug(`[MemoryManager] 记忆内容:\n${memoryLines.join('\n')}`)
        return formatUserMemoryBlock(memoryLines)
    }

    /**
     * 保存记忆
     * @param {string} userId
     * @param {string} content
     * @param {Object} options
     */
    async saveMemory(userId, content, options = {}) {
        const isManual = options.source === 'manual' || options.forceManual
        if (!config.get('memory.enabled') && !isManual) return null

        try {
            await this.init()

            // 检查记忆数量上限
            const storageUserId = this.getScopedMemoryUserId(userId, options?.groupId)
            const maxMemories = config.get('memory.maxMemories') || 100
            const existingMemories = databaseService.getMemories(storageUserId, maxMemories + 10)

            // 如果超过上限，删除最旧的记忆
            if (existingMemories.length >= maxMemories) {
                // 按时间排序，保留最新的 maxMemories - 1 条
                const sortedMemories = existingMemories.sort((a, b) => (b.timestamp || 0) - (a.timestamp || 0))
                const memoriesToDelete = sortedMemories.slice(maxMemories - 1)
                for (const m of memoriesToDelete) {
                    databaseService.deleteMemory(m.id)
                }
                logger.debug(`[MemoryManager] 清理旧记忆 ${memoriesToDelete.length} 条，用户 ${userId}`)
            }

            const id = databaseService.saveMemory(storageUserId, content, {
                source: options.source || 'manual',
                importance: options.importance || 5,
                metadata: options.metadata || options
            })

            logger.debug(`[MemoryManager] 保存记忆: userId=${storageUserId}, id=${id}`)
            return { id, content, timestamp: Date.now() }
        } catch (error) {
            logger.error(`[MemoryManager] 保存记忆失败:`, error.message)
            return null
        }
    }

    /**
     * 搜索记忆
     * @param {string} userId
     * @param {string} query
     * @param {number} limit
     */
    async searchMemory(userId, query, limit = 5) {
        if (!config.get('memory.enabled')) return []

        await this.init()
        return databaseService.searchMemories(userId, query, limit)
    }

    /**
     * 获取用户所有记忆
     * @param {string} userId
     */
    async getAllMemories(userId) {
        await this.init()
        return databaseService.getMemories(userId, 100)
    }

    /**
     * 删除记忆
     * @param {string} userId
     * @param {number} memoryId
     */
    async deleteMemory(userId, memoryId) {
        try {
            await this.init()
            return databaseService.deleteMemory(memoryId)
        } catch (e) {
            logger.error(`[MemoryManager] Failed to delete memory ${memoryId}`, e)
            return false
        }
    }

    /**
     * 获取用户所有记忆（别名）
     */
    async getMemories(userId) {
        return this.getAllMemories(userId)
    }

    /**
     * 清空用户所有记忆
     * @param {string} userId
     */
    async clearMemory(userId) {
        try {
            await this.init()
            const count = databaseService.clearMemories(userId)
            logger.debug(`[MemoryManager] 清除 ${userId} 的 ${count} 条记忆`)
            return true
        } catch (e) {
            logger.error(`[MemoryManager] Failed to clear memory for user ${userId}`, e)
            return false
        }
    }

    /**
     * 获取记忆统计
     * @param {string} userId
     */
    async getStats(userId) {
        await this.init()
        return databaseService.getMemoryStats(userId)
    }

    /**
     * 获取所有有记忆的用户
     */
    async listUsers() {
        try {
            await this.init()
            return databaseService.getMemoryUsers().map(u => u.userId)
        } catch (e) {
            logger.error('[MemoryManager] Failed to list users', e)
            return []
        }
    }

    /**
     * 添加记忆（别名）
     */
    async addMemory(userId, content, metadata = {}) {
        return this.saveMemory(userId, content, metadata)
    }

    /**
     * 获取群消息缓冲区中的消息（用于群聊总结）
     * @param {string} groupId - 群ID
     * @returns {Array} 消息列表
     */
    getGroupMessageBuffer(groupId) {
        if (!this.groupMessageBuffer) {
            return []
        }
        return this.groupMessageBuffer.get(groupId) || []
    }

    /**
     * 手动触发用户记忆总结（立即执行覆盖式总结）
     * @param {string} userId - 用户ID
     * @param {{groupId?: string|null}} [options] - 会话作用域
     * @returns {Object} 总结结果
     */
    async summarizeUserMemory(userId, options = {}) {
        if (!config.get('memory.enabled')) {
            return { success: false, error: '记忆功能未启用' }
        }

        try {
            await this.init()

            // 获取现有记忆数量
            const storageUserId = this.getScopedMemoryUserId(userId, options?.groupId)
            const beforeCount = databaseService.getMemories(storageUserId, 100).length

            // 执行覆盖式总结
            const summaryResult = await this.analyzeUserConversations(userId, options)
            if (!summaryResult?.success) {
                return {
                    success: false,
                    userId,
                    beforeCount,
                    afterCount: beforeCount,
                    error: summaryResult?.error || '没有可总结的对话记录',
                    reason: summaryResult?.reason || 'summary_failed'
                }
            }

            // 获取总结后的记忆
            const afterMemories = databaseService.getMemories(storageUserId, 100)

            return {
                success: true,
                userId,
                beforeCount,
                afterCount: afterMemories.length,
                memories: afterMemories.map(m => m.content)
            }
        } catch (error) {
            logger.error(`[MemoryManager] 手动总结失败 [${userId}]:`, error.message)
            return { success: false, error: error.message }
        }
    }

    /**
     * 手动触发群记忆总结
     * @param {string} groupId - 群ID
     * @returns {Object} 总结结果
     */
    async summarizeGroupMemory(groupId) {
        if (!config.get('memory.enabled')) {
            return { success: false, error: '记忆功能未启用' }
        }

        try {
            await this.init()

            // 获取群消息缓冲区
            const messages = this.getGroupMessageBuffer(groupId)

            if (messages.length < 10) {
                return { success: false, error: '群消息记录太少，需要至少10条' }
            }

            // 执行覆盖式总结
            await this.analyzeGroupContext(groupId, messages)

            // 获取总结后的记忆
            const context = await this.getGroupContext(groupId)

            return {
                success: true,
                groupId,
                messageCount: messages.length,
                topics: context.topics?.length || 0,
                relations: context.relations?.length || 0,
                userInfos: context.userInfos?.length || 0
            }
        } catch (error) {
            logger.error(`[MemoryManager] 群记忆总结失败 [${groupId}]:`, error.message)
            return { success: false, error: error.message }
        }
    }

    /**
     * 基于时间段的综合记忆总结
     * 收集指定时间范围内的所有消息和群对话，进行综合总结
     * @param {string} groupId - 群ID
     * @param {Object} options - 配置选项
     * @param {number} options.timeRange - 时间范围（毫秒），默认1小时
     * @param {number} options.minMessages - 最少消息数，默认10
     * @param {string} options.model - 指定使用的模型（可选）
     * @returns {Object} 总结结果
     */
    async summarizeByTimeRange(groupId, options = {}) {
        if (!config.get('memory.enabled')) {
            return { success: false, error: '记忆功能未启用' }
        }

        const {
            timeRange = 60 * 60 * 1000, // 默认1小时
            minMessages = 10,
            model = null
        } = options

        let startApiTime = null
        let channelInfo = null
        let usedModel = null

        try {
            await this.init()

            const now = Date.now()
            const startTime = now - timeRange

            // 1. 从内存缓冲区获取时间范围内的消息
            const bufferMessages = this.getGroupMessageBuffer(groupId) || []
            const recentBufferMessages = bufferMessages.filter(m => m.timestamp >= startTime)

            // 2. 从数据库获取持久化的消息（作为补充）
            const conversationId = `group_summary_${groupId}`
            let dbMessages = []
            try {
                dbMessages = databaseService.getMessages(conversationId, 200) || []
                dbMessages = dbMessages.filter(m => (m.timestamp || 0) >= startTime)
            } catch (e) {
                // 数据库查询失败时继续使用缓冲区消息
            }

            // 3. 合并消息，去重
            const allMessages = [...recentBufferMessages]
            const existingContents = new Set(allMessages.map(m => m.content))

            for (const dbMsg of dbMessages) {
                const content = typeof dbMsg.content === 'string' ? dbMsg.content : dbMsg.content?.text || ''
                if (content && !existingContents.has(content)) {
                    allMessages.push({
                        userId: dbMsg.metadata?.userId || 'unknown',
                        nickname: dbMsg.metadata?.nickname || '未知',
                        content: content,
                        timestamp: dbMsg.timestamp || now
                    })
                    existingContents.add(content)
                }
            }

            // 按时间排序
            allMessages.sort((a, b) => (a.timestamp || 0) - (b.timestamp || 0))

            if (allMessages.length < minMessages) {
                return {
                    success: false,
                    error: `时间范围内消息不足（${allMessages.length}/${minMessages}）`,
                    messageCount: allMessages.length
                }
            }

            // 4. 获取现有记忆作为上下文
            const existingTopics = databaseService.getMemories(`group:${groupId}:topics`, 10)
            const existingRelations = databaseService.getMemories(`group:${groupId}:relations`, 10)
            const existingUserInfos = databaseService.getMemoriesByPrefix(`group:${groupId}:user:`, 20)

            const existingMemoryText = [
                existingTopics.length > 0 ? `已知话题: ${existingTopics.map(t => t.content).join('; ')}` : '',
                existingRelations.length > 0 ? `已知关系: ${existingRelations.map(r => r.content).join('; ')}` : '',
                existingUserInfos.length > 0 ? `已知用户: ${existingUserInfos.map(u => u.content).join('; ')}` : ''
            ]
                .filter(Boolean)
                .join('\n')

            // 5. 构建对话文本
            const timeRangeMinutes = Math.round(timeRange / 60000)
            const dialogText = allMessages.map(m => `[${m.nickname}]: ${m.content.substring(0, 150)}`).join('\n')

            // 6. 构建总结prompt，与 analyzeGroupContext 共用同一份模板
            const prompt = buildGroupMemoryPrompt({
                dialogText,
                existingMemoryText,
                maxItems: 20,
                scopeHint: `过去${timeRangeMinutes}分钟内的${allMessages.length}条群聊消息`
            })

            // 7. 调用LLM进行总结
            startApiTime = Date.now()
            const memoryModel = model || config.get('memory.model')
            const client = await LlmService.getChatClient({ model: memoryModel || undefined })
            channelInfo = client._channelInfo || {}
            usedModel = channelInfo.model || config.get('llm.defaultModel')

            const _temp4 = resolveClientTemperature(client, 0.3)
            const result = await this._sendMemoryLlm(
                client,
                { role: 'user', content: [{ type: 'text', text: prompt }] },
                {
                    model: usedModel,
                    maxToken: 800,
                    disableHistorySave: true,
                    ...(_temp4 !== undefined ? { temperature: _temp4 } : {})
                },
                'MemoryTimeRange',
                `group:${groupId}`
            )

            const responseText = result.contents?.[0]?.text?.trim() || ''

            // 记录统计
            try {
                await statsService.recordApiCall({
                    channelId: channelInfo.id || 'memory',
                    channelName: channelInfo.name || '记忆服务',
                    model: usedModel,
                    reportedModel: result.model || null,
                    duration: Date.now() - startApiTime,
                    success: typeof responseText === 'string' && responseText.length > 0,
                    source: '时间段记忆总结',
                    groupId,
                    responseText,
                    apiUsage: result.usage,
                    request: { model: usedModel, timeRange: timeRangeMinutes }
                })
            } catch (e) {
                /* 统计失败不影响主流程 */
            }

            if (!responseText || responseText === '无' || responseText.length < 10) {
                return {
                    success: true,
                    groupId,
                    messageCount: allMessages.length,
                    timeRangeMinutes,
                    result: '无新的有效信息'
                }
            }

            // 8. 解析并保存记忆
            const lines = responseText.split('\n').filter(line => line.trim())
            const newTopics = []
            const newRelations = []
            const newUserInfos = new Map()

            for (const line of lines) {
                if (this._isInvalidMemoryLine(line)) continue

                const userMatch = line.match(/【用户[:：](.+?)】(.+)/)
                if (userMatch) {
                    const nickname = userMatch[1].trim()
                    const info = userMatch[2].trim()
                    if (info.length > 3 && info.length < 100) {
                        const existing = newUserInfos.get(nickname) || []
                        existing.push(info)
                        newUserInfos.set(nickname, existing)
                    }
                    continue
                }

                const topicMatch = line.match(/【话题】(.+)/)
                if (topicMatch) {
                    const topic = topicMatch[1].trim()
                    if (topic.length > 3 && topic.length < 100) {
                        newTopics.push(topic)
                    }
                    continue
                }

                const relationMatch = line.match(/【关系】(.+)/)
                if (relationMatch) {
                    const relation = relationMatch[1].trim()
                    if (relation.length > 3 && relation.length < 100) {
                        newRelations.push(relation)
                    }
                }
            }

            // 9. 覆盖式保存记忆（清空 + 写入在同一事务内，避免中途失败丢失旧记忆）
            if (newTopics.length > 0) {
                databaseService.replaceMemories(
                    `group:${groupId}:topics`,
                    newTopics.slice(0, 10).map(topic => ({ content: topic, source: 'time_range_summary' }))
                )
            }

            if (newRelations.length > 0) {
                databaseService.replaceMemories(
                    `group:${groupId}:relations`,
                    newRelations.slice(0, 10).map(relation => ({ content: relation, source: 'time_range_summary' }))
                )
            }

            if (newUserInfos.size > 0) {
                for (const [nickname, infos] of newUserInfos) {
                    databaseService.replaceMemories(
                        `group:${groupId}:user:${nickname}`,
                        infos.slice(0, 3).map(info => ({ content: info, source: 'time_range_summary' }))
                    )
                }
            }

            // 记录本次总结时间
            this.lastSummarizeTime.set(groupId, now)
            this._capTimeMap(this.lastSummarizeTime)

            logger.info(
                `[MemoryManager] 群 ${groupId} 时间段总结完成: 消息${allMessages.length}条, 话题${newTopics.length}, 关系${newRelations.length}, 用户${newUserInfos.size}`
            )

            return {
                success: true,
                groupId,
                messageCount: allMessages.length,
                timeRangeMinutes,
                topics: newTopics.length,
                relations: newRelations.length,
                userInfos: newUserInfos.size,
                model: usedModel
            }
        } catch (error) {
            logger.error(`[MemoryManager] 时间段总结失败 [${groupId}]:`, error.message)
            try {
                await statsService.recordApiCall({
                    channelId: channelInfo?.id || 'memory',
                    channelName: channelInfo?.name || '记忆服务',
                    model: usedModel || config.get('llm.defaultModel'),
                    duration: startApiTime ? Date.now() - startApiTime : 0,
                    success: false,
                    error: error.message || String(error),
                    source: '时间段记忆总结',
                    groupId
                })
            } catch (e) {
                /* 统计失败不影响主流程 */
            }
            return { success: false, error: error.message }
        }
    }

    /**
     * 搜索群聊记忆
     * @param {string} groupId - 群ID
     * @param {string} query - 搜索关键词
     * @param {Object} options - 选项
     * @returns {Object} 搜索结果
     */
    async searchGroupMemory(groupId, query, options = {}) {
        await this.init()
        const { limit = 10, type = 'all' } = options

        const results = {
            topics: [],
            relations: [],
            userInfos: [],
            total: 0
        }

        try {
            // 搜索话题
            if (type === 'all' || type === 'topics') {
                const topicKey = `group:${groupId}:topics`
                const topics = databaseService.searchMemories(topicKey, query, limit)
                results.topics = topics.map(t => t.content)
            }

            // 搜索关系
            if (type === 'all' || type === 'relations') {
                const relationKey = `group:${groupId}:relations`
                const relations = databaseService.searchMemories(relationKey, query, limit)
                results.relations = relations.map(r => r.content)
            }

            // 搜索用户信息
            if (type === 'all' || type === 'users') {
                const userInfos = databaseService.getMemoriesByPrefix(`group:${groupId}:user:`, 50)
                const matchedUsers = userInfos.filter(
                    u =>
                        u.content?.toLowerCase().includes(query.toLowerCase()) ||
                        u.userId?.toLowerCase().includes(query.toLowerCase())
                )
                results.userInfos = matchedUsers.slice(0, limit).map(u => ({
                    user: u.userId?.replace(`group:${groupId}:user:`, ''),
                    content: u.content
                }))
            }

            results.total = results.topics.length + results.relations.length + results.userInfos.length

            logger.debug(`[MemoryManager] 群 ${groupId} 搜索 "${query}": 找到 ${results.total} 条结果`)
            return results
        } catch (error) {
            logger.error(`[MemoryManager] 搜索群记忆失败:`, error.message)
            return results
        }
    }

    /**
     * 获取群内所有用户的记忆摘要
     * @param {string} groupId - 群ID
     * @returns {Array} 用户记忆列表
     */
    async getGroupUsersSummary(groupId) {
        await this.init()

        try {
            const userInfos = databaseService.getMemoriesByPrefix(`group:${groupId}:user:`, 100)

            // 按用户分组
            const userMap = new Map()
            for (const info of userInfos) {
                const user = info.userId?.replace(`group:${groupId}:user:`, '') || 'unknown'
                if (!userMap.has(user)) {
                    userMap.set(user, [])
                }
                userMap.get(user).push(info.content)
            }

            // 转换为数组
            const result = []
            for (const [user, memories] of userMap) {
                result.push({
                    user,
                    memories,
                    count: memories.length
                })
            }

            return result.sort((a, b) => b.count - a.count)
        } catch (error) {
            logger.error(`[MemoryManager] 获取群用户摘要失败:`, error.message)
            return []
        }
    }

    /**
     * 列出所有有记忆的群
     * @returns {Array} 群ID列表
     */
    async listGroups() {
        await this.init()

        try {
            const allMemories = databaseService.getMemoriesByPrefix('group:', 1000)
            const groupIds = new Set()

            for (const m of allMemories) {
                const match = m.userId?.match(/^group:(\d+)/)
                if (match) {
                    groupIds.add(match[1])
                }
            }

            return Array.from(groupIds)
        } catch (error) {
            logger.error(`[MemoryManager] 列出群失败:`, error.message)
            return []
        }
    }

    /**
     * 清除群的所有记忆
     * @param {string} groupId - 群ID
     * @returns {Object} 清除结果
     */
    async clearGroupMemory(groupId) {
        await this.init()

        try {
            let cleared = 0

            // 清除话题
            cleared += databaseService.clearMemories(`group:${groupId}:topics`)

            // 清除关系
            cleared += databaseService.clearMemories(`group:${groupId}:relations`)

            // 清除用户信息
            const userInfos = databaseService.getMemoriesByPrefix(`group:${groupId}:user:`, 100)
            for (const info of userInfos) {
                databaseService.deleteMemory(info.id)
                cleared++
            }

            // 清除消息缓冲区
            if (this.groupMessageBuffer) {
                this.groupMessageBuffer.delete(groupId)
            }

            logger.info(`[MemoryManager] 清除群 ${groupId} 的 ${cleared} 条记忆`)
            return { success: true, cleared }
        } catch (error) {
            logger.error(`[MemoryManager] 清除群记忆失败:`, error.message)
            return { success: false, error: error.message }
        }
    }
}

export const memoryManager = new MemoryManager()
