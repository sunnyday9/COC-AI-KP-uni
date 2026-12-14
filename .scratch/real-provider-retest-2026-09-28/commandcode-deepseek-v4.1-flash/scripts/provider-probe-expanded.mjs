import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const artifactDir = path.resolve(scriptDir, '..')
const root = path.resolve(scriptDir, '../../../..')
const configPath = path.resolve(root, '..', 'appdata', '.zcode', 'v2', 'config.json')
const baseUrlWanted = 'https://api.commandcode.ai/provider/v1'
const model = 'deepseek/deepseek-v4.1-flash'
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
const selected = Object.entries(config.provider ?? {}).find(([, p]) => {
  const options = p?.options ?? {}
  let parsed
  try { parsed = new URL(options.baseURL ?? options.baseUrl ?? '') } catch { return false }
  return parsed.hostname === 'api.commandcode.ai' && Boolean(options.apiKey)
})
if (!selected) throw new Error('No configured Command Code API key/provider was found')
const options = selected[1].options
const apiKey = options.apiKey
const baseUrl = String(options.baseURL ?? options.baseUrl ?? baseUrlWanted).replace(/\/+$/, '').replace(/\/chat\/completions$/i, '')
const tracePath = path.join(artifactDir, 'traces', 'provider-probe-expanded.jsonl')
const reportPath = path.join(artifactDir, 'reports', 'provider-probe-expanded.json')

function redact(value, key = '') {
  if (/reasoning/i.test(key)) return '[REDACTED_PROVIDER_REASONING]'
  if (/api.?key|authorization|password|secret|access.?token|refresh.?token|^token$/i.test(key)) return '[REDACTED]'
  if (typeof value === 'string') return value.split(apiKey).join('[REDACTED_API_KEY]').replace(/Bearer\s+[^\s"']+/gi, 'Bearer [REDACTED]')
  if (Array.isArray(value)) return value.map((x) => redact(x))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redact(v, k)]))
  return value
}

const results = { at: new Date().toISOString(), endpoint: `${baseUrl}/chat/completions`, model, keyConfigured: true }
const traceRows = []
const headers = { Authorization: `Bearer ${apiKey}` }

async function call(method, url, body) {
  const request = { method, url, ...(body ? { body } : {}) }
  try {
    const response = await fetch(url, {
      method,
      headers: { ...headers, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(45_000),
    })
    const raw = await response.text()
    let responseBody
    try { responseBody = JSON.parse(raw) } catch { responseBody = raw.slice(0, 3000) }
    traceRows.push(redact({ at: new Date().toISOString(), request, response: { status: response.status, body: responseBody } }))
    return { status: response.status, body: responseBody }
  } catch (error) {
    traceRows.push(redact({ at: new Date().toISOString(), request, error: { name: error?.name, code: error?.cause?.code ?? null, message: String(error?.message ?? error).slice(0, 400) } }))
    return { failed: true, errorCode: error?.cause?.code ?? null, errorName: error?.name ?? 'Error' }
  }
}

const modelList = await call('GET', `${baseUrl}/models`)
results.modelsStatus = modelList.status ?? null
if (Array.isArray(modelList.body?.data)) {
  const ids = modelList.body.data.map((item) => item?.id).filter((id) => typeof id === 'string')
  results.returnedModelCount = ids.length
  results.targetListed = ids.includes(model)
  results.matchingModelIds = ids.filter((id) => /deepseek.*v4.*1.*flash/i.test(id)).slice(0, 20)
} else {
  results.returnedModelCount = null
  results.targetListed = null
}

const chatBody = {
  model,
  messages: [{ role: 'user', content: 'Reply with exactly: COMMANDCODE_DEEPSEEK_V4_1_FLASH_OK' }],
  temperature: 0,
  max_tokens: 2048,
}
const chat = await call('POST', `${baseUrl}/chat/completions`, chatBody)
results.chatStatus = chat.status ?? null
results.chatFailedAtTransport = Boolean(chat.failed)
results.chatContent = chat.body?.choices?.[0]?.message?.content ?? null
results.finishReason = chat.body?.choices?.[0]?.finish_reason ?? null
results.usage = chat.body?.usage ?? null
results.error = chat.body?.error ? { code: chat.body.error.code ?? null, type: chat.body.error.type ?? null, message: String(chat.body.error.message ?? '').slice(0, 500) } : null
fs.writeFileSync(tracePath, `${traceRows.map((row) => JSON.stringify(row)).join('\n')}\n`, { mode: 0o600 })
fs.writeFileSync(reportPath, `${JSON.stringify(results, null, 2)}\n`, { mode: 0o600 })
console.log(JSON.stringify({
  endpointHost: new URL(baseUrl).host,
  model,
  keyConfigured: true,
  modelsStatus: results.modelsStatus,
  targetListed: results.targetListed,
  matchingModelIds: results.matchingModelIds,
  chatStatus: results.chatStatus,
  chatContent: results.chatContent,
  error: results.error,
  tracePath: path.relative(root, tracePath).replaceAll('\\', '/'),
  reportPath: path.relative(root, reportPath).replaceAll('\\', '/'),
}, null, 2))
