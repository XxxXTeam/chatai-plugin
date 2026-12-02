import assert from 'node:assert/strict'
import dns from 'node:dns/promises'
import { EventEmitter } from 'node:events'
import http from 'node:http'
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

function event(getForwardMsg, supportsForwardAbort) {
    return {
        bot: { adapter: { name: 'OneBotv11', supportsForwardAbort } },
        group_id: 1001,
        group: { getForwardMsg }
    }
}

function mockDeadline(t) {
    const controller = new AbortController()
    const factory = t.mock.method(AbortSignal, 'timeout', () => controller.signal)
    return { controller, factory }
}

test('BYM shares one deadline across nested and sibling forwards and keeps available text', async t => {
    const { controller, factory } = mockDeadline(t)
    const calls = []
    const e = event(async (id, { signal } = {}) => {
        calls.push([id, signal])
        if (id === 'outer') return [node(text('outer text'), forward('slow'), text('text after slow node'))]
        await setImmediate()
        if (id === 'slow') controller.abort()
        signal?.throwIfAborted()
        return [node(text('unexpected remote text'))]
    }, true)

    const budget = newBudget()
    const first = await parseForwardMessage(e, forward('outer'), 0, budget)
    const second = await parseForwardMessage(e, forward('do not query'), 0, budget)
    const third = await parseForwardMessage(e, inline(node(text('inline after deadline'))), 0, budget)
    assert.equal(factory.mock.callCount(), 1)
    assert.deepEqual(calls, [ ['outer', controller.signal], ['slow', controller.signal] ])
    assert.match(first.text, /outer text[\s\S]*\[转发消息\][\s\S]*text after slow node/)
    assert.equal(second.text, '[转发消息]')
    assert.match(third.text, /inline after deadline/)
})

test('unsupported bounded lookups do not reach a target or raw fallback, while ordinary lookups are unchanged', async () => {
    const calls = []
    const e = event(async (...args) => {
        calls.push(['target', ...args])
        return { data: { messages: [node(text('regular text'))] } }
    })
    e.bot.sendApi = async (...args) => {
        calls.push(['raw', ...args])
        return { data: { messages: [node(text('raw text'))] } }
    }
    const api = new StandardBotApi({ event: e })
    assert.equal((await parseForwardMessage(e, forward('bounded'), 0, newBudget())).text, '[转发消息]')
    assert.match((await parseForwardMessage(e, forward('ordinary'))).text, /regular text/)
    e.bot.adapter.supportsForwardAbort = true
    delete e.group.getForwardMsg
    await assert.rejects(api.getForwardMessage('bounded-root', { signal: new AbortController().signal }), {
        code: 'UNSUPPORTED_BOT_API'
    })
    assert.deepEqual(await api.getForwardMessage('ordinary-root'), [node(text('raw text'))])
    assert.deepEqual(calls, [ ['target', 'ordinary'], ['raw', 'get_forward_msg', { id: 'ordinary-root' }] ])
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
    const work = parseForwardMessage(event(() => assert.fail('forward lookup must not start'), true), inline(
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
