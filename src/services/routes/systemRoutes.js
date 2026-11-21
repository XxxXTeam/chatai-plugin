/**
 * 系统路由模块 - 健康检查、指标、系统信息
 */
import express from 'express'
import { isIP } from 'node:net'
import { ChaiteResponse } from './shared.js'
import { isMaster } from '../../utils/platformAdapter.js'

const router = express.Router()

function parseOptionalTimestamp(value) {
    if (value === undefined || value === null || value === '') return undefined
    const parsed = parseInt(value)
    return Number.isFinite(parsed) ? parsed : undefined
}

function isLocalRequest(req) {
    const remoteAddress = req.socket?.remoteAddress || req.ip || ''
    const normalized = remoteAddress.replace(/^::ffff:/, '')
    if (['127.0.0.1', '::1', 'localhost'].includes(normalized)) return true
    if (isIP(normalized) === 6 && normalized === '::1') return true
    const forwardedFor = String(req.headers['x-forwarded-for'] || '')
        .split(',')[0]
        .trim()
    return ['127.0.0.1', '::1', 'localhost'].includes(forwardedFor)
}

function isOwnerRequest(req) {
    const userId = req.user?.userId || req.user?.user_id || req.user?.id
    return userId && isMaster(userId)
}

// GET /health - 健康检查（公开）
router.get('/health', (req, res) => {
    const health = {
        status: 'healthy',
        timestamp: Date.now(),
        uptime: process.uptime(),
        memoryUsage: {
            heapUsed: Math.round(process.memoryUsage().heapUsed / 1024 / 1024),
            heapTotal: Math.round(process.memoryUsage().heapTotal / 1024 / 1024),
            rss: Math.round(process.memoryUsage().rss / 1024 / 1024)
        }
    }
    res.json(health)
})

// GET /version - 获取版本信息
router.get('/version', async (req, res) => {
    try {
        const { execSync } = await import('node:child_process')
        const { fileURLToPath } = await import('node:url')
        const path = await import('node:path')

        const __filename = fileURLToPath(import.meta.url)
        const pluginPath = path.resolve(path.dirname(__filename), '../../..')

        // 获取所有远程仓库信息
        let remotes = []
        try {
            const remotesOutput = execSync(`git -C "${pluginPath}" remote -v`, {
                encoding: 'utf-8',
                stdio: ['pipe', 'pipe', 'pipe']
            }).trim()
            for (const line of remotesOutput.split('\n')) {
                const match = line.match(/^(\S+)\s+(\S+)\s+\(fetch\)/)
                if (match) {
                    remotes.push({ name: match[1], url: match[2] })
                }
            }
        } catch {}

        // 查找 chatgpt-plugin (内测) 和 chatai-plugin (公开) 的远程
        const betaRemote = remotes.find(r => r.url.includes('chatgpt-plugin'))
        const publicRemote = remotes.find(r => r.url.includes('chatai-plugin'))

        // 获取提交信息
        let commitId = ''
        let branch = ''
        let commitTime = ''

        try {
            commitId = execSync(`git -C "${pluginPath}" rev-parse --short HEAD`, {
                encoding: 'utf-8',
                stdio: ['pipe', 'pipe', 'pipe']
            }).trim()
        } catch {}
        try {
            branch = execSync(`git -C "${pluginPath}" rev-parse --abbrev-ref HEAD`, {
                encoding: 'utf-8',
                stdio: ['pipe', 'pipe', 'pipe']
            }).trim()
        } catch {}
        try {
            commitTime = execSync(`git -C "${pluginPath}" log -1 --format="%ci"`, {
                encoding: 'utf-8',
                stdio: ['pipe', 'pipe', 'pipe']
            }).trim()
        } catch {}

        // 判断版本类型
        let type = 'unknown'
        let typeName = '本地版'
        let repoName = '本地仓库'
        let remoteUrl = ''

        // 检查当前分支的上游追踪
        let upstream = ''
        try {
            upstream = execSync(`git -C "${pluginPath}" rev-parse --abbrev-ref @{upstream}`, {
                encoding: 'utf-8',
                stdio: ['pipe', 'pipe', 'pipe']
            }).trim()
        } catch {}

        // 根据上游追踪判断版本类型
        if (upstream) {
            if (upstream.startsWith('gpt/') || upstream.includes('chatgpt')) {
                type = 'beta'
                typeName = '内测版'
                repoName = 'chatgpt-plugin'
                remoteUrl = betaRemote?.url || ''
            } else if (upstream.startsWith('chatai/') || upstream.includes('chatai')) {
                type = 'public'
                typeName = '公开版'
                repoName = 'chatai-plugin'
                remoteUrl = publicRemote?.url || ''
            }
        }

        // 如果没有上游追踪，根据分支名和可用远程判断
        if (type === 'unknown') {
            if (/^(v3|dev|beta|test|alpha|canary|next)$/i.test(branch) && betaRemote) {
                type = 'beta'
                typeName = '内测版'
                repoName = 'chatgpt-plugin'
                remoteUrl = betaRemote.url
            } else if (/^(main|master|stable|release)$/i.test(branch) && publicRemote) {
                type = 'public'
                typeName = '公开版'
                repoName = 'chatai-plugin'
                remoteUrl = publicRemote.url
            } else if (betaRemote && !publicRemote) {
                type = 'beta'
                typeName = '内测版'
                repoName = 'chatgpt-plugin'
                remoteUrl = betaRemote.url
            } else if (publicRemote && !betaRemote) {
                type = 'public'
                typeName = '公开版'
                repoName = 'chatai-plugin'
                remoteUrl = publicRemote.url
            } else if (betaRemote && publicRemote) {
                if (/^(v3|dev|beta|test|alpha)$/i.test(branch)) {
                    type = 'beta'
                    typeName = '内测版'
                    repoName = 'chatgpt-plugin'
                    remoteUrl = betaRemote.url
                } else {
                    type = 'public'
                    typeName = '公开版'
                    repoName = 'chatai-plugin'
                    remoteUrl = publicRemote.url
                }
            }
        }

        res.json(
            ChaiteResponse.ok({
                type,
                typeName,
                repoName,
                remoteUrl,
                commitId: commitId || 'unknown',
                branch: branch || 'unknown',
                commitTime,
                shortTime: commitTime ? commitTime.split(' ').slice(0, 2).join(' ') : ''
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /metrics - 性能指标
router.get('/metrics', async (req, res) => {
    try {
        const metrics = {
            timestamp: Date.now(),
            uptime: process.uptime(),
            process: {
                pid: process.pid,
                cpu: process.cpuUsage(),
                memory: process.memoryUsage()
            },
            system: {
                platform: process.platform,
                arch: process.arch,
                nodeVersion: process.version
            }
        }
        res.json(ChaiteResponse.ok(metrics))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /system/info - 系统信息
router.get('/system/info', async (req, res) => {
    try {
        const { presetManager } = await import('../preset/PresetManager.js')
        await presetManager.init()
        res.json(
            ChaiteResponse.ok({
                version: '1.0.0',
                systemInfo: {
                    nodejs: process.version,
                    platform: process.platform,
                    arch: process.arch,
                    memory: {
                        used: Math.round(process.memoryUsage().heapUsed / 1024 / 1024) + ' MB',
                        total: Math.round(process.memoryUsage().heapTotal / 1024 / 1024) + ' MB'
                    }
                },
                stats: {
                    totalConversations: 0,
                    activeUsers: 0,
                    apiCalls: 0,
                    presets: presetManager.getAll().length
                }
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats - 基础统计
router.get('/stats', async (req, res) => {
    try {
        const { statsService } = await import('../stats/StatsService.js')
        const stats = statsService.getOverview()
        res.json(ChaiteResponse.ok(stats))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/full - 完整统计
router.get('/stats/full', async (req, res) => {
    try {
        const { statsService } = await import('../stats/StatsService.js')
        const stats = statsService.getStats()
        res.json(ChaiteResponse.ok(stats))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /stats/reset - 重置统计
router.post('/stats/reset', async (req, res) => {
    try {
        const { statsService } = await import('../stats/StatsService.js')
        statsService.reset()
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/usage - API使用统计
router.get('/stats/usage', async (req, res) => {
    try {
        const { usageStats } = await import('../stats/UsageStats.js')
        const today = await usageStats.getTodayStats()
        const recent = await usageStats.getRecent(50)
        const modelRanking = await usageStats.getModelRanking(10)
        const channelRanking = await usageStats.getChannelRanking(10)
        res.json(ChaiteResponse.ok({ today, recent, modelRanking, channelRanking }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/usage/recent - 最近使用记录（分页，只返回展示所需字段）
router.get('/stats/usage/recent', async (req, res) => {
    try {
        const { usageStats } = await import('../stats/UsageStats.js')
        const { channelId, model, success, status, source, startTime, endTime } = req.query
        // 限制单页条数，完整正文由 /stats/usage/record/:id 按需获取
        const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 100))
        const filter = {}
        if (channelId) filter.channelId = channelId
        if (model) filter.model = model
        if (success === 'true') filter.success = true
        else if (success === 'false') filter.success = false
        else if (status === 'success') filter.success = true
        else if (status === 'failed') filter.success = false
        if (source) filter.source = source
        const parsedStartTime = parseOptionalTimestamp(startTime)
        const parsedEndTime = parseOptionalTimestamp(endTime)
        if (parsedStartTime !== undefined) filter.startTime = parsedStartTime
        if (parsedEndTime !== undefined) filter.endTime = parsedEndTime

        const hasPage = Object.prototype.hasOwnProperty.call(req.query, 'page')
        const page = hasPage ? parseInt(req.query.page) : 1
        const result = hasPage
            ? await usageStats.getRecentPaged(page, limit, filter)
            : await usageStats.getRecent(limit, filter)
        res.json(ChaiteResponse.ok(result))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/usage/record/:id - 单条记录详情（兼容旧路径）
router.get('/stats/usage/record/:id', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
        const { usageStats } = await import('../stats/UsageStats.js')
        const record = await usageStats.getRecord(req.params.id)
        if (!record) return res.status(404).json(ChaiteResponse.fail(null, '记录不存在'))
        res.json(ChaiteResponse.ok(record))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/usage/channel/:id - 渠道使用统计
router.get('/stats/usage/channel/:id', async (req, res) => {
    try {
        const { usageStats } = await import('../stats/UsageStats.js')
        const stats = await usageStats.getChannelStats(req.params.id)
        res.json(ChaiteResponse.ok(stats))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /stats/usage/clear - 清除使用统计
router.post('/stats/usage/clear', async (req, res) => {
    try {
        const { usageStats } = await import('../stats/UsageStats.js')
        await usageStats.clear()
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/tool-calls - 工具调用统计
router.get('/stats/tool-calls', async (req, res) => {
    try {
        const { statsService } = await import('../stats/StatsService.js')
        const summary = await statsService.getToolCallSummary()
        res.json(ChaiteResponse.ok(summary))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/tool-calls/records - 工具调用记录
router.get('/stats/tool-calls/records', async (req, res) => {
    try {
        const { statsService } = await import('../stats/StatsService.js')
        const { limit = 100, toolName, success, userId, groupId, keyword, startTime, endTime } = req.query
        const filter = {}
        if (toolName) filter.toolName = toolName
        if (success !== undefined) filter.success = success === 'true'
        if (userId) filter.userId = userId
        if (groupId) filter.groupId = groupId
        if (keyword) filter.keyword = keyword
        if (startTime) filter.startTime = parseInt(startTime)
        if (endTime) filter.endTime = parseInt(endTime)
        const records = await statsService.getToolCallRecords(filter, parseInt(limit))
        res.json(ChaiteResponse.ok(records))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/tool-calls/record/:id - 单条记录详情
router.get('/stats/tool-calls/record/:id', async (req, res) => {
    try {
        const { statsService } = await import('../stats/StatsService.js')
        const record = await statsService.getToolCallRecord(req.params.id)
        if (!record) return res.status(404).json(ChaiteResponse.fail(null, '记录不存在'))
        res.json(ChaiteResponse.ok(record))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/tool-calls/errors - 工具调用错误
router.get('/stats/tool-calls/errors', async (req, res) => {
    try {
        const { statsService } = await import('../stats/StatsService.js')
        const { limit = 50 } = req.query
        const errors = await statsService.getToolErrors(parseInt(limit))
        res.json(ChaiteResponse.ok(errors))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /stats/unified - 统一完整统计
router.get('/stats/unified', async (req, res) => {
    try {
        const { statsService } = await import('../stats/StatsService.js')
        const stats = await statsService.getUnifiedStats()
        res.json(ChaiteResponse.ok(stats))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /stats/tool-calls/clear - 清除工具调用统计
router.post('/stats/tool-calls/clear', async (req, res) => {
    try {
        const { toolCallStats } = await import('../stats/ToolCallStats.js')
        await toolCallStats.clear()
        res.json(ChaiteResponse.ok({ success: true }))
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /system/monitor - 实时监控信息（内存、RPM、系统状态）
router.get('/system/monitor', async (req, res) => {
    try {
        const { usageStats } = await import('../stats/UsageStats.js')
        const { statsService } = await import('../stats/StatsService.js')
        const os = await import('os')

        // 计算内存信息
        const memUsage = process.memoryUsage()
        const totalMem = os.totalmem()
        const freeMem = os.freemem()

        // 使用实时RPM统计
        const rpmStats = statsService.getRealTimeRpm()
        const rpm = rpmStats.rpm
        const rpm5 = rpmStats.rpm5

        // 获取最近记录用于成功率和延迟计算
        const now = Date.now()
        const oneMinuteAgo = now - 60 * 1000
        const recentRecords = await usageStats.getRecent(200, {})
        const lastMinuteRequests = recentRecords.filter(r => r.timestamp && r.timestamp >= oneMinuteAgo)
        const fiveMinutesAgo = now - 5 * 60 * 1000
        const lastFiveMinutesRequests = recentRecords.filter(r => r.timestamp && r.timestamp >= fiveMinutesAgo)

        // 计算成功率
        const successCount = lastMinuteRequests.filter(r => r.success).length
        const successRate = rpm > 0 ? Math.round((successCount / rpm) * 100) : 100

        // 计算平均响应时间
        const avgLatency =
            lastMinuteRequests.length > 0
                ? Math.round(
                      lastMinuteRequests.reduce((sum, r) => sum + (r.duration || 0), 0) / lastMinuteRequests.length
                  )
                : 0

        // 计算 token 使用
        const tokensLastMinute = lastMinuteRequests.reduce((sum, r) => sum + (r.totalTokens || 0), 0)
        const tokensLastFiveMinutes = lastFiveMinutesRequests.reduce((sum, r) => sum + (r.totalTokens || 0), 0)

        res.json(
            ChaiteResponse.ok({
                memory: {
                    heapUsed: Math.round(memUsage.heapUsed / 1024 / 1024),
                    heapTotal: Math.round(memUsage.heapTotal / 1024 / 1024),
                    rss: Math.round(memUsage.rss / 1024 / 1024),
                    external: Math.round((memUsage.external || 0) / 1024 / 1024),
                    systemTotal: Math.round(totalMem / 1024 / 1024),
                    systemFree: Math.round(freeMem / 1024 / 1024),
                    heapUsedPercent: Math.round((memUsage.heapUsed / memUsage.heapTotal) * 100),
                    systemUsedPercent: Math.round(((totalMem - freeMem) / totalMem) * 100)
                },
                api: {
                    rpm, // 每分钟请求数
                    rpm5, // 5分钟平均 RPM
                    successRate, // 成功率
                    avgLatency, // 平均延迟(ms)
                    tokensLastMinute,
                    tokensPerMinute: Math.round(tokensLastFiveMinutes / 5)
                },
                system: {
                    uptime: Math.round(process.uptime()),
                    nodeVersion: process.version,
                    platform: process.platform,
                    cpuCount: os.cpus().length,
                    loadAvg: os.loadavg().map(v => Math.round(v * 100) / 100)
                },
                timestamp: Date.now()
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// DELETE /system/release_port - 释放端口（用于热重载）
router.delete('/system/release_port', async (req, res) => {
    try {
        if (!isLocalRequest(req) && !isOwnerRequest(req)) {
            return res.status(403).json(ChaiteResponse.fail(null, '仅允许本机内部调用或主人释放 Web 服务端口'))
        }

        const { getWebServer } = await import('../webServer.js')
        const webServer = getWebServer()
        if (webServer && webServer.server && !webServer.sharedPort) {
            webServer.server.close(error => {
                if (error) {
                    return res.status(500).json(ChaiteResponse.fail(null, error.message))
                }
                res.json(ChaiteResponse.ok({ success: true, message: '端口已释放' }))
            })
        } else {
            res.json(ChaiteResponse.ok({ success: false, message: '无需释放或共享端口模式' }))
        }
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /system/version - 获取版本信息
router.get('/system/version', async (req, res) => {
    try {
        const { exec } = await import('child_process')
        const { promisify } = await import('util')
        const execAsync = promisify(exec)
        const path = await import('path')
        const { fileURLToPath } = await import('url')

        const __dirname = path.dirname(fileURLToPath(import.meta.url))
        const pluginPath = path.resolve(__dirname, '../../..')

        let commitId = 'unknown'
        let commitTime = 'unknown'
        let branch = 'unknown'

        try {
            const { stdout: id } = await execAsync(`git -C "${pluginPath}" rev-parse --short HEAD`)
            commitId = id.trim()
            const { stdout: time } = await execAsync(`git -C "${pluginPath}" log -1 --format="%ci"`)
            commitTime = time.trim()
            const { stdout: br } = await execAsync(`git -C "${pluginPath}" rev-parse --abbrev-ref HEAD`)
            branch = br.trim()
        } catch {}

        res.json(
            ChaiteResponse.ok({
                version: '1.0.0',
                commitId,
                commitTime,
                branch,
                nodejs: process.version,
                platform: process.platform
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// GET /system/server-mode - 获取服务器模式信息
router.get('/system/server-mode', async (req, res) => {
    try {
        const { getWebServer } = await import('../webServer.js')
        const config = (await import('../../../config/config.js')).default
        const webServer = getWebServer()

        const isTRSS = !!(global.Bot?.express && global.Bot?.server)
        const sharePortConfig = config.get('web.sharePort') !== false

        res.json(
            ChaiteResponse.ok({
                isTRSS,
                sharePortEnabled: sharePortConfig,
                currentMode: webServer?.sharedPort ? 'shared' : 'standalone',
                port: webServer?.port,
                canRestart: typeof globalThis.Bot?.restart === 'function'
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// PUT /system/server-mode - 设置共享端口模式
router.put('/system/server-mode', async (req, res) => {
    try {
        const { sharePort } = req.body
        const config = (await import('../../../config/config.js')).default

        if (typeof sharePort !== 'boolean') {
            return res.status(400).json(ChaiteResponse.fail(null, 'sharePort 必须是布尔值'))
        }

        config.set('web.sharePort', sharePort)
        await config.save()

        res.json(
            ChaiteResponse.ok({
                success: true,
                message: '配置已保存，重启后生效',
                needRestart: true
            })
        )
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

// POST /system/restart - 重启服务
router.post('/system/restart', async (req, res) => {
    try {
        const { type = 'reload' } = req.body || {}
        res.json(ChaiteResponse.ok({ success: true, message: '正在重启...' }))

        // 延迟执行重启
        setTimeout(async () => {
            try {
                if (type === 'full') {
                    // 完整重启Bot
                    if (typeof globalThis.Bot?.restart === 'function') {
                        await globalThis.Bot.restart()
                    } else {
                        process.exit(0)
                    }
                } else {
                    // 仅重载WebServer
                    const { reloadWebServer } = await import('../webServer.js')
                    await reloadWebServer()
                }
            } catch (e) {
                console.error('[System] 重启失败:', e)
            }
        }, 100)
    } catch (error) {
        res.status(500).json(ChaiteResponse.fail(null, error.message))
    }
})

export default router
