import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { test } from 'node:test'
import express from 'express'
import { McpOAuthService } from '../src/mcp/McpOAuthService.js'
import { McpOAuthStore } from '../src/mcp/McpOAuthStore.js'
import { createOAuthEndpointFetch, createPublicOAuthLookup, parseOAuthUrl } from '../src/mcp/McpOAuthNetwork.js'
import { createMcpOAuthRoutes } from '../src/services/routes/mcpOAuthRoutes.js'

const mcp = 'https://mcp.example.com/resource'
const issuer = 'https://accounts.example.com'
const tokenEndpoint = `${issuer}/token`
const settings = {
    url: mcp,
    issuer,
    authorizationEndpoint: `${issuer}/authorize`,
    tokenEndpoint,
    clientId: 'fixture-client'
}
const prefix = '/chatai/api/mcp/oauth'
const clientSecret = 'fixture-client-secret'
const accessToken = 'fixture-access-token'
const refreshToken = 'fixture-refresh-token'
const rotatedAccessToken = 'fixture-rotated-access-token'

function makeStore(t) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chatai-oauth-fixture-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    return new McpOAuthStore(path.join(dir, 'private', 'credentials.json'))
}

function queryFor(authorizationUrl, fields = {}) {
    return { state: new URL(authorizationUrl).searchParams.get('state'), iss: issuer, code: 'fixture-code', ...fields }
}

function deferred() {
    let resolve
    const promise = new Promise(done => {
        resolve = done
    })
    return { promise, resolve }
}

test('administrator HTTP workflow exchanges PKCE code, persists and refreshes, and tests only the private MCP connection', async t => {
    const store = makeStore(t)
    let now = 1_800_000_000_000
    let challenge
    let grantCount = 0
    const rpcMethods = []
    const service = new McpOAuthService({
        store,
        now: () => now,
        getPublicUrl: () => 'https://panel.example.com/reverse-proxy',
        endpointFetch: destination => async (url, init) => {
            assert.equal(String(url), destination)
            assert.equal(init.signal.aborted, false)
            if (destination === tokenEndpoint) {
                const body = new URLSearchParams(init.body)
                assert.equal(body.get('resource'), mcp)
                assert.equal(
                    new Headers(init.headers).get('authorization'),
                    `Basic ${Buffer.from(`${settings.clientId}:${clientSecret}`).toString('base64')}`
                )
                grantCount++
                if (body.get('grant_type') === 'authorization_code') {
                    assert.equal(body.get('code'), 'fixture-code')
                    assert.equal(body.get('redirect_uri'), `https://panel.example.com/reverse-proxy${prefix}/callback`)
                    assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'), challenge)
                    return Response.json({
                        access_token: accessToken,
                        token_type: 'Bearer',
                        refresh_token: refreshToken,
                        expires_in: 3600
                    })
                }
                assert.equal(body.get('grant_type'), 'refresh_token')
                assert.equal(body.get('refresh_token'), refreshToken)
                return Response.json({ access_token: rotatedAccessToken, token_type: 'Bearer', expires_in: 3600 })
            }
            assert.equal(destination, mcp)
            const headers = new Headers(init.headers)
            assert.equal(headers.get('authorization'), `Bearer ${rotatedAccessToken}`)
            if (init.method === 'DELETE') {
                assert.equal(headers.get('mcp-session-id'), 'fixture-session')
                rpcMethods.push('DELETE')
                return new Response(null, { status: 204 })
            }
            const body = JSON.parse(init.body)
            rpcMethods.push(body.method)
            if (body.method === 'server/discover') return Response.json({ error: { code: -32601 } }, { status: 404 })
            if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
            const result =
                body.method === 'initialize'
                    ? {
                          protocolVersion: body.params.protocolVersion,
                          capabilities: { tools: {} },
                          serverInfo: { name: 'fixture', version: '1' }
                      }
                    : { tools: [{ name: accessToken }] }
            return Response.json(
                { jsonrpc: '2.0', id: body.id, result },
                {
                    headers: { 'Mcp-Session-Id': 'fixture-session' }
                }
            )
        }
    })
    const app = express()
    app.use(
        prefix,
        createMcpOAuthRoutes({
            service,
            mountPath: '/chatai',
            auth: (req, res, next) => (req.cookies.auth_token === 'admin-fixture' ? next() : res.sendStatus(401))
        })
    )
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
        server.close()
        server.closeAllConnections()
    })
    const base = `http://127.0.0.1:${server.address().port}${prefix}`
    const admin = async (subpath, method = 'GET', body) => {
        const headers = { cookie: 'auth_token=admin-fixture' }
        if (body !== undefined) headers['content-type'] = 'application/json'
        const res = await fetch(`${base}${subpath}`, { method, headers, body: JSON.stringify(body) })
        assert.equal(res.headers.get('cache-control'), 'no-store')
        const text = await res.text()
        for (const secret of [clientSecret, accessToken, refreshToken, rotatedAccessToken, 'fixture-code']) {
            assert.ok(!text.includes(secret))
        }
        return { status: res.status, ...JSON.parse(text) }
    }

    assert.equal((await fetch(`${base}/servers`)).status, 401)
    assert.equal((await fetch(`${base}/servers/demo/start`, { method: 'POST' })).status, 401)
    assert.equal(
        (await admin('/redirect-uri')).data.redirectUri,
        `https://panel.example.com/reverse-proxy${prefix}/callback`
    )
    assert.equal((await admin('/servers/demo', 'PUT', { ...settings, clientSecret })).data.hasClientSecret, true)
    assert.equal((await admin('/servers/demo/test', 'POST', {})).status, 409)
    const started = (await admin('/servers/demo/start', 'POST', {})).data
    const authorizationUrl = new URL(started.authorizationUrl)
    assert.equal(authorizationUrl.searchParams.get('resource'), mcp)
    assert.equal(authorizationUrl.searchParams.get('code_challenge_method'), 'S256')
    assert.equal(started.expiresAt, now + 300000)
    challenge = authorizationUrl.searchParams.get('code_challenge')
    assert.equal((await admin('/servers/demo')).data.status, 'authorizing')
    const callback = `${base}/callback?${new URLSearchParams(queryFor(started.authorizationUrl))}`
    assert.equal((await fetch(callback, { method: 'HEAD' })).status, 405)
    const result = await fetch(callback)
    assert.equal(result.status, 200)
    assert.equal(result.headers.get('referrer-policy'), 'no-referrer')
    assert.equal(result.headers.get('cache-control'), 'no-store')
    assert.ok(!(await result.text()).includes('fixture-code'))
    assert.equal((await fetch(callback)).status, 400)

    assert.equal(new McpOAuthStore(store.file).read().get('demo').tokens.accessToken, accessToken)
    assert.equal((await admin('/servers/demo')).data.status, 'authorized')
    now += 3_600_000
    assert.deepEqual((await admin('/servers/demo/test', 'POST', {})).data, { toolCount: 1 })
    assert.deepEqual(rpcMethods, ['server/discover', 'initialize', 'notifications/initialized', 'tools/list', 'DELETE'])
    assert.equal(grantCount, 2)
    assert.equal(store.read().get('demo').tokens.refreshToken, refreshToken)
    assert.equal((await admin('/servers/demo/authorization', 'DELETE')).data.status, 'disconnected')
    assert.equal(store.read().get('demo').tokens, null)
    assert.equal((await admin('/servers/demo/test', 'POST', {})).status, 409)
    assert.equal((await admin('/servers/demo', 'DELETE')).code, 0)
    assert.deepEqual((await admin('/servers')).data, [])
})

test('state expires and is bound to issuer, public callback, latest attempt and server configuration', async t => {
    const store = makeStore(t)
    let now = 1_800_000_000_000
    let getPublicUrl = () => 'https://panel.example.com'
    let exchanges = 0
    const service = new McpOAuthService({
        store,
        now: () => now,
        getPublicUrl: () => getPublicUrl(),
        endpointFetch: () => async () => {
            exchanges++
            return Response.json({ access_token: accessToken, token_type: 'Bearer' })
        }
    })
    const mount = '/chatai'
    const start = async () => queryFor((await service.start('same-name', mount)).authorizationUrl)
    const reject = query => assert.rejects(service.callback(query, mount), { code: 'invalid_callback' })
    service.configure('same-name', settings)
    await reject({ ...(await start()), iss: 'https://different.example.com' })
    const expired = await start()
    now += 300000
    await reject(expired)
    const superseded = await start()
    const current = await start()
    await reject(superseded)
    service.disconnect('same-name')
    await reject(current)
    const reconfigured = await start()
    service.configure('same-name', { ...settings, scope: 'new-scope' })
    await reject(reconfigured)
    const differentPublicUrl = await start()
    getPublicUrl = () => 'https://new-panel.example.com'
    await reject(differentPublicUrl)
    assert.equal(exchanges, 0)
    getPublicUrl = () => 'http://panel.example.com'
    await assert.rejects(service.start('same-name', mount), { code: 'https_public_url_required' })
})

test('disconnect invalidates a token exchange already in flight', async t => {
    const store = makeStore(t)
    const sent = deferred()
    const response = deferred()
    const service = new McpOAuthService({
        store,
        getPublicUrl: () => 'https://panel.example.com',
        endpointFetch: () => async (_url, options) => {
            sent.resolve(options.signal)
            return response.promise
        }
    })
    service.configure('race', settings)
    const started = await service.start('race', '/chatai')
    const callback = service.callback(queryFor(started.authorizationUrl), '/chatai')
    const signal = await sent.promise
    service.disconnect('race')
    assert.equal(signal.aborted, true)
    response.resolve(Response.json({ access_token: accessToken, token_type: 'Bearer' }))
    await assert.rejects(callback, { code: 'authorization_changed' })
    assert.equal(store.read().get('race').tokens, null)
})

test('credential file is private and refuses unsafe replacement or mode', t => {
    const store = makeStore(t)
    store.mutate(records => records.set('fixture', { tokens: { accessToken } }))
    assert.equal(fs.statSync(store.dir).mode & 0o777, 0o700)
    assert.equal(fs.statSync(store.file).mode & 0o777, 0o600)
    assert.deepEqual(fs.readdirSync(store.dir), ['credentials.json'])
    fs.chmodSync(store.file, 0o644)
    assert.throws(() => store.read(), /storage permissions/)
    fs.chmodSync(store.file, 0o600)
    const original = `${store.file}.original`
    fs.renameSync(store.file, original)
    fs.symlinkSync(original, store.file)
    assert.throws(() => store.read())
    fs.rmSync(store.file)
    fs.renameSync(original, store.file)
    fs.chmodSync(store.dir, 0o755)
    assert.throws(() => store.read(), /storage permissions/)
})

test('fixed OAuth HTTPS fetch refuses destination changes and non-public DNS results', async () => {
    for (const url of [
        'http://mcp.example.com',
        'https://mcp.example.com/path?extra=1',
        'https://localhost',
        'https://192.168.1.2',
        'https://[::1]'
    ]) {
        assert.throws(() => parseOAuthUrl(url), /Invalid OAuth URL/)
    }
    const lookupResult = (addresses, options) =>
        new Promise((resolve, reject) => {
            createPublicOAuthLookup((_hostname, _options, callback) => callback(null, addresses))(
                'mcp.example.com',
                options,
                (error, ...result) => {
                    if (error) reject(error)
                    else resolve(result)
                }
            )
        })
    const publicAddress = { address: '93.184.216.34', family: 4 }
    assert.deepEqual(await lookupResult([publicAddress], { all: true }), [[publicAddress]])
    await assert.rejects(lookupResult([publicAddress, { address: '10.0.0.4', family: 4 }], {}), /DNS rejected/)
    let requestCount = 0
    const endpointFetch = createOAuthEndpointFetch(mcp, {
        request: async (url, options) => {
            requestCount++
            assert.equal(url, mcp)
            assert.equal(options.redirect, 'error')
            assert.equal(options.agent.options.rejectUnauthorized, true)
            assert.equal(options.headers.Authorization, 'Bearer fixture')
            return new Response(null, { status: 204 })
        }
    })
    await assert.rejects(endpointFetch('https://mcp.example.com/other'), /endpoint mismatch/)
    assert.equal((await endpointFetch(mcp, { headers: { Authorization: 'Bearer fixture' } })).status, 204)
    assert.equal(requestCount, 1)
})
