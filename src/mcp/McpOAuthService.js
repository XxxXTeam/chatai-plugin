import { createHash, randomBytes, randomUUID } from 'node:crypto'
import {
    exchangeAuthorization,
    refreshAuthorization,
    startAuthorization
} from '@modelcontextprotocol/sdk/client/auth.js'
import { McpOAuthStore } from './McpOAuthStore.js'
import { createOAuthEndpointFetch, parseOAuthUrl } from './McpOAuthNetwork.js'

const CALLBACK_PATH = '/api/mcp/oauth/callback'
const STATE_TTL = 5 * 60 * 1000
const TOKEN_REQUEST_TIMEOUT = 15 * 1000
const RECORD_LIMIT = 64
const TEST_RPC_METHODS = new Set(['server/discover', 'initialize', 'notifications/initialized', 'tools/list'])
const NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/
const SETTING_KEYS = new Set([
    'url',
    'issuer',
    'authorizationEndpoint',
    'tokenEndpoint',
    'clientId',
    'clientSecret',
    'scope'
])
const digest = value => createHash('sha256').update(value).digest('base64url')

export class McpOAuthError extends Error {
    constructor(code, status) {
        super(code)
        this.code = code
        this.status = status
    }
}

function validateName(name) {
    if (typeof name !== 'string' || !NAME_PATTERN.test(name)) throw new McpOAuthError('invalid_name', 400)
}

function validateSettings(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new McpOAuthError('invalid_config', 400)
    if (Object.keys(input).some(key => !SETTING_KEYS.has(key))) throw new McpOAuthError('invalid_config', 400)
    if (typeof input.clientId !== 'string' || !/^[\x21-\x7e]{1,256}$/.test(input.clientId)) {
        throw new McpOAuthError('invalid_config', 400)
    }
    if (
        input.clientSecret !== undefined &&
        (typeof input.clientSecret !== 'string' || !/^[\x20-\x7e]{1,2048}$/.test(input.clientSecret))
    ) {
        throw new McpOAuthError('invalid_config', 400)
    }
    if (
        input.scope !== undefined &&
        (typeof input.scope !== 'string' || !/^[\x21\x23-\x5b\x5d-\x7e ]{0,1024}$/.test(input.scope))
    ) {
        throw new McpOAuthError('invalid_config', 400)
    }
    try {
        parseOAuthUrl(input.issuer)
        return {
            url: parseOAuthUrl(input.url).href,
            issuer: input.issuer,
            authorizationEndpoint: parseOAuthUrl(input.authorizationEndpoint).href,
            tokenEndpoint: parseOAuthUrl(input.tokenEndpoint).href,
            clientId: input.clientId,
            clientSecret: input.clientSecret,
            scope: input.scope?.trim() || ''
        }
    } catch {
        throw new McpOAuthError('invalid_config', 400)
    }
}

function sdkOptions(settings) {
    return {
        metadata: {
            issuer: settings.issuer,
            authorization_endpoint: settings.authorizationEndpoint,
            token_endpoint: settings.tokenEndpoint,
            code_challenge_methods_supported: ['S256'],
            response_types_supported: ['code'],
            token_endpoint_auth_methods_supported: [settings.clientSecret ? 'client_secret_basic' : 'none']
        },
        clientInformation: { client_id: settings.clientId, client_secret: settings.clientSecret },
        resource: settings.url
    }
}

function normalizeTokens(value, now) {
    if (value.token_type?.toLowerCase() !== 'bearer' || !/^[a-zA-Z0-9._~+/=-]{1,16384}$/.test(value.access_token)) {
        throw new Error('Unsupported OAuth token')
    }
    if (value.refresh_token !== undefined && (!value.refresh_token || value.refresh_token.length > 16384)) {
        throw new Error('Unsupported OAuth refresh token')
    }
    return {
        accessToken: value.access_token,
        refreshToken: value.refresh_token || null,
        expiresAt: value.expires_in === undefined ? null : now + Math.max(0, value.expires_in) * 1000
    }
}

/** OAuth credentials are kept out of the regular MCP manager and config. */
export class McpOAuthService {
    constructor({
        store = new McpOAuthStore(),
        getPublicUrl,
        now = Date.now,
        endpointFetch = createOAuthEndpointFetch
    }) {
        this.store = store
        this.getPublicUrl = getPublicUrl
        this.now = now
        this.endpointFetch = endpointFetch
        this.attempts = new Map()
        this.lifetimes = new Map()
        this.refreshes = new Map()
    }

    redirectUri(mountPath) {
        try {
            const url = parseOAuthUrl(this.getPublicUrl())
            if (!/^(?:\/[a-zA-Z0-9_-]+)*\/?$/.test(mountPath)) throw new Error('Invalid mount path')
            url.pathname = `${url.pathname.replace(/\/$/, '')}${mountPath.replace(/\/$/, '')}${CALLBACK_PATH}`
            return url.href
        } catch {
            throw new McpOAuthError('https_public_url_required', 409)
        }
    }

    getRecord(name, revision) {
        validateName(name)
        const record = this.store.read().get(name)
        if (!record || (revision !== undefined && record.revision !== revision)) {
            if (revision === undefined) throw new McpOAuthError('not_configured', 404)
            throw new McpOAuthError('authorization_changed', 409)
        }
        return record
    }

    lifetime(name) {
        if (!this.lifetimes.has(name)) this.lifetimes.set(name, new AbortController())
        return this.lifetimes.get(name).signal
    }

    invalidate(name) {
        this.lifetimes.get(name)?.abort()
        this.lifetimes.delete(name)
        this.attempts.delete(name)
    }

    configure(name, input) {
        validateName(name)
        const settings = validateSettings(input)
        const record = this.store.mutate(records => {
            if (!records.has(name) && records.size >= RECORD_LIMIT) throw new McpOAuthError('config_limit', 409)
            const value = { settings, revision: randomUUID(), tokens: null }
            records.set(name, value)
            return value
        })
        this.invalidate(name)
        return this.view(name, record)
    }

    view(name, record) {
        const { settings, tokens } = record
        const attempt = this.attempts.get(name)
        let status = tokens ? 'authorized' : 'disconnected'
        if (attempt?.revision === record.revision && attempt.expiresAt > this.now()) status = 'authorizing'
        if (tokens?.expiresAt != null && tokens.expiresAt <= this.now() && !tokens.refreshToken) {
            status = 'reauthorization_required'
        }
        return {
            name,
            url: settings.url,
            issuer: settings.issuer,
            authorizationEndpoint: settings.authorizationEndpoint,
            tokenEndpoint: settings.tokenEndpoint,
            clientId: settings.clientId,
            hasClientSecret: Boolean(settings.clientSecret),
            scope: settings.scope,
            status,
            expiresAt: tokens?.expiresAt ?? null
        }
    }

    list() {
        return Array.from(this.store.read(), ([name, record]) => this.view(name, record))
    }

    status(name) {
        return this.view(name, this.getRecord(name))
    }

    disconnect(name) {
        return this.view(name, this.changeAuthorization(name))
    }

    remove(name) {
        validateName(name)
        this.store.mutate(records => {
            if (!records.delete(name)) throw new McpOAuthError('not_configured', 404)
        })
        this.invalidate(name)
    }

    changeAuthorization(name) {
        validateName(name)
        const record = this.store.mutate(records => {
            const current = records.get(name)
            if (!current) throw new McpOAuthError('not_configured', 404)
            const replacement = { ...current, revision: randomUUID(), tokens: null }
            records.set(name, replacement)
            return replacement
        })
        this.invalidate(name)
        return record
    }

    async start(name, mountPath) {
        const redirectUri = this.redirectUri(mountPath)
        const record = this.changeAuthorization(name)
        const state = randomBytes(32).toString('base64url')
        const expiresAt = this.now() + STATE_TTL
        const { authorizationUrl, codeVerifier } = await startAuthorization(record.settings.issuer, {
            ...sdkOptions(record.settings),
            redirectUrl: redirectUri,
            scope: record.settings.scope,
            state
        })
        this.getRecord(name, record.revision)
        this.attempts.set(name, {
            stateDigest: digest(state),
            codeVerifier,
            expiresAt,
            redirectUri,
            revision: record.revision
        })
        return { authorizationUrl: authorizationUrl.href, expiresAt }
    }

    async callback(query, mountPath) {
        if (typeof query.state !== 'string' || !/^[a-zA-Z0-9_-]{43}$/.test(query.state)) {
            throw new McpOAuthError('invalid_callback', 400)
        }
        const stateDigest = digest(query.state)
        const entry = Array.from(this.attempts).find(([, attempt]) => attempt.stateDigest === stateDigest)
        if (!entry || entry[1].used) throw new McpOAuthError('invalid_callback', 400)
        const [name, attempt] = entry
        attempt.used = true
        try {
            if (attempt.expiresAt <= this.now() || this.redirectUri(mountPath) !== attempt.redirectUri) {
                throw new McpOAuthError('invalid_callback', 400)
            }
            const record = this.getRecord(name, attempt.revision)
            if (
                query.iss !== record.settings.issuer ||
                query.error !== undefined ||
                typeof query.code !== 'string' ||
                !query.code ||
                query.code.length > 4096
            ) {
                throw new McpOAuthError('invalid_callback', 400)
            }
            const value = await exchangeAuthorization(record.settings.issuer, {
                ...sdkOptions(record.settings),
                authorizationCode: query.code,
                codeVerifier: attempt.codeVerifier,
                redirectUri: attempt.redirectUri,
                fetchFn: this.tokenFetch(record.settings, this.lifetime(name))
            })
            if (this.redirectUri(mountPath) !== attempt.redirectUri) throw new Error('Callback configuration changed')
            this.saveTokens(name, record.revision, normalizeTokens(value, this.now()))
        } catch (error) {
            if (error instanceof McpOAuthError) throw error
            throw new McpOAuthError('authorization_failed', 400)
        } finally {
            if (this.attempts.get(name) === attempt) this.attempts.delete(name)
        }
    }

    tokenFetch(settings, signal) {
        const perform = this.endpointFetch(settings.tokenEndpoint, { maxBytes: 64 * 1024 })
        const timeout = AbortSignal.any([signal, AbortSignal.timeout(TOKEN_REQUEST_TIMEOUT)])
        return (url, options) => perform(url, { ...options, signal: timeout })
    }

    saveTokens(name, revision, tokens) {
        return this.store.mutate(records => {
            const record = records.get(name)
            if (record?.revision !== revision) throw new McpOAuthError('authorization_changed', 409)
            records.set(name, { ...record, tokens })
            return tokens
        })
    }

    async refresh(name, record, signal) {
        try {
            const value = await refreshAuthorization(record.settings.issuer, {
                ...sdkOptions(record.settings),
                refreshToken: record.tokens.refreshToken,
                fetchFn: this.tokenFetch(record.settings, signal)
            })
            return this.saveTokens(name, record.revision, normalizeTokens(value, this.now()))
        } catch (error) {
            if (error?.errorCode === 'invalid_grant') this.saveTokens(name, record.revision, null)
            throw new McpOAuthError('refresh_failed', 502)
        }
    }

    async accessToken(name, revision, signal, rejectedToken) {
        signal.throwIfAborted()
        const record = this.getRecord(name, revision)
        const tokens = record.tokens
        if (!tokens) throw new McpOAuthError('not_authorized', 409)
        const expired = tokens.expiresAt !== null && tokens.expiresAt <= this.now()
        if (!expired && tokens.accessToken !== rejectedToken) return tokens.accessToken
        if (!tokens.refreshToken) throw new McpOAuthError('not_authorized', 409)
        let task = this.refreshes.get(revision)
        if (!task) {
            task = this.refresh(name, record, signal).finally(() => this.refreshes.delete(revision))
            this.refreshes.set(revision, task)
        }
        return (await task).accessToken
    }

    /** Only permit read-only RPCs on the standalone administrator test transport. */
    createProvider(name) {
        const { settings, revision, tokens } = this.getRecord(name)
        if (!tokens) throw new McpOAuthError('not_authorized', 409)
        const signal = this.lifetime(name)
        const perform = this.endpointFetch(settings.url)
        const fetch = async (url, options) => {
            if (
                url !== settings.url ||
                (options.method !== 'DELETE' &&
                    (options.method !== 'POST' || !TEST_RPC_METHODS.has(JSON.parse(options.body).method)))
            ) {
                throw new Error('Unsupported MCP OAuth test request')
            }
            const requestSignal = options.signal ? AbortSignal.any([signal, options.signal]) : signal
            const send = async token => {
                requestSignal.throwIfAborted()
                const headers = new Headers(options.headers)
                headers.set('Authorization', `Bearer ${token}`)
                return perform(url, { ...options, headers: Object.fromEntries(headers), signal: requestSignal })
            }
            requestSignal.throwIfAborted()
            const token = await this.accessToken(name, revision, signal)
            const response = await send(token)
            if (response.status !== 401 || options.method === 'DELETE') return response
            response.body?.destroy?.()
            await response.body?.cancel?.().catch(() => {})
            return send(await this.accessToken(name, revision, signal, token))
        }
        return { url: settings.url, fetch }
    }
}
