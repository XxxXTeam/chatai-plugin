import { randomBytes, randomUUID, createHash } from 'node:crypto'
import fetch from 'node-fetch'
import { auth, extractWWWAuthenticateParams, refreshAuthorization } from '@modelcontextprotocol/sdk/client/auth.js'
import { McpOAuthDbStore } from './McpOAuthDbStore.js'
import { createOAuthEndpointFetch, parseOAuthUrl } from './McpOAuthNetwork.js'

const digest = value => createHash('sha256').update(value).digest('hex')
const keyFor = name => `client:${name}`
const TTL = 300000

/** 认证状态错误不携带远端正文、令牌或授权码。 */
export class McpAuthorizationRequired extends Error {
    constructor() {
        super('MCP 需要在管理面板完成 OAuth 授权')
        this.code = 'auth_required'
        this.status = 401
    }
}

/** 回调地址（公共 HTTPS 或本机回环）未配置。 */
export class McpOAuthConfigurationError extends Error {
    constructor(message = '请先在「链接」设置中配置面板公共地址（HTTPS，或本机 http 回环地址）') {
        super(message)
        this.code = 'oauth_not_configured'
        this.status = 409
    }
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])

/** 仅接受显式配置的本机 http/https 回环来源，用于本地部署的回调。 */
function loopbackOrigin(value) {
    if (typeof value !== 'string' || !value) return null
    try {
        const url = new URL(value)
        if (url.username || url.password || url.search || url.hash) return null
        if (!['http:', 'https:'].includes(url.protocol)) return null
        return LOOPBACK_HOSTS.has(url.hostname.replace(/^\[|\]$/g, '')) ? url.origin : null
    } catch {
        return null
    }
}

/** 普通 MCP 客户端的 OAuth 适配器；所有凭证仅保留在服务端。 */
export class McpOAuthClient {
    constructor({
        store = new McpOAuthDbStore(),
        getPublicUrl,
        getMountPath,
        now = Date.now,
        oauthFetch,
        resourceFetch,
        probeFetch,
        transportFetch = fetch
    } = {}) {
        Object.assign(this, { store, getPublicUrl, getMountPath, now, transportFetch })
        this.oauthFetch = oauthFetch || ((url, init) => createOAuthEndpointFetch(String(url))(url, init))
        this.resourceFetch =
            resourceFetch ||
            ((url, init) =>
                createOAuthEndpointFetch(String(url), { maxBytes: 16 * 1024 * 1024, allowQuery: true })(url, init))
        this.probeFetch =
            probeFetch || ((url, init) => createOAuthEndpointFetch(String(url), { maxBytes: 256 * 1024 })(url, init))
        this.attempts = new Map()
        this.refreshes = new Map()
        this.controllers = new Map()
        this.probes = new Map()
    }

    /**
     * 优先使用配置的 HTTPS 公共地址；本地部署可回退到当前请求的本机回环来源。
     * @param {string} [fallbackOrigin] - 管理员请求自身的来源
     * @returns {string} 授权回调绝对地址
     */
    callbackUrl(fallbackOrigin) {
        const mount = this.getMountPath()
        if (!/^(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(mount)) throw new McpOAuthConfigurationError('面板挂载路径无效')
        let base = null
        try {
            base = parseOAuthUrl(this.getPublicUrl())
        } catch {
            base = null
        }
        if (!base) {
            const origin = loopbackOrigin(fallbackOrigin)
            if (!origin) throw new McpOAuthConfigurationError()
            return `${origin}${mount.replace(/\/$/, '')}/api/mcp/oauth/callback`
        }
        base.pathname = `${base.pathname.replace(/\/$/, '')}${mount.replace(/\/$/, '')}/api/mcp/oauth/callback`
        return base.href
    }

    metadataFor(callback) {
        return {
            client_name: 'MCP Client',
            redirect_uris: [callback],
            grant_types: ['authorization_code', 'refresh_token'],
            response_types: ['code'],
            token_endpoint_auth_method: 'none'
        }
    }

    metadata(fallbackOrigin) {
        return this.metadataFor(this.callbackUrl(fallbackOrigin))
    }

    /** 只有可被授权服务器抓取的公共 HTTPS 地址才适合客户端元数据文档。 */
    metadataUrl(fallbackOrigin) {
        const callback = this.callbackUrl(fallbackOrigin)
        let url
        try {
            url = new URL(callback)
        } catch {
            return undefined
        }
        if (url.protocol !== 'https:' || LOOPBACK_HOSTS.has(url.hostname.replace(/^\[|\]$/g, ''))) return undefined
        return callback.replace(/\/callback$/, '/client-metadata')
    }

    record(name) {
        try {
            return this.store.read().get(keyFor(name))
        } catch {
            return undefined
        }
    }

    bind(name, url) {
        url = parseOAuthUrl(url).href
        let record = this.record(name)
        if (!record || record.url !== url) {
            this.cancel(name)
            record = { url, revision: randomUUID() }
            this.store.mutate(records => records.set(keyFor(name), record))
        }
        return record
    }

    patch(name, revision, changes) {
        this.store.mutate(records => {
            const record = records.get(keyFor(name))
            if (!record || record.revision !== revision) throw new McpAuthorizationRequired()
            records.set(keyFor(name), { ...record, ...changes })
        })
    }

    cancel(name) {
        this.controllers.get(name)?.abort()
        this.controllers.delete(name)
        this.attempts.delete(name)
        this.refreshes.delete(name)
    }

    disconnect(name) {
        this.cancel(name)
        const record = this.record(name)
        if (record)
            this.patch(name, record.revision, {
                revision: randomUUID(),
                tokens: undefined,
                expiresAt: undefined,
                discovery: undefined,
                clientInformation: undefined
            })
    }

    remove(name) {
        this.cancel(name)
        try {
            this.store.mutate(records => records.delete(keyFor(name)))
        } catch {}
    }

    status(name) {
        const record = this.record(name)
        return {
            status:
                this.attempts.get(name)?.expiresAt > this.now()
                    ? 'authorizing'
                    : record?.tokens
                      ? 'authorized'
                      : 'auth_required'
        }
    }

    /** 已发起且未过期的浏览器授权地址；不含任何令牌。 */
    pending(name) {
        const attempt = this.attempts.get(name)
        if (!attempt || attempt.expiresAt <= this.now() || !attempt.authorizationUrl) return null
        return { url: attempt.authorizationUrl, expiresAt: attempt.expiresAt }
    }

    /** 一次性读取全部服务器的 OAuth 探测/授权状态，避免逐台重复读取凭据文件。 */
    states() {
        const result = new Map()
        let records
        try {
            records = this.store.read()
        } catch {
            return result
        }
        for (const [key, record] of records) {
            if (!key.startsWith('client:')) continue
            result.set(key.slice('client:'.length), {
                detected: Boolean(record.challenge || record.tokens || record.probe?.authorizationServers?.length),
                authorized: Boolean(record.tokens),
                expiresAt: record.expiresAt ?? null
            })
        }
        return result
    }

    provider(name, record, attempt) {
        const current = () => {
            if (attempt.signal?.aborted) throw new McpAuthorizationRequired()
            const value = this.record(name)
            if (value?.revision !== record.revision) throw new McpAuthorizationRequired()
            return value
        }
        const patch = value => {
            current()
            this.patch(name, record.revision, value)
        }
        return {
            redirectUrl: attempt.callback,
            clientMetadata: this.metadataFor(attempt.callback),
            clientMetadataUrl: attempt.clientMetadataUrl,
            state: () => attempt.state,
            clientInformation: () => current().clientInformation,
            saveClientInformation: clientInformation => patch({ clientInformation }),
            tokens: () => current().tokens,
            saveTokens: tokens => {
                if (
                    tokens.token_type?.toLowerCase() !== 'bearer' ||
                    !/^[a-zA-Z0-9._~+/=-]{1,16384}$/.test(tokens.access_token)
                )
                    throw new Error('Invalid OAuth token')
                patch({
                    tokens,
                    expiresAt: tokens.expires_in === undefined ? null : this.now() + tokens.expires_in * 1000
                })
            },
            redirectToAuthorization: url => {
                if (!attempt.interactive) throw new McpAuthorizationRequired()
                const target = new URL(url)
                parseOAuthUrl(`${target.origin}${target.pathname}`)
                attempt.authorizationUrl = target.href
            },
            saveCodeVerifier: verifier => {
                attempt.verifier = verifier
            },
            codeVerifier: () => {
                if (!attempt.verifier) throw new McpAuthorizationRequired()
                return attempt.verifier
            },
            discoveryState: () => current().discovery,
            saveDiscoveryState: discovery => {
                const issuer = parseOAuthUrl(discovery.authorizationServerUrl).href
                const metadata = discovery.authorizationServerMetadata
                if (
                    !metadata ||
                    String(metadata.issuer) !== String(discovery.authorizationServerUrl) ||
                    !metadata.code_challenge_methods_supported?.includes('S256')
                )
                    throw new Error('Invalid OAuth metadata')
                for (const endpoint of [
                    metadata.authorization_endpoint,
                    metadata.token_endpoint,
                    metadata.registration_endpoint
                ].filter(Boolean))
                    parseOAuthUrl(endpoint)
                const previous = current().discovery
                if (previous && parseOAuthUrl(previous.authorizationServerUrl).href !== issuer)
                    throw new Error('OAuth issuer changed; disconnect before reauthorizing')
                patch({ discovery })
            },
            invalidateCredentials: scope => {
                const changes = {}
                if (['all', 'tokens'].includes(scope))
                    Object.assign(changes, { tokens: undefined, expiresAt: undefined })
                if (['all', 'client'].includes(scope)) changes.clientInformation = undefined
                if (['all', 'verifier'].includes(scope)) attempt.verifier = undefined
                patch(changes)
            }
        }
    }

    /** SDK 使用原生 Response 判定 OAuth 错误，转换 node-fetch 响应以保留错误类型。 */
    async sdkRequest(url, init) {
        const response = await this.oauthFetch(url, init)
        if (response instanceof globalThis.Response) return response
        const body = [204, 205, 304].includes(response.status) ? null : await response.arrayBuffer()
        return new globalThis.Response(body, {
            status: response.status,
            statusText: response.statusText,
            headers: response.headers
        })
    }

    async authorize(name, record, attempt, authorizationCode) {
        const controller = new AbortController()
        attempt.signal = controller.signal
        this.controllers.set(name, controller)
        const timeout = setTimeout(() => controller.abort(), 30000)
        try {
            return await auth(this.provider(name, record, attempt), {
                serverUrl: record.url,
                authorizationCode,
                resourceMetadataUrl: record.challenge?.resourceMetadataUrl
                    ? new URL(record.challenge.resourceMetadataUrl)
                    : record.probe?.resourceMetadataUrl
                      ? new URL(record.probe.resourceMetadataUrl)
                      : undefined,
                scope: record.challenge?.scope || record.probe?.scope,
                fetchFn: (url, init = {}) => this.sdkRequest(url, { ...init, signal: controller.signal })
            })
        } catch (error) {
            if (error?.code === 'auth_required') throw error
            throw new Error('MCP OAuth 授权失败，请检查服务器发现和客户端注册支持')
        } finally {
            clearTimeout(timeout)
            if (this.controllers.get(name) === controller) this.controllers.delete(name)
        }
    }

    async start(name, url, { origin } = {}) {
        await this.probe(name, url)
        const callback = this.callbackUrl(origin)
        const clientMetadataUrl = this.metadataUrl(origin)
        let record = this.bind(name, url)
        this.cancel(name)
        this.patch(name, record.revision, { revision: randomUUID() })
        record = this.record(name)
        const attempt = {
            state: randomBytes(32).toString('base64url'),
            expiresAt: this.now() + TTL,
            revision: record.revision,
            interactive: true,
            callback,
            clientMetadataUrl
        }
        this.attempts.set(name, attempt)
        try {
            const result = await this.authorize(name, record, attempt)
            if (result === 'AUTHORIZED') {
                this.attempts.delete(name)
                return { authorized: true }
            }
            if (!attempt.authorizationUrl) throw new Error('No authorization URL')
            return { authorizationUrl: attempt.authorizationUrl, expiresAt: attempt.expiresAt }
        } catch (error) {
            if (this.attempts.get(name) === attempt) this.attempts.delete(name)
            throw error
        }
    }

    async callback(query) {
        if (typeof query.state !== 'string') throw new McpAuthorizationRequired()
        const entry = [...this.attempts].find(([, attempt]) => digest(attempt.state) === digest(query.state))
        if (!entry) throw new McpAuthorizationRequired()
        const [name, attempt] = entry
        this.attempts.delete(name)
        const record = this.record(name)
        const metadata = record?.discovery?.authorizationServerMetadata
        const issuer = record?.discovery?.authorizationServerUrl
        if (
            !record ||
            record.revision !== attempt.revision ||
            attempt.expiresAt <= this.now() ||
            typeof query.code !== 'string' ||
            !query.code ||
            query.code.length > 8192 ||
            query.error ||
            (query.iss !== undefined && query.iss !== issuer) ||
            (metadata?.authorization_response_iss_parameter_supported === true && query.iss === undefined)
        )
            throw new McpAuthorizationRequired()
        const result = await this.authorize(name, record, attempt, query.code)
        if (result !== 'AUTHORIZED') throw new McpAuthorizationRequired()
        return name
    }

    /**
     * RFC 9728：服务器是否公开受保护资源元数据（即支持 OAuth）。
     * 仅读取 well-known 文档，不调用 MCP 方法、不写入令牌。
     * @param {string} name - 服务器名称
     * @param {string} rawUrl - MCP 服务地址
     * @returns {Promise<{detected: boolean}>}
     */
    async probe(name, rawUrl) {
        if (this.probes.has(name)) return this.probes.get(name)
        const task = this.runProbe(name, rawUrl)
        this.probes.set(name, task)
        return task
    }

    async runProbe(name, rawUrl) {
        let url
        try {
            url = parseOAuthUrl(rawUrl)
        } catch {
            return { detected: false }
        }
        const path = url.pathname.replace(/\/$/, '')
        const candidates = [
            `${url.origin}/.well-known/oauth-protected-resource${path}`,
            `${url.origin}/.well-known/oauth-protected-resource`
        ]
        for (const candidate of candidates) {
            try {
                const response = await this.probeFetch(candidate, { headers: { Accept: 'application/json' } })
                if (response.status !== 200) continue
                const document = await response.json()
                const servers = Array.isArray(document?.authorization_servers)
                    ? document.authorization_servers.filter(item => typeof item === 'string' && item)
                    : []
                if (!servers.length) continue
                const probe = {
                    resourceMetadataUrl: candidate,
                    authorizationServers: servers,
                    scope: typeof document.scope === 'string' ? document.scope : undefined,
                    at: this.now()
                }
                const record = this.record(name)
                if (record && record.url === url.href) {
                    this.patch(name, record.revision, { probe })
                } else {
                    const revision = randomUUID()
                    this.store.mutate(records => records.set(keyFor(name), { url: url.href, revision, probe }))
                }
                return { detected: true }
            } catch {}
        }
        return { detected: false }
    }

    detected(name) {
        const record = this.record(name)
        return Boolean(record?.challenge || record?.tokens || record?.probe?.authorizationServers?.length)
    }

    /** 网络刷新失败允许后台恢复；只有明确认证失效才要求重新授权。 */
    async refresh(name, record) {
        const issuer = record.discovery?.authorizationServerUrl
        if (!issuer || record.tokens.issuer !== issuer || record.clientInformation?.issuer !== issuer)
            throw new McpAuthorizationRequired()
        const controller = new AbortController()
        this.controllers.set(name, controller)
        const timer = setTimeout(() => controller.abort(), 30000)
        try {
            const tokens = await refreshAuthorization(issuer, {
                metadata: record.discovery.authorizationServerMetadata,
                clientInformation: record.clientInformation,
                refreshToken: record.tokens.refresh_token,
                resource: record.discovery.resourceMetadata?.resource || record.url,
                fetchFn: (url, init = {}) => this.sdkRequest(url, { ...init, signal: controller.signal })
            })
            this.provider(name, record, { signal: controller.signal }).saveTokens({ ...tokens, issuer })
            return tokens.access_token
        } catch (error) {
            if (
                ['invalid_grant', 'invalid_client', 'unauthorized_client', 'invalid_scope'].includes(
                    error?.errorCode
                ) ||
                error?.code === 'auth_required'
            ) {
                this.patch(name, record.revision, { tokens: undefined, expiresAt: undefined })
                throw new McpAuthorizationRequired()
            }
            throw Object.assign(new Error('MCP OAuth 刷新暂时失败'), { code: 'oauth_refresh_unavailable', status: 503 })
        } finally {
            clearTimeout(timer)
            if (this.controllers.get(name) === controller) this.controllers.delete(name)
        }
    }

    async token(name, record, force = false) {
        if (!record?.tokens) return null
        if (!force && (record.expiresAt === null || record.expiresAt > this.now() + 10000))
            return record.tokens.access_token
        if (!record.tokens.refresh_token) throw new McpAuthorizationRequired()
        let task = this.refreshes.get(name)
        if (!task) {
            task = this.refresh(name, record)
            this.refreshes.set(name, task)
            task.finally(() => {
                if (this.refreshes.get(name) === task) this.refreshes.delete(name)
            }).catch(() => {})
        }
        return task
    }

    transport(name, url) {
        return {
            fetch: async (target, init = {}) => {
                if (new URL(String(target)).origin !== new URL(url).origin) throw new Error('MCP OAuth target changed')
                const record = this.record(name)
                const bound = record && new URL(record.url).href === new URL(url).href ? record : null
                let token = await this.token(name, bound)
                const send = accessToken => {
                    const headers = { ...init.headers }
                    if (accessToken) headers.Authorization = `Bearer ${accessToken}`
                    return accessToken
                        ? this.resourceFetch(target, { ...init, headers })
                        : this.transportFetch(target, { ...init, headers })
                }
                let response = await send(token)
                if (![401, 403].includes(response.status)) return response
                const challenge = extractWWWAuthenticateParams(response)
                if (response.status === 403 && challenge.error !== 'insufficient_scope') return response
                const current = this.bind(name, url)
                const scope = [
                    ...new Set(
                        [current.challenge?.scope, current.tokens?.scope, challenge.scope]
                            .filter(Boolean)
                            .flatMap(value => value.split(/\s+/))
                    )
                ].join(' ')
                this.patch(name, current.revision, {
                    challenge: {
                        resourceMetadataUrl:
                            challenge.resourceMetadataUrl?.href || current.challenge?.resourceMetadataUrl,
                        scope: scope || undefined
                    }
                })
                response.body?.destroy?.()
                await response.body?.cancel?.().catch(() => {})
                if (response.status === 401 && token && current.tokens?.refresh_token) {
                    token = await this.token(name, current, true)
                    response = await send(token)
                    if (response.status !== 401) return response
                }
                this.patch(name, current.revision, { tokens: undefined, expiresAt: undefined })
                throw new McpAuthorizationRequired()
            }
        }
    }
}
