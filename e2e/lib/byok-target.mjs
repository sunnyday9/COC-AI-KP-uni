import { randomBytes, randomUUID, X509Certificate } from 'node:crypto'
import { createRequire } from 'node:module'
import { setTimeout as delay } from 'node:timers/promises'
import { Agent, fetch as undiciFetch } from 'undici'
import { redactSecrets } from '../staging/target-dependencies.mjs'
import { createByokGuard, DOCUMENTED_LIMITS } from './byok-guard.mjs'
import { isOpencodeGoUrl, OPENCODE_SESSION_PATTERN, startByokRelay } from './byok-relay.mjs'

const require = createRequire(import.meta.url)
const WebSocket = require('ws')

const SCENARIOS = new Set(['smoke', 'guard-deadline', 'guard-turns', 'guard-requests', 'guard-spend'])
const WORKFLOWS = new Set(['dossier', 'rag'])
const AUTH_TOKEN_PATTERN = /^[\x21-\x7e]{16,4096}$/
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const DIGITS_PATTERN = /^[0-9]+$/
const PEM_CERT_PATTERN = /-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g
const DEFAULT_MOCK_RELAY_BASE_URL = 'https://byok-relay.invalid/v1'
const DEFAULT_MOCK_MODEL = 'rehearsal-model'
const DEFAULT_MAX_OUTPUT_TOKENS = 128
const MAX_OUTPUT_TOKENS_CEILING = 2560
const DEFAULT_ACTION_TIMEOUT_MS = 35_000
const DEFAULT_CONNECT_TIMEOUT_MS = 15_000
const MAX_TIMER_TIMEOUT_MS = 2_147_483_647
const VALID_SMOKE_STOP_REASONS = new Set(['time_limit', 'turn_limit', 'request_limit', 'spending_cap'])
const GUARD_EXPECTED_STOP_REASON = Object.freeze({
  'guard-deadline': 'time_limit',
  'guard-turns': 'turn_limit',
  'guard-requests': 'request_limit',
  'guard-spend': 'spending_cap',
})

export const TARGET_BYOK_FAILURE_CODES = Object.freeze([
  'INVALID_SCENARIO',
  'GUARD_SCENARIO_LIVE_FORBIDDEN',
  'INVALID_WORKFLOW',
  'INVALID_GATEWAY_ORIGINS',
  'GATEWAY_ORIGIN_INSECURE',
  'GATEWAY_ORIGIN_UNSAFE_HOST',
  'GATEWAY_ORIGINS_NOT_DISTINCT',
  'INVALID_GATEWAY_CA',
  'INVALID_AUTH_TOKEN',
  'INVALID_STORY_IDS',
  'INVALID_RELAY_BASE_URL',
  'RELAY_BASE_URL_UNSAFE_HOST',
  'INVALID_RELAY_PORT',
  'LIVE_APPROVAL_REQUIRED',
  'INVALID_LIVE_CONFIG',
  'INVALID_PROVIDER_URL',
  'PROVIDER_URL_UNSAFE_HOST',
  'INVALID_OPENCODE_SESSION',
  'INVALID_MODEL',
  'INVALID_MAX_OUTPUT_TOKENS',
  'INVALID_DURATION_MS',
  'INVALID_SPEND_CAP',
  'INVALID_REQUEST_COST',
  'INVALID_TIMEOUT',
  'AUTH_CHECK_FAILED',
  'SETTINGS_SAVE_FAILED',
  'FIXTURE_API_FAILED',
  'WEBSOCKET_CONNECT_FAILED',
  'SOCKET_CLOSED',
  'FIXTURE_TIMEOUT',
  'PROVIDER_RESPONSE_MISSING',
  'ROOM_OPERATION_FAILED',
  'SMOKE_CHECKPOINTS_MISSING',
  'GUARD_STOP_MISMATCH',
  'INVALID_REPORT_PATH',
  'REPORT_FILE_UNAVAILABLE',
  'SECRET_LEAK_DETECTED',
  'TARGET_BYOK_FAILED',
])

const FAILURE_CODE_SET = new Set(TARGET_BYOK_FAILURE_CODES)

export class TargetByokError extends Error {
  constructor(code) {
    const safeCode = FAILURE_CODE_SET.has(code) ? code : 'TARGET_BYOK_FAILED'
    super(safeCode)
    this.name = 'TargetByokError'
    this.code = safeCode
  }
}

function fail(code) {
  throw new TargetByokError(code)
}

function isLocalhostHostname(host) {
  return host === 'localhost' || host.endsWith('.localhost') ||
    host === 'localhost.localdomain' || host.endsWith('.localhost.localdomain')
}

function parseIpv6Groups(host) {
  let canonical
  try {
    canonical = new URL(`https://[${host}]`).hostname.slice(1, -1)
  } catch {
    return null
  }
  const halves = canonical.split('::')
  if (halves.length > 2) return null
  let parts
  if (halves.length === 1) {
    parts = halves[0] ? halves[0].split(':') : []
    if (parts.length !== 8) return null
  } else {
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves[1] ? halves[1].split(':') : []
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    parts = [...left, ...Array(missing).fill('0'), ...right]
  }
  const groups = parts.map(part => parseInt(part, 16))
  return groups.every(group => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null
}

function isUnsafeIpv4Octets(a, b) {
  if (a === 0 || a === 10 || a === 127) return true
  if (a === 169 && b === 254) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  return false
}

function isUnsafeIpv6(groups) {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  if (g0 === 0x0064 && g1 === 0xff9b) return true
  if (g0 === 0x2002) return true
  if (g0 === 0x2001 && g1 === 0) return true
  if ((g0 & 0xfe00) === 0xfc00) return true
  if ((g0 & 0xffc0) === 0xfe80) return true
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true
  const lowFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (lowFiveZero && (g5 === 0 || g5 === 0xffff)) {
    if (g5 === 0 && g6 === 0 && (g7 === 0 || g7 === 1)) return true
    if (isUnsafeIpv4Octets(g6 >> 8, g6 & 0xff)) return true
  }
  return false
}

function isUnsafeHost(hostname) {
  let host = String(hostname).toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  host = host.replace(/\.+$/, '')
  if (!host) return true
  if (isLocalhostHostname(host)) return true
  if (host.includes(':')) {
    const groups = parseIpv6Groups(host)
    return groups === null || isUnsafeIpv6(groups)
  }
  let canonical
  try {
    canonical = new URL(`https://${host}`).hostname.toLowerCase().replace(/\.+$/, '')
  } catch {
    return true
  }
  if (isLocalhostHostname(canonical)) return true
  const octets = canonical.split('.')
  if (octets.length !== 4 || !octets.every(part => /^\d{1,3}$/.test(part))) return false
  const numbers = octets.map(Number)
  if (numbers.some(value => value > 255)) return true
  return isUnsafeIpv4Octets(numbers[0], numbers[1])
}

function canonicalOriginKey(parsed) {
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  return `${parsed.protocol}//${hostname}${parsed.port ? `:${parsed.port}` : ''}`
}

function parseStrictInt(raw, fallback, code, { min, max }) {
  if (raw === undefined) {
    if (fallback === undefined) fail(code)
    return fallback
  }
  let value
  if (typeof raw === 'string') {
    if (!DIGITS_PATTERN.test(raw)) fail(code)
    value = Number(raw)
  } else if (typeof raw === 'number') {
    value = raw
  } else {
    fail(code)
  }
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(code)
  return value
}

function parsePositiveTimeout(raw, fallback) {
  return parseStrictInt(raw, fallback, 'INVALID_TIMEOUT', { min: 1, max: MAX_TIMER_TIMEOUT_MS })
}

function parseGatewayOrigins(raw, mode) {
  if (!Array.isArray(raw) || raw.length !== 2) fail('INVALID_GATEWAY_ORIGINS')
  const parsedOrigins = raw.map(entry => {
    if (typeof entry !== 'string' || !entry || entry !== entry.trim() || entry.length > 2048) {
      fail('INVALID_GATEWAY_ORIGINS')
    }
    let parsed
    try {
      parsed = new URL(entry)
    } catch {
      fail('INVALID_GATEWAY_ORIGINS')
    }
    if (mode === 'live') {
      if (parsed.protocol !== 'https:') fail('GATEWAY_ORIGIN_INSECURE')
    } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      fail('GATEWAY_ORIGIN_INSECURE')
    }
    if (parsed.username || parsed.password) fail('INVALID_GATEWAY_ORIGINS')
    if (mode === 'live' && isUnsafeHost(parsed.hostname)) fail('GATEWAY_ORIGIN_UNSAFE_HOST')
    if (entry !== parsed.origin) fail('INVALID_GATEWAY_ORIGINS')
    return parsed
  })
  if (mode === 'live' && canonicalOriginKey(parsedOrigins[0]) === canonicalOriginKey(parsedOrigins[1])) {
    fail('GATEWAY_ORIGINS_NOT_DISTINCT')
  }
  return [parsedOrigins[0].origin, parsedOrigins[1].origin]
}

function parseGatewayCaPem(raw) {
  if (raw === undefined) return undefined
  if (typeof raw !== 'string') fail('INVALID_GATEWAY_CA')
  const blocks = raw.match(PEM_CERT_PATTERN) ?? []
  if (!blocks.length) fail('INVALID_GATEWAY_CA')
  for (const block of blocks) {
    let cert
    try {
      cert = new X509Certificate(block)
    } catch {
      fail('INVALID_GATEWAY_CA')
    }
    if (!cert.ca) fail('INVALID_GATEWAY_CA')
  }
  return `${blocks.join('\n')}\n`
}

function parseStoryIds(raw) {
  if (!Array.isArray(raw) || raw.length < 1 || raw.length > 2) fail('INVALID_STORY_IDS')
  for (const id of raw) {
    if (typeof id !== 'string' || !ID_PATTERN.test(id)) fail('INVALID_STORY_IDS')
  }
  return raw.length === 1 ? [raw[0], raw[0]] : [raw[0], raw[1]]
}

function parseBaseUrl(raw, { mode, invalidCode, unsafeHostCode, requireHttps }) {
  if (typeof raw !== 'string' || !raw || raw !== raw.trim() || raw.length > 2048) fail(invalidCode)
  let parsed
  try {
    parsed = new URL(raw)
  } catch {
    fail(invalidCode)
  }
  if (requireHttps || mode === 'live') {
    if (parsed.protocol !== 'https:') fail(invalidCode)
  } else if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    fail(invalidCode)
  }
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail(invalidCode)
  }
  const normalizedPath = parsed.pathname.replace(/\/+$/, '')
  if (normalizedPath.endsWith('/chat/completions')) fail(invalidCode)
  if ((requireHttps || mode === 'live') && isUnsafeHost(parsed.hostname)) fail(unsafeHostCode)
  return `${parsed.origin}${normalizedPath}`
}

export function parseTargetByokConfig({ options = {}, env = {} } = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) fail('INVALID_LIVE_CONFIG')
  if (!env || typeof env !== 'object') fail('INVALID_LIVE_CONFIG')
  if (options.live !== undefined && typeof options.live !== 'boolean') fail('INVALID_LIVE_CONFIG')

  const mode = options.live === true ? 'live' : 'mock'
  const scenario = options.scenario ?? 'smoke'
  if (typeof scenario !== 'string' || !SCENARIOS.has(scenario)) fail('INVALID_SCENARIO')
  if (mode === 'live' && scenario !== 'smoke') fail('GUARD_SCENARIO_LIVE_FORBIDDEN')

  const workflow = options.workflow ?? 'dossier'
  if (typeof workflow !== 'string' || !WORKFLOWS.has(workflow)) fail('INVALID_WORKFLOW')

  const gatewayOrigins = parseGatewayOrigins(options.gatewayOrigins, mode)
  const gatewayCaPem = parseGatewayCaPem(options.gatewayCaPem)

  if (typeof env.STAGING_BYOK_AUTH_TOKEN !== 'string') fail('INVALID_AUTH_TOKEN')
  const authToken = env.STAGING_BYOK_AUTH_TOKEN.trim()
  if (!AUTH_TOKEN_PATTERN.test(authToken)) fail('INVALID_AUTH_TOKEN')

  const storyIds = parseStoryIds(options.storyIds)

  const rawRelayBaseUrl = options.relayBaseUrl !== undefined
    ? options.relayBaseUrl
    : (mode === 'mock' ? DEFAULT_MOCK_RELAY_BASE_URL : undefined)
  const relayBaseUrl = parseBaseUrl(rawRelayBaseUrl, {
    mode,
    invalidCode: 'INVALID_RELAY_BASE_URL',
    unsafeHostCode: 'RELAY_BASE_URL_UNSAFE_HOST',
    requireHttps: false,
  })

  if (options.relayBindPort !== undefined && typeof options.relayBindPort !== 'number') {
    fail('INVALID_RELAY_PORT')
  }
  const relayBindPort = options.relayBindPort === undefined
    ? 0
    : parseStrictInt(options.relayBindPort, 0, 'INVALID_RELAY_PORT', { min: 0, max: 65_535 })

  const rawMaxOutputTokens = options.maxOutputTokens !== undefined
    ? options.maxOutputTokens
    : (mode === 'live' ? env.STAGING_BYOK_MAX_OUTPUT_TOKENS : undefined)
  const maxOutputTokens = parseStrictInt(rawMaxOutputTokens, DEFAULT_MAX_OUTPUT_TOKENS,
    'INVALID_MAX_OUTPUT_TOKENS', { min: 1, max: MAX_OUTPUT_TOKENS_CEILING })

  const rawDurationMs = options.durationMs !== undefined
    ? options.durationMs
    : (mode === 'live' ? env.STAGING_BYOK_WINDOW_MS : undefined)
  const durationMs = parseStrictInt(rawDurationMs, DOCUMENTED_LIMITS.durationMs,
    'INVALID_DURATION_MS', { min: 1, max: DOCUMENTED_LIMITS.durationMs })

  const rawSpendCap = options.spendCapMicros !== undefined
    ? options.spendCapMicros
    : (mode === 'live' ? env.STAGING_BYOK_SPEND_CAP_MICROS : undefined)
  const spendCapMicros = parseStrictInt(rawSpendCap, mode === 'mock' ? 50 : undefined,
    'INVALID_SPEND_CAP', { min: 1, max: Number.MAX_SAFE_INTEGER })

  const rawRequestCost = options.requestCostMicros !== undefined
    ? options.requestCostMicros
    : (mode === 'live' ? env.STAGING_BYOK_REQUEST_COST_MICROS : undefined)
  const requestCostMicros = parseStrictInt(rawRequestCost, mode === 'mock' ? 1 : undefined,
    'INVALID_REQUEST_COST', { min: 1, max: spendCapMicros })

  const rawModel = mode === 'live' ? env.STAGING_BYOK_MODEL : (options.model ?? DEFAULT_MOCK_MODEL)
  if (typeof rawModel !== 'string') fail('INVALID_MODEL')
  const model = rawModel.trim()
  if (!model || model.length > 256 || /[\x00-\x1f\x7f]/.test(model)) fail('INVALID_MODEL')

  if (env.STAGING_BYOK_OPENCODE_SESSION !== undefined && typeof env.STAGING_BYOK_OPENCODE_SESSION !== 'string') {
    fail('INVALID_OPENCODE_SESSION')
  }
  const rawSession = env.STAGING_BYOK_OPENCODE_SESSION?.trim()
  if (rawSession && !OPENCODE_SESSION_PATTERN.test(rawSession)) fail('INVALID_OPENCODE_SESSION')

  const usageEnabled = mode === 'live' && env.STAGING_BYOK_GEMINI_USAGE === '1'
  const actionTimeoutMs = parsePositiveTimeout(options.actionTimeoutMs, DEFAULT_ACTION_TIMEOUT_MS)
  const connectTimeoutMs = parsePositiveTimeout(options.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)

  let live = null
  if (mode === 'live') {
    if (env.STAGING_BYOK_APPROVED !== '1') fail('LIVE_APPROVAL_REQUIRED')
    if (typeof env.STAGING_BYOK_API_KEY !== 'string') fail('INVALID_LIVE_CONFIG')
    const apiKey = env.STAGING_BYOK_API_KEY.trim()
    if (!apiKey) fail('INVALID_LIVE_CONFIG')
    const providerUrl = parseBaseUrl(env.STAGING_BYOK_PROVIDER_URL, {
      mode: 'live',
      invalidCode: 'INVALID_PROVIDER_URL',
      unsafeHostCode: 'PROVIDER_URL_UNSAFE_HOST',
      requireHttps: true,
    })
    if (usageEnabled) {
      const parsedProvider = new URL(providerUrl)
      if (parsedProvider.hostname !== 'generativelanguage.googleapis.com' ||
          parsedProvider.port ||
          parsedProvider.pathname.replace(/\/$/, '') !== '/v1beta/openai' ||
          model !== 'gemini-3.5-flash-lite') {
        fail('INVALID_LIVE_CONFIG')
      }
    }
    live = {
      apiKey,
      model,
      url: providerUrl,
      spendCapMicros,
      requestCostMicros,
      durationMs,
      maxOutputTokens,
      usageEnabled,
    }
  }

  const opencodeSession = mode === 'live' && isOpencodeGoUrl(live.url)
    ? (rawSession || `ses_${randomBytes(12).toString('hex')}`)
    : null

  return {
    mode,
    scenario,
    workflow,
    gatewayOrigins,
    ...(gatewayCaPem !== undefined ? { gatewayCaPem } : {}),
    authToken,
    storyIds,
    relayBaseUrl,
    relayBindPort,
    model,
    maxOutputTokens,
    durationMs,
    spendCapMicros,
    requestCostMicros,
    usageEnabled,
    actionTimeoutMs,
    connectTimeoutMs,
    opencodeSession,
    live,
  }
}

function emptyMetrics(usageEnabled) {
  return {
    providerRequests: 0,
    blockedRequests: 0,
    blockedReasons: {},
    latencyMs: { count: 0, p50: null, p95: null, p99: null },
    retries: 0,
    successfulResponses: 0,
    rateLimits: 0,
    failures: 0,
    httpStatuses: {},
    providerErrorKinds: {},
    estimatedSpendMicros: 0,
    spending: {
      reservedMicros: 0,
      pendingMicros: 0,
      settledMicros: 0,
      unknownMicros: 0,
      releasedMicros: 0,
      pendingRequests: 0,
      settledRequests: 0,
      unknownRequests: 0,
      releasedRequests: 0,
      committedMicros: 0,
    },
    usage: {
      optedIn: usageEnabled,
      coverage: { responses: 0, complete: 0, missing: 0, invalid: 0, incomplete: 0, withThinkingTokens: 0 },
      tokenCounts: { prompt: 0, completion: 0, thinking: 0, total: 0, pricedOutput: 0 },
      usageEstimateRequests: 0,
      usageEstimatedChargeMicros: 0,
    },
  }
}

function buildSyntheticSheet() {
  return {
    playerName: 'Synthetic Investigator',
    occupationName: 'Archivist',
    derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 50, sanMax: 50 },
    attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 },
    skills: { Fighting: 50 },
  }
}

function toWebSocketUrl(origin, authToken) {
  const url = new URL(origin)
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:'
  url.pathname = '/ws'
  url.searchParams.set('token', authToken)
  return url.href
}

async function closeSocket(socket) {
  if (!socket || socket.readyState === WebSocket.CLOSED) return
  await new Promise(resolve => {
    const timer = setTimeout(() => {
      try { socket.terminate() } catch {}
      resolve()
    }, 1500)
    socket.addEventListener('close', () => { clearTimeout(timer); resolve() }, { once: true })
    try {
      if (socket.readyState === WebSocket.CONNECTING) socket.terminate()
      else socket.close()
    } catch {
      clearTimeout(timer)
      resolve()
    }
  })
}

function buildRedactionVariants(secretValues) {
  const variants = []
  for (const secret of new Set(secretValues)) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    for (const variant of [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]) {
      if (variant.length >= 4) variants.push(variant)
    }
  }
  return variants.sort((a, b) => b.length - a.length)
}

function redactReportStrings(value, secretValues) {
  const variants = buildRedactionVariants(secretValues)
  let replacements = 0
  const scrubString = text => {
    let next = text
    for (const variant of variants) {
      if (next.includes(variant)) {
        next = next.split(variant).join('[REDACTED]')
        replacements += 1
      }
    }
    return next
  }
  const visit = node => {
    if (typeof node === 'string') return scrubString(node)
    if (Array.isArray(node)) return node.map(visit)
    if (node && typeof node === 'object') {
      const out = {}
      for (const [key, item] of Object.entries(node)) {
        out[scrubString(key)] = visit(item)
      }
      return out
    }
    return node
  }
  return { value: visit(value), replacements }
}

export async function runTargetByokRehearsal(config) {
  if (!config || typeof config !== 'object') fail('INVALID_LIVE_CONFIG')
  const actionTimeoutMs = parsePositiveTimeout(config.actionTimeoutMs, DEFAULT_ACTION_TIMEOUT_MS)
  const connectTimeoutMs = parsePositiveTimeout(config.connectTimeoutMs, DEFAULT_CONNECT_TIMEOUT_MS)

  const startedAt = new Date().toISOString()
  const guardOverrides = config.scenario === 'guard-deadline'
    ? { durationMs: 1 }
    : config.scenario === 'guard-turns'
      ? { turnLimit: 1 }
      : config.scenario === 'guard-requests'
        ? { requestLimit: 1 }
        : config.scenario === 'guard-spend'
          ? { spendCapMicros: 1, requestCostMicros: 1 }
          : {}
  const guard = createByokGuard({
    durationMs: config.durationMs,
    requestLimit: DOCUMENTED_LIMITS.providerRequests,
    turnLimit: DOCUMENTED_LIMITS.completedTurns,
    spendCapMicros: config.spendCapMicros,
    requestCostMicros: config.requestCostMicros,
    ...guardOverrides,
  })
  const relayToken = randomBytes(32).toString('hex')
  const roomIds = []
  const openSockets = new Set()
  const distinctOrigins = canonicalOriginKey(new URL(config.gatewayOrigins[0])) !==
    canonicalOriginKey(new URL(config.gatewayOrigins[1]))
  const report = {
    schemaVersion: 2,
    kind: 'aikp-target-byok-report',
    mode: config.mode,
    scenario: config.scenario,
    workflow: config.workflow,
    startedAt,
    finishedAt: null,
    status: 'failed',
    stopReason: null,
    maxOutputTokens: config.maxOutputTokens,
    gateways: {
      configuredCount: 2,
      distinctOrigins,
      primaryConnected: false,
      secondaryConnected: false,
    },
    rooms: { created: 0, reachedPlaying: 0 },
    reconnects: { attempted: 0, verified: 0 },
    roomErrors: { operationUnavailable: 0, other: 0 },
    completedTurns: 0,
    postReconnectTurns: 0,
    metrics: null,
    failureStage: null,
    failureCode: null,
    reportRedaction: { verified: true, replacements: 0 },
  }

  let dispatcher = null
  let relay = null
  let failureStage = 'preflight'
  let thrown = null

  async function api(origin, route, body, method, failureCode) {
    let res
    try {
      res = await undiciFetch(`${origin}${route}`, {
        method,
        redirect: 'error',
        signal: AbortSignal.timeout(actionTimeoutMs),
        ...(dispatcher ? { dispatcher } : {}),
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.authToken}`,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch {
      fail(failureCode)
    }
    let data
    try {
      data = await res.json()
    } catch {
      fail(failureCode)
    }
    if (!res.ok || data?.ok === false) fail(failureCode)
    return data
  }

  function openSocket(origin) {
    const wsOptions = config.gatewayCaPem
      ? { ca: config.gatewayCaPem, rejectUnauthorized: true }
      : undefined
    const socket = wsOptions
      ? new WebSocket(toWebSocketUrl(origin, config.authToken), wsOptions)
      : new WebSocket(toWebSocketUrl(origin, config.authToken))
    openSockets.add(socket)
    const frames = []
    const waiters = []
    const wakeAll = () => {
      for (const wake of waiters.splice(0)) wake()
    }
    socket.addEventListener('error', () => { wakeAll() })
    socket.addEventListener('close', () => {
      openSockets.delete(socket)
      wakeAll()
    })
    socket.addEventListener('message', event => {
      let frame
      try {
        frame = JSON.parse(typeof event.data === 'string' ? event.data : String(event.data))
      } catch {
        return
      }
      frames.push(frame)
      if (frame.type === 'room:event' && frame.eventType === 'message_appended' && frame.payload?.message?.role === 'kp') {
        report.completedTurns = guard.completeKeeper(frame.payload.message.id)
      }
      if (frame.type === 'room:state' && Array.isArray(frame.snapshot?.messages)) {
        for (const message of frame.snapshot.messages) {
          if (message?.role === 'kp') report.completedTurns = guard.completeKeeper(message.id)
        }
      }
      if (frame.type === 'room:error') {
        if (frame.error === 'room operation unavailable') report.roomErrors.operationUnavailable++
        else report.roomErrors.other++
      }
      wakeAll()
    })
    const waitForOpen = () => new Promise((resolve, reject) => {
      if (socket.readyState === WebSocket.OPEN) {
        resolve()
        return
      }
      let settled = false
      const finish = fn => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        socket.removeEventListener('open', onOpen)
        socket.removeEventListener('error', onError)
        socket.removeEventListener('close', onClose)
        fn()
      }
      const onOpen = () => finish(resolve)
      const onError = () => finish(() => reject(new TargetByokError('WEBSOCKET_CONNECT_FAILED')))
      const onClose = () => finish(() => reject(new TargetByokError('WEBSOCKET_CONNECT_FAILED')))
      const timer = setTimeout(
        () => finish(() => reject(new TargetByokError('WEBSOCKET_CONNECT_FAILED'))),
        connectTimeoutMs,
      )
      socket.addEventListener('open', onOpen, { once: true })
      socket.addEventListener('error', onError, { once: true })
      socket.addEventListener('close', onClose, { once: true })
    })
    const waitFor = async predicate => {
      const deadline = performance.now() + actionTimeoutMs
      while (performance.now() < deadline) {
        const match = frames.find(predicate)
        if (match) return match
        guard.expire()
        if (guard.reason) throw new Error('GUARD_STOP')
        if (frames.some(frame => frame.type === 'room:error')) fail('ROOM_OPERATION_FAILED')
        if (socket.readyState === WebSocket.CLOSED) fail('SOCKET_CLOSED')
        await Promise.race([new Promise(resolve => waiters.push(resolve)), delay(120)])
      }
      fail('FIXTURE_TIMEOUT')
    }
    return { socket, frames, waitForOpen, waitFor }
  }

  async function createRoom(gatewayOrigin, index) {
    failureStage = index === 0 ? 'room_1_create' : 'room_2_create'
    const room = await api(gatewayOrigin, '/api/rooms/solo', {
      storyId: config.storyIds[index],
      workflow: config.workflow,
      name: `Synthetic ${index + 1}`,
      sheet: buildSyntheticSheet(),
    }, 'POST', 'FIXTURE_API_FAILED')
    if (typeof room?.roomId !== 'string' || !room.roomId) fail('FIXTURE_API_FAILED')
    roomIds.push(room.roomId)
    report.rooms.created += 1
    return { roomId: room.roomId, storyId: config.storyIds[index] }
  }

  async function playRoom(room, userSocket, index) {
    failureStage = index === 0 ? 'room_1_play' : 'room_2_play'
    const before = relay.summary().successfulResponses
    userSocket.socket.send(JSON.stringify({ type: 'room:join', roomId: room.roomId }))
    const state = await userSocket.waitFor(frame => frame.type === 'room:state' && frame.roomId === room.roomId)
    if (state.snapshot?.phase !== 'playing') fail('ROOM_OPERATION_FAILED')
    if (!state.snapshot?.messages?.some(message => message?.role === 'kp')) {
      await userSocket.waitFor(frame => frame.type === 'room:event' && frame.roomId === room.roomId &&
        frame.eventType === 'message_appended' && frame.payload?.message?.role === 'kp')
    }
    if (relay.summary().successfulResponses <= before) fail('PROVIDER_RESPONSE_MISSING')
    report.rooms.reachedPlaying += 1
  }

  async function performTurn(roomId, userSocket, turnNumber) {
    failureStage = 'alternating_turn'
    const actionId = `target-byok-turn-${turnNumber}-${randomUUID()}`
    const observedBefore = new Set(
      userSocket.frames
        .filter(frame => frame.type === 'room:event' && frame.roomId === roomId)
        .map(frame => frame.seq)
        .filter(Number.isSafeInteger),
    )
    const before = relay.summary().successfulResponses
    userSocket.socket.send(JSON.stringify({
      type: 'room:action',
      roomId,
      actionId,
      action: { type: 'chat', payload: { content: 'I inspect the archive door.' } },
    }))
    await userSocket.waitFor(frame => frame.type === 'room:action:result' && frame.actionId === actionId && frame.status === 'pending')
    await userSocket.waitFor(frame => frame.type === 'room:event' && frame.roomId === roomId &&
      frame.eventType === 'message_appended' && frame.payload?.message?.role === 'kp' && !observedBefore.has(frame.seq))
    if (relay.summary().successfulResponses <= before) fail('PROVIDER_RESPONSE_MISSING')
  }

  try {
    if (config.gatewayCaPem) {
      dispatcher = new Agent({ connect: { ca: config.gatewayCaPem, rejectUnauthorized: true } })
    }
    failureStage = 'relay_start'
    relay = await startByokRelay({
      token: relayToken,
      guard,
      liveUrl: config.live?.url ?? null,
      apiKey: config.live?.apiKey,
      model: config.model,
      maxOutputTokens: config.maxOutputTokens,
      usageEnabled: config.usageEnabled,
      port: config.relayBindPort,
      opencodeSession: config.opencodeSession ?? null,
    })
    if (typeof config.onRelayReady === 'function') {
      await config.onRelayReady({ url: relay.url, port: Number(new URL(relay.url).port) })
    }

    if (config.scenario === 'guard-deadline') {
      while (guard.remainingMs > 0) await delay(1)
      const blocked = await undiciFetch(`${relay.url}/v1/chat/completions`, {
        method: 'POST',
        redirect: 'error',
        signal: AbortSignal.timeout(1_000),
        headers: { 'content-type': 'application/json', authorization: `Bearer ${relayToken}` },
        body: JSON.stringify({ model: config.model, max_tokens: Math.min(32, config.maxOutputTokens), stream: false }),
      })
      await blocked.arrayBuffer()
      if (blocked.ok || guard.requests !== 0 || relay.summary().blockedRequests !== 1) {
        fail('GUARD_STOP_MISMATCH')
      }
    } else {
      failureStage = 'auth_check'
      const me = await api(config.gatewayOrigins[0], '/api/auth/me', undefined, 'GET', 'AUTH_CHECK_FAILED')
      if (!Number.isSafeInteger(me?.user?.id)) fail('AUTH_CHECK_FAILED')

      failureStage = 'save_provider_settings'
      await api(config.gatewayOrigins[0], '/api/settings', {
        ai: {
          protocol: 'openai_chat',
          baseUrl: config.relayBaseUrl,
          apiKey: relayToken,
          model: config.model,
          temperature: 0,
          maxTokens: config.maxOutputTokens,
        },
      }, 'PUT', 'SETTINGS_SAVE_FAILED')

      const rooms = [
        await createRoom(config.gatewayOrigins[0], 0),
        await createRoom(config.gatewayOrigins[1], 1),
      ]

      failureStage = 'ws_connect_primary'
      const primary = openSocket(config.gatewayOrigins[0])
      await primary.waitForOpen()
      report.gateways.primaryConnected = true

      await playRoom(rooms[0], primary, 0)
      if (!guard.reason) await playRoom(rooms[1], primary, 1)
      if (!guard.reason) {
        failureStage = 'ws_reconnect_secondary'
        report.reconnects.attempted += 1
        await closeSocket(primary.socket)
        const secondary = openSocket(config.gatewayOrigins[1])
        await secondary.waitForOpen()
        report.gateways.secondaryConnected = true

        secondary.socket.send(JSON.stringify({ type: 'room:join', roomId: rooms[0].roomId }))
        await secondary.waitFor(frame => frame.type === 'room:state' && frame.roomId === rooms[0].roomId && frame.snapshot?.phase === 'playing')
        secondary.socket.send(JSON.stringify({ type: 'room:join', roomId: rooms[1].roomId }))
        await secondary.waitFor(frame => frame.type === 'room:state' && frame.roomId === rooms[1].roomId && frame.snapshot?.phase === 'playing')
        report.reconnects.verified += 1

        while (!guard.reason) {
          const turn = report.postReconnectTurns
          await performTurn(rooms[turn % 2].roomId, secondary, turn + 1)
          report.postReconnectTurns += 1
        }
        await closeSocket(secondary.socket)
      }
    }

    if (!guard.reason) {
      guard.expire()
      if (!guard.reason) guard.stop('smoke_complete')
    }
  } catch (error) {
    if (error?.message !== 'GUARD_STOP') thrown = error
  } finally {
    failureStage = thrown ? failureStage : 'teardown'
    await Promise.allSettled([...openSockets].map(closeSocket))
    await relay?.close()
    await dispatcher?.destroy()
    guard.expire()
    report.completedTurns = guard.completedTurns
    report.stopReason = guard.reason ?? 'fixture_failure'
    report.metrics = relay?.summary() ?? emptyMetrics(config.usageEnabled)
    report.finishedAt = new Date().toISOString()
  }

  if (!thrown && config.scenario === 'smoke') {
    if (!VALID_SMOKE_STOP_REASONS.has(report.stopReason) ||
        report.rooms.created !== 2 ||
        report.rooms.reachedPlaying !== 2 ||
        report.reconnects.attempted !== 1 ||
        report.reconnects.verified !== 1 ||
        report.postReconnectTurns < 2 ||
        report.metrics.spending.pendingRequests !== 0) {
      thrown = new TargetByokError('SMOKE_CHECKPOINTS_MISSING')
    }
  }
  if (!thrown && config.scenario.startsWith('guard-')) {
    if (report.stopReason !== GUARD_EXPECTED_STOP_REASON[config.scenario] ||
        report.metrics.spending.pendingRequests !== 0) {
      thrown = new TargetByokError('GUARD_STOP_MISMATCH')
    }
  }

  if (thrown) {
    report.status = 'failed'
    report.failureStage = failureStage
    report.failureCode = thrown instanceof TargetByokError ? thrown.code : 'TARGET_BYOK_FAILED'
  } else {
    report.status = 'completed'
    report.failureStage = null
    report.failureCode = null
  }

  const secretsToRedact = [
    config.live?.apiKey,
    config.authToken,
    relayToken,
    config.gatewayCaPem,
    config.live?.url,
    config.relayBaseUrl,
    config.opencodeSession,
    ...config.gatewayOrigins,
    ...config.storyIds,
    ...roomIds,
  ].filter(value => typeof value === 'string' && value.length >= 4)

  let redacted
  try {
    redacted = redactSecrets(report, secretsToRedact)
  } catch {
    const fallback = redactReportStrings(report, secretsToRedact)
    redacted = { value: fallback.value, replacements: Math.max(1, fallback.replacements) }
  }
  if (redacted.replacements > 0) {
    const safeReport = {
      ...redacted.value,
      status: 'failed',
      failureStage: 'redaction',
      failureCode: 'SECRET_LEAK_DETECTED',
      reportRedaction: { verified: true, replacements: redacted.replacements },
    }
    return { report: safeReport, ok: false }
  }

  return {
    report: {
      ...redacted.value,
      reportRedaction: { verified: true, replacements: 0 },
    },
    ok: !thrown,
  }
}
