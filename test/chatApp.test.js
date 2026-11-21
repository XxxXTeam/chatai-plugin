import test from 'node:test'
import assert from 'node:assert/strict'
import { register } from 'node:module'

// Keep application I/O offline while exercising Chat, the platform adapter and segmented sending together.
const stubs = {
    '../config/config.js': 'export default { get: key => globalThis.chatAppFixture.config[key] }',
    '../apps/Commands.js': 'export const isDebugEnabled = () => false',
    '../apps/GroupEvents.js': 'export const cacheGroupMessage = () => {}',
    '../apps/EmojiThief.js': 'export const emojiThiefService = { tryTrigger: () => null }',
    '../src/utils/messageParser.js': `
        export const segment = {}
        export const buildEventTextWithAt = event => event.msg
        export const parseUserMessage = event => ({ content: [{ type: 'text', text: event.msg }] })
    `,
    '../src/core/utils/logger.js': 'export const chatLogger = globalThis.logger',
    '../src/services/media/RenderService.js': 'export const renderService = {}',
    '../src/services/llm/ChatService.js': `
        export const chatService = {
            resolveConversation: ({ event }) => ({
                userId: String(event.user_id),
                groupId: event.group_id ?? null
            }),
            sendMessage: options => ({
                ...globalThis.chatAppFixture.sendMessage(options),
                conversationId: options.groupId ? 'group:' + options.groupId : 'user:' + options.userId
            })
        }
    `,
    '../src/services/storage/MemoryManager.js': 'export const memoryManager = { collectGroupMessage() {} }',
    '../src/services/stats/StatsService.js': 'export const statsService = { recordMessage() {} }',
    '../src/services/scope/ScopeManager.js': `
        export const ensureScopeManager = () => ({
            getGroupSettings: id => ({ settings: globalThis.chatAppFixture.groups[id] })
        })
    `,
    '../src/mcp/McpManager.js': 'export const mcpManager = { setToolContext() {} }',
    '../src/core/utils/toolAdapter.js': 'export const setToolContext = () => {}',
    '../src/services/llm/ConversationTracker.js':
        'export const conversationTracker = { init() {}, isEnabled: () => false }',
    '../src/services/llm/ContextManager.js': 'export const contextManager = { getConversationId: id => id }',
    '../src/services/tools/ToolApprovalService.js':
        'export const toolApprovalService = { resolveApproval: () => ({}) }',
    '../src/services/preset/PresetManager.js': 'export const presetManager = {}',
    '../src/services/ErrorNotifier.js': 'export const errorNotifier = { notify: error => { throw error } }'
}
const loader = `
    let stubs
    export function initialize(data) { stubs = data }
    export function load(url, context, nextLoad) {
        if (Object.hasOwn(stubs, url)) return { format: 'module', source: stubs[url], shortCircuit: true }
        return nextLoad(url, context)
    }
`
register(`data:text/javascript,${encodeURIComponent(loader)}`, {
    data: Object.fromEntries(
        Object.entries(stubs).map(([path, source]) => [new URL(path, import.meta.url).href, source])
    )
})

globalThis.plugin = class {}
globalThis.logger = { debug() {} }
globalThis.chatAppFixture = {
    config: {
        'basic.showThinkingMessage': false,
        'render.mathFormula': false,
        trigger: {
            private: { enabled: true, mode: 'always' },
            group: { enabled: true, at: true },
            prefixes: ['#chat'],
            prefixPersonas: [{ prefix: '#role', preset: 'global-role' }]
        }
    },
    groups: {
        101: {
            triggerMode: 'all',
            customPrefix: '#local',
            prefixPersonas: [
                { prefix: '#role', preset: 'local-role' },
                { prefix: '  ', preset: 'invalid-role' },
                { prefix: '#群管理面板', preset: 'reserved-role' }
            ]
        },
        102: { triggerMode: 'at', customPrefix: '#local' },
        103: { triggerMode: 'prefix', customPrefix: '#local', listMode: 'blacklist', blacklist: ['1'] }
    }
}

const { Chat } = await import('../apps/chat.js')
const { StandardBotApi } = await import('../src/core/platform/index.js')

test('Chat keeps hash filtering scoped to effective prefixes and reserves management commands', async () => {
    const chat = new Chat()
    const accepted = []
    chat.processChat = (message, options) => {
        accepted.push({ message, ...options })
        return true
    }
    const handle = (msg, group_id, atBot = false) => {
        chat.e = { user_id: '1', group_id, isGroup: Boolean(group_id), msg, atBot }
        return chat.handleMessage()
    }

    assert.equal(await handle('#local hello', '101'), true)
    assert.equal(await handle('#role hello', '101'), true)
    assert.deepEqual(accepted, [
        { message: 'hello', persona: undefined, isPersonaPrefix: false },
        { message: 'hello', persona: 'local-role', isPersonaPrefix: true }
    ])
    assert.equal(await handle('#ordinary', '101', true), false)
    assert.equal(await handle('#群管理面板', '101', true), false)
    assert.equal(await handle('#local hello', '102', true), false)
    assert.equal(await handle('#local hello', '103'), false)
    assert.equal(await handle('#local hello', undefined), false)
})

test('Chat falls back to text only when the platform reports a failed forward', async t => {
    t.mock.method(globalThis, 'setTimeout', callback => queueMicrotask(callback))
    const text = 'offline response content '.repeat(25).trimEnd()
    globalThis.chatAppFixture.sendMessage = () => ({ response: [{ type: 'text', text }] })
    const chat = new Chat()
    chat.e = { user_id: '1', msg: 'hello' }
    const sent = []
    chat.reply = async message => {
        sent.push(message)
        return { message_id: `id-${sent.length}` }
    }
    for (const success of [false, true]) {
        sent.length = 0
        const forward = t.mock.method(StandardBotApi.prototype, 'sendForward', async () => ({ success }))
        assert.equal(await chat.processChat(chat.e.msg), true)
        assert.equal(forward.mock.callCount(), 1)
        forward.mock.restore()
        if (success) {
            assert.deepEqual(sent, [])
        } else {
            assert.ok(sent.length > 1)
            assert.equal(sent.join('').replace(/\s/g, ''), text.replace(/\s/g, ''))
        }
    }
})
