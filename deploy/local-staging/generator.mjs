import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { readFile, rename, writeFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'

const [gatewayA, gatewayB] = ['https://edge:3443', 'https://edge:3444']
const revision = process.env.AIKP_STAGING_REVISION
const roomPath = '/reports/fixture-room.json'

async function save(file, content) {
  const temp = file + '.' + randomBytes(6).toString('hex')
  await writeFile(temp, content, { flag: 'wx' })
  await rename(temp, file)
}

async function waitForGateways() {
  const deadline = Date.now() + 90_000
  do {
    const readiness = await Promise.all([gatewayA, gatewayB].map(origin =>
      fetch(origin + '/health/ready', { signal: AbortSignal.timeout(2000) })
        .then(async res => res.ok && (await res.json()).status === 'ready').catch(() => false)))
    if (readiness.every(Boolean)) return
    await delay(500)
  } while (Date.now() < deadline)
  throw new Error('HTTPS gateway readiness timed out')
}

function request(route, { body, token } = {}) {
  return fetch(gatewayA + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', ...(token && { Authorization: 'Bearer ' + token }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(5000),
  })
}

async function loginOrRegister(username, password) {
  const body = { username, password }
  let result = await request('/api/auth/login', { body })
  if (result.status === 401) {
    await result.body?.cancel()
    result = await request('/api/auth/register', { body })
  }
  assert(result.ok, 'Could not initialize synthetic account. HTTP ' + result.status)
  const { token } = await result.json()
  assert(token)
  return token
}

async function fixtureRoom() {
  const member = await loginOrRegister(process.env.STAGING_PREFLIGHT_USERNAME, process.env.STAGING_PREFLIGHT_PASSWORD)
  const saved = await readFile(roomPath, 'utf8').then(JSON.parse).catch(error => {
    if (error.code !== 'ENOENT') throw error
  })
  if (saved) {
    assert(typeof saved.roomId === 'string' && saved.roomId, 'Invalid saved staging room ID')
    const current = await request('/api/rooms/' + encodeURIComponent(saved.roomId), { token: member })
    if (current.ok) {
      const room = await current.json()
      if (room.phase === 'lobby') return { roomId: saved.roomId, reused: true }
    } else {
      assert.equal(current.status, 404, 'Could not read saved staging room')
      await current.body?.cancel()
    }
  }
  const owner = await loginOrRegister('staging_owner', process.env.AIKP_STAGING_OWNER_PASSWORD)
  const created = await request('/api/rooms', { body: {}, token: owner })
  assert(created.ok, 'Could not create staging room. HTTP ' + created.status)
  const { roomId, inviteCode } = await created.json()
  assert(roomId && inviteCode)
  const joined = await request('/api/rooms/join', { body: { inviteCode }, token: member })
  assert(joined.ok, 'Could not join staging room. HTTP ' + joined.status)
  assert.equal((await joined.json()).roomId, roomId)
  await save(roomPath, JSON.stringify({ roomId }) + '\n')
  return { roomId, reused: false }
}

const report = {
  schemaVersion: 1, status: 'starting', revision, startedAt: new Date().toISOString(), probeExitCode: null,
  attempts: [],
}
await save('/reports/run.json', JSON.stringify(report, null, 2) + '\n')
try {
  await waitForGateways()
  const { roomId, reused } = await fixtureRoom()
  report.roomId = roomId
  const deadline = performance.now() + 22_000
  for (;;) {
    const probe = spawnSync(process.execPath, [
      'e2e/staging-preflight.mjs', '--gateway-a', gatewayA, '--gateway-b', gatewayB, '--room', roomId,
      '--revision', revision, '--instance-a', 'gateway-a', '--instance-b', 'gateway-b',
    ], { encoding: 'utf8', timeout: 20_000 })
    report.probeExitCode = probe.status
    if (probe.error || !probe.stdout) throw new Error('Standalone preflight did not produce JSON')
    const result = JSON.parse(probe.stdout)
    const failures = result.gateways?.filter(gateway => gateway.failureStep).map(gateway => ({
      gateway: gateway.gateway,
      step: gateway.failureStep,
      code: gateway.steps.find(step => step.status === 'failed')?.code,
    })) ?? []
    report.attempts.push({ exitCode: probe.status, failures })
    // A restarted worker can take over an existing room only after its previous lease expires.
    const subscriptionBlocked = failures.length > 0 && failures.every(
      failure => failure.step === 'room_subscription' && failure.code === 'ROOM_JOIN_REJECTED',
    )
    if (reused && probe.status === 1 && subscriptionBlocked && performance.now() < deadline) {
      await delay(500)
      continue
    }
    await save('/reports/preflight.json', JSON.stringify(result, null, 2) + '\n')
    report.status = result.status
    process.exitCode = probe.status ?? 1
    break
  }
} catch (error) {
  report.status = 'failed'
  report.error = error.message
  process.exitCode = 1
} finally {
  report.finishedAt = new Date().toISOString()
  await save('/reports/run.json', JSON.stringify(report, null, 2) + '\n')
  console.log(JSON.stringify(report))
}
