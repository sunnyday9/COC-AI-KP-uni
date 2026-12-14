import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '../../..')
const configPath = path.resolve(ROOT, '..', 'appdata', '.zcode', 'v2', 'config.json')
const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
const allowedHosts = new Set(['opencode.ai', 'api.deepseek.com', 'api.commandcode.ai', 'api.edgefn.net'])
const out = []

for (const [id, provider] of Object.entries(config.provider ?? {})) {
  const options = provider?.options ?? {}
  const baseUrl = options.baseURL ?? options.baseUrl ?? ''
  const apiKey = options.apiKey ?? ''
  if (!apiKey || !baseUrl) continue
  let url
  try { url = new URL(baseUrl) } catch { continue }
  if (!allowedHosts.has(url.hostname)) continue
  const modelNames = Object.keys(provider.models ?? {})
  const endpoint = `${baseUrl.replace(/\/+$/, '')}${baseUrl.replace(/\/+$/, '').endsWith('/v1') ? '/models' : '/v1/models'}`
  const headers = { Authorization: `Bearer ${apiKey}` }
  if (url.hostname === 'opencode.ai') headers['x-opencode-session'] = 'kp-real-retest-20260928'
  try {
    const response = await fetch(endpoint, { headers, signal: AbortSignal.timeout(30_000) })
    const body = response.ok ? await response.json().catch(() => ({})) : {}
    const ids = Array.isArray(body?.data) ? body.data.map((m) => m?.id).filter((x) => typeof x === 'string') : []
    out.push({ host: url.hostname, status: response.status, modelCount: ids.length, configuredModels: modelNames, returnedModels: ids.slice(0, 12) })
  } catch (error) {
    out.push({ host: url.hostname, requestFailed: true, errorCode: error?.cause?.code ?? null })
  }
}

console.log(JSON.stringify(out, null, 2))
