import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { test } from 'node:test'
import {
  TelemetryCollector, TelemetryError, createAuthorizedTelemetrySource, expectedReplicasFromManifest,
  parseTelemetryEnvelope, probeObjectStorage,
} from './telemetry.mjs'
import { telemetryScorecard } from './workload.mjs'

const RUN = 'run-u5-fixture'
const SHA = 'd4e7f73edf23d75e57edecc664e4c7cf893d193e'
const START_MS = Date.parse('2026-12-18T00:00:00.000Z')
const at = (seconds) => new Date(START_MS + seconds * 1000).toISOString()
const phaseTimes = {
  setup: [5],
  warmup: [10, 15, 20, 25, 30, 35, 40],
  paced: [40, 45, 50, 55, 60, 65, 70, 75, 80, 85, 90, 95, 100],
  recovery: [100, 105, 110, 115, 120, 125, 130],
}
const defaultReplicas = [
  {
    replicaId: 'gateway-1', instanceId: 'gateway-1-instance-0', role: 'gateway',
    revision: SHA, memoryBytes: 1000, cpuMillis: 2000,
  },
  {
    replicaId: 'room-worker-1', instanceId: 'room-worker-1-instance-0', role: 'room-worker',
    revision: SHA, memoryBytes: 2000, cpuMillis: 4000,
  },
]

function createCollector({ expectedReplicas = defaultReplicas, runId = RUN, deploymentSha = SHA } = {}) {
  const collector = new TelemetryCollector({
    runId, deploymentSha, startedAt: at(0), expectedReplicas,
    maxSampleGapMs: 5000, minSustainedGrowthMs: 3000,
  })
  collector.beginPhase('setup', at(0))
  collector.beginPhase('warmup', at(10))
  collector.beginPhase('paced', at(40))
  collector.beginPhase('recovery', at(100))
  collector.endPhase(at(130))
  return collector
}

function processSample(overrides = {}) {
  return {
    runId: RUN, deploymentSha: SHA, at: at(15), phase: 'warmup', source: 'process',
    role: 'gateway', replicaId: 'gateway-1', instanceId: 'gateway-1-instance-0', revision: SHA,
    rssBytes: 500, memoryLimitBytes: 1000, eventLoopP99Ms: 10, cpuUtilization: 0.2,
    restartCount: 0, oomKilled: false, ...overrides,
  }
}

function expectTelemetryError(run, code) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof TelemetryError, 'expected TelemetryError')
    assert.equal(error.code, code)
    return true
  })
}

function buildCompleteScenario({
  expectedReplicas = defaultReplicas,
  modify = (sample) => sample,
  skipReplica = null,
  includeReplacement = true,
  replacementOutcome = 'succeeded',
  replacementFailureCode,
  skipNewInstanceSamples = false,
  includeObjectOperations = true,
  includeGeneratorRates = true,
} = {}) {
  const collector = createCollector({ expectedReplicas })
  if (includeReplacement) {
    collector.recordReplacement({
      actionId: 'gateway-replace-1', runId: RUN, deploymentSha: SHA, operation: 'drain-replace',
      role: 'gateway', replicaId: 'gateway-1', previousInstanceId: 'gateway-1-instance-0',
      nextInstanceId: 'gateway-1-instance-1', previousRevision: SHA, nextRevision: SHA,
      requestedAt: at(58), exitedAt: at(60), readyAt: at(65), outcome: replacementOutcome,
      ...(replacementFailureCode !== undefined ? { failureCode: replacementFailureCode } : {}),
    })
  }
  const ingest = (sample) => {
    const changed = modify(sample)
    if (changed) collector.ingest(changed)
  }
  for (const phase of ['setup', 'warmup', 'paced', 'recovery']) {
    for (const seconds of phaseTimes[phase]) {
      for (const replica of expectedReplicas) {
        if (skipReplica === replica.replicaId) continue
        const nextInstance = includeReplacement && replica.replicaId === 'gateway-1' && seconds >= 65
        if (nextInstance && skipNewInstanceSamples) continue
        ingest({
          runId: RUN, deploymentSha: SHA, at: at(seconds), phase, source: 'process',
          role: replica.role, replicaId: replica.replicaId,
          instanceId: nextInstance ? 'gateway-1-instance-1' : replica.instanceId, revision: SHA,
          rssBytes: 500,
          ...(replica.memoryBytes !== undefined ? { memoryLimitBytes: replica.memoryBytes } : {}),
          eventLoopP99Ms: phase === 'paced' ? 10 : phase === 'recovery' ? 40 : 20,
          cpuUtilization: 0.25, restartCount: 0, oomKilled: false,
          runtime: 'container', containerId: replica.replicaId + '-container',
          ...(replica.role === 'room-worker'
            ? { keeper: { active: 1, pending: 0, queue: { timedOut: 0 } }, queueOldestMs: 0 } : {}),
        })
      }
      ingest({
        runId: RUN, deploymentSha: SHA, at: at(seconds), phase, source: 'postgres',
        role: 'postgres', replicaId: 'postgres-primary',
        connections: 10, serverConnections: 12, maxConnections: 160, lockWaits: 0, ioWaits: 0,
        pendingCommands: 0, pendingRooms: 0, pendingImports: 0, oldestRegularCommandMs: 0, oldestImportMs: 0,
        queryLatencyMs: phase === 'paced' ? 100 + (seconds - 40) * 2
          : phase === 'recovery' ? 1000 + (seconds - 100) * 10 : 50 + seconds,
        hostCpuPercent: 20, hostIoWaitPercent: 1, hostStorageLatencyMs: 2,
        waitBreakdown: [{ application: 'staging-gateway-1', kind: 'Lock', event: 'advisory', count: 0 }],
      })
      ingest({
        runId: RUN, deploymentSha: SHA, at: at(seconds), phase, source: 'object-storage',
        role: 'object-storage', replicaId: 'object-storage',
        kind: 'probe', probeId: 'probe-' + phase + '-' + seconds,
        putMs: 4, headMs: 2, getMs: 3, deleteMs: 1, bytes: 32, readbackVerified: true, cleaned: true,
      })
      if (includeObjectOperations) {
        ingest({
          runId: RUN, deploymentSha: SHA, at: at(seconds), phase, source: 'object-storage',
          role: 'object-storage', replicaId: 'object-storage',
          kind: 'operation', operation: 'put', operationId: 'put-' + phase + '-' + seconds,
          latencyMs: 5, bytes: 32, verified: true,
        })
        ingest({
          runId: RUN, deploymentSha: SHA, at: at(seconds), phase, source: 'object-storage',
          role: 'object-storage', replicaId: 'object-storage',
          kind: 'operation', operation: 'get', operationId: 'get-' + phase + '-' + seconds,
          latencyMs: 4, bytes: 32, verified: true,
        })
      }
      ingest({
        runId: RUN, deploymentSha: SHA, at: at(seconds), phase, source: 'generator',
        role: 'generator', replicaId: 'generator',
        rssBytes: 300, eventLoopP99Ms: phase === 'paced' ? 10 : phase === 'recovery' ? 40 : 20,
        cpuUtilization: 0.5,
      })
    }
  }
  if (includeGeneratorRates) {
    collector.recordGeneratorRates({ phase: 'paced', offeredPerSecond: 100, achievedPerSecond: 95 })
  }
  return { collector, summary: collector.summarize() }
}

test('expectedReplicasFromManifest reads all declared roles and resource limits', () => {
  const replicas = expectedReplicasFromManifest({
    gateways: [{ replicaId: 'g1', instanceId: 'gi1', role: 'gateway', revision: SHA, resources: { memoryBytes: 400, cpuMillis: 2000 } }],
    roomWorkers: [{ replicaId: 'w1', instanceId: 'wi1', role: 'room-worker', revision: SHA, resources: { memoryBytes: 800, cpuMillis: 4000 } }],
    preparationWorkers: [{ replicaId: 'p1', instanceId: 'pi1', role: 'preparation-worker', revision: SHA, resources: { memoryBytes: 800, cpuMillis: 4000 } }],
  })
  assert.deepEqual(replicas.map((row) => [row.replicaId, row.role, row.memoryBytes]), [
    ['g1', 'gateway', 400], ['w1', 'room-worker', 800], ['p1', 'preparation-worker', 800],
  ])
})

test('collector rejects wrong run, revision, role, replica, instance, phase and stale times at the boundary', () => {
  const collector = createCollector()
  collector.ingest(processSample())
  expectTelemetryError(() => collector.ingest(processSample({ runId: 'other-run' })), 'RUN_MISMATCH')
  expectTelemetryError(() => collector.ingest(processSample({ deploymentSha: '0'.repeat(40) })), 'DEPLOYMENT_SHA_MISMATCH')
  expectTelemetryError(() => collector.ingest(processSample({ revision: '1'.repeat(40) })), 'REVISION_MISMATCH')
  expectTelemetryError(() => collector.ingest(processSample({ role: 'room-worker' })), 'ROLE_MISMATCH')
  expectTelemetryError(() => collector.ingest(processSample({ replicaId: 'gateway-9' })), 'UNKNOWN_REPLICA')
  expectTelemetryError(() => collector.ingest(processSample({ instanceId: 'gateway-1-instance-9' })), 'UNKNOWN_INSTANCE')
  expectTelemetryError(() => collector.ingest(processSample({ phase: 'burst' })), 'INVALID_VALUE')
  expectTelemetryError(() => collector.ingest(processSample({ at: at(5) })), 'SAMPLE_BEFORE_PHASE')
  expectTelemetryError(() => collector.ingest(processSample({ at: at(45) })), 'SAMPLE_AFTER_PHASE')
  expectTelemetryError(() => collector.ingest(processSample({ at: at(-1) })), 'SAMPLE_BEFORE_RUN')
  expectTelemetryError(() => collector.ingest(processSample({ at: '2026-12-18 00:00:15' })), 'INVALID_TIME')
  expectTelemetryError(() => collector.ingest(processSample({ sinceStartMs: 1 })), 'SINCE_START_MISMATCH')
  expectTelemetryError(() => collector.ingest(processSample({ schemaVersion: 2 })), 'UNSUPPORTED_VERSION')

  const early = new TelemetryCollector({
    runId: RUN, deploymentSha: SHA, startedAt: at(0), expectedReplicas: defaultReplicas,
  })
  early.beginPhase('setup', at(0))
  early.beginPhase('warmup', at(10))
  expectTelemetryError(() => early.ingest(processSample({ phase: 'recovery', at: at(110) })), 'UNKNOWN_PHASE_WINDOW')
})

test('duplicate samples are idempotent while conflicting duplicates are rejected', () => {
  const collector = createCollector()
  const sample = processSample({
    replicaId: 'room-worker-1', instanceId: 'room-worker-1-instance-0', role: 'room-worker',
    memoryLimitBytes: 2000, keeper: { active: 1, pending: 0, queue: {} },
  })
  assert.equal(collector.ingest(sample).duplicate, false)
  assert.equal(collector.ingest(sample).duplicate, true)
  expectTelemetryError(() => collector.ingest({ ...sample, rssBytes: 600 }), 'DUPLICATE_SAMPLE_CONFLICT')
  const summary = collector.summarize()
  assert.equal(summary.sampleCounts.total, 1)
  assert.equal(summary.sampleCounts.duplicatesIgnored, 1)
})

test('same-millisecond process samples with distinct sampleSeq are preserved without conflict', () => {
  const base = processSample({
    role: 'preparation-worker', replicaId: 'preparation-worker-0',
    instanceId: 'prep-0-instance-0', phase: 'setup', at: at(5),
    rssBytes: 650014720, eventLoopP99Ms: 22.429695,
  })
  const c = new TelemetryCollector({
    runId: RUN, deploymentSha: SHA, startedAt: at(0),
    expectedReplicas: [
      ...defaultReplicas,
      { replicaId: 'preparation-worker-0', role: 'preparation-worker', revision: SHA, instanceId: 'prep-0-instance-0', memoryBytes: 1000 },
    ],
  })
  c.beginPhase('setup', at(0))
  assert.equal(c.ingest({ ...base, sampleSeq: 1, rssBytes: 650014720 }).duplicate, false)
  assert.equal(c.ingest({ ...base, sampleSeq: 2, rssBytes: 650014720 }).duplicate, false)
  assert.equal(c.ingest({ ...base, sampleSeq: 3, rssBytes: 650145792 }).duplicate, false)
  assert.equal(c.ingest({ ...base, sampleSeq: 3, rssBytes: 650145792 }).duplicate, true)
  expectTelemetryError(() => c.ingest({ ...base, sampleSeq: 3, rssBytes: 650200000 }), 'DUPLICATE_SAMPLE_CONFLICT')
  expectTelemetryError(() => c.ingest({ ...base, sampleSeq: -1 }), 'INVALID_VALUE')
  const summary = c.summarize()
  assert.equal(summary.sampleCounts.total, 3)
  assert.equal(summary.sampleCounts.duplicatesIgnored, 1)
  const prep = summary.processes.perReplica.find((row) => row.replicaId === 'preparation-worker-0')
  assert.equal(prep.phases.setup.maxRssBytes, 650145792)

  // Out-of-order same-millisecond samples sort by (atMs, sampleSeq) for sustained growth.
  const ordered = createCollector()
  for (const [sampleSeq, pending, oldest] of [[2, 1, 10], [1, 0, 5], [3, 2, 20]]) {
    ordered.ingest(processSample({
      role: 'room-worker', replicaId: 'room-worker-1', instanceId: 'room-worker-1-instance-0',
      phase: 'paced', at: at(40), sampleSeq, memoryLimitBytes: 2000,
      keeper: { active: 0, pending, queue: {} }, queueOldestMs: oldest,
    }))
  }
  ordered.ingest(processSample({
    role: 'room-worker', replicaId: 'room-worker-1', instanceId: 'room-worker-1-instance-0',
    phase: 'paced', at: at(55), sampleSeq: 4, memoryLimitBytes: 2000,
    keeper: { active: 0, pending: 3, queue: {} }, queueOldestMs: 30,
  }))
  const workerAgg = ordered.summarize().processes.perReplica.find((row) => row.replicaId === 'room-worker-1')
  assert.equal(workerAgg.postWarmup.queueGrowth, true)
  assert.equal(workerAgg.postWarmup.oldestGrowth, true)
})

test('out-of-order samples aggregate by timestamp and detect persistent queue growth', () => {
  const collector = createCollector()
  const times = [40, 45, 50, 55]
  const pending = [0, 1, 2, 3]
  for (const index of [3, 1, 0, 2]) {
    collector.ingest(processSample({
      role: 'room-worker', replicaId: 'room-worker-1', instanceId: 'room-worker-1-instance-0',
      phase: 'paced', at: at(times[index]), memoryLimitBytes: 2000,
      keeper: { active: 0, pending: pending[index], queue: {} }, queueOldestMs: pending[index] * 10,
    }))
  }
  const summary = collector.summarize()
  const replica = summary.processes.perReplica.find((row) => row.replicaId === 'room-worker-1')
  assert.equal(replica.postWarmup.queueGrowth, true)
  assert.equal(replica.postWarmup.oldestGrowth, true)
  assert.equal(replica.postWarmup.maxQueueDepth, 3)
  assert.deepEqual(replica.missingFields, [])
})

test('a complete telemetry scenario passes saturation, replacement, PG host, object storage and generator checks', () => {
  const { summary } = buildCompleteScenario()
  const checks = telemetryScorecard(summary)
  assert.equal(checks.status, 'passed')
  assert.equal(checks.saturation.status, 'passed')
  assert.equal(checks.replacements.status, 'passed')
  assert.equal(checks.postgresHost.status, 'passed')
  assert.equal(checks.objectStorage.status, 'passed')
  assert.equal(checks.generator.status, 'passed')
  assert.equal(checks.missing.length, 0)
  const gateway = summary.processes.perReplica.find((row) => row.replicaId === 'gateway-1')
  assert.deepEqual(gateway.runtimes, ['container'])
  assert.ok(gateway.containerIds.includes('gateway-1-container'))
  assert.equal(summary.postgres.maxima.maxConnections, 160)
  assert.equal(summary.postgres.hostMetrics, true)
  assert.equal(summary.objectStorage.probeCount, 28)
  assert.equal(summary.objectStorage.operations.get.verified, 28)
  assert.equal(summary.generator.rates.paced.offeredPerSecond, 100)
  assert.equal(summary.generator.rates.paced.achievedPerSecond, 95)
})

test('missing expected replicas and incomplete metrics remain unmeasured', () => {
  const replicas = [
    ...defaultReplicas,
    { replicaId: 'preparation-worker-1', instanceId: 'prep-1-instance-0', role: 'preparation-worker', revision: SHA, memoryBytes: 1000 },
  ]
  const { summary } = buildCompleteScenario({ expectedReplicas: replicas, skipReplica: 'preparation-worker-1' })
  const checks = telemetryScorecard(summary)
  assert.equal(checks.saturation.status, 'unmeasured')
  assert.ok(checks.saturation.reasons.some((reason) => reason.includes('preparation-worker-1:no_samples')))
  assert.ok(summary.missing.some((row) => row.code === 'REPLICA_SAMPLES_MISSING' &&
    row.replicaId === 'preparation-worker-1'))

  const { summary: missingMetrics } = buildCompleteScenario({
    modify: (sample) => {
      if (sample.source !== 'process' || sample.phase !== 'warmup' || sample.at !== at(15)) return sample
      const { cpuUtilization, ...rest } = sample
      return rest
    },
  })
  const missingChecks = telemetryScorecard(missingMetrics)
  assert.equal(missingChecks.saturation.status, 'unmeasured')
  assert.ok(missingMetrics.missing.some((row) => row.code === 'PROCESS_METRICS_MISSING' &&
    row.fields.includes('cpuUtilization')))
})

test('one sample per phase cannot masquerade as full-period coverage', () => {
  const collector = createCollector({ expectedReplicas: [defaultReplicas[0]] })
  for (const [phase, seconds] of [['warmup', 15], ['paced', 50], ['recovery', 110]]) {
    collector.ingest(processSample({ phase, at: at(seconds) }))
  }
  const summary = collector.summarize()
  const replica = summary.processes.perReplica[0]
  assert.equal(replica.phaseCoverage.warmup.complete, false)
  assert.equal(replica.phaseCoverage.warmup.reason, 'insufficient_samples')
  assert.equal(replica.phaseCoverage.paced.complete, false)
  assert.equal(telemetryScorecard(summary).saturation.status, 'unmeasured')
})

test('memory RSS at or above 80 percent, OOM, restarts and queue growth are missed', () => {
  const overLimit = buildCompleteScenario({
    modify: (sample) => sample.source === 'process' && sample.replicaId === 'gateway-1' &&
      sample.at === at(55) && sample.phase === 'paced' ? { ...sample, rssBytes: 800 } : sample,
  })
  const overChecks = telemetryScorecard(overLimit.summary)
  assert.equal(overChecks.saturation.status, 'missed')
  assert.ok(overChecks.saturation.misses.some((reason) => reason.includes('memory_limit_exceeded')))

  const oom = buildCompleteScenario({
    modify: (sample) => sample.source === 'process' && sample.replicaId === 'gateway-1' &&
      sample.at === at(20) ? { ...sample, oomKilled: true } : sample,
  })
  const oomChecks = telemetryScorecard(oom.summary)
  assert.equal(oomChecks.saturation.status, 'missed')
  assert.ok(oomChecks.saturation.misses.some((reason) => reason.endsWith(':oom_killed')))

  const restart = buildCompleteScenario({
    modify: (sample) => sample.source === 'process' && sample.replicaId === 'gateway-1' &&
      sample.at === at(25) ? { ...sample, restartCount: 1 } : sample,
  })
  assert.equal(telemetryScorecard(restart.summary).saturation.status, 'missed')

  const exit = buildCompleteScenario({
    modify: (sample) => sample.source === 'process' && sample.replicaId === 'gateway-1' &&
      sample.at === at(30) ? { ...sample, exit: { planned: false, code: 137 } } : sample,
  })
  const exitChecks = telemetryScorecard(exit.summary)
  assert.equal(exitChecks.saturation.status, 'missed')
  assert.ok(exitChecks.saturation.misses.some((reason) => reason.endsWith(':unplanned_exit')))

  const growing = buildCompleteScenario({
    modify: (sample) => sample.source === 'process' && sample.replicaId === 'room-worker-1'
      ? {
        ...sample,
        keeper: { active: 0, pending: Math.floor((Date.parse(sample.at) - START_MS) / 5000), queue: {} },
        queueOldestMs: Math.floor((Date.parse(sample.at) - START_MS) / 5000) * 10,
      } : sample,
  })
  const growthChecks = telemetryScorecard(growing.summary)
  assert.equal(growthChecks.saturation.status, 'missed')
  assert.ok(growthChecks.saturation.misses.some((reason) => reason.includes('queue_growth')))

  const fluctuating = buildCompleteScenario({
    modify: (sample) => sample.source === 'process' && sample.replicaId === 'room-worker-1'
      ? {
        ...sample,
        keeper: { active: 0, pending: Math.floor((Date.parse(sample.at) - START_MS) / 5000) % 2, queue: {} },
        queueOldestMs: 0,
      } : sample,
  })
  assert.equal(telemetryScorecard(fluctuating.summary).saturation.status, 'passed')
})

test('unattributed exits and missing memory limits are unmeasured', () => {
  const unattributed = buildCompleteScenario({
    modify: (sample) => sample.source === 'process' && sample.replicaId === 'gateway-1' &&
      sample.at === at(30) ? { ...sample, exit: { planned: true } } : sample,
  })
  const unattributedChecks = telemetryScorecard(unattributed.summary)
  assert.equal(unattributedChecks.saturation.status, 'unmeasured')
  assert.ok(unattributedChecks.saturation.reasons.some((reason) => reason.endsWith(':unattributed_exit')))

  const noLimitReplica = [{
    replicaId: 'gateway-1', instanceId: 'gateway-1-instance-0', role: 'gateway', revision: SHA,
  }]
  const noLimit = buildCompleteScenario({ expectedReplicas: noLimitReplica })
  const noLimitChecks = telemetryScorecard(noLimit.summary)
  assert.equal(noLimitChecks.saturation.status, 'unmeasured')
  assert.ok(noLimitChecks.saturation.reasons.some((reason) => reason.includes('memory_limit_missing')))
})

test('replacement evidence links before and after samples and rejects stale or wrong instances', () => {
  const { summary } = buildCompleteScenario()
  assert.equal(summary.replacements.length, 1)
  const replacement = summary.replacements[0]
  assert.equal(replacement.actionId, 'gateway-replace-1')
  assert.equal(replacement.previousInstanceId, 'gateway-1-instance-0')
  assert.equal(replacement.nextInstanceId, 'gateway-1-instance-1')
  assert.ok(replacement.before.sampleCount > 0)
  assert.ok(replacement.after.sampleCount > 0)
  assert.ok(Date.parse(replacement.before.lastAt) <= Date.parse(replacement.exitedAt))
  assert.ok(Date.parse(replacement.after.firstAt) >= Date.parse(replacement.readyAt))

  const missingAfter = buildCompleteScenario({ skipNewInstanceSamples: true })
  const missingChecks = telemetryScorecard(missingAfter.summary)
  assert.equal(missingChecks.replacements.status, 'unmeasured')
  assert.ok(missingAfter.summary.replacements[0].missing.includes('after_samples'))

  const failedAttributed = buildCompleteScenario({
    replacementOutcome: 'failed', replacementFailureCode: 'replace_timeout',
  })
  const failedChecks = telemetryScorecard(failedAttributed.summary)
  assert.equal(failedChecks.replacements.status, 'missed')
  assert.ok(failedChecks.replacements.misses.some((reason) => reason.includes('replacement_failed')))

  const failedUnattributed = buildCompleteScenario({ replacementOutcome: 'failed' })
  const unattributedChecks = telemetryScorecard(failedUnattributed.summary)
  assert.equal(unattributedChecks.replacements.status, 'missed')
  assert.ok(unattributedChecks.replacements.reasons.some((reason) => reason.includes('failure_unattributed')))

  const collector = createCollector()
  collector.recordReplacement({
    actionId: 'replace-1', runId: RUN, deploymentSha: SHA, operation: 'drain-replace',
    role: 'gateway', replicaId: 'gateway-1', previousInstanceId: 'gateway-1-instance-0',
    nextInstanceId: 'gateway-1-instance-1', previousRevision: SHA, nextRevision: SHA,
    requestedAt: at(58), exitedAt: at(60), readyAt: at(65), outcome: 'succeeded',
  })
  assert.equal(collector.recordReplacement({
    actionId: 'replace-1', runId: RUN, deploymentSha: SHA, operation: 'drain-replace',
    role: 'gateway', replicaId: 'gateway-1', previousInstanceId: 'gateway-1-instance-0',
    nextInstanceId: 'gateway-1-instance-1', previousRevision: SHA, nextRevision: SHA,
    requestedAt: at(58), exitedAt: at(60), readyAt: at(65), outcome: 'succeeded',
  }).duplicate, true)
  expectTelemetryError(() => collector.recordReplacement({
    actionId: 'replace-2', runId: RUN, deploymentSha: SHA, role: 'gateway', replicaId: 'gateway-1',
    previousInstanceId: 'gateway-1-instance-0', nextInstanceId: 'gateway-1-instance-2',
    requestedAt: at(70), outcome: 'succeeded',
  }), 'STALE_INSTANCE')
  expectTelemetryError(() => collector.recordReplacement({
    actionId: 'replace-3', runId: RUN, deploymentSha: SHA, role: 'gateway', replicaId: 'gateway-1',
    previousInstanceId: 'gateway-1-instance-1', nextInstanceId: 'gateway-1-instance-2',
    previousRevision: SHA, nextRevision: '2'.repeat(40), requestedAt: at(70), outcome: 'succeeded',
  }), 'REVISION_MISMATCH')
})

function replacementCoverageCollector() {
  const collector = new TelemetryCollector({
    runId: RUN, deploymentSha: SHA, startedAt: at(0), maxSampleGapMs: 5000,
    expectedReplicas: [{
      replicaId: 'gateway-1', role: 'gateway', revision: SHA,
      instanceId: 'gateway-1-instance-0', memoryBytes: 1000, cpuMillis: 2000,
    }],
  })
  collector.beginPhase('paced', at(10))
  collector.endPhase(at(30))
  return collector
}

function gatewayProcessSample(seconds, instanceId) {
  return processSample({
    at: at(seconds), phase: 'paced', replicaId: 'gateway-1', role: 'gateway',
    instanceId, revision: SHA,
  })
}

function gatewayReplacement(overrides = {}) {
  return {
    actionId: 'gateway-replace-1', runId: RUN, deploymentSha: SHA, operation: 'drain-replace',
    role: 'gateway', replicaId: 'gateway-1', previousInstanceId: 'gateway-1-instance-0',
    nextInstanceId: 'gateway-1-instance-1', previousRevision: SHA, nextRevision: SHA,
    requestedAt: at(13), exitedAt: at(15), readyAt: at(30), outcome: 'succeeded',
    ...overrides,
  }
}

test('finding #8 rejects or excludes post-exit samples from coverage', () => {
  const rejecting = replacementCoverageCollector()
  rejecting.recordReplacement(gatewayReplacement())
  rejecting.ingest(gatewayProcessSample(10, 'gateway-1-instance-0'))
  rejecting.ingest(gatewayProcessSample(15, 'gateway-1-instance-0'))
  const latePreExit = rejecting.ingest(gatewayProcessSample(14, 'gateway-1-instance-0'))
  assert.equal(latePreExit.duplicate, false)
  expectTelemetryError(
    () => rejecting.ingest(gatewayProcessSample(20, 'gateway-1-instance-0')),
    'SAMPLE_AFTER_INSTANCE_EXIT',
  )
  const rejectedSummary = rejecting.summarize()
  assert.equal(rejectedSummary.processes.perReplica[0].phaseCoverage.paced.complete, false)
  assert.equal(rejectedSummary.processes.perReplica[0].phaseCoverage.paced.maxGapMs, 15000)

  const excluding = replacementCoverageCollector()
  excluding.ingest(gatewayProcessSample(10, 'gateway-1-instance-0'))
  excluding.ingest(gatewayProcessSample(15, 'gateway-1-instance-0'))
  excluding.ingest(gatewayProcessSample(20, 'gateway-1-instance-0'))
  excluding.ingest(gatewayProcessSample(25, 'gateway-1-instance-0'))
  excluding.recordReplacement(gatewayReplacement({ readyAt: at(20) }))
  excluding.ingest(gatewayProcessSample(30, 'gateway-1-instance-1'))
  const summary = excluding.summarize()
  const replica = summary.processes.perReplica[0]
  assert.equal(replica.sampleCount, 3)
  assert.equal(replica.phaseCoverage.paced.complete, false)
  assert.equal(replica.phaseCoverage.paced.maxGapMs, 15000)
  assert.equal(summary.replacements[0].before.sampleCount, 2)
  assert.equal(summary.replacements[0].after.sampleCount, 1)
  assert.ok(summary.replacements[0].missing.includes('after_coverage'))
  const checks = telemetryScorecard(summary)
  assert.equal(checks.status, 'unmeasured')
  assert.equal(checks.saturation.status, 'unmeasured')
  assert.ok(checks.saturation.reasons.includes('gateway:gateway-1:paced:gap_exceeded'))
  assert.equal(checks.replacements.status, 'unmeasured')
  assert.ok(checks.replacements.reasons.some((reason) => reason.includes('after_coverage')))
})

test('finding #8 accepts late pre-exit samples and genuine replacement coverage', () => {
  const collector = replacementCoverageCollector()
  collector.ingest(gatewayProcessSample(10, 'gateway-1-instance-0'))
  collector.ingest(gatewayProcessSample(15, 'gateway-1-instance-0'))
  collector.recordReplacement(gatewayReplacement({ readyAt: at(20) }))
  collector.ingest(gatewayProcessSample(14, 'gateway-1-instance-0'))
  collector.ingest(gatewayProcessSample(20, 'gateway-1-instance-1'))
  collector.ingest(gatewayProcessSample(25, 'gateway-1-instance-1'))
  collector.ingest(gatewayProcessSample(30, 'gateway-1-instance-1'))
  const summary = collector.summarize()
  const replica = summary.processes.perReplica[0]
  assert.equal(replica.phaseCoverage.paced.complete, true)
  assert.equal(replica.phaseCoverage.paced.maxGapMs, 5000)
  assert.equal(summary.replacements[0].before.sampleCount, 3)
  assert.equal(summary.replacements[0].after.sampleCount, 3)
  assert.deepEqual(summary.replacements[0].missing, [])
  assert.equal(telemetryScorecard(summary).replacements.status, 'passed')

  const complete = buildCompleteScenario()
  const completeChecks = telemetryScorecard(complete.summary)
  assert.equal(completeChecks.status, 'passed')
  assert.equal(completeChecks.saturation.status, 'passed')
  assert.equal(completeChecks.replacements.status, 'passed')
})

test('PostgreSQL host metrics, locks and phase-scoped query percentiles are preserved', () => {
  const { summary } = buildCompleteScenario()
  assert.equal(summary.postgres.hostMetrics, true)
  assert.deepEqual(summary.postgres.hostMissingFields, [])
  assert.equal(summary.postgres.phases.paced.queryLatencyMs.count, 13)
  assert.equal(summary.postgres.phases.recovery.queryLatencyMs.count, 7)
  assert.equal(summary.postgres.phases.paced.queryLatencyMs.p95, 220)
  assert.equal(summary.postgres.phases.recovery.queryLatencyMs.p95, 1300)
  assert.notEqual(summary.postgres.phases.paced.queryLatencyMs.p95,
    summary.postgres.phases.recovery.queryLatencyMs.p95)
  assert.equal(summary.generator.phases.paced.eventLoopP99Ms.p95, 10)
  assert.equal(summary.generator.phases.recovery.eventLoopP99Ms.p95, 40)

  const missingHost = buildCompleteScenario({
    modify: (sample) => {
      if (sample.source !== 'postgres') return sample
      const { hostCpuPercent, ...rest } = sample
      return rest
    },
  })
  const missingHostChecks = telemetryScorecard(missingHost.summary)
  assert.equal(missingHostChecks.postgresHost.status, 'unmeasured')
  assert.ok(missingHostChecks.postgresHost.reasons.some((reason) => reason.includes('hostCpuPercent')))
  assert.equal(missingHostChecks.status, 'unmeasured')

  const growing = buildCompleteScenario({
    modify: (sample) => sample.source === 'postgres'
      ? { ...sample, pendingCommands: Math.floor((Date.parse(sample.at) - START_MS) / 5000) } : sample,
  })
  const growthChecks = telemetryScorecard(growing.summary)
  assert.equal(growthChecks.saturation.status, 'missed')
  assert.ok(growthChecks.saturation.misses.some((reason) => reason.includes('postgres:queue_growth')))
})

test('object storage probe performs real put, head, verified get and cleanup', async () => {
  function fakeClient({ mutateRead, failDelete = false } = {}) {
    const store = new Map()
    const keys = []
    let deletes = 0
    return {
      store, keys, deletes: () => deletes,
      async send(command) {
        const name = command.constructor.name
        const { Bucket, Key } = command.input
        assert.equal(Bucket, 'fixture-stage126-abcdef0123')
        if (name === 'PutObjectCommand') {
          keys.push(Key)
          store.set(Key, Buffer.from(command.input.Body))
          return { $metadata: { httpStatusCode: 200 } }
        }
        if (name === 'HeadObjectCommand') {
          const body = store.get(Key)
          if (!body) throw Object.assign(new Error('missing'), { code: 'NoSuchKey' })
          return { ContentLength: body.length }
        }
        if (name === 'GetObjectCommand') {
          const body = store.get(Key)
          if (!body) throw Object.assign(new Error('missing'), { code: 'NoSuchKey' })
          return { Body: mutateRead ? mutateRead(body) : body }
        }
        if (name === 'DeleteObjectCommand') {
          deletes++
          if (failDelete) throw Object.assign(new Error('denied'), { code: 'AccessDenied' })
          store.delete(Key)
          return { $metadata: { httpStatusCode: 204 } }
        }
        throw new Error('unexpected command ' + name)
      },
    }
  }
  let ticks = 0
  const now = () => ++ticks
  const client = fakeClient()
  const result = await probeObjectStorage({
    client, bucket: 'fixture-stage126-abcdef0123', runId: RUN, probeId: 'probe-1',
    payload: Buffer.from('owned-probe-bytes'), now,
  })
  assert.equal(result.kind, 'probe')
  assert.equal(result.readbackVerified, true)
  assert.equal(result.cleaned, true)
  assert.equal(result.bytes, 17)
  assert.equal(result.putMs, 1)
  assert.equal(result.headMs, 1)
  assert.equal(result.getMs, 1)
  assert.equal(result.deleteMs, 1)
  assert.equal(client.deletes(), 1)
  assert.equal(client.store.size, 0)
  assert.ok(client.keys[0].startsWith('staging-probe/' + RUN + '/'))
  const probeCollector = createCollector()
  probeCollector.ingest({
    runId: RUN, deploymentSha: SHA, at: at(15), phase: 'warmup', source: 'object-storage',
    role: 'object-storage', replicaId: 'object-storage', ...result,
  })
  assert.equal(probeCollector.summarize().objectStorage.probeCount, 1)

  const mismatchClient = fakeClient({ mutateRead: (body) => Buffer.concat([body.subarray(0, 1), Buffer.from('x'), body.subarray(2)]) })
  const mismatch = await probeObjectStorage({
    client: mismatchClient, bucket: 'fixture-stage126-abcdef0123', runId: RUN, probeId: 'probe-2',
    payload: Buffer.from('owned-probe-bytes'),
  })
  assert.equal(mismatch.readbackVerified, false)
  assert.equal(mismatch.cleaned, true)
  assert.equal(mismatchClient.deletes(), 1)
  assert.equal(mismatchClient.store.size, 0)

  const failedCleanup = await probeObjectStorage({
    client: fakeClient({ failDelete: true }), bucket: 'fixture-stage126-abcdef0123', runId: RUN,
    probeId: 'probe-3', payload: Buffer.from('owned-probe-bytes'),
  })
  assert.equal(failedCleanup.cleaned, false)
  assert.equal(failedCleanup.failed, true)
  assert.equal(failedCleanup.errorCode, 'AccessDenied')
})

test('object storage scorecard misses unverified probes or reads and leaves missing operations unmeasured', () => {
  const unverifiedProbe = buildCompleteScenario({
    modify: (sample) => sample.source === 'object-storage' && sample.kind === 'probe' &&
      sample.at === at(50) ? { ...sample, readbackVerified: false } : sample,
  })
  const unverifiedChecks = telemetryScorecard(unverifiedProbe.summary)
  assert.equal(unverifiedChecks.objectStorage.status, 'missed')
  assert.ok(unverifiedChecks.objectStorage.misses.includes('object-storage:probe_readback_unverified'))

  const uncleanedProbe = buildCompleteScenario({
    modify: (sample) => sample.source === 'object-storage' && sample.kind === 'probe' &&
      sample.at === at(55) ? { ...sample, cleaned: false } : sample,
  })
  assert.equal(telemetryScorecard(uncleanedProbe.summary).objectStorage.status, 'missed')

  const unverifiedRead = buildCompleteScenario({
    modify: (sample) => sample.source === 'object-storage' && sample.kind === 'operation' &&
      sample.operation === 'get' ? { ...sample, verified: false } : sample,
  })
  const readChecks = telemetryScorecard(unverifiedRead.summary)
  assert.equal(readChecks.objectStorage.status, 'missed')
  assert.ok(readChecks.objectStorage.misses.includes('object-storage:actual_get_unverified'))

  const noOperations = buildCompleteScenario({ includeObjectOperations: false })
  const missingChecks = telemetryScorecard(noOperations.summary)
  assert.equal(missingChecks.objectStorage.status, 'unmeasured')
  assert.ok(missingChecks.objectStorage.reasons.includes('object-storage:actual_put_missing'))
  assert.ok(missingChecks.objectStorage.reasons.includes('object-storage:actual_get_missing'))
})

test('authorized staging telemetry source validates HTTPS authentication and envelope boundaries', async () => {
  const token = 'telemetry-sentinel-token-126'
  const calls = []
  const envelope = { schemaVersion: 1, runId: RUN, deploymentSha: SHA, samples: [], replacements: [] }
  const source = createAuthorizedTelemetrySource({
    endpoint: 'https://telemetry.staging.example.test', token,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return { ok: true, status: 200, text: async () => JSON.stringify(envelope) }
    },
  })
  const loaded = await source.load({ runId: RUN, deploymentSha: SHA })
  assert.equal(loaded.runId, RUN)
  assert.equal(calls[0].url, 'https://telemetry.staging.example.test/v1/telemetry')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + token)

  expectTelemetryError(() => createAuthorizedTelemetrySource({
    endpoint: 'http://telemetry.staging.example.test', token,
  }), 'INSECURE_ENDPOINT')
  expectTelemetryError(() => createAuthorizedTelemetrySource({
    endpoint: 'https://telemetry.staging.example.test', token: '',
  }), 'TELEMETRY_TOKEN_REQUIRED')
  expectTelemetryError(() => parseTelemetryEnvelope({ ...envelope, runId: 'other' }, {
    runId: RUN, deploymentSha: SHA,
  }), 'RUN_MISMATCH')
  expectTelemetryError(() => parseTelemetryEnvelope({ ...envelope, deploymentSha: '1'.repeat(40) }, {
    runId: RUN, deploymentSha: SHA,
  }), 'DEPLOYMENT_SHA_MISMATCH')
  expectTelemetryError(() => parseTelemetryEnvelope({ ...envelope, schemaVersion: 2 }, {
    runId: RUN, deploymentSha: SHA,
  }), 'UNSUPPORTED_VERSION')

  const invalidJson = createAuthorizedTelemetrySource({
    endpoint: 'https://telemetry.staging.example.test', token,
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'not-json:' + token }),
  })
  await assert.rejects(
    () => invalidJson.load({ runId: RUN, deploymentSha: SHA }),
    (error) => error instanceof TelemetryError && error.code === 'TELEMETRY_PAYLOAD_INVALID' &&
      !error.message.includes(token),
  )
  const httpError = createAuthorizedTelemetrySource({
    endpoint: 'https://telemetry.staging.example.test', token,
    fetchImpl: async () => ({ ok: false, status: 503, text: async () => token }),
  })
  await assert.rejects(
    () => httpError.load({ runId: RUN, deploymentSha: SHA }),
    (error) => error instanceof TelemetryError && error.code === 'TELEMETRY_HTTP_ERROR' &&
      !error.message.includes(token),
  )

  const collector = createCollector()
  expectTelemetryError(() => collector.ingestEnvelope({ ...envelope, samples: [processSample({ runId: 'other' })] }),
    'RUN_MISMATCH')
  assert.equal(collector.samples.length, 0)
  expectTelemetryError(() => collector.ingestEnvelope({
    ...envelope,
    replacements: [{
      actionId: 'envelope-replace-1', runId: RUN, deploymentSha: SHA, role: 'gateway', replicaId: 'gateway-1',
      previousInstanceId: 'gateway-1-instance-0', nextInstanceId: 'gateway-1-instance-1',
      requestedAt: at(58), exitedAt: at(60), readyAt: at(65), outcome: 'succeeded',
    }],
    samples: [processSample({ at: 'not-a-time' })],
  }), 'INVALID_TIME')
  assert.equal(collector.replacements.length, 0)
  assert.deepEqual([...collector.replicas.get('gateway-1').instances], ['gateway-1-instance-0'])
})

test('samples before warmup are required for every source when the setup phase exists', () => {
  const { summary } = buildCompleteScenario({
    modify: (sample) => sample.phase === 'setup' ? null : sample,
  })
  const checks = telemetryScorecard(summary)
  assert.equal(checks.saturation.status, 'unmeasured')
  assert.ok(checks.saturation.reasons.some((reason) => reason.endsWith(':setup_samples_missing')))
  assert.ok(checks.saturation.reasons.includes('postgres:setup_samples_missing'))
  assert.ok(checks.objectStorage.reasons.includes('object-storage:setup_probe_missing'))
  assert.ok(checks.generator.reasons.includes('generator:setup_samples_missing'))
})

test('generator rates and missing generator metrics stay explicit', () => {
  const noRates = buildCompleteScenario({ includeGeneratorRates: false })
  const noRateChecks = telemetryScorecard(noRates.summary)
  assert.equal(noRateChecks.generator.status, 'unmeasured')
  assert.ok(noRateChecks.generator.reasons.includes('generator:paced_rates_missing'))
  assert.equal(noRates.summary.generator.rates.paced, undefined)

  const noCpu = buildCompleteScenario({
    modify: (sample) => {
      if (sample.source !== 'generator') return sample
      const { cpuUtilization, ...rest } = sample
      return rest
    },
  })
  const noCpuChecks = telemetryScorecard(noCpu.summary)
  assert.equal(noCpuChecks.generator.status, 'unmeasured')
  assert.ok(noCpu.summary.missing.some((row) => row.code === 'GENERATOR_METRICS_MISSING' &&
    row.fields.includes('cpuUtilization')))
})

test('real owned child process sampler fixture is collected and cleaned up', async () => {
  const script = [
    "const { monitorEventLoopDelay } = require('node:perf_hooks')",
    'const loop = monitorEventLoopDelay({ resolution: 5 })',
    'loop.enable()',
    'const cpuStart = process.cpuUsage()',
    'const start = performance.now()',
    'while (performance.now() - start < 30) {}',
    'setTimeout(() => {',
    '  const cpu = process.cpuUsage(cpuStart)',
    '  const elapsedUs = Math.max(1, (performance.now() - start) * 1000)',
    '  console.log(JSON.stringify({ rssBytes: process.memoryUsage.rss(),',
    "    eventLoopP99Ms: loop.percentile(99) / 1e6, cpuUtilization: (cpu.user + cpu.system) / elapsedUs }))",
    '  loop.disable()',
    '  process.exit(0)',
    '}, 20)',
  ].join('\n')
  const child = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'pipe'] })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => { stdout += String(chunk) })
  child.stderr.on('data', (chunk) => { stderr += String(chunk) })
  try {
    const exit = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL')
        reject(new Error('owned sampler child timed out'))
      }, 5000)
      child.on('error', reject)
      child.on('exit', (code, signal) => {
        clearTimeout(timer)
        resolve({ code, signal })
      })
    })
    assert.equal(exit.code, 0, stderr)
    assert.equal(exit.signal, null)
    const observed = JSON.parse(stdout.trim())
    assert.ok(observed.rssBytes > 0)
    assert.ok(observed.eventLoopP99Ms >= 0)
    assert.ok(observed.cpuUtilization >= 0)
    const collector = createCollector({ expectedReplicas: [defaultReplicas[0]] })
    collector.ingest(processSample({
      phase: 'warmup', at: at(15), rssBytes: observed.rssBytes,
      eventLoopP99Ms: observed.eventLoopP99Ms, cpuUtilization: observed.cpuUtilization,
    }))
    const summary = collector.summarize()
    assert.equal(summary.processes.perReplica[0].phases.warmup.maxRssBytes, observed.rssBytes)
    assert.equal(summary.processes.perReplica[0].phases.warmup.sampleCount, 1)
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
  }
})
