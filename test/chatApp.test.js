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
    '../src/services/preset/PresetManager.js': 'export const presetManager = {}'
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
const { default: config } = await import('../config/config.js')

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

const providerEcho = 'fixture-tool-response-marker'
const stackEcho = 'fixture-error-stack-marker'

for (const isGroup of [true, false]) {
    test(`tool call debug forwarding retains only safe metadata in ${isGroup ? 'groups' : 'private chat'}`, async t => {
        const chat = new Chat()
        chat.e = { group_id: isGroup ? 'fixture-debug-group' : undefined, user_id: 'fixture-debug-user' }
        const forward = t.mock.method(StandardBotApi.prototype, 'sendForward', async () => ({ success: true }))
        const toolCalls = [
            { name: providerEcho, args: { text: 'fixture-raw-args' }, resultPreview: 'fixture-result', success: false },
            { name: 'fixture-known-tool', duration: 17, success: true }
        ]
        await chat.sendDebugInfo({ toolCalls }, [])
        assert.equal(forward.mock.callCount(), 1)
        const sent = JSON.stringify(forward.mock.calls[0].arguments[0].nodes)
        for (const marker of [providerEcho, 'fixture-raw-args', 'fixture-result']) {
            assert.equal(sent.includes(marker), !isGroup)
        }
        assert.match(sent, /duration/)
        assert.match(sent, /success/)
    })
}

function failedChat(t, { isGroup, includeDetail = true }) {
    const error = Object.assign(new Error(`400 upstream rejected tool result: ${providerEcho}`), { status: 400 })
    error.stack += `\n${stackEcho}`
    globalThis.chatAppFixture.sendMessage = () => {
        throw error
    }
    const get = config.get.bind(config)
    t.mock.method(config, 'get', key => {
        if (key === 'errorNotify') {
            return {
                enabled: true,
                includeDetail,
                cooldown: -1,
                targets: [
                    { type: 'group', id: 'fixture-ops-group' },
                    { type: 'user', id: 'fixture-operator' },
                    { type: 'master' }
                ]
            }
        }
        if (key === 'admin.masterQQ') return ['fixture-admin']
        return get(key)
    })
    const group = t.mock.method(StandardBotApi.prototype, 'sendGroup', async () => {})
    const privateSend = t.mock.method(StandardBotApi.prototype, 'sendPrivate', async () => {})
    let resolveForward
    const forward = new Promise(resolve => {
        resolveForward = resolve
    })
    t.mock.method(StandardBotApi.prototype, 'sendForward', async payload => resolveForward(payload))
    const chat = new Chat()
    chat.e = { isGroup, group_id: isGroup ? 'fixture-chat-group' : undefined, user_id: 'fixture-user', msg: 'fixture' }
    chat.reply = t.mock.fn()
    return { chat, forward, group, privateSend }
}

for (const isGroup of [true, false]) {
    test(`failed ${isGroup ? 'group' : 'private'} chat renders error diagnostics with the correct visibility`, async t => {
        const { chat, forward } = failedChat(t, { isGroup })
        assert.equal(await chat.processChat('fixture debug'), true)
        const payload = await forward
        assert.equal(payload.groupId, chat.e.group_id)
        assert.equal(payload.userId, isGroup ? null : chat.e.user_id)
        const contents = JSON.stringify(payload.nodes)
        assert.match(contents, /错误信息/)
        assert.equal(contents.includes(providerEcho), !isGroup)
        assert.equal(contents.includes(stackEcho), !isGroup)
    })
}

for (const includeDetail of [true, false]) {
    test(`failed chat notifies groups without detail and operators according to config (${includeDetail})`, async t => {
        const { chat, group, privateSend } = failedChat(t, { isGroup: !includeDetail, includeDetail })
        assert.equal(await chat.processChat('fixture'), true)
        assert.equal(chat.reply.mock.callCount(), 0)
        const [[groupId, publicMessage]] = group.mock.calls.map(call => call.arguments)
        assert.equal(groupId, 'fixture-ops-group')
        assert.match(publicMessage, /API 错误通知/)
        assert.doesNotMatch(publicMessage, /详情:|fixture-tool-response-marker|fixture-error-stack-marker/)
        const privateMessages = privateSend.mock.calls.map(call => call.arguments)
        assert.deepEqual(
            privateMessages.map(([id]) => id),
            ['fixture-operator', 'fixture-admin']
        )
        for (const [, privateMessage] of privateMessages) {
            assert.match(privateMessage, /API 错误通知/)
            assert.equal(privateMessage.includes(providerEcho), includeDetail)
            assert.ok(!privateMessage.includes(stackEcho))
        }
    })
}
