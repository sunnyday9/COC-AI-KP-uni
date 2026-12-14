import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const artifactDir = path.resolve(scriptDir, '..')
const apiBase = 'http://127.0.0.1:3000'
const username = process.env.BYOK_TEST_USERNAME
const password = process.env.BYOK_TEST_PASSWORD
if (!username || !password) throw new Error('Set BYOK_TEST_USERNAME and BYOK_TEST_PASSWORD for a disposable local test account')
async function request(method, endpoint, body, token) {
  const response = await fetch(`${apiBase}${endpoint}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(120_000),
  })
  const raw = await response.text()
  let data = null
  try { data = JSON.parse(raw) } catch { data = { text: raw.slice(0, 500) } }
  return { status: response.status, data }
}
const login = await request('POST', '/api/auth/login', { username, password })
const token = login.data?.token
if (!token) throw new Error(`Login failed: ${login.status}`)
const settings = await request('GET', '/api/settings', undefined, token)
const models = await request('GET', '/api/ai/models', undefined, token)
const chat = await request('POST', '/api/ai/chat', {
  messages: [{ role: 'user', content: 'Reply with exactly: APP_BYOK_CHAT_OK' }], maxTokens: 2048, stream: false,
}, token)
const report = {
  at: new Date().toISOString(), model: settings.data?.ai?.model, baseUrl: settings.data?.ai?.baseUrl,
  loginStatus: login.status, settingsStatus: settings.status, apiKeyReturnedBySettings: Object.hasOwn(settings.data?.ai ?? {}, 'apiKey'),
  modelsStatus: models.status, modelsCount: Array.isArray(models.data) ? models.data.length : Array.isArray(models.data?.models) ? models.data.models.length : null,
  modelsPayload: models.data,
  chatStatus: chat.status, chatContent: chat.data?.content ?? chat.data?.message ?? null,
  chatError: chat.status >= 400 ? chat.data : null,
}
fs.writeFileSync(path.join(artifactDir, 'reports', 'app-byok-probe.json'), `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 })
console.log(JSON.stringify({ loginStatus: report.loginStatus, settingsStatus: report.settingsStatus, model: report.model,
  apiKeyReturnedBySettings: report.apiKeyReturnedBySettings, modelsStatus: report.modelsStatus, modelsCount: report.modelsCount,
  chatStatus: report.chatStatus, chatContent: report.chatContent, chatError: report.chatError }, null, 2))
