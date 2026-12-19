// Local HTTPS/WSS placement fixture for the #126 distributed staging runner.
// It uses one disposable loopback PostgreSQL container, local synthetic
// gateway and room-worker processes, a mock Keeper preload, and a temporary
// self-signed CA. No external network, provider, or production resource is used.

import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { createHash, randomBytes, timingSafeEqual, X509Certificate } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { createConnection, createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer as createHttpsServer, request as httpsRequest } from 'node:https'
import { createServer as createTlsServer } from 'node:tls'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import pg from 'pg'
import { createLocalLifecycleController, LifecycleError } from './lifecycle.mjs'
import { createTargetLifecycleController } from './target-lifecycle.mjs'
import { createGatewayPlacementPlanner, createGatewayResolver, recordGatewayConnection } from './placement.mjs'
import { gatewayOccupancyScorecard } from './workload.mjs'
import { runStagingPreflight } from './preflight-runner.mjs'

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const APP_PATH = fileURLToPath(new URL('../../server/src/app.ts', import.meta.url))
const KEEPER_PRELOAD = new URL('./keeper.mjs', import.meta.url).href
const SHA_PATTERN = /^[0-9a-f]{40}$/
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const UTC_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const MAX_CONTROLLER_BODY_BYTES = 64 * 1024
const OPEN = 1
const CLOSED = 3
const GATEWAY_IDS = Object.freeze(['gateway-0', 'gateway-1'])
const ALL_REPLICA_IDS = Object.freeze(['room-worker-0', 'gateway-0', 'gateway-1'])
const WORKER_ROLES = new Set(['room-worker', 'preparation-worker'])

const utcNow = () => new Date().toISOString()
const sha256 = (text) => createHash('sha256').update(text, 'utf8').digest('hex')
const isUtcIso = (value) => typeof value === 'string' && UTC_PATTERN.test(value) &&
  Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value
const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
  return '{' + Object.keys(value).sort()
    .map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}'
}

function systemEnvironment() {
  return Object.fromEntries(Object.entries(process.env)
    .filter(([name]) => /^(path|systemroot|windir|temp|tmp|userprofile|localappdata|appdata|homedrive|homepath|home|comspec)$/i.test(name))
    .map(([key, value]) => [key, String(value)]))
}

class SecretVault {
  constructor() {
    this.values = new Set()
  }

  add(value) {
    if (typeof value === 'string' && value.length >= 8) this.values.add(value)
    return value
  }

  redact(text) {
    if (typeof text !== 'string') return text
    let output = text
    const values = [...this.values].sort((left, right) => right.length - left.length)
    for (const value of values) {
      if (output.includes(value)) output = output.split(value).join('[REDACTED]')
    }
    output = output.replace(/Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, 'Bearer [REDACTED]')
    output = output.replace(/postgres(?:ql)?:\/\/[^\s\x27\x22\x60<>]+/gi, '[REDACTED_DATABASE_URL]')
    output = output.replace(/([?&]token=)[^&\s\x27\x22\x60<>]+/gi, '$1[REDACTED]')
    output = output.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]')
    return output
  }

  redactDeep(value) {
    if (typeof value === 'string') return this.redact(value)
    if (Array.isArray(value)) return value.map((entry) => this.redactDeep(entry))
    if (isPlainObject(value)) {
      return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, this.redactDeep(entry)]))
    }
    return value
  }

  scan(text) {
    const rules = []
    for (const value of this.values) {
      if (text.includes(value)) rules.push('exact_secret')
    }
    const patterns = [
      ['bearer', /Bearer\s+(?!\[REDACTED\])[A-Za-z0-9._~+/=-]{8,}/i],
      ['database_url', /postgres(?:ql)?:\/\/[^\s\x27\x22\x60<>]+/i],
      ['private_key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
      ['token_query', /[?&]token=(?!\[REDACTED\])[^&\s\x27\x22\x60<>]{4,}/i],
    ]
    for (const [name, pattern] of patterns) {
      if (pattern.test(text)) rules.push(name)
    }
    return [...new Set(rules)]
  }
}

function errorSummary(error, vault) {
  if (error instanceof LifecycleError) {
    return `${error.code}${error.field ? ` at ${error.field}` : ''}${error.causeCode ? ` (${error.causeCode})` : ''}`
  }
  if (typeof error?.code === 'string' && /^[A-Za-z0-9_]{1,80}$/.test(error.code)) return error.code
  const message = typeof error?.message === 'string' ? error.message : String(error)
  return vault.redact(message).slice(0, 500)
}

function runCommand(file, args, { timeout = 60_000, env = process.env } = {}) {
  return new Promise((resolve) => {
    execFile(file, args, {
      encoding: 'utf8', windowsHide: true, timeout, env, maxBuffer: 4 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      const exitCode = error ? (Number.isInteger(error.code) ? error.code : null) : 0
      resolve({
        exitCode,
        stdout: typeof stdout === 'string' ? stdout : '',
        stderr: typeof stderr === 'string' ? stderr : '',
        timedOut: Boolean(error?.killed),
        spawnError: error && exitCode === null ? String(error.code ?? error.name) : null,
      })
    })
  })
}

async function resolveLocalDockerEndpoint() {
  const context = await runCommand('docker', ['context', 'show'])
  assert.equal(context.exitCode, 0, 'docker context show failed')
  const inspected = await runCommand('docker', ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'])
  assert.equal(inspected.exitCode, 0, 'docker context inspect failed')
  const endpoint = inspected.stdout.trim()
  const localNpipe = /^npipe:\/\/\/\/\.\/pipe\/[A-Za-z0-9._-]+$/.test(endpoint)
  const localUnix = /^unix:\/\/\/[^\s]+$/.test(endpoint)
  assert(localNpipe || localUnix, 'Docker context must expose a local npipe or unix socket endpoint')
  return { context: context.stdout.trim(), endpoint, kind: localNpipe ? 'local-npipe' : 'local-unix' }
}

async function createDatabaseFixture(vault, state) {
  const dockerInfo = await resolveLocalDockerEndpoint()
  const docker = (args, options) => runCommand('docker', ['--host', dockerInfo.endpoint, ...args], options)
  const fixtureToken = randomBytes(5).toString('hex')
  const containerName = `aikp-unit6-${fixtureToken}`
  const databaseName = `stage126_${fixtureToken}`
  const databasePassword = vault.add(randomBytes(24).toString('hex'))
  state.dockerInfo = dockerInfo
  state.dockerCommand = docker
  state.containerName = containerName
  state.databaseName = databaseName
  state.containerStarted = false
  state.containerId = null
  state.databaseUrl = null
  state.databasePort = null
  state.client = null

  const dockerRun = await docker([
    'run', '--rm', '--detach', '--name', containerName,
    '--publish', '127.0.0.1::5432',
    '--env', `POSTGRES_USER=${databaseName}`,
    '--env', `POSTGRES_PASSWORD=${databasePassword}`,
    '--env', `POSTGRES_DB=${databaseName}`,
    'postgres:16',
  ])
  if (dockerRun.exitCode !== 0) {
    throw new Error('DOCKER_RUN_FAILED: ' + vault.redact(dockerRun.stderr.trim() || dockerRun.spawnError || 'unknown').slice(0, 300))
  }
  state.containerStarted = true
  state.containerId = dockerRun.stdout.trim()
  assert.match(state.containerId, /^[0-9a-f]{64}$/, 'Docker returned an invalid container ID')

  const dockerPort = await docker(['port', containerName, '5432/tcp'])
  assert.equal(dockerPort.exitCode, 0, 'docker port failed')
  const portLines = dockerPort.stdout.trim().split(/\r?\n/).filter(Boolean)
  assert.equal(portLines.length, 1, 'Expected one IPv4 loopback PostgreSQL port mapping')
  const portMatch = /^127\.0\.0\.1:(\d{1,5})$/.exec(portLines[0].trim())
  assert(portMatch, 'PostgreSQL fixture must bind only to 127.0.0.1')
  state.databasePort = Number(portMatch[1])
  assert(state.databasePort >= 1 && state.databasePort <= 65535)
  state.databaseUrl = vault.add(
    `postgresql://${databaseName}:${databasePassword}@127.0.0.1:${state.databasePort}/${databaseName}`,
  )

  const deadline = Date.now() + 40_000
  let lastError = null
  while (Date.now() < deadline) {
    const client = new pg.Client({
      connectionString: state.databaseUrl, connectionTimeoutMillis: 2000, statement_timeout: 5000,
    })
    try {
      await client.connect()
      await client.query('SELECT 1')
      state.client = client
      break
    } catch (error) {
      lastError = error
      try { await client.end() } catch { /* connection never opened */ }
      await delay(250)
    }
  }
  assert(state.client, 'PostgreSQL fixture did not become reachable: ' + (lastError?.code ?? 'CONNECT_FAILED'))
  state.client.on('error', () => { /* later queries surface connection failure */ })
  const probe = await state.client.query(
    'SELECT pg_try_advisory_lock(17407, 12601) AS available, ' +
    'NOT EXISTS (SELECT FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace ' +
    'WHERE n.nspname = \x27public\x27) AS empty',
  )
  const row = probe.rows[0]
  assert.equal(row?.available, true, 'PostgreSQL fixture advisory lock is unavailable')
  assert.equal(row?.empty, true, 'PostgreSQL fixture public schema is not empty')
}

async function cleanupDatabaseFixture(state) {
  const proof = {
    container: state.containerName ?? null,
    containerId: state.containerId ?? null,
    created: state.containerStarted === true,
    clientClosed: state.client === null,
    stopExitCode: null,
    removeExitCode: null,
    listExitCode: null,
    absent: false,
  }
  if (state.client) {
    try {
      await state.client.end()
      proof.clientClosed = true
    } catch {
      proof.clientClosed = false
    }
  }
  if (!state.dockerCommand || !state.containerName) {
    proof.absent = true
    return proof
  }
  if (state.containerStarted) {
    const stopped = await state.dockerCommand(['stop', '--time', '5', state.containerName])
    proof.stopExitCode = stopped.exitCode
  }
  let listed = await state.dockerCommand([
    'ps', '-a', '--filter', `name=^/${state.containerName}$`, '--format', '{{.Names}}',
  ])
  proof.listExitCode = listed.exitCode
  if (listed.exitCode === 0 && listed.stdout.trim()) {
    const removed = await state.dockerCommand(['rm', '-f', state.containerName])
    proof.removeExitCode = removed.exitCode
    listed = await state.dockerCommand([
      'ps', '-a', '--filter', `name=^/${state.containerName}$`, '--format', '{{.Names}}',
    ])
    proof.listExitCode = listed.exitCode
  }
  proof.absent = listed.exitCode === 0 && listed.stdout.trim() === ''
  return proof
}

async function createTlsMaterial(certsDir, vault) {
  await mkdir(certsDir)
  const gitOpenSsl = 'C:\\Program Files\\Git\\usr\\bin\\openssl.exe'
  const configuredOpenSsl = typeof process.env.AIKP_OPENSSL === 'string' ? process.env.AIKP_OPENSSL.trim() : ''
  const opensslPath = configuredOpenSsl ||
    (process.platform === 'win32' && existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl')
  const files = {
    caKey: path.join(certsDir, 'ca.key'),
    caCert: path.join(certsDir, 'ca.crt'),
    serverKey: path.join(certsDir, 'server.key'),
    serverCsr: path.join(certsDir, 'server.csr'),
    serverCert: path.join(certsDir, 'server.crt'),
    ext: path.join(certsDir, 'server.ext'),
  }
  const runOpenSsl = async (args) => {
    const result = await runCommand(opensslPath, args)
    if (result.exitCode !== 0) {
      const detail = vault.redact((result.stderr || result.spawnError || '').trim()).slice(0, 300)
      throw new Error('OPENSSL_FAILED: ' + detail)
    }
  }
  await runOpenSsl(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', files.caKey, '-out', files.caCert,
    '-days', '2', '-sha256', '-subj', '/CN=aikp-unit6-local-ca',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
  await runOpenSsl(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', files.serverKey, '-out', files.serverCsr,
    '-subj', '/CN=127.0.0.1'])
  await writeFile(files.ext, [
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectAltName=IP:127.0.0.1',
    '',
  ].join('\n'))
  await runOpenSsl(['x509', '-req', '-in', files.serverCsr, '-CA', files.caCert, '-CAkey', files.caKey,
    '-CAcreateserial', '-out', files.serverCert, '-days', '2', '-sha256', '-extfile', files.ext])
  const caPem = await readFile(files.caCert, 'utf8')
  const cert = await readFile(files.serverCert, 'utf8')
  const key = await readFile(files.serverKey, 'utf8')
  const caKey = await readFile(files.caKey, 'utf8')
  vault.add(key)
  vault.add(caKey)
  const caCertificate = new X509Certificate(caPem)
  const leafCertificate = new X509Certificate(cert)
  assert.equal(caCertificate.ca, true, 'Generated CA is not a CA')
  assert.equal(leafCertificate.verify(caCertificate.publicKey), true, 'Generated server certificate is not CA-signed')
  if (typeof leafCertificate.checkIP === 'function') {
    assert.equal(leafCertificate.checkIP('127.0.0.1'), '127.0.0.1', 'Generated certificate lacks the loopback IP SAN')
  } else {
    assert.match(leafCertificate.subjectAltName ?? '', /IP Address:127\.0\.0\.1/)
  }
  return {
    caPath: files.caCert, caPem, cert, key,
    fingerprint: {
      caSha256: caCertificate.fingerprint256,
      serverSha256: leafCertificate.fingerprint256,
      subjectAltName: leafCertificate.subjectAltName ?? null,
      validTo: leafCertificate.validTo,
    },
    openssl: path.basename(opensslPath),
  }
}

async function freePort() {
  const probe = createServer().listen(0, '127.0.0.1')
  await once(probe, 'listening')
  const { port } = probe.address()
  await new Promise((resolve, reject) => probe.close((error) => (error ? reject(error) : resolve())))
  return port
}

async function listenTlsEdge({ tls, backendPort, port }) {
  const clientSockets = new Set()
  const upstreamSockets = new Set()
  const server = createTlsServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' }, (client) => {
    const upstream = createConnection({ host: '127.0.0.1', port: backendPort })
    clientSockets.add(client)
    upstreamSockets.add(upstream)
    client.once('close', () => clientSockets.delete(client))
    upstream.once('close', () => upstreamSockets.delete(upstream))
    client.on('error', () => upstream.destroy())
    upstream.on('error', () => client.destroy())
    client.once('close', () => upstream.destroy())
    upstream.once('close', () => client.destroy())
    client.pipe(upstream).pipe(client)
  })
  server.on('tlsClientError', () => { /* handshake failures surface at the caller */ })
  server.listen(port, '127.0.0.1')
  await once(server, 'listening')
  const actualPort = server.address().port
  let closed = false
  return {
    port: actualPort,
    origin: `https://127.0.0.1:${actualPort}`,
    backendPort,
    async close() {
      if (closed) return
      closed = true
      for (const socket of clientSockets) socket.destroy()
      clientSockets.clear()
      for (const socket of upstreamSockets) socket.destroy()
      upstreamSockets.clear()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

function tcpReachable(port, timeoutMs = 500) {
  return new Promise((resolve) => {
    let settled = false
    const socket = createConnection({ host: '127.0.0.1', port })
    const finish = (value) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.removeAllListeners()
      socket.destroy()
      resolve(value)
    }
    const timer = setTimeout(() => finish(false), timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
  })
}

function httpsJson({ origin, caPem, method, route, body, token, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    const endpoint = new URL(origin)
    if (endpoint.protocol !== 'https:' || endpoint.hostname !== '127.0.0.1' || !endpoint.port) {
      reject(new Error('INVALID_HTTPS_FIXTURE_ORIGIN'))
      return
    }
    const payload = body === undefined ? null : JSON.stringify(body)
    const req = httpsRequest({
      hostname: endpoint.hostname,
      port: Number(endpoint.port),
      path: route,
      method,
      ca: caPem,
      rejectUnauthorized: true,
      agent: false,
      timeout: timeoutMs,
      headers: {
        accept: 'application/json',
        connection: 'close',
        ...(token ? { authorization: 'Bearer ' + token } : {}),
        ...(payload === null ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }),
      },
    }, (res) => {
      const chunks = []
      let size = 0
      res.on('data', (chunk) => {
        size += chunk.length
        if (size > MAX_CONTROLLER_BODY_BYTES) {
          reject(new Error('HTTP_RESPONSE_TOO_LARGE'))
          req.destroy()
          return
        }
        chunks.push(chunk)
      })
      res.on('end', () => {
        let parsed
        try {
          parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'))
        } catch {
          reject(new Error('HTTP_RESPONSE_INVALID_JSON'))
          return
        }
        resolve({ status: res.statusCode, body: parsed })
      })
      res.on('aborted', () => reject(new Error('HTTP_RESPONSE_ABORTED')))
      res.on('error', () => reject(new Error('HTTP_RESPONSE_ERROR')))
    })
    req.on('timeout', () => req.destroy(new Error('HTTP_TIMEOUT')))
    req.on('error', (error) => reject(new Error(typeof error.code === 'string' ? error.code : 'HTTP_TRANSPORT_ERROR')))
    if (payload !== null) req.write(payload)
    req.end()
  })
}

function waitForClose(client, timeoutMs = 10_000) {
  return Promise.race([
    client.closePromise,
    delay(timeoutMs, null, { ref: false }).then(() => {
      throw new Error('CLOSE_TIMEOUT:' + client.clientId)
    }),
  ])
}

function openWebSocket({ url, caPem, timeoutMs = 10_000 }) {
  return new Promise((resolve, reject) => {
    let settled = false
    const events = { close: null, error: null }
    const socket = new WebSocket(url, {
      ca: caPem, rejectUnauthorized: true, handshakeTimeout: timeoutMs, perMessageDeflate: false,
    })
    const closePromise = new Promise((resolveClose) => {
      socket.once('close', (code, reason) => {
        const event = {
          code, reason: Buffer.isBuffer(reason) ? reason.toString('utf8') : String(reason ?? ''), at: utcNow(),
        }
        events.close = event
        resolveClose(event)
      })
    })
    socket.on('error', (error) => {
      events.error = {
        code: typeof error?.code === 'string' ? error.code : (error?.name ?? 'ERROR'), at: utcNow(),
      }
    })
    const fail = (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      try { socket.terminate() } catch { /* not open yet */ }
      reject(error)
    }
    const timer = setTimeout(() => fail(new Error('WEBSOCKET_OPEN_TIMEOUT')), timeoutMs)
    socket.once('open', () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ socket, closePromise, events })
    })
    socket.once('unexpected-response', () => fail(new Error('WEBSOCKET_UNEXPECTED_RESPONSE')))
    socket.once('close', (code) => {
      if (settled) return
      fail(new Error('WEBSOCKET_CLOSED_DURING_OPEN:' + code))
    })
  })
}

function joinRoom(socket, roomId, timeoutMs = 10_000) {
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (error, frame) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.off('message', onMessage)
      socket.off('close', onClose)
      socket.off('error', onError)
      if (error) reject(error)
      else resolve(frame)
    }
    const onClose = (code) => finish(new Error('WEBSOCKET_CLOSED_BEFORE_ROOM_STATE:' + code))
    const onError = () => finish(new Error('WEBSOCKET_ERROR_BEFORE_ROOM_STATE'))
    const onMessage = (data) => {
      let frame
      try {
        frame = JSON.parse(Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
      } catch {
        return
      }
      if (!frame || typeof frame !== 'object') return
      if (frame.type === 'room:error' && (frame.roomId === roomId || frame.roomId === '')) {
        const detail = typeof frame.error === 'string' ? frame.error.slice(0, 120) : 'unknown'
        finish(new Error('ROOM_JOIN_REJECTED:' + detail))
        return
      }
      if (frame.type !== 'room:state' || frame.roomId !== roomId) return
      if (!Number.isSafeInteger(frame.seq) || frame.seq < 0 || !frame.snapshot ||
          typeof frame.snapshot.phase !== 'string') {
        finish(new Error('UNEXPECTED_ROOM_STATE'))
        return
      }
      finish(null, frame)
    }
    const timer = setTimeout(() => finish(new Error('ROOM_STATE_TIMEOUT')), timeoutMs)
    socket.on('message', onMessage)
    socket.once('close', onClose)
    socket.once('error', onError)
    try {
      socket.send(JSON.stringify({ type: 'room:join', roomId }), (error) => {
        if (error) finish(new Error('ROOM_JOIN_SEND_FAILED'))
      })
    } catch {
      finish(new Error('ROOM_JOIN_SEND_FAILED'))
    }
  })
}

async function closeSocket(client, { code = 1000, reason = 'fixture-step', timeoutMs = 2500 } = {}) {
  if (!client?.socket) return null
  if (client.socket.readyState !== CLOSED) {
    try { client.socket.close(code, reason) } catch { /* already closing */ }
    try {
      return await waitForClose(client, timeoutMs)
    } catch {
      try { client.socket.terminate() } catch { /* already gone */ }
      try {
        return await waitForClose(client, 1500)
      } catch {
        return client.events?.close ?? null
      }
    }
  }
  return client.events?.close ?? null
}

class ControllerHttpError extends Error {
  constructor(status, code) {
    super(code)
    this.name = 'ControllerHttpError'
    this.status = status
    this.code = code
  }
}

function createLocalRuntime({ state, revision, runId, scratch, preparedDir, jwtSecret, databaseUrl, event }) {
  const systemEnv = systemEnvironment()
  const bindLoopback = 'data:text/javascript,' + encodeURIComponent(
    'import { Server } from \x27node:http\x27; const listen = Server.prototype.listen;' +
    'Server.prototype.listen = function (port, ...args) {' +
    'if (typeof port === \x27number\x27 && typeof args[0] === \x27function\x27) args.unshift(\x27127.0.0.1\x27);' +
    'return listen.call(this, port, ...args) }',
  )
  let spawnCounter = 0

  async function prepareProcess({ role, replicaId, port, runId: contextRunId, deploymentSha }) {
    assert.equal(contextRunId, runId)
    assert.equal(deploymentSha, revision)
    const runtimeRole = role === 'gateway' ? 'gateway' : 'worker'
    const cwd = path.join(scratch, `run-${replicaId}-${++spawnCounter}`)
    await mkdir(cwd)
    const env = {
      ...systemEnv,
      NODE_ENV: 'production',
      DOTENV_CONFIG_PATH: path.join(cwd, 'no-dotenv'),
      DEPLOYMENT_MODE: 'shared-accounts',
      ENABLE_SHARED_ROOMS: '1',
      ENABLE_ROOM_WORKER_FAILOVER: '1',
      ROOM_RUNTIME: runtimeRole,
      PORT: String(port),
      MOCK_AI: '1',
      AIKP_SYNTHETIC_CHILD: '1',
      AIKP_FIXTURE_SEED: '126',
      JWT_SECRET: jwtSecret,
      DATABASE_URL: databaseUrl,
      PG_POOL_MAX: '6',
      DATA_DIR: path.join(cwd, 'data'),
      UPLOADS_DIR: path.join(cwd, 'uploads'),
      RAG_DATA_DIR: path.join(cwd, 'rag'),
      DOSSIER_DATA_DIR: path.join(cwd, 'dossiers'),
      SHARED_ROOM_FIXTURE_DIR: preparedDir,
      KP_CHUNK_STREAM: '0',
      KP_WIRE_SAMPLING: '0',
    }
    return {
      command: process.execPath,
      args: ['--import', import.meta.resolve('tsx'), '--import', bindLoopback, '--import', KEEPER_PRELOAD, APP_PATH],
      options: { cwd, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    }
  }

  function onProcess(record) {
    if (state.processes instanceof Set) state.processes.add(record)
    event('process_spawn', {
      replicaId: record.replicaId, role: record.lifecycleRole,
      instanceId: record.instanceId ?? null,
      pid: Number.isSafeInteger(record.child.pid) ? record.child.pid : null,
    })
    record.child.once('exit', (code, signal) => {
      event('process_exit', {
        replicaId: record.replicaId, role: record.lifecycleRole,
        instanceId: record.instanceId ?? null,
        pid: Number.isSafeInteger(record.child.pid) ? record.child.pid : null,
        exitCode: Number.isInteger(code) ? code : null,
        signal: typeof signal === 'string' ? signal : null,
      })
    })
    record.child.stderr?.on('data', (chunk) => {
      const key = record.replicaId + ':' + String(record.instanceId ?? 'pending')
      state.stderrTails.set(key, ((state.stderrTails.get(key) ?? '') + String(chunk)).slice(-2000))
    })
  }

  return { prepareProcess, onProcess }
}

function sampleChild(record, timeoutMs = 3000) {
  return new Promise((resolve, reject) => {
    if (!record?.child?.connected) {
      reject(new Error('PROCESS_IPC_DISCONNECTED'))
      return
    }
    let settled = false
    const finish = (error, message) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      record.child.off('message', onMessage)
      if (error) reject(error)
      else resolve(message)
    }
    const onMessage = (message) => {
      if (message?.type === 'sample') finish(null, message)
    }
    const timer = setTimeout(() => finish(new Error('TELEMETRY_SAMPLE_TIMEOUT')), timeoutMs)
    record.child.on('message', onMessage)
    try {
      record.child.send('sample', (error) => {
        if (error) finish(new Error('TELEMETRY_SEND_FAILED'))
      })
    } catch {
      finish(new Error('TELEMETRY_SEND_FAILED'))
    }
  })
}

async function collectTelemetry(localController, phase, replicaIds, telemetrySamples, event) {
  for (const replicaId of replicaIds) {
    const record = localController.getLocalProcess(replicaId)
    assert(record && record.active, 'TELEMETRY_REPLICA_NOT_ACTIVE:' + replicaId)
    const message = await sampleChild(record)
    assert(Number.isFinite(message.rss) && message.rss > 0, 'INVALID_RSS_SAMPLE:' + replicaId)
    assert(Number.isFinite(message.eventLoopP99Ms) && message.eventLoopP99Ms >= 0,
      'INVALID_EVENT_LOOP_SAMPLE:' + replicaId)
    const sample = {
      phase, replicaId, instanceId: record.instanceId, pid: record.child.pid,
      rssBytes: message.rss, eventLoopP99Ms: message.eventLoopP99Ms, sampledAt: utcNow(),
    }
    if (replicaId === 'room-worker-0') {
      assert(isPlainObject(message.keeper), 'MISSING_KEEPER_PRESSURE_SAMPLE')
      sample.keeper = message.keeper
    }
    telemetrySamples.push(sample)
    event('telemetry_sample', {
      phase, replicaId, instanceId: record.instanceId, pid: record.child.pid, rssBytes: message.rss,
    })
  }
}

function controllerReplica(view, publicOriginByReplicaId) {
  const replica = {
    replicaId: view.replicaId,
    instanceId: view.instanceId,
    role: view.role,
    revision: view.revision,
    ready: view.ready === true && view.active === true,
    active: view.active === true,
  }
  if (view.role === 'gateway') {
    const origin = publicOriginByReplicaId.get(view.replicaId)
    assert(origin, 'MISSING_PUBLIC_GATEWAY_ORIGIN:' + view.replicaId)
    replica.origin = origin
  } else {
    replica.host = '127.0.0.1'
  }
  for (const field of ['startedAt', 'readyAt', 'exitedAt']) {
    if (view[field] !== undefined) replica[field] = view[field]
  }
  if (Number.isSafeInteger(view.exitCode)) replica.exitCode = view.exitCode
  if (typeof view.signal === 'string') replica.signal = view.signal
  if (Number.isSafeInteger(view.pid)) replica.pid = view.pid
  return replica
}

function lifecycleHttpStatus(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  if (code === 'LIFECYCLE_REPLICA_NOT_FOUND') return 404
  if (/ACTION_CONFLICT|STALE_INSTANCE|INSTANCE_MISMATCH|INSTANCE_NOT_LIVE|PREVIOUS_INSTANCE_LIVE|SAME_INSTANCE|ROLE_MISMATCH|REVISION_MISMATCH|REPLICA_MISMATCH|REPLICA_ALREADY_ACTIVE|RUN_ID_MISMATCH|SHA_MISMATCH/.test(code)) {
    return 409
  }
  if (/TIMEOUT/.test(code)) return 504
  return 400
}

async function readRequestBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_CONTROLLER_BODY_BYTES) throw new ControllerHttpError(413, 'BODY_TOO_LARGE')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}

async function startControllerHttpsServer({
  tls, token, localController, manifest, publicOriginByReplicaId, vault, event,
}) {
  const sockets = new Set()
  const actions = new Map()
  const expectedAuth = Buffer.from('Bearer ' + token, 'utf8')

  async function resolveOrThrow(replicaId) {
    try {
      return await localController.resolveReplica({ replicaId })
    } catch (error) {
      if (error instanceof LifecycleError && error.code === 'LIFECYCLE_REPLICA_NOT_FOUND') {
        throw new ControllerHttpError(404, 'REPLICA_NOT_FOUND')
      }
      throw error
    }
  }

  function actionRequestError() {
    return new ControllerHttpError(400, 'INVALID_ACTION_REQUEST')
  }

  function requireId(value) {
    if (typeof value !== 'string' || !ID_PATTERN.test(value)) throw actionRequestError()
    return value
  }

  function exitResponse(record, after) {
    const exitedAt = record.exitedAt ?? after.exitedAt
    assert(isUtcIso(exitedAt), 'MISSING_EXIT_TIME')
    return {
      exited: true,
      exitedAt,
      ...(Number.isSafeInteger(record.exitCode) ? { exitCode: record.exitCode } : {}),
      ...(typeof record.signal === 'string' ? { signal: record.signal } : {}),
    }
  }

  async function handleAction(request) {
    if (!isPlainObject(request) || request.schemaVersion !== 1 || request.runId !== manifest.runId ||
        request.deploymentSha !== manifest.deploymentSha || typeof request.operation !== 'string') {
      throw actionRequestError()
    }
    const actionId = requireId(request.actionId)
    const operation = request.operation
    if (operation === 'drainGateway') {
      const replicaId = requireId(request.replicaId)
      const instanceId = requireId(request.instanceId)
      if (request.role !== 'gateway') throw actionRequestError()
      if (request.reason !== undefined &&
          (typeof request.reason !== 'string' || !request.reason || request.reason.length > 256)) {
        throw actionRequestError()
      }
      const before = await resolveOrThrow(replicaId)
      if (before.role !== 'gateway') throw new ControllerHttpError(409, 'ROLE_MISMATCH')
      if (before.instanceId !== instanceId) throw new ControllerHttpError(409, 'INSTANCE_MISMATCH')
      if (!before.active) throw new ControllerHttpError(409, 'INSTANCE_NOT_LIVE')
      const record = await localController.drainGateway({
        replicaId, actionId, ...(request.reason === undefined ? {} : { reason: request.reason }),
      })
      assert.equal(record.outcome, 'exited', 'DRAIN_OUTCOME')
      const after = await localController.resolveReplica({ replicaId })
      return {
        schemaVersion: 1, runId: manifest.runId, deploymentSha: manifest.deploymentSha,
        actionId, operation, replica: controllerReplica(after, publicOriginByReplicaId),
        exit: exitResponse(record, after),
      }
    }
    if (operation === 'replaceGateway' || operation === 'replaceWorker') {
      const replicaId = requireId(request.replicaId)
      const previousInstanceId = requireId(request.previousInstanceId)
      const validRole = operation === 'replaceGateway'
        ? request.role === 'gateway' : WORKER_ROLES.has(request.role)
      if (!validRole) throw actionRequestError()
      const before = await resolveOrThrow(replicaId)
      if (before.role !== request.role) throw new ControllerHttpError(409, 'ROLE_MISMATCH')
      if (before.instanceId !== previousInstanceId) throw new ControllerHttpError(409, 'STALE_INSTANCE')
      if (before.active) throw new ControllerHttpError(409, 'PREVIOUS_INSTANCE_LIVE')
      const runReplace = operation === 'replaceGateway'
        ? localController.replaceGateway : localController.replaceWorker
      const record = await runReplace({ replicaId, previousInstanceId, actionId })
      assert.equal(record.outcome, 'replaced', 'REPLACE_OUTCOME')
      const after = await localController.resolveReplica({ replicaId })
      assert(after.active && after.ready, 'REPLACEMENT_NOT_READY')
      assert.notEqual(after.instanceId, previousInstanceId, 'REPLACEMENT_SAME_INSTANCE')
      const readyAt = after.readyAt ?? record.readyAt
      assert(isUtcIso(readyAt), 'MISSING_READY_TIME')
      return {
        schemaVersion: 1, runId: manifest.runId, deploymentSha: manifest.deploymentSha,
        actionId, operation, replica: controllerReplica(after, publicOriginByReplicaId), readyAt,
      }
    }
    if (operation === 'stopWorker') {
      const replicaId = requireId(request.replicaId)
      const instanceId = requireId(request.instanceId)
      if (!WORKER_ROLES.has(request.role) || typeof request.killSignal !== 'string' ||
          !/^[A-Z0-9]{1,16}$/.test(request.killSignal)) {
        throw actionRequestError()
      }
      const before = await resolveOrThrow(replicaId)
      if (!WORKER_ROLES.has(before.role) || before.role !== request.role) {
        throw new ControllerHttpError(409, 'ROLE_MISMATCH')
      }
      if (before.instanceId !== instanceId) throw new ControllerHttpError(409, 'INSTANCE_MISMATCH')
      if (!before.active) throw new ControllerHttpError(409, 'INSTANCE_NOT_LIVE')
      const record = await localController.stopWorker({
        replicaId, instanceId, expectedRevision: manifest.deploymentSha, actionId, killSignal: request.killSignal,
      })
      assert.equal(record.outcome, 'stopped', 'STOP_OUTCOME')
      const after = await localController.resolveReplica({ replicaId })
      return {
        schemaVersion: 1, runId: manifest.runId, deploymentSha: manifest.deploymentSha,
        actionId, operation, replica: controllerReplica(after, publicOriginByReplicaId),
        exit: exitResponse(record, after),
      }
    }
    throw actionRequestError()
  }

  const server = createHttpsServer({ cert: tls.cert, key: tls.key, minVersion: 'TLSv1.2' }, async (req, res) => {
    const send = (status, body) => {
      const payload = JSON.stringify(body)
      res.writeHead(status, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        connection: 'close',
        'content-length': Buffer.byteLength(payload),
      })
      res.end(payload)
    }
    try {
      const provided = Buffer.from(typeof req.headers.authorization === 'string' ? req.headers.authorization : '', 'utf8')
      if (provided.length !== expectedAuth.length || !timingSafeEqual(provided, expectedAuth)) {
        send(401, { code: 'UNAUTHORIZED' })
        return
      }
      const url = new URL(req.url ?? '/', 'https://127.0.0.1')
      if (req.method === 'GET' && url.pathname === '/control/v1/replicas') {
        const replicas = []
        for (const replicaId of ALL_REPLICA_IDS) {
          replicas.push(controllerReplica(await resolveOrThrow(replicaId), publicOriginByReplicaId))
        }
        send(200, { schemaVersion: 1, runId: manifest.runId, deploymentSha: manifest.deploymentSha, replicas })
        return
      }
      if (req.method === 'POST' && url.pathname === '/control/v1/actions') {
        let request
        try {
          request = JSON.parse(await readRequestBody(req))
        } catch (error) {
          if (error instanceof ControllerHttpError) throw error
          throw new ControllerHttpError(400, 'INVALID_JSON')
        }
        const actionId = request && typeof request.actionId === 'string' ? request.actionId : null
        if (actionId !== null && actions.has(actionId)) {
          const cached = actions.get(actionId)
          if (stableJson(cached.request) !== stableJson(request)) {
            throw new ControllerHttpError(409, 'ACTION_CONFLICT')
          }
          send(cached.status, cached.body)
          return
        }
        const body = await handleAction(request)
        if (actionId !== null) actions.set(actionId, { request, status: 200, body })
        send(200, body)
        return
      }
      send(404, { code: 'NOT_FOUND' })
    } catch (error) {
      if (error instanceof ControllerHttpError) {
        event('controller_rejected', { status: error.status, code: error.code })
        send(error.status, { code: error.code })
        return
      }
      if (error instanceof LifecycleError) {
        const status = lifecycleHttpStatus(error)
        event('controller_lifecycle_error', { status, code: error.code })
        send(status, { code: error.code })
        return
      }
      const code = errorSummary(error, vault)
      event('controller_internal_error', { code })
      send(500, { code: 'CONTROLLER_INTERNAL_ERROR', detail: code })
    }
  })
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  let closed = false
  return {
    port,
    endpoint: `https://127.0.0.1:${port}/control`,
    sockets,
    async close() {
      if (closed) return
      closed = true
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

class UsageError extends Error {
  constructor(code) {
    super(code)
    this.name = 'UsageError'
    this.code = code
  }
}

function parseCli(argv) {
  let values
  try {
    ({ values } = parseArgs({
      args: argv,
      options: { output: { type: 'string' } },
      strict: true,
      allowPositionals: false,
    }))
  } catch {
    throw new UsageError('INVALID_ARGUMENTS')
  }
  if (typeof values.output !== 'string' || !values.output.trim()) {
    throw new UsageError('OUTPUT_REQUIRED')
  }
  return { output: path.resolve(values.output) }
}

function replicaSummary(view) {
  const replica = {
    replicaId: view.replicaId,
    instanceId: view.instanceId,
    role: view.role,
    revision: view.revision,
    ready: view.ready === true,
    active: view.active === true,
  }
  if (view.origin !== undefined) replica.origin = view.origin
  if (view.host !== undefined) replica.host = view.host
  for (const field of ['startedAt', 'readyAt', 'exitedAt', 'exitCode', 'signal', 'pid']) {
    if (view[field] !== undefined) replica[field] = view[field]
  }
  return replica
}

function occupancyEvidence(phase, activeClients) {
  const buckets = new Map(GATEWAY_IDS.map((gateway) =>
    [gateway, { gateway, sockets: 0, rooms: new Set() }]))
  const roomMembers = new Map()
  for (const entry of activeClients.values()) {
    if (entry?.ws?.socket?.readyState !== OPEN) continue
    const bucket = buckets.get(entry.gateway)
    assert(bucket, 'UNKNOWN_ACTIVE_GATEWAY:' + entry.gateway)
    bucket.sockets++
    if (entry.roomId) {
      bucket.rooms.add(entry.roomId)
      if (!roomMembers.has(entry.roomId)) roomMembers.set(entry.roomId, [])
      roomMembers.get(entry.roomId).push({ clientId: entry.clientId, gateway: entry.gateway })
    }
  }
  let crossGatewayMultiplayerRooms = 0
  for (const members of roomMembers.values()) {
    const gateways = new Set(members.map((member) => member.gateway))
    if (members.length >= 2 && gateways.size >= 2) crossGatewayMultiplayerRooms++
  }
  return {
    phase,
    sampledAt: utcNow(),
    crossGatewayMultiplayerRooms,
    gateways: [...buckets.values()].map((bucket) => ({
      gateway: bucket.gateway,
      rooms: bucket.rooms.size,
      sockets: bucket.sockets,
      roomIds: [...bucket.rooms].sort(),
    })),
  }
}

async function postJson({ origin, caPem, route, body, token }) {
  const response = await httpsJson({
    origin, caPem, method: 'POST', route, body,
    ...(token === undefined ? {} : { token }),
    timeoutMs: 10_000,
  })
  if (response.status !== 200) {
    throw new Error('API_HTTP_' + response.status + ':' + route)
  }
  return response.body
}

function artifactText(value) {
  return JSON.stringify(value, null, 2) + String.fromCharCode(10)
}

async function runFixture({ output }) {
  if (existsSync(output)) throw new UsageError('OUTPUT_EXISTS')
  if (!existsSync(path.dirname(output))) throw new UsageError('OUTPUT_PARENT_MISSING')
  const revision = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true,
  }).trim()
  assert.match(revision, SHA_PATTERN, 'INVALID_REVISION')
  assert(!/^0{40}$/.test(revision), 'INVALID_REVISION')
  const checkoutDirty = Boolean(execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
    cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true,
  }).trim())
  await mkdir(output)
  const tempRoot = await realpath(os.tmpdir())
  const scratch = await mkdtemp(path.join(tempRoot, 'aikp-target-placement-'))
  const preparedDir = path.join(scratch, 'prepared')
  const certsDir = path.join(scratch, 'certs')
  await mkdir(preparedDir)
  const vault = new SecretVault()
  const runId = 'unit6-placement-' + randomBytes(6).toString('hex')
  const jwtSecret = vault.add(randomBytes(32).toString('hex'))
  const controllerToken = vault.add(randomBytes(32).toString('hex'))
  const ownerUsername = 'unit6_owner'
  const memberUsername = 'unit6_member'
  const ownerPassword = vault.add(randomBytes(24).toString('hex'))
  const memberPassword = vault.add(randomBytes(24).toString('hex'))
  const startedAt = utcNow()
  const state = { events: [], stderrTails: new Map(), processes: new Set() }
  const event = (name, fields = {}) => {
    const entry = { at: utcNow(), event: name, ...fields }
    state.events.push(entry)
    return entry
  }
  const report = {
    schemaVersion: 1,
    runId,
    revision,
    deploymentSha: revision,
    checkoutDirty,
    startedAt,
    finishedAt: null,
    status: 'failed',
    error: null,
    scope: {
      fixture: 'local-target-placement',
      transport: 'https/wss',
      keeper: 'mock',
      capacityAcceptance: 'unmeasured',
      targetRuntime: 'not-run',
      workload: 'four-socket placement and recovery fixture only',
    },
    limits: {
      leaseMs: 15_000,
      leaseSource: 'default unchanged',
      maxRoomSubscriptionsPerGateway: 1024,
      rooms: 2,
      sockets: 4,
    },
    tls: null,
    database: null,
    topology: null,
    initialReplicas: null,
    finalReplicas: null,
    placement: null,
    lifecycle: null,
    occupancy: null,
    preflight: null,
    telemetry: null,
    events: null,
    cleanup: null,
    secretScan: null,
  }
  const dbState = {}
  let tls = null
  let localController = null
  let targetController = null
  let controllerServer = null
  let controllerOrigin = null
  const edges = new Map()
  const activeClients = new Map()
  const telemetrySamples = []
  const preflightEntries = []
  const preflightArtifacts = new Map()
  let initialViews = null
  let lifecycleEvidence = {}
  let placementEvidence = {}
  let occupancyRecord = {}
  let preflightSnapshot = []
  report.lifecycle = lifecycleEvidence
  report.placement = placementEvidence
  report.occupancy = occupancyRecord

  try {
    await createDatabaseFixture(vault, dbState)
    report.database = {
      provider: 'postgres:16',
      containerName: dbState.containerName,
      containerId: dbState.containerId,
      loopbackOnly: true,
      databaseName: dbState.databaseName,
      port: dbState.databasePort,
      emptyPublicSchema: true,
      advisoryLockChecked: true,
    }
    event('database_ready', { containerName: dbState.containerName, port: dbState.databasePort })
    tls = await createTlsMaterial(certsDir, vault)
    report.tls = { ...tls.fingerprint, openssl: tls.openssl }
    event('tls_ready', { caSha256: tls.fingerprint.caSha256, serverSha256: tls.fingerprint.serverSha256 })
    const runtime = createLocalRuntime({
      state, revision, runId, scratch, preparedDir, jwtSecret,
      databaseUrl: dbState.databaseUrl, event,
    })
    localController = createLocalLifecycleController({
      runContext: { runId, deploymentSha: revision },
      localRuntime: runtime,
    })
    await localController.startReplica({ role: 'worker', index: 0, actionId: 'unit6-start-room-worker' })
    await localController.startReplica({ role: 'gateway', index: 0, actionId: 'unit6-start-gateway-0' })
    await localController.startReplica({ role: 'gateway', index: 1, actionId: 'unit6-start-gateway-1' })
    const publicOrigins = new Map()
    for (const replicaId of GATEWAY_IDS) {
      const record = localController.getLocalProcess(replicaId)
      assert(record?.active && record.ready, 'GATEWAY_NOT_READY:' + replicaId)
      const edge = await listenTlsEdge({ tls, backendPort: record.port })
      edges.set(replicaId, edge)
      publicOrigins.set(replicaId, edge.origin)
      event('gateway_edge_ready', { replicaId, origin: edge.origin, backendPort: record.port })
    }
    controllerServer = await startControllerHttpsServer({
      tls, token: controllerToken, localController,
      manifest: { runId, deploymentSha: revision },
      publicOriginByReplicaId: publicOrigins, vault, event,
    })
    controllerOrigin = 'https://127.0.0.1:' + controllerServer.port
    targetController = createTargetLifecycleController({
      manifest: { runId, deploymentSha: revision, controller: { endpoint: controllerOrigin + '/control' } },
      secrets: { controller: { token: controllerToken, caPem: tls.caPem } },
      runContext: { runId, deploymentSha: revision },
    })
    initialViews = await targetController.initialize()
    assert.equal(initialViews.length, 3)
    report.initialReplicas = initialViews.map(replicaSummary)
    let gatewayReplicas = initialViews.filter((view) => view.role === 'gateway')
    assert.equal(gatewayReplicas.length, 2)
    let gatewayInstances = new Map(gatewayReplicas.map((view) => [view.replicaId, view.instanceId]))
    let resolver = createGatewayResolver(gatewayReplicas, { deploymentSha: revision })
    for (const replicaId of GATEWAY_IDS) {
      const view = gatewayReplicas.find((entry) => entry.replicaId === replicaId)
      assert(view && view.active && view.ready, 'INITIAL_GATEWAY_NOT_READY:' + replicaId)
      assert.equal(view.origin, publicOrigins.get(replicaId))
      const resolvedReplica = resolver.resolveReplica(replicaId)
      assert.equal(resolvedReplica.status, 'resolved')
      assert.equal(resolvedReplica.instanceId, view.instanceId)
    }
    const gatewayAOrigin = publicOrigins.get('gateway-0')
    const registerAccount = async (username, password) => {
      const body = await postJson({
        origin: gatewayAOrigin, caPem: tls.caPem, route: '/api/auth/register',
        body: { username, password },
      })
      assert.equal(typeof body.token, 'string', 'REGISTER_TOKEN_MISSING')
      assert(body.token.length > 0, 'REGISTER_TOKEN_MISSING')
      assert(body.user && ['number', 'string'].includes(typeof body.user.id), 'REGISTER_USER_MISSING')
      vault.add(body.token)
      return body
    }
    const ownerAuth = await registerAccount(ownerUsername, ownerPassword)
    const memberAuth = await registerAccount(memberUsername, memberPassword)
    const createRoom = async () => {
      const body = await postJson({
        origin: gatewayAOrigin, caPem: tls.caPem, route: '/api/rooms',
        body: {}, token: ownerAuth.token,
      })
      assert.equal(body.ok, true, 'ROOM_CREATE_FAILED')
      assert.match(body.roomId, ID_PATTERN)
      assert.equal(typeof body.inviteCode, 'string', 'ROOM_INVITE_CODE_MISSING')
      return body
    }
    const joinRoomViaApi = async (room) => {
      const body = await postJson({
        origin: gatewayAOrigin, caPem: tls.caPem, route: '/api/rooms/join',
        body: { inviteCode: room.inviteCode }, token: memberAuth.token,
      })
      assert.equal(body.ok, true, 'ROOM_JOIN_FAILED')
      assert.equal(body.roomId, room.roomId, 'ROOM_JOIN_MISMATCH')
    }
    const room1 = await createRoom()
    await joinRoomViaApi(room1)
    const room2 = await createRoom()
    await joinRoomViaApi(room2)
    event('rooms_ready', { roomIds: [room1.roomId, room2.roomId] })
    report.topology = {
      gateways: GATEWAY_IDS.slice(),
      roomWorkers: ['room-worker-0'],
      publicOrigins: Object.fromEntries(publicOrigins),
      rooms: [
        { roomId: room1.roomId, owner: ownerUsername, member: memberUsername },
        { roomId: room2.roomId, owner: ownerUsername, member: memberUsername },
      ],
    }
    const definitions = [
      {
        clientId: 'owner-room-1', roomId: room1.roomId, account: 'owner',
        username: ownerUsername, token: ownerAuth.token, initialGateway: 'gateway-0',
      },
      {
        clientId: 'member-room-1', roomId: room1.roomId, account: 'member',
        username: memberUsername, token: memberAuth.token, initialGateway: 'gateway-1',
      },
      {
        clientId: 'owner-room-2', roomId: room2.roomId, account: 'owner',
        username: ownerUsername, token: ownerAuth.token, initialGateway: 'gateway-1',
      },
      {
        clientId: 'member-room-2', roomId: room2.roomId, account: 'member',
        username: memberUsername, token: memberAuth.token, initialGateway: 'gateway-0',
      },
    ]
    const planner = createGatewayPlacementPlanner({ gatewayIds: GATEWAY_IDS })
    const initialPlans = []
    for (const definition of definitions) {
      const plan = planner.planInitialPlacement({
        clientId: definition.clientId,
        roomId: definition.roomId,
        preferredGateways: [definition.initialGateway],
      })
      assert.equal(plan.status, 'placed', 'INITIAL_PLAN_UNPLACED:' + definition.clientId)
      assert.equal(plan.gateway, definition.initialGateway, 'INITIAL_PLAN_MISMATCH:' + definition.clientId)
      initialPlans.push(plan)
    }
    placementEvidence.policy = planner.policy
    placementEvidence.initialPlans = initialPlans

    async function connectClient(definition, gateway) {
      const origin = publicOrigins.get(gateway)
      assert(origin, 'MISSING_PUBLIC_ORIGIN:' + gateway)
      const url = origin.replace(/^https:/, 'wss:') + '/ws?token=' + encodeURIComponent(definition.token)
      const ws = await openWebSocket({ url, caPem: tls.caPem, timeoutMs: 12_000 })
      let frame
      try {
        frame = await joinRoom(ws.socket, definition.roomId, 12_000)
      } catch (error) {
        await closeSocket(ws, { code: 1000, reason: 'join-failed', timeoutMs: 1500 })
        throw error
      }
      const snapshot = { roomId: frame.roomId, seq: frame.seq, phase: frame.snapshot.phase }
      const connection = recordGatewayConnection({
        origin,
        resolver,
        plannedReplicaId: gateway,
        plannedInstanceId: gatewayInstances.get(gateway),
        deploymentSha: revision,
      })
      if (connection.status !== 'passed') {
        await closeSocket(ws, { code: 1000, reason: 'placement-mismatch', timeoutMs: 1500 })
        throw new Error('PLACEMENT_VERIFICATION_FAILED:' + connection.status + ':' + (connection.code ?? 'UNKNOWN'))
      }
      assert.equal(connection.replicaId, gateway)
      assert.equal(connection.instanceId, gatewayInstances.get(gateway))
      assert.equal(connection.revision, revision)
      assert.equal(snapshot.roomId, definition.roomId)
      return { ws, origin, snapshot, connection, openedAt: utcNow() }
    }

    const initialSockets = []
    for (const definition of definitions) {
      const plan = initialPlans.find((entry) => entry.clientId === definition.clientId)
      const joined = await connectClient(definition, plan.gateway)
      const entry = {
        clientId: definition.clientId,
        roomId: definition.roomId,
        account: definition.account,
        username: definition.username,
        token: definition.token,
        gateway: plan.gateway,
        origin: joined.origin,
        ws: joined.ws,
        snapshot: joined.snapshot,
        connection: joined.connection,
        openedAt: joined.openedAt,
      }
      activeClients.set(entry.clientId, entry)
      initialSockets.push({
        clientId: entry.clientId,
        roomId: entry.roomId,
        account: entry.account,
        gateway: entry.gateway,
        origin: entry.origin,
        openedAt: joined.openedAt,
        snapshot: entry.snapshot,
        connection: entry.connection,
      })
    }
    assert.equal(activeClients.size, 4)
    for (const entry of activeClients.values()) {
      assert.equal(entry.ws.socket.readyState, OPEN, 'INITIAL_SOCKET_NOT_OPEN:' + entry.clientId)
    }
    placementEvidence.initialConnections = initialSockets
    const initialOccupancy = occupancyEvidence('initial', activeClients)
    const initialScorecard = gatewayOccupancyScorecard({
      samples: [initialOccupancy],
      expectedGatewayIds: GATEWAY_IDS,
      requiredCrossGatewayMultiplayerRooms: 2,
      policy: planner.policy,
      deploymentSha: revision,
      runId,
    })
    assert.equal(initialOccupancy.crossGatewayMultiplayerRooms, 2)
    assert.deepEqual(
      initialOccupancy.gateways.map((gateway) => [gateway.gateway, gateway.rooms, gateway.sockets]),
      [['gateway-0', 2, 2], ['gateway-1', 2, 2]],
    )
    assert.equal(initialScorecard.sampled.crossGatewayMultiplayerRooms.status, 'passed')
    assert.equal(initialScorecard.sampled.subscriptionCap.status, 'passed')
    assert.equal(initialScorecard.sustained.status, 'unmeasured')
    assert.equal(initialScorecard.sampled.observed.maxCrossGatewayMultiplayerRooms, 2)
    assert.equal(initialScorecard.sampled.observed.peakRoomSubscriptions, 2)
    occupancyRecord.samples = [initialOccupancy]
    occupancyRecord.scorecards = { initial: initialScorecard }
    occupancyRecord.sustainedNote =
      'Client-observed placement fixture only; sustained gateway occupancy remains unmeasured without gateway telemetry.'
    await collectTelemetry(localController, 'initial', ALL_REPLICA_IDS, telemetrySamples, event)

    async function runPreflight(phase, fileName, gatewayBInstanceId, expectedExitCode) {
      const result = await runStagingPreflight({
        gatewayA: {
          origin: publicOrigins.get('gateway-0'),
          instanceId: gatewayInstances.get('gateway-0'),
        },
        gatewayB: {
          origin: publicOrigins.get('gateway-1'),
          instanceId: gatewayBInstanceId,
        },
        revision,
        roomId: room1.roomId,
        credentials: { username: memberUsername, password: memberPassword },
        caPath: tls.caPath,
        env: systemEnvironment(),
        timeoutMs: 30_000,
      })
      const entry = {
        phase,
        file: fileName,
        exitCode: result.exitCode,
        status: result.status,
        durationMs: result.durationMs,
        stderrBytes: result.stderrBytes,
        report: result.report,
      }
      preflightEntries.push(entry)
      preflightArtifacts.set(fileName, result.rawJson)
      event('preflight_completed', {
        phase, file: fileName, exitCode: result.exitCode, status: result.status, durationMs: result.durationMs,
      })
      assert.equal(result.exitCode, expectedExitCode, 'PREFLIGHT_EXIT_MISMATCH:' + phase)
      return entry
    }

    const bothUp = await runPreflight(
      'both-up', 'preflight-both-up.json', gatewayInstances.get('gateway-1'), 0,
    )
    assert.equal(bothUp.status, 'passed')
    assert.equal(bothUp.report.crossGatewaySubscription.status, 'passed')
    assert.equal(bothUp.report.crossGatewaySubscription.bothSocketsOpen, true)
    for (const gateway of bothUp.report.gateways) assert.equal(gateway.status, 'passed')
    preflightSnapshot = preflightEntries.slice()

    async function openClient(clientId, targetGateway) {
      const definition = definitions.find((entry) => entry.clientId === clientId)
      assert(definition, 'MISSING_CLIENT_DEFINITION:' + clientId)
      const joined = await connectClient(definition, targetGateway)
      const entry = {
        clientId,
        roomId: definition.roomId,
        account: definition.account,
        username: definition.username,
        token: definition.token,
        gateway: targetGateway,
        origin: joined.origin,
        ws: joined.ws,
        snapshot: joined.snapshot,
        connection: joined.connection,
        openedAt: joined.openedAt,
      }
      activeClients.set(clientId, entry)
      return entry
    }

    const oldGatewayAInstanceId = gatewayInstances.get('gateway-0')
    const oldGatewayBInstanceId = gatewayInstances.get('gateway-1')
    const oldGatewayBOrigin = publicOrigins.get('gateway-1')
    const oldGatewayBEdge = edges.get('gateway-1')
    assert(oldGatewayBEdge, 'MISSING_GATEWAY_B_EDGE')
    const oldGatewayBPublicPort = oldGatewayBEdge.port
    const drainedClients = ['member-room-1', 'owner-room-2']
    const survivingClients = ['owner-room-1', 'member-room-2']
    placementEvidence.initialGatewayIdentities = {
      'gateway-0': { origin: publicOrigins.get('gateway-0'), instanceId: oldGatewayAInstanceId },
      'gateway-1': { origin: oldGatewayBOrigin, instanceId: oldGatewayBInstanceId },
    }

    const drainRecord = await targetController.drainGateway({
      replicaId: 'gateway-1',
      actionId: 'unit6-drain-gateway-1',
      reason: 'unit-6-local-placement-drain',
    })
    assert.equal(drainRecord.outcome, 'exited')
    assert.equal(drainRecord.replicaId, 'gateway-1')
    assert.equal(drainRecord.role, 'gateway')
    assert.equal(drainRecord.previousInstanceId, oldGatewayBInstanceId)
    assert.equal(drainRecord.previousRevision, revision)
    const drainedView = await targetController.resolveReplica({ replicaId: 'gateway-1' })
    assert.equal(drainedView.instanceId, oldGatewayBInstanceId)
    assert.equal(drainedView.active, false)
    assert.equal(drainedView.ready, false)
    lifecycleEvidence.drain = {
      record: drainRecord,
      replica: replicaSummary(drainedView),
      observedAt: utcNow(),
    }
    event('gateway_drained', {
      replicaId: 'gateway-1',
      previousInstanceId: oldGatewayBInstanceId,
      outcome: drainRecord.outcome,
      exitCode: drainRecord.exitCode ?? null,
      signal: drainRecord.signal ?? null,
    })

    const drainCloseEvidence = []
    for (const clientId of drainedClients) {
      const entry = activeClients.get(clientId)
      assert(entry && entry.gateway === 'gateway-1', 'DRAIN_CLIENT_PLACEMENT_MISMATCH:' + clientId)
      const closeEvent = await waitForClose(entry.ws, 12_000)
      assert(closeEvent && Number.isInteger(closeEvent.code), 'DRAIN_SOCKET_DID_NOT_CLOSE:' + clientId)
      assert.equal(entry.ws.socket.readyState, CLOSED, 'DRAIN_SOCKET_STILL_OPEN:' + clientId)
      drainCloseEvidence.push({
        clientId,
        roomId: entry.roomId,
        gateway: 'gateway-1',
        origin: entry.origin,
        close: closeEvent,
      })
      event('client_disconnected_by_drain', {
        clientId, gateway: 'gateway-1', closeCode: closeEvent.code, closeAt: closeEvent.at,
      })
    }
    for (const clientId of survivingClients) {
      const entry = activeClients.get(clientId)
      assert.equal(entry.ws.socket.readyState, OPEN, 'UNAFFECTED_SOCKET_CLOSED_BY_DRAIN:' + clientId)
    }
    placementEvidence.drainCloseEvents = drainCloseEvidence

    await oldGatewayBEdge.close()
    edges.delete('gateway-1')
    const gatewayBReachableAfterClose = await tcpReachable(oldGatewayBPublicPort)
    assert.equal(gatewayBReachableAfterClose, false, 'GATEWAY_B_EDGE_STILL_REACHABLE')
    lifecycleEvidence.edgeClosedAfterDrain = {
      replicaId: 'gateway-1',
      origin: oldGatewayBOrigin,
      publicPort: oldGatewayBPublicPort,
      tcpReachable: gatewayBReachableAfterClose,
      closedAt: utcNow(),
    }

    const gatewayBDown = await runPreflight(
      'gateway-b-down', 'preflight-gateway-b-down.json', oldGatewayBInstanceId, 1,
    )
    assert.equal(gatewayBDown.status, 'failed')
    assert.equal(gatewayBDown.report.crossGatewaySubscription.status, 'failed')
    const downA = gatewayBDown.report.gateways.find((gateway) => gateway.gateway === 'A')
    const downB = gatewayBDown.report.gateways.find((gateway) => gateway.gateway === 'B')
    assert(downA && downA.status === 'passed', 'PREFLIGHT_DOWN_A_NOT_PASSED')
    assert(downB && downB.status === 'failed', 'PREFLIGHT_DOWN_B_NOT_FAILED')
    assert.equal(downB.failureStep, 'http_readiness')
    assert.deepEqual(gatewayBDown.report.crossGatewaySubscription.failedGateways, [
      { gateway: 'B', step: 'http_readiness' },
    ])

    planner.markDraining('gateway-1')
    const drainReconnectPlans = []
    for (const clientId of drainedClients) {
      const previous = activeClients.get(clientId)
      const disconnected = planner.disconnectClient({ clientId, fromGateway: 'gateway-1' })
      assert(disconnected && disconnected.gateway === 'gateway-1', 'DRAIN_PLANNER_DISCONNECT_FAILED:' + clientId)
      const plan = planner.planReconnect({
        clientId,
        roomId: previous.roomId,
        fromGateway: 'gateway-1',
        drainingGateways: ['gateway-1'],
        preferredGateways: ['gateway-0', 'gateway-1'],
        allowSameGatewayPeer: true,
      })
      assert.equal(plan.status, 'placed', 'DRAIN_RECONNECT_UNPLACED:' + clientId)
      assert.equal(plan.gateway, 'gateway-0', 'DRAIN_RECONNECT_WRONG_GATEWAY:' + clientId)
      assert.deepEqual(plan.constraintException, {
        code: 'SAME_GATEWAY_PEER_DURING_DRAIN',
        peerGateways: ['gateway-0'],
        drainingGateways: ['gateway-1'],
      })
      drainReconnectPlans.push(plan)
    }
    placementEvidence.reconnectDuringDrainPlans = drainReconnectPlans

    const drainReconnections = []
    for (const clientId of drainedClients) {
      const entry = await openClient(clientId, 'gateway-0')
      assert.equal(entry.connection.replicaId, 'gateway-0')
      assert.equal(entry.connection.instanceId, oldGatewayAInstanceId)
      drainReconnections.push({
        clientId,
        roomId: entry.roomId,
        gateway: entry.gateway,
        origin: entry.origin,
        openedAt: entry.openedAt,
        snapshot: entry.snapshot,
        connection: entry.connection,
      })
    }
    for (const clientId of survivingClients) {
      assert.equal(activeClients.get(clientId).ws.socket.readyState, OPEN,
        'SURVIVING_SOCKET_NOT_OPEN_AFTER_RECONNECT:' + clientId)
    }
    placementEvidence.reconnectDuringDrainConnections = drainReconnections
    event('clients_reconnected_during_drain', {
      clients: drainedClients.slice(), gateway: 'gateway-0', instanceId: oldGatewayAInstanceId,
    })

    const replaceRecord = await targetController.replaceGateway({
      replicaId: 'gateway-1',
      previousInstanceId: oldGatewayBInstanceId,
      actionId: 'unit6-replace-gateway-1',
    })
    assert.equal(replaceRecord.outcome, 'replaced')
    assert.equal(replaceRecord.operation, 'replaceGateway')
    assert.equal(replaceRecord.role, 'gateway')
    assert.equal(replaceRecord.replicaId, 'gateway-1')
    assert.equal(replaceRecord.previousInstanceId, oldGatewayBInstanceId)
    assert.notEqual(replaceRecord.nextInstanceId, oldGatewayBInstanceId)
    assert.equal(replaceRecord.previousRevision, revision)
    assert.equal(replaceRecord.nextRevision, revision)
    assert(isUtcIso(replaceRecord.readyAt), 'REPLACEMENT_RECORD_READY_AT_MISSING')
    const replacedView = await targetController.resolveReplica({ replicaId: 'gateway-1' })
    const newGatewayBInstanceId = replacedView.instanceId
    assert.equal(newGatewayBInstanceId, replaceRecord.nextInstanceId)
    assert.notEqual(newGatewayBInstanceId, oldGatewayBInstanceId)
    assert.equal(replacedView.replicaId, 'gateway-1')
    assert.equal(replacedView.role, 'gateway')
    assert.equal(replacedView.revision, revision)
    assert.equal(replacedView.origin, oldGatewayBOrigin)
    assert.equal(replacedView.ready, true)
    assert.equal(replacedView.active, true)
    assert(isUtcIso(replacedView.readyAt), 'REPLACED_VIEW_READY_AT_MISSING')
    lifecycleEvidence.replace = {
      record: replaceRecord,
      replica: replicaSummary(replacedView),
      previousInstanceId: oldGatewayBInstanceId,
      newInstanceId: newGatewayBInstanceId,
      origin: oldGatewayBOrigin,
      observedAt: utcNow(),
    }
    event('gateway_replaced', {
      replicaId: 'gateway-1',
      previousInstanceId: oldGatewayBInstanceId,
      newInstanceId: newGatewayBInstanceId,
      readyAt: replaceRecord.readyAt,
    })

    const newGatewayBRecord = localController.getLocalProcess('gateway-1')
    assert(newGatewayBRecord && newGatewayBRecord.active && newGatewayBRecord.ready,
      'NEW_GATEWAY_B_PROCESS_NOT_READY')
    assert.equal(newGatewayBRecord.instanceId, newGatewayBInstanceId)
    const newGatewayBEdge = await listenTlsEdge({
      tls,
      backendPort: newGatewayBRecord.port,
      port: oldGatewayBPublicPort,
    })
    assert.equal(newGatewayBEdge.port, oldGatewayBPublicPort, 'GATEWAY_B_EDGE_PORT_CHANGED')
    assert.equal(newGatewayBEdge.origin, oldGatewayBOrigin, 'GATEWAY_B_ORIGIN_CHANGED')
    edges.set('gateway-1', newGatewayBEdge)
    lifecycleEvidence.replacementEdge = {
      replicaId: 'gateway-1',
      origin: newGatewayBEdge.origin,
      publicPort: newGatewayBEdge.port,
      backendPort: newGatewayBEdge.backendPort,
      reusedPublicPort: newGatewayBEdge.port === oldGatewayBPublicPort,
      newInstanceId: newGatewayBInstanceId,
      readyAt: utcNow(),
    }
    event('gateway_edge_restored', {
      replicaId: 'gateway-1',
      origin: newGatewayBEdge.origin,
      publicPort: newGatewayBEdge.port,
      newInstanceId: newGatewayBInstanceId,
    })

    const refreshedReplicas = await targetController.initialize()
    gatewayReplicas = refreshedReplicas.filter((view) => view.role === 'gateway')
    assert.equal(gatewayReplicas.length, 2)
    gatewayInstances = new Map(gatewayReplicas.map((view) => [view.replicaId, view.instanceId]))
    assert.equal(gatewayInstances.get('gateway-0'), oldGatewayAInstanceId)
    assert.equal(gatewayInstances.get('gateway-1'), newGatewayBInstanceId)
    resolver = createGatewayResolver(gatewayReplicas, { deploymentSha: revision })
    const replacedResolution = resolver.resolveReplica('gateway-1')
    assert.equal(replacedResolution.status, 'resolved')
    assert.equal(replacedResolution.instanceId, newGatewayBInstanceId)
    assert.equal(replacedResolution.origin, oldGatewayBOrigin)
    lifecycleEvidence.postReplaceInventory = {
      replicas: gatewayReplicas.map(replicaSummary),
      resolver: {
        gateway0: resolver.resolveReplica('gateway-0'),
        gateway1: replacedResolution,
      },
    }

    planner.markReady('gateway-1')
    const tempCloseEvidence = []
    const replaceReconnectPlans = []
    for (const clientId of drainedClients) {
      const entry = activeClients.get(clientId)
      assert(entry && entry.gateway === 'gateway-0', 'TEMP_CLIENT_NOT_ON_GATEWAY_A:' + clientId)
      const closeEvent = await closeSocket(entry.ws, {
        code: 1000, reason: 'unit-6-reconnect-after-replace', timeoutMs: 4000,
      })
      assert(closeEvent && closeEvent.code === 1000, 'TEMP_CLIENT_CLOSE_FAILED:' + clientId)
      tempCloseEvidence.push({
        clientId, roomId: entry.roomId, gateway: 'gateway-0', origin: entry.origin, close: closeEvent,
      })
      const disconnected = planner.disconnectClient({ clientId, fromGateway: 'gateway-0' })
      assert(disconnected && disconnected.gateway === 'gateway-0',
        'REPLACE_PLANNER_DISCONNECT_FAILED:' + clientId)
      const plan = planner.planReconnect({
        clientId,
        roomId: entry.roomId,
        fromGateway: 'gateway-0',
        drainingGateways: [],
        preferredGateways: ['gateway-1', 'gateway-0'],
        allowSameGatewayPeer: false,
      })
      assert.equal(plan.status, 'placed', 'REPLACE_RECONNECT_UNPLACED:' + clientId)
      assert.equal(plan.gateway, 'gateway-1', 'REPLACE_RECONNECT_WRONG_GATEWAY:' + clientId)
      assert.equal(plan.constraintException, null)
      replaceReconnectPlans.push(plan)
    }
    placementEvidence.tempCloseEvents = tempCloseEvidence
    placementEvidence.reconnectAfterReplacePlans = replaceReconnectPlans

    const replaceReconnections = []
    for (const clientId of drainedClients) {
      const entry = await openClient(clientId, 'gateway-1')
      assert.equal(entry.connection.replicaId, 'gateway-1')
      assert.equal(entry.connection.instanceId, newGatewayBInstanceId)
      assert.equal(entry.connection.origin, oldGatewayBOrigin)
      replaceReconnections.push({
        clientId,
        roomId: entry.roomId,
        gateway: entry.gateway,
        origin: entry.origin,
        openedAt: entry.openedAt,
        snapshot: entry.snapshot,
        connection: entry.connection,
      })
    }
    placementEvidence.reconnectAfterReplaceConnections = replaceReconnections
    event('clients_reconnected_after_replace', {
      clients: drainedClients.slice(), gateway: 'gateway-1', instanceId: newGatewayBInstanceId,
    })

    assert.equal(activeClients.size, 4)
    for (const [clientId, entry] of activeClients) {
      assert.equal(entry.ws.socket.readyState, OPEN, 'FINAL_SOCKET_NOT_OPEN:' + clientId)
    }
    assert.deepEqual(
      [...activeClients.values()].map((entry) => [entry.clientId, entry.gateway]).sort(),
      [
        ['member-room-1', 'gateway-1'],
        ['member-room-2', 'gateway-0'],
        ['owner-room-1', 'gateway-0'],
        ['owner-room-2', 'gateway-1'],
      ],
    )
    placementEvidence.finalConnections = [...activeClients.values()].map((entry) => ({
      clientId: entry.clientId,
      roomId: entry.roomId,
      gateway: entry.gateway,
      origin: entry.origin,
      openedAt: entry.openedAt,
      snapshot: entry.snapshot,
      connection: entry.connection,
    }))

    const finalOccupancy = occupancyEvidence('final', activeClients)
    assert.equal(finalOccupancy.crossGatewayMultiplayerRooms, 2)
    assert.deepEqual(
      finalOccupancy.gateways.map((gateway) => [gateway.gateway, gateway.rooms, gateway.sockets]),
      [['gateway-0', 2, 2], ['gateway-1', 2, 2]],
    )
    const finalScorecard = gatewayOccupancyScorecard({
      samples: [finalOccupancy],
      expectedGatewayIds: GATEWAY_IDS,
      requiredCrossGatewayMultiplayerRooms: 2,
      policy: planner.policy,
      deploymentSha: revision,
      runId,
    })
    assert.equal(finalScorecard.sampled.crossGatewayMultiplayerRooms.status, 'passed')
    assert.equal(finalScorecard.sampled.subscriptionCap.status, 'passed')
    assert.equal(finalScorecard.sustained.status, 'unmeasured')
    assert.equal(finalScorecard.sampled.observed.maxCrossGatewayMultiplayerRooms, 2)
    assert.equal(finalScorecard.sampled.observed.peakRoomSubscriptions, 2)
    occupancyRecord.samples = [initialOccupancy, finalOccupancy]
    occupancyRecord.scorecards.final = finalScorecard
    occupancyRecord.plannerSnapshot = planner.snapshot()

    const afterReplace = await runPreflight(
      'after-replace', 'preflight-after-replace.json', newGatewayBInstanceId, 0,
    )
    assert.equal(afterReplace.status, 'passed')
    assert.equal(afterReplace.report.crossGatewaySubscription.status, 'passed')
    assert.equal(afterReplace.report.crossGatewaySubscription.bothSocketsOpen, true)
    for (const gateway of afterReplace.report.gateways) assert.equal(gateway.status, 'passed')
    assert.deepEqual(afterReplace.report.gateways.map((gateway) => gateway.instance), [
      oldGatewayAInstanceId, newGatewayBInstanceId,
    ])

    const finalViews = await targetController.initialize()
    assert.equal(finalViews.length, 3)
    const finalGatewayBView = finalViews.find((view) => view.replicaId === 'gateway-1')
    assert(finalGatewayBView && finalGatewayBView.instanceId === newGatewayBInstanceId)
    assert.equal(finalGatewayBView.active, true)
    assert.equal(finalGatewayBView.ready, true)
    report.finalReplicas = finalViews.map(replicaSummary)
    lifecycleEvidence.targetRecords = targetController.listRecords()
    lifecycleEvidence.localRecords = localController.listRecords()
    lifecycleEvidence.operations = lifecycleEvidence.targetRecords.map((record) => ({
      actionId: record.actionId,
      operation: record.operation,
      replicaId: record.replicaId,
      previousInstanceId: record.previousInstanceId,
      nextInstanceId: record.nextInstanceId ?? null,
      outcome: record.outcome,
      readyAt: record.readyAt ?? null,
      exitedAt: record.exitedAt ?? null,
    }))

    await collectTelemetry(localController, 'final', ALL_REPLICA_IDS, telemetrySamples, event)
    event('fixture_verified')
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    report.error = errorSummary(error, vault)
    event('fixture_failed', { code: report.error })
  } finally {
    const cleanupErrors = []
    const clientsAtCleanup = activeClients.size
    const clientCloseEvidence = []
    for (const [clientId, entry] of [...activeClients]) {
      let closeEvent = null
      try {
        closeEvent = await closeSocket(entry.ws, {
          code: 1000, reason: 'fixture-cleanup', timeoutMs: 3000,
        })
      } catch (error) {
        cleanupErrors.push('CLIENT_CLOSE_FAILED:' + clientId + ':' + errorSummary(error, vault))
      }
      const closed = entry.ws.socket.readyState === CLOSED
      if (!closed) cleanupErrors.push('CLIENT_STILL_OPEN:' + clientId)
      clientCloseEvidence.push({
        clientId,
        gateway: entry.gateway,
        origin: entry.origin,
        closed,
        closeCode: closeEvent?.code ?? null,
        closeReason: closeEvent?.reason ?? null,
        closeAt: closeEvent?.at ?? null,
      })
      event('client_closed', {
        clientId, gateway: entry.gateway, closed, closeCode: closeEvent?.code ?? null,
      })
    }
    activeClients.clear()

    const edgeCloseEvidence = []
    if (lifecycleEvidence.edgeClosedAfterDrain) {
      const drainedEdge = lifecycleEvidence.edgeClosedAfterDrain
      edgeCloseEvidence.push({
        replicaId: drainedEdge.replicaId,
        origin: drainedEdge.origin,
        publicPort: drainedEdge.publicPort,
        closed: drainedEdge.tcpReachable === false,
        phase: 'after-drain',
      })
    }
    for (const [replicaId, edge] of [...edges]) {
      try {
        await edge.close()
        edges.delete(replicaId)
        edgeCloseEvidence.push({
          replicaId, origin: edge.origin, publicPort: edge.port, closed: true, phase: 'final-cleanup',
        })
        event('gateway_edge_closed', { replicaId, publicPort: edge.port })
      } catch (error) {
        cleanupErrors.push('EDGE_CLOSE_FAILED:' + replicaId + ':' + errorSummary(error, vault))
        edgeCloseEvidence.push({
          replicaId, origin: edge.origin, publicPort: edge.port, closed: false, phase: 'final-cleanup',
        })
      }
    }

    let targetControllerClosed = !targetController
    let controllerServerClosed = !controllerServer
    let localControllerClosed = !localController
    if (targetController) {
      try {
        lifecycleEvidence.targetRecords = targetController.listRecords()
      } catch (error) {
        cleanupErrors.push('TARGET_RECORDS_FAILED:' + errorSummary(error, vault))
      }
      try {
        await targetController.close()
        targetControllerClosed = true
      } catch (error) {
        cleanupErrors.push('TARGET_CLOSE_FAILED:' + errorSummary(error, vault))
      }
    }
    if (controllerServer) {
      try {
        await controllerServer.close()
        controllerServerClosed = true
        event('controller_server_closed')
      } catch (error) {
        cleanupErrors.push('CONTROLLER_CLOSE_FAILED:' + errorSummary(error, vault))
      }
    }
    if (localController) {
      try {
        lifecycleEvidence.localRecords = localController.listRecords()
      } catch (error) {
        cleanupErrors.push('LOCAL_RECORDS_FAILED:' + errorSummary(error, vault))
      }
      try {
        await localController.close()
        localControllerClosed = true
        event('local_controller_closed')
      } catch (error) {
        cleanupErrors.push('LOCAL_CLOSE_FAILED:' + errorSummary(error, vault))
      }
    }

    const processEvidence = []
    for (const record of [...state.processes]) {
      let waitTimedOut = false
      if (record.active) {
        await Promise.race([
          record.exitPromise,
          delay(5000, null, { ref: false }).then(() => { waitTimedOut = true }),
        ])
      }
      const active = record.active === true
      if (active) {
        cleanupErrors.push('PROCESS_STILL_ACTIVE:' + record.replicaId + ':' +
          String(record.instanceId ?? 'pending'))
      }
      processEvidence.push({
        replicaId: record.replicaId,
        instanceId: record.instanceId ?? null,
        role: record.lifecycleRole,
        pid: Number.isSafeInteger(record.child?.pid) ? record.child.pid : null,
        active,
        ready: record.ready === true,
        exitCode: Number.isInteger(record.exitCode) ? record.exitCode : null,
        signal: typeof record.exitSignal === 'string' ? record.exitSignal : null,
        exitedAt: record.exitedAt ?? null,
        waitTimedOut,
      })
    }

    let databaseCleanup = null
    try {
      databaseCleanup = await cleanupDatabaseFixture(dbState)
      if (!databaseCleanup.absent || !databaseCleanup.clientClosed) {
        cleanupErrors.push('DATABASE_CLEANUP_INCOMPLETE')
      }
    } catch (error) {
      databaseCleanup = { absent: false, clientClosed: false, error: errorSummary(error, vault) }
      cleanupErrors.push('DATABASE_CLEANUP_FAILED:' + errorSummary(error, vault))
    }

    let scratchCleanup
    try {
      const resolvedScratch = await realpath(scratch)
      const lexicalScratch = path.resolve(scratch)
      const safe = resolvedScratch === lexicalScratch &&
        path.dirname(resolvedScratch) === tempRoot &&
        path.basename(resolvedScratch).startsWith('aikp-target-placement-')
      assert(safe, 'SCRATCH_PATH_GUARD_FAILED')
      await rm(resolvedScratch, { recursive: true, force: true, maxRetries: 3 })
      const removed = !existsSync(resolvedScratch)
      scratchCleanup = { path: resolvedScratch, removed, guard: 'temp-root-and-prefix' }
      if (!removed) cleanupErrors.push('SCRATCH_REMAINS')
    } catch (error) {
      scratchCleanup = { path: scratch, removed: false, error: errorSummary(error, vault) }
      cleanupErrors.push('SCRATCH_CLEANUP_FAILED:' + errorSummary(error, vault))
    }

    report.finishedAt = utcNow()
    report.preflight = {
      expectedExitCodes: [0, 1, 0],
      entries: preflightEntries,
      baselineEntry: preflightSnapshot[0] ?? null,
    }
    report.telemetry = {
      schemaVersion: 1,
      capacityAcceptance: 'unmeasured',
      sampleCount: telemetrySamples.length,
      phases: [...new Set(telemetrySamples.map((sample) => sample.phase))],
      replicaIds: ALL_REPLICA_IDS.slice(),
      file: 'telemetry.json',
    }
    report.events = vault.redactDeep(state.events)
    report.diagnostics = {
      stderrTails: [...state.stderrTails.entries()].map(([key, text]) => ({
        key,
        tail: vault.redact(text).slice(-1200),
      })),
    }
    const cleanupPassed = cleanupErrors.length === 0
    report.cleanup = {
      status: cleanupPassed ? 'passed' : 'failed',
      completedAt: report.finishedAt,
      clientsAtCleanup,
      websocketClientsClosed: clientCloseEvidence,
      tlsEdgesClosed: edgeCloseEvidence,
      controllerServerClosed,
      targetControllerClosed,
      localControllerClosed,
      processes: processEvidence,
      activeProcessCount: processEvidence.filter((entry) => entry.active).length,
      database: databaseCleanup,
      scratch: scratchCleanup,
      errors: cleanupErrors,
    }
    if (!cleanupPassed) {
      report.status = 'failed'
      if (!report.error) report.error = 'CLEANUP_INCOMPLETE:' + cleanupErrors[0]
      event('fixture_cleanup_failed', { count: cleanupErrors.length, first: cleanupErrors[0] })
      report.events = vault.redactDeep(state.events)
    }

    const telemetryArtifact = {
      schemaVersion: 1,
      runId,
      deploymentSha: revision,
      capacityAcceptance: 'unmeasured',
      scope: 'local-target-placement-fixture',
      collectedAt: report.finishedAt,
      samples: telemetrySamples,
    }
    const telemetryText = artifactText(telemetryArtifact)
    const preflightFiles = [...preflightArtifacts.entries()]
    const scanRules = ['exact_secret', 'bearer', 'database_url', 'private_key', 'token_query']
    const checkedArtifacts = ['verification.json', 'telemetry.json',
      ...preflightFiles.map(([name]) => name)]
    report.secretScan = {
      status: 'clean',
      rules: scanRules,
      checkedArtifacts,
      matchCount: 0,
    }
    const provisionalVerificationText = artifactText(report)
    const scanSources = [
      ['verification.json', provisionalVerificationText],
      ['telemetry.json', telemetryText],
      ...preflightFiles,
    ]
    const scanMatches = []
    for (const [name, text] of scanSources) {
      for (const rule of vault.scan(text)) scanMatches.push({ artifact: name, rule })
    }
    if (scanMatches.length === 0) {
      for (const [name, text] of preflightFiles) await writeFile(path.join(output, name), text, 'utf8')
      await writeFile(path.join(output, 'telemetry.json'), telemetryText, 'utf8')
      await writeFile(path.join(output, 'verification.json'), provisionalVerificationText, 'utf8')
    } else {
      report.secretScan = {
        status: 'failed',
        rules: scanRules,
        checkedArtifacts,
        matchCount: scanMatches.length,
        matches: scanMatches,
      }
      report.status = 'failed'
      report.error = report.error ?? 'SECRET_SCAN_FAILED'
      event('secret_scan_failed', {
        matchCount: scanMatches.length,
        artifacts: [...new Set(scanMatches.map((match) => match.artifact))],
      })
      report.events = vault.redactDeep(state.events)
      await writeFile(path.join(output, 'verification.json'), vault.redact(artifactText(report)), 'utf8')
    }
  }
  return report
}

try {
  const { output } = parseCli(process.argv.slice(2))
  const report = await runFixture({ output })
  console.log(JSON.stringify({
    status: report.status,
    report: path.join(output, 'verification.json'),
    error: report.error,
  }))
  process.exitCode = report.status === 'passed' ? 0 : 1
} catch (error) {
  const usage = error instanceof UsageError
  console.error(JSON.stringify({
    status: usage ? 'invalid_input' : 'failed',
    error: usage ? error.code : errorSummary(error, new SecretVault()),
  }))
  process.exitCode = usage ? 2 : 1
}
