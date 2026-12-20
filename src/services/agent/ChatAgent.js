import { chatLogger } from '../../core/utils/logger.js'
const logger = chatLogger
import { LlmService } from '../llm/LlmService.js'
import { channelManager } from '../llm/ChannelManager.js'
import { contextManager, buildGroupEnvironmentPrompt, AUTO_CLEAN_NOTICE } from '../llm/ContextManager.js'
import { presetManager } from '../preset/PresetManager.js'
import { memoryManager } from '../storage/MemoryManager.js'
import { memoryService } from '../memory/MemoryService.js'
import { statsService } from '../stats/StatsService.js'
import { getScopeManager } from '../scope/ScopeManager.js'
import { databaseService } from '../storage/DatabaseService.js'
import { mcpManager } from '../../mcp/McpManager.js'
import { imageService } from '../media/ImageService.js'
import { setToolContext } from '../../core/utils/toolAdapter.js'
import historyManager from '../../core/utils/history.js'
import config from '../../../config/config.js'
import { enforceMaxCharacters } from '../../utils/common.js'
import { SkillsAgent, convertMcpTools } from './SkillsAgent.js'
import { resolveConfiguredToolChoice } from '../tools/ToolChoiceService.js'
import { resolveThinkingOptions as resolveConfiguredThinkingOptions } from '../llm/ThinkingOptions.js'
import { resolveChannelSystemPrompt } from '../llm/SystemPromptConfig.js'
import { resolveClientTemperature, resolveTemperature } from '../llm/TemperatureResolver.js'
import { attachToolMetadata } from '../../core/adapters/tooling.js'
import { applySkillToolConstraints, getSkillToolConstraints } from '../skills/SkillToolConstraints.js'
import { resolveToolPermission } from '../tools/ToolPermission.js'
import { getToolSearchSettings } from '../search/SearchSettings.js'
import { sendSegmentedMessage } from '../../utils/messageSegment.js'
import { delegateRequest } from '../llm/LlmDelegator.js'
/**
 * 工具使用原则。
 * 无论是否能从 skills.yaml 读到分组，这套判断标准都相同，
 * 因此由两种模式共用，避免分组不可用时模型拿到一份被削弱的规则。
 * @constant {string}
 */
const TOOL_USAGE_PRINCIPLES = `【工具使用原则】
- 涉及实时或可变数据（当前时间、日期、天气、群资料、群成员、用户资料、消息记录、新闻、价格、热搜等）时，必须先调用对应工具取到最新数据再回答，严禁凭训练数据或印象直接作答
- 关于「当前用户」「当前群」「本机器人」的一切事实（昵称、权限、群规、历史消息、彼此关系、记忆等），只能来自工具返回与上下文；不知道就查，查不到就明确说明，禁止编造
- 需要执行动作（发消息、禁言、踢人、发图、搜索、保存等）时，直接调用工具完成，不要用文字描述替代执行
- 工具调用失败时：简短说明失败原因，可换一个相关工具再试一次；绝对不要假装成功，也不要展示虚构的返回结果
- 只有纯闲聊、自由创作、情感陪伴、观点讨论这类不需要外部数据的场景，才可不调用工具直接回复
- 一次回答可以连续调用多个工具：先搜集完整数据，再基于真实返回作答`

/**
 * 记忆工具使用说明。
 * 仅在对应工具确实已加载时注入，避免提示模型调用当前不存在的工具。
 * @constant {string}
 */
const MEMORY_TOOL_GUIDE = `【记忆管理】
- 回答任何涉及「你对我/对本群知道什么」「我之前说过什么」的问题前，必须先调用 get_user_memories 或 search_user_memory 查询，拿到真实记忆再回答，不要凭空作答
- 用户透露个人信息（名字、生日、喜好、位置、职业等），或你判断某条信息值得长期记住时，主动调用 save_user_memory 保存；用户明确说“记住”“别忘了”时，必须调用 save_user_memory
- 保存前可先查询已有记忆：内容相同或已存在时不要重复保存，避免记忆冗余
- 用户纠正此前说过的信息时，用 update_user_memory 更新对应记忆，而不是再存一条新的；用户明确表示某条记忆作废时，用 delete_user_memory 删除`

/**
 * 知识图谱工具使用说明。
 * 仅在 kg_* 工具确实已加载时注入，避免提示模型调用当前不存在的工具。
 * @constant {string}
 */
const KNOWLEDGE_GRAPH_TOOL_GUIDE = `【知识图谱维护】
- 对话中确认了用户/群成员之间的事实（身份、关系、喜好、事件等）时，主动用 kg_save_entity / kg_save_relation 写入图谱；发现新事实就写，不要等用户要求
- 回答涉及"你和谁是什么关系""之前说过什么""群里有哪些人物/话题"这类结构性问题前，先用 kg_get_knowledge / kg_search_entities / kg_list_entities 查询，不要凭空作答
- 用户纠正或推翻之前的说法时，用 kg_update_entity 更新对应实体，不要新建重复节点；用户明确表示某信息作废时，用 kg_delete_entity 删除`

/**
 * 工具延迟加载说明。
 * 仅在 tool_search 确实已暴露时注入，提示模型先检索再调用。
 * @constant {string}
 */
const TOOL_SEARCH_GUIDE = `【工具检索】
- 当前只加载了常用核心工具，其余工具需要先调用 tool_search 检索，命中后会自动加载，下一轮即可直接调用
- 需要某个具体能力（例如群管理、绘图、GitHub、定时提醒、知识图谱）但当前没有对应工具时，先用简短关键词调用 tool_search，不要直接回答"没有这个功能"
- tool_search 支持中文描述，例如"禁言成员""生成图片""查我的记忆"；一次没搜到就换更短的关键词再试
- 已加载的工具会直接出现在工具列表中，正常调用即可，无需重复检索`

/** 记忆相关工具名，用于判断是否需要注入 MEMORY_TOOL_GUIDE */
const MEMORY_TOOL_NAMES = [
    'save_user_memory',
    'get_user_memories',
    'search_user_memory',
    'update_user_memory',
    'delete_user_memory'
]

/** 知识图谱相关工具名，用于判断是否需要注入 KNOWLEDGE_GRAPH_TOOL_GUIDE */
const KNOWLEDGE_GRAPH_TOOL_NAMES = [
    'kg_get_knowledge',
    'kg_list_entities',
    'kg_search_entities',
    'kg_save_entity',
    'kg_update_entity',
    'kg_delete_entity',
    'kg_entity_history',
    'kg_entity_relations',
    'kg_save_relation',
    'kg_delete_relation',
    'kg_query_subgraph',
    'kg_stats'
]

let _scopeManager = null
async function ensureScopeManager() {
    if (!_scopeManager) {
        if (!databaseService.initialized) {
            await databaseService.init()
        }
        _scopeManager = getScopeManager(databaseService)
        await _scopeManager.init()
    }
    return _scopeManager
}

/**
 * @example
 * ```js
 * const agent = await createChatAgent({ event: e })
 * const result = await agent.chat('你好')
 *
 * const result = await chatAgent.sendMessage({
 *   userId: '123456',
 *   message: '你好',
 *   event: e
 * })
 * ```
 */
export class ChatAgent {
    constructor(options = {}) {
        this.event = options.event || null
        this.bot = options.bot || options.event?.bot || global.Bot
        this.userId = options.userId || options.event?.user_id?.toString()
        this.groupId = options.groupId || options.event?.group_id?.toString()
        this.presetId = options.presetId || null
        this.model = options.model || null
        this.enableSkills = options.enableSkills !== false
        this.stream = options.stream || false
        this.debugMode = options.debugMode || false
        this.userPermission = resolveToolPermission(options)

        this.skillsAgent = null
        this.conversationId = null
        this.initialized = false
    }

    /**
     * 初始化代理
     */
    async init() {
        if (this.initialized) return this

        await contextManager.init()
        await presetManager.init()
        await channelManager.init()
        await mcpManager.init()

        // 确定会话ID
        const cleanUserId = this.userId == null ? this.userId : String(this.userId)

        this.conversationId = this.groupId
            ? `group:${this.groupId}`
            : contextManager.getConversationId(cleanUserId, null)

        // 初始化技能代理
        if (this.enableSkills) {
            this.skillsAgent = new SkillsAgent({
                event: this.event,
                bot: this.bot,
                userId: this.userId,
                groupId: this.groupId,
                presetId: this.presetId || 'default',
                userPermission: this.userPermission
            })
            await this.skillsAgent.init()
        }

        this.initialized = true
        return this
    }

    /**
     * 发送消息
     *
     * @param {Object} options - 消息选项
     * @returns {Promise<Object>} 响应结果
     */
    async sendMessage(options) {
        try {
            return await this._sendMessageImpl(options)
        } catch (error) {
            // 错误时自动清理
            const autoCleanConfig = config.get('features.autoCleanOnError')
            if (autoCleanConfig?.enabled === true) {
                await this._handleAutoClean(options, error)
            }
            throw error
        }
    }

    /**
     * 简化的对话方法
     */
    async chat(input, options = {}) {
        if (!this.initialized) await this.init()

        const message = typeof input === 'string' ? input : input.text || ''
        const images = input.images || options.images || []

        return await this.sendMessage({
            userId: this.userId,
            groupId: this.groupId,
            message,
            images,
            event: this.event,
            model: options.model || this.model,
            presetId: options.presetId || this.presetId,
            debugMode: options.debugMode || this.debugMode,
            stream: options.stream || this.stream,
            disableTools: !this.enableSkills,
            ...options
        })
    }

    /**
     * sendMessage 核心实现
     */
    async _sendMessageImpl(options) {
        const {
            userId,
            message,
            images = [],
            model,
            stream = false,
            preset,
            presetId,
            adapterType,
            event,
            debugMode = false,
            prefixPersona = null,
            disableTools = false,
            skipHistory = false,
            skipPersona = false,
            temperature: overrideTemperature,
            maxTokens: overrideMaxTokens
        } = options

        // 调试信息
        const debugInfo = debugMode
            ? {
                  request: {},
                  response: {},
                  context: {},
                  toolCalls: [],
                  timing: { start: Date.now() },
                  channel: {},
                  memory: {},
                  knowledge: {},
                  preset: {},
                  scope: {}
              }
            : null

        if (!userId) {
            throw new Error('userId is required')
        }

        // 初始化服务
        await contextManager.init()
        await mcpManager.init()

        const groupId = options.groupId || event?.group_id || null
        const pureUserId = String(event?.user_id ?? userId).trim()
        const cleanUserId = pureUserId

        // 确定会话ID
        let conversationId
        if (groupId) {
            // 群聊：始终使用共享上下文
            conversationId = `group:${groupId}`
        } else {
            conversationId = contextManager.getConversationId(cleanUserId, null)
        }

        // 构建消息内容
        const messageContent = await this._buildMessageContent(message, images)

        const userMessage = {
            role: 'user',
            content: messageContent,
            sender: event?.sender
                ? {
                      user_id: event.user_id || event.sender.user_id,
                      nickname: event.sender.nickname || '用户',
                      card: event.sender.card || '',
                      role: event.sender.role || 'member'
                  }
                : { user_id: userId, nickname: '用户', card: '', role: 'member' },
            timestamp: Date.now(),
            source_type: groupId ? 'group' : 'private',
            ...(groupId && { group_id: groupId })
        }

        // 获取历史记录
        const historyLimit = config.get('context.autoContext.maxHistoryMessages') || 30
        let history = skipHistory ? [] : await contextManager.getContextHistory(conversationId, historyLimit)

        // 检查是否是结束对话后的新会话，如果是则清空历史（防止旧上下文传递）
        if (presetManager.isContextCleared(conversationId)) {
            history = []
            logger.debug(`[ChatAgent] 检测到结束对话标记，清空历史上下文: ${conversationId}`)
        }

        // 获取作用域配置
        const scopeConfig = await this._getScopeConfig(groupId, cleanUserId, event)
        const { scopePresetId, scopeModelId, scopeFeatures } = scopeConfig

        // 确定预设
        await presetManager.init()
        const effectivePresetId =
            presetId || preset?.id || scopePresetId || config.get('llm.defaultChatPresetId') || 'default'
        const currentPreset = preset || presetManager.get(effectivePresetId)
        const userPermission = resolveToolPermission({
            event,
            userId: cleanUserId || this.userId,
            userPermission: this.userPermission
        })
        if (this.enableSkills) {
            const agentNeedsRebuild =
                !this.skillsAgent ||
                this.skillsAgent.presetId !== effectivePresetId ||
                String(this.skillsAgent.groupId || '') !== String(groupId || this.groupId || '') ||
                String(this.skillsAgent.userId || '') !== String(cleanUserId || this.userId || '') ||
                this.skillsAgent.userPermission !== userPermission
            if (agentNeedsRebuild) {
                this.skillsAgent = new SkillsAgent({
                    event,
                    bot: this.bot,
                    userId: cleanUserId || this.userId,
                    groupId: groupId || this.groupId,
                    presetId: effectivePresetId,
                    userPermission
                })
                await this.skillsAgent.init()
            }
        }

        // 确定是否启用工具
        const presetEnableTools = currentPreset?.tools?.enableBuiltinTools !== false
        const scopeToolsEnabled = scopeFeatures.toolsEnabled !== false
        const globalToolApprovalMode = config.get('builtinTools.approvalMode') || 'auto'
        const presetToolApprovalMode = currentPreset?.tools?.toolApprovalMode || currentPreset?.toolApprovalMode
        const toolApprovalMode = scopeFeatures.toolApprovalMode || presetToolApprovalMode || globalToolApprovalMode
        const toolsAllowed = !disableTools && presetEnableTools && scopeToolsEnabled && toolApprovalMode !== 'ask'

        // 加载工具（支持 ToolGroupManager 分组调度）
        let allTools = []
        const skillToolConstraints = getSkillToolConstraints({ message })
        if (toolsAllowed && this.skillsAgent) {
            // 从 SkillsConfig 获取 dispatch 配置（优先），回退到 config.get
            const dispatchConfig = this._getDispatchConfig()
            const dispatchEnabled = dispatchConfig.enabled === true

            if (dispatchEnabled && typeof message === 'string') {
                // 使用 ToolGroupManager 分组调度
                allTools = await this._dispatchTools(message, event, dispatchConfig, {
                    presetId: effectivePresetId,
                    groupId: groupId || this.groupId,
                    userId: cleanUserId || this.userId,
                    userPermission
                })
            }

            // 回退：调度未启用或调度返回空 -> 使用全量工具
            if (allTools.length === 0 && !dispatchEnabled) {
                allTools = this.skillsAgent.getExecutableSkills()
            }
            allTools = applySkillToolConstraints(allTools, skillToolConstraints)
            logger.debug(`[ChatAgent] 加载技能: ${allTools.length}个${dispatchEnabled ? ' (调度模式)' : ''}`)
        }

        // 确定模型
        let llmModel =
            model || scopeFeatures.chatModel || scopeModelId || config.get('llm.models.chat') || LlmService.getModel()
        if (!model && currentPreset?.model?.trim()) {
            llmModel = currentPreset.model.trim()
        }

        if (!llmModel) {
            throw new Error('未配置模型')
        }

        // 设置工具上下文
        if (event) {
            setToolContext({ event, bot: event.bot || globalThis.Bot })
        }

        // 获取渠道（支持群独立渠道）
        await channelManager.init()
        let channel = null
        let channelSource = 'global'

        if (groupId) {
            try {
                const sm = await ensureScopeManager()
                const groupChannelConfig = await sm.getGroupChannelConfig(String(groupId))
                const resolved = channelManager.resolveGroupChannel(groupChannelConfig, llmModel, groupId)

                if (resolved.source === 'forbidden') {
                    throw new Error('本群已禁用全局模型但未配置独立渠道，请在管理面板中配置群独立渠道后使用')
                }

                if (resolved.channel) {
                    channel = resolved.channel
                    channelSource = resolved.source
                    llmModel = resolved.model
                }
            } catch (e) {
                if (e.message.includes('禁用全局模型')) throw e
                logger.debug(`[ChatAgent] 获取群独立渠道失败: ${e.message}`)
            }
        }

        if (!channel) {
            channel = channelManager.getBestChannel(llmModel)
        }

        if (!channel) {
            throw new Error(`未找到可用的渠道，请检查模型配置: ${llmModel}`)
        }
        const resolveToolChoiceForChannel = targetChannel => {
            if (!toolsAllowed) return { type: 'none' }
            return resolveConfiguredToolChoice({
                requestOptions: options,
                preset: currentPreset,
                channel: targetChannel
            })
        }
        const configuredToolChoice = resolveToolChoiceForChannel(channel)

        // 收集渠道调试信息
        if (debugInfo && channel) {
            debugInfo.channel = {
                id: channel.id,
                name: channel.name,
                adapterType: channel.adapterType,
                baseUrl: channel.baseUrl,
                source: channelSource
            }
        }

        // 构建系统提示
        let systemPrompt = await this._buildSystemPrompt({
            event,
            userId,
            groupId,
            cleanUserId,
            preset: currentPreset,
            presetId: effectivePresetId,
            prefixPersona,
            skipPersona,
            debugInfo
        })

        // 添加记忆上下文
        if (config.get('memory.enabled') && !skipPersona) {
            systemPrompt = await this._addMemoryContext(
                systemPrompt,
                userId,
                message,
                event,
                groupId,
                cleanUserId,
                debugInfo
            )
            systemPrompt = await this._addKnowledgeGraphContext(systemPrompt, groupId, cleanUserId, debugInfo)
        }

        // 添加知识库上下文
        systemPrompt = await this._addKnowledgeContext(
            systemPrompt,
            prefixPersona ? prefixPersona : effectivePresetId,
            debugInfo
        )

        // 添加群聊环境信息
        if (groupId) {
            systemPrompt = this._addGroupContext(systemPrompt, groupId, event, userId)
        }

        // 添加真实 SKILL.md 文档技能说明
        const skillDocumentInstructions = global.chatAiSkillsLoader?.getSkillDocumentInstructions?.({
            message
        })
        if (!skipPersona && skillDocumentInstructions) {
            systemPrompt += '\n\n' + skillDocumentInstructions
            logger.debug(`[ChatAgent] 已添加 SKILL.md 文档技能指令 (${skillDocumentInstructions.length} 字符)`)
        }

        // 给工具注入 skills 分组标签，让模型从 description 识别工具类别
        const taggedTools = this._tagToolsWithSkillGroup(allTools)

        /*
         * 工具延迟加载：开启后只暴露核心工具 + tool_search。
         * 模型通过 tool_search 检索其余工具，命中后由工具本身把完整 schema 注入 client.tools。
         * tool_search 不可用（例如工具类别被禁用）时退回全量暴露，避免模型完全无法发现工具。
         */
        const toolSearchSettings = getToolSearchSettings()
        let exposedTools = taggedTools
        let toolSearchState = null
        if (toolSearchSettings.enabled && taggedTools.length > 0) {
            const toolByName = new Map()
            for (const tool of taggedTools) {
                const name = tool.function?.name || tool.name
                if (name && !toolByName.has(name)) toolByName.set(name, tool)
            }
            if (toolByName.has('tool_search')) {
                const coreNames = new Set(toolSearchSettings.coreTools)
                coreNames.add('tool_search')
                const coreTools = []
                for (const [name, tool] of toolByName) {
                    if (coreNames.has(name)) coreTools.push(tool)
                }
                exposedTools = coreTools
                toolSearchState = {
                    candidates: taggedTools,
                    loaded: new Set(coreTools.map(tool => tool.function?.name || tool.name)),
                    maxResults: toolSearchSettings.maxResults,
                    autoLoad: toolSearchSettings.autoLoad
                }
                logger.debug(`[ChatAgent] 工具延迟加载: 暴露 ${coreTools.length}/${taggedTools.length} 个核心工具`)
            } else {
                logger.warn('[ChatAgent] 已开启工具延迟加载，但 tool_search 不可用，退回全量工具')
            }
        } else {
            /*
             * 未开启延迟加载时全量工具已直接暴露，tool_search 没有任何可补充的内容。
             * 它的描述会告诉模型“当前只加载了核心工具，其余需要检索”，与实际情况相反，
             * 会诱导模型做一次无意义的检索（真实案例：模型反复调用后报“没有可检索的工具”）。
             */
            exposedTools = taggedTools.filter(tool => (tool.function?.name || tool.name) !== 'tool_search')
        }

        // 添加工具能力提示词（当有工具可用时）
        if (exposedTools.length > 0) {
            systemPrompt = this._addToolPrompt(systemPrompt, exposedTools)
        }

        // 过滤历史
        let validHistory = history.filter(msg => {
            if (msg.role === 'assistant') {
                if (!msg.content || msg.content.length === 0) return false
                if (Array.isArray(msg.content) && msg.content.every(c => !c.text?.trim())) return false
            }
            return true
        })

        // 构建消息列表
        const baseSystemPrompt = systemPrompt
        const resolveChannelPrompt = targetChannel => resolveChannelSystemPrompt(baseSystemPrompt, targetChannel)
        let messages = []
        const channelPromptState = resolveChannelPrompt(channel)
        systemPrompt = channelPromptState.systemPrompt
        if (systemPrompt?.trim()) {
            messages.push({ role: 'system', content: [{ type: 'text', text: systemPrompt }] })
        }
        messages.push(...validHistory, userMessage)

        // 创建客户端
        const clientOptions = await this._buildClientOptions({
            model: llmModel,
            channel,
            adapterType,
            event,
            presetId: effectivePresetId,
            tools: exposedTools,
            toolSearchState,
            preset: currentPreset,
            toolChoice: configuredToolChoice,
            userPermission
        })

        const client = await LlmService.createClient(clientOptions)

        // 请求参数
        const channelAdvanced = channel?.advanced || {}
        const channelLlm = channelAdvanced.llm || {}

        /* 字符上限检查 */
        const maxCharacters = channelLlm.maxCharacters || 0
        enforceMaxCharacters(messages, maxCharacters, 'ChatAgent')
        const channelStreaming = channelAdvanced.streaming || {}
        const resolveThinkingOptions = targetChannel =>
            resolveConfiguredThinkingOptions({
                requestOptions: options,
                preset: currentPreset,
                channel: targetChannel
            })
        const thinkingOptions = resolveThinkingOptions(channel)
        const presetParams = currentPreset?.modelParams || {}

        // 应用模型映射/重定向
        const modelMapping = channel
            ? channelManager.getActualModel(channel.id, llmModel)
            : { actualModel: llmModel, mapped: false }
        const actualModel = modelMapping.actualModel
        if (modelMapping.mapped) {
            logger.info(`[ChatAgent] 模型重定向: ${llmModel} -> ${actualModel} (渠道: ${channel?.name})`)
        }

        /* 温度优先级：模型级覆盖 > 渠道覆盖(禁用/固定) > 调用方 > 渠道默认 > 预设 > 0.7 */
        const { temperature: resolvedTemperature } = resolveTemperature({
            actualModel,
            requestOptions: { temperature: overrideTemperature },
            preset: currentPreset,
            channel
        })

        const requestOptions = {
            model: actualModel,
            maxToken: overrideMaxTokens ?? channelLlm.maxTokens ?? presetParams.max_tokens ?? 4000,
            temperature: resolvedTemperature,
            topP: channelLlm.topP ?? presetParams.top_p,
            conversationId,
            systemOverride: systemPrompt,
            systemPromptConfig: channelPromptState.systemPromptConfig,
            stream: stream || channelStreaming.enabled === true,
            disableHistoryRead: skipHistory,
            prebuiltHistory: validHistory,
            historyLimit,
            ...thinkingOptions,
            event,
            presetId: effectivePresetId,
            userPermission,
            groupId,
            userId: cleanUserId || userId,
            toolApprovalMode,
            ...(configuredToolChoice ? { toolChoice: configuredToolChoice } : {}),
            ...(options.tool_choice !== undefined ? { tool_choice: options.tool_choice } : {}),
            ...(options.responsesToolChoice !== undefined ? { responsesToolChoice: options.responsesToolChoice } : {}),
            ...(options.responseToolChoice !== undefined ? { responseToolChoice: options.responseToolChoice } : {}),
            // 中间句回传：模型带工具调用且同时输出文本时，先回给用户
            // （与 ChatService 主路径同语义）；回调随 requestOptions 一起传播，
            // 备选模型/换渠道重建的客户端无需重复接线
            ...(event?.reply
                ? {
                      onMessageWithToolCall: async data => {
                          if (!data?.isIntermediate) return
                          const text = (data.intermediateText || '').trim()
                          if (!text) return
                          try {
                              // 中间插话统一走语义分段发送，避免模型残留段被打成一句一句
                              await sendSegmentedMessage(event, text, {
                                  quote: true,
                                  shortLimit: 100,
                                  foldLimit: 800
                              })
                          } catch (err) {
                              logger.debug('[ChatAgent] 中间消息回复失败:', err.message)
                          }
                      }
                  }
                : {})
        }

        logger.info(`[ChatAgent] 模型: ${llmModel}, 工具: ${allTools.length}个`)

        // 发送请求（带回退）
        const requestStartTime = Date.now()
        let response, finalUsage, allToolLogs, lastError, upstreamReportedModel
        let usedChannelForStats = null
        let usedModelForStats = null
        let fallbackUsedForStats = false
        let channelSwitchedForStats = false
        let totalRetryCountForStats = 0
        let switchChainForStats = []

        try {
            const result = await this._sendWithFallback(client, userMessage, requestOptions, {
                channel,
                clientOptions,
                llmModel,
                baseSystemPrompt,
                debugInfo,
                resolveThinkingOptions,
                resolveToolChoiceForChannel
            })

            response = result.response
            finalUsage = result.usage
            upstreamReportedModel = result.reportedModel
            allToolLogs = result.toolLogs || []
            usedChannelForStats = result.usedChannel || null
            usedModelForStats = result.usedModel || llmModel
            fallbackUsedForStats = result.fallbackUsed || false
            channelSwitchedForStats = result.channelSwitched || false
            totalRetryCountForStats = result.totalRetryCount || 0
            switchChainForStats = result.switchChain || []
        } catch (error) {
            lastError = error
            throw error
        } finally {
            // 记录统计
            await this._recordStats({
                channel,
                llmModel,
                requestStartTime,
                response,
                finalUsage,
                upstreamReportedModel,
                lastError,
                userId,
                groupId,
                stream: requestOptions.stream,
                usedChannel: usedChannelForStats,
                usedModel: usedModelForStats,
                fallbackUsed: fallbackUsedForStats,
                channelSwitched: channelSwitchedForStats,
                totalRetryCount: totalRetryCountForStats,
                switchChain: switchChainForStats,
                previousChannelId: channel?.id,
                debugInfo,
                messages,
                systemPrompt,
                client
            })
        }

        // 更新上下文
        if (response?.length > 0) {
            const textContent = response
                .filter(c => c.type === 'text')
                .map(c => c.text)
                .join('\n')
            if (textContent.length > 50) {
                // message 可能为空（纯图片消息），此时不写入 recentTopics 而非写入 undefined
                const topicText = typeof message === 'string' ? message.substring(0, 100) : ''
                await contextManager.updateContext(conversationId, {
                    lastInteraction: Date.now(),
                    ...(topicText ? { recentTopics: [topicText] } : {})
                })
            }
            /*
             * 记忆提取改为后台执行：图谱/总结链路最多会发起十余次 LLM 请求，
             * 同步 await 会让回复被记忆任务拖慢。频率由 MemoryLlmScheduler 的
             * 冷却与消息水位控制，这里只负责把任务抛到后台。
             */
            void this._triggerMemoryExtraction(cleanUserId, message, textContent, groupId, validHistory).catch(err =>
                logger.debug('[ChatAgent] 后台记忆提取失败:', err.message)
            )
        }

        // 收集调试信息
        if (debugInfo) {
            debugInfo.timing.end = Date.now()
            debugInfo.timing.duration = debugInfo.timing.end - debugInfo.timing.start
            debugInfo.response = {
                contentsCount: response?.length || 0,
                toolCallLogsCount: allToolLogs?.length || 0
            }
        }

        return {
            conversationId,
            response: response || [],
            usage: finalUsage || {},
            model: llmModel,
            toolCallLogs: allToolLogs || [],
            debugInfo
        }
    }

    /**
     * 构建消息内容
     */
    async _buildMessageContent(message, images) {
        const content = []

        if (message) {
            content.push({ type: 'text', text: message })
        }

        for (const imageRef of images) {
            try {
                if (imageRef && typeof imageRef === 'object') {
                    if (imageRef.type === 'image_url' && imageRef.image_url?.url) {
                        content.push({ type: 'image_url', image_url: { url: imageRef.image_url.url } })
                        continue
                    }
                    if (imageRef.type === 'url' && imageRef.url) {
                        content.push({ type: 'image_url', image_url: { url: imageRef.url } })
                        continue
                    }
                    if (imageRef.type === 'image' && imageRef.image) {
                        const mimeType = imageRef.mimeType || 'image/jpeg'
                        const base64Data = imageRef.image.startsWith('data:')
                            ? imageRef.image
                            : `data:${mimeType};base64,${imageRef.image}`
                        content.push({ type: 'image_url', image_url: { url: base64Data } })
                        continue
                    }
                }

                if (typeof imageRef === 'string') {
                    if (
                        imageRef.startsWith('http://') ||
                        imageRef.startsWith('https://') ||
                        imageRef.startsWith('data:')
                    ) {
                        content.push({ type: 'image_url', image_url: { url: imageRef } })
                        continue
                    }

                    if (imageRef.length === 32 && !/[:/]/.test(imageRef)) {
                        const base64Image = await imageService.getImageBase64(imageRef, 'jpeg')
                        if (base64Image) {
                            content.push({ type: 'image_url', image_url: { url: base64Image } })
                        }
                        continue
                    }
                }
            } catch (error) {
                logger.warn('[ChatAgent] 处理图片失败:', error.message)
            }
        }

        return content
    }

    /**
     * 获取作用域配置
     */
    async _getScopeConfig(groupId, cleanUserId, _event) {
        let scopePresetId = null
        let scopeModelId = null
        let scopeFeatures = {}

        try {
            const sm = await ensureScopeManager()
            const isPrivate = !groupId
            const effectiveSettings = await sm.getEffectiveSettings(groupId ? String(groupId) : null, cleanUserId, {
                isPrivate
            })

            if (effectiveSettings?.presetId) {
                scopePresetId = effectiveSettings.presetId
            }
            if (effectiveSettings?.modelId) {
                scopeModelId = effectiveSettings.modelId
            }
            if (effectiveSettings?.features) {
                scopeFeatures = effectiveSettings.features
            }
        } catch (e) {
            logger.debug('[ChatAgent] 获取作用域配置失败:', e.message)
        }

        return { scopePresetId, scopeModelId, scopeFeatures }
    }

    /**
     * 获取 dispatch 配置（从 SkillsConfig 优先，回退到 config.get）
     * @returns {{ enabled: boolean, useSummary: boolean, maxGroups: number }}
     */
    _getDispatchConfig() {
        try {
            const skillsConfig = global.chatAiSkillsConfig
            if (skillsConfig?.getDispatchConfig) {
                return skillsConfig.getDispatchConfig()
            }
        } catch {}
        // 回退：从旧的 config.get 路径读取
        return {
            enabled: config.get('skills.dispatch.enabled') === true,
            useSummary: config.get('skills.dispatch.useSummary') !== false,
            maxGroups: config.get('skills.dispatch.maxGroups') || 3
        }
    }

    /**
     * 使用 ToolGroupManager 进行工具分组调度
     * 先用轻量模型判断需要哪些工具组，再只加载相关工具
     * @param {string} message - 用户消息
     * @param {Object} event - 事件对象
     * @param {Object} dispatchConfig - 调度配置
     * @returns {Array} 调度后的工具列表
     */
    async _dispatchTools(message, event, dispatchConfig = {}, contextOptions = {}) {
        try {
            const { toolGroupManager } = await import('../tools/ToolGroupManager.js')
            await toolGroupManager.init()

            const { useSummary = true, maxGroups = 3 } = dispatchConfig

            // 快速意图检测 - 纯闲聊不需要工具
            if (!toolGroupManager.detectToolIntent(message)) {
                logger.debug('[ChatAgent] 调度: 无工具意图，跳过工具加载')
                return []
            }

            // 构建调度提示词（根据 useSummary 决定是否使用摘要模式）
            const dispatchPrompt = useSummary
                ? toolGroupManager.buildDispatchPrompt(contextOptions)
                : this._buildFullDispatchPrompt(toolGroupManager, contextOptions)

            // 用轻量模型做调度判断
            const dispatchModel =
                config.get('llm.models.dispatch') ||
                config.get('llm.models.tools') ||
                config.get('llm.models.tool') ||
                config.get('llm.defaultModel') ||
                LlmService.getModel()
            const client = await LlmService.getChatClient({
                model: dispatchModel,
                groupId: event?.group_id ? String(event.group_id) : undefined,
                enableTools: false
            })

            const _dispatchTemp = resolveClientTemperature(client, 0.1)
            const delegated = await delegateRequest({
                userMessage: { role: 'user', content: [{ type: 'text', text: message }] },
                initialModel: dispatchModel,
                initialChannel: client._channelInfo?.channel || null,
                initialClient: client,
                clientBaseOptions: {},
                requestOptions: {
                    model: dispatchModel,
                    ...(_dispatchTemp !== undefined ? { temperature: _dispatchTemp } : {}),
                    maxToken: 500,
                    systemOverride: typeof dispatchPrompt === 'string' ? dispatchPrompt : undefined
                },
                event: null,
                source: 'chat-agent-dispatch'
            })
            const response = delegated.response

            // 解析响应（委托返回 sendMessage 的 contents 形状，直连返回 content 形状，兼容两者）
            const contentArray = Array.isArray(response?.content)
                ? response.content
                : Array.isArray(response?.contents)
                  ? response.contents
                  : []
            const responseText =
                contentArray
                    .filter(c => c.type === 'text')
                    .map(c => c.text)
                    .join('') || ''

            const dispatchResult = toolGroupManager.parseDispatchResponseV2(responseText, message, contextOptions)
            logger.debug(
                `[ChatAgent] 调度结果: 分析="${dispatchResult.analysis}", 工具组=[${dispatchResult.toolGroups.join(',')}]`
            )

            if (dispatchResult.toolGroups.length > 0) {
                // 应用 maxGroups 限制
                let selectedGroups = dispatchResult.toolGroups
                if (maxGroups > 0 && selectedGroups.length > maxGroups) {
                    logger.debug(`[ChatAgent] 工具组数 ${selectedGroups.length} 超过限制 ${maxGroups}，截断`)
                    selectedGroups = selectedGroups.slice(0, maxGroups)
                }

                // 按组获取工具，传入用户权限做组级权限检查
                const userPermission = resolveToolPermission({
                    ...contextOptions,
                    event
                })
                const groupTools = await toolGroupManager.getToolsByGroupIndexes(selectedGroups, {
                    ...contextOptions,
                    userPermission
                })
                if (groupTools.length > 0) {
                    // 包装为可执行格式（与 getExecutableSkills 一致）
                    const executableTools = convertMcpTools(groupTools, {
                        event: this.event,
                        bot: this.bot
                    })
                    logger.info(
                        `[ChatAgent] 调度成功: ${executableTools.length} 个工具（组: ${selectedGroups.join(',')}，限制: ${maxGroups}）`
                    )
                    return executableTools
                }
            }

            // 调度判断为chat类型 或 工具组为空 -> 不传工具
            const hasChatTask = dispatchResult.tasks.some(t => t.type === 'chat')
            if (hasChatTask && dispatchResult.toolGroups.length === 0) {
                return []
            }

            // 回退：加载全量工具
            logger.debug('[ChatAgent] 调度回退: 使用全量工具')
            return this.skillsAgent ? this.skillsAgent.getExecutableSkills() : []
        } catch (err) {
            logger.warn(`[ChatAgent] 工具调度失败，回退到全量: ${err.message}`)
            return this.skillsAgent ? this.skillsAgent.getExecutableSkills() : []
        }
    }

    /**
     * 构建完整模式的调度提示词（useSummary=false 时使用，列出每个工具的详细信息）
     */
    _buildFullDispatchPrompt(toolGroupManager, contextOptions = {}) {
        const summary = toolGroupManager.getGroupSummary(contextOptions)
        let prompt = `你是智能任务调度器。分析用户请求，选择需要的工具组。原则：只要请求涉及实时数据、查证事实或需要执行操作（查询、搜索、发消息、群管理、保存记忆等），都必须选择对应工具组；宁可多选一个工具组，也不要因为不确定而走 chat。
chat 组仅限纯问候闲聊（你好/谢谢/再见等）；凡涉及数据获取、状态查询、动作执行的内容，一律不得使用 chat。

## 可用工具组：
`
        for (const group of summary) {
            const displayName = group.displayName || group.name
            prompt += `\n[${group.index}] ${displayName} (${group.toolCount}个工具): ${group.description}\n`
        }

        prompt += `
## 返回格式（JSON）：
{"analysis": "意图分析", "tasks": [{"type": "tool", "priority": 1, "params": {"toolGroups": [索引]}}], "executionMode": "sequential"}

**toolGroups 只能填上面「可用工具组」列表里方括号中的数字**，例如 [0] 或 [1,3]；不要填工具组名称，也不要照抄“索引”二字。

仅纯闲聊问候(你好/谢谢/再见等)返回: {"analysis": "闲聊", "tasks": [{"type": "chat", "priority": 1, "params": {}}], "executionMode": "sequential"}
只返回一个 JSON 对象，不要用代码块包裹，不要写任何解释。`
        return prompt
    }

    /**
     * 构建系统提示
     */
    async _buildSystemPrompt(options) {
        const { event, userId, groupId, cleanUserId, preset, presetId, prefixPersona, skipPersona, debugInfo } = options

        const promptContext = {}
        if (event) {
            promptContext.user_name = event.sender?.card || event.sender?.nickname || '用户'
            promptContext.user_id = event.user_id?.toString() || userId
            promptContext.group_name = event.group_name || ''
            promptContext.group_id = event.group_id?.toString() || ''
            promptContext.bot_name = event.bot?.nickname || 'AI助手'
        }

        let systemPrompt = preset?.systemPrompt
            ? presetManager.replaceVariables(preset.systemPrompt, promptContext)
            : presetManager.buildSystemPrompt(presetId, promptContext)

        if (skipPersona) {
            return ''
        }

        // 获取独立人设
        try {
            const sm = await ensureScopeManager()
            const independentResult = await sm.getIndependentPrompt(
                groupId ? String(groupId) : null,
                cleanUserId,
                systemPrompt
            )
            systemPrompt = independentResult.prompt

            if (debugInfo) {
                debugInfo.scope = {
                    isIndependent: independentResult.isIndependent,
                    promptSource: independentResult.source
                }
            }
        } catch (e) {
            logger.debug('[ChatAgent] 获取独立人设失败:', e.message)
        }

        // 处理前缀人格
        if (prefixPersona) {
            const prefixPreset = presetManager.get(prefixPersona)
            if (prefixPreset?.systemPrompt) {
                // 前缀预设存在时拼接到 base 之前
                systemPrompt = prefixPreset.systemPrompt + (systemPrompt ? '\n\n' + systemPrompt : '')
            } else {
                systemPrompt = prefixPersona + (systemPrompt ? '\n\n' + systemPrompt : '')
            }
        }

        return systemPrompt
    }

    /**
     * 添加记忆上下文
     */
    async _addMemoryContext(systemPrompt, userId, message, event, groupId, cleanUserId, debugInfo) {
        try {
            // 优先使用新的结构化记忆服务
            const structuredMemoryContext = await memoryService.buildMemoryContext(cleanUserId, {
                groupId: groupId ? String(groupId) : null,
                maxItems: 15,
                query: message
            })

            if (structuredMemoryContext) {
                systemPrompt += structuredMemoryContext
                if (debugInfo) {
                    debugInfo.memory = debugInfo.memory || {}
                    debugInfo.memory.structuredMemory = { hasMemory: true, length: structuredMemoryContext.length }
                }
            } else {
                // 回退到旧的记忆管理器
                await memoryManager.init()
                const memoryContext = await memoryManager.getMemoryContext(userId, message || '', {
                    event,
                    groupId: groupId ? String(groupId) : null,
                    includeProfile: true
                })

                if (memoryContext) {
                    systemPrompt += memoryContext
                    if (debugInfo) {
                        debugInfo.memory = debugInfo.memory || {}
                        debugInfo.memory.userMemory = { hasMemory: true, length: memoryContext.length }
                    }
                }
            }

            // 群聊记忆
            if (groupId && config.get('memory.groupContext.enabled')) {
                const nickname = event?.sender?.card || event?.sender?.nickname
                const groupMemory = await memoryManager.getGroupMemoryContext(String(groupId), cleanUserId, {
                    nickname
                })
                if (groupMemory) {
                    const parts = []
                    if (groupMemory.userInfo?.length > 0) parts.push(`群成员信息：${groupMemory.userInfo.join('；')}`)
                    if (groupMemory.topics?.length > 0) parts.push(`最近话题：${groupMemory.topics.join('；')}`)
                    if (parts.length > 0) {
                        systemPrompt += '\n【群聊记忆】\n' + parts.join('\n') + '\n'
                    }
                }
            }
        } catch (err) {
            logger.debug('[ChatAgent] 获取记忆上下文失败:', err.message)
        }

        return systemPrompt
    }

    /**
     * 将知识图谱上下文加入系统提示。
     * @param {string} systemPrompt - 当前系统提示
     * @param {string|null} groupId - 当前群 ID
     * @param {string} cleanUserId - 未改写的用户 ID
     * @param {Object|null} debugInfo - 调试信息
     * @returns {Promise<string>} 合并后的系统提示
     */
    async _addKnowledgeGraphContext(systemPrompt, groupId, cleanUserId, debugInfo) {
        try {
            const { knowledgeGraphService } = await import('../storage/KnowledgeGraphService.js')
            await knowledgeGraphService.init()
            const graphContext = knowledgeGraphService.getKnowledgeContext(
                String(cleanUserId),
                groupId ? String(groupId) : null
            )
            if (!graphContext) {
                if (debugInfo) {
                    debugInfo.memory = debugInfo.memory || {}
                    debugInfo.memory.knowledgeGraph = { hasKnowledge: false }
                }
                return systemPrompt
            }

            if (debugInfo) {
                debugInfo.memory = debugInfo.memory || {}
                debugInfo.memory.knowledgeGraph = {
                    hasKnowledge: true,
                    length: graphContext.length,
                    preview: graphContext.substring(0, 500) + (graphContext.length > 500 ? '...' : '')
                }
            }
            logger.debug(`[ChatAgent] 已添加知识图谱上下文 (${graphContext.length} 字符)`)
            return systemPrompt + '\n\n' + graphContext
        } catch (error) {
            logger.debug('[ChatAgent] 获取知识图谱上下文失败:', error.message)
            return systemPrompt
        }
    }

    /**
     * 添加知识库上下文
     */
    async _addKnowledgeContext(systemPrompt, presetId, debugInfo) {
        try {
            const { knowledgeService } = await import('../storage/KnowledgeService.js')
            await knowledgeService.init()

            const knowledgePrompt = knowledgeService.buildKnowledgePrompt(presetId, {
                maxLength: config.get('knowledge.maxLength') || 15000
            })

            if (knowledgePrompt) {
                systemPrompt += '\n\n' + knowledgePrompt
                if (debugInfo) {
                    debugInfo.knowledge = { hasKnowledge: true, length: knowledgePrompt.length }
                }
            }
        } catch (err) {
            logger.debug('[ChatAgent] 知识库服务未加载:', err.message)
        }

        return systemPrompt
    }

    /**
     * 添加群聊上下文
     *
     * 本链路不对历史做发送者标注（无 buildLabeledContext），因此 labeledHistory 传 false；
     * 但用户消息同样经 parseUserMessage 展开过 @，故仍需说明 `[提及用户 ...]` 标记。
     */
    _addGroupContext(systemPrompt, groupId, event, userId) {
        return (
            systemPrompt +
            buildGroupEnvironmentPrompt({
                groupId,
                groupName: event?.group_name || event?.group?.name || '',
                userLabel: event?.sender?.card || event?.sender?.nickname || `用户${userId}`,
                userUin: event?.user_id || userId,
                labeledHistory: false,
                mentionHint: true
            })
        )
    }

    /**
     * 添加工具能力提示词到 system prompt
     * 从 skills.yaml 分组读取，让模型按技能组发现和选择工具
     */
    _addToolPrompt(systemPrompt, tools) {
        if (!tools || tools.length === 0) return systemPrompt

        // 收集当前可用工具名集合（用于过滤）
        const availableNames = new Set()
        for (const tool of tools) {
            const name = tool.name || tool.function?.name || ''
            if (name) availableNames.add(name)
        }

        // 尝试从 skills.yaml 分组构建结构化提示
        const groupPrompt = this._buildSkillsGroupPrompt(availableNames)

        /* 能力清单随分组是否可用而变，其后的使用原则两种模式完全一致 */
        const header = groupPrompt
            ? `【可用技能】\n你拥有 ${tools.length} 个工具，按功能分组如下：\n${groupPrompt}`
            : `【可用工具能力】\n你拥有 ${tools.length} 个工具可调用。\n${this._buildToolNamesFallback(Array.from(availableNames))}`

        const sections = [header, TOOL_USAGE_PRINCIPLES]

        /* 记忆工具未加载时不注入其说明，否则会引导模型调用当前不存在的工具 */
        if (MEMORY_TOOL_NAMES.some(name => availableNames.has(name))) {
            sections.push(MEMORY_TOOL_GUIDE)
        }

        /* 知识图谱工具同理：让模型在"发现新记忆"时主动维护图谱 */
        if (KNOWLEDGE_GRAPH_TOOL_NAMES.some(name => availableNames.has(name))) {
            sections.push(KNOWLEDGE_GRAPH_TOOL_GUIDE)
        }

        /* 延迟加载模式下，必须明确告诉模型"还有工具可以检索" */
        if (availableNames.has('tool_search')) {
            sections.push(TOOL_SEARCH_GUIDE)
        }

        systemPrompt += `\n\n${sections.join('\n\n')}`

        return systemPrompt
    }

    /**
     * 从 skills.yaml 分组构建结构化技能提示词
     * 让模型看到按组织好的技能目录，便于发现和选用
     * @param {Set<string>} availableNames - 当前可用的工具名集合
     * @returns {string|null} 分组提示词，或 null
     */
    _buildSkillsGroupPrompt(availableNames) {
        try {
            const skillsConfig = global.chatAiSkillsConfig
            if (!skillsConfig?.getEnabledGroups) return null

            const groups = skillsConfig.getEnabledGroups()
            if (!groups || groups.length === 0) return null

            const lines = []
            for (const group of groups) {
                if (!group.tools || group.tools.length === 0) continue

                // 只展示当前实际可用的工具
                const activeTools = group.tools.filter(t => availableNames.has(t))
                if (activeTools.length === 0) continue

                // 取分组描述的简短形式（冒号前部分）
                const label = group.description ? group.description.split('：')[0].split(':')[0] : group.name

                // 列出组内工具名（最多8个，超出用省略号）
                let toolList
                if (activeTools.length <= 8) {
                    toolList = activeTools.join(', ')
                } else {
                    toolList = activeTools.slice(0, 8).join(', ') + ` 等${activeTools.length}个`
                }

                lines.push(`• ${label} (${activeTools.length}): ${toolList}`)
            }

            return lines.length > 0 ? lines.join('\n') : null
        } catch (err) {
            logger.debug(`[ChatAgent] 构建技能分组提示失败: ${err.message}`)
            return null
        }
    }

    /**
     * 兜底工具清单：skills.yaml 分组不可用时，按名称排序列出可用工具名，
     * 让模型在系统提示里也能看到能力目录，而不是只拿到一个工具数量。
     * 上限约 800 字符，超出截断并加省略标记。
     * @param {string[]} availableNames - 当前可用工具名数组
     * @returns {string} 工具清单文本
     */
    _buildToolNamesFallback(availableNames) {
        if (!availableNames || availableNames.length === 0) return ''

        const sorted = Array.from(new Set(availableNames)).sort()
        const MAX_CHARS = 800
        const MAX_TOOLS = 60

        let text = `工具清单（按名称排序）: ${sorted.slice(0, MAX_TOOLS).join(', ')}`
        if (sorted.length > MAX_TOOLS) {
            text += ` 等共${sorted.length}个`
        }

        if (text.length > MAX_CHARS) {
            text = `${text.substring(0, MAX_CHARS - 3)}...`
        }
        return `\n${text}`
    }

    /**
     * 给工具的 description 注入 skills 分组标签
     * 模型会看到 "[消息操作] 发送私聊消息" 而非仅 "发送私聊消息"
     * @param {Array} tools - 工具列表 [{function: {name, description, parameters}, run}]
     * @returns {Array} 标签注入后的工具列表（浅拷贝，不修改原始对象）
     */
    _tagToolsWithSkillGroup(tools) {
        if (!tools || tools.length === 0) return tools

        try {
            const skillsConfig = global.chatAiSkillsConfig
            if (!skillsConfig?.getEnabledGroups) return tools

            const groups = skillsConfig.getEnabledGroups()
            if (!groups || groups.length === 0) return tools

            // 构建 toolName → groupLabel 映射
            const toolGroupMap = new Map()
            for (const group of groups) {
                if (!group.tools || group.tools.length === 0) continue
                const label = group.description ? group.description.split('：')[0].split(':')[0] : group.name
                for (const toolName of group.tools) {
                    if (!toolGroupMap.has(toolName)) {
                        toolGroupMap.set(toolName, label)
                    }
                }
            }

            if (toolGroupMap.size === 0) return tools

            // 浅拷贝工具，给 description 加分组前缀
            return tools.map(tool => {
                const name = tool.name || tool.function?.name
                if (!name) return tool

                const groupLabel = toolGroupMap.get(name)
                if (!groupLabel) return tool

                const origDesc = tool.function?.description || ''
                // 避免重复标签
                if (origDesc.startsWith(`[${groupLabel}]`)) return tool

                return attachToolMetadata(
                    {
                        ...tool,
                        function: {
                            ...tool.function,
                            description: `[${groupLabel}] ${origDesc}`
                        }
                    },
                    tool
                )
            })
        } catch (err) {
            logger.debug(`[ChatAgent] 工具分组标签注入失败: ${err.message}`)
            return tools
        }
    }

    /**
     * 构建客户端选项
     */
    async _buildClientOptions(options) {
        const { channel, event, presetId, tools, preset, toolChoice, toolSearchState } = options

        const clientOptions = {
            enableTools: tools?.length > 0,
            preSelectedTools: tools?.length > 0 ? tools : null,
            event,
            presetId,
            userPermission: resolveToolPermission({
                event,
                userPermission: options.userPermission
            })
        }
        // 工具延迟加载状态：tool_search 命中后把完整工具注入 client.tools
        if (toolSearchState) {
            clientOptions.toolSearchState = toolSearchState
        }
        if (toolChoice !== undefined && toolChoice !== null) {
            clientOptions.toolChoice = toolChoice
        }

        if (channel) {
            clientOptions.adapterType = channel.adapterType
            clientOptions.baseUrl = channel.baseUrl
            /*
             * 供 LlmService 解析官方 hosted search 的渠道覆盖（channel.nativeSearch）。
             * 只用于解析，BaseClientOptions 的白名单会丢弃该字段，不会进入客户端实例。
             */
            clientOptions.nativeSearchChannel = channel
            const keyInfo = channelManager.getChannelKey(channel)
            if (!keyInfo?.key) {
                throw new Error(`渠道 ${channel.name} 暂无可用 API Key`)
            }
            clientOptions.apiKey = keyInfo.key
            clientOptions.keyIndex = keyInfo.keyIndex
            clientOptions.channelName = channel.name

            // 传递自定义路径配置
            if (channel.chatPath) {
                clientOptions.chatPath = channel.chatPath
            }
            if (channel.modelsPath) {
                clientOptions.modelsPath = channel.modelsPath
            }
            clientOptions.apiInterface = channel.apiInterface || channel.openaiApiInterface || 'chat'
            clientOptions.openaiApiInterface = clientOptions.apiInterface
            if (channel.responsePath) {
                clientOptions.responsePath = channel.responsePath
            }
            if (channel.endpoints) {
                clientOptions.endpoints = channel.endpoints
            }
            if (channel.experimental) {
                clientOptions.experimental = channel.experimental
            }
            if (channel.openaiResponses) {
                clientOptions.openaiResponses = channel.openaiResponses
            }
            if (channel.customHeaders) {
                clientOptions.customHeaders = channel.customHeaders
            }
            if (channel.headersTemplate) {
                clientOptions.headersTemplate = channel.headersTemplate
            }
            if (channel.requestBodyTemplate) {
                clientOptions.requestBodyTemplate = channel.requestBodyTemplate
            }
            if (channel.systemPromptConfig) {
                clientOptions.systemPromptConfig = channel.systemPromptConfig
            }
            // 传递图片处理配置
            if (channel.imageConfig) {
                clientOptions.imageConfig = channel.imageConfig
            }
        }

        const channelAdvanced = channel?.advanced || {}
        if (channelAdvanced.thinking) {
            Object.assign(
                clientOptions,
                resolveConfiguredThinkingOptions({
                    preset,
                    channel
                })
            )
        }

        return clientOptions
    }

    /**
     * 发送请求（带回退）：完全委托 LlmDelegator 调度渠道/Key/模型切换与重试
     * @param {Object} client - 初始客户端（委托器首轮复用；后续重建由委托器接管）
     * @param {Object} userMessage - 用户消息
     * @param {Object} requestOptions - 请求选项模板
     * @param {Object} context - 委托上下文 { channel, clientOptions, llmModel, baseSystemPrompt, resolveThinkingOptions, resolveToolChoiceForChannel }
     * @returns {Promise<{response: Array, usage: Object, reportedModel: string|null, toolLogs: Array}>}
     */
    async _sendWithFallback(client, userMessage, requestOptions, context) {
        const {
            channel,
            clientOptions,
            llmModel,
            baseSystemPrompt,
            resolveThinkingOptions,
            resolveToolChoiceForChannel
        } = context
        const resolveChannelPrompt = targetChannel => resolveChannelSystemPrompt(baseSystemPrompt, targetChannel)

        const result = await delegateRequest({
            userMessage,
            initialChannel: channel,
            initialClient: client,
            initialModel: llmModel,
            clientBaseOptions: clientOptions,
            requestOptions,
            resolveChannelPrompt,
            resolveThinkingOptions,
            resolveToolChoiceForChannel,
            event: requestOptions.event,
            source: 'chat-agent'
        })

        return {
            response: result.response?.contents || [],
            usage: result.response?.usage || {},
            reportedModel: result.reportedModel || null,
            toolLogs: result.toolCallLogs || [],
            usedChannel: result.usedChannel || null,
            usedModel: result.usedModel || llmModel,
            fallbackUsed: result.fallbackUsed || false,
            channelSwitched: result.channelSwitched || false,
            totalRetryCount: result.totalRetryCount || 0,
            switchChain: result.switchChain || []
        }
    }

    /**
     * 异步触发结构化记忆提取和淡忘处理。
     * summarize 不再禁用：对话进行中同样按需执行总结（summarizeUserMemories
     * 自带 ">20 条才总结"的内部门槛，不会每轮都打 LLM）；写法上兜底 messages
     * 为空，图谱提取需要 3 条以上消息，纯图片/空文本轮次会被提取链路自然忽略。
     *
     * 单轮只有 user/assistant 两条消息，达不到 KnowledgeGraphExtractor 的
     * minMessages（3 条）与 MemoryExtractor 的 LLM 补提门槛（5 条）。因此从
     * validHistory（已过滤空 assistant 的会话历史）取末尾最多 10 条
     * user/assistant 文本消息拼接在本轮之前，让图谱/LLM 提取在多轮对话中真正生效；
     * 历史缺失或不可用时退回仅本轮两条的现行为。
     *
     * @param {string} userId - 用户ID
     * @param {string|object} message - 本轮用户消息
     * @param {string} response - 本轮助手文本回复
     * @param {string|number|null} [groupId] - 群ID
     * @param {object[]} [history] - validHistory（`{role, content}` 数组）
     * @returns {Promise<void>}
     */
    async _triggerMemoryExtraction(userId, message, response, groupId, history) {
        try {
            const { memorySummarizer } = await import('../memory/MemorySummarizer.js')

            /* 仅取可提取文本的 user/assistant 历史；与 MemorySummarizer 的图文
            格式无关，KnowledgeGraphExtractor 也按 role 消费。content 数为空文本
            或纯图片（无 text 段）的直接过滤，参照 validHistory 的过滤标准。 */
            const historyMessages = Array.isArray(history)
                ? history
                      .slice(-10)
                      .filter(msg => msg && (msg.role === 'user' || msg.role === 'assistant'))
                      .map(msg => ({
                          role: msg.role,
                          content:
                              typeof msg.content === 'string'
                                  ? msg.content
                                  : Array.isArray(msg.content)
                                    ? msg.content
                                          .filter(c => c?.type === 'text')
                                          .map(c => c.text)
                                          .join('')
                                    : ''
                      }))
                      .filter(msg => msg.content.trim().length > 0)
                : []

            /* 本轮两条沿用旧格式（字符串 content），与历史内容形状无关 */
            const currentMessages = [
                { role: 'user', content: message },
                { role: 'assistant', content: response }
            ]

            const messages = [...historyMessages, ...currentMessages]

            await memorySummarizer.onConversationEnd(
                userId,
                messages.filter(m => m && typeof m.content === 'string' && m.content.trim()),
                {
                    groupId: groupId ? String(groupId) : null,
                    summarize: true
                }
            )
        } catch (err) {
            logger.debug('[ChatAgent] 记忆提取失败:', err.message)
        }
    }

    /**
     * 记录统计
     * @param {Object} options - 统计参数（含委托/未委托模式字段）
     */
    async _recordStats(options) {
        const {
            channel,
            llmModel,
            requestStartTime,
            response,
            finalUsage,
            upstreamReportedModel,
            lastError,
            userId,
            groupId,
            stream,
            usedChannel,
            usedModel,
            fallbackUsed,
            channelSwitched,
            totalRetryCount,
            switchChain,
            previousChannelId
        } = options
        try {
            const recordedChannel = usedChannel || channel
            const recordedModel = usedModel || llmModel
            let formattedSwitchChain = null
            if (switchChain?.length > 1) {
                formattedSwitchChain = switchChain.map(s => {
                    if (s.type === 'init') return `初始: ${s.channel}`
                    if (s.type === 'key') return `Key切换: ${s.channel} #${s.fromKey}->#${s.toKey} (${s.reason})`
                    if (s.type === 'key-failover')
                        return `故障切换: ${s.channel} #${s.fromKey}->#${s.toKey} (${s.reason})`
                    if (s.type === 'key-probe') return `恢复试用: ${s.channel} #${s.key} (${s.reason})`
                    if (s.type === 'key-failback') return `自动回切: ${s.channel} #${s.key} (${s.reason})`
                    if (s.type === 'key-manual-switch') return `手动切回: ${s.channel} #${s.key} (${s.reason})`
                    if (s.type === 'channel') return `渠道切换: ${s.from}->${s.to} (${s.reason})`
                    if (s.type === 'retry') return `重试: ${s.channel} #${s.attempt} (${s.reason})`
                    if (s.type === 'fallback') return `备选模型: ${s.model} @ ${s.channel} (${s.reason})`
                    if (s.type === 'exhausted') return `渠道耗尽: ${s.model} (${s.channelsTried}/${s.totalChannels})`
                    if (s.type === 'success') return `成功: ${s.channel} @ ${s.model}`
                    return JSON.stringify(s)
                })
            }

            if (channel) {
                channelManager.endRequest(channel.id)
                if (finalUsage) {
                    channelManager.reportUsage(recordedChannel?.id || channel.id, finalUsage.totalTokens || 0)
                }
                if (response?.length > 0) {
                    channelManager.reportSuccess(recordedChannel?.id || channel.id)
                }
            }

            const requestDuration = Date.now() - requestStartTime
            const responseText =
                response
                    ?.filter(c => c.type === 'text')
                    .map(c => c.text)
                    .join('') || ''

            await statsService.recordApiCall({
                channelId: recordedChannel?.id || `no-channel-${llmModel}`,
                channelName: recordedChannel?.name || `无渠道(${llmModel})`,
                model: recordedModel,
                reportedModel: upstreamReportedModel,
                duration: requestDuration,
                success: !!response?.length,
                error: !response?.length ? lastError?.message : null,
                source: 'chat',
                userId,
                groupId: groupId || null,
                stream,
                retryCount: totalRetryCount || 0,
                channelSwitched: channelSwitched || false,
                fallbackUsed: fallbackUsed || false,
                previousChannelId: channelSwitched ? previousChannelId || channel?.id : null,
                switchChain: formattedSwitchChain,
                apiUsage: finalUsage,
                responseText
            })
        } catch (e) {
            logger.debug('[ChatAgent] 记录统计失败:', e.message)
        }
    }

    /**
     * 自动清理处理
     */
    async _handleAutoClean(options, _error) {
        try {
            const fullUserId = String(options.userId)
            const pureUserId = fullUserId
            const groupId = options.event?.group_id ? String(options.event.group_id) : null

            const currentConversationId = contextManager.getConversationId(pureUserId, groupId)
            await historyManager.deleteConversation(currentConversationId)
            await contextManager.cleanContext(currentConversationId)

            logger.debug(`[ChatAgent] 自动清理完成: ${currentConversationId}`)

            const autoCleanConfig = config.get('features.autoCleanOnError')
            if (autoCleanConfig?.notifyUser !== false && options.event?.reply) {
                await options.event.reply(AUTO_CLEAN_NOTICE, true)
            }
        } catch (clearErr) {
            logger.error('[ChatAgent] 自动清理失败:', clearErr.message)
        }
    }

    /**
     * 清除对话历史
     */
    async clearHistory() {
        if (!this.initialized) await this.init()
        await historyManager.deleteConversation(this.conversationId)
        await contextManager.cleanContext(this.conversationId)
        presetManager.markContextCleared(this.conversationId)
        logger.info(`[ChatAgent] 已清除对话历史: ${this.conversationId}`)
    }

    /**
     * 获取对话历史
     */
    async getHistory(limit = 50) {
        if (!this.initialized) await this.init()
        return await contextManager.getContextHistory(this.conversationId, limit)
    }

    /**
     * 执行技能
     */
    async executeSkill(skillName, args = {}) {
        if (!this.skillsAgent) {
            throw new Error('技能代理未启用')
        }
        return await this.skillsAgent.execute(skillName, args)
    }

    /**
     * 获取可用技能列表
     */
    getAvailableSkills() {
        if (!this.skillsAgent) return []
        return Array.from(this.skillsAgent.skills.keys())
    }
}

// 单例实例
export const chatAgent = new ChatAgent()

/**
 * 创建 ChatAgent 实例
 */
export async function createChatAgent(options = {}) {
    const agent = new ChatAgent(options)
    await agent.init()
    return agent
}

/**
 * 快捷对话方法
 */
export async function quickChat(message, options = {}) {
    const agent = await createChatAgent(options)
    return await agent.chat(message, options)
}

export default ChatAgent
