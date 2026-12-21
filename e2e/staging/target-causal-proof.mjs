const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const PROOF_KEYS = [
  'schemaVersion', 'kind', 'controllerEpoch', 'request', 'challengeId', 'acceptedSeq',
  'acknowledgement', 'exitObservedSeq', 'exitedAt',
]
const ACK_KEYS = ['seq', 'challengeId', 'controllerEpoch', 'runId', 'actionId', 'replicaId', 'instanceId']

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype

function sameKeys(value, keys) {
  if (!plain(value)) return false
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

function sameFlatObject(left, right) {
  return plain(left) && plain(right) && sameKeys(left, Object.keys(right)) &&
    Object.keys(right).every((key) => left[key] === right[key])
}

export function validTargetExitProof(proof, request, exitedAt) {
  if (!sameKeys(proof, PROOF_KEYS) || proof.schemaVersion !== 1 || proof.kind !== 'child-ipc-ack') return false
  if (typeof proof.controllerEpoch !== 'string' || !ID.test(proof.controllerEpoch) ||
      typeof proof.challengeId !== 'string' || !ID.test(proof.challengeId)) return false
  if (!sameFlatObject(proof.request, request) || request.schemaVersion !== 1 ||
      !['drainGateway', 'stopWorker'].includes(request.operation)) return false
  if (typeof exitedAt !== 'string' || !UTC.test(exitedAt) || !Number.isFinite(Date.parse(exitedAt)) ||
      new Date(exitedAt).toISOString() !== exitedAt || proof.exitedAt !== exitedAt) return false
  if (!sameKeys(proof.acknowledgement, ACK_KEYS)) return false
  const ack = proof.acknowledgement
  if (ack.challengeId !== proof.challengeId || ack.controllerEpoch !== proof.controllerEpoch ||
      ack.runId !== request.runId || ack.actionId !== request.actionId ||
      ack.replicaId !== request.replicaId || ack.instanceId !== request.instanceId) return false
  return [proof.acceptedSeq, ack.seq, proof.exitObservedSeq].every((value) => Number.isSafeInteger(value) && value > 0) &&
    proof.acceptedSeq < ack.seq && ack.seq < proof.exitObservedSeq
}

export function targetExitRequestFromRecord(record) {
  if (!plain(record) || !plain(record.evidence) || !['drainGateway', 'stopWorker'].includes(record.operation)) return null
  const request = {
    schemaVersion: 1, runId: record.runId, deploymentSha: record.deploymentSha,
    actionId: record.actionId, operation: record.operation, replicaId: record.replicaId,
    role: record.role, instanceId: record.previousInstanceId,
  }
  if (record.operation === 'drainGateway' && record.evidence.reason !== undefined) request.reason = record.evidence.reason
  if (record.operation === 'stopWorker') request.killSignal = record.evidence.killSignal
  return request
}

export function hasTargetExitProof(record) {
  return record?.evidence?.targetController === true &&
    validTargetExitProof(record.evidence.causalProof, targetExitRequestFromRecord(record), record.exitedAt)
}
