import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { closeSync, openSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer as createTlsServer } from 'node:tls'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const { values } = parseArgs({ options: {
  output: { type: 'string' },
  'tls-cert': { type: 'string' },
  'tls-key': { type: 'string' },
} })
assert(values.output, 'Usage: node e2e/staging-preflight-local.mjs --output <new directory>')
const output = path.resolve(values.output)
const certificate = values['tls-cert']
const privateKey = values['tls-key']
assert(Boolean(certificate) === Boolean(privateKey), 'Pass --tls-cert and --tls-key together')
const tlsOptions = certificate && {
  cert: await readFile(certificate),
  key: await readFile(privateKey),
}
const databaseUrl = URL.parse(process.env.STAGING_PREFLIGHT_DATABASE_URL ?? '')
const databaseName = databaseUrl?.pathname.slice(1)
assert(databaseUrl && ['postgres:', 'postgresql:'].includes(databaseUrl.protocol)
  && databaseUrl.hostname === '127.0.0.1' && databaseUrl.port && databaseUrl.password
  && !databaseUrl.search && !databaseUrl.hash && /^stage126_[a-f0-9]{10}$/.test(databaseName)
  && databaseUrl.username === databaseName,
'Set STAGING_PREFLIGHT_DATABASE_URL to a fresh IPv4 loopback database and same-named stage126_<10 hex digits> role')

const root = fileURLToPath(new URL('../', import.meta.url))
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const checkoutDirty = !!execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root, encoding: 'utf8' }).trim()
await mkdir(output)
const tempRoot = await realpath(os.tmpdir())
const scratch = await mkdtemp(path.join(tempRoot, 'aikp-preflight-'))
const prepared = path.join(scratch, 'prepared')
const report = {
  schemaVersion: 1, revision, checkoutDirty, startedAt: new Date().toISOString(),
  keeper: 'mock', fixture: 'one lobby room', transport: tlsOptions ? 'https' : 'http',
  events: [], probes: [],
}
const record = (event, fields = {}) => report.events.push({ event, at: new Date().toISOString(), ...fields })

const app = fileURLToPath(new URL('../server/src/app.ts', import.meta.url))
const fixtureKeeper = new URL('./staging/keeper.mjs', import.meta.url).href
const preflight = fileURLToPath(new URL('./staging-preflight.mjs', import.meta.url))
// The normal entry supplies a port and callback. Limit only these local fixture listeners.
const bindLoopback = 'data:text/javascript,' + encodeURIComponent(
  "import { Server } from 'node:http'; const listen = Server.prototype.listen;" +
  "Server.prototype.listen = function (port, ...args) {" +
  "if (typeof port === 'number' && typeof args[0] === 'function') args.unshift('127.0.0.1');" +
  "return listen.call(this, port, ...args) }",
)

const systemEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
  /^(path|systemroot|windir|temp|tmp|userprofile|localappdata|appdata|homedrive|homepath|home|comspec)$/i.test(name)))
const jwt = randomBytes(32).toString('hex')
const password = () => randomBytes(24).toString('hex')
const member = { username: 'preflight_member', password: password() }
const children = []
const usedPorts = new Set()
const db = new pg.Client({ connectionString: databaseUrl.href, connectionTimeoutMillis: 5000, statement_timeout: 5000 })
db.on('error', error => record('database_connection_error', { code: error.code }))

async function freePort() {
  let port
  do {
    const reservation = createServer().listen(0, '127.0.0.1')
    await once(reservation, 'listening')
    port = reservation.address().port
    await new Promise((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()))
  } while (usedPorts.has(port))
  usedPorts.add(port)
  return port
}

async function listenWithTls(upstreamPort, port = 0) {
  const sockets = new Set()
  const server = createTlsServer(tlsOptions, client => {
    const upstream = createConnection({ host: '127.0.0.1', port: upstreamPort })
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
    client.pipe(upstream).pipe(client)
  })
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  return {
    port: server.address().port,
    close() {
      for (const socket of sockets) socket.destroy()
      return new Promise(resolve => server.close(resolve))
    },
  }
}

async function start(role, label, port, tlsPort) {
  port ??= await freePort()
  const cwd = path.join(scratch, label)
  await mkdir(cwd)
  const logPath = path.join(output, label + '.log')
  const log = openSync(logPath, 'wx')
  const env = {
    ...systemEnv, NODE_ENV: 'production', DOTENV_CONFIG_PATH: path.join(cwd, 'no-dotenv'),
    DEPLOYMENT_MODE: 'shared-accounts', ENABLE_SHARED_ROOMS: '1', ENABLE_ROOM_WORKER_FAILOVER: '1',
    ROOM_RUNTIME: role, PORT: String(port), MOCK_AI: '1', AIKP_SYNTHETIC_CHILD: '1', AIKP_FIXTURE_SEED: '126',
    JWT_SECRET: jwt, DATABASE_URL: databaseUrl.href, PG_POOL_MAX: '6',
    DATA_DIR: path.join(cwd, 'data'), UPLOADS_DIR: path.join(cwd, 'uploads'),
    RAG_DATA_DIR: path.join(cwd, 'rag'), DOSSIER_DATA_DIR: path.join(cwd, 'dossiers'),
    SHARED_ROOM_FIXTURE_DIR: prepared, KP_CHUNK_STREAM: '0', KP_WIRE_SAMPLING: '0',
  }
  let child
  try {
    child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--import', bindLoopback,
      '--import', fixtureKeeper, app], { cwd, env, windowsHide: true, stdio: ['ignore', log, log, 'ipc'] })
  } finally {
    closeSync(log)
  }
  const backendOrigin = 'http://127.0.0.1:' + port
  const instance = { child, label, role, port, backendOrigin, origin: backendOrigin }
  instance.exit = new Promise(resolve => {
    child.once('error', error => {
      instance.exited = { spawnError: error.code }
      resolve(instance.exited)
    })
    child.once('exit', (code, signal) => {
      instance.exited = { code, signal }
      resolve(instance.exited)
    })
  })
  children.push(instance)
  const deadline = performance.now() + 25_000
  while (performance.now() < deadline) {
    assert(!instance.exited, label + ' exited before readiness')
    const ready = role === 'worker'
      ? (await readFile(logPath, 'utf8')).includes('Room worker ready')
      : await fetch(backendOrigin + '/health/ready', { signal: AbortSignal.timeout(800) })
        .then(async res => res.ok && (await res.json()).status === 'ready').catch(() => false)
    if (ready) {
      if (role === 'gateway' && tlsOptions) {
        instance.tls = await listenWithTls(port, tlsPort)
        instance.origin = 'https://127.0.0.1:' + instance.tls.port
      }
      record('process_ready', { role, instance: label, pid: child.pid, ...(role === 'gateway' && { origin: instance.origin }) })
      return instance
    }
    await delay(125)
  }
  throw new Error('Readiness timed out for ' + label)
}

async function post(gateway, route, body, token) {
  const response = await fetch(gateway.backendOrigin + route, {
    method: 'POST',
    signal: AbortSignal.timeout(5000),
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: JSON.stringify(body),
  })
  assert(response.ok, route + ' returned HTTP ' + response.status)
  return response.json()
}

async function probe(phase, gatewayA, gatewayB, roomId) {
  const processResult = await new Promise((resolve, reject) => {
    const child = execFile(process.execPath, [
      preflight, '--gateway-a', gatewayA.origin, '--gateway-b', gatewayB.origin, '--room', roomId,
      '--revision', revision, '--instance-a', gatewayA.label, '--instance-b', gatewayB.label,
    ], {
      env: {
        ...systemEnv,
        ...(certificate && { NODE_EXTRA_CA_CERTS: path.resolve(certificate) }),
        STAGING_PREFLIGHT_USERNAME: member.username,
        STAGING_PREFLIGHT_PASSWORD: member.password,
      },
      encoding: 'utf8', windowsHide: true, timeout: 20_000,
    }, (error, stdout) => {
      if (!stdout || (error && !Number.isInteger(error.code))) {
        reject(new Error('Preflight process did not return JSON for ' + phase))
      } else {
        resolve({ status: error?.code ?? 0, pid: child.pid, stdout })
      }
    })
  })
  const result = JSON.parse(processResult.stdout)
  const file = phase + '.json'
  await writeFile(path.join(output, file), processResult.stdout, { flag: 'wx' })
  report.probes.push({ phase, file, exitCode: processResult.status, generatorPid: processResult.pid, status: result.status })
  assert.equal(result.revision, revision)
  assert.equal(result.identitySource, 'operator')
  assert.deepEqual(result.gateways.map(gateway => gateway.instance), [gatewayA.label, gatewayB.label])
  assert(children.every(instance => instance.child.pid !== processResult.pid), 'Expected a separate generator process')
  return { exitCode: processResult.status, result }
}

async function expectBoth(phase, gatewayA, gatewayB, roomId) {
  const { exitCode, result } = await probe(phase, gatewayA, gatewayB, roomId)
  assert.equal(exitCode, 0, phase + ' failed. Read ' + phase + '.json')
  assert.equal(result.crossGatewaySubscription.status, 'passed')
  assert.equal(result.crossGatewaySubscription.bothSocketsOpen, true)
  assert.deepEqual(result.gateways.map(g => g.steps.find(step => step.step === 'room_subscription').roomId), [roomId, roomId])
}

function sample(instance) {
  return new Promise((resolve, reject) => {
    const { child, label } = instance
    const done = (error, message) => {
      clearTimeout(timer)
      child.off('message', read)
      if (error) reject(error)
      else resolve({ instance: label, rssBytes: message.rss, eventLoopP99Ms: message.eventLoopP99Ms })
    }
    const read = message => {
      if (message.type === 'sample') done(null, message)
    }
    const timer = setTimeout(() => done(new Error('Telemetry timed out for ' + label)), 2500)
    child.on('message', read)
    child.send('sample', error => { if (error) done(error) })
  })
}

async function drain(instance) {
  record('drain_requested', { instance: instance.label, pid: instance.child.pid })
  instance.child.send('drain')
  const exit = await Promise.race([instance.exit, delay(7000, null, { ref: false })])
  record('drain_result', { instance: instance.label, exit })
  assert.equal(exit?.code, 0, 'The gateway did not exit cleanly after drain')
  await instance.tls?.close()
}

try {
  await db.connect().catch(error => {
    throw new Error('Could not connect to the dedicated local PostgreSQL fixture (' + (error.code ?? error.name) + ')')
  })
  const { rows: [fixture] } = await db.query(
    "SELECT pg_try_advisory_lock(17407, 12601) AS available, NOT EXISTS " +
    "(SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public') AS empty",
  )
  assert(fixture.available && fixture.empty, 'The PostgreSQL fixture must be idle and have an empty public schema')
  record('database_ready')
  await mkdir(prepared)

  const roomWorker = await start('worker', 'room-worker')
  const gatewayA = await start('gateway', 'gateway-A')
  const gatewayB = await start('gateway', 'gateway-B')
  assert.notEqual(gatewayA.child.pid, gatewayB.child.pid)
  const owner = await post(gatewayA, '/api/auth/register', { username: 'preflight_owner', password: password() })
  const account = await post(gatewayA, '/api/auth/register', member)
  assert(owner.token && account.token, 'Synthetic registration did not return tokens')
  const room = await post(gatewayA, '/api/rooms', {}, owner.token)
  const membership = await post(gatewayA, '/api/rooms/join', { inviteCode: room.inviteCode }, account.token)
  assert(room.roomId && membership.roomId === room.roomId, 'Synthetic member joined a different room')
  report.roomId = room.roomId

  await expectBoth('both-up', gatewayA, gatewayB, room.roomId)
  record('telemetry_sample', { phase: 'both-up', processes: await Promise.all([gatewayA, gatewayB, roomWorker].map(sample)) })
  await drain(gatewayB)

  const down = await probe('gateway-b-down', gatewayA, gatewayB, room.roomId)
  assert.equal(down.exitCode, 1)
  assert.equal(down.result.gateways.find(gateway => gateway.gateway === 'A').status, 'passed')
  assert.deepEqual(down.result.crossGatewaySubscription.failedGateways, [{ gateway: 'B', step: 'http_readiness' }])

  const restarted = await start('gateway', 'gateway-B-restarted', gatewayB.port, gatewayB.tls?.port)
  assert.notEqual(restarted.child.pid, gatewayB.child.pid)
  assert.equal(restarted.origin, gatewayB.origin)
  await expectBoth('gateway-b-restarted', gatewayA, restarted, room.roomId)
  record('telemetry_sample', { phase: 'gateway-b-restarted', processes: await Promise.all([gatewayA, restarted, roomWorker].map(sample)) })
  report.status = 'passed'
} catch (error) {
  report.status = 'failed'
  report.error = error.message
} finally {
  await Promise.all(children.map(async instance => {
    await instance.tls?.close()
    if (!instance.exited) instance.child.kill('SIGKILL')
    record('process_exit', { instance: instance.label, pid: instance.child.pid, ...await instance.exit })
  }))
  await db.end().catch(error => {
    report.status = 'failed'
    record('database_disconnect_failed', { code: error.code })
  })
  try {
    const resolvedScratch = await realpath(scratch)
    assert(resolvedScratch === scratch && path.dirname(resolvedScratch) === tempRoot)
    await rm(resolvedScratch, { recursive: true, force: true, maxRetries: 3 })
  } catch (error) {
    report.status = 'failed'
    record('fixture_cleanup_failed', { code: error.code })
  }
  report.finishedAt = new Date().toISOString()
  await writeFile(path.join(output, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
}

console.log(JSON.stringify({ status: report.status, report: path.join(output, 'verification.json'), error: report.error }))
process.exitCode = report.status === 'passed' ? 0 : 1
