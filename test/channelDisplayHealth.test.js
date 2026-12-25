import assert from 'node:assert/strict'
import test from 'node:test'
import {
    ChannelDisplayHealthStore,
    buildDisplayHealth,
    getChannelConfigSignature,
    getConfiguredModelSet,
    isRealDelegateSuccessSource,
    isValidHealthRunId,
    writeStateAtomically
} from '../src/services/health/ChannelDisplayHealthStore.js'

function channel(overrides = {}) {
    return {
        id: 'channel-a',
        models: ['m1', 'm2', 'm1'],
        apiKey: 'not-a-real-key',
        ...overrides
    }
}

function memoryIo(initial = null) {
    let value = initial
    const writes = []
    return {
        writes,
        read: async () => value,
        write: async (_filePath, next) => {
            value = next
            writes.push(next)
        },
        value: () => value
    }
}

test('configured model set deduplicates concrete models and marks wildcard coverage as unknowable', () => {
    assert.deepEqual(getConfiguredModelSet(channel()), { models: ['m1', 'm2'], hasWildcard: false })
    assert.deepEqual(getConfiguredModelSet(channel({ models: ['m1', '*', 'm1'] })), {
        models: ['m1'],
        hasWildcard: true
    })
    assert.deepEqual(getConfiguredModelSet(channel({ models: [] })), { models: [], hasWildcard: false })
})

test('display health counts only completed results and proves full coverage only for an exact concrete set', () => {
    const at = 1700000000000
    const state = {
        signature: getChannelConfigSignature(channel()),
        evidenceRunId: 'h-mj-ffff0000-1',
        results: new Map([
            ['m1', { passed: true, at }],
            ['m2', { passed: false, at }]
        ]),
        lastSuccessAt: 1699999999000
    }
    assert.deepEqual(buildDisplayHealth(channel(), state, at), {
        test: { passed: 1, failed: 1, total: 2, tested: 2, hasWildcard: false, fullCoverage: true, at },
        lastSuccessAt: 1699999999000,
        lastCall: null
    })
    const wildcardChannel = channel({ models: ['m1', '*'] })
    const wildcardState = { ...state, signature: getChannelConfigSignature(wildcardChannel) }
    assert.deepEqual(buildDisplayHealth(wildcardChannel, wildcardState, at).test, {
        passed: 1,
        failed: 1,
        total: 1,
        tested: 2,
        hasWildcard: true,
        fullCoverage: false,
        at
    })
    assert.equal(buildDisplayHealth(channel({ models: ['m1', 'm3'] }), state, at).test, null)
})

test('late old run and late task cannot replace newer completed model evidence', async () => {
    const io = memoryIo()
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io,
        now: () => 1000,
        scheduleFlush: () => null
    })
    const ch = channel()
    const oldRun = await store.beginHealthRun(ch, 'h-mj-ffff0000-1')
    const oldM1 = oldRun.beginModel('m1')
    const oldM2 = oldRun.beginModel('m2')
    assert.equal(oldRun.recordResult(oldM1, { success: true, completedAt: 1000 }), true)
    const newRun = await store.beginHealthRun(ch, 'h-mk-ffff0000-1')
    const newM1 = newRun.beginModel('m1')
    assert.equal(newRun.recordResult(newM1, { success: false, completedAt: 1001 }), true)
    assert.equal(oldRun.recordResult(oldM2, { success: true, completedAt: 1002 }), false)

    const health = await store.getDisplayHealth(ch)
    assert.deepEqual(health.test, {
        passed: 0,
        failed: 1,
        total: 2,
        tested: 1,
        hasWildcard: false,
        fullCoverage: false,
        at: 1001
    })
    await store.flush()
    assert.equal(io.writes.length, 1)
})

test('zero-result cancellation preserves prior evidence and real delegate success is separate', async () => {
    const io = memoryIo()
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io,
        now: () => 2000,
        scheduleFlush: () => null
    })
    const ch = channel()
    await store.recordTestResult(ch, { healthRunId: 'h-mj-ffff0000-1', model: 'm1', success: true, completedAt: 1999 })
    await store.beginHealthRun(ch, 'h-mk-ffff0000-1')
    assert.deepEqual((await store.getDisplayHealth(ch)).test, {
        passed: 1,
        failed: 0,
        total: 2,
        tested: 1,
        hasWildcard: false,
        fullCoverage: false,
        at: 1999
    })
    await store.recordRealDelegateSuccess(ch, 2000)
    assert.equal((await store.getDisplayHealth(ch)).lastSuccessAt, 2000)
    await store.flush()
    assert.equal(io.writes.length, 1)
})

test('changed configuration invalidates old test evidence and deleted channels are pruned', async () => {
    const io = memoryIo()
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io,
        now: () => 3000,
        scheduleFlush: () => null
    })
    await store.recordTestResult(channel(), {
        healthRunId: 'h-mj-ffff0000-1',
        model: 'm1',
        success: true,
        completedAt: 3000
    })
    assert.equal((await store.getDisplayHealth(channel({ models: ['m9'] }))).test, null)
    await store.recordRealDelegateSuccess(channel({ id: 'removed-channel' }), 3000)
    await store.reconcileChannels([channel({ id: 'channel-a', models: ['m9'] })])
    await store.flush()
    assert.equal(io.value().channels['removed-channel'], undefined)
})

test('persisted evidence is credential-free and atomic replacement uses restrictive permissions', async () => {
    const io = memoryIo()
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/plugin-data/channel-display-health.json',
        io,
        now: () => 4000,
        scheduleFlush: () => null
    })
    await store.recordTestResult(channel(), {
        healthRunId: 'h-mj-ffff0000-1',
        model: 'm1',
        success: true,
        completedAt: 4000
    })
    assert.doesNotMatch(JSON.stringify(io.value()), /not-a-real-key|apiKey|secret|token/i)

    const operations = []
    const fakeFs = {
        async mkdir(directory, options) {
            operations.push(['mkdir', directory, options])
        },
        async open(filePath, flags, mode) {
            operations.push(['open', filePath, flags, mode])
            return {
                async writeFile(content, encoding) {
                    operations.push(['writeFile', content, encoding])
                },
                async sync() {
                    operations.push(['sync'])
                },
                async close() {
                    operations.push(['close'])
                }
            }
        },
        async rename(from, to) {
            operations.push(['rename', from, to])
        },
        async unlink(filePath) {
            operations.push(['unlink', filePath])
        }
    }
    await writeStateAtomically('/offline/plugin-data/channel-display-health.json', io.value(), {
        fs: fakeFs,
        randomUUID: () => 'test-nonce'
    })
    assert.deepEqual(
        operations.map(operation => operation[0]),
        ['mkdir', 'open', 'writeFile', 'sync', 'close', 'rename', 'unlink']
    )
    assert.equal(operations[1][2], 'wx')
    assert.equal(operations[1][3], 0o600)
    assert.equal(operations[5][2], '/offline/plugin-data/channel-display-health.json')
})

test('health run IDs and real-success source gate are bounded', () => {
    assert.equal(isValidHealthRunId('h-mj-ffff0000-1'), true)
    assert.equal(isValidHealthRunId('abc-Task_1'), false)
    assert.equal(isValidHealthRunId('../old-run'), false)
    assert.equal(isValidHealthRunId('x'.repeat(65)), false)
    assert.equal(isRealDelegateSuccessSource({ source: 'delegate', lockChannel: false }), true)
    assert.equal(isRealDelegateSuccessSource({ source: 'channel-single-test', lockChannel: true }), false)
    assert.equal(isRealDelegateSuccessSource({ source: 'batch-test', lockChannel: true }), false)
})

test('a first-seen older frontend run cannot replace a newer run', async () => {
    const io = memoryIo()
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io,
        now: () => 5000,
        scheduleFlush: () => null
    })
    const ch = channel()
    const newer = await store.beginHealthRun(ch, 'h-mj-ffff0000-2')
    const newerTicket = newer.beginModel('m1')
    assert.equal(newer.recordResult(newerTicket, { success: false, completedAt: 5000 }), true)

    const older = await store.beginHealthRun(ch, 'h-mi-ffff0000-1')
    assert.equal(older.accepted, false)
    assert.equal(older.beginModel('m2'), null)
    assert.deepEqual((await store.getDisplayHealth(ch)).test, {
        passed: 0,
        failed: 1,
        total: 2,
        tested: 1,
        hasWildcard: false,
        fullCoverage: false,
        at: 5000
    })
})

test('a future run beyond the five-minute skew cannot take evidence ownership', async () => {
    const now = 1_700_000_000_000
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io: memoryIo(),
        now: () => now,
        scheduleFlush: () => null
    })
    const ch = channel()
    const previousRunId = `h-${(now - 100).toString(36)}-ffff0000-1`
    const futureRunId = `h-${(now + 5 * 60 * 1000 + 1).toString(36)}-ffff0000-1`
    const nextRunId = `h-${now.toString(36)}-ffff0000-1`
    const withinSkewRun = await store.beginHealthRun(
        channel({ id: 'within-skew-channel' }),
        `h-${(now + 5 * 60 * 1000).toString(36)}-ffff0000-1`
    )
    assert.equal(withinSkewRun.accepted, true)
    assert.equal(
        await store.recordTestResult(ch, {
            healthRunId: previousRunId,
            model: 'm1',
            success: true,
            completedAt: now - 100
        }),
        true
    )

    const futureRun = await store.beginHealthRun(ch, futureRunId)
    assert.equal(futureRun.accepted, false)
    assert.equal(futureRun.beginModel('m2'), null)
    assert.equal(await store.recordTestResult(ch, { healthRunId: futureRunId, model: 'm2', success: false }), false)
    assert.deepEqual((await store.getDisplayHealth(ch)).test, {
        passed: 1,
        failed: 0,
        total: 2,
        tested: 1,
        hasWildcard: false,
        fullCoverage: false,
        at: now - 100
    })

    const normalRun = await store.beginHealthRun(ch, nextRunId)
    assert.equal(normalRun.accepted, true)
    const ticket = normalRun.beginModel('m2')
    assert.ok(ticket)
    assert.equal(normalRun.recordResult(ticket, { success: false, completedAt: now }), true)
})

test('persisted far-future evidence does not block a normal run after restart', async () => {
    const now = 1_700_000_000_000
    const ch = channel()
    const futureRunId = `h-${(now + 24 * 60 * 60 * 1000).toString(36)}-ffff0000-1`
    const io = memoryIo({
        version: 1,
        channels: {
            [ch.id]: {
                signature: getChannelConfigSignature(ch),
                evidenceRunId: futureRunId,
                runHistory: [futureRunId],
                results: { m1: { passed: true, at: now - 1000 } },
                lastSuccessAt: null
            }
        }
    })
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io,
        now: () => now,
        scheduleFlush: () => null
    })

    const normalRun = await store.beginHealthRun(ch, `h-${now.toString(36)}-ffff0000-1`)
    assert.equal(normalRun.accepted, true)
    const ticket = normalRun.beginModel('m2')
    assert.ok(ticket)
    assert.equal(normalRun.recordResult(ticket, { success: true, completedAt: now }), true)
    assert.deepEqual((await store.getDisplayHealth(ch)).test, {
        passed: 1,
        failed: 0,
        total: 2,
        tested: 1,
        hasWildcard: false,
        fullCoverage: false,
        at: now
    })
})

test('unconfigured models cannot replace evidence, while wildcard models remain recordable', async () => {
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io: memoryIo(),
        now: () => 2000,
        scheduleFlush: () => null
    })
    const ch = channel()
    await store.recordTestResult(ch, {
        healthRunId: 'h-mj-ffff0000-1',
        model: 'm1',
        success: true,
        completedAt: 1999
    })

    const nextRun = await store.beginHealthRun(ch, 'h-mj-ffff0000-2')
    assert.equal(nextRun.beginModel('not-configured'), null)
    assert.equal(nextRun.recordResult(null, { success: false, completedAt: 2000 }), false)
    assert.deepEqual((await store.getDisplayHealth(ch)).test, {
        passed: 1,
        failed: 0,
        total: 2,
        tested: 1,
        hasWildcard: false,
        fullCoverage: false,
        at: 1999
    })

    const wildcard = channel({ id: 'wildcard-channel', models: ['m1', '*'] })
    assert.equal(
        await store.recordTestResult(wildcard, {
            healthRunId: 'h-mj-ffff0000-1',
            model: 'provider-dynamic-model',
            success: true,
            completedAt: 2000
        }),
        true
    )
    assert.deepEqual((await store.getDisplayHealth(wildcard)).test, {
        passed: 1,
        failed: 0,
        total: 1,
        tested: 1,
        hasWildcard: true,
        fullCoverage: false,
        at: 2000
    })
})

test('corrupt persisted state never gets overwritten by a later health result', async () => {
    let writes = 0
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io: {
            read: async () => {
                throw new SyntaxError('invalid JSON')
            },
            write: async () => {
                writes++
            }
        },
        scheduleFlush: () => null
    })
    const ch = channel()
    await store.recordTestResult(ch, { healthRunId: 'h-mj-ffff0000-1', model: 'm1', success: true, completedAt: 5000 })
    await assert.rejects(store.flush(), /invalid JSON/)
    assert.equal(writes, 0)
})

test('a newer frontend run in the same millisecond is accepted by sequence', async () => {
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io: memoryIo(),
        now: () => 5000,
        scheduleFlush: () => null
    })
    const ch = channel()
    assert.equal((await store.beginHealthRun(ch, 'h-mj-ffff0000-1')).accepted, true)
    assert.equal((await store.beginHealthRun(ch, 'h-mj-ffff0000-2')).accepted, true)
})

test('valid JSON with an unsupported schema never gets overwritten', async () => {
    let writes = 0
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io: {
            read: async () => ({ version: 999, channels: {} }),
            write: async () => {
                writes++
            }
        },
        scheduleFlush: () => null
    })
    const ch = channel()
    await store.recordTestResult(ch, { healthRunId: 'h-mj-ffff0000-1', model: 'm1', success: true, completedAt: 5000 })
    await assert.rejects(store.flush(), /unsupported|invalid/i)
    assert.equal(writes, 0)
})

test('first real success is retained when the store is first read afterward', async () => {
    const store = new ChannelDisplayHealthStore({
        getFilePath: () => '/offline/channel-display-health.json',
        io: memoryIo(),
        now: () => 6000,
        scheduleFlush: () => null
    })
    const ch = channel()
    assert.equal(store.recordRealDelegateSuccess(ch, 6000), true)
    assert.equal((await store.getDisplayHealth(ch)).lastSuccessAt, 6000)
})

test('configuration signature changes when advanced request settings change', () => {
    assert.notEqual(
        getChannelConfigSignature(channel()),
        getChannelConfigSignature(channel({ advanced: { timeout: 1234 } }))
    )
})

test('a successful call on changed configuration is kept on first read after restart', async () => {
    const io = memoryIo()
    const makeStore = () =>
        new ChannelDisplayHealthStore({
            filePath: '/offline/channel-display-health.json',
            io,
            scheduleFlush: () => null
        })
    const original = makeStore()
    await original.recordTestResult(channel(), { model: 'm1', success: true })
    await original.flush()
    const restarted = makeStore()
    const updated = channel({ advanced: { timeout: 1234 } })
    restarted.recordRealDelegateSuccess(updated, 6000)
    assert.deepEqual(await restarted.getDisplayHealth(updated), {
        test: null,
        lastSuccessAt: 6000,
        lastCall: { at: 6000, success: true }
    })
})

test('lack of data path before initialization does not poison later loads', async () => {
    let currentPath
    const io = memoryIo()
    const store = new ChannelDisplayHealthStore({ getFilePath: () => currentPath, io, scheduleFlush: () => null })
    const ch = channel()
    await assert.rejects(store.getDisplayHealth(ch), /not initialized/)
    currentPath = '/offline/channel-display-health.json'
    await store.recordTestResult(ch, { model: 'm1', success: true })
    await store.flush()
    assert.equal(io.writes.length, 1)
})

test('real calls merge across lazy loading and restart without losing an earlier success', async () => {
    const ch = channel()
    const io = memoryIo()
    const options = { io, filePath: '/offline/health.json', scheduleFlush: () => null }
    const store = new ChannelDisplayHealthStore(options)
    store.recordRealDelegateSuccess(ch, 1000)
    store.recordRealDelegateFailure(ch, 3000)
    store.recordRealDelegateSuccess(ch, 2000)
    await store.flush()
    const restarted = new ChannelDisplayHealthStore(options)
    restarted.recordRealDelegateFailure(ch, 1500)
    assert.deepEqual(await restarted.getDisplayHealth(ch), {
        test: null,
        lastSuccessAt: 2000,
        lastCall: { at: 3000, success: false }
    })
    restarted.recordRealDelegateSuccess(ch, 3000)
    assert.deepEqual((await restarted.getDisplayHealth(ch)).lastCall, { at: 3000, success: true })
    await restarted.invalidate(ch.id)
    assert.equal((await restarted.getDisplayHealth(ch)).lastCall, null)
    restarted.recordRealDelegateFailure(ch, 4000)
    assert.equal((await restarted.getDisplayHealth(channel({ models: ['other'] }))).lastCall, null)
})

test('legacy and malformed records do not imply a last call or expose extra fields', async () => {
    const ch = channel()
    const signature = getChannelConfigSignature(ch)
    const lastCallWithExtra = { at: 30, success: false, message: 'fixture' }
    assert.deepEqual(buildDisplayHealth(ch, { signature, lastCall: lastCallWithExtra }).lastCall, {
        at: 30,
        success: false
    })
    for (const lastCall of [undefined, { at: 30, success: 'false' }, { at: -1, success: true }]) {
        const entry = { signature, lastSuccessAt: 20, lastCall }
        const io = memoryIo({ version: 1, channels: { [ch.id]: entry } })
        const store = new ChannelDisplayHealthStore({ io, filePath: '/offline/health.json', scheduleFlush: () => null })
        assert.deepEqual(await store.getDisplayHealth(ch), { test: null, lastSuccessAt: 20, lastCall: null })
        store.recordRealDelegateFailure(ch, 10)
        assert.equal((await store.getDisplayHealth(ch)).lastCall, null)
    }
})
