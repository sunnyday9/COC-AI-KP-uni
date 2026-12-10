import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'

const SAFE_RESPONSE = {
  id: 'chatcmpl-rehearsal', object: 'chat.completion', created: 0, model: 'rehearsal-model',
  choices: [{ index: 0, message: { role: 'assistant', content: '档案室里暂时没有新的发现。' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 8, completion_tokens: 8, total_tokens: 16 },
}

export async function startByokRelay({ token, guard, liveUrl, apiKey, model, timeoutMs = 30_000, maxBodyBytes = 262_144 }) {
  const rows = []
  let blockedRequests = 0
  const blockedReasons = Object.create(null)
  let retries = 0
  let successes = 0
  let injected429 = false
  const server = createServer(async (req, res) => {
    const started = performance.now()
    const row = { status: 'failed', latencyMs: 0, httpStatus: null }
    rows.push(row)
    const finish = status => { row.status = status; row.latencyMs = Math.round(performance.now() - started) }
    const block = reason => { blockedRequests++; blockedReasons[reason] = (blockedReasons[reason] ?? 0) + 1; finish('blocked') }
    try {
      if (req.method !== 'POST' || req.url !== '/v1/chat/completions' || req.headers.authorization !== `Bearer ${token}`) {
        block('relay_auth_or_path')
        res.writeHead(404).end()
        return
      }
      const chunks = []
      let byteCount = 0
      for await (const chunk of req) {
        byteCount += chunk.length
        if (byteCount > maxBodyBytes) {
          block('request_body_too_large')
          res.writeHead(413).end()
          return
        }
        chunks.push(chunk)
      }
      const requestBody = Buffer.concat(chunks)
      let parsed
      try { parsed = JSON.parse(requestBody.toString('utf8')) } catch {
        block('invalid_json')
        res.writeHead(400).end()
        return
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        block('invalid_body')
        res.writeHead(400).end()
        return
      }
      const maxTokens = parsed.max_tokens ?? parsed.max_completion_tokens
      if (parsed.model !== model || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 128 ||
          typeof parsed.stream !== 'boolean') {
        block(parsed.model !== model ? 'model_mismatch' : !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > 128 ? 'token_bound' : 'stream_flag')
        res.writeHead(400).end()
        return
      }
      try {
        guard.check()
        guard.requestStarted()
        row.dispatched = true
      } catch (error) {
        if (error?.name === 'ByokStop') {
          block(error.reason)
          res.writeHead(400).end()
          return
        }
        throw error
      }
      const retryNumber = Number(req.headers['x-stainless-retry-count'] ?? 0)
      if (Number.isSafeInteger(retryNumber) && retryNumber > 0) retries++
      if (!liveUrl) {
        if (process.env.STAGING_BYOK_MOCK_429_ONCE === '1' && !injected429) {
          injected429 = true
          finish('rate_limited')
          row.httpStatus = 429
          res.writeHead(429, { 'content-type': 'application/json', 'retry-after': '0' }).end('{}')
        } else if (parsed.stream) {
          const id = 'chatcmpl-rehearsal'
          const chunk = (delta, finishReason = null) => `data: ${JSON.stringify({ id, object: 'chat.completion.chunk', created: 0, model, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`
          finish('success')
          row.httpStatus = 200
          res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' })
          res.write(chunk({ role: 'assistant' }))
          res.write(chunk({ content: '档案室里暂时没有新的发现。' }))
          res.end(chunk({}, 'stop') + 'data: [DONE]\n\n')
        } else {
          finish('success')
          row.httpStatus = 200
          res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...SAFE_RESPONSE, model }))
        }
        if (row.status === 'success') successes++
        guard.requestFinished()
        return
      }

      const target = new URL(liveUrl)
      target.pathname = `${target.pathname.replace(/\/+$/, '')}/chat/completions`
      const controller = new AbortController()
      const boundedTimeout = Math.min(timeoutMs, guard.remainingMs)
      const timeout = setTimeout(() => {
        if (guard.remainingMs <= 0) guard.stop('time_limit')
        controller.abort()
      }, boundedTimeout)
      try {
        const upstream = await fetch(target, {
          method: 'POST', redirect: 'manual', signal: controller.signal,
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: requestBody,
        })
        if ([301, 302, 303, 307, 308].includes(upstream.status)) {
          await upstream.body?.cancel()
          finish('redirect_blocked')
          row.httpStatus = upstream.status
          res.writeHead(502).end()
          return
        }
        const reader = upstream.body?.getReader()
        const bodyChunks = []
        let responseBytes = 0
        if (reader) {
          while (true) {
            const { done, value } = await reader.read()
            if (done) break
            responseBytes += value.byteLength
            if (responseBytes > maxBodyBytes) {
              await reader.cancel()
              finish('failed')
              row.httpStatus = upstream.status
              res.writeHead(502).end()
              return
            }
            bodyChunks.push(Buffer.from(value))
          }
        }
        const body = Buffer.concat(bodyChunks)
        finish(upstream.status === 429 ? 'rate_limited' : upstream.ok ? 'success' : 'failed')
        row.httpStatus = upstream.status
        if (row.status === 'success') successes++
        const retryAfter = upstream.status === 429 ? upstream.headers.get('retry-after') : null
        const safeRetryAfter = retryAfter && /^\d{1,2}$/.test(retryAfter) && Number(retryAfter) <= 30 ? retryAfter : null
        res.writeHead(upstream.status, {
          'content-type': upstream.headers.get('content-type') ?? 'application/json',
          ...(safeRetryAfter ? { 'retry-after': safeRetryAfter } : {}),
        }).end(body)
      } catch {
        finish(guard.remainingMs <= 0 ? 'timed_out' : 'failed')
        row.httpStatus = 502
        if (!res.headersSent) res.writeHead(502).end()
      } finally {
        clearTimeout(timeout)
        guard.requestFinished()
      }
    } catch (error) {
      if (error?.name === 'ByokStop') {
        block(error.reason)
        res.writeHead(400).end()
        return
      }
      finish('failed')
      if (!res.headersSent) res.writeHead(502).end()
    }
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}`,
    rows,
    close: () => new Promise(resolve => server.close(resolve)),
    summary() {
      const latencies = rows.filter(row => row.dispatched).map(row => row.latencyMs).sort((a, b) => a - b)
      const percentile = q => latencies.length ? latencies[Math.ceil(q * latencies.length) - 1] : null
      return {
        providerRequests: guard.requests,
        blockedRequests,
        blockedReasons,
        latencyMs: { count: latencies.length, p50: percentile(.5), p95: percentile(.95), p99: percentile(.99) },
        retries,
        successfulResponses: successes,
        rateLimits: rows.filter(row => row.status === 'rate_limited').length,
        failures: rows.filter(row => row.status === 'failed' || row.status === 'timed_out' || row.status === 'rejected' || row.status === 'redirect_blocked').length,
        httpStatuses: Object.fromEntries([...new Set(rows.map(row => row.httpStatus).filter(Number.isInteger))]
          .sort((a, b) => a - b).map(status => [status, rows.filter(row => row.httpStatus === status).length])),
        estimatedSpendMicros: guard.spentMicros,
      }
    },
  }
}
