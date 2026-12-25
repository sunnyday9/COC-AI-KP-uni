import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { collectDiagnosticsReport } from './diagnostics.mjs'
import {
  DEFAULT_CONTROLLER_LIMITS,
  ReferenceControllerError,
  createReferenceTargetController,
} from './reference-controller.mjs'
import { createTargetLifecycleController } from './target-lifecycle.mjs'
import {
  createTimeline,
  normalizeObservedWsClose,
  recordGatewayDrainNotice,
} from './timeline.mjs'

const require = createRequire(import.meta.url)
const WebSocket = require('ws')
const wsModuleUrl = pathToFileURL(require.resolve('ws')).href
const tsxLoader = import.meta.resolve('tsx')
const keeperUrl = new URL('./keeper.mjs', import.meta.url).href
const gatewayDrainUrl = new URL('../../server/src/ws/gatewayDrain.ts', import.meta.url).href
const sendFrameUrl = new URL('../../server/src/ws/sendFrame.ts', import.meta.url).href
const conformanceCli = fileURLToPath(new URL('./target-controller-conformance.mjs', import.meta.url))

const RUN_ID = 'run-ref-controller-1'
const SHA = 'a'.repeat(40)
const OTHER_SHA = 'b'.repeat(40)
const TOKEN = 'ref-controller-test-token-0123456789'

const gatewayScript = String.raw`
  import http from 'node:http'
  const wsMod = await import(${JSON.stringify(wsModuleUrl)})
  const WebSocketServer = wsMod.WebSocketServer ?? wsMod.default.WebSocketServer
  const {
    createGatewayDrainController,
    closeSocketsGracefully,
    registerGatewayDrainHandler,
  } = await import(${JSON.stringify(gatewayDrainUrl)})
  const { markTransportReset } = await import(${JSON.stringify(sendFrameUrl)})

  const server = http.createServer((_req, res) => { res.writeHead(200); res.end('ok') })
  const wss = new WebSocketServer({ server, path: '/ws' })
  const lifetime = new AbortController()
  const controller = createGatewayDrainController({
    markDraining: () => {},
    abortLifetime: () => lifetime.abort(),
    closeSockets: async (notice) => {
      const sockets = [...wss.clients]
      for (const socket of sockets) markTransportReset(socket)
      await closeSocketsGracefully(sockets, notice)
    },
    closeServer: () => Promise.all([
      new Promise((resolve) => wss.close(() => resolve())),
      new Promise((resolve) => server.close(() => resolve())),
    ]).then(() => {}),
    cleanupPresence: async () => {},
    exit: (code) => process.exit(code),
  })
  const unregister = registerGatewayDrainHandler((notice) => controller.drain(notice))
  server.once('close', () => { lifetime.abort(); unregister() })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  process.send?.({ type: 'test_ready', port: server.address().port })
`

const silentWorkerScript = String.raw`
  setInterval(() => {}, 1000)
  process.send?.({ type: 'test_ready' })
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

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aikp-ref-ctl-tls-'))
  const openssl = findOpenSsl()
  assert.ok(openssl, 'openssl required for reference controller TLS tests')
  const run = (args) => execFileSync(openssl, args, {
    cwd: tempRoot, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
  })
  run([
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-subj', '/CN=AIKP Ref Controller Test CA', '-keyout', 'ca.key', '-out', 'ca.pem',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ])
  run([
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
  run([
    'x509', '-req', '-in', 'server.csr', '-CA', 'ca.pem', '-CAkey', 'ca.key',
    '-CAcreateserial', '-days', '2', '-sha256', '-extfile', 'server.ext', '-out', 'server.pem',
  ])
  tls = {
    caPem: await readFile(path.join(tempRoot, 'ca.pem'), 'utf8'),
    cert: await readFile(path.join(tempRoot, 'server.pem')),
    key: await readFile(path.join(tempRoot, 'server.key')),
  }
})

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
})

async function spawnChild(t, { role, script, withKeeper = true }) {
  const args = withKeeper
    ? ['--import', tsxLoader, '--import', keeperUrl, '--input-type=module', '-e', script]
    : ['--input-type=module', '-e', script]
  const child = spawn(process.execPath, args, {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    windowsHide: true,
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      USERPROFILE: process.env.USERPROFILE,
      TEMP: process.env.TEMP,
      TMP: process.env.TMP,
      SystemRoot: process.env.SystemRoot,
      WINDIR: process.env.WINDIR,
      MOCK_AI: '1',
      AIKP_SYNTHETIC_CHILD: '1',
      AIKP_TARGET_CAUSAL_ACK: '1',
      ROOM_RUNTIME: role === 'gateway' ? 'gateway' : 'worker',
    },
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  t.after(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  })
  const ready = await new Promise((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer)
      child.off('message', onMessage)
      child.off('error', onError)
      child.off('exit', onExit)
    }
    const onMessage = (msg) => {
      if (msg?.type === 'test_ready') { cleanup(); resolve(msg) }
    }
    const onError = (err) => { cleanup(); reject(err) }
    const onExit = (code, signal) => {
      cleanup()
      reject(new Error(`child exited early: ${code}/${signal}\n${stderr}`))
    }
    const timer = setTimeout(() => { cleanup(); reject(new Error('child ready timeout: ' + stderr)) }, 10_000)
    child.on('message', onMessage)
    child.once('error', onError)
    child.once('exit', onExit)
  })
  return { child, port: ready.port }
}

function httpsJson(url, { method = 'GET', token = TOKEN, body = undefined } = {}) {
  const parsed = new URL(url)
  const payload = body === undefined ? null : (typeof body === 'string' ? body : JSON.stringify(body))
  return new Promise((resolve, reject) => {
    const req = https.request({
      protocol: parsed.protocol,
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.pathname + parsed.search,
      method,
      ca: tls.caPem,
      headers: {
        ...(token === null ? {} : { authorization: `Bearer ${token}` }),
        ...(payload === null ? {} : {
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(payload),
        }),
      },
    }, (res) => {
      const chunks = []
      res.on('data', (chunk) => chunks.push(chunk))
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        let json = null
        try { json = JSON.parse(text) } catch {}
        resolve({ status: res.statusCode, headers: res.headers, text, json })
      })
    })
    req.on('error', reject)
    if (payload !== null) req.write(payload)
    req.end()
  })
}

function makeClock() {
  let lastWall = Date.now()
  return {
    now: () => performance.now(),
    isoNow: () => {
      const wall = Math.max(Date.now(), lastWall)
      lastWall = wall
      return new Date(wall).toISOString()
    },
  }
}

test('reference controller passes target-controller-conformance --require-all 9/9', async (t) => {
  const controller = await createReferenceTargetController({
    runId: RUN_ID,
    deploymentSha: SHA,
    token: TOKEN,
    tls: { cert: tls.cert, key: tls.key },
    basePath: '/control',
  })
  t.after(() => controller.close())

  const gw = await spawnChild(t, { role: 'gateway', script: gatewayScript })
  const worker = await spawnChild(t, { role: 'room-worker', script: gatewayScript })
  const staleReplacement = await spawnChild(t, { role: 'room-worker', script: gatewayScript })

  controller.registerReplica({
    replicaId: 'gateway-0',
    instanceId: 'gateway-0-inst-1',
    role: 'gateway',
    origin: `https://127.0.0.1:${gw.port}`,
    child: gw.child,
  })
  controller.registerReplica({
    replicaId: 'room-worker-0',
    instanceId: 'room-worker-0-inst-1',
    role: 'room-worker',
    host: '127.0.0.1',
    child: worker.child,
  })
  controller.registerReplica({
    replicaId: 'room-worker-1',
    instanceId: 'room-worker-1-inst-2',
    role: 'room-worker',
    host: '127.0.0.1',
    child: staleReplacement.child,
  })

  const configPath = path.join(tempRoot, 'probe-config.json')
  const caPath = path.join(tempRoot, 'ca.pem')
  const tokenPath = path.join(tempRoot, 'token.txt')
  const reportPath = path.join(tempRoot, 'conformance.json')
  await writeFile(configPath, JSON.stringify({
    endpoint: controller.endpoint,
    runId: RUN_ID,
    deploymentSha: SHA,
    timeoutMs: 10_000,
    drainTarget: { replicaId: 'gateway-0', instanceId: 'gateway-0-inst-1' },
    stopTarget: { replicaId: 'room-worker-0', instanceId: 'room-worker-0-inst-1', killSignal: 'SIGKILL' },
    staleStopTarget: { replicaId: 'room-worker-1', instanceId: 'room-worker-1-inst-1' },
  }, null, 2))
  await writeFile(caPath, tls.caPem)
  await writeFile(tokenPath, TOKEN + '\n')

  const result = await new Promise((resolve) => {
    const child = spawn(process.execPath, [
      conformanceCli,
      '--config', configPath,
      '--ca-file', caPath,
      '--token-file', tokenPath,
      '--output', reportPath,
      '--require-all',
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
    let stderr = ''
    child.stderr.on('data', (chunk) => { stderr += chunk })
    child.once('close', (code) => resolve({ code, stderr }))
  })
  assert.equal(result.code, 0, result.stderr)
  const report = JSON.parse(await readFile(reportPath, 'utf8'))
  assert.equal(report.summary.overall, 'passed')
  assert.equal(report.summary.passed, 9)
  assert.equal(report.summary.failed, 0)
  assert.equal(report.controllerEpoch, controller.controllerEpoch)
})

test('reference controller drain delivers room:drain and 1001 attributable by diagnostics', async (t) => {
  const controller = await createReferenceTargetController({
    runId: RUN_ID,
    deploymentSha: SHA,
    token: TOKEN,
    tls: { cert: tls.cert, key: tls.key },
    basePath: '/control',
  })
  t.after(() => controller.close())

  const gw = await spawnChild(t, { role: 'gateway', script: gatewayScript })
  controller.registerReplica({
    replicaId: 'gateway-0',
    instanceId: 'gateway-0-live-1',
    role: 'gateway',
    origin: `https://127.0.0.1:${gw.port}`,
    child: gw.child,
  })

  const clock = makeClock()
  const timeline = createTimeline({ runId: RUN_ID, deploymentSha: SHA, clock })
  const connection = {
    id: 'conn-ref-1',
    clientId: 7,
    roomId: 'room-ref',
    replicaId: 'gateway-0',
    instanceId: 'gateway-0-live-1',
    revision: SHA,
  }
  const socket = new WebSocket(`ws://127.0.0.1:${gw.port}/ws`, { handshakeTimeout: 5_000 })
  t.after(() => { if (socket.readyState === WebSocket.OPEN) socket.terminate() })
  await new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', reject)
  })
  const closed = new Promise((resolve) => {
    socket.on('close', (code, reason) => {
      connection.closedRecorded = true
      timeline.append({
        phase: 'paced',
        event: 'client_closed',
        initiator: 'harness',
        intent: 'gateway_drain',
        actionId: 'drain-ref-1',
        connectionId: connection.id,
        clientId: connection.clientId,
        roomId: connection.roomId,
        replicaId: connection.replicaId,
        instanceId: connection.instanceId,
        revision: connection.revision,
        ...normalizeObservedWsClose(code, reason),
      })
      resolve({ code, reason: reason.toString('utf8') })
    })
  })
  socket.on('message', (raw) => {
    const frame = JSON.parse(String(raw))
    if (frame?.type === 'room:drain') {
      recordGatewayDrainNotice(timeline, { phase: 'paced', frame, connection })
    }
  })

  const lifecycle = createTargetLifecycleController({
    manifest: {
      runId: RUN_ID,
      deploymentSha: SHA,
      controller: { endpoint: controller.endpoint },
    },
    secrets: { controller: { token: TOKEN, caPem: tls.caPem } },
    runContext: { runId: RUN_ID, deploymentSha: SHA },
    clock,
    onOperationEvent: ({ phase, operation, actionId, role, replicaId, instanceId, revision }) => {
      if (operation === 'drainGateway') {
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
      }
    },
  })

  const drainRecord = await lifecycle.drainGateway({
    replicaId: 'gateway-0',
    expectedInstanceId: 'gateway-0-live-1',
    actionId: 'drain-ref-1',
    reason: 'rolling_restart',
  })
  const closeInfo = await closed
  assert.deepEqual(closeInfo, { code: 1001, reason: 'gateway_drain' })
  assert.equal(drainRecord.evidence.causalProof.controllerEpoch, controller.controllerEpoch)

  const report = collectDiagnosticsReport({
    timeline,
    lifecycleEvents: [drainRecord],
    clientClosed: [{ connectionId: connection.id, clientId: connection.clientId, actionId: 'drain-ref-1' }],
    runId: RUN_ID,
    deploymentSha: SHA,
  })
  assert.equal(report.attribution.status, 'passed')
  assert.equal(report.diagnostics.clientClosed.rows[0].classification, 'gateway_drain')
})

test('reference controller handles replace lifecycle, idempotency, confirm hook, and fail-closed guards', async (t) => {
  let spawnedCount = 0
  const controller = await createReferenceTargetController({
    runId: RUN_ID,
    deploymentSha: SHA,
    token: TOKEN,
    tls: { cert: tls.cert, key: tls.key },
    basePath: '/control',
    limits: { ackTimeoutMs: 250 },
    spawnReplica: async ({ replicaId, role }) => {
      const next = await spawnChild(t, { role, script: gatewayScript })
      spawnedCount++
      return {
        instanceId: `${replicaId}-inst-${spawnedCount + 1}`,
        child: next.child,
        ...(role === 'gateway' ? { origin: `https://127.0.0.1:${next.port}` } : { host: '127.0.0.1' }),
      }
    },
    confirmFixture: async (body) => ({ confirmed: true, fixtureId: body.fixtureId }),
  })
  t.after(() => controller.close())

  const gw = await spawnChild(t, { role: 'gateway', script: gatewayScript })
  const silent = await spawnChild(t, { role: 'room-worker', script: silentWorkerScript, withKeeper: false })
  controller.registerReplica({
    replicaId: 'gateway-0',
    instanceId: 'gateway-0-inst-1',
    role: 'gateway',
    origin: `https://127.0.0.1:${gw.port}`,
    child: gw.child,
  })
  controller.registerReplica({
    replicaId: 'room-worker-silent',
    instanceId: 'room-worker-silent-1',
    role: 'room-worker',
    host: '127.0.0.1',
    child: silent.child,
  })

  assert.throws(() => controller.registerReplica({
    replicaId: 'gateway-dup',
    instanceId: 'gateway-0-inst-1',
    role: 'gateway',
    origin: `https://127.0.0.1:${gw.port}`,
    child: gw.child,
  }), (error) => error instanceof ReferenceControllerError && error.code === 'DUPLICATE_INSTANCE')

  assert.equal((await httpsJson(controller.endpoint + '/v1/replicas', { token: null })).status, 401)
  assert.equal((await httpsJson(controller.endpoint + '/v1/replicas', { token: 'wrong-token-value-123456' })).status, 401)
  assert.equal((await httpsJson(controller.endpoint + '/v1/replicas', { method: 'POST' })).status, 405)
  assert.equal((await httpsJson(controller.endpoint + '/v1/actions', { method: 'GET' })).status, 405)
  assert.equal((await httpsJson(controller.endpoint + '/v1/unknown')).status, 404)
  assert.equal((await httpsJson(controller.endpoint + '/v1/actions', { method: 'POST', body: '{bad' })).status, 400)
  assert.equal((await httpsJson(controller.endpoint + '/v1/actions', {
    method: 'POST',
    body: JSON.stringify({ pad: 'x'.repeat(DEFAULT_CONTROLLER_LIMITS.maxBodyBytes + 10) }),
  })).status, 413)

  const confirm = await httpsJson(controller.endpoint + '/v1/staging-fixture/confirm', {
    method: 'POST',
    body: { fixtureId: 'fx-1' },
  })
  assert.equal(confirm.status, 200)
  assert.deepEqual(confirm.json, { confirmed: true, fixtureId: 'fx-1' })

  const activeReplace = await httpsJson(controller.endpoint + '/v1/actions', {
    method: 'POST',
    body: {
      schemaVersion: 1,
      runId: RUN_ID,
      deploymentSha: SHA,
      actionId: 'replace-active-1',
      operation: 'replaceGateway',
      replicaId: 'gateway-0',
      role: 'gateway',
      previousInstanceId: 'gateway-0-inst-1',
    },
  })
  assert.equal(activeReplace.status, 409)
  assert.equal(activeReplace.json.code, 'REPLICA_ACTIVE')

  const silentStop = await httpsJson(controller.endpoint + '/v1/actions', {
    method: 'POST',
    body: {
      schemaVersion: 1,
      runId: RUN_ID,
      deploymentSha: SHA,
      actionId: 'stop-silent-1',
      operation: 'stopWorker',
      replicaId: 'room-worker-silent',
      role: 'room-worker',
      instanceId: 'room-worker-silent-1',
      killSignal: 'SIGKILL',
    },
  })
  assert.equal(silentStop.status, 409)
  assert.equal(silentStop.json.code, 'CAUSAL_ACK_FAILED')

  const mismatchSha = await httpsJson(controller.endpoint + '/v1/actions', {
    method: 'POST',
    body: {
      schemaVersion: 1,
      runId: RUN_ID,
      deploymentSha: OTHER_SHA,
      actionId: 'bad-sha-1',
      operation: 'drainGateway',
      replicaId: 'gateway-0',
      role: 'gateway',
      instanceId: 'gateway-0-inst-1',
    },
  })
  assert.equal(mismatchSha.status, 409)
  assert.equal(mismatchSha.json.code, 'SHA_MISMATCH')

  const drainReq = {
    schemaVersion: 1,
    runId: RUN_ID,
    deploymentSha: SHA,
    actionId: 'drain-gw-seq-1',
    operation: 'drainGateway',
    replicaId: 'gateway-0',
    role: 'gateway',
    instanceId: 'gateway-0-inst-1',
  }
  const [firstDrain, concurrentDrain] = await Promise.all([
    httpsJson(controller.endpoint + '/v1/actions', { method: 'POST', body: drainReq }),
    httpsJson(controller.endpoint + '/v1/actions', {
      method: 'POST',
      body: { ...drainReq, actionId: 'drain-gw-seq-2' },
    }),
  ])
  const statuses = [firstDrain.status, concurrentDrain.status].sort()
  assert.deepEqual(statuses, [200, 409])
  assert.equal([firstDrain, concurrentDrain].find((r) => r.status === 409).json.code, 'ACTION_IN_PROGRESS')

  const replaceReq = {
    schemaVersion: 1,
    runId: RUN_ID,
    deploymentSha: SHA,
    actionId: 'replace-gw-1',
    operation: 'replaceGateway',
    replicaId: 'gateway-0',
    role: 'gateway',
    previousInstanceId: 'gateway-0-inst-1',
  }
  const replaced = await httpsJson(controller.endpoint + '/v1/actions', { method: 'POST', body: replaceReq })
  assert.equal(replaced.status, 200)
  assert.equal(replaced.json.schemaVersion, 1)
  assert.equal(replaced.json.replica.instanceId, 'gateway-0-inst-2')
  assert.equal(replaced.json.replica.active, true)

  const replay = await httpsJson(controller.endpoint + '/v1/actions', {
    method: 'POST',
    body: {
      previousInstanceId: replaceReq.previousInstanceId,
      role: replaceReq.role,
      replicaId: replaceReq.replicaId,
      operation: replaceReq.operation,
      actionId: replaceReq.actionId,
      deploymentSha: replaceReq.deploymentSha,
      runId: replaceReq.runId,
      schemaVersion: replaceReq.schemaVersion,
    },
  })
  assert.equal(replay.status, 200)
  assert.equal(replay.text, replaced.text)

  const conflict = await httpsJson(controller.endpoint + '/v1/actions', {
    method: 'POST',
    body: { ...replaceReq, replicaId: 'other-gw' },
  })
  assert.equal(conflict.status, 409)
  assert.equal(conflict.json.code, 'ACTION_CONFLICT')

  const stale = await httpsJson(controller.endpoint + '/v1/actions', {
    method: 'POST',
    body: { ...replaceReq, actionId: 'replace-gw-stale' },
  })
  assert.equal(stale.status, 409)
  assert.equal(stale.json.code, 'STALE_INSTANCE')
})

test('reference controller leaves confirmFixture and replace unavailable when not configured', async (t) => {
  const controller = await createReferenceTargetController({
    runId: RUN_ID,
    deploymentSha: SHA,
    token: TOKEN,
    tls: { cert: tls.cert, key: tls.key },
  })
  t.after(() => controller.close())
  const worker = await spawnChild(t, { role: 'room-worker', script: gatewayScript })
  controller.registerReplica({
    replicaId: 'room-worker-0',
    instanceId: 'room-worker-0-dead-1',
    role: 'room-worker',
    host: '127.0.0.1',
    child: worker.child,
  })
  assert.equal((await httpsJson(controller.endpoint + '/v1/staging-fixture/confirm', {
    method: 'POST',
    body: { runId: RUN_ID },
  })).status, 404)

  const stopped = await httpsJson(controller.endpoint + '/v1/actions', {
    method: 'POST',
    body: {
      schemaVersion: 1,
      runId: RUN_ID,
      deploymentSha: SHA,
      actionId: 'stop-noreplace-1',
      operation: 'stopWorker',
      replicaId: 'room-worker-0',
      role: 'room-worker',
      instanceId: 'room-worker-0-dead-1',
      killSignal: 'SIGKILL',
    },
  })
  assert.equal(stopped.status, 200)

  const replaceRes = await httpsJson(controller.endpoint + '/v1/actions', {
    method: 'POST',
    body: {
      schemaVersion: 1,
      runId: RUN_ID,
      deploymentSha: SHA,
      actionId: 'replace-noreplace-1',
      operation: 'replaceWorker',
      replicaId: 'room-worker-0',
      role: 'room-worker',
      previousInstanceId: 'room-worker-0-dead-1',
    },
  })
  assert.equal(replaceRes.status, 409)
  assert.equal(replaceRes.json.code, 'REPLACE_UNAVAILABLE')
})
