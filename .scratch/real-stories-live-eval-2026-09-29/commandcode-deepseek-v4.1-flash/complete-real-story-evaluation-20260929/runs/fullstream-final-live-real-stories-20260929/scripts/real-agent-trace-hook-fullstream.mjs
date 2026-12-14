import childProcess from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { register, syncBuiltinESMExports, createRequire } from 'node:module'
import wsModule from 'ws'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ARTIFACT_DIR = path.resolve(SCRIPT_DIR, '..')
const ROOT = path.resolve(SCRIPT_DIR, '../../../../')
const geometry = createRequire(import.meta.url)(path.resolve(ROOT, 'node_modules/@napi-rs/canvas/geometry.js'))
globalThis.DOMMatrix ??= geometry.DOMMatrix
globalThis.DOMPoint ??= geometry.DOMPoint
globalThis.DOMRect ??= geometry.DOMRect
const CONFIG_PATH = path.resolve(ROOT, '..', 'appdata', '.zcode', 'v2', 'config.json')
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
const provider = Object.entries(config.provider ?? {}).find(([, p]) =>
  new URL(p?.options?.baseURL ?? p?.options?.baseUrl ?? 'https://invalid.invalid').hostname === 'api.commandcode.ai' &&
  Boolean(p?.options?.apiKey),
)
if (!provider?.[1]?.options?.apiKey) throw new Error('Real provider config is incomplete')
const REAL_KEY = provider[1].options.apiKey
const REAL_BASE_URL = provider[1].options.baseURL ?? provider[1].options.baseUrl

process.env.APPDATA = path.resolve(ROOT, '..', 'appdata')
process.env.MOCK_AI = '0'
process.env.AW_BASE_URL = REAL_BASE_URL
process.env.AW_API_KEY = REAL_KEY
process.env.AW_MODEL = 'deepseek/deepseek-v4.1-flash'
// Dossier generation can need more than the normal 60-second model timeout.
// This only affects the isolated test server spawned by this harness.
process.env.LLM_TIMEOUT_MS = process.env.KP_LLM_TIMEOUT_MS || '240000'
process.env.KP_AGENT_DOSSIER_TIMEOUT_MS = process.env.KP_AGENT_DOSSIER_TIMEOUT_MS || '300000'
delete process.env.OPENCODE_SESSION
process.env.REAL_ROOM_VARIANT ||= 'real-stories-gameplay-rerun-20260929'
const traceRun = process.env.REAL_ROOM_VARIANT
process.env.KP_TRACE_FILE = path.join(ARTIFACT_DIR, 'traces', traceRun + '-ws-frames.jsonl')
process.env.KP_HTTP_TRACE_FILE = path.join(ARTIFACT_DIR, 'traces', traceRun + '-http.jsonl')

const entry = path.basename(process.argv[1] ?? '')
const ROLE = entry.startsWith('room-protocol') ? 'agent' : entry === 'app.ts' ? 'server' : 'runner'
process.env.KP_TRACE_ROLE = ROLE
if (ROLE === 'server') delete process.env.AW_API_KEY
if (ROLE === 'runner') {
  for (const f of [process.env.KP_TRACE_FILE, process.env.KP_HTTP_TRACE_FILE]) {
    try { fs.writeFileSync(f, '') } catch { /* trace directory is prepared by the caller */ }
  }
}

function scrubString(value) {
  let result = String(value)
  if (REAL_KEY) result = result.split(REAL_KEY).join('[REDACTED_API_KEY]')
  return result.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
}

function scrub(value, key = '') {
  if (/reasoning/i.test(key)) return '[REDACTED_PROVIDER_REASONING]'
  if (/api.?key|authorization|password|secret|access.?token|refresh.?token|^token$/i.test(key)) return '[REDACTED]'
  if (typeof value === 'string') return scrubString(value)
  if (Array.isArray(value)) return value.map((item) => scrub(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, k)]))
  }
  return value
}

function record(file, row) {
  fs.appendFileSync(file, `${JSON.stringify(scrub({ at: new Date().toISOString(), ...row }))}\n`, 'utf8')
}

register('../../../../training/eval/lib/ts-resolve.ts', import.meta.url)

// Keep the server child on the installed Node 24 runtime without requiring a
// platform-specific tsx/esbuild binary. The same resolver hook is registered
// from NODE_OPTIONS below.
const realSpawn = childProcess.spawn
childProcess.spawn = function patchedSpawn(command, args, options) {
  if (Array.isArray(args) && args[0] === '--import' && args[1] === 'tsx' && args.includes('src/app.ts')) {
    const childEnv = { ...(options?.env ?? process.env), KP_TRACE_ROLE: 'server' }
    delete childEnv.AW_API_KEY
    const nextOptions = { ...(options ?? {}), env: childEnv }
    const nextArgs = ['--experimental-transform-types', 'src/app.ts']
    const child = realSpawn.call(this, command, nextArgs, nextOptions)
    const serverLogPath = path.join(ARTIFACT_DIR, 'logs', (process.env.REAL_ROOM_VARIANT || 'default') + '-server.log')
    child.stdout?.on('data', (chunk) => fs.appendFileSync(serverLogPath, scrubString(chunk)))
    child.stderr?.on('data', (chunk) => fs.appendFileSync(serverLogPath, scrubString(chunk)))
    return child
  }
  return realSpawn.call(this, command, args, options)
}
syncBuiltinESMExports()

const WebSocket = wsModule.WebSocket ?? wsModule
if ((ROLE === 'agent' || ROLE === 'server') && WebSocket?.prototype) {
  const originalSend = WebSocket.prototype.send
  WebSocket.prototype.send = function tracedSend(data, ...args) {
    try {
      const frame = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
      if (typeof frame.type === 'string' && frame.type.startsWith('room:')) {
        record(process.env.KP_TRACE_FILE, { processRole: ROLE, direction: ROLE === 'server' ? 'received-by-server' : 'client-to-server', frame })
      }
    } catch { /* non-JSON WS data is not part of the room protocol trace */ }
    return originalSend.call(this, data, ...args)
  }

  const originalEmit = WebSocket.prototype.emit
  WebSocket.prototype.emit = function tracedEmit(event, ...args) {
    if (event === 'message') {
      try {
        const raw = args[0]
        const frame = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw))
        if (typeof frame.type === 'string' && frame.type.startsWith('room:')) {
          record(process.env.KP_TRACE_FILE, { processRole: ROLE, direction: ROLE === 'server' ? 'sent-by-server' : 'server-to-client', frame })
        }
      } catch { /* ignore malformed and non-protocol frames */ }
    }
    return originalEmit.call(this, event, ...args)
  }
}

// Record HTTP transitions without request headers, query strings, JWTs,
// passwords, or API-key fields. This captures local API traffic and provider
// completions while keeping the credential out of saved traces.
if (ROLE === 'agent' || ROLE === 'server') {
  const originalFetch = globalThis.fetch.bind(globalThis)
  globalThis.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input?.url
    const parsedUrl = new URL(rawUrl)
    const endpointPath = parsedUrl.pathname
    const extendedTimeoutMs = ROLE !== 'agent' ? 0
      : endpointPath.includes('/api/dossier/') && endpointPath.endsWith('/generate') ? (Number(process.env.KP_AGENT_DOSSIER_TIMEOUT_MS) || 360_000)
      : endpointPath === '/api/rag/index' ? 300_000
      : endpointPath === '/api/stories/upload' ? 180_000
      : 0
    const effectiveInit = extendedTimeoutMs ? { ...init, signal: AbortSignal.timeout(extendedTimeoutMs) } : init
    const method = init?.method ?? input?.method ?? 'GET'
    let requestBody = init?.body
    if (requestBody == null && input instanceof Request) {
      try { requestBody = await input.clone().text() } catch { requestBody = '[request body unavailable]' }
    }
    if (typeof requestBody === 'string') {
      try { requestBody = JSON.parse(requestBody) } catch { requestBody = scrubString(requestBody.slice(0, 12000)) }
    } else if (requestBody != null) {
      requestBody = `[${requestBody.constructor?.name ?? 'non-text body'}]`
    }
    const request = { method, url: `${parsedUrl.origin}${parsedUrl.pathname}`, body: requestBody ?? null }
    try {
      const response = await originalFetch(input, effectiveInit)
      let responseBody = null
      try {
        const text = await response.clone().text()
        const contentType = response.headers.get('content-type') ?? ''
        if (contentType.includes('text/event-stream') || /^\s*data:/m.test(text)) {
          const events = []
          let dataLines = []
          const flushEvent = () => {
            if (dataLines.length === 0) return
            const data = dataLines.join('\n')
            dataLines = []
            if (!data || data === '[DONE]') return
            try { events.push(scrub(JSON.parse(data))) }
            catch { events.push({ raw: scrubString(data).slice(0, 12000) }) }
          }
          for (const line of text.split(/\r?\n/)) {
            if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''))
            else if (line === '') flushEvent()
          }
          flushEvent()
          responseBody = { stream: true, eventCount: events.length, events }
        } else if (text.length <= 1000000) {
          try { responseBody = scrub(JSON.parse(text)) } catch { responseBody = scrubString(text.slice(0, 12000)) }
        } else {
          responseBody = '[response omitted: ' + text.length + ' characters]'
        }
      } catch { responseBody = '[response body unavailable]' }
      record(process.env.KP_HTTP_TRACE_FILE, {
        processRole: ROLE,
        request,
        response: { status: response.status, body: responseBody },
      })
      return response
    } catch (error) {
      record(process.env.KP_HTTP_TRACE_FILE, {
        processRole: ROLE,
        request,
        error: { name: error?.name ?? 'Error', code: error?.cause?.code ?? null, message: scrubString(error?.cause?.message ?? error?.message ?? '').slice(0, 500) },
      })
      throw error
    }
  }
}

// Child Node processes reload this hook, so the test-agent can trace its own
// WS traffic and the server can use the resolver without receiving the key in
// its environment.
const traceHookImport = '--import=' + pathToFileURL(fileURLToPath(import.meta.url)).href
process.env.NODE_OPTIONS = [traceHookImport, process.env.KP_TRACE_EXTRA_PRELOAD].filter(Boolean).join(' ')
