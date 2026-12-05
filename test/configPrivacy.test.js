import assert from 'node:assert/strict'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { deserialize, serialize } from 'node:v8'
import express from 'express'
import { FORBIDDEN_CONFIG_KEYS, isSafeConfigPath, isValidMemoryMaxOutputTokens } from '../config/config.js'
import { createApiEtagCacheMiddleware } from '../src/services/middleware/apiEtagCache.js'

const routeSource = readFileSync(new URL('../src/services/routes/configRoutes.js', import.meta.url), 'utf8')
    .replace(/^import[\s\S]*?from ['"][^'"]+['"];?\s*$/gm, '')
    .replace('export default router', 'globalThis.result = router')

/** 使用真实路由和合成配置，不加载或修改部署配置。 */
async function fixture(t) {
    const settings = {
        web: {
            port: 3000,
            mountPath: '/chatai',
            sharePort: true,
            publicUrl: 'https://panel.example.test',
            jwtSecret: 'fixture-signing-secret',
            permanentAuthToken: 'fixture-login-secret'
        },
        redis: { host: '127.0.0.1', port: 6379, db: 0, enabled: true, password: 'fixture-redis-secret' },
        mcp: {
            enabled: true,
            timeouts: { connect: 30000 },
            server: { enabled: true, apiKey: 'fixture-mcp-secret' },
            servers: { example: { env: { TOKEN: 'fixture-process-secret' } } }
        },
        proxy: { enabled: true, profiles: [{ password: 'fixture-proxy-secret' }], scopes: {} },
        context: { maxMessages: 20, isolation: { privateIsolation: true, groupUserIsolation: false } },
        system: { tours: { existing: { completed: true } } }
    }
    const control = { fail: false, writes: [] }
    const cloneConfigValue = value => deserialize(serialize(value))
    const config = {
        config: settings,
        get(key) {
            return key.split('.').reduce((value, part) => value?.[part], settings)
        },
        set(key, value) {
            this.setMany({ [key]: value })
        },
        setMany(updates) {
            const snapshot = cloneConfigValue(settings)
            for (const [key, value] of Object.entries(updates)) {
                const parts = key.split('.')
                let target = snapshot
                for (const part of parts.slice(0, -1)) {
                    if (!Object.hasOwn(target, part) || !target[part]) target[part] = {}
                    target = target[part]
                }
                target[parts.at(-1)] = value
            }
            if (Object.keys(updates).length) this.save(snapshot)
        },
        save(snapshot) {
            control.writes.push(cloneConfigValue(snapshot))
            if (control.fail) throw new Error('fixture persistence failed')
            for (const key of Object.keys(settings)) delete settings[key]
            Object.assign(settings, snapshot)
        }
    }
    const scope = {
        express,
        config,
        cloneConfigValue,
        FORBIDDEN_CONFIG_KEYS,
        isSafeConfigPath,
        isValidMemoryMaxOutputTokens,
        ChaiteResponse: { ok: data => ({ code: 0, data }), fail: (data, message) => ({ code: -1, data, message }) },
        chatLogger: { debug() {}, info() {} },
        groupSummaryPushService: { reload() {} }
    }
    runInNewContext(routeSource, scope, { filename: 'configRoutes.js' })
    const app = express()
    app.use(express.json())
    app.use(createApiEtagCacheMiddleware())
    app.use('/api/config', scope.result)
    const server = app.listen(0, '127.0.0.1')
    t.after(() => {
        server.closeAllConnections()
        return new Promise(resolve => server.close(resolve))
    })
    await once(server, 'listening')
    const base = `http://127.0.0.1:${server.address().port}/api/config`
    return { settings, base, control }
}

test('general configuration reads return presence only and never project stored credentials', async t => {
    const { settings, base } = await fixture(t)
    for (const path of ['', '/advanced']) {
        const response = await fetch(`${base}${path}`)
        assert.equal(response.status, 200)
        assert.equal(response.headers.get('cache-control'), 'no-store')
        const body = await response.json()
        const serialized = JSON.stringify(body)
        for (const secret of [
            settings.web.jwtSecret,
            settings.web.permanentAuthToken,
            settings.redis.password,
            settings.mcp.server.apiKey,
            settings.mcp.servers.example.env.TOKEN,
            settings.proxy.profiles[0].password
        ]) {
            assert.equal(serialized.includes(secret), false)
        }
        assert.equal(Object.hasOwn(body.data.web, 'jwtSecret'), false)
        assert.equal(Object.hasOwn(body.data.web, 'permanentAuthToken'), false)
        if (path) {
            assert.equal(body.data.redis.hasPassword, true)
            assert.equal(Object.hasOwn(body.data.redis, 'password'), false)
            assert.equal(Object.hasOwn(body.data.proxy, 'profiles'), false)
        } else {
            assert.equal(body.data.web.hasPermanentToken, true)
            assert.equal(body.data.mcp.server.enabled, true)
            assert.equal(Object.hasOwn(body.data.mcp.server, 'apiKey'), false)
        }
    }
})

test('saving ordinary settings preserves secrets; password replacement and clearing are explicit', async t => {
    const { settings, base } = await fixture(t)
    const put = async body => {
        const result = await fetch(`${base}/advanced`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        })
        assert.equal(result.status, 200)
        await result.arrayBuffer()
    }
    await put({
        web: { port: 3001, jwtSecret: 'ignored', permanentAuthToken: 'ignored' },
        redis: { host: 'localhost', hasPassword: false }
    })
    assert.equal(settings.web.port, 3001)
    assert.equal(settings.web.jwtSecret, 'fixture-signing-secret')
    assert.equal(settings.web.permanentAuthToken, 'fixture-login-secret')
    assert.equal(settings.redis.password, 'fixture-redis-secret')
    assert.equal(Object.hasOwn(settings.redis, 'hasPassword'), false)
    const invalid = await fetch(`${base}/advanced`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ web: { port: 9999 }, redis: { password: null } })
    })
    assert.equal(invalid.status, 400)
    await invalid.arrayBuffer()
    assert.equal(settings.web.port, 3001)
    assert.equal(settings.redis.password, 'fixture-redis-secret')
    await put({ redis: { password: 'new-fixture-secret' } })
    assert.equal(settings.redis.password, 'new-fixture-secret')
    await put({ redis: { db: 2 } })
    assert.equal(settings.redis.password, 'new-fixture-secret')
    await put({ redis: { password: '' } })
    assert.equal(settings.redis.password, '')
    const response = await fetch(`${base}/advanced`)
    assert.equal((await response.json()).data.redis.hasPassword, false)
})

test('a repeated configuration read cannot be answered by a stale ETag entry', async t => {
    const { settings, base } = await fixture(t)
    const first = await fetch(base)
    await first.arrayBuffer()
    settings.web.permanentAuthToken = null
    const second = await fetch(base, { headers: { 'If-None-Match': first.headers.get('etag') || 'W/"old"' } })
    assert.equal(second.status, 200)
    assert.equal(second.headers.get('cache-control'), 'no-store')
    assert.equal((await second.json()).data.web.hasPermanentToken, false)
})

test('bulk configuration validates every path before changing any live value', async t => {
    const { settings, base, control } = await fixture(t)
    const original = JSON.stringify(settings)
    const response = await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
            'web.port': 3100,
            'context.isolation': { groupUserIsolation: true },
            'constructor.prototype.bad': true
        })
    })
    assert.equal(response.status, 400)
    await response.arrayBuffer()
    assert.equal(control.writes.length, 0)
    assert.equal(JSON.stringify(settings), original)
})

test('bulk merge publishes one snapshot and never mutates references on failure', async t => {
    const { settings, base, control } = await fixture(t)
    const oldContext = settings.context
    settings.alias = settings.context.isolation
    const update = { 'web.port': 3100, context: { isolation: { groupUserIsolation: true } } }
    control.fail = true
    const send = () =>
        fetch(base, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(update) })
    const failed = await send()
    assert.equal(failed.status, 500)
    await failed.arrayBuffer()
    assert.equal(settings.web.port, 3000)
    assert.equal(oldContext.isolation.groupUserIsolation, false)
    assert.equal(settings.context, oldContext)
    control.fail = false
    const success = await send()
    assert.equal(success.status, 200)
    await success.arrayBuffer()
    assert.equal(control.writes.length, 2)
    assert.equal(settings.web.port, 3100)
    assert.equal(settings.context.maxMessages, 20)
    assert.equal(settings.context.isolation.privateIsolation, true)
    assert.equal(settings.context.isolation.groupUserIsolation, true)
    assert.equal(settings.alias, settings.context.isolation)
    assert.equal(oldContext.isolation.groupUserIsolation, false)
})

test('advanced settings reject invalid later sections and commit valid batches just once', async t => {
    const { settings, base, control } = await fixture(t)
    const send = body =>
        fetch(`${base}/advanced`, {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        })
    const invalid = await send({ web: { port: 3100 }, redis: [] })
    assert.equal(invalid.status, 400)
    await invalid.arrayBuffer()
    assert.equal(control.writes.length, 0)
    control.fail = true
    const failed = await send({ web: { port: 3100 }, redis: { db: 2 } })
    assert.equal(failed.status, 500)
    await failed.arrayBuffer()
    assert.equal(settings.web.port, 3000)
    assert.equal(settings.redis.db, 0)
    control.fail = false
    const success = await send({ web: { port: 3100 }, redis: { db: 2 } })
    assert.equal(success.status, 200)
    await success.arrayBuffer()
    assert.equal(control.writes.length, 2)
    assert.equal(settings.web.port, 3100)
    assert.equal(settings.redis.db, 2)
})

test('setup, links and initialization save one batch; failed tour edits preserve old objects', async t => {
    const { settings, base, control } = await fixture(t)
    const send = (path, body, method = 'POST') =>
        fetch(`${base}${path}`, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    for (const [path, body, method] of [
        ['/quick-setup', { channel: { name: 'fixture' }, model: 'fixture-model', triggerPrefixes: ['#test'] }, 'POST'],
        ['/links', { loginLinks: [], publicUrl: 'https://updated.example.test' }, 'PUT'],
        ['/init-complete', {}, 'POST']
    ]) {
        const before = control.writes.length
        const response = await send(path, body, method)
        assert.equal(response.status, 200)
        await response.arrayBuffer()
        assert.equal(control.writes.length, before + 1)
    }
    const tours = settings.system.tours
    control.fail = true
    for (const path of ['/tour-complete/new', '/tour-skip/new', '/tour-reset/existing']) {
        const response = await send(path, {})
        assert.equal(response.status, 500)
        await response.arrayBuffer()
        assert.equal(settings.system.tours, tours)
        assert.deepEqual(settings.system.tours, { existing: { completed: true } })
    }
})
