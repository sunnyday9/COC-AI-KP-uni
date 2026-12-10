
import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { appendFileSync } from 'node:fs'
import { mkdir, rmdir, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'

const { values: { output, project: group } } = parseArgs({
  options: { output: { type: 'string' }, project: { type: 'string' } },
})
const dockerHost = process.env.AIKP_WORKER_TAKEOVER_DOCKER_HOST
assert(output && group && dockerHost, 'usage: node worker-takeover-probe.mjs --project NAME --output NEW_OUTPUT_DIRECTORY')
assert(/^aikp-takeover-[a-f0-9]{12}$/.test(group), 'Refusing non-disposable Compose project name')
await mkdir(output, { recursive: true })
const runStart = Number(process.env.AIKP_WORKER_TAKEOVER_TRACE_START)
assert(Number.isFinite(runStart) && runStart > 0, 'Missing the launcher timeline start')
const log = []
const report = { status: 'running', startedAt: new Date().toISOString(), keeper: 'mock', turnWindowMs: 6000 }
const note = (event, detail = {}) => {
  const entry = { at: new Date().toISOString(), elapsedMs: Math.round(performance.timeOrigin + performance.now() - runStart), event, ...detail }
  log.push(entry)
  appendFileSync(path.join(output, 'timeline.jsonl'), JSON.stringify(entry) + '\n', { encoding: 'utf8' })
}

const exec = promisify(execFile)
const names = {
  worker: group + '-room-worker-1',
  gatewayA: group + '-gateway-a-1',
  gatewayB: group + '-gateway-b-1',
  db: group + '-postgres-1',
  edge: group + '-edge-1',
}
const docker = async (...args) => (await exec('docker', ['--host', dockerHost, ...args], {
  encoding: 'utf8', windowsHide: true, timeout: 25_000,
})).stdout.trim()

async function observer(...args) {
  const child = spawn('docker', ['--host', dockerHost, ...args], { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8').on('data', data => { stdout += data })
  child.stderr.setEncoding('utf8').on('data', data => { stderr += data })
  child.stdin.on('error', () => {})
  child.stdin.end(query)
  const timer = setTimeout(() => child.kill(), 6000)
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  }).finally(() => clearTimeout(timer))
  assert.equal(code, 0, stderr.trim())
  return JSON.parse(stdout.trim())
}

const query = [
  "WITH action AS (SELECT action_id, message_id, status, payload_hash FROM room_actions WHERE room_id = :'room' AND user_id = :'user'::int AND action_id = :'action'),",
  "turns AS (SELECT turn_id, epoch, outcome, first_event_seq, last_event_seq FROM room_turns WHERE room_id = :'room' AND action_keys @> jsonb_build_array(jsonb_build_object('userId', :'user'::int, 'actionId', :'action'))),",
  "events AS (SELECT e.seq, e.event_type, e.payload FROM room_events e WHERE e.room_id = :'room' AND EXISTS (SELECT 1 FROM turns t WHERE e.seq BETWEEN t.first_event_seq AND t.last_event_seq))",
  "SELECT jsonb_build_object('dbAt', clock_timestamp(), 'phase', r.phase, 'workerId', r.worker_id, 'epoch', r.worker_epoch,",
  "'leaseEndsAt', r.worker_expires_at, 'leaseRemainingMs', floor(extract(epoch FROM r.worker_expires_at - clock_timestamp()) * 1000),",
  "'turnPending', r.turn_pending, 'hp', (r.state::jsonb #>> ARRAY['characters', :'character', 'derived', 'hp'])::int,",
  "'receipts', COALESCE((SELECT jsonb_agg(a) FROM action a), '[]'),",
  "'turns', COALESCE((SELECT jsonb_agg(t) FROM turns t), '[]'),",
  "'events', COALESCE((SELECT jsonb_agg(e ORDER BY seq) FROM events e), '[]'),",
  "'playerCopies', (SELECT count(*) FROM room_transcript t WHERE t.room_id = r.room_id AND t.message_id IN (SELECT message_id FROM action)),",
  "'contentCopies', (SELECT count(*) FROM room_transcript t WHERE t.room_id = r.room_id AND t.message->>'role' = 'player' AND t.message->>'content' = :'content'),",
  "'keeperCopies', (SELECT count(*) FROM room_transcript t WHERE t.room_id = r.room_id AND t.message_id IN (SELECT e.payload->'message'->>'id' FROM events e WHERE e.event_type = 'message_appended' AND e.payload->'message'->>'role' = 'kp')))",
  "FROM rooms r WHERE r.room_id = :'room';",
].join('\n')

let token, roomId, userId, characterId, worker, fixtureTarget, ws, base
let stopped = false
const cleanup = { roomEnded: false, fixtureFilesRemoved: false, localFixtureRemoved: false }
let localFixtureFile
const targets = new Set()
const frames = []
const status = async container => JSON.parse(await docker('inspect', '--format',
  '{"id":{{json .Id}},"image":{{json .Config.Image}},"project":{{json (index .Config.Labels "com.docker.compose.project")}},"service":{{json (index .Config.Labels "com.docker.compose.service")}},"running":{{.State.Running}},"exitCode":{{.State.ExitCode}},"startedAt":{{json .State.StartedAt}}}', container))
const db = action => observer(
  'exec', '-i', names.db, 'psql', '-U', 'aikp', '-d', 'aikp_staging', '-X', '-Atq', '-v', 'ON_ERROR_STOP=1',
  '-v', 'room=' + roomId, '-v', 'user=' + userId, '-v', 'character=' + characterId,
  '-v', 'action=' + action.id, '-v', 'content=' + action.content,
)

async function until(read, label, timeout = 25_000) {
  const deadline = performance.now() + timeout
  do {
    const found = await read()
    if (found) return found
    await sleep(180)
  } while (performance.now() < deadline)
  throw new Error('Timed out waiting for ' + label)
}

async function api(route, { method = 'POST', body, auth = token } = {}) {
  const reply = await fetch(base + route, {
    method,
    redirect: 'error',
    headers: { 'Content-Type': 'application/json', ...(auth && { Authorization: 'Bearer ' + auth }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  })
  const payload = await reply.json()
  assert(reply.ok && payload.ok !== false, method + ' ' + route + ' returned HTTP ' + reply.status)
  return payload
}

function matchingResult(id, offset = 0) {
  return frames.slice(offset).find(f => f.type === 'room:action:result' && f.actionId === id)
}

function send(action, attempt) {
  assert.equal(ws.readyState, WebSocket.OPEN)
  note('action_sent', { actionId: action.id, attempt })
  ws.send(JSON.stringify({ type: 'room:action', roomId, actionId: action.id, action: { type: 'chat', payload: { content: action.content } } }))
}

async function accept(action) {
  send(action, 1)
  const wire = await until(() => matchingResult(action.id), 'wire action receipt', 5000)
  assert.equal(wire.status, 'pending')
  assert(wire.messageId)
  const durable = await db(action)
  assert.equal(durable.receipts.length, 1)
  assert.equal(durable.receipts[0].status, 'pending')
  assert.equal(durable.receipts[0].message_id, wire.messageId)
  assert.equal(durable.receipts[0].payload_hash,
    createHash('sha256').update(JSON.stringify(['chat', action.content])).digest('hex'))
  assert.equal(durable.turns.length, 0)
  assert.equal(durable.turnPending, true)
  assert.equal(durable.playerCopies, 1)
  note('durable_pending_verified', { actionId: action.id, messageId: wire.messageId, epoch: durable.epoch,
    hp: durable.hp, workerId: durable.workerId, dbAt: durable.dbAt, leaseEndsAt: durable.leaseEndsAt, leaseRemainingMs: durable.leaseRemainingMs })
  return { receipt: { status: wire.status, messageId: wire.messageId }, durable }
}

async function completed(action, accepted) {
  let epochNoted = false
  const durable = await until(async () => {
    const evidence = await db(action)
    if (evidence.epoch > accepted.durable.epoch && !epochNoted) {
      epochNoted = true
      note('worker_takeover_observed', { actionId: action.id, fromEpoch: accepted.durable.epoch,
        epoch: evidence.epoch, workerId: evidence.workerId, dbAt: evidence.dbAt })
    }
    return evidence.receipts[0]?.status === 'completed' && evidence
  }, 'durable Keeper completion for ' + action.id, 42_000)
  assert.equal(durable.receipts.length, 1)
  assert.equal(durable.receipts[0].message_id, accepted.receipt.messageId)
  assert.equal(durable.turns.length, 1)
  assert.equal(durable.turns[0].outcome, 'completed')
  assert.equal(durable.playerCopies, 1)
  assert.equal(durable.contentCopies, 1)
  assert.equal(durable.keeperCopies, 1)
  assert.equal(durable.hp, accepted.durable.hp - 2)
  const patches = durable.events.filter(event => event.event_type === 'state_patch' &&
    event.payload.path === 'characters.' + characterId && Number.isInteger(event.payload.value?.derived?.hp))
  assert.equal(patches.length, 1)
  assert.equal(patches[0].payload.value.derived.hp, durable.hp)
  const replies = durable.events.filter(event => event.event_type === 'message_appended' && event.payload.message?.role === 'kp')
  assert.equal(replies.length, 1)
  const reply = replies[0].payload.message
  const live = await until(() => frames.find(f => f.type === 'room:event' && f.eventType === 'message_appended' &&
    f.payload?.message?.id === reply.id), 'live Keeper reply on the original WebSocket', 8000)
  note('turn_verified', { actionId: action.id, epoch: durable.epoch, turnId: durable.turns[0].turn_id,
    keeperMessageId: reply.id, keeperSeq: live.seq, hpBefore: accepted.durable.hp, hpAfter: durable.hp, committedHpPatches: patches.length })
  return { durable, keeperMessageId: reply.id, keeperSeq: live.seq, hpPatches: patches.length }
}

const newAction = label => ({ id: 'takeover-' + randomUUID(), content: '我发动攻击！' + label })
try {
  await mkdir(path.join(output, 'fixtures'))
  worker = await status(names.worker)
  const gateway = await status(names.gatewayA)
  const gatewayB = await status(names.gatewayB)
  const postgres = await status(names.db)
  for (const service of [worker, gateway, gatewayB, postgres]) {
    assert.equal(service.project, group)
    assert.equal(service.running, true)
  }
  assert.equal(worker.service, 'room-worker')
  assert.equal(worker.image, gateway.image)
  assert.equal(worker.image, gatewayB.image)
  assert.equal(await docker('exec', worker.id, 'node', '-p', 'process.env.MOCK_AI'), '1')
  const address = await docker('port', names.edge, '3443/tcp')
  assert.match(address, /^127\.0\.0\.1:\d+$/)
  base = 'https://' + address
  report.deployment = { image: worker.image, gateway: base, worker: worker.id }
  note('deployment_verified', report.deployment)

  const owner = await api('/api/auth/register', { body: {
    username: 'takeover_' + randomBytes(5).toString('hex'), password: randomBytes(18).toString('hex'),
  } })
  token = owner.token
  userId = owner.user.id
  assert(Number.isSafeInteger(userId) && userId > 0)

  const storyId = randomUUID()
  const file = randomUUID() + '.json'
  const dossier = {
    scriptId: storyId, storyName: 'Synthetic Archive', generatedAt: Date.now(),
    quality: { degraded: false, coveragePct: 100, at: Date.now() },
    scenes: [{ id: 'archive', name: '旧图书馆', sceneText: '档案室里有一册航海日志。' }],
    clues: [], npcs: [],
  }
  const filePath = path.join(output, 'fixtures', file)
  localFixtureFile = filePath
  await writeFile(filePath, JSON.stringify(dossier, null, 2) + '\n', { flag: 'wx' })
  const dir = '/app/story-fixtures/dossiers/' + userId
  fixtureTarget = dir + '/' + file
  for (const container of [worker, gateway, gatewayB]) {
    await docker('exec', container.id, 'mkdir', '-p', dir)
    await docker('cp', filePath, container.id + ':' + fixtureTarget)
    targets.add(container.id)
  }
  note('synthetic_story_prepared', { storyId, userId, file })

  const room = await api('/api/rooms', { body: { storyId, workflow: 'dossier' } })
  roomId = room.roomId
  assert(roomId)
  const sheet = {
    playerName: '档案员', occupationName: 'Archivist',
    derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 50, sanMax: 50 },
    attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 },
    skills: { 格斗: 60 },
  }
  const card = await api('/api/characters', { body: { name: '档案员', sheet } })
  characterId = card.id
  assert(characterId)
  await api('/api/rooms/' + roomId + '/character', { body: { characterId } })
  const settings = await api('/api/rooms/' + roomId + '/settings', { method: 'PUT', body: { turnWindowMs: report.turnWindowMs } })
  assert.equal(settings.turnWindowMs, report.turnWindowMs)
  report.fixture = { storyId, roomId, userId, characterId }

  const url = new URL('/ws', base)
  url.protocol = 'wss:'
  url.searchParams.set('token', token)
  ws = new WebSocket(url)
  ws.addEventListener('close', e => note('websocket_closed', { code: e.code }))
  ws.addEventListener('error', () => note('websocket_error'))
  ws.addEventListener('message', e => {
    const frame = JSON.parse(e.data)
    frames.push(frame)
    if (frame.type === 'room:action:result') note('wire_receipt', { actionId: frame.actionId, status: frame.status, messageId: frame.messageId, code: frame.code })
    if (frame.type === 'room:event' && frame.eventType === 'message_appended') {
      const message = frame.payload?.message
      note('live_message', { seq: frame.seq, actionId: frame.payload?.actionId, role: message?.role, messageId: message?.id })
    }
  })
  await until(() => ws.readyState === WebSocket.OPEN, 'real WebSocket handshake', 5000)
  note('websocket_opened')
  ws.send(JSON.stringify({ type: 'room:join', roomId }))
  await until(() => frames.find(frame => frame.type === 'room:state' && frame.roomId === roomId), 'lobby subscription', 5000)
  await api('/api/rooms/' + roomId + '/start', { body: { storyId } })
  await until(() => frames.find(frame => frame.type === 'room:event' && frame.eventType === 'message_appended' &&
    frame.payload?.message?.role === 'kp'), 'Keeper opening', 15000)
  note('room_playing_opening_observed')

  const control = newAction('无故障对照')
  report.control = { action: control }
  const controlAccepted = await accept(control)
  report.control.accepted = controlAccepted
  const controlDone = await completed(control, controlAccepted)
  report.control.completion = controlDone
  assert.equal(controlAccepted.durable.hp, 10)
  assert.equal(controlDone.durable.epoch, controlAccepted.durable.epoch)

  const fault = newAction('接管复验')
  report.fault = { action: fault }
  const faultAccepted = await accept(fault)
  report.fault.accepted = faultAccepted
  assert.equal(faultAccepted.durable.hp, 8)
  assert.equal(faultAccepted.durable.epoch, controlDone.durable.epoch)
  assert.equal(faultAccepted.durable.workerId, controlDone.durable.workerId)

  note('worker_stop_requested', { actionId: fault.id, container: worker.id })
  await docker('stop', '--timeout', '0', worker.id)
  stopped = true
  const down = await status(worker.id)
  assert.equal(down.running, false)
  assert.equal(down.exitCode, 137)
  note('worker_stopped', { actionId: fault.id, exitCode: down.exitCode, startedAt: down.startedAt })
  const afterStop = await db(fault)
  assert.equal(afterStop.receipts[0].status, 'pending')
  assert.equal(afterStop.receipts[0].message_id, faultAccepted.receipt.messageId)
  assert.equal(afterStop.turns.length, 0)
  assert.equal(afterStop.hp, 8)
  report.fault.afterStop = afterStop
  note('pending_survived_stop', { actionId: fault.id, epoch: afterStop.epoch, hp: afterStop.hp, dbAt: afterStop.dbAt })

  await docker('start', worker.id)
  stopped = false
  const restarted = await status(worker.id)
  assert.equal(restarted.running, true)
  assert.notEqual(restarted.startedAt, worker.startedAt)
  note('worker_started', { actionId: fault.id, container: restarted.id, startedAt: restarted.startedAt })
  const faultDone = await completed(fault, faultAccepted)
  report.fault.completion = faultDone
  assert(faultDone.durable.epoch > faultAccepted.durable.epoch)
  assert.notEqual(faultDone.durable.workerId, faultAccepted.durable.workerId)

  const offset = frames.length
  send(fault, 2)
  const replay = await until(() => matchingResult(fault.id, offset), 'replayed original receipt', 8000)
  assert.equal(replay.status, 'completed')
  assert.equal(replay.messageId, faultAccepted.receipt.messageId)
  report.fault.replay = { status: replay.status, messageId: replay.messageId }
  await sleep(report.turnWindowMs + 500)
  const audited = await db(fault)
  assert.deepEqual(audited.receipts, faultDone.durable.receipts)
  assert.deepEqual(audited.turns, faultDone.durable.turns)
  assert.deepEqual(audited.events, faultDone.durable.events)
  assert.equal(audited.playerCopies, 1)
  assert.equal(audited.keeperCopies, 1)
  assert.equal(audited.contentCopies, 1)
  assert.equal(audited.hp, 6)
  assert.equal(audited.turnPending, false)
  assert.equal(ws.readyState, WebSocket.OPEN)
  assert.equal(log.filter(event => event.event === 'websocket_closed' || event.event === 'websocket_error').length, 0)
  report.fault.originalWebSocketOpen = true
  note('replay_verified_no_duplicates', { actionId: fault.id, messageId: replay.messageId, hp: audited.hp, turnCount: audited.turns.length })
  report.fault.afterReplay = audited
  report.status = 'passed'
} catch (error) {
  report.status = 'failed'
  report.error = error.message
  note('verification_failed', { message: error.message })
} finally {
  if (worker) {
    const current = await status(worker.id).catch(() => undefined)
    if (stopped || (current && !current.running)) {
      try {
        if (!current?.running) await docker('start', worker.id)
        note('worker_restored_in_cleanup')
      } catch {
        report.status = 'failed'
        note('worker_cleanup_failed')
      }
    }
  }
  if (roomId && token) {
    try {
      await api('/api/rooms/' + roomId + '/end', { body: {} })
      cleanup.roomEnded = true
    } catch (error) {
      note('fixture_room_cleanup_failed', { message: error.message })
      report.status = 'failed'
    }
  }
  if (fixtureTarget) {
    try {
      for (const container of targets) await docker('exec', container, 'rm', '-f', '--', fixtureTarget)
      cleanup.fixtureFilesRemoved = true
    } catch (error) {
      note('fixture_file_cleanup_failed', { message: error.message })
      report.status = 'failed'
    }
  }
  if (localFixtureFile) {
    try {
      await unlink(localFixtureFile)
      cleanup.localFixtureRemoved = true
    } catch (error) {
      note('local_fixture_cleanup_failed', { message: error.message })
      report.status = 'failed'
    }
  }
  await rmdir(path.join(output, 'fixtures')).catch(error => {
    if (error.code !== 'ENOENT' && error.code !== 'ENOTEMPTY') throw error
  })
  note('probe_cleanup_finished', cleanup)
  report.cleanup = cleanup
  ws?.close()
  report.finishedAt = new Date().toISOString()
  await writeFile(path.join(output, 'verification.json'), JSON.stringify(report, null, 2) + '\n')
}
console.log(JSON.stringify({ status: report.status, roomId, report: path.join(output, 'verification.json'), error: report.error }))
process.exitCode = report.status === 'passed' ? 0 : 1
