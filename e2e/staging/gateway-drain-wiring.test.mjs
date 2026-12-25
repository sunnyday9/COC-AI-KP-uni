import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { collectDiagnosticsReport } from './diagnostics.mjs'
import {
  FAULT_TRANSPORT_BOUNDARY,
  KEEPER_ENV,
  KEEPER_ROLES,
  createFaultRelayServer,
} from './fault-transport.mjs'
import { requestChildCausalAck } from './target-causal-ack.mjs'
import { TARGET_LIFECYCLE_VERSION, createTargetLifecycleController } from './target-lifecycle.mjs'
import {
  DEFAULT_DRAIN_CLOSE_WAIT_MS,
  closeSocketForReconnect,
  createTimeline,
  normalizeObservedWsClose,
  parseRoomDrainFrame,
  recordGatewayDrainNotice,
} from './timeline.mjs'
import { referenceScorecard } from './workload.mjs'

const require = createRequire(import.meta.url)
const WebSocket = require('ws')
const wsModuleUrl = pathToFileURL(require.resolve('ws')).href
const tsxLoader = import.meta.resolve('tsx')
const keeperFixtureUrl = new URL('./keeper.mjs', import.meta.url).href
const gatewayDrainUrl = new URL('../../server/src/ws/gatewayDrain.ts', import.meta.url).href
const sendFrameUrl = new URL('../../server/src/ws/sendFrame.ts', import.meta.url).href
const stagingLoadPath = new URL('../staging-load.mjs', import.meta.url)

const RUN_ID = 'run-gw-drain-wiring-1'
const SHA = 'd'.repeat(40)
const OTHER_SHA = 'e'.repeat(40)
const REPLICA_ID = 'gateway-0'
const INSTANCE_ID = 'gateway-0:inst-1'
const CONTROLLER_EPOCH = 'ctrl-epoch-1'
const CONTROLLER_TOKEN = 'sentinel-gw-drain-token-7a2f1c'
const RELAY_GATEWAY_TOKEN = 'gateway-relay-token-0123456789abcdef'
const MOCK_ENV = Object.freeze({ MOCK_AI: '1', AIKP_SYNTHETIC_CHILD: '1' })

const STRIPPED_ENV_KEYS = [
  'AIKP_FAULT_TRANSPORT',
  'AIKP_FAULT_RELAY_HOST',
  'AIKP_FAULT_RELAY_PORT',
  'AIKP_FAULT_RELAY_TOKEN',
  'AIKP_FAULT_RELAY_CA_FILE',
  'AIKP_RUN_ID',
  'AIKP_ROLE',
  'AIKP_REPLICA_ID',
  'AIKP_INSTANCE_ID',
  'AIKP_REVISION',
  'AIKP_TARGET_CAUSAL_ACK',
  'ROOM_RUNTIME',
]

const gatewayChildScript = String.raw`
  import http from 'node:http'
  const wsMod = await import(${JSON.stringify(wsModuleUrl)})
  const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default.WebSocketServer
  const {
    createGatewayDrainController,
    closeSocketsGracefully,
    registerGatewayDrainHandler,
  } = await import(${JSON.stringify(gatewayDrainUrl)})
  const { markTransportReset } = await import(${JSON.stringify(sendFrameUrl)})

  const server = http.createServer((_req, res) => {
    res.writeHead(200)
    res.end('ok')
  })
  const wss = new WebSocketServer({ server, path: '/ws' })
  const lifetime = new AbortController()
  const controller = createGatewayDrainController({
    markDraining: () => {},
    abortLifetime: () => lifetime.abort(),
    closeSockets: async (notice) => {
      const activeSockets = [...wss.clients]
      for (const socket of activeSockets) markTransportReset(socket)
      await closeSocketsGracefully(activeSockets, notice)
    },
    closeServer: () => Promise.all([
      new Promise((resolve) => wss.close(() => resolve())),
      new Promise((resolve) => server.close(() => resolve())),
    ]).then(() => {}),
    cleanupPresence: async () => {},
    exit: (code) => process.exit(code),
  })
  const drain = () => { void controller.drain() }
  const unregisterDrain = registerGatewayDrainHandler((notice) => controller.drain(notice))
  process.once('SIGTERM', drain)
  process.once('SIGINT', drain)
  process.on('SIGTERM', () => {
    try { process.send?.({ type: 'test_sigterm' }) } catch {}
  })
  process.on('message', (message) => {
    if (message?.type === 'test_ping') {
      try { process.send?.({ type: 'test_pong', id: message.id }) } catch {}
    }
  })
  server.once('close', () => {
    lifetime.abort()
    unregisterDrain()
    process.off('SIGTERM', drain)
    process.off('SIGINT', drain)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  process.send?.({ type: 'test_ready', port: address.port })
`

let tempRoot
let tls

function findOpenSsl() {
  const candidates = [
    process.env.AIKP_OPENSSL,
    process.platform === 'win32' ? 'C:/Program Files/Git/usr/bin/openssl.exe' : null,
    'openssl',
  ].filter(Boolean)
  for (const candidate of candidates) {
    if (candidate === 'openssl' || existsSync(candidate)) return candidate
  }
  return null
}

function runOpenSsl(openssl, args) {
  try {
    return execFileSync(openssl, args, {
      cwd: tempRoot,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
  } catch (error) {
    const detail = typeof error.stderr === 'string' && error.stderr ? error.stderr.trim() : error.message
    throw new Error('openssl failed: ' + detail)
  }
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aikp-gw-drain-wiring-tls-'))
  const openssl = findOpenSsl()
  if (!openssl) return
  try {
    runOpenSsl(openssl, ['version'])
  } catch {
    return
  }
  runOpenSsl(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-subj', '/CN=AIKP Gateway Drain Test CA', '-keyout', 'ca.key', '-out', 'ca.pem',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ])
  runOpenSsl(openssl, [
    'req', '-newkey', 'rsa:2048', '-nodes', '-sha256',
    '-subj', '/CN=127.0.0.1', '-keyout', 'server.key', '-out', 'server.csr',
  ])
  await writeFile(path.join(tempRoot, 'server.ext'), [
    'basicConstraints=critical,CA:FALSE',
    'keyUsage=critical,digitalSignature,keyEncipherment',
    'extendedKeyUsage=serverAuth',
    'subjectAltName=IP:127.0.0.1',
    '',
  ].join('\n'))
  runOpenSsl(openssl, [
    'x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-days', '2', '-sha256', '-extfile', 'server.ext', '-out', 'server.pem',
  ])
  tls = {
    caPem: await readFile(path.join(tempRoot, 'ca.pem'), 'utf8'),
    serverCert: await readFile(path.join(tempRoot, 'server.pem')),
    serverKey: await readFile(path.join(tempRoot, 'server.key')),
  }
})

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
})

function makeClock() {
  const originWall = Date.now()
  const originPerf = performance.now()
  return {
    now: () => performance.now(),
    isoNow: () => new Date(originWall + (performance.now() - originPerf)).toISOString(),
  }
}

function makeChildEnv(extra = {}) {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (STRIPPED_ENV_KEYS.includes(key) || key.startsWith('AIKP_')) continue
    if (/^(path|systemroot|windir|temp|tmp|tmpdir|userprofile|appdata|localappdata|homedrive|homepath|home|comspec)$/i.test(key)) {
      env[key] = value
    }
  }
  return {
    ...env,
    MOCK_AI: '1',
    AIKP_SYNTHETIC_CHILD: '1',
    AIKP_FIXTURE_SEED: '126',
    ROOM_RUNTIME: 'gateway',
    ...extra,
  }
}

function makeValidNotice(overrides = {}) {
  return {
    runId: RUN_ID,
    deploymentSha: SHA,
    actionId: 'drain-gw-0-1',
    replicaId: REPLICA_ID,
    instanceId: INSTANCE_ID,
    controllerEpoch: CONTROLLER_EPOCH,
    ...overrides,
  }
}

function makeRoomDrainFrame(overrides = {}) {
  return {
    type: 'room:drain',
    ...makeValidNotice(),
    ...overrides,
  }
}

function sendJson(res, body, status = 200) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

async function spawnGatewayChild(t, extraEnv = {}, { serialization = 'json' } = {}) {
  const child = spawn(process.execPath, [
    '--import', tsxLoader,
    '--import', keeperFixtureUrl,
    '--input-type=module',
    '--eval', gatewayChildScript,
  ], {
    env: makeChildEnv(extraEnv),
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
    serialization,
    windowsHide: true,
  })
  let stderr = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderr += chunk })
  const all = []
  const pending = []
  const waiters = []
  const closed = new Promise((resolve) => child.once('close', (code, signal) => resolve({ code, signal })))
  child.on('message', (message) => {
    all.push(message)
    const index = waiters.findIndex((waiter) => waiter.predicate(message))
    if (index >= 0) {
      const [waiter] = waiters.splice(index, 1)
      clearTimeout(waiter.timer)
      waiter.resolve(message)
    } else {
      pending.push(message)
    }
  })
  function next(predicate, timeoutMs = 8000) {
    const index = pending.findIndex(predicate)
    if (index >= 0) return Promise.resolve(pending.splice(index, 1)[0])
    return new Promise((resolve, reject) => {
      const waiter = { predicate, resolve }
      waiter.timer = setTimeout(() => {
        const slot = waiters.indexOf(waiter)
        if (slot >= 0) waiters.splice(slot, 1)
        reject(new Error(`Timed out waiting for child message. stderr=${stderr}`))
      }, timeoutMs)
      waiters.push(waiter)
    })
  }
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
    await closed
  })
  const ready = await next((message) => message?.type === 'test_ready')
  let pingSeq = 0
  async function sync() {
    const id = ++pingSeq
    child.send({ type: 'test_ping', id })
    await next((message) => message?.type === 'test_pong' && message.id === id, 4000)
  }
  return { child, port: ready.port, all, next, closed, sync, getStderr: () => stderr }
}

async function openTrackedWsClient(t, { port, timeline, connection, phase = 'paced', actionId }) {
  const socket = new WebSocket(`ws://127.0.0.1:${port}/ws`, { handshakeTimeout: 5000 })
  const frames = []
  let closeInfo = null
  const opened = new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  const closed = new Promise((resolve) => {
    socket.on('close', (code, reason) => {
      closeInfo = { code, reason, reasonText: reason.toString('utf8') }
      if (!connection.closedRecorded) {
        connection.closedRecorded = true
        const observed = normalizeObservedWsClose(code, reason)
        timeline.append({
          phase,
          event: 'client_closed',
          initiator: 'harness',
          intent: 'gateway_drain',
          connectionId: connection.id,
          clientId: connection.clientId,
          ...(connection.roomId !== undefined ? { roomId: connection.roomId } : {}),
          replicaId: connection.replicaId,
          instanceId: connection.instanceId,
          revision: connection.revision,
          ...(actionId !== undefined ? { actionId } : {}),
          ...observed,
        })
      }
      resolve(closeInfo)
    })
  })
  socket.on('message', (raw) => {
    const frame = JSON.parse(String(raw))
    frames.push(frame)
    if (frame?.type === 'room:drain') {
      const notice = recordGatewayDrainNotice(timeline, { phase, frame, connection })
      if (notice) socket.drainNotice = socket.drainNotice === undefined ? notice : null
    }
  })
  t.after(() => {
    if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) {
      socket.terminate()
    }
  })
  await opened
  return { socket, frames, closed, getCloseInfo: () => closeInfo }
}

async function startMockV2Controller(t, { child, closed, port, skewMs, mode = 'notice', useCausalAck = true, startedAt }) {
  let seq = 0
  let drained = false
  let lastExitedAt = null
  const origin = `https://127.0.0.1:${port}`
  const server = https.createServer({
    cert: tls.serverCert,
    key: tls.serverKey,
    minVersion: 'TLSv1.2',
  }, (req, res) => {
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      void (async () => {
        if (req.headers.authorization !== `Bearer ${CONTROLLER_TOKEN}`) {
          sendJson(res, { error: 'unauthorized' }, 401)
          return
        }
        if (req.method === 'GET' && req.url === '/control/v1/replicas') {
          sendJson(res, {
            schemaVersion: TARGET_LIFECYCLE_VERSION,
            runId: RUN_ID,
            deploymentSha: SHA,
            generatedAt: new Date().toISOString(),
            replicas: [{
              replicaId: REPLICA_ID,
              instanceId: INSTANCE_ID,
              role: 'gateway',
              revision: SHA,
              origin,
              ready: !drained,
              active: !drained,
              startedAt,
              readyAt: startedAt,
              ...(drained && lastExitedAt ? { exitedAt: lastExitedAt } : {}),
            }],
          })
          return
        }
        if (req.method === 'POST' && req.url === '/control/v1/actions') {
          const request = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          const acceptedSeq = ++seq
          const challengeId = 'chal-' + randomUUID()
          let acknowledgement
          if (useCausalAck) {
            const ack = await requestChildCausalAck({
              child,
              runId: request.runId,
              actionId: request.actionId,
              replicaId: request.replicaId,
              instanceId: request.instanceId,
              challengeId,
              controllerEpoch: CONTROLLER_EPOCH,
              timeoutMs: 5000,
            })
            acknowledgement = {
              seq: ++seq,
              challengeId: ack.challengeId,
              controllerEpoch: ack.controllerEpoch,
              runId: ack.runId,
              actionId: ack.actionId,
              replicaId: ack.replicaId,
              instanceId: ack.instanceId,
            }
          } else {
            acknowledgement = {
              seq: ++seq,
              challengeId,
              controllerEpoch: CONTROLLER_EPOCH,
              runId: request.runId,
              actionId: request.actionId,
              replicaId: request.replicaId,
              instanceId: request.instanceId,
            }
          }
          if (mode === 'plain') {
            child.send('drain')
          } else {
            child.send({
              type: 'drain',
              notice: {
                runId: request.runId,
                deploymentSha: request.deploymentSha,
                actionId: request.actionId,
                replicaId: request.replicaId,
                instanceId: request.instanceId,
                controllerEpoch: CONTROLLER_EPOCH,
              },
            })
          }
          const exit = await closed
          const exitObservedSeq = ++seq
          const exitedAt = new Date(Date.now() + skewMs).toISOString()
          drained = true
          lastExitedAt = exitedAt
          sendJson(res, {
            schemaVersion: 2,
            runId: request.runId,
            deploymentSha: request.deploymentSha,
            actionId: request.actionId,
            operation: request.operation,
            replica: {
              replicaId: request.replicaId,
              instanceId: request.instanceId,
              role: request.role,
              revision: request.deploymentSha,
              origin,
              ready: false,
              active: false,
              startedAt,
              readyAt: startedAt,
              exitedAt,
              ...(exit.code !== null ? { exitCode: exit.code } : {}),
            },
            exit: {
              exited: true,
              exitedAt,
              ...(exit.code !== null ? { exitCode: exit.code } : {}),
            },
            causalProof: {
              schemaVersion: 1,
              kind: 'child-ipc-ack',
              controllerEpoch: CONTROLLER_EPOCH,
              request,
              challengeId,
              acceptedSeq,
              acknowledgement,
              exitObservedSeq,
              exitedAt,
            },
          })
          return
        }
        sendJson(res, { error: 'not_found' }, 404)
      })().catch((error) => {
        sendJson(res, { error: error.message }, 500)
      })
    })
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => server.close(() => resolve())))
  const endpoint = `https://127.0.0.1:${server.address().port}/control`
  return { endpoint, getLastExitedAt: () => lastExitedAt }
}

function makeController({ endpoint, clock, timeline, startedAt }) {
  const runContext = { runId: RUN_ID, deploymentSha: SHA, startedAt }
  return createTargetLifecycleController({
    manifest: { runId: RUN_ID, deploymentSha: SHA, controller: { endpoint } },
    secrets: { controller: { token: CONTROLLER_TOKEN, caPem: tls.caPem } },
    runContext,
    clock,
    onOperationEvent({ phase, operation, actionId, role, replicaId, instanceId, revision }) {
      if (operation !== 'drainGateway') return
      timeline.append({
        phase: 'paced',
        event: `gateway_drain_${phase}`,
        initiator: 'harness',
        intent: 'gateway_drain',
        actionId,
        replicaId,
        instanceId,
        revision,
        role,
      })
    },
  })
}

async function runSingleGatewayDrainCase(t, { skewMs, mode = 'notice', relay = false }) {
  let relayServer = null
  const gatewayIdentity = {
    role: KEEPER_ROLES.gateway,
    replicaId: REPLICA_ID,
    instanceId: INSTANCE_ID,
    revision: SHA,
  }
  const extraEnv = { AIKP_TARGET_CAUSAL_ACK: '1' }
  if (relay) {
    relayServer = createFaultRelayServer({
      boundary: FAULT_TRANSPORT_BOUNDARY,
      env: MOCK_ENV,
      runId: RUN_ID,
      deploymentSha: SHA,
      identities: [{ ...gatewayIdentity, token: RELAY_GATEWAY_TOKEN }],
      maxConnections: 4,
      shutdownGraceMs: 200,
    })
    await relayServer.listen()
    t.after(() => relayServer.close())
    Object.assign(extraEnv, {
      [KEEPER_ENV.transport]: 'relay',
      [KEEPER_ENV.host]: '127.0.0.1',
      [KEEPER_ENV.port]: String(relayServer.port),
      [KEEPER_ENV.token]: RELAY_GATEWAY_TOKEN,
      [KEEPER_ENV.runId]: RUN_ID,
      [KEEPER_ENV.role]: gatewayIdentity.role,
      [KEEPER_ENV.replicaId]: gatewayIdentity.replicaId,
      [KEEPER_ENV.instanceId]: gatewayIdentity.instanceId,
      [KEEPER_ENV.revision]: gatewayIdentity.revision,
    })
  }
  const gw = await spawnGatewayChild(t, extraEnv)
  const clock = makeClock()
  const startedAt = new Date(Date.parse(clock.isoNow()) - 1000).toISOString()
  const timeline = createTimeline({ runId: RUN_ID, deploymentSha: SHA, clock })
  const actionId = 'drain-gw-0-' + (relay ? 'relay' : mode) + '-' + (skewMs < 0 ? 'neg' : 'pos')
  const playingConn = {
    id: 'conn-playing',
    clientId: 11,
    roomId: 'room-playing-1',
    replicaId: REPLICA_ID,
    instanceId: INSTANCE_ID,
    revision: SHA,
  }
  const idleConn = {
    id: 'conn-idle',
    clientId: 12,
    replicaId: REPLICA_ID,
    instanceId: INSTANCE_ID,
    revision: SHA,
  }
  const playingClient = await openTrackedWsClient(t, { port: gw.port, timeline, connection: playingConn, actionId })
  const idleClient = await openTrackedWsClient(t, { port: gw.port, timeline, connection: idleConn, actionId })
  const mock = await startMockV2Controller(t, {
    child: gw.child,
    closed: gw.closed,
    port: gw.port,
    skewMs,
    mode,
    useCausalAck: true,
    startedAt,
  })
  const controller = makeController({ endpoint: mock.endpoint, clock, timeline, startedAt })
  const record = await controller.drainGateway({
    replicaId: REPLICA_ID,
    actionId,
    reason: 'gateway_restart',
    expectedInstanceId: INSTANCE_ID,
  })
  const [playingClose, idleClose] = await Promise.all([playingClient.closed, idleClient.closed])
  const report = collectDiagnosticsReport({
    timeline,
    lifecycleEvents: [record],
    clientClosed: [
      { connectionId: playingConn.id, clientId: playingConn.clientId, roomId: playingConn.roomId, actionId },
      { connectionId: idleConn.id, clientId: idleConn.clientId, actionId },
    ],
    runId: RUN_ID,
    deploymentSha: SHA,
  })
  const scorecard = referenceScorecard({
    formats: [],
    preparedByFormat: {},
    actual: {},
    submissions: {},
    initial: null,
    pacedStart: null,
    samples: [],
    scope: { runId: RUN_ID, deploymentSha: SHA },
    diagnostics: report.diagnostics,
  })
  return {
    gw,
    relayServer,
    gatewayIdentity,
    playingClient,
    idleClient,
    playingClose,
    idleClose,
    record,
    exitedAt: mock.getLastExitedAt(),
    timeline,
    report,
    scorecard,
  }
}

test('end-to-end v2 gateway drain attributes playing and idle sockets across -500ms and +500ms clock skew', async (t) => {
  assert.ok(tls, 'OpenSSL is required to run loopback HTTPS v2 controller tests')
  for (const skewMs of [-500, 500]) {
    const result = await runSingleGatewayDrainCase(t, { skewMs, mode: 'notice' })
    assert.equal(result.playingClient.frames.length, 1)
    assert.equal(result.idleClient.frames.length, 1)
    assert.deepEqual(result.playingClient.frames[0], {
      type: 'room:drain',
      runId: RUN_ID,
      deploymentSha: SHA,
      actionId: result.record.actionId,
      replicaId: REPLICA_ID,
      instanceId: INSTANCE_ID,
      controllerEpoch: CONTROLLER_EPOCH,
    })
    assert.deepEqual(result.idleClient.frames[0], result.playingClient.frames[0])
    assert.equal(result.playingClose.code, 1001)
    assert.equal(result.playingClose.reasonText, 'gateway_drain')
    assert.equal(result.idleClose.code, 1001)
    assert.equal(result.idleClose.reasonText, 'gateway_drain')
    assert.equal(result.report.attribution.status, 'passed')
    assert.equal(result.report.diagnostics.clientClosed.unclassified, 0)
    assert.equal(result.report.diagnostics.clientClosed.rows[0].classification, 'gateway_drain')
    assert.equal(result.report.diagnostics.clientClosed.rows[1].classification, 'gateway_drain')
    assert.equal(result.scorecard.referenceWorkload.attribution.status, 'passed')
    assert.equal(result.record.exitedAt, result.exitedAt)
    assert.equal(result.record.evidence.causalProof.exitedAt, result.exitedAt)
    const events = result.timeline.list()
    const noticeIdx = events.findIndex((entry) => entry.event === 'gateway_drain_notice' && entry.connectionId === 'conn-playing')
    const closeIdx = events.findIndex((entry) => entry.event === 'client_closed' && entry.connectionId === 'conn-playing')
    const idleNotice = events.find((entry) => entry.event === 'gateway_drain_notice' && entry.connectionId === 'conn-idle')
    assert.ok(noticeIdx >= 0 && closeIdx > noticeIdx)
    assert.equal('roomId' in idleNotice, false)
  }
})

test('plain drain via direct IPC emits no room:drain frame and stays unclassified against v2 causalProof', async (t) => {
  assert.ok(tls, 'OpenSSL is required to run loopback HTTPS v2 controller tests')
  const result = await runSingleGatewayDrainCase(t, { skewMs: 0, mode: 'plain' })
  assert.equal(result.playingClient.frames.length, 0)
  assert.equal(result.idleClient.frames.length, 0)
  assert.equal(result.playingClose.code, 1001)
  assert.equal(result.playingClose.reasonText, 'gateway_drain')
  assert.equal(result.report.attribution.status, 'missed')
  assert.equal(result.report.diagnostics.clientClosed.unclassified, 2)
  for (const row of result.report.diagnostics.clientClosed.rows) {
    assert.equal(row.classification, 'unclassified')
    assert.equal(row.reason, 'causal_time_order_mismatch')
  }
})

test('relay mode rejects notice on fault relay, ignores mismatched direct IPC notices, and accepts exact identity match', async (t) => {
  assert.ok(tls, 'OpenSSL is required to run loopback HTTPS v2 controller tests')
  const relayServer = createFaultRelayServer({
    boundary: FAULT_TRANSPORT_BOUNDARY,
    env: MOCK_ENV,
    runId: RUN_ID,
    deploymentSha: SHA,
    identities: [{
      role: KEEPER_ROLES.gateway,
      replicaId: REPLICA_ID,
      instanceId: INSTANCE_ID,
      revision: SHA,
      token: RELAY_GATEWAY_TOKEN,
    }],
    maxConnections: 4,
    shutdownGraceMs: 200,
  })
  await relayServer.listen()
  t.after(() => relayServer.close())
  const gw = await spawnGatewayChild(t, {
    AIKP_TARGET_CAUSAL_ACK: '1',
    [KEEPER_ENV.transport]: 'relay',
    [KEEPER_ENV.host]: '127.0.0.1',
    [KEEPER_ENV.port]: String(relayServer.port),
    [KEEPER_ENV.token]: RELAY_GATEWAY_TOKEN,
    [KEEPER_ENV.runId]: RUN_ID,
    [KEEPER_ENV.role]: KEEPER_ROLES.gateway,
    [KEEPER_ENV.replicaId]: REPLICA_ID,
    [KEEPER_ENV.instanceId]: INSTANCE_ID,
    [KEEPER_ENV.revision]: SHA,
  })
  await assert.rejects(
    () => relayServer.dispatch(
      { role: KEEPER_ROLES.gateway, replicaId: REPLICA_ID, instanceId: INSTANCE_ID, revision: SHA },
      { type: 'drain', notice: makeValidNotice() },
    ),
    { code: 'INVALID_COMMAND' },
  )
  const clock = makeClock()
  const timeline = createTimeline({ runId: RUN_ID, deploymentSha: SHA, clock })
  const conn = {
    id: 'conn-relay',
    clientId: 21,
    roomId: 'room-relay',
    replicaId: REPLICA_ID,
    instanceId: INSTANCE_ID,
    revision: SHA,
  }
  const client = await openTrackedWsClient(t, { port: gw.port, timeline, connection: conn, actionId: 'drain-relay-ok' })
  for (const mismatch of [
    { runId: 'other-run' },
    { deploymentSha: OTHER_SHA },
    { replicaId: 'gateway-9' },
    { instanceId: 'gateway-0:other' },
  ]) {
    gw.child.send({ type: 'drain', notice: makeValidNotice(mismatch) })
    await gw.sync()
  }
  assert.equal(client.socket.readyState, WebSocket.OPEN)
  assert.equal(client.frames.length, 0)
  assert.equal(gw.child.exitCode, null)
  assert.equal(gw.all.filter((message) => message?.type === 'test_sigterm').length, 0)

  await relayServer.close()
  const accepted = await runSingleGatewayDrainCase(t, { skewMs: -500, mode: 'notice', relay: true })
  assert.equal(accepted.playingClient.frames.length, 1)
  assert.equal(accepted.playingClose.code, 1001)
  assert.equal(accepted.playingClose.reasonText, 'gateway_drain')
  assert.equal(accepted.report.attribution.status, 'passed')
  assert.equal(accepted.report.diagnostics.clientClosed.rows[0].classification, 'gateway_drain')
})

test('invalid direct IPC drain notices and non-gateway children fail closed without SIGTERM or room:drain', async (t) => {
  const gw = await spawnGatewayChild(t)
  const clock = makeClock()
  const timeline = createTimeline({ runId: RUN_ID, deploymentSha: SHA, clock })
  const client = await openTrackedWsClient(t, {
    port: gw.port,
    timeline,
    connection: { id: 'conn-invalid', clientId: 31, replicaId: REPLICA_ID, instanceId: INSTANCE_ID, revision: SHA },
  })
  const invalidMessages = [
    { type: 'drain', notice: null },
    { type: 'drain', notice: makeValidNotice(), extra: 1 },
    { type: 'drain', notice: { ...makeValidNotice(), extra: 1 } },
    { type: 'drain', notice: makeValidNotice({ deploymentSha: '0'.repeat(40) }) },
    { type: 'drain', notice: makeValidNotice({ controllerEpoch: 'bad epoch' }) },
  ]
  for (const message of invalidMessages) {
    gw.child.send(message)
    await gw.sync()
  }
  await delay(50)
  assert.equal(client.socket.readyState, WebSocket.OPEN)
  assert.equal(client.frames.length, 0)
  assert.equal(gw.child.exitCode, null)
  assert.equal(gw.all.filter((message) => message?.type === 'test_sigterm').length, 0)

  // IPC normalizes prototypes and strips accessors; emit in-process to exercise keeper envelope checks.
  const envelopeProbe = await new Promise((resolve, reject) => {
    const script = `
      const { registerGatewayDrainHandler } = await import(${JSON.stringify(gatewayDrainUrl)})
      const notice = ${JSON.stringify(makeValidNotice())}
      const calls = []
      let sigterms = 0
      let typeGetterCalls = 0
      registerGatewayDrainHandler((received) => {
        calls.push(received)
        return true
      })
      process.on('SIGTERM', () => { sigterms++ })
      const nullProto = Object.assign(Object.create(null), { type: 'drain', notice })
      const accessorType = { notice }
      Object.defineProperty(accessorType, 'type', {
        enumerable: true,
        get() { typeGetterCalls++; return 'drain' },
      })
      const nonEnumType = { notice }
      Object.defineProperty(nonEnumType, 'type', {
        enumerable: false,
        value: 'drain',
      })
      const inheritedType = Object.assign(Object.create({ type: 'drain' }), { notice })
      const results = []
      for (const [label, envelope] of [
        ['nullProto', nullProto],
        ['accessorType', accessorType],
        ['nonEnumType', nonEnumType],
        ['inheritedType', inheritedType],
      ]) {
        const before = calls.length
        process.emit('message', envelope)
        results.push({ label, drained: calls.length > before, sigterms, typeGetterCalls })
      }
      const beforeValid = calls.length
      process.emit('message', { type: 'drain', notice })
      results.push({ label: 'valid', drained: calls.length === beforeValid + 1, sigterms, typeGetterCalls })
      process.send({ type: 'probe_result', results })
      process.exit(0)
    `
    const child = spawn(process.execPath, [
      '--import', tsxLoader,
      '--import', keeperFixtureUrl,
      '--input-type=module',
      '--eval', script,
    ], {
      env: makeChildEnv(),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
      windowsHide: true,
    })
    let stderr = ''
    let result = null
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.on('message', (message) => {
      if (message?.type === 'probe_result') result = message.results
    })
    child.once('error', reject)
    child.once('close', (code) => {
      if (code !== 0 || !result) reject(new Error(`envelope probe failed (code=${code}): ${stderr}`))
      else resolve(result)
    })
  })
  assert.deepEqual(envelopeProbe, [
    { label: 'nullProto', drained: false, sigterms: 0, typeGetterCalls: 0 },
    { label: 'accessorType', drained: false, sigterms: 0, typeGetterCalls: 0 },
    { label: 'nonEnumType', drained: false, sigterms: 0, typeGetterCalls: 0 },
    { label: 'inheritedType', drained: false, sigterms: 0, typeGetterCalls: 0 },
    { label: 'valid', drained: true, sigterms: 0, typeGetterCalls: 0 },
  ])

  // Node JSON IPC strips keys with value undefined; structured clone preserves the property.
  const gwAdvanced = await spawnGatewayChild(t, {}, { serialization: 'advanced' })
  const advancedClient = await openTrackedWsClient(t, {
    port: gwAdvanced.port,
    timeline,
    connection: { id: 'conn-invalid-undef', clientId: 33, replicaId: REPLICA_ID, instanceId: INSTANCE_ID, revision: SHA },
  })
  gwAdvanced.child.send({ type: 'drain', notice: undefined })
  await gwAdvanced.sync()
  await delay(50)
  assert.equal(advancedClient.socket.readyState, WebSocket.OPEN)
  assert.equal(advancedClient.frames.length, 0)
  assert.equal(gwAdvanced.child.exitCode, null)
  assert.equal(gwAdvanced.all.filter((message) => message?.type === 'test_sigterm').length, 0)

  const worker = await spawnGatewayChild(t, { ROOM_RUNTIME: 'worker' })
  const workerClient = await openTrackedWsClient(t, {
    port: worker.port,
    timeline,
    connection: { id: 'conn-worker', clientId: 32, replicaId: REPLICA_ID, instanceId: INSTANCE_ID, revision: SHA },
  })
  worker.child.send({ type: 'drain', notice: makeValidNotice() })
  await worker.sync()
  await delay(50)
  assert.equal(workerClient.socket.readyState, WebSocket.OPEN)
  assert.equal(workerClient.frames.length, 0)
  assert.equal(worker.child.exitCode, null)
  assert.equal(worker.all.filter((message) => message?.type === 'test_sigterm').length, 0)
})

test('negative attribution cases over real loopback WebSocket stay fail-closed as unclassified', async (t) => {
  const { WebSocketServer } = require('ws')
  async function runScenario(sendFn, { actionId = 'drain-neg-1', roomId = 'room-neg' } = {}) {
    const clock = makeClock()
    const timeline = createTimeline({ runId: RUN_ID, deploymentSha: SHA, clock })
    const requestedAt = clock.isoNow()
    timeline.append({
      phase: 'paced',
      event: 'gateway_drain_requested',
      initiator: 'harness',
      intent: 'gateway_drain',
      actionId,
      replicaId: REPLICA_ID,
      instanceId: INSTANCE_ID,
      revision: SHA,
      role: 'gateway',
    })
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise((resolve) => wss.once('listening', resolve))
    t.after(() => new Promise((resolve) => wss.close(() => resolve())))
    const serverReady = new Promise((resolve) => wss.once('connection', resolve))
    const connection = {
      id: 'conn-neg',
      clientId: 41,
      ...(roomId !== undefined ? { roomId } : {}),
      replicaId: REPLICA_ID,
      instanceId: INSTANCE_ID,
      revision: SHA,
    }
    const client = await openTrackedWsClient(t, { port: wss.address().port, timeline, connection, actionId })
    const serverSocket = await serverReady
    await sendFn(serverSocket, client, timeline, connection, actionId)
    await client.closed
    timeline.append({
      phase: 'paced',
      event: 'gateway_drain_completed',
      initiator: 'harness',
      intent: 'gateway_drain',
      actionId,
      replicaId: REPLICA_ID,
      instanceId: INSTANCE_ID,
      revision: SHA,
      role: 'gateway',
    })
    const completedAt = clock.isoNow()
    const exitedAt = new Date(Date.parse(completedAt) + 100).toISOString()
    const record = {
      schemaVersion: 1,
      actionId,
      runId: RUN_ID,
      deploymentSha: SHA,
      operation: 'drainGateway',
      role: 'gateway',
      replicaId: REPLICA_ID,
      previousInstanceId: INSTANCE_ID,
      previousRevision: SHA,
      requestedAt,
      exitedAt,
      outcome: 'exited',
      evidence: {
        targetController: true,
        observedCompletedAt: completedAt,
        causalProof: {
          schemaVersion: 1,
          kind: 'child-ipc-ack',
          controllerEpoch: CONTROLLER_EPOCH,
          request: {
            schemaVersion: 1,
            runId: RUN_ID,
            deploymentSha: SHA,
            actionId,
            operation: 'drainGateway',
            replicaId: REPLICA_ID,
            role: 'gateway',
            instanceId: INSTANCE_ID,
          },
          challengeId: 'neg-chal-' + actionId,
          acceptedSeq: 1,
          acknowledgement: {
            seq: 2,
            challengeId: 'neg-chal-' + actionId,
            controllerEpoch: CONTROLLER_EPOCH,
            runId: RUN_ID,
            actionId,
            replicaId: REPLICA_ID,
            instanceId: INSTANCE_ID,
          },
          exitObservedSeq: 3,
          exitedAt,
        },
      },
    }
    const report = collectDiagnosticsReport({
      timeline,
      lifecycleEvents: [record],
      clientClosed: [{ connectionId: connection.id, clientId: connection.clientId, actionId }],
      runId: RUN_ID,
      deploymentSha: SHA,
    })
    return { timeline, report }
  }

  const control = await runScenario(async (serverSocket, _client, _timeline, _connection, actionId) => {
    serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId })))
    serverSocket.close(1001, 'gateway_drain')
  })
  assert.equal(control.report.attribution.status, 'passed', 'positive control')
  assert.equal(control.report.diagnostics.clientClosed.rows[0].classification, 'gateway_drain', 'positive control')

  const cases = [
    ['missing room:drain frame', async (serverSocket) => {
      serverSocket.close(1001, 'gateway_drain')
    }],
    ['malformed extra key', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify({ ...makeRoomDrainFrame({ actionId }), extra: true }))
      serverSocket.close(1001, 'gateway_drain')
    }],
    ['malformed controllerEpoch', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId, controllerEpoch: 'bad epoch' })))
      serverSocket.close(1001, 'gateway_drain')
    }],
    ['foreign runId', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId, runId: 'foreign-run' })))
      serverSocket.close(1001, 'gateway_drain')
    }],
    ['foreign deploymentSha', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId, deploymentSha: OTHER_SHA })))
      serverSocket.close(1001, 'gateway_drain')
    }],
    ['wrong actionId', async (serverSocket) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId: 'other-action' })))
      serverSocket.close(1001, 'gateway_drain')
    }, { actionId: 'other-action' }],
    ['wrong replicaId', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId, replicaId: 'gateway-9' })))
      serverSocket.close(1001, 'gateway_drain')
    }, { replicaId: 'gateway-9' }],
    ['wrong instanceId', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId, instanceId: 'gateway-0:other' })))
      serverSocket.close(1001, 'gateway_drain')
    }, { instanceId: 'gateway-0:other' }],
    ['wrong controllerEpoch', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId, controllerEpoch: 'wrong-epoch' })))
      serverSocket.close(1001, 'gateway_drain')
    }, { controllerEpoch: 'wrong-epoch' }],
    ['duplicate room:drain', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId })))
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId })))
      serverSocket.close(1001, 'gateway_drain')
    }],
    ['out-of-order notice after client_closed', async (serverSocket, client, timeline, connection, actionId) => {
      serverSocket.close(1001, 'gateway_drain')
      await client.closed
      assert.equal(recordGatewayDrainNotice(timeline, {
        phase: 'paced',
        frame: makeRoomDrainFrame({ actionId }),
        connection,
      }), null)
    }],
    ['abnormal 1006 close after valid notice', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId })))
      await delay(20)
      serverSocket.terminate()
    }],
    ['1001 close with wrong reason', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId })))
      serverSocket.close(1001, 'other_reason')
    }],
    ['1000 normal close after valid notice', async (serverSocket, _client, _timeline, _connection, actionId) => {
      serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId })))
      serverSocket.close(1000, 'gateway_drain')
    }],
  ]

  for (const [label, fn, expectedNotice] of cases) {
    const { timeline, report } = await runScenario(fn)
    if (expectedNotice) {
      const notice = timeline.list().find((entry) => entry.event === 'gateway_drain_notice')
      assert.ok(notice, label)
      for (const [field, value] of Object.entries(expectedNotice)) {
        assert.equal(notice[field], value, `${label}: ${field}`)
      }
    }
    assert.equal(report.attribution.status, 'missed', label)
    assert.equal(report.diagnostics.clientClosed.rows[0].classification, 'unclassified', label)
    assert.equal(report.diagnostics.clientClosed.rows[0].reason, 'causal_time_order_mismatch', label)
  }

  const stagingLoadSource = await readFile(stagingLoadPath, 'utf8')
  assert.match(stagingLoadSource, /recordGatewayDrainNotice\(timeline,\s*\{\s*phase:\s*timelinePhaseName,\s*frame,\s*connection\s*\}\)/)
  assert.match(stagingLoadSource, /socket\.drainNotice\s*=\s*socket\.drainNotice\s*===\s*undefined\s*\?\s*notice\s*:\s*null/)
  assert.match(stagingLoadSource, /await closeSocketForReconnect\(person\.socket,/)
  assert.match(stagingLoadSource, /socket\.on\('close',\s*\(code,\s*reason\)\s*=>\s*\{\s*finishConnection\(socket,\s*code,\s*\{\s*reason,\s*observedClose:\s*true\s*\}\)/)
  const manualCalls = [...stagingLoadSource.matchAll(/finishConnection\([^)]+\)/g)].map(([call]) => call)
  assert.equal(manualCalls.filter((call) => call.includes('observedClose: true')).length, 1)
  assert.ok(manualCalls.some((call) => call === 'finishConnection(socket, 1006)'))
  assert.ok(manualCalls.some((call) => call === 'finishConnection(person.socket, 1000)'))
  assert.ok(manualCalls.some((call) => call === 'finishConnection(socket, 1000)'))
  assert.match(stagingLoadSource, /const observed = observedClose \? normalizeObservedWsClose\(closeCode, reason\) : \{\}/)
})

test('parseRoomDrainFrame and normalizeObservedWsClose enforce strict boundary validation', () => {
  const nullProtoValid = Object.assign(Object.create(null), makeRoomDrainFrame())
  assert.deepEqual(
    parseRoomDrainFrame(nullProtoValid, { runId: RUN_ID, deploymentSha: SHA }),
    makeValidNotice(),
  )
  assert.equal(Object.isFrozen(parseRoomDrainFrame(nullProtoValid)), true)

  const accessorFrame = makeRoomDrainFrame()
  Object.defineProperty(accessorFrame, 'controllerEpoch', {
    enumerable: true,
    get() { return CONTROLLER_EPOCH },
  })
  assert.equal(parseRoomDrainFrame(accessorFrame), null)

  const throwingProxy = new Proxy(makeRoomDrainFrame(), {
    ownKeys() { throw new Error('boom') },
  })
  assert.equal(parseRoomDrainFrame(throwingProxy), null)

  const symbolFrame = makeRoomDrainFrame()
  symbolFrame[Symbol('extra')] = 'x'
  assert.equal(parseRoomDrainFrame(symbolFrame), null)

  const nonEnumFrame = makeRoomDrainFrame()
  Object.defineProperty(nonEnumFrame, 'actionId', {
    enumerable: false,
    value: 'drain-gw-0-1',
  })
  assert.equal(parseRoomDrainFrame(nonEnumFrame), null)

  assert.equal(parseRoomDrainFrame(makeRoomDrainFrame({ deploymentSha: '0'.repeat(40) })), null)
  assert.equal(parseRoomDrainFrame(makeRoomDrainFrame(), { runId: 'other-run' }), null)
  assert.equal(parseRoomDrainFrame(makeRoomDrainFrame(), { deploymentSha: OTHER_SHA }), null)

  assert.deepEqual(normalizeObservedWsClose(1001, Buffer.from('gateway_drain', 'utf8')), {
    closeCode: 1001,
    closeReason: 'gateway_drain',
  })
  assert.deepEqual(normalizeObservedWsClose(1001, new TextEncoder().encode('gateway_drain')), {
    closeCode: 1001,
    closeReason: 'gateway_drain',
  })
  assert.deepEqual(normalizeObservedWsClose(1001, 'gateway_drain'), {
    closeCode: 1001,
    closeReason: 'gateway_drain',
  })
  assert.deepEqual(normalizeObservedWsClose(999, 'other'), {})
  assert.deepEqual(normalizeObservedWsClose(5000, Buffer.from('other_reason')), {})
  assert.deepEqual(normalizeObservedWsClose(1001, Buffer.from('other_reason')), { closeCode: 1001 })
  assert.deepEqual(normalizeObservedWsClose(NaN, 'gateway_drain'), { closeReason: 'gateway_drain' })
})

test('closeSocketForReconnect waits boundedly for real drain close without fabricating 1001', async (t) => {
  const { WebSocketServer } = require('ws')
  assert.equal(DEFAULT_DRAIN_CLOSE_WAIT_MS, 2_000)

  async function runReconnectScenario({
    actionId = 'drain-race-1',
    intent = 'gateway_drain',
    sendFn,
    timeoutMs = 300,
    abortAfterMs = null,
    completeBeforeReconnect = true,
    roomId = 'room-race',
  }) {
    const clock = makeClock()
    const timeline = createTimeline({ runId: RUN_ID, deploymentSha: SHA, clock })
    const requestedAt = clock.isoNow()
    timeline.append({
      phase: 'paced',
      event: 'gateway_drain_requested',
      initiator: 'harness',
      intent: 'gateway_drain',
      actionId,
      replicaId: REPLICA_ID,
      instanceId: INSTANCE_ID,
      revision: SHA,
      role: 'gateway',
    })
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 })
    await new Promise((resolve) => wss.once('listening', resolve))
    t.after(() => new Promise((resolve) => wss.close(() => resolve())))
    const serverReady = new Promise((resolve) => wss.once('connection', resolve))
    const connection = {
      id: 'conn-31',
      clientId: 31,
      ...(roomId !== undefined ? { roomId } : {}),
      replicaId: REPLICA_ID,
      instanceId: INSTANCE_ID,
      revision: SHA,
    }
    const client = await openTrackedWsClient(t, { port: wss.address().port, timeline, connection, actionId })
    const serverSocket = await serverReady
    await sendFn(serverSocket, client, timeline, connection, actionId)
    if (completeBeforeReconnect) {
      timeline.append({
        phase: 'paced',
        event: 'gateway_drain_completed',
        initiator: 'harness',
        intent: 'gateway_drain',
        actionId,
        replicaId: REPLICA_ID,
        instanceId: INSTANCE_ID,
        revision: SHA,
        role: 'gateway',
      })
    }
    const completedAt = completeBeforeReconnect ? clock.isoNow() : null
    let terminateCalls = 0
    let manualFinishCalls = 0
    const origTerminate = client.socket.terminate.bind(client.socket)
    client.socket.terminate = () => {
      terminateCalls++
      origTerminate()
    }
    const abortController = new AbortController()
    const abortTimer = abortAfterMs !== null ? setTimeout(() => abortController.abort(), abortAfterMs) : null
    const startedMs = performance.now()
    let closedByPeer
    try {
      closedByPeer = await closeSocketForReconnect(client.socket, {
        notice: client.socket.drainNotice,
        connection,
        intent,
        actionId,
        timeoutMs,
        signal: abortController.signal,
        finishManual: () => {
          manualFinishCalls++
          if (connection.closedRecorded) return
          connection.closedRecorded = true
          timeline.append({
            phase: 'paced',
            event: 'client_closed',
            initiator: 'harness',
            intent,
            connectionId: connection.id,
            clientId: connection.clientId,
            ...(connection.roomId !== undefined ? { roomId: connection.roomId } : {}),
            replicaId: connection.replicaId,
            instanceId: connection.instanceId,
            revision: connection.revision,
            actionId,
          })
        },
      })
    } finally {
      if (abortTimer !== null) clearTimeout(abortTimer)
    }
    const elapsedMs = performance.now() - startedMs
    await client.closed
    if (!completeBeforeReconnect) {
      timeline.append({
        phase: 'paced',
        event: 'gateway_drain_completed',
        initiator: 'harness',
        intent: 'gateway_drain',
        actionId,
        replicaId: REPLICA_ID,
        instanceId: INSTANCE_ID,
        revision: SHA,
        role: 'gateway',
      })
    }
    const observedCompletedAt = completedAt ?? clock.isoNow()
    const exitedAt = new Date(Date.parse(observedCompletedAt) + 100).toISOString()
    const record = {
      schemaVersion: 1,
      actionId,
      runId: RUN_ID,
      deploymentSha: SHA,
      operation: 'drainGateway',
      role: 'gateway',
      replicaId: REPLICA_ID,
      previousInstanceId: INSTANCE_ID,
      previousRevision: SHA,
      requestedAt,
      exitedAt,
      outcome: 'exited',
      evidence: {
        targetController: true,
        observedCompletedAt,
        causalProof: {
          schemaVersion: 1,
          kind: 'child-ipc-ack',
          controllerEpoch: CONTROLLER_EPOCH,
          request: {
            schemaVersion: 1,
            runId: RUN_ID,
            deploymentSha: SHA,
            actionId,
            operation: 'drainGateway',
            replicaId: REPLICA_ID,
            role: 'gateway',
            instanceId: INSTANCE_ID,
          },
          challengeId: 'race-chal-' + actionId,
          acceptedSeq: 1,
          acknowledgement: {
            seq: 2,
            challengeId: 'race-chal-' + actionId,
            controllerEpoch: CONTROLLER_EPOCH,
            runId: RUN_ID,
            actionId,
            replicaId: REPLICA_ID,
            instanceId: INSTANCE_ID,
          },
          exitObservedSeq: 3,
          exitedAt,
        },
      },
    }
    const report = collectDiagnosticsReport({
      timeline,
      lifecycleEvents: [record],
      clientClosed: [{ connectionId: connection.id, clientId: connection.clientId, actionId }],
      runId: RUN_ID,
      deploymentSha: SHA,
    })
    const closeEvent = timeline.list().find((entry) => entry.event === 'client_closed')
    return { closedByPeer, terminateCalls, manualFinishCalls, elapsedMs, closeEvent, report }
  }

  const sendNoticeAndWaitForArrival = async (serverSocket, client, _timeline, _connection, actionId, overrides = {}) => {
    serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId, ...overrides })))
    await delay(20)
    assert.ok(client.frames.some((frame) => frame.type === 'room:drain'))
  }

  const lateDrain = await runReconnectScenario({
    actionId: 'drain-late-1001',
    sendFn: async (serverSocket, client, timeline, connection, actionId) => {
      await sendNoticeAndWaitForArrival(serverSocket, client, timeline, connection, actionId)
      const closeTimer = setTimeout(() => {
        if (serverSocket.readyState === WebSocket.OPEN) serverSocket.close(1001, 'gateway_drain')
      }, 40)
      t.after(() => clearTimeout(closeTimer))
    },
  })
  assert.equal(lateDrain.closedByPeer, true, 'late close(1001) should complete before terminate')
  assert.equal(lateDrain.terminateCalls, 0)
  assert.equal(lateDrain.manualFinishCalls, 0)
  assert.equal(lateDrain.closeEvent.closeCode, 1001)
  assert.equal(lateDrain.closeEvent.closeReason, 'gateway_drain')
  assert.equal(lateDrain.report.attribution.status, 'passed')
  assert.equal(lateDrain.report.diagnostics.clientClosed.rows[0].classification, 'gateway_drain')

  const alreadyClosed = await runReconnectScenario({
    actionId: 'drain-already-closed',
    sendFn: async (serverSocket, client, timeline, connection, actionId) => {
      await sendNoticeAndWaitForArrival(serverSocket, client, timeline, connection, actionId)
      serverSocket.close(1001, 'gateway_drain')
      await client.closed
    },
  })
  assert.equal(alreadyClosed.closedByPeer, true)
  assert.equal(alreadyClosed.terminateCalls, 0)
  assert.equal(alreadyClosed.manualFinishCalls, 0)
  assert.equal(alreadyClosed.report.attribution.status, 'passed')

  const timedOut = await runReconnectScenario({
    actionId: 'drain-timeout',
    timeoutMs: 80,
    sendFn: sendNoticeAndWaitForArrival,
  })
  assert.equal(timedOut.closedByPeer, false)
  assert.equal(timedOut.terminateCalls, 1)
  assert.equal(timedOut.manualFinishCalls, 1)
  assert.ok(timedOut.elapsedMs >= 65, `expected bounded wait near 80ms, got ${timedOut.elapsedMs}`)
  assert.equal(timedOut.closeEvent.closeCode, undefined)
  assert.equal(timedOut.closeEvent.closeReason, undefined)
  assert.equal(timedOut.report.attribution.status, 'missed')
  assert.equal(timedOut.report.diagnostics.clientClosed.rows[0].classification, 'unclassified')
  assert.equal(timedOut.report.diagnostics.clientClosed.rows[0].reason, 'causal_time_order_mismatch')

  const wrongCloses = [
    ['late 1000 normal close', (s) => s.close(1000, 'gateway_drain'), 1000, 'gateway_drain'],
    ['late 1001 wrong reason', (s) => s.close(1001, 'other_reason'), 1001, undefined],
    ['late 1006 abrupt drop', (s) => s.terminate(), 1006, undefined],
  ]
  for (const [label, closeFn, expectedCode, expectedReason] of wrongCloses) {
    const result = await runReconnectScenario({
      actionId: 'drain-wrong-' + expectedCode + '-' + (expectedReason ?? 'none'),
      sendFn: async (serverSocket, client, timeline, connection, actionId) => {
        await sendNoticeAndWaitForArrival(serverSocket, client, timeline, connection, actionId)
        const closeTimer = setTimeout(() => closeFn(serverSocket), 30)
        t.after(() => clearTimeout(closeTimer))
      },
    })
    assert.equal(result.closedByPeer, true, label)
    assert.equal(result.terminateCalls, 0, label)
    assert.equal(result.manualFinishCalls, 0, label)
    assert.equal(result.closeEvent.closeCode, expectedCode, label)
    assert.equal(result.closeEvent.closeReason, expectedReason, label)
    assert.equal(result.report.attribution.status, 'missed', label)
    assert.equal(result.report.diagnostics.clientClosed.rows[0].classification, 'unclassified', label)
  }

  const immediateCases = [
    ['wrong actionId', { actionId: 'drain-expected', overrides: { actionId: 'drain-other' } }],
    ['wrong replicaId', { actionId: 'drain-bad-replica', overrides: { replicaId: 'gateway-9' } }],
    ['wrong instanceId', { actionId: 'drain-bad-instance', overrides: { instanceId: 'gateway-0:other' } }],
    ['duplicate notice', { actionId: 'drain-dup-notice', duplicate: true }],
    ['planned_reconnect intent', { actionId: 'drain-planned', intent: 'planned_reconnect' }],
    ['worker_stop intent', { actionId: 'drain-worker', intent: 'worker_stop' }],
  ]
  for (const [label, opts] of immediateCases) {
    const result = await runReconnectScenario({
      actionId: opts.actionId,
      intent: opts.intent ?? 'gateway_drain',
      timeoutMs: 300,
      sendFn: async (serverSocket, client, timeline, connection, actionId) => {
        await sendNoticeAndWaitForArrival(serverSocket, client, timeline, connection, actionId, opts.overrides)
        if (opts.duplicate) {
          serverSocket.send(JSON.stringify(makeRoomDrainFrame({ actionId })))
          await delay(20)
        }
      },
    })
    assert.equal(result.closedByPeer, false, label)
    assert.equal(result.terminateCalls, 1, label)
    assert.equal(result.manualFinishCalls, 1, label)
    assert.ok(result.elapsedMs < 150, `${label}: expected immediate terminate, got ${result.elapsedMs}ms`)
    assert.equal(result.closeEvent.closeCode, undefined, label)
    assert.equal(result.closeEvent.closeReason, undefined, label)
  }

  const aborted = await runReconnectScenario({
    actionId: 'drain-abort',
    timeoutMs: 300,
    abortAfterMs: 30,
    sendFn: sendNoticeAndWaitForArrival,
  })
  assert.equal(aborted.closedByPeer, false)
  assert.equal(aborted.terminateCalls, 1)
  assert.equal(aborted.manualFinishCalls, 1)
  assert.ok(aborted.elapsedMs < 150, `expected prompt abort, got ${aborted.elapsedMs}ms`)
  assert.equal(aborted.closeEvent.closeCode, undefined)
  assert.equal(aborted.closeEvent.closeReason, undefined)
})
