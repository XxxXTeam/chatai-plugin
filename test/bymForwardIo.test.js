import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import https from 'node:https'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'

const { StandardBotApi } = await import('../src/core/platform/StandardBotApi.js')
const { fetchWithLimit } = await import('../src/mcp/tools/helpers.js')
const { parseForwardMessage } = await import('../src/utils/messageParser.js')

globalThis.logger ||= { debug() {}, info() {}, warn() {}, error() {} }

const node = (...message) => ({ user_id: '101', message })
const text = text => ({ type: 'text', text })
const forward = id => ({ type: 'forward', id })
const inline = (...nodes) => ({ type: 'forward', nodes })
const newBudget = () => ({ remainingForwards: 4, remainingImages: 3 })
const image = url => ({ type: 'image', url })

function event(getForwardMsg) {
    return {
        bot: { adapter: { name: 'OneBotv11' } },
        group_id: 1001,
        group: { getForwardMsg }
    }
}

function mockDeadline(t) {
    const controller = new AbortController()
    const factory = t.mock.method(AbortSignal, 'timeout', () => controller.signal)
    return { controller, factory }
}

function mockMonotonicClock(t) {
    let now = 0
    t.mock.method(performance, 'now', () => now)
    return value => {
        now = value
    }
}

test('BYM shares one deadline across nested and sibling forwards and keeps available text', async t => {
    const { controller, factory } = mockDeadline(t)
    const late = Promise.withResolvers()
    const lookup = t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }])
    const request = t.mock.method(http, 'request', (_url, _options, respond) => mockRequest(respond, 200, {}, 'unused'))
    const calls = []
    const e = event(async (...args) => {
        calls.push(args)
        const [id] = args
        if (id === 'outer') return [node(text('outer text'), forward('slow'), text('text after slow node'))]
        return late.promise
    })

    const budget = newBudget()
    const work = parseForwardMessage(e, forward('outer'), 0, budget)
    await setImmediate()
    assert.deepEqual(calls, [['outer'], ['slow']])
    controller.abort()
    let settledBeforeTarget = false
    work.then(() => { settledBeforeTarget = true })
    await setImmediate()
    const settledAtDeadline = settledBeforeTarget
    late.resolve([node(text('unexpected remote text'), forward('late-child'), image('http://late.example/image'))])
    const first = await work
    const second = await parseForwardMessage(e, forward('do not query'), 0, budget)
    const third = await parseForwardMessage(e, inline(node(text('inline after deadline'))), 0, budget)
    await setImmediate()
    assert.equal(settledAtDeadline, true)
    assert.deepEqual(factory.mock.calls.map(call => call.arguments), [[8000]])
    assert.deepEqual(calls, [['outer'], ['slow']])
    assert.equal(lookup.mock.callCount(), 0)
    assert.equal(request.mock.callCount(), 0)
    assert.match(first.text, /outer text[\s\S]*\[转发消息\][\s\S]*text after slow node/)
    assert.doesNotMatch(first.text, /unexpected remote text/)
    assert.deepEqual(first.contents, [])
    assert.equal(second.text, '[转发消息]')
    assert.match(third.text, /inline after deadline/)
})

for (const outcome of ['miss', 'unsupported', 'failure']) {
    test(`BYM consumes a late target ${outcome} without raw fallback`, async t => {
        const { controller } = mockDeadline(t)
        const late = Promise.withResolvers()
        const target = t.mock.fn(() => late.promise)
        const raw = t.mock.fn(async () => [node(text('unexpected raw text'))])
        const e = event(target)
        e.bot.sendApi = raw

        const work = parseForwardMessage(e, forward('slow'), 0, newBudget())
        await setImmediate()
        assert.deepEqual(target.mock.calls.map(call => call.arguments), [['slow']])
        controller.abort()
        let settled = false
        work.then(() => { settled = true })
        await setImmediate()
        const settledAtDeadline = settled
        if (outcome === 'miss') late.resolve(undefined)
        else late.reject(Object.assign(new Error('late adapter rejection'), {
            code: outcome === 'unsupported' ? 'UNSUPPORTED_BOT_API' : 'OFFLINE_FIXTURE'
        }))
        assert.equal((await work).text, '[转发消息]')
        await setImmediate() // Let node:test observe any unhandled rejection from the adapter.
        assert.equal(settledAtDeadline, true)
        assert.equal(raw.mock.callCount(), 0)
    })
}

test('a synchronous adapter failure at the deadline does not leave an unhandled rejection', async t => {
    const { controller } = mockDeadline(t)
    const e = event(() => {
        controller.abort()
        throw new Error('synchronous adapter failure')
    })
    assert.equal((await parseForwardMessage(e, forward('failed'), 0, newBudget())).text, '[转发消息]')
    await setImmediate()
})

for (const queued of [false, true]) {
    test(`BYM does not call the adapter if the deadline passes ${queued ? 'in the microtask queue' : 'while reading the method'}`, async t => {
        const { controller } = mockDeadline(t)
        const setNow = mockMonotonicClock(t)
        const target = t.mock.fn(async () => [node(text('remote text'))])
        const e = event(null)
        const group = e.group
        if (queued) {
            Object.defineProperty(e, 'group', {
                get() {
                    queueMicrotask(() => setNow(8082))
                    return group
                }
            })
            group.getForwardMsg = target
        } else {
            Object.defineProperty(group, 'getForwardMsg', {
                get() {
                    setNow(8082)
                    return target
                }
            })
        }

        const result = await parseForwardMessage(e, forward('after-deadline'), 0, newBudget())
        assert.equal(performance.now(), 8082)
        assert.equal(controller.signal.aborted, false)
        assert.equal(target.mock.callCount(), 0)
        assert.equal(result.text, '[转发消息]')
    })
}

test('BYM uses the original getForwardMsg signature, while ordinary lookups keep raw fallback', async t => {
    const { controller } = mockDeadline(t)
    const calls = []
    const e = event(async (...args) => {
        calls.push(['target', ...args])
        if (args[0] === 'miss') return undefined
        return { data: { messages: [node(text('regular text'))] } }
    })
    e.bot.sendApi = async (...args) => {
        calls.push(['raw', ...args])
        return { data: { messages: [node(text('raw text'))] } }
    }
    const api = new StandardBotApi({ event: e })
    assert.match((await parseForwardMessage(e, forward('bounded'), 0, newBudget())).text, /regular text/)
    assert.equal((await parseForwardMessage(e, forward('miss'), 0, newBudget())).text, '[转发消息]')
    controller.abort()
    assert.match((await parseForwardMessage(e, forward('ordinary'))).text, /regular text/)
    assert.match((await parseForwardMessage(e, forward('miss'))).text, /raw text/)
    delete e.group.getForwardMsg
    await assert.rejects(api.getForwardMessage('bounded-root', { signal: new AbortController().signal }), {
        code: 'UNSUPPORTED_BOT_API'
    })
    assert.deepEqual(await api.getForwardMessage('ordinary-root'), [node(text('raw text'))])
    assert.deepEqual(calls, [
        ['target', 'bounded'],
        ['target', 'miss'],
        ['target', 'ordinary'],
        ['target', 'miss'],
        ['raw', 'get_forward_msg', { id: 'miss' }],
        ['raw', 'get_forward_msg', { id: 'ordinary-root' }]
    ])
})

test('BYM stops waiting for DNS and never connects on late DNS or starts another lookup', async t => {
    const { controller } = mockDeadline(t)
    const late = Promise.withResolvers()
    const dnsStarted = Promise.withResolvers()
    const lookup = t.mock.method(dns, 'lookup', () => {
        dnsStarted.resolve()
        return late.promise
    })
    const request = t.mock.method(http, 'request', (_url, _options, respond) => mockRequest(respond, 200, {}, 'unused'))
    const work = parseForwardMessage(event(() => assert.fail('forward lookup must not start')), inline(
        node(image('http://first.example/image'), image('http://second.example/image'), forward('later'), text('keep me'))
    ), 0, newBudget())
    await dnsStarted.promise
    controller.abort()
    // Always release the mock DNS promise; completing only after this point is a regression.
    let settledBeforeDns = false
    work.then(() => { settledBeforeDns = true })
    await setImmediate()
    late.resolve([{ address: '93.184.216.34', family: 4 }])
    const parsed = await work
    assert.equal(settledBeforeDns, true)
    assert.equal(lookup.mock.callCount(), 1)
    assert.equal(request.mock.callCount(), 0)
    assert.deepEqual(parsed.contents, [])
    assert.match(parsed.text, /\[图片\][\s\S]*\[转发消息\][\s\S]*keep me/)
})

function mockRequest(respond, statusCode, headers, data) {
    const incoming = Object.assign(new PassThrough(), { statusCode, headers })
    const request = new EventEmitter()
    request.destroy = error => {
        incoming.destroy()
        if (error) request.emit('error', error)
    }
    request.end = () => queueMicrotask(() => {
        respond(incoming)
        if (data !== undefined) incoming.end(data)
    })
    return Object.assign(request, { incoming })
}

test('BYM does not start HTTP when DNS resolves past the absolute deadline', async t => {
    const { controller } = mockDeadline(t)
    const setNow = mockMonotonicClock(t)
    const lookup = t.mock.method(dns, 'lookup', async () => {
        setNow(8089)
        return [{ address: '93.184.216.34', family: 4 }]
    })
    const request = t.mock.method(http, 'request', (_url, _options, respond) => mockRequest(respond, 200, {}, 'unused'))

    const result = await parseForwardMessage(
        event(null),
        inline(node(image('http://image.example/late-dns'))),
        0,
        newBudget()
    )
    assert.equal(lookup.mock.callCount(), 1)
    assert.equal(controller.signal.aborted, false)
    assert.equal(request.mock.callCount(), 0)
    assert.match(result.text, /\[图片\]/)
    assert.deepEqual(result.contents, [])
})

test('fetchWithLimit does not start HTTP when request body normalization passes the absolute deadline', async t => {
    const setNow = mockMonotonicClock(t)
    const body = new Blob(['request'])
    const arrayBuffer = body.arrayBuffer.bind(body)
    t.mock.method(body, 'arrayBuffer', async () => {
        const data = await arrayBuffer()
        setNow(8089)
        return data
    })
    const request = t.mock.method(http, 'request', (_url, _options, respond) => {
        const mock = mockRequest(respond, 200, {}, 'unused')
        mock.write = () => {}
        return mock
    })

    const result = await fetchWithLimit(
        'http://image.example/upload',
        { method: 'POST', body },
        {
            timeoutMs: 500,
            maxBytes: 1024,
            deadline: 8000,
            lookup: async () => [{ address: '93.184.216.34', family: 4 }]
        }
    ).catch(error => error)
    assert.equal(performance.now(), 8089)
    assert.equal(request.mock.callCount(), 0)
    assert.equal(result.name, 'TimeoutError')
})

test('BYM does not resolve a redirect hop once the absolute deadline passes', async t => {
    const { controller } = mockDeadline(t)
    const setNow = mockMonotonicClock(t)
    const lookup = t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }])
    const request = t.mock.method(http, 'request', (url, _options, respond) => {
        if (url.pathname !== '/first') return mockRequest(respond, 200, {}, 'unused')
        return mockRequest(respond, 302, {
            get location() {
                setNow(8089)
                return '/second'
            }
        })
    })

    const result = await parseForwardMessage(
        event(null),
        inline(node(image('http://image.example/first'))),
        0,
        newBudget()
    )
    assert.equal(performance.now(), 8089)
    assert.equal(controller.signal.aborted, false)
    assert.equal(lookup.mock.callCount(), 1)
    assert.equal(request.mock.callCount(), 1)
    assert.deepEqual(result.contents, [])
})

for (const [type, segment, transport, placeholder] of [
    ['image', image('http://image.example/late-response'), http, '[图片]'],
    ['bface', { type: 'bface', file: 'a'.repeat(32) }, https, '[原创表情]']
]) {
    test(`BYM discards a valid remote ${type} completed after the absolute deadline before signal abort`, async t => {
        const { controller } = mockDeadline(t)
        const setNow = mockMonotonicClock(t)
        const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg=='
        t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }])
        const request = t.mock.method(transport, 'request', (_url, _options, respond) => {
            return mockRequest(
                incoming => {
                    respond(incoming)
                    setNow(8089)
                },
                200,
                { 'content-type': 'image/png' },
                Buffer.from(png, 'base64')
            )
        })

        const result = await parseForwardMessage(
            event(null),
            inline(node(segment, image(`base64://${png}`), text('text after image'))),
            0,
            newBudget()
        )
        assert.equal(request.mock.callCount(), 1)
        assert.equal(controller.signal.aborted, false)
        assert.deepEqual(result.contents, [{ type: 'image', image: png, mimeType: 'image/png', source: 'forward' }])
        assert.ok(result.text.includes(placeholder))
        assert.ok(result.text.includes('text after image'))
    })
}

test('fetchWithLimit destroys the previous response before a redirect starts', async t => {
    let first
    let releasedBeforeSecond
    t.mock.method(http, 'request', (url, _options, respond) => {
        if (url.pathname === '/first') {
            first = mockRequest(respond, 302, { location: '/second' })
            return first
        }
        releasedBeforeSecond = first.incoming.destroyed
        return mockRequest(respond, 200, { 'content-type': 'image/png' }, 'mock image')
    })
    const result = await fetchWithLimit('http://image.example/first', {}, {
        timeoutMs: 500,
        maxBytes: 1024,
        lookup: async () => [{ address: '93.184.216.34', family: 4 }]
    })
    assert.equal(result.buffer.toString(), 'mock image')
    assert.equal(releasedBeforeSecond, true)
})

test('the BYM deadline aborts an in-progress picture response but keeps later text', async t => {
    const { controller } = mockDeadline(t)
    t.mock.method(dns, 'lookup', async () => [{ address: '93.184.216.34', family: 4 }])
    let request
    t.mock.method(http, 'request', (_url, { signal }, respond) => {
        request = mockRequest(respond, 200, { 'content-type': 'image/png' })
        signal?.addEventListener('abort', () => request.destroy(signal.reason), { once: true })
        return request
    })
    const work = parseForwardMessage(
        event(null),
        inline(node(image('http://image.example/stalled'), text('text after image'))),
        0,
        newBudget()
    )
    await setImmediate()
    assert(request)
    controller.abort()
    // Unstick the mock on regressions instead of depending on a real network timeout.
    const destroyedOnAbort = request.incoming.destroyed
    if (!destroyedOnAbort) request.incoming.end()
    const result = await work
    assert.equal(destroyedOnAbort, true)
    assert.deepEqual(result.contents, [])
    assert.match(result.text, /\[图片\][\s\S]*text after image/)
})
