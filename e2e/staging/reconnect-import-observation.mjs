import { classifyFailureKind } from './catalog-observation.mjs'
import { errorTag, safeCauseCodeFromError, safeDiagnosticCode, safeErrorName, safeStage } from './safe-diagnostics.mjs'

const RECONNECT_STAGES = new Set(['placement', 'close', 'connect', 'resume', 'unknown'])
const IMPORT_STAGES = new Set(['source', 'upload', 'upload_response', 'prepare', 'prepare_response', 'unknown'])

function allowStage(stage, allowed) {
  return allowed.has(stage) ? safeStage(stage) : 'unknown'
}

function sanitizeFailureDetails(error, { stage, response = null, allowedStages }) {
  const causeCode = safeCauseCodeFromError(error) ?? safeDiagnosticCode(error?.code, null)
  return {
    code: errorTag(error),
    name: safeErrorName(error?.name),
    stage: allowStage(stage, allowedStages),
    causeCode,
    failureKind: classifyFailureKind(error, causeCode, response),
  }
}

export function recordReconnectFailure({
  record, error, stage, gateway, finishedAt, elapsedMs, recordTimeline, timelineFields,
}) {
  const details = sanitizeFailureDetails(error, { stage, allowedStages: RECONNECT_STAGES })
  const replicaId = gateway?.replicaId ?? record.replicaId ?? null
  const instanceId = gateway?.instanceId ?? record.instanceId ?? null
  Object.assign(record, {
    failure: details.code,
    stage: details.stage,
    causeCode: details.causeCode,
    failureKind: details.failureKind,
    replicaId,
    instanceId,
    ...(finishedAt === undefined ? {} : { finishedAt }),
    ...(elapsedMs === undefined ? {} : { elapsedMs }),
  })
  recordTimeline('reconnect_failed', {
    ...timelineFields,
    ...(replicaId ? { replicaId } : {}),
    ...(instanceId ? { instanceId } : {}),
    code: details.code,
    name: details.name,
    stage: details.stage,
    ...(details.causeCode === null ? {} : { causeCode: details.causeCode }),
  })
}

function markImportFailure(result, { code, stage, causeCode, failureKind }) {
  result.error = code
  result.failureStage = allowStage(stage, IMPORT_STAGES)
  result.causeCode = causeCode
  result.failureKind = failureKind
}

export async function observeImportStory(result, { loadSource, getGateway, uploadStory, admitPreparation, atFor }) {
  const started = Number.isFinite(result.offeredAt) ? result.offeredAt : performance.now()
  let failureStage = 'source'
  let response = null
  try {
    const bytes = await loadSource()
    result.sourceBytes = bytes.length
    failureStage = 'upload'
    const uploadGateway = getGateway()
    result.uploadGateway = uploadGateway?.index ?? null
    result.uploadReplicaId = uploadGateway?.replicaId ?? null
    result.uploadInstanceId = uploadGateway?.instanceId ?? null
    result.firstDispatchAt = performance.now()
    const upload = await uploadStory(bytes, uploadGateway)
    response = upload
    failureStage = 'upload_response'
    result.uploadStatus = upload.status
    if (!upload.ok) {
      await upload.json().catch(() => null)
      markImportFailure(result, {
        code: safeDiagnosticCode('http_' + upload.status, 'ERROR'),
        stage: failureStage,
        causeCode: null,
        failureKind: 'http',
      })
      return result
    }
    const uploaded = await upload.json()
    if (!uploaded?.id) {
      markImportFailure(result, {
        code: 'INVALID_VALUE',
        stage: failureStage,
        causeCode: null,
        failureKind: 'response',
      })
      return result
    }
    response = null
    failureStage = 'prepare'
    const prepareGateway = getGateway()
    result.prepareGateway = prepareGateway?.index ?? null
    result.prepareReplicaId = prepareGateway?.replicaId ?? null
    result.prepareInstanceId = prepareGateway?.instanceId ?? null
    const admission = await admitPreparation(uploaded.id, prepareGateway)
    response = admission
    failureStage = 'prepare_response'
    result.admissionStatus = admission.status
    if (!admission.ok) {
      await admission.json().catch(() => null)
      markImportFailure(result, {
        code: safeDiagnosticCode('http_' + admission.status, 'ERROR'),
        stage: failureStage,
        causeCode: null,
        failureKind: 'http',
      })
      return result
    }
    const body = await admission.json()
    if (!body?.job?.id) {
      markImportFailure(result, {
        code: 'INVALID_VALUE',
        stage: failureStage,
        causeCode: null,
        failureKind: 'response',
      })
      return result
    }
    result.jobId = body.job.id
    result.file = uploaded.id
    result.admittedMs = Date.now() - result.startedAt
  } catch (error) {
    const details = sanitizeFailureDetails(error, { stage: failureStage, response, allowedStages: IMPORT_STAGES })
    markImportFailure(result, details)
  } finally {
    const finished = performance.now()
    result.finishedAt = atFor(finished)
    result.elapsedMs = Math.max(0, finished - started)
  }
  return result
}
