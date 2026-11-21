import { databaseService } from '../storage/DatabaseService.js'

/**
 * 拒绝无法精确定位的破坏性清除请求。
 * @param {string} message - 参数错误说明
 * @returns {never}
 */
function invalidScope(message) {
    const error = new Error(message)
    error.statusCode = 400
    throw error
}

/**
 * 校验身份但不拆分、截断或改写字符串标识。
 * @param {string|number} value - 平台原始标识
 * @param {string} name - 参数名
 * @returns {string} 完整标识
 */
function requireIdentity(value, name) {
    if (typeof value !== 'string' && !(typeof value === 'number' && Number.isSafeInteger(value))) {
        invalidScope(`${name} 必须是明确的用户或群标识`)
    }
    const identity = String(value)
    if (!identity.trim() || identity.trim().toLowerCase() === 'unknown') {
        invalidScope(`${name} 缺失，拒绝清除记忆`)
    }
    return identity
}

/** 只清除当前可精确认领的已有个人长期记忆。 */
export class MemoryClearService {
    /**
     * @param {Object} [database=databaseService] - 存储服务
     */
    constructor(database = databaseService) {
        this.database = database
    }

    /**
     * @param {Object} options - 显式清除范围
     * @param {string|number} options.userId - 真实发送者标识
     * @param {"global"|"group"} options.scope - 全局个人或本群个人
     * @param {string|number|null} [options.groupId] - 群范围必须提供，全局范围不得指定群
     * @returns {Object} 实际删除数与保留边界
     */
    clearPersonalMemories(options = {}) {
        const { userId, scope, groupId } = options || {}
        if (scope !== 'global' && scope !== 'group') invalidScope('scope 必须明确为 global 或 group')
        const identity = requireIdentity(userId, 'userId')
        if (scope === 'global' && groupId !== undefined && groupId !== null) {
            invalidScope('global 范围不能指定 groupId')
        }
        const targetGroupId = scope === 'group' ? requireIdentity(groupId, 'groupId') : null
        const target = { userId: identity, scope, groupId: targetGroupId }
        const deleted = this.database.clearPersonalMemories(target)

        return {
            success: true,
            ...target,
            deleted,
            deletedCount: deleted.memories + deleted.structured_memories,
            retained: [
                'knowledge_graph',
                'knowledge_graph_history',
                'personal-tags',
                'messages',
                'unattributed_memories'
            ],
            notice: '仅清除当前可精确认领的已有长期记忆；保留图谱及其历史、personal-tags、原始 messages、归属不明的旧键及昵称总结。保留原文和在途生成仍可重新学习，不代表永久遗忘。'
        }
    }
}

export const memoryClearService = new MemoryClearService()
