import { DOCUMENTED_LIMITS } from './byok-guard.mjs'

export const regressionScenarios = ['regression-a', 'regression-b', 'regression-c', 'regression-d', 'regression-all']
export const guardScenarios = ['guard-deadline', 'guard-turns', 'guard-requests', 'guard-spend', 'guard-tokens']

export function parseByokLimits(env) {
  const bound = (name, fallback, maximum) => {
    const raw = env[name]
    if (raw === undefined) return fallback
    const value = Number(raw)
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(value) || value < 1 || value > maximum) {
      throw new Error(`invalid ${name} bound`)
    }
    return value
  }
  return {
    requestLimit: bound('STAGING_BYOK_REQUEST_LIMIT', DOCUMENTED_LIMITS.providerRequests, DOCUMENTED_LIMITS.providerRequests),
    turnLimit: bound('STAGING_BYOK_TURN_LIMIT', DOCUMENTED_LIMITS.completedTurns, DOCUMENTED_LIMITS.completedTurns),
    totalTokenCap: bound('STAGING_BYOK_TOTAL_TOKEN_CAP', null, Number.MAX_SAFE_INTEGER),
  }
}

export function parseMaxOutputTokens(env, regression) {
  const fallback = regression ? 1024 : 128
  const raw = env.STAGING_BYOK_MAX_OUTPUT_TOKENS
  const value = raw === undefined ? fallback : Number(raw)
  if ((raw !== undefined && !/^\d+$/.test(raw)) || !Number.isSafeInteger(value) || value < 1 || value > 2560) {
    throw new Error('live rehearsal requires a valid output token limit')
  }
  if (regression && value < 768) {
    throw new Error('regression scenarios require STAGING_BYOK_MAX_OUTPUT_TOKENS >= 768')
  }
  return value
}

const count = value => Number.isSafeInteger(value) && value >= 0
const bool = value => typeof value === 'boolean'
const oneOf = (...values) => value => values.includes(value)
const counts = keys => Object.fromEntries(keys.split(' ').map(key => [key, count]))
const stopReasons = ['time_limit', 'turn_limit', 'request_limit', 'spending_cap',
  'token_limit', 'token_usage_unavailable', 'smoke_complete', 'regression_complete', 'fixture_failure']
const errorKinds = 'invalid_key project_or_model_denied invalid_tool_or_signature invalid_request rate_limited other'
const allowedStages = /^preflight$|^app_startup$|^registration$|^save_provider_settings$|^websocket_initial_connect$|^room_(?:one|two)_(?:join|opening)$|^room_[1-9]_fixture$|^reconnect_(?:close|open|join_room_[12])$|^room_action$|^alternating_turn$|^regression_[a-d]$/
const isoTime = value => typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)

const reportShape = {
  schemaVersion: oneOf(1),
  commitSha: value => typeof value === 'string' && /^[0-9a-f]{7,40}$/.test(value),
  providerLabel: oneOf('opencode-go', 'gemini', 'mock', 'custom'),
  model: oneOf('hy4-flash', 'deepseek-v4.1-flash', 'gemini-3.5-flash-lite', 'rehearsal-model'),
  mode: oneOf('mock', 'live'),
  scenario: oneOf('smoke', ...guardScenarios, ...regressionScenarios),
  startedAt: isoTime, finishedAt: isoTime, status: oneOf('completed', 'failed'),
  stopReason: oneOf(...stopReasons),
  failureStage: value => value === null || (typeof value === 'string' && allowedStages.test(value)),
  failureCode: oneOf('FIXTURE_TIMEOUT', 'SMOKE_CHECKPOINTS_MISSING', 'PROVIDER_RESPONSE_MISSING',
    'ROOM_OPERATION_FAILED', 'SOCKET_CLOSED', 'FIXTURE_API_FAILED', 'GUARD_STOP_MISMATCH',
    'REGRESSION_CHECKPOINT_MISSING', 'CLIENT_CHECKS_FAILED', 'FIXTURE_FAILURE'),
  ...counts('maxOutputTokens completedTurns postReconnectTurns'),
  limits: { ...counts('requestLimit turnLimit'), totalTokenCap: value => value === null || count(value),
    tokenEnforcement: oneOf('off', 'after_usage') },
  rooms: counts('created reachedPlaying'),
  reconnects: counts('attempted verified'),
  roomErrors: counts('operationUnavailable other'),
  checkpoints: {
    openingCount: count, reconnectPendingTrueObserved: bool, reconnectPendingFalseObserved: bool,
    historyUnique: bool, nonD100DieOk: bool, toolOutcomesPresent: bool, meleeResolved: bool,
    summaryThroughAdvanced: bool, speakersPreserved: bool, statusPreserved: bool,
    endedAtFinite: bool, reviewNavigationOk: bool, markdownDateValid: bool,
  },
  metrics: {
    ...counts('providerRequests blockedRequests retries successfulResponses rateLimits failures estimatedSpendMicros'),
    blockedReasons: counts(`relay_auth_or_path request_body_too_large invalid_json invalid_body model_mismatch token_bound stream_flag usage_request_profile token_usage_pending ${stopReasons.join(' ')}`),
    latencyMs: { count, ...Object.fromEntries(['p50', 'p95', 'p99'].map(key => [key, value => value === null || count(value)])) },
    httpStatuses: Object.fromEntries(Array.from({ length: 500 }, (_, index) => [index + 100, count])),
    providerErrorKinds: counts(errorKinds),
    spending: counts('reservedMicros pendingMicros settledMicros unknownMicros releasedMicros pendingRequests settledRequests unknownRequests releasedRequests committedMicros'),
    usage: {
      optedIn: bool, ...counts('usageEstimateRequests usageEstimatedChargeMicros'),
      coverage: counts('responses complete missing invalid incomplete withThinkingTokens'),
      tokenCounts: counts('prompt completion thinking total pricedOutput'),
    },
  },
}

function project(data, shape) {
  return Object.fromEntries(Object.entries(shape).flatMap(([key, rule]) => {
    const value = data?.[key]
    if (typeof rule === 'function') return rule(value) ? [[key, value]] : []
    return value && typeof value === 'object' && !Array.isArray(value) ? [[key, project(value, rule)]] : []
  }))
}

export function sanitizeRegressionReport(report) {
  return project(report, reportShape)
}
