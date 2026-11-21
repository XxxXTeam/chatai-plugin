import assert from 'node:assert/strict'
import test from 'node:test'
import statsRouter from '../src/services/routes/statsRoutes.js'
import systemRouter from '../src/services/routes/systemRoutes.js'
import { statsService } from '../src/services/stats/StatsService.js'
import { usageStats } from '../src/services/stats/UsageStats.js'

function routeHandler(router, path) {
    const layer = router.stack.find(item => item.route?.path === path)
    assert.ok(layer, `route not found: ${path}`)
    return layer.route.stack[0].handle
}

async function invokeHandler(handler, request) {
    let body
    const headers = new Map()
    const response = {
        statusCode: 200,
        setHeader(name, value) {
            headers.set(name.toLowerCase(), value)
        },
        status(code) {
            this.statusCode = code
            return this
        },
        json(value) {
            body = value
            return this
        }
    }
    await handler(request, response)
    return { statusCode: response.statusCode, headers, body }
}

async function invoke(handler, query) {
    const { statusCode, body } = await invokeHandler(handler, { query })
    assert.equal(statusCode, 200)
    return body
}

test('statsRoutes 和 systemRoutes 的调用详情保持 200、404、500 契约且不缓存', async t => {
    const record = { id: 'record-1', request: { model: 'model-a' }, response: { text: 'reply' } }
    t.mock.method(usageStats, 'getRecord', async id => {
        if (id === record.id) return record
        if (id === 'missing') return null
        throw new Error('调用记录存储读取失败')
    })

    for (const handler of [
        routeHandler(statsRouter, '/usage/record/:id'),
        routeHandler(systemRouter, '/stats/usage/record/:id')
    ]) {
        for (const [id, status, expectedBody] of [
            [record.id, 200, { code: 0, data: record, message: 'ok' }],
            ['missing', 404, { code: -1, data: null, message: '记录不存在' }],
            ['unavailable', 500, { code: -1, data: null, message: '调用记录存储读取失败' }]
        ]) {
            const { statusCode, headers, body } = await invokeHandler(handler, { params: { id } })
            assert.equal(statusCode, status)
            assert.equal(headers.get('cache-control'), 'no-store')
            assert.deepEqual({ ...body }, expectedBody)
        }
    }
})

test('statsRoutes and systemRoutes ignore empty or invalid time query values', async () => {
    const originalGetRecentPaged = usageStats.getRecentPaged
    const originalGetApiCalls = statsService.getApiCalls
    const capturedRecent = []
    const capturedApiCalls = []
    usageStats.getRecentPaged = async (...args) => {
        capturedRecent.push(args)
        return { records: [], pagination: { total: 0 } }
    }
    statsService.getApiCalls = async options => {
        capturedApiCalls.push(options)
        return { records: [], pagination: { total: 0 } }
    }

    try {
        await invoke(routeHandler(statsRouter, '/usage/recent'), {
            page: '1',
            limit: '100',
            startTime: '',
            endTime: 'not-a-time'
        })
        await invoke(routeHandler(systemRouter, '/stats/usage/recent'), {
            page: '1',
            limit: '100',
            startTime: '',
            endTime: 'not-a-time'
        })
        await invoke(routeHandler(statsRouter, '/api-calls'), {
            page: '1',
            limit: '20',
            startTime: '',
            endTime: '0'
        })

        assert.deepEqual(capturedRecent, [
            [1, 100, {}],
            [1, 100, {}]
        ])
        assert.equal(capturedApiCalls.length, 1)
        assert.equal(capturedApiCalls[0].startTime, undefined)
        assert.equal(capturedApiCalls[0].endTime, 0)
    } finally {
        usageStats.getRecentPaged = originalGetRecentPaged
        statsService.getApiCalls = originalGetApiCalls
    }
})

test('StatsService.getApiCalls ignores invalid times and preserves zero before delegation', async () => {
    const original = usageStats.getRecentPaged
    const captured = []
    usageStats.getRecentPaged = async (...args) => {
        captured.push(args)
        return { records: [], pagination: { total: 0 } }
    }
    try {
        await statsService.getApiCalls({ startTime: Number.NaN, endTime: '' })
        await statsService.getApiCalls({ startTime: 0, endTime: 2000 })
        assert.deepEqual(captured, [
            [1, 20, {}],
            [1, 20, { startTime: 0, endTime: 2000 }]
        ])
    } finally {
        usageStats.getRecentPaged = original
    }
})
