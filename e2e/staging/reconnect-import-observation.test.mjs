import assert from 'node:assert/strict'
import { test } from 'node:test'
import { observeImportStory, recordReconnectFailure } from './reconnect-import-observation.mjs'
import { validateTimelineRecord } from './timeline.mjs'

const privateDetail = 'reconnect-import-private-secret-token'
const atFor = (ms) => new Date(Date.UTC(2027, 0, 1) + ms).toISOString()
const sha = '328fdba51321720184e283a418a22b02fc9fe218'
const gateway0 = { index: 0, replicaId: 'gateway-0', instanceId: 'gateway-0-inst-1' }
const gateway1 = { index: 1, replicaId: 'gateway-1', instanceId: 'gateway-1-inst-2' }

test('recordReconnectFailure sanitizes error details across reconnect phases and satisfies timeline validation', () => {
  const cases = [
    {
      phase: 'gateway_restart', intent: 'gateway_drain', stage: 'connect', gateway: gateway1,
      error: new TypeError(privateDetail, { cause: { code: 'UND_ERR_SOCKET', message: privateDetail } }),
      expectedFailure: 'TypeError', expectedCause: 'UND_ERR_SOCKET', expectedKind: 'transport',
    },
    {
      phase: 'client_wave', intent: 'planned_reconnect', stage: 'close', gateway: gateway0,
      error: Object.assign(new Error(privateDetail), { name: 'TimeoutError' }),
      expectedFailure: 'TimeoutError', expectedCause: null, expectedKind: 'timeout',
    },
    {
      phase: 'worker_failover', intent: 'worker_stop', stage: 'placement', gateway: gateway1,
      error: Object.assign(new Error(privateDetail), { code: 'NO_RECONNECT_GATEWAY' }),
      expectedFailure: 'NO_RECONNECT_GATEWAY', expectedCause: 'NO_RECONNECT_GATEWAY', expectedKind: 'unknown',
    },
    {
      phase: 'gateway_restart', intent: 'gateway_drain', stage: 'connect', gateway: gateway1,
      error: new TypeError(privateDetail, { cause: { code: 'UND_ERR_ABORTED', message: privateDetail } }),
      expectedFailure: 'TypeError', expectedCause: 'UND_ERR_ABORTED', expectedKind: 'cancelled',
    },
    {
      phase: 'client_wave', intent: 'planned_reconnect', stage: 'resume', gateway: gateway1,
      error: Object.assign(new Error(privateDetail), { cause: { code: privateDetail, message: privateDetail } }),
      expectedFailure: 'Error', expectedCause: null, expectedKind: 'unknown',
    },
  ]

  for (const [index, entry] of cases.entries()) {
    const record = { phase: entry.phase, clientId: index + 1, gateway: entry.gateway.index, requestedCursor: 0, active: true }
    let timelineEvent = null
    recordReconnectFailure({
      record,
      error: entry.error,
      stage: entry.stage,
      gateway: entry.gateway,
      finishedAt: atFor(1000 + index),
      elapsedMs: 250 + index,
      recordTimeline(event, fields) {
        timelineEvent = { event, ...fields }
      },
      timelineFields: {
        phase: 'paced', initiator: 'harness', intent: entry.intent,
        requestId: 'reconnect-c' + (index + 1) + '-1', clientId: index + 1, roomId: 'fixture-room-1',
      },
    })

    assert.equal(record.failure, entry.expectedFailure)
    assert.equal(record.stage, entry.stage)
    assert.equal(record.causeCode, entry.expectedCause)
    assert.equal(record.failureKind, entry.expectedKind)
    assert.equal(record.replicaId, entry.gateway.replicaId)
    assert.equal(record.instanceId, entry.gateway.instanceId)
    assert.equal(record.finishedAt, atFor(1000 + index))
    assert.equal(record.elapsedMs, 250 + index)
    assert.doesNotMatch(JSON.stringify(record), new RegExp(privateDetail))

    assert.equal(timelineEvent.event, 'reconnect_failed')
    assert.equal(timelineEvent.code, entry.expectedFailure)
    assert.equal(timelineEvent.stage, entry.stage)
    assert.equal(timelineEvent.causeCode, entry.expectedCause ?? undefined)
    assert.equal(timelineEvent.replicaId, entry.gateway.replicaId)
    assert.equal(timelineEvent.instanceId, entry.gateway.instanceId)
    assert.doesNotMatch(JSON.stringify(timelineEvent), new RegExp(privateDetail))

    const validated = validateTimelineRecord({
      seq: index + 1, timelineId: 'tl-' + (index + 1),
      at: atFor(1000 + index), sinceStartMs: 1000 + index,
      runId: 'offline-diag-test', deploymentSha: sha, ...timelineEvent,
    }, { expectedSeq: index + 1, runId: 'offline-diag-test', deploymentSha: sha })
    assert.equal(validated.stage, entry.stage)
  }
})

test('observeImportStory records sanitized failureStage, causeCode, failureKind, and gateway identity without leaking secrets', async () => {
  const uploadTimeout = { serial: 6, id: 8, file: 'synthetic-6.pdf', format: 'pdf', phase: 'paced', startedAt: 1000, offeredAt: 10 }
  const mutableGateway = { ...gateway1 }
  await observeImportStory(uploadTimeout, {
    loadSource: async () => new Uint8Array([1, 2, 3]),
    getGateway: () => mutableGateway,
    uploadStory: async () => {
      mutableGateway.instanceId = 'gateway-1-replaced'
      throw new DOMException(privateDetail, 'TimeoutError')
    },
    admitPreparation: async () => assert.fail('upload failed so admission must not run'),
    atFor,
  })
  assert.equal(uploadTimeout.error, 'TimeoutError')
  assert.equal(uploadTimeout.failureStage, 'upload')
  assert.equal(uploadTimeout.failureKind, 'timeout')
  assert.equal(uploadTimeout.causeCode, null)
  assert.equal(uploadTimeout.uploadGateway, gateway1.index)
  assert.equal(uploadTimeout.uploadReplicaId, gateway1.replicaId)
  assert.equal(uploadTimeout.uploadInstanceId, gateway1.instanceId)
  assert.equal(uploadTimeout.uploadStatus, undefined)
  assert.ok(typeof uploadTimeout.finishedAt === 'string')
  assert.ok(Number.isFinite(uploadTimeout.elapsedMs) && uploadTimeout.elapsedMs >= 0)
  assert.doesNotMatch(JSON.stringify(uploadTimeout), new RegExp(privateDetail))

  const uploadHttp = { serial: 7, id: 9, file: 'synthetic-7.txt', format: 'txt', phase: 'paced', startedAt: 1000, offeredAt: 10 }
  await observeImportStory(uploadHttp, {
    loadSource: async () => new Uint8Array([4, 5]),
    getGateway: () => gateway0,
    uploadStory: async () => ({ ok: false, status: 503, async json() { return { error: privateDetail } } }),
    admitPreparation: async () => assert.fail('upload HTTP error must stop before admission'),
    atFor,
  })
  assert.equal(uploadHttp.uploadStatus, 503)
  assert.equal(uploadHttp.error, 'http_503')
  assert.equal(uploadHttp.failureStage, 'upload_response')
  assert.equal(uploadHttp.failureKind, 'http')
  assert.equal(uploadHttp.causeCode, null)
  assert.doesNotMatch(JSON.stringify(uploadHttp), new RegExp(privateDetail))

  const prepareReset = { serial: 8, id: 10, file: 'synthetic-8.txt', format: 'txt', phase: 'paced', startedAt: 1000, offeredAt: 10 }
  await observeImportStory(prepareReset, {
    loadSource: async () => new Uint8Array([6]),
    getGateway: () => gateway1,
    uploadStory: async () => ({ ok: true, status: 200, async json() { return { id: 'story-8' } } }),
    admitPreparation: async () => {
      throw new TypeError(privateDetail, { cause: { code: 'UND_ERR_SOCKET', message: privateDetail } })
    },
    atFor,
  })
  assert.equal(prepareReset.uploadStatus, 200)
  assert.equal(prepareReset.error, 'TypeError')
  assert.equal(prepareReset.failureStage, 'prepare')
  assert.equal(prepareReset.failureKind, 'transport')
  assert.equal(prepareReset.causeCode, 'UND_ERR_SOCKET')
  assert.equal(prepareReset.prepareReplicaId, gateway1.replicaId)
  assert.equal(prepareReset.prepareInstanceId, gateway1.instanceId)
  assert.doesNotMatch(JSON.stringify(prepareReset), new RegExp(privateDetail))

  const prepareMissingJob = { serial: 9, id: 11, file: 'synthetic-9.txt', format: 'txt', phase: 'paced', startedAt: 1000, offeredAt: 10 }
  await observeImportStory(prepareMissingJob, {
    loadSource: async () => new Uint8Array([7]),
    getGateway: () => gateway0,
    uploadStory: async () => ({ ok: true, status: 200, async json() { return { id: 'story-9' } } }),
    admitPreparation: async () => ({ ok: false, status: 500, async json() { return { error: privateDetail } } }),
    atFor,
  })
  assert.equal(prepareMissingJob.uploadStatus, 200)
  assert.equal(prepareMissingJob.admissionStatus, 500)
  assert.equal(prepareMissingJob.error, 'http_500')
  assert.equal(prepareMissingJob.failureStage, 'prepare_response')
  assert.equal(prepareMissingJob.failureKind, 'http')
  assert.equal(prepareMissingJob.admittedMs, undefined)
  assert.doesNotMatch(JSON.stringify(prepareMissingJob), new RegExp(privateDetail))

  const okImport = { serial: 10, id: 12, file: 'synthetic-10.txt', format: 'txt', phase: 'paced', startedAt: 1000, offeredAt: 10 }
  await observeImportStory(okImport, {
    loadSource: async () => new Uint8Array([8, 9]),
    getGateway: () => gateway0,
    uploadStory: async () => ({ ok: true, status: 200, async json() { return { id: 'story-10' } } }),
    admitPreparation: async () => ({ ok: true, status: 202, async json() { return { job: { id: 'job-10' } } } }),
    atFor,
  })
  assert.equal(okImport.error, undefined)
  assert.equal(okImport.failureStage, undefined)
  assert.equal(okImport.uploadStatus, 200)
  assert.equal(okImport.admissionStatus, 202)
  assert.equal(okImport.jobId, 'job-10')
  assert.equal(okImport.file, 'story-10')
  assert.equal(okImport.sourceBytes, 2)
  assert.ok(Number.isFinite(okImport.admittedMs))
})
