import { createServer } from 'node:http'
import { performance } from 'node:perf_hooks'

const SAFE_RESPONSE = {
  id: 'chatcmpl-rehearsal', object: 'chat.completion', created: 0, model: 'rehearsal-model',
  choices: [{ index: 0, message: { role: 'assistant', content: '档案室里暂时没有新的发现。' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 8, completion_tokens: 8, total_tokens: 16 },
}

const PROVIDER_ERROR_KINDS = Object.freeze([
  'invalid_key', 'project_or_model_denied', 'invalid_tool_or_signature',
  'invalid_request', 'rate_limited', 'other',
])

function classifyProviderError(statusCode, body) {
  if (statusCode === 429) return 'rate_limited'
  let payload
  try { payload = JSON.parse(body.toString('utf8')) } catch { return 'other' }
  const error = payload?.error
  if (!error || typeof error !== 'object' || Array.isArray(error)) return 'other'

  const status = typeof error.status === 'string' ? error.status.toUpperCase() : ''
  const reasons = Array.isArray(error.details)
    ? error.details.filter(detail => detail && typeof detail === 'object' &&
      detail['@type'] === 'type.googleapis.com/google.rpc.ErrorInfo' && typeof detail.reason === 'string')
      .map(detail => detail.reason.toUpperCase())
    : []
  const message = typeof error.message === 'string' ? error.message.toLowerCase() : ''
  const signals = [status, ...reasons]

  if (signals.some(value => /(?:^|_)(?:API_KEY_INVALID|INVALID_API_KEY|API_KEY_EXPIRED|API_KEY_RESTRICTED|API_KEY_SERVICE_BLOCKED|API_KEY_HTTP_REFERRER_BLOCKED|API_KEY_IP_ADDRESS_BLOCKED)(?:_|$)/.test(value)) ||
      /(?:api key|api_key).{0,40}(?:invalid|expired|restricted|not valid)|(?:invalid|expired|restricted).{0,40}(?:api key|api_key)/.test(message)) return 'invalid_key'
  if (signals.some(value => /(?:PERMISSION_DENIED|SERVICE_DISABLED|CONSUMER_INVALID|PROJECT.*(?:DENIED|NOT_FOUND)|MODEL.*(?:DENIED|NOT_FOUND))/.test(value)) ||
      /(?:project|model).{0,40}(?:denied|not found|not enabled|does not exist)|permission denied/.test(message)) return 'project_or_model_denied'
  if (/(?:invalid|unsupported|missing|malformed).{0,40}(?:tool|function declaration|schema)|(?:tool|function declaration|schema).{0,40}(?:invalid|unsupported|missing|malformed)|thought signature.{0,30}(?:invalid|missing)|(?:invalid|missing).{0,30}thought signature/.test(message) ||
      signals.some(value => /(?:INVALID|UNSUPPORTED)_(?:TOOL|FUNCTION|THOUGHT_SIGNATURE)/.test(value))) return 'invalid_tool_or_signature'
  if (status === 'RESOURCE_EXHAUSTED' || /(?:quota exceeded|rate limit|too many requests)/.test(message)) return 'rate_limited'
  if (status === 'INVALID_ARGUMENT' || status === 'BAD_REQUEST' ||
      /(?:invalid request|invalid argument|unknown field|unsupported parameter|required field)/.test(message)) return 'invalid_request'
  return 'other'
}

function parseUsageObject(usage) {
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return { valid: false }
  const promptTokens = usage.prompt_tokens
  const completionTokens = usage.completion_tokens
  const totalTokens = usage.total_tokens
  if (![promptTokens, completionTokens, totalTokens].every(value => Number.isSafeInteger(value) && value >= 0) ||
      totalTokens < promptTokens || totalTokens - promptTokens < completionTokens) return { valid: false }
  const details = usage.completion_tokens_details
  const thinkingTokens = details && typeof details === 'object'
    ? (Number.isSafeInteger(details.reasoning_tokens) && details.reasoning_tokens >= 0
      ? details.reasoning_tokens
      : Number.isSafeInteger(details.thinking_tokens) && details.thinking_tokens >= 0 ? details.thinking_tokens : null)
    : null
  return { valid: true, usage: { promptTokens, completionTokens, totalTokens, thinkingTokens } }
}

function extractUsage(body, contentType) {
  const text = body.toString('utf8')
  const trimmed = text.trimStart()
  if (!contentType?.includes('text/event-stream') && !trimmed.startsWith('data:') && !trimmed.startsWith('event:')) {
    let payload
    try { payload = JSON.parse(text) } catch { return { coverage: 'invalid', usage: null } }
    const parsed = parseUsageObject(payload?.usage)
    return parsed.valid ? { coverage: 'complete', usage: parsed.usage } :
      { coverage: payload?.usage === undefined ? 'missing' : 'invalid', usage: null }
  }

  let sawDone = false
  let usage = null
  let invalidUsage = false
  for (const frame of text.split(/\r?\n\r?\n/)) {
    for (const line of frame.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue
      const data = line.slice(5).trim()
      if (data === '[DONE]') { sawDone = true; continue }
      let payload
      try { payload = JSON.parse(data) } catch { continue }
      if (payload?.usage !== undefined) {
        const parsed = parseUsageObject(payload.usage)
        if (parsed.valid) usage = parsed.usage
        else invalidUsage = true
      }
    }
  }
  if (!sawDone) return { coverage: 'incomplete', usage: null }
  if (!usage) return { coverage: invalidUsage ? 'invalid' : 'missing', usage: null }
  return { coverage: 'complete', usage }
}

function estimateChargeMicros(inputTokens, outputTokens) {
  const estimate = (3n * BigInt(inputTokens) + 25n * BigInt(outputTokens) + 9n) / 10n
  return estimate <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(estimate) : null
}

const OPENCODE_SESSION_PATTERN = /^ses_[A-Za-z0-9._-]{4,120}$/

export function isOpencodeGoUrl(rawUrl) {
  let parsed
  try { parsed = new URL(rawUrl) } catch { return false }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== 'opencode.ai' || parsed.port) return false
  const pathname = parsed.pathname.replace(/\/+$/, '')
  return pathname === '/inference/go' || pathname.startsWith('/inference/go/') ||
    pathname === '/zen/go' || pathname.startsWith('/zen/go/')
}

export async function startByokRelay({ token, guard, liveUrl, apiKey, model, timeoutMs = 30_000,
  maxBodyBytes = 262_144, maxRequestBodyBytes = maxBodyBytes,
  maxOutputTokens = 128, maxResponseBodyBytes = maxOutputTokens > 128 ? 2 * 1024 * 1024 : maxBodyBytes,
  usageEnabled = false, port = 0, opencodeSession = null, fetchImpl = fetch }) {
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 2560) throw new Error('invalid output token bound')
  if (!Number.isSafeInteger(port) || port < 0 || port > 65_535) throw new Error('invalid relay port')
  if (opencodeSession !== null && (typeof opencodeSession !== 'string' || !OPENCODE_SESSION_PATTERN.test(opencodeSession))) {
    throw new Error('invalid opencode session header')
  }
  if (usageEnabled) {
    let base
    try { base = new URL(liveUrl) } catch { throw new Error('usage accounting requires the fixed Gemini Developer API base URL') }
    if (base.protocol !== 'https:' || base.hostname !== 'generativelanguage.googleapis.com' || base.port || base.username || base.password ||
        base.search || base.hash || base.pathname.replace(/\/$/, '') !== '/v1beta/openai' || model !== 'gemini-3.5-flash-lite') {
      throw new Error('usage accounting is limited to gemini-3.5-flash-lite on the fixed Gemini Developer API base URL')
    }
  }
  const rows = []
  let blockedRequests = 0
  const blockedReasons = Object.create(null)
  let retries = 0
  let successes = 0
  let injected429 = false
  const providerErrorKinds = Object.fromEntries(PROVIDER_ERROR_KINDS.map(kind => [kind, 0]))
  const usage = {
    optedIn: usageEnabled,
    coverage: { responses: 0, complete: 0, missing: 0, invalid: 0, incomplete: 0, withThinkingTokens: 0 },
    tokenCounts: { prompt: 0, completion: 0, thinking: 0, total: 0, pricedOutput: 0 },
    usageEstimateRequests: 0,
    usageEstimatedChargeMicros: 0,
  }
  const activeHandlers = new Set()
  const handleRequest = async (req, res) => {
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
        if (byteCount > maxRequestBodyBytes) {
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
      if (parsed.model !== model || !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > maxOutputTokens ||
          typeof parsed.stream !== 'boolean') {
        block(parsed.model !== model ? 'model_mismatch' : !Number.isSafeInteger(maxTokens) || maxTokens < 1 || maxTokens > maxOutputTokens ? 'token_bound' : 'stream_flag')
        res.writeHead(400).end()
        return
      }
      if (usageEnabled && ((parsed.n !== undefined && parsed.n !== 1) ||
          (parsed.service_tier !== undefined && parsed.service_tier !== 'default'))) {
        block('usage_request_profile')
        res.writeHead(400).end()
        return
      }
      try {
        guard.check()
        row.requestId = guard.requestStarted()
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
          providerErrorKinds.rate_limited++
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
        guard.requestFinished(row.requestId)
        return
      }

      const target = new URL(liveUrl)
      target.pathname = `${target.pathname.replace(/\/+$/, '')}/chat/completions`
      const upstreamRequestBody = usageEnabled && parsed.stream
        ? Buffer.from(JSON.stringify({ ...parsed, stream_options: {
          ...(parsed.stream_options && typeof parsed.stream_options === 'object' && !Array.isArray(parsed.stream_options)
            ? parsed.stream_options : {}),
          include_usage: true,
        } }))
        : requestBody
      const controller = new AbortController()
      const boundedTimeout = Math.min(timeoutMs, guard.remainingMs)
      const timeout = setTimeout(() => {
        if (guard.remainingMs <= 0) guard.stop('time_limit')
        controller.abort()
      }, boundedTimeout)
      try {
        const upstream = await fetchImpl(target, {
          method: 'POST', redirect: 'manual', signal: controller.signal,
          headers: {
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
            ...(opencodeSession ? { 'x-opencode-session': opencodeSession } : {}),
          },
          body: upstreamRequestBody,
        })
        if (usageEnabled && upstream.status >= 400 && upstream.status <= 599) guard.releaseRequest(row.requestId)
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
            if (responseBytes > maxResponseBodyBytes) {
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
        if (!upstream.ok) providerErrorKinds[classifyProviderError(upstream.status, body)]++
        if (usageEnabled && upstream.ok) {
          usage.coverage.responses++
          const result = extractUsage(body, upstream.headers.get('content-type'))
          usage.coverage[result.coverage]++
          if (result.usage) {
            const counts = result.usage
            usage.tokenCounts.prompt += counts.promptTokens
            usage.tokenCounts.completion += counts.completionTokens
            usage.tokenCounts.total += counts.totalTokens
            if (counts.thinkingTokens !== null) {
              usage.coverage.withThinkingTokens++
              usage.tokenCounts.thinking += counts.thinkingTokens
            }
            const outputTokens = Math.max(counts.totalTokens - counts.promptTokens,
              counts.completionTokens + (counts.thinkingTokens ?? 0))
            const estimate = estimateChargeMicros(counts.promptTokens, outputTokens)
            if (estimate !== null && guard.settleRequest(row.requestId, estimate)) {
              usage.tokenCounts.pricedOutput += outputTokens
              usage.usageEstimateRequests++
              usage.usageEstimatedChargeMicros += estimate
            } else {
              guard.markRequestUnknown(row.requestId)
              guard.stop('spending_cap')
            }
          } else {
            guard.markRequestUnknown(row.requestId)
          }
        }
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
        guard.requestFinished(row.requestId)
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
  }
  const server = createServer((req, res) => {
    const handler = handleRequest(req, res)
    activeHandlers.add(handler)
    handler.then(
      () => activeHandlers.delete(handler),
      () => activeHandlers.delete(handler),
    )
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(port, '127.0.0.1', resolve)
  })
  const address = server.address()
  let closePromise
  return {
    url: `http://127.0.0.1:${address.port}`,
    rows,
    close() {
      if (!closePromise) {
        closePromise = new Promise(resolve => server.close(resolve)).then(async () => {
          await Promise.allSettled([...activeHandlers])
        })
      }
      return closePromise
    },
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
        providerErrorKinds: { ...providerErrorKinds },
        estimatedSpendMicros: guard.spentMicros,
        spending: guard.ledger,
        usage: structuredClone(usage),
      }
    },
  }
}
