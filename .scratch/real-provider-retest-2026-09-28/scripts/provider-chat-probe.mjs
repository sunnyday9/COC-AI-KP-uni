import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '../../..')
const configPath = path.resolve(ROOT, '..', 'appdata', '.zcode', 'v2', 'config.json')
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
const targetHost = process.argv[2] || 'api.deepseek.com'
const model = process.argv[3] || 'deepseek-v4-pro'
const entry = Object.entries(config.provider ?? {}).find(([, p]) => {
  const base = p?.options?.baseURL ?? p?.options?.baseUrl ?? ''
  return new URL(base).hostname === targetHost && Boolean(p?.options?.apiKey)
})
if (!entry) throw new Error(`Configured provider for ${targetHost} is missing`)

const options = entry[1].options
const base = String(options.baseURL ?? options.baseUrl).replace(/\/+$/, '')
const url = `${base}${base.endsWith('/v1') ? '' : '/v1'}/chat/completions`
const response = await fetch(url, {
  method: 'POST',
  headers: { Authorization: `Bearer ${options.apiKey}`, 'Content-Type': 'application/json' },
  body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Say OK in one word.' }], max_tokens: 128, temperature: 0.2 }),
  signal: AbortSignal.timeout(60_000),
})
const data = await response.json().catch(() => ({}))
const message = data?.choices?.[0]?.message ?? {}
const content = message.content ?? ''
console.log(JSON.stringify({
  host: new URL(base).hostname,
  model,
  status: response.status,
  returnedText: typeof content === 'string' && content.trim().length > 0,
  finishReason: data?.choices?.[0]?.finish_reason ?? null,
  messageFields: Object.keys(message),
  messagePreview: String(content || message.reasoning_content || '').replaceAll(options.apiKey, '[REDACTED_API_KEY]').slice(0, 300),
  completionTokens: data?.usage?.completion_tokens ?? null,
  error: response.ok ? null : {
    code: data?.error?.code ?? data?.code ?? null,
    type: data?.error?.type ?? null,
    message: String(data?.error?.message ?? data?.message ?? '').replaceAll(options.apiKey, '[REDACTED_API_KEY]').slice(0, 300),
  },
}))
if (!response.ok || !content.trim()) process.exitCode = 1
