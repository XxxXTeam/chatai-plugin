import {
    registerFromChaiteConverter,
    registerFromChaiteToolConverter,
    registerIntoChaiteConverter
} from '../../utils/converter.js'
import { toOpenAIChatTool, normalizeAnyToolCallId } from '../tooling.js'

/**
 * 归一化工具调用 ID 为字符串。
 * assistant 侧 tool_calls[].id 与 tool 侧 tool_call_id 都朝外发送，
 * OpenAI 兼容端点要求二者必须是字符串；统一在出口 String 化，
 * 数字 id 不再透传（否则触发 400 pydantic 校验 / 500 Go unmarshal 失败）。
 * @param {*} toolCallId - 上游工具调用 ID
 * @returns {string} 归一化后的字符串 ID
 */
function normalizeToolCallId(toolCallId) {
    return normalizeAnyToolCallId(toolCallId)
}

function parseToolArguments(args, fallbackKey = 'input', warnOnFallback = true) {
    if (args === undefined || args === null) return {}
    if (typeof args !== 'string') return args || {}

    try {
        return JSON.parse(args)
    } catch (e) {
        let fixed = args.trim()
        const openBraces = (fixed.match(/\{/g) || []).length
        const closeBraces = (fixed.match(/\}/g) || []).length
        const openBrackets = (fixed.match(/\[/g) || []).length
        const closeBrackets = (fixed.match(/\]/g) || []).length
        if (/:\s*\d+$/.test(fixed) || /:\s*"[^"]*$/.test(fixed)) {
            if (/:\s*"[^"]*$/.test(fixed)) {
                fixed += '"'
            }
        }
        for (let i = 0; i < openBrackets - closeBrackets; i++) {
            fixed += ']'
        }
        for (let i = 0; i < openBraces - closeBraces; i++) {
            fixed += '}'
        }

        try {
            return JSON.parse(fixed)
        } catch {
            if (warnOnFallback) {
                console.warn('[OpenAI Converter] 解析 arguments 失败:', args, e.message)
            }
            return { [fallbackKey]: args }
        }
    }
}

/**
 * Convert Chaite IMessage to OpenAI format
 */
registerFromChaiteConverter('openai', source => {
    switch (source.role) {
        case 'assistant': {
            const content = source.content || []
            const text = Array.isArray(content)
                ? content
                      .filter(t => t && t.type === 'text')
                      .map(t => t.text)
                      .join('')
                : ''

            const hasToolCalls = source.toolCalls && source.toolCalls.length > 0
            const msg = {
                role: 'assistant',
                content: text || (hasToolCalls ? null : '')
            }
            if (hasToolCalls) {
                msg.tool_calls = source.toolCalls.map(t => {
                    const toolCall = {
                        id: normalizeToolCallId(t.id),
                        type: t.type || 'function',
                        function: {
                            arguments:
                                typeof t.function.arguments === 'string'
                                    ? t.function.arguments
                                    : JSON.stringify(t.function.arguments),
                            name: t.function.name
                        }
                    }
                    // 保留 Gemini thought_signature（OpenAI 兼容模式）
                    if (t.thought_signature || t.extra_content?.google?.thought_signature) {
                        toolCall.extra_content = {
                            google: {
                                thought_signature: t.thought_signature || t.extra_content.google.thought_signature
                            }
                        }
                    }
                    return toolCall
                })
            }

            return msg
        }
        case 'user': {
            // Handle null/undefined content
            const userContent = source.content || []
            if (!Array.isArray(userContent) || userContent.length === 0) {
                return { role: 'user', content: '' }
            }

            // Check if content is simple text only (for better compatibility with proxy APIs)
            const isSingleText = userContent.length === 1 && userContent[0].type === 'text'

            // For simple text-only messages, use string format for better compatibility
            if (isSingleText) {
                return {
                    role: 'user',
                    content: userContent[0].text
                }
            }

            // For multimodal content or multiple text items, use array format
            return {
                role: 'user',
                content: userContent
                    .map(t => {
                        switch (t.type) {
                            case 'text':
                                return { type: 'text', text: t.text }
                            case 'audio':
                                return {
                                    type: 'input_audio',
                                    input_audio: { data: t.data, format: t.format }
                                }
                            case 'image':
                                // 支持base64和URL
                                return {
                                    type: 'image_url',
                                    image_url: {
                                        url:
                                            t.image.startsWith('http') || t.image.startsWith('data:')
                                                ? t.image
                                                : `data:image/jpeg;base64,${t.image}`
                                    }
                                }
                            case 'image_url':
                                // 直接传递 image_url 类型（来自 messageParser）
                                return {
                                    type: 'image_url',
                                    image_url: { url: t.image_url?.url || t.url || '' }
                                }
                            case 'video_info':
                                // 视频信息转为文本描述（大多数API不支持视频）
                                return {
                                    type: 'text',
                                    text: `[视频${t.name ? ':' + t.name : ''} URL:${t.url || ''}]`
                                }
                            default:
                                // 未知类型跳过
                                console.warn('[OpenAI Converter] 未知的content类型:', t.type)
                                return null
                        }
                    })
                    .filter(Boolean) // 过滤掉null
            }
        }
        case 'tool': {
            const toolMsgs = source.content.map(tcr => {
                // Gemini API 要求 tool result 必须包含 name 字段，不能为空
                // 优先从 tcr.name 获取，其次从 tool_call_id 推断，最后使用默认值
                let toolName = tcr.name
                if (!toolName && tcr.tool_call_id) {
                    // 尝试从 tool_call_id 中提取工具名（某些格式如 call_xxx_toolname）
                    const match = String(tcr.tool_call_id).match(/(?:call_)?(?:[a-zA-Z0-9]+_)?(.+)$/)
                    if (match && match[1] && !match[1].startsWith('call')) {
                        toolName = match[1]
                    }
                }
                // 确保 name 不为空（Gemini API 强制要求）
                toolName = toolName || 'tool_result'

                // OpenAIClient.js:176-195 的清理/匹配逻辑按值比较 Set 成员，
                // tool role 消息的 tool_call_id 必须与 assistant 侧 tool_calls[].id 一一对应。
                // 参与比较前统一为字符串，避免数字型 id 导致配对失败或类型错误
                const toolCallId =
                    tcr.tool_call_id === undefined || tcr.tool_call_id === null || tcr.tool_call_id === ''
                        ? ''
                        : String(tcr.tool_call_id)

                return {
                    role: 'tool',
                    tool_call_id: toolCallId,
                    content: tcr.content,
                    name: toolName
                }
            })
            return toolMsgs
        }
        case 'system': {
            // Handle system messages
            const systemContent = source.content || []
            const systemText = Array.isArray(systemContent)
                ? systemContent
                      .filter(t => t && t.type === 'text')
                      .map(t => t.text)
                      .join('\n')
                : typeof systemContent === 'string'
                  ? systemContent
                  : ''
            return {
                role: 'system',
                content: systemText
            }
        }
        case 'developer': {
            // Handle developer messages (for thinking models)
            const devContent = source.content || []
            const devText = Array.isArray(devContent)
                ? devContent
                      .filter(t => t && t.type === 'text')
                      .map(t => t.text)
                      .join('\n')
                : typeof devContent === 'string'
                  ? devContent
                  : ''
            return {
                role: 'developer',
                content: devText
            }
        }
        default: {
            throw new Error(`Unknown role: ${source.role}`)
        }
    }
})

/**
 * Convert OpenAI format to Chaite IMessage
 */
registerIntoChaiteConverter('openai', (msg, { suppressToolArgumentWarnings = false } = {}) => {
    switch (msg.role) {
        case 'assistant': {
            const content = msg.content
                ? Array.isArray(msg.content)
                    ? msg.content
                    : [{ type: 'text', text: msg.content }]
                : []

            const contents = []

            // 处理 reasoning_content 字段（思考内容）
            if (msg.reasoning_content) {
                contents.push({
                    type: 'reasoning',
                    text: msg.reasoning_content
                })
            }

            // 处理普通 content
            contents.push(
                ...content.map(t => {
                    let text = t.type === 'text' ? t.text : t.refusal || ''
                    // 去除首行换行符（某些模型会在回复开头添加换行）
                    if (typeof text === 'string') {
                        text = text.replace(/^[\r\n]+/, '')
                    }
                    return { type: 'text', text }
                })
            )
            let toolCalls = undefined
            if (msg.tool_calls && msg.tool_calls.length > 0) {
                toolCalls = msg.tool_calls.map(t => {
                    let args = t.function?.arguments ?? t.custom?.input
                    args = parseToolArguments(args, 'input', !t.custom && !suppressToolArgumentWarnings)
                    const toolCall = {
                        id: normalizeToolCallId(t.id),
                        type: 'function',
                        function: {
                            name: t.function?.name || t.custom?.name,
                            arguments: args
                        }
                    }
                    if (t.extra_content?.google?.thought_signature) {
                        toolCall.thought_signature = t.extra_content.google.thought_signature
                        toolCall.extra_content = t.extra_content
                    }
                    return toolCall
                })
            }

            return {
                role: 'assistant',
                content: contents,
                toolCalls
            }
        }
        case 'user': {
            if (typeof msg.content === 'string') {
                return {
                    role: 'user',
                    content: [{ type: 'text', text: msg.content }]
                }
            }
            return {
                role: 'user',
                content: msg.content?.map(t => {
                    switch (t.type) {
                        case 'image_url':
                            return { type: 'image', image: t.image_url.url }
                        case 'text':
                            return { type: 'text', text: t.text }
                        case 'input_audio':
                            return { type: 'audio', data: t.input_audio.data, format: t.input_audio.format || 'mp3' }
                    }
                })
            }
        }
        case 'system': {
            return {
                role: 'system',
                content:
                    typeof msg.content === 'string'
                        ? [{ type: 'text', text: msg.content }]
                        : msg.content?.map(t => ({
                              type: 'text',
                              text: t.text
                          }))
            }
        }
        case 'tool': {
            return {
                role: 'tool',
                content: [
                    {
                        type: 'tool',
                        tool_call_id: msg.tool_call_id,
                        content: typeof msg.content === 'string' ? msg.content : msg.content[0]?.text || ''
                    }
                ]
            }
        }
        case 'developer': {
            return {
                role: 'developer',
                content:
                    typeof msg.content === 'string'
                        ? [{ type: 'text', text: msg.content }]
                        : msg.content?.map(t => ({
                              type: 'text',
                              text: t.text
                          }))
            }
        }
        default: {
            throw new Error('not implemented yet')
        }
    }
})

/**
 * Convert Chaite Tool to OpenAI format
 */
registerFromChaiteToolConverter('openai', tool => {
    return toOpenAIChatTool(tool)
})

export {}
