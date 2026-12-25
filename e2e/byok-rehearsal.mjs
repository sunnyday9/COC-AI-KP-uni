#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile, open } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createByokGuard, DOCUMENTED_LIMITS } from './lib/byok-guard.mjs'
import { isOpencodeGoUrl, startByokRelay } from './lib/byok-relay.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const { values } = parseArgs({ options: {
  report: { type: 'string' }, scenario: { type: 'string', default: 'smoke' }, live: { type: 'boolean', default: false },
}, strict: true })
if (!values.report) throw new Error('Usage: node e2e/byok-rehearsal.mjs --report <new-file> [--scenario smoke|guard-deadline|guard-turns|guard-requests|guard-spend] [--live]')
const reportPath = path.resolve(values.report)
const scenarios = new Set(['smoke', 'guard-deadline', 'guard-turns', 'guard-requests', 'guard-spend'])
if (!scenarios.has(values.scenario)) throw new Error('invalid scenario')
if (values.scenario !== 'smoke' && values.live) throw new Error('guard scenarios are mock-only')

function liveConfig() {
  if (!values.live) return null
  if (process.env.STAGING_BYOK_APPROVED !== '1') throw new Error('live rehearsal requires STAGING_BYOK_APPROVED=1')
  const apiKey = process.env.STAGING_BYOK_API_KEY?.trim()
  const model = process.env.STAGING_BYOK_MODEL
  const rawUrl = process.env.STAGING_BYOK_PROVIDER_URL
  const spendCapMicros = Number(process.env.STAGING_BYOK_SPEND_CAP_MICROS)
  const requestCostMicros = Number(process.env.STAGING_BYOK_REQUEST_COST_MICROS)
  const durationMs = Number(process.env.STAGING_BYOK_WINDOW_MS ?? DOCUMENTED_LIMITS.durationMs)
  const maxOutputTokens = Number(process.env.STAGING_BYOK_MAX_OUTPUT_TOKENS ?? 128)
  const usageEnabled = process.env.STAGING_BYOK_GEMINI_USAGE === '1'
  if (!apiKey || !model?.trim() || !rawUrl) throw new Error('live rehearsal requires provider URL, key and model environment values')
  let url
  try { url = new URL(rawUrl) } catch { throw new Error('invalid approved provider URL') }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash || url.pathname.endsWith('/chat/completions')) {
    throw new Error('approved provider URL must be a fixed HTTPS Chat Completions base URL')
  }
  if (!Number.isSafeInteger(spendCapMicros) || spendCapMicros < 1 ||
      !Number.isSafeInteger(requestCostMicros) || requestCostMicros < 1 || requestCostMicros > spendCapMicros ||
      !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > DOCUMENTED_LIMITS.durationMs) {
    throw new Error('live rehearsal requires bounded integer time and per-request/total cost approvals')
  }
  if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 2560) {
    throw new Error('live rehearsal requires a valid output token limit')
  }
  return { apiKey, model: model.trim(), url, spendCapMicros, requestCostMicros, durationMs, maxOutputTokens, usageEnabled }
}

const live = liveConfig()
const maxOutputTokens = live?.maxOutputTokens ?? 128
const reportHandle = await open(reportPath, 'wx')
const scratch = await mkdtemp(path.join(os.tmpdir(), 'byok-rehearsal-'))
const appChildren = []
const startedAt = new Date().toISOString()
const guardOptions = values.scenario === 'guard-deadline'
  ? { durationMs: 1 }
  : values.scenario === 'guard-turns'
    ? { turnLimit: 1 }
    : values.scenario === 'guard-requests'
      ? { requestLimit: 1 }
      : values.scenario === 'guard-spend'
        ? { spendCapMicros: 1, requestCostMicros: 1 }
        : {}
const guard = createByokGuard({
  durationMs: live?.durationMs ?? DOCUMENTED_LIMITS.durationMs,
  requestLimit: DOCUMENTED_LIMITS.providerRequests,
  turnLimit: DOCUMENTED_LIMITS.completedTurns,
  spendCapMicros: live?.spendCapMicros ?? 50,
  requestCostMicros: live?.requestCostMicros ?? 1,
  ...guardOptions,
})
const relayToken = randomBytes(32).toString('hex')
const report = {
  schemaVersion: 1, mode: live ? 'live' : 'mock', scenario: values.scenario,
  startedAt, status: 'running', stopReason: null, maxOutputTokens,
  rooms: { created: 0, reachedPlaying: 0 }, reconnects: { attempted: 0, verified: 0 },
  roomErrors: { operationUnavailable: 0, other: 0 },
  completedTurns: 0, postReconnectTurns: 0,
}
let relay
let apiBase
let thrown = null
let failureStage = 'preflight'

function sortedEnv() {
  const names = /^(path|systemroot|windir|temp|tmp|userprofile|localappdata|appdata|homedrive|homepath|comspec)$/i
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => names.test(key)))
  env.NODE_ENV = 'test'
  env.MOCK_AI = '0'
  env.JWT_SECRET = randomBytes(32).toString('hex')
  env.DATA_DIR = path.join(scratch, 'data')
  env.RAG_DATA_DIR = path.join(scratch, 'rag')
  env.DOSSIER_DATA_DIR = path.join(scratch, 'dossiers')
  env.UPLOADS_DIR = path.join(scratch, 'uploads')
  env.STAGING_BYOK_FIXTURE_RELAY_URL = relay.url
  return env
}

async function api(route, token, body, method = 'POST') {
  const res = await fetch(apiBase + route, {
    method, redirect: 'error', signal: AbortSignal.timeout(8_000),
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })
  let data
  try { data = await res.json() } catch { throw new Error('fixture API returned a non-JSON response') }
  if (!res.ok || data?.ok === false) throw new Error('FIXTURE_API_FAILED')
  return data
}

function sanitizedChildEnv() {
  const env = sortedEnv()
  return env
}

async function startApp() {
  failureStage = 'app_startup'
  const preload = pathToFileURL(path.join(root, 'e2e', 'lib', 'byok-fixture-fetch.mjs')).href
  const tsxLoader = pathToFileURL(path.join(root, 'node_modules', 'tsx', 'dist', 'loader.mjs')).href
  const appEntry = path.join(root, 'e2e', 'lib', 'byok-app-child.mjs')
  const child = spawn(process.execPath, ['--import', preload, '--import', tsxLoader, appEntry], {
    cwd: scratch, env: sanitizedChildEnv(), stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
  })
  appChildren.push(child)
  let startupTimer
  await Promise.race([
    new Promise((resolve, reject) => {
      child.once('message', message => {
        if (message?.type !== 'ready' || !Number.isSafeInteger(message.port) || message.port < 1 || message.port > 65_535) {
          reject(new Error('invalid app readiness signal'))
          return
        }
        apiBase = `http://127.0.0.1:${message.port}`
        resolve()
      })
      child.once('error', () => reject(new Error('isolated application failed to start')))
      child.once('exit', () => reject(new Error('isolated application exited during startup')))
    }),
    new Promise((_, reject) => { startupTimer = setTimeout(() => reject(new Error('isolated application startup timed out')), 15_000) }),
  ]).finally(() => clearTimeout(startupTimer))
}

function openSocket(token) {
  const socket = new WebSocket(`ws://${apiBase.slice('http://'.length)}/ws?token=${encodeURIComponent(token)}`)
  const frames = []
  const waiters = []
  socket.addEventListener('message', event => {
    let frame
    try { frame = JSON.parse(event.data) } catch { return }
    frames.push(frame)
    if (frame.type === 'room:event' && frame.eventType === 'message_appended' && frame.payload?.message?.role === 'kp') {
      const count = guard.completeKeeper(frame.payload.message.id)
      report.completedTurns = count
    }
    if (frame.type === 'room:state' && Array.isArray(frame.snapshot?.messages)) {
      for (const message of frame.snapshot.messages) {
        if (message?.role === 'kp') report.completedTurns = guard.completeKeeper(message.id)
      }
    }
    if (frame.type === 'room:error') {
      if (frame.error === 'room operation unavailable') report.roomErrors.operationUnavailable++
      else report.roomErrors.other++
    }
    for (const wake of waiters.splice(0)) wake()
  })
  const waitFor = async predicate => {
    const deadline = performance.now() + 35_000
    while (performance.now() < deadline) {
      const match = frames.find(predicate)
      if (match) return match
      guard.expire()
      if (guard.reason) throw new Error('GUARD_STOP')
      if (frames.some(frame => frame.type === 'room:error')) throw new Error('ROOM_OPERATION_FAILED')
      if (socket.readyState === WebSocket.CLOSED) throw new Error('SOCKET_CLOSED')
      await Promise.race([new Promise(resolve => waiters.push(resolve)), delay(120)])
    }
    throw new Error('FIXTURE_TIMEOUT')
  }
  return { socket, frames, waitFor }
}

async function closeSocket(socket) {
  if (socket.readyState === WebSocket.CLOSED) return
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 1500)
    socket.addEventListener('close', () => { clearTimeout(timer); resolve() }, { once: true })
    socket.close()
  })
}

async function createRoom(token, userId, index) {
  failureStage = `room_${index}_fixture`
  const storyId = randomUUID()
  const dossier = {
    scriptId: storyId, storyName: 'Synthetic Archive', generatedAt: Date.now(),
    quality: { degraded: false, coveragePct: 100, at: Date.now() },
    scenes: [{ id: 'archive', name: 'Archive', sceneText: 'A synthetic archive contains a quiet room.' }],
    clues: [], npcs: [],
  }
  const dossierDir = path.join(scratch, 'dossiers', String(userId))
  await mkdir(dossierDir, { recursive: true })
  await writeFile(path.join(dossierDir, `${randomUUID()}.json`), JSON.stringify(dossier), { flag: 'wx' })
  const sheet = {
    playerName: 'Synthetic Investigator', occupationName: 'Archivist',
    derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 50, sanMax: 50 },
    attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 },
    skills: { Fighting: 50 },
  }
  const room = await api('/api/rooms/solo', token, { storyId, workflow: 'dossier', name: `Synthetic ${index}`, sheet })
  report.rooms.created += 1
  return { roomId: room.roomId, storyId }
}

async function playRoom(room, token, userSocket, label) {
  failureStage = `room_${label}_join`
  const before = relay.summary().successfulResponses
  userSocket.socket.send(JSON.stringify({ type: 'room:join', roomId: room.roomId }))
  const state = await userSocket.waitFor(frame => frame.type === 'room:state' && frame.roomId === room.roomId)
  assert.equal(state.snapshot?.phase, 'playing')
  failureStage = `room_${label}_opening`
  if (!state.snapshot?.messages?.some(message => message?.role === 'kp')) {
    await userSocket.waitFor(frame => frame.type === 'room:event' && frame.roomId === room.roomId &&
      frame.eventType === 'message_appended' && frame.payload?.message?.role === 'kp')
  }
  if (relay.summary().successfulResponses <= before) throw new Error('PROVIDER_RESPONSE_MISSING')
  report.rooms.reachedPlaying += 1
}

async function action(roomId, userSocket, label) {
  failureStage = label.startsWith('turn-') ? 'alternating_turn' : 'room_action'
  const id = `rehearsal-${label}-${randomUUID()}`
  const observedBefore = new Set(userSocket.frames.filter(frame => frame.type === 'room:event' && frame.roomId === roomId)
    .map(frame => frame.seq).filter(Number.isSafeInteger))
  const before = relay.summary().successfulResponses
  userSocket.socket.send(JSON.stringify({ type: 'room:action', roomId, actionId: id,
    action: { type: 'chat', payload: { content: 'I inspect the archive door.' } } }))
  await userSocket.waitFor(frame => frame.type === 'room:action:result' && frame.actionId === id && frame.status === 'pending')
  await userSocket.waitFor(frame => frame.type === 'room:event' && frame.roomId === roomId &&
    frame.eventType === 'message_appended' && frame.payload?.message?.role === 'kp' && !observedBefore.has(frame.seq))
  if (relay.summary().successfulResponses <= before) throw new Error('PROVIDER_RESPONSE_MISSING')
}

async function rehearsal() {
  failureStage = 'registration'
  const registration = await api('/api/auth/register', null, {
    username: `byok_${randomBytes(6).toString('hex')}`, password: randomBytes(18).toString('hex'),
  })
  const token = registration.token
  const userId = registration.user?.id
  assert(token && Number.isSafeInteger(userId), 'fixture account creation failed')
  const model = live?.model ?? 'rehearsal-model'
  failureStage = 'save_provider_settings'
  await api('/api/settings', token, { ai: {
    protocol: 'openai_chat', baseUrl: 'https://byok-relay.invalid/v1', apiKey: relayToken,
    model, temperature: 0, maxTokens: maxOutputTokens,
  } }, 'PUT')
  const rooms = [await createRoom(token, userId, 1), await createRoom(token, userId, 2)]
  failureStage = 'websocket_initial_connect'
  const primary = openSocket(token)
  await new Promise((resolve, reject) => {
    primary.socket.addEventListener('open', resolve, { once: true })
    primary.socket.addEventListener('error', () => reject(new Error('WebSocket connection failed')), { once: true })
  })
  await playRoom(rooms[0], token, primary, 'one')
  if (guard.reason) return
  await playRoom(rooms[1], token, primary, 'two')
  if (guard.reason) return
  failureStage = 'reconnect_close'
  report.reconnects.attempted += 1
  await closeSocket(primary.socket)
  const resumed = openSocket(token)
  failureStage = 'reconnect_open'
  await new Promise((resolve, reject) => {
    resumed.socket.addEventListener('open', resolve, { once: true })
    resumed.socket.addEventListener('error', () => reject(new Error('reconnect WebSocket failed')), { once: true })
  })
  failureStage = 'reconnect_join_room_1'
  resumed.socket.send(JSON.stringify({ type: 'room:join', roomId: rooms[0].roomId }))
  await resumed.waitFor(frame => frame.type === 'room:state' && frame.roomId === rooms[0].roomId && frame.snapshot?.phase === 'playing')
  failureStage = 'reconnect_join_room_2'
  resumed.socket.send(JSON.stringify({ type: 'room:join', roomId: rooms[1].roomId }))
  await resumed.waitFor(frame => frame.type === 'room:state' && frame.roomId === rooms[1].roomId && frame.snapshot?.phase === 'playing')
  report.reconnects.verified += 1
  while (!guard.reason) {
    const turn = report.postReconnectTurns
    await action(rooms[turn % 2].roomId, resumed, `turn-${turn + 1}`)
    report.postReconnectTurns += 1
  }
  await closeSocket(resumed.socket)
}

try {
  const liveUrl = live?.url ?? null
  const explicitSession = process.env.STAGING_BYOK_OPENCODE_SESSION?.trim()
  const opencodeSession = explicitSession || (liveUrl && isOpencodeGoUrl(liveUrl) ? `ses_${randomBytes(12).toString('hex')}` : null)
  relay = await startByokRelay({
    token: relayToken, guard, liveUrl, apiKey: live?.apiKey, model: live?.model ?? 'rehearsal-model',
    maxOutputTokens, usageEnabled: live?.usageEnabled ?? false, opencodeSession,
  })
  if (values.scenario === 'guard-deadline') {
    await delay(1)
    const blocked = await fetch(relay.url + '/v1/chat/completions', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(1_000),
      headers: { 'content-type': 'application/json', authorization: `Bearer ${relayToken}` },
      body: JSON.stringify({ model: 'rehearsal-model', max_tokens: 32, stream: false }),
    })
    await blocked.arrayBuffer()
    if (blocked.ok || guard.requests !== 0 || relay.summary().blockedRequests !== 1) {
      throw new Error('GUARD_STOP_MISMATCH')
    }
  } else {
    await startApp()
    await rehearsal()
  }
  if (!guard.reason) {
    guard.expire()
    if (!guard.reason) guard.stop('smoke_complete')
  }
} catch (error) {
  if (error.message !== 'GUARD_STOP') thrown = error
} finally {
  for (const child of appChildren) {
    if (child.exitCode === null) child.kill()
    if (child.exitCode === null) {
      await Promise.race([new Promise(resolve => child.once('exit', resolve)), delay(2_000)])
      if (child.exitCode === null) child.kill('SIGKILL')
    }
  }
  await relay?.close()
  guard.expire()
  report.completedTurns = guard.completedTurns
  report.stopReason = guard.reason ?? 'fixture_failure'
  report.status = thrown ? 'failed' : 'completed'
  report.metrics = relay?.summary() ?? {
    providerRequests: 0,
    latencyMs: { count: 0, p50: null, p95: null, p99: null },
    retries: 0, rateLimits: 0, failures: 0, estimatedSpendMicros: 0,
  }
  report.finishedAt = new Date().toISOString()
  report.failureStage = thrown ? failureStage : null
  await rm(scratch, { recursive: true, force: true })
}

if (!thrown && values.scenario === 'smoke') {
  const validStop = ['time_limit', 'turn_limit', 'request_limit', 'spending_cap'].includes(report.stopReason)
  if (!validStop || report.rooms.created !== 2 || report.rooms.reachedPlaying !== 2 ||
      report.reconnects.attempted !== 1 || report.reconnects.verified !== 1 || report.postReconnectTurns < 2) {
    thrown = new Error('SMOKE_CHECKPOINTS_MISSING')
  }
}
if (!thrown && values.scenario.startsWith('guard-')) {
  const expected = values.scenario.slice('guard-'.length).replace('deadline', 'time_limit').replace('turns', 'turn_limit').replace('requests', 'request_limit').replace('spend', 'spending_cap')
  if (report.stopReason !== expected) thrown = new Error('GUARD_STOP_MISMATCH')
}

const knownFailures = new Set(['FIXTURE_TIMEOUT', 'SMOKE_CHECKPOINTS_MISSING', 'PROVIDER_RESPONSE_MISSING', 'ROOM_OPERATION_FAILED', 'SOCKET_CLOSED', 'FIXTURE_API_FAILED', 'GUARD_STOP_MISMATCH'])
const output = JSON.stringify({ ...report, ...(thrown ? {
  status: 'failed', failureStage, failureCode: knownFailures.has(thrown.message) ? thrown.message : 'FIXTURE_FAILURE',
} : {}) }, null, 2) + '\n'
await reportHandle.writeFile(output, 'utf8')
await reportHandle.close()
process.stdout.write(output)
if (thrown) process.exitCode = 1
