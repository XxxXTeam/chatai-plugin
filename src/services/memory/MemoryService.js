/**
 * 结构化记忆服务
 * 统一管理所有记忆操作，支持分类存储和树状结构
 */
import { chatLogger } from '../../core/utils/logger.js'
import { databaseService } from '../storage/DatabaseService.js'
import { MemoryCategory, isValidCategory, getCategoryLabel, getSubTypeLabel } from './MemoryTypes.js'
import { hashContent, isSimilarContent as isSimilarContentUtil } from '../../utils/common.js'

const logger = chatLogger

/**
 * 包装注入到 system prompt 的用户记忆块。
 *
 * 结构化记忆（MemoryService）与平铺记忆（MemoryManager）两套系统各自组织正文，
 * 但对外必须呈现同一个块标题与同一套使用说明，否则模型在两条链路下对记忆的处理方式会不一致。
 *
 * @param {string[]} lines - 已组织好的记忆正文行，空行会被剔除
 * @returns {string} 可直接拼接到 system prompt 的记忆块；无有效内容时返回空串
 */
export function formatUserMemoryBlock(lines) {
    const body = (Array.isArray(lines) ? lines : []).map(line => String(line || '').trim()).filter(Boolean)
    if (body.length === 0) return ''

    return `\n【用户记忆】\n以下是你此前记住的关于当前用户的信息。回答时可自然地用上，但不要主动罗列或复述这些内容，也不要当成用户刚说过的话。\n${body.join('\n')}\n`
}

class MemoryService {
    constructor() {
        this.initialized = false
        this._decayTimer = null
    }

    /**
     * 初始化服务
     */
    async init() {
        if (this.initialized) return
        databaseService.init()
        this.initialized = true
        this._startDecayTimer()
        logger.debug('[MemoryService] Initialized')
    }

    /**
     * 启动记忆淡忘定时器（每6小时执行一次衰减）
     */
    _startDecayTimer() {
        if (this._decayTimer) return
        const DECAY_INTERVAL = 6 * 60 * 60 * 1000

        // 延迟5分钟首次执行，避免影响启动
        setTimeout(
            () => {
                this._runDecay()
                this._decayTimer = setInterval(() => this._runDecay(), DECAY_INTERVAL)
            },
            5 * 60 * 1000
        )

        if (typeof process !== 'undefined') {
            process.once('exit', () => this.stopDecayTimer())
        }
    }

    async _runDecay() {
        try {
            const { memorySummarizer } = await import('./MemorySummarizer.js')
            const decayResult = await memorySummarizer.decayConfidence({
                decayRate: 0.96,
                minConfidence: 0.2,
                daysThreshold: 14
            })
            if (decayResult.affected > 0) {
                logger.info(`[MemoryService] 记忆淡忘: ${decayResult.affected} 条记忆可信度降低`)
            }

            // 清理可信度过低的记忆
            const db = databaseService.db
            const cleaned = db
                .prepare('DELETE FROM structured_memories WHERE is_active = 1 AND confidence < 0.15')
                .run()
            if (cleaned.changes > 0) {
                logger.info(`[MemoryService] 清理已淡忘记忆: ${cleaned.changes} 条`)
            }
        } catch (err) {
            logger.debug('[MemoryService] 记忆淡忘执行失败:', err.message)
        }
    }

    stopDecayTimer() {
        if (this._decayTimer) {
            clearInterval(this._decayTimer)
            this._decayTimer = null
        }
    }

    /**
     * 确保初始化
     */
    async ensureInit() {
        if (!this.initialized) {
            await this.init()
        }
    }

    /**
     * 保存结构化记忆
     * @param {Object} memory - 记忆对象
     * @param {string} memory.userId - 用户ID
     * @param {string} [memory.groupId] - 群ID（可选）
     * @param {string} memory.category - 分类
     * @param {string} [memory.subType] - 子类型
     * @param {string} memory.content - 内容
     * @param {number} [memory.confidence] - 可信度 0-1
     * @param {string} [memory.source] - 来源
     * @param {Object} [memory.metadata] - 元数据
     * @returns {Object} 保存的记忆
     */
    async saveMemory(memory) {
        await this.ensureInit()

        const {
            userId,
            groupId = null,
            category,
            subType = null,
            content,
            confidence = 0.8,
            source = 'auto',
            metadata = null
        } = memory

        if (!userId || !category || !content) {
            throw new Error('userId, category and content are required')
        }

        if (!isValidCategory(category)) {
            throw new Error(`Invalid category: ${category}`)
        }

        const now = Date.now()
        const db = databaseService.db

        // 检查是否存在相似记忆（避免重复）
        const existing = this.findSimilarMemory(userId, category, content, groupId)
        if (existing) {
            // 更新现有记忆
            return this.updateMemory(existing.id, {
                content,
                confidence: Math.max(existing.confidence, confidence),
                updatedAt: now
            })
        }

        const stmt = db.prepare(`
            INSERT INTO structured_memories 
            (user_id, group_id, category, sub_type, content, confidence, source, metadata, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)

        const result = stmt.run(
            userId,
            groupId,
            category,
            subType,
            content,
            confidence,
            source,
            metadata ? JSON.stringify(metadata) : null,
            now,
            now
        )

        logger.debug(`[MemoryService] 保存记忆: userId=${userId}, category=${category}, id=${result.lastInsertRowid}`)

        return {
            id: result.lastInsertRowid,
            userId,
            groupId,
            category,
            subType,
            content,
            confidence,
            source,
            metadata,
            createdAt: now,
            updatedAt: now,
            isActive: 1
        }
    }

    /**
     * 查找相似记忆
     */
    findSimilarMemory(userId, category, content, groupId = null) {
        const db = databaseService.db

        // 简单匹配：相同用户、分类和内容
        let query = `
            SELECT * FROM structured_memories 
            WHERE user_id = ? AND category = ? AND is_active = 1
        `
        const params = [userId, category]

        if (groupId) {
            query += ' AND group_id = ?'
            params.push(groupId)
        } else {
            query += ' AND group_id IS NULL'
        }

        const memories = db.prepare(query).all(...params)

        // 查找内容相似度高的记忆（简单字符串匹配）
        for (const mem of memories) {
            if (this.isSimilarContent(mem.content, content)) {
                return this.mapRow(mem)
            }
        }

        return null
    }

    isSimilarContent(content1, content2) {
        return isSimilarContentUtil(content1, content2)
    }

    /**
     * 更新记忆
     */
    async updateMemory(id, updates) {
        await this.ensureInit()
        const db = databaseService.db

        const allowedFields = ['content', 'category', 'sub_type', 'confidence', 'metadata', 'is_active', 'updated_at']
        const setClauses = []
        const params = []

        for (const [key, value] of Object.entries(updates)) {
            const dbKey = this.camelToSnake(key)
            if (allowedFields.includes(dbKey)) {
                setClauses.push(`${dbKey} = ?`)
                params.push(dbKey === 'metadata' && value ? JSON.stringify(value) : value)
            }
        }

        if (setClauses.length === 0) return null

        // 总是更新 updated_at
        if (!updates.updatedAt) {
            setClauses.push('updated_at = ?')
            params.push(Date.now())
        }

        params.push(id)

        const stmt = db.prepare(`
            UPDATE structured_memories 
            SET ${setClauses.join(', ')}
            WHERE id = ?
        `)

        stmt.run(...params)

        return this.getMemoryById(id)
    }

    /**
     * 获取单条记忆
     */
    async getMemoryById(id) {
        await this.ensureInit()
        const db = databaseService.db

        const row = db.prepare('SELECT * FROM structured_memories WHERE id = ?').get(id)
        return row ? this.mapRow(row) : null
    }

    /**
     * 删除记忆（软删除）
     */
    async deleteMemory(id, hard = false) {
        await this.ensureInit()
        const db = databaseService.db

        if (hard) {
            db.prepare('DELETE FROM structured_memories WHERE id = ?').run(id)
        } else {
            db.prepare('UPDATE structured_memories SET is_active = 0, updated_at = ? WHERE id = ?').run(Date.now(), id)
        }

        return true
    }

    /**
     * 批量删除记忆（事务化，避免循环内逐条 await）
     */
    async deleteMemoriesBatch(ids, hard = false) {
        if (!ids || ids.length === 0) return 0
        await this.ensureInit()
        const db = databaseService.db

        const deleteTransaction = db.transaction(idList => {
            const stmt = hard
                ? db.prepare('DELETE FROM structured_memories WHERE id = ?')
                : db.prepare('UPDATE structured_memories SET is_active = 0, updated_at = ? WHERE id = ?')
            for (const id of idList) {
                if (hard) {
                    stmt.run(id)
                } else {
                    stmt.run(Date.now(), id)
                }
            }
            return idList.length
        })

        return deleteTransaction(ids)
    }

    /**
     * 在单个数据库事务中用总结结果替换同一用户、作用域和分类的旧记忆。
     * 任一删除或写入失败都会整体回滚，避免出现旧记忆已删而新记忆只写入一部分的状态。
     *
     * @param {Object} options - 替换选项
     * @param {string} options.userId - 用户 ID
     * @param {string|null} options.groupId - 群作用域，null 表示全局/私聊作用域
     * @param {string} options.category - 记忆分类
     * @param {Array<number|string>} options.oldIds - 待替换的旧记忆 ID
     * @param {string[]} options.contents - 新记忆内容
     * @param {number} [options.confidence=0.85] - 新记忆可信度
     * @param {string} [options.source='summary'] - 新记忆来源
     * @returns {Promise<Object[]>} 完整的新记忆对象
     */
    async replaceCategoryMemories(options) {
        await this.ensureInit()
        const {
            userId,
            groupId = null,
            category,
            oldIds = [],
            contents = [],
            confidence = 0.85,
            source = 'summary'
        } = options || {}

        if (!userId || !isValidCategory(category)) {
            throw new Error('userId and valid category are required')
        }

        const normalizedContents = [...new Set(contents.map(content => String(content || '').trim()).filter(Boolean))]
        if (normalizedContents.length === 0) {
            throw new Error('summarized contents cannot be empty')
        }

        const db = databaseService.db
        const now = Date.now()
        const replaceTransaction = db.transaction(() => {
            if (oldIds.length > 0) {
                const deleteStmt =
                    groupId === null
                        ? db.prepare(
                              'DELETE FROM structured_memories WHERE id = ? AND user_id = ? AND category = ? AND group_id IS NULL'
                          )
                        : db.prepare(
                              'DELETE FROM structured_memories WHERE id = ? AND user_id = ? AND category = ? AND group_id = ?'
                          )
                let deletedCount = 0
                for (const id of oldIds) {
                    const deleted =
                        groupId === null
                            ? deleteStmt.run(id, userId, category)
                            : deleteStmt.run(id, userId, category, groupId)
                    deletedCount += deleted.changes || 0
                }
                if (deletedCount !== oldIds.length) {
                    throw new Error(
                        `memory replacement scope mismatch: expected ${oldIds.length}, deleted ${deletedCount}`
                    )
                }
            }

            const insertStmt = db.prepare(`
                INSERT INTO structured_memories
                (user_id, group_id, category, sub_type, content, confidence, source, metadata, created_at, updated_at)
                VALUES (?, ?, ?, NULL, ?, ?, ?, NULL, ?, ?)
            `)
            return normalizedContents.map(
                content =>
                    insertStmt.run(userId, groupId, category, content, confidence, source, now, now).lastInsertRowid
            )
        })

        const insertedIds = replaceTransaction()
        const rows = await Promise.all(insertedIds.map(id => this.getMemoryById(id)))
        return rows.filter(Boolean)
    }

    /**
     * 获取用户所有记忆
     * @param {string} userId
     * @param {Object} options
     */
    async getMemoriesByUser(userId, options = {}) {
        await this.ensureInit()
        const db = databaseService.db

        const { category, groupId, includeInactive = false, limit = 100 } = options

        let query = 'SELECT * FROM structured_memories WHERE user_id = ?'
        const params = [userId]

        if (!includeInactive) {
            query += ' AND is_active = 1'
        }

        if (category) {
            query += ' AND category = ?'
            params.push(category)
        }

        if (groupId !== undefined) {
            if (groupId === null) {
                query += ' AND group_id IS NULL'
            } else {
                query += ' AND group_id = ?'
                params.push(groupId)
            }
        }

        query += ' ORDER BY updated_at DESC LIMIT ?'
        params.push(limit)

        const rows = db.prepare(query).all(...params)
        return rows.map(row => this.mapRow(row))
    }

    /**
     * 获取群组记忆
     */
    async getMemoriesByGroup(groupId, options = {}) {
        await this.ensureInit()
        const db = databaseService.db

        const { category, userId, includeInactive = false, limit = 100 } = options

        let query = 'SELECT * FROM structured_memories WHERE group_id = ?'
        const params = [groupId]

        if (!includeInactive) {
            query += ' AND is_active = 1'
        }

        if (category) {
            query += ' AND category = ?'
            params.push(category)
        }

        if (userId) {
            query += ' AND user_id = ?'
            params.push(userId)
        }

        query += ' ORDER BY updated_at DESC LIMIT ?'
        params.push(limit)

        const rows = db.prepare(query).all(...params)
        return rows.map(row => this.mapRow(row))
    }

    /**
     * 获取用户记忆的树状结构
     * @param {string} userId
     * @param {Object} options
     * @returns {Object} 按分类组织的记忆树
     */
    async getMemoryTree(userId, options = {}) {
        await this.ensureInit()

        const { groupId, includeInactive = false } = options
        const memories = await this.getMemoriesByUser(userId, { groupId, includeInactive, limit: 500 })

        // 按分类组织
        const tree = {}

        for (const category of Object.values(MemoryCategory)) {
            tree[category] = {
                label: getCategoryLabel(category),
                items: [],
                count: 0
            }
        }

        for (const memory of memories) {
            if (tree[memory.category]) {
                tree[memory.category].items.push({
                    ...memory,
                    subTypeLabel: memory.subType ? getSubTypeLabel(memory.subType) : null
                })
                tree[memory.category].count++
            }
        }

        return tree
    }

    /**
     * 搜索记忆
     */
    async searchMemories(query, options = {}) {
        await this.ensureInit()
        const db = databaseService.db

        const { userId, groupId, category, limit = 20, exactGroup = false } = options

        if (!query || query.length < 2) {
            return []
        }

        // 转义特殊字符
        const safeQuery = query.substring(0, 100).replace(/[%_]/g, '\\$&')

        let sql = "SELECT * FROM structured_memories WHERE is_active = 1 AND content LIKE ? ESCAPE '\\'"
        const params = [`%${safeQuery}%`]

        if (userId) {
            sql += ' AND user_id = ?'
            params.push(userId)
        }

        if (exactGroup && groupId === null) {
            sql += ' AND group_id IS NULL'
        } else if (groupId) {
            sql += ' AND group_id = ?'
            params.push(groupId)
        }

        if (category) {
            sql += ' AND category = ?'
            params.push(category)
        }

        sql += ' ORDER BY confidence DESC, updated_at DESC LIMIT ?'
        params.push(limit)

        const rows = db.prepare(sql).all(...params)
        return rows.map(row => this.mapRow(row))
    }

    /**
     * 获取记忆统计
     */
    async getStats(userId = null) {
        await this.ensureInit()
        const db = databaseService.db

        if (userId) {
            // 用户统计
            const total = db
                .prepare(
                    `
                SELECT COUNT(*) as count FROM structured_memories 
                WHERE user_id = ? AND is_active = 1
            `
                )
                .get(userId)

            const byCategory = db
                .prepare(
                    `
                SELECT category, COUNT(*) as count FROM structured_memories 
                WHERE user_id = ? AND is_active = 1
                GROUP BY category
            `
                )
                .all(userId)

            return {
                total: total.count,
                byCategory: byCategory.reduce((acc, row) => {
                    acc[row.category] = row.count
                    return acc
                }, {})
            }
        }

        // 全局统计
        const total = db.prepare('SELECT COUNT(*) as count FROM structured_memories WHERE is_active = 1').get()
        const users = db
            .prepare('SELECT COUNT(DISTINCT user_id) as count FROM structured_memories WHERE is_active = 1')
            .get()
        const byCategory = db
            .prepare(
                `
            SELECT category, COUNT(*) as count FROM structured_memories 
            WHERE is_active = 1
            GROUP BY category
        `
            )
            .all()

        return {
            total: total.count,
            users: users.count,
            byCategory: byCategory.reduce((acc, row) => {
                acc[row.category] = row.count
                return acc
            }, {})
        }
    }

    /**
     * 获取所有有记忆的用户列表
     */
    async listUsers() {
        await this.ensureInit()
        const db = databaseService.db

        const rows = db
            .prepare(
                `
            SELECT 
                user_id,
                COUNT(*) as count,
                MAX(updated_at) as last_update,
                GROUP_CONCAT(DISTINCT category) as categories
            FROM structured_memories 
            WHERE is_active = 1
            GROUP BY user_id
            ORDER BY last_update DESC
        `
            )
            .all()

        return rows.map(row => ({
            userId: row.user_id,
            count: row.count,
            lastUpdate: row.last_update,
            categories: row.categories ? row.categories.split(',') : []
        }))
    }

    /**
     * 批量保存记忆
     */
    async saveMemories(memories) {
        await this.ensureInit()

        const results = []
        for (const memory of memories) {
            try {
                const result = await this.saveMemory(memory)
                results.push({ success: true, memory: result })
            } catch (error) {
                results.push({ success: false, error: error.message, memory })
            }
        }

        return results
    }

    /**
     * 清空用户所有记忆
     */
    async clearUserMemories(userId, hard = false) {
        await this.ensureInit()
        const db = databaseService.db

        if (hard) {
            const result = db.prepare('DELETE FROM structured_memories WHERE user_id = ?').run(userId)
            return result.changes
        } else {
            const result = db
                .prepare(
                    `
                UPDATE structured_memories 
                SET is_active = 0, updated_at = ? 
                WHERE user_id = ? AND is_active = 1
            `
                )
                .run(Date.now(), userId)
            return result.changes
        }
    }

    /**
     * 合并重复记忆
     */
    async mergeMemories(userId, options = {}) {
        await this.ensureInit()

        const hasGroupId = Object.prototype.hasOwnProperty.call(options, 'groupId')
        const groupId = hasGroupId ? options.groupId : undefined
        const memories = await this.getMemoriesByUser(userId, { groupId, limit: 1000 })
        const merged = new Map() // key: group_id+category+content_hash -> memory
        const toDelete = []

        for (const memory of memories) {
            // 未限定 groupId 时会遍历该用户全部作用域；作用域必须参与键计算，
            // 否则两个群中相同文字的记忆会被错误地互相删除。
            const scopeKey =
                memory.groupId === null || memory.groupId === undefined ? 'global' : `group:${memory.groupId}`
            const key = `${scopeKey}:${memory.category}:${this.hashContent(memory.content)}`

            if (merged.has(key)) {
                const existing = merged.get(key)
                // 保留可信度更高或更新的
                if (memory.confidence > existing.confidence || memory.updatedAt > existing.updatedAt) {
                    toDelete.push(existing.id)
                    merged.set(key, memory)
                } else {
                    toDelete.push(memory.id)
                }
            } else {
                merged.set(key, memory)
            }
        }

        await this.deleteMemoriesBatch(toDelete, true)

        return {
            originalCount: memories.length,
            mergedCount: merged.size,
            deletedCount: toDelete.length
        }
    }

    /**
     * 映射数据库行到对象
     */
    mapRow(row) {
        return {
            id: row.id,
            userId: row.user_id,
            groupId: row.group_id,
            category: row.category,
            subType: row.sub_type,
            content: row.content,
            confidence: row.confidence,
            source: row.source,
            metadata: row.metadata ? JSON.parse(row.metadata) : null,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            expiresAt: row.expires_at,
            lastAccessAt: row.last_access_at,
            accessCount: row.access_count ?? 0,
            isActive: row.is_active
        }
    }

    /**
     * 驼峰转蛇形
     */
    camelToSnake(str) {
        return str.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`)
    }

    hashContent(content) {
        return hashContent(content)
    }

    /**
     * 构建记忆上下文（用于传递给 AI）
     * @param {string} userId
     * @param {Object} options
     * @returns {string} 格式化的记忆上下文
     */
    async buildMemoryContext(userId, options = {}) {
        await this.ensureInit()

        const { groupId, maxItems = 15, query = '' } = options

        // 获取用户记忆
        const memories = await this.getMemoriesByUser(userId, { groupId, limit: maxItems * 2 })

        if (memories.length === 0) {
            return ''
        }

        // 若有 query，按与当前消息的相关度重排序（相关记忆优先注入）
        let ordered = memories
        if (query && typeof query === 'string' && query.trim()) {
            const tokens = query
                .trim()
                .split(/[\s，。！？,.!?、；;:：]+/)
                .filter(t => t.length >= 2)
                .slice(0, 8)
            ordered = memories
                .map(memory => {
                    const content = String(memory.content || '')
                    const hitCount = tokens.reduce((sum, token) => sum + (content.includes(token) ? 1 : 0), 0)
                    // 相关度高者优先；无 query 命中者保持原 recency 顺序
                    return { memory, hitCount }
                })
                .sort((a, b) => {
                    if (b.hitCount !== a.hitCount) return b.hitCount - a.hitCount
                    return b.memory.confidence - a.memory.confidence
                })
                .map(item => item.memory)
        }

        // 按分类组织
        const byCategory = {}
        for (const memory of ordered) {
            if (!byCategory[memory.category]) {
                byCategory[memory.category] = []
            }
            byCategory[memory.category].push(memory)
        }

        // 构建上下文文本
        const parts = []

        // 按优先级排序分类
        const categoryOrder = [
            MemoryCategory.PROFILE,
            MemoryCategory.PREFERENCE,
            MemoryCategory.EVENT,
            MemoryCategory.RELATION,
            MemoryCategory.TOPIC,
            MemoryCategory.CUSTOM
        ]

        for (const category of categoryOrder) {
            const items = byCategory[category]
            if (!items || items.length === 0) continue

            const label = getCategoryLabel(category)
            const contents = items
                .sort((a, b) => b.confidence - a.confidence)
                .slice(0, 5)
                .map(m => m.content)
                .join('；')

            parts.push(`${label}：${contents}`)

            // 命中注入即更新访问计数（异步，失败不影响主流程）
            for (const memory of items.slice(0, 5)) {
                const memoryId = memory.id
                const db = databaseService.db
                try {
                    db.prepare(
                        'UPDATE structured_memories SET access_count = COALESCE(access_count, 0) + 1, last_access_at = ? WHERE id = ?'
                    ).run(Date.now(), memoryId)
                } catch {
                    // 忽略单条记忆访问计数失败
                }
            }
        }

        return formatUserMemoryBlock(parts)
    }
}

export const memoryService = new MemoryService()
export default memoryService
