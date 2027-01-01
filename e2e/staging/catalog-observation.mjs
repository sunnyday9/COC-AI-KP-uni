import { classifyErrorKind } from './diagnostics.mjs'
import { errorTag, safeCauseCodeFromError, safeDiagnosticCode } from './safe-diagnostics.mjs'

const TRANSPORT_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'ECONNCLOSED', 'EPIPE',
  'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'ERR_STREAM_DESTROYED', 'ERR_SOCKET_CLOSED', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED',
])

export function classifyFailureKind(error, causeCode, response) {
  const kind = classifyErrorKind(error)
  if (kind !== 'error') return kind
  if (response && !response.ok) return 'http'
  const causeKind = classifyErrorKind({ code: causeCode })
  if (causeKind !== 'error') return causeKind
  if (TRANSPORT_CODES.has(causeCode)) return 'transport'
  return response ? 'response' : 'unknown'
}

export async function observeCatalogPage(record, gateway, fetchPage, atFor) {
  const started = performance.now()
  Object.assign(record, {
    gateway: gateway?.index ?? null,
    replicaId: gateway?.replicaId ?? null,
    instanceId: gateway?.instanceId ?? null,
    startedAt: atFor(started),
    status: null,
  })

  let response
  try {
    response = await fetchPage()
    record.status = response.status
    const page = await response.json()
    if (!response.ok || !Array.isArray(page.stories) || page.stories.length > 25) throw new Error('Invalid metadata page')
    return page
  } catch (error) {
    record.failure = errorTag(error)
    record.causeCode = safeCauseCodeFromError(error) ?? safeDiagnosticCode(error?.code, null)
    record.failureKind = classifyFailureKind(error, record.causeCode, response)
  } finally {
    const finished = performance.now()
    record.finishedAt = atFor(finished)
    record.elapsedMs = finished - started
    if (record.failure === undefined) record.ms = record.elapsedMs
  }
}
