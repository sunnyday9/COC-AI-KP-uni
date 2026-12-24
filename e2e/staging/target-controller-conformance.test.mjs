import assert from 'node:assert/strict'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { requestChildCausalAck } from './target-causal-ack.mjs'
import {
  ConformanceConfigError,
  runTargetControllerConformance,
} from './target-controller-conformance.mjs'
import {
  TARGET_LIFECYCLE_VERSION,
  TargetLifecycleError,
  createTargetLifecycleBackend,
} from './target-lifecycle.mjs'

const execFileAsync = promisify(execFile)
const PROBE_SCRIPT = fileURLToPath(new URL('./target-controller-conformance.mjs', import.meta.url))
const RUN_ID = 'run-conformance-probe-1'
const SHA = 'c'.repeat(40)
const TOKEN = 'sentinel-conformance-token-9d3a7f'
const GATEWAY_1_ORIGIN = 'https://gateway-1.staging.example.test'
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
  'ROOM_RUNTIME',
]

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
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aikp-conformance-probe-tls-'))
  const openssl = findOpenSsl()
  if (!openssl) return
  try {
    runOpenSsl(openssl, ['version'])
  } catch {
    return
  }
  runOpenSsl(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-subj', '/CN=AIKP Conformance Test CA', '-keyout', 'ca.key', '-out', 'ca.pem',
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
    caPath: path.join(tempRoot, 'ca.pem'),
    caPem: await readFile(path.join(tempRoot, 'ca.pem'), 'utf8'),
    serverCert: await readFile(path.join(tempRoot, 'server.pem')),
    serverKey: await readFile(path.join(tempRoot, 'server.key')),
  }
})

after(async () => {
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true })
})

function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
  return '{' + Object.keys(value).sort()
    .map((key) => JSON.stringify(key) + ':' + stableJson(value[key])).join(',') + '}'
}

function sendJson(res, body, status = 200) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  })
  res.end(payload)
}

function gatewayView(startedAt) {
  return {
    replicaId: 'gateway-1',
    instanceId: 'gateway-1-instance-1',
    role: 'gateway',
    revision: SHA,
    origin: GATEWAY_1_ORIGIN,
    ready: true,
    active: true,
    startedAt,
    readyAt: startedAt,
    pid: 5101,
  }
}

function workerView(index, startedAt) {
  return {
    replicaId: `room-worker-${index}`,
    instanceId: `room-worker-${index}-instance-1`,
    role: 'room-worker',
    revision: SHA,
    host: '127.0.0.1',
    ready: true,
    active: true,
    startedAt,
    readyAt: startedAt,
    pid: 5200 + index,
  }
}

function startMockCausalChild(t) {
  const keeperUrl = new URL('./keeper.mjs', import.meta.url).href
  const script = `await import(${JSON.stringify(keeperUrl)}); process.send({ type: 'keeper:ready' }); setInterval(() => {}, 1000)`
  const env = { ...process.env, AIKP_SYNTHETIC_CHILD: '1', MOCK_AI: '1', AIKP_FIXTURE_SEED: '126', AIKP_TARGET_CAUSAL_ACK: '1' }
  for (const key of STRIPPED_ENV_KEYS) {
    delete env[key]
  }
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', script], {
    env,
    stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    windowsHide: true,
  })
  const exited = new Promise((resolve) => {
    child.once('exit', resolve)
    child.once('error', resolve)
  })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill('SIGKILL') } catch {}
    }
    await exited
  })
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Mock keeper child did not become ready')), 15_000)
    const onMessage = (message) => {
      if (message?.type === 'keeper:ready') {
        clearTimeout(timer)
        child.off('message', onMessage)
        child.off('exit', onExit)
        resolve()
      }
    }
    const onExit = (code, signal) => {
      clearTimeout(timer)
      child.off('message', onMessage)
      reject(new Error(`Mock keeper child exited early (${code}/${signal})`))
    }
    child.on('message', onMessage)
    child.once('exit', onExit)
  })
  return { child, ready, exited }
}

async function startHttpsServer(t, handler) {
  const server = https.createServer({
    cert: tls.serverCert,
    key: tls.serverKey,
    minVersion: 'TLSv1.2',
  }, (req, res) => {
    res.on('error', () => {})
    req.on('error', () => {})
    const chunks = []
    req.on('data', (chunk) => chunks.push(chunk))
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8')
      let json
      if (raw) {
        try { json = JSON.parse(raw) } catch { json = undefined }
      }
      Promise.resolve(handler({ method: req.method, url: req.url, headers: req.headers, json }, res)).catch(() => {
        if (!res.headersSent) res.writeHead(500)
        if (!res.writableEnded) res.end()
      })
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
    await new Promise((resolve) => server.close(() => resolve()))
  })
  const address = server.address()
  return {
    endpoint: `https://127.0.0.1:${address.port}/control`,
    origin: `https://127.0.0.1:${address.port}`,
  }
}

async function startMockV2Controller(t, mode = 'compliant', advanceClock = () => {}) {
  const remoteSkewMs = -25
  const opDelayMs = 20
  const startedAt = new Date(Date.now() - 5000).toISOString()
  const gwChild = startMockCausalChild(t)
  const rwLiveChild = startMockCausalChild(t)
  const rwReplacementChild = startMockCausalChild(t)
  await Promise.all([gwChild.ready, rwLiveChild.ready, rwReplacementChild.ready])

  const controllerEpoch = randomUUID()
  let seq = 0
  let stopEpochOverride = null
  const actions = new Map()
  const actionRequests = []
  const replacement = { ...workerView(1, startedAt), instanceId: 'room-worker-1-instance-2' }
  const replicas = [gatewayView(startedAt), workerView(0, startedAt), replacement]
  const children = new Map([
    ['gateway-1', gwChild],
    ['room-worker-0', rwLiveChild],
    ['room-worker-1', rwReplacementChild],
  ])

  const server = await startHttpsServer(t, async (entry, res) => {
    if (entry.headers.authorization !== 'Bearer ' + TOKEN) {
      sendJson(res, { code: 'UNAUTHORIZED', leaked: TOKEN }, 401)
      return
    }
    if (entry.method === 'GET' && entry.url === '/control/v1/replicas') {
      sendJson(res, {
        schemaVersion: TARGET_LIFECYCLE_VERSION,
        runId: RUN_ID,
        deploymentSha: SHA,
        generatedAt: new Date(Date.now() + remoteSkewMs).toISOString(),
        replicas,
      })
      return
    }
    if (entry.method !== 'POST' || entry.url !== '/control/v1/actions') {
      sendJson(res, { code: 'NOT_FOUND' }, 404)
      return
    }
    const request = entry.json
    actionRequests.push(request)
    const acceptedMs = Date.now()
    if (actions.has(request.actionId)) {
      const cached = actions.get(request.actionId)
      const same = stableJson(cached.request) === stableJson(request)
      if (!same) {
        if (mode === 'conflict-returns-200') {
          sendJson(res, cached.body, 200)
          return
        }
        sendJson(res, { code: 'ACTION_CONFLICT' }, 409)
        return
      }
      if (mode === 'mutated-replay') {
        const mutatedChallenge = randomUUID()
        const mutated = structuredClone(cached.body)
        mutated.causalProof.challengeId = mutatedChallenge
        mutated.causalProof.acknowledgement.challengeId = mutatedChallenge
        sendJson(res, mutated, 200)
        return
      }
      if (mode === 'replay-inconsistent-instance') {
        const mutated = structuredClone(cached.body)
        mutated.replica.instanceId += '-different'
        sendJson(res, mutated, 200)
        return
      }
      sendJson(res, Object.fromEntries(Object.entries(cached.body).reverse()), cached.status)
      return
    }

    const index = replicas.findIndex((item) => item.replicaId === request.replicaId)
    const replica = replicas[index]
    if (
      (mode === 'stale-accepted' && replica?.replicaId === replacement.replicaId && request.instanceId !== replica.instanceId) ||
      (mode === 'already-exited-accepted' && replica?.active === false && request.instanceId === replica.instanceId)
    ) {
      sendJson(res, { exit: { exited: true, exitedAt: new Date(acceptedMs + remoteSkewMs).toISOString() } }, 200)
      return
    }
    if (!replica || replica.role !== request.role || replica.instanceId !== request.instanceId || !replica.active) {
      sendJson(res, { code: 'REPLICA_CONFLICT' }, 409)
      return
    }

    if (mode === 'v1-only') {
      const exitedAt = new Date(acceptedMs + opDelayMs).toISOString()
      const updated = { ...replica, active: false, ready: false, exitedAt, signal: request.killSignal ?? 'SIGTERM' }
      replicas[index] = updated
      const body = {
        schemaVersion: 1,
        runId: RUN_ID,
        deploymentSha: SHA,
        actionId: request.actionId,
        operation: request.operation,
        replica: updated,
        exit: { exited: true, exitedAt, signal: updated.signal },
      }
      actions.set(request.actionId, { request, status: 200, body })
      sendJson(res, body, 200)
      return
    }

    const acceptedSeq = ++seq
    const challengeId = randomUUID()
    const target = children.get(replica.replicaId)
    let ack
    try {
      ack = await requestChildCausalAck({
        child: target.child,
        runId: RUN_ID,
        actionId: request.actionId,
        replicaId: request.replicaId,
        instanceId: request.instanceId,
        challengeId,
        controllerEpoch,
        timeoutMs: 2000,
      })
    } catch (error) {
      sendJson(res, { code: error.code ?? 'CAUSAL_ACK_FAILED' }, 409)
      return
    }
    const ackSeq = ++seq
    await new Promise((resolve) => setTimeout(resolve, opDelayMs))
    if (target.child.exitCode === null && target.child.signalCode === null) {
      target.child.kill(request.killSignal ?? 'SIGTERM')
    }
    await target.exited
    advanceClock(opDelayMs)
    const exitObservedSeq = ++seq
    const exitedAt = new Date(acceptedMs + opDelayMs + remoteSkewMs).toISOString()
    const updated = { ...replica, active: false, ready: false, exitedAt, signal: request.killSignal ?? 'SIGTERM' }
    replicas[index] = updated
    let epoch = ack.controllerEpoch
    let proofExitedAt = exitedAt
    let proofAcceptedSeq = acceptedSeq
    if (mode === 'bad-exited-at' && request.operation === 'drainGateway') {
      proofExitedAt = new Date(Date.parse(exitedAt) + 1).toISOString()
    }
    if (mode === 'bad-seq-order' && request.operation === 'drainGateway') {
      proofAcceptedSeq = ackSeq
    }
    if (mode === 'bad-epoch-drift' && request.operation === 'stopWorker') {
      stopEpochOverride ??= randomUUID()
      epoch = stopEpochOverride
    }
    const causalProof = {
      schemaVersion: 1,
      kind: 'child-ipc-ack',
      controllerEpoch: epoch,
      request,
      challengeId: ack.challengeId,
      acceptedSeq: proofAcceptedSeq,
      acknowledgement: {
        seq: ackSeq,
        challengeId: ack.challengeId,
        controllerEpoch: epoch,
        runId: ack.runId,
        actionId: ack.actionId,
        replicaId: ack.replicaId,
        instanceId: ack.instanceId,
      },
      exitObservedSeq,
      exitedAt: proofExitedAt,
    }
    const body = {
      schemaVersion: 2,
      runId: RUN_ID,
      deploymentSha: SHA,
      actionId: request.actionId,
      operation: request.operation,
      replica: updated,
      exit: { exited: true, exitedAt, signal: updated.signal },
      causalProof,
    }
    actions.set(request.actionId, { request, status: 200, body })
    sendJson(res, body, 200)
  })

  return {
    endpoint: server.endpoint,
    origin: server.origin,
    controllerEpoch,
    startedAt,
    actionRequests,
  }
}

function baseTargets(prefix) {
  return {
    drainTarget: {
      replicaId: 'gateway-1',
      instanceId: 'gateway-1-instance-1',
      actionId: `${prefix}-drain`,
      reason: 'probe-drain',
    },
    stopTarget: {
      replicaId: 'room-worker-0',
      instanceId: 'room-worker-0-instance-1',
      actionId: `${prefix}-stop`,
      killSignal: 'SIGKILL',
    },
    staleStopTarget: {
      replicaId: 'room-worker-1',
      instanceId: 'room-worker-1-instance-1',
      actionId: `${prefix}-stale`,
      killSignal: 'SIGTERM',
    },
  }
}

async function runCliSubprocess(args, env = {}) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [PROBE_SCRIPT, ...args], {
      env: { ...process.env, ...env },
      windowsHide: true,
    })
    return { code: 0, stdout, stderr }
  } catch (error) {
    return { code: error.code, stdout: error.stdout ?? '', stderr: error.stderr ?? '' }
  }
}

function checkById(report, id) {
  return report.checks.find((entry) => entry.id === id)
}

test('compliant v2 mock passes library probe and CLI without leaking token', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const libMock = await startMockV2Controller(t, 'compliant', (ms) => t.mock.timers.tick(ms))
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const report = await runTargetControllerConformance({
    endpoint: libMock.endpoint,
    token: TOKEN,
    caPem: tls.caPem,
    runId: RUN_ID,
    deploymentSha: SHA,
    startedAt: libMock.startedAt,
    timeoutMs: 5000,
    requireAll: true,
    ...baseTargets('lib-pass'),
  }).finally(() => t.mock.timers.reset())
  assert.equal(report.schemaVersion, 1)
  assert.equal(report.scope, 'target-controller-v2-conformance')
  assert.equal(report.endpointOrigin, libMock.origin)
  assert.equal(report.controllerEpoch, libMock.controllerEpoch)
  assert.equal(report.summary.overall, 'passed')
  assert.equal(report.summary.failed, 0)
  assert.equal(report.summary.skipped, 0)
  assert.equal(report.summary.passed, 9)
  assert.equal(checkById(report, 'v2_stale_exit_rejected').httpStatus, 409)
  assert.equal(checkById(report, 'v2_already_exited_rejected').httpStatus, 409)
  const staleRequests = libMock.actionRequests.filter((request) => request.replicaId === 'room-worker-1')
  assert.deepEqual(staleRequests.map((request) => request.instanceId), ['room-worker-1-instance-1'])
  const stoppedRequests = libMock.actionRequests.filter((request) => request.replicaId === 'room-worker-0')
  assert.equal(new Set(stoppedRequests.map((request) => request.actionId)).size, 2)
  assert.ok(stoppedRequests.every((request) => request.instanceId === 'room-worker-0-instance-1'))
  assert.match(report.notice, /loopback mock verifies probe logic only/i)
  const drainCheck = checkById(report, 'v2_drain_causal_proof')
  const stopCheck = checkById(report, 'v2_stop_causal_proof')
  assert.equal(drainCheck.observedSkewMs, -5)
  assert.equal(stopCheck.observedSkewMs, -5)
  assert.equal(JSON.stringify(report).includes(TOKEN), false)

  const cliMock = await startMockV2Controller(t, 'compliant')
  const workDir = await mkdtemp(path.join(tempRoot, 'cli-pass-'))
  const configPath = path.join(workDir, 'probe.json')
  const tokenPath = path.join(workDir, 'controller.token')
  const outputPath = path.join(workDir, 'report.json')
  await writeFile(configPath, JSON.stringify({
    endpoint: cliMock.endpoint,
    runId: RUN_ID,
    deploymentSha: SHA,
    startedAt: cliMock.startedAt,
    timeoutMs: 5000,
    ...baseTargets('cli-pass'),
  }))
  await writeFile(tokenPath, TOKEN + '\n')

  const result = await runCliSubprocess([
    '--config', configPath,
    '--ca-file', tls.caPath,
    '--token-file', tokenPath,
    '--output', outputPath,
    '--require-all',
  ], { AIKP_CONTROLLER_TOKEN: '' })
  assert.equal(result.code, 0)
  assert.equal(result.stdout.includes(TOKEN), false)
  assert.equal(result.stderr.includes(TOKEN), false)
  const fileText = await readFile(outputPath, 'utf8')
  assert.equal(fileText.includes(TOKEN), false)
  assert.equal(fileText, result.stdout)
  const parsed = JSON.parse(fileText)
  assert.equal(parsed.summary.overall, 'passed')
  assert.equal(parsed.summary.failed, 0)
  assert.equal(parsed.summary.skipped, 0)
  assert.equal(parsed.controllerEpoch, cliMock.controllerEpoch)
})

test('v1-only mock fails live v2 checks with CONTROLLER_V2_REQUIRED and CLI exits 1', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const mock = await startMockV2Controller(t, 'v1-only')
  const workDir = await mkdtemp(path.join(tempRoot, 'cli-v1-'))
  const configPath = path.join(workDir, 'probe.json')
  const tokenPath = path.join(workDir, 'controller.token')
  await writeFile(configPath, JSON.stringify({
    endpoint: mock.endpoint,
    runId: RUN_ID,
    deploymentSha: SHA,
    startedAt: mock.startedAt,
    ...baseTargets('v1'),
  }))
  await writeFile(tokenPath, TOKEN)

  const result = await runCliSubprocess([
    '--config', configPath,
    '--ca-file', tls.caPath,
    '--token-file', tokenPath,
    '--require-all',
  ])
  assert.equal(result.code, 1)
  assert.equal(result.stdout.includes(TOKEN), false)
  const report = JSON.parse(result.stdout)
  assert.equal(report.summary.overall, 'failed')
  assert.equal(checkById(report, 'v2_drain_causal_proof').code, 'CONTROLLER_V2_REQUIRED')
  assert.equal(checkById(report, 'v2_stop_causal_proof').code, 'CONTROLLER_V2_REQUIRED')
  assert.equal(checkById(report, 'v2_drain_replay_idempotent').status, 'skipped')
  assert.equal(checkById(report, 'v2_stop_replay_idempotent').status, 'skipped')
})

test('stale-accepted mock fails v2_stale_exit_rejected with STALE_EXIT_ACCEPTED and CLI exits 1', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const mock = await startMockV2Controller(t, 'stale-accepted')
  const workDir = await mkdtemp(path.join(tempRoot, 'cli-stale-'))
  const configPath = path.join(workDir, 'probe.json')
  const tokenPath = path.join(workDir, 'controller.token')
  await writeFile(configPath, JSON.stringify({
    endpoint: mock.endpoint,
    runId: RUN_ID,
    deploymentSha: SHA,
    startedAt: mock.startedAt,
    ...baseTargets('stale'),
  }))
  await writeFile(tokenPath, TOKEN)

  const result = await runCliSubprocess([
    '--config', configPath,
    '--ca-file', tls.caPath,
    '--token-file', tokenPath,
  ])
  assert.equal(result.code, 1)
  assert.equal(result.stdout.includes(TOKEN), false)
  const report = JSON.parse(result.stdout)
  assert.equal(report.summary.overall, 'failed')
  assert.equal(checkById(report, 'v2_stale_exit_rejected').code, 'STALE_EXIT_ACCEPTED')
})

test('mutated-replay mock fails v2_drain_replay_idempotent', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const mock = await startMockV2Controller(t, 'mutated-replay')
  const report = await runTargetControllerConformance({
    endpoint: mock.endpoint,
    token: TOKEN,
    caPem: tls.caPem,
    runId: RUN_ID,
    deploymentSha: SHA,
    startedAt: mock.startedAt,
    ...baseTargets('mutated'),
  })
  assert.equal(report.summary.overall, 'failed')
  assert.equal(checkById(report, 'v2_drain_replay_idempotent').code, 'REPLAY_PROOF_MUTATED')
})

test('a current instance ID is never sent as the stale fixture', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const mock = await startMockV2Controller(t)
  const targets = baseTargets('stale-current-id')
  targets.staleStopTarget.instanceId = 'room-worker-1-instance-2'
  const report = await runTargetControllerConformance({
    endpoint: mock.endpoint, token: TOKEN, caPem: tls.caPem, runId: RUN_ID, deploymentSha: SHA,
    startedAt: mock.startedAt, requireAll: true, ...targets,
  })
  assert.equal(checkById(report, 'inventory_v1').code, 'TARGET_INSTANCE_NOT_STALE')
  assert.equal(mock.actionRequests.length, 0)
})

test('accepting a new action for the worker just stopped fails the already-exited check', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const mock = await startMockV2Controller(t, 'already-exited-accepted')
  const report = await runTargetControllerConformance({
    endpoint: mock.endpoint, token: TOKEN, caPem: tls.caPem, runId: RUN_ID, deploymentSha: SHA,
    startedAt: mock.startedAt, requireAll: true, ...baseTargets('already-exited'),
  })
  assert.equal(report.summary.overall, 'failed')
  assert.equal(checkById(report, 'v2_already_exited_rejected').code, 'ALREADY_EXITED_ACCEPTED')
  assert.equal(checkById(report, 'v2_stale_exit_rejected').httpStatus, 409)
})

test('conflict-returns-200 mock fails both replay conflict checks', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const mock = await startMockV2Controller(t, 'conflict-returns-200')
  const report = await runTargetControllerConformance({
    endpoint: mock.endpoint,
    token: TOKEN,
    caPem: tls.caPem,
    runId: RUN_ID,
    deploymentSha: SHA,
    startedAt: mock.startedAt,
    ...baseTargets('conflict'),
  })
  assert.equal(report.summary.overall, 'failed')
  assert.equal(checkById(report, 'v2_drain_replay_conflict').code, 'CONFLICT_ACCEPTED')
  assert.equal(checkById(report, 'v2_stop_replay_conflict').code, 'CONFLICT_ACCEPTED')
})

test('an unchanged proof cannot justify a replay for a different replica instance', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const mock = await startMockV2Controller(t, 'replay-inconsistent-instance')
  const report = await runTargetControllerConformance({
    endpoint: mock.endpoint,
    token: TOKEN,
    caPem: tls.caPem,
    runId: RUN_ID,
    deploymentSha: SHA,
    startedAt: mock.startedAt,
    requireAll: true,
    ...baseTargets('replay-mismatch'),
  })
  assert.equal(report.summary.overall, 'failed')
  for (const id of ['v2_drain_replay_idempotent', 'v2_stop_replay_idempotent']) {
    assert.equal(checkById(report, id).code, 'REPLAY_ENVELOPE_MISMATCH')
  }
})

test('inventory timeout bounds a response that is still arriving', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const server = await startHttpsServer(t, (_, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{')
    const chunks = setInterval(() => res.write(' '), 25)
    const end = setTimeout(() => res.end(JSON.stringify({
      schemaVersion: 1, runId: RUN_ID, deploymentSha: SHA, replicas: [],
    }).slice(1)), 900)
    res.once('close', () => { clearInterval(chunks); clearTimeout(end) })
  })
  const report = await runTargetControllerConformance({
    endpoint: server.endpoint, token: TOKEN, caPem: tls.caPem,
    runId: RUN_ID, deploymentSha: SHA, timeoutMs: 400,
  })
  assert.equal(checkById(report, 'inventory_v1').code, 'REQUEST_TIMEOUT')
})

test('invalid causal proofs fail v2 exit checks', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const cases = [
    ['bad-exited-at', 'v2_drain_causal_proof', 'EXITED_AT_MISMATCH'],
    ['bad-seq-order', 'v2_drain_causal_proof', 'CAUSAL_PROOF_INVALID'],
    ['bad-epoch-drift', 'v2_stop_causal_proof', 'CONTROLLER_EPOCH_MISMATCH'],
  ]
  for (const [mode, checkId, expectedCode] of cases) {
    const mock = await startMockV2Controller(t, mode)
    const report = await runTargetControllerConformance({
      endpoint: mock.endpoint,
      token: TOKEN,
      caPem: tls.caPem,
      runId: RUN_ID,
      deploymentSha: SHA,
      startedAt: mock.startedAt,
      ...baseTargets(mode),
    })
    assert.equal(report.summary.overall, 'failed', mode)
    assert.equal(checkById(report, checkId).code, expectedCode, mode)
  }
})

test('CLI exits 2 on invalid arguments, plaintext endpoint, missing token, or invalid CA', async (t) => {
  const workDir = await mkdtemp(path.join(tempRoot, 'cli-invalid-'))
  const httpConfigPath = path.join(workDir, 'http.json')
  const httpsConfigPath = path.join(workDir, 'https.json')
  const badCaPath = path.join(workDir, 'bad-ca.pem')
  const tokenPath = path.join(workDir, 'token.txt')
  await writeFile(httpConfigPath, JSON.stringify({
    endpoint: 'http://127.0.0.1:9999/control',
    runId: RUN_ID,
    deploymentSha: SHA,
  }))
  await writeFile(httpsConfigPath, JSON.stringify({
    endpoint: 'https://127.0.0.1:9999/control',
    runId: RUN_ID,
    deploymentSha: SHA,
  }))
  await writeFile(badCaPath, 'not a certificate\n')
  await writeFile(tokenPath, TOKEN)

  const cases = [
    ['missing-config', []],
    ['disallowed-token-flag', ['--config', httpsConfigPath, '--token', TOKEN]],
    ['plaintext-http', ['--config', httpConfigPath, '--token-file', tokenPath]],
    ['missing-token', ['--config', httpsConfigPath]],
    ['invalid-ca', ['--config', httpsConfigPath, '--token-file', tokenPath, '--ca-file', badCaPath]],
  ]
  for (const [label, args] of cases) {
    const result = await runCliSubprocess(args, { AIKP_CONTROLLER_TOKEN: '' })
    assert.equal(result.code, 2, label)
    assert.equal(result.stdout.includes(TOKEN), false, label)
    assert.equal(result.stderr.includes(TOKEN), false, label)
    const parsed = JSON.parse(result.stderr)
    assert.equal(parsed.valid, false, label)
  }

  await assert.rejects(
    runTargetControllerConformance({
      endpoint: 'http://127.0.0.1:9999/control',
      token: TOKEN,
      runId: RUN_ID,
      deploymentSha: SHA,
    }),
    ConformanceConfigError,
  )
})

test('createTargetLifecycleBackend stopReplica rejects SIGINT', async () => {
  const backend = createTargetLifecycleBackend({
    manifest: {
      runId: RUN_ID,
      deploymentSha: SHA,
      controller: { endpoint: 'https://127.0.0.1:9999/control' },
    },
    secrets: { controller: { token: TOKEN } },
  })
  await assert.rejects(
    backend.stopReplica({
      context: { runId: RUN_ID, deploymentSha: SHA },
      replica: {
        replicaId: 'room-worker-0',
        instanceId: 'room-worker-0-instance-1',
        role: 'room-worker',
      },
      actionId: 'stop-sigint-check',
      killSignal: 'SIGINT',
    }),
    (error) => error instanceof TargetLifecycleError && error.code === 'TARGET_LIFECYCLE_REQUEST_INVALID',
  )
})
