import { spawn } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(SCRIPT_DIR, '../../../../')
const ARTIFACT_DIR = path.resolve(SCRIPT_DIR, '..')
const CONFIG_PATH = path.resolve(ROOT, '..', 'appdata', '.zcode', 'v2', 'config.json')
const config = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
const provider = Object.values(config.provider ?? {}).find((p) => {
  try { return new URL(p?.options?.baseURL ?? p?.options?.baseUrl ?? '').hostname === 'api.commandcode.ai' && Boolean(p?.options?.apiKey) }
  catch { return false }
})
if (!provider) throw new Error('Configured Command Code provider or key is missing')
const apiKey = provider.options.apiKey
const baseUrl = provider.options.baseURL ?? provider.options.baseUrl
const model = 'deepseek/deepseek-v4.1-flash'
const logPath = path.join(ARTIFACT_DIR, 'logs', 'byok-api-smoke.log')
const child = spawn(process.execPath, [path.join(ROOT, 'e2e', 'byok-smoke.mjs')], {
  cwd: ROOT,
  env: { ...process.env, E2E_API_BASE: 'http://127.0.0.1:3000', E2E_REAL_API_KEY: apiKey, E2E_REAL_BASE_URL: baseUrl, E2E_REAL_MODEL: model, E2E_REAL_PROTOCOL: 'openai_chat' },
  stdio: ['ignore', 'pipe', 'pipe'],
})
const chunks = []
child.stdout.on('data', (chunk) => chunks.push(chunk))
child.stderr.on('data', (chunk) => chunks.push(chunk))
child.once('error', (error) => { console.error(error.message); process.exitCode = 1 })
child.once('exit', (code) => {
  const output = chunks.map((chunk) => chunk.toString()).join('').split(apiKey).join('[REDACTED_API_KEY]')
  fs.writeFileSync(logPath, output, { mode: 0o600 })
  process.stdout.write(output)
  if (code !== 0) process.exitCode = code || 1
})
