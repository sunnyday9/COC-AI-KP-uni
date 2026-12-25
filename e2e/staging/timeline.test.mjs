import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTimeline, validateTimeline, validateTimelineRecord } from './timeline.mjs'

const RUN = 'timeline-run-1'
const SHA = '1234567890abcdef1234567890abcdef12345678'
const notice = {
  phase: 'paced', event: 'gateway_drain_notice', initiator: 'gateway', intent: 'gateway_drain',
  actionId: 'drain-1', replicaId: 'gateway-1', instanceId: 'gateway-1:live', revision: SHA,
  clientId: 7, connectionId: 'conn-7', controllerEpoch: 'epoch-1',
}
const close = {
  phase: 'paced', event: 'client_closed', initiator: 'harness', intent: 'gateway_drain',
  clientId: 7, connectionId: 'conn-7',
}
const newTimeline = () => createTimeline({ runId: RUN, deploymentSha: SHA })

test('gateway drain evidence survives a timeline JSON round trip', () => {
  const timeline = newTimeline()
  const received = timeline.append({ ...notice, role: 'gateway', roomId: 'room-1' })
  const closed = timeline.append({ ...close, closeCode: 1001, closeReason: 'gateway_drain' })
  const report = JSON.parse(JSON.stringify(timeline.toJSON()))
  assert.equal(report.schemaVersion, 1)
  assert.deepEqual(validateTimeline(report.events, { runId: RUN, deploymentSha: SHA }), {
    runId: RUN, deploymentSha: SHA,
  })
  assert.deepEqual(report.events, [received, closed])
  const { actionId, replicaId, instanceId, controllerEpoch, roomId, role, revision } = report.events[0]
  assert.deepEqual({ actionId, replicaId, instanceId, controllerEpoch, roomId, role, revision }, {
    actionId: 'drain-1', replicaId: 'gateway-1', instanceId: 'gateway-1:live',
    controllerEpoch: 'epoch-1', roomId: 'room-1', role: 'gateway', revision: SHA,
  })
  assert.equal(report.events[1].closeCode, 1001)
  assert.equal(report.events[1].closeReason, 'gateway_drain')
})

test('gateway drain notices require connection identity, controller epoch, and run binding', () => {
  const timeline = newTimeline()
  for (const field of ['actionId', 'replicaId', 'instanceId', 'revision', 'clientId', 'connectionId', 'controllerEpoch']) {
    assert.throws(() => timeline.append({ ...notice, [field]: undefined }), { code: 'TIMELINE_MISSING_FIELD', field })
  }
  for (const [field, value] of [
    ['controllerEpoch', 'bad epoch'], ['initiator', 'harness'], ['intent', 'traffic'],
    ['role', 'room-worker'], ['clientId', 0],
  ]) {
    assert.throws(() => timeline.append({ ...notice, [field]: value }), { code: 'TIMELINE_INVALID_FIELD', field })
  }
  assert.throws(() => timeline.append({ ...notice, revision: 'a'.repeat(40) }), {
    code: 'TIMELINE_REVISION_MISMATCH', field: 'revision',
  })
  const received = timeline.append(notice)
  assert.throws(() => validateTimelineRecord(received, { runId: 'other-run' }), {
    code: 'TIMELINE_BINDING_MISMATCH', field: 'runId',
  })
  assert.throws(() => validateTimelineRecord(received, { deploymentSha: 'a'.repeat(40) }), {
    code: 'TIMELINE_BINDING_MISMATCH', field: 'deploymentSha',
  })
})

test('timeline rejects free-form close reasons and evidence fields on the wrong event', () => {
  const timeline = newTimeline()
  for (const [input, field] of [
    [{ ...close, closeCode: '1001' }, 'closeCode'],
    [{ ...close, closeCode: 5000 }, 'closeCode'],
    [{ ...close, closeReason: 'untrusted message' }, 'closeReason'],
    [{ ...notice, closeCode: 1001 }, 'closeCode'],
    [{ ...notice, closeReason: 'gateway_drain' }, 'closeReason'],
    [{ ...close, controllerEpoch: 'epoch-1' }, 'controllerEpoch'],
  ]) {
    assert.throws(() => timeline.append(input), { code: 'TIMELINE_INVALID_FIELD', field })
  }
})

test('legacy closes and abnormal observed codes remain valid timeline records', () => {
  const timeline = newTimeline()
  const legacy = timeline.append({ ...close, code: 'close_1006' })
  assert.equal(legacy.code, 'close_1006')
  assert.equal('closeCode' in legacy, false)
  assert.equal('closeReason' in legacy, false)
  const abnormal = timeline.append({ ...close, closeCode: 1006 })
  assert.equal(abnormal.closeCode, 1006)
  assert.equal('closeReason' in abnormal, false)
  assert.deepEqual(validateTimeline(timeline.list()), { runId: RUN, deploymentSha: SHA })
})
