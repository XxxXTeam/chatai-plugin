import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { runInNewContext } from 'node:vm'
import { isQQBotInstance, StandardBotApi, StandardMessage } from '../src/core/platform/index.js'
import { getProactiveGroupOptions, ProactiveChatService } from '../src/services/group/ProactiveChatService.js'

function fixture(t, options = {}) {
    let time = new Date(2026, 10, 21, 12).getTime()
    let id = 0
    const bot = {}
    const config = {
        enabled: true,
        baseProbability: 1,
        maxProbability: 1,
        minMessagesBeforeTrigger: 2,
        cooldownMinutes: 0,
        ...options
    }
    const trigger = {}
    const group = { proactiveChatEnabled: true }
    const sends = []
    const generations = []
    const service = new ProactiveChatService({
        getConfig: () => config,
        getTrigger: () => trigger,
        getSettings: async gid => (gid === 'group' ? group : undefined),
        generate: async input => {
            generations.push(input)
            return ' reply '
        },
        send: async input => {
            sends.push(input)
            return { success: true }
        },
        now: () => time,
        random: () => 0
    })
    t.after(() => clearTimeout(service.timer))
    return {
        bot,
        group,
        trigger,
        config,
        sends,
        generations,
        service,
        setTime: (hour, minute = 0, day = 21) => {
            time = new Date(2026, 10, day, hour, minute).getTime()
        },
        observe: overrides =>
            service.observe({
                bot,
                botId: 'bot',
                groupId: 'group',
                userId: 'user',
                messageId: String(++id),
                timestamp: time,
                text: 'group message',
                ...overrides
            }),
        poll: () => service.poll()
    }
}

test('only boolean opt-in creates a timer and missing groups are silent', async t => {
    const f = fixture(t)
    await f.observe({ groupId: 'missing' })
    for (const disabled of [undefined, false, 'true', 1]) {
        f.group.proactiveChatEnabled = disabled
        await f.observe()
        assert.equal(f.service.timer, null)
    }
    f.group.proactiveChatEnabled = true
    f.config.enabled = false
    await f.observe()
    assert.equal(f.service.timer, null)
    f.config.enabled = true
    await f.observe()
    const timer = f.service.timer
    assert.ok(timer)
    await f.observe()
    assert.equal(f.service.timer, timer)
    await f.poll()
    assert.deepEqual(f.sends, [{ bot: f.bot, groupId: 'group', text: 'reply' }])
    await f.poll()
    assert.equal(f.generations.length, 1)
})

test('messages are recent, deduplicated, allowed and bound to the same account', async t => {
    const f = fixture(t, { enabledGroups: ['group'] })
    f.group.listMode = 'blacklist'
    f.group.blacklist = [123]
    f.trigger.whitelistUsers = ['user', 'bot', 123]
    await f.observe({ messageId: 'same' })
    await f.observe({ messageId: 'same' })
    await f.observe({ userId: 'bot' })
    await f.observe({ userId: '123' })
    await f.observe({ userId: 'excluded' })
    await f.observe({ botId: 'other', bot: {} })
    await f.observe({ timestamp: 1 })
    await f.poll()
    assert.equal(f.generations.length, 0)
    await f.observe({ text: 'second' })
    await f.poll()
    assert.deepEqual(
        f.generations[0].messages.map(row => row.text),
        ['group message', 'second']
    )
    assert.equal(f.sends[0].bot, f.bot)
})

test('quiet hours and group active hours span midnight', async t => {
    const f = fixture(t, { quietHoursStart: 23, quietHoursEnd: 1 })
    Object.assign(f.group, { proactiveChatTimeStart: 21, proactiveChatTimeEnd: 3 })
    f.setTime(23, 59)
    await f.observe()
    await f.observe()
    await f.poll()
    f.setTime(0, 59, 22)
    await f.poll()
    assert.equal(f.generations.length, 0)
    f.setTime(1, 0, 22)
    await f.poll()
    assert.equal(f.sends.length, 1)
    f.setTime(3, 0, 22)
    await f.observe()
    await f.observe()
    await f.poll()
    assert.equal(f.sends.length, 1)
})

test('cooldown uses seconds per group and daily count rolls over at local midnight', async t => {
    const f = fixture(t, { quietHoursStart: 0, quietHoursEnd: 0, minMessagesBeforeTrigger: 1 })
    Object.assign(f.group, {
        proactiveChatCooldown: 120,
        proactiveChatMaxDaily: 1,
        proactiveChatTimeStart: 20,
        proactiveChatTimeEnd: 5
    })
    f.setTime(23, 59)
    await f.observe()
    await f.poll()
    f.setTime(0, 0, 22)
    await f.observe()
    await f.poll()
    assert.equal(f.sends.length, 1)
    f.setTime(0, 1, 22)
    await f.poll()
    assert.equal(f.sends.length, 2)
    f.setTime(0, 5, 22)
    await f.observe()
    await f.poll()
    assert.equal(f.sends.length, 2)
    assert.equal(getProactiveGroupOptions({ cooldownMinutes: 7 }).cooldown, 420)
    assert.equal(getProactiveGroupOptions({ cooldownMinutes: 7 }, { proactiveChatCooldown: 30 }).cooldown, 30)
})

for (const revoke of [
    [
        'global gate',
        f => {
            f.config.enabled = false
        }
    ],
    [
        'group gate',
        f => {
            f.group.proactiveChatEnabled = false
        }
    ],
    [
        'group list',
        f => {
            f.config.blacklistGroups = ['group']
        }
    ],
    [
        'user list',
        f => {
            f.trigger.blacklistUsers = ['user']
        }
    ],
    [
        'quiet hours',
        f => {
            f.config.quietHoursStart = 12
            f.config.quietHoursEnd = 13
        }
    ],
    [
        'context gate',
        f => {
            f.config.useGroupContext = false
        }
    ]
]) {
    test(`in-flight generation is single-flight and rechecks ${revoke[0]}`, async t => {
        const f = fixture(t)
        const begun = Promise.withResolvers()
        const pending = Promise.withResolvers()
        let calls = 0
        f.service.generate = () => {
            calls++
            begun.resolve()
            return pending.promise
        }
        await f.observe()
        await f.observe()
        const first = f.poll()
        await begun.promise
        await f.poll()
        assert.equal(calls, 1)
        revoke[1](f)
        pending.resolve('reply')
        await first
        assert.equal(f.sends.length, 0)
    })
}

test('a rejected transport result neither consumes the daily quota nor retries old input', async t => {
    const f = fixture(t, { maxDailyMessages: 1, minMessagesBeforeTrigger: 1 })
    const send = f.service.send
    f.service.send = async () => ({ success: false })
    await f.observe()
    await f.poll()
    f.service.send = send
    await f.poll()
    assert.equal(f.generations.length, 1)
    await f.observe()
    await f.poll()
    assert.equal(f.sends.length, 1)
})

test('BYM event wiring sends textual payload through the observed bot, with no event reply or tools', async t => {
    const time = new Date(2026, 10, 21, 12).getTime()
    const config = { enabled: true, minMessagesBeforeTrigger: 1, baseProbability: 1, cooldownMinutes: 0 }
    const requests = []
    const sends = []
    let service
    let response = { contents: [{ type: 'text', text: 'literal [CQ:at,qq=all]' }] }
    const LlmService = {
        getModel: () => 'model',
        getChatClient: async options => ({
            _channelInfo: { model: options.model },
            sendMessageWithHistory: async (messages, request) => {
                requests.push(structuredClone({ options, messages, request }))
                return response
            }
        })
    }
    const source = readFileSync(new URL('../apps/bym.js', import.meta.url), 'utf8')
        .replace(/^import[\s\S]*?from\s+['"][^'"]+['"]\s*$/gm, '')
        .replace('export class bym', 'class bym')
        .replace("await import('../src/services/llm/LlmService.js')", '({ LlmService: fakeLlmService })')
    const Bym = runInNewContext(`${source}\n;bym`, {
        ProactiveChatService: class extends ProactiveChatService {
            constructor(options) {
                super({ ...options, now: () => time, random: () => 0, onError: assert.fail })
                service = this
            }
        },
        config: {
            get: key =>
                key === 'proactiveChat' ? config : key === 'proactiveChat.enabled' ? config.enabled : undefined
        },
        plugin: class {},
        isSelfMessage: e => e.user_id === e.self_id,
        isMessageProcessed: () => true,
        ensureScopeManager: async () => ({
            getGroupSettings: async () => ({ settings: { proactiveChatEnabled: true } })
        }),
        cleanCQCode: value => value,
        buildEventTextWithAt: e => e.msg,
        Date,
        fakeLlmService: LlmService,
        StandardBotApi,
        StandardMessage,
        isQQBotInstance
    })
    t.after(() => clearTimeout(service.timer))
    const bot = {
        uin: 'bot',
        adapter: { name: 'napcat' },
        pickGroup(groupId) {
            assert.equal(String(groupId), '1234')
            return {
                sendMsg: async payload => {
                    sends.push(payload)
                    return { message_id: 'sent' }
                }
            }
        }
    }
    const bym = new Bym()
    async function receive(overrides) {
        bym.e = {
            isGroup: true,
            group_id: '1234',
            bot,
            self_id: 'bot',
            user_id: 'member',
            time: time / 1000,
            msg: 'current group text',
            message_id: 'one',
            reply: () => assert.fail('event reply must not run'),
            ...overrides
        }
        await bym.bym()
        await new Promise(resolve => setImmediate(resolve))
        await service.poll()
    }
    await receive({ bot: { ...bot, adapter: { id: 'QQBot' } } })
    await receive({ user_id: 'bot' })
    assert.equal(requests.length, 0)
    await receive({})
    assert.equal(requests[0].options.enforceGroupChannelPolicy, true)
    assert.equal(requests[0].messages[0].content[0].text.includes('current group text'), true)
    assert.equal(requests[0].request.toolChoice.type, 'none')
    assert.equal(sends.length, 1)
    assert.equal(sends[0].length, 1)
    assert.equal(sends[0][0].type, 'text')
    assert.equal(sends[0][0].text, 'literal [CQ:at,qq=all]')
    response = { ...response, toolCalls: [{}] }
    await receive({ message_id: 'two' })
    assert.equal(requests.length, 2)
    assert.equal(sends.length, 1)
})
