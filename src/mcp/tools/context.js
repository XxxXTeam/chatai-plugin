/**
 * 上下文管理工具
 * 对话上下文、群聊上下文等
 */

import { chatLogger as logger } from '../../core/utils/logger.js'
import { StandardBotApi } from '../../core/platform/index.js'
import { ForwardMessageParser } from '../../utils/messageParser.js'
import { resolveMemoryScope } from './memoryScope.js'

/** 引用链最大递归深度上限，防止 max_depth 传入超大值导致大量协议端调用 */
const MAX_REPLY_CHAIN_DEPTH = 10

export const contextTools = [
    {
        name: 'get_current_context',
        description: '获取当前会话的上下文信息',
        inputSchema: {
            type: 'object',
            properties: {}
        },
        handler: async (args, ctx) => {
            try {
                const e = ctx.getEvent()
                if (!e) {
                    return { success: false, error: '没有可用的会话上下文' }
                }

                const api = StandardBotApi.fromContext(ctx)

                return {
                    success: true,
                    is_group: !!e.group_id,
                    group_id: e.group_id || null,
                    user_id: e.user_id,
                    sender: {
                        nickname: e.sender?.nickname || '',
                        card: e.sender?.card || '',
                        role: e.sender?.role || 'member'
                    },
                    bot_id: api.getBotInfo().user_id || e.self_id,
                    message_id: e.message_id,
                    time: e.time
                }
            } catch (err) {
                return { success: false, error: `获取上下文失败: ${err.message}` }
            }
        }
    },

    {
        name: 'get_conversation_context',
        description: '获取当前对话的详细上下文信息',
        inputSchema: {
            type: 'object',
            properties: {}
        },
        handler: async (args, ctx) => {
            try {
                const { contextManager } = await import('../../services/llm/ContextManager.js')
                await contextManager.init()

                const e = ctx.getEvent()
                const userId = e?.user_id?.toString()
                const groupId = e?.group_id?.toString()

                if (!userId) {
                    return { success: false, error: '无法确定用户' }
                }

                const conversationId = contextManager.getConversationId(userId, groupId)
                const stats = await contextManager.getContextStats(conversationId)
                const isolation = contextManager.getIsolationMode()

                return {
                    success: true,
                    conversation_id: conversationId,
                    user_id: userId,
                    group_id: groupId,
                    is_group: !!groupId,
                    stats,
                    isolation_mode: isolation.description
                }
            } catch (err) {
                return { success: false, error: `获取上下文失败: ${err.message}` }
            }
        }
    },

    {
        name: 'clear_conversation',
        description: '清除当前对话历史，开始新会话',
        inputSchema: {
            type: 'object',
            properties: {
                confirm: { type: 'boolean', description: '确认清除，必须为true' }
            },
            required: ['confirm']
        },
        handler: async (args, ctx) => {
            try {
                if (args.confirm !== true) {
                    return { success: false, error: '需要确认清除操作' }
                }

                const { contextManager } = await import('../../services/llm/ContextManager.js')
                const historyManager = (await import('../../core/utils/history.js')).default
                const { presetManager } = await import('../../services/preset/PresetManager.js')
                await contextManager.init()

                const e = ctx.getEvent()
                const userId = e?.user_id?.toString()
                const groupId = e?.group_id?.toString()

                if (!userId) {
                    return { success: false, error: '无法确定用户' }
                }

                const conversationId = contextManager.getConversationId(userId, groupId)

                // 清除历史记录
                await historyManager.deleteConversation(conversationId)

                // 清除上下文状态
                await contextManager.cleanContext(conversationId)
                contextManager.clearSessionState(conversationId)
                contextManager.clearQueue(conversationId)

                // 清除群组缓存
                if (groupId) {
                    contextManager.clearGroupContextCache(groupId)
                }

                // 标记上下文已清除（防止后续请求仍携带旧上下文）
                presetManager.markContextCleared(conversationId)

                return {
                    success: true,
                    message: '对话历史已清除，新会话将开始',
                    conversation_id: conversationId
                }
            } catch (err) {
                return { success: false, error: `清除对话失败: ${err.message}` }
            }
        }
    },

    {
        name: 'get_reply_message',
        description: '获取被引用/回复的消息内容。支持获取引用链（如果被引用的消息也引用了其他消息）',
        inputSchema: {
            type: 'object',
            properties: {
                include_chain: { type: 'boolean', description: '是否获取引用链（被引用消息的引用），默认true' },
                max_depth: { type: 'number', description: '引用链最大深度，默认3' }
            }
        },
        handler: async (args, ctx) => {
            try {
                const e = ctx.getEvent()
                if (!e) {
                    return { success: false, error: '没有可用的会话上下文' }
                }

                if (!e.source && !e.reply_id) {
                    return {
                        success: true,
                        has_reply: false,
                        message: '当前消息没有引用其他消息'
                    }
                }

                const api = StandardBotApi.fromContext(ctx)
                const includeChain = args.include_chain !== false
                const maxDepth = Math.min(Math.max(Number(args.max_depth) || 3, 1), MAX_REPLY_CHAIN_DEPTH)

                /**
                 * 获取单条消息
                 * @param {string|number} [messageId] - 消息 ID
                 * @param {number} [seq] - 消息序号
                 * @param {Object} [options] - 选项
                 * @param {boolean} [options.allowEventReply=false] - 是否允许用 e.getReply() 兜底。
                 *   e.getReply() 不接受 messageId、只能取当前事件的直接引用，
                 *   在引用链递归中会反复返回第一层引用，因此仅顶层调用可以启用
                 * @returns {Promise<Object|null>} 消息对象；全部途径失败时返回 null
                 */
                const getMessage = async (messageId, seq, { allowEventReply = false } = {}) => {
                    if (messageId) {
                        try {
                            const message = await api.getMessage(
                                messageId,
                                /* 群聊事件同时带 group_id 与 user_id，StandardBotApi 不允许两者并存，只取群目标 */
                                e.group_id ? { groupId: e.group_id } : { userId: e.user_id }
                            )
                            if (message) return message
                        } catch {}
                    }
                    if (e.group_id && seq) {
                        try {
                            const history = await api.getHistory({ groupId: e.group_id, sequence: seq, count: 20 })
                            // 只接受 seq 精确命中的结果：原先的 history[history.length - 1] 兜底
                            // 会把群里最近的一条无关消息当作"被引用的消息"返回
                            const found = history?.find?.(m => {
                                const messageSequence = m.seq || m.message_seq || m.message_id
                                return api.isQQBot
                                    ? String(messageSequence) === String(seq)
                                    : Number(messageSequence) === Number(seq)
                            })
                            if (found) return found
                        } catch {}
                    }
                    if (allowEventReply && typeof e.getReply === 'function') {
                        try {
                            const eventReply = await e.getReply()
                            if (eventReply) return eventReply
                        } catch {}
                    }
                    logger.warn(
                        '[get_reply_message] 所有获取途径均未取到引用消息:',
                        `message_id=${messageId ?? 'null'}, seq=${seq ?? 'null'}, allowEventReply=${allowEventReply}`
                    )
                    return null
                }

                /**
                 * 提取消息文本内容，并展开合并转发资源。
                 */
                const extractContent = async msg => {
                    if (!msg) return ''
                    const data = msg.data || msg
                    const message = data.message || data.content
                    if (!Array.isArray(message)) return data.raw_message || ''

                    const parts = []
                    for (const segment of message) {
                        if (!segment) continue
                        const segmentData = segment.data && typeof segment.data === 'object' ? segment.data : segment
                        const type = segment.type || segmentData.type
                        let resid = segment.id || segment.resid || segmentData.id || segmentData.resid

                        if (type === 'json') {
                            try {
                                const jsonValue = segmentData.data || segment.data
                                const jsonData = typeof jsonValue === 'string' ? JSON.parse(jsonValue) : jsonValue
                                if (jsonData?.app === 'com.tencent.multimsg') {
                                    resid = jsonData.meta?.detail?.resid
                                }
                            } catch {}
                        }

                        if (
                            type === 'forward' ||
                            type === 'node' ||
                            type === 'long_msg' ||
                            (type === 'json' && resid)
                        ) {
                            try {
                                const parsed = await ForwardMessageParser.parse(
                                    e,
                                    resid ? { id: resid, resid } : segment,
                                    {
                                        extractProto: false,
                                        extractSerialized: false,
                                        maxDepth
                                    }
                                )
                                parts.push(
                                    parsed.success
                                        ? ForwardMessageParser.toReadableText(parsed)
                                        : type === 'long_msg'
                                          ? '[长消息]'
                                          : '[转发消息]'
                                )
                            } catch {
                                parts.push(type === 'long_msg' ? '[长消息]' : '[转发消息]')
                            }
                            continue
                        }

                        if (type === 'text') {
                            parts.push(segmentData.text || segment.text || '')
                        } else if (type === 'at') {
                            parts.push('@' + (segmentData.name || segmentData.qq || segment.qq || ''))
                        } else if (type === 'image') {
                            parts.push('[图片]')
                        } else if (type === 'face' || type === 'bface' || type === 'mface') {
                            parts.push('[表情]')
                        } else if (type === 'record' || type === 'audio') {
                            parts.push('[语音]')
                        } else if (type === 'video') {
                            parts.push('[视频]')
                        } else if (type === 'file') {
                            parts.push('[文件]')
                        } else if (type && type !== 'reply') {
                            parts.push('[' + type + ']')
                        }
                    }

                    return parts.join('').trim() || data.raw_message || ''
                }

                /**
                 * 检查消息是否也引用了其他消息
                 */
                const getReplyInfo = msg => {
                    if (!msg) return null
                    const data = msg.data || msg
                    // 检查 source
                    if (data.source) {
                        return { seq: data.source.seq, message_id: data.source.message_id }
                    }
                    // 检查消息段中的 reply
                    if (Array.isArray(data.message)) {
                        const replySeg = data.message.find(m => m.type === 'reply')
                        if (replySeg) {
                            return { message_id: replySeg.id || replySeg.data?.id }
                        }
                    }
                    return null
                }

                // 获取直接引用的消息
                const messageId = e.source?.message_id || e.reply_id
                const seq = e.source?.seq
                const replyMsg = await getMessage(messageId, seq, { allowEventReply: true })

                if (!replyMsg) {
                    return {
                        success: true,
                        has_reply: true,
                        error: '无法获取引用消息内容',
                        source_info: { message_id: messageId, seq }
                    }
                }

                const replyInfo = replyMsg.data || replyMsg
                const result = {
                    success: true,
                    has_reply: true,
                    reply: {
                        user_id: String(replyInfo.user_id || replyInfo.sender?.user_id || ''),
                        nickname: replyInfo.sender?.nickname || replyInfo.sender?.card || '',
                        content: await extractContent(replyMsg),
                        time: replyInfo.time,
                        message_id: replyInfo.message_id || messageId
                    }
                }

                // 获取引用链
                if (includeChain) {
                    const chain = []
                    // 记录已收录的消息标识，引用关系成环或协议端返回同一条消息时立即停止，避免链中出现重复项
                    const visited = new Set()
                    const rootKey = String(replyInfo.message_id || messageId || '')
                    if (rootKey) visited.add(rootKey)
                    let currentMsg = replyMsg
                    let depth = 0

                    while (depth < maxDepth) {
                        const nestedReply = getReplyInfo(currentMsg)
                        if (!nestedReply) break

                        const nestedMsg = await getMessage(nestedReply.message_id, nestedReply.seq)
                        if (!nestedMsg) break

                        const nestedInfo = nestedMsg.data || nestedMsg
                        const nestedKey = String(
                            nestedInfo.message_id || nestedReply.message_id || nestedReply.seq || ''
                        )
                        if (nestedKey && visited.has(nestedKey)) break
                        if (nestedKey) visited.add(nestedKey)

                        chain.push({
                            depth: depth + 1,
                            user_id: String(nestedInfo.user_id || nestedInfo.sender?.user_id || ''),
                            nickname: nestedInfo.sender?.nickname || nestedInfo.sender?.card || '',
                            content: await extractContent(nestedMsg),
                            time: nestedInfo.time,
                            message_id: nestedInfo.message_id
                        })

                        currentMsg = nestedMsg
                        depth++
                    }

                    if (chain.length > 0) {
                        result.reply_chain = chain
                        result.chain_depth = chain.length
                    }
                }

                return result
            } catch (err) {
                return { success: false, error: `获取引用消息失败: ${err.message}` }
            }
        }
    },

    {
        name: 'get_at_members',
        description: '获取当前消息中@的成员列表',
        inputSchema: {
            type: 'object',
            properties: {}
        },
        handler: async (args, ctx) => {
            try {
                const e = ctx.getEvent()
                if (!e) {
                    return { success: false, error: '没有可用的会话上下文' }
                }

                const botUin = StandardBotApi.fromContext(ctx).getBotInfo().user_id || e.self_id
                const atList = []
                for (const seg of e.message || []) {
                    if (seg.type === 'at') {
                        const qq = seg.qq || seg.data?.qq
                        const isBotSelf = String(qq) === String(botUin)
                        atList.push({
                            user_id: String(qq),
                            is_all: qq === 'all',
                            is_bot: isBotSelf,
                            text: seg.text || seg.data?.text || '',
                            ...(isBotSelf ? { tip: '此QQ为Bot本身' } : {})
                        })
                    }
                }

                return {
                    success: true,
                    count: atList.length,
                    at_list: atList
                }
            } catch (err) {
                return { success: false, error: `获取@列表失败: ${err.message}` }
            }
        }
    },

    {
        name: 'get_group_context',
        description: '获取群聊上下文信息（仅群聊有效）',
        inputSchema: {
            type: 'object',
            properties: {
                group_id: { type: 'string', description: '可选约束，必须与当前会话群一致' }
            }
        },
        handler: async (args, ctx) => {
            try {
                const { groupId, error } = resolveMemoryScope(ctx, args)
                if (error) return { success: false, error }
                if (!groupId) {
                    return { success: false, error: '仅限当前群聊' }
                }

                const { memoryManager } = await import('../../services/storage/MemoryManager.js')
                const context = await memoryManager.getGroupContext(groupId, { exactUserPrefix: true })

                return {
                    success: true,
                    group_id: groupId,
                    topics: context.topics?.slice(0, 10).map(t => t.content) || [],
                    relations: context.relations?.slice(0, 10).map(r => r.content) || [],
                    user_count: context.userInfos?.length || 0
                }
            } catch (err) {
                return { success: false, error: `获取群上下文失败: ${err.message}` }
            }
        }
    }
]
