import express from 'express'
import path from 'node:path'
import { createChannelDisplayOrderRoutes } from './channelDisplayOrderRoutes.js'
import { channelManager, normalizeBaseUrl } from '../llm/ChannelManager.js'
import { delegateRequest } from '../llm/LlmDelegator.js'
import { statsService } from '../stats/StatsService.js'
import { usageStats } from '../stats/UsageStats.js'
import { chatLogger } from '../../core/utils/logger.js'
import config from '../../../config/config.js'
import { resolveThinkingOptions } from '../llm/ThinkingOptions.js'
import { resolveTemperature } from '../llm/TemperatureResolver.js'
import { channelDisplayHealthStore } from '../health/channelDisplayHealth.js'

import { ApiResponse } from './shared.js'
import { createModelTestUsage } from './modelTestUsage.js'

const router = express.Router()
const isTestResponseClosed = res => res.destroyed || res.writableEnded

/**
 * 规范化上游返回的模型列表
 *
 * 原实现对 api.openai.com 额外做白名单过滤（仅保留含 gpt / text-embedding / o1 / o3 的条目），
 * 会让 o4-mini、codex-*、dall-e-*、whisper-*、tts-*、sora-* 等模型在面板中不可选，
 * 且 includes('o1') 会误伤任意含该子串的模型名；该接口还被图像生成页面复用来选取绘图模型，
 * 任何按用途划定的白名单都会误伤，故仅做去重与排序，不再过滤。
 *
 * @param {string[]|any} models - 适配器 listModels 的返回值
 * @returns {string[]} 去重并按字典序排序后的模型 ID 列表
 */
export function normalizeModelList(models) {
    if (!Array.isArray(models)) return []
    return [...new Set(models.filter(id => typeof id === 'string' && id.trim()))].sort()
}

function getAdapterClientClass(adapterType = 'openai') {
    switch (adapterType) {
        case 'gemini':
            return import('../../core/adapters/index.js').then(m => m.GeminiClient)
        case 'claude':
            return import('../../core/adapters/index.js').then(m => m.ClaudeClient)
        default:
            return import('../../core/adapters/index.js').then(m => m.OpenAIClient)
    }
}

/**
 * 为渠道响应补充多 Key 运行状态（当前工作 Key / 主 Key / 冷却与恢复策略）。
 * 只暴露展示字段，不额外暴露 Key 值以外的敏感信息。
 * @param {Object} channel - 渠道对象
 * @returns {Object} 附加 keyRuntime/workingKeyId/primaryKeyId/apiKeys 状态字段的渠道对象
 */
function attachKeyRuntime(channel) {
    if (!channel || typeof channel !== 'object') return channel
    if (typeof channelManager.getChannelKeyStatus !== 'function') return channel
    const keyRuntime = channelManager.getChannelKeyStatus(channel)
    if (!keyRuntime) return channel
    const statusById = new Map((keyRuntime.keys || []).filter(item => item.id).map(item => [item.id, item]))
    const apiKeys = Array.isArray(channel.apiKeys)
        ? channel.apiKeys.map(key => {
              if (!key || typeof key !== 'object') return key
              const status = statusById.get(key.id)
              return {
                  ...key,
                  ...(status
                      ? {
                            consecutiveFailures: status.consecutiveFailures,
                            circuitState: status.circuitState,
                            cooldownUntil: status.cooldownUntil,
                            cooldownLevel: status.cooldownLevel,
                            lastFailureAt: status.lastFailureAt,
                            lastFailureType: status.lastFailureType,
                            credentialInvalid: status.credentialInvalid,
                            isWorking: status.isWorking,
                            isPrimary: status.isPrimary
                        }
                      : { isWorking: false, isPrimary: false })
              }
          })
        : channel.apiKeys
    return {
        ...channel,
        apiKeys,
        keyRecoveryPolicy: keyRuntime.policy.value,
        workingKeyId: keyRuntime.workingKeyId,
        primaryKeyId: keyRuntime.primaryKeyId,
        keyRuntime
    }
}

// GET /api/channels/list
router.get('/list', async (req, res) => {
    try {
        await channelManager.init()
        const channels = req.query.withStats ? channelManager.getAllWithStats() : channelManager.getAll()
        await channelDisplayHealthStore.reconcileChannels(channels)
        const latest = Promise.resolve()
            .then(() => usageStats.getLatestChannelCalls(channels.map(channel => channel.id)))
            .catch(() => new Map())
        const data = await Promise.all(
            channels.map(async channel => {
                const { test } = await channelDisplayHealthStore.getDisplayHealth(channel)
                const lastCall = (await latest).get(channel.id) ?? null
                return { ...attachKeyRuntime(channel), displayHealth: { test, lastSuccessAt: null, lastCall } }
            })
        )
        res.setHeader('Cache-Control', 'no-store')
        res.json(ApiResponse.ok(data))
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// GET /api/channels/stats
router.get('/stats', async (req, res) => {
    try {
        await channelManager.init()
        const stats = channelManager.getStats(req.query.id)
        res.json(ApiResponse.ok(stats))
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// POST /api/channels
router.post('/', async (req, res) => {
    try {
        await channelManager.init()
        const channel = await channelManager.create(req.body)
        res.status(201).json(ApiResponse.ok(attachKeyRuntime(channel)))
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// Static display-order routes must precede /:id and retain the parent auth guard.
router.use(
    '/display-order',
    createChannelDisplayOrderRoutes({
        getFilePath: () => {
            if (typeof config.dataDir !== 'string' || !path.isAbsolute(config.dataDir)) {
                throw new Error('Channel display order data directory is not initialized or absolute')
            }
            return path.join(config.dataDir, 'channel-display-order.json')
        },
        getChannelIds: async () => {
            await channelManager.init()
            return channelManager.getAll().map(channel => channel.id)
        }
    })
)

// PUT /api/channels/:id
router.put('/:id', async (req, res) => {
    try {
        await channelManager.init()
        const channel = await channelManager.update(req.params.id, req.body)
        if (channel) {
            void channelDisplayHealthStore
                .invalidate(channel.id, channel)
                .catch(error => chatLogger.warn('[渠道展示状态] 使测试证据失效失败:', error.message))
            res.json(ApiResponse.ok(attachKeyRuntime(channel)))
        } else {
            res.status(404).json(ApiResponse.fail(null, 'Channel not found'))
        }
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// DELETE /api/channels/:id
router.delete('/:id', async (req, res) => {
    try {
        await channelManager.init()
        const deleted = await channelManager.delete(req.params.id)
        if (deleted) {
            void channelDisplayHealthStore
                .deleteChannel(req.params.id)
                .catch(error => chatLogger.warn('[渠道展示状态] 删除渠道证据失败:', error.message))
            res.json(ApiResponse.ok(null))
        } else {
            res.status(404).json(ApiResponse.fail(null, 'Channel not found'))
        }
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// GET /api/channels/:id
// POST /api/channels/:id/keys/:keyId/reset - 重置单个 Key 的临时冷却/连续失败
router.post('/:id/keys/:keyId/reset', async (req, res) => {
    try {
        await channelManager.init()
        const channel = channelManager.get(req.params.id)
        if (!channel) {
            return res.status(404).json(ApiResponse.fail(null, 'Channel not found'))
        }
        const clearCredential = req.body?.clearCredential === true
        const status = channelManager.resetChannelKey(req.params.id, req.params.keyId, { clearCredential })
        if (!status) {
            return res.status(404).json(ApiResponse.fail(null, 'Key not found'))
        }
        try {
            channelManager.persistRuntimeKeyState()
        } catch (persistError) {
            chatLogger.debug('[渠道] 持久化 Key 重置状态失败:', persistError.message)
        }
        res.json(ApiResponse.ok(status))
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// POST /api/channels/:id/keys/:keyId/switch - 手动切回指定 Key（进入受控恢复试用）
router.post('/:id/keys/:keyId/switch', async (req, res) => {
    try {
        await channelManager.init()
        const channel = channelManager.get(req.params.id)
        if (!channel) {
            return res.status(404).json(ApiResponse.fail(null, 'Channel not found'))
        }
        const result = channelManager.switchChannelKey(req.params.id, req.params.keyId)
        if (!result.ok) {
            const statusCode = result.error === 'channel-not-found' || result.error === 'key-not-found' ? 404 : 400
            return res.status(statusCode).json(ApiResponse.fail(null, result.message || '切换 Key 失败'))
        }
        try {
            channelManager.persistRuntimeKeyState()
        } catch (persistError) {
            chatLogger.debug('[渠道] 持久化 Key 切回状态失败:', persistError.message)
        }
        res.json(ApiResponse.ok(result.status))
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

router.get('/:id', async (req, res) => {
    try {
        await channelManager.init()
        const channel = channelManager.get(req.params.id)
        if (channel) {
            res.json(ApiResponse.ok(attachKeyRuntime(channel)))
        } else {
            res.status(404).json(ApiResponse.fail(null, 'Channel not found'))
        }
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// POST /api/channels/test - Test single channel
router.post('/test', async (req, res) => {
    let {
        id,
        adapterType,
        baseUrl,
        apiKey,
        apiKeys,
        models,
        advanced,
        strategy,
        chatPath,
        responsePath,
        endpoints,
        apiInterface,
        openaiApiInterface,
        experimental,
        openaiResponses,
        healthRunId,
        stream
    } = req.body || {}
    const startTime = Date.now()

    if (healthRunId !== undefined && (!id || !channelDisplayHealthStore.isValidRunId(healthRunId))) {
        return res.status(400).json(ApiResponse.fail(null, 'healthRunId 格式无效'))
    }

    let usedKeyIndex = -1
    let usedKeyName = ''
    let usedStrategy = ''
    let healthRun = null
    let healthTicket = null
    let healthOutcomeRecorded = false
    let channelName = id || '临时测试'
    let testUsage
    let delegated

    try {
        // channelManager 未初始化时 get() 恒返回 null，带 id 的测试会被误判成渠道不存在，故与其他路由一致先 init
        await channelManager.init()
        // 准备阶段同样置于 try 内：handler 是 async 函数，此处的同步抛错会变成 unhandledRejection 而非 500 响应
        if (id) {
            const channel = channelManager.get(id)
            // 渠道不存在必须显式失败：原实现回落到空对象后交给 lockChannel 委托，
            // 会白跑满整个重试预算才抛出"渠道 undefined 客户端构造失败"这类误导性错误
            if (!channel) {
                return res.status(404).json(ApiResponse.fail(null, 'Channel not found'))
            }
            channelName = channel.name || id
            adapterType = channel.adapterType
            baseUrl = channel.baseUrl
            chatPath = channel.chatPath // 获取渠道的自定义对话路径
            responsePath = channel.responsePath || channel.endpoints?.responses || ''
            endpoints = channel.endpoints || {}
            apiInterface = channel.apiInterface || channel.openaiApiInterface || 'chat'
            openaiApiInterface = apiInterface
            experimental = channel.experimental || {}
            openaiResponses = channel.openaiResponses || {}
            models = channel.models
            advanced = channel.advanced || advanced

            if (channel.apiKeys && channel.apiKeys.length > 0) {
                const keyInfo = channelManager.getChannelKey(channel, { recordUsage: false })
                apiKey = keyInfo.key
                usedKeyIndex = keyInfo.keyIndex
                usedKeyName = keyInfo.keyName
                usedStrategy = keyInfo.strategy
            } else {
                apiKey = channel.apiKey
            }
        } else if (apiKeys && apiKeys.length > 0) {
            usedStrategy = strategy || 'round-robin'
            let idx = usedStrategy === 'random' ? Math.floor(Math.random() * apiKeys.length) : 0
            const keyObj = apiKeys[idx]
            apiKey = typeof keyObj === 'string' ? keyObj : keyObj.key
            usedKeyIndex = idx
            usedKeyName = typeof keyObj === 'object' ? keyObj.name : `Key#${idx + 1}`
        }

        if (!id && baseUrl) {
            baseUrl = normalizeBaseUrl(baseUrl, adapterType)
        }

        const testMessage = '说一声你好'

        // 获取渠道的完整配置（与实际对话一致）
        let customHeaders = {}
        let headersTemplate = ''
        let requestBodyTemplate = ''
        let imageConfig = {}
        let systemPromptConfig = null
        if (id) {
            const channel = channelManager.get(id)
            if (channel) {
                customHeaders = channel.customHeaders || {}
                headersTemplate = channel.headersTemplate || ''
                requestBodyTemplate = channel.requestBodyTemplate || ''
                imageConfig = channel.imageConfig || {}
                systemPromptConfig = channel.systemPromptConfig || null
            }
        }

        // 带 id 时上面的 404 早退已保证 get 非 null，这里无需再兜空对象
        const channel = id ? channelManager.get(id) : {}
        const testChannel = id
            ? channel
            : {
                  id: `${adapterType || 'openai'}-temp-test`,
                  name: channelName,
                  adapterType,
                  baseUrl,
                  apiKey,
                  models: models || [],
                  advanced,
                  chatPath,
                  responsePath,
                  endpoints: endpoints || {},
                  apiInterface,
                  openaiApiInterface,
                  experimental: experimental || {},
                  openaiResponses: openaiResponses || {}
              }

        /*
         * 渠道未配置 models 时的健康检查兜底模型。
         * 原先 openai 侧硬编码的模型已被上游下线，会让未配 models 的渠道恒返回假失败；
         * 现改为读 llm.healthCheckModels，便于自建/中转网关按实际可用模型覆盖。
         */
        const configuredHealthModels = config.get('llm.healthCheckModels') || {}
        const defaultModels = {
            openai: configuredHealthModels.openai || 'gpt-4o-mini',
            gemini: configuredHealthModels.gemini || 'gemini-2.5-flash',
            claude: configuredHealthModels.claude || 'claude-3-5-haiku-20241022'
        }
        const testModel = models && models.length > 0 ? models[0] : defaultModels[adapterType] || defaultModels.openai
        let actualTestModel = testModel
        if (id) {
            const mapping = channelManager.getActualModel(id, testModel)
            if (mapping.mapped) {
                actualTestModel = mapping.actualModel
                chatLogger.info(`[渠道测试] 模型重定向: ${testModel} -> ${actualTestModel}`)
            }
            healthRun = await channelDisplayHealthStore.beginHealthRun(channel, healthRunId)
            if (isTestResponseClosed(res)) return
            healthTicket = healthRun.beginModel(testModel)
        }
        const maxTokens = advanced?.llm?.maxTokens || 100
        const thinkingOptions = resolveThinkingOptions({ channel: { advanced } })

        /* 渠道测试尊重温度覆盖/禁用配置：有 id 时用完整渠道，否则用 req.body 的 advanced 构造 */
        const { temperature } = resolveTemperature({
            actualModel: actualTestModel,
            requestOptions: {},
            preset: null,
            channel: id ? channel : { advanced, overrides: {} }
        })

        const options = {
            model: actualTestModel,
            maxToken: maxTokens,
            temperature,
            systemPromptConfig: systemPromptConfig || undefined,
            systemOverride: systemPromptConfig?.mode === 'replace' ? systemPromptConfig.override || '' : undefined,
            enableReasoning: thinkingOptions.enableReasoning,
            reasoningEffort: thinkingOptions.reasoningEffort,
            thinkingVendorControl: thinkingOptions.thinkingVendorControl,
            ...(thinkingOptions.reasoningBudgetTokens !== undefined
                ? { reasoningBudgetTokens: thinkingOptions.reasoningBudgetTokens }
                : {})
        }

        /*
         * 渠道连通性测试经统一委托执行：锁定渠道只测指定渠道/当前 Key/指定模型。
         * 委托器走 sendMessage（非流式），与"仅需最终文本"的测试语义一致；
         * 流式逐块行为仅为前端进度展示所需，测试最终结果仍以完整回复文本为准。
         */
        testUsage = createModelTestUsage(statsService, {
            channelId: id || 'test',
            channelName,
            model: testModel,
            saved: Boolean(id),
            isClosed: () => isTestResponseClosed(res)
        })
        if (isTestResponseClosed(res)) return
        delegated = await testUsage.dispatch(delegateRequest, {
            userMessage: { role: 'user', content: [{ type: 'text', text: testMessage }] },
            initialModel: actualTestModel,
            initialChannel: testChannel,
            clientBaseOptions: {},
            requestOptions: { ...options, ...(stream ? { stream: true } : {}) },
            event: null,
            source: 'channel-test',
            lockChannel: true
        })
        if (!delegated) return // Closed before the first adapter send.
        const response = delegated.response
        if (!response || !response.contents || !Array.isArray(response.contents)) {
            const error = 'API响应格式不正确'
            const usageWrite = testUsage.record({ success: false, delegated, error, duration: Date.now() - startTime })
            healthRun?.recordResult(healthTicket, { success: false, completedAt: Date.now() })
            healthOutcomeRecorded = true
            await usageWrite
            if (isTestResponseClosed(res)) return
            return res.status(500).json(ApiResponse.fail(null, `连接失败: ${error}`))
        }
        const replyText = response.contents
            .filter(c => c && c.type === 'text')
            .map(c => c.text)
            .join('')
        const elapsed = Date.now() - startTime
        const usageWrite = testUsage.record({ success: true, delegated, responseText: replyText, duration: elapsed })
        healthRun?.recordResult(healthTicket, { success: true, completedAt: Date.now() })
        healthOutcomeRecorded = true
        await usageWrite

        if (id) {
            const channel = channelManager.get(id)
            if (channel) {
                channel.status = 'active'
                channel.lastHealthCheck = Date.now()
                channel.testedAt = Date.now()
                await channelManager.saveToConfig()
            }
        }

        if (isTestResponseClosed(res)) return
        res.json(
            ApiResponse.ok({
                success: true,
                message: `连接成功！耗时 ${elapsed}ms`,
                testResponse: replyText,
                elapsed,
                model: testModel,
                keyInfo: usedKeyIndex >= 0 ? { index: usedKeyIndex, name: usedKeyName, strategy: usedStrategy } : null
            })
        )
    } catch (error) {
        const elapsed = Date.now() - startTime
        const usageWrite = testUsage?.record({ success: false, delegated, error: error.message, duration: elapsed })
        chatLogger.error('[测试渠道] 错误:', error.message)
        if (!healthOutcomeRecorded) healthRun?.recordResult(healthTicket, { success: false, completedAt: Date.now() })
        await usageWrite

        if (id) {
            const channel = channelManager.get(id)
            if (channel) {
                channel.status = 'error'
                channel.lastHealthCheck = Date.now()
                await channelManager.saveToConfig()
            }
        }

        if (!isTestResponseClosed(res)) res.status(500).json(ApiResponse.fail(null, `连接失败: ${error.message}`))
    }
})

// POST /api/channels/:id/test-baseurls - 测试渠道的所有baseUrl延迟
router.post('/:id/test-baseurls', async (req, res) => {
    try {
        await channelManager.init()
        const { id } = req.params
        const { forceRetest = false } = req.body
        const channelBeforeTest = channelManager.get(id)
        const previousSelectedIndex = channelBeforeTest?.selectedBaseUrlIndex

        const result = await channelManager.testAndSelectBestBaseUrl(id, { forceRetest })
        const updatedChannel = channelManager.get(id)
        if (updatedChannel && updatedChannel.selectedBaseUrlIndex !== previousSelectedIndex) {
            void channelDisplayHealthStore
                .invalidate(id, updatedChannel)
                .catch(error => chatLogger.warn('[渠道展示状态] baseUrl 更新后失效测试证据失败:', error.message))
        }

        res.json(
            ApiResponse.ok({
                selectedIndex: result.selectedIndex,
                selectedUrl: result.selectedUrl,
                latencies: result.latencies,
                message: `测试完成，已选择最优baseUrl: ${result.selectedUrl} (延迟: ${result.latencies[result.selectedUrl]}ms)`
            })
        )
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// PUT /api/channels/:id/select-baseurl - 手动选择baseUrl
router.put('/:id/select-baseurl', async (req, res) => {
    try {
        await channelManager.init()
        const { id } = req.params
        const { index } = req.body

        const channel = channelManager.get(id)
        if (!channel) {
            return res.status(404).json(ApiResponse.fail(null, 'Channel not found'))
        }

        const baseUrls = channel.baseUrls || []
        // 必须先判整数：index 为 undefined 时两个比较都是 false，
        // 会让 channel.baseUrl = baseUrls[undefined] = undefined 并 saveToConfig() 落盘
        if (!Number.isInteger(index) || index < 0 || index >= baseUrls.length) {
            return res.status(400).json(ApiResponse.fail(null, 'Invalid baseUrl index'))
        }

        channel.selectedBaseUrlIndex = index
        channel.baseUrl = baseUrls[index]
        await channelManager.saveToConfig()
        void channelDisplayHealthStore
            .invalidate(id, channel)
            .catch(error => chatLogger.warn('[渠道展示状态] baseUrl 切换后失效测试证据失败:', error.message))

        res.json(
            ApiResponse.ok({
                selectedIndex: index,
                selectedUrl: baseUrls[index],
                message: `已切换到baseUrl: ${baseUrls[index]}`
            })
        )
    } catch (error) {
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// POST /api/channels/fetch-models
router.post('/fetch-models', async (req, res) => {
    let { adapterType = 'openai', baseUrl, apiKey, modelsPath } = req.body || {}

    try {
        if (!baseUrl || !String(baseUrl).trim()) {
            return res.status(400).json(ApiResponse.fail(null, '请提供 Base URL，避免误用默认官方地址'))
        }
        // normalizeBaseUrl 会构造 URL，非法输入时抛错，必须置于 try 内
        baseUrl = normalizeBaseUrl(baseUrl, adapterType)

        chatLogger.debug(`[获取模型] 使用BaseURL: ${baseUrl}, 适配器: ${adapterType}`)
        const ClientClass = await getAdapterClientClass(adapterType)
        const client = new ClientClass({
            apiKey: apiKey || (adapterType === 'openai' ? config.get('openai.apiKey') : ''),
            baseUrl,
            modelsPath: modelsPath || '',
            endpoints: modelsPath ? { models: modelsPath } : {},
            features: ['chat']
        })

        const models = await client.listModels()

        res.json(ApiResponse.ok({ models: normalizeModelList(models) }))
    } catch (error) {
        chatLogger.error('[获取模型] 错误:', error.message)
        res.status(500).json(ApiResponse.fail(null, `获取模型失败: ${error.message}`))
    }
})

/**
 * 批量测试渠道下多个模型的可用性
 *
 * @param {import('express').Request} req - 请求对象，body 需含 channelId，可选 models / concurrency
 * @param {import('express').Response} res - 响应对象
 * @returns {Promise<void>}
 */
async function runBatchTest(req, res) {
    const { channelId, models, concurrency, healthRunId, stream } = req.body || {}

    if (healthRunId !== undefined && !channelDisplayHealthStore.isValidRunId(healthRunId)) {
        return res.status(400).json(ApiResponse.fail(null, 'healthRunId 格式无效'))
    }

    // 解构默认值只在 undefined 时生效：传 0、负数或 null 会让下方 i += concurrency 永不推进，
    // 造成事件循环饥饿且不触发 OOM（进程假死）。此处统一钳制到 [1, 20]。
    const batchSize = Math.min(20, Math.max(1, Number(concurrency) || 3))

    await channelManager.init()
    const channel = channelManager.get(channelId)

    if (!channel) {
        return res.status(404).json(ApiResponse.fail(null, 'Channel not found'))
    }

    // models 传成字符串（如 "gpt-4"）时，下方 batch.map 会抛 TypeError
    if (models !== undefined && models !== null && !Array.isArray(models)) {
        return res.status(400).json(ApiResponse.fail(null, 'models 必须是数组'))
    }

    const testModels = models || channel.models || []
    if (!Array.isArray(testModels) || testModels.length === 0) {
        return res.status(400).json(ApiResponse.fail(null, '没有可测试的模型'))
    }

    const healthRun = await channelDisplayHealthStore.beginHealthRun(channel, healthRunId)
    const results = []

    const testSingleModel = async model => {
        if (isTestResponseClosed(res)) return
        const healthTicket = healthRun.beginModel(model)
        const startTime = Date.now()
        let keyInfo = null
        let testUsage
        let delegated
        try {
            let apiKey = channel.apiKey
            if (channel.apiKeys && channel.apiKeys.length > 0) {
                keyInfo = channelManager.getChannelKey(channel, { recordUsage: false })
                apiKey = keyInfo.key
            }

            // 应用模型映射/重定向
            const mapping = channelManager.getActualModel(channelId, model)
            const actualModel = mapping.actualModel

            const thinkingOptions = resolveThinkingOptions({ channel })
            /* 批量测试尊重温度覆盖/禁用配置 */
            const { temperature: batchTestTemperature } = resolveTemperature({
                actualModel,
                requestOptions: {},
                preset: null,
                channel
            })
            // 批量连通性测试经统一委托执行：锁定渠道只测指定渠道/当前 Key/指定模型
            testUsage = createModelTestUsage(statsService, {
                channelId,
                channelName: channel.name,
                model,
                isClosed: () => isTestResponseClosed(res)
            })
            if (isTestResponseClosed(res)) return
            delegated = await testUsage.dispatch(delegateRequest, {
                userMessage: { role: 'user', content: [{ type: 'text', text: '说一声你好' }] },
                initialModel: model,
                initialChannel: channel,
                clientBaseOptions: {},
                requestOptions: {
                    model: actualModel,
                    maxToken: 50,
                    temperature: batchTestTemperature,
                    systemPromptConfig: channel.systemPromptConfig || undefined,
                    systemOverride:
                        channel.systemPromptConfig?.mode === 'replace'
                            ? channel.systemPromptConfig.override || ''
                            : undefined,
                    enableReasoning: thinkingOptions.enableReasoning,
                    reasoningEffort: thinkingOptions.reasoningEffort,
                    thinkingVendorControl: thinkingOptions.thinkingVendorControl,
                    ...(thinkingOptions.reasoningBudgetTokens !== undefined
                        ? { reasoningBudgetTokens: thinkingOptions.reasoningBudgetTokens }
                        : {})
                },
                event: null,
                source: 'channel-batch-test',
                lockChannel: true
            })
            if (!delegated) return
            const response = delegated.response

            const elapsed = Date.now() - startTime
            const replyText =
                response.contents
                    ?.filter(c => c?.type === 'text')
                    .map(c => c.text)
                    .join('') || ''

            const result = {
                model,
                success: true,
                elapsed,
                response: replyText.substring(0, 100),
                keyInfo: keyInfo ? { name: keyInfo.keyName, index: keyInfo.keyIndex, strategy: keyInfo.strategy } : null
            }
            const usageWrite = testUsage.record({
                success: true,
                delegated,
                responseText: replyText,
                duration: elapsed
            })
            healthRun.recordResult(healthTicket, { success: true, completedAt: Date.now() })
            await usageWrite
            return result
        } catch (error) {
            const elapsed = Date.now() - startTime
            const usageWrite = testUsage?.record({ success: false, delegated, error: error.message, duration: elapsed })
            healthRun.recordResult(healthTicket, { success: false, completedAt: Date.now() })
            await usageWrite
            return {
                model,
                success: false,
                elapsed,
                error: error.message,
                // 失败时同样回传命中的 Key：面板需要展示"是哪个 Key 失败"，仅报模型名无法定位多 Key 渠道
                keyInfo: keyInfo ? { name: keyInfo.keyName, index: keyInfo.keyIndex, strategy: keyInfo.strategy } : null
            }
        }
    }

    // 并发执行测试
    for (let i = 0; i < testModels.length; i += batchSize) {
        if (isTestResponseClosed(res)) return
        const batch = testModels.slice(i, i + batchSize)
        const batchResults = await Promise.all(batch.map(testSingleModel))
        results.push(...batchResults)
    }

    if (isTestResponseClosed(res)) return
    const successCount = results.filter(r => r.success).length
    res.json(
        ApiResponse.ok({
            total: testModels.length,
            success: successCount,
            failed: testModels.length - successCount,
            channelId,
            channelName: channel.name,
            results
        })
    )
}

// POST /api/channels/batch-test - Batch test multiple models (JSON response)
router.post('/batch-test', async (req, res) => {
    try {
        await runBatchTest(req, res)
    } catch (error) {
        chatLogger.error('[批量测试] 错误:', error)
        if (!res.headersSent && !isTestResponseClosed(res)) res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// POST /api/channels/test-model - Test a single specific model
router.post('/test-model', async (req, res) => {
    const startTime = Date.now()
    // channelId / model 必须定义在 try 之外：下方 catch 块会引用 model 拼装失败响应
    const { channelId, model, healthRunId, stream } = req.body || {}
    // keyInfo 同理：catch 需要回传命中的 Key，声明在 try 内会让 catch 引用不到
    let keyInfo = null
    let healthRun = null
    let healthTicket = null
    let healthOutcomeRecorded = false
    let testUsage
    let delegated
    try {
        if (!channelId || !model) {
            return res.status(400).json(ApiResponse.fail(null, 'channelId and model are required'))
        }
        if (healthRunId !== undefined && !channelDisplayHealthStore.isValidRunId(healthRunId)) {
            return res.status(400).json(ApiResponse.fail(null, 'healthRunId 格式无效'))
        }

        await channelManager.init()
        const channel = channelManager.get(channelId)

        if (!channel) {
            return res.status(404).json(ApiResponse.fail(null, 'Channel not found'))
        }

        healthRun = await channelDisplayHealthStore.beginHealthRun(channel, healthRunId)
        if (isTestResponseClosed(res)) return
        healthTicket = healthRun.beginModel(model)

        let apiKey = channel.apiKey
        if (channel.apiKeys && channel.apiKeys.length > 0) {
            keyInfo = channelManager.getChannelKey(channel, { recordUsage: false })
            apiKey = keyInfo.key
        }

        // 应用模型映射/重定向
        const mapping = channelManager.getActualModel(channelId, model)
        const actualModel = mapping.actualModel
        if (mapping.mapped) {
            chatLogger.info(`[单模型测试] 模型重定向: ${model} -> ${actualModel}`)
        }

        const thinkingOptions = resolveThinkingOptions({ channel })
        /* 单模型测试尊重温度覆盖/禁用配置 */
        const { temperature: singleTestTemperature } = resolveTemperature({
            actualModel,
            requestOptions: {},
            preset: null,
            channel
        })
        // 单模型连通性测试经统一委托执行：锁定渠道只测指定渠道/当前 Key/指定模型
        testUsage = createModelTestUsage(statsService, {
            channelId,
            channelName: channel.name,
            model,
            isClosed: () => isTestResponseClosed(res)
        })
        if (isTestResponseClosed(res)) return
        delegated = await testUsage.dispatch(delegateRequest, {
            userMessage: { role: 'user', content: [{ type: 'text', text: '说一声你好' }] },
            initialModel: model,
            initialChannel: channel,
            clientBaseOptions: {},
            requestOptions: {
                model: actualModel,
                maxToken: 50,
                temperature: singleTestTemperature,
                systemPromptConfig: channel.systemPromptConfig || undefined,
                systemOverride:
                    channel.systemPromptConfig?.mode === 'replace'
                        ? channel.systemPromptConfig.override || ''
                        : undefined,
                enableReasoning: thinkingOptions.enableReasoning,
                reasoningEffort: thinkingOptions.reasoningEffort,
                thinkingVendorControl: thinkingOptions.thinkingVendorControl,
                ...(thinkingOptions.reasoningBudgetTokens !== undefined
                    ? { reasoningBudgetTokens: thinkingOptions.reasoningBudgetTokens }
                    : {}),
                ...(stream ? { stream: true } : {})
            },
            event: null,
            source: 'channel-single-test',
            lockChannel: true
        })
        if (!delegated) return
        const response = delegated.response

        const elapsed = Date.now() - startTime
        const replyText =
            response.contents
                ?.filter(c => c?.type === 'text')
                .map(c => c.text)
                .join('') || ''

        const usageWrite = testUsage.record({ success: true, delegated, responseText: replyText, duration: elapsed })
        healthRun?.recordResult(healthTicket, { success: true, completedAt: Date.now() })
        healthOutcomeRecorded = true
        await usageWrite
        if (isTestResponseClosed(res)) return
        res.json(
            ApiResponse.ok({
                model,
                success: true,
                elapsed,
                response: replyText.substring(0, 100),
                keyInfo: keyInfo ? { name: keyInfo.keyName, index: keyInfo.keyIndex, strategy: keyInfo.strategy } : null
            })
        )
    } catch (error) {
        /*
         * 失败必须走 ApiResponse.fail（code !== 0）：前端 axios 响应拦截器只在该条件下抛错，
         * 原先用 ok 包住 success:false 会让网络层表现为"请求成功"，失败原因只剩一条易被忽略的 toast。
         * error 字段与 data 形状保留，兼容旧调用方对 data.success / data.error 的读取。
         */
        const elapsed = Date.now() - startTime
        const usageWrite = testUsage?.record({ success: false, delegated, error: error.message, duration: elapsed })
        chatLogger.error('[单模型测试] 错误:', error.message)
        if (!healthOutcomeRecorded) healthRun?.recordResult(healthTicket, { success: false, completedAt: Date.now() })
        await usageWrite
        if (isTestResponseClosed(res)) return
        res.json(
            ApiResponse.fail(
                {
                    model,
                    success: false,
                    elapsed,
                    error: error.message,
                    keyInfo: keyInfo
                        ? { name: keyInfo.keyName, index: keyInfo.keyIndex, strategy: keyInfo.strategy }
                        : null
                },
                `测试失败: ${error.message}`
            )
        )
    }
})

export default router
