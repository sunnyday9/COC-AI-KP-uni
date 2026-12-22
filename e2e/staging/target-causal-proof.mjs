const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA = /^[0-9a-f]{40}$/
const UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/
const WORKER_ROLES = ['room-worker', 'preparation-worker']
const KILL_SIGNALS = ['SIGTERM', 'SIGKILL']
const DRAIN_REQUEST_KEYS = [
  'schemaVersion', 'runId', 'deploymentSha', 'actionId', 'operation', 'replicaId', 'role', 'instanceId',
]
const STOP_REQUEST_KEYS = [...DRAIN_REQUEST_KEYS, 'killSignal']
const PROOF_KEYS = [
  'schemaVersion', 'kind', 'controllerEpoch', 'request', 'challengeId', 'acceptedSeq',
  'acknowledgement', 'exitObservedSeq', 'exitedAt',
]
const ACK_KEYS = ['seq', 'challengeId', 'controllerEpoch', 'runId', 'actionId', 'replicaId', 'instanceId']

const plain = (value) => value !== null && typeof value === 'object' && !Array.isArray(value) &&
  Object.getPrototypeOf(value) === Object.prototype
const validId = (value) => typeof value === 'string' && ID.test(value)
const validSha = (value) => typeof value === 'string' && SHA.test(value) && !/^0{40}$/.test(value)
const validReason = (value) => typeof value === 'string' && value.length > 0 && value.length <= 256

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

function validRequest(request) {
  if (!plain(request) || request.schemaVersion !== 1) return false
  if (!validId(request.runId) || !validSha(request.deploymentSha) || !validId(request.actionId) ||
      !validId(request.replicaId) || !validId(request.instanceId)) return false
  if (request.operation === 'drainGateway') {
    const keys = Object.hasOwn(request, 'reason') ? [...DRAIN_REQUEST_KEYS, 'reason'] : DRAIN_REQUEST_KEYS
    return sameKeys(request, keys) && request.role === 'gateway' &&
      (!Object.hasOwn(request, 'reason') || validReason(request.reason))
  }
  if (request.operation === 'stopWorker') {
    return sameKeys(request, STOP_REQUEST_KEYS) && WORKER_ROLES.includes(request.role) &&
      KILL_SIGNALS.includes(request.killSignal)
  }
  return false
}

export function validTargetExitProof(proof, request, exitedAt) {
  if (!sameKeys(proof, PROOF_KEYS) || proof.schemaVersion !== 1 || proof.kind !== 'child-ipc-ack') return false
  if (!validId(proof.controllerEpoch) || !validId(proof.challengeId)) return false
  if (!sameFlatObject(proof.request, request) || !validRequest(request)) return false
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
  const evidence = record.evidence
  const metadataChecks = [
    ['actionId', record.actionId],
    ['operation', record.operation],
    ['runId', record.runId],
    ['deploymentSha', record.deploymentSha],
    ['replicaId', record.replicaId],
    ['instanceId', record.previousInstanceId],
    ['targetController', true],
  ]
  if (metadataChecks.some(([key, expected]) =>
    Object.hasOwn(evidence, key) && evidence[key] !== undefined && evidence[key] !== expected)) return null
  const request = {
    schemaVersion: 1, runId: record.runId, deploymentSha: record.deploymentSha,
    actionId: record.actionId, operation: record.operation, replicaId: record.replicaId,
    role: record.role, instanceId: record.previousInstanceId,
  }
  if (record.operation === 'drainGateway' && evidence.reason !== undefined) request.reason = evidence.reason
  if (record.operation === 'stopWorker') request.killSignal = evidence.killSignal
  return validRequest(request) ? request : null
}

export function hasTargetExitProof(record) {
  return record?.evidence?.targetController === true &&
    validTargetExitProof(record.evidence.causalProof, targetExitRequestFromRecord(record), record.exitedAt)
}
