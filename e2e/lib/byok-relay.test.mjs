import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import test from 'node:test'
import { createByokGuard } from './byok-guard.mjs'
import { isOpencodeGoUrl, startByokRelay } from './byok-relay.mjs'

test('relay reports bounded provider error kinds without endpoint, key, or message data', async t => {
  const endpointMarker = 'endpoint-secret-marker'
  const keyMarker = 'provider-key-secret-marker'
  const messageMarker = 'provider-message-secret-marker'
  const responses = [
    { status: 400, body: { error: { status: 'PERMISSION_DENIED', message: `${messageMarker} model access denied for this project` } } },
    { status: 400, body: { error: {
      message: `${messageMarker} invalid API key`, details: [{
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'API_KEY_INVALID',
      }],
    } } },
    ...['API_KEY_SERVICE_BLOCKED', 'API_KEY_HTTP_REFERRER_BLOCKED', 'API_KEY_IP_ADDRESS_BLOCKED'].map(reason => ({
      status: 400, body: { error: { message: messageMarker, details: [{
        '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason,
      }] } },
    })),
    { status: 400, body: { error: { message: `${messageMarker} invalid tool declaration: thought signature missing` } } },
    { status: 400, body: { error: { message: `${messageMarker} tools are available` } } },
    { status: 429, body: { error: { status: 'RESOURCE_EXHAUSTED', message: `${messageMarker} quota exceeded` } } },
  ]
  const upstream = createServer((_req, res) => {
    const response = responses.shift()
    res.writeHead(response.status, { 'content-type': 'application/json' }).end(JSON.stringify(response.body))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  const guard = createByokGuard({ durationMs: 30_000, requestLimit: 8, turnLimit: 8, spendCapMicros: 8, requestCostMicros: 1 })
  const relay = await startByokRelay({
    token: 'relay-token', guard, liveUrl: `http://127.0.0.1:${address.port}/v1?marker=${endpointMarker}`,
    apiKey: keyMarker, model: 'test-model',
  })
  t.after(async () => {
    await relay.close()
    await new Promise(resolve => upstream.close(resolve))
  })

  for (let index = 0; index < 8; index++) {
    const response = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: 'Bearer relay-token', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'test-model', max_tokens: 8, stream: false }),
    })
    assert.equal(response.status, index === 7 ? 429 : 400)
    await response.arrayBuffer()
  }

  const summary = relay.summary()
  assert.deepEqual(summary.providerErrorKinds, {
    invalid_key: 4,
    project_or_model_denied: 1,
    invalid_tool_or_signature: 1,
    invalid_request: 0,
    rate_limited: 1,
    other: 1,
  })
  const report = JSON.stringify(summary)
  for (const marker of [endpointMarker, keyMarker, messageMarker]) assert.equal(report.includes(marker), false)
})

test('mock 429 contributes to the rate-limit kind count', async t => {
  const previous = process.env.STAGING_BYOK_MOCK_429_ONCE
  process.env.STAGING_BYOK_MOCK_429_ONCE = '1'
  t.after(() => {
    if (previous === undefined) delete process.env.STAGING_BYOK_MOCK_429_ONCE
    else process.env.STAGING_BYOK_MOCK_429_ONCE = previous
  })
  const guard = createByokGuard({ durationMs: 30_000, requestLimit: 1, turnLimit: 1, spendCapMicros: 1, requestCostMicros: 1 })
  const relay = await startByokRelay({ token: 'relay-token', guard, liveUrl: null, model: 'test-model' })
  t.after(() => relay.close())

  const response = await fetch(`${relay.url}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer relay-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'test-model', max_tokens: 8, stream: false }),
  })
  assert.equal(response.status, 429)
  await response.arrayBuffer()
  assert.deepEqual(relay.summary().providerErrorKinds, {
    invalid_key: 0, project_or_model_denied: 0, invalid_tool_or_signature: 0,
    invalid_request: 0, rate_limited: 1, other: 0,
  })
})

test('relay forwards x-opencode-session when configured and validates OpenCode Go URLs', async t => {
  assert.equal(isOpencodeGoUrl('https://opencode.ai/inference/go/openai/v1'), true)
  assert.equal(isOpencodeGoUrl('https://opencode.ai/zen/go/v1'), true)
  assert.equal(isOpencodeGoUrl('https://opencode.ai/inference/openai/v1'), false)
  assert.equal(isOpencodeGoUrl('http://opencode.ai/inference/go/openai/v1'), false)
  assert.equal(isOpencodeGoUrl('https://opencode.ai:8443/inference/go/openai/v1'), false)
  assert.equal(isOpencodeGoUrl('https://example.test/inference/go/openai/v1'), false)
  assert.equal(isOpencodeGoUrl('https://user:pass@opencode.ai/inference/go/openai/v1'), false)
  assert.equal(isOpencodeGoUrl('https://opencode.ai/inference/go/openai/v1?x=1'), false)
  assert.equal(isOpencodeGoUrl('https://opencode.ai/inference/go/openai/v1#frag'), false)
  assert.equal(isOpencodeGoUrl(null), false)

  const seenHeaders = []
  const upstream = createServer((req, res) => {
    seenHeaders.push(req.headers['x-opencode-session'])
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      id: 'chatcmpl-test', object: 'chat.completion', created: 0, model: 'hy4-flash',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }))
  })
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
  const address = upstream.address()
  const guard = createByokGuard({ durationMs: 30_000, requestLimit: 2, turnLimit: 2, spendCapMicros: 2, requestCostMicros: 1 })
  t.after(() => new Promise(resolve => upstream.close(resolve)))

  for (const bad of ['bad', 'ses_bad space', 'ses_', '']) {
    await assert.rejects(
      startByokRelay({ token: 'relay-token', guard, liveUrl: null, model: 'hy4-flash', opencodeSession: bad }),
      /invalid opencode session header/,
    )
  }

  const sessionId = 'ses_test_opencode_go_01'
  const relayWithHeader = await startByokRelay({
    token: 'relay-token', guard, liveUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: 'secret-key', model: 'hy4-flash', opencodeSession: sessionId,
  })
  const r1 = await fetch(`${relayWithHeader.url}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer relay-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'hy4-flash', max_tokens: 8, stream: false }),
  })
  assert.equal(r1.status, 200)
  await r1.arrayBuffer()
  assert.equal(JSON.stringify(relayWithHeader.summary()).includes(sessionId), false)
  await relayWithHeader.close()

  const relayWithoutHeader = await startByokRelay({
    token: 'relay-token', guard, liveUrl: `http://127.0.0.1:${address.port}/v1`,
    apiKey: 'secret-key', model: 'hy4-flash',
  })
  const r2 = await fetch(`${relayWithoutHeader.url}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer relay-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'hy4-flash', max_tokens: 8, stream: false }),
  })
  assert.equal(r2.status, 200)
  await r2.arrayBuffer()
  await relayWithoutHeader.close()

  assert.deepEqual(seenHeaders, [sessionId, undefined])
})

test('OpenCode Go usage tracking parses tokens, enforces totalTokenCap, and leaves Gemini settlement off', async t => {
  const validateRelay = async options => {
    const unexpectedlyStarted = await startByokRelay(options)
    await unexpectedlyStarted.close()
  }
  await assert.rejects(
    validateRelay({
      token: 'relay-token',
      guard: createByokGuard({ durationMs: 1_000, requestLimit: 1, turnLimit: 1, spendCapMicros: 1, requestCostMicros: 1 }),
      liveUrl: 'https://example.invalid/v1', apiKey: 'synthetic-key', model: 'hy4-flash', opencodeUsageEnabled: true,
    }),
    /OpenCode Go base URL/,
  )
  await assert.rejects(
    validateRelay({
      token: 'relay-token',
      guard: createByokGuard({ durationMs: 1_000, requestLimit: 1, turnLimit: 1, spendCapMicros: 1, requestCostMicros: 1 }),
      liveUrl: 'https://generativelanguage.googleapis.com/v1beta/openai/',
      apiKey: 'synthetic-key', model: 'gemini-3.5-flash-lite', usageEnabled: true, opencodeUsageEnabled: true,
    }),
    /mutually exclusive/,
  )

  const seenBodies = []
  const responses = [
    {
      status: 200,
      contentType: 'text/event-stream',
      body: 'data: {"choices":[],"usage":{"prompt_tokens":40,"completion_tokens":10,"total_tokens":60,"completion_tokens_details":{"reasoning_tokens":10}}}\n\ndata: [DONE]\n\n',
    },
    {
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({ usage: { prompt_tokens: 30, completion_tokens: 15, total_tokens: 45 } }),
    },
  ]
  const guard = createByokGuard({
    durationMs: 30_000, requestLimit: 5, turnLimit: 5, spendCapMicros: 50, requestCostMicros: 5, totalTokenCap: 100,
  })
  const relay = await startByokRelay({
    token: 'relay-token', guard, liveUrl: new URL('https://opencode.ai/inference/go/openai/v1'),
    apiKey: 'secret-opencode-key', model: 'hy4-flash', maxOutputTokens: 1024,
    opencodeUsageEnabled: true, opencodeSession: 'ses_opencode_usage_01',
    fetchImpl: async (_url, init) => {
      seenBodies.push(JSON.parse(Buffer.from(init.body).toString('utf8')))
      const next = responses.shift()
      return new Response(next.body, { status: next.status, headers: { 'content-type': next.contentType } })
    },
  })
  t.after(() => relay.close())

  const send = stream => fetch(`${relay.url}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer relay-token', 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'hy4-flash', max_tokens: 256, stream }),
  })
  const r1 = await send(true)
  assert.equal(r1.status, 200)
  await r1.arrayBuffer()
  const r2 = await send(false)
  assert.equal(r2.status, 200)
  await r2.arrayBuffer()
  const r3 = await send(false)
  assert.equal(r3.status, 400)
  await r3.arrayBuffer()

  assert.equal(seenBodies.length, 2)
  assert.equal(seenBodies[0].stream_options.include_usage, true)
  assert.equal(seenBodies[1].stream_options, undefined)
  assert.equal(guard.reason, 'token_limit')
  assert.equal(guard.totalTokens, 105)
  const summary = relay.summary()
  assert.deepEqual(summary.usage.coverage, {
    responses: 2, complete: 2, missing: 0, invalid: 0, incomplete: 0, withThinkingTokens: 1,
  })
  assert.deepEqual(summary.usage.tokenCounts, { prompt: 70, completion: 25, thinking: 10, total: 105, pricedOutput: 0 })
  assert.equal(summary.usage.usageEstimateRequests, 0)
  assert.equal(summary.spending.unknownMicros, 10)
  assert.equal(summary.blockedReasons.token_limit, 1)
  assert.equal(JSON.stringify(summary).includes('secret-opencode-key'), false)
  assert.equal(JSON.stringify(summary).includes('ses_opencode_usage_01'), false)
})

test('OpenCode Go error shapes classify cleanly without leaking sensitive fields', async t => {
  const secretKey = 'oc-secret-key-marker'
  const secretSession = 'ses_secret_marker_01'
  const responses = [
    { status: 401, body: { error: { code: 'invalid_api_key', type: 'authentication_error', message: secretKey } } },
    { status: 404, body: { error: { code: 'model_not_found', message: `unknown model ${secretKey}` } } },
    { status: 400, body: { error: { code: 'invalid_request_error', message: `missing x-opencode-session header ${secretSession}` } } },
    { status: 402, body: { error: { code: 'insufficient_quota', message: `quota hit ${secretKey}` } } },
  ]
  const guard = createByokGuard({ durationMs: 30_000, requestLimit: 4, turnLimit: 4, spendCapMicros: 4, requestCostMicros: 1 })
  const relay = await startByokRelay({
    token: 'relay-token', guard, liveUrl: 'https://opencode.ai/zen/go/v1',
    apiKey: secretKey, model: 'deepseek-v4.1-flash', opencodeSession: secretSession,
    fetchImpl: async () => {
      const next = responses.shift()
      return new Response(JSON.stringify(next.body), { status: next.status, headers: { 'content-type': 'application/json' } })
    },
  })
  t.after(() => relay.close())

  for (let i = 0; i < 4; i++) {
    const res = await fetch(`${relay.url}/v1/chat/completions`, {
      method: 'POST', headers: { authorization: 'Bearer relay-token', 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', max_tokens: 64, stream: false }),
    })
    await res.arrayBuffer()
  }
  const summary = relay.summary()
  assert.deepEqual(summary.providerErrorKinds, {
    invalid_key: 1,
    project_or_model_denied: 1,
    invalid_tool_or_signature: 0,
    invalid_request: 1,
    rate_limited: 1,
    other: 0,
  })
  const raw = JSON.stringify(summary)
  assert.equal(raw.includes(secretKey), false)
  assert.equal(raw.includes(secretSession), false)
})
