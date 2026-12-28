import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { createByokGuard } from './byok-guard.mjs'
import { startByokRelay } from './byok-relay.mjs'

test('Gemini usage opt-in caps 2560 tokens, parses SSE and unary usage, and retains uncertain reservations', async t => {
  const upstreamRequests = []
  const responses = [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":20,"total_tokens":1050,"completion_tokens_details":{"reasoning_tokens":30}}}\n\ndata: [DONE]\n\n',
    },
    {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, completion_tokens_details: { reasoning_tokens: 0 } } }),
    },
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n',
    },
    {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1025 } }),
    },
    { status: 400, contentType: 'application/json', body: '{"error":{"status":"INVALID_ARGUMENT"}}' },
  ]
  const upstream = createServer(async (req, res) => {
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    upstreamRequests.push(JSON.parse(Buffer.concat(chunks).toString('utf8')))
    const response = responses.shift()
    res.writeHead(response.status, { 'content-type': response.contentType }).end(response.body)
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  const guard = createByokGuard({ durationMs: 30_000, requestLimit: 5, turnLimit: 5, spendCapMicros: 2_400_000, requestCostMicros: 480_000 })
  const relay = await startByokRelay({
    token: 'relay-token', guard, liveUrl: `https://generativelanguage.googleapis.com/v1beta/openai/`,
    apiKey: 'synthetic-key', model: 'gemini-3.5-flash-lite', maxOutputTokens: 2560, usageEnabled: true,
    fetchImpl: async (_url, init) => {
      const response = await fetch(`http://127.0.0.1:${address.port}/v1/chat/completions`, init)
      return response
    },
  })
  t.after(async () => {
    await relay.close()
    await new Promise(resolve => upstream.close(resolve))
  })

  const send = async (stream, maxTokens, extra = {}) => {
    const response = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: 'Bearer relay-token', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'gemini-3.5-flash-lite', max_tokens: maxTokens, stream, ...extra }),
    })
    const body = await response.text()
    return { status: response.status, body }
  }

  assert.equal((await send(true, 2560)).status, 200)
  assert.equal((await send(false, 2560)).status, 200)
  assert.equal((await send(true, 2560)).status, 200)
  assert.equal((await send(false, 2560)).status, 200)
  assert.equal((await send(false, 2560)).status, 400)
  assert.equal(upstreamRequests.length, 5)
  assert.equal(upstreamRequests[0].max_tokens, 2560)
  assert.equal(upstreamRequests[0].stream, true)
  assert.equal(upstreamRequests[0].stream_options.include_usage, true)
  assert.equal(upstreamRequests[1].stream, false)
  assert.equal(upstreamRequests[1].stream_options, undefined)
  assert.equal(upstreamRequests[3].stream, false)

  const overBound = await send(false, 2561)
  assert.equal(overBound.status, 400)
  const wrongN = await send(false, 2560, { n: 2 })
  assert.equal(wrongN.status, 400)
  assert.equal(upstreamRequests.length, 5)
  const summary = relay.summary()
  assert.deepEqual(summary.usage.coverage, {
    responses: 4, complete: 3, missing: 1, invalid: 0, incomplete: 0, withThinkingTokens: 2,
  })
  assert.deepEqual(summary.usage.tokenCounts, { prompt: 3000, completion: 60, thinking: 30, total: 3095, pricedOutput: 95 })
  assert.equal(summary.usage.usageEstimateRequests, 3)
  assert.equal(summary.usage.usageEstimatedChargeMicros, 1138)
  assert.equal(summary.spending.settledMicros, 1138)
  assert.equal(summary.spending.unknownMicros, 480_000)
  assert.equal(summary.spending.releasedMicros, 480_000)
  assert.equal(summary.spending.committedMicros, 481_138)
  assert.equal(summary.spending.pendingMicros, 0)
})

test('usage settlement rejects non-Gemini targets', async () => {
  const guard = createByokGuard({ durationMs: 100, requestLimit: 1, turnLimit: 1, spendCapMicros: 1, requestCostMicros: 1 })
  await assert.rejects(startByokRelay({
    token: 'relay-token', guard, liveUrl: 'https://example.invalid/v1beta/openai/',
    apiKey: 'synthetic-key', model: 'gemini-3.5-flash-lite', usageEnabled: true,
  }), /fixed Gemini Developer API base URL/)
})

const opencodeModel = 'hy4-flash'
const createOpencodeGuard = () => createByokGuard({
  durationMs: 10_000, requestLimit: 5, turnLimit: 5, spendCapMicros: 50, requestCostMicros: 5, totalTokenCap: 50,
})
const startOpencodeMock = (guard, mockResponse, options = {}) => startByokRelay({
  token: 'relay-token', guard, model: opencodeModel, opencodeUsageEnabled: true, mockResponse,
  fetchImpl: async () => assert.fail('custom mock must not use the upstream fetch'),
  ...options,
})
const sendOpencodeMock = async (relay, stream = false) => {
  const response = await fetch(relay.url + '/v1/chat/completions', {
    method: 'POST', headers: { authorization: 'Bearer relay-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: opencodeModel, max_tokens: 128, stream, messages: [{ content: 'private-prompt-marker' }] }),
    signal: AbortSignal.timeout(2_000),
  })
  return { status: response.status, body: await response.text() }
}

test('OpenCode mock queues capped requests and rechecks the guard after each provider total', { timeout: 5_000 }, async t => {
  const guard = createOpencodeGuard()
  const started = Promise.withResolvers()
  const firstReply = Promise.withResolvers()
  const firstStream = () => new Response(
    'data: {"choices":[],"usage":null}\r\n\r\n' +
    'data: {"choices":[],"usage":{"prompt_tokens":18,"completion_tokens":12,"total_tokens":30,\r\n' +
    'data: "completion_tokens_details":{"reasoning_tokens":10}}}\r\n\r\n' +
    'data: [DONE]\r\n\r\n',
    { headers: { 'content-type': 'text/event-stream' } },
  )
  const calls = []
  const relay = await startOpencodeMock(guard, async parsed => {
    calls.push(parsed)
    if (parsed.stream) {
      started.resolve()
      return firstReply.promise
    }
    return Response.json({ usage: { prompt_tokens: 20, completion_tokens: 5, total_tokens: 25 }, text: 'private-response-marker' })
  })
  t.after(async () => {
    firstReply.resolve(firstStream())
    await relay.close()
  })

  const first = sendOpencodeMock(relay, true)
  await started.promise
  const second = sendOpencodeMock(relay)
  const third = sendOpencodeMock(relay)
  const results = Promise.all([first, second, third])
  // Let both other clients reach the relay while the first upstream reply is withheld.
  for (let attempt = 0; relay.rows.length < 3 && attempt < 100; attempt++) await delay(5)
  assert.equal(relay.rows.length, 3)
  assert.equal(calls.length, 1)
  assert.equal(guard.ledger.pendingRequests, 1)
  firstReply.resolve(firstStream())

  const replies = await results
  assert.equal(replies[0].status, 200)
  assert.deepEqual(replies.slice(1).map(reply => reply.status).sort(), [200, 400])
  assert.equal(calls.length, 2)
  assert.equal(calls[0].stream_options.include_usage, true)
  assert.equal(guard.totalTokens, 55)
  assert.equal(guard.reason, 'token_limit')

  const summary = relay.summary()
  assert.deepEqual(summary.usage.tokenCounts, { prompt: 38, completion: 17, thinking: 10, total: 55, pricedOutput: 0 })
  assert.equal(summary.blockedReasons.token_limit, 1)
  assert.equal(summary.spending.pendingRequests, 0)
  assert.equal(summary.spending.unknownMicros, 10)
  const report = JSON.stringify(summary)
  for (const marker of ['private-prompt-marker', 'private-response-marker', 'relay-token', relay.url]) {
    assert.equal(report.includes(marker), false)
  }
})

const uncertainReplies = [
  { name: 'missing usage', reply: () => Response.json({ choices: [] }), status: 200, coverage: 'missing' },
  {
    name: 'an incomplete stream',
    reply: () => new Response('data: {"usage":{"prompt_tokens":10,"completion_tokens":5,"total_tokens":15}}\n\n',
      { headers: { 'content-type': 'text/event-stream' } }),
    status: 200, coverage: 'incomplete',
  },
  { name: 'invalid usage', reply: () => Response.json({ usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 5 } }),
    status: 200, coverage: 'invalid' },
  { name: 'a provider error', reply: () => Response.json({ error: { code: 'insufficient_quota' } }, { status: 402 }), status: 402 },
  { name: 'an oversized body', reply: () => new Response('x'.repeat(129)), options: { maxResponseBodyBytes: 128 }, status: 502 },
  { name: 'a transport failure', reply: () => Promise.reject(new Error('upstream failure')), status: 502 },
  { name: 'an upstream timeout', reply: () => new Promise(() => {}), options: { timeoutMs: 30 }, status: 502 },
]

for (const { name, reply, status, coverage, options } of uncertainReplies) {
  test('OpenCode retains the reservation and blocks queued requests after ' + name, { timeout: 5_000 }, async t => {
    const guard = createOpencodeGuard()
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    let calls = 0
    const relay = await startOpencodeMock(guard, async () => {
      calls++
      started.resolve()
      await release.promise
      return reply()
    }, options)
    t.after(async () => {
      release.resolve()
      await relay.close()
    })

    const first = sendOpencodeMock(relay)
    await started.promise
    const second = sendOpencodeMock(relay)
    const results = Promise.all([first, second])
    release.resolve()
    assert.deepEqual((await results).map(result => result.status), [status, 400])
    assert.equal(calls, 1)
    assert.equal(guard.reason, 'token_usage_unavailable')
    assert.equal(guard.totalTokens, 0)

    const summary = relay.summary()
    if (coverage) assert.equal(summary.usage.coverage[coverage], 1)
    if (status === 402) assert.equal(summary.providerErrorKinds.rate_limited, 1)
    assert.equal(summary.blockedReasons.token_usage_unavailable, 1)
    assert.equal(summary.spending.unknownMicros, 5)
    assert.equal(summary.spending.pendingRequests, 0)
    assert.equal(summary.spending.settledRequests, 0)
    assert.equal(summary.spending.releasedRequests, 0)
  })
}

test('the response stub is exclusive with liveUrl and a token cap requires accounting', async () => {
  const guard = createOpencodeGuard()
  await assert.rejects(startOpencodeMock(guard, async () => Response.json({}), {
    liveUrl: 'https://opencode.ai/zen/go/v1',
  }), /mockResponse.*empty liveUrl/)
  await assert.rejects(startByokRelay({
    token: 'relay-token', guard, model: opencodeModel,
  }), /total token cap requires OpenCode usage accounting/)
})

test('OpenCode usage-only mode records missing usage and continues within the other limits', async t => {
  const guard = createByokGuard({ durationMs: 10_000, requestLimit: 5, turnLimit: 5, spendCapMicros: 50, requestCostMicros: 5 })
  const relay = await startOpencodeMock(guard, async () => Response.json({ choices: [] }))
  t.after(() => relay.close())
  assert.equal((await sendOpencodeMock(relay)).status, 200)
  assert.equal((await sendOpencodeMock(relay)).status, 200)
  assert.equal(guard.reason, null)
  assert.equal(relay.summary().usage.coverage.missing, 2)
  assert.equal(relay.summary().spending.unknownMicros, 10)
})

test('OpenCode accounting rejects multiple choices and conflicting output caps before dispatch', async t => {
  const guard = createOpencodeGuard()
  const relay = await startOpencodeMock(guard, () => assert.fail('invalid profile was dispatched'))
  t.after(() => relay.close())
  for (const fields of [{ n: 2 }, { max_completion_tokens: 256 }]) {
    const response = await fetch(relay.url + '/v1/chat/completions', {
      method: 'POST', headers: { authorization: 'Bearer relay-token', 'content-type': 'application/json' },
      body: JSON.stringify({ model: opencodeModel, max_tokens: 128, stream: false, ...fields }),
    })
    assert.equal(response.status, 400)
    await response.arrayBuffer()
  }
  assert.equal(guard.requests, 0)
  assert.equal(relay.summary().blockedReasons.usage_request_profile, 2)
})
