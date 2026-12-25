import assert from 'node:assert/strict'
import { EventEmitter, once } from 'node:events'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import express from 'express'
import {
    ChannelDisplayHealthStore,
    getChannelConfigSignature,
    isRealDelegateSuccessSource,
    isValidHealthRunId
} from '../src/services/health/ChannelDisplayHealthStore.js'
import * as retryPolicy from '../src/services/llm/BackoffPolicy.js'
import { sanitizeToolResultForLog } from '../src/core/utils/toolResult.js'
import { EMPTY_USAGE_REPLY, formatUsageProviderError, usageFailureLabel } from '../src/services/stats/UsageFailure.js'
import { USAGE_REQUEST_SNAPSHOT } from '../src/core/adapters/providerAttempt.js'
import { createModelTestUsage } from '../src/services/routes/modelTestUsage.js'

const sourceRoot = path.resolve('src/services/routes')
const quietLogger = { info() {}, warn() {}, error() {}, debug() {} }
const upstreamError = '503 upstream unavailable\nrequest-id: offline-123'
const apiUsage = { prompt_tokens: 12, completion_tokens: 4, prompt_tokens_details: { cached_tokens: 3 } }
const fixtureCredentials = ['offline-placeholder-one', 'offline-placeholder-two']

function modelTestResponse(model) {
    if (model === 'm2') throw new Error(upstreamError)
    return { model: 'reported-m1', usage: apiUsage, contents: [{ type: 'text', text: 'ok:m1' }] }
}

const modelTestClient = async () => ({ sendMessage: (_message, { model }) => modelTestResponse(model) })
const echoClient = async () => ({
    sendMessage: (_message, { model }) => ({ contents: [{ type: 'text', text: `ok:${model}` }] })
})

function assertUsageRecords(records, expected) {
    assert.deepEqual(
        records.map(({ source, model, success }) => [source, model, success]),
        expected
    )
    for (const record of records) {
        assert.equal(record.channelId, 'chan-a')
        assert.equal(record.channelName, 'Channel A')
        assert.ok(Number.isFinite(record.duration) && record.duration >= 0)
        for (const field of ['request', 'messages', 'apiKey', 'key', 'headers']) {
            assert.equal(record[field], undefined, `Unexpected usage field: ${field}`)
        }
        if (record.success) {
            assert.equal(record.reportedModel, 'reported-m1')
            assert.deepEqual(record.apiUsage, apiUsage)
            assert.equal(record.response, undefined)
        } else {
            assert.equal(record.error, upstreamError)
            assert.deepEqual(record.response, { error: upstreamError })
        }
    }
}

function sseData(body, event) {
    return Array.from(body.matchAll(new RegExp(`event: ${event}\\ndata: (.+)`, 'g')), ([, data]) => JSON.parse(data))
}

function mockSseResponse() {
    const writes = []
    return Object.assign(new EventEmitter(), {
        destroyed: false,
        writableEnded: false,
        setHeader: () => undefined,
        write: value => writes.push(value),
        writes,
        status() {
            return this
        },
        json(value) {
            writes.push(value)
        },
        end() {
            this.writableEnded = true
        }
    })
}

function closeResponse(res) {
    res.destroyed = true
    res.emit('close')
}

function postHandler(router, url) {
    return router.stack.find(layer => layer.route?.path === url).route.stack[0].handle
}

// Run the actual delegation and statistics modules without importing their live singletons.
function offlineModule(file, name, bindings) {
    const url = new URL(`../src/services/${file}`, import.meta.url)
    const code = fs
        .readFileSync(url, 'utf8')
        .replace(/^import .*$/gm, '')
        .replace(/^export default[^\n]*$/gm, '')
        .replace(/^export /gm, '')
        .replaceAll('import.meta.url', JSON.stringify(url.href))
    return vm.runInNewContext(`${code}\n;${name}`, { chatLogger: quietLogger, ...bindings }, { filename: url.pathname })
}

function offlineModelDelegate(manager, createClient, { maxRetries = 1, emptyRetries = 0 } = {}) {
    const managerEvents = []
    Object.assign(manager, {
        channels: new Map(),
        getCurrentBaseUrl: () => undefined,
        getAvailableChannels: () => [],
        startRequest: () => managerEvents.push('start'),
        endRequest: () => managerEvents.push('end'),
        resetChannelError() {},
        reportSuccess() {},
        reportError: () => managerEvents.push('error')
    })
    const delegateRequest = offlineModule('llm/LlmDelegator.js', 'delegateRequest', {
        formatUsageProviderError,
        USAGE_REQUEST_SNAPSHOT,
        EMPTY_USAGE_REPLY,
        channelManager: manager,
        LlmService: { createClient },
        config: { get: () => ({ enabled: false, maxRetries, emptyRetries }) },
        PromptCacheService: { getPromptCacheKey: () => undefined },
        getChannelConfigSignature,
        isRealDelegateSuccessSource,
        channelDisplayHealthStore: { recordRealDelegateSuccess: () => assert.fail('unexpected real delegate success') },
        ...retryPolicy
    })
    return { delegate: options => delegateRequest({ ...options, testMode: true }), managerEvents }
}

function offlineUsageHistory() {
    const rows = []
    const usageStats = offlineModule('stats/UsageStats.js', 'usageStats', {
        usageFailureLabel,
        redisClient: {
            isConnected: true,
            async lpush(_key, json) {
                return rows.unshift(json)
            },
            ltrim: async () => undefined,
            async llen() {
                return rows.length
            },
            async lrange(_key, start, stop) {
                return rows.slice(start, stop + 1)
            }
        },
        sanitizeToolResultForLog
    })
    usageStats.filterIndexWarmEnabled = false
    const statsService = offlineModule('stats/StatsService.js', 'statsService', {
        path,
        fileURLToPath,
        fs: { existsSync: () => false },
        telemetryService: { recordUsage() {} },
        usageStats
    })
    statsService.markDirty = () => undefined
    return { statsService, usageStats, rows }
}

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
    { channelManager, delegateRequest, healthStore, statsService, usageStats, withDynamicDelegate = false }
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
        usageStats,
        createModelTestUsage,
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
    { channels = [makeChannel()], recordUsage = () => undefined, history, createClient = echoClient, ...retry } = {}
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
            await history?.statsService.recordApiCall(record)
            await recordUsage(record)
        }
    }
    const { delegate, managerEvents } = offlineModelDelegate(manager, createClient, retry)
    const router = loadRoute('channelRoutes.js', {
        channelManager: manager,
        delegateRequest: delegate,
        healthStore,
        statsService,
        usageStats: history?.usageStats ?? offlineUsageHistory().usageStats
    })
    return { router, healthStore, manager, channels, statsCalls, managerEvents }
}

function panelRouteFixture({
    beforeHealthRun = async () => undefined,
    channel = makeChannel(),
    getChannelKey = () => ({ key: 'not-a-real-key', keyIndex: -1 }),
    createClient = echoClient,
    recordUsage = () => undefined
} = {}) {
    const healthStore = createHealthStore()
    const beginHealthRun = healthStore.beginHealthRun.bind(healthStore)
    healthStore.beginHealthRun = async (...args) => {
        await beforeHealthRun()
        return beginHealthRun(...args)
    }
    const statsCalls = []
    const manager = {
        async init() {
            return undefined
        },
        get: id => (id === channel.id ? channel : null),
        getActualModel: (_id, model) => ({ actualModel: model }),
        getChannelKey
    }

    const { delegate } = offlineModelDelegate(manager, createClient)
    const router = loadRoute('testPanelRoutes.js', {
        channelManager: manager,
        delegateRequest: delegate,
        healthStore,
        statsService: {
            async recordApiCall(record) {
                statsCalls.push(record)
                await recordUsage(record)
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
    assert.deepEqual(response.body.data[0].displayHealth, { test: null, lastSuccessAt: null, lastCall: null })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(fixture.healthStore.calls.reads.length, 1)
    assert.equal(fixture.channels[0].displayHealth, undefined)
})

test('channel list projects only the final usage row by ID and never falls back to delegate evidence', async t => {
    const history = offlineUsageHistory()
    const channels = ['chan-a', 'chan-b', 'chan-c'].map(id => ({ ...makeChannel(), id }))
    const fixture = channelRouteFixture(t, { history, channels })
    const report = { success: true, at: 10 }
    fixture.healthStore.getDisplayHealth = async () => ({ test: report, lastSuccessAt: 11, lastCall: { at: 12 } })
    const request = await serve(t, fixture.router, '/api/channels')
    await history.usageStats.record({ channelId: 'chan-b', source: 'chat' })
    await history.usageStats.record({
        channelId: 'chan-b',
        source: 'bym',
        success: false,
        previousChannelId: 'chan-a',
        switchChain: ['chan-a', 'chan-b'],
        request: { text: 'private' },
        response: { text: 'private' }
    })
    const { id, timestamp } = JSON.parse(history.rows[0])
    await history.usageStats.record({ channelId: 'chan-b', source: 'test' })
    const response = await request('/list?withStats=1')
    const empty = { test: report, lastSuccessAt: null, lastCall: null }
    assert.deepEqual(response.body.data.map(channel => channel.displayHealth), [
        empty,
        { ...empty, lastCall: { id, at: timestamp, source: 'bym', success: false } },
        empty
    ])
    history.usageStats.getLatestChannelCalls = () => {
        throw new Error('offline')
    }
    const degraded = await request('/list')
    assert.equal(degraded.status, 200)
    assert.deepEqual(degraded.body.data.map(channel => channel.displayHealth), [empty, empty, empty])
})

test('single-model and non-stream batch results are recorded by channel, model and supplied run', async t => {
    const channel = makeChannel()
    channel.apiKeys = ['first configured label', 'final client label'].map((name, index) => ({
        name,
        key: fixtureCredentials[index]
    }))
    const fixture = channelRouteFixture(t, { channels: [channel], createClient: modelTestClient })
    let routeKeyLookups = 0
    fixture.manager.getChannelKey = (_channel, { recordUsage = true } = {}) => {
        if (!recordUsage) routeKeyLookups++
        const keyIndex = recordUsage ? 1 : 0
        return { keyIndex, key: fixtureCredentials[keyIndex], keyName: channel.apiKeys[keyIndex].name }
    }
    const request = await serve(t, fixture.router, '/api/channels')
    const single = await request('/test-model', { channelId: 'chan-a', model: 'm1', healthRunId: 'h-mj-ffff0000-1' })
    const failedSingle = await request('/test-model', { channelId: 'chan-a', model: 'm2' })
    const batch = await request('/batch-test', {
        channelId: 'chan-a',
        models: ['m1', 'm2'],
        healthRunId: 'h-mj-ffff0000-2',
        concurrency: 2
    })

    assert.equal(single.status, 200)
    assert.equal(failedSingle.status, 200)
    assert.notEqual(failedSingle.body.code, 0)
    assert.equal(failedSingle.body.data.error, upstreamError)
    assert.equal(batch.status, 200)
    assert.equal(batch.body.data.results[1].error, upstreamError)
    assert.equal(routeKeyLookups, 4)
    assert.equal(single.body.data.keyInfo.name, 'first configured label', 'route key display remains unchanged')
    assert.deepEqual(
        fixture.healthStore.calls.results.map(({ channelId, healthRunId, model, success }) => ({
            channelId,
            healthRunId,
            model,
            success
        })),
        [
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-1', model: 'm1', success: true },
            { channelId: 'chan-a', healthRunId: '1-m0-run', model: 'm2', success: false },
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-2', model: 'm1', success: true },
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-2', model: 'm2', success: false }
        ]
    )
    assertUsageRecords(fixture.statsCalls, [
        ['test', 'm1', true],
        ['test', 'm2', false],
        ['test', 'm1', true],
        ['test', 'm2', false]
    ])
    assert.equal(fixture.statsCalls[0].keyIndex, 1)
    assert.equal(fixture.statsCalls[0].keyName, 'final client label')
    assert.doesNotMatch(JSON.stringify(fixture.statsCalls), /offline-placeholder/)
})

for (const [basePath, routes] of [
    ['/api/channels', ['/test', '/test-model', '/batch-test']],
    ['/api/test-panel', ['/quick-test', '/batch-test']]
]) {
    test(`${basePath} rejects an invalid healthRunId without recording a call`, async t => {
        const fixture = basePath === '/api/channels' ? channelRouteFixture(t) : panelRouteFixture()
        const request = await serve(t, fixture.router, basePath)
        for (const url of routes) {
            const response = await request(url, {
                id: 'chan-a',
                channelId: 'chan-a',
                model: 'm1',
                healthRunId: '../bad'
            })
            assert.equal(response.status, 400)
        }
        assert.equal(fixture.healthStore.calls.runs.length, 0)
        assert.equal(fixture.statsCalls.length, 0)
    })
}

test('a future display report ID does not block the actual channel test request', async t => {
    let dispatched = 0
    const fixture = channelRouteFixture(t, {
        createClient: async () => ({
            sendMessage() {
                dispatched++
                return { contents: [{ type: 'text', text: 'ok' }] }
            }
        })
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
        createClient: async () => ({
            sendMessage() {
                dispatched++
                return { contents: [{ type: 'text', text: 'ok' }] }
            }
        })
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

test('primary channel test records a successful call once even when saving channel status fails', async t => {
    const fixture = channelRouteFixture(t, { createClient: modelTestClient })
    let saves = 0
    fixture.manager.saveToConfig = async () => {
        if (++saves === 1) throw new Error('status persistence failed')
    }
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/test', { id: 'chan-a' })
    assert.equal(response.status, 500)
    assert.equal(saves, 2)
    assert.equal(fixture.channels[0].status, 'error')
    assertUsageRecords(fixture.statsCalls, [['test', 'm1', true]])
})

test('primary channel setup failure before dispatch does not write usage', async t => {
    const fixture = channelRouteFixture(t)
    fixture.manager.getActualModel = () => {
        throw new Error('mapping setup failed')
    }
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/test', { id: 'chan-a' })
    assert.equal(response.status, 500)
    assert.equal(fixture.statsCalls.length, 0)
})

test('primary channel test records an invalid dispatched response without changing HTTP status', async t => {
    const fixture = channelRouteFixture(t, {
        createClient: async () => ({
            sendMessage: () => ({ model: 'reported-m1', usage: apiUsage, toolCallLogs: [{}] })
        })
    })
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/test', { id: 'chan-a' })
    assert.equal(response.status, 500)
    assert.match(response.body.message, /API响应格式不正确/)
    assert.equal(fixture.statsCalls.length, 1)
    assert.equal(fixture.statsCalls[0].success, false)
    assert.equal(fixture.statsCalls[0].reportedModel, 'reported-m1')
    assert.deepEqual(fixture.statsCalls[0].apiUsage, apiUsage)
})

test('draft primary test keeps credential and custom request data out of usage', async t => {
    const fixture = channelRouteFixture(t, { createClient: modelTestClient })
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/test', {
        adapterType: 'openai',
        baseUrl: 'https://example.invalid/v1',
        models: ['m1'],
        apiKeys: [{ key: 'draft-fixture-value', name: 'draft-fixture-label' }],
        headers: { 'x-draft': 'draft-fixture-header' }
    })
    assert.equal(response.status, 200)
    assert.equal(response.body.data.keyInfo.name, 'draft-fixture-label')
    assert.equal(fixture.statsCalls.length, 1)
    assert.equal(fixture.statsCalls[0].channelId, 'test')
    assert.doesNotMatch(JSON.stringify(fixture.statsCalls), /draft-fixture/)
})

test('SSE batch records each completed model under the supplied run without real-success evidence', async t => {
    const fixture = panelRouteFixture({ createClient: modelTestClient })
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
    assert.equal(sseData(response.body, 'result').find(result => !result.success).error, upstreamError)
    assert.deepEqual(
        fixture.healthStore.calls.results.map(({ channelId, healthRunId, model, success }) => ({
            channelId,
            healthRunId,
            model,
            success
        })),
        [
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-4', model: 'm1', success: true },
            { channelId: 'chan-a', healthRunId: 'h-mj-ffff0000-4', model: 'm2', success: false }
        ]
    )
    assert.deepEqual(fixture.healthStore.calls.successes, [])
    assertUsageRecords(fixture.statsCalls, [
        ['batch-test', 'm1', true],
        ['batch-test', 'm2', false]
    ])
})

test('quick SSE test writes canonical usage for success and the unmodified upstream failure', async t => {
    const fixture = panelRouteFixture({ createClient: modelTestClient })
    const request = await serve(t, fixture.router, '/api/test-panel')
    const success = await request('/quick-test', { channelId: 'chan-a', message: 'request-body-fixture' })
    const failure = await request('/quick-test', { channelId: 'chan-a', model: 'm2' })
    assert.equal(success.status, 200)
    assert.equal(failure.status, 200)
    assert.equal(sseData(success.body, 'result')[0].response, 'ok:m1')
    assert.equal(sseData(failure.body, 'error')[0].error, upstreamError)
    assertUsageRecords(fixture.statsCalls, [
        ['test', 'm1', true],
        ['test', 'm2', false]
    ])
    assert.doesNotMatch(JSON.stringify(fixture.statsCalls), /request-body-fixture/)
})

test('SSE batch preparation failure does not write usage for a model never dispatched', async t => {
    const channel = makeChannel()
    channel.apiKeys = [{ name: 'offline label' }]
    let dispatched = 0
    const fixture = panelRouteFixture({
        channel,
        createClient: () => dispatched++,
        getChannelKey: () => {
            throw new Error('key lookup setup failed')
        }
    })
    const request = await serve(t, fixture.router, '/api/test-panel')
    const response = await request('/batch-test', { channelId: 'chan-a', models: ['m1'] })
    assert.equal(response.status, 200)
    assert.equal(sseData(response.body, 'result')[0].error, 'key lookup setup failed')
    assert.equal(dispatched, 0)
    assert.equal(fixture.statsCalls.length, 0)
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
    assert.deepEqual(fixture.statsCalls.map(call => call.model).sort(), ['m1', 'm1', 'm2'])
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
    assert.deepEqual(fixture.statsCalls.map(call => call.model).sort(), ['m1', 'm1', 'm2'])
})

for (const url of ['/batch-test', '/quick-test']) {
    test(`SSE ${url} dispatches no models after disconnect during health store loading`, async () => {
        const res = mockSseResponse()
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

    test(`SSE ${url} records a settled in-flight call after disconnect but skips queued models`, async () => {
        const res = mockSseResponse()
        const dispatched = []
        const fixture = panelRouteFixture({
            createClient: async () => ({
                async sendMessage(_message, { model }) {
                    dispatched.push(model)
                    await Promise.resolve()
                    closeResponse(res)
                    return modelTestResponse(model)
                }
            })
        })
        const handler = fixture.router.stack.find(layer => layer.route?.path === url).route.stack[0].handle
        const model = url === '/batch-test' ? 'm2' : 'm1'
        await handler({ body: { channelId: 'chan-a', model, models: [model, 'skipped'], concurrency: 1 } }, res)
        // The in-flight failure keeps its locked retry budget even after disconnect.
        assert.deepEqual(dispatched, url === '/batch-test' ? [model, model] : [model])
        assert.equal(fixture.healthStore.calls.results.length, 0)
        assert.doesNotMatch(res.writes.join(''), /event: (result|error|complete)/)
        const isBatch = url === '/batch-test'
        assertUsageRecords(fixture.statsCalls, [[isBatch ? 'batch-test' : 'test', model, !isBatch]])
    })
}

for (const [basePath, url] of [
    ['/api/channels', '/test'],
    ['/api/channels', '/test-model'],
    ['/api/channels', '/batch-test'],
    ['/api/test-panel', '/quick-test'],
    ['/api/test-panel', '/batch-test']
]) {
    test(`${basePath}${url} preserves the result when the usage write rejects`, async t => {
        const options = {
            createClient: modelTestClient,
            recordUsage: async () => {
                throw new Error('usage bookkeeping failed after write')
            }
        }
        const fixture = basePath === '/api/channels' ? channelRouteFixture(t, options) : panelRouteFixture(options)
        const request = await serve(t, fixture.router, basePath)
        const body = { id: 'chan-a', channelId: 'chan-a', model: 'm1', models: ['m1'] }
        const response = await request(url, body)
        assert.equal(response.status, 200)
        const results = typeof response.body === 'string' ? sseData(response.body, 'result') : [response.body.data]
        assert.equal(results.length, 1)
        const result = results[0].results?.[0] || results[0]
        assert.equal(result.success, true)
        const legacy = basePath === '/api/test-panel' && url === '/batch-test'
        assertUsageRecords(fixture.statsCalls, [[legacy ? 'batch-test' : 'test', 'm1', true]])
    })
}

function realModelRoute(t, createClient, options = {}) {
    return channelRouteFixture(t, { ...options, createClient })
}

for (const route of ['/test', '/test-model', '/batch-test']) {
    test(`review: JSON ${route} skips delegation after disconnect during health loading`, async t => {
        const res = mockSseResponse()
        let sends = 0
        const fixture = realModelRoute(t, async () => ({
            sendMessage() {
                sends++
                return { contents: [{ type: 'text', text: 'ok' }] }
            }
        }))
        const begin = fixture.healthStore.beginHealthRun.bind(fixture.healthStore)
        fixture.healthStore.beginHealthRun = async (...args) => {
            await Promise.resolve()
            closeResponse(res)
            return begin(...args)
        }
        await postHandler(fixture.router, route)({ body: { id: 'chan-a', channelId: 'chan-a', model: 'm1' } }, res)
        assert.equal(sends, 0)
        assert.deepEqual(fixture.managerEvents, [])
        assert.deepEqual(fixture.statsCalls, [])
        assert.deepEqual(res.writes, [])
    })
}

test('review: JSON batch still records the in-flight model but does not start queued models', async t => {
    const res = mockSseResponse()
    const sentModels = []
    const fixture = realModelRoute(t, async () => ({
        async sendMessage(_message, { model }) {
            sentModels.push(model)
            await Promise.resolve()
            closeResponse(res)
            return { contents: [{ type: 'text', text: 'ok' }], usage: apiUsage }
        }
    }))
    await postHandler(fixture.router, '/batch-test')({ body: { channelId: 'chan-a', concurrency: 1 } }, res)
    assert.deepEqual(sentModels, ['m1'])
    assert.deepEqual(
        fixture.statsCalls.map(({ model, success }) => [model, success]),
        [['m1', true]]
    )
    assert.deepEqual(res.writes, [])
})

for (const buildFails of [false, true]) {
    test(`review: close during client build (${buildFails ? 'rejects' : 'resolves'}) causes no first send or retry`, async t => {
        const res = mockSseResponse()
        let builds = 0
        let sends = 0
        const fixture = realModelRoute(t, async () => {
            builds++
            await Promise.resolve()
            closeResponse(res)
            if (buildFails) throw new Error('provider SDK could not initialize')
            return {
                sendMessage() {
                    sends++
                    return { contents: [{ type: 'text', text: 'ok' }] }
                }
            }
        })
        await postHandler(fixture.router, '/test-model')({ body: { channelId: 'chan-a', model: 'm1' } }, res)
        assert.equal(sends, 0)
        assert.equal(builds, 1)
        assert.deepEqual(fixture.managerEvents, ['start', 'end'])
        assert.deepEqual(fixture.statsCalls, [])
        assert.deepEqual(res.writes, [])
    })
}

test('review: live JSON model still fails on client construction without creating usage', async t => {
    const fixture = realModelRoute(t, async () => {
        throw new Error('provider SDK could not initialize')
    })
    const request = await serve(t, fixture.router, '/api/channels')
    const response = await request('/test-model', { channelId: 'chan-a', model: 'm1' })
    assert.notEqual(response.body.code, 0)
    assert.match(response.body.data.error, /客户端构造失败/)
    assert.deepEqual(fixture.managerEvents, ['start', 'error', 'error', 'end'])
    assert.deepEqual(fixture.statsCalls, [])
})

for (const [builtIndex, success] of [
    [1, true],
    [1, false],
    [0, true],
    [-1, true]
]) {
    test(`review: usage preserves the selector label for built index ${builtIndex} on ${success ? 'success' : 'failure'}`, async t => {
        const channel = makeChannel()
        channel.strategy = 'weighted'
        channel.apiKeys = ['first label', 'built label'].map(name => ({ name, key: fixtureCredentials[0] }))
        const fixture = realModelRoute(
            t,
            async options => {
                assert.equal(options.keyIndex, builtIndex)
                return {
                    options,
                    sendMessage() {
                        if (!success) throw new Error(upstreamError)
                        return { model: 'upstream-one', contents: [{ type: 'text', text: 'ok' }], usage: apiUsage }
                    }
                }
            },
            { channels: [channel] }
        )
        let lookups = 0
        fixture.manager.getChannelKey = () => {
            const building = lookups++ >= 2
            return {
                keyIndex: building ? builtIndex : 0,
                key: fixtureCredentials[0],
                keyName: building ? 'built label' : 'first label',
                strategy: 'weighted'
            }
        }
        const request = await serve(t, fixture.router, '/api/channels')
        const response = await request('/test-model', { channelId: 'chan-a', model: 'm1' })
        assert.equal(response.body.data.success, success)
        assert.equal(response.body.data.keyInfo.index, 0, 'legacy response key stays unchanged')
        assert.equal(lookups, 3)
        assert.equal(fixture.statsCalls.length, 1)
        const [record] = fixture.statsCalls
        assert.equal(record.keyIndex ?? -1, builtIndex)
        assert.equal(record.keyName ?? '', builtIndex >= 0 ? 'built label' : '')
        assert.equal(record.strategy ?? '', builtIndex >= 0 ? 'weighted' : '')
        assert.ok(!JSON.stringify(record).includes(fixtureCredentials[0]))
    })
}

for (const success of [false, true]) {
    test(`review: locked retry records ${success ? 'accepted' : 'last reported unusable'} model and usage once`, async t => {
        const history = offlineUsageHistory()
        let sends = 0
        const fixture = realModelRoute(
            t,
            async () => ({
                sendMessage() {
                    sends++
                    if (sends === 1) return { model: 'older-upstream', usage: { prompt_tokens: 98 }, contents: [] }
                    if (sends === 2) {
                        return { model: 'empty-upstream', usage: apiUsage, contents: [], raw: 'private provider body' }
                    }
                    if (!success) return { contents: [] }
                    return {
                        model: 'accepted-upstream',
                        usage: { prompt_tokens: 5, completion_tokens: 17 },
                        contents: [{ type: 'text', text: 'ok' }]
                    }
                }
            }),
            { maxRetries: 2, history }
        )
        const request = await serve(t, fixture.router, '/api/channels')
        const response = await request('/test-model', { channelId: 'chan-a', model: 'm1' })
        assert.equal(response.body.data.success, success)
        assert.equal(sends, 3)
        assert.equal(history.rows.length, 1)
        const [record] = history.rows.map(JSON.parse)
        assert.equal(record.requestedModel, 'm1')
        assert.equal(record.reportedModel, success ? 'accepted-upstream' : 'empty-upstream')
        assert.equal(record.model, record.reportedModel)
        assert.equal(record.inputTokens, success ? 5 : 12)
        assert.equal(record.outputTokens, success ? 17 : 4)
        assert.equal(record.cacheReadTokens, success ? 0 : 3)
        assert.equal(record.isEstimated, false)
        if (success) assert.equal(record.retryCount, 2)
        assert.doesNotMatch(history.rows[0], /private provider body/)
    })
}

test('review: detailed test errors round-trip original multiline diagnostics with a bound and redaction', async t => {
    const history = offlineUsageHistory()
    const channel = makeChannel()
    channel.apiKey = fixtureCredentials[0]
    const headerCredential = fixtureCredentials[1]
    channel.headersTemplate = JSON.stringify({ Authorization: `Bearer ${headerCredential}` })
    const cookieCredential = 'cookie-fixture-value'
    const quotedCookieCredential = 'cookie-base64-fixture-value=='
    channel.customHeaders = { Cookie: `session=${cookieCredential}; other="${quotedCookieCredential}"` }
    const diagnostic = `403 Forbidden (${fixtureCredentials[0]})\nsession ${cookieCredential}\n${'upstream hint '.repeat(50)}\nrequest-id: offline-detail-789\nauth detail: ${headerCredential}\nother cookie ${quotedCookieCredential}`
    const huge = `403 Forbidden ${fixtureCredentials[0]}\n${'文🤖\n'.repeat(1500)}`
    const fixture = realModelRoute(
        t,
        async () => ({
            sendMessage(_message, { model }) {
                const error = new Error(model === 'm1' ? diagnostic : huge)
                error.headers = { Authorization: 'private-header-value' }
                error.request = { body: 'private-custom-payload' }
                throw error
            }
        }),
        { channels: [channel], history }
    )
    const request = await serve(t, fixture.router, '/api/channels')
    const failed = await request('/test-model', { channelId: 'chan-a', model: 'm1' })
    await request('/test-model', { channelId: 'chan-a', model: 'm2' })
    assert.equal(failed.body.data.error, diagnostic, 'do not change the existing test result')
    const statsRouter = loadRoute('statsRoutes.js', history)
    const stats = await serve(t, statsRouter, '/api/stats')
    const recent = await stats('/usage/recent?source=test&page=1')
    assert.equal(recent.status, 200)
    assert.equal(recent.body.data.pagination.total, 2)
    for (const record of recent.body.data.records) {
        assert.ok(record.error.length <= 500)
        assert.equal(record.response, undefined)
        const detail = await stats(`/usage/record/${record.id}`)
        assert.equal(detail.status, 200)
        const original = detail.body.data.response?.error
        assert.equal(typeof original, 'string')
        if (record.requestedModel === 'm1') {
            const expected = [fixtureCredentials[0], headerCredential, cookieCredential, quotedCookieCredential].reduce(
                (text, value) => text.replaceAll(value, '[redacted]'),
                diagnostic
            )
            assert.equal(original, expected)
        } else {
            assert.match(original, /…$/u)
            assert.ok(Buffer.byteLength(JSON.stringify(detail.body.data.response)) <= 2000)
            assert.doesNotMatch(original, /\uFFFD/u)
        }
    }
    assert.equal(history.rows.length, 2)
    assert.doesNotMatch(
        history.rows.join(''),
        /offline-placeholder|private-header-value|private-custom-payload|cookie-(?:base64-)?fixture-value/
    )
})
