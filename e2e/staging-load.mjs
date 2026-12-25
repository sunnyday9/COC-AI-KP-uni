// Synthetic shared-deployment load. See docs/scale-out-staging.md.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'
import { isAcknowledgedActionStatus, observeActionQueued, observeActionResult } from './staging/action-results.mjs'
import {
  bindReconnectResumeHook, canResendPacedChat, resendPacedChatsAfterReconnect, runPacedChat, waitForPacedResponse,
} from './staging/paced-chat.mjs'
import { durableChatWindowMs } from '../shared/constants/chatRetryMachine.ts'
import { observePacedActions, PACED_OBSERVATION_GRACE_MS, recordActionDelivery } from './staging/paced-observation.mjs'
import { seedAccounts, seedRooms, formats, source } from './staging/fixtures.mjs'
import { loadTargetManifest, TargetManifestError } from './staging/target-manifest.mjs'
import { redactSecrets, runTargetFixtureLifecycle } from './staging/target-dependencies.mjs'
import { createGatewayPlacementPlanner } from './staging/placement.mjs'
import { selectWorkerFaultTarget } from './staging/worker-fault-target.mjs'
import { TelemetryCollector, expectedReplicasFromManifest, probeObjectStorage } from './staging/telemetry.mjs'
import {
  createPacedRoomSelector, measureOffers, measurePacedActionSubmissions, measureSubmissions,
  occupancy, pacedActionFailureCounts, referenceOccupancy, referencePacing, referenceScorecard,
  summarizeClientWave, summarizeOccupancy, telemetryScorecard,
} from './staging/workload.mjs'
import { createLocalLifecycleController } from './staging/lifecycle.mjs'
import {
  DEFAULT_DRAIN_CLOSE_WAIT_MS,
  closeSocketForReconnect,
  createTimeline,
  normalizeObservedWsClose,
  recordGatewayDrainNotice,
} from './staging/timeline.mjs'
import { classifyErrorKind, collectDiagnosticsReport, sanitizeSetupFailure } from './staging/diagnostics.mjs'
import { errorTag } from './staging/safe-diagnostics.mjs'

const root = fileURLToPath(new URL('..', import.meta.url))
const profile = process.env.STAGING_PROFILE ?? 'local'
assert(['local', 'reference', 'target'].includes(profile), 'Unknown STAGING_PROFILE')

let target
if (profile === 'target') {
  try {
    target = await loadTargetManifest()
  } catch (error) {
    const known = error instanceof TargetManifestError
    console.error('Staging target manifest rejected [' + (known ? error.code : 'TARGET_MANIFEST_INVALID') + ']' +
      (known && error.field ? ' at ' + error.field : ''))
    process.exit(2)
  }
}

let secretStore
let assembleTargetRuntime
if (target) {
  if (process.env.STAGING_TARGET_RUNTIME !== '1') {
    console.error('Staging target manifest ' + target.manifestHash +
      ' validates offline; set STAGING_TARGET_RUNTIME=1 to enable the distributed runtime')
    process.exit(3)
  }
  const { manifest } = target
  const pinned = {
    SEED: manifest.seed, LEASE_MS: manifest.leaseMs, GATEWAYS: manifest.gateways.length,
    ROOM_WORKERS: manifest.roomWorkers.length, PREP_WORKERS: manifest.preparationWorkers.length,
  }
  if (!manifest.secrets.faultRelaySecretRef || Object.entries(pinned).some(([key, value]) =>
    process.env['STAGING_' + key] !== undefined && Number(process.env['STAGING_' + key]) !== value)) {
    console.error('Staging target runtime rejected [TARGET_CONFIG_MISMATCH]')
    process.exit(3)
  }
  try {
    const runtime = await import('./staging/target-runtime.mjs')
    secretStore = await runtime.loadTargetSecretStore(process.env.STAGING_TARGET_SECRET_FILE)
    assembleTargetRuntime = runtime.createTargetRuntime
  } catch (error) {
    console.error('Staging target runtime rejected [' + errorTag(error) + ']')
    process.exit(3)
  }
}

const require = createRequire(import.meta.url)
const { Pool } = require('pg')
const jwt = require('jsonwebtoken')
const WebSocket = require('ws')
const { S3Client, HeadBucketCommand } = require('@aws-sdk/client-s3')
const tsxLoader = import.meta.resolve('tsx')
const keeperFixture = new URL('./staging/keeper.mjs', import.meta.url).href
const reference = profile === 'reference' || !!target
const pacedChatRetry = process.env.STAGING_PACED_CHAT_RETRY ?? 'single'
assert(['single', 'client'].includes(pacedChatRetry), 'Unknown STAGING_PACED_CHAT_RETRY')
const integer = (name, local, full, min, max) => {
  const value = Number(process.env['STAGING_' + name] ?? (reference ? full : local))
  assert(Number.isSafeInteger(value) && value >= min && value <= max, name + ' is out of range')
  return value
}
const config = {
  profile,
  pacedChatRetry,
  seed: target?.manifest.seed ?? integer('SEED', 126, 126, 0, 2 ** 32 - 1),
  gateways: integer('GATEWAYS', 2, 6, 2, 12),
  roomWorkers: integer('ROOM_WORKERS', 2, 5, 2, 12),
  prepWorkers: integer('PREP_WORKERS', 1, 2, 1, 8),
  rooms: integer('ROOMS', 32, referenceOccupancy.playingRooms, 4, 8000),
  multiRooms: integer('MULTI_ROOMS', 24, referenceOccupancy.fullMultiplayerRooms, 0, 8000),
  idle: integer('IDLE', 8, referenceOccupancy.idleSockets, 0, 8000),
  owners: integer('OWNERS', 64, 5000, 2, 100_000),
  metadataRows: integer('METADATA', 5000, 3_000_000, 1, 10_000_000),
  largeLibrary: integer('LARGE_LIBRARY', 1000, 250_000, 1, 2_000_000),
  artifactsPerFormat: integer('ARTIFACTS_PER_FORMAT', 1, 40, 1, 200),
  warmupSec: integer('WARMUP_SEC', 3, 300, 0, 3600),
  pacedSec: integer('PACED_SEC', 18, referencePacing.durationSeconds, 6, 7200),
  actionsPerSec: integer('ACTIONS_PER_SEC', 8, referencePacing.actionsPerSecond, 1, 1000),
  catalogPerSec: integer('CATALOG_PER_SEC', 4, 12, 1, 500),
  importPerMinute: integer('IMPORTS_PER_MINUTE', 2, referencePacing.importsPerMinute, 0, 120),
  importBurst: integer('IMPORT_BURST', 3, 20, 0, 100),
  burst: integer('BURST', 16, 500, 0, 8000),
  reconnect: integer('RECONNECT', 12, 1000, 0, 10000),
  leaseMs: target?.manifest.leaseMs ?? integer('LEASE_MS', 3000, 15000, 1000, 120000),
  joinConcurrency: integer('JOIN_CONCURRENCY', 24, 48, 1, 200),
  pgPoolMax: integer('PG_POOL_MAX', 10, 10, 2, 100),
}
assert(config.multiRooms <= config.rooms && config.largeLibrary <= config.metadataRows, 'Room and catalog fixture sizes disagree')
const totalSockets = config.rooms + config.multiRooms + config.idle
assert(config.reconnect <= config.rooms + config.multiRooms, 'Reconnect count exceeds playing clients')

// Restrict all externally provisioned dependencies to explicit scratch resources on IPv4 loopback.
const postgres = target ? null : URL.parse(process.env.STAGING_DATABASE_URL ?? '')
if (!target) assert(postgres && ['postgres:', 'postgresql:'].includes(postgres.protocol) &&
  postgres.hostname === '127.0.0.1' && postgres.port && !postgres.search && !postgres.hash &&
  /^\/stage126_[a-f0-9]{10}$/.test(postgres.pathname) && postgres.username === postgres.pathname.slice(1),
'Use the dedicated stage126 PostgreSQL database and same-named role on IPv4 loopback')
const objectStore = target ? null : JSON.parse(process.env.STAGING_S3_FIXTURE ?? '{}')
const endpoint = URL.parse(objectStore?.endpoint ?? '')
if (!target) assert(endpoint?.protocol === 'http:' && endpoint.hostname === '127.0.0.1' && endpoint.port &&
  endpoint.pathname === '/' && !endpoint.username && !endpoint.password && !endpoint.search && !endpoint.hash &&
  /^fixture-stage126-[a-f0-9]{10}$/.test(objectStore.bucket) && objectStore.forcePathStyle === true &&
  objectStore.region && objectStore.credentials?.accessKeyId && objectStore.credentials?.secretAccessKey,
'Use a dedicated stage126 object bucket on IPv4 loopback')
const output = path.resolve(process.env.STAGING_REPORT ?? 'staging-load-report.json')
const temp = target ? null : await mkdtemp(path.join(os.tmpdir(), 'aikp-stage126-'))
let runtime
let pool = target ? null : new Pool({
  connectionString: postgres.href, application_name: 'staging-load-generator',
  max: 4, statement_timeout: 15000, connectionTimeoutMillis: 5000,
})
const s3 = target ? null : new S3Client(objectStore)
const secret = randomBytes(32).toString('hex')
const metricsToken = randomBytes(32).toString('hex')
const token = (id) => jwt.sign({ sub: String(id), iss: 'aikp-shared-accounts' }, target ? runtime.jwtSecret : secret, { expiresIn: '4h' })
const children = new Set()
const gates = []
const workers = []
const clients = []
const assets = []
const imports = []
const actions = new Map()
const catalog = []
const reconnects = []
const failures = []
function watchPool(pool) {
  pool.on('error', (error) => failures.push({ phase: 'pool', code: errorTag(error) }))
}
if (pool) watchPool(pool)
const samples = []
const occupancySamples = []
const workload = { actual: {} }
const setup = []
const provider = []
const pacedTransports = { established: 0, unexpectedDrops: 0 }
const clockOrigin = { wallMs: Date.now(), perfMs: performance.now() }
const atFor = (perfMs) => new Date(clockOrigin.wallMs + (perfMs - clockOrigin.perfMs)).toISOString()
const generatorRevision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const report = {
  config, totalSockets, node: process.version, started: new Date(clockOrigin.wallMs).toISOString(),
  revision: target?.manifest.deploymentSha ?? generatorRevision,
  ...(target ? { generatorRevision } : {}),
  workingTreeDirty: !!execFileSync('git', ['status', '--porcelain', '--untracked-files=normal'], { cwd: root, encoding: 'utf8' }).trim(),
  host: { platform: os.platform(), logicalCpus: os.cpus().length, cpu: os.cpus()[0]?.model, memoryBytes: os.totalmem() },
  localOnly: !target,
  scope: target ? {
    manifestHash: target.manifestHash,
    gatewayReplicaIds: target.manifest.gateways.map(({ replicaId }) => replicaId),
    placementPolicy: target.manifest.placementPolicy,
    requiredCrossGatewayMultiplayerRooms: config.multiRooms,
    expectedReplacements: 1 + config.roomWorkers,
    placement: 'Dedicated distributed staging deployment',
    dependencies: 'Controller-confirmed synthetic PostgreSQL database and S3 namespace, deterministic Keeper',
  } : {
    placement: 'Generator and child processes share one host. PostgreSQL and S3 use IPv4 loopback endpoints.',
    dependencies: 'Dedicated synthetic PostgreSQL database and S3 bucket, deterministic Keeper, real preparation pipeline',
  },
}
const runId = target?.manifest.runId ?? ('local-' + randomBytes(8).toString('hex'))
const runContext = Object.freeze({ runId, deploymentSha: report.revision, startedAt: report.started })
report.runId = runId
report.deploymentSha = report.revision
report.scope.runId = runId
report.scope.deploymentSha = report.revision
const sharedClock = { now: () => performance.now(), isoNow: () => atFor(performance.now()) }
const timeline = createTimeline({
  runId, deploymentSha: report.revision, startedAt: report.started,
  clock: sharedClock,
})
let timelinePhaseName = 'setup'
let stage = 'preflight'
let connectionSequence = 0
let reconnectSequence = 0
let teardownStarted = false
const clientClosed = []
function recordTimeline(event, { phase = timelinePhaseName, initiator = 'harness', intent = 'setup', ...rest } = {}) {
  return timeline.append({ phase, event, initiator, intent, ...rest })
}
function transitionPhase(phase, intent = 'traffic') {
  if (phase === timelinePhaseName) return null
  timelinePhaseName = phase
  return recordTimeline('phase_changed', { phase, initiator: 'harness', intent })
}
recordTimeline('run_started', { initiator: 'harness', intent: 'setup' })
const loop = monitorEventLoopDelay({ resolution: 20 })
const generatorCpu = { baseline: process.cpuUsage(), perf: performance.now() }
function sampleGeneratorCpu(now = performance.now()) {
  const current = process.cpuUsage()
  const usage = process.cpuUsage(generatorCpu.baseline)
  const elapsedUs = (now - generatorCpu.perf) * 1000
  generatorCpu.baseline = current
  generatorCpu.perf = now
  return elapsedUs > 0 ? (usage.user + usage.system) / elapsedUs : 0
}
const runCancellation = new AbortController()
const scheduledCallbacks = new Map()
const delay = (ms, options) => wait(ms, undefined, { ...options, signal: runCancellation.signal })
let trafficStarted
let pacedObservationDeadline
let workloadWindows
let clientWaveTargets
let setupFailure
let interrupted = false
let sampling
let occupancyPhase
let telemetry
let trafficTasks = []
const placement = target ? createGatewayPlacementPlanner({
  gatewayIds: report.scope.gatewayReplicaIds, policy: report.scope.placementPolicy,
}) : null

function finishConnection(socket, closeCode, { reason, observedClose = false } = {}) {
  const connection = socket?.timelineConnection
  if (!connection || connection.closedRecorded) return
  connection.closedRecorded = true
  const cause = socket.closeCause ?? {}
  const initiator = cause.initiator ?? 'unknown'
  const intent = cause.intent ?? 'unexpected'
  const code = cause.code ?? (cause.initiator || cause.intent ? undefined : 'close_' + closeCode)
  const observed = observedClose ? normalizeObservedWsClose(closeCode, reason) : {}
  const identity = {
    ...(connection.replicaId ? { replicaId: connection.replicaId } : {}),
    ...(connection.instanceId ? { instanceId: connection.instanceId } : {}),
    ...(connection.revision ? { revision: connection.revision } : {}),
  }
  const event = recordTimeline('client_closed', {
    phase: cause.phase ?? timelinePhaseName,
    initiator,
    intent,
    connectionId: connection.id,
    clientId: connection.clientId,
    ...(connection.roomId ? { roomId: connection.roomId } : {}),
    ...identity,
    ...(cause.actionId ? { actionId: cause.actionId } : {}),
    ...(cause.requestId ? { requestId: cause.requestId } : {}),
    ...(code ? { code } : {}),
    ...observed,
  })
  clientClosed.push({
    timelineId: event.timelineId,
    connectionId: connection.id,
    clientId: connection.clientId,
    ...(connection.roomId ? { roomId: connection.roomId } : {}),
    ...identity,
    ...(cause.actionId ? { actionId: cause.actionId } : {}),
    ...(cause.requestId ? { requestId: cause.requestId } : {}),
    ...(code ? { code } : {}),
  })
}

function recordTelemetryFailure(phase, error) {
  failures.push({ phase, code: errorTag(error) })
}

const currentTelemetryInstances = new Map()
const pendingTelemetryInstances = new Map()

function noteTelemetryInstance(record) {
  if (!telemetry || !record?.replicaId || !record?.instanceId) return
  const current = currentTelemetryInstances.get(record.replicaId)
  if (current && current !== record.instanceId && !pendingTelemetryInstances.has(record.instanceId)) {
    pendingTelemetryInstances.set(record.instanceId, [])
  }
}

function ingestTelemetrySample(sample) {
  if (!telemetry) return null
  try {
    return telemetry.ingest(sample)
  } catch (error) {
    if (error?.code === 'UNKNOWN_INSTANCE' && sample?.instanceId &&
        pendingTelemetryInstances.has(sample.instanceId)) {
      pendingTelemetryInstances.get(sample.instanceId).push(sample)
      return null
    }
    recordTelemetryFailure('telemetry', error)
    return null
  }
}

function recordTelemetryReplacement(input) {
  if (!telemetry) return null
  try {
    const result = telemetry.recordReplacement(input)
    currentTelemetryInstances.set(input.replicaId, input.nextInstanceId)
    const buffered = pendingTelemetryInstances.get(input.nextInstanceId) ?? []
    pendingTelemetryInstances.delete(input.nextInstanceId)
    for (const sample of buffered) ingestTelemetrySample(sample)
    return result
  } catch (error) {
    recordTelemetryFailure('telemetry_replacement', error)
    return null
  }
}

function percentile(values) {
  const valid = values.filter(Number.isFinite).sort((a, b) => a - b)
  const at = (p) => +(valid[Math.ceil(valid.length * p) - 1] ?? 0).toFixed(2)
  return valid.length ? { count: valid.length, p50: at(.5), p95: at(.95), p99: at(.99), max: at(1) } : { count: 0 }
}

async function until(test, limitMs, condition) {
  const ending = performance.now() + limitMs
  while (performance.now() < ending) {
    runCancellation.signal.throwIfAborted()
    const value = await test()
    if (value) return value
    await delay(75)
  }
  throw Object.assign(new Error(condition), { code: condition })
}

async function batches(list, size, run) {
  for (let index = 0; index < list.length; index += size) {
    await Promise.all(list.slice(index, index + size).map(run))
  }
}

let actionSequence = 0
const nextActionId = (operation, target) => operation + '-' + target + '-' + (++actionSequence)

const localRuntime = {
  async prepareProcess({ role, index, port: p }) {
    const entry = path.join(root, role === 'prep' ? 'server/src/workers/storyPreparation.ts' : 'server/src/app.ts')
    const processDirectory = path.join(temp, role + index)
    await mkdir(processDirectory, { recursive: true })
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => /^(path|systemroot|windir|temp|tmp|userprofile|appdata|localappdata|homedrive|homepath|home|comspec)$/i.test(key)))
    Object.assign(env, {
      NODE_ENV: 'production', DOTENV_CONFIG_PATH: path.join(temp, 'no-env-file'),
      PORT: String(p), DEPLOYMENT_MODE: 'shared-accounts', ROOM_RUNTIME: role === 'prep' ? 'direct' : role,
      ENABLE_SHARED_ROOMS: '1', ENABLE_ROOM_WORKER_FAILOVER: '1', ROOM_WORKER_LEASE_MS: String(config.leaseMs),
      STORY_PREPARATION_ENABLED: '1', DATABASE_URL: postgres.href,
      PGAPPNAME: 'staging-' + role + '-' + index, PG_POOL_MAX: String(config.pgPoolMax),
      STORY_S3_REGION: objectStore.region, STORY_S3_BUCKET: objectStore.bucket, STORY_S3_ENDPOINT: endpoint.href,
      STORY_S3_FORCE_PATH_STYLE: 'true', AWS_EC2_METADATA_DISABLED: 'true',
      AWS_ACCESS_KEY_ID: objectStore.credentials.accessKeyId, AWS_SECRET_ACCESS_KEY: objectStore.credentials.secretAccessKey,
      AWS_SESSION_TOKEN: objectStore.credentials.sessionToken,
      JWT_SECRET: secret, MOCK_AI: '1', AIKP_SYNTHETIC_CHILD: '1', AIKP_FIXTURE_SEED: String(config.seed),
      DATA_DIR: path.join(temp, role + index, 'data'), RAG_DATA_DIR: path.join(temp, role + index, 'rag'),
      DOSSIER_DATA_DIR: path.join(temp, role + index, 'dossiers'), UPLOADS_DIR: path.join(temp, role + index, 'uploads'),
      MODELS_DIR: path.join(temp, role + index, 'models'),
      KP_CHUNK_STREAM: '0', KP_WIRE_SAMPLING: '0',
      KP_METRICS_TOKEN: metricsToken, KP_METRICS_PORT: role === 'worker' ? String(p) : undefined,
    })
    return {
      command: process.execPath,
      args: ['--import', tsxLoader, '--import', keeperFixture, entry],
      options: { cwd: processDirectory, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    }
  },
  onProcess(record) {
    children.add(record)
    noteTelemetryInstance(record)
    record.child.on('message', (message) => {
      if (message?.type === 'sample') {
        const { type, ...measurements } = message
        const t = performance.now()
        samples.push({ t, phase: trafficStarted ? 'mixed' : 'setup', role: record.role, index: record.index, ...measurements })
        if (telemetry) {
          const at = atFor(t)
          const phase = telemetry.phaseAt(at)
          if (!phase) failures.push({ phase: 'telemetry', code: 'PHASE_UNAVAILABLE' })
          else if (!record.instanceId) failures.push({ phase: 'telemetry', code: 'UNKNOWN_INSTANCE' })
          else {
            ingestTelemetrySample({
              runId, deploymentSha: report.revision, at, phase, source: 'process',
              role: record.lifecycleRole, replicaId: record.replicaId, instanceId: record.instanceId,
              revision: report.revision, sampleSeq: ++processSampleSeq,
              rssBytes: measurements.rss, eventLoopP99Ms: measurements.eventLoopP99Ms,
              ...(measurements.keeper !== undefined ? { keeper: measurements.keeper } : {}),
            })
          }
        }
      }
      if (message?.type === 'fault') record.fault.set(message.id, message.stage)
      if (message?.type === 'worker-identity') {
        record.roomWorkerId = message.roomWorkerId
        noteTelemetryInstance(record)
      }
      if (message?.type === 'provider') provider.push({ ...message, worker: record.index })
    })
  },
}
const pendingDrainCauses = new Map()
function recordLifecycleEvent({ phase, operation, actionId, role, replicaId, instanceId, revision }) {
  const prefix = operation === 'drainGateway' ? 'gateway_drain' : operation === 'stopWorker' ? 'worker_stop' : null
  if (!prefix) return
  recordTimeline(`${prefix}_${phase}`, {
    initiator: 'harness', intent: prefix, actionId, replicaId, instanceId, revision, role,
  })
  if (operation === 'drainGateway' && phase === 'requested') {
    const affected = pendingDrainCauses.get(actionId)
    pendingDrainCauses.delete(actionId)
    if (affected) {
      for (const person of affected) {
        person.socket.gatewayFailure = true
        person.socket.closeCause = { initiator: 'harness', intent: 'gateway_drain', actionId }
      }
    }
  }
}
let lifecycle = target ? null : createLocalLifecycleController({
  config, runContext, localRuntime, clock: sharedClock, onOperationEvent: recordLifecycleEvent,
})

async function start(role, index, priorPort) {
  runCancellation.signal.throwIfAborted()
  const actionId = nextActionId('start', role + '-' + index)
  recordTimeline('replica_start_requested', { initiator: 'harness', intent: 'setup', actionId })
  try {
    const record = await lifecycle.startReplica({
      role, index, port: priorPort,
      actionId,
      signal: runCancellation.signal,
    })
    recordTimeline('replica_ready', {
      initiator: 'harness', intent: 'setup', actionId,
      replicaId: record.replicaId, instanceId: record.instanceId, revision: record.revision, role: record.lifecycleRole,
    })
    return record
  } catch (error) {
    // Report only recognized error classes, never raw driver errors or credentials.
    const diagnostic = error?.localProcess?.diagnostic ?? ''
    const recognized = diagnostic.match(/\b(?:ERR_[A-Z0-9_]+|[A-Za-z]+Error)\b|PostgreSQL operation failed \([A-Z0-9]{5}\)/g)
    setup.push({ role, index, failure: errorTag(error), diagnostics: [...new Set(recognized ?? [])] })
    recordTimeline('replica_start_failed', { initiator: 'harness', intent: 'setup', actionId, code: errorTag(error) })
    if (error?.code === 'LIFECYCLE_ABORTED' && runCancellation.signal.aborted) {
      throw runCancellation.signal.reason ?? error
    }
    throw error
  }
}

async function stop(processRecord, killSignal = 'SIGTERM') {
  if (!processRecord.active) return
  const actionId = nextActionId('stop', processRecord.replicaId)
  const instanceId = processRecord.roomWorkerId ?? processRecord.instanceId
  const record = await lifecycle.stopWorker({
    replicaId: processRecord.replicaId,
    instanceId,
    expectedRevision: runContext.deploymentSha,
    actionId,
    killSignal,
    signal: runCancellation.signal,
  })
  return record
}

function request(gateway, route, id, options = {}) {
  runCancellation.signal.throwIfAborted()
  return fetch(gateway.base + route, {
    ...options, ...(gateway.dispatcher ? { dispatcher: gateway.dispatcher } : {}), headers: { Authorization: 'Bearer ' + token(id), ...options.headers },
    redirect: 'error', signal: AbortSignal.any([runCancellation.signal, AbortSignal.timeout(15000)]),
  })
}

async function importStory(serial, phase) {
  const format = formats[(serial - 1) % formats.length]
  const id = 2 + (serial % Math.max(1, report.users - 1))
  const file = 'synthetic-' + serial + '.' + format
  const result = { serial, id, file, format, phase, startedAt: Date.now(), offeredAt: performance.now() }
  const gateway = () => {
    const available = activeGateways()
    return available[serial % available.length]
  }
  imports.push(result)
  try {
    const bytes = await source(format, serial + config.seed)
    result.sourceBytes = bytes.length
    const form = new FormData()
    form.append('file', new Blob([bytes]), file)
    const uploadGateway = gateway()
    const dispatchAt = performance.now()
    const uploadRequest = request(uploadGateway, '/api/stories/upload', id, { body: form, method: 'POST' })
    result.firstDispatchAt = dispatchAt
    const upload = await uploadRequest
    result.uploadStatus = upload.status
    const uploaded = await upload.json()
    if (!upload.ok || !uploaded.id) return result
    const preparation = '/api/stories/' + encodeURIComponent(uploaded.id) + '/preparation'
    const admission = await request(gateway(), preparation, id, {
      method: 'POST', body: JSON.stringify({ operationId: 'stage126-' + serial }),
      headers: { 'Content-Type': 'application/json' },
    })
    result.admissionStatus = admission.status
    const body = await admission.json()
    result.jobId = body.job?.id
    result.file = uploaded.id
    result.admittedMs = Date.now() - result.startedAt
  } catch (error) {
    result.error = errorTag(error)
  }
  return result
}

async function checkImports(rows, timeoutMs) {
  const ids = new Map(rows.filter((row) => row.jobId).map((row) => [row.jobId, row]))
  if (!ids.size) return
  await until(async () => {
    const response = await pool.query(
      'SELECT job_id, state, stage FROM story_preparation_jobs WHERE job_id = ANY($1::uuid[])',
      [[...ids.keys()]],
    )
    for (const row of response.rows) {
      const item = ids.get(row.job_id)
      item.state = row.state
      item.stage = row.stage
      if (['complete', 'failed', 'cancelled'].includes(row.state)) item.terminalMs ??= Date.now() - item.startedAt
    }
    return response.rows.length === ids.size && response.rows.every((row) => ['complete', 'failed', 'cancelled'].includes(row.state))
  }, timeoutMs, 'import_terminal_timeout').catch((error) => failures.push({ phase: 'import', code: errorTag(error) }))
}

function client(id, room, gateway) {
  return {
    id, room, gateway, seq: 0, events: new Map(), status: new Map(), pendingPacedChats: new Set(), regressions: 0,
    inconsistentReplayFrames: 0, transportDrops: 0,
  }
}

function applyFrame(person, frame, gateway) {
  if (frame.type === 'room:state' || frame.type === 'room:sync:done') {
    if (frame.seq < person.seq) person.regressions++
    person.seq = Math.max(person.seq, frame.seq)
  }
  if (frame.type === 'room:action:queued') {
    const action = actions.get(frame.actionId)
    observeActionQueued(person, action, frame, gateway, performance.now())
    return
  }
  if (frame.type === 'room:action:result') {
    const action = actions.get(frame.actionId)
    observeActionResult(person, action, frame, gateway, performance.now())
    if (person.pendingPacedChats.has(action) && !canResendPacedChat(action)) person.pendingPacedChats.delete(action)
    return
  }
  if (frame.type !== 'room:event') return
  const previousSeq = person.replaying ? person.replaySeq : person.seq
  if (frame.seq < previousSeq) person.regressions++
  if (person.replaying) person.replaySeq = Math.max(person.replaySeq, frame.seq)
  person.seq = Math.max(person.seq, frame.seq)
  const previous = person.events.get(frame.seq)
  if (previous) {
    if (JSON.stringify(previous) !== JSON.stringify(frame)) person.inconsistentReplayFrames++
  } else {
    person.events.set(frame.seq, frame)
  }
  const message = frame.payload?.message
  if (!previous && frame.eventType === 'message_appended' && typeof message?.content === 'string') {
    for (const [, id] of message.content.matchAll(/\b(load-[\w-]+)\b/g)) {
      const action = actions.get(id)
      if (!action || action.room !== person.room || person.id !== action.userId) continue
      recordActionDelivery(action, message.role, person.replaying, performance.now())
      person.pendingPacedChats.delete(action)
    }
  }
  if (frame.eventType === 'state_patch' && frame.payload?.path === 'kpPauseReason') {
    const code = frame.payload?.value
    if (code) failures.push({ phase: 'pause', code })
  }
}

function timelineIdentity(source) {
  return {
    ...(source?.replicaId ? { replicaId: source.replicaId } : {}),
    ...(source?.instanceId ? { instanceId: source.instanceId } : {}),
    ...(source?.revision ? { revision: source.revision } : {}),
  }
}

async function connect(person, destination = person.gateway, cursor) {
  runCancellation.signal.throwIfAborted()
  const gate = gates[destination]
  const connection = {
    id: 'conn-' + (++connectionSequence),
    clientId: person.id,
    ...(person.room ? { roomId: person.room } : {}),
    ...timelineIdentity(target ? runtime.connectionIdentity(gate) : gate),
  }
  const socket = new WebSocket(gate.base.replace(/^http(s?):/, 'ws$1:') + '/ws?token=' + token(person.id), {
    handshakeTimeout: 10000,
    ...(target ? { ca: gate.ca, rejectUnauthorized: true } : {}),
  })
  socket.timelineConnection = connection
  person.socket = socket
  person.gateway = destination
  person.replaying = cursor !== undefined
  person.replaySeq = cursor
  let response
  let opened = false
  socket.once('open', () => {
    opened = true
    if (duringPacedTraffic()) pacedTransports.established++
    recordTimeline('socket_opened', {
      phase: timelinePhaseName,
      initiator: 'harness',
      intent: trafficStarted === undefined ? 'setup' : 'traffic',
      connectionId: connection.id,
      clientId: person.id,
      ...(person.room ? { roomId: person.room } : {}),
      ...timelineIdentity(connection),
    })
  })
  socket.on('message', (raw) => {
    const frame = JSON.parse(String(raw))
    if (frame?.type === 'room:drain') {
      const notice = recordGatewayDrainNotice(timeline, { phase: timelinePhaseName, frame, connection })
      if (notice) socket.drainNotice = socket.drainNotice === undefined ? notice : null
      return
    }
    applyFrame(person, frame, destination)
    if (frame.roomId !== person.room) return
    if (frame.type === 'room:event' && frame.eventType === 'room_meta') socket.roomPhase = frame.payload?.phase
    if (frame.type === 'room:state') socket.roomPhase = frame.snapshot?.phase
    if (['room:state', 'room:sync:done', 'room:error'].includes(frame.type)) {
      response ??= { type: frame.type, bytes: raw.length, roomPhase: socket.roomPhase, seq: frame.seq, arrivedAt: performance.now() }
      person.replaying = false
    }
  })
  socket.once('unexpected-response', (_request, response) => {
    const status = response.statusCode
    response.resume()
    socket.handshakeFailure = 'http_' + status
    socket.closeCause = { initiator: 'gateway', intent: 'unexpected', code: socket.handshakeFailure }
    socket.terminate()
  })
  socket.on('error', (error) => {
    recordTimeline('socket_error', {
      phase: timelinePhaseName, initiator: 'network', intent: 'unexpected',
      connectionId: connection.id, clientId: person.id,
      ...(person.room ? { roomId: person.room } : {}),
      ...timelineIdentity(connection), code: errorTag(error),
    })
    socket.terminate()
  })
  socket.on('close', (code, reason) => {
    finishConnection(socket, code, { reason, observedClose: true })
    if (socket.intentional || socket.gatewayFailure) return
    person.transportDrops++
    if (opened && duringPacedTraffic()) pacedTransports.unexpectedDrops++
  })
  try {
    await once(socket, 'open')
    if (!person.room) return { type: 'idle' }
    socket.send(JSON.stringify(cursor === undefined
      ? { type: 'room:join', roomId: person.room }
      : { type: 'room:sync', roomId: person.room, lastSeq: cursor }))
    const result = await until(() => response || (socket.readyState === WebSocket.CLOSED && { type: 'closed' }), 15000, 'join_timeout')
    const replayed = cursor !== undefined && result.type === 'room:sync:done'
    if (!replayed && !(result.type === 'room:state' && result.roomPhase === 'playing')) {
      throw Object.assign(new Error('Room subscription failed'), { code: result.type })
    }
    if (replayed) socket.roomPhase ??= person.lastKnownRoomPhase
    socket.roomVerified = true
    return result
  } catch (error) {
    placement?.disconnectClient({ clientId: String(person.id) })
    const kind = classifyErrorKind(error, { signalAborted: runCancellation.signal.aborted })
    const code = socket.handshakeFailure ?? errorTag(error)
    if (!socket.closeCause) {
      if (kind === 'timeout') {
        socket.closeCause = { initiator: 'timeout', intent: 'timeout', code }
        recordTimeline('timeout', {
          phase: timelinePhaseName, initiator: 'timeout', intent: 'timeout',
          connectionId: connection.id, clientId: person.id,
          ...(person.room ? { roomId: person.room } : {}),
          ...timelineIdentity(connection), code,
        })
      } else if (kind === 'cancelled') {
        socket.closeCause = { initiator: 'harness', intent: 'cancelled', code: code === 'ERROR' ? 'ABORT_ERR' : code }
      } else {
        socket.closeCause = { initiator: 'unknown', intent: 'unexpected', code }
      }
    }
    socket.terminate()
    finishConnection(socket, 1006)
    if (socket.handshakeFailure) throw Object.assign(error, { code: socket.handshakeFailure })
    throw error
  }
}

function duringPacedTraffic() {
  return trafficStarted !== undefined && performance.now() - trafficStarted < config.pacedSec * 1000
}

async function reconnect(person, gateway, phase, started, cursor, causal) {
  const previous = person.reconnectQueue
  const attempt = (async () => {
    await previous
    await performReconnect(person, gateway, phase, started, cursor ?? person.seq, causal)
  })()
  person.reconnectQueue = attempt
  try {
    await attempt
  } finally {
    if (person.reconnectQueue === attempt) person.reconnectQueue = undefined
  }
}

function reconnectIntent(phase) {
  if (phase === 'gateway_restart') return 'gateway_drain'
  if (phase === 'worker_failover') return 'worker_stop'
  return 'planned_reconnect'
}

async function performReconnect(person, gateway, phase, started, cursor, causal) {
  person.rejoined = true
  const record = { phase, clientId: person.id, gateway, requestedCursor: cursor, active: !!person.room }
  const attemptStarted = performance.now()
  reconnects.push(record)
  const intent = causal?.intent ?? reconnectIntent(phase)
  const requestId = 'reconnect-c' + person.id + '-' + (++reconnectSequence)
  const oldConnection = person.socket?.timelineConnection
  const causalFields = {
    ...(causal?.actionId ? { actionId: causal.actionId } : {}),
  }
  recordTimeline('reconnect_started', {
    phase: timelinePhaseName, initiator: 'harness', intent, requestId, clientId: person.id,
    ...(person.room ? { roomId: person.room } : {}),
    ...(oldConnection ? { connectionId: oldConnection.id, ...timelineIdentity(oldConnection) } : {}),
    ...causalFields,
  })
  if (person.socket?.gatewayFailure || (person.socket?.readyState === WebSocket.OPEN && person.socket.roomVerified)) {
    person.plannedReconnect = phase
  }
  try {
    if (placement) {
      const drainingGateways = gates.filter((gate) => gate.draining).map(({ replicaId }) => replicaId)
      const preferred = gates[gateway]?.replicaId
      const planned = placement.planReconnect({
        clientId: String(person.id), roomId: person.room, preferredGateways: preferred ? [preferred] : [],
        drainingGateways, allowSameGatewayPeer: drainingGateways.length > 0,
      })
      if (planned.status !== 'placed') throw Object.assign(new Error(planned.code), { code: planned.code })
      gateway = gates.findIndex((gate) => gate.replicaId === planned.gateway)
      record.gateway = gateway
      record.replicaId = planned.gateway
      record.constraintException = planned.constraintException
    }
    if (person.socket) {
      person.lastKnownRoomPhase = person.socket.roomPhase ?? person.lastKnownRoomPhase
      person.socket.intentional = true
      if (!person.socket.closeCause) {
        person.socket.closeCause = {
          initiator: causal?.initiator ?? 'harness', intent,
          ...causalFields,
        }
      }
      await closeSocketForReconnect(person.socket, {
        notice: person.socket.drainNotice,
        connection: person.socket.timelineConnection,
        intent,
        actionId: causal?.actionId,
        timeoutMs: DEFAULT_DRAIN_CLOSE_WAIT_MS,
        signal: runCancellation.signal,
        finishManual: () => finishConnection(person.socket, 1000),
      })
    }
    Object.assign(record, await connect(person, gateway, cursor))
    person.plannedReconnect = undefined
    const arrived = record.arrivedAt ?? performance.now()
    record.ms = arrived - started
    record.attemptMs = arrived - attemptStarted
    const newConnection = person.socket?.timelineConnection
    recordTimeline('reconnect_completed', {
      phase: timelinePhaseName, initiator: 'harness', intent, requestId, clientId: person.id,
      ...(person.room ? { roomId: person.room } : {}),
      ...(newConnection ? { connectionId: newConnection.id, ...timelineIdentity(newConnection) } : {}),
      ...causalFields,
      durationMs: Math.max(0, Math.round(attemptStarted ? arrived - attemptStarted : 0)),
    })
    if (person.socket.roomVerified && person.pendingPacedChats.size) {
      record.pacedResends = resendPacedChatsAfterReconnect(person.pendingPacedChats, {
        phase, gateway, send: (action) => send(person, action),
      })
    }
  } catch (error) {
    if (placement && person.socket?.readyState !== WebSocket.OPEN) placement.disconnectClient({ clientId: String(person.id) })
    record.failure = errorTag(error)
    recordTimeline('reconnect_failed', {
      phase: timelinePhaseName, initiator: 'harness', intent, requestId, clientId: person.id,
      ...(person.room ? { roomId: person.room } : {}),
      ...causalFields, code: errorTag(error),
    })
  }
}

function send(person, action) {
  if (runCancellation.signal.aborted || person.socket?.readyState !== WebSocket.OPEN) return
  const frame = JSON.stringify({
    type: 'room:action', roomId: action.room, actionId: action.id,
    action: { type: 'chat', payload: { content: 'I examine the archive ' + action.id } },
  })
  const dispatchAt = performance.now()
  if (action.phase === 'paced' && dispatchAt > pacedObservationDeadline) return
  person.status.delete(action.id)
  person.socket.send(frame)
  if (action.firstDispatchAt === undefined) {
    action.firstDispatchAt = dispatchAt
    if (action.phase === 'paced') {
      action.sentSinceMixedMs = dispatchAt - trafficStarted
      action.sentGateway = person.gateway
    }
  } else {
    action.firstRetryDispatchAt ??= dispatchAt
  }
  return dispatchAt
}

function offer(person, phase, suffix, scheduledAt = performance.now()) {
  const id = 'load-' + suffix
  const action = {
    id, userId: person.id, phase, room: person.room, scheduledAt,
    started: performance.now(), sent: false, attempts: 0, replies: [], wireReceipts: [],
  }
  actions.set(id, action)
  return action
}

async function admit(person, action, budgetMs, retry = true) {
  const deadline = performance.now() + budgetMs
  while (performance.now() < deadline) {
    if (send(person, action) !== undefined) {
      action.attempts++
      action.sent = true
      const result = await until(() => person.status.get(action.id), Math.min(2400, deadline - performance.now()), 'receipt_timeout').catch(() => null)
      if (result && (isAcknowledgedActionStatus(result.status) || result.status === 'rejected')) return result
    }
    if (!retry) return
    await delay(150 + person.id % 113)
  }
}

function admitPacedClientChat(person, action) {
  // Track the active verified session socket, not the socket this action started on.
  const isConnected = () => person.socket?.readyState === WebSocket.OPEN
    && person.socket.roomVerified === true
  return runPacedChat(action, {
    durable: true,
    retryWindowMs: durableChatWindowMs(config.leaseMs),
    stopAt: pacedObservationDeadline,
    send() {
      const dispatchAt = send(person, action)
      if (dispatchAt === undefined) return
      action.attempts++
      action.sent = true
      person.pendingPacedChats.add(action)
      return dispatchAt
    },
    waitForResponse: (read, deadline) => waitForPacedResponse(
      read,
      deadline,
      { now: () => performance.now(), pause: delay },
    ),
    pause: delay,
    isConnected,
    onAwaitReconnect: bindReconnectResumeHook(action),
  }).then((delivery) => {
    if (delivery.state === 'settled' || delivery.state === 'exhausted') {
      person.pendingPacedChats.delete(action)
    }
    return delivery
  }).finally(() => { delete action.resume })
}

function schedule(count, durationMs, run, first = performance.now()) {
  runCancellation.signal.throwIfAborted()
  return Promise.all(Array.from({ length: count }, (_, index) => new Promise((resolve, reject) => {
    const at = first + Math.floor(index * durationMs / count)
    const timer = setTimeout(() => {
      scheduledCallbacks.delete(timer)
      try {
        resolve(run(index, at))
      } catch (error) {
        reject(error)
      }
    }, Math.max(0, at - performance.now()))
    scheduledCallbacks.set(timer, reject)
  })))
}

async function browse(index, phase) {
  const owner = index % 3 === 0 ? 1 : 2 + Math.floor(index / 3) % (report.users - 1)
  const key = phase + ':' + owner
  const cursor = catalogCursors.get(key)
  const available = activeGateways()
  const gate = available[index % available.length]
  const record = { phase, owner: owner === 1 ? 'large' : 'small', page: cursor ? 'later' : 'first', warm: catalogCursors.has(key) }
  catalog.push(record)
  const begun = performance.now()
  try {
    const response = await request(gate, '/api/stories?limit=25' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : ''), owner)
    record.status = response.status
    const page = await response.json()
    if (!response.ok || !Array.isArray(page.stories) || page.stories.length > 25) throw new Error('Invalid metadata page')
    catalogCursors.set(key, page.nextCursor ?? null)
    record.ms = performance.now() - begun
  } catch (error) {
    record.failure = errorTag(error)
  }
}

const catalogCursors = new Map()
const activeGateways = () => gates.filter((gate) => gate?.active && !gate.draining)
const owners = () => clients.slice(0, config.rooms)
const pendingTimers = new Set()
function track(promise) {
  pendingTimers.add(promise)
  void promise.finally(() => pendingTimers.delete(promise)).catch(() => {})
  return promise
}

async function sampleDatabase() {
  const t = performance.now()
  try {
    const { rows: [database] } = await pool.query(`
      SELECT (SELECT count(*) FROM pg_stat_activity WHERE backend_type = 'client backend') AS server_connections,
        (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database()) AS connections,
        (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock') AS lock_waits,
        (SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'IO') AS io_waits,
        (SELECT count(*) FROM room_commands WHERE result IS NULL) AS pending_commands,
        (SELECT count(*) FROM rooms WHERE turn_pending) AS pending_rooms,
        (SELECT extract(epoch FROM clock_timestamp() - min(expires_at) + interval '2500 milliseconds') * 1000
          FROM room_commands WHERE result IS NULL AND NOT presence_loss AND action_id IS NULL) AS oldest_regular_command_ms,
        (SELECT count(*) FROM story_preparation_jobs WHERE state IN ('queued', 'running')) AS pending_imports,
        (SELECT extract(epoch FROM clock_timestamp() - min(deadline_at) + interval '30 minutes') * 1000
          FROM story_preparation_jobs WHERE state IN ('queued', 'running')) AS oldest_import_ms,
        (SELECT blks_read FROM pg_stat_database WHERE datname = current_database()) AS blocks_read,
        (SELECT blks_hit FROM pg_stat_database WHERE datname = current_database()) AS blocks_hit,
        (SELECT COALESCE(jsonb_agg(to_jsonb(waits)), '[]'::jsonb) FROM (
          SELECT application_name AS application, wait_event_type AS kind, wait_event AS event, count(*)::int
          FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type IN ('Lock', 'IO', 'LWLock')
          GROUP BY 1, 2, 3 ORDER BY 1, 2, 3
        ) waits) AS wait_breakdown
    `)
    const active = [...actions.values()].filter((action) =>
      action.ack !== undefined && action.turn === undefined && action.replayTurn === undefined && action.terminal === undefined,
    )
    const oldestUnfinishedEchoMs = active.length ? t - active[0].started : null
    const socketCounts = gates.map((g, gateway) => {
      const connected = clients.filter((c) => c.gateway === gateway && c.socket?.readyState === WebSocket.OPEN)
      return { gateway, sockets: connected.length, rooms: new Set(connected.flatMap((c) => c.room ? [c.room] : [])).size }
    })
    const { wait_breakdown: waitBreakdown, ...counters } = database
    const probeMs = performance.now() - t
    const normalizedWaitBreakdown = waitBreakdown.map((row) => ({
      application: row.application, kind: row.kind, event: row.event, count: Number(row.count),
    }))
    samples.push({
      t, role: 'database', probeMs, oldestUnfinishedEchoMs, waitBreakdown,
      ...Object.fromEntries(Object.entries(counters).map(([key, value]) => [key, value === null ? null : Number(value)])),
      socketCounts, loadRss: process.memoryUsage.rss(), generatorLoopP99Ms: loop.percentile(99) / 1e6,
    })
    const at = atFor(t)
    const phase = telemetry.phaseAt(at)
    if (!phase) failures.push({ phase: 'telemetry', code: 'PHASE_UNAVAILABLE' })
    else {
      const numberOrNull = (value) => value === null ? null : Number(value)
      if (!target) ingestTelemetrySample({
        runId, deploymentSha: report.revision, at, phase, source: 'postgres', role: 'postgres',
        replicaId: 'postgres-primary',
        connections: Number(database.connections), serverConnections: Number(database.server_connections),
        ...(report.postgres?.maxConnections !== undefined ? { maxConnections: report.postgres.maxConnections } : {}),
        lockWaits: Number(database.lock_waits), ioWaits: Number(database.io_waits),
        pendingCommands: Number(database.pending_commands), pendingRooms: Number(database.pending_rooms),
        pendingImports: Number(database.pending_imports),
        oldestRegularCommandMs: numberOrNull(database.oldest_regular_command_ms),
        oldestImportMs: numberOrNull(database.oldest_import_ms),
        queryLatencyMs: probeMs, waitBreakdown: normalizedWaitBreakdown,
      })
      ingestTelemetrySample({
        runId, deploymentSha: report.revision, at, phase, source: 'generator', role: 'generator',
        replicaId: 'generator', rssBytes: process.memoryUsage.rss(),
        eventLoopP99Ms: loop.percentile(99) / 1e6, cpuUtilization: sampleGeneratorCpu(t),
      })
    }
  } catch (error) {
    failures.push({ phase: 'sampling', code: errorTag(error) })
  }
}

let processSampleSeq = 0
let objectProbeSerial = 0
async function sampleObjectStorage() {
  const started = performance.now()
  const at = atFor(started)
  const phase = telemetry.phaseAt(at)
  if (!phase) {
    failures.push({ phase: 'telemetry', code: 'PHASE_UNAVAILABLE' })
    return
  }
  let probe
  try {
    probe = await probeObjectStorage({
      client: s3, bucket: objectStore.bucket, runId, probeId: 'probe-' + (++objectProbeSerial),
    })
  } catch (error) {
    recordTelemetryFailure('object_storage_probe', error)
    return
  }
  ingestTelemetrySample({
    runId, deploymentSha: report.revision, at, phase, source: 'object-storage',
    role: 'object-storage', replicaId: 'object-storage', ...probe,
  })
}

async function recordDurable(records) {
  if (!records.length) return
  const { rows } = await pool.query('SELECT room_id, user_id, action_id, status, message_id FROM room_actions WHERE action_id = ANY($1::text[])', [
    records.map((action) => action.id),
  ])
  for (const row of rows) {
    const action = actions.get(row.action_id)
    if (action.room !== row.room_id || action.userId !== Number(row.user_id)) throw new Error('Receipt identity mismatch')
    action.durableStatus = row.status
    action.durableMessageId = row.message_id
    if (row.status !== 'pending') action.terminal ??= performance.now() - action.started
  }
}

async function waitForDurable(records, timeoutMs, condition) {
  await until(async () => {
    await recordDurable(records.filter((action) => action.terminal === undefined))
    return records.every((action) => action.terminal !== undefined)
  }, timeoutMs, condition).catch((error) => failures.push({ phase: condition, code: errorTag(error) }))
}

async function membershipRoster() {
  const { rows } = await pool.query('SELECT room_id, user_id, role FROM room_members ORDER BY room_id, user_id')
  return rows
}

async function restartGateway() {
  const dead = gates[0]
  const membersBefore = await membershipRoster()
  const affected = clients.filter((person) => person.gateway === dead.index && person.socket?.readyState === WebSocket.OPEN)
  const started = performance.now()
  dead.draining = true
  placement?.markDraining(dead.replicaId)
  const recovery = report.gatewayFailure = {
    gateway: dead.index, affected: affected.length, membersBefore: membersBefore.length, startedSinceMixedMs: started - trafficStarted,
    replicaId: dead.replicaId, previousInstanceId: dead.instanceId, previousRevision: dead.revision,
  }
  const drainActionId = nextActionId('drain', dead.replicaId)
  pendingDrainCauses.set(drainActionId, affected)
  // Signal handlers can be exercised without Windows' forced signal emulation.
  let drainRecord
  try {
    drainRecord = await lifecycle.drainGateway({
      replicaId: dead.replicaId, actionId: drainActionId, reason: 'gateway_restart',
      ...(target ? { expectedInstanceId: dead.instanceId } : {}),
      signal: runCancellation.signal,
    })
  } finally {
    pendingDrainCauses.delete(drainActionId)
  }
  const survivors = activeGateways().map((gate) => gate.index)
  await batches(affected, config.joinConcurrency, (person) =>
    reconnect(person, survivors[(person.id - 1) % survivors.length], 'gateway_restart', started, undefined, {
      initiator: 'harness', intent: 'gateway_drain', actionId: drainActionId,
    }))
  const replaceActionId = nextActionId('replace', dead.replicaId)
  const { operation: replaceRecord, replacement } = await replaceReplica(dead, replaceActionId)
  assert.equal(replacement.instanceId, replaceRecord.nextInstanceId, 'Gateway replacement identity mismatch')
  gates[0] = replacement
  placement?.markReady(replacement.replicaId)
  const ready = performance.now()
  recordTimeline('replacement_ready', {
    initiator: 'harness', intent: 'gateway_drain', actionId: replaceRecord.actionId,
    replicaId: replaceRecord.replicaId, instanceId: replaceRecord.nextInstanceId,
    revision: replaceRecord.nextRevision, role: replaceRecord.role,
  })
  recordTelemetryReplacement({
    actionId: replaceRecord.actionId, runId, deploymentSha: report.revision,
    operation: replaceRecord.operation, role: replaceRecord.role, replicaId: replaceRecord.replicaId,
    previousInstanceId: replaceRecord.previousInstanceId, nextInstanceId: replaceRecord.nextInstanceId,
    previousRevision: replaceRecord.previousRevision, nextRevision: replaceRecord.nextRevision,
    requestedAt: drainRecord.requestedAt, exitedAt: drainRecord.exitedAt, readyAt: replaceRecord.readyAt,
    outcome: 'succeeded',
    ...(drainRecord.exitCode !== undefined ? { exitCode: drainRecord.exitCode } : {}),
    ...(drainRecord.signal !== undefined ? { signal: drainRecord.signal } : {}),
    evidence: { drainActionId: drainRecord.actionId, replaceActionId: replaceRecord.actionId },
  })
  recovery.replacementReadyMs = ready - started
  recovery.replacementReadySinceMixedMs = ready - trafficStarted
  const membersAfter = await membershipRoster()
  Object.assign(recovery, {
    membersAfter: membersAfter.length,
    membershipPreserved: JSON.stringify(membersBefore) === JSON.stringify(membersAfter),
    restartAfterRejoin: true, exitCode: target ? drainRecord.exitCode : dead.child.exitCode,
    nextInstanceId: replaceRecord.nextInstanceId, nextRevision: replaceRecord.nextRevision,
    drainActionId: drainRecord.actionId, replaceActionId: replaceRecord.actionId,
    exitedAt: drainRecord.exitedAt, readyAt: replaceRecord.readyAt,
    lifecycle: { drain: drainRecord, replace: replaceRecord },
  })
}

async function replaceReplica(previous, actionId) {
  const signal = runCancellation.signal
  if (target) return runtime.replace(previous, actionId, signal)
  const replace = previous.role === 'gateway' ? lifecycle.replaceGateway : lifecycle.replaceWorker
  const operation = await replace({
    replicaId: previous.replicaId, previousInstanceId: previous.instanceId, actionId, signal,
  })
  return { operation, replacement: lifecycle.getLocalProcess(previous.replicaId) }
}

async function restartRoomWorkers() {
  const results = []
  const targetedRooms = new Set()
  report.workerFailures = results
  for (const [slot, dead] of workers.entries()) {
    const stage = slot % 2 === 0 ? 'ack' : 'effect'
    const result = {
      stage, workerSlot: slot, workerId: dead.roomWorkerId,
      replicaId: dead.replicaId, previousInstanceId: dead.instanceId, previousRevision: dead.revision,
    }
    results.push(result)
    let action
    let stopRecord
    let armed
    let barrierReached = false
    try {
      const { victim, lease } = await until(async () => {
        const eligible = owners().filter((person) => person.socket?.readyState === WebSocket.OPEN &&
          !person.reconnectQueue && !targetedRooms.has(person.room))
        if (!eligible.length) return
        const { rows: leases } = await pool.query(`SELECT room_id, worker_id, worker_epoch,
          FLOOR(EXTRACT(EPOCH FROM worker_expires_at - clock_timestamp()) * 1000)::integer AS lease_ms
          FROM rooms WHERE room_id = ANY($1::text[]) AND worker_id = $2 AND phase = 'playing'`,
        [eligible.map((person) => person.room), dead.roomWorkerId])
        const victim = selectWorkerFaultTarget(eligible, leases, dead.roomWorkerId)
        if (victim) return { victim, lease: leases.find((row) => row.room_id === victim.room) }
      }, config.leaseMs + 5000, 'no_live_worker_fault_target')
      targetedRooms.add(victim.room)
      action = offer(victim, 'recovery', stage + '-' + slot)
      Object.assign(result, { id: action.id, targetRoom: victim.room, targetLease: lease })
      const workerIdentity = {
        replicaId: dead.replicaId, instanceId: dead.instanceId,
        revision: dead.revision, role: 'room-worker',
      }
      recordTimeline('fault_armed', {
        initiator: 'harness', intent: 'traffic', actionId: action.id,
        clientId: victim.id, roomId: action.room, ...workerIdentity,
      })
      if (target) armed = await runtime.armFault(dead, action.id)
      else dead.child.send({ type: 'arm', id: action.id })
      await delay(100)
      const acknowledged = await admit(victim, action, 5000)
      await recordDurable([action])
      result.originalGateway = acknowledged?.gateway
      result.admissionStatus = acknowledged?.status ?? null
      result.admissionDurableStatus = action.durableStatus ?? null
      if (result.admissionStatus !== 'pending' || result.admissionDurableStatus !== 'pending') {
        throw Object.assign(new Error('Fault victim lacks a pending durable acknowledgement'), { code: 'fault_pending_receipt_unavailable' })
      }
      recordTimeline('action_acknowledged', {
        initiator: 'harness', intent: 'traffic', actionId: action.id,
        clientId: victim.id, roomId: action.room, ...workerIdentity,
        ...(typeof result.admissionStatus === 'string' ? { code: result.admissionStatus } : {}),
      })
      await until(() => target ? runtime.faultReached(dead, action.id, stage, armed.requestId) :
        dead.fault.get(action.id) === stage, 7000, 'fault_barrier_timeout')
      barrierReached = true
      if (armed) result.faultRequestId = armed.requestId
      recordTimeline('fault_barrier_reached', {
        initiator: 'harness', intent: 'traffic', actionId: action.id, stage,
        clientId: victim.id, roomId: action.room, ...workerIdentity,
      })
      await recordDurable([action])
      result.acknowledgedBeforeKill = action.durableStatus === 'pending'
      assert(result.acknowledgedBeforeKill, 'Fault victim lacks a pending durable acknowledgement')
      const before = await pool.query('SELECT worker_epoch, worker_id FROM rooms WHERE room_id = $1', [action.room])
      if (before.rows[0]?.worker_id !== dead.roomWorkerId) {
        throw Object.assign(new Error('Fault target lease changed before the worker stopped'), { code: 'fault_target_lease_changed' })
      }
      result.previousEpoch = Number(before.rows[0].worker_epoch)
      const kill = performance.now()
      result.killedSinceMixedMs = kill - trafficStarted
      const stopActionId = nextActionId('stop', dead.replicaId)
      stopRecord = await lifecycle.stopWorker({
        replicaId: dead.replicaId, instanceId: dead.instanceId, expectedRevision: runContext.deploymentSha,
        actionId: stopActionId, killSignal: 'SIGKILL', signal: runCancellation.signal,
      })
      result.stopActionId = stopRecord.actionId
      result.exitedAt = stopRecord.exitedAt
      result.stopSignal = stopRecord.signal
      result.stopExitCode = stopRecord.exitCode
      result.lifecycle = { stop: stopRecord }
      const other = activeGateways().find((gate) => gate.index !== result.originalGateway)
      const failoverCausal = { initiator: 'harness', intent: 'worker_stop', actionId: stopActionId }
      if (other) await reconnect(victim, other.index, 'worker_failover', kill, undefined, failoverCausal)
      else await reconnect(victim, victim.gateway, 'worker_failover', kill, undefined, failoverCausal)
      await waitForDurable([action], 60000, 'worker_recovery_timeout')
      const leaseReplacement = await pool.query('SELECT worker_epoch FROM rooms WHERE room_id = $1', [action.room])
      result.recoveredEpoch = Number(leaseReplacement.rows[0].worker_epoch)
      if (action.terminal !== undefined) {
        const recovered = action.terminal + action.started
        result.recoveredMs = recovered - kill
        result.recoveredSinceMixedMs = recovered - trafficStarted
      }
      recordTimeline('action_completed', {
        initiator: 'harness', intent: 'traffic', actionId: action.id,
        clientId: victim.id, roomId: action.room, ...workerIdentity,
      })
      const replay = await admit(victim, action, 5000)
      result.replayedReceipt = replay?.status
      result.replayGateway = replay?.gateway
      result.resentElsewhere = replay !== undefined && replay.gateway !== result.originalGateway
      recordTimeline('action_replayed', {
        initiator: 'harness', intent: 'traffic', actionId: action.id,
        clientId: victim.id, roomId: action.room, ...workerIdentity,
        ...(typeof result.replayedReceipt === 'string' ? { code: result.replayedReceipt } : {}),
      })
      const replaceActionId = nextActionId('replace', dead.replicaId)
      const { operation: replaceRecord, replacement: replacementWorker } = await replaceReplica(dead, replaceActionId)
      assert.equal(replacementWorker.instanceId, replaceRecord.nextInstanceId, 'Worker replacement identity mismatch')
      workers[slot] = replacementWorker
      const replacementReady = performance.now()
      recordTimeline('replacement_ready', {
        initiator: 'harness', intent: 'worker_stop', actionId: replaceRecord.actionId,
        replicaId: replaceRecord.replicaId, instanceId: replaceRecord.nextInstanceId,
        revision: replaceRecord.nextRevision, role: replaceRecord.role,
      })
      recordTelemetryReplacement({
        actionId: replaceRecord.actionId, runId, deploymentSha: report.revision,
        operation: replaceRecord.operation, role: replaceRecord.role, replicaId: replaceRecord.replicaId,
        previousInstanceId: replaceRecord.previousInstanceId, nextInstanceId: replaceRecord.nextInstanceId,
        previousRevision: replaceRecord.previousRevision, nextRevision: replaceRecord.nextRevision,
        requestedAt: stopRecord.requestedAt, exitedAt: stopRecord.exitedAt, readyAt: replaceRecord.readyAt,
        outcome: 'succeeded',
        ...(stopRecord.exitCode !== undefined ? { exitCode: stopRecord.exitCode } : {}),
        ...(stopRecord.signal !== undefined ? { signal: stopRecord.signal } : {}),
        evidence: { stopActionId: stopRecord.actionId, replaceActionId: replaceRecord.actionId },
      })
      result.replacementWorkerId = replacementWorker.roomWorkerId
      result.replacementReadySinceMixedMs = replacementReady - trafficStarted
      result.nextInstanceId = replaceRecord.nextInstanceId
      result.nextRevision = replaceRecord.nextRevision
      result.replaceActionId = replaceRecord.actionId
      result.replacementReadyAt = replaceRecord.readyAt
      result.lifecycle.replace = replaceRecord
    } catch (error) {
      runCancellation.signal.throwIfAborted()
      result.failure = errorTag(error)
      if (target) {
        if (armed && !barrierReached) {
          await runtime.disarmFault(dead, action.id).catch(() => {})
        }
        throw error
      }
      if (action && dead.active) {
        await stop(dead, 'SIGKILL')
        result.cleanupStoppedWorker = true
      }
      for (const entry of workers.filter((worker) => !worker.active)) {
        const previousInstanceId = entry.instanceId
        const failureAt = performance.now()
        const replacement = await start('worker', entry.index, entry.p)
        workers[entry.index] = replacement
        const ready = performance.now()
        const requestedAt = (entry.index === dead.index && stopRecord?.requestedAt) ||
          entry.exitedAt || atFor(failureAt)
        const exitedAt = (entry.index === dead.index && stopRecord?.exitedAt) ||
          entry.exitedAt || requestedAt
        recordTelemetryReplacement({
          actionId: (action?.id ?? ('worker-slot-' + slot)) + '-recovery',
          runId, deploymentSha: report.revision, operation: 'replaceWorker',
          role: entry.lifecycleRole ?? 'room-worker',
          replicaId: entry.replicaId, previousInstanceId, nextInstanceId: replacement.instanceId,
          previousRevision: entry.revision, nextRevision: replacement.revision,
          requestedAt, exitedAt, readyAt: atFor(ready),
          outcome: 'failed', failureCode: result.failure ?? 'WORKER_RECOVERY_FAILED',
          evidence: { recoveredByStart: true },
        })
      }
    }
  }
}

async function reconcile() {
  const all = [...actions.values()]
  await batches(all.filter((action, index) => index % 1000 === 0), 1, (marker) => {
    const index = all.indexOf(marker)
    return recordDurable(all.slice(index, index + 1000))
  })
  const duplicate = await pool.query(`
    SELECT count(*)::int AS count FROM (
      SELECT room_id, key->>'userId', key->>'actionId'
      FROM room_turns CROSS JOIN LATERAL jsonb_array_elements(action_keys) AS key
      GROUP BY 1, 2, 3 HAVING count(*) > 1
    ) repeated
  `)
  const outcome = await pool.query('SELECT outcome, count(*)::int AS count FROM room_turns GROUP BY outcome')
  const effects = await pool.query(`
    SELECT a.action_id, r.state::jsonb->'characters'->c.id->'derived'->>'hp' AS hp,
      (SELECT count(*)::int FROM room_events e WHERE e.room_id = a.room_id
        AND e.event_type = 'state_patch' AND e.payload->>'path' = 'characters.' || c.id) AS patches
    FROM room_actions a JOIN characters c ON c.user_id = a.user_id JOIN rooms r ON r.room_id = a.room_id
    WHERE a.action_id LIKE 'load-effect-%'
  `)
  let compared = 0
  let mismatches = 0
  let unpairedDuringContinuousConnection = 0
  for (let i = 0; i < config.multiRooms; i++) {
    const left = clients[i]
    const right = clients[i + config.rooms]
    for (const [seq, first] of left.events) {
      const second = right.events.get(seq)
      if (!second) continue
      compared++
      if (JSON.stringify(first) !== JSON.stringify(second)) mismatches++
    }
    if (!left.transportDrops && !right.transportDrops && !left.rejoined && !right.rejoined) {
      for (const seq of new Set([...left.events.keys(), ...right.events.keys()])) {
        if (!left.events.has(seq) || !right.events.has(seq)) unpairedDuringContinuousConnection++
      }
    }
  }
  return {
    acknowledged: all.filter((a) => a.ack !== undefined).length,
    missingAcknowledged: all.filter((a) => a.ack !== undefined && !a.durableStatus).map((a) => a.id),
    mismatchedReceipts: all.filter((action) => action.wireReceipts.some((receipt) =>
      receipt.roomId !== action.room || (receipt.messageId !== undefined && receipt.messageId !== action.durableMessageId) ||
      (receipt.status !== 'pending' && receipt.status !== action.durableStatus))).map((action) => action.id),
    pendingAcknowledged: all.filter((a) => a.ack !== undefined && a.durableStatus === 'pending').map((a) => a.id),
    duplicateCommittedActionKeys: duplicate.rows[0].count, compared, mismatches, unpairedDuringContinuousConnection,
    sequenceRegressions: clients.reduce((sum, client) => sum + client.regressions, 0),
    inconsistentReplayFrames: clients.reduce((sum, client) => sum + client.inconsistentReplayFrames, 0),
    unexpectedTransportDrops: clients.reduce((sum, client) => sum + client.transportDrops, 0),
    turnOutcomes: outcome.rows, effects: effects.rows,
  }
}

function summarizePacedClientDelivery(rows) {
  const dispatched = rows.filter((row) => row.firstDispatchAt !== undefined)
  const retried = dispatched.filter((row) => row.firstRetryDispatchAt !== undefined)
  const reconnectResent = dispatched.filter((row) => row.reconnectResends?.length)
  const fromFirstSend = (field) => percentile(dispatched.map((row) =>
    row[field] === undefined ? undefined : row.started + row[field] - row.firstDispatchAt))
  return {
    firstSendWithoutReceipt: dispatched.filter((row) => row.ack === undefined ||
      (row.firstRetryDispatchAt !== undefined && row.started + row.ack >= row.firstRetryDispatchAt)).length,
    retriedActions: retried.length,
    retrySends: retried.reduce((total, row) => total + row.attempts - 1, 0),
    retriedWithReceipt: retried.filter((row) => row.ack !== undefined).length,
    retriedLiveCompleted: retried.filter((row) => row.turn !== undefined).length,
    replayedCompletions: dispatched.filter((row) => row.replayTurn !== undefined && row.turn === undefined).length,
    durableCompletedWithoutLive: dispatched.filter((row) => row.durableStatus === 'completed' && row.turn === undefined).length,
    reconnectResend: {
      actions: reconnectResent.length,
      sends: reconnectResent.reduce((total, row) => total + row.reconnectResends.length, 0),
      liveKeeperAfterResend: reconnectResent.filter((row) =>
        row.turn !== undefined && row.started + row.turn >= row.reconnectResends[0].dispatchAt).length,
      durableCompleted: reconnectResent.filter((row) => row.durableStatus === 'completed').length,
    },
    fromFirstSend: {
      receipt: fromFirstSend('ack'), echo: fromFirstSend('echo'), keeper: fromFirstSend('turn'),
    },
  }
}

function summarizeActions(pacedActions) {
  return Object.fromEntries(['warmup', 'paced', 'burst', 'recovery'].map((phase) => {
    const rows = phase === 'paced' ? pacedActions : [...actions.values()].filter((action) => action.phase === phase)
    const duration = phase === 'burst' ? 1 : phase === 'paced' ? config.pacedSec : phase === 'warmup' ? config.warmupSec : null
    const accepted = rows.filter((row) => row.ack !== undefined).length
    const liveCompleted = rows.filter((row) => row.turn !== undefined).length
    const firstResponseCodes = {}
    const allResponseCodes = {}
    for (const row of rows) {
      const key = (reply) => reply ? (reply.code ?? reply.status) : 'no_response'
      const initial = key(row.replies[0])
      firstResponseCodes[initial] = (firstResponseCodes[initial] ?? 0) + 1
      for (const reply of row.replies) {
        const code = key(reply)
        allResponseCodes[code] = (allResponseCodes[code] ?? 0) + 1
      }
    }
    return [phase, {
      offered: rows.length, sent: rows.filter((row) => row.sent).length, accepted, liveCompleted,
      durableTerminal: rows.filter((row) => row.terminal !== undefined).length,
      finalizedWithin30s: rows.filter((row) => row.terminal <= 30000).length,
      offeredPerSec: duration ? rows.length / duration : null, acceptedPerOfferSecond: duration ? accepted / duration : null,
      completedPerOfferSecond: duration ? liveCompleted / duration : null,
      firstResponseCodes, allResponseCodes,
      ...(phase === 'paced' ? { clientDelivery: summarizePacedClientDelivery(rows) } : {}),
      sentWithoutResponse: rows.filter((row) => row.sent && row.replies.length === 0).length,
      admission: percentile(rows.map((r) => r.ack)),
      echo: percentile(rows.map((r) => r.echo)), keeper: percentile(rows.map((r) => r.turn)),
      terminalObservation: percentile(rows.map((r) => r.terminal)),
      dispatchLag: percentile(rows.map((r) => r.started - r.scheduledAt)),
    }]
  }))
}

function capacities() {
  const databaseSamples = samples.filter((sample) => sample.role === 'database')
  const peakWaits = new Map()
  for (const sample of databaseSamples) {
    for (const wait of sample.waitBreakdown) {
      const key = [wait.application, wait.kind, wait.event].join(':')
      if (wait.count > (peakWaits.get(key)?.count ?? 0)) peakWaits.set(key, wait)
    }
  }
  return {
    maximumSamplesByReplica: gates.map((gate, index) => ({
      gateway: index,
      sockets: Math.max(0, ...databaseSamples.map((s) => s.socketCounts[index]?.sockets ?? 0)),
      rooms: Math.max(0, ...databaseSamples.map((s) => s.socketCounts[index]?.rooms ?? 0)),
    })),
    processes: [...new Set(samples.filter((s) => s.rss).map((s) => s.role + '-' + s.index))].map((label) => ({
      label, maximumRss: Math.max(...samples.filter((s) => s.role + '-' + s.index === label).map((s) => s.rss)),
    })),
    queryRoundTrip: percentile(databaseSamples.map((s) => s.probeMs)),
    maxConnections: Math.max(0, ...databaseSamples.map((s) => s.connections)),
    maxServerConnections: Math.max(0, ...databaseSamples.map((s) => s.server_connections)),
    maxLockWaits: Math.max(0, ...databaseSamples.map((s) => s.lock_waits)),
    maxIoWaits: Math.max(0, ...databaseSamples.map((s) => s.io_waits)),
    maxPendingCommands: Math.max(0, ...databaseSamples.map((s) => s.pending_commands)),
    maxPendingRooms: Math.max(0, ...databaseSamples.map((s) => s.pending_rooms)),
    maxPendingImports: Math.max(0, ...databaseSamples.map((s) => s.pending_imports)),
    oldestImportMs: percentile(databaseSamples.map((s) => s.oldest_import_ms)),
    oldestRegularCommandMs: percentile(databaseSamples.map((s) => s.oldest_regular_command_ms)),
    oldestClientObservedUnfinishedMs: percentile(databaseSamples.map((s) => s.oldestUnfinishedEchoMs)),
    generatorRss: Math.max(process.memoryUsage.rss(), ...databaseSamples.map((sample) => sample.loadRss)),
    peakWaits: [...peakWaits.values()].sort((left, right) => right.count - left.count),
    generatorEventLoopP99Ms: loop.percentile(99) / 1e6,
  }
}

function currentOccupancy(entries) {
  if (!target) return occupancy(entries, config.gateways, WebSocket.OPEN)
  return occupancy(entries.map((entry) => ({ ...entry, gateway: gates[entry.gateway]?.replicaId })),
    report.scope.gatewayReplicaIds, WebSocket.OPEN)
}

function sampleOccupancy(phase, t = performance.now()) {
  const sample = { t, phase, ...currentOccupancy(clients) }
  occupancySamples.push(sample)
  return sample
}

async function waitForWindowEnd(deadline) {
  while (performance.now() < deadline) {
    await delay(Math.max(1, Math.ceil(deadline - performance.now())), { ref: false })
  }
}

function recordWorkloadWindows(windowDefinitions) {
  const windows = Object.fromEntries(Object.entries(windowDefinitions).map(([key, { source, phase, ...window }]) => [
    key, { ...window, rows: [...source.values()].filter((row) => row.phase === phase) },
  ]))
  const entries = Object.entries(windows)
  const offered = workload.offers = Object.fromEntries(entries.map(([key, { rows, field, start, length }]) =>
    [key, measureOffers(rows.map((row) => row[field]), start, length)]))
  offered.pacedActions.scheduled = config.pacedSec * config.actionsPerSec
  const { rows: pacedRows, start: pacedStart, length: pacedLength } = windows.pacedActions
  const pacedActionEvidence = measurePacedActionSubmissions(pacedRows, pacedStart, pacedLength)
  workload.plannedDisruptions = pacedActionEvidence.plannedDisruptions
  workload.submissions = Object.fromEntries(entries.map(([key, { rows, start, length }]) => [
    key,
    key === 'pacedActions' ? pacedActionEvidence.submissions : measureSubmissions(rows.map((row) => row.firstDispatchAt), start, length),
  ]))
  Object.assign(workload.actual, {
    pacedActions: offered.pacedActions.withinWindow,
    burstActions: offered.burstActions.withinWindow,
    pacedImports: offered.pacedImports.withinWindow,
    burstImports: offered.burstImports.withinWindow,
    pacedActionOffersPerSecond: offered.pacedActions.offeredPerSecond,
    pacedImportOffersPerMinute: offered.pacedImports.offeredPerSecond * 60,
  })
}

function budgets(pacedActions, telemetrySummary, attribution) {
  const { summary, catalog: catalogSummary, reconnect, integrity } = report
  const telemetryChecks = telemetryScorecard(telemetrySummary, { scope: report.scope })
  const result = (measured, passed) => measured ? (passed ? 'passed' : 'missed') : 'unmeasured'
  const latency = (value, p95, p99) => result(value.count, value.p95 <= p95 && value.p99 <= p99)
  const pace = summary.paced
  const burst = summary.burst
  const rolling = reconnect.gateway_restart
  const wave = reconnect.client_wave
  const workerClients = reconnect.worker_failover
  const recoveries = report.workerFailures ?? []
  const gateway = report.gatewayFailure
  const effectRecoveries = recoveries.filter((row) => row.stage === 'effect')
  const mixedCatalog = catalog.filter((row) => row.phase === 'mixed')
  const pacedImports = imports.filter((row) => row.phase === 'paced')
  const failureRate = (offered, failed) => ({ offered, failed, budget: result(offered, failed / offered <= .005) })
  const actionFailures = pacedActionFailureCounts(pacedActions)
  report.pacedFailures = {
    actions: failureRate(actionFailures.offered, actionFailures.failed),
    catalog: failureRate(mixedCatalog.length, mixedCatalog.filter((row) => row.failure).length),
    imports: failureRate(pacedImports.length, pacedImports.filter((row) => row.state !== 'complete').length),
    socketDrops: failureRate(pacedTransports.established, pacedTransports.unexpectedDrops),
  }
  const failureBudgets = Object.values(report.pacedFailures).map((row) => row.budget)
  const overlap = (start, end, unrelated) => {
    const dispatches = pacedActions.filter((action) =>
      action.sent && action.sentSinceMixedMs >= start && action.sentSinceMixedMs < end && unrelated(action)).length
    return { unrelatedDispatches: dispatches, fullyWithinPaced: start >= 0 && end <= config.pacedSec * 1000 }
  }
  if (gateway) gateway.pacedOverlap = overlap(gateway.startedSinceMixedMs, gateway.replacementReadySinceMixedMs,
    (action) => action.sentGateway !== gateway.gateway)
  for (const worker of recoveries) {
    worker.pacedOverlap = overlap(worker.killedSinceMixedMs,
      Math.max(worker.recoveredSinceMixedMs, worker.replacementReadySinceMixedMs),
      (action) => action.room !== worker.targetRoom)
  }
  const overlapsPaced = (fault) => fault?.pacedOverlap?.fullyWithinPaced && fault.pacedOverlap.unrelatedDispatches > 0
  return {
    scope: 'Diagnostic budgets for the observed run. See workload.referenceWorkload and workload.referenceAcceptance.',
    pacedEcho: latency(pace.echo, 500, 1500),
    pacedKeeper: latency(pace.keeper, 2000, 5000),
    catalogWarm: latency(catalogSummary.reusedOwner, 200, 750),
    pacedFailures: failureBudgets.includes('missed') ? 'missed'
      : failureBudgets.every((budget) => budget === 'passed') ? 'passed' : 'unmeasured',
    burstTerminal: result(burst.offered, burst.finalizedWithin30s / burst.offered >= .999),
    durableAcknowledgements: result(integrity?.acknowledged,
      !integrity?.missingAcknowledged.length && !integrity?.pendingAcknowledged.length && !integrity?.mismatchedReceipts.length),
    sequenceIntegrity: result(integrity?.compared,
      !integrity?.mismatches && !integrity?.sequenceRegressions && !integrity?.unpairedDuringContinuousConnection &&
      !integrity?.inconsistentReplayFrames),
    duplicateRuleEffects: result(integrity, integrity?.duplicateCommittedActionKeys === 0 &&
      effectRecoveries.length === Math.floor(config.roomWorkers / 2) &&
      integrity?.effects.length === effectRecoveries.length && effectRecoveries.every((row) =>
        row.acknowledgedBeforeKill && row.replayedReceipt === 'completed' && integrity.effects.some((effect) =>
          effect.action_id === row.id && effect.hp === '8' && effect.patches === 1))),
    clientWaveRecovery: result(config.reconnect && wave.attempted,
      wave.verifiedResumedWithin30s / config.reconnect >= .99),
    gatewayRecovery: result(gateway, gateway?.affected > 0 && rolling.within30s / gateway.affected >= .99 &&
      gateway.replacementReadyMs <= 30000 && gateway.membershipPreserved),
    workerRecovery: result(recoveries.length, recoveries.length === config.roomWorkers &&
      workerClients.within30s / recoveries.length >= .99 && recoveries.every((row) =>
        !row.failure && Number.isFinite(row.replacementReadySinceMixedMs) &&
        row.acknowledgedBeforeKill && row.recoveredMs >= 0 && row.recoveredMs <= 60000 &&
        row.recoveredEpoch > row.previousEpoch && row.replayedReceipt === 'completed' && row.resentElsewhere)),
    pacedFaultOverlap: result(recoveries.length || gateway,
      recoveries.length === config.roomWorkers && overlapsPaced(gateway) && recoveries.every(overlapsPaced)),
    saturation: telemetryChecks.saturation.status,
    replacementTelemetry: telemetryChecks.replacements.status,
    postgresHostTelemetry: telemetryChecks.postgresHost.status,
    objectStorageTelemetry: telemetryChecks.objectStorage.status,
    generatorTelemetry: telemetryChecks.generator.status,
    attribution: attribution?.status ?? 'unmeasured',
    liveByok: 'unmeasured',
  }
}

function connectionTimelineFields(socket) {
  const connection = socket?.timelineConnection
  if (!connection) return {}
  return { connectionId: connection.id, ...timelineIdentity(connection) }
}

function beginClientTeardown() {
  if (teardownStarted) return
  teardownStarted = true
  const actionId = nextActionId('teardown', 'clients')
  transitionPhase('teardown', 'teardown')
  recordTimeline('teardown_started', { phase: 'teardown', initiator: 'harness', intent: 'teardown', actionId })
  recordTimeline('cleanup_started', { phase: 'teardown', initiator: 'harness', intent: 'cleanup', actionId })
  for (const person of clients) {
    const socket = person.socket
    if (!socket) continue
    socket.intentional = true
    if (!socket.timelineConnection?.closedRecorded) {
      socket.closeCause = { initiator: 'harness', intent: 'teardown', actionId }
    }
    try { socket.terminate() } catch { /* socket already gone */ }
    finishConnection(socket, 1000)
  }
}

async function startLocalReplicas() {
  const identity = await pool.query(`
    SELECT current_database() AS db, current_user AS role, version() AS version,
      current_setting('max_connections')::int AS max_connections,
      (SELECT count(*)::int FROM pg_tables WHERE schemaname = 'public') AS tables
  `)
  const [database] = identity.rows
  assert.equal(database.db, postgres.pathname.slice(1))
  assert.equal(database.role, postgres.username)
  assert.equal(database.tables, 0, 'Use a newly provisioned empty scratch database for each run')
  report.postgres = { version: database.version, maxConnections: database.max_connections, serverPoolDefaultMax: 10 }
  const objectStarted = performance.now()
  const head = await s3.send(new HeadBucketCommand({ Bucket: objectStore.bucket }), { abortSignal: AbortSignal.timeout(5000) })
  report.objectStorage = { headMs: performance.now() - objectStarted, status: head.$metadata.httpStatusCode }
  stage = 'startup'
  transitionPhase('startup', 'setup')
  console.log('Starting synthetic gateways and workers')
  gates.push(await start('gateway', 0))
  const preparations = []
  await Promise.all([
    ...Array.from({ length: config.gateways - 1 }, (_, index) => start('gateway', index + 1).then((gate) => { gates[index + 1] = gate })),
    ...Array.from({ length: config.roomWorkers }, (_, index) => start('worker', index).then((worker) => { workers[index] = worker })),
    ...Array.from({ length: config.prepWorkers }, (_, index) => start('prep', index).then((prep) => { preparations[index] = prep })),
  ])
  return preparations
}

function startSampling(preparations) {
  const initialReplicas = [...gates, ...workers, ...preparations]
  assert(initialReplicas.length === config.gateways + config.roomWorkers + config.prepWorkers,
    'Not all initial replicas started')
  assert(initialReplicas.every((record) => record?.replicaId && record.instanceId && record.lifecycleRole),
    'Initial replica identity is incomplete')
  telemetry = new TelemetryCollector({
    runId, deploymentSha: report.revision, startedAt: report.started,
    expectedReplicas: target ? expectedReplicasFromManifest(target.manifest) : initialReplicas.map((record) => ({
      replicaId: record.replicaId, instanceId: record.instanceId,
      role: record.lifecycleRole, revision: record.revision,
    })),
  })
  telemetry.beginPhase('setup', report.started)
  for (const record of initialReplicas) currentTelemetryInstances.set(record.replicaId, record.instanceId)
  loop.enable()
  let samplingTicks = 0
  if (!target) track(sampleObjectStorage())
  sampling = setInterval(() => {
    for (const entry of children) if (entry.active && entry.child.connected) entry.child.send('sample', () => {})
    if (occupancyPhase) sampleOccupancy(occupancyPhase)
    track(sampleDatabase())
    if (!target && ++samplingTicks % 10 === 0) track(sampleObjectStorage())
  }, 1000)
}

async function seedLocal() {
  await seedAccounts(pool, report.users, config)
  const { rows: [seeded] } = await pool.query(`
    SELECT COALESCE(sum(stories), 0) AS "metadataRows", count(*) AS "catalogOwners",
      COALESCE(max(stories), 0) AS "largestLibrary"
    FROM (SELECT count(*) AS stories FROM story_catalog WHERE deleted_at IS NULL GROUP BY owner_id) libraries
  `)
  Object.assign(workload.actual, Object.fromEntries(Object.entries(seeded).map(([key, count]) => [key, Number(count)])))
  const pins = await prepareFixturePins()
  await seedRooms(pool, config.rooms, config.multiRooms, pins)
}

const sourceCount = config.artifactsPerFormat * formats.length

async function prepareFixturePins() {
  const prepared = []
  await batches(Array.from({ length: sourceCount }, (_, i) => i + 1), Math.min(24, report.users - 1), async (serial) => {
    prepared.push(await importStory(serial, 'fixture'))
  })
  await checkImports(prepared, Math.max(60000, sourceCount * 8000))
  const { rows: pins } = await pool.query(`
    SELECT c.story_id, c.owner_id AS story_owner_id, r.revision, r.source_revision, r.objects, r.job_id
    FROM story_catalog c JOIN story_preparation_revisions r ON r.revision = c.active_preparation_revision
    JOIN story_preparation_jobs j ON j.job_id = r.job_id
    WHERE c.deleted_at IS NULL AND c.source_size > 0 AND c.source_revision = r.source_revision
      AND c.owner_id = r.owner_id AND c.story_id = r.story_id AND j.state = 'complete'
    ORDER BY c.owner_id, c.story_id
  `)
  const fixtureFormats = new Map(prepared.map((row) => [row.jobId, row.format]))
  workload.preparedByFormat = Object.fromEntries(formats.map((format) =>
    [format, pins.filter((pin) => fixtureFormats.get(pin.job_id) === format).length]))
  assets.push(...pins.map((pin) => ({
    format: pin.story_id.split('.').at(-1),
    artifactSizes: Object.fromEntries(Object.entries(pin.objects).map(([name, detail]) => [name, detail.size])),
  })))
  assert(pins.length > 0, 'At least one coherent playable fixture is required')
  return pins
}

async function exerciseWorkload() {
  recordTimeline('fixture_seeded', { phase: 'fixture_data', initiator: 'harness', intent: 'setup' })
  stage = 'socket_setup'
  transitionPhase('socket_setup', 'setup')
  console.log('Connecting ' + totalSockets + ' synthetic clients to ' + config.gateways + ' gateways')
  for (let id = 1; id <= totalSockets; id++) {
    const isOwner = id <= config.rooms
    const isMember = id > config.rooms && id <= config.rooms + config.multiRooms
    const room = isOwner ? id : isMember ? id - config.rooms : null
    const roomId = room ? 'fixture-room-' + room : null
    let gateway = isMember ? room % config.gateways : (id - 1) % config.gateways
    if (placement) {
      const planned = placement.planInitialPlacement({
        clientId: String(id), roomId, preferredGateways: [gates[gateway].replicaId],
      })
      if (planned.status !== 'placed') throw Object.assign(new Error(planned.code), { code: planned.code })
      gateway = gates.findIndex((gate) => gate.replicaId === planned.gateway)
    }
    clients.push(client(id, roomId, gateway))
  }
  const plannedGateways = currentOccupancy(clients.map((person) => ({
    ...person, socket: { readyState: WebSocket.OPEN, roomVerified: true, roomPhase: 'playing' },
  }))).gateways
  await batches(clients, config.joinConcurrency, async (person) => {
    const started = performance.now()
    try {
      const frame = await connect(person)
      setup.push({ kind: 'join', id: person.id, gateway: person.gateway, ms: performance.now() - started, ...frame })
      recordTimeline('client_joined', {
        initiator: 'harness', intent: 'setup', clientId: person.id,
        ...(person.room ? { roomId: person.room } : {}), ...connectionTimelineFields(person.socket),
      })
    } catch (error) {
      placement?.disconnectClient({ clientId: String(person.id) })
      setup.push({ kind: 'join', id: person.id, gateway: person.gateway, failure: errorTag(error) })
      recordTimeline('join_failed', {
        initiator: 'harness', intent: 'setup', clientId: person.id,
        ...(person.room ? { roomId: person.room } : {}), ...connectionTimelineFields(person.socket),
        code: errorTag(error),
      })
    }
  })
  report.successfulInitialJoins = setup.filter((row) => row.kind === 'join' && !row.failure).length
  report.initialOpenSockets = clients.filter((person) => person.socket?.readyState === WebSocket.OPEN).length
  workload.initial = sampleOccupancy('initial')
  workload.initial.plannedGateways = plannedGateways
  workload.initial.matchesPlannedGateways = plannedGateways.every((planned, index) =>
    planned.sockets === workload.initial.gateways[index].sockets && planned.rooms === workload.initial.gateways[index].rooms)
  assert(report.initialOpenSockets > 0, 'No synthetic clients joined')
  await sampleDatabase()
  stage = 'traffic'
  console.log('Running warmup then mixed traffic')
  const selectPacedRoom = createPacedRoomSelector(owners(), config.seed, WebSocket.OPEN)
  const paced = (seconds, phase, first) => schedule(seconds * config.actionsPerSec, seconds * 1000, (index, at) => {
    const { preferred, owner, disruption } = selectPacedRoom(index)
    const limit = phase === 'paced' && preferred.id % 8 === 1 && (index + Math.floor(index / config.rooms)) % 5 === 0
    const action = offer(owner ?? preferred, phase, (limit ? 'limit-' : '') + phase + '-' + index, at)
    if (disruption) Object.assign(action, { plannedDisruption: disruption, scheduledUserId: preferred.id })
    if (owner) {
      if (phase === 'paced' && config.pacedChatRetry === 'client') return admitPacedClientChat(owner, action)
      return admit(owner, action, 2800, false)
    }
  }, first)
  occupancyPhase = 'warmup'
  const warmupStarted = performance.now()
  transitionPhase('warmup', 'traffic')
  telemetry.beginPhase('warmup', atFor(warmupStarted))
  sampleOccupancy(occupancyPhase, warmupStarted)
  await Promise.all([paced(config.warmupSec, 'warmup'), waitForWindowEnd(warmupStarted + config.warmupSec * 1000)])
  const warmupEnded = performance.now()
  sampleOccupancy(occupancyPhase, warmupEnded)
  workload.actual.warmupMs = warmupEnded - warmupStarted
  const readyReplicas = (role) => [...children].filter((entry) =>
    entry.role === role && entry.active && entry.ready && entry.child.connected).length
  report.scope.pacedReadyReplicas = {
    gateways: target ? runtime.readyCount('gateway') : readyReplicas('gateway'),
    roomWorkers: target ? runtime.readyCount('room-worker') : readyReplicas('worker'),
    preparationWorkers: target ? runtime.readyCount('preparation-worker') : readyReplicas('prep'),
  }
  trafficStarted = performance.now()
  transitionPhase('paced', 'traffic')
  telemetry.beginPhase('paced', atFor(trafficStarted))
  occupancyPhase = 'paced'
  workload.pacedStart = sampleOccupancy(occupancyPhase, trafficStarted)
  pacedTransports.established = workload.pacedStart.openSockets
  const duration = config.pacedSec * 1000
  pacedObservationDeadline = trafficStarted + duration + PACED_OBSERVATION_GRACE_MS
  report.pacedObservation = { cutoffMs: pacedObservationDeadline, graceMs: PACED_OBSERVATION_GRACE_MS }
  const importBurstStart = trafficStarted + Math.floor(duration * .18)
  const importBurstDuration = Math.min(60000, Math.floor(duration * .35))
  const actionBurstStart = trafficStarted + Math.floor(duration * .22)
  const actionBurstDuration = 1000
  workloadWindows = {
    pacedActions: { source: actions, phase: 'paced', field: 'started', start: trafficStarted, length: duration },
    pacedImports: { source: imports, phase: 'paced', field: 'offeredAt', start: trafficStarted, length: duration },
    burstActions: { source: actions, phase: 'burst', field: 'started', start: actionBurstStart, length: actionBurstDuration },
    burstImports: { source: imports, phase: 'burst', field: 'offeredAt', start: importBurstStart, length: importBurstDuration },
  }
  const pacedWindow = waitForWindowEnd(trafficStarted + duration).then(() => {
    if (occupancyPhase !== 'paced') return
    const pacedEnded = performance.now()
    transitionPhase('recovery', 'traffic')
    telemetry.beginPhase('recovery', atFor(pacedEnded))
    sampleOccupancy(occupancyPhase, pacedEnded)
    workload.actual.pacedMs = pacedEnded - trafficStarted
    occupancyPhase = 'recovery'
  })
  const mixed = paced(config.pacedSec, 'paced', trafficStarted)
  const catalogWork = schedule(config.pacedSec * config.catalogPerSec, duration, (index) => browse(index, 'mixed'), trafficStarted)
  const regularImports = schedule(Math.ceil(config.pacedSec * config.importPerMinute / 60), duration,
    (index) => importStory(sourceCount + index + 1, 'paced'), trafficStarted)
  const importBurst = waitForWindowEnd(importBurstStart).then(() => schedule(config.importBurst,
    importBurstDuration, (index) => importStory(sourceCount + 1000 + index, 'burst'), importBurstStart))
  const burst = waitForWindowEnd(actionBurstStart).then(async () => {
    let records = []
    await schedule(config.burst, actionBurstDuration, (index, at) => {
      const owner = owners()[index % config.rooms]
      const action = offer(owner, 'burst', 'burst-' + index, at)
      records.push(action)
      track(admit(owner, action, 25000))
    }, actionBurstStart)
    await waitForDurable(records, 29000, 'burst_terminal_timeout')
  })
  const reconnectWave = delay(Math.floor(duration * .25)).then(async () => {
    const started = performance.now()
    const targets = clients.filter((entry) => entry.room).slice(0, config.reconnect)
    clientWaveTargets = targets.map((person) => person.id)
    await batches(targets, config.joinConcurrency, (person) => {
      const survivors = activeGateways().filter((gate) => gate.index !== 0)
      const alternatives = survivors.filter((gate) => gate.index !== person.gateway)
      const destinations = alternatives.length ? alternatives : survivors
      return reconnect(person, destinations[(person.id - 1) % destinations.length].index,
        'client_wave', started, person.id % 2 ? 0 : person.seq)
    })
  })
  const gatewayRestart = delay(Math.floor(duration * .40)).then(restartGateway)
  const workerRestarts = delay(Math.floor(duration * .55)).then(restartRoomWorkers)
  trafficTasks = [pacedWindow, mixed, catalogWork, regularImports, importBurst, burst, reconnectWave, gatewayRestart, workerRestarts]
  await Promise.all(trafficTasks)
  occupancyPhase = undefined
  stage = 'reconcile'
  transitionPhase('reconcile', 'cleanup')
  console.log('Reconciling receipts, room events, and preparation jobs')
  await Promise.allSettled(pendingTimers)
  await Promise.all([
    waitForWindowEnd(pacedObservationDeadline),
    checkImports(imports.filter((row) => row.phase !== 'fixture'), 45000),
    waitForDurable([...actions.values()].filter((a) => a.ack !== undefined && a.terminal === undefined), 10000, 'final_pending_receipts'),
  ])
  await delay(600)
  report.integrity = await reconcile()
}

function recordSetupFailure(error, cleanup = 'pending', phase = timelinePhaseName) {
  const signalAborted = target ? interrupted : runCancellation.signal.aborted
  const kind = classifyErrorKind(error, { signalAborted })
  const initiator = kind === 'timeout' ? 'timeout' : 'harness'
  const intent = kind === 'timeout' ? 'timeout' : kind === 'cancelled' ? 'cancelled' : 'setup'
  const draft = sanitizeSetupFailure(error, {
    stage, phase, initiator, intent, cleanup, signalAborted,
  })
  const event = recordTimeline('setup_failure', {
    phase: draft.phase, initiator: draft.initiator, intent: draft.intent, stage: draft.stage, code: draft.code,
    name: draft.name, causeCode: draft.causeCode, cleanup: draft.cleanup,
  })
  setupFailure = sanitizeSetupFailure(error, {
    stage, phase: draft.phase, initiator: draft.initiator, intent: draft.intent,
    at: event.at, timelineId: event.timelineId, cleanup: draft.cleanup, signalAborted,
  })
  console.error('Staging harness stopped during ' + setupFailure.stage + ' with ' + setupFailure.code)
  process.exitCode = 1
}

function cancelWorkload() {
  runCancellation.abort()
  for (const [timer, reject] of scheduledCallbacks) {
    clearTimeout(timer)
    reject(runCancellation.signal.reason)
  }
  scheduledCallbacks.clear()
  clearInterval(sampling)
  occupancyPhase = undefined
}

async function runTarget() {
  const { manifest } = target
  runtime = await assembleTargetRuntime({
    manifest, secretStore, runContext, onProvider: (event) => provider.push(event),
    clock: sharedClock, onOperationEvent: recordLifecycleEvent,
  })
  lifecycle = runtime.lifecycle
  const seedPlan = Object.fromEntries(
    ['seed', 'owners', 'metadataRows', 'largeLibrary', 'artifactsPerFormat', 'rooms', 'multiRooms', 'idle']
      .map((key) => [key, config[key]]))
  let failurePhase
  const proof = await runTargetFixtureLifecycle({
    manifest, secretStore, seedPlan, signal: runCancellation.signal,
    async beforeSeed({ pool: dependencyPool, preflight }) {
      pool = dependencyPool
      watchPool(pool)
      const { rows: [limits] } = await pool.query("SELECT current_setting('max_connections')::int AS max")
      report.postgres = { version: preflight.database.serverVersionNum, maxConnections: limits.max }
      report.objectStorage = preflight.objectStorage
      stage = 'startup'
      transitionPhase('startup', 'setup')
      const initial = await runtime.initialize({ signal: runCancellation.signal })
      gates.push(...initial.gateways)
      workers.push(...initial.workers)
      startSampling(initial.preparations)
      stage = 'fixture_data'
      transitionPhase('fixture_data', 'setup')
    },
    preparePins: prepareFixturePins,
    async runAfterSeed({ seed }) {
      Object.assign(workload.actual, seed.counts.catalog)
      await exerciseWorkload()
    },
    beforeCleanup: async () => {
      failurePhase = timelinePhaseName
      cancelWorkload()
      beginClientTeardown()
      await Promise.allSettled(trafficTasks)
      await Promise.allSettled(pendingTimers)
      // Fetch the exact workload windows before closing the replica relay.
      if (telemetry?.currentPhase) {
        telemetry.endPhase(atFor(performance.now()))
        try {
          const envelope = await runtime.loadTelemetry(telemetry.phaseWindows(), AbortSignal.timeout(5000))
          // The generator and the lifecycle controller are the sources of record for their own evidence.
          telemetry.ingestEnvelope({
            ...envelope, replacements: [], generatorRates: [],
            samples: envelope.samples.filter((sample) => sample?.source !== 'generator'),
          })
        } catch (error) {
          recordTelemetryFailure('target_telemetry', error)
          process.exitCode = 1
        }
      }
      await runtime.quiesce()
    },
  })
  report.targetFixture = proof
  if (proof.cleanup.objectStorage?.objectsOutsidePrefix > 0 && proof.status === 'passed') {
    stage = 'cleanup'
    recordSetupFailure({ code: 'TARGET_OBJECTS_OUTSIDE_PREFIX' }, 'failed', failurePhase)
  } else if (proof.status !== 'passed') {
    const failure = proof.error ?? { code: 'TARGET_DEPENDENCY_FAILED' }
    if (['validate', 'secrets', 'confirmation', 'config', 'probe', 'cleanup'].includes(failure.stage)) stage = failure.stage
    recordSetupFailure(failure, proof.cleanup.complete ? 'completed' : 'failed', failurePhase)
  }
}

async function finishReport(outputFile) {
  report.setupFailure = setupFailure
  if (workloadWindows) {
    recordWorkloadWindows(workloadWindows)
    if (telemetry) {
      try {
        telemetry.recordGeneratorRates({
          phase: 'paced',
          offeredPerSecond: workload.offers.pacedActions.offeredPerSecond,
          achievedPerSecond: workload.submissions.pacedActions.attemptedPerSecond,
        })
      } catch (error) {
        recordTelemetryFailure('telemetry_rates', error)
      }
    } else {
      recordTelemetryFailure('telemetry_rates', { code: 'TELEMETRY_NOT_INITIALIZED' })
    }
  }
  if (report.pacedObservation) report.pacedObservation.observedThroughMs = performance.now()
  const pacedActions = observePacedActions(
    [...actions.values()].filter((action) => action.phase === 'paced'), pacedObservationDeadline,
  )
  report.summary = summarizeActions(pacedActions)
  report.capacity = capacities()
  report.reconnect = Object.fromEntries(['client_wave', 'gateway_restart', 'worker_failover'].map((phase) => {
    const rows = reconnects.filter((row) => row.phase === phase)
    return [phase, {
      offered: rows.length, within30s: rows.filter((row) => row.ms <= 30000).length,
      failed: rows.filter((row) => row.failure).length,
      latency: percentile(rows.map((row) => row.ms)),
      snapshots: percentile(rows.filter((row) => row.type === 'room:state').map((row) => row.bytes)),
      replayResponses: rows.filter((row) => row.type === 'room:sync:done').length,
    }]
  }))
  const clientWave = summarizeClientWave(clientWaveTargets ?? [], reconnects)
  Object.assign(report.reconnect.client_wave, clientWave)
  if (clientWaveTargets) workload.actual.reconnectClients = clientWave.verifiedResumed
  report.catalog = {
    coldDefinition: 'first request to an owner during the workload; physical PostgreSQL cache was not flushed',
    firstObserved: percentile(catalog.filter((row) => !row.warm).map((row) => row.ms)),
    reusedOwner: percentile(catalog.filter((row) => row.warm).map((row) => row.ms)),
    laterPages: percentile(catalog.filter((row) => row.page === 'later').map((row) => row.ms)),
    failed: catalog.filter((row) => row.failure).length,
  }
  report.provider = { calls: provider.length, rateLimits: provider.filter((call) => call.rateLimit).length,
    serviceLatency: percentile(provider.map((call) => call.ms)) }
  report.assets = assets
  if (telemetry?.currentPhase) telemetry.endPhase(atFor(performance.now()))
  const telemetrySummary = telemetry ? telemetry.summarize() : null
  report.telemetry = telemetrySummary
  const lifecycleRecords = lifecycle?.listRecords() ?? []
  beginClientTeardown()
  const diagnosticsReport = collectDiagnosticsReport({
    timeline, lifecycleEvents: lifecycleRecords, clientClosed, setupFailure,
    runId, deploymentSha: report.revision,
  })
  report.timeline = diagnosticsReport.timeline
  report.diagnostics = diagnosticsReport.diagnostics
  report.attribution = diagnosticsReport.attribution
  report.budgets = budgets(pacedActions, telemetrySummary, diagnosticsReport.attribution)
  report.workload = { ...workload, sampledOccupancy: summarizeOccupancy(occupancySamples), ...referenceScorecard({
    ...workload, formats, samples: occupancySamples, scope: report.scope, setupFailure, telemetry: telemetrySummary,
    diagnostics: diagnosticsReport.diagnostics, gatewayTelemetry: target ? telemetry?.gatewayOccupancy() : undefined,
  }) }
  report.raw = { setup, imports, catalog, reconnects, actions: [...actions.values()], provider, samples, occupancySamples, failures }
  report.lifecycle = {
    schemaVersion: 1, runId, deploymentSha: report.revision, records: lifecycleRecords,
  }
  loop.disable()
  let safeReport = report
  if (target && runtime) {
    const { value, replacements } = redactSecrets(report, runtime.secretValues)
    safeReport = { ...value, reportRedaction: { verified: true, replacements } }
    if (replacements) process.exitCode = 1
  }
  const text = JSON.stringify(safeReport, null, 2) + '\n'
  if (outputFile) await outputFile.writeFile(text)
  else await writeFile(output, text, { flag: 'wx' })
  console.log('Synthetic report written to ' + output)
}

const onSignal = () => {
  interrupted = true
  runCancellation.abort()
}
let outputFile
if (target) {
  try {
    outputFile = await open(output, 'wx', 0o600)
  } catch {
    console.error('Staging target runtime rejected [TARGET_REPORT_UNAVAILABLE]')
    process.exit(3)
  }
  process.on('SIGINT', onSignal)
  process.on('SIGTERM', onSignal)
}

report.users = Math.max(config.owners, totalSockets)
try {
  if (target) await runTarget()
  else {
    startSampling(await startLocalReplicas())
    stage = 'fixture_data'
    transitionPhase('fixture_data', 'setup')
    await seedLocal()
    await exerciseWorkload()
  }
} catch (error) {
  recordSetupFailure(error)
} finally {
  cancelWorkload()
  try {
    await finishReport(outputFile)
  } finally {
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
    await outputFile?.close()
    if (target) await runtime?.close()
    else {
      await lifecycle.close()
      await pool.end()
      s3.destroy()
      await rm(temp, { recursive: true, force: true })
    }
  }
}
