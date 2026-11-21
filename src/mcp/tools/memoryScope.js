const sessionMemoryTools = new Set([
    'save_user_memory',
    'get_user_memories',
    'search_user_memory',
    'delete_user_memory',
    'update_user_memory',
    'get_group_context',
    'get_conversation_context',
    'clear_conversation'
])

/** @param {string} name - 内置工具名称 */
export function isSessionMemoryTool(name) {
    return sessionMemoryTools.has(name)
}

/** @param {string} name - 内置工具名称 */
export function isContextBoundMemoryTool(name) {
    return isSessionMemoryTool(name) || name.startsWith('kg_')
}

/** @param {unknown} id - 平台标识 */
function normalizeId(id) {
    if (typeof id === 'string' && id.trim()) return id
    if (typeof id === 'number' && Number.isSafeInteger(id) && id > 0) return String(id)
    return undefined
}

/**
 * 从请求事件确认用户和群；模型提供的标识只作为一致性条件。
 * @param {Object} ctx - 内置工具的宿主上下文
 * @param {Object} [args] - 模型参数
 * @returns {{userId: string, groupId: string|null}|{error: string}}
 */
export function resolveMemoryScope(ctx, args = {}) {
    const event = ctx?.getEvent?.() ?? ctx?.event
    const userId = normalizeId(event?.user_id)
    if (!userId) return { error: '无法确定当前会话用户' }

    const groupId = event.group_id == null ? null : normalizeId(event.group_id)
    if (groupId === undefined || (groupId === null && (event.isGroup === true || event.message_type === 'group'))) {
        return { error: '无法确定当前会话群' }
    }

    if (args.user_id !== undefined && normalizeId(args.user_id) !== userId) {
        return { error: '用户参数与当前会话不一致' }
    }
    if (args.group_id !== undefined && (args.group_id === null ? null : normalizeId(args.group_id)) !== groupId) {
        return { error: '群参数与当前会话不一致' }
    }
    return { userId, groupId }
}
