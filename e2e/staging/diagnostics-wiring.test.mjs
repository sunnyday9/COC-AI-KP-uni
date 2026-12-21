import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createTimeline } from './timeline.mjs'
import { createLocalLifecycleController } from './lifecycle.mjs'
import { collectDiagnosticsReport, summarizeAttribution } from './diagnostics.mjs'
import { referenceScorecard } from './workload.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const entryPath = path.join(root, 'e2e', 'staging-load.mjs')
const SHA = '5bf86fbe2a63a0da34a0f687fe0718e16dd7af5a'
const RUN = 'wiring-unit-fixture'

function fakeClock() {
  let wall = Date.parse('2026-12-18T00:00:00.000Z')
  let perf = 0
  return {
    clock: { now: () => perf, isoNow: () => new Date(wall).toISOString() },
    advance(ms = 10) { perf += ms; wall += ms },
  }
}

function scorecardAttribution(diagnostics) {
  return referenceScorecard({
    formats: [], preparedByFormat: {}, actual: {}, submissions: {}, initial: null, pacedStart: null,
    samples: [], scope: { runId: RUN, deploymentSha: SHA }, diagnostics,
  }).referenceWorkload.attribution
}

test('collectDiagnosticsReport keeps report, budgets, and rendered scorecard attribution in sync', () => {
  const { clock, advance } = fakeClock()
  const timeline = createTimeline({ runId: RUN, deploymentSha: SHA, clock })
  advance()
  timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
  const missing = collectDiagnosticsReport({
    timeline: timeline.list(), clientClosed: [{ timestamp: '2026-12-18T00:00:00.010Z' }],
    runId: RUN, deploymentSha: SHA,
  })
  assert.equal(missing.attribution.status, 'missed')
  assert.deepEqual(missing.attribution.misses, ['client_closed_unclassified:1'])
  assert.equal(missing.timeline.schemaVersion, 1)
  assert.equal(missing.timeline.events.length, 1)
  assert.equal(scorecardAttribution(missing.diagnostics).status, 'missed')

  const incomplete = collectDiagnosticsReport({
    timeline: timeline.list(), setupFailure: { stage: 'traffic', code: 'Error' },
    runId: RUN, deploymentSha: SHA,
  })
  assert.equal(incomplete.attribution.status, 'unmeasured')
  assert.ok(incomplete.attribution.reasons.some((reason) => reason.startsWith('setup_failure_incomplete:')))
  assert.equal(scorecardAttribution(incomplete.diagnostics).status, 'unmeasured')

  const noTimeline = collectDiagnosticsReport({ clientClosed: [], runId: RUN, deploymentSha: SHA })
  assert.equal(noTimeline.attribution.status, 'unmeasured')
  assert.deepEqual(noTimeline.attribution.reasons, ['timeline_missing'])
  assert.equal(noTimeline.attribution.observed.timelineEvents, 0)

  const clean = summarizeAttribution({ timeline: timeline.list(), runId: RUN, deploymentSha: SHA })
  assert.equal(clean.clientClosed.total, 0)
})

test('loopback probe writes only its output report, keeps sentinel secrets out of report and logs, and leaves repo sources untouched', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aikp-diagnostics-probe-'))
  const sentinels = {
    jwt: 'eyJhbGciOiJIUzI1NiJ9.sentinelJwtPayload.sentinelJwtSignature',
    db: 'postgresql://sentinel_user:SENTINEL_DB_PASSWORD_126@127.0.0.1:5432/sentinel_db',
    s3: 'SENTINEL_S3_SECRET_ACCESS_KEY_126',
    bearer: 'SENTINEL_METRICS_TOKEN_126',
    apiKey: 'sk-sentinel-api-key-126',
  }
  const scanValues = Object.values(sentinels)
  const scan = (text) => {
    for (const value of scanValues) assert.equal(text.includes(value), false, 'leaked sentinel value')
    assert.equal(/postgres(?:ql)?:\/\/[^"\s]+:[^"\s]+@/i.test(text), false, 'leaked raw_pg_credentials')
    assert.equal(/aws_secret_access_key|secret_access_key/i.test(text), false, 'leaked raw_s3_secret')
    assert.equal(/authorization["']?\s*[:=]\s*["']?bearer\s+/i.test(text), false, 'leaked raw_bearer')
    assert.equal(/sk-sentinel-api-key/i.test(text), false, 'leaked raw_api_key')
  }
  const gitStatus = () => execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], {
    cwd: root, encoding: 'utf8',
  })
  const hashFile = async (file) => createHash('sha256').update(await readFile(file)).digest('hex')
  const beforeStatus = gitStatus()
  const beforeEntry = await hashFile(entryPath)
  const script = `
    import net from 'node:net'
    import { once } from 'node:events'
    import { writeFile } from 'node:fs/promises'
    import path from 'node:path'
    const { createTimeline } = await import(process.env.PROBE_TIMELINE_URL)
    const { collectDiagnosticsReport, sanitizeSetupFailure } = await import(process.env.PROBE_DIAGNOSTICS_URL)
    const { referenceScorecard } = await import(process.env.PROBE_WORKLOAD_URL)
    const output = process.env.PROBE_OUTPUT
    const secrets = JSON.parse(process.env.PROBE_SECRETS)
    const sha = ${JSON.stringify(SHA)}
    const runId = ${JSON.stringify(RUN)}
    let wall = Date.parse('2026-12-18T00:00:00.000Z')
    let perf = 0
    const clock = { now: () => perf, isoNow: () => new Date(wall).toISOString() }
    const advance = () => { perf += 10; wall += 10 }
    const timeline = createTimeline({ runId, deploymentSha: sha, clock })
    advance()
    timeline.append({ phase: 'setup', event: 'run_started', initiator: 'harness', intent: 'setup' })
    const server = net.createServer((socket) => socket.on('data', () => socket.write('pong')))
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
    const port = server.address().port
    const client = net.connect(port, '127.0.0.1')
    await once(client, 'connect')
    advance()
    timeline.append({
      phase: 'socket_setup', event: 'socket_opened', initiator: 'harness', intent: 'setup',
      connectionId: 'conn-loopback', clientId: 1, replicaId: 'gateway-0', instanceId: 'gateway-0:one', revision: sha,
    })
    client.write('ping')
    const [data] = await once(client, 'data')
    if (String(data) !== 'pong') throw new Error('probe mismatch')
    client.end()
    await once(client, 'close')
    await new Promise((resolve) => server.close(resolve))
    advance()
    const teardown = timeline.append({
      phase: 'teardown', event: 'teardown_started', initiator: 'harness', intent: 'teardown',
      actionId: 'teardown-clients-1',
    })
    advance()
    const closed = timeline.append({
      phase: 'teardown', event: 'client_closed', initiator: 'harness', intent: 'teardown',
      actionId: 'teardown-clients-1', connectionId: 'conn-loopback', clientId: 1,
      replicaId: 'gateway-0', instanceId: 'gateway-0:one', revision: sha, causeTimelineId: teardown.timelineId,
    })
    const error = Object.assign(new Error('driver ' + Object.values(secrets).join(' ')), {
      code: 'join_timeout',
      cause: Object.assign(new Error('cause ' + secrets.db), { code: 'ECONNREFUSED' }),
    })
    error.stack = 'stack ' + Object.values(secrets).join(' ')
    advance()
    const draft = sanitizeSetupFailure(error, {
      stage: 'traffic', phase: 'paced', initiator: 'harness', intent: 'setup', cleanup: 'completed',
      extra: secrets,
    })
    advance()
    const failureEvent = timeline.append({
      phase: 'paced', event: 'setup_failure', initiator: draft.initiator, intent: draft.intent,
      stage: draft.stage, code: draft.code, name: draft.name, causeCode: draft.causeCode, cleanup: draft.cleanup,
    })
    const setupFailure = sanitizeSetupFailure(error, {
      stage: 'traffic', phase: draft.phase, initiator: draft.initiator, intent: draft.intent,
      at: failureEvent.at, timelineId: failureEvent.timelineId, cleanup: 'completed', extra: secrets,
    })
    const clientClosed = [{
      timelineId: closed.timelineId, connectionId: 'conn-loopback', clientId: 1,
      replicaId: 'gateway-0', instanceId: 'gateway-0:one', revision: sha, actionId: 'teardown-clients-1',
    }]
    const diagnosticsReport = collectDiagnosticsReport({
      timeline, lifecycleEvents: [], clientClosed, setupFailure, runId, deploymentSha: sha,
    })
    const scorecard = referenceScorecard({
      formats: [], preparedByFormat: {}, actual: {}, submissions: {}, initial: null, pacedStart: null,
      samples: [], scope: { runId, deploymentSha: sha }, setupFailure, diagnostics: diagnosticsReport.diagnostics,
    })
    const report = {
      schemaVersion: 1, runId, deploymentSha: sha,
      timeline: diagnosticsReport.timeline, diagnostics: diagnosticsReport.diagnostics,
      attribution: diagnosticsReport.attribution, setupFailure,
      budgets: { attribution: diagnosticsReport.attribution.status },
      referenceScorecard: {
        attribution: scorecard.referenceWorkload.attribution, status: scorecard.referenceWorkload.status,
      },
      loopback: { host: '127.0.0.1', replyBytes: String(data).length },
    }
    await writeFile(path.join(output, 'report.json'), JSON.stringify(report, null, 2) + '\\n', { flag: 'wx' })
    console.log(JSON.stringify({ gate: report.attribution.status, events: report.timeline.events.length }))
  `
  try {
    const result = await new Promise((resolve, reject) => {
      const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        cwd: dir, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PROBE_OUTPUT: dir,
          PROBE_SECRETS: JSON.stringify(sentinels),
          PROBE_TIMELINE_URL: pathToFileURL(path.join(root, 'e2e', 'staging', 'timeline.mjs')).href,
          PROBE_DIAGNOSTICS_URL: pathToFileURL(path.join(root, 'e2e', 'staging', 'diagnostics.mjs')).href,
          PROBE_WORKLOAD_URL: pathToFileURL(path.join(root, 'e2e', 'staging', 'workload.mjs')).href,
        },
      })
      let stdout = ''
      let stderr = ''
      child.stdout.on('data', (chunk) => { stdout += chunk })
      child.stderr.on('data', (chunk) => { stderr += chunk })
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('loopback probe timeout'))
      }, 20000)
      child.on('error', (error) => { clearTimeout(timer); reject(error) })
      child.on('exit', (code, signal) => {
        clearTimeout(timer)
        resolve({ code, signal, stdout, stderr })
      })
    })
    assert.equal(result.code, 0, result.stderr)
    assert.equal(result.signal, null)
    scan(result.stdout)
    scan(result.stderr)
    assert.deepEqual(await readdir(dir), ['report.json'])
    const reportText = await readFile(path.join(dir, 'report.json'), 'utf8')
    scan(reportText)
    const report = JSON.parse(reportText)
    assert.equal(report.runId, RUN)
    assert.equal(report.attribution.status, 'passed')
    assert.equal(report.budgets.attribution, 'passed')
    assert.equal(report.referenceScorecard.attribution.status, 'passed')
    assert.equal(report.diagnostics.timeline.events > 0, true)
    assert.equal(report.diagnostics.clientClosed.total, 1)
    assert.equal(report.diagnostics.clientClosed.unclassified, 0)
    assert.equal(report.diagnostics.clientClosed.classifiedCounts.teardown, 1)
    assert.equal(report.diagnostics.setupFailure.complete, true)
    assert.equal(report.diagnostics.setupFailure.referenceVerified, true)
    assert.equal(report.setupFailure.message, undefined)
    assert.equal(report.diagnostics.setupFailure.sanitized.message, undefined)
    assert.equal(report.loopback.replyBytes, 4)
    assert.equal(beforeStatus, gitStatus())
    assert.equal(beforeEntry, await hashFile(entryPath))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('local lifecycle controller boundary events and shared clock keep gateway drain and worker failover attributed', async () => {
  const { clock, advance } = fakeClock()
  const timeline = createTimeline({
    runId: RUN, deploymentSha: SHA, startedAt: clock.isoNow(), clock,
  })
  const lifecycleEvents = []
  const clientClosed = []
  const children = new Map()
  let nextPid = 4100
  const emitLifecycleBoundary = (event) => {
    const isDrain = event.operation === 'drainGateway'
    timeline.append({
      phase: 'paced',
      event: `${isDrain ? 'gateway_drain' : 'worker_stop'}_${event.phase}`,
      initiator: 'harness',
      intent: isDrain ? 'gateway_drain' : 'worker_stop',
      actionId: event.actionId,
      replicaId: event.replicaId,
      instanceId: event.instanceId,
      revision: event.revision,
      role: event.role,
    })
    lifecycleEvents.push(event)
  }
  const drainRuntime = createLocalLifecycleController({
    runContext: { runId: RUN, deploymentSha: SHA, startedAt: clock.isoNow() },
    clock,
    onOperationEvent: emitLifecycleBoundary,
    localRuntime: {
      prepareProcess: async ({ role, index, port }) => ({
        command: process.execPath, args: [], options: { role, index, port },
      }),
      probeGateway: async () => ({ ready: true, status: 200 }),
      spawn(_command, _args, options) {
        const role = options?.role
        const child = Object.assign(new EventEmitter(), {
          pid: nextPid++,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          connected: true,
          exitCode: null,
          send(message) {
            if (message === 'drain') {
              queueMicrotask(() => {
                advance(5)
                const gw = children.get('gateway-0')
                const closeEvent = timeline.append({
                  phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain',
                  actionId: 'drain-gateway-0-1', replicaId: 'gateway-0',
                  instanceId: gw.instanceId, revision: SHA,
                  connectionId: 'conn-gw-1', clientId: 1,
                })
                clientClosed.push({
                  timelineId: closeEvent.timelineId, connectionId: 'conn-gw-1', clientId: 1,
                  replicaId: 'gateway-0', instanceId: gw.instanceId,
                  revision: SHA, actionId: 'drain-gateway-0-1',
                })
                advance(5)
                child.exitCode = 0
                child.connected = false
                child.emit('exit', 0, null)
              })
            }
          },
          kill(signal) {
            queueMicrotask(() => {
              advance(5)
              child.connected = false
              child.emit('exit', null, signal)
            })
          },
        })
        if (role === 'worker') {
          queueMicrotask(() => {
            child.emit('message', { type: 'worker-identity', roomWorkerId: 'worker-inst-1' })
            child.stdout.emit('data', 'Room worker ready\n')
          })
        }
        return child
      },
    },
  })
  try {
    const gateway = await drainRuntime.startReplica({ role: 'gateway', index: 0, port: 41001, actionId: 'start-gw-0' })
    children.set('gateway-0', gateway)
    const worker = await drainRuntime.startReplica({ role: 'worker', index: 0, port: 41002, actionId: 'start-w-0' })
    advance(10)
    await drainRuntime.drainGateway({ replicaId: gateway.replicaId, actionId: 'drain-gateway-0-1', reason: 'gateway_restart' })
    advance(10)
    await drainRuntime.stopWorker({
      replicaId: worker.replicaId, instanceId: worker.instanceId,
      expectedRevision: SHA, actionId: 'stop-room-worker-0-1', killSignal: 'SIGKILL',
    })
    advance(2)
    timeline.append({
      phase: 'paced', event: 'reconnect_started', initiator: 'harness', intent: 'worker_stop',
      actionId: 'stop-room-worker-0-1', replicaId: 'gateway-0', instanceId: gateway.instanceId,
      revision: SHA, requestId: 'reconnect-c2-1', connectionId: 'conn-w-1', clientId: 2,
    })
    advance(1)
    const workerClose = timeline.append({
      phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'worker_stop',
      actionId: 'stop-room-worker-0-1', replicaId: 'gateway-0', instanceId: gateway.instanceId,
      revision: SHA, connectionId: 'conn-w-1', clientId: 2,
    })
    clientClosed.push({
      timelineId: workerClose.timelineId, connectionId: 'conn-w-1', clientId: 2,
      replicaId: 'gateway-0', instanceId: gateway.instanceId,
      revision: SHA, actionId: 'stop-room-worker-0-1',
    })
    advance(5)
    timeline.append({
      phase: 'paced', event: 'reconnect_completed', initiator: 'harness', intent: 'worker_stop',
      actionId: 'stop-room-worker-0-1', replicaId: 'gateway-0', instanceId: gateway.instanceId,
      revision: SHA, requestId: 'reconnect-c2-1', connectionId: 'conn-w-2', clientId: 2,
    })
    const report = collectDiagnosticsReport({
      timeline, lifecycleEvents: drainRuntime.listRecords(), clientClosed, runId: RUN, deploymentSha: SHA,
    })
    assert.deepEqual(lifecycleEvents.map((e) => `${e.operation}:${e.phase}`), [
      'drainGateway:requested', 'drainGateway:completed', 'stopWorker:requested', 'stopWorker:completed',
    ])
    assert.equal(report.diagnostics.clientClosed.unclassified, 0)
    assert.equal(report.diagnostics.clientClosed.classifiedCounts.gateway_drain, 1)
    assert.equal(report.diagnostics.clientClosed.classifiedCounts.worker_stop, 1)
    assert.equal(report.attribution.status, 'passed')
  } finally {
    await drainRuntime.close()
  }
})
