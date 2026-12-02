import assert from 'node:assert/strict'
import test from 'node:test'
import Database from 'better-sqlite3'
import { createBymFixture, event } from './support/bymPromptCacheFixture.js'

const chatReply = { choices: [{ message: { role: 'assistant', content: 'OK' } }] }

function fixture(stream, channel = {}, tools = []) {
    return createBymFixture({
        settings: {
            'bym.enable': true,
            'bym.inheritPersonality': false,
            'bym.probability': 1,
            'render.mathFormula': false
        },
        channel: { apiInterface: 'chat', advanced: { streaming: { enabled: stream } }, ...channel },
        tools
    })
}

function groupEvent() {
    // A prototype method behaves like the framework object and stays out of request snapshots.
    const group = Object.create({
        getChatHistory: async () => [{ message_id: 'earlier', message: [{ type: 'text', text: 'Earlier chat' }] }]
    })
    return { ...event('fixture-user'), isGroup: true, msg: 'hello', message_id: 'current', group }
}

const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAX+XDSwAAAABJRU5ErkJggg=='
const pngUrl = `data:image/png;base64,${png}`
const qqImage = 'https://gchat.qpic.cn/fixture/image.png'
const text = text => ({ type: 'text', data: { text } })
const image = url => ({ type: 'image', data: { url } })
const forward = id => ({ type: 'forward', data: { id } })
const node = (...message) => ({ sender: { nickname: '转发者' }, message })

function forwardFixture(apiInterface = 'chat') {
    const f = fixture(true, { apiInterface }, [{ name: 'not_enabled', parameters: { type: 'object' } }])
    // The fixture routes these frames through the actual SDK's intercepted fetch, not the SDK-method doubles.
    f.state.sseFrames =
        apiInterface === 'responses'
            ? [
                  { type: 'response.output_text.delta', delta: 'OK' },
                  { type: 'response.completed', response: f.response() }
              ]
            : [{ choices: [{ delta: { content: 'OK' }, finish_reason: 'stop' }] }]
    return f
}

function forwardEvent(message, getForwardMsg, fields = {}) {
    const e = { ...groupEvent(), message, msg: '', ...fields }
    e.bot = {
        adapter: { id: 'OneBot', supportsForwardAbort: true },
        gml: new Map([[e.group_id, new Map([['12345', { card: '群名片' }]])]])
    }
    Object.setPrototypeOf(e.group, {
        async getChatHistory() {
            return [{ message_id: 'earlier', message: [text('Earlier chat '), forward('old-forward')] }]
        },
        getForwardMsg
    })
    return e
}

function wireUser(wire) {
    const { role, content } = (wire.input || wire.messages).at(-1)
    assert.equal(role, 'user')
    return typeof content === 'string'
        ? { body: content, images: [] }
        : {
              body: content.map(part => part.text || '').join(''),
              images: content.flatMap(part => (part.image_url ? [part.image_url.url || part.image_url] : []))
          }
}

test('BYM current OneBot forward reaches the provider in segment order with inline image and @', async () => {
    const f = forwardFixture('responses')
    f.settings['bym.presetMap'] = { INNER_PRESET_KEY: 'mapped' }
    f.state.presetPrompts.mapped = 'MUST_NOT_USE_FOR_FORWARDED_TEXT'
    const calls = []
    const e = forwardEvent(
        [
            text('起始 [转发消息] '),
            forward('current-forward'),
            { type: 'at', data: { qq: '12345' } },
            { type: 'node', data: { name: '内联者', uin: '24567', content: [text('内联节点正文')] } },
            text(' 末尾')
        ],
        async id => {
            calls.push(id)
            return [node(text('#ai INNER_PRESET_KEY'), image(`base64://${png}`), forward(''))]
        }
    )
    const replies = []
    assert.equal(await f.runBym(e, reply => replies.push(reply)), true)
    assert.equal(f.wires.length, 1)
    const [wire] = f.wires
    const { body, images } = wireUser(wire)
    assert.match(
        body,
        /起始 \[转发消息\].*转发者: #ai INNER_PRESET_KEY.*转发者: \[转发消息\].*@群名片.*内联者: 内联节点正文.*末尾/s
    )
    assert.deepEqual(images, [pngUrl])
    assert.deepEqual(calls, ['current-forward'])
    assert.deepEqual(f.imageFetches, [])
    assert.deepEqual(replies, ['OK'])
    assert.ok(!wire.tools?.length)
    assert.match(JSON.stringify(wire.input.slice(0, -1)), /Earlier chat \[转发消息\]/)
    assert.doesNotMatch(JSON.stringify(wire.input.slice(0, -1)), /INNER_PRESET_KEY|MUST_NOT_USE_FOR_FORWARDED_TEXT/)
    assert.deepEqual(f.parserLogs, [])
})

test('BYM regression: flattened OneBot nodes reach the provider without a lookup', async () => {
    const f = forwardFixture()
    const calls = []
    // TRSS spreads the OneBot segment's data into the event segment itself.
    const e = forwardEvent(
        [
            { type: 'node', id: 'inline-id', user_id: '24567', name: '扁平发送者', content: [text('扁平正文')] },
            { type: 'node', uin: '24568', content: [text('仅有 UIN 的正文')] }
        ],
        async id => {
            calls.push(id)
            return []
        }
    )
    assert.equal(await f.runBym(e, () => {}), true)
    assert.equal(f.wires.length, 1)
    assert.deepEqual(calls, [])
    assert.match(wireUser(f.wires[0]).body, /扁平发送者: 扁平正文.*用户24568: 仅有 UIN 的正文/s)
})

test('BYM regression: empty OneBot inline arrays do not block a forward lookup', async () => {
    const id = 'recover-forward'
    const recovered = 'OneBot 回查正文'
    const inline = '非空内联正文'
    const cases = [
        ['id only', forward(id)],
        ['data', { type: 'forward', id, data: [] }],
        ['data.nodes', { type: 'forward', data: { id, nodes: [] } }],
        ['nodes', { type: 'forward', id, nodes: [] }],
        ['data.content', { type: 'forward', data: { id, content: [] } }],
        ['content', { type: 'forward', id, content: [] }],
        ['message', { type: 'forward', id, message: [] }],
        ['data.message', { type: 'forward', data: { id, message: [] } }],
        ['flat node', { type: 'node', id, user_id: '24567', name: '发送者', content: [] }],
        ['wrapped node', { type: 'node', data: { id, uin: '24567', name: '发送者', content: [] } }],
        ['later nonempty array', { type: 'forward', id, data: { nodes: [] }, content: [node(text(inline))] }, inline]
    ]
    const results = []
    for (const [shape, segment, expectedInline] of cases) {
        const f = forwardFixture()
        const calls = []
        const e = forwardEvent([segment], async requestedId => {
            calls.push(requestedId)
            return [node(text(recovered))]
        })
        assert.equal(await f.runBym(e, () => {}), true, shape)
        assert.equal(f.wires.length, 1, shape)
        const { body } = wireUser(f.wires[0])
        results.push({ shape, hasBody: body.includes(expectedInline || recovered), calls })
    }
    assert.deepEqual(
        results,
        cases.map(([shape, , expectedInline]) => ({ shape, hasBody: true, calls: expectedInline ? [] : [id] }))
    )
})

test('BYM direct images reserve slots before a shared forward and nested image budget', async () => {
    const f = forwardFixture()
    const directImages = ['https://example.invalid/direct-1.png', 'https://example.invalid/direct-2.png']
    const nestedImage = 'https://example.invalid/nested.png'
    f.state.fetchForwardImage = async () => ({
        response: new Response('', { headers: { 'content-type': 'application/octet-stream' } }),
        buffer: Buffer.from(png, 'base64')
    })
    const nested = {
        type: 'json',
        data: JSON.stringify({ app: 'com.tencent.multimsg', meta: { detail: { resid: 'nested' } } })
    }
    const calls = []
    const e = forwardEvent([forward('outer'), forward('later'), ...directImages.map(image)], async id => {
        calls.push(id)
        switch (id) {
            case 'outer':
                return [node(nested, image(qqImage))]
            case 'nested':
                return [node(text('嵌套正文'), image(nestedImage))]
            case 'later':
                return [node(text('另一转发'), image(`${qqImage}?later`))]
        }
    })
    assert.equal(await f.runBym(e, () => {}), true)
    assert.equal(f.wires.length, 1)
    const { body, images } = wireUser(f.wires[0])
    assert.match(body, /嵌套正文.*另一转发/s)
    assert.deepEqual(images, [...directImages, pngUrl])
    assert.deepEqual(f.imageFetches, [nestedImage])
    assert.deepEqual(calls, ['outer', 'nested', 'later'])
})

test('BYM disabled images still expand forward text without downloading', async () => {
    const f = forwardFixture()
    f.settings['bym.processImage'] = false
    const e = forwardEvent([forward('text-only')], async () => [node(text('禁图时保留正文'), image(qqImage))])
    assert.equal(await f.runBym(e, () => {}), true)
    const { body, images } = wireUser(f.wires[0])
    assert.match(body, /禁图时保留正文.*\[图片\]/s)
    assert.deepEqual(images, [])
    assert.deepEqual(f.imageFetches, [])
})

test('BYM sends the image from a forward with no ordinary text or direct image', async () => {
    const f = forwardFixture()
    const calls = []
    const replies = []
    const e = forwardEvent([forward('picture-only')], async id => {
        calls.push(id)
        return [node(image(`base64://${png}`))]
    })

    assert.equal(await f.runBym(e, reply => replies.push(reply)), true, f.state.bymError?.stack)
    assert.deepEqual(calls, ['picture-only'])
    assert.deepEqual(replies, ['OK'])
    assert.equal(f.wires.length, 1)
    const { body, images } = wireUser(f.wires[0])
    assert.match(body, /转发者: \[图片\]/)
    assert.deepEqual(images, [pngUrl])
    assert.deepEqual(f.imageFetches, [])
})

test('BYM keeps placeholders on failed images and missing forwards without pulling in the quoted source', async () => {
    const f = forwardFixture()
    const nonImageUrl = 'https://example.invalid/not-an-image.png'
    f.state.fetchForwardImage = async url => {
        if (url === qqImage) throw new Error('offline download failure')
        return { response: new Response('<html>404</html>'), buffer: Buffer.from('<html>404</html>') }
    }
    const inputs = [forward('empty'), text(' / '), forward('unavailable'), text(' / '), forward('bad-image')]
    const calls = []
    const replies = []
    const e = forwardEvent(inputs, async id => {
        calls.push(id)
        if (id === 'empty') return []
        if (id === 'unavailable') throw new Error('offline protocol fixture')
        return [
            node(
                image(qqImage),
                image(nonImageUrl),
                image('file:///synthetic-local-path'),
                image('base64://base64:http://127.0.0.1/')
            )
        ]
    })
    e.source = { message: [{ type: 'forward', data: { nodes: [node(text('UNRELATED_QUOTE_TEXT'))] } }] }
    assert.equal(await f.runBym(e, reply => replies.push(reply)), true, f.state.bymError?.stack)
    assert.deepEqual(calls, ['empty', 'unavailable', 'bad-image'])
    assert.deepEqual(replies, ['OK'])
    assert.equal(f.wires.length, 1)
    const { body, images } = wireUser(f.wires[0])
    assert.match(body, /\[转发消息[^\]]*\] \/ \[转发消息\] \/ .*\[图片[^\]]*\]/s)
    assert.doesNotMatch(body, /UNRELATED_QUOTE_TEXT|synthetic-local-path/)
    assert.deepEqual(images, [])
    assert.deepEqual(f.imageFetches, [qqImage, nonImageUrl])
    assert.equal(f.safety.blockedImports, 0)
    assert.deepEqual(f.parserLogs, [])
})

test('BYM caps forward lookups across nested and sibling segments', async () => {
    const f = forwardFixture()
    const ids = ['root', 'nested', 'nested-2', 'sibling', 'overflow']
    const calls = []
    const e = forwardEvent([forward(ids[0]), forward(ids[3]), forward(ids[4]), text('保留后续正文')], async id => {
        calls.push(id)
        if (id === ids[0]) return [node(text(id), forward(ids[1]))]
        if (id === ids[1]) return [node(text(id), forward(ids[2]))]
        return [node(text(id))]
    })
    assert.equal(await f.runBym(e, () => {}), true)
    assert.match(wireUser(f.wires[0]).body, /root.*nested-2.*sibling.*\[转发消息\].*保留后续正文/s)
    assert.deepEqual(calls, ids.slice(0, 4))
})

test('BYM gates run before any forward lookup', async () => {
    const cases = [
        [{ 'bym.probability': 0, trigger: { keywords: ['INNER_TRIGGER'] } }, {}],
        [{ 'bym.enable': false }, {}],
        [{}, { atBot: true }],
        [{}, { msg: '#ai 命令' }],
        [{ 'bym.processImage': false }, { img: [qqImage] }]
    ]
    for (const [overrides, fields] of cases) {
        const f = fixture(false)
        Object.assign(f.settings, overrides)
        const calls = []
        const e = forwardEvent(
            [forward('not-triggered')],
            async id => {
                calls.push(id)
                return [node(text('INNER_TRIGGER'))]
            },
            fields
        )
        assert.equal(await f.runBym(e, () => assert.fail('unexpected reply')), false)
        assert.deepEqual(calls, [])
        assert.deepEqual(f.wires, [])
        assert.deepEqual(f.imageFetches, [])
    }
})

test('BYM ordinary input retains synchronous @ rendering and preset mapping', async () => {
    const f = fixture(false)
    f.state.jsonReply = () => chatReply
    f.settings['bym.presetMap'] = { 外层关键词: 'mapped' }
    f.state.presetPrompts.mapped = 'OUTER_PRESET_WIRE'
    const e = forwardEvent([text('外层关键词   '), { type: 'at', qq: '12345' }], () => assert.fail('unexpected lookup'))
    assert.equal(await f.runBym(e, () => {}), true)
    const [wire] = f.wires
    assert.match(wireUser(wire).body, /外层关键词 @群名片$/)
    assert.match(JSON.stringify(wire.messages.slice(0, -1)), /OUTER_PRESET_WIRE/)
})

for (const [apiInterface, payloadKey, endpoint] of [
    ['chat', 'messages', '/v1/chat/completions'],
    ['responses', 'input', '/v1/responses']
]) {
    test(`non-stream BYM ${apiInterface}: only the current provider turn sees the expanded forward`, async () => {
        const f = createBymFixture({
            settings: {
                'bym.enable': true,
                'bym.inheritPersonality': false,
                'bym.probability': 1,
                'render.mathFormula': false
            },
            channel: { apiInterface },
            readPersistedHistory: true,
            debugLogging: true
        })
        const replies = []
        const skillInputs = []
        const directImage = 'https://gchat.qpic.cn/fixture/direct.png'
        const marker = 'PRIVATE_FORWARD_BODY'
        f.state.skill = ({ message }) => {
            skillInputs.push(message)
            return ''
        }
        f.state.jsonReply = (_payload, _count, pathname) => {
            assert.equal(pathname, endpoint)
            return apiInterface === 'responses' ? f.response() : chatReply
        }
        const e = forwardEvent(
            [
                text('公开文字 '),
                { type: 'forward', data: { nodes: [node(text(marker), image(`base64://${png}`))] } },
                { type: 'at', qq: '12345' },
                image(directImage)
            ],
            () => assert.fail('unexpected inline forward lookup')
        )
        const triggered = await f.runBym(e, reply => replies.push(reply))
        assert.equal(triggered, true, f.state.bymError?.stack)
        assert.deepEqual(replies, ['OK'])
        const first = f.wires[0]
        const current = wireUser(first)
        assert.match(current.body, /^\[fixture-user\(fixture-user\)\]: 公开文字 .*PRIVATE_FORWARD_BODY.*@群名片/s)
        assert.deepEqual(current.images, [directImage, pngUrl])
        assert.doesNotMatch(JSON.stringify(first[payloadKey].slice(0, -1)), /PRIVATE_FORWARD_BODY/)
        assert.ok(!JSON.stringify(first[payloadKey].slice(0, -1)).includes(pngUrl))

        const ordinary = await f.send({ message: 'ORDINARY_FOLLOWUP' })
        assert.equal(ordinary.response[0].text, 'OK')
        assert.equal(f.wires.length, 2)
        assert.equal(f.saves.length, 4)
        assert.ok(f.saves.every(row => row.conversationId === 'group:fixture-group'))
        assert.equal(f.selectedReads.at(-1)[0], 'group:fixture-group')
        assert.match(wireUser(f.wires[1]).body, /ORDINARY_FOLLOWUP$/)
        const prior = f.wires[1][payloadKey].filter(item => item.role === 'user').at(-2)
        const replayed = wireUser({ [payloadKey]: [prior] })
        const savedMessage = f.saves[0].message
        const saved = wireUser({ [payloadKey]: [savedMessage] })
        saved.images.push(...savedMessage.content.flatMap(part => (part.image ? [part.image] : [])))
        assert.deepEqual(
            [saved, replayed].map(({ body, images }) => [body.slice(body.indexOf('公开文字')), images]),
            [saved, replayed].map(() => ['公开文字 [转发消息]@群名片[图片]', [directImage]]),
            'both persistence and the next ordinary request must retain the original placeholder and direct image'
        )
        assert.doesNotMatch(JSON.stringify([f.saves, f.wires[1]]), /PRIVATE_FORWARD_BODY|data:image/)
        assert.equal(skillInputs.length, 2)
        assert.match(skillInputs[0], /公开文字 \[转发消息\].*@群名片/)
        assert.doesNotMatch(skillInputs[0], /PRIVATE_FORWARD_BODY/)
        assert.equal(skillInputs[1], 'ORDINARY_FOLLOWUP')
        const previews = f.diagnostics.filter(line => line.includes('实际Messages内容'))
        assert.equal(previews.length, 1, 'only the ordinary request has a debug preview')
        assert.match(previews[0], /ORDINARY_FOLLOWUP/)
        assert.doesNotMatch(f.diagnostics.join('\n'), /PRIVATE_FORWARD_BODY|data:image/)
    })
}

test('non-stream BYM Responses tool continuations keep the expanded user in place without persisting it', async () => {
    const name = 'fixture_tool'
    const f = createBymFixture({
        settings: {
            'bym.enable': true,
            'bym.enableTools': true,
            'bym.inheritPersonality': false,
            'bym.probability': 1,
            'render.mathFormula': false
        },
        tools: [{ name, description: 'Fixture tool', inputSchema: { type: 'object', properties: {} } }],
        readPersistedHistory: true
    })
    f.state.jsonReply = (_payload, index) =>
        index < 3
            ? f.response([{ type: 'function_call', call_id: `call_${index}`, name, arguments: '{}' }])
            : f.response()
    const executedCalls = []
    f.realClient.executeToolCalls = async calls => {
        executedCalls.push(...calls.map(call => call.id))
        return {
            toolCallResults: calls.map(call => ({ type: 'tool', tool_call_id: call.id, name, content: 'TOOL_RESULT' })),
            toolCallLogs: []
        }
    }
    const e = forwardEvent(
        [{ type: 'forward', data: { nodes: [node(text('TOOL_FORWARD_BODY'), image(`base64://${png}`))] } }],
        () => assert.fail('unexpected inline forward lookup')
    )
    const replies = []
    assert.equal(await f.runBym(e, reply => replies.push(reply)), true, f.state.bymError?.stack)
    assert.deepEqual(replies, ['OK'])
    assert.equal(f.wires.length, 3)
    assert.deepEqual(executedCalls, ['call_1', 'call_2'])
    const expanded = wireUser(f.wires[0])
    assert.match(expanded.body, /TOOL_FORWARD_BODY/)
    assert.deepEqual(expanded.images, [pngUrl])
    for (const [index, wire] of f.wires.entries()) {
        const users = wire.input.filter(item => item.role === 'user')
        assert.equal(users.filter(item => JSON.stringify(item).includes('TOOL_FORWARD_BODY')).length, 1)
        const target = users.at(-1)
        assert.deepEqual(wireUser({ input: [target] }), expanded)
        const postedCalls = wire.input.filter(item => item.type === 'function_call').map(item => item.call_id)
        if (index === 0) assert.deepEqual(postedCalls, [])
        else assert.equal(postedCalls.at(-1), executedCalls[index - 1])
        for (const [i, item] of wire.input.entries()) {
            if (item.type !== 'function_call') continue
            assert.ok(wire.input.indexOf(target) < i)
            assert.equal(wire.input[i + 1].type, 'function_call_output')
            assert.equal(wire.input[i + 1].call_id, item.call_id)
        }
    }
    const savedUsers = f.saves.filter(({ message }) => message.role === 'user')
    assert.equal(savedUsers.length, 1)
    assert.match(wireUser({ input: [savedUsers[0].message] }).body, /\[转发消息\]$/)
    assert.doesNotMatch(JSON.stringify(f.saves), /TOOL_FORWARD_BODY|data:image/)
})

test('non-stream BYM fallback receives the same expanded user and saves only the placeholder', async () => {
    const f = createBymFixture({
        settings: {
            'bym.enable': true,
            'bym.inheritPersonality': false,
            'bym.probability': 1,
            'render.mathFormula': false,
            'llm.fallback': { enabled: true, models: ['fixture-backup'], maxRetries: 1, emptyRetries: 0 }
        },
        channel: { models: ['fixture-model', 'fixture-backup'] }
    })
    f.state.jsonReply = ({ model }) =>
        model === 'fixture-model'
            ? Response.json({ error: { message: 'fixture primary rejected' } }, { status: 400 })
            : f.response()
    const e = forwardEvent([{ type: 'forward', data: { nodes: [node(text('FALLBACK_FORWARD_BODY'))] } }], () =>
        assert.fail('unexpected inline forward lookup')
    )
    const replies = []
    assert.equal(await f.runBym(e, reply => replies.push(reply)), true, f.state.bymError?.stack)
    assert.deepEqual(replies, ['OK'])
    assert.deepEqual(
        f.wires.map(wire => wire.model),
        ['fixture-model', 'fixture-model', 'fixture-backup']
    )
    assert.deepEqual(f.apiErrorStatuses, [400, 400])
    const bodies = f.wires.map(wire => wireUser(wire).body)
    assert.match(bodies[0], /FALLBACK_FORWARD_BODY/)
    assert.ok(bodies.every(body => body === bodies[0]))
    assert.equal(f.saves.length, 2)
    assert.match(wireUser({ input: [f.saves[0].message] }).body, /\[转发消息\]$/)
    assert.doesNotMatch(JSON.stringify(f.saves), /FALLBACK_FORWARD_BODY/)
})

for (const disableHistoryRead of [false, true]) {
    test(`BYM tool echoes stay in-turn (disableHistoryRead=${disableHistoryRead})`, async t => {
        const db = new Database(':memory:')
        t.after(() => db.close())
        db.exec('CREATE TABLE recorded (kind TEXT, value TEXT)')
        const insert = db.prepare('INSERT INTO recorded VALUES (?, ?)')
        const name = 'fixture_echo'
        const marker = 'PRIVATE_TOOL_FORWARD'
        const selected = 'SELECTED_PREVIOUS_USER'
        const excluded = 'EXCLUDED_PERSISTED_USER'
        const f = createBymFixture({
            debugLogging: true,
            history: [{ id: 'selected', role: 'user', content: [{ type: 'text', text: selected }] }],
            record: (kind, value) => insert.run(kind, JSON.stringify(value))
        })
        f.state.persisted.push({ id: 'excluded', role: 'user', content: [{ type: 'text', text: excluded }] })
        const executed = []
        const executionLog = f.useEchoTool(name, args => {
            executed.push(args.value)
            return { content: [{ type: 'text', text: `RESULT_${args.value}` }] }
        })
        f.state.jsonReply = (_payload, index) =>
            index <= 2
                ? f.response([
                      { type: 'message', content: [{ type: 'output_text', text: `INTERMEDIATE_${marker}` }] },
                      {
                          type: 'function_call',
                          call_id: `call_${marker}_${index}`,
                          name,
                          arguments: JSON.stringify({ value: marker })
                      }
                  ])
                : f.response()

        const response = await f.send({
            mode: 'bym',
            message: '[转发消息]',
            bymForwardInput: { text: marker, images: [] },
            skipHistory: disableHistoryRead,
            debugMode: true
        })
        assert.equal(response.response[0].text, 'OK')
        assert.deepEqual(executed, [marker, marker])
        assert.equal(f.wires.length, 3)
        assert.ok(
            !JSON.stringify(db.prepare('SELECT * FROM recorded').all()).includes(marker),
            'expanded content and tool intermediates must not reach storage'
        )
        for (const [index, { input }] of f.wires.entries()) {
            const calls = input.filter(item => item.type === 'function_call')
            assert.equal(calls.length, index)
            for (const call of calls) {
                assert.equal(call.arguments, JSON.stringify({ value: marker }))
                const output = input[input.indexOf(call) + 1]
                assert.equal(output.call_id, call.call_id)
                assert.match(output.output, /RESULT_PRIVATE_TOOL_FORWARD/)
            }
            assert.equal(JSON.stringify(input).includes(selected), !disableHistoryRead)
            assert.doesNotMatch(JSON.stringify(input), new RegExp(excluded))
        }
        assert.equal(f.reads.length, 0)
        assert.deepEqual(
            f.saves.map(row => row.message.role),
            ['user', 'assistant']
        )
        assert.equal(f.saves[1].message.parentId, f.saves[0].message.id)
        assert.match(JSON.stringify(f.saves[0]), /\[转发消息\]/)
        assert.equal(response.toolCallLogs.length, 2)
        assert.doesNotMatch(
            JSON.stringify([f.toolLogs, executionLog, response.debugInfo, response.toolCallLogs]),
            new RegExp(marker)
        )
        assert.doesNotMatch(f.diagnostics.join('\n'), new RegExp(marker))

        f.state.history = f.state.persisted
        f.state.jsonReply = (_payload, index) =>
            index === 4
                ? f.response([
                      { type: 'function_call', call_id: 'ordinary_call', name, arguments: '{"value":"PUBLIC_TOOL"}' }
                  ])
                : f.response()
        await f.send({ message: 'NEXT_ORDINARY_REQUEST' })
        assert.doesNotMatch(JSON.stringify(f.wires.slice(3)), new RegExp(marker))
        assert.equal(executed.at(-1), 'PUBLIC_TOOL')
        assert.equal(f.toolRecords.length, 1)
        assert.match(JSON.stringify(db.prepare('SELECT * FROM recorded').all()), /RESULT_PUBLIC_TOOL/)
    })
}

test('BYM drops tool tracking data after an unsuccessful continuation', async () => {
    const marker = 'PRIVATE_FAILED_TOOL_FORWARD'
    const f = createBymFixture({
        settings: { 'llm.fallback': { enabled: false, maxRetries: 1, emptyRetries: 0 } }
    })
    const name = 'fixture_echo'
    f.useEchoTool(name, ({ value }) => ({ content: [{ type: 'text', text: value }] }))
    let failedOptions
    f.state.jsonReply = (_payload, index) => {
        if (index === 1) {
            return f.response([
                {
                    type: 'function_call',
                    call_id: 'failed_continuation',
                    name,
                    arguments: JSON.stringify({ value: marker })
                }
            ])
        }
        if (index === 2) failedOptions = f.realClient.context.getOptions()
        return Response.json({ error: { message: `invalid request ${marker}` } }, { status: 400 })
    }

    await assert.rejects(
        f.send({ mode: 'bym', message: '[转发消息]', bymForwardInput: { text: marker, images: [] } }),
        /模型请求失败 \(client, HTTP 400\)/
    )
    assert.equal(f.wires.length, 3)
    assert.ok(JSON.stringify(f.wires[1]).includes(marker))
    assert.deepEqual(
        f.saves.map(row => row.message.role),
        ['user']
    )
    assert.equal(failedOptions._lastToolCallSignature, undefined)
    assert.equal(f.realClient.context.getHistoryMessages().length, 0)
})

test('BYM provider echo is classified for retry/fallback without entering diagnostics or reports', async () => {
    const marker = 'PRIVATE_PROVIDER_ECHO'
    const f = createBymFixture({
        debugLogging: true,
        settings: {
            'llm.fallback': { enabled: true, models: ['fixture-backup'], maxRetries: 1, emptyRetries: 0 }
        },
        channel: { models: ['fixture-model', 'fixture-backup'] }
    })
    f.state.jsonReply = ({ model }) =>
        model === 'fixture-model'
            ? Response.json({ error: { message: `timed out reading ${marker}` } }, { status: 422 })
            : f.response()
    const result = await f.send({
        mode: 'bym',
        message: '[转发消息]',
        bymForwardInput: { text: marker, images: [] },
        debugMode: true,
        skipStats: false
    })
    assert.equal(result.response[0].text, 'OK')
    assert.deepEqual(
        f.wires.map(wire => wire.model),
        ['fixture-model', 'fixture-model', 'fixture-backup']
    )
    assert.ok(f.wires.every(wire => wireUser(wire).body.includes(marker)))
    assert.deepEqual(
        f.reports.map(report => report.errorType),
        ['timeout', 'timeout']
    )
    assert.deepEqual(f.apiErrorStatuses, [422, 422])
    assert.deepEqual(
        Array.from(result.debugInfo.retryStats.errors, error => error.errorType),
        ['timeout', 'timeout']
    )
    assert.doesNotMatch(JSON.stringify([f.reports, result.debugInfo, f.apiStats, f.diagnostics]), new RegExp(marker))
})

test('BYM terminal provider echo is not logged or recorded by the BYM app', async () => {
    const marker = 'PRIVATE_TERMINAL_ECHO'
    const f = createBymFixture({
        debugLogging: true,
        settings: { 'bym.enable': true, 'bym.inheritPersonality': false, 'bym.probability': 1 }
    })
    f.state.jsonReply = () => Response.json({ error: { message: `invalid request ${marker}` } }, { status: 400 })
    const e = forwardEvent([{ type: 'forward', data: { nodes: [node(text(marker))] } }], () =>
        assert.fail('unexpected inline forward lookup')
    )
    assert.equal(await f.runBym(e, () => assert.fail('failed BYM turn replied')), false)
    assert.equal(f.apiStats.at(-1).success, false)
    assert.deepEqual(
        f.reports.map(report => report.errorType),
        ['client', 'client']
    )
    assert.doesNotMatch(JSON.stringify([f.apiStats, f.reports, f.diagnostics]), new RegExp(marker))
})

test('BYM direct Chat Completions stream delivers final text without logging the response preview', async () => {
    const marker = 'secret!'
    const f = createBymFixture({ debugLogging: true, channel: { apiInterface: 'chat' } })
    f.enableDirectStream()
    f.state.sseFrames = [{ choices: [{ delta: { content: marker }, finish_reason: 'stop' }] }]
    const result = await f.send({
        stream: true,
        mode: 'bym',
        message: '[转发消息]',
        bymForwardInput: { text: marker, images: [] }
    })
    assert.equal(result.response[0].text, marker)
    assert.match(wireUser(f.wires[0]).body, new RegExp(marker))
    assert.equal(f.saves.length, 0, 'direct stream does not write to history')
    assert.ok(!f.diagnostics.some(line => line.includes(marker)), 'response preview must not be logged')
})

for (const sensitive of [false, true]) {
    test(`malformed Chat Completions tool arguments preserve the ordinary warning only (BYM=${sensitive})`, async () => {
        const marker = 'PRIVATE_MALFORMED_ARGUMENT'
        const name = 'fixture_echo'
        const f = createBymFixture({ debugLogging: true, channel: { apiInterface: 'chat' } })
        const received = []
        f.useEchoTool(name, args => {
            received.push(args.input)
            return { content: [{ type: 'text', text: 'tool done' }] }
        })
        f.state.jsonReply = (_payload, count) =>
            count !== 1
                ? chatReply
                : {
                      choices: [
                          {
                              message: {
                                  role: 'assistant',
                                  tool_calls: [
                                      { id: 'malformed', type: 'function', function: { name, arguments: marker } }
                                  ]
                              }
                          }
                      ]
                  }
        const response = await f.send(
            sensitive
                ? { mode: 'bym', message: '[转发消息]', bymForwardInput: { text: marker, images: [] } }
                : { message: 'ordinary question' }
        )
        assert.equal(response.response[0].text, 'OK')
        assert.deepEqual(received, [marker])
        assert.equal(f.wires.length, 2)
        const warnings = f.diagnostics.filter(line => line.includes('[OpenAI Converter]'))
        assert.equal(warnings.some(line => line.includes(marker)), !sensitive)
    })
}

for (const stream of [false, true]) {
    test(`BYM provider reasoning is neither a public reply nor shared history (stream=${stream})`, async () => {
        const marker = 'PRIVATE_REASONING_ONLY'
        const f = createBymFixture({ debugLogging: true, channel: { apiInterface: 'chat' } })
        if (stream) {
            f.enableDirectStream()
            f.state.sseFrames = [
                { choices: [{ delta: { reasoning_content: marker } }] },
                { choices: [{ delta: { content: 'PUBLIC_ANSWER' }, finish_reason: 'stop' }] }
            ]
        } else {
            f.state.jsonReply = () => ({
                choices: [{ message: { role: 'assistant', content: 'PUBLIC_ANSWER', reasoning_content: marker } }]
            })
        }
        const response = await f.send({
            stream,
            mode: 'bym',
            message: '[转发消息]',
            bymForwardInput: { text: marker, images: [] }
        })
        assert.deepEqual(Array.from(response.response, part => [part.type, part.text]), [['text', 'PUBLIC_ANSWER']])
        assert.equal(f.saves.length, stream ? 0 : 2)
        assert.doesNotMatch(JSON.stringify(f.saves), new RegExp(marker))
    })
}
