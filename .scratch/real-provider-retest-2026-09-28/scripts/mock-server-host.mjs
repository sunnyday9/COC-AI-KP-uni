import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ARTIFACT_DIR = path.resolve(SCRIPT_DIR, '..')
const ROOT = path.resolve(SCRIPT_DIR, '../../..')
const PORT = Number(process.argv[2] || 3200)
const API_BASE = `http://127.0.0.1:${PORT}`
const dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kp-mock-e2e-'))
const logPath = path.join(ARTIFACT_DIR, 'logs', 'mock-server.log')
fs.writeFileSync(logPath, '')

try {
  const existing = await fetch(`${API_BASE}/api/auth/me`, { signal: AbortSignal.timeout(1000) })
  throw new Error(`Mock API port ${PORT} already responds with HTTP ${existing.status}`)
} catch (error) {
  if (error.message.includes('already responds')) throw error
}

const server = spawn(process.execPath, [
  '--import', pathToFileURL(path.join(SCRIPT_DIR, 'node-resolve-hook.mjs')).href,
  '--experimental-transform-types',
  'src/app.ts',
], {
  cwd: path.join(ROOT, 'server'),
  env: {
    ...process.env,
    MOCK_AI: '1',
    PORT: String(PORT),
    JWT_SECRET: `mock-host-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    DATA_DIR: path.join(dataRoot, 'data'),
    RAG_DATA_DIR: path.join(dataRoot, 'rag'),
    UPLOADS_DIR: path.join(dataRoot, 'uploads'),
    MODELS_DIR: path.join(dataRoot, 'models'),
  },
  stdio: ['ignore', 'pipe', 'pipe'],
})
server.stdout.on('data', (chunk) => fs.appendFileSync(logPath, chunk))
server.stderr.on('data', (chunk) => fs.appendFileSync(logPath, chunk))

let stopping = false
async function cleanup() {
  if (stopping) return
  stopping = true
  try { server.kill('SIGTERM') } catch { /* best effort */ }
  await new Promise((resolve) => {
    if (server.exitCode !== null) return resolve()
    const timer = setTimeout(resolve, 5000)
    server.once('exit', () => { clearTimeout(timer); resolve() })
  })
  fs.rmSync(dataRoot, { recursive: true, force: true })
}
process.on('SIGINT', () => void cleanup().finally(() => process.exit(0)))
process.on('SIGTERM', () => void cleanup().finally(() => process.exit(0)))

const deadline = Date.now() + 60_000
while (Date.now() < deadline) {
  if (server.exitCode !== null) throw new Error(`Mock backend exited ${server.exitCode}; inspect ${logPath}`)
  try {
    const response = await fetch(`${API_BASE}/api/auth/me`, { signal: AbortSignal.timeout(1500) })
    if (response.status === 200 || response.status === 401) {
      console.log(`mock-server-ready port=${PORT} mode=MOCK_AI`)
      process.stdin.resume()
      await new Promise(() => {})
    }
  } catch { /* waiting for startup */ }
  await new Promise((resolve) => setTimeout(resolve, 500))
}

await cleanup()
throw new Error(`Mock backend did not become ready; inspect ${logPath}`)
