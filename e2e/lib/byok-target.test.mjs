import assert from 'node:assert/strict'
import { execFile, execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import http from 'node:http'
import https from 'node:https'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { createByokGuard, DOCUMENTED_LIMITS } from './byok-guard.mjs'
import { startByokRelay } from './byok-relay.mjs'
import {
  TARGET_BYOK_FAILURE_CODES,
  TargetByokError,
  parseTargetByokConfig,
  runTargetByokRehearsal,
} from './byok-target.mjs'

const require = createRequire(import.meta.url)
const { WebSocketServer } = require('ws')
const execFileAsync = promisify(execFile)
const cliPath = fileURLToPath(new URL('../byok-target.mjs', import.meta.url))

const TEST_AUTH_TOKEN = 'test-staging-auth-token-0123456789'
const REAL_PROVIDER_KEY = 'sk-real-provider-secret-do-not-forward-9999'
const REAL_PROVIDER_URL = 'https://provider.staging.example.test/v1'
const LIVE_GATEWAYS = ['https://gw1.staging.example.test', 'https://gw2.staging.example.test']
const LIVE_RELAY_URL = 'https://relay.staging.example.test/v1'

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

async function createTestTlsMaterial() {
  const openssl = findOpenSsl()
  if (!openssl) return null
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aikp-byok-target-tls-'))
  try {
    const run = args => execFileSync(openssl, args, {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    })
    run([
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-sha256', '-days', '2',
      '-subj', '/CN=AIKP Target BYOK Test CA', '-keyout', 'ca.key', '-out', 'ca.pem',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ])
    run([
      'req', '-newkey', 'rsa:2048', '-nodes', '-sha256',
      '-subj', '/CN=127.0.0.1', '-keyout', 'server.key', '-out', 'server.csr',
    ])
    await writeFile(path.join(dir, 'server.ext'), [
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
    return {
      caPem: await readFile(path.join(dir, 'ca.pem'), 'utf8'),
      cert: await readFile(path.join(dir, 'server.pem')),
      key: await readFile(path.join(dir, 'server.key')),
    }
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function readJsonBody(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  if (!chunks.length) return null
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function createSharedGatewayState(overrides = {}) {
  return {
    rooms: new Map(),
    settingsCalls: [],
    roomCreations: [],
    relayCalls: 0,
    relayUrl: null,
    expectedAuthToken: TEST_AUTH_TOKEN,
    forbiddenApiKey: REAL_PROVIDER_KEY,
    authMeStatus: 200,
    settingsStatus: 200,
    createRoomStatus: 200,
    createRoomOk: true,
    skipRelayOnOpening: false,
    skipRelayOnAction: false,
    emitRoomErrorOnJoin: false,
    ...overrides,
  }
}

async function callRelay(shared, stream = false) {
  const saved = shared.settingsCalls.at(-1)?.ai
  if (!shared.relayUrl || !saved) throw new Error('missing relay configuration in mock gateway')
  shared.relayCalls += 1
  const res = await fetch(`${shared.relayUrl}/v1/chat/completions`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${saved.apiKey}`,
    },
    body: JSON.stringify({
      model: saved.model,
      max_tokens: saved.maxTokens,
      stream,
    }),
  })
  await res.arrayBuffer()
  return res.ok
}

async function startMockGateway(shared, { tls = null } = {}) {
  const handler = async (req, res) => {
    const authHeader = req.headers.authorization
    if (authHeader !== `Bearer ${shared.expectedAuthToken}`) {
      res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: false }))
      return
    }
    const url = new URL(req.url, 'http://127.0.0.1')
    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      res.writeHead(shared.authMeStatus, { 'content-type': 'application/json' })
        .end(JSON.stringify(shared.authMeStatus === 200 ? { ok: true, user: { id: 42 } } : { ok: false }))
      return
    }
    if (req.method === 'PUT' && url.pathname === '/api/settings') {
      const body = await readJsonBody(req)
      shared.settingsCalls.push(body)
      if (body?.ai?.apiKey === shared.forbiddenApiKey || shared.settingsStatus !== 200) {
        res.writeHead(shared.settingsStatus === 200 ? 400 : shared.settingsStatus, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: false }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true }))
      return
    }
    if (req.method === 'POST' && url.pathname === '/api/rooms/solo') {
      const body = await readJsonBody(req)
      shared.roomCreations.push(body)
      if (shared.createRoomStatus !== 200 || shared.createRoomOk === false) {
        res.writeHead(shared.createRoomStatus, { 'content-type': 'application/json' })
          .end(JSON.stringify({ ok: false }))
        return
      }
      const roomId = `room-${randomUUID()}`
      shared.rooms.set(roomId, {
        roomId,
        storyId: body.storyId,
        workflow: body.workflow,
        messages: [],
        seq: 0,
      })
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, roomId }))
      return
    }
    res.writeHead(404).end()
  }

  const server = tls
    ? https.createServer({ cert: tls.cert, key: tls.key }, handler)
    : http.createServer(handler)
  const wss = new WebSocketServer({ server, path: '/ws' })
  wss.on('connection', (socket, req) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    if (url.searchParams.get('token') !== shared.expectedAuthToken) {
      socket.close(1008)
      return
    }
    socket.on('message', async raw => {
      let frame
      try { frame = JSON.parse(String(raw)) } catch { return }
      const room = shared.rooms.get(frame.roomId)
      if (!room) {
        socket.send(JSON.stringify({ type: 'room:error', roomId: frame.roomId, error: 'room not found' }))
        return
      }
      if (frame.type === 'room:join') {
        if (shared.emitRoomErrorOnJoin) {
          socket.send(JSON.stringify({ type: 'room:error', roomId: room.roomId, error: 'room operation unavailable' }))
          return
        }
        socket.send(JSON.stringify({
          type: 'room:state',
          roomId: room.roomId,
          snapshot: { phase: 'playing', messages: [...room.messages] },
        }))
        if (!room.messages.some(message => message.role === 'kp')) {
          if (!shared.skipRelayOnOpening) await callRelay(shared, false)
          const message = { id: `kp-${randomUUID()}`, role: 'kp', content: 'Opening.' }
          room.messages.push(message)
          room.seq += 1
          socket.send(JSON.stringify({
            type: 'room:event',
            roomId: room.roomId,
            seq: room.seq,
            eventType: 'message_appended',
            payload: { message },
          }))
        }
        return
      }
      if (frame.type === 'room:action') {
        socket.send(JSON.stringify({
          type: 'room:action:result',
          roomId: room.roomId,
          actionId: frame.actionId,
          status: 'pending',
        }))
        if (!shared.skipRelayOnAction) await callRelay(shared, true)
        const message = { id: `kp-${randomUUID()}`, role: 'kp', content: 'Turn reply.' }
        room.messages.push(message)
        room.seq += 1
        socket.send(JSON.stringify({
          type: 'room:event',
          roomId: room.roomId,
          seq: room.seq,
          eventType: 'message_appended',
          payload: { message },
        }))
      }
    })
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  return {
    origin: `${tls ? 'https' : 'http'}://127.0.0.1:${port}`,
    async close() {
      for (const client of wss.clients) client.terminate()
      await new Promise(resolve => wss.close(resolve))
      await new Promise(resolve => server.close(resolve))
    },
  }
}

async function allocateFreePort() {
  const probe = http.createServer()
  await new Promise(resolve => probe.listen(0, '127.0.0.1', resolve))
  const port = probe.address().port
  await new Promise(resolve => probe.close(resolve))
  return port
}

function validLiveEnv(overrides = {}) {
  return {
    STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN,
    STAGING_BYOK_APPROVED: '1',
    STAGING_BYOK_API_KEY: REAL_PROVIDER_KEY,
    STAGING_BYOK_PROVIDER_URL: REAL_PROVIDER_URL,
    STAGING_BYOK_MODEL: 'gemini-3.5-flash-lite',
    STAGING_BYOK_SPEND_CAP_MICROS: '500',
    STAGING_BYOK_REQUEST_COST_MICROS: '10',
    STAGING_BYOK_WINDOW_MS: '60000',
    STAGING_BYOK_MAX_OUTPUT_TOKENS: '256',
    ...overrides,
  }
}

function assertTargetError(fn, expectedCode, forbiddenValues = []) {
  assert.throws(fn, error => {
    assert.ok(error instanceof TargetByokError)
    assert.equal(error.code, expectedCode)
    assert.ok(TARGET_BYOK_FAILURE_CODES.includes(error.code))
    for (const secret of forbiddenValues) {
      assert.equal(error.message.includes(secret), false)
    }
    return true
  })
}

test('smoke runs across two distinct mock gateways with cross-gateway reconnect and clean redaction', async t => {
  const shared = createSharedGatewayState()
  const gw1 = await startMockGateway(shared)
  const gw2 = await startMockGateway(shared)
  t.after(async () => {
    await gw1.close()
    await gw2.close()
  })

  const storyIds = ['story-alpha-126', 'story-beta-126']
  const config = parseTargetByokConfig({
    options: {
      gatewayOrigins: [gw1.origin, gw2.origin],
      storyIds,
      workflow: 'rag',
    },
    env: {
      STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN,
      STAGING_BYOK_API_KEY: REAL_PROVIDER_KEY,
      STAGING_BYOK_PROVIDER_URL: REAL_PROVIDER_URL,
    },
  })
  assert.equal(config.mode, 'mock')
  assert.equal(config.live, null)

  let readyInfo = null
  const { report, ok } = await runTargetByokRehearsal({
    ...config,
    onRelayReady(info) {
      readyInfo = info
      shared.relayUrl = info.url
      assert.equal('token' in info, false)
      assert.equal('relayToken' in info, false)
    },
  })

  assert.equal(ok, true)
  assert.ok(readyInfo && readyInfo.port > 0)
  assert.equal(report.schemaVersion, 2)
  assert.equal(report.kind, 'aikp-target-byok-report')
  assert.equal(report.mode, 'mock')
  assert.equal(report.scenario, 'smoke')
  assert.equal(report.workflow, 'rag')
  assert.equal(report.status, 'completed')
  assert.equal(report.stopReason, 'turn_limit')
  assert.deepEqual(report.gateways, {
    configuredCount: 2,
    distinctOrigins: true,
    primaryConnected: true,
    secondaryConnected: true,
  })
  assert.deepEqual(report.rooms, { created: 2, reachedPlaying: 2 })
  assert.deepEqual(report.reconnects, { attempted: 1, verified: 1 })
  assert.ok(report.postReconnectTurns >= 2)
  assert.equal(report.metrics.spending.pendingRequests, 0)
  assert.deepEqual(report.reportRedaction, { verified: true, replacements: 0 })
  assert.equal(report.failureStage, null)
  assert.equal(report.failureCode, null)

  assert.equal(shared.settingsCalls.length, 1)
  assert.notEqual(shared.settingsCalls[0].ai.apiKey, REAL_PROVIDER_KEY)
  assert.equal(shared.settingsCalls[0].ai.baseUrl, 'https://byok-relay.invalid/v1')
  assert.deepEqual(shared.roomCreations.map(room => room.workflow), ['rag', 'rag'])

  const serialized = JSON.stringify(report)
  const forbidden = [
    TEST_AUTH_TOKEN,
    REAL_PROVIDER_KEY,
    REAL_PROVIDER_URL,
    shared.settingsCalls[0].ai.apiKey,
    gw1.origin,
    gw2.origin,
    config.relayBaseUrl,
    ...storyIds,
    ...shared.rooms.keys(),
  ]
  for (const value of forbidden) {
    assert.equal(serialized.includes(value), false, `report leaked ${value}`)
  }
})

for (const [scenario, expectedStop] of [
  ['guard-deadline', 'time_limit'],
  ['guard-turns', 'turn_limit'],
  ['guard-requests', 'request_limit'],
  ['guard-spend', 'spending_cap'],
]) {
  test(`mock scenario ${scenario} stops with ${expectedStop}`, async t => {
    const shared = createSharedGatewayState()
    const gw1 = await startMockGateway(shared)
    const gw2 = await startMockGateway(shared)
    t.after(async () => {
      await gw1.close()
      await gw2.close()
    })

    const config = parseTargetByokConfig({
      options: {
        scenario,
        gatewayOrigins: [gw1.origin, gw2.origin],
        storyIds: ['story-guard-1'],
      },
      env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
    })
    assert.deepEqual(config.storyIds, ['story-guard-1', 'story-guard-1'])

    const { report, ok } = await runTargetByokRehearsal({
      ...config,
      onRelayReady(info) { shared.relayUrl = info.url },
    })
    assert.equal(ok, true, JSON.stringify(report))
    assert.equal(report.status, 'completed')
    assert.equal(report.stopReason, expectedStop)
    assert.equal(report.metrics.spending.pendingRequests, 0)
    assert.deepEqual(report.reportRedaction, { verified: true, replacements: 0 })
    if (scenario === 'guard-deadline') {
      assert.equal(report.metrics.providerRequests, 0)
      assert.equal(report.metrics.blockedRequests, 1)
    }
  })
}

test('custom relayBindPort binds the relay on the requested loopback port', async () => {
  const port = await allocateFreePort()
  const config = parseTargetByokConfig({
    options: {
      scenario: 'guard-deadline',
      gatewayOrigins: ['http://127.0.0.1:1', 'http://127.0.0.1:2'],
      storyIds: ['story-port-1'],
      relayBindPort: port,
    },
    env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
  })
  let observedPort = null
  const { report, ok } = await runTargetByokRehearsal({
    ...config,
    onRelayReady(info) { observedPort = info.port },
  })
  assert.equal(ok, true)
  assert.equal(observedPort, port)
  assert.equal(report.stopReason, 'time_limit')
})

test('HTTPS gateways succeed with matching gatewayCaPem and fail closed without it', async t => {
  const tls = await createTestTlsMaterial()
  if (!tls) {
    t.skip('openssl unavailable')
    return
  }
  const shared = createSharedGatewayState()
  const gw1 = await startMockGateway(shared, { tls })
  const gw2 = await startMockGateway(shared, { tls })
  t.after(async () => {
    await gw1.close()
    await gw2.close()
  })

  const withCa = parseTargetByokConfig({
    options: {
      scenario: 'guard-turns',
      gatewayOrigins: [gw1.origin, gw2.origin],
      storyIds: ['story-tls-1', 'story-tls-2'],
      gatewayCaPem: tls.caPem,
    },
    env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
  })
  const okRun = await runTargetByokRehearsal({
    ...withCa,
    onRelayReady(info) { shared.relayUrl = info.url },
  })
  assert.equal(okRun.ok, true)
  assert.equal(okRun.report.status, 'completed')
  assert.equal(okRun.report.gateways.primaryConnected, true)

  const withoutCa = parseTargetByokConfig({
    options: {
      scenario: 'guard-turns',
      gatewayOrigins: [gw1.origin, gw2.origin],
      storyIds: ['story-tls-1', 'story-tls-2'],
    },
    env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
  })
  const badRun = await runTargetByokRehearsal({
    ...withoutCa,
    onRelayReady(info) { shared.relayUrl = info.url },
  })
  assert.equal(badRun.ok, false)
  assert.equal(badRun.report.status, 'failed')
  assert.equal(badRun.report.failureStage, 'auth_check')
  assert.equal(badRun.report.failureCode, 'AUTH_CHECK_FAILED')
})

test('parseTargetByokConfig accepts valid live configuration and Gemini usage opt-in', () => {
  const geminiUrl = 'https://generativelanguage.googleapis.com/v1beta/openai'
  const config = parseTargetByokConfig({
    options: {
      live: true,
      gatewayOrigins: LIVE_GATEWAYS,
      storyIds: ['story-live-1'],
      relayBaseUrl: LIVE_RELAY_URL,
      relayBindPort: 8443,
    },
    env: validLiveEnv({
      STAGING_BYOK_PROVIDER_URL: geminiUrl,
      STAGING_BYOK_GEMINI_USAGE: '1',
    }),
  })
  assert.equal(config.mode, 'live')
  assert.equal(config.usageEnabled, true)
  assert.deepEqual(config.storyIds, ['story-live-1', 'story-live-1'])
  assert.equal(config.relayBindPort, 8443)
  assert.equal(config.maxOutputTokens, 256)
  assert.equal(config.durationMs, 60_000)
  assert.equal(config.spendCapMicros, 500)
  assert.equal(config.requestCostMicros, 10)
  assert.equal(config.live.apiKey, REAL_PROVIDER_KEY)
  assert.equal(config.live.url, geminiUrl)
})

test('parseTargetByokConfig enforces live approval, protocol, host safety, and bounds', async () => {
  assertTargetError(() => parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({ STAGING_BYOK_APPROVED: '0' }),
  }), 'LIVE_APPROVAL_REQUIRED', [TEST_AUTH_TOKEN, REAL_PROVIDER_KEY, REAL_PROVIDER_URL])

  for (const scenario of ['guard-deadline', 'guard-turns', 'guard-requests', 'guard-spend']) {
    assertTargetError(() => parseTargetByokConfig({
      options: { live: true, scenario, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
      env: validLiveEnv(),
    }), 'GUARD_SCENARIO_LIVE_FORBIDDEN')
  }

  assertTargetError(() => parseTargetByokConfig({
    options: {
      live: true,
      gatewayOrigins: ['http://gw1.staging.example.test', LIVE_GATEWAYS[1]],
      storyIds: ['s1'],
      relayBaseUrl: LIVE_RELAY_URL,
    },
    env: validLiveEnv(),
  }), 'GATEWAY_ORIGIN_INSECURE')

  const unsafeHosts = [
    'localhost', 'sub.localhost', 'localhost.localdomain', 'sub.localhost.localdomain',
    '127.0.0.1', '0.0.0.0', '10.0.0.1', '172.16.0.1', '192.168.1.1', '169.254.1.1',
    '[::]', '[::1]', '[::ffff:127.0.0.1]', '[::ffff:7f00:1]', '[::ffff:10.0.0.1]',
    '[::ffff:0:127.0.0.1]', '[64:ff9b::127.0.0.1]', '[2002:7f00:1::]', '[2001:0::1]',
    '[fc00::1]', '[fe80::1]',
  ]
  for (const host of unsafeHosts) {
    assertTargetError(() => parseTargetByokConfig({
      options: {
        live: true,
        gatewayOrigins: [`https://${host}`, LIVE_GATEWAYS[1]],
        storyIds: ['s1'],
        relayBaseUrl: LIVE_RELAY_URL,
      },
      env: validLiveEnv(),
    }), 'GATEWAY_ORIGIN_UNSAFE_HOST', [host, REAL_PROVIDER_KEY])
  }

  assertTargetError(() => parseTargetByokConfig({
    options: {
      live: true,
      gatewayOrigins: [LIVE_GATEWAYS[0], LIVE_GATEWAYS[0]],
      storyIds: ['s1'],
      relayBaseUrl: LIVE_RELAY_URL,
    },
    env: validLiveEnv(),
  }), 'GATEWAY_ORIGINS_NOT_DISTINCT')

  for (const badOrigin of [
    'https://gw1.staging.example.test/',
    'https://gw1.staging.example.test/api',
    'https://gw1.staging.example.test?x=1',
    'https://gw1.staging.example.test#frag',
    'https://user:pass@gw1.staging.example.test',
    'https://gw1.staging.example.test:443',
  ]) {
    assertTargetError(() => parseTargetByokConfig({
      options: {
        live: true,
        gatewayOrigins: [badOrigin, LIVE_GATEWAYS[1]],
        storyIds: ['s1'],
        relayBaseUrl: LIVE_RELAY_URL,
      },
      env: validLiveEnv(),
    }), 'INVALID_GATEWAY_ORIGINS', [badOrigin])
  }

  for (const badToken of [undefined, '', 'short-token', 'token with space 012345', 'non-ascii-é-0123456789']) {
    assertTargetError(() => parseTargetByokConfig({
      options: { gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'] },
      env: { STAGING_BYOK_AUTH_TOKEN: badToken },
    }), 'INVALID_AUTH_TOKEN', badToken ? [badToken] : [])
  }

  for (const badStoryIds of [[], [''], ['a', 'b', 'c'], ['bad story id']]) {
    assertTargetError(() => parseTargetByokConfig({
      options: { gatewayOrigins: LIVE_GATEWAYS, storyIds: badStoryIds },
      env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
    }), 'INVALID_STORY_IDS')
  }

  assertTargetError(() => parseTargetByokConfig({
    options: { workflow: 'legacy', gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'] },
    env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
  }), 'INVALID_WORKFLOW')

  assertTargetError(() => parseTargetByokConfig({
    options: { scenario: 'unknown', gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'] },
    env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
  }), 'INVALID_SCENARIO')

  for (const badPort of [-1, 65_536, 1.5, '80', Number.NaN]) {
    assertTargetError(() => parseTargetByokConfig({
      options: { gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBindPort: badPort },
      env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
    }), 'INVALID_RELAY_PORT')
  }

  assertTargetError(() => parseTargetByokConfig({
    options: { gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], gatewayCaPem: 'not-a-pem' },
    env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
  }), 'INVALID_GATEWAY_CA')

  const tls = await createTestTlsMaterial()
  if (tls) {
    assertTargetError(() => parseTargetByokConfig({
      options: { gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], gatewayCaPem: tls.cert.toString('utf8') },
      env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
    }), 'INVALID_GATEWAY_CA')
  }

  for (const badMax of ['0', '2561', '1.5', 'abc']) {
    assertTargetError(() => parseTargetByokConfig({
      options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
      env: validLiveEnv({ STAGING_BYOK_MAX_OUTPUT_TOKENS: badMax }),
    }), 'INVALID_MAX_OUTPUT_TOKENS')
  }

  for (const badWindow of ['0', String(DOCUMENTED_LIMITS.durationMs + 1)]) {
    assertTargetError(() => parseTargetByokConfig({
      options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
      env: validLiveEnv({ STAGING_BYOK_WINDOW_MS: badWindow }),
    }), 'INVALID_DURATION_MS')
  }

  for (const badCap of [undefined, '0', '-5']) {
    assertTargetError(() => parseTargetByokConfig({
      options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
      env: validLiveEnv({ STAGING_BYOK_SPEND_CAP_MICROS: badCap }),
    }), 'INVALID_SPEND_CAP')
  }

  for (const badCost of [undefined, '0', '501']) {
    assertTargetError(() => parseTargetByokConfig({
      options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
      env: validLiveEnv({ STAGING_BYOK_REQUEST_COST_MICROS: badCost }),
    }), 'INVALID_REQUEST_COST')
  }

  for (const badRelay of [
    undefined,
    'http://relay.staging.example.test/v1',
    'https://relay.staging.example.test/v1/chat/completions',
    'https://relay.staging.example.test/v1/chat/completions/',
    'https://relay.staging.example.test/v1?x=1',
    'https://relay.staging.example.test/v1#h',
    'https://u:p@relay.staging.example.test/v1',
  ]) {
    assertTargetError(() => parseTargetByokConfig({
      options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: badRelay },
      env: validLiveEnv(),
    }), 'INVALID_RELAY_BASE_URL')
  }

  assertTargetError(() => parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: 'https://10.0.0.2/v1' },
    env: validLiveEnv(),
  }), 'RELAY_BASE_URL_UNSAFE_HOST')

  assertTargetError(() => parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({ STAGING_BYOK_PROVIDER_URL: 'https://provider.staging.example.test/v1/chat/completions' }),
  }), 'INVALID_PROVIDER_URL')

  assertTargetError(() => parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({ STAGING_BYOK_PROVIDER_URL: 'https://127.0.0.1/v1' }),
  }), 'PROVIDER_URL_UNSAFE_HOST')

  assertTargetError(() => parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({ STAGING_BYOK_MODEL: '  ' }),
  }), 'INVALID_MODEL')

  assertTargetError(() => parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({ STAGING_BYOK_API_KEY: '  ' }),
  }), 'INVALID_LIVE_CONFIG')

  assertTargetError(() => parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({ STAGING_BYOK_GEMINI_USAGE: '1' }),
  }), 'INVALID_LIVE_CONFIG')

  assertTargetError(() => parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({
      STAGING_BYOK_PROVIDER_URL: 'https://generativelanguage.googleapis.com/v1beta/openai',
      STAGING_BYOK_MODEL: 'other-model',
      STAGING_BYOK_GEMINI_USAGE: '1',
    }),
  }), 'INVALID_LIVE_CONFIG')

  assertTargetError(() => parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({
      STAGING_BYOK_PROVIDER_URL: 'https://generativelanguage.googleapis.com:8443/v1beta/openai',
      STAGING_BYOK_GEMINI_USAGE: '1',
    }),
  }), 'INVALID_LIVE_CONFIG')

  for (const field of ['actionTimeoutMs', 'connectTimeoutMs']) {
    assertTargetError(() => parseTargetByokConfig({
      options: { gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], [field]: 2_147_483_648 },
      env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
    }), 'INVALID_TIMEOUT')
  }

  assert.ok(TARGET_BYOK_FAILURE_CODES.includes('INVALID_REPORT_PATH'))
  assert.ok(TARGET_BYOK_FAILURE_CODES.includes('REPORT_FILE_UNAVAILABLE'))
})

for (const [label, overrides, expectedStage, expectedCode] of [
  ['provider response missing', { skipRelayOnOpening: true }, 'room_1_play', 'PROVIDER_RESPONSE_MISSING'],
  ['room operation failed', { emitRoomErrorOnJoin: true }, 'room_1_play', 'ROOM_OPERATION_FAILED'],
  ['fixture api failed status', { createRoomStatus: 500 }, 'room_1_create', 'FIXTURE_API_FAILED'],
  ['fixture api failed ok false', { createRoomOk: false }, 'room_1_create', 'FIXTURE_API_FAILED'],
  ['settings save failed', { settingsStatus: 500 }, 'save_provider_settings', 'SETTINGS_SAVE_FAILED'],
  ['auth check failed', { authMeStatus: 401 }, 'auth_check', 'AUTH_CHECK_FAILED'],
]) {
  test(`runtime reports ${expectedCode} for ${label}`, async t => {
    const shared = createSharedGatewayState(overrides)
    const gw1 = await startMockGateway(shared)
    const gw2 = await startMockGateway(shared)
    t.after(async () => {
      await gw1.close()
      await gw2.close()
    })

    const config = parseTargetByokConfig({
      options: {
        scenario: 'guard-turns',
        gatewayOrigins: [gw1.origin, gw2.origin],
        storyIds: ['story-neg-1', 'story-neg-2'],
        actionTimeoutMs: 2_000,
      },
      env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
    })

    const { report, ok } = await runTargetByokRehearsal({
      ...config,
      onRelayReady(info) { shared.relayUrl = info.url },
    })
    assert.equal(ok, false)
    assert.equal(report.status, 'failed')
    assert.equal(report.failureStage, expectedStage)
    assert.equal(report.failureCode, expectedCode)
    assert.equal(report.metrics.spending.pendingRequests, 0)
  })
}

test('runtime fails closed with SECRET_LEAK_DETECTED when redaction replaces a value', async () => {
  const cases = [
    { storyIds: ['completed'], maxOutputTokens: 128, scenario: 'guard-deadline' },
    { storyIds: ['true'], maxOutputTokens: 128, scenario: 'guard-deadline' },
    { storyIds: ['null'], maxOutputTokens: 128, scenario: 'guard-deadline' },
    { storyIds: ['2560'], maxOutputTokens: 2560, scenario: 'guard-deadline' },
    { storyIds: ['false'], maxOutputTokens: 128, scenario: 'guard-turns' },
  ]
  for (const entry of cases) {
    const config = parseTargetByokConfig({
      options: {
        scenario: entry.scenario,
        gatewayOrigins: ['http://127.0.0.1:1', 'http://127.0.0.1:2'],
        storyIds: entry.storyIds,
        maxOutputTokens: entry.maxOutputTokens,
        actionTimeoutMs: 1_000,
      },
      env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
    })
    const { report, ok } = await runTargetByokRehearsal(config)
    assert.equal(ok, false, `expected failure for ${entry.storyIds[0]}`)
    assert.equal(report.status, 'failed')
    assert.equal(report.failureStage, 'redaction')
    assert.equal(report.failureCode, 'SECRET_LEAK_DETECTED')
    assert.equal(report.reportRedaction.verified, true)
    assert.ok(report.reportRedaction.replacements >= 1)
  }
})

test('CLI refuses overwriting existing report, rejects secret argv flags, and runs mock guard-deadline', async t => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'aikp-byok-cli-'))
  t.after(() => rm(tempDir, { recursive: true, force: true }))

  const existingPath = path.join(tempDir, 'existing.json')
  await writeFile(existingPath, 'keep-me\n', 'utf8')
  await assert.rejects(
    execFileAsync(process.execPath, [
      cliPath,
      '--report', existingPath,
      '--gateways', 'http://127.0.0.1:1,http://127.0.0.1:2',
      '--story-ids', 'story-cli-1',
      '--scenario', 'guard-deadline',
    ], { env: { ...process.env, STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN } }),
    error => {
      assert.equal(error.code, 1)
      assert.equal(error.stderr.trim(), 'REPORT_FILE_UNAVAILABLE')
      return true
    },
  )
  assert.equal(await readFile(existingPath, 'utf8'), 'keep-me\n')

  const forbiddenFlagPath = path.join(tempDir, 'forbidden.json')
  await assert.rejects(
    execFileAsync(process.execPath, [
      cliPath,
      '--report', forbiddenFlagPath,
      '--gateways', 'http://127.0.0.1:1,http://127.0.0.1:2',
      '--story-ids', 'story-cli-1',
      '--auth-token', TEST_AUTH_TOKEN,
    ], { env: { ...process.env } }),
    error => {
      assert.equal(error.code, 1)
      assert.equal(error.stderr.includes(TEST_AUTH_TOKEN), false)
      assert.equal(error.stdout.includes(TEST_AUTH_TOKEN), false)
      return true
    },
  )

  const reportPath = path.join(tempDir, 'guard-deadline.json')
  const { stdout } = await execFileAsync(process.execPath, [
    cliPath,
    '--report', reportPath,
    '--gateways', 'http://127.0.0.1:1,http://127.0.0.1:2',
    '--story-ids', 'story-cli-1',
    '--scenario', 'guard-deadline',
  ], { env: { ...process.env, STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN } })
  const fromFile = JSON.parse(await readFile(reportPath, 'utf8'))
  const fromStdout = JSON.parse(stdout)
  assert.deepEqual(fromFile, fromStdout)
  assert.equal(fromFile.schemaVersion, 2)
  assert.equal(fromFile.kind, 'aikp-target-byok-report')
  assert.equal(fromFile.status, 'completed')
  assert.equal(fromFile.stopReason, 'time_limit')
  assert.deepEqual(fromFile.reportRedaction, { verified: true, replacements: 0 })
  assert.equal(stdout.includes(TEST_AUTH_TOKEN), false)

  const literalReportPath = path.join(tempDir, 'literal-collision.json')
  await assert.rejects(
    execFileAsync(process.execPath, [
      cliPath,
      '--report', literalReportPath,
      '--gateways', 'http://127.0.0.1:1,http://127.0.0.1:2',
      '--story-ids', 'true',
      '--scenario', 'guard-deadline',
    ], { env: { ...process.env, STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN } }),
    error => {
      assert.equal(error.code, 1)
      return true
    },
  )
  const literalReport = JSON.parse(await readFile(literalReportPath, 'utf8'))
  assert.equal(literalReport.status, 'failed')
  assert.equal(literalReport.failureStage, 'redaction')
  assert.equal(literalReport.failureCode, 'SECRET_LEAK_DETECTED')
  assert.equal(literalReport.reportRedaction.verified, true)
  assert.ok(literalReport.reportRedaction.replacements >= 1)
})

test('startByokRelay validates optional port parameter and binds explicit loopback port', async t => {
  const guard = createByokGuard({ durationMs: 30_000, requestLimit: 1, turnLimit: 1, spendCapMicros: 1, requestCostMicros: 1 })
  for (const badPort of [-1, 65_536, 1.5, '80']) {
    await assert.rejects(
      startByokRelay({ token: 'relay-token', guard, liveUrl: null, model: 'test-model', port: badPort }),
      /invalid relay port/,
    )
  }
  const port = await allocateFreePort()
  const relay = await startByokRelay({ token: 'relay-token', guard, liveUrl: null, model: 'test-model', port })
  t.after(() => relay.close())
  assert.equal(relay.url, `http://127.0.0.1:${port}`)
})

test('parseTargetByokConfig manages OpenCode Go opencodeSession with strict isolation and redaction', async () => {
  const goUrl = 'https://opencode.ai/inference/go/openai/v1'
  const autoConfig = parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({ STAGING_BYOK_PROVIDER_URL: goUrl }),
  })
  assert.match(autoConfig.opencodeSession, /^ses_[0-9a-f]{24}$/)

  const explicitSession = 'ses_explicit_opencode_go_01'
  const explicitConfig = parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({
      STAGING_BYOK_PROVIDER_URL: goUrl,
      STAGING_BYOK_OPENCODE_SESSION: explicitSession,
    }),
  })
  assert.equal(explicitConfig.opencodeSession, explicitSession)

  const nonGoConfig = parseTargetByokConfig({
    options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
    env: validLiveEnv({
      STAGING_BYOK_PROVIDER_URL: REAL_PROVIDER_URL,
      STAGING_BYOK_OPENCODE_SESSION: explicitSession,
    }),
  })
  assert.equal(nonGoConfig.opencodeSession, null)

  const mockConfig = parseTargetByokConfig({
    options: { gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'] },
    env: {
      STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN,
      STAGING_BYOK_OPENCODE_SESSION: explicitSession,
    },
  })
  assert.equal(mockConfig.opencodeSession, null)

  for (const badSession of ['bad-session', 'ses_bad space', 'ses_', 'ses_bad\r\ninjected']) {
    assertTargetError(() => parseTargetByokConfig({
      options: { live: true, gatewayOrigins: LIVE_GATEWAYS, storyIds: ['s1'], relayBaseUrl: LIVE_RELAY_URL },
      env: validLiveEnv({
        STAGING_BYOK_PROVIDER_URL: goUrl,
        STAGING_BYOK_OPENCODE_SESSION: badSession,
      }),
    }), 'INVALID_OPENCODE_SESSION', [badSession])
  }

  const leakCheckConfig = parseTargetByokConfig({
    options: {
      scenario: 'guard-deadline',
      gatewayOrigins: ['http://127.0.0.1:1', 'http://127.0.0.1:2'],
      storyIds: ['story-oc-redact'],
      actionTimeoutMs: 1_000,
    },
    env: { STAGING_BYOK_AUTH_TOKEN: TEST_AUTH_TOKEN },
  })
  const cleanRun = await runTargetByokRehearsal({ ...leakCheckConfig, opencodeSession: explicitSession })
  assert.equal(cleanRun.ok, true)
  assert.equal(JSON.stringify(cleanRun.report).includes(explicitSession), false)

  const leakedRun = await runTargetByokRehearsal({ ...leakCheckConfig, opencodeSession: 'relay_start' })
  assert.equal(leakedRun.ok, false)
  assert.equal(leakedRun.report.status, 'failed')
  assert.equal(leakedRun.report.failureStage, 'redaction')
  assert.equal(leakedRun.report.failureCode, 'SECRET_LEAK_DETECTED')
  assert.equal(leakedRun.report.reportRedaction.verified, true)
  assert.ok(leakedRun.report.reportRedaction.replacements >= 1)
})
