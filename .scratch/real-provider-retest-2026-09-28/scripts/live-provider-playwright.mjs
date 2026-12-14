import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { chromium } from 'playwright-core'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ARTIFACT_DIR = path.resolve(SCRIPT_DIR, '..')
const ROOT = path.resolve(SCRIPT_DIR, '../../..')
const CONFIG_PATH = path.resolve(ROOT, '..', 'appdata', '.zcode', 'v2', 'config.json')
const PORT = Number(process.argv[2] || process.env.LIVE_API_PORT || 3191)
const API_BASE = `http://127.0.0.1:${PORT}`
const WEB_BASE = process.argv[3] || process.env.LIVE_WEB_BASE || 'http://127.0.0.1:5175'
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
const selected = Object.entries(config.provider ?? {}).find(([, p]) =>
  new URL(p?.options?.baseURL ?? p?.options?.baseUrl ?? 'https://invalid.invalid').hostname === 'api.edgefn.net' &&
  Boolean(p?.options?.apiKey),
)
if (!selected?.[1]?.options?.apiKey) throw new Error('Real provider config is incomplete')
const providerOptions = selected[1].options
const API_KEY = providerOptions.apiKey
const BASE_URL = providerOptions.baseURL ?? providerOptions.baseUrl
const MODEL = 'DeepSeek-V4-Flash-0731'

const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-live-playwright-'))
const serverLogPath = path.join(ARTIFACT_DIR, 'logs', 'live-playwright-server.log')
fs.writeFileSync(serverLogPath, '')
const serverArgs = [
  '--import', pathToFileURL(path.join(SCRIPT_DIR, 'node-resolve-hook.mjs')).href,
  '--experimental-transform-types',
  'src/app.ts',
]
const serverProcess = spawn(process.execPath, serverArgs, {
  cwd: path.join(ROOT, 'server'),
  env: {
    ...process.env,
    MOCK_AI: '0',
    PORT: String(PORT),
    JWT_SECRET: `retest-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    OPENCODE_SESSION: '',
    DATA_DIR: path.join(dataRoot, 'data'),
    RAG_DATA_DIR: path.join(dataRoot, 'rag'),
    UPLOADS_DIR: path.join(dataRoot, 'uploads'),
    MODELS_DIR: path.join(dataRoot, 'models'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
serverProcess.stdout.on('data', (chunk) => fs.appendFileSync(serverLogPath, chunk))
serverProcess.stderr.on('data', (chunk) => fs.appendFileSync(serverLogPath, chunk))

const results = []
const browserEventsPath = path.join(ARTIFACT_DIR, 'traces', 'playwright-live-events.jsonl')
fs.writeFileSync(browserEventsPath, '')
let keyChatResponse = null
let browser = null

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function writeEvent(event) {
  fs.appendFileSync(browserEventsPath, `${JSON.stringify({ at: new Date().toISOString(), ...event })}\n`)
}

async function api(method, endpoint, body, token) {
  const response = await fetch(`${API_BASE}${endpoint}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(120_000),
  })
  const text = await response.text()
  let data = null
  try { data = JSON.parse(text) } catch { /* non-JSON */ }
  return { status: response.status, data }
}

async function waitForBackend() {
  const end = Date.now() + 60_000
  while (Date.now() < end) {
    try {
      const response = await fetch(`${API_BASE}/api/auth/me`, { signal: AbortSignal.timeout(1500) })
      if (response.status === 200 || response.status === 401) return
    } catch { /* wait for startup */ }
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error('Backend did not become ready within 60 seconds')
}

async function waitForText(page, text, timeout = 30_000) {
  await page.getByText(text, { exact: false }).first().waitFor({ state: 'visible', timeout })
}

async function fillUniInput(page, label, value) {
  const host = page.locator('uni-input').filter({ hasText: label }).first()
  await host.waitFor({ state: 'visible', timeout: 20_000 })
  await host.locator('input').first().fill(value)
}

async function runByokSmoke() {
  const logPath = path.join(ARTIFACT_DIR, 'logs', 'byok-live.log')
  await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'e2e', 'byok-smoke.mjs')], {
      cwd: ROOT,
      env: {
        ...process.env,
        E2E_API_BASE: API_BASE,
        E2E_REAL_API_KEY: API_KEY,
        E2E_REAL_BASE_URL: BASE_URL,
        E2E_REAL_MODEL: MODEL,
        E2E_REAL_PROTOCOL: 'openai_chat',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const output = []
    child.stdout.on('data', (chunk) => output.push(chunk))
    child.stderr.on('data', (chunk) => output.push(chunk))
    child.once('error', reject)
    child.once('exit', (code) => {
      const text = output.map((chunk) => chunk.toString()).join('')
      fs.writeFileSync(logPath, text.replaceAll(API_KEY, '[REDACTED_API_KEY]'))
      if (code === 0) resolve()
      else reject(new Error(`BYOK smoke exited ${code}; see ${logPath}`))
    })
  })
  results.push({ check: 'BYOK settings save/non-disclosure / models / real chat', pass: true })
}

async function runPlaywrightConnection() {
  const username = `realui_${Date.now()}`
  const password = `test-${Math.random().toString(36).slice(2)}-only`
  const registered = await api('POST', '/api/auth/register', { username, password })
  assert(registered.status === 200 || registered.status === 201, `registration failed (${registered.status})`)
  const token = registered.data?.token
  assert(typeof token === 'string' && token.length > 0, 'registration returned no session')

  const saved = await api('PUT', '/api/settings', {
    ai: {
      protocol: 'openai_chat',
      baseUrl: BASE_URL,
      apiKey: API_KEY,
      model: MODEL,
      temperature: 0.7,
      maxTokens: 256,
    },
  }, token)
  assert(saved.status === 200, `settings save failed (${saved.status})`)
  const publicSettings = await api('GET', '/api/settings', undefined, token)
  assert(publicSettings.status === 200, `settings read failed (${publicSettings.status})`)
  assert(!Object.hasOwn(publicSettings.data?.ai ?? {}, 'apiKey'), 'GET /api/settings exposed apiKey')
  results.push({ check: 'server-side settings save and key non-disclosure', pass: true })

  browser = await chromium.launch({ channel: 'msedge', headless: true })
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } })
  const page = await context.newPage()
  page.on('request', (request) => {
    try {
      const url = new URL(request.url())
      if (url.pathname.startsWith('/api/')) writeEvent({ kind: 'request', method: request.method(), url: `${url.origin}${url.pathname}` })
      else if (url.pathname === '/ws') writeEvent({ kind: 'websocket-request', url: `${url.origin}${url.pathname}` })
    } catch { /* ignore browser-internal URLs */ }
  })
  page.on('response', async (response) => {
    try {
      const url = new URL(response.url())
      if (!url.pathname.endsWith('/api/ai/chat') || response.request().method() !== 'POST') return
      const row = { kind: 'live-chat-response', status: response.status() }
      if (response.ok()) {
        const data = await response.json()
        row.content = String(data?.content ?? data?.message ?? '').slice(0, 1000)
        keyChatResponse = row
      }
      writeEvent(row)
    } catch { /* response details are optional on a failed request */ }
  })
  page.on('pageerror', (error) => writeEvent({ kind: 'page-error', name: error?.name ?? 'Error' }))

  await page.goto(`${WEB_BASE}/#/pages/settings/index`, { waitUntil: 'domcontentloaded' })
  await waitForText(page, '设置')
  await fillUniInput(page, '用户名（3-32 字符）', username)
  await fillUniInput(page, '密码（至少 6 位）', password)
  await page.locator('uni-button').filter({ hasText: '登录' }).first().click()
  await waitForText(page, 'AI 提供商', 30_000)
  await page.locator('uni-button').filter({ hasText: '测试连接' }).first().click()
  await waitForText(page, '连接正常', 120_000)
  assert(keyChatResponse?.status === 200 && keyChatResponse.content?.trim(), 'Playwright did not receive a successful real chat response')

  const screenshotPath = path.join(ARTIFACT_DIR, 'screenshots', 'live-settings-connection.png')
  await page.screenshot({ path: screenshotPath, fullPage: true })
  const bodyText = await page.locator('body').innerText()
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'reports', 'playwright-visible-text.txt'), bodyText.slice(0, 8000))
  await context.close()
  await browser.close()
  browser = null
  results.push({ check: 'Playwright UI test connection reached real provider', pass: true })
}

async function main() {
  await waitForBackend()
  await runByokSmoke()
  await runPlaywrightConnection()
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'reports', 'live-byok-playwright.json'), JSON.stringify({
    createdAt: new Date().toISOString(),
    providerHost: new URL(BASE_URL).host,
    model: MODEL,
    mockAi: false,
    checks: results,
    playwrightChat: keyChatResponse,
  }, null, 2) + '\n')
  console.log(JSON.stringify({ providerHost: new URL(BASE_URL).host, model: MODEL, checks: results }, null, 2))
}

try {
  await main()
} catch (error) {
  results.push({ check: 'run', pass: false, error: error?.message ?? String(error) })
  fs.writeFileSync(path.join(ARTIFACT_DIR, 'reports', 'live-byok-playwright.json'), JSON.stringify({
    createdAt: new Date().toISOString(), providerHost: new URL(BASE_URL).host, model: MODEL,
    mockAi: false, checks: results,
  }, null, 2) + '\n')
  console.error(error?.stack ?? error)
  process.exitCode = 1
} finally {
  try { await browser?.close() } catch { /* best effort */ }
  try { serverProcess.kill('SIGTERM') } catch { /* best effort */ }
  await new Promise((resolve) => {
    if (serverProcess.exitCode !== null) return resolve()
    const timer = setTimeout(resolve, 5000)
    serverProcess.once('exit', () => { clearTimeout(timer); resolve() })
  })
  fs.rmSync(dataRoot, { recursive: true, force: true })
}
