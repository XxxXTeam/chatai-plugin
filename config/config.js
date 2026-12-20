import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { deserialize, serialize } from 'node:v8'
import yaml from 'yaml'

/**
 * 禁止出现在配置路径中的键名。
 * 这些键名会命中 Object.prototype，导致原型链污染（写入后影响全进程所有对象）。
 * @type {Set<string>}
 */
export const FORBIDDEN_CONFIG_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/**
 * 判断配置路径（已按 . 分割）的每一段是否安全
 * @param {string[]} keys - 配置路径片段
 * @returns {boolean} 全部安全返回 true
 */
export function isSafeConfigPath(keys) {
    return keys.every(k => !FORBIDDEN_CONFIG_KEYS.has(k))
}

/**
 * 校验配置路径，不安全时抛出异常
 * @param {string[]} keys - 配置路径片段
 * @param {string} rawKey - 原始配置路径，仅用于错误提示
 * @returns {void}
 * @throws {Error} 路径含危险键名时抛出
 */
export function assertSafeConfigPath(keys, rawKey) {
    if (!isSafeConfigPath(keys)) {
        throw new Error(`非法的配置路径: ${rawKey}`)
    }
}

/**
 * 将旧版 trigger 顶层黑白名单迁移到互相独立的私聊/群聊配置。
 * 已存在的新结构优先，避免覆盖用户已经单独配置的名单。
 *
 * @param {Object} loadedConfig - 从配置文件读取的原始配置
 * @returns {Object} 迁移后的配置
 */
export function migrateTriggerAccessLists(loadedConfig) {
    const trigger = loadedConfig?.trigger
    if (!trigger || typeof trigger !== 'object' || Array.isArray(trigger)) return loadedConfig

    const hasOwn = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key)
    const copyList = value => (Array.isArray(value) ? [...value] : [])

    if (!trigger.private || typeof trigger.private !== 'object' || Array.isArray(trigger.private)) {
        trigger.private = {}
    }
    if (!trigger.group || typeof trigger.group !== 'object' || Array.isArray(trigger.group)) {
        trigger.group = {}
    }

    for (const key of ['blacklistUsers', 'whitelistUsers']) {
        if (hasOwn(trigger, key)) {
            if (!hasOwn(trigger.private, key)) trigger.private[key] = copyList(trigger[key])
            if (!hasOwn(trigger.group, key)) trigger.group[key] = copyList(trigger[key])
            delete trigger[key]
        }
    }

    for (const key of ['blacklistGroups', 'whitelistGroups']) {
        if (hasOwn(trigger, key)) {
            if (!hasOwn(trigger.group, key)) trigger.group[key] = copyList(trigger[key])
            delete trigger[key]
        }
    }

    return loadedConfig
}

/**
 * 深克隆配置值，保留 YAML 的 Buffer、非有限数值、类型与别名关系。
 * @template T
 * @param {T} value
 * @returns {T}
 */
export function cloneConfigValue(value) {
    return deserialize(serialize(value))
}

/** 0 表示保留各记忆入口的限额，正的安全整数表示覆盖。 */
export function isValidMemoryMaxOutputTokens(value) {
    return Number.isSafeInteger(value) && value >= 0
}

/**
 * Configuration manager for the plugin
 */
export class Config {
    constructor() {
        this.config = {}
        this.configPath = ''
    }

    /**
     * Initialize configuration from file
     * @param {string} dataDir
     */
    startSync(dataDir) {
        this.dataDir = dataDir
        this.configPath = path.join(dataDir, '../config/config.yaml')

        // Create config directory if it doesn't exist
        const configDir = path.dirname(this.configPath)
        if (!fs.existsSync(configDir)) {
            fs.mkdirSync(configDir, { recursive: true })
        }

        // Load or create default config
        if (fs.existsSync(this.configPath)) {
            const content = fs.readFileSync(this.configPath, 'utf-8')
            const loadedConfig = yaml.parse(content) ?? {}
            if (typeof loadedConfig !== 'object' || Array.isArray(loadedConfig)) {
                throw new TypeError('配置文件根节点必须是对象')
            }
            migrateTriggerAccessLists(loadedConfig)
            this.save(this.mergeConfig(this.getDefaultConfig(), loadedConfig))
        } else {
            this.save(this.getDefaultConfig())
        }
    }

    /**
     * Deep merge configuration
     */
    mergeConfig(defaultConfig, loadedConfig) {
        const result = { ...defaultConfig }
        for (const key in loadedConfig) {
            if (loadedConfig[key] && typeof loadedConfig[key] === 'object' && !Array.isArray(loadedConfig[key])) {
                if (result[key] && typeof result[key] === 'object' && !Array.isArray(result[key])) {
                    result[key] = this.mergeConfig(result[key], loadedConfig[key])
                } else {
                    result[key] = loadedConfig[key]
                }
            } else {
                result[key] = loadedConfig[key]
            }
        }
        return result
    }

    /**
     * Get default configuration
     */
    getDefaultConfig() {
        return {
            basic: {
                commandPrefix: '#ai', // AI命令前缀
                debug: false,
                showThinkingMessage: true, // 是否发送"思考中..."提示
                debugToConsoleOnly: true, // 调试信息仅输出到控制台
                quoteReply: true, // 兼容旧配置：未单独设置群聊/私聊时的默认值
                quoteReplyGroup: true, // 群聊是否引用触发消息
                quoteReplyPrivate: true, // 私聊是否引用触发消息
                autoRecall: {
                    enabled: false, // 是否启用自动撤回
                    delay: 60, // 撤回延迟（秒）
                    recallError: true // 是否撤回错误消息
                }
            },
            admin: {
                masterQQ: [], // 主人QQ列表，留空使用Yunzai配置
                pluginAuthorQQ: [],
                loginNotifyPrivate: true, // 登录链接私聊推送
                sensitiveCommandMasterOnly: true // 敏感命令仅主人可用
            },
            llm: {
                defaultModel: 'qwen/qwen3-next-80b-a3b-instruct',
                defaultChatPresetId: 'default',
                embeddingModel: 'text-embedding-004', // Gemini embedding 模型
                dimensions: 1536,
                // 模型分类配置（每个分类配置一个模型名，空则使用默认模型）
                models: {
                    // 对话模型 - 用于普通聊天
                    chat: '',
                    // 图像模型 - 用于图像理解和生成
                    image: '',
                    // 伪人模型 - 用于模拟真人回复
                    roleplay: '',
                    // 工具调度模型 - 用于工具组/意图分发
                    dispatch: '',
                    // 工具执行模型 - 用于工具相关调用
                    tools: '',
                    // 视觉模型 - 用于图像理解
                    vision: '',
                    // 搜索模型 - 用于联网搜索总结
                    search: '',
                    // 群聊总结模型
                    summary: '',
                    // 用户画像模型
                    profile: '',
                    // 游戏模型 - 用于Galgame等互动游戏
                    game: ''
                },
                // 备选模型配置 - 主模型失败时自动轮询
                fallback: {
                    enabled: true, // 启用备选模型轮询
                    models: [], // 备选模型列表，按优先级排序
                    maxRetries: 3, // 最大重试次数
                    retryDelay: 500, // 重试间隔(ms)，渠道未配置 retry.delay 时的兜底值
                    emptyRetries: 2, // 空响应重试次数（0 表示禁用空重试）
                    retryJitter: 0.3, // 重试抖动比例（0~0.8，0 表示无抖动）
                    backoff: 'exponential', // 兜底退避策略：'fixed' | 'linear' | 'exponential'（渠道 retry.backoff 缺失时使用）
                    notifyOnFallback: false // 切换模型时是否通知用户
                },
                /*
                 * 渠道健康检查的兜底模型（按适配器类型）
                 * 仅在渠道自身未配置 models 列表时使用；面向自建或中转网关时可按实际可用模型覆盖。
                 * 留空则跳过该适配器的兜底，改用渠道已配置的模型。
                 */
                healthCheckModels: {
                    openai: 'gpt-4o-mini',
                    gemini: 'gemini-2.5-flash',
                    claude: 'claude-3-5-haiku-20241022'
                },
                /*
                 * 多 Key 故障转移的临时熔断参数（可配置；非法值回退默认值）
                 * failureThreshold: 连续失败达到该次数后进入冷却
                 * initialCooldownMs/maxCooldownMs: 初始冷却与指数递增后的最长冷却（毫秒）
                 * probeTimeoutMs: 恢复试用名额的超时释放时间（毫秒）
                 * maxConcurrentProbes: 冷却到期后允许同时进行的恢复试用请求数
                 * quotaCooldownMs: 额度耗尽且上游未给出明确重置时间时的默认冷却（毫秒）
                 */
                keyCircuitBreaker: {
                    failureThreshold: 3,
                    initialCooldownMs: 60000,
                    maxCooldownMs: 1800000,
                    probeTimeoutMs: 60000,
                    maxConcurrentProbes: 1,
                    quotaCooldownMs: 3600000
                },
                // 旧配置兼容
                chatModel: '',
                codeModel: '',
                translationModel: ''
            },
            /*
             * 多 Key 故障转移主人通知（独立开关，默认开启）
             * 仅在原主 Key 达到故障阈值退出正常候选且实际改用备用 Key 时私聊主人/管理员；
             * 不向普通群聊广播，不发送 Key 值或聊天正文。
             */
            keyFailoverNotify: {
                enabled: true
            },
            bym: {
                enable: false,
                enableTools: false, // 是否允许伪人模式使用工具
                probability: 0.02,
                temperature: 0.9,
                maxTokens: 150,
                recall: false,
                model: '',
                systemPrompt:
                    '你是一个真实的人类用户，正在和朋友们聊天。请用简短、自然、口语化的方式回复，就像真人一样。不要说你是AI。',
                // 继承人格配置：启用后会使用用户/群组的独立人格设置
                inheritPersonality: true,
                // 关键词是否强制触发伪人；false 时关键词只触发正常对话，伪人仅按概率
                keywordTrigger: true,
                // 关键词预设映射：{ "关键词": "预设ID" }
                presetMap: {},
                // 仅伪人模式可用的功能
                exclusiveFeatures: ['groupSummary', 'userPortrait']
            },
            // 游戏模式配置（Galgame等）
            game: {
                probability: 0.3, // 非@触发时的响应概率（30%）
                enableTools: true, // 是否允许游戏模式使用工具
                temperature: 0.8,
                maxTokens: 1000
            },
            // 主动聊天配置
            proactiveChat: {
                enabled: false, // 全局开关
                // 轮询配置
                pollInterval: 5, // 轮询间隔（分钟）
                minMessagesBeforeTrigger: 10, // 触发前最少需要的群消息数
                maxConcurrentTriggers: 3, // 单次轮询最大触发群数

                // 概率配置
                baseProbability: 0.05, // 基础触发概率 (5%)
                maxProbability: 0.5, // 最大触发概率上限 (50%)

                // 时段配置 - 静默时段不主动发言
                quietHoursStart: 0, // 静默开始时间（0-23，支持跨天如23表示23:00开始）
                quietHoursEnd: 6, // 静默结束时间（0-23）
                allowQuietHoursOverride: false, // 是否允许在静默时段触发

                // 时段概率乘数 - 不同时段的触发概率调整
                timePeriodMultipliers: {
                    late_night: 0.1, // 深夜 (0:00-5:00) 大幅降低
                    early_morning: 0.3, // 清晨 (5:00-7:00) 降低
                    morning: 1.0, // 上午 (7:00-12:00) 正常
                    afternoon: 1.2, // 下午 (12:00-18:00) 略高
                    evening: 1.5, // 傍晚 (18:00-21:00) 最活跃
                    night: 0.8 // 晚上 (21:00-24:00) 略低
                },

                // 星期乘数 - 不同日期的触发概率调整
                useWeekdayMultiplier: true, // 是否启用星期乘数
                weekdayMultipliers: {
                    0: 1.3, // 周日
                    1: 0.8, // 周一（工作日开始，较低）
                    2: 0.9, // 周二
                    3: 1.0, // 周三
                    4: 1.0, // 周四
                    5: 1.2, // 周五
                    6: 1.4 // 周六（周末，较高）
                },

                // 活跃度检测配置
                highFreqMessagesPerMinute: 2, // 判定为高频对话的消息速率（条/分钟）
                activeMessagesIn30Min: 15, // 30分钟内达到此消息数判定为活跃
                lowMessagesIn30Min: 3, // 30分钟内低于此消息数判定为低活跃
                deadMinutesWithoutMessage: 120, // 超过此分钟数无消息判定为死群
                inactiveMinutesLimit: 180, // 最近活跃距离现在超过该分钟则不主动触发

                // 活跃度级别乘数
                activityMultipliers: {
                    dead: 0, // 死群不触发
                    low: 0.3, // 低活跃降低概率
                    normal: 1.0, // 正常
                    active: 1.5, // 活跃提高概率
                    high_freq: 0.1 // 高频对话中大幅降低（避免打扰）
                },

                // AI配置
                model: '', // 使用的模型（留空使用默认）
                systemPrompt:
                    '你是群里的一员，正在查看群聊记录。根据最近的聊天内容，自然地参与讨论或发起新话题。保持简短、口语化、有趣。',
                maxTokens: 150,
                temperature: 0.9,

                // 群配置
                enabledGroups: [], // 启用的群列表，空表示所有群
                blacklistGroups: [], // 黑名单群

                // 防刷屏
                cooldownMinutes: 30, // 同一群触发后的冷却时间（分钟）
                maxDailyMessages: 20, // 每日每群最大主动消息数
                maxHourlyMessages: 5, // 每小时每群最大主动消息数

                // 记忆和上下文
                useGroupContext: true, // 使用群聊上下文
                contextMessageCount: 20 // 携带的上下文消息数
            },
            // 会话追踪配置 - 智能识别用户是否在继续与机器人对话
            conversationTracking: {
                enabled: false, // 是否启用会话追踪
                timeout: 2, // 追踪超时时间（分钟）
                throttle: 3, // AI判断节流间隔（秒）
                batchDelay: 3, // 批量判断延迟（秒）
                model: '' // 判断用模型（留空使用调度模型或默认模型）
            },
            // 工具调用配置
            tools: {
                showCallLogs: true, // 显示工具调用日志
                useForwardMsg: true, // 工具日志使用合并转发
                parallelExecution: true, // 启用并行工具执行
                sendIntermediateReply: true, // 工具调用前发送模型的中间回复
                // 工具组配置
                useToolGroups: false // 启用工具组模式
            },
            // 工具组定义（可在面板配置）
            toolGroups: [
                {
                    index: 0,
                    name: 'system',
                    description: '系统工具：获取时间、日期、系统信息等',
                    tools: ['get_time', 'get_date', 'get_system_info']
                },
                {
                    index: 1,
                    name: 'qq',
                    description: 'QQ操作：发消息、获取群信息、管理成员等',
                    tools: ['send_message', 'get_group_info', 'get_member_info', 'kick_member', 'mute_member']
                },
                {
                    index: 2,
                    name: 'web',
                    description: '网络工具：搜索、获取网页内容、访问URL等',
                    tools: ['web_search', 'fetch_url', 'read_webpage']
                },
                {
                    index: 3,
                    name: 'file',
                    description: '文件操作：读写文件、列目录等',
                    tools: ['read_file', 'write_file', 'list_directory']
                },
                {
                    index: 4,
                    name: 'memory',
                    description: '记忆管理：保存和检索用户记忆',
                    tools: ['save_memory', 'get_memory', 'search_memory']
                },
                {
                    index: 5,
                    name: 'image',
                    description: '图像处理：生成、编辑、分析图片',
                    tools: ['generate_image', 'edit_image', 'analyze_image']
                }
            ],
            builtinTools: {
                enabled: true,
                // 允许的工具列表，空数组表示允许所有
                allowedTools: [],
                // 禁用的工具列表
                disabledTools: [],
                // 危险工具需要确认
                dangerousTools: [
                    'kick_member',
                    'mute_member',
                    'recall_message',
                    'mute_all',
                    'set_group_admin',
                    'set_group_card',
                    'set_group_title',
                    'set_group_name',
                    'send_group_notice',
                    'delete_group_notice',
                    'write_file',
                    'delete_file',
                    'move_file',
                    'copy_file',
                    'create_directory',
                    'execute_command'
                ],
                /*
                 * 用户显式豁免的工具：最终生效名单 = (内置默认 ∪ dangerousTools) - dangerousToolsExcluded
                 * 单独列一份是因为拦截端必须对默认黑名单取并集（否则 dangerousTools 为空数组时
                 * execute_command 等会失去保护），此时若只从 dangerousTools 删除，
                 * 面板上的「取消危险标记」会被并集重新加回，表现为取消不生效
                 */
                dangerousToolsExcluded: [],
                // 是否允许危险操作
                allowDangerous: false,
                approvalMode: 'auto',
                approvalTimeoutMs: 60000,
                approvalLowRiskTools: [],
                approvalMediumRiskTools: [],
                approvalHighRiskTools: [],
                approvalBypassTools: [],
                approvalAllowSessionBypass: true,
                approvalSessionBypassMaxRisk: 'medium'
            },
            /*
             * 渠道列表，每个渠道的配置结构：
             * {
             *   id: string,                    // 渠道ID（唯一标识）
             *   name: string,                   // 渠道名称
             *   adapterType: string,            // 适配器类型: 'openai' | 'claude' | 'gemini'
             *   baseUrl: string,                // 单个Base URL（兼容旧格式）
             *   baseUrls: string[],             // 多个Base URL数组（支持自动选择最优延迟）
             *   baseUrlLatencies: object,       // Base URL延迟测试结果 { url: latency(ms) }
             *   selectedBaseUrlIndex: number,    // 当前选中的Base URL索引
             *   apiKey: string,                 // API密钥
             *   apiKeys: array,                 // 多API Key配置（支持轮询策略）
             *   strategy: string,               // API Key轮询策略: 'round-robin' | 'random' | 'weighted' | 'least-used' | 'failover'
             *   models: string[],               // 支持的模型列表
             *   enabled: boolean,               // 是否启用
             *   priority: number,               // 优先级（数字越小优先级越高）
             *   chatPath: string,               // 自定义对话接口路径（兼容旧格式，如 '/chat/completions'）
             *   modelsPath: string,              // 自定义模型列表路径（兼容旧格式，如 '/models'）
             *   openaiResponses: object,         // OpenAI Responses API SDK参数透传；原生skills需放在 tools[].environment.skills
             *   endpoints: {                    // 自定义端点配置（优先使用，覆盖chatPath/modelsPath）
             *     chat: string,                  // 对话端点，如 '/chat/completions' 或 '/v1/chat'
             *     models: string,                // 模型列表端点，如 '/models' 或 '/v1/models'
             *     embeddings: string,            // 嵌入端点，如 '/embeddings' 或 '/v1/embeddings'
             *     images: string                 // 图像生成端点，如 '/images/generations' 或 '/v1/images'
             *   },
             *   customHeaders: object,          // 自定义请求头
             *   headersTemplate: string,        // 请求头JSON模板（支持占位符）
             *   requestBodyTemplate: string,    // 请求体JSON模板（支持占位符）
             *   systemPromptConfig: {           // 单渠道系统提示词传递策略（未配置则保持默认行为）
             *     mode: string,                 // 'inherit' | 'replace' | 'disable'
             *     target: string,               // 'messages' | 'instructions' | 'top_level_text' | 'top_level_object'
             *     fieldName: string,            // target 为顶层字段模式时使用，例如 systeam
             *     role: string,                 // 'auto' | 'system' | 'developer' | 自定义 role
             *     override: string,             // 单渠道系统提示词覆盖
             *     prefix: string,               // 系统提示前缀
             *     suffix: string                // 系统提示后缀
             *   },
             *   auth: {                         // 认证方式配置
             *     type: string,                 // 认证类型: 'bearer' | 'api-key' | 'custom'
             *     headerName: string,           // 自定义认证头名称
             *     prefix: string                 // 认证值前缀
             *   },
             *   imageConfig: {                  // 图片处理配置
             *     transferMode: string,         // 图片传递方式: 'base64' | 'url' | 'auto'
             *     requiresBase64: boolean,      // 该端点是否要求 base64 图片；transferMode 为 'auto' 时优先采用此声明，
             *                                   // 不声明则按模型名推断（仅 Gemini 系列判为需要），
             *                                   // 供 glm-4v / qwen-vl / 网关重命名后的视觉模型显式指定
             *     convertFormat: boolean,       // 是否转换图片格式
             *     targetFormat: string,         // 目标格式: 'png' | 'jpeg' | 'auto'
             *     compress: boolean,            // 是否压缩图片
             *     quality: number,              // 压缩质量 (0-100)
             *     maxSize: number,              // 最大尺寸（像素）
             *     processAnimated: boolean       // 是否处理动图
             *   },
             *   experimental: {                 // 端点能力声明（仅 OpenAI 兼容适配器读取）
             *     supportsReasoningParams: boolean, // 该端点是否接受推理模型专有参数
             *                                   // （developer 角色 / max_completion_tokens / reasoning_effort）；
             *                                   // 不声明则按模型名推断（模型名含 gemini 时判为不接受）。
             *                                   // 非推理模型的兼容网关开启思考开关会收到 400 时，置为 false
             *     ws: object                    // Responses API 的 WebSocket 传输配置
             *   },
             *   timeout: {                      // 超时配置
             *     connect: number,              // 连接超时（毫秒）
             *     read: number,                 // 读取超时（毫秒），期望的整体请求超时
             *     maxTimeout: number            // 最大超时（毫秒），单次请求硬上限，0 表示不限制；
             *                                   // 生效值为 min(read, maxTimeout)，超时即判失败并由重试链路继续重试
             *   },
             *   retry: {                        // 重试配置（已被 ChatService 消费，驱动同渠道重试）
             *     maxAttempts: number,          // 同渠道连续失败多少次后强制切换渠道（含空响应）
             *     delay: number,                // 同渠道重试间隔（毫秒），也作为退避基数 baseDelay
             *     backoff: string               // 退避策略: 'exponential' | 'linear' | 'fixed'
             *   },
             *   quota: {                        // 配额配置
             *     daily: number,                // 每日配额（0=无限制）
             *     hourly: number,               // 每小时配额（0=无限制）
             *     perMinute: number             // 每分钟配额（0=无限制）
             *   },
             *   weight: number,                 // 负载均衡权重 (1-100)
             *   overrides: {                   // 参数覆盖配置
             *     temperature: number,          // 固定温度（0-2），强制覆盖渠道默认与预设温度
             *     disableTemperature: boolean,  // true 表示该渠道请求不携带 temperature 字段
             *     modelTemperatures: object,    // 模型级温度覆盖 { "model": { disableTemperature, temperature } }
             *     maxTokens: number,            // 最大token覆盖
             *     modelMapping: object,        // 模型映射 { "requested": "actual" }
             *     systemPromptPrefix: string,   // 系统提示前缀
             *     systemPromptSuffix: string    // 系统提示后缀
             *   },
             *   advanced: {                     // 高级配置
             *     streaming: { enabled: false, chunkSize: 1024 },
             *     thinking: {
             *       enableReasoning: false,
             *       defaultLevel: 'medium',
             *       adaptThinking: true,
             *       sendThinkingAsMessage: false,
             *       vendorThinkingControl: 'auto'  // 'auto' | 'off' | 'glm'
             *     },
             *     llm: {
             *       temperature: 0.7,
             *       maxTokens: 4000,
             *       topP: 1,
             *       frequencyPenalty: 0,
             *       presencePenalty: 0,
             *       maxCharacters: 0  // 字符上限，0 = 不限制，超出上限时从最旧的历史消息开始清理
             *     }
             *   },
             *   status: string,                 // 渠道状态: 'idle' | 'active' | 'error' | 'disabled' | 'quota_exceeded'
             *   lastHealthCheck: number,        // 最后健康检查时间戳
             *   testedAt: number,              // 最后测试时间戳
             *   errorCount: number,             // 错误计数
             *   lastErrorTime: number           // 最后错误时间戳
             * }
             *
             * 多Base URL配置说明：
             * - baseUrls: 支持配置多个Base URL，系统会自动测试延迟并选择最优的
             * - baseUrlLatencies: 延迟测试结果，格式为 { "url": latency(ms) }
             * - selectedBaseUrlIndex: 当前选中的Base URL索引（自动选择或手动指定）
             * - 当第一个Base URL不可用时，系统会自动切换到下一个Base URL
             *
             * 自定义端点配置说明：
             * - endpoints: 优先使用此配置，支持自定义所有API端点
             * - chatPath/modelsPath: 兼容旧格式，如果未配置endpoints则使用此配置
             * - 如果都未配置，则使用适配器默认端点
             */
            channels: [],
            mcp: {
                enabled: true,
                /*
                 * MCP 超时配置（毫秒）
                 * 支持从全局配置统一控制所有 MCP 客户端的超时行为
                 * 单个服务器配置中的 timeouts 字段可覆盖全局值
                 */
                timeouts: {
                    connect: 30000, // 连接超时
                    request: 1800000, // 请求超时：30 分钟（image_create 等长耗时工具）
                    sseConnect: 15000, // SSE 连接超时
                    sseEndpoint: 2000, // SSE endpoint 等待超时
                    startup: 5000, // 进程启动超时
                    ping: 5000, // ping 超时
                    heartbeat: 30000, // 心跳间隔
                    terminate: 3000 // 进程强制终止超时
                },
                /*
                 * MCP Server 暴露配置
                 * 将插件内置工具以标准 MCP 协议暴露给外部客户端
                 * 访问路径: /chatai/mcp
                 */
                server: {
                    enabled: false, // 是否启用 MCP Server 暴露（默认关闭）
                    apiKey: '' // Bearer Token 鉴权密钥，留空则无法访问
                }
            },
            bilibili: {
                sessdata: '' // B站登录Cookie的SESSDATA，用于获取AI视频总结
            },
            redis: {
                enabled: true,
                host: '127.0.0.1',
                port: 6379,
                password: '',
                db: 0
            },
            images: {
                storagePath: './data/images',
                maxSize: 10 * 1024 * 1024,
                allowedFormats: ['jpg', 'jpeg', 'png', 'gif', 'webp']
            },
            web: {
                port: 3000,
                sharePort: false, // TRSS环境下共享端口
                mountPath: '/chatai', // TRSS共享端口时的挂载路径
                /*
                 * 额外允许跨域访问的来源，形如 https://panel.example.com
                 * 同源、本机回环地址、web.publicUrl 与 web.loginLinks 已默认放行，无需重复填写
                 */
                corsOrigins: []
            },
            update: {
                autoCheck: true, // 启用自动检查更新
                checkOnStart: true, // 启动时检查更新
                autoUpdate: false, // 自动更新（不推荐）
                autoRestart: false, // 更新后自动重启
                notifyMaster: true // 有更新时通知主人
            },
            proxy: {
                enabled: false,
                profiles: [],
                scopes: {
                    browser: { enabled: false, profileId: null },
                    api: { enabled: false, profileId: null },
                    channel: { enabled: false, profileId: null }
                }
            },
            context: {
                maxMessages: 20,
                maxTokens: 4000,
                cleaningStrategy: 'auto', // 'auto', 'manual'
                autoSummarize: {
                    enabled: true,
                    intervalMinutes: 10,
                    maxMessagesBefore: 60, // 超过此消息数且长时间未活跃则总结
                    minInactiveMinutes: 30, // 在该时间段无人发言才会总结
                    retainMessagesAfterSummary: 5, // 总结后保留的最近消息数量
                    model: '', // 为空使用默认模型
                    maxTokens: 400, // 总结输出长度
                    windowMessages: 80 // 参与总结的最多消息数
                },
                // 隔离模式配置
                isolation: {
                    groupUserIsolation: false, // 群聊用户隔离（false=群共享上下文, true=每用户独立）
                    privateIsolation: true // 私聊隔离（每用户独立上下文）
                },
                // 自动上下文配置
                autoContext: {
                    enabled: true, // 启用自动上下文
                    maxHistoryMessages: 20, // 携带的历史消息数量
                    includeToolCalls: false // 是否包含工具调用记录
                },
                // 定量自动结束对话
                autoEnd: {
                    enabled: false, // 是否启用自动结束
                    maxRounds: 50, // 最大对话轮数（用户+AI各算1轮）
                    notifyUser: true, // 结束时是否通知用户
                    notifyMessage: '对话已达到最大轮数限制，已自动开始新会话。'
                },
                // 群聊上下文传递
                groupContextSharing: true,
                // 全局系统提示词
                globalSystemPrompt: '',
                // 全局提示词模式: append(追加) | prepend(前置) | override(覆盖)
                globalPromptMode: 'append'
            },
            memory: {
                enabled: false,
                storage: 'database', // 使用数据库存储
                autoExtract: true, // 自动从对话提取记忆
                pollInterval: 180, // 轮询间隔（分钟）——默认 3 小时，避免频繁总结
                minPollInterval: 180, // 同一用户两次轮询总结的最小间隔（分钟）
                pollBatchSize: 20, // 单轮轮询最多处理的用户数
                maxMemories: 50, // 每用户最大记忆数
                model: '', // 记忆提取使用的模型（留空使用默认模型）
                maxOutputTokens: 0, // 单次记忆 LLM 输出上限（0 保留各入口默认值）
                // 记忆 LLM 频率与并发控制
                llmConcurrency: 2, // 记忆相关 LLM 请求的全局并发上限（1-8）
                summaryFallbackModel: '', // 记忆提取、总结共用备选模型（空值不跨模型回退）
                llmTimeoutMs: 60000, // 单次记忆 LLM 请求超时（毫秒）
                summarizeCooldownMinutes: 120, // 同一用户两次总结的最小间隔（分钟）
                minNewMessages: 6, // 冷却期满后还需累计的新消息条数
                // 群聊上下文采集
                groupContext: {
                    enabled: true, // 启用群聊上下文采集
                    collectInterval: 10, // 采集间隔（分钟）
                    maxMessagesPerCollect: 50, // 每次采集最大消息数
                    analyzeThreshold: 20, // 触发分析的最小消息数
                    extractUserInfo: true, // 提取用户信息作为记忆
                    extractTopics: true, // 提取讨论话题
                    extractRelations: true // 提取用户关系
                }
            },
            presets: {
                // 默认预设 ID
                defaultId: 'default',
                // 是否允许用户切换预设
                allowUserSwitch: true,
                // 每个用户/群可以有独立的预设
                perUserPreset: false,
                perGroupPreset: false
            },
            // 人格优先级配置
            personality: {
                // 优先级顺序，越靠前优先级越高
                // 可选值: group_user(群内用户独立人格), group(群聊人格), user(用户全局人格), default(默认预设)
                priority: ['group', 'group_user', 'user', 'default'],
                // 是否启用独立人格（设置后完全替换默认，不拼接）
                useIndependent: true,
                // 独立人格上下文设置
                isolateContext: {
                    enabled: false, // 启用独立上下文（不与其他预设共享对话历史）
                    clearOnSwitch: false // 切换人格时是否清除上下文
                }
            },
            loadBalancing: {
                strategy: 'priority' // 'priority', 'round-robin', 'random'
            },
            thinking: {
                enabled: true, // 思考适配总开关（关闭后不解析和显示思考内容）
                defaultLevel: 'low', // 思考深度: 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'auto'
                enableReasoning: false, // 启用推理模式（发送reasoning参数给API）
                reasoningBudgetTokens: 0, // 推理预算 tokens，0 表示不指定
                showThinkingContent: true, // 显示思考内容
                useForwardMsg: true // 思考内容使用合并转发
            },
            // 渲染配置
            render: {
                mathFormula: true, // 启用数学公式自动渲染为图片
                theme: 'light', // 渲染主题: 'light' | 'dark'
                width: 800 // 渲染宽度
            },
            // 输出优化配置
            output: {
                // 长文本处理
                longText: {
                    enabled: true, // 启用长文本优化
                    threshold: 500, // 长文本阈值（字符数）
                    mode: 'forward', // 处理模式: 'auto' | 'forward' | 'image' | 'none'（默认合并转发）
                    forwardTitle: 'AI 回复' // 合并转发标题
                },
                sentenceOutput: {
                    enabled: false, // 启用按句输出
                    allSentences: false, // 全部按句输出（否则仅伪人模式）
                    minDelay: 300, // 句子间最小延迟（毫秒）
                    maxDelay: 1500, // 句子间最大延迟（毫秒）
                    randomDelay: true // 随机延迟（更自然）
                }
            },
            // 高级功能
            features: {
                groupSummary: {
                    enabled: true, // 群聊总结功能
                    maxMessages: 100, // 总结最近N条消息
                    autoTrigger: false, // 自动触发（伪人模式下）
                    maxChars: 6000, // 总结最大字符数
                    // 全局定时推送配置（群组未单独配置时使用）
                    push: {
                        enabled: false, // 全局启用定时推送
                        intervalType: 'day', // 推送间隔类型: 'hour' | 'day'
                        intervalValue: 1, // 推送间隔值
                        pushHour: 20, // 每日推送时间（小时，0-23）
                        messageCount: 100, // 总结消息数量
                        model: '', // 总结使用的模型（留空使用默认）
                        modernStyle: true // 定时推送是否使用现代风格渲染（与 #今日群聊 / #群聊总结2 一致）
                    }
                },
                userPortrait: {
                    enabled: true, // 个人画像分析
                    minMessages: 100 // 期望拉取的消息数量；实际超过20条有效发言即可分析
                },
                // 戳一戳响应（默认关闭，需在面板开启）
                poke: {
                    enabled: false, // 启用戳一戳响应
                    pokeBack: false, // 是否回戳
                    message: '别戳了~' // AI失败时的默认回复
                },
                // 表情回应处理（默认关闭，需在面板开启）
                reaction: {
                    enabled: false, // 启用表情回应处理
                    prompt: '', // 添加回应的提示词模板（留空使用默认）
                    removePrompt: '' // 取消回应的提示词模板（留空使用默认）
                },
                // 消息撤回响应（默认关闭）
                recall: {
                    enabled: false, // 启用撤回响应
                    aiResponse: true, // 使用AI响应撤回
                    prompt: '' // 自定义提示词（留空使用默认）
                },
                // 入群欢迎（默认关闭）
                welcome: {
                    enabled: false, // 启用入群欢迎
                    message: '', // 默认欢迎语（空则使用AI生成）
                    prompt: '' // 自定义提示词（留空使用默认）
                },
                // 退群通知（默认关闭）
                goodbye: {
                    enabled: false, // 启用退群通知
                    aiResponse: false, // 使用AI响应退群
                    prompt: '' // 自定义提示词（留空使用默认）
                },
                // 禁言事件响应（默认关闭）
                ban: {
                    enabled: false, // 启用禁言响应
                    aiResponse: true, // 使用AI响应禁言
                    prompt: '' // 自定义提示词（留空使用默认）
                },
                // 管理员变更响应（默认关闭）
                admin: {
                    enabled: false, // 启用管理员变更响应
                    prompt: '' // 自定义提示词（留空使用默认）
                },
                // 运气王响应（默认关闭）
                luckyKing: {
                    enabled: false, // 启用运气王响应
                    congratulate: false, // 祝贺他人成为运气王
                    prompt: '' // 自定义提示词（留空使用默认）
                },
                // 荣誉变更响应（默认关闭）
                honor: {
                    enabled: false, // 启用荣誉响应（龙王、群聊之火等）
                    prompt: '' // 自定义提示词（留空使用默认）
                },
                // 精华消息响应（默认关闭）
                essence: {
                    enabled: false, // 启用精华消息响应
                    prompt: '' // 自定义提示词（留空使用默认）
                },
                // AI绘图
                imageGen: {
                    enabled: true, // 启用绘图功能
                    customPrefix: '', // 自定义绘图触发前缀（如"画"、"draw"），留空使用默认命令
                    model: 'gemini-3-pro-image', // 默认绘图模型（文生图和图生图共用）
                    text2imgModel: '', // 文生图独立模型（留空使用默认绘图模型）
                    img2imgModel: '', // 图生图独立模型（留空使用默认绘图模型）
                    videoModel: 'veo-2.0-generate-001', // 视频生成模型
                    timeout: 600000, // 超时时间（毫秒）
                    maxImages: 3, // 最大图片数
                    /*
                     * 绘图结果发送模式：
                     * direct - 直接发送图片（默认）
                     * link_qrcode - 发送默认占位图 + 图片链接 + 二维码
                     * hybrid - 发送图片 + 图片链接 + 二维码
                     */
                    sendMode: 'direct',
                    /* 默认占位图（link_qrcode 模式使用），支持本地路径或 URL */
                    defaultImage: '',
                    /* 图片访问基础URL（留空自动从 web.publicUrl 或本地地址获取） */
                    imageBaseUrl: '',
                    // API列表（支持 apiFormat: auto/openai-chat/openai-images/gemini/stable-diffusion）
                    apis: [{ baseUrl: 'https://business.928100.xyz/v1/chat/completions', apiKey: 'X-Free' }],
                    // 预设来源配置
                    presetSources: [{ name: '云端预设', url: 'https://ht.pippi.top/data.json', enabled: true }],
                    // 自定义预设（面板可编辑）
                    customPresets: []
                },
                // 语音回复（旧配置，兼容）
                voiceReply: {
                    enabled: false, // 启用语音回复
                    ttsProvider: 'system', // TTS提供者
                    triggerOnTool: false, // 工具调用后语音回复
                    triggerAlways: false, // 总是语音回复
                    maxTextLength: 500 // 最大文本长度
                }
            },
            // AI声聊配置（QQ原生功能）
            voice: {
                enabled: false, // 全局开关
                defaultCharacter: '', // 默认AI声聊角色
                maxTextLength: 500 // 最大文本长度
            },
            streaming: {
                enabled: true
            },
            // IP探针配置
            probe: {
                serverUrl: 'http://127.0.0.1:9527', // 探针服务器地址
                secretKey: 'your-secret-key-change-me' // API密钥，需与服务端一致
            },
            // AI触发配置
            trigger: {
                private: {
                    enabled: true, // 是否响应私聊
                    mode: 'prefix', // 私聊触发模式: 'always'(总是), 'prefix'(需前缀), 'off'(关闭)
                    blacklistUsers: [], // 私聊用户黑名单
                    whitelistUsers: [] // 私聊用户白名单（空=不限）
                },
                group: {
                    enabled: true, // 是否响应群聊
                    at: true, // @机器人触发
                    prefix: true, // 前缀触发
                    keyword: false, // 关键词触发
                    random: false, // 随机触发
                    randomRate: 0.05, // 随机触发概率
                    blacklistUsers: [], // 群聊用户黑名单
                    whitelistUsers: [], // 群聊用户白名单（空=不限）
                    blacklistGroups: [], // 群号黑名单
                    whitelistGroups: [] // 群号白名单（空=不限）
                },
                prefixes: ['#chat'], // 前缀列表
                keywords: [], // 关键词列表
                collectGroupMsg: true // 采集群消息用于记忆
            }
        }
    }

    /**
     * 原子持久化配置快照，仅在成功后发布到内存。
     * @param {Object} [snapshot=this.config]
     */
    save(snapshot = this.config) {
        const content = yaml.stringify(snapshot)
        const temporaryPath = path.join(
            path.dirname(this.configPath),
            `.${path.basename(this.configPath)}.${process.pid}.${randomUUID()}.tmp`
        )
        let fd
        let temporaryCreated = false
        try {
            fd = fs.openSync(temporaryPath, 'wx', 0o600)
            temporaryCreated = true
            fs.writeFileSync(fd, content, 'utf-8')
            fs.fsyncSync(fd)
            fs.closeSync(fd)
            fd = undefined
            fs.renameSync(temporaryPath, this.configPath)
            temporaryCreated = false
            this.config = snapshot
        } finally {
            if (fd !== undefined) {
                try {
                    fs.closeSync(fd)
                } catch {}
            }
            if (temporaryCreated) {
                try {
                    fs.unlinkSync(temporaryPath)
                } catch {}
            }
        }
    }

    /**
     * Get configuration value
     * @param {string} [key]
     */
    get(key) {
        if (!key) return this.config
        const keys = key.split('.')
        // 非法路径直接视为不存在，避免读取到 Object.prototype 上的属性
        if (!isSafeConfigPath(keys)) return undefined
        let value = this.config
        for (const k of keys) {
            value = value?.[k]
        }
        return value
    }

    /**
     * Set configuration value
     * @param {string} key
     * @param {any} value
     * @throws {Error} 当 key 含有 __proto__ / constructor / prototype 等危险片段时抛出
     */
    set(key, value) {
        if (typeof key !== 'string') {
            throw new TypeError('配置路径必须是字符串')
        }
        this.setMany({ [key]: value })
    }

    /**
     * 同步事务式替换根键与点分路径，不隐式深度合并。
     * @param {Object<string, any>} updates - 按自有键的枚举顺序应用替换。
     * @throws {Error} 校验或持久化失败时保留旧快照。
     */
    setMany(updates) {
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
            throw new TypeError('配置更新必须是对象')
        }
        const entries = Object.entries(updates)
        for (const [key] of entries) {
            assertSafeConfigPath(key.split('.'), key)
        }
        if (entries.length === 0) return

        const { snapshot, replacements } = cloneConfigValue({ snapshot: this.config, replacements: entries })
        for (const [key, value] of replacements) {
            const keys = key.split('.')
            let obj = snapshot
            for (let i = 0; i < keys.length - 1; i++) {
                if (!Object.hasOwn(obj, keys[i]) || !obj[keys[i]]) {
                    obj[keys[i]] = {}
                }
                obj = obj[keys[i]]
            }
            obj[keys[keys.length - 1]] = value
        }
        this.save(snapshot)
    }
}

const config = new Config()
export default config
