import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '../../../../')
const ARTIFACT_DIR = path.resolve(SCRIPT_DIR, '..')
const CONFIG_PATH = path.resolve(ROOT, '..', 'appdata', '.zcode', 'v2', 'config.json')
const API_BASE = 'http://127.0.0.1:3000'
const MODEL = 'deepseek/deepseek-v4.1-flash'
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
const provider = Object.values(config.provider ?? {}).find((p) => {
  try { return new URL(p?.options?.baseURL ?? p?.options?.baseUrl ?? '').hostname === 'api.commandcode.ai' && Boolean(p?.options?.apiKey) }
  catch { return false }
})
if (!provider) throw new Error('Configured Command Code provider or key is missing')
const apiKey = provider.options.apiKey
const baseUrl = provider.options.baseURL ?? provider.options.baseUrl
const username = process.env.BYOK_TEST_USERNAME
const password = process.env.BYOK_TEST_PASSWORD
if (!username || !password) throw new Error('Set BYOK_TEST_USERNAME and BYOK_TEST_PASSWORD for a disposable local test account')

async function api(method, endpoint, body, token) {
  const response = await fetch(`${API_BASE}${endpoint}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000),
  })
  const raw = await response.text()
  let data = null
  try { data = JSON.parse(raw) } catch { /* non-JSON */ }
  return { status: response.status, data }
}

const registered = await api('POST', '/api/auth/register', { username, password })
if (![200, 201].includes(registered.status)) throw new Error(`Temporary test account registration failed: ${registered.status}`)
const token = registered.data?.token
if (!token) throw new Error('Registration returned no session token')
const saved = await api('PUT', '/api/settings', {
  ai: { protocol: 'openai_chat', baseUrl, apiKey, model: MODEL, temperature: 0.7, maxTokens: 1024 },
}, token)
if (saved.status !== 200) throw new Error(`Saving temporary BYOK settings failed: ${saved.status}`)
const readback = await api('GET', '/api/settings', undefined, token)
if (readback.status !== 200 || Object.hasOwn(readback.data?.ai ?? {}, 'apiKey')) throw new Error('Settings readback failed or exposed the API key')
const report = {
  createdAt: new Date().toISOString(), providerHost: new URL(baseUrl).host, model: MODEL,
  registerStatus: registered.status, saveStatus: saved.status, readbackStatus: readback.status,
  apiKeyReturnedByReadback: Object.hasOwn(readback.data?.ai ?? {}, 'apiKey'), username,
}
fs.writeFileSync(path.join(ARTIFACT_DIR, 'reports', 'playwright-byok-setup.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
console.log(JSON.stringify({ providerHost: report.providerHost, model: report.model, setup: 'ready', username }, null, 2))
