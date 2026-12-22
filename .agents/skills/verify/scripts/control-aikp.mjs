#!/usr/bin/env node
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const SKILL_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO = path.resolve(SKILL_DIR, '../../../..')

function fail(message, code = 1) {
  console.error(JSON.stringify({ ok: false, error: message }))
  process.exit(code)
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'))
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + '\n', 'utf8')
}

function gitSha(repo) {
  try {
    return execFileSync('git', ['-C', repo, 'rev-parse', 'HEAD'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim()
  } catch {
    return 'unknown'
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return err?.code === 'EPERM'
  }
}

async function fetchJson(url, timeoutMs = 4000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) })
  const text = await res.text()
  let body = null
  try {
    body = JSON.parse(text)
  } catch {
    body = text
  }
  return { status: res.status, body }
}

async function waitReady(baseUrl, pid, logPath, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs
  let lastError = 'no response'
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) {
      const tail = fs.existsSync(logPath)
        ? fs.readFileSync(logPath, 'utf8').split(/\r?\n/).slice(-30).join('\n')
        : ''
      throw new Error(`Server process ${pid} exited before becoming ready.\n${tail}`)
    }
    try {
      const ready = await fetchJson(`${baseUrl}/health/ready`, 3000)
      if (ready.status === 200 && ready.body?.status === 'ready') return ready
      lastError = `status=${ready.status} body=${JSON.stringify(ready.body)}`
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err)
    }
    await new Promise((resolve) => setTimeout(resolve, 400))
  }
  throw new Error(`Timed out waiting for ${baseUrl}/health/ready (${lastError})`)
}

function killPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    return
  }
  try {
    process.kill(-pid, 'SIGTERM')
  } catch {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      /* already gone */
    }
  }
}

function forceKillPidTree(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || !isPidAlive(pid)) return
  if (process.platform === 'win32') {
    spawn('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    return
  }
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      process.kill(pid, 'SIGKILL')
    } catch {
      /* already gone */
    }
  }
}

async function cmdLaunch(values) {
  if (!values['run-dir'] || !values['evidence-dir']) {
    fail('launch requires --run-dir and --evidence-dir', 2)
  }
  const repo = path.resolve(values.repo || DEFAULT_REPO)
  const serverDir = path.join(repo, 'server')
  if (!fs.existsSync(path.join(serverDir, 'src', 'app.ts'))) {
    fail(`Missing server/src/app.ts under ${repo}`, 2)
  }
  const runDir = path.resolve(values['run-dir'])
  const evidenceDir = path.resolve(values['evidence-dir'])
  const statePath = path.join(runDir, 'state.json')
  if (fs.existsSync(statePath)) {
    const existing = readJson(statePath)
    if (isPidAlive(existing.pid)) {
      fail(`Run directory already tracks live PID ${existing.pid}. Stop it first or choose a new --run-dir.`, 2)
    }
  }
  const rawPort = values.port === undefined ? '0' : String(values.port)
  const parsedPort = Number(rawPort)
  if (!Number.isInteger(parsedPort) || parsedPort < 0 || parsedPort > 65_535) {
    fail(`Invalid --port: ${rawPort}`, 2)
  }
  const port = parsedPort === 0 ? await getFreePort() : parsedPort
  const baseUrl = `http://127.0.0.1:${port}`
  const wsUrl = `ws://127.0.0.1:${port}`
  const scratchDir = path.join(runDir, 'scratch')
  const dirs = {
    data: path.join(scratchDir, 'data'),
    rag: path.join(scratchDir, 'rag'),
    dossiers: path.join(scratchDir, 'dossiers'),
    uploads: path.join(scratchDir, 'uploads'),
    models: path.join(scratchDir, 'models'),
  }
  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true })
  fs.mkdirSync(evidenceDir, { recursive: true })

  const logPath = path.join(evidenceDir, 'server.log')
  const logFd = fs.openSync(logPath, 'a')
  const env = {
    ...process.env,
    MOCK_AI: '1',
    DEPLOYMENT_MODE: 'local',
    ROOM_RUNTIME: 'direct',
    ENABLE_SHARED_ROOMS: '0',
    ENABLE_ROOM_WORKER_FAILOVER: '0',
    PORT: String(port),
    JWT_SECRET: randomBytes(24).toString('hex'),
    DATA_DIR: dirs.data,
    RAG_DATA_DIR: dirs.rag,
    DOSSIER_DATA_DIR: dirs.dossiers,
    UPLOADS_DIR: dirs.uploads,
    MODELS_DIR: dirs.models,
  }
  for (const key of ['DATABASE_URL', 'STORY_S3_BUCKET', 'KP_METRICS_PORT', 'KP_METRICS_TOKEN']) {
    delete env[key]
  }

  const child = spawn(process.execPath, ['--import', 'tsx', 'src/app.ts'], {
    cwd: serverDir,
    env,
    detached: true,
    stdio: ['ignore', logFd, logFd],
    windowsHide: true,
  })
  fs.closeSync(logFd)
  child.unref()

  const state = {
    runId: randomUUID(),
    repo,
    gitSha: gitSha(repo),
    pid: child.pid,
    port,
    baseUrl,
    wsUrl,
    runDir,
    scratchDir,
    dataDir: dirs.data,
    evidenceDir,
    logPath,
    mockAi: true,
    startedAt: new Date().toISOString(),
  }
  writeJson(statePath, state)

  try {
    const ready = await waitReady(baseUrl, child.pid, logPath)
    const launchRecord = { ...state, status: 'ready', readyStatus: ready.status, readyBody: ready.body }
    writeJson(path.join(evidenceDir, 'launch.json'), launchRecord)
    console.log(JSON.stringify(launchRecord, null, 2))
  } catch (err) {
    killPidTree(child.pid)
    const deadline = Date.now() + 3000
    while (isPidAlive(child.pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    forceKillPidTree(child.pid)
    writeJson(path.join(evidenceDir, 'launch.json'), {
      ...state,
      status: 'failed',
      error: err instanceof Error ? err.message : String(err),
    })
    fail(err instanceof Error ? err.message : String(err), 1)
  }
}

async function cmdDoctor(values) {
  if (!values['run-dir']) fail('doctor requires --run-dir', 2)
  const statePath = path.join(path.resolve(values['run-dir']), 'state.json')
  if (!fs.existsSync(statePath)) fail(`Missing state file: ${statePath}`, 2)
  const state = readJson(statePath)
  const checks = {
    pidAlive: isPidAlive(state.pid),
    liveOk: false,
    readyOk: false,
    authGuard401: false,
    dataDirExists: fs.existsSync(state.dataDir),
    sqliteFilePresent: false,
  }
  const details = {}
  if (checks.dataDirExists) {
    const files = fs.readdirSync(state.dataDir)
    checks.sqliteFilePresent = files.some((name) => /\.(db|sqlite|sqlite3)$/i.test(name))
    details.dataFiles = files
  }
  try {
    const live = await fetchJson(`${state.baseUrl}/health/live`)
    checks.liveOk = live.status === 200 && live.body?.status === 'ok'
    details.live = live
  } catch (err) {
    details.liveError = err instanceof Error ? err.message : String(err)
  }
  try {
    const ready = await fetchJson(`${state.baseUrl}/health/ready`)
    checks.readyOk = ready.status === 200 && ready.body?.status === 'ready'
    details.ready = ready
  } catch (err) {
    details.readyError = err instanceof Error ? err.message : String(err)
  }
  try {
    const auth = await fetchJson(`${state.baseUrl}/api/auth/me`)
    checks.authGuard401 = auth.status === 401
    details.authStatus = auth.status
  } catch (err) {
    details.authError = err instanceof Error ? err.message : String(err)
  }
  const ok = Object.values(checks).every(Boolean)
  const report = {
    status: ok ? 'ok' : 'unhealthy',
    checkedAt: new Date().toISOString(),
    runId: state.runId,
    gitSha: state.gitSha,
    pid: state.pid,
    port: state.port,
    baseUrl: state.baseUrl,
    runDir: state.runDir,
    dataDir: state.dataDir,
    evidenceDir: state.evidenceDir,
    checks,
    details,
  }
  if (state.evidenceDir) {
    writeJson(path.join(state.evidenceDir, 'doctor.json'), report)
  }
  console.log(JSON.stringify(report, null, 2))
  if (!ok) process.exit(1)
}

async function cmdStop(values) {
  if (!values['run-dir']) fail('stop requires --run-dir', 2)
  const runDir = path.resolve(values['run-dir'])
  const statePath = path.join(runDir, 'state.json')
  if (!fs.existsSync(statePath)) fail(`Missing state file: ${statePath}`, 2)
  const state = readJson(statePath)

  const wasAlive = isPidAlive(state.pid)
  if (wasAlive) {
    killPidTree(state.pid)
    const deadline = Date.now() + 5000
    while (isPidAlive(state.pid) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 150))
    }
    if (isPidAlive(state.pid)) {
      forceKillPidTree(state.pid)
      const hardDeadline = Date.now() + 3000
      while (isPidAlive(state.pid) && Date.now() < hardDeadline) {
        await new Promise((resolve) => setTimeout(resolve, 150))
      }
    }
  }
  const pidExited = !isPidAlive(state.pid)
  let portStopped = false
  try {
    await fetch(`${state.baseUrl}/health/live`, { signal: AbortSignal.timeout(1500) })
  } catch {
    portStopped = true
  }

  let scratchRemoved = false
  if (state.scratchDir && fs.existsSync(state.scratchDir)) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.rmSync(state.scratchDir, { recursive: true, force: true })
        scratchRemoved = !fs.existsSync(state.scratchDir)
        if (scratchRemoved) break
      } catch {
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
    }
  } else {
    scratchRemoved = true
  }

  const evidenceDirExists = Boolean(state.evidenceDir && fs.existsSync(state.evidenceDir))
  const teardown = {
    runId: state.runId,
    pid: state.pid,
    port: state.port,
    wasAlive,
    pidExited,
    portStopped,
    scratchRemoved,
    evidenceDir: state.evidenceDir,
    evidenceDirPreserved: evidenceDirExists,
    stoppedAt: new Date().toISOString(),
  }
  if (state.evidenceDir) {
    writeJson(path.join(state.evidenceDir, 'teardown.json'), teardown)
  }
  try {
    fs.rmSync(statePath, { force: true })
  } catch {
    /* ignore */
  }
  console.log(JSON.stringify(teardown, null, 2))
  if (!pidExited || !portStopped || !scratchRemoved) process.exit(1)
}

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    'run-dir': { type: 'string' },
    'evidence-dir': { type: 'string' },
    port: { type: 'string' },
    repo: { type: 'string' },
  },
})

const command = positionals[0]
if (command === 'launch') await cmdLaunch(values)
else if (command === 'doctor') await cmdDoctor(values)
else if (command === 'stop') await cmdStop(values)
else fail('Usage: control-aikp.mjs <launch|doctor|stop> --run-dir <dir> [--evidence-dir <dir>] [--port <n>] [--repo <path>]', 2)
