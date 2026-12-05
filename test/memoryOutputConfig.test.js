import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import net from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import express from 'express'
import yaml from 'yaml'
import config from '../config/config.js'
import { databaseService } from '../src/services/storage/DatabaseService.js'

// Real router and Config persistence, never the plugin's configured data or listening port.
test('memory output limit round-trips through the real /api/config and isolated YAML', async t => {
    const root = mkdtempSync(join(tmpdir(), 'chatai-memory-output-'))
    const dataDir = join(root, 'data')
    const configPath = join(root, 'config', 'config.yaml')
    let server
    t.after(async () => {
        if (server) {
            server.closeAllConnections()
            await new Promise(resolve => server.close(resolve))
        }
        rmSync(root, { recursive: true, force: true })
    })
    t.mock.property(databaseService, 'dataDir', dataDir)
    const connect = net.Socket.prototype.connect
    t.mock.method(net.Socket.prototype, 'connect', function (...args) {
        const [target] = Array.isArray(args[0]) ? args[0] : args
        assert.equal(target?.host, '127.0.0.1', 'this test only permits HTTP connections to its own listener')
        assert.ok(server?.listening)
        assert.equal(Number(target.port), server.address().port)
        return connect.apply(this, args)
    })
    config.startSync(dataDir)
    assert.equal(config.configPath, configPath)
    const { default: configRoutes } = await import('../src/services/routes/configRoutes.js')
    const app = express()
    app.use(express.json())
    app.use('/api/config', configRoutes)
    server = app.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const url = `http://127.0.0.1:${server.address().port}/api/config`
    const post = async body => {
        const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body)
        })
        return { status: response.status, ...(await response.json()) }
    }
    const get = async () => {
        const response = await fetch(url)
        assert.equal(response.status, 200)
        return (await response.json()).data
    }
    const bytes = () => readFileSync(configPath, 'utf8')
    const disk = () => yaml.parse(bytes())
    const original = await get()

    await t.test('default, nested update, maximum safe integer at a dotted path, and reset', async () => {
        assert.equal(original.memory.maxOutputTokens, 0)
        assert.equal(disk().memory.maxOutputTokens, 0)
        for (const [body, value] of [
            [{ memory: { maxOutputTokens: 1234 } }, 1234],
            [{ 'memory.maxOutputTokens': Number.MAX_SAFE_INTEGER }, Number.MAX_SAFE_INTEGER],
            [{ memory: { maxOutputTokens: 0 } }, 0]
        ]) {
            const result = await post(body)
            assert.equal(result.status, 200, result.message)
            const expected = { ...original.memory, maxOutputTokens: value }
            assert.deepEqual((await get()).memory, expected)
            assert.deepEqual(disk().memory, expected)
            assert.deepEqual(disk().context, original.context)
        }
    })

    await t.test('invalid nested and dotted limits reject the entire POST without touching disk', async () => {
        assert.equal((await post({ 'memory.maxOutputTokens': 1400 })).status, 200)
        const invalid = ['1500', -1, 1.25, Number.MAX_SAFE_INTEGER + 1, null, true, [], {}]
        const before = bytes()
        const beforeMemory = (await get()).memory
        const payloads = invalid.flatMap(value => [
            { memory: { maxOutputTokens: value } },
            { 'memory.maxOutputTokens': value }
        ])
        payloads.push(
            { 'memory.maxOutputTokens.value': 1 },
            { memory: null },
            { 'memory.maxOutputTokens': 1401, memory: { maxOutputTokens: '1401' } },
            { memory: { maxOutputTokens: '1401' }, 'memory.maxOutputTokens': 1401 }
        )
        for (const payload of payloads) {
            const result = await post({ 'context.maxMessages': 37, ...payload })
            assert.equal(result.status, 400, JSON.stringify(payload))
            assert.equal(bytes(), before)
            const current = await get()
            assert.deepEqual(current.context, original.context)
            assert.deepEqual(current.memory, beforeMemory)
        }
    })

    await t.test('existing invalid YAML does not block updates that do not submit the limit', async () => {
        writeFileSync(configPath, 'memory:\n  maxOutputTokens: "1200"\n')
        config.startSync(dataDir)
        assert.equal((await get()).memory.maxOutputTokens, '1200')
        const result = await post({ 'context.maxMessages': 25, memory: { llmTimeoutMs: 31000 } })
        assert.equal(result.status, 200, result.message)
        assert.deepEqual((await get()).memory, { ...original.memory, maxOutputTokens: '1200', llmTimeoutMs: 31000 })
        assert.equal(disk().memory.maxOutputTokens, '1200')
        assert.equal(disk().memory.llmTimeoutMs, 31000)
        assert.equal(disk().context.maxMessages, 25)
        assert.equal((await post({ 'memory.maxOutputTokens': 0 })).status, 200)
        assert.equal((await get()).memory.maxOutputTokens, 0)
        assert.equal(disk().memory.maxOutputTokens, 0)
    })
})
