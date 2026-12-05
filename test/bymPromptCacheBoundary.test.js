import assert from 'node:assert/strict'
import test from 'node:test'
import { createBymFixture, event, text, system, background, user } from './support/bymPromptCacheFixture.js'

for (const stream of [false, true]) {
    test(`BYM keeps the complete persona/knowledge boundary stable while every per-turn source changes (stream=${stream})`, async () => {
        const f = createBymFixture({
            settings: { 'memory.enabled': true, 'memory.groupContext.enabled': true },
            history: [user('SELECTED_HISTORY')]
        })
        for (const suffix of ['A', 'B']) {
            f.state.memories = [{ id: 1, category: 'preference', content: `MEMORY_${suffix}`, confidence: 0.8 }]
            f.state.groupMemory = {
                userInfo: [`GROUP_MEMORY_${suffix}`],
                topics: [`TOPIC_${suffix}`],
                relations: [`RELATION_${suffix}`]
            }
            f.state.graph = `GRAPH_${suffix}`
            f.state.skill = `SKILL_${suffix}`
            f.state.tag = `\nTAG_${suffix}`
            await f.send({
                mode: 'bym',
                prefixPersona: 'FIXED_BYM_PERSONA',
                stream,
                message: `CURRENT_${suffix}`,
                event: event(`SENDER_${suffix}`),
                dynamicContext: `ROLLING_${suffix}`
            })
        }
        const [a, b] = f.wires
        assert.equal(
            system(a),
            system(b),
            'changing sender/memory/background must not change any complete system message'
        )
        for (const payload of [a, b]) {
            assert.ok(system(payload).includes('FIXED_BYM_PERSONA'))
            assert.equal(
                system(payload).split('STATIC_PERSONA').length - 1,
                1,
                'literal prefix must not resolve to default preset'
            )
            assert.ok(system(payload).includes('STATIC_KNOWLEDGE'))
            assert.ok(system(payload).includes('【本轮群聊背景】'))
            assert.ok(system(payload).includes('最后'))
            assert.equal(background(payload).length, 1)
            const suffix = payload === a ? 'A' : 'B'
            for (const marker of [
                'MEMORY',
                'GROUP_MEMORY',
                'TOPIC',
                'RELATION',
                'GRAPH',
                'SKILL',
                'TAG',
                'ROLLING',
                'SENDER'
            ]) {
                assert.ok(
                    text(background(payload)[0]).includes(`${marker}_${suffix}`),
                    `${marker} must reach final background`
                )
                assert.ok(!system(payload).includes(`${marker}_${suffix}`), `${marker} must not enter system`)
            }
            assert.ok(text(payload.input.at(-1)).includes(`[SENDER_${suffix}(SENDER_${suffix})]`))
            assert.ok(text(payload.input.at(-1)).includes(`CURRENT_${suffix}`))
            assert.ok(JSON.stringify(payload).includes('SELECTED_HISTORY'))
            assert.ok(
                payload.input.indexOf(background(payload)[0]) <
                    payload.input.findIndex(x => x !== background(payload)[0] && text(x).includes('SELECTED_HISTORY'))
            )
            assert.ok(!Object.hasOwn(payload, 'transientContextMessages'))
            assert.ok(!Object.hasOwn(payload, 'bymCacheTrace'))
        }
        assert.equal(f.reads.length, 0, 'first turn must retain upstream prebuiltHistory contract')
        assert.ok(f.safety.memoryAccessUpdates > 0, 'real memory rendering must execute with UPDATE intercepted')
        assert.equal(f.safety.blockedImports, 0)
        assert.ok(f.saves.every(({ message }) => !JSON.stringify(message).includes('【本轮群聊背景】')))
        assert.equal(f.root, new URL('../', import.meta.url).pathname, 'execute the source tree containing this test')
    })
}

test('BYM fixed background guidance is present even with no dynamic material', async () => {
    const f = createBymFixture()
    await f.send({ mode: 'bym', groupId: null, event: null, skipPersona: true })
    const emptySystem = system(f.wires.at(-1))
    await f.send({ mode: 'bym', groupId: null, event: null, skipPersona: true, dynamicContext: 'ONLY_DYNAMIC' })
    assert.equal(system(f.wires.at(-1)), emptySystem)
    assert.ok(emptySystem.includes('【本轮群聊背景】'))
    assert.ok(emptySystem.includes('不是额外'))
    assert.equal(background(f.wires.at(-1)).length, 1)
})

for (const promptConfig of [
    null,
    { mode: 'inherit', prefix: 'CHANNEL_PREFIX', suffix: 'CHANNEL_SUFFIX' },
    { mode: 'replace', override: 'CHANNEL_OVERRIDE TAG_DEFINITION', target: 'instructions' }
]) {
    test(`BYM retains channel routing/override and nonpersistent background (${promptConfig?.mode || 'default'})`, async () => {
        const f = createBymFixture({ channel: { systemPromptConfig: promptConfig } })
        f.state.tag = '\nTAG_ROUTED'
        await f.send({ mode: 'bym', dynamicContext: 'ROUTED_DYNAMIC' })
        const payload = f.wires[0]
        assert.equal(background(payload).length, 1)
        assert.ok(text(background(payload)[0]).includes('TAG_ROUTED'))
        assert.ok(text(background(payload)[0]).includes('ROUTED_DYNAMIC'))
        if (promptConfig?.mode === 'replace') {
            assert.ok(payload.instructions.includes('CHANNEL_OVERRIDE'))
            assert.ok(!system(payload).includes('STATIC_PERSONA'))
        } else {
            assert.ok(system(payload).includes('STATIC_PERSONA'))
            if (promptConfig) assert.ok(system(payload).includes('CHANNEL_PREFIX'))
        }
        assert.ok(system(payload).includes('【本轮群聊背景】'))
    })
}

for (const stream of [false, true]) {
    test(`ordinary group chat keeps the full system stable and sends current context separately (stream=${stream})`, async () => {
        const f = createBymFixture({
            directStream: stream,
            channel: { systemPromptConfig: { mode: 'inherit', prefix: 'PREFIX', suffix: 'SUFFIX' } },
            settings: {
                'memory.enabled': true,
                'memory.groupContext.enabled': true,
                'context.autoContext.maxHistoryMessages': 1
            }
        })
        for (const suffix of ['A', 'B']) {
            f.state.history = [
                user('OUTSIDE_HISTORY_WINDOW'),
                {
                    ...user(`HISTORY_${suffix}`),
                    id: `history-${suffix}`,
                    sender: { user_id: 'OTHER', card: 'Other Member' }
                }
            ]
            f.state.memories = [{ id: 1, category: 'preference', content: `MEMORY_${suffix}`, confidence: 0.8 }]
            f.state.groupMemory = {
                userInfo: [`GROUP_MEMORY_${suffix}`],
                topics: [`TOPIC_${suffix}`],
                relations: [`RELATION_${suffix}`]
            }
            f.state.graph = `GRAPH_${suffix}`
            f.state.skill = `SKILL_${suffix}`
            f.state.tag = `\nTAG_${suffix}`
            await f.send({
                groupId: null,
                stream,
                message: `CURRENT_${suffix}`,
                event: { ...event(`SENDER_${suffix}`), group_name: `ROOM_${suffix}` },
                dynamicContext: `DYNAMIC_${suffix}`
            })
        }

        assert.equal(f.wires.length, 2)
        assert.equal(system(f.wires[0]), system(f.wires[1]), 'full system must not vary with turn context')
        for (const [index, suffix] of ['A', 'B'].entries()) {
            const payload = f.wires[index]
            assert.match(system(payload), /PREFIX.*STATIC_PERSONA/s)
            assert.match(system(payload), /STATIC_KNOWLEDGE.*SUFFIX/s)
            assert.match(system(payload), /【本轮群聊背景】.*最后/s)
            assert.equal(background(payload).length, 1)
            const [info, history, current] = payload.input.filter(item => item.role === 'user')
            assert.equal(info, background(payload)[0])
            assert.equal(text(history), `[Other Member(OTHER)]: HISTORY_${suffix}`)
            assert.equal(text(current), `[SENDER_${suffix}(SENDER_${suffix})]: CURRENT_${suffix}`)
            assert.equal(payload.input.at(-1), current)
            for (const marker of [
                'MEMORY',
                'GROUP_MEMORY',
                'TOPIC',
                'RELATION',
                'GRAPH',
                'SKILL',
                'TAG',
                'DYNAMIC',
                'SENDER',
                'ROOM',
                'HISTORY'
            ]) {
                assert.ok(text(info).includes(`${marker}_${suffix}`), `${marker} must reach the background`)
                assert.ok(!system(payload).includes(`${marker}_${suffix}`), `${marker} must stay out of the system`)
            }
            assert.match(text(info), /当前焦点.*"kind":"background"/s)
            assert.ok(!JSON.stringify(payload).includes('OUTSIDE_HISTORY_WINDOW'))
            assert.ok(!Object.hasOwn(payload, 'transientContextMessages'))
        }
        assert.equal(f.saves.filter(({ message }) => message.role === 'user').length, stream ? 0 : 2)
        assert.ok(f.saves.every(({ message }) => !JSON.stringify(message).includes('【本轮群聊背景】')))
        assert.equal(f.logs.length, 0)
    })
}

test('BYM direct stream carries the tool pair selected by ChatService', async () => {
    const id = 'call_selected_history'
    const f = createBymFixture({
        directStream: true,
        history: [
            user('EARLIER_QUESTION'),
            {
                role: 'assistant',
                content: [],
                toolCalls: [{ id, type: 'function', function: { name: 'fixture_tool', arguments: '{}' } }]
            },
            {
                role: 'tool',
                content: [{ type: 'tool', name: 'fixture_tool', tool_call_id: id, content: 'HISTORICAL_TOOL_RESULT' }]
            }
        ]
    })
    await f.send({ mode: 'bym', source: 'bym', stream: true, dynamicContext: 'STREAM_BACKGROUND' })
    assert.equal(f.wires.length, 1)
    const [wire] = f.wires
    assert.match(text(background(wire)[0]), /STREAM_BACKGROUND/)
    const [call, result, current] = wire.input.slice(-3)
    assert.equal(call.type, 'function_call')
    assert.equal(result.type, 'function_call_output')
    assert.equal(call.call_id, result.call_id)
    assert.match(JSON.stringify(result), /HISTORICAL_TOOL_RESULT/)
    assert.match(text(current), /CURRENT/)
    assert.equal(f.saves.length, 0)
})

for (const success of [true, false]) {
    test(`ordinary group background reaches the SDK but not usage details (success=${success})`, async () => {
        const f = createBymFixture({ settings: { 'memory.enabled': true }, history: [user('RETAINED_HISTORY')] })
        const privateMemory = 'SYNTHETIC_PRIVATE_MEMORY_FOR_USAGE_BOUNDARY'
        const question = '【本轮群聊背景】\nA real user question, not injected context'
        f.state.systemPrompt = 'STATIC_PERSONA '.repeat(50)
        f.state.memories = [{ id: 1, category: 'preference', content: privateMemory, confidence: 0.8 }]
        if (!success)
            f.state.provider = () => {
                throw new Error('synthetic provider rejection')
            }

        const send = f.send({ message: question, skipStats: false, debugMode: true })
        if (success) {
            const result = await send
            assert.equal(result.debugInfo.request.messagesCount, 4)
            assert.equal(result.debugInfo.request.messagesStructure.length, 4)
            assert.ok(!result.debugInfo.request.systemPromptFull.includes(privateMemory))
        } else {
            await assert.rejects(send, /synthetic provider rejection/)
        }

        assert.ok(f.wires.length > 0)
        for (const payload of f.wires) {
            assert.ok(system(payload).length > 500)
            assert.ok(!system(payload).includes(privateMemory))
            assert.equal(background(payload).length, 1)
            assert.ok(text(background(payload)[0]).includes(privateMemory))
            assert.ok(text(payload.input.at(-1)).includes(question))
        }
        assert.equal(f.apiStats.length, 1)
        assert.ok(
            f.apiStats[0].messages.some(message => text(message).includes(privateMemory)),
            'token estimation input'
        )
        const [row] = f.apiStats
        assert.ok(!JSON.stringify(row.request).includes(privateMemory), 'transient memory reached request details')
        assert.deepEqual(
            Array.from(row.request.messages, message => message.role),
            ['system', 'user', 'user']
        )
        assert.ok(text(row.request.messages[1]).includes('RETAINED_HISTORY'))
        assert.ok(text(row.request.messages[2]).includes(question))
        assert.equal(row.success, success)
        // Unstructured errors can contain request data and are not copied to usage details.
        if (!success) assert.equal(row.error, '模型请求失败')
    })
}

for (const [label, options, sender] of [
    ['private chat', { groupId: null, event: { user_id: 'private_user' } }, null],
    ['memory', { source: 'memory' }, 'SENDER_A'],
    // NLSchedulerService passes a group ID and mode='chat' but no event or source.
    ['scheduler', { event: undefined, mode: 'chat' }, '用户fixture-user']
]) {
    test(`${label} preserves dynamicContext and personal tags in the resolved system`, async () => {
        const f = createBymFixture({
            channel: { systemPromptConfig: { mode: 'inherit', prefix: 'PREFIX', suffix: 'SUFFIX' } }
        })
        f.state.tag = '\nNORMAL_TAG'
        f.state.skill = 'NORMAL_SKILL'
        await f.send({ ...options, dynamicContext: 'NORMAL_DYNAMIC' })
        const payload = f.wires[0]
        for (const marker of ['NORMAL_DYNAMIC', 'NORMAL_TAG', 'NORMAL_SKILL', 'PREFIX', 'SUFFIX']) {
            assert.ok(system(payload).includes(marker), marker)
        }
        if (sender) assert.ok(system(payload).includes(sender))
        else assert.ok(!system(payload).includes('当前对话环境'))
        assert.ok(f.resolverStates[0].alternate.includes('NORMAL_DYNAMIC'))
        assert.ok(f.resolverStates[0].alternate.includes('NORMAL_TAG'))
        assert.equal(background(payload).length, 0)
        assert.ok(!system(payload).includes('【本轮群聊背景】'))
        assert.equal(f.logs.length, 0)
    })
}

test('ordinary group chat honors global override of context collected before it', async () => {
    const f = createBymFixture({
        settings: {
            'memory.enabled': true,
            'context.globalPromptMode': 'override',
            'context.globalSystemPrompt': 'GLOBAL_OVERRIDE'
        }
    })
    f.state.memories = [{ id: 1, category: 'preference', content: 'SUPPRESSED_MEMORY', confidence: 0.8 }]
    f.state.graph = 'SUPPRESSED_GRAPH'
    f.state.skill = 'POST_OVERRIDE_SKILL'
    await f.send({ dynamicContext: 'POST_OVERRIDE_DYNAMIC' })
    const payload = f.wires[0]
    assert.match(system(payload), /^GLOBAL_OVERRIDE/)
    assert.doesNotMatch(JSON.stringify(payload), /SUPPRESSED_MEMORY|SUPPRESSED_GRAPH|STATIC_PERSONA|STATIC_KNOWLEDGE/)
    assert.equal(background(payload).length, 1)
    assert.match(text(background(payload)[0]), /POST_OVERRIDE_SKILL.*POST_OVERRIDE_DYNAMIC/s)
})

const replacePrompt = { mode: 'replace', override: 'CHANNEL_OVERRIDE', target: 'instructions' }
const disablePrompt = { mode: 'disable' }
const inheritPrompt = { mode: 'inherit', suffix: 'INHERIT_SUFFIX' }
for (const [initial, reserve] of [
    [inheritPrompt, replacePrompt],
    [inheritPrompt, disablePrompt],
    [disablePrompt, inheritPrompt]
]) {
    test(`ordinary group chat reselects its background per attempt (${initial.mode} -> ${reserve.mode})`, async () => {
        const f = createBymFixture({
            channel: { systemPromptConfig: initial },
            alternativeChannels: [
                {
                    id: 'reserve',
                    name: 'Reserve',
                    adapterType: 'openai',
                    apiInterface: 'responses',
                    models: ['reserve-model'],
                    systemPromptConfig: reserve
                }
            ],
            settings: { 'llm.fallback': { enabled: true, models: ['reserve-model'], maxRetries: 1, emptyRetries: 0 } }
        })
        f.state.provider = ({ model }) => {
            if (model === 'fixture-model') throw new Error('synthetic provider failure')
            return f.response()
        }
        f.state.skill = 'CHANNEL_TEST_SKILL'
        f.state.tag = '\nCHANNEL_TEST_TAG'
        await f.send({ dynamicContext: 'CHANNEL_TEST_DYNAMIC' })

        assert.deepEqual(
            f.wires.map(payload => payload.model),
            ['fixture-model', 'fixture-model', 'reserve-model']
        )
        for (const payload of f.wires) {
            const mode = (payload.model === 'reserve-model' ? reserve : initial).mode
            const wireSystem = system(payload)
            assert.ok(!wireSystem.includes('CHANNEL_TEST_DYNAMIC'))
            if (mode === 'inherit') {
                assert.match(wireSystem, /STATIC_PERSONA.*INHERIT_SUFFIX/s)
                assert.equal(background(payload).length, 1)
                assert.match(text(background(payload)[0]), /CHANNEL_TEST_SKILL.*CHANNEL_TEST_DYNAMIC/s)
                if (initial.mode === 'inherit') assert.match(text(background(payload)[0]), /CHANNEL_TEST_TAG/)
            } else {
                assert.equal(wireSystem, mode === 'replace' ? 'CHANNEL_OVERRIDE' : '')
                assert.equal(background(payload).length, 0)
                assert.doesNotMatch(
                    JSON.stringify(payload),
                    /CHANNEL_TEST_SKILL|CHANNEL_TEST_DYNAMIC|CHANNEL_TEST_TAG|当前焦点/
                )
            }
            assert.match(text(payload.input.at(-1)), /CURRENT/)
        }
    })
}

for (const disableHistoryRead of [false, true]) {
    test(`internal options survive create and inject background once without persistence (skipHistory=${disableHistoryRead})`, async () => {
        const f = createBymFixture({ history: [user('OLD_HISTORY')] })
        const transient = [user('【本轮群聊背景】\nDIRECT_BACKGROUND')]
        const options = {
            model: 'fixture-model',
            conversationId: 'offline-direct',
            parentMessageId: 'parent',
            systemOverride: 'SYSTEM',
            transientContextMessages: transient,
            prebuiltHistory: [user('SELECTED')],
            historyLimit: 3,
            disableHistoryRead
        }
        const created = f.SendMessageOption.create(options)
        assert.deepEqual(created.transientContextMessages, transient)
        assert.equal(f.SendMessageOption.create(created), created)
        await f.realClient.sendMessage(user('CURRENT_FIRST'), created)
        assert.equal(background(f.wires[0]).length, 1)
        assert.equal(JSON.stringify(f.wires[0]).includes('SELECTED'), !disableHistoryRead)
        assert.equal(f.reads.length, 0)
        await f.realClient.sendMessage(undefined, created)
        assert.equal(background(f.wires[1]).length, 1)
        assert.equal(f.reads.length, disableHistoryRead ? 0 : 1)
        if (!disableHistoryRead) assert.equal(f.reads[0][2], 3, 'continuation limit must not expand')
        assert.ok(f.saves.every(({ message }) => !JSON.stringify(message).includes('DIRECT_BACKGROUND')))
        assert.equal(transient.length, 1)
        assert.equal(created.prebuiltHistory.length, 1)
    })
}

test('skipHistory in ChatService still sends BYM background but not selected history', async () => {
    const f = createBymFixture({ history: [user('OLD_HISTORY')] })
    await f.send({ mode: 'bym', skipHistory: true, dynamicContext: 'SKIP_HISTORY_DYNAMIC' })
    assert.equal(background(f.wires[0]).length, 1)
    assert.ok(text(background(f.wires[0])[0]).includes('SKIP_HISTORY_DYNAMIC'))
    assert.ok(!JSON.stringify(f.wires[0]).includes('OLD_HISTORY'))
    assert.equal(f.selectedReads.length, 0)
    assert.equal(f.reads.length, 0)
})

function toolFixture(options = {}) {
    const tools = [
        { name: 'fixture_tool', description: 'Offline fixture', inputSchema: { type: 'object', properties: {} } }
    ]
    const f = createBymFixture({ ...options, tools })
    f.state.provider = (_payload, index) => {
        const round = (index - 1) % 4
        return round < 3
            ? f.response([
                  {
                      type: 'function_call',
                      call_id: `call_${index}`,
                      name: 'fixture_tool',
                      arguments: JSON.stringify({ round })
                  }
              ])
            : f.response()
    }
    f.realClient.executeToolCalls = async calls => ({
        toolCallResults: calls.map(call => ({
            type: 'tool',
            tool_call_id: call.id,
            name: 'fixture_tool',
            content: 'TOOL_RESULT',
            result: 'TOOL_RESULT'
        })),
        toolCallLogs: []
    })
    return f
}

test('ordinary group chat retains the actual reply target through capped tool continuation', async () => {
    const f = toolFixture({
        settings: { 'context.autoContext.maxHistoryMessages': 2 },
        history: [user('PREVIOUS_TURN')]
    })
    await f.send({ message: 'CURRENT_TOOL_REQUEST', dynamicContext: 'TOOL_BACKGROUND' })

    assert.equal(f.wires.length, 4)
    assert.ok(JSON.stringify(f.wires[0]).includes('PREVIOUS_TURN'))
    assert.ok(f.reads.every(args => args[2] === 2))
    for (const [index, payload] of f.wires.entries()) {
        assert.equal(background(payload).length, 1)
        assert.match(text(background(payload)[0]), /TOOL_BACKGROUND/)
        assert.equal(payload.tools[0].name, 'fixture_tool')
        const users = payload.input.filter(item => item.role === 'user' && item !== background(payload)[0])
        assert.equal(text(users.at(-1)), '[SENDER_A(SENDER_A)]: CURRENT_TOOL_REQUEST')
        if (index > 0) {
            assert.equal(users.length, 1)
            const [call, result] = payload.input.slice(-2)
            assert.equal(call.type, 'function_call')
            assert.equal(result.type, 'function_call_output')
            assert.equal(result.call_id, call.call_id)
        }
    }
    assert.equal(f.saves.filter(({ message }) => message.role === 'user').length, 1)
    assert.ok(f.saves.every(({ message }) => !JSON.stringify(message).includes('TOOL_BACKGROUND')))
})

for (const stream of [false, true]) {
    test(`ordinary group chat without history keeps only current tool exchanges (stream=${stream})`, async () => {
        const f = toolFixture({
            settings: { 'context.groupContextSharing': false },
            history: [user('PREVIOUS_TURN')]
        })
        await f.send({ message: 'CURRENT_TURN', stream })
        await f.send({ message: 'NEXT_TURN', stream })

        assert.equal(f.wires.length, 8)
        assert.equal(f.selectedReads.length, 0)
        assert.equal(f.reads.length, 0)
        assert.equal(f.saves.filter(({ message }) => message.role === 'user').length, 2)
        assert.ok(f.saves.every(({ conversationId }) => conversationId === 'group:fixture-group'))
        for (const [index, payload] of f.wires.entries()) {
            const expected = index < 4 ? 'CURRENT_TURN' : 'NEXT_TURN'
            assert.equal(background(payload).length, 1)
            assert.deepEqual(
                payload.input.filter(item => item.role === 'user' && item !== background(payload)[0]).map(text),
                [expected]
            )
            const calls = payload.input.filter(item => item.type === 'function_call')
            const results = payload.input.filter(item => item.type === 'function_call_output')
            assert.equal(calls.length, index % 4)
            assert.deepEqual(
                calls.map(call => call.call_id),
                results.map(result => result.call_id)
            )
            assert.ok(results.every(result => result.output === 'TOOL_RESULT'))
        }
    })

    for (const historyLimit of [3, 9]) {
        for (const skipHistory of [false, true]) {
            test(`BYM retains the original target through three real tool rounds (stream=${stream}, limit=${historyLimit}, skipHistory=${skipHistory})`, async () => {
                const f = toolFixture({ settings: { 'context.autoContext.maxHistoryMessages': historyLimit } })
                const image = 'data:image/png;base64,aW1hZ2U='
                const seen = []
                const send = f.realClient._sendMessage
                f.realClient._sendMessage = async function (histories, ...args) {
                    seen.push(structuredClone(histories))
                    return send.call(this, histories, ...args)
                }
                await f.send({
                    mode: 'bym',
                    message: 'CURRENT_REQUEST',
                    images: [image],
                    dynamicContext: 'BACKGROUND_NOT_THE_TARGET',
                    event: event('CURRENT_SENDER'),
                    stream,
                    skipHistory
                })
                assert.equal(f.wires.length, 4)
                assert.equal(f.reads.length, skipHistory ? 0 : 3)
                assert.equal(f.selectedReads.length, skipHistory ? 0 : 1)
                const savedUsers = f.saves.filter(({ message }) => message.role === 'user')
                assert.equal(savedUsers.length, 1, 'the request anchor must never be saved again')
                const original = savedUsers[0].message
                for (const [index, payload] of f.wires.entries()) {
                    const targets = payload.input.filter(
                        item => item.role === 'user' && text(item).includes('CURRENT_REQUEST')
                    )
                    assert.equal(targets.length, 1, `round ${index + 1}: original target must occur exactly once`)
                    assert.equal(payload.input.filter(item => item.role === 'user').at(-1), targets[0])
                    assert.ok(text(targets[0]).includes('[CURRENT_SENDER(CURRENT_SENDER)]'))
                    assert.ok(JSON.stringify(targets[0]).includes(image), 'retain the complete multimodal request')
                    const rawTargets = seen[index].filter(item => item.id === original.id)
                    assert.equal(rawTargets.length, 1)
                    assert.deepEqual(rawTargets[0], original, 'retain id, sender, content and message metadata')
                    assert.equal(background(payload).length, 1)
                    assert.ok(payload.input.indexOf(background(payload)[0]) < payload.input.indexOf(targets[0]))
                    for (let i = 0; i < payload.input.length; i++) {
                        if (payload.input[i].type === 'function_call') {
                            assert.equal(payload.input[i + 1].type, 'function_call_output')
                            assert.equal(payload.input[i + 1].call_id, payload.input[i].call_id)
                            assert.ok(payload.input.indexOf(targets[0]) < i, 'anchor must not split tool exchanges')
                        }
                    }
                    assert.ok(Object.keys(payload).every(key => !/anchor|transient|currentRequest/i.test(key)))
                }
                for (const [index, args] of f.reads.entries()) {
                    assert.equal(args[2], historyLimit, 'never expand the history window')
                    assert.equal(args[1], 'group:fixture-group')
                    assert.equal(args[0], f.saves.filter(({ message }) => message.role === 'tool')[index].message.id)
                }
                assert.ok(
                    f.saves.every(({ message }) => !JSON.stringify(message).includes('BACKGROUND_NOT_THE_TARGET'))
                )
                assert.equal(f.safety.blockedImports, 0)
            })
        }
    }

    test(`private requests without transient background retain existing capped behavior (stream=${stream})`, async () => {
        const f = toolFixture()
        await f.send({ message: 'PRIVATE_REQUEST', stream, groupId: null, event: { user_id: 'private_user' } })
        assert.equal(f.wires.length, 4)
        assert.ok(text(f.wires[1].input.filter(item => item.role === 'user').at(-1)).includes('PRIVATE_REQUEST'))
        assert.equal(f.wires[2].input.filter(item => item.role === 'user').length, 0)
        assert.equal(f.wires[3].input.filter(item => item.role === 'user').length, 0)
        assert.ok(f.wires.every(payload => background(payload).length === 0))
        assert.ok(f.reads.every(args => args[2] === 3))
    })

    test(`reusing options starts a fresh target within and across conversations (stream=${stream})`, async () => {
        const f = toolFixture()
        const options = f.SendMessageOption.create({
            model: 'fixture-model',
            conversationId: 'request-session-a',
            prebuiltHistory: [],
            transientContextMessages: [user('【本轮群聊背景】\nDIRECT_BACKGROUND')],
            historyLimit: 3,
            stream
        })
        for (const [index, marker] of ['FIRST_TARGET', 'SECOND_TARGET', 'THIRD_TARGET'].entries()) {
            if (index === 2) {
                options.conversationId = 'request-session-b'
                options.parentMessageId = undefined
                f.state.persisted = [] // New isolated fixture conversation, not production IO.
            }
            await f.realClient.sendMessage({ ...user(marker), sender: { user_id: marker } }, options)
            const roundPayloads = f.wires.slice(index * 4, (index + 1) * 4)
            assert.equal(roundPayloads.length, 4)
            for (const payload of roundPayloads) {
                assert.equal(text(payload.input.filter(item => item.role === 'user').at(-1)), marker)
                assert.equal(payload.input.filter(item => item.role === 'user' && text(item) === marker).length, 1)
            }
            if (index > 0) assert.ok(!JSON.stringify(roundPayloads.at(-1)).includes('FIRST_TARGET'))
            assert.deepEqual(
                Object.keys(options).filter(key => /anchor|currentRequest/i.test(key)),
                []
            )
        }
        assert.equal(f.saves.filter(({ message }) => message.role === 'user').length, 3)
        assert.deepEqual(options.prebuiltHistory, [])
    })
}

for (const settings of [
    { 'context.autoContext.enabled': false },
    { 'context.groupContextSharing': false, 'context.isolation': { groupUserIsolation: true } }
]) {
    test(`history-disabled settings preserve current tools but never reread old turns (${JSON.stringify(settings)})`, async () => {
        const f = toolFixture({ settings, history: [user('OLD_HISTORY')] })
        await f.send({ message: 'CURRENT_REQUEST' })
        assert.equal(f.wires.length, 4)
        assert.equal(f.reads.length, 0)
        assert.equal(f.selectedReads.length, 0)
        for (const [index, payload] of f.wires.entries()) {
            assert.equal(background(payload).length, 1)
            const users = payload.input.filter(item => item.role === 'user' && item !== background(payload)[0])
            assert.equal(users.length, 1)
            assert.ok(text(users[0]).includes('CURRENT_REQUEST'))
            assert.ok(!JSON.stringify(payload).includes('OLD_HISTORY'))
            assert.equal(payload.input.filter(item => item.type === 'function_call_output').length, index)
        }
    })
}

test('disabling group sharing does not disable private conversation history', async () => {
    const f = createBymFixture({
        settings: { 'context.groupContextSharing': false },
        history: [user('PRIVATE_HISTORY')]
    })
    await f.send({ groupId: null, event: { user_id: 'private_user' } })
    assert.equal(f.selectedReads.length, 1)
    assert.equal(f.selectedReads[0][0], 'user:private_user')
    assert.ok(JSON.stringify(f.wires[0]).includes('PRIVATE_HISTORY'))
    assert.equal(f.finalOptions[0].disableHistoryRead, false)
})

test('ordinary chat uses the configured key for locking, history and writes', async () => {
    const f = createBymFixture({ history: [user('SELECTED_HISTORY')] })
    const qqbotEvent = { data: { group_id: 'qqbot_open_group' }, sender: { user_id: 'open_id_user' } }
    const numericEvent = { group_id: 123456, user_id: 789012 }
    const send = event => f.send({ userId: 'request-user', groupId: null, event })

    const shared = await send(qqbotEvent)
    f.settings['context.isolation'] = { groupUserIsolation: true }
    const isolated = await send(qqbotEvent)
    const numeric = await send(numericEvent)
    const privateDefault = await send({ user_id: 'open_id_user' })
    f.settings['context.isolation'].privateIsolation = false
    const privateShared = await send({ user_id: 'open_id_user' })
    const keys = [
        'group:qqbot_open_group',
        'group:qqbot_open_group:user:open_id_user',
        'group:123456:user:789012',
        'user:open_id_user',
        'private:shared'
    ]
    assert.deepEqual(
        [shared, isolated, numeric, privateDefault, privateShared].map(value => value.conversationId),
        keys
    )
    assert.deepEqual(
        f.locks,
        keys.map(key => `chat:${key}`)
    )
    assert.deepEqual(
        f.selectedReads.map(([key]) => key),
        keys
    )
    assert.deepEqual(
        f.saves.filter(({ message }) => message.role === 'user').map(row => row.conversationId),
        keys
    )
    assert.ok(f.wires.every(payload => JSON.stringify(payload).includes('SELECTED_HISTORY')))
})

test('chat reset clears only the active key and its bookkeeping', async () => {
    const f = createBymFixture()
    await f.clearHistory('open_id_user', 'qqbot_open_group')
    f.settings['context.isolation'] = { groupUserIsolation: true, privateIsolation: false }
    await f.clearHistory('open_id_user', 'qqbot_open_group')
    await f.clearHistory('open_id_user')

    const expected = key => ['marker', 'history', 'session', 'queue'].map(store => [store, key])
    const active = key => [
        ['redis', `context:${key}`],
        ['active_contexts', key]
    ]
    assert.deepEqual(f.clears, [
        ...expected('group:qqbot_open_group'),
        ['groupCache', 'qqbot_open_group'],
        ...active('group:qqbot_open_group'),
        ...expected('group:qqbot_open_group:user:open_id_user'),
        ['groupCache', 'qqbot_open_group'],
        ...active('group:qqbot_open_group:user:open_id_user'),
        ...expected('private:shared'),
        ...active('private:shared')
    ])
    assert.equal(f.safety.blockedImports, 0)
})

test('error cleanup uses the failed turn key even when settings change during the call', async () => {
    const f = createBymFixture({
        settings: { 'features.autoCleanOnError': { enabled: true, notifyUser: false } }
    })
    f.chatService._sendMessageImpl = async () => {
        f.settings['context.isolation'] = { groupUserIsolation: true }
        throw new Error('fixture failure')
    }
    await assert.rejects(f.send(), /fixture failure/)
    assert.deepEqual(f.locks, ['chat:group:fixture-group'])
    assert.deepEqual(f.clears, [
        ['marker', 'group:fixture-group'],
        ['history', 'group:fixture-group'],
        ['session', 'group:fixture-group'],
        ['queue', 'group:fixture-group'],
        ['groupCache', 'fixture-group'],
        ['redis', 'context:group:fixture-group'],
        ['active_contexts', 'group:fixture-group']
    ])
    assert.equal(f.safety.blockedImports, 0)
})

test('transient request snapshots resist adapter mutation without changing caller data', async () => {
    const f = toolFixture()
    const message = {
        ...user('UNMODIFIED_TARGET'),
        sender: { user_id: 'UNMODIFIED_SENDER' },
        timestamp: 123,
        source_type: 'group'
    }
    message.content.push({ type: 'image_url', image_url: { url: 'data:image/png;base64,aW1hZ2U=' } })
    const options = f.SendMessageOption.create({
        model: 'fixture-model',
        conversationId: 'snapshot-session',
        prebuiltHistory: [user('UNMODIFIED_HISTORY')],
        transientContextMessages: [user('【本轮群聊背景】\nUNMODIFIED_BACKGROUND')],
        historyLimit: 3
    })
    const before = structuredClone({
        message,
        history: options.prebuiltHistory,
        background: options.transientContextMessages
    })
    const seen = []
    const send = f.realClient._sendMessage
    f.realClient._sendMessage = async function (histories, ...args) {
        seen.push(structuredClone(histories))
        const response = await send.call(this, histories, ...args)
        for (const item of histories.filter(item => item.role === 'user')) {
            item.content[0].text = 'ADAPTER_MUTATION'
            if (item.sender) item.sender.user_id = 'ADAPTER_MUTATION'
            const image = item.content.find(part => part.image_url)
            if (image) image.image_url.url = 'data:image/png;base64,changed'
        }
        return response
    }
    await f.realClient.sendMessage(message, options)
    assert.deepEqual(
        { message, history: options.prebuiltHistory, background: options.transientContextMessages },
        before
    )
    const saved = f.saves.filter(({ message }) => message.role === 'user')
    assert.equal(saved.length, 1)
    const { id, parentId, ...savedMessage } = saved[0].message
    assert.deepEqual(savedMessage, before.message)
    for (const histories of seen) {
        const target = histories.filter(item => item.id === id)
        assert.equal(target.length, 1, 'fresh anchor copy must survive every recursive adapter call')
        assert.deepEqual(target[0], saved[0].message)
    }
})

test('real tool recursion rereads the capped parent chain with background before, never between, call/results', async () => {
    const tools = [
        { name: 'fixture_tool', description: 'Offline fixture', inputSchema: { type: 'object', properties: {} } }
    ]
    const f = createBymFixture({ history: [user('OLD_HISTORY')], tools })
    f.state.provider = (_payload, index) =>
        index < 3
            ? f.response([{ type: 'function_call', call_id: `call_${index}`, name: 'fixture_tool', arguments: '{}' }])
            : f.response()
    // Only actual external tool execution is mocked; tracking, save, reread and recursion are real.
    f.realClient.executeToolCalls = async calls => ({
        toolCallResults: calls.map(call => ({
            type: 'tool',
            tool_call_id: call.id,
            name: 'fixture_tool',
            content: 'TOOL_RESULT',
            result: 'TOOL_RESULT'
        })),
        toolCallLogs: []
    })
    await f.send({ mode: 'bym', dynamicContext: 'TOOL_BACKGROUND' })
    assert.equal(f.wires.length, 3)
    assert.equal(f.reads.length, 2)
    for (const args of f.reads) assert.equal(args[2], 3)
    for (const payload of f.wires) {
        assert.equal(background(payload).length, 1)
        const firstCall = payload.input.findIndex(item => item.type === 'function_call')
        if (firstCall >= 0) {
            assert.ok(payload.input.indexOf(background(payload)[0]) < firstCall)
            for (let i = firstCall; i < payload.input.length; i++) {
                if (payload.input[i].type === 'function_call') {
                    assert.equal(payload.input[i + 1].type, 'function_call_output')
                    assert.equal(payload.input[i + 1].call_id, payload.input[i].call_id)
                }
            }
        }
    }
    assert.ok(f.saves.every(({ message }) => !JSON.stringify(message).includes('TOOL_BACKGROUND')))
    assert.equal(f.finalOptions[0].prebuiltHistory.length, 1)
})
