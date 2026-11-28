import express from 'express'
import { channelManager } from '../llm/ChannelManager.js'
import { statsService } from '../stats/StatsService.js'
import { ApiResponse } from './shared.js'
import { createModelTestUsage } from './modelTestUsage.js'
import { chatLogger } from '../../core/utils/logger.js'
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- 历史遗留导入，暂保留
import config from '../../../config/config.js'
import { resolveTemperature } from '../llm/TemperatureResolver.js'
import { channelDisplayHealthStore } from '../health/channelDisplayHealth.js'

const router = express.Router()

// 活跃的批量测试任务
const activeBatchTests = new Map()

/**
 * SSE 响应辅助函数
 */
// eslint-disable-next-line @typescript-eslint/no-unused-vars -- 历史遗留工具函数，暂保留
function sseResponse(res) {
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')
    return (event, data) => {
        if (!res.writableEnded) {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
    }
}

/**
 * 批量测试渠道模型，并通过 SSE 推送进度
 *
 * @param {import('express').Request} req - 请求对象，body 需含 channelId，可选 models / concurrency / clearPrevious
 * @param {import('express').Response} res - 响应对象
 * @returns {Promise<void>}
 */
async function runBatchTestSse(req, res) {
    const { channelId, models, clearPrevious = true, healthRunId, stream } = req.body || {}
    if (healthRunId !== undefined && !channelDisplayHealthStore.isValidRunId(healthRunId)) {
        return res.status(400).json(ApiResponse.fail(null, 'healthRunId 格式无效'))
    }
    // 解构默认值只在 undefined 时生效：concurrency 传 0、负数或 null 时，
    // 下方内层 while (running < concurrency) 永不进入，modelIndex 永不推进，
    // 外层 while 每 50ms 空转一次且永不退出，请求被永久挂起。此处统一钳制到 [1, 20]。
    const concurrency = Math.min(20, Math.max(1, Number(req.body?.concurrency) || 3))
    const testId = `test_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`

    await channelManager.init()
    const channel = channelManager.get(channelId)

    if (!channel) {
        return res.status(404).json(ApiResponse.fail(null, '渠道不存在'))
    }

    // models 传成字符串时 models.length 同样 > 0，会把字符串按字符当成模型逐个测试
    if (models !== undefined && models !== null && !Array.isArray(models)) {
        return res.status(400).json(ApiResponse.fail(null, 'models 必须是数组'))
    }

    const testModels = Array.isArray(models) && models.length > 0 ? models : channel.models || []
    if (!Array.isArray(testModels) || testModels.length === 0) {
        return res.status(400).json(ApiResponse.fail(null, '没有可测试的模型'))
    }

    const healthRun = await channelDisplayHealthStore.beginHealthRun(channel, healthRunId)
    if (res.destroyed || res.writableEnded) return

    // 设置SSE响应
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')

    // 注册测试任务
    const testState = {
        id: testId,
        aborted: false,
        res,
        completed: 0,
        total: testModels.length,
        results: []
    }
    activeBatchTests.set(testId, testState)
    res.on('close', () => {
        if (res.writableEnded) return
        testState.aborted = true
        chatLogger.info(`[测试面板] 客户端断开，中止测试: ${testId}`)
    })

    const sendEvent = (event, data) => {
        if (!testState.aborted && !res.writableEnded) {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
    }

    // 清空上次结果通知
    if (clearPrevious) {
        sendEvent('clear', { message: '清空上次结果' })
    }

    sendEvent('start', {
        testId,
        healthRunId: healthRun.healthRunId,
        total: testModels.length,
        channelId,
        channelName: channel.name,
        concurrency
    })

    chatLogger.info(`[测试面板] 开始批量测试: ${channel.name}, ${testModels.length}个模型, 并发${concurrency}`)

    const results = []
    let running = 0
    let modelIndex = 0

    const testSingleModel = async (model, idx) => {
        if (testState.aborted) return null

        const startTime = Date.now()
        const healthTicket = healthRun.beginModel(model)
        let healthOutcomeRecorded = false
        let testUsage
        let delegated
        running++

        sendEvent('testing', { model, index: idx, running })

        try {
            let apiKey = channel.apiKey
            let keyInfo = null
            if (channel.apiKeys && channel.apiKeys.length > 0) {
                keyInfo = channelManager.getChannelKey(channel, { recordUsage: false })
                apiKey = keyInfo.key
            }

            /* 批量测试尊重渠道/模型级温度覆盖与禁用配置 */
            const { temperature: testTemperature } = resolveTemperature({
                actualModel: model,
                requestOptions: {},
                preset: null,
                channel
            })

            /* 统一委托调度：锁定渠道只测指定渠道/当前 Key/指定模型 */
            const { delegateRequest } = await import('../llm/LlmDelegator.js')
            if (testState.aborted || res.destroyed || res.writableEnded) return null
            testUsage = createModelTestUsage(statsService, {
                channelId,
                channelName: channel.name,
                model,
                source: 'batch-test',
                isClosed: () => testState.aborted || res.destroyed || res.writableEnded
            })
            delegated = await testUsage.dispatch(delegateRequest, {
                userMessage: { role: 'user', content: [{ type: 'text', text: '你好' }] },
                initialModel: model,
                initialChannel: channel,
                clientBaseOptions: {},
                requestOptions: { model, maxToken: 50, temperature: testTemperature, ...(stream ? { stream: true } : {}) },
                event: null,
                source: 'batch-test',
                lockChannel: true
            })
            if (!delegated) return null
            const response = delegated.response

            const elapsed = Date.now() - startTime
            const replyText =
                response.contents
                    ?.filter(c => c?.type === 'text')
                    .map(c => c.text)
                    .join('') || ''

            const result = {
                model,
                index: idx,
                success: true,
                elapsed,
                response: replyText.substring(0, 100),
                keyInfo: keyInfo ? { name: keyInfo.keyName, index: keyInfo.keyIndex } : null
            }
            const usageWrite = testUsage.record({
                success: true,
                delegated,
                responseText: replyText,
                duration: elapsed
            })
            if (!testState.aborted) {
                healthRun.recordResult(healthTicket, { success: true, completedAt: Date.now() })
                healthOutcomeRecorded = true
            }

            results.push(result)
            sendEvent('result', result)
            await usageWrite
            return result
        } catch (error) {
            const elapsed = Date.now() - startTime
            const usageWrite = testUsage?.record({ success: false, delegated, error: error.message, duration: elapsed })
            if (!testState.aborted && !healthOutcomeRecorded) {
                healthRun.recordResult(healthTicket, { success: false, completedAt: Date.now() })
                healthOutcomeRecorded = true
            }
            const result = {
                model,
                index: idx,
                success: false,
                elapsed,
                error: error.message
            }
            results.push(result)
            sendEvent('result', result)
            await usageWrite
            return result
        } finally {
            running--
            // 进度写回 testState：GET /active-tests 读的是 state.completed，只自增局部变量会让该接口恒返回 0
            testState.completed++
            sendEvent('progress', {
                completed: testState.completed,
                total: testModels.length,
                running,
                successCount: results.filter(r => r.success).length,
                failCount: results.filter(r => !r.success).length
            })
        }
    }

    // 并发执行测试
    const runBatch = async () => {
        const promises = []

        while (modelIndex < testModels.length && !testState.aborted) {
            while (running < concurrency && modelIndex < testModels.length && !testState.aborted) {
                const currentModel = testModels[modelIndex]
                const currentIdx = modelIndex
                modelIndex++
                promises.push(testSingleModel(currentModel, currentIdx))
            }
            await new Promise(r => setTimeout(r, 50))
        }

        // 等待所有完成
        await Promise.all(promises)
    }

    try {
        await runBatch()
    } catch (error) {
        chatLogger.error('[测试面板] 批量测试异常:', error)
    }

    const successCount = results.filter(r => r.success).length
    const failCount = results.length - successCount

    sendEvent('complete', {
        testId,
        total: testModels.length,
        success: successCount,
        failed: failCount,
        aborted: testState.aborted,
        results: results.sort((a, b) => a.index - b.index)
    })

    chatLogger.info(
        `[测试面板] 批量测试完成: 成功${successCount}, 失败${failCount}${testState.aborted ? ', 已中止' : ''}`
    )

    activeBatchTests.delete(testId)
    res.end()
}

// POST /api/test-panel/batch-test - 批量测试渠道模型（SSE）
router.post('/batch-test', async (req, res) => {
    try {
        await runBatchTestSse(req, res)
    } catch (error) {
        chatLogger.error('[测试面板] 批量测试失败:', error)
        // SSE 头一旦下发就不能再改状态码，只能收尾关闭连接
        if (!res.headersSent) {
            res.status(500).json(ApiResponse.fail(null, error.message))
        } else if (!res.writableEnded) {
            res.end()
        }
    }
})

// POST /api/test-panel/batch-test-stop - 停止批量测试
router.post('/batch-test-stop', async (req, res) => {
    try {
        const { testId } = req.body || {}

        if (testId) {
            const testState = activeBatchTests.get(testId)
            if (testState) {
                testState.aborted = true
                chatLogger.info(`[测试面板] 停止测试: ${testId}`)
                res.json(ApiResponse.ok({ stopped: true, testId }))
            } else {
                res.json(ApiResponse.ok({ stopped: false, message: '测试任务不存在或已完成' }))
            }
        } else {
            // 停止所有测试
            let stoppedCount = 0
            for (const [, state] of activeBatchTests) {
                state.aborted = true
                stoppedCount++
            }
            chatLogger.info(`[测试面板] 停止所有测试: ${stoppedCount}个`)
            res.json(ApiResponse.ok({ stopped: true, count: stoppedCount }))
        }
    } catch (error) {
        chatLogger.error('[测试面板] 停止测试失败:', error)
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// GET /api/test-panel/active-tests - 获取活跃测试列表
router.get('/active-tests', async (req, res) => {
    try {
        const tests = []
        for (const [id, state] of activeBatchTests) {
            tests.push({
                id,
                completed: state.completed,
                total: state.total,
                aborted: state.aborted
            })
        }
        res.json(ApiResponse.ok(tests))
    } catch (error) {
        chatLogger.error('[测试面板] 获取活跃测试失败:', error)
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

// POST /api/test-panel/quick-test - 快速测试单个模型（SSE，防止长耗时请求挂起）
router.post('/quick-test', async (req, res) => {
    const { channelId, model, message = '说一声你好', healthRunId, stream } = req.body || {}
    const startTime = Date.now()
    if (healthRunId !== undefined && !channelDisplayHealthStore.isValidRunId(healthRunId)) {
        return res.status(400).json(ApiResponse.fail(null, 'healthRunId 格式无效'))
    }

    // channel 需保留在 try 之外供下方 catch 使用，故初始化单独保护：
    // 原写法把 await channelManager.init() 放在任何 try 外，抛错会变成 unhandledRejection
    let channel
    try {
        await channelManager.init()
        channel = channelManager.get(channelId)
    } catch (error) {
        chatLogger.error('[测试面板] 快速测试初始化失败:', error)
        return res.status(500).json(ApiResponse.fail(null, error.message))
    }

    if (!channel) {
        return res.status(404).json(ApiResponse.fail(null, '渠道不存在'))
    }

    // 设置 SSE 响应，防止长耗时请求被前端/代理超时切断
    res.setHeader('Content-Type', 'text/event-stream')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.setHeader('X-Accel-Buffering', 'no')

    const sendEvent = (event, data) => {
        if (!aborted && !res.writableEnded && !res.destroyed) {
            res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
        }
    }

    let aborted = false
    res.on('close', () => {
        if (!res.writableEnded) aborted = true
    })
    let healthRun = null
    let healthTicket = null
    let healthOutcomeRecorded = false
    let testUsage
    let delegated

    try {
        let apiKey = channel.apiKey
        let keyInfo = null
        if (channel.apiKeys && channel.apiKeys.length > 0) {
            keyInfo = channelManager.getChannelKey(channel, { recordUsage: false })
            apiKey = keyInfo.key
        }

        const requestModel = model || channel.models?.[0]
        healthRun = await channelDisplayHealthStore.beginHealthRun(channel, healthRunId)
        if (aborted || res.destroyed || res.writableEnded) return
        healthTicket = healthRun.beginModel(requestModel)
        sendEvent('start', {
            model: requestModel,
            channel: channel.name,
            message,
            healthRunId: healthRun.healthRunId
        })

        /* 统一委托调度：锁定渠道只测指定渠道/当前 Key/指定模型 */
        const { delegateRequest } = await import('../llm/LlmDelegator.js')
        if (aborted || res.destroyed || res.writableEnded) return
        testUsage = createModelTestUsage(statsService, {
            channelId,
            channelName: channel.name,
            model: requestModel,
            isClosed: () => aborted || res.destroyed || res.writableEnded
        })
        delegated = await testUsage.dispatch(delegateRequest, {
            userMessage: { role: 'user', content: [{ type: 'text', text: message }] },
            initialModel: requestModel,
            initialChannel: channel,
            clientBaseOptions: {},
            requestOptions: {
                model: requestModel,
                maxToken: 100,
                ...(stream ? { stream: true } : {})
            },
            event: null,
            source: 'quick-test',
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
        if (!aborted) {
            healthRun.recordResult(healthTicket, { success: true, completedAt: Date.now() })
            healthOutcomeRecorded = true
        }
        sendEvent('result', {
            success: true,
            model: requestModel,
            elapsed,
            response: replyText,
            keyInfo: keyInfo ? { name: keyInfo.keyName, index: keyInfo.keyIndex } : null
        })
        await usageWrite
    } catch (error) {
        const elapsed = Date.now() - startTime
        const usageWrite = testUsage?.record({ success: false, delegated, error: error.message, duration: elapsed })
        if (!aborted && !healthOutcomeRecorded) {
            healthRun?.recordResult(healthTicket, { success: false, completedAt: Date.now() })
            healthOutcomeRecorded = true
        }
        sendEvent('error', {
            success: false,
            model: model || channel.models?.[0],
            elapsed,
            error: error.message
        })
        await usageWrite
    } finally {
        if (!res.writableEnded) {
            res.end()
        }
    }
})

// GET /api/test-panel/channel-models/:id - 获取渠道可测试模型列表
router.get('/channel-models/:id', async (req, res) => {
    try {
        await channelManager.init()
        const channel = channelManager.get(req.params.id)

        if (!channel) {
            return res.status(404).json(ApiResponse.fail(null, '渠道不存在'))
        }

        res.json(
            ApiResponse.ok({
                channelId: channel.id,
                channelName: channel.name,
                models: channel.models || [],
                status: channel.status,
                testedAt: channel.testedAt
            })
        )
    } catch (error) {
        chatLogger.error('[测试面板] 获取渠道模型失败:', error)
        res.status(500).json(ApiResponse.fail(null, error.message))
    }
})

export default router
