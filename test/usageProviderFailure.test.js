import assert from 'node:assert/strict'
import test from 'node:test'
import { createBymFixture, event } from './support/bymPromptCacheFixture.js'
import { formatUsageProviderError } from '../src/services/stats/UsageFailure.js'

const answer = [
    '404 分组内没有账号支持模型 "fixture-model"（当前可用："codex-auto-review", "gpt-6-sol"）',
    '503 分组 Free-Model 下模型 fixture-model 无可用渠道（distributor）'
]
const reqId = 'req-usage-diagnostic-404-or-503'

test('provider prose is retained but URL-like response IDs are not appended', () => {
    const diagnostic = formatUsageProviderError(
        {
            status: 503,
            error: { message: 'Rejected detail MIXEDMARKER, blue' },
            headers: new Headers({ 'X-Request-Id': 'https://office.invalid/relay' })
        },
        {
            snapshot: {
                request: { body: JSON.stringify({ metadata: { text: 'mixedMarker', note: 'eventualbluebranch' } }) }
            }
        }
    )
    assert.equal(diagnostic, '503 Rejected detail MIXEDMARKER, blue')
})

test('routing diagnostics retain echoed text while auditing header IDs', () => {
    const options = { model: 'fixture-model' }
    const snapshot = {
        request: { body: JSON.stringify({ ...options, metadata: { text: 'pRuNe', label: 'eventualbluebranch' } }) }
    }
    for (const [status, message] of [
        [503, '分组 PRUNE 下模型 fixture-model 无可用渠道（distributor）'],
        [404, '分组内没有账号支持模型 "fixture-model"（当前可用："https://office.invalid/private"）']
    ]) {
        const headers = new Headers({ 'X-Request-Id': 'relay-BLUE-42' })
        assert.equal(
            formatUsageProviderError({ status, headers, error: { message } }, { snapshot, options }),
            `${status} ${message}`
        )
    }
})
function fixture(overrides = {}) {
    const f = createBymFixture({
        settings: { 'bym.enable': true, 'bym.inheritPersonality': false, 'bym.probability': 1 },
        channel: { apiInterface: 'chat', advanced: { streaming: { enabled: true } } },
        ...overrides
    })
    f.enableDirectStream()
    return f
}
for (const [source, message, fallbackEmpty] of [
    ['chat', answer[0], false],
    ['bym', answer[1], true]
]) {
    test(`${source} statistics preserve provider errors${fallbackEmpty ? ' when a later attempt is empty' : ''}`, async () => {
        const f = fixture()
        const status = Number(message.slice(0, 3))
        f.state.jsonReply = (_payload, n) =>
            fallbackEmpty && n > 1
                ? new Response('data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', {
                      headers: { 'content-type': 'text/event-stream' }
                  })
                : Response.json(
                      { error: { message: message.slice(4) } },
                      { status, headers: { 'x-request-id': reqId } }
                  )
        if (source === 'bym') {
            const group = Object.create({ getChatHistory: async () => [] })
            assert.equal(
                await f.runBym(
                    { ...event('fixture-user'), group, isGroup: true, msg: 'hello', message_id: 'e2e' },
                    () => assert.fail('no reply expected')
                ),
                false
            )
        } else {
            await assert.rejects(f.send({ skipStats: false }), { status })
        }
        assert.equal(f.usageRecords.length, 1)
        const [row] = f.usageRecords
        assert.equal(row.source, source)
        assert.equal(row.success, false)
        assert.ok(row.error.includes(message), row.error)
        assert.ok(row.error.includes(reqId), row.error)
        assert.ok(!row.switchChain.some(step => step.includes(msgNeedle(message))))
        if (fallbackEmpty) assert.match(row.error, /未返回正文.*上游错误/)
    })
}

function msgNeedle(message) {
    return message.slice(4, 18)
}

const newApiModel = 'relay-demo/minimax-m3.1-flash'
const newApiModelLeaf = 'minimax-m3.1-flash'
const newApiNoAccount = '模型 minimax-m3.1-flash 无可用账号（全部冷却或额度耗尽），请检查账号状态'
const overlappingToolDescription = `需要时请检查账号状态，适用于 ${newApiModelLeaf}。`

test('usage preserves the exact NewAPI no-account 503 through the SDK despite tool description overlap', async () => {
    const f = fixture({
        channel: { models: [newApiModel], apiInterface: 'chat', advanced: { streaming: { enabled: true } } },
        tools: [{ name: 'fixture_tool', description: overlappingToolDescription, inputSchema: { type: 'object' } }]
    })
    f.state.jsonReply = () =>
        Response.json(
            { error: { message: newApiNoAccount } },
            {
                status: 503,
                headers: { 'X-Oneapi-Request-Id': 'relay-request-42' }
            }
        )
    await assert.rejects(f.send({ model: newApiModel, skipStats: false, message: 'Summarize the example.' }), {
        status: 503
    })
    assert.equal(f.finalOptions[0].model, newApiModel)
    assert.equal(f.wires[0].model, newApiModel)
    assert.equal(f.wires[0].tools[0].function.description, overlappingToolDescription)
    assert.equal(f.usageRecords.length, 1)
    assert.equal(f.usageRecords[0].success, false)
    assert.equal(f.usageRecords[0].error, `503 ${newApiNoAccount} (request id: relay-request-42)`)
})

function newApiDetail(
    message,
    { status = 503, model = newApiModel, routeModel = newApiModel, requestId, headers } = {}
) {
    return formatUsageProviderError(
        { status, headers: new Headers({ 'X-Oneapi-Request-Id': requestId ?? '' }), error: { message } },
        {
            options: { model: routeModel },
            snapshot: {
                request: {
                    headers,
                    body: JSON.stringify({
                        model,
                        tools: [{ function: { description: overlappingToolDescription } }],
                        messages: [{ content: 'Audit the fixture marker SYNTHETIC_APPEND_MARKER.' }]
                    })
                }
            }
        }
    )
}

test('NewAPI no-account 503 accepts the whole public route model and preserves distinct safe request IDs', () => {
    const message = newApiNoAccount.replace(newApiModelLeaf, newApiModel)
    assert.equal(
        newApiDetail(`${message} (request id: upstream-b905d70)`, { requestId: 'relay-request-42' }),
        `503 ${message} (request id: upstream-b905d70) (request id: relay-request-42)`
    )
})

test('NewAPI retains body IDs and still audits appended header IDs', () => {
    assert.equal(
        newApiDetail(`${newApiNoAccount} (request id: SYNTHETIC_APPEND_MARKER)`, { requestId: newApiModelLeaf }),
        `503 ${newApiNoAccount} (request id: SYNTHETIC_APPEND_MARKER)`
    )
})

for (const [label, message, options] of [
    ['a different model prefix', newApiNoAccount.replace(newApiModelLeaf, `unknown/${newApiModelLeaf}`), {}],
    ['a wire override', newApiNoAccount, { model: newApiModelLeaf }],
    ['an absent route model', newApiNoAccount, { routeModel: null }],
    ['appended user text', `${newApiNoAccount}：SYNTHETIC_APPEND_MARKER`, {}],
    ['a non-503 response', newApiNoAccount, { status: 502 }]
]) {
    test(`NewAPI preserves actual diagnostics for ${label}`, () => {
        assert.equal(newApiDetail(message, options), `${options.status ?? 503} ${message}`)
    })
}

test('NewAPI no-account 503 never exempts matching credentials from redaction', () => {
    const detail = newApiDetail(newApiNoAccount, { headers: { authorization: `Bearer ${newApiModelLeaf}` } })
    assert.match(detail, /^503 /)
    assert.ok(!detail.includes(newApiModelLeaf), detail)
})

for (const [label, model] of [
    ['route leaf', newApiModelLeaf],
    ['full route', newApiModel]
]) {
    test(`NewAPI no-account 503 redacts credentials even when controls split the ${label}`, () => {
        const split = model.replace('minimax-', 'minimax-\u0000')
        const detail = newApiDetail(newApiNoAccount.replace(newApiModelLeaf, split), {
            headers: { authorization: `Bearer ${model}` }
        })
        assert.match(detail, /^503 /)
        assert.ok(!detail.includes(model), 'credential must not be reconstructed in usage detail')
    })
}

test('usage rejects malformed control-bearing text before redaction can join token boundaries', () => {
    const synthetic = '«redacted:sk-…»'
    const detail = newApiDetail(`Gateway returned prefix\u0000${synthetic}`)
    assert.equal(detail, `503 Gateway returned prefix\u0000${synthetic}`)
})

test('the standard HTTP Request-Id header is preserved in usage detail', async () => {
    const f = fixture()
    const models = Array.from({ length: 33 }, (_, i) => `"gateway-catalog-model-${i}-20261205"`).join(', ')
    const message = `分组内没有账号支持模型 "fixture-model"（当前可用：${models}）`
    f.state.jsonReply = () =>
        Response.json(
            { error: { message } },
            {
                status: 404,
                headers: { 'Request-Id': 'relay-request-42' }
            }
        )
    await assert.rejects(f.send({ skipStats: false }), { status: 404 })
    assert.equal(f.usageRecords.length, 1)
    assert.equal(f.usageRecords[0].error, `404 ${message} (request id: relay-request-42)`)
})

for (const [label, outbound, echoed, suffix] of [
    ['short fragment', 'SYNTHETIC_PRIVATE_BACKGROUND_MARKER', 'PRIVATE_BAC', false],
    ['short full value', 'Q7Z', 'Q7Z', false],
    ['body request ID', 'SYNTHETIC_PRIVATE_BACKGROUND_MARKER', 'PRIVATE_BAC', true]
]) {
    test(`usage retains a ${label} from the serialized request template in provider prose`, async () => {
        const f = fixture({
            channel: { apiInterface: 'chat', advanced: { streaming: { enabled: true } }, requestBodyTemplate: '{}' }
        })
        f.state.bodyOverride = { metadata: { fixture_scope: outbound } }
        const error = `provider rejected request${suffix ? ` (request id: ${echoed})` : `: ${echoed}`}`
        f.state.jsonReply = () => Response.json({ error: { message: error } }, { status: 400 })
        await assert.rejects(f.send({ skipStats: false }), { status: 400 })
        assert.ok(f.wires.length > 0)
        assert.ok(f.wires.every(wire => wire.metadata?.fixture_scope === outbound))
        assert.equal(f.usageRecords.length, 1)
        assert.equal(f.usageRecords[0].error, `400 ${error}`)
    })
}

const stream = (delta = {}, finish_reason = 'stop') =>
    new Response(`data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason }] })}\n\ndata: [DONE]\n\n`, {
        headers: { 'content-type': 'text/event-stream' }
    })

for (const outcome of ['continuation error', 'no usable reply', 'successful reply']) {
    test(`503 then tool continuation: ${outcome}`, async () => {
        const name = 'fixture_tool'
        const marker = 'SYNTHETIC_PRIVATE_TOOL_OUTPUT_MARKER'
        const useStream = outcome === 'continuation error'
        const f = fixture({
            channel: { apiInterface: 'chat', advanced: { streaming: { enabled: useStream } } },
            tools: [{ name, description: 'Offline fixture', inputSchema: { type: 'object', properties: {} } }]
        })
        let executions = 0
        f.realClient.executeToolCalls = async ([call]) => {
            executions++
            return {
                toolCallResults: [{ type: 'tool', tool_call_id: call.id, name, content: marker, result: marker }],
                toolCallLogs: [{ name, result: marker }]
            }
        }
        f.state.jsonReply = (_payload, index) => {
            if (index === 1)
                return Response.json(
                    { error: { message: '分组 Free-Model 下模型 fixture-model 无可用渠道（distributor）' } },
                    {
                        status: 503,
                        headers: { 'X-Request-Id': 'req-incident' }
                    }
                )
            if (index === 2) {
                const tool_calls = [
                    { index: 0, id: 'call_fixture', type: 'function', function: { name, arguments: '{}' } }
                ]
                return useStream
                    ? stream({ tool_calls }, 'tool_calls')
                    : Response.json({
                          choices: [{ message: { role: 'assistant', tool_calls }, finish_reason: 'tool_calls' }]
                      })
            }
            if (outcome === 'continuation error')
                return Response.json(
                    { error: { message: `provider echoed ${marker}` } },
                    {
                        status: 400,
                        headers: { 'X-Request-Id': 'req-8c99c932a2' }
                    }
                )
            return Response.json({
                choices: [
                    {
                        message: { role: 'assistant', content: outcome === 'successful reply' ? 'hello' : '' },
                        finish_reason: 'stop'
                    }
                ]
            })
        }
        if (outcome === 'continuation error') await assert.rejects(f.send({ skipStats: false }), { status: 400 })
        else await f.send({ skipStats: false })
        assert.equal(executions, 1)
        assert.equal(f.wires.length, 3)
        assert.ok(!JSON.stringify(f.wires[0]).includes(marker))
        assert.ok(f.wires[2].messages.some(message => message.role === 'tool' && message.content === marker))
        assert.equal(f.usageRecords.length, 1)
        const [row] = f.usageRecords
        assert.equal(row.success, outcome === 'successful reply')
        if (outcome === 'continuation error') {
            assert.match(row.error, /^400 .*req-8c99c932a2/)
            assert.ok(row.error.includes(marker), row.error)
        } else if (outcome === 'no usable reply') {
            assert.match(row.switchChain.at(-1), /\(无可用回复\)$/)
            assert.equal(
                row.error,
                '模型未返回可用回复；最近一次上游错误：503 分组 Free-Model 下模型 fixture-model 无可用渠道（distributor） (request id: req-incident)'
            )
        } else {
            assert.equal(row.error, null)
            assert.match(row.switchChain.at(-1), /^成功:/)
        }
    })
}

test('diagnostic text survives absent HTTP snapshot without trusting exception requestID', () => {
    const error = {
        status: 503,
        requestID: 'SYNTHETIC_UNVERIFIED_ID',
        error: { message: 'synthetic unverified diagnosis' }
    }
    assert.equal(formatUsageProviderError(error), '503 synthetic unverified diagnosis')
})

test('wire-model prose is retained without changing recorded route or response metadata', async () => {
    const marker = 'SYNTHETIC_PRIVATE_WIRE_MODEL'
    const f = fixture({
        channel: { apiInterface: 'chat', advanced: { streaming: { enabled: true } }, requestBodyTemplate: '{}' }
    })
    f.state.bodyOverride = { model: marker }
    f.state.jsonReply = () =>
        Response.json(
            { error: { message: `provider echoed ${marker}`, code: marker, type: marker } },
            {
                status: 404,
                headers: { 'Request-Id': marker }
            }
        )
    await assert.rejects(f.send({ skipStats: false }), { status: 404 })
    assert.equal(f.wires[0].model, marker)
    assert.equal(f.usageRecords[0].model, 'fixture-model')
    assert.ok(f.usageRecords[0].error.includes(marker), f.usageRecords[0].error)
    assert.equal(f.usageRecords[0].response.code, 404)
    assert.equal(f.usageRecords[0].response.type, null)
})

test('embedded provider IDs and a checked HTTP ID are retained', async () => {
    const f = fixture()
    const message = 'unavailable (request id: upstream-b905d70)'
    f.state.jsonReply = () =>
        Response.json(
            { error: { message } },
            {
                status: 400,
                headers: { 'Request-Id': 'relay-request-42' }
            }
        )
    await assert.rejects(f.send({ skipStats: false }), { status: 400 })
    assert.equal(
        f.usageRecords[0].error,
        '400 unavailable (request id: upstream-b905d70) (request id: relay-request-42)'
    )
})

test('an unstructured provider exception preserves its actual message', async () => {
    const marker = 'SYNTHETIC_PRIVATE_UNSTRUCTURED_ERROR'
    const f = fixture({ channel: { apiInterface: 'chat', advanced: { streaming: { enabled: false } } } })
    f.state.jsonReply = () => Response.json({ error: { message: `provider echoed ${marker}` } })
    await assert.rejects(f.send({ skipStats: false, message: marker }), new RegExp(marker))
    assert.equal(f.usageRecords.length, 1)
    assert.ok(f.usageRecords[0].error.includes(marker), f.usageRecords[0].error)
})

for (const [sent, echo, echoedId] of [
    ['ledger mavek audit', 'mavek', 'relay-mavek-30'],
    ['案件代号蓝苔针，未完成', '蓝苔针', 'relay-unrelated-31'],
    [834521, '834521', 'relay-834521']
]) {
    test(`stores actual provider diagnostic fragments from serialized metadata: ${echo}`, async () => {
        const f = fixture({
            channel: { apiInterface: 'chat', advanced: { streaming: { enabled: true } }, requestBodyTemplate: '{}' }
        })
        f.state.bodyOverride = { metadata: { fixture_case: sent } }
        f.state.jsonReply = () =>
            Response.json(
                { error: { message: `Provider rejected request: ${echo}` } },
                {
                    status: 400,
                    headers: { 'Request-Id': echoedId }
                }
            )
        await assert.rejects(f.send({ skipStats: false }), { status: 400 })
        assert.equal(f.wires[0].metadata.fixture_case, sent)
        const [row] = f.usageRecords
        assert.equal(
            row.error,
            `400 Provider rejected request: ${echo}${row.error.includes(echoedId) ? ` (request id: ${echoedId})` : ''}`
        )
    })
}

for (const size of [32, 1024]) {
    test(`322 tool schemas (${size}-character descriptions) keep upstream 503 text and request ID`, async () => {
        const model = 'relay-demo/minimax-m3.1-flash'
        const f = fixture({
            channel: {
                models: [model],
                apiInterface: 'chat',
                advanced: { streaming: { enabled: true } },
                requestBodyTemplate: '{}'
            }
        })
        const tools = Array.from({ length: 322 }, (_, i) => ({
            type: 'function',
            function: {
                name: `offline_catalog_${i}`,
                description: 'Synthetic catalog metadata. '.repeat(40).slice(0, size),
                parameters: {
                    type: 'object',
                    properties: Object.fromEntries(
                        Array.from({ length: 7 }, (_, j) => [
                            `argument_${j}`,
                            { type: 'string', description: 'Optional input value.' }
                        ])
                    ),
                    additionalProperties: false
                }
            }
        }))
        f.state.bodyOverride = { tools }
        const message = '分组 Free-Model 下模型 relay-demo/minimax-m3.1-flash 无可用渠道（distributor）'
        const id = 'req-d90a2cf1ca6f4f0e83dd0274ca5336f1'
        f.state.jsonReply = () =>
            Response.json(
                { error: { message: `${message} (request id: ${id})` } },
                {
                    status: 503,
                    headers: { 'new-api-request-id': id }
                }
            )
        await assert.rejects(f.send({ model, skipStats: false }), { status: 503 })
        const bytes = JSON.stringify(f.wires[0]).length
        assert.equal(f.wires[0].tools.length, 322)
        // The short case crosses the old JSON-entry cap even under the old body-size cap.
        assert.equal(bytes > 256 * 1024, size > 32, `serialized size: ${bytes}`)
        assert.equal(f.usageRecords.length, 1)
        assert.equal(f.usageRecords[0].error, `503 ${message} (request id: ${id})`)
        if (size > 32) {
            // The tail of a large request must still protect private context, not be silently skipped.
            const secret = 'SYNTHETIC_PRIVATE_AFTER_LARGE_CATALOG'
            tools.at(-1).function.parameters.properties[secret] = { type: 'string' }
            f.state.bodyOverride = { tools }
            f.state.jsonReply = () =>
                Response.json(
                    { error: { message: `${message}: ${secret}` } },
                    {
                        status: 503,
                        headers: { 'new-api-request-id': secret }
                    }
                )
            await assert.rejects(f.send({ model, skipStats: false }), { status: 503 })
            assert.equal(f.wires.at(-1).tools.at(-1).function.parameters.properties[secret].type, 'string')
            const failed = f.usageRecords.at(-1)
            assert.equal(failed.error, `503 ${message}: ${secret}`)
        }
    })
}

test('oversized serialized requests do not discard error detail', async () => {
    const f = fixture({
        channel: { apiInterface: 'chat', advanced: { streaming: { enabled: true } }, requestBodyTemplate: '{}' }
    })
    f.state.bodyOverride = { metadata: { fixture_scope: 'a'.repeat(2 * 1024 * 1024) } }
    f.state.jsonReply = () =>
        Response.json(
            { error: { message: 'unverified diagnostic' } },
            {
                status: 404,
                headers: { 'Request-Id': 'unverified-id' }
            }
        )
    await assert.rejects(f.send({ skipStats: false }), { status: 404 })
    assert.ok(JSON.stringify(f.wires[0]).length > 2 * 1024 * 1024)
    assert.equal(f.usageRecords.length, 1)
    assert.equal(f.usageRecords[0].error, '404 unverified diagnostic (request id: unverified-id)')
})

test('symbol-only fields echoed by providers are retained', async () => {
    const f = fixture({
        channel: { apiInterface: 'chat', advanced: { streaming: { enabled: true } }, requestBodyTemplate: '{}' }
    })
    const marker = '🧬🎒🕯️🌵🪸'
    f.state.bodyOverride = { metadata: { value: marker } }
    f.state.jsonReply = () => Response.json({ error: { message: `Gateway echoed ${marker}` } }, { status: 503 })
    await assert.rejects(f.send({ skipStats: false }), { status: 503 })
    assert.equal(f.wires[0].metadata.value, marker)
    assert.equal(f.usageRecords[0].error, `503 Gateway echoed ${marker}`)
})

test('a genuinely empty upstream response records a readable error without inventing status or request ID', async () => {
    const f = fixture()
    f.state.sseFrames = [{ choices: [{ delta: {}, finish_reason: 'stop' }] }]
    await assert.rejects(f.send({ skipStats: false }), /无有效响应/)
    assert.equal(f.usageRecords.length, 1)
    assert.equal(f.usageRecords[0].error, '上游未返回正文（空响应）')
})

test('an SSE provider error is not mistaken for an empty successful HTTP stream', async () => {
    const f = fixture()
    f.state.sseFrames = [{ error: { message: '分组没有账号支持对应模型', code: 'model_not_found' } }]
    await assert.rejects(f.send({ skipStats: false }))
    assert.equal(f.usageRecords.length, 1)
    assert.equal(f.usageRecords[0].error, '分组没有账号支持对应模型')
})

test('usage error diagnostics retain prose and redact only known credentials', () => {
    const phrase = '这是从原始消息里截取的私密片段，请勿输出到调用详情中'
    const error = {
        status: 503,
        headers: new Headers({ 'X-Request-Id': 'request-safe' }),
        error: { message: `代理回显「${phrase}」` }
    }
    const context = {
        snapshot: { request: { body: JSON.stringify({ messages: [{ content: `原始消息前缀。${phrase}。后缀` }] }) } }
    }
    const detail = formatUsageProviderError(error, context)
    assert.equal(detail, `503 代理回显「${phrase}」 (request id: request-safe)`)
    assert.match(detail, /request-safe/)
    const secret = 'fixture-api-key-for-clipping'
    const long = formatUsageProviderError(
        { ...error, error: { message: `令牌 ${secret}。${'分组无可用账号。'.repeat(400)}` } },
        {
            ...context,
            channel: { apiKey: secret }
        }
    )
    assert.ok(!long.includes(secret))
    assert.equal(long, `503 令牌 [已脱敏]。${'分组无可用账号。'.repeat(400)} (request id: request-safe)`)
})
