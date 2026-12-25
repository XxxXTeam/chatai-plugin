import './support/bymOfflinePreload.mjs'
import assert from 'node:assert/strict'
import test from 'node:test'
import config from '../config/config.js'
import { chatLogger } from '../src/core/utils/logger.js'
import { ContextManager } from '../src/services/llm/ContextManager.js'
import { LlmService } from '../src/services/llm/LlmService.js'
import { channelManager } from '../src/services/llm/ChannelManager.js'
import { databaseService } from '../src/services/storage/DatabaseService.js'
import { statsService } from '../src/services/stats/StatsService.js'
import { usageStats } from '../src/services/stats/UsageStats.js'
import { telemetryService } from '../src/services/telemetry/index.js'

const id = 'group:123:fixture'
const model = 'summary-model'
const messages = Array.from({ length: 6 }, () => ({ role: 'user', content: 'PRIVATE_DIALOG'.repeat(6) }))

// Exercise the scheduler/compressor, real delegator and stats mapper; replace only external boundaries.
function fixture(t, outcome) {
    t.mock.method(chatLogger, 'error', () => {})
    const rows = []
    const sends = []
    const context = new ContextManager()
    const channels = ['A', 'B'].map(name => ({ id: name, name, models: [model], apiKey: 'PRIVATE_CREDENTIAL' }))
    const settings = {
        'llm.fallback': { maxRetries: 1, retryDelay: 1, emptyRetries: 0, enableKeyRotation: false },
        'context.autoSummarize': { enabled: true, model, maxMessagesBefore: 1, retainMessagesAfterSummary: 1 },
        context: { preserveRecentMessages: 1 }
    }
    t.mock.method(config, 'get', key => settings[key])
    const initialized = databaseService.initialized
    databaseService.initialized = true
    t.after(() => { databaseService.initialized = initialized })
    t.mock.method(databaseService, 'getConversations', () => [{ id, messageCount: messages.length, updatedAt: 1 }])
    t.mock.method(databaseService, 'getConversationSummarySnapshot', () => messages)
    t.mock.method(databaseService, 'mapRowToMessage', row => row)
    t.mock.method(databaseService, 'commitConversationSummary', () => {
        if (outcome === 'write-error') throw new Error('write failed')
        return outcome !== 'conflict'
    })
    for (const method of ['init', 'startRequest', 'endRequest', 'reportError', 'reportSuccess', 'resetChannelError', 'reportKeySuccess']) {
        t.mock.method(channelManager, method, () => {})
    }
    t.mock.method(channelManager, 'getAvailableChannels', () => channels)
    t.mock.method(channelManager, 'getActualModel', () => ({ actualModel: model }))
    t.mock.method(channelManager, 'getCurrentBaseUrl', () => null)
    t.mock.method(channelManager, 'getChannelKey', channel => ({ key: channel.apiKey, keyIndex: -1 }))
    const client = channel => ({
        _channelInfo: { channel },
        async sendMessage(message, options) {
            sends.push([channel.id, options.disableHistorySave, options.stream, rows.length])
            if (channel.id === 'A' || outcome === 'failure') {
                throw Object.assign(new Error(message.content[0].text + channel.apiKey), { status: 400 })
            }
            return {
                model: 'reported',
                contents:
                    outcome === 'unusable'
                        ? [{ type: 'image', image: 'PRIVATE_IMAGE' }]
                        : [{ type: 'text', text: outcome === 'empty' ? '  ' : 'PRIVATE_SUMMARY' }],
                usage: { prompt_tokens: 42, completion_tokens: 7 }
            }
        }
    })
    t.mock.method(LlmService, 'getChatClient', async () => client(channels[0]))
    t.mock.method(LlmService, 'createClient', async ({ channel }) => client(channel))
    t.mock.method(statsService, '_updateModelStats', () => {})
    t.mock.method(telemetryService, 'recordUsage', () => {})
    t.mock.method(usageStats, 'record', async row => rows.push(row))
    if (outcome === 'stats-error') {
        t.mock.method(statsService, 'recordApiCall', async () => { throw new Error('stats failed') })
    }
    return { rows, sends, context }
}

for (const source of ['context-summarize', 'context-compress']) {
    const auto = source === 'context-summarize'
    const cases = ['success', 'failure', 'empty', 'unusable', 'stats-error', ...(auto ? ['conflict', 'write-error'] : [])]
    for (const outcome of cases) {
        test(`${source}: ${outcome} settles once after retries and channel switch`, async t => {
            const { rows, sends, context } = fixture(t, outcome)
            const success = !['failure', 'empty', 'unusable'].includes(outcome)
            if (auto) {
                await context.runAutoSummarize()
                assert.equal(context.sessionStates.has(id), success && !['conflict', 'write-error'].includes(outcome))
                assert.equal(databaseService.commitConversationSummary.mock.callCount(), Number(success))
            } else {
                const result = await context.compressMessages(id, messages, { model })
                assert.equal(Boolean(result[0].metadata?.compressed), success)
                assert.equal(result.at(-1), messages.at(-1))
            }
            const route = outcome === 'failure' ? ['A', 'A', 'B', 'B'] : ['A', 'A', 'B']
            assert.deepEqual(sends, route.map(name => [name, true, undefined, 0]))
            if (outcome === 'stats-error') {
                assert.equal(statsService.recordApiCall.mock.callCount(), 1)
                return
            }
            assert.equal(rows.length, 1)
            const [row] = rows
            assert.deepEqual([row.source, row.stream, row.success, row.groupId], [source, false, success, '123'])
            assert.deepEqual([row.channelId, row.previousChannelId, row.channelSwitched], ['B', 'A', true])
            assert.equal(row.retryCount, outcome === 'failure' ? 2 : 1)
            assert.match(row.switchChain[1], /^重试: A/)
            assert.match(row.switchChain[2], /^渠道切换: A->B/)
            assert.match(row.switchChain.at(-1), success ? /^成功: B/ : /^失败: B/)
            if (!success) assert.ok(row.error)
            if (outcome === 'unusable') assert.match(row.switchChain.at(-1), /无可用回复/)
            if (outcome !== 'failure') {
                assert.deepEqual([row.reportedModel, row.inputTokens, row.outputTokens], ['reported', 42, 7])
            }
            assert.doesNotMatch(JSON.stringify(row), /PRIVATE_|对话记录/)
        })
    }
}
