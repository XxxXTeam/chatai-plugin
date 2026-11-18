import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import express from 'express'
import {
    ChannelDisplayHealthStore,
    isRealDelegateSuccessSource,
    isValidHealthRunId
} from '../src/services/health/ChannelDisplayHealthStore.js'

const sourceRoot = path.resolve('src/services/routes')
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }

function createHealthStore() {
    const calls = { reads: [], runs: [], results: [], successes: [], invalidations: [], deletions: [], prunes: [] }
    return {
        calls,
        isValidRunId: isValidHealthRunId,
        async getDisplayHealth(channel) {
            calls.reads.push(channel.id)
            return { test: null, lastSuccessAt: null }
        },
        async reconcileChannels(channels) {
            calls.prunes.push(channels)
        },
        async beginHealthRun(channel, healthRunId) {
            const run = { channelId: channel.id, healthRunId: healthRunId || '1-m0-run', models: [] }
            calls.runs.push(run)
            return {
                accepted: true,
                healthRunId: run.healthRunId,
                beginModel(model) {
                    run.models.push(model)
                    return { model, runId: run.healthRunId, signature: 'test-signature', sequence: run.models.length }
                },
                recordResult(ticket, result) {
                    calls.results.push({ channelId: channel.id, healthRunId: run.healthRunId, ...ticket, ...result })
                    return true
                }
            }
        },
        recordRealDelegateSuccess(channelId, at) {
            calls.successes.push({ channelId, at })
        },
        invalidate(channelId) {
            calls.invalidations.push(channelId)
        },
        deleteChannel(channelId) {
            calls.deletions.push(channelId)
        }
    }
}

function makeChannel() {
    return {
        id: 'chan-a',
        name: 'Channel A',
        adapterType: 'openai',
        enabled: true,
        models: ['m1', 'm2'],
        apiKey: 'not-a-real-key',
        apiKeys: [],
        baseUrl: 'https://example.invalid/v1',
        overrides: { modelMapping: {} },
        advanced: {}
    }
}

function loadRoute(
    fileName,
    { channelManager, delegateRequest, healthStore, statsService, withDynamicDelegate = false }
) {
    const filePath = path.join(sourceRoot, fileName)
    let source = fs
        .readFileSync(filePath, 'utf8')
        .replace(/^import .*$/gm, '')
        .replace(/^export (?=(?:async )?(?:class|function|const|let|var))/gm, '')
        .replace(/^export default router\s*$/gm, 'globalThis.router = router')

    if (withDynamicDelegate)
        source = source.replaceAll(
            "await import('../llm/LlmDelegator.js')",
            '{ delegateRequest: globalThis.delegateRequest }'
        )
    source += '\nglobalThis.router = router;'

    const apiResponse = {
        ok: data => ({ code: 0, data, message: 'ok' }),
        fail: (data, message, code = -1) => ({ code, data, message })
    }
    const context = vm.createContext({
        console,
        Date,
        Math,
        Map,
        Set,
        Promise,
        URL,
        setTimeout,
        express,
        path,
        channelManager,
        delegateRequest,
        channelDisplayHealthStore: healthStore,
        statsService,
        chatLogger: quietLogger,
        config: { dataDir: '/offline/plugin-data', get: () => ({}) },
        resolveThinkingOptions: () => ({}),
        resolveTemperature: () => ({ temperature: 0.5 }),
        normalizeBaseUrl: value => value,
        ApiResponse: apiResponse,
        createChannelDisplayOrderRoutes: () => express.Router()
    })
    vm.runInContext(source, context, { filename: filePath })
    return context.router
}

async function serve(t, router, basePath) {
    const app = express()
    app.use(express.json())
    app.use(basePath, router)
    const server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => new Promise((resolve, reject) => server.close(error => (error ? reject(error) : resolve()))))
    return async (urlPath, body) => {
        const response = await fetch(`http://127.0.0.1:${server.address().port}${basePath}${urlPath}`, {
            method: body === undefined ? 'GET' : 'POST',
            headers: body === undefined ? {} : { 'content-type': 'application/json' },
            ...(body === undefined ? {} : { body: JSON.stringify(body) })
        })
        const text = await response.text()
        const isJson = response.headers.get('content-type')?.includes('application/json')
        return {
            status: response.status,
            headers: response.headers,
            body: text ? (isJson ? JSON.parse(text) : text) : null
        }
    }
}

function channelRouteFixture(
    t,
    {
        channels = [makeChannel()],
        delegate = async ({ initialModel, initialChannel }) => ({
            response: { contents: [{ type: 'text', text: `ok:${initialModel}` }] },
            usedChannel: initialChannel
        })
    } = {}
) {
    const healthStore = createHealthStore()
    const statsCalls = []
    const manager = {
        async init() {
            return undefined
        },
        getAll: () => channels,
        getAllWithStats: () => channels,
        get: id => channels.find(channel => channel.id === id) || null,
        getStats: () => ({}),
        getChannelKey: () => ({ key: 'not-a-real-key', keyIndex: -1 }),
        getActualModel: (_id, model) => ({ actualModel: model, mapped: false }),
        async update(id, updates) {
            const channel = channels.find(item => item.id === id)
            if (channel) Object.assign(channel, updates)
            return channel || null
        },
        async delete(id) {
            const index = channels.findIndex(item => item.id === id)
            if (index < 0) return false
            channels.splice(index, 1)
            return true
        },
        async saveToConfig() {
            return undefined
        }
    }
    const statsService = {
        async recordApiCall(record) {
            statsCalls.push(record)
        }
    }
    const router = loadRoute('channelRoutes.js', {
        channelManager: manager,
        delegateRequest: delegate,
        healthStore,
        statsService
    })
    return { router, healthStore, manager, channels, statsCalls }
}

function panelRouteFixture({ beforeHealthRun = async () => undefined } = {}) {
    const healthStore = createHealthStore()
    const beginHealthRun = healthStore.beginHealthRun.bind(healthStore)
    healthStore.beginHealthRun = async (...args) => {
        await beforeHealthRun()
        return beginHealthRun(...args)
    }
    const statsCalls = []
    const channel = makeChannel()
    const manager = {
        async init() {
            return undefined
        },
        get: id => (id === channel.id ? channel : null),
        getChannelKey: () => ({ key: 'not-a-real-key', keyIndex: -1 })
    }
    const delegate = async ({ initialModel, initialChannel }) => ({
        response: { contents: [{ type: 'text', text: `ok:${initialModel}` }] },
        usedChannel: initialChannel
    })
    const router = loadRoute('testPanelRoutes.js', {
        channelManager: manager,
        delegateRequest: delegate,
        healthStore,
        statsService: {
            async recordApiCall(record) {
                statsCalls.push(record)
            }
        },
        withDynamicDelegate: true
    })
    return { router, healthStore, statsCalls }
}

test('GET /api/channels/list adds displayHealth without changing channel state', async t => {
    const fixture = channelRouteFixture(t)
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/list')

    assert.equal(response.status, 200)
    assert.deepEqual(response.body.data[0].displayHealth, { test: null, lastSuccessAt: null })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(fixture.healthStore.calls.reads.length, 1)
    assert.equal(fixture.channels[0].displayHealth, undefined)
})

test('single-model and non-stream batch results are recorded by channel, model and supplied run', async t => {
    const fixture = channelRouteFixture(t)
    const request = await serve(t, fixture.router, '/api/channels')
    const single = await request('/test-model', { channelId: 'chan-a', model: 'm1', healthRunId: 'h-mj-ffff0000-1' })
    const batch = await request('/batch-test', {
        channelId: 'chan-a',
        models: ['m1', 'm2'],
        healthRunId: 'h-mj-ffff0000-2',
        concurrency: 2
    })

    assert.equal(single.status, 200)
    assert.equal(batch.status, 200)
    assert.deepEqual(
        fixture.healthStore.calls.results.map(({ channelId, healthRunId, model, success }) => ({
            channelId,
            healthRunId,
            model,
            success
        })),
        [
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-1', model: 'm1', success: true },
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-2', model: 'm1', success: true },
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-2', model: 'm2', success: true }
        ]
    )
    assert.equal(fixture.statsCalls.filter(call => call.source === 'channel-batch-test').length, 0)
})

test('invalid healthRunId is rejected before dispatch', async t => {
    const fixture = channelRouteFixture(t)
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/test-model', { channelId: 'chan-a', model: 'm1', healthRunId: '../bad' })

    assert.equal(response.status, 400)
    assert.equal(fixture.healthStore.calls.runs.length, 0)
})

test('a future display report ID does not block the actual channel test request', async t => {
    let dispatched = 0
    const fixture = channelRouteFixture(t, {
        delegate: async ({ initialModel, initialChannel }) => {
            dispatched++
            return {
                response: { contents: [{ type: 'text', text: `ok:${initialModel}` }] },
                usedChannel: initialChannel
            }
        }
    })
    fixture.healthStore.beginHealthRun = async (_channel, healthRunId) => ({
        accepted: false,
        healthRunId,
        beginModel: () => null,
        recordResult: () => false
    })
    const request = await serve(t, fixture.router, '/api/channels')
    const futureHealthRunId = `h-${(Date.now() + 24 * 60 * 60 * 1000).toString(36)}-ffff0000-1`
    assert.equal(isValidHealthRunId(futureHealthRunId), true)
    const response = await request('/test-model', {
        channelId: 'chan-a',
        model: 'm1',
        healthRunId: futureHealthRunId
    })

    assert.equal(response.status, 200)
    assert.equal(dispatched, 1)
})

test('an unconfigured model still dispatches when no health ticket is issued', async t => {
    let dispatched = 0
    const fixture = channelRouteFixture(t, {
        delegate: async ({ initialModel, initialChannel }) => {
            dispatched++
            return {
                response: { contents: [{ type: 'text', text: `ok:${initialModel}` }] },
                usedChannel: initialChannel
            }
        }
    })
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io: { read: async () => null, write: async () => undefined },
        now: Date.now,
        scheduleFlush: () => null
    })
    fixture.healthStore.beginHealthRun = store.beginHealthRun.bind(store)
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/test-model', {
        channelId: 'chan-a',
        model: 'not-configured',
        healthRunId: `h-${Date.now().toString(36)}-ffff0000-1`
    })

    assert.equal(response.status, 200)
    assert.equal(dispatched, 1)
    assert.deepEqual(await store.getDisplayHealth(fixture.channels[0]), { test: null, lastSuccessAt: null })
})

test('channel primary locked test records test outcome but preserves existing status/stat side effects', async t => {
    const channel = makeChannel()
    const fixture = channelRouteFixture(t, { channels: [channel] })
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/test', { id: 'chan-a', healthRunId: 'h-mj-ffff0000-3', models: ['m1'] })

    assert.equal(response.status, 200)
    assert.deepEqual(
        fixture.healthStore.calls.results.map(({ model, success, healthRunId }) => ({ model, success, healthRunId })),
        [{ model: 'm1', success: true, healthRunId: 'h-mj-ffff0000-3' }]
    )
    assert.equal(channel.status, 'active')
    assert.equal(channel.testedAt > 0, true)
    assert.equal(fixture.statsCalls.filter(call => call.source === 'test').length, 1)
})

test('SSE batch records each completed model under the supplied run without real-success evidence', async t => {
    const fixture = panelRouteFixture()
    const request = await serve(t, fixture.router, '/api/test-panel')
    const response = await request('/batch-test', {
        channelId: 'chan-a',
        models: ['m1', 'm2'],
        healthRunId: 'h-mj-ffff0000-4',
        clearPrevious: false,
        concurrency: 2
    })

    assert.equal(response.status, 200)
    assert.match(response.body, /event: start/)
    assert.match(response.body, /"healthRunId":"h-mj-ffff0000-4"/)
    assert.match(response.body, /event: complete/)
    assert.deepEqual(
        fixture.healthStore.calls.results.map(({ channelId, healthRunId, model, success }) => ({
            channelId,
            healthRunId,
            model,
            success
        })),
        [
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-4', model: 'm1', success: true },
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-4', model: 'm2', success: true }
        ]
    )
    assert.deepEqual(fixture.healthStore.calls.successes, [])
})

test('real delegate source gate excludes locked test sources', () => {
    assert.equal(isRealDelegateSuccessSource({ source: 'chat', lockChannel: false, testMode: false }), true)
    assert.equal(isRealDelegateSuccessSource({ source: 'batch-test', lockChannel: true, testMode: false }), false)
})

test('batch JSON route preserves repeated model executions and the response total', async t => {
    const fixture = channelRouteFixture(t)
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/batch-test', {
        channelId: 'chan-a',
        models: ['m1', 'm1', 'm2'],
        healthRunId: 'h-mj-ffff0000-5',
        concurrency: 3
    })
    assert.equal(response.status, 200)
    assert.equal(response.body.data.total, 3)
    assert.deepEqual(
        response.body.data.results.map(result => result.model),
        ['m1', 'm1', 'm2']
    )
})

test('SSE batch preserves repeated model executions and the reported total', async t => {
    const fixture = panelRouteFixture()
    const request = await serve(t, fixture.router, '/api/test-panel')
    const response = await request('/batch-test', { channelId: 'chan-a', models: ['m1', 'm1', 'm2'] })
    const complete = response.body.match(/event: complete\ndata: ([^\n]+)/)
    assert.ok(complete)
    const result = JSON.parse(complete[1])
    assert.equal(result.total, 3)
    assert.deepEqual(
        result.results.map(item => item.model),
        ['m1', 'm1', 'm2']
    )
})

for (const url of ['/batch-test', '/quick-test']) {
    test(`SSE ${url} dispatches no models after disconnect during health store loading`, async () => {
        const res = Object.assign(new EventEmitter(), {
            destroyed: false,
            writableEnded: false,
            setHeader: () => undefined,
            write: () => undefined,
            end() {
                this.writableEnded = true
            }
        })
        const fixture = panelRouteFixture({
            beforeHealthRun: async () => {
                res.destroyed = true
                res.emit('close')
            }
        })
        const handler = fixture.router.stack.find(layer => layer.route?.path === url).route.stack[0].handle
        await handler({ body: { channelId: 'chan-a', model: 'm1', models: ['m1'] } }, res)
        assert.equal(fixture.healthStore.calls.runs[0].models.length, 0)
        assert.equal(fixture.statsCalls.length, 0)
    })
}
