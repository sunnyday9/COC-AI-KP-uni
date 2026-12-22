import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { after, before, test } from 'node:test'

import { LifecycleError } from './lifecycle.mjs'
import { requestChildCausalAck } from './target-causal-ack.mjs'
import { hasTargetExitProof, targetExitRequestFromRecord, validTargetExitProof } from './target-causal-proof.mjs'
import {
  TARGET_LIFECYCLE_PATHS,
  TARGET_LIFECYCLE_VERSION,
  TargetLifecycleError,
  createTargetLifecycleBackend,
  createTargetLifecycleController,
} from './target-lifecycle.mjs'

const RUN_ID = 'run-target-lifecycle-1'
const SHA = 'b'.repeat(40)
const CONTEXT = Object.freeze({
  runId: RUN_ID, deploymentSha: SHA, startedAt: '2026-12-19T00:00:00.000Z',
})
const TOKEN = 'sentinel-controller-token-4f8e2c'
const GATEWAY_0_ORIGIN = 'https://gateway-0.staging.example.test'
const GATEWAY_1_ORIGIN = 'https://gateway-1.staging.example.test'

function makeClock(iso = '2026-12-19T00:00:02.000Z') {
  let currentMs = Date.parse(iso)
  return {
    now: () => currentMs,
    isoNow: () => new Date(currentMs).toISOString(),
    set(value) {
      currentMs = Date.parse(value)
    },
  }
}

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
      cwd: tempRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
  } catch (error) {
    const detail = typeof error.stderr === 'string' && error.stderr ? error.stderr.trim() : error.message
    throw new Error('openssl failed: ' + detail)
  }
}

before(async () => {
  tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aikp-target-lifecycle-tls-'))
  const openssl = findOpenSsl()
  if (!openssl) return
  try {
    runOpenSsl(openssl, ['version'])
  } catch {
    return
  }
  runOpenSsl(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-subj', '/CN=AIKP Test CA', '-keyout', 'ca.key', '-out', 'ca.pem',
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
  runOpenSsl(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
    '-subj', '/CN=AIKP Other CA', '-keyout', 'other-ca.key', '-out', 'other-ca.pem',
    '-addext', 'basicConstraints=critical,CA:TRUE',
    '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
  ])
  tls = {
    caPem: await readFile(path.join(tempRoot, 'ca.pem'), 'utf8'),
    otherCaPem: await readFile(path.join(tempRoot, 'other-ca.pem'), 'utf8'),
    serverCert: await readFile(path.join(tempRoot, 'server.pem')),
    serverKey: await readFile(path.join(tempRoot, 'server.key')),
    leafPem: await readFile(path.join(tempRoot, 'server.pem'), 'utf8'),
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

function gatewayView(index, overrides = {}) {
  return {
    replicaId: 'gateway-' + index,
    instanceId: 'gateway-' + index + '-instance-1',
    role: 'gateway',
    revision: SHA,
    origin: index === 0 ? GATEWAY_0_ORIGIN : GATEWAY_1_ORIGIN,
    ready: true,
    active: true,
    startedAt: '2026-12-19T00:00:00.000Z',
    readyAt: '2026-12-19T00:00:01.000Z',
    pid: 4100 + index,
    ...overrides,
  }
}

function workerView(role = 'room-worker', index = 0, overrides = {}) {
  const prefix = role === 'room-worker' ? 'room-worker' : 'prep-worker'
  return {
    replicaId: prefix + '-' + index,
    instanceId: prefix + '-' + index + '-instance-1',
    role,
    revision: SHA,
    host: '127.0.0.1',
    ready: true,
    active: true,
    startedAt: '2026-12-19T00:00:00.000Z',
    readyAt: '2026-12-19T00:00:01.000Z',
    pid: 4200 + index,
    ...overrides,
  }
}

function envelope(replicas = [gatewayView(0), gatewayView(1), workerView()]) {
  return {
    schemaVersion: TARGET_LIFECYCLE_VERSION,
    runId: RUN_ID,
    deploymentSha: SHA,
    generatedAt: '2026-12-19T00:00:02.000Z',
    replicas,
  }
}

function manifest(endpoint) {
  return { runId: RUN_ID, deploymentSha: SHA, controller: { endpoint } }
}

function controllerSecrets(overrides = {}) {
  return { controller: { token: TOKEN, caPem: tls.caPem, ...overrides } }
}

function sendJson(res, body, status = 200, headers = {}) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
    ...headers,
  })
  res.end(payload)
}

async function startController(handler) {
  const requests = []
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
        try {
          json = JSON.parse(raw)
        } catch {
          json = undefined
        }
      }
      const entry = { method: req.method, url: req.url, headers: { ...req.headers }, raw, json }
      requests.push(entry)
      try {
        Promise.resolve(handler(entry, res, req)).catch(() => {
          if (!res.headersSent) res.writeHead(500)
          if (!res.writableEnded) res.end()
        })
      } catch {
        if (!res.headersSent) res.writeHead(500)
        if (!res.writableEnded) res.end()
      }
    })
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const address = server.address()
  const origin = 'https://127.0.0.1:' + address.port
  return {
    origin,
    endpoint: origin + '/control',
    port: address.port,
    requests,
    server,
    async close() {
      if (typeof server.closeAllConnections === 'function') server.closeAllConnections()
      await new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

function createFakeController() {
  const state = {
    replicas: [
      gatewayView(0),
      gatewayView(1),
      workerView('room-worker', 0),
      workerView('preparation-worker', 0),
    ],
    actions: new Map(),
    posts: [],
    sequence: 0,
    overrideStatus: null,
    overrideBody: undefined,
  }

  function findReplica(replicaId) {
    return state.replicas.find((entry) => entry.replicaId === replicaId)
  }

  function replaceReplica(replica) {
    state.sequence++
    const readyAt = '2026-12-19T00:00:' + String(32 + state.sequence).padStart(2, '0') + '.000Z'
    const next = {
      ...replica,
      instanceId: replica.replicaId + '-instance-new-' + state.sequence,
      active: true,
      ready: true,
      readyAt,
    }
    delete next.exitedAt
    delete next.exitCode
    delete next.signal
    state.replicas[state.replicas.indexOf(replica)] = next
    return next
  }

  function handleAction(request) {
    if (request.operation === 'drainGateway') {
      const replica = findReplica(request.replicaId)
      if (!replica || replica.role !== request.role || replica.instanceId !== request.instanceId) {
        return { status: 409, body: { code: 'CONFLICT' } }
      }
      const exitedAt = '2026-12-19T00:00:30.000Z'
      const updated = { ...replica, active: false, ready: false, exitedAt, exitCode: 0, signal: 'SIGTERM' }
      state.replicas[state.replicas.indexOf(replica)] = updated
      return {
        status: 200,
        body: {
          schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
          actionId: request.actionId, operation: request.operation, replica: updated,
          exit: { exited: true, exitCode: 0, signal: 'SIGTERM', exitedAt },
        },
      }
    }
    if (request.operation === 'stopWorker') {
      const replica = findReplica(request.replicaId)
      if (!replica || replica.role !== request.role || replica.instanceId !== request.instanceId) {
        return { status: 409, body: { code: 'CONFLICT' } }
      }
      const exitedAt = '2026-12-19T00:00:31.000Z'
      const updated = { ...replica, active: false, ready: false, exitedAt, signal: request.killSignal }
      state.replicas[state.replicas.indexOf(replica)] = updated
      return {
        status: 200,
        body: {
          schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
          actionId: request.actionId, operation: request.operation, replica: updated,
          exit: { exited: true, signal: request.killSignal, exitedAt },
        },
      }
    }
    if (request.operation === 'replaceGateway' || request.operation === 'replaceWorker') {
      const replica = findReplica(request.replicaId)
      if (!replica || replica.role !== request.role || replica.instanceId !== request.previousInstanceId) {
        return { status: 409, body: { code: 'CONFLICT' } }
      }
      if (replica.active) return { status: 409, body: { code: 'PREVIOUS_INSTANCE_LIVE' } }
      const replacement = replaceReplica(replica)
      return {
        status: 200,
        body: {
          schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
          actionId: request.actionId, operation: request.operation,
          replica: replacement, readyAt: replacement.readyAt,
        },
      }
    }
    return { status: 400, body: { code: 'UNKNOWN_OPERATION' } }
  }

  function handler(entry, res) {
    if (entry.method === 'GET' && entry.url === '/control' + TARGET_LIFECYCLE_PATHS.replicas) {
      sendJson(res, envelope(state.replicas.map((replica) => ({ ...replica }))))
      return
    }
    if (entry.method === 'POST' && entry.url === '/control' + TARGET_LIFECYCLE_PATHS.actions) {
      state.posts.push(entry)
      if (entry.headers.authorization !== 'Bearer ' + TOKEN) {
        sendJson(res, { code: 'UNAUTHORIZED' }, 401)
        return
      }
      if (state.overrideStatus !== null) {
        sendJson(res, state.overrideBody ?? { code: 'OVERRIDE' }, state.overrideStatus)
        return
      }
      const request = entry.json
      if (!request || typeof request !== 'object') {
        sendJson(res, { code: 'BAD_REQUEST' }, 400)
        return
      }
      const existing = state.actions.get(request.actionId)
      if (existing) {
        if (stableJson(existing.request) !== stableJson(request)) {
          sendJson(res, { code: 'ACTION_CONFLICT' }, 409)
          return
        }
        sendJson(res, existing.response.body, existing.response.status)
        return
      }
      const response = handleAction(request)
      if (response.status === 200) {
        state.actions.set(request.actionId, { request: { ...request }, response })
      }
      sendJson(res, response.body, response.status)
      return
    }
    sendJson(res, { code: 'NOT_FOUND' }, 404)
  }

  return { state, handler }
}

test('fails closed on insecure controller endpoints, invalid secrets, and mismatched run context', async () => {
  const good = 'https://controller.staging.example.test/control'
  for (const endpoint of [
    'http://controller.staging.example.test/control',
    'https://user:pass@controller.staging.example.test/control',
    'https://controller.staging.example.test/control?x=1',
    'https://controller.staging.example.test/control#x',
  ]) {
    assert.throws(() => createTargetLifecycleBackend({
      manifest: manifest(endpoint), secrets: { controller: { token: TOKEN } },
    }), (error) => error instanceof TargetLifecycleError &&
      error.code === 'TARGET_LIFECYCLE_CONFIG_INVALID' && error.field === 'manifest.controller.endpoint')
  }
  assert.throws(() => createTargetLifecycleBackend({
    manifest: { ...manifest(good), runId: 'bad run id' }, secrets: { controller: { token: TOKEN } },
  }), (error) => error.code === 'TARGET_LIFECYCLE_CONFIG_INVALID' && error.field === 'manifest')
  assert.throws(() => createTargetLifecycleBackend({
    manifest: { ...manifest(good), deploymentSha: '0'.repeat(40) },
    secrets: { controller: { token: TOKEN } },
  }), (error) => error.code === 'TARGET_LIFECYCLE_CONFIG_INVALID')
  for (const token of ['', 'line\nbreak', 'x'.repeat(8193)]) {
    assert.throws(() => createTargetLifecycleBackend({
      manifest: manifest(good), secrets: { controller: { token } },
    }), (error) => error.code === 'TARGET_LIFECYCLE_SECRET_INVALID' &&
      error.field === 'secrets.controller.token')
  }
  assert.throws(() => createTargetLifecycleController({
    manifest: manifest(good), secrets: { controller: { token: TOKEN } },
  }), (error) => error instanceof TargetLifecycleError &&
    error.code === 'TARGET_LIFECYCLE_CONFIG_INVALID' && error.field === 'runContext')

  const backend = createTargetLifecycleBackend({
    manifest: manifest(good), secrets: { controller: { token: TOKEN } },
  })
  await assert.rejects(backend.listReplicas({ context: { ...CONTEXT, runId: 'other-run' } }),
    (error) => error instanceof TargetLifecycleError && error.code === 'TARGET_LIFECYCLE_CONTEXT_MISMATCH')
  await assert.rejects(backend.listReplicas({ context: { ...CONTEXT, deploymentSha: 'c'.repeat(40) } }),
    (error) => error instanceof TargetLifecycleError && error.code === 'TARGET_LIFECYCLE_CONTEXT_MISMATCH')
})

test('reads replica inventory over verified TLS and resolves origins to replica identity', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const server = await startController((entry, res) => sendJson(res, envelope()))
  try {
    const backend = createTargetLifecycleBackend({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(), timeoutMs: 3000,
      clock: makeClock(),
    })
    const replicas = await backend.listReplicas({ context: CONTEXT })
    assert.equal(replicas.length, 3)
    assert.deepEqual(replicas[0], {
      runId: RUN_ID, deploymentSha: SHA, replicaId: 'gateway-0', instanceId: 'gateway-0-instance-1',
      role: 'gateway', revision: SHA, ready: true, active: true, origin: GATEWAY_0_ORIGIN,
      startedAt: '2026-12-19T00:00:00.000Z', readyAt: '2026-12-19T00:00:01.000Z', pid: 4100,
    })
    assert.equal(replicas[2].host, '127.0.0.1')
    assert.equal(replicas[2].origin, undefined)
    const get = server.requests[0]
    assert.equal(get.method, 'GET')
    assert.equal(get.url, '/control' + TARGET_LIFECYCLE_PATHS.replicas)
    assert.equal(get.headers.authorization, 'Bearer ' + TOKEN)
    assert.equal(get.headers.accept, 'application/json')
    assert.equal(get.headers['content-type'], undefined)
    assert.equal(get.raw, '')

    const byReplica = await backend.resolveReplica({ context: CONTEXT, query: { replicaId: 'gateway-1' } })
    assert.equal(byReplica.instanceId, 'gateway-1-instance-1')
    const byOrigin = await backend.resolveReplica({ context: CONTEXT, query: { origin: GATEWAY_1_ORIGIN } })
    assert.equal(byOrigin.replicaId, 'gateway-1')
    await assert.rejects(backend.resolveReplica({ context: CONTEXT, query: { replicaId: 'gateway-9' } }),
      (error) => error instanceof TargetLifecycleError &&
        error.code === 'TARGET_LIFECYCLE_NOT_FOUND' && error.field === 'replicaId')
    await assert.rejects(backend.resolveReplica({ context: CONTEXT, query: { origin: 'https://missing.test' } }),
      (error) => error.code === 'TARGET_LIFECYCLE_NOT_FOUND' && error.field === 'origin')
    await backend.close()
    assert.equal(server.requests.length, 5)
  } finally {
    await server.close()
  }
})

test('rejects untrusted TLS and non-CA trust anchors', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const server = await startController((entry, res) => sendJson(res, envelope()))
  try {
    const noCa = createTargetLifecycleBackend({
      manifest: manifest(server.endpoint),
      secrets: { controller: { token: TOKEN } },
    })
    await assert.rejects(noCa.listReplicas({ context: CONTEXT }), (error) => {
      assert.ok(error instanceof TargetLifecycleError)
      assert.equal(error.code, 'TARGET_LIFECYCLE_TLS')
      assert.ok(!error.message.includes(TOKEN))
      return true
    })
    const wrongCa = createTargetLifecycleBackend({
      manifest: manifest(server.endpoint),
      secrets: controllerSecrets({ caPem: tls.otherCaPem }),
    })
    await assert.rejects(wrongCa.listReplicas({ context: CONTEXT }),
      (error) => error instanceof TargetLifecycleError && error.code === 'TARGET_LIFECYCLE_TLS')
    assert.throws(() => createTargetLifecycleBackend({
      manifest: manifest(server.endpoint),
      secrets: controllerSecrets({ caPem: tls.leafPem }),
    }), (error) => error instanceof TargetLifecycleError &&
      error.code === 'TARGET_LIFECYCLE_SECRET_INVALID' && error.field === 'secrets.controller.caPem')
    const good = createTargetLifecycleBackend({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(), clock: makeClock(),
    })
    assert.equal((await good.listReplicas({ context: CONTEXT })).length, 3)
  } finally {
    await server.close()
  }
})

test('rejects ambiguous origins and invalid controller inventory responses', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  let body = envelope()
  const server = await startController((entry, res) => sendJson(res, body))
  try {
    const backend = createTargetLifecycleBackend({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(), timeoutMs: 3000,
      clock: makeClock(),
    })
    async function expectInvalid(code, field, mutate) {
      body = structuredClone(envelope())
      mutate(body)
      await assert.rejects(backend.listReplicas({ context: CONTEXT }), (error) => {
        assert.ok(error instanceof TargetLifecycleError)
        assert.equal(error.code, code)
        assert.equal(error.field, field)
        return true
      })
    }
    await expectInvalid('TARGET_LIFECYCLE_RUN_MISMATCH', 'response.runId',
      (value) => { value.runId = 'other-run' })
    await expectInvalid('TARGET_LIFECYCLE_SHA_MISMATCH', 'response.deploymentSha',
      (value) => { value.deploymentSha = 'c'.repeat(40) })
    await expectInvalid('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.schemaVersion',
      (value) => { value.schemaVersion = 2 })
    await expectInvalid('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.generatedAt',
      (value) => { value.generatedAt = 'yesterday' })
    await expectInvalid('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replicas[0].active',
      (value) => { delete value.replicas[0].active })
    await expectInvalid('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replicas[0].<unknown>',
      (value) => { value.replicas[0].extra = true })
    await expectInvalid('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replicas[0].origin',
      (value) => { value.replicas[0].origin = 'http://gateway-0.test' })
    await expectInvalid('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replicas[2].host',
      (value) => { delete value.replicas[2].host })
    await expectInvalid('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replicas[1].replicaId',
      (value) => { value.replicas[1].replicaId = value.replicas[0].replicaId })
    await expectInvalid('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replicas[1].instanceId',
      (value) => { value.replicas[1].instanceId = value.replicas[0].instanceId })
    await expectInvalid('TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replicas[0].resources.cpuMillis',
      (value) => { value.replicas[0].resources = { cpuMillis: 0 } })

    body = '{not-json'
    await assert.rejects(backend.listReplicas({ context: CONTEXT }),
      (error) => error instanceof TargetLifecycleError &&
        error.code === 'TARGET_LIFECYCLE_RESPONSE_INVALID' && error.field === null)

    body = envelope([
      gatewayView(0, { origin: GATEWAY_0_ORIGIN }),
      gatewayView(1, { origin: GATEWAY_0_ORIGIN }),
    ])
    await assert.rejects(backend.resolveReplica({ context: CONTEXT, query: { origin: GATEWAY_0_ORIGIN } }),
      (error) => error instanceof TargetLifecycleError &&
        error.code === 'TARGET_LIFECYCLE_ORIGIN_AMBIGUOUS' && error.field === 'origin')
  } finally {
    await server.close()
  }
})

test('rejects non-200 responses, redirects, oversized bodies, timeouts, and aborts', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  let mode = 'unauthorized'
  const server = await startController((entry, res) => {
    if (mode === 'unauthorized') {
      sendJson(res, { code: 'UNAUTHORIZED' }, 401)
      return
    }
    if (mode === 'redirect') {
      res.writeHead(302, { location: 'https://127.0.0.1:' + server.port + '/login' })
      res.end()
      return
    }
    if (mode === 'oversized') {
      res.writeHead(200, { 'content-type': 'application/json' })
      try {
        res.write(Buffer.alloc(1024 * 1024 + 32, 120))
        res.write(Buffer.alloc(1024 * 1024 + 32, 120))
        res.end()
      } catch {
        // The client aborts once the bound is exceeded.
      }
      return
    }
    // Hang until the client times out or aborts.
  })
  try {
    const backend = createTargetLifecycleBackend({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(), timeoutMs: 150,
    })
    mode = 'unauthorized'
    await assert.rejects(backend.listReplicas({ context: CONTEXT }), (error) => {
      assert.ok(error instanceof TargetLifecycleError)
      assert.equal(error.code, 'TARGET_LIFECYCLE_REJECTED')
      assert.equal(error.status, 401)
      assert.ok(!error.message.includes(TOKEN))
      return true
    })
    const unauthorizedCount = server.requests.length
    mode = 'redirect'
    await assert.rejects(backend.listReplicas({ context: CONTEXT }),
      (error) => error instanceof TargetLifecycleError &&
        error.code === 'TARGET_LIFECYCLE_REJECTED' && error.status === 302)
    assert.equal(server.requests.length, unauthorizedCount + 1)

    mode = 'oversized'
    await assert.rejects(backend.listReplicas({ context: CONTEXT }),
      (error) => error instanceof TargetLifecycleError && error.code === 'TARGET_LIFECYCLE_RESPONSE_TOO_LARGE')

    mode = 'hang'
    await assert.rejects(backend.listReplicas({ context: CONTEXT, timeoutMs: 120 }),
      (error) => error instanceof TargetLifecycleError && error.code === 'TARGET_LIFECYCLE_TIMEOUT')

    const preAborted = new AbortController()
    preAborted.abort()
    await assert.rejects(backend.listReplicas({ context: CONTEXT, signal: preAborted.signal }),
      (error) => error instanceof TargetLifecycleError && error.code === 'TARGET_LIFECYCLE_ABORTED')

    const inFlight = new AbortController()
    const pending = backend.listReplicas({ context: CONTEXT, signal: inFlight.signal, timeoutMs: 5000 })
    setTimeout(() => inFlight.abort(), 50)
    await assert.rejects(pending,
      (error) => error instanceof TargetLifecycleError && error.code === 'TARGET_LIFECYCLE_ABORTED')
  } finally {
    await server.close()
  }
})

test('maps drain and stop actions to exact controller requests and lifecycle records', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const fake = createFakeController()
  const server = await startController(fake.handler)
  try {
    const controller = createTargetLifecycleController({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(),
      runContext: CONTEXT, timeoutMs: 3000, clock: makeClock('2026-12-19T00:00:28.000Z'),
    })
    const initial = await controller.initialize()
    assert.deepEqual(initial.map((replica) => replica.replicaId).sort(),
      ['gateway-0', 'gateway-1', 'prep-worker-0', 'room-worker-0'])
    assert.equal(server.requests.at(-1).method, 'GET')

    const drained = await controller.drainGateway({
      replicaId: 'gateway-1', actionId: 'drain-gateway-1', reason: 'placement-fixture',
    })
    const drainRequest = fake.state.posts[0].json
    assert.deepEqual(Object.keys(drainRequest).sort(),
      ['actionId', 'deploymentSha', 'instanceId', 'operation', 'reason', 'replicaId', 'role', 'runId', 'schemaVersion'])
    assert.deepEqual(drainRequest, {
      schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
      actionId: 'drain-gateway-1', operation: 'drainGateway',
      replicaId: 'gateway-1', role: 'gateway', instanceId: 'gateway-1-instance-1',
      reason: 'placement-fixture',
    })
    assert.equal(fake.state.posts[0].headers.authorization, 'Bearer ' + TOKEN)
    assert.equal(fake.state.posts[0].headers['content-type'], 'application/json')
    assert.equal(drained.operation, 'drainGateway')
    assert.equal(drained.outcome, 'exited')
    assert.equal(drained.previousInstanceId, 'gateway-1-instance-1')
    assert.equal(drained.exitedAt, '2026-12-19T00:00:30.000Z')
    assert.equal(drained.exitCode, 0)
    assert.equal(drained.signal, 'SIGTERM')
    assert.equal(drained.evidence.targetController, true)
    assert.equal(drained.evidence.exitedObserved, true)
    assert.equal(drained.evidence.actionId, 'drain-gateway-1')
    assert.equal(drained.evidence.reason, 'placement-fixture')

    const replay = await controller.drainGateway({
      replicaId: 'gateway-1', actionId: 'drain-gateway-1', reason: 'placement-fixture',
    })
    assert.deepEqual(replay, drained)
    assert.equal(fake.state.posts.length, 1)
    await assert.rejects(controller.drainGateway({
      replicaId: 'gateway-0', actionId: 'drain-gateway-1',
    }), (error) => error instanceof LifecycleError && error.code === 'LIFECYCLE_ACTION_CONFLICT')
    assert.equal(fake.state.posts.length, 1)

    const stopped = await controller.stopWorker({
      replicaId: 'room-worker-0', instanceId: 'room-worker-0-instance-1',
      expectedRevision: SHA, actionId: 'stop-worker-0', killSignal: 'SIGKILL',
    })
    const stopRequest = fake.state.posts[1].json
    assert.deepEqual(Object.keys(stopRequest).sort(),
      ['actionId', 'deploymentSha', 'instanceId', 'killSignal', 'operation', 'replicaId', 'role', 'runId', 'schemaVersion'])
    assert.deepEqual(stopRequest, {
      schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
      actionId: 'stop-worker-0', operation: 'stopWorker',
      replicaId: 'room-worker-0', role: 'room-worker',
      instanceId: 'room-worker-0-instance-1', killSignal: 'SIGKILL',
    })
    assert.equal(stopped.operation, 'stopWorker')
    assert.equal(stopped.role, 'room-worker')
    assert.equal(stopped.outcome, 'stopped')
    assert.equal(stopped.signal, 'SIGKILL')
    assert.equal(stopped.exitedAt, '2026-12-19T00:00:31.000Z')
    assert.equal(stopped.evidence.killSignal, 'SIGKILL')
    assert.equal(stopped.evidence.targetController, true)
    assert.equal(stopped.evidence.exitedObserved, true)
    await assert.rejects(controller.stopWorker({
      replicaId: 'room-worker-0', instanceId: 'room-worker-0-instance-1',
      expectedRevision: SHA, actionId: 'stop-invalid-signal', killSignal: 'SIGFOO',
    }), (error) => error instanceof LifecycleError && error.code === 'LIFECYCLE_INVALID_SIGNAL')
    assert.ok(!JSON.stringify(controller.listRecords()).includes(TOKEN))
  } finally {
    await server.close()
  }
})

test('maps gateway and worker replacements and preserves controller idempotency', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const fake = createFakeController()
  const server = await startController(fake.handler)
  try {
    const clock = makeClock('2026-12-19T00:00:28.000Z')
    const controller = createTargetLifecycleController({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(),
      runContext: CONTEXT, timeoutMs: 3000, clock,
    })
    await controller.initialize()
    await controller.drainGateway({ replicaId: 'gateway-1', actionId: 'drain-before-replace' })
    const replaced = await controller.replaceGateway({
      replicaId: 'gateway-1', previousInstanceId: 'gateway-1-instance-1', actionId: 'replace-gateway-1',
    })
    assert.deepEqual(fake.state.posts[1].json, {
      schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
      actionId: 'replace-gateway-1', operation: 'replaceGateway',
      replicaId: 'gateway-1', role: 'gateway', previousInstanceId: 'gateway-1-instance-1',
    })
    assert.equal(replaced.operation, 'replaceGateway')
    assert.equal(replaced.outcome, 'replaced')
    assert.equal(replaced.previousInstanceId, 'gateway-1-instance-1')
    assert.equal(replaced.nextInstanceId, 'gateway-1-instance-new-1')
    assert.equal(replaced.readyAt, '2026-12-19T00:00:33.000Z')
    assert.equal(replaced.evidence.targetController, true)
    assert.equal(replaced.evidence.readyObserved, true)
    const replay = await controller.replaceGateway({
      replicaId: 'gateway-1', previousInstanceId: 'gateway-1-instance-1', actionId: 'replace-gateway-1',
    })
    assert.deepEqual(replay, replaced)
    assert.equal(fake.state.posts.length, 2)

    await controller.stopWorker({
      replicaId: 'room-worker-0', instanceId: 'room-worker-0-instance-1',
      expectedRevision: SHA, actionId: 'stop-before-replace',
    })
    clock.set('2026-12-19T00:00:29.000Z')
    const replacedWorker = await controller.replaceWorker({
      replicaId: 'room-worker-0', previousInstanceId: 'room-worker-0-instance-1',
      actionId: 'replace-worker-0',
    })
    assert.deepEqual(fake.state.posts[3].json, {
      schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
      actionId: 'replace-worker-0', operation: 'replaceWorker',
      replicaId: 'room-worker-0', role: 'room-worker', previousInstanceId: 'room-worker-0-instance-1',
    })
    assert.equal(replacedWorker.operation, 'replaceWorker')
    assert.equal(replacedWorker.outcome, 'replaced')
    assert.equal(replacedWorker.nextInstanceId, 'room-worker-0-instance-new-2')

    const prepClock = makeClock('2026-12-19T00:00:29.000Z')
    const backend = createTargetLifecycleBackend({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(), clock: prepClock,
    })
    const prep = (await backend.listReplicas({ context: CONTEXT }))
      .find((entry) => entry.replicaId === 'prep-worker-0')
    const prepStopped = await backend.stopReplica({
      context: CONTEXT, replica: prep, actionId: 'stop-prep-0', killSignal: 'SIGTERM',
    })
    assert.equal(prepStopped.exited, true)
    prepClock.set('2026-12-19T00:00:30.000Z')
    const prepReplaced = await backend.startReplica({
      context: CONTEXT, replicaId: 'prep-worker-0', role: 'preparation-worker',
      previousInstanceId: prep.instanceId, actionId: 'replace-prep-0',
    })
    const prepRequest = fake.state.posts.at(-1).json
    assert.equal(prepRequest.operation, 'replaceWorker')
    assert.equal(prepRequest.role, 'preparation-worker')
    assert.equal(prepRequest.previousInstanceId, prep.instanceId)
    assert.equal(prepReplaced.replica.active, true)
    assert.equal(prepReplaced.replica.ready, true)
    assert.notEqual(prepReplaced.replica.instanceId, prep.instanceId)
  } finally {
    await server.close()
  }
})

test('controller replay and malformed or mismatched action responses fail closed', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const fake = createFakeController()
  const server = await startController(fake.handler)
  try {
    const clock = makeClock('2026-12-19T00:00:28.000Z')
    const backend = createTargetLifecycleBackend({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(), timeoutMs: 3000, clock,
    })
    const replicas = await backend.listReplicas({ context: CONTEXT })
    const gateway = replicas.find((entry) => entry.replicaId === 'gateway-0')
    const gatewayReplica = { ...gateway }
    delete gatewayReplica.runId
    delete gatewayReplica.deploymentSha
    const first = await backend.drainReplica({
      context: CONTEXT, replica: gateway, actionId: 'replay-drain', reason: 'same',
    })
    const second = await backend.drainReplica({
      context: CONTEXT, replica: gateway, actionId: 'replay-drain', reason: 'same',
    })
    assert.deepEqual(second, first)
    assert.equal(fake.state.posts.length, 2)
    assert.equal(stableJson(fake.state.posts[0].json), stableJson(fake.state.posts[1].json))
    await assert.rejects(backend.drainReplica({
      context: CONTEXT, replica: gateway, actionId: 'replay-drain', reason: 'different',
    }), (error) => error instanceof TargetLifecycleError &&
      error.code === 'TARGET_LIFECYCLE_REJECTED' && error.status === 409)

    clock.set('2026-12-19T00:00:36.000Z')
    const base = {
      schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
      actionId: 'invalid-action-check', operation: 'drainGateway',
      replica: { ...gatewayReplica, active: false, ready: false, exitedAt: '2026-12-19T00:00:40.000Z' },
      exit: { exited: true, exitedAt: '2026-12-19T00:00:40.000Z' },
    }
    async function expectWithAction(mutate, code, field) {
      const body = structuredClone(base)
      mutate(body)
      fake.state.overrideStatus = 200
      fake.state.overrideBody = body
      await assert.rejects(backend.drainReplica({
        context: CONTEXT, replica: gateway, actionId: 'invalid-action-check',
      }), (error) => {
        assert.ok(error instanceof TargetLifecycleError)
        assert.equal(error.code, code)
        assert.equal(error.field, field)
        return true
      })
      fake.state.overrideStatus = null
      fake.state.overrideBody = undefined
    }
    await expectWithAction((body) => { body.actionId = 'different' },
      'TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.actionId')
    await expectWithAction((body) => { body.operation = 'stopWorker' },
      'TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.operation')
    await expectWithAction((body) => { delete body.exit },
      'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.exit')
    await expectWithAction((body) => { body.exit.exited = false },
      'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.exit.exited')
    await expectWithAction((body) => { body.replica.active = true },
      'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replica.active')
    await expectWithAction((body) => { body.replica.instanceId = 'stale-instance' },
      'TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.replica.instanceId')
    await expectWithAction((body) => { body.extra = true },
      'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.<unknown>')
    await expectWithAction((body) => { delete body.replica.ready },
      'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replica.ready')

    clock.set('2026-12-19T00:00:46.000Z')
    const replacementBase = {
      schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
      actionId: 'replace-invalid', operation: 'replaceGateway',
      replica: { ...gatewayReplica, instanceId: 'gateway-0-instance-new', active: true, ready: true },
      readyAt: '2026-12-19T00:00:50.000Z',
    }
    const replacementCases = [
      [(body) => { body.replica.instanceId = gateway.instanceId },
        'TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.replica.instanceId'],
      [(body) => { body.replica.active = false },
        'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.replica.ready'],
      [(body) => { delete body.readyAt; delete body.replica.readyAt },
        'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.readyAt'],
    ]
    for (const [mutate, code, field] of replacementCases) {
      const body = structuredClone(replacementBase)
      mutate(body)
      fake.state.overrideStatus = 200
      fake.state.overrideBody = body
      await assert.rejects(backend.startReplica({
        context: CONTEXT, replicaId: 'gateway-0', role: 'gateway',
        previousInstanceId: gateway.instanceId, actionId: 'replace-invalid',
      }), (error) => error instanceof TargetLifecycleError && error.code === code && error.field === field)
    }
    fake.state.overrideStatus = null
    fake.state.overrideBody = undefined
  } finally {
    await server.close()
  }
})

test('target lifecycle binds inventory and action evidence to the run window and request order', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  let mode = 'valid'
  let posts = 0
  const server = await startController((entry, res) => {
    const base = {
      schemaVersion: TARGET_LIFECYCLE_VERSION, runId: RUN_ID, deploymentSha: SHA,
    }
    const inventoryPath = '/control' + TARGET_LIFECYCLE_PATHS.replicas
    const actionPath = '/control' + TARGET_LIFECYCLE_PATHS.actions
    if (entry.method === 'GET' && entry.url === inventoryPath) {
      const generatedAt = mode === 'old-inventory' ? '1999-01-01T00:00:00.000Z'
        : mode === 'future-inventory' ? '2099-01-01T00:00:00.000Z'
          : '2026-12-19T00:00:10.000Z'
      let replicas = [gatewayView(0), gatewayView(1)]
      if (mode === 'reversed-view') {
        replicas = [gatewayView(0, {
          startedAt: '2026-12-19T00:00:05.000Z', readyAt: '2026-12-19T00:00:04.000Z',
        }), gatewayView(1)]
      } else if (mode === 'old-view') {
        replicas = [gatewayView(0, { startedAt: '1999-01-01T00:00:00.000Z' }), gatewayView(1)]
      } else if (mode.endsWith('-ready')) {
        replicas = [gatewayView(0, {
          active: false, ready: false, exitedAt: '2026-12-19T00:00:09.000Z',
        }), gatewayView(1)]
      }
      sendJson(res, { ...base, generatedAt, replicas })
      return
    }
    if (entry.method === 'POST' && entry.url === actionPath) {
      posts++
      const request = entry.json
      if (request.operation === 'drainGateway') {
        const exitedAt = mode === 'old-exit' ? '1999-01-01T00:00:00.000Z'
          : mode === 'future-exit' ? '2099-01-01T00:00:00.000Z'
            : mode === 'reversed-exit' ? '2026-12-19T00:00:09.000Z'
              : '2026-12-19T00:00:11.000Z'
        const replica = { ...gatewayView(1), active: false, ready: false, exitedAt }
        sendJson(res, {
          ...base, actionId: request.actionId, operation: request.operation, replica,
          exit: { exited: true, exitCode: 0, exitedAt },
        })
        return
      }
      if (request.operation === 'replaceGateway') {
        const readyAt = mode === 'old-ready' ? '1999-01-01T00:00:00.000Z'
          : mode === 'future-ready' ? '2099-01-01T00:00:00.000Z'
            : mode === 'reversed-ready' ? '2026-12-19T00:00:09.000Z'
              : '2026-12-19T00:00:11.000Z'
        const replica = {
          ...gatewayView(0, mode === 'old-ready' ? { startedAt: readyAt, readyAt } : {}),
          instanceId: 'gateway-0-instance-new', active: true, ready: true, readyAt,
        }
        sendJson(res, {
          ...base, actionId: request.actionId, operation: request.operation, replica, readyAt,
        })
        return
      }
    }
    sendJson(res, { code: 'NOT_FOUND' }, 404)
  })
  try {
    const clock = makeClock('2026-12-19T00:00:10.000Z')
    const controller = createTargetLifecycleController({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(),
      runContext: CONTEXT, timeoutMs: 3000, clock,
    })
    for (const [label, scenario, causeCode] of [
      ['old-inventory', 'old-inventory', 'TARGET_LIFECYCLE_RESPONSE_INVALID'],
      ['future-inventory', 'future-inventory', 'TARGET_LIFECYCLE_RESPONSE_INVALID'],
      ['reversed-view', 'reversed-view', 'TARGET_LIFECYCLE_REPLICA_INVALID'],
      ['old-view', 'old-view', 'TARGET_LIFECYCLE_RESPONSE_INVALID'],
    ]) {
      mode = scenario
      posts = 0
      await assert.rejects(controller.drainGateway({
        replicaId: 'gateway-1', actionId: `inventory-${label}`,
      }), (error) => {
        assert.ok(error instanceof LifecycleError)
        assert.equal(error.code, 'LIFECYCLE_BACKEND_FAILED')
        assert.equal(error.causeCode, causeCode)
        assert.equal(error.record.outcome, 'failed')
        return true
      })
      assert.equal(posts, 0, label)
    }

    mode = 'valid'
    posts = 0
    const drained = await controller.drainGateway({
      replicaId: 'gateway-1', actionId: 'valid-drain',
    })
    assert.equal(drained.outcome, 'exited')
    assert.equal(drained.exitedAt, '2026-12-19T00:00:11.000Z')
    assert.equal(posts, 1)

    for (const [label, scenario, causeCode] of [
      ['old-exit', 'old-exit', 'TARGET_LIFECYCLE_REPLICA_INVALID'],
      ['future-exit', 'future-exit', 'TARGET_LIFECYCLE_RESPONSE_INVALID'],
      ['reversed-exit', 'reversed-exit', 'TARGET_LIFECYCLE_RESPONSE_INVALID'],
    ]) {
      mode = scenario
      posts = 0
      await assert.rejects(controller.drainGateway({
        replicaId: 'gateway-1', actionId: `action-${label}`,
      }), (error) => {
        assert.ok(error instanceof LifecycleError)
        assert.equal(error.code, 'LIFECYCLE_BACKEND_FAILED')
        assert.equal(error.causeCode, causeCode)
        assert.equal(error.record.outcome, 'failed')
        return true
      })
      assert.equal(posts, 1, label)
      assert.ok(!controller.listRecords().some((record) =>
        record.actionId === `action-${label}` && record.outcome !== 'failed'), label)
    }

    mode = 'valid-ready'
    posts = 0
    const replaced = await controller.replaceGateway({
      replicaId: 'gateway-0', previousInstanceId: 'gateway-0-instance-1', actionId: 'valid-replace',
    })
    assert.equal(replaced.outcome, 'replaced')
    assert.equal(replaced.readyAt, '2026-12-19T00:00:11.000Z')
    assert.equal(posts, 1)

    for (const [label, scenario] of [
      ['old-ready', 'old-ready'],
      ['future-ready', 'future-ready'],
      ['reversed-ready', 'reversed-ready'],
    ]) {
      mode = scenario
      posts = 0
      await assert.rejects(controller.replaceGateway({
        replicaId: 'gateway-0', previousInstanceId: 'gateway-0-instance-1', actionId: `ready-${label}`,
      }), (error) => {
        assert.ok(error instanceof LifecycleError)
        assert.equal(error.code, 'LIFECYCLE_BACKEND_FAILED', `${label}:${error.cause?.field ?? error.field}`)
        assert.equal(error.causeCode, 'TARGET_LIFECYCLE_RESPONSE_INVALID',
          `${label}:${error.cause?.field ?? error.field}`)
        assert.equal(error.record.outcome, 'failed')
        return true
      })
      assert.equal(posts, 1, label)
      assert.ok(!controller.listRecords().some((record) =>
        record.actionId === `ready-${label}` && record.outcome !== 'failed'), label)
    }
  } finally {
    await server.close()
  }
})

test('target v2 child acknowledgment preserves a negative-skew exit timestamp', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const exitedAt = '2026-12-19T00:00:09.995Z'
  const proofs = new Map()
  const server = await startController((entry, res) => {
    if (entry.method === 'GET') {
      sendJson(res, envelope([gatewayView(1), workerView()]))
      return
    }
    const request = entry.json
    const view = request.operation === 'drainGateway' ? gatewayView(1) : workerView()
    const challengeId = `challenge-${request.actionId}`
    const causalProof = {
      schemaVersion: 1, kind: 'child-ipc-ack', controllerEpoch: 'controller-epoch-1',
      request, challengeId, acceptedSeq: 1,
      acknowledgement: {
        seq: 2, challengeId, controllerEpoch: 'controller-epoch-1', runId: RUN_ID, actionId: request.actionId,
        replicaId: request.replicaId, instanceId: request.instanceId,
      },
      exitObservedSeq: 3, exitedAt,
    }
    proofs.set(request.actionId, causalProof)
    sendJson(res, {
      schemaVersion: 2, runId: RUN_ID, deploymentSha: SHA,
      actionId: request.actionId, operation: request.operation,
      replica: { ...view, active: false, ready: false, exitedAt },
      exit: { exited: true, exitedAt, signal: 'SIGTERM' }, causalProof,
    })
  })
  try {
    const clock = makeClock('2026-12-19T00:00:10.000Z')
    const controller = createTargetLifecycleController({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(),
      runContext: CONTEXT, timeoutMs: 3000, clock,
    })
    const drained = await controller.drainGateway({ replicaId: 'gateway-1', actionId: 'v2-drain' })
    const stopped = await controller.stopWorker({
      replicaId: 'room-worker-0', instanceId: 'room-worker-0-instance-1',
      expectedRevision: SHA, actionId: 'v2-stop', killSignal: 'SIGTERM',
    })
    for (const [record, actionId] of [[drained, 'v2-drain'], [stopped, 'v2-stop']]) {
      assert.equal(record.exitedAt, exitedAt)
      assert.equal(record.evidence.observedCompletedAt, '2026-12-19T00:00:10.000Z')
      assert.deepEqual(record.evidence.causalProof, proofs.get(actionId))
    }
  } finally {
    await server.close()
  }
})

function startMockCausalChild(t) {
  const keeperUrl = new URL('./keeper.mjs', import.meta.url).href
  const script = `await import(${JSON.stringify(keeperUrl)}); process.send({ type: 'keeper:ready' }); setInterval(() => {}, 1000)`
  const env = { ...process.env, AIKP_SYNTHETIC_CHILD: '1', MOCK_AI: '1', AIKP_FIXTURE_SEED: '126', AIKP_TARGET_CAUSAL_ACK: '1' }
  for (const key of [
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
  ]) {
    delete env[key]
  }
  const child = spawn(process.execPath, ['--import', import.meta.resolve('tsx'), '--input-type=module', '--eval', script], {
    env, stdio: ['ignore', 'ignore', 'inherit', 'ipc'], windowsHide: true,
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

function makeProofFixture(request, exitedAt, overrides = {}) {
  const challengeId = overrides.challengeId ?? `challenge-${request.actionId}`
  const controllerEpoch = overrides.controllerEpoch ?? 'controller-epoch-1'
  return {
    schemaVersion: 1,
    kind: 'child-ipc-ack',
    controllerEpoch,
    request,
    challengeId,
    acceptedSeq: 1,
    acknowledgement: {
      seq: 2,
      challengeId,
      controllerEpoch,
      runId: request.runId,
      actionId: request.actionId,
      replicaId: request.replicaId,
      instanceId: request.instanceId,
      ...overrides.acknowledgement,
    },
    exitObservedSeq: 3,
    exitedAt,
    ...overrides.proof,
  }
}

test('v2 mock controller proves live child-ack order under -25ms skew, preserves replay, and rejects stale exits', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const gwChild = startMockCausalChild(t)
  const rwLiveChild = startMockCausalChild(t)
  const rwStaleChild = startMockCausalChild(t)
  await Promise.all([gwChild.ready, rwLiveChild.ready, rwStaleChild.ready])
  rwStaleChild.child.kill('SIGKILL')
  await rwStaleChild.exited

  let localWallMs = Date.parse('2026-12-19T00:00:10.000Z')
  const remoteSkewMs = -25
  const opDelayMs = 20
  const clock = { now: () => localWallMs, isoNow: () => new Date(localWallMs).toISOString() }
  const controllerEpoch = randomUUID()
  let seq = 0
  const actions = new Map()
  const inFlight = new Set()
  const ackAttempts = []
  const replicas = [
    gatewayView(1),
    workerView('room-worker', 0),
    workerView('room-worker', 1),
  ]
  const children = new Map([
    ['gateway-1', gwChild],
    ['room-worker-0', rwLiveChild],
    ['room-worker-1', rwStaleChild],
  ])

  const server = await startController(async (entry, res) => {
    if (entry.method === 'GET' && entry.url === '/control/v1/replicas') {
      sendJson(res, {
        schemaVersion: TARGET_LIFECYCLE_VERSION,
        runId: RUN_ID,
        deploymentSha: SHA,
        generatedAt: new Date(localWallMs + remoteSkewMs).toISOString(),
        replicas,
      })
      return
    }
    if (entry.method !== 'POST' || entry.url !== '/control/v1/actions') {
      sendJson(res, { code: 'NOT_FOUND' }, 404)
      return
    }
    const request = entry.json
    if (actions.has(request.actionId)) {
      const cached = actions.get(request.actionId)
      if (stableJson(cached.request) !== stableJson(request)) {
        sendJson(res, { code: 'ACTION_CONFLICT' }, 409)
        return
      }
      sendJson(res, cached.body, cached.status)
      return
    }
    const index = replicas.findIndex((item) => item.replicaId === request.replicaId)
    const replica = replicas[index]
    if (!replica || replica.role !== request.role || replica.instanceId !== request.instanceId || !replica.active) {
      sendJson(res, { code: 'REPLICA_CONFLICT' }, 409)
      return
    }
    if (inFlight.has(replica.replicaId)) {
      sendJson(res, { code: 'ACTION_IN_PROGRESS' }, 409)
      return
    }
    inFlight.add(replica.replicaId)
    try {
      const acceptedSeq = ++seq
      const challengeId = randomUUID()
      const target = children.get(replica.replicaId)
      ackAttempts.push({ actionId: request.actionId, replicaId: replica.replicaId, instanceId: replica.instanceId, challengeId })
      let ack
      try {
        ack = await requestChildCausalAck({
          child: target.child, runId: RUN_ID, actionId: request.actionId, replicaId: replica.replicaId,
          instanceId: replica.instanceId, challengeId, controllerEpoch, timeoutMs: 2000,
        })
      } catch (error) {
        sendJson(res, { code: error.code ?? 'CAUSAL_ACK_FAILED' }, 409)
        return
      }
      const ackSeq = ++seq
      localWallMs += opDelayMs
      if (target.child.exitCode === null && target.child.signalCode === null) {
        target.child.kill(request.killSignal ?? 'SIGTERM')
      }
      await target.exited
      const exitObservedSeq = ++seq
      const exitedAt = new Date(localWallMs + remoteSkewMs).toISOString()
      const updated = {
        ...replica,
        active: false,
        ready: false,
        exitedAt,
        signal: request.killSignal ?? 'SIGTERM',
      }
      replicas[index] = updated
      const causalProof = {
        schemaVersion: 1,
        kind: 'child-ipc-ack',
        controllerEpoch: ack.controllerEpoch,
        request,
        challengeId: ack.challengeId,
        acceptedSeq,
        acknowledgement: {
          seq: ackSeq,
          challengeId: ack.challengeId,
          controllerEpoch: ack.controllerEpoch,
          runId: ack.runId,
          actionId: ack.actionId,
          replicaId: ack.replicaId,
          instanceId: ack.instanceId,
        },
        exitObservedSeq,
        exitedAt,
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
    } finally {
      inFlight.delete(replica.replicaId)
    }
  })
  try {
    const controller = createTargetLifecycleController({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(),
      runContext: CONTEXT, timeoutMs: 5000, clock,
    })
    const drained = await controller.drainGateway({ replicaId: 'gateway-1', actionId: 'v2-mock-drain', reason: 'drain-skew' })
    assert.equal(drained.exitedAt, '2026-12-19T00:00:09.995Z')
    assert.ok(Date.parse(drained.exitedAt) < Date.parse(drained.requestedAt))
    assert.equal(drained.evidence.observedCompletedAt, '2026-12-19T00:00:10.020Z')
    assert.equal(drained.evidence.causalProof.controllerEpoch, controllerEpoch)
    assert.ok(drained.evidence.causalProof.acceptedSeq < drained.evidence.causalProof.acknowledgement.seq)
    assert.ok(drained.evidence.causalProof.acknowledgement.seq < drained.evidence.causalProof.exitObservedSeq)
    assert.ok(gwChild.child.exitCode !== null || gwChild.child.signalCode !== null)

    const stopped = await controller.stopWorker({
      replicaId: 'room-worker-0', instanceId: 'room-worker-0-instance-1',
      expectedRevision: SHA, actionId: 'v2-mock-stop', killSignal: 'SIGKILL',
    })
    assert.equal(stopped.exitedAt, '2026-12-19T00:00:10.015Z')
    assert.ok(Date.parse(stopped.exitedAt) < Date.parse(stopped.requestedAt))
    assert.equal(stopped.evidence.observedCompletedAt, '2026-12-19T00:00:10.040Z')
    assert.ok(stopped.evidence.causalProof.acceptedSeq > drained.evidence.causalProof.exitObservedSeq)
    assert.ok(rwLiveChild.child.exitCode !== null || rwLiveChild.child.signalCode !== null)

    const drainReplay = await controller.drainGateway({ replicaId: 'gateway-1', actionId: 'v2-mock-drain', reason: 'drain-skew' })
    assert.deepEqual(drainReplay, drained)
    assert.equal(ackAttempts.length, 2)

    await assert.rejects(controller.stopWorker({
      replicaId: 'room-worker-0', instanceId: 'room-worker-0-instance-1',
      expectedRevision: SHA, actionId: 'v2-mock-stop', killSignal: 'SIGTERM',
    }), { code: 'LIFECYCLE_ACTION_CONFLICT' })

    const postAction = (payload) => new Promise((resolve, reject) => {
      const data = JSON.stringify(payload)
      const req = https.request({
        protocol: 'https:', hostname: '127.0.0.1', port: server.port, path: '/control/v1/actions', method: 'POST',
        headers: {
          authorization: 'Bearer ' + TOKEN,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(data),
        },
        ca: tls.caPem, agent: false,
      }, (res) => {
        const chunks = []
        res.on('data', (chunk) => chunks.push(chunk))
        res.on('end', () => resolve({ status: res.statusCode, json: JSON.parse(Buffer.concat(chunks).toString('utf8')) }))
      })
      req.on('error', reject)
      req.write(data)
      req.end()
    })
    const httpReplay = await postAction(drained.evidence.causalProof.request)
    assert.equal(httpReplay.status, 200)
    assert.deepEqual(httpReplay.json.causalProof, drained.evidence.causalProof)
    assert.equal(httpReplay.json.exit.exitedAt, drained.exitedAt)
    assert.equal(ackAttempts.length, 2)

    const httpConflict = await postAction({ ...drained.evidence.causalProof.request, reason: 'other-reason' })
    assert.equal(httpConflict.status, 409)
    assert.equal(httpConflict.json.code, 'ACTION_CONFLICT')

    await assert.rejects(controller.stopWorker({
      replicaId: 'room-worker-1', instanceId: 'room-worker-1-instance-1',
      expectedRevision: SHA, actionId: 'v2-mock-stale-stop', killSignal: 'SIGKILL',
    }), (error) => error instanceof LifecycleError &&
      error.code === 'LIFECYCLE_BACKEND_FAILED' &&
      error.causeCode === 'TARGET_LIFECYCLE_REJECTED')
    assert.equal(ackAttempts.length, 3)
    assert.equal(ackAttempts[2].replicaId, 'room-worker-1')
    assert.equal(actions.has('v2-mock-stale-stop'), false)
  } finally {
    await server.close()
  }
})

test('target lifecycle rejects legacy v1 skew, v1 proof, unsupported v2, and invalid or contradictory v2 proofs', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const clock = makeClock('2026-12-19T00:00:10.000Z')
  let responder
  const server = await startController((entry, res) => responder(entry, res))
  const backend = createTargetLifecycleBackend({
    manifest: manifest(server.endpoint), secrets: controllerSecrets(), timeoutMs: 3000, clock,
  })
  const gw = gatewayView(1)
  const rw = workerView('room-worker', 0)
  const baseExit = (request, exitedAt, extra = {}) => ({
    schemaVersion: 2, runId: RUN_ID, deploymentSha: SHA,
    actionId: request.actionId, operation: request.operation,
    replica: { ...(request.operation === 'drainGateway' ? gw : rw), active: false, ready: false, exitedAt },
    exit: { exited: true, exitedAt, signal: 'SIGTERM' },
    ...extra,
  })
  try {
    responder = (_entry, res) => sendJson(res, { ...envelope([gw, rw]), schemaVersion: 2 })
    await assert.rejects(backend.listReplicas({ context: CONTEXT }), { code: 'TARGET_LIFECYCLE_RESPONSE_INVALID', field: 'response.schemaVersion' })

    responder = (entry, res) => {
      const request = entry.json
      sendJson(res, {
        schemaVersion: 2, runId: RUN_ID, deploymentSha: SHA,
        actionId: request.actionId, operation: request.operation,
        replica: { ...gw, instanceId: 'gateway-1-instance-2', readyAt: '2026-12-19T00:00:10.000Z' },
        readyAt: '2026-12-19T00:00:10.000Z',
      })
    }
    await assert.rejects(backend.startReplica({
      context: CONTEXT, replicaId: 'gateway-1', role: 'gateway', previousInstanceId: gw.instanceId, actionId: 'v2-replace',
    }), { code: 'TARGET_LIFECYCLE_RESPONSE_INVALID', field: 'response.schemaVersion' })

    const drainCases = [
      ['v1-negative-skew', (req) => ({ ...baseExit(req, '2026-12-19T00:00:09.995Z'), schemaVersion: 1 }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.exit.exitedAt'],
      ['v1-with-proof', (req) => ({ ...baseExit(req, '2026-12-19T00:00:10.000Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:10.000Z') }), schemaVersion: 1 }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.<unknown>'],
      ['v2-missing-proof', (req) => baseExit(req, '2026-12-19T00:00:09.995Z'), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-wrong-proof-version', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { proof: { schemaVersion: 2 } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-wrong-kind', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { proof: { kind: 'exit-callback' } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-extra-field', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { proof: { extra: true } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-ack-epoch-mismatch', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { acknowledgement: { controllerEpoch: 'other-epoch' } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-ack-challenge-mismatch', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { acknowledgement: { challengeId: 'other-challenge' } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-ack-action-mismatch', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { acknowledgement: { actionId: 'other-action' } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-ack-replica-mismatch', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { acknowledgement: { replicaId: 'gateway-0' } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-ack-instance-mismatch', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { acknowledgement: { instanceId: 'gateway-1-other' } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-request-reason-mismatch', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture({ ...req, reason: 'other' }, '2026-12-19T00:00:09.995Z') }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-proof-exitedAt-mismatch', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.996Z') }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-replica-exitedAt-mismatch', (req) => {
        const body = baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z') })
        body.replica.exitedAt = '2026-12-19T00:00:09.996Z'
        return body
      }, 'TARGET_LIFECYCLE_RESPONSE_MISMATCH', 'response.exit.exitedAt'],
      ['v2-seq-equal', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { acknowledgement: { seq: 1 } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-seq-reversed', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { acknowledgement: { seq: 4 }, proof: { exitObservedSeq: 3 } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-seq-zero', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { proof: { acceptedSeq: 0 } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-seq-float', (req) => baseExit(req, '2026-12-19T00:00:09.995Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:09.995Z', { acknowledgement: { seq: 2.5 } }) }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.causalProof'],
      ['v2-skew-over-limit', (req) => baseExit(req, '2026-12-19T00:00:04.999Z', { causalProof: makeProofFixture(req, '2026-12-19T00:00:04.999Z') }), 'TARGET_LIFECYCLE_RESPONSE_INVALID', 'response.exit.exitedAt'],
    ]
    for (const [label, build, code, field] of drainCases) {
      responder = (entry, res) => sendJson(res, build(entry.json))
      await assert.rejects(backend.drainReplica({
        context: CONTEXT, replica: gw, actionId: `case-${label}`, reason: 'check',
      }), (error) => error instanceof TargetLifecycleError &&
        error.code === code &&
        error.field === field, label)
    }

    responder = (entry, res) => sendJson(res, baseExit(entry.json, '2026-12-19T00:00:09.995Z', {
      causalProof: makeProofFixture({ ...entry.json, killSignal: 'SIGTERM' }, '2026-12-19T00:00:09.995Z'),
    }))
    await assert.rejects(backend.stopReplica({
      context: CONTEXT, replica: rw, actionId: 'case-stop-signal-mismatch', killSignal: 'SIGKILL',
    }), { code: 'TARGET_LIFECYCLE_RESPONSE_INVALID', field: 'response.causalProof' })

    responder = (entry, res) => sendJson(res, baseExit(entry.json, '2026-12-19T00:00:05.000Z', {
      causalProof: makeProofFixture(entry.json, '2026-12-19T00:00:05.000Z'),
    }))
    const boundary = await backend.drainReplica({ context: CONTEXT, replica: gw, actionId: 'case-v2-exact-bound', reason: 'check' })
    assert.equal(boundary.exitedAt, '2026-12-19T00:00:05.000Z')
    assert.equal(boundary.evidence.causalProof.exitedAt, '2026-12-19T00:00:05.000Z')
  } finally {
    await server.close()
  }
})

test('wraps backend errors into lifecycle failure records without leaking secrets', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const fake = createFakeController()
  const server = await startController(fake.handler)
  try {
    const controller = createTargetLifecycleController({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(),
      runContext: CONTEXT, timeoutMs: 3000, clock: makeClock('2026-12-19T00:00:28.000Z'),
    })
    await controller.initialize()
    fake.state.overrideStatus = 503
    fake.state.overrideBody = { code: 'UNAVAILABLE' }
    let captured
    await assert.rejects(controller.drainGateway({
      replicaId: 'gateway-0', actionId: 'drain-failure-record',
    }), (error) => {
      captured = error
      assert.ok(error instanceof LifecycleError)
      assert.equal(error.code, 'LIFECYCLE_BACKEND_FAILED')
      assert.equal(error.causeCode, 'TARGET_LIFECYCLE_REJECTED')
      return true
    })
    assert.equal(captured.record.outcome, 'failed')
    assert.equal(captured.record.operation, 'drainGateway')
    assert.equal(captured.record.replicaId, 'gateway-0')
    assert.equal(captured.record.previousInstanceId, 'gateway-0-instance-1')
    assert.equal(captured.record.evidence.errorCode, 'LIFECYCLE_BACKEND_FAILED')
    assert.equal(captured.record.evidence.causeCode, 'TARGET_LIFECYCLE_REJECTED')
    const records = controller.listRecords()
    assert.ok(records.some((record) =>
      record.actionId === 'drain-failure-record' && record.outcome === 'failed'))
    const serialized = JSON.stringify({ message: captured.message, record: captured.record, records })
    assert.ok(!serialized.includes(TOKEN))
    assert.ok(!serialized.includes('Bearer '))

    fake.state.overrideStatus = 200
    fake.state.overrideBody = '{broken-json'
    await assert.rejects(controller.stopWorker({
      replicaId: 'room-worker-0', instanceId: 'room-worker-0-instance-1',
      expectedRevision: SHA, actionId: 'stop-malformed',
    }), (error) => error instanceof LifecycleError &&
      error.code === 'LIFECYCLE_BACKEND_FAILED' &&
      error.causeCode === 'TARGET_LIFECYCLE_RESPONSE_INVALID')
  } finally {
    await server.close()
  }
})

test('target lifecycle shares caller clock, emits boundary events, and keeps causal attribution passed with HTTP latency', async (t) => {
  if (!tls) {
    t.skip('openssl is unavailable')
    return
  }
  const { createTimeline } = await import('./timeline.mjs')
  const { collectDiagnosticsReport, classifyClientClosed } = await import('./diagnostics.mjs')
  const startedAt = new Date(Date.now() - 5000).toISOString()
  const replicas = [
    gatewayView(0, { startedAt, readyAt: startedAt }),
    gatewayView(1, { startedAt, readyAt: startedAt }),
    workerView('room-worker', 0, { startedAt, readyAt: startedAt }),
  ]
  const server = await startController((entry, res) => {
    if (entry.method === 'GET' && entry.url === '/control/v1/replicas') {
      return sendJson(res, {
        schemaVersion: TARGET_LIFECYCLE_VERSION, runId: CONTEXT.runId, deploymentSha: SHA,
        generatedAt: new Date().toISOString(), replicas,
      })
    }
    if (entry.method === 'POST' && entry.url === '/control/v1/actions') {
      const body = entry.json
      const replica = replicas.find((item) => item.replicaId === body.replicaId)
      setTimeout(() => {
        const exitedAt = new Date().toISOString()
        replica.active = false
        replica.ready = false
        replica.exitedAt = exitedAt
        if (body.operation === 'drainGateway') Object.assign(replica, { exitCode: 0, signal: 'SIGTERM' })
        else Object.assign(replica, { signal: body.killSignal })
        setTimeout(() => {
          sendJson(res, {
            schemaVersion: TARGET_LIFECYCLE_VERSION, runId: CONTEXT.runId, deploymentSha: SHA,
            actionId: body.actionId, operation: body.operation, replica,
            exit: {
              exited: true, exitedAt,
              ...(body.operation === 'drainGateway' ? { exitCode: 0, signal: 'SIGTERM' } : { signal: body.killSignal }),
            },
          })
        }, 60)
      }, 40)
      return
    }
    sendJson(res, { code: 'NOT_FOUND' }, 404)
  })
  try {
    const wallSharedClock = {
      now: () => performance.now(),
      isoNow: () => new Date(Date.now()).toISOString(),
    }
    const runContext = { runId: CONTEXT.runId, deploymentSha: SHA, startedAt }
    const timeline = createTimeline({ runId: CONTEXT.runId, deploymentSha: SHA, startedAt: runContext.startedAt, clock: wallSharedClock })
    let markDrainRequested
    const drainRequested = new Promise((resolve) => { markDrainRequested = resolve })
    const onOperationEvent = ({ phase, operation, actionId, role, replicaId, instanceId, revision }) => {
      const prefix = operation === 'drainGateway' ? 'gateway_drain' : operation === 'stopWorker' ? 'worker_stop' : null
      if (!prefix) return
      timeline.append({
        phase: 'paced', event: `${prefix}_${phase}`, initiator: 'harness', intent: prefix,
        actionId, role, replicaId, instanceId, revision,
      })
      if (actionId === 'drain-target-clock-1' && phase === 'requested') markDrainRequested()
    }
    const controller = createTargetLifecycleController({
      manifest: manifest(server.endpoint), secrets: controllerSecrets(),
      runContext, timeoutMs: 3000, clock: wallSharedClock, onOperationEvent,
    })
    await controller.initialize()
    timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
    const drainPromise = controller.drainGateway({
      replicaId: 'gateway-0', actionId: 'drain-target-clock-1', reason: 'drain-check',
    })
    await drainRequested
    await new Promise((resolve) => setTimeout(resolve, 10))
    const drainClose = timeline.append({
      phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain',
      actionId: 'drain-target-clock-1', replicaId: 'gateway-0', instanceId: 'gateway-0-instance-1',
      revision: SHA, connectionId: 'conn-drain-target', clientId: 1,
    })
    const drained = await drainPromise
    assert.ok(drained.evidence.observedCompletedAt)
    assert.ok(Date.parse(drained.evidence.observedCompletedAt) >= Date.parse(drained.exitedAt))
    const drainClass = classifyClientClosed({ timelineId: drainClose.timelineId }, {
      timeline: timeline.list(), lifecycleEvents: controller.listRecords(),
      runId: CONTEXT.runId, deploymentSha: SHA,
    })
    assert.equal(drainClass.classification, 'gateway_drain')

    const stopRecord = await controller.stopWorker({
      replicaId: 'room-worker-0', instanceId: 'room-worker-0-instance-1',
      expectedRevision: SHA, actionId: 'stop-target-clock-1', killSignal: 'SIGKILL',
    })
    assert.ok(stopRecord.evidence.observedCompletedAt)
    assert.ok(Date.parse(stopRecord.evidence.observedCompletedAt) >= Date.parse(stopRecord.exitedAt))
    timeline.append({
      phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'worker_stop',
      actionId: 'stop-target-clock-1', replicaId: 'gateway-1', instanceId: 'gateway-1-instance-1',
      revision: SHA, requestId: 'rc-target-1', connectionId: 'conn-stop-old', clientId: 2,
    })
    const stopClose = timeline.append({
      phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
      actionId: 'stop-target-clock-1', replicaId: 'gateway-1', instanceId: 'gateway-1-instance-1',
      revision: SHA, connectionId: 'conn-stop-old', clientId: 2,
    })
    timeline.append({
      phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'worker_stop',
      actionId: 'stop-target-clock-1', replicaId: 'gateway-1', instanceId: 'gateway-1-instance-1',
      revision: SHA, requestId: 'rc-target-1', connectionId: 'conn-stop-new', clientId: 2,
    })
    const report = collectDiagnosticsReport({
      runId: CONTEXT.runId, deploymentSha: SHA, timeline, lifecycleEvents: controller.listRecords(),
      clientClosed: [{ timelineId: drainClose.timelineId }, { timelineId: stopClose.timelineId }],
    })
    assert.equal(report.attribution.status, 'passed')
  } finally {
    await server.close()
  }
})

test('target secret file resolves only explicitly keyed values and never echoes failures', async () => {
  const { loadTargetSecretStore } = await import('./target-runtime.mjs')
  const resolve = await loadTargetSecretStore('fixture.json', async () => JSON.stringify({
    'secret://test/jwt': 'fixture-value',
  }))
  assert.equal(await resolve('secret://test/jwt'), 'fixture-value')
  await assert.rejects(resolve('secret://test/missing'), { code: 'TARGET_SECRET_MISSING' })
  await assert.rejects(loadTargetSecretStore('fixture.json', async () => '{sensitive'), {
    message: 'TARGET_SECRET_FILE_INVALID',
  })
})

test('target runtime binds TLS inventory, relay signals, occupancy inputs and writer quiescence', async (t) => {
  if (!tls) return t.skip('OpenSSL fixture unavailable')
  const { createServer } = await import('node:net')
  const { setTimeout: wait } = await import('node:timers/promises')
  const { connectKeeperRelayFromEnv, KEEPER_ENV } = await import('./fault-transport.mjs')
  const { createTargetRuntime } = await import('./target-runtime.mjs')
  const listener = createServer()
  await new Promise((resolve, reject) => {
    listener.once('error', reject)
    listener.listen(0, '127.0.0.1', resolve)
  })
  const port = listener.address().port
  await new Promise((resolve) => listener.close(resolve))

  const runContext = { ...CONTEXT, startedAt: new Date().toISOString() }
  const replicas = [gatewayView(0), workerView(), workerView('preparation-worker')]
    .map(({ startedAt, readyAt, ...replica }) => replica)
  const credentials = replicas.map(({ replicaId, instanceId }, index) => ({
    replicaId, instanceId, token: 'relay-fixture-token-initial-' + index,
  }))
  for (const [index, replica] of replicas.slice(0, 2).entries()) {
    credentials.push({
      replicaId: replica.replicaId, instanceId: replica.instanceId + '-next',
      token: 'relay-fixture-token-replacement-' + index,
    })
  }
  const workers = []
  async function connectPeer(credential, replica) {
    const { replicaId, instanceId, role, revision } = replica
    const peer = await connectKeeperRelayFromEnv({
      MOCK_AI: '1', AIKP_SYNTHETIC_CHILD: '1',
      [KEEPER_ENV.transport]: 'relay', [KEEPER_ENV.host]: '127.0.0.1', [KEEPER_ENV.port]: String(port),
      [KEEPER_ENV.caFile]: path.join(tempRoot, 'ca.pem'), [KEEPER_ENV.token]: credential.token,
      [KEEPER_ENV.runId]: RUN_ID, [KEEPER_ENV.replicaId]: replicaId, [KEEPER_ENV.instanceId]: instanceId,
      [KEEPER_ENV.role]: role, [KEEPER_ENV.revision]: revision,
    })
    void peer.closed.then(() => { replica.active = false; replica.ready = false })
    if (role === 'room-worker') {
      workers.push(peer)
      await peer.send({ type: 'worker-identity', roomWorkerId: 'database-lease-owner-1' })
    }
    if (role === 'preparation-worker') await peer.send({ type: 'preparation-ready' })
  }
  let starting
  const server = await startController(async (entry, res) => {
    const url = new URL(entry.url, 'https://fixture.example')
    if (url.pathname.endsWith('/v1/telemetry')) {
      assert.equal(entry.headers.authorization, 'Bearer ' + TOKEN)
      assert.equal(url.searchParams.get('runId'), RUN_ID)
      assert.equal(url.searchParams.get('deploymentSha'), SHA)
      sendJson(res, { schemaVersion: 1, runId: RUN_ID, deploymentSha: SHA, samples: [] })
      return
    }
    if (url.pathname === '/control/v1/actions') {
      const { actionId, operation, replicaId, instanceId, previousInstanceId } = entry.json
      const index = replicas.findIndex((replica) => replica.replicaId === replicaId)
      const replica = replicas[index]
      const result = { schemaVersion: 1, runId: RUN_ID, deploymentSha: SHA, actionId, operation }
      if (operation === 'stopWorker') {
        assert.equal(instanceId, replica.instanceId)
        await workers.at(-1).close()
        sendJson(res, { ...result, replica, exit: {
          exited: true, exitedAt: new Date().toISOString(), signal: 'SIGKILL',
        } })
      } else {
        assert.equal(operation, 'replaceWorker')
        assert.equal(previousInstanceId, replica.instanceId)
        const next = credentials.find((entry) => entry.replicaId === replicaId && entry.instanceId !== previousInstanceId)
        const replacement = { ...replica, instanceId: next.instanceId, active: true, ready: true }
        await connectPeer(next, replacement)
        replicas[index] = replacement
        sendJson(res, { ...result, replica: replacement, readyAt: new Date().toISOString() })
      }
      return
    }
    assert.equal(url.pathname, '/control/v1/replicas')
    starting ??= Promise.all(replicas.map((replica, index) => connectPeer(credentials[index], replica)))
    await starting
    sendJson(res, { ...envelope(replicas), generatedAt: new Date().toISOString() })
  })
  t.after(() => server.close())

  const ref = (key) => 'secret://test/' + key
  const values = {
    jwt: 'target-fixture-jwt-key-used-solely-in-tests',
    relay: JSON.stringify({
      host: '127.0.0.1', port, cert: tls.serverCert.toString(), key: tls.serverKey.toString(), credentials,
    }),
    db: JSON.stringify({ password: 'test-password' }),
    s3: JSON.stringify({ accessKeyId: 'test-access-id', secretAccessKey: 'test-access-key' }),
    service: JSON.stringify({ token: TOKEN }),
    ca: tls.caPem,
  }
  const options = {
    manifest: {
      ...manifest(server.endpoint),
      gateways: [replicas[0]], roomWorkers: [replicas[1]], preparationWorkers: [replicas[2]],
      database: { credentialsSecretRef: ref('db'), caSecretRef: ref('ca') },
      objectStorage: { credentialsSecretRef: ref('s3'), caSecretRef: ref('ca') },
      controller: { endpoint: server.endpoint, credentialsSecretRef: ref('service'), caSecretRef: ref('ca') },
      telemetry: { endpoint: server.origin, credentialsSecretRef: ref('service'), caSecretRef: ref('ca') },
      secrets: { jwtSecretRef: ref('jwt'), faultRelaySecretRef: ref('relay') },
    },
    runContext, secretStore: { resolve: (key) => values[key.split('/').at(-1)] },
  }
  await assert.rejects(createTargetRuntime({
    ...options,
    secretStore: { resolve(key) {
      if (key === ref('jwt')) throw new Error('private resolver diagnostic')
      return options.secretStore.resolve(key)
    } },
  }), { message: 'SECRET_RESOLUTION_FAILED at secrets.jwtSecretRef' })
  assert.equal(server.requests.length, 0)
  const runtime = await createTargetRuntime(options)
  t.after(() => runtime.close())

  const inventory = await runtime.initialize({ signal: AbortSignal.timeout(5000) })
  assert.equal(runtime.readyCount('gateway'), 1)
  assert.equal(runtime.readyCount('preparation-worker'), 1)
  assert.equal(runtime.connectionIdentity(inventory.gateways[0]).instanceId, replicas[0].instanceId)
  const [worker] = inventory.workers
  assert.equal(worker.roomWorkerId, 'database-lease-owner-1')
  assert.notEqual(worker.roomWorkerId, worker.instanceId)
  await assert.rejects(runtime.replace(worker, 'cancelled-replace', AbortSignal.abort()), { name: 'AbortError' })
  await assert.rejects(runtime.replace(worker, 'active-replace', AbortSignal.timeout(5000)), {
    code: 'TARGET_REPLACEMENT_UNAUTHORIZED',
  })
  assert.equal(runtime.readyCount('room-worker'), 1)
  assert.equal(server.requests.some((entry) => entry.method === 'POST'), false)
  const [peer] = workers
  const received = new Promise((resolve) => peer.onMessage(resolve))
  const armed = await runtime.armFault(worker, 'action-1')
  const message = await received
  assert.equal(message.requestId, armed.requestId)
  await peer.send({ ...message, type: 'fault', stage: 'ack' })
  for (let i = 0; i < 20 && !runtime.faultReached(worker, 'action-1', 'ack', armed.requestId); i++) await wait(10)
  assert.equal(runtime.faultReached(worker, 'action-1', 'ack', armed.requestId), true)
  assert.equal(runtime.faultReached(worker, 'action-1', 'ack', 'unrelated-command'), false)
  await runtime.lifecycle.stopWorker({
    actionId: 'stop-worker-1', replicaId: worker.replicaId,
    instanceId: worker.instanceId, expectedRevision: SHA, killSignal: 'SIGKILL',
  })
  const { replacement } = await runtime.replace(worker, 'replace-worker-1', AbortSignal.timeout(5000))
  assert.equal(replacement.instanceId, worker.instanceId + '-next')
  assert.equal(runtime.readyCount('room-worker'), 1)
  await runtime.quiesce()
  assert.equal(runtime.readyCount('room-worker'), 0)
  assert.throws(() => runtime.connectionIdentity(inventory.gateways[0]), { code: 'TARGET_GATEWAY_ORIGIN_MISMATCH' })
  assert.ok(replicas.every((entry) => !entry.active))
})

test('causal proof helpers reject malformed parameters and contradictory evidence metadata', () => {
  const exitedAt = '2026-12-19T00:00:09.995Z'
  const baseDrainRequest = {
    schemaVersion: 1, runId: RUN_ID, deploymentSha: SHA, actionId: 'proof-drain-1',
    operation: 'drainGateway', replicaId: 'gateway-1', role: 'gateway', instanceId: 'gateway-1-instance-1',
  }
  const baseStopRequest = {
    schemaVersion: 1, runId: RUN_ID, deploymentSha: SHA, actionId: 'proof-stop-1',
    operation: 'stopWorker', replicaId: 'room-worker-0', role: 'room-worker',
    instanceId: 'room-worker-0-instance-1', killSignal: 'SIGTERM',
  }
  const makeRecord = (request, evidenceOverrides = {}) => ({
    runId: request.runId,
    deploymentSha: request.deploymentSha,
    actionId: request.actionId,
    operation: request.operation,
    role: request.role,
    replicaId: request.replicaId,
    previousInstanceId: request.instanceId,
    exitedAt,
    evidence: {
      targetController: true,
      actionId: request.actionId,
      operation: request.operation,
      ...(request.operation === 'stopWorker' ? { killSignal: request.killSignal } : {}),
      ...(request.reason === undefined ? {} : { reason: request.reason }),
      causalProof: makeProofFixture(request, exitedAt),
      ...evidenceOverrides,
    },
  })

  // Baseline valid cases must pass.
  assert.equal(validTargetExitProof(makeProofFixture(baseDrainRequest, exitedAt), baseDrainRequest, exitedAt), true)
  const drainWithReason = { ...baseDrainRequest, reason: 'planned-drain' }
  assert.equal(validTargetExitProof(makeProofFixture(drainWithReason, exitedAt), drainWithReason, exitedAt), true)
  assert.equal(hasTargetExitProof(makeRecord(drainWithReason)), true)
  assert.equal(validTargetExitProof(makeProofFixture(baseStopRequest, exitedAt), baseStopRequest, exitedAt), true)
  assert.equal(hasTargetExitProof(makeRecord({ ...baseStopRequest, role: 'preparation-worker', killSignal: 'SIGKILL' })), true)

  // Malformed parameters and request identities must be rejected on direct calls.
  const invalidRequests = [
    ['stop-signal-sigint', { ...baseStopRequest, killSignal: 'SIGINT' }],
    ['stop-signal-sigfoo', { ...baseStopRequest, killSignal: 'SIGFOO' }],
    ['stop-signal-empty', { ...baseStopRequest, killSignal: '' }],
    ['stop-role-gateway', { ...baseStopRequest, role: 'gateway' }],
    ['stop-extra-reason', { ...baseStopRequest, reason: 'unexpected' }],
    ['drain-reason-empty', { ...baseDrainRequest, reason: '' }],
    ['drain-reason-too-long', { ...baseDrainRequest, reason: 'r'.repeat(257) }],
    ['drain-reason-number', { ...baseDrainRequest, reason: 123 }],
    ['drain-role-worker', { ...baseDrainRequest, role: 'room-worker' }],
    ['drain-extra-signal', { ...baseDrainRequest, killSignal: 'SIGTERM' }],
    ['invalid-runId', { ...baseDrainRequest, runId: 'bad id' }],
    ['invalid-sha-zero', { ...baseDrainRequest, deploymentSha: '0'.repeat(40) }],
    ['invalid-sha-short', { ...baseDrainRequest, deploymentSha: 'abcd' }],
    ['invalid-actionId', { ...baseDrainRequest, actionId: '' }],
    ['invalid-replicaId', { ...baseDrainRequest, replicaId: '../bad' }],
    ['invalid-instanceId', { ...baseDrainRequest, instanceId: ' ' }],
  ]
  for (const [label, request] of invalidRequests) {
    assert.equal(validTargetExitProof(makeProofFixture(request, exitedAt), request, exitedAt), false, label)
  }

  // Contradictory optional metadata and malformed params on records must be rejected.
  const invalidRecords = [
    ['record-stop-signal', makeRecord({ ...baseStopRequest, killSignal: 'SIGINT' })],
    ['record-drain-reason-empty', makeRecord(baseDrainRequest, { reason: '', causalProof: makeProofFixture({ ...baseDrainRequest, reason: '' }, exitedAt) })],
    ['record-drain-reason-long', makeRecord(baseDrainRequest, { reason: 'r'.repeat(257), causalProof: makeProofFixture({ ...baseDrainRequest, reason: 'r'.repeat(257) }, exitedAt) })],
    ['record-role-mismatch', { ...makeRecord(baseDrainRequest), role: 'room-worker' }],
    ['ev-actionId-mismatch', makeRecord(baseDrainRequest, { actionId: 'other-action' })],
    ['ev-operation-mismatch', makeRecord(baseDrainRequest, { operation: 'stopWorker' })],
    ['ev-runId-mismatch', makeRecord(baseDrainRequest, { runId: 'other-run' })],
    ['ev-sha-mismatch', makeRecord(baseDrainRequest, { deploymentSha: 'c'.repeat(40) })],
    ['ev-replicaId-mismatch', makeRecord(baseDrainRequest, { replicaId: 'other-replica' })],
    ['ev-instanceId-mismatch', makeRecord(baseDrainRequest, { instanceId: 'other-instance' })],
    ['ev-targetController-false', makeRecord(baseDrainRequest, { targetController: false })],
    ['ev-targetController-string', makeRecord(baseDrainRequest, { targetController: 'true' })],
  ]
  for (const [label, record] of invalidRecords) {
    assert.equal(targetExitRequestFromRecord(record), null, `${label} request`)
    assert.equal(hasTargetExitProof(record), false, `${label} proof`)
  }

  // Matching optional metadata fields must still pass.
  const matched = makeRecord(baseDrainRequest, {
    runId: RUN_ID,
    deploymentSha: SHA,
    replicaId: 'gateway-1',
    instanceId: 'gateway-1-instance-1',
  })
  assert.deepEqual(targetExitRequestFromRecord(matched), baseDrainRequest)
  assert.equal(hasTargetExitProof(matched), true)
})
