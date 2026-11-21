import cookieParser from 'cookie-parser'
import express from 'express'

/** OAuth 是普通 MCP 服务器的认证步骤，不建立第二套服务器列表。 */
export function createMcpClientOAuthRoutes({ manager, auth }) {
    const router = express.Router({ caseSensitive: true, strict: true })
    router.use((_req, res, next) => {
        res.set({ 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff' })
        next()
    })
    router.get('/client-metadata', (req, res) => {
        try {
            const origin = `${req.protocol}://${req.get('host')}`
            const metadataUrl = manager.oauth.metadataUrl(origin)
            if (!metadataUrl) throw new Error('Public HTTPS required')
            res.json({ client_id: metadataUrl, ...manager.oauth.metadata(origin) })
        } catch {
            res.status(409).json({ code: -1, data: null, message: '客户端元数据文档需要面板 HTTPS 公共地址' })
        }
    })
    router.get('/callback', async (req, res) => {
        res.set('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'")
        try {
            const name = await manager.oauth.callback(req.query)
            const config = manager.serversConfig.servers[name]
            const record = manager.oauth.record(name)
            if (!config || config.enabled === false || !record || new URL(record.url).href !== new URL(config.url).href)
                throw new Error('Server configuration changed')
            try {
                await manager.connectServer(name, config)
            } catch (error) {
                manager.scheduleServerRetry(name, config, error)
            }
            res.type('text').send('MCP 授权已完成。请返回服务器列表查看连接状态。')
        } catch {
            res.status(400).type('text').send('授权失败或已过期，请返回服务器列表重新授权。')
        }
    })
    router.use(cookieParser(), auth)
    const requestOrigin = req => `${req.protocol}://${req.get('host')}`
    router.use((req, res, next) => {
        if (req.originalUrl.includes('?'))
            return res.status(400).json({ code: -1, data: null, message: '不接受查询参数' })
        next()
    })
    router.post(
        '/servers/:name/start',
        (req, res, next) => {
            if (!req.is('application/json'))
                return res.status(415).json({ code: -1, data: null, message: '需要 JSON 请求' })
            next()
        },
        express.json({ limit: '1kb' }),
        async (req, res) => {
            try {
                const name = req.params.name
                const server = manager.getServer(name)
                if (
                    !server ||
                    server.isBuiltin ||
                    !['http', 'streamable-http', 'sse'].includes(server.type) ||
                    server.config?.enabled === false
                )
                    return res.status(400).json({ code: -1, data: null, message: '该服务器不支持 OAuth' })
                if (String(server.config?.url || '').includes('?'))
                    return res.status(400).json({
                        code: -1,
                        data: null,
                        message: '该地址包含查询参数（通常是 API Key），不需要也不支持 OAuth 授权'
                    })
                const result = await manager.oauth.start(name, server.config.url, {
                    origin: requestOrigin(req)
                })
                if (result.authorized) {
                    try {
                        await manager.connectServer(name, server.config)
                    } catch (error) {
                        manager.scheduleServerRetry(name, server.config, error)
                    }
                }
                res.json({ code: 0, data: result })
            } catch (error) {
                if (error?.code === 'oauth_not_configured')
                    return res.status(409).json({ code: -1, data: null, message: error.message })
                res.status(502).json({
                    code: -1,
                    data: null,
                    message: `无法完成 OAuth 授权：该服务器可能不需要 OAuth，或未公开授权元数据/不支持客户端注册${
                        /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(error?.name || '') ? `（${error.name}）` : ''
                    }`
                })
            }
        }
    )
    router.delete('/servers/:name/authorization', async (req, res) => {
        const server = manager.getServer(req.params.name)
        if (!server || server.isBuiltin) return res.status(404).json({ code: -1, data: null, message: '服务器不存在' })
        try {
            await manager.disconnectServer(req.params.name)
            manager.oauth.disconnect(req.params.name)
            manager.servers.set(req.params.name, { status: 'auth_required', config: server.config, tools: [] })
            res.json({ code: 0, data: { success: true } })
        } catch {
            res.status(500).json({ code: -1, data: null, message: '断开授权失败' })
        }
    })
    router.use((_req, res) => res.status(404).json({ code: -1, data: null, message: '接口不存在' }))
    router.use((_err, _req, res, _next) => res.status(400).json({ code: -1, data: null, message: '请求无效' }))
    return router
}
