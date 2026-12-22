import assert from 'node:assert/strict'
import { after, before, test } from 'node:test'
import fs from 'node:fs/promises'
import path from 'node:path'
import http from 'node:http'
import express from 'express'
import { createStaticWebMiddleware } from '../src/services/middleware/staticFlight.js'

let server, base, temp, webDir
const flight = { RSC: '1' }
const html = '<!doctype html><h1>fixture</h1>'
const payload = '0:["fixture-flight-payload"]\n'
async function put(name, body) {
    const target = path.join(webDir, name)
    await fs.mkdir(path.dirname(target), { recursive: true })
    await fs.writeFile(target, body)
}
function request(url, headers = {}, method = 'GET') {
    return new Promise((resolve, reject) => {
        const req = http.request({ hostname: '127.0.0.1', port: base, path: `/chatai${url}`, headers, method }, res => {
            const chunks = []
            res.on('data', chunk => chunks.push(chunk))
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString() }))
        })
        req.on('error', reject)
        req.end()
    })
}
function assertVary(res) {
    const fields = res.headers.vary?.toLowerCase().split(/,\s*/)
    for (const field of ['origin', 'rsc', 'next-router-segment-prefetch']) assert.ok(fields?.includes(field), `Vary missing ${field}: ${res.headers.vary}`)
}
before(async () => {
    // Stay in the caller's scratch directory, never write production exports.
    temp = await fs.mkdtemp(path.join(process.env.TMPDIR || process.cwd(), 'static-flight-'))
    webDir = path.join(temp, 'web')
    for (const dir of ['', 'history/usage', 'mcp', 'login', 'space page']) {
        await put(path.join(dir, 'index.html'), html)
        await put(path.join(dir, 'index.txt'), payload)
    }
    // Equal size and mtime must not make different representations share an ETag.
    await put('etag-collision/index.html', '<h1>HTML</h1>')
    await put('etag-collision/index.txt', '0:["flight"]\n')
    const fixedTime = new Date('2026-12-01T00:00:00.000Z')
    for (const name of ['index.html', 'index.txt']) {
        await fs.utimes(path.join(webDir, 'etag-collision', name), fixedTime, fixedTime)
    }
    await put('html-only/index.html', html)
    await put('txt-only/index.txt', payload)
    await put('history/usage/__next._tree.txt', 'segment-unchanged')
    for (const name of ['sw.js', '_next/static/chunk.js', 'icon.svg', 'plain.js']) await put(name, 'asset')
    // Deliberately colliding exports prove protocol/auth routes cannot be captured.
    for (const dir of ['api/example', 'login/token', 'mcp/server', 'mcp/sse', 'mcp/messages']) {
        await put(`${dir}/index.html`, html)
        await put(`${dir}/index.txt`, payload)
    }
    await fs.mkdir(path.join(temp, 'outside'))
    await fs.writeFile(path.join(temp, 'outside/index.txt'), 'OUTSIDE-SECRET')
    await fs.writeFile(path.join(temp, 'outside/index.html'), 'OUTSIDE-SECRET')
    await fs.symlink(path.join(temp, 'outside'), path.join(webDir, 'escape'))
    await fs.mkdir(path.join(webDir, 'file-escape'))
    await fs.symlink(path.join(temp, 'outside/index.txt'), path.join(webDir, 'file-escape/index.txt'))
    const app = express()
    const router = express.Router()
    app.use((req, res, next) => { res.vary('Origin'); next() })
    router.use(createStaticWebMiddleware(webDir))
    router.use((req, res) => res.status(418).send(`downstream:${req.method}:${req.path}`))
    app.use('/chatai', router)
    server = await new Promise(resolve => { const s = app.listen(0, '127.0.0.1', () => resolve(s)) })
    base = server.address().port
})
after(async () => {
    if (server) await new Promise(resolve => server.close(resolve))
    if (temp) await fs.rm(temp, { recursive: true, force: true })
})

for (const url of ['/', '/history/usage/', '/history/usage', '/mcp/', '/login/', '/space%20page/']) {
    test(`page Flight ${url}`, async () => {
        const res = await request(`${url}?_rsc=probe`, flight)
        assert.equal(res.status, 200)
        assert.match(res.headers['content-type'], /^text\/x-component\b/)
        assert.equal(res.body, payload)
        assert.equal(res.headers['cache-control'], 'no-cache')
        assertVary(res)
    })
}
test('page-level prefetch returns Flight; segment header alone does not turn HTML into Flight', async () => {
    const res = await request('/history/usage/?_rsc=prefetch', { ...flight, 'Next-Router-Prefetch': '1', 'Next-Router-Segment-Prefetch': '/_tree' })
    assert.equal(res.body, payload)
    assertVary(res)
    assert.equal((await request('/history/usage/', { 'Next-Router-Segment-Prefetch': '/_tree' })).body, html)
})
for (const headers of [{}, { RSC: '0' }, { RSC: 'true' }]) {
    test(`ordinary HTML and Vary ${JSON.stringify(headers)}`, async () => {
        const res = await request('/history/usage/?_rsc=not-enough', headers)
        assert.equal(res.status, 200)
        assert.equal(res.body, html)
        assert.match(res.headers['content-type'], /^text\/html\b/)
        assertVary(res)
    })
}
test('HEAD Flight uses same representation metadata without body', async () => {
    const get = await request('/history/usage/', flight)
    const head = await request('/history/usage/', flight, 'HEAD')
    assert.equal(head.status, 200)
    assert.match(head.headers['content-type'], /^text\/x-component\b/)
    assert.equal(head.headers.etag, get.headers.etag)
    assert.equal(head.body, '')
})
test('raw HTTP validators: Flight and HTML 304 separately; HTML ETag cannot validate Flight', async () => {
    const h = await request('/history/usage/')
    const f = await request('/history/usage/', flight)
    assert.ok(h.headers.etag)
    assert.ok(f.headers.etag)
    assert.notEqual(h.headers.etag, f.headers.etag)
    for (const [headers, etag] of [[{}, h.headers.etag], [flight, f.headers.etag]]) {
        const cached = await request('/history/usage/', { ...headers, 'If-None-Match': etag })
        assert.equal(cached.status, 304)
        assert.equal(cached.body, '')
        assertVary(cached)
    }
    const cross = await request('/history/usage/', { ...flight, 'If-None-Match': h.headers.etag })
    assert.equal(cross.status, 200)
    assert.equal(cross.body, payload)
})
for (const [label, headers, otherHeaders, body] of [
    ['Flight', flight, {}, '0:["flight"]\n'],
    ['HTML', {}, flight, '<h1>HTML</h1>']
]) {
    test(`equal size/mtime: other representation ETag cannot validate ${label}`, async () => {
        const htmlStat = await fs.stat(path.join(webDir, 'etag-collision/index.html'))
        const flightStat = await fs.stat(path.join(webDir, 'etag-collision/index.txt'))
        assert.equal(htmlStat.size, flightStat.size)
        assert.equal(htmlStat.mtimeMs, flightStat.mtimeMs)
        const url = '/etag-collision/'
        const current = await request(url, headers)
        const other = await request(url, otherHeaders)
        assert.equal(current.status, 200)
        assert.equal(other.status, 200)
        assert.ok(current.headers.etag)
        assert.ok(other.headers.etag)
        const cross = await request(url, { ...headers, 'If-None-Match': other.headers.etag })
        assert.equal(cross.status, 200, `${label} must not return 304 for the other representation's ETag`)
        assert.equal(cross.body, body)
        assert.notEqual(current.headers.etag, other.headers.etag)
        assert.equal(cross.headers['cache-control'], 'no-cache')
        assertVary(cross)
        for (const method of ['GET', 'HEAD']) {
            const head = await request(url, headers, method)
            assert.equal(head.status, 200)
            assert.equal(head.headers.etag, current.headers.etag)
            assert.equal(head.headers['cache-control'], 'no-cache')
            assert.equal(head.body, method === 'HEAD' ? '' : body)
            assertVary(head)
            const cached = await request(url, { ...headers, 'If-None-Match': current.headers.etag }, method)
            assert.equal(cached.status, 304)
            assert.equal(cached.headers.etag, current.headers.etag)
            assert.equal(cached.headers['cache-control'], 'no-cache')
            assert.equal(cached.body, '')
            assertVary(cached)
            const crossMethod = await request(url, { ...headers, 'If-None-Match': other.headers.etag }, method)
            assert.equal(crossMethod.status, 200)
            assert.equal(crossMethod.body, method === 'HEAD' ? '' : body)
        }
    })
}
test('missing Flight export retains existing HTML fallback; missing page is downstream', async () => {
    assert.equal((await request('/html-only/', flight)).body, html)
    assert.equal((await request('/missing/', flight)).status, 418)
    assert.equal((await request('/txt-only/', flight)).status, 418)
})
test('explicit segment txt stays unchanged', async () => {
    const res = await request('/history/usage/__next._tree.txt?_rsc=x', flight)
    assert.equal(res.body, 'segment-unchanged')
    assert.match(res.headers['content-type'], /^text\/plain\b/)
    assert.equal(res.headers['cache-control'], 'no-cache')
})
for (const [url, cache] of [['/sw.js', 'no-cache'], ['/_next/static/chunk.js', 'public, max-age=31536000, immutable'], ['/icon.svg', 'public, max-age=86400'], ['/plain.js', 'public, max-age=0']]) {
    test(`unchanged static cache ${url}`, async () => {
        const res = await request(url, flight)
        assert.equal(res.status, 200)
        assert.equal(res.body, 'asset')
        assert.equal(res.headers['cache-control'], cache)
    })
}
for (const url of ['/api/example/', '/login/token/', '/mcp/server/', '/mcp/sse/', '/mcp/messages/']) {
    test(`protocol/auth is downstream despite colliding export ${url}`, async () => {
        for (const headers of [flight, {}]) {
            const res = await request(url, headers)
            assert.equal(res.status, 418)
            assert.match(res.body, /^downstream:/)
        }
    })
}
test('MCP root transport negotiation remains downstream, while plain /mcp is a page', async () => {
    for (const headers of [{ Accept: 'text/event-stream' }, { 'Mcp-Session-Id': 'fixture' }, { 'MCP-Protocol-Version': '2025-03-26' }]) {
        const res = await request('/mcp/', { ...flight, ...headers })
        assert.equal(res.status, 418)
    }
})
test('non-GET/HEAD remains downstream', async () => {
    assert.equal((await request('/history/usage/', flight, 'POST')).status, 418)
})
for (const url of ['/../outside/', '/%2e%2e/outside/', '/history%2fusage/', '/history%5cusage/', '/history\\usage/', '/%ZZ/', '/escape/', '/file-escape/']) {
    test(`unsafe path cannot become Flight or expose outside export ${url}`, async () => {
        const res = await request(url, flight)
        assert.ok([400, 403, 404, 418].includes(res.status), `unsafe status ${res.status}`)
        assert.ok(!res.body.includes('OUTSIDE-SECRET'))
        assert.notEqual(res.body, payload)
    })
}
