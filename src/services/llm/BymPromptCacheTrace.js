import { createHash } from 'node:crypto'
import { logService } from '../stats/LogService.js'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

/**
 * 仅在最终 Responses payload 已构建、请求模板已应用后调用。
 * 白名单日志：不输出提示词、聊天、身份、图片、URL、headers 或凭据；不改变请求。
 * 专用日志复用 LogService 的大小/日期轮转，诊断失败不得影响聊天。
 */
export function traceBymResponsesPayload(payload, options = {}) {
    if (options.bymCacheTrace !== true) return
    try {
        const input = payload.input
        const messages = Array.isArray(input) ? input : []
        const systemMessages = messages.filter(item => item.role === 'system' || item.role === 'developer')
        const backgrounds = messages.filter(
            item =>
                item.role === 'user' &&
                Array.isArray(item.content) &&
                item.content.some(part => typeof part.text === 'string' && part.text.startsWith('【本轮群聊背景】'))
        )
        logService.write('bym-cache', 'BYM_CACHE_TRACE', {
            timestamp: new Date().toISOString(),
            model: payload.model,
            stream: payload.stream === true,
            conversationHash: hash(options.conversationId ?? null),
            systemHash: hash({ messages: systemMessages, instructions: payload.instructions ?? null }),
            instructionsHash: hash(payload.instructions ?? null),
            promptCacheKeyHash: hash(payload.prompt_cache_key ?? null),
            inputHash: hash(input ?? null),
            inputCount: messages.length,
            messageCount: messages.filter(item => item.role).length,
            systemMessages: systemMessages.filter(item => item.role === 'system').length,
            developerMessages: systemMessages.filter(item => item.role === 'developer').length,
            toolCount: Array.isArray(payload.tools) ? payload.tools.length : 0,
            backgroundMessages: backgrounds.length,
            backgroundChars: backgrounds.reduce(
                (sum, item) =>
                    sum +
                    item.content.reduce(
                        (count, part) => count + (typeof part.text === 'string' ? part.text.length : 0),
                        0
                    ),
                0
            )
        })
    } catch {
        // 不记录异常本身：序列化或日志故障也不能泄露请求材料。
    }
}
