/**
 * 配置路由模块
 */
import express from 'express'
import config, {
    cloneConfigValue,
    FORBIDDEN_CONFIG_KEYS,
    isSafeConfigPath,
    isValidMemoryMaxOutputTokens
} from '../../../config/config.js'
import { ChaiteResponse } from './shared.js'
import { chatLogger } from '../../core/utils/logger.js'
import { groupSummaryPushService } from '../group/GroupSummaryPushService.js'

const router = express.Router()

router.use((_req, res, next) => {
    res.setHeader('Cache-Control', 'no-store')
    next()
})

/** 从配置中投影允许公开的设置字段，不返回认证凭证。 */
function pickSettings(settings, keys) {
    return Object.fromEntries(keys.filter(key => Object.hasOwn(settings || {}, key)).map(key => [key, settings[key]]))
}

// GET /config - 获取配置
router.get('/', (req, res) => {
    try {
        const safeConfig = {
            basic: config.get('basic'),
            admin: config.get('admin'),
            llm: config.get('llm'),
            presets: config.get('presets'),
            trigger: config.get('trigger'),
            context: config.get('context'),
            bym: config.get('bym'),
            proactiveChat: config.get('proactiveChat'),
            game: config.get('game'),
            tools: config.get('tools'),
            personality: config.get('personality'),
            thinking: config.get('thinking'),
            output: config.get('output'),
            render: config.get('render'),
            features: config.get('features'),
            memory: config.get('memory'),
            mcp: {
                ...pickSettings(config.get('mcp'), ['enabled', 'timeouts']),
                server: pickSettings(config.get('mcp.server'), ['enabled'])
            },
            errorNotify: config.get('errorNotify'),
            web: {
                enabled: config.get('web.enabled'),
                port: config.get('web.port'),
                loginLinks: config.get('web.loginLinks') || [],
                publicUrl: config.get('web.publicUrl') || '',
                hasPermanentToken: Boolean(config.get('web.permanentAuthToken'))
            }
        }
        res.json(ChaiteResponse.ok(safeConfig))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

/**
 * 深度合并对象的辅助函数
 *
 * 会跳过 __proto__ / constructor / prototype 等键名：
 * express.json() 底层的 JSON.parse 会把请求体中的 __proto__ 建为自有可枚举属性，
 * 因此 Object.keys 能遍历到它，而 target[key] = ... 会命中原型 setter 造成全进程原型链污染。
 *
 * @param {Object} target - 目标对象，会被就地修改
 * @param {Object} source - 数据来源
 * @returns {Object} 合并后的 target
 */
function deepMerge(target, source) {
    for (const key of Object.keys(source)) {
        if (FORBIDDEN_CONFIG_KEYS.has(key)) continue
        if (source[key] && typeof source[key] === 'object' && !Array.isArray(source[key])) {
            if (!target[key] || typeof target[key] !== 'object' || Array.isArray(target[key])) {
                target[key] = {}
            }
            deepMerge(target[key], source[key])
        } else {
            target[key] = source[key]
        }
    }
    return target
}

/** 只校验本次提交，避免手改 YAML 的旧值阻断无关设置。 */
function validateMemoryLimitUpdate(keys, value) {
    if (keys[0] !== 'memory') return
    const field = 'maxOutputTokens'
    let valid = true
    if (keys.length === 1) {
        // 替换整个 memory 段也会删除已有上限及其他记忆设置。
        valid =
            !!value &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            (!Object.hasOwn(value, field) || isValidMemoryMaxOutputTokens(value[field]))
    } else if (keys[1] === field) {
        valid = keys.length === 2 && isValidMemoryMaxOutputTokens(value)
    }
    if (!valid) {
        throw Object.assign(new Error('memory.maxOutputTokens 必须是非负安全整数（0 使用默认限额）'), { status: 400 })
    }
}

/** 在独立快照上准备更新，避免后续校验失败时污染运行中配置。 */
function prepareConfigUpdates(updates) {
    const prepared = cloneConfigValue(config.config)
    for (const [key, value] of Object.entries(updates)) {
        const keys = key.split('.')
        if (!isSafeConfigPath(keys)) {
            throw Object.assign(new Error(`非法的配置项: ${key}`), { status: 400 })
        }
        validateMemoryLimitUpdate(keys, value)
        let target = prepared
        for (const segment of keys.slice(0, -1)) {
            if (!Object.hasOwn(target, segment) || !target[segment]) target[segment] = {}
            if (typeof target[segment] !== 'object') {
                throw Object.assign(new Error(`配置路径不是对象: ${key}`), { status: 400 })
            }
            target = target[segment]
        }
        const last = keys.at(-1)
        const previous = Object.hasOwn(target, last) ? target[last] : undefined
        target[last] =
            value && typeof value === 'object' && !Array.isArray(value) ? deepMerge({ ...previous }, value) : value
    }
    return prepared
}

// POST /config - 更新配置（支持深度合并）
router.post('/', async (req, res) => {
    try {
        const updates = req.body
        if (!updates || typeof updates !== 'object' || Array.isArray(updates)) {
            return res.status(400).json(ChaiteResponse.fail(null, '请求体必须是配置对象'))
        }
        config.save(prepareConfigUpdates(updates))
        chatLogger.debug('[WebServer] 配置已保存')

        // 如果更新了推送相关配置，重载推送服务
        if (updates.features?.groupSummary?.push !== undefined) {
            try {
                groupSummaryPushService.reload()
            } catch {}
        }

        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(error.status === 400 ? 400 : 500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /config/advanced - 获取高级配置
router.get('/advanced', (req, res) => {
    try {
        res.json(
            ChaiteResponse.ok({
                llm: config.get('llm'),
                context: config.get('context'),
                tools: config.get('tools'),
                proxy: pickSettings(config.get('proxy'), ['enabled', 'scopes']),
                web: pickSettings(config.get('web'), ['enabled', 'port', 'sharePort', 'mountPath', 'corsOrigins']),
                redis: {
                    ...pickSettings(config.get('redis'), ['enabled', 'host', 'port', 'db']),
                    hasPassword: Boolean(config.get('redis.password'))
                },
                update: config.get('update')
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// PUT /config/advanced - 更新高级配置
router.put('/advanced', async (req, res) => {
    try {
        if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) {
            return res.status(400).json(ChaiteResponse.fail(null, '请求体必须是配置对象'))
        }
        for (const key of ['llm', 'context', 'tools', 'proxy', 'web', 'redis', 'update']) {
            const section = req.body[key]
            if (section != null && (typeof section !== 'object' || Array.isArray(section))) {
                return res.status(400).json(ChaiteResponse.fail(null, `配置段必须是对象: ${key}`))
            }
        }
        const { llm, context, tools, proxy, web, redis, update } = req.body
        if (redis && Object.hasOwn(redis, 'password') && typeof redis.password !== 'string') {
            return res.status(400).json(ChaiteResponse.fail(null, 'Redis 密码必须是字符串，清除时传空字符串'))
        }
        const updates = {}
        if (llm) updates.llm = { ...config.get('llm'), ...llm }
        if (context) updates.context = { ...config.get('context'), ...context }
        if (tools) updates.tools = { ...config.get('tools'), ...tools }
        if (proxy) updates.proxy = { ...config.get('proxy'), ...proxy }
        if (web) {
            const settings = pickSettings(web, ['enabled', 'port', 'sharePort', 'mountPath', 'corsOrigins'])
            if (Object.keys(settings).length) updates.web = { ...config.get('web'), ...settings }
        }
        if (redis) {
            const settings = pickSettings(redis, ['enabled', 'host', 'port', 'db', 'password'])
            if (Object.keys(settings).length) updates.redis = { ...config.get('redis'), ...settings }
        }
        if (update) updates.update = { ...config.get('update'), ...update }
        config.setMany(updates)
        chatLogger.debug('[ConfigRoutes] 高级配置已保存')
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /config/triggers - 获取触发器配置
router.get('/triggers', (req, res) => {
    try {
        res.json(ChaiteResponse.ok(config.get('trigger') || {}))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// PUT /config/triggers - 更新触发器配置
router.put('/triggers', async (req, res) => {
    try {
        config.set('trigger', req.body)
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /config/context - 获取上下文配置
router.get('/context', (req, res) => {
    try {
        res.json(ChaiteResponse.ok(config.get('context') || {}))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// PUT /config/context - 更新上下文配置
router.put('/context', async (req, res) => {
    try {
        config.set('context', { ...config.get('context'), ...req.body })
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /config/personality - 获取人格配置
router.get('/personality', (req, res) => {
    try {
        res.json(ChaiteResponse.ok(config.get('personality') || {}))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// PATCH /config/personality - 更新人格配置
router.patch('/personality', async (req, res) => {
    try {
        config.set('personality', { ...config.get('personality'), ...req.body })
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /config/links - 获取登录链接配置
router.get('/links', (req, res) => {
    try {
        res.json(
            ChaiteResponse.ok({
                loginLinks: config.get('web.loginLinks') || [],
                publicUrl: config.get('web.publicUrl') || ''
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// PUT /config/links - 更新登录链接配置
router.put('/links', async (req, res) => {
    try {
        const { loginLinks, publicUrl } = req.body
        const updates = {}
        if (loginLinks !== undefined) updates['web.loginLinks'] = loginLinks
        if (publicUrl !== undefined) updates['web.publicUrl'] = publicUrl
        config.setMany(updates)
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /config/proactive-chat - 获取主动聊天配置
router.get('/proactive-chat', (req, res) => {
    try {
        res.json(ChaiteResponse.ok(config.get('proactiveChat') || {}))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// PUT /config/proactive-chat - 更新主动聊天配置
router.put('/proactive-chat', async (req, res) => {
    try {
        const current = config.get('proactiveChat') || {}
        config.set('proactiveChat', { ...current, ...req.body })
        chatLogger.debug('[ConfigRoutes] 主动聊天配置已保存')
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /config/admin - 获取管理员配置
router.get('/admin', (req, res) => {
    try {
        res.json(ChaiteResponse.ok(config.get('admin') || {}))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// PUT /config/admin - 更新管理员配置
router.put('/admin', async (req, res) => {
    try {
        const current = config.get('admin') || {}
        config.set('admin', { ...current, ...req.body })
        chatLogger.debug('[ConfigRoutes] 管理员配置已保存')
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /config/init-status - 获取初始化状态
router.get('/init-status', (req, res) => {
    try {
        const initCompleted = config.get('system.initCompleted') || false
        const channels = config.get('channels') || []
        const defaultModel = config.get('llm.defaultModel') || ''
        const presets = config.get('presets') || []

        // 检查各项配置是否已完成
        const status = {
            initCompleted,
            hasChannels: channels.length > 0,
            hasDefaultModel: !!defaultModel,
            hasPresets: presets.length > 0,
            channelsCount: channels.length,
            defaultModel: defaultModel,
            // 详细步骤完成状态
            steps: {
                channel: channels.length > 0,
                model: !!defaultModel,
                preset: presets.length > 0,
                trigger: !!(config.get('trigger.prefixes')?.length > 0)
            }
        }

        res.json(ChaiteResponse.ok(status))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /config/init-complete - 标记初始化完成
router.post('/init-complete', async (req, res) => {
    try {
        config.setMany({ 'system.initCompleted': true, 'system.initCompletedAt': new Date().toISOString() })
        chatLogger.info('[ConfigRoutes] 初始化引导已完成')
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /config/init-reset - 重置初始化状态（允许重新显示引导）
router.post('/init-reset', async (req, res) => {
    try {
        config.set('system.initCompleted', false)
        chatLogger.info('[ConfigRoutes] 初始化状态已重置')
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /config/tour-status/:tourId - 获取引导完成状态
router.get('/tour-status/:tourId', (req, res) => {
    try {
        const { tourId } = req.params
        const tours = config.get('system.tours') || {}
        const tourStatus = tours[tourId] || {}

        res.json(
            ChaiteResponse.ok({
                tourId,
                completed: tourStatus.completed || false,
                skipped: tourStatus.skipped || false,
                completedAt: tourStatus.completedAt || null
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /config/tour-complete/:tourId - 标记引导已完成
router.post('/tour-complete/:tourId', async (req, res) => {
    try {
        const { tourId } = req.params
        const tours = cloneConfigValue(config.get('system.tours') || {})
        tours[tourId] = {
            completed: true,
            skipped: false,
            completedAt: new Date().toISOString()
        }
        config.set('system.tours', tours)
        chatLogger.info(`[ConfigRoutes] 引导 ${tourId} 已完成`)
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /config/tour-skip/:tourId - 标记引导已跳过
router.post('/tour-skip/:tourId', async (req, res) => {
    try {
        const { tourId } = req.params
        const tours = cloneConfigValue(config.get('system.tours') || {})
        tours[tourId] = {
            completed: false,
            skipped: true,
            skippedAt: new Date().toISOString()
        }
        config.set('system.tours', tours)
        chatLogger.info(`[ConfigRoutes] 引导 ${tourId} 已跳过`)
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /config/tour-reset/:tourId - 重置引导状态
router.post('/tour-reset/:tourId', async (req, res) => {
    try {
        const { tourId } = req.params
        const tours = cloneConfigValue(config.get('system.tours') || {})
        delete tours[tourId]
        config.set('system.tours', tours)
        chatLogger.info(`[ConfigRoutes] 引导 ${tourId} 已重置`)
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /config/quick-setup - 快速配置（一键设置基础配置）
router.post('/quick-setup', async (req, res) => {
    try {
        const { channel, model, triggerPrefixes } = req.body
        const updates = {}

        // 如果提供了渠道配置，创建渠道
        if (channel) {
            const channels = cloneConfigValue(config.get('channels') || [])
            const newChannel = {
                id: `quick-setup-${Date.now()}`,
                name: channel.name || '快速配置渠道',
                adapterType: channel.adapterType || 'openai',
                baseUrl: channel.baseUrl || '',
                apiKey: channel.apiKey || '',
                models: channel.models || [],
                enabled: true,
                priority: 0
            }
            channels.push(newChannel)
            updates.channels = channels
        }

        // 设置默认模型
        if (model) {
            updates['llm.defaultModel'] = model
        }

        // 设置触发前缀
        if (triggerPrefixes && Array.isArray(triggerPrefixes)) {
            updates['trigger.prefixes'] = triggerPrefixes
        }
        config.setMany(updates)

        chatLogger.info('[ConfigRoutes] 快速配置已完成')
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

/**
 * GET /config/mcp-server - 获取 MCP Server 配置和运行状态
 */
router.get('/mcp-server', async (req, res) => {
    try {
        const serverConfig = config.get('mcp.server') || {}
        const mcpEnabled = config.get('mcp.enabled') !== false

        /* 获取运行状态 */
        let status = { toolCount: 0, activeSessions: 0 }
        try {
            const { builtinMcpServer } = await import('../../mcp/BuiltinMcpServer.js')
            await builtinMcpServer.init()
            status.toolCount = builtinMcpServer.listTools().length
        } catch {
            /* 忽略 */
        }

        res.json(
            ChaiteResponse.ok({
                enabled: serverConfig.enabled === true,
                apiKey: serverConfig.apiKey || '',
                mcpEnabled,
                toolCount: status.toolCount,
                activeSessions: status.activeSessions,
                endpoint: '/chatai/mcp'
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

/**
 * PUT /config/mcp-server - 更新 MCP Server 配置
 */
router.put('/mcp-server', async (req, res) => {
    try {
        const current = cloneConfigValue(config.get('mcp.server') || {})
        const { enabled, apiKey } = req.body

        if (enabled !== undefined) current.enabled = !!enabled
        if (apiKey !== undefined) current.apiKey = apiKey
        if (current.enabled && !current.apiKey) {
            const crypto = await import('node:crypto')
            current.apiKey = `mcp-${crypto.randomBytes(24).toString('hex')}`
        }

        config.set('mcp.server', current)
        chatLogger.info(`[ConfigRoutes] MCP Server 配置已更新: enabled=${current.enabled}`)
        res.json(
            ChaiteResponse.ok({
                enabled: current.enabled === true,
                apiKey: current.apiKey || '',
                mcpEnabled: config.get('mcp.enabled') !== false,
                endpoint: '/chatai/mcp'
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

/**
 * POST /config/mcp-server/generate-key - 生成新的 API Key
 */
router.post('/mcp-server/generate-key', async (req, res) => {
    try {
        const crypto = await import('node:crypto')
        const apiKey = `mcp-${crypto.randomBytes(24).toString('hex')}`
        const current = cloneConfigValue(config.get('mcp.server') || {})
        current.apiKey = apiKey
        current.enabled = true
        config.set('mcp.server', current)
        chatLogger.info('[ConfigRoutes] MCP Server API Key 已生成并启用')
        res.json(
            ChaiteResponse.ok({
                enabled: true,
                apiKey,
                mcpEnabled: config.get('mcp.enabled') !== false,
                endpoint: '/chatai/mcp'
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

export default router
