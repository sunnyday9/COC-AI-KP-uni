/**
 * #55 真实验证（一次性，不入库）：无知的幸福_20231101.pdf 重新生成档案，
 * 验证 (a) 生成结果带 quality/degraded（不再静默降质）；(b) 若降质，
 * solo 开局门闩 409 可见提示；(c) 档案清单带 coveragePct/degraded 字段。
 *
 * 跑法（仓库根目录）：. scripts/eval/llm-env.sh && node .scratch/p55-real-verify.mjs
 */
import { spawn } from 'node:child_process'
import path from 'node:path'
import fs from 'node:fs'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { Agent } from 'undici'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const PORT = Number(process.env.E2E_PORT ?? 3459)
const API_BASE = `http://127.0.0.1:${PORT}`
const STORY = process.argv[2] ?? 'AI-COC-KP Story Document/stories/无知的幸福_20231101.pdf'
const dispatcher = new Agent({ headersTimeout: 0, bodyTimeout: 0 })

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'p55-verify-'))
const serverLogs = []

function spawnServer() {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/app.ts'], {
    cwd: path.join(ROOT, 'server'),
    env: {
      ...process.env,
      MOCK_AI: '0',
      PORT: String(PORT),
      JWT_SECRET: 'p55-secret',
      DATA_DIR: path.join(tmpRoot, 'data'),
      RAG_DATA_DIR: path.join(tmpRoot, 'rag'),
      DOSSIER_DATA_DIR: path.join(tmpRoot, 'dossiers'),
      UPLOADS_DIR: path.join(tmpRoot, 'uploads'),
      MODELS_DIR: path.join(tmpRoot, 'models'),
      LLM_TIMEOUT_MS: String(process.env.LLM_TIMEOUT_MS ?? 240_000),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  child.stdout.on('data', (d) => serverLogs.push(d.toString()))
  child.stderr.on('data', (d) => serverLogs.push(d.toString()))
  return child
}

async function waitReady() {
  const deadline = Date.now() + 60_000
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${API_BASE}/api/auth/me`, { signal: AbortSignal.timeout(3000) })
      if (res.status === 401 || res.status === 200) return
    } catch { /* retry */ }
    await new Promise((r) => setTimeout(r, 800))
  }
  throw new Error(`server not ready:\n${serverLogs.slice(-20).join('')}`)
}

async function api(method, p, body, token, timeoutMs = 120_000) {
  const res = await fetch(`${API_BASE}${p}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    dispatcher,
  })
  const data = await res.json().catch(() => ({}))
  return { status: res.status, data }
}

async function main() {
  const server = spawnServer()
  try {
    await waitReady()
    console.log('[1] server ready')

    const username = `p55_${Date.now()}`
    const reg = await api('POST', '/api/auth/register', { username, password: 'p55-pass' })
    const token = reg.data?.token
    if (!token) throw new Error(`register failed: ${JSON.stringify(reg.data).slice(0, 200)}`)
    const userId = reg.data?.user?.id ?? reg.data?.userId

    const baseUrl = process.env.AB_AI_BASE_URL ?? ''
    const apiKey = process.env.AB_AI_API_KEY ?? ''
    if (!baseUrl || !apiKey) throw new Error('缺 AB_AI_BASE_URL/AB_AI_API_KEY（先 . scripts/eval/llm-env.sh）')
    const cfg = await api('PUT', '/api/settings', {
      ai: {
        provider: 'openai_compatible',
        baseUrl,
        apiKey,
        model: process.env.AB_AI_MODEL ?? 'mimo-v2.5',
        temperature: 0.7,
        maxTokens: 2048,
      },
      rag: { useEmbeddings: true, provider: 'builtin', model: 'text-embedding-3-small', supplement: true },
    }, token)
    if (cfg.status !== 200) throw new Error(`settings PUT failed: ${cfg.status}`)
    console.log('[2] real AI 配置完成 (mimo-v2.5)')

    const filePath = path.join(ROOT, STORY)
    const fd = new FormData()
    fd.append('file', new Blob([fs.readFileSync(filePath)]), path.basename(filePath))
    const up = await fetch(`${API_BASE}/api/stories/upload`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` },
      body: fd,
      signal: AbortSignal.timeout(600_000),
      dispatcher,
    })
    const upData = await up.json()
    if (up.status !== 200) throw new Error(`upload failed: ${up.status} ${JSON.stringify(upData).slice(0, 200)}`)
    const scriptId = upData.id ?? upData.story?.id
    console.log(`[3] 上传完成 scriptId=${scriptId}`)

    const t0 = Date.now()
    console.log('[4] 生成档案开始（预计 10-17 分钟）…')
    const gen = await api('POST', `/api/dossier/${encodeURIComponent(scriptId)}/generate`, {}, token, 3_600_000)
    const ms = Math.round((Date.now() - t0) / 60000)
    console.log(`[4] 生成完成（${ms} 分钟）status=${gen.status}`)
    console.log('生成结果 JSON：')
    console.log(JSON.stringify(gen.data, null, 2))

    const list = await api('GET', '/api/dossier', undefined, token)
    console.log('[5] 档案清单：', JSON.stringify(list.data, null, 2))

    const solo = await api('POST', '/api/rooms/solo', {
      storyId: scriptId,
      name: 'p55_验证员',
      sheet: { playerName: '验证员', occupationName: '侦探', derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 50, sanMax: 50 } },
      workflow: 'dossier',
    }, token)
    console.log(`[6] solo 开局（workflow=dossier）status=${solo.status} body=${JSON.stringify(solo.data).slice(0, 400)}`)
    console.log(solo.status === 200
      ? '=> 门闩放行（档案健康）'
      : `=> 门闩拒绝（status ${solo.status}）：${solo.data?.message ?? ''}`)
  } finally {
    try { spawn('taskkill', ['/pid', String(server.pid), '/T', '/F'], { stdio: 'ignore' }) } catch { server.kill('SIGTERM') }
  }
}

main().then(
  () => { console.log('P55 VERIFY DONE'); process.exitCode = 0 },
  (err) => { console.error('P55 VERIFY FAILED:', err.message); console.error(serverLogs.slice(-40).join('')); process.exitCode = 1 },
)
