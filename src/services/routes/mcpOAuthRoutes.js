import cookieParser from 'cookie-parser'
import express, { Router } from 'express'
import { McpClient } from '../../mcp/McpClient.js'
import { McpOAuthError } from '../../mcp/McpOAuthService.js'

const fail = (res, status, message) => res.status(status).json({ code: -1, data: null, message })
const ok = (res, data) => res.json({ code: 0, data, message: 'ok' })

class AdminMcpOAuthClient extends McpClient {
    constructor(provider) {
        super({ type: 'streamable-http', url: provider.url, autoReconnect: false })
        this.httpAuthProvider = provider
    }

    shouldFallbackToLegacySSE() {
        return false
    }
}

async function testServer(provider) {
    const client = new AdminMcpOAuthClient(provider)
    try {
        await client.connect()
        const result = await client.request('tools/list', {})
        if (!Array.isArray(result?.tools)) throw new Error('Invalid MCP tools list')
        return { toolCount: result.tools.length }
    } catch (error) {
        if (error instanceof McpOAuthError) throw error
        throw new McpOAuthError('mcp_test_failed', 502)
    } finally {
        await client.disconnect().catch(() => {})
    }
}

/** Mount before generic parsers/access logs so callback queries and malformed secrets are never echoed. */
export function createMcpOAuthRoutes({ service, auth, mountPath }) {
    const router = Router({ caseSensitive: true, strict: true })
    router.use((_req, res, next) => {
        res.set({
            'Cache-Control': 'no-store',
            'Referrer-Policy': 'no-referrer',
            'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
            'Cross-Origin-Opener-Policy': 'same-origin',
            'X-Content-Type-Options': 'nosniff'
        })
        next()
    })
    router.all('/callback', async (req, res) => {
        if (req.method !== 'GET') return res.set('Allow', 'GET').status(405).type('text').send('不支持此请求方式。')
        try {
            await service.callback(req.query, mountPath)
            return res.type('text').send('MCP 授权成功。请关闭此页，返回管理后台。')
        } catch {
            return res.status(400).type('text').send('MCP 授权未完成。请返回管理后台重新开始。')
        }
    })
    router.use((req, res, next) => {
        if (req.originalUrl.includes('?')) return fail(res, 400, 'query_not_allowed')
        next()
    })
    router.use(cookieParser(), auth)

    const json = express.json({ limit: '16kb', strict: true })
    const readJson = (req, res, next) => {
        if (!req.is('application/json')) return fail(res, 415, 'json_required')
        json(req, res, error => {
            if (error) return fail(res, error.status === 413 ? 413 : 400, 'invalid_json')
            next()
        })
    }
    const admin = action => async (req, res) => {
        try {
            return ok(res, await action(req))
        } catch (error) {
            if (error instanceof McpOAuthError) return fail(res, error.status, error.code)
            return fail(res, 500, 'oauth_operation_failed')
        }
    }

    router.get(
        '/redirect-uri',
        admin(() => ({ redirectUri: service.redirectUri(mountPath) }))
    )
    router.get(
        '/servers',
        admin(() => service.list())
    )
    router.get(
        '/servers/:name',
        admin(req => service.status(req.params.name))
    )
    router.put(
        '/servers/:name',
        readJson,
        admin(req => service.configure(req.params.name, req.body))
    )
    router.delete(
        '/servers/:name',
        admin(req => {
            service.remove(req.params.name)
            return null
        })
    )
    router.post(
        '/servers/:name/start',
        readJson,
        admin(req => service.start(req.params.name, mountPath))
    )
    router.post(
        '/servers/:name/test',
        readJson,
        admin(req => testServer(service.createProvider(req.params.name)))
    )
    router.delete(
        '/servers/:name/authorization',
        admin(req => service.disconnect(req.params.name))
    )
    router.use((_req, res) => fail(res, 404, 'not_found'))
    router.use((_error, _req, res, _next) => fail(res, 400, 'invalid_request'))
    return router
}
