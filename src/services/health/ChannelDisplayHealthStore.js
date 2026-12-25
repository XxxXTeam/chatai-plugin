import { createHash, randomUUID } from 'node:crypto'
import fsPromises from 'node:fs/promises'
import path from 'node:path'

const STORAGE_VERSION = 1
const MAX_CHANNELS = 10000
const MAX_RESULTS_PER_CHANNEL = 10000
const MAX_CHANNEL_ID_LENGTH = 256
const MAX_MODEL_ID_LENGTH = 512
const MAX_HEALTH_RUN_ID_LENGTH = 64
// Client clocks may lead the server by at most five minutes for evidence ordering.
const MAX_FUTURE_RUN_SKEW_MS = 5 * 60 * 1000
const FLUSH_DELAY_MS = 1000
const SORTABLE_RUN_ID = /^([0-9a-z]{1,11})-([0-9a-f]{16})$/i
const FRONTEND_SORTABLE_RUN_ID = /^h-([0-9a-z]{1,10})-([0-9a-z]{1,8})-([0-9a-z]{1,8})$/i

function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validEpoch(value) {
    return Number.isSafeInteger(value) && value >= 0
}

function normalizeModelIds(models) {
    if (!Array.isArray(models)) return []
    return [
        ...new Set(
            models
                .filter(model => typeof model === 'string')
                .map(model => model.trim())
                .filter(Boolean)
        )
    ].sort()
}

export function getConfiguredModelSet(channel) {
    const configured = normalizeModelIds(channel?.models)
    return {
        models: configured.filter(model => model !== '*'),
        hasWildcard: configured.includes('*')
    }
}

function safeUrl(value) {
    if (typeof value !== 'string' || !value) return ''
    try {
        const url = new URL(value)
        url.username = ''
        url.password = ''
        url.search = ''
        url.hash = ''
        return url.toString()
    } catch {
        return value.split(/[?#]/, 1)[0]
    }
}

function secretFingerprint(value) {
    if (typeof value !== 'string' || value.length === 0) return ''
    return createHash('sha256').update(value).digest('hex')
}

function stableObject(value) {
    if (Array.isArray(value)) return value.map(stableObject)
    if (!isRecord(value)) return value
    const result = Object.create(null)
    for (const key of Object.keys(value).sort()) result[key] = stableObject(value[key])
    return result
}

/** Fingerprint only non-secret routing/configuration facts; never persist raw credentials. */
export function getChannelConfigSignature(channel) {
    const apiKeys = Array.isArray(channel?.apiKeys)
        ? channel.apiKeys.map(key => ({
              enabled: typeof key === 'string' ? true : key?.enabled !== false,
              fingerprint: secretFingerprint(typeof key === 'string' ? key : key?.key)
          }))
        : []
    const safeConfig = {
        id: typeof channel?.id === 'string' ? channel.id : '',
        name: typeof channel?.name === 'string' ? channel.name : '',
        adapterType: typeof channel?.adapterType === 'string' ? channel.adapterType : '',
        enabled: channel?.enabled !== false,
        apiKeyFingerprint: secretFingerprint(channel?.apiKey),
        models: normalizeModelIds(channel?.models),
        baseUrls: normalizeModelIds(
            (Array.isArray(channel?.baseUrls) ? channel.baseUrls : [channel?.baseUrl]).map(safeUrl)
        ),
        selectedBaseUrlIndex: Number.isInteger(channel?.selectedBaseUrlIndex) ? channel.selectedBaseUrlIndex : null,
        modelMapping: stableObject(channel?.overrides?.modelMapping || {}),
        apiInterface: typeof channel?.apiInterface === 'string' ? channel.apiInterface : '',
        chatPath: safeUrl(channel?.chatPath || ''),
        responsePath: safeUrl(channel?.responsePath || ''),
        advancedFingerprint: secretFingerprint(JSON.stringify(stableObject(channel?.advanced || {}))),
        customHeadersFingerprint: secretFingerprint(JSON.stringify(stableObject(channel?.customHeaders || {}))),
        headersTemplateFingerprint: secretFingerprint(channel?.headersTemplate || ''),
        requestBodyTemplateFingerprint: secretFingerprint(channel?.requestBodyTemplate || ''),
        apiKeys
    }
    return createHash('sha256').update(JSON.stringify(safeConfig)).digest('hex')
}

/**
 * Run IDs are bounded client tokens. The latest accepted run owns model tickets;
 * recent run history and sortable timestamps prevent stale runs/tasks from replacing it.
 */
export function isValidHealthRunId(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_HEALTH_RUN_ID_LENGTH) return false
    return SORTABLE_RUN_ID.test(value) || FRONTEND_SORTABLE_RUN_ID.test(value)
}

function isSortableHealthRunId(runId) {
    return typeof runId === 'string' && SORTABLE_RUN_ID.test(runId)
}

function runOrder(runId) {
    if (isSortableHealthRunId(runId)) {
        return { issuedAt: Number.parseInt(runId.slice(0, runId.indexOf('-')), 36), sequence: 0 }
    }
    const frontendMatch = typeof runId === 'string' ? runId.match(FRONTEND_SORTABLE_RUN_ID) : null
    if (!frontendMatch) return null
    return {
        issuedAt: Number.parseInt(frontendMatch[1], 36),
        sequence: Number.parseInt(frontendMatch[3], 36)
    }
}

function runIssuedAt(runId) {
    return runOrder(runId)?.issuedAt ?? -1
}

function runIsTooFarInFuture(runId, now) {
    const issuedAt = runIssuedAt(runId)
    return issuedAt >= 0 && issuedAt > now + MAX_FUTURE_RUN_SKEW_MS
}

let lastGeneratedAt = 0

export function createHealthRunId(now = Date.now()) {
    const issuedAt = Math.max(Math.trunc(now), lastGeneratedAt + 1, 1)
    lastGeneratedAt = issuedAt
    return `${issuedAt.toString(36)}-${randomUUID().replaceAll('-', '').slice(0, 16)}`
}

export function isRealDelegateSuccessSource({ source = 'delegate', lockChannel = false, testMode = false } = {}) {
    if (lockChannel || testMode) return false
    return !/(?:test|health.?check|health_check)/i.test(String(source || 'delegate'))
}

function cleanStoredResult(value) {
    if (!isRecord(value) || typeof value.passed !== 'boolean' || !validEpoch(value.at)) return null
    return { passed: value.passed, at: value.at }
}

function cleanLastCall(value) {
    if (!isRecord(value) || !validEpoch(value.at) || typeof value.success !== 'boolean') return null
    return { at: value.at, success: value.success }
}

function emptyEntry(signature = null) {
    return {
        signature,
        latestRunId: null,
        latestRunAt: -1,
        evidenceRunId: null,
        seenRunIds: new Set(),
        results: new Map(),
        latestTaskByModel: new Map(),
        lastSuccessAt: null,
        lastCall: null
    }
}

function decodeState(stored) {
    const entries = new Map()
    if (stored === null) return entries
    if (!isRecord(stored) || stored.version !== STORAGE_VERSION || !isRecord(stored.channels)) {
        throw new Error('Invalid channel display health state schema')
    }

    for (const [channelId, value] of Object.entries(stored.channels).slice(0, MAX_CHANNELS)) {
        if (channelId.length === 0 || channelId.length > MAX_CHANNEL_ID_LENGTH || !isRecord(value)) continue
        const entry = emptyEntry(
            typeof value.signature === 'string' && /^[a-f0-9]{64}$/.test(value.signature) ? value.signature : null
        )
        if (typeof value.lastSuccessAt === 'number' && validEpoch(value.lastSuccessAt))
            entry.lastSuccessAt = value.lastSuccessAt
        entry.lastCall = cleanLastCall(value.lastCall)
        if (isValidHealthRunId(value.evidenceRunId)) {
            entry.evidenceRunId = value.evidenceRunId
            entry.latestRunId = value.evidenceRunId
            entry.latestRunAt = runIssuedAt(value.evidenceRunId)
            entry.seenRunIds.add(value.evidenceRunId)
        }
        if (Array.isArray(value.runHistory)) {
            for (const runId of value.runHistory.slice(-32)) {
                if (isValidHealthRunId(runId)) entry.seenRunIds.add(runId)
            }
        }
        if (isRecord(value.results)) {
            for (const [model, result] of Object.entries(value.results).slice(0, MAX_RESULTS_PER_CHANNEL)) {
                if (model.length === 0 || model.length > MAX_MODEL_ID_LENGTH) continue
                const cleaned = cleanStoredResult(result)
                if (cleaned) entry.results.set(model, cleaned)
            }
        }
        if (!entry.evidenceRunId) entry.results.clear()
        entries.set(channelId, entry)
    }
    return entries
}

function encodeState(entries) {
    const channels = Object.create(null)
    for (const [channelId, entry] of entries) {
        if (channelsCount(channels) >= MAX_CHANNELS) break
        const results = Object.create(null)
        for (const [model, result] of entry.results) results[model] = { passed: result.passed, at: result.at }
        channels[channelId] = {
            signature: entry.signature,
            evidenceRunId: entry.evidenceRunId,
            runHistory: [...entry.seenRunIds].slice(-32),
            results,
            lastSuccessAt: entry.lastSuccessAt,
            lastCall: cleanLastCall(entry.lastCall)
        }
    }
    return { version: STORAGE_VERSION, channels }
}

function channelsCount(channels) {
    return Object.keys(channels).length
}

export function buildDisplayHealth(channel, entry = null) {
    const configured = getConfiguredModelSet(channel)
    let test = null
    const signatureMatches = entry && entry.signature === getChannelConfigSignature(channel)

    if (signatureMatches && entry.evidenceRunId && entry.results instanceof Map) {
        const countedResults = []
        for (const [model, result] of entry.results) {
            if (configured.hasWildcard || configured.models.includes(model)) countedResults.push(result)
        }
        if (countedResults.length > 0) {
            const passed = countedResults.filter(result => result.passed).length
            const failed = countedResults.length - passed
            const fullCoverage =
                !configured.hasWildcard &&
                configured.models.length > 0 &&
                configured.models.every(model => entry.results.has(model))
            test = {
                passed,
                failed,
                total: configured.models.length,
                tested: countedResults.length,
                hasWildcard: configured.hasWildcard,
                fullCoverage,
                at: Math.max(...countedResults.map(result => result.at))
            }
        }
    }

    return {
        test,
        lastSuccessAt: entry?.lastSuccessAt ?? null,
        lastCall: signatureMatches ? cleanLastCall(entry.lastCall) : null
    }
}

async function readStateFile(filePath) {
    let content
    try {
        content = await fsPromises.readFile(filePath, 'utf8')
    } catch (error) {
        if (error.code === 'ENOENT') return null
        throw error
    }
    const stored = JSON.parse(content)
    if (stored === null) throw new Error('Invalid channel display health state schema')
    return stored
}

/** Persist through a private temporary file and same-directory atomic rename. */
export async function writeStateAtomically(
    filePath,
    state,
    { fs = fsPromises, randomUUID: makeUuid = randomUUID } = {}
) {
    if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) throw new Error('Health data path must be absolute')
    const directory = path.dirname(filePath)
    const temporaryPath = path.join(directory, `.${path.basename(filePath)}.${makeUuid()}.tmp`)
    let handle = null
    let failure = null

    try {
        await fs.mkdir(directory, { recursive: true, mode: 0o700 })
        handle = await fs.open(temporaryPath, 'wx', 0o600)
        await handle.writeFile(`${JSON.stringify(state)}\n`, 'utf8')
        await handle.sync?.()
        await handle.close()
        handle = null
        await fs.rename(temporaryPath, filePath)
    } catch (error) {
        failure = error
    } finally {
        if (handle) {
            try {
                await handle.close()
            } catch (error) {
                failure ||= error
            }
        }
        try {
            await fs.unlink(temporaryPath)
        } catch (error) {
            if (error.code !== 'ENOENT') failure ||= error
        }
    }
    if (failure) throw failure
}

/**
 * In-memory display-only evidence with debounced, atomic JSON persistence.
 * The injected IO object is { read(filePath), write(filePath, state) } for offline tests.
 */
export class ChannelDisplayHealthStore {
    constructor({
        getFilePath,
        filePath,
        io = {},
        now = Date.now,
        scheduleFlush,
        flushDelayMs = FLUSH_DELAY_MS,
        logger = console
    } = {}) {
        this.getFilePath = typeof getFilePath === 'function' ? getFilePath : () => filePath
        this.readState = typeof io.read === 'function' ? io.read : readStateFile
        this.writeState =
            typeof io.write === 'function' ? io.write : (target, state) => writeStateAtomically(target, state)
        this.now = typeof now === 'function' ? now : Date.now
        this.scheduleFlush =
            typeof scheduleFlush === 'function' ? scheduleFlush : (callback, delay) => setTimeout(callback, delay)
        this.flushDelayMs = flushDelayMs
        this.logger = logger
        this.entries = new Map()
        this.pendingCalls = new Map()
        this.pendingMutations = []
        this.loadPromise = null
        this.loaded = false
        this.loadError = null
        this.dirty = false
        this.flushTimer = null
        this.writePromise = null
        this.taskSequence = 0
    }

    isValidRunId(value) {
        return isValidHealthRunId(value)
    }

    _storagePath() {
        const filePath = this.getFilePath()
        if (typeof filePath !== 'string' || !path.isAbsolute(filePath)) {
            throw new Error('Channel display health data directory is not initialized or absolute')
        }
        return filePath
    }

    async _ensureLoaded() {
        if (this.loaded) return
        if (this.loadPromise) return this.loadPromise

        const filePath = this._storagePath()
        this.loadPromise = (async () => {
            let stored = null
            try {
                stored = await this.readState(filePath)
                this.entries = decodeState(stored)
            } catch (error) {
                this.loadError = error
                this.entries = new Map()
                this.logger?.warn?.('[ChannelDisplayHealth] 读取展示状态失败，使用空状态:', error.message)
            }
            this.loaded = true
            this._applyPendingMutations()
        })()
        return this.loadPromise
    }

    _applyPendingMutations() {
        const mutations = this.pendingMutations.splice(0)
        for (const mutation of mutations) mutation()
        for (const [id, pending] of this.pendingCalls) this._mergeCalls(id, pending)
        this.pendingCalls.clear()
    }

    _entryForChannel(channel, signature = getChannelConfigSignature(channel)) {
        if (!channel || typeof channel.id !== 'string' || !channel.id || channel.id.length > MAX_CHANNEL_ID_LENGTH) {
            throw new TypeError('A valid channel object is required for health evidence')
        }
        let entry = this.entries.get(channel.id)
        if (!entry) {
            entry = emptyEntry(signature)
            this.entries.set(channel.id, entry)
            return entry
        }
        if (entry.signature === null) {
            entry.signature = signature
            this._markDirty()
            return entry
        }
        if (entry.signature !== signature) {
            entry.signature = signature
            entry.latestRunId = null
            entry.latestRunAt = -1
            entry.evidenceRunId = null
            entry.results.clear()
            entry.latestTaskByModel.clear()
            entry.lastSuccessAt = null
            entry.lastCall = null
            this._markDirty()
        }
        return entry
    }

    _mergeCalls(id, { signature, lastCall, lastSuccessAt }) {
        const entry = this._entryForChannel({ id }, signature)
        if (lastSuccessAt !== null && (entry.lastSuccessAt === null || lastSuccessAt > entry.lastSuccessAt)) {
            entry.lastSuccessAt = lastSuccessAt
            this._markDirty()
        }
        // Legacy records have a success timestamp but no evidence of the most recent outcome.
        if (lastCall.at >= (entry.lastCall?.at ?? entry.lastSuccessAt ?? 0)) {
            entry.lastCall = lastCall
            this._markDirty()
        }
        return true
    }

    _markDirty() {
        if (this.loadError) return
        this.dirty = true
        if (this.flushTimer) return
        const timer = this.scheduleFlush(() => {
            this.flushTimer = null
            this.flush().catch(error =>
                this.logger?.warn?.('[ChannelDisplayHealth] 异步保存展示状态失败:', error.message)
            )
        }, this.flushDelayMs)
        this.flushTimer = timer || null
        this.flushTimer?.unref?.()
    }

    async flush() {
        await this._ensureLoaded()
        if (this.loadError) throw this.loadError
        if (this.writePromise) {
            await this.writePromise
            if (this.dirty) return this.flush()
            return
        }
        if (!this.dirty) return

        const filePath = this._storagePath()
        const snapshot = encodeState(this.entries)
        this.dirty = false
        this.writePromise = Promise.resolve().then(() => this.writeState(filePath, snapshot))
        try {
            await this.writePromise
        } catch (error) {
            this.dirty = true
            throw error
        } finally {
            this.writePromise = null
        }
        if (this.dirty) await this.flush()
    }

    async beginHealthRun(channel, healthRunId) {
        await this._ensureLoaded()
        if (healthRunId !== undefined && !isValidHealthRunId(healthRunId)) {
            throw new TypeError('healthRunId must be a bounded safe run ID')
        }
        const now = this.now()
        const runId = healthRunId === undefined ? createHealthRunId(now) : healthRunId
        const runAt = runIssuedAt(runId)
        const incomingOrder = runOrder(runId)
        const entry = this._entryForChannel(channel)
        const configured = getConfiguredModelSet(channel)

        // Recover persisted/in-memory ownership from a client clock beyond the finite skew window.
        // Keep prior results until this replacement run records its first real result.
        if (entry.latestRunId && runIsTooFarInFuture(entry.latestRunId, now)) {
            entry.latestRunId = null
            entry.latestRunAt = -1
            entry.latestTaskByModel.clear()
        }
        if (!entry.latestRunId && entry.evidenceRunId && !runIsTooFarInFuture(entry.evidenceRunId, now)) {
            entry.latestRunId = entry.evidenceRunId
            entry.latestRunAt = runIssuedAt(entry.evidenceRunId)
        }

        // A skewed display ID suppresses only evidence ownership, not the real test request.
        let accepted = !runIsTooFarInFuture(runId, now)
        if (accepted && entry.latestRunId) {
            if (runId === entry.latestRunId || entry.seenRunIds.has(runId)) {
                accepted = runId === entry.latestRunId
            } else {
                const currentOrder = runOrder(entry.latestRunId)
                const isOlderOrEqual =
                    !incomingOrder ||
                    !currentOrder ||
                    incomingOrder.issuedAt < currentOrder.issuedAt ||
                    (incomingOrder.issuedAt === currentOrder.issuedAt &&
                        incomingOrder.sequence <= currentOrder.sequence)
                if (isOlderOrEqual) {
                    accepted = false
                } else {
                    entry.seenRunIds.add(entry.latestRunId)
                    entry.latestRunId = runId
                    entry.latestRunAt = runAt
                    entry.latestTaskByModel.clear()
                }
            }
        } else if (accepted) {
            entry.latestRunId = runId
            entry.latestRunAt = runAt
        }
        if (accepted) {
            entry.seenRunIds.add(runId)
            if (entry.seenRunIds.size > 32) entry.seenRunIds.delete(entry.seenRunIds.values().next().value)
        }

        const run = {
            accepted,
            healthRunId: runId,
            beginModel: model => {
                if (!accepted || entry.latestRunId !== runId || typeof model !== 'string') return null
                const normalizedModel = model.trim()
                if (!normalizedModel || normalizedModel.length > MAX_MODEL_ID_LENGTH) return null
                if (!configured.hasWildcard && !configured.models.includes(normalizedModel)) return null
                const sequence = ++this.taskSequence
                entry.latestTaskByModel.set(normalizedModel, sequence)
                return { model: normalizedModel, sequence, runId, signature: entry.signature }
            },
            recordResult: (ticket, result = {}) => {
                if (!accepted || !ticket || !isRecord(result) || typeof result.success !== 'boolean') return false
                if (
                    ticket.runId !== runId ||
                    ticket.signature !== entry.signature ||
                    entry.latestRunId !== runId ||
                    entry.latestTaskByModel.get(ticket.model) !== ticket.sequence ||
                    getChannelConfigSignature(channel) !== ticket.signature
                ) {
                    return false
                }
                if (entry.evidenceRunId !== runId) {
                    entry.evidenceRunId = runId
                    entry.results.clear()
                }
                const completedAt = validEpoch(result.completedAt) ? result.completedAt : this.now()
                entry.results.set(ticket.model, { passed: result.success, at: completedAt })
                this._markDirty()
                return true
            }
        }
        return run
    }

    async recordTestResult(channel, { healthRunId, model, success, completedAt } = {}) {
        const run = await this.beginHealthRun(channel, healthRunId)
        const ticket = run.beginModel(model)
        if (!ticket) return false
        return run.recordResult(ticket, { success, completedAt })
    }

    recordRealDelegateSuccess(channel, at = this.now()) {
        return this._recordRealCall(channel, at, true)
    }

    recordRealDelegateFailure(channel, at = this.now()) {
        return this._recordRealCall(channel, at, false)
    }

    _recordRealCall(channel, at, success) {
        const id = channel?.id
        if (!validEpoch(at) || typeof id !== 'string' || !id || id.length > MAX_CHANNEL_ID_LENGTH) return false
        const signature = getChannelConfigSignature(channel)
        const call = { signature, lastCall: { at, success }, lastSuccessAt: success ? at : null }
        if (this.loaded) return this._mergeCalls(id, call)
        // Keep only the latest outcome and latest success per configuration, not the mutable channel.
        const previous = this.pendingCalls.get(id)
        if (previous?.signature === signature) {
            if (previous.lastCall.at > at) call.lastCall = previous.lastCall
            if ((previous.lastSuccessAt ?? -1) > (call.lastSuccessAt ?? -1)) call.lastSuccessAt = previous.lastSuccessAt
        }
        this.pendingCalls.set(id, call)
        this._ensureLoaded().catch(error =>
            this.logger?.warn?.('[ChannelDisplayHealth] 延迟加载展示状态失败:', error.message)
        )
        return true
    }

    async getDisplayHealth(channel) {
        await this._ensureLoaded()
        const entry = this._entryForChannel(channel)
        return buildDisplayHealth(channel, entry)
    }

    async reconcileChannels(channels) {
        await this._ensureLoaded()
        const channelList = Array.isArray(channels) ? channels : []
        const ids = new Set(
            channelList
                .map(item => (typeof item === 'string' ? item : item?.id))
                .filter(id => typeof id === 'string' && id && id.length <= MAX_CHANNEL_ID_LENGTH)
        )
        for (const channelId of this.entries.keys()) {
            if (!ids.has(channelId)) {
                this.entries.delete(channelId)
                this._markDirty()
            }
        }
        for (const channel of channelList) {
            if (isRecord(channel) && typeof channel.id === 'string') this._entryForChannel(channel)
        }
    }

    invalidate(channelId, channel = null) {
        const mutation = () => {
            const entry = this.entries.get(channelId)
            if (!entry) return
            if (channel && typeof channel.id === 'string') entry.signature = getChannelConfigSignature(channel)
            entry.latestRunId = null
            entry.latestRunAt = -1
            entry.evidenceRunId = null
            entry.results.clear()
            entry.latestTaskByModel.clear()
            entry.lastSuccessAt = null
            entry.lastCall = null
            this._markDirty()
        }
        if (this.loaded) {
            mutation()
            return Promise.resolve(true)
        }
        this.pendingCalls.delete(channelId)
        this.pendingMutations.push(mutation)
        return this._ensureLoaded().then(() => true)
    }

    deleteChannel(channelId) {
        const mutation = () => {
            if (this.entries.delete(channelId)) this._markDirty()
        }
        if (this.loaded) {
            mutation()
            return Promise.resolve(true)
        }
        this.pendingCalls.delete(channelId)
        this.pendingMutations.push(mutation)
        return this._ensureLoaded().then(() => true)
    }
}
