import assert from 'node:assert/strict'
import { createServer } from 'node:http'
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
