import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ARTIFACT_DIR = path.resolve(SCRIPT_DIR, '..')
const ROOT = path.resolve(SCRIPT_DIR, '../../..')
const CONFIG_PATH = path.resolve(ROOT, '..', 'appdata', '.zcode', 'v2', 'config.json')
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
const provider = Object.entries(config.provider ?? {}).find(([, p]) =>
  (p?.options?.baseURL ?? p?.options?.baseUrl ?? '').includes('opencode.ai') &&
  Object.hasOwn(p?.models ?? {}, 'mimo-v2.5'),
)
if (!provider?.[1]?.options?.apiKey) throw new Error('Real provider config is incomplete')

const options = provider[1].options
const apiKey = options.apiKey
const baseUrl = options.baseURL ?? options.baseUrl
const model = 'mimo-v2.5'
const session = 'kp-real-eval-20260928'
const tracePath = path.join(ARTIFACT_DIR, 'traces', 'golden-eval-http.jsonl')
const samplesPath = path.join(ROOT, 'training', 'eval', 'golden-samples.json')
const samples = JSON.parse(fs.readFileSync(samplesPath, 'utf8')).samples ?? []
fs.writeFileSync(tracePath, '')

process.env.EVAL_API_KEY = apiKey
process.env.EVAL_BASE_URL = baseUrl
process.env.EVAL_MODEL = model
process.env.EVAL_SESSION = session

function scrubString(value) {
  let result = String(value)
  if (apiKey) result = result.split(apiKey).join('[REDACTED_API_KEY]')
  return result.replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
}

function scrub(value, key = '') {
  if (/api.?key|authorization|password|token|secret/i.test(key)) return '[REDACTED]'
  if (typeof value === 'string') return scrubString(value)
  if (Array.isArray(value)) return value.map((item) => scrub(item))
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, k)]))
  }
  return value
}

function sampleIdFor(body) {
  const messages = body?.messages ?? []
  for (const sample of samples) {
    if (messages.some((m) => typeof m?.content === 'string' && m.content.includes(sample.batchUserContent))) return sample.id
  }
  return null
}

const originalFetch = globalThis.fetch.bind(globalThis)
let requestIndex = 0
globalThis.fetch = async (input, init = {}) => {
  const requestId = ++requestIndex
  const rawUrl = typeof input === 'string' ? input : input?.url
  const parsedUrl = new URL(rawUrl)
  const method = init?.method ?? input?.method ?? 'GET'
  let body = init?.body
  if (typeof body === 'string') {
    try { body = JSON.parse(body) } catch { body = scrubString(body.slice(0, 12000)) }
  } else if (body != null) {
    body = `[${body.constructor?.name ?? 'non-text body'}]`
  }
  const sampleId = sampleIdFor(body)
  const request = { method, url: `${parsedUrl.origin}${parsedUrl.pathname}`, body: body ?? null }
  try {
    const response = await originalFetch(input, init)
    let responseBody = null
    try {
      const text = await response.clone().text()
      if (text.length <= 1000000) {
        try { responseBody = JSON.parse(text) } catch { responseBody = scrubString(text.slice(0, 12000)) }
      } else {
        responseBody = `[response omitted: ${text.length} characters]`
      }
    } catch { responseBody = '[response body unavailable]' }
    fs.appendFileSync(tracePath, `${JSON.stringify(scrub({
      requestId,
      sampleId,
      at: new Date().toISOString(),
      request,
      response: { status: response.status, body: responseBody },
    }))}\n`, 'utf8')
    return response
  } catch (error) {
    fs.appendFileSync(tracePath, `${JSON.stringify(scrub({
      requestId,
      sampleId,
      at: new Date().toISOString(),
      request,
      error: { name: error?.name ?? 'Error', code: error?.cause?.code ?? null },
    }))}\n`, 'utf8')
    throw error
  }
}
