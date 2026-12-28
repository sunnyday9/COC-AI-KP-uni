import assert from 'node:assert/strict'
import test from 'node:test'
import { DOCUMENTED_LIMITS } from './byok-guard.mjs'
test('parseByokLimits accepts bounded overrides and rejects values past DOCUMENTED_LIMITS', async () => {
  const { parseByokLimits } = await import('./byok-regression.mjs')
  assert.deepEqual(parseByokLimits({}), {
    requestLimit: DOCUMENTED_LIMITS.providerRequests,
    turnLimit: DOCUMENTED_LIMITS.completedTurns,
    totalTokenCap: null,
  })
  assert.deepEqual(parseByokLimits({
    STAGING_BYOK_REQUEST_LIMIT: '16',
    STAGING_BYOK_TURN_LIMIT: '6',
    STAGING_BYOK_TOTAL_TOKEN_CAP: '60000',
  }), {
    requestLimit: 16,
    turnLimit: 6,
    totalTokenCap: 60_000,
  })
  for (const badEnv of [
    { STAGING_BYOK_REQUEST_LIMIT: '0' },
    { STAGING_BYOK_REQUEST_LIMIT: String(DOCUMENTED_LIMITS.providerRequests + 1) },
    { STAGING_BYOK_TURN_LIMIT: '0' },
    { STAGING_BYOK_TURN_LIMIT: String(DOCUMENTED_LIMITS.completedTurns + 1) },
    { STAGING_BYOK_TOTAL_TOKEN_CAP: '0' },
    { STAGING_BYOK_TOTAL_TOKEN_CAP: 'abc' },
  ]) {
    assert.throws(() => parseByokLimits(badEnv))
  }
})

test('sanitizeRegressionReport enforces the redacted allowlist and drops sensitive fields', async () => {
  const { sanitizeRegressionReport } = await import('./byok-regression.mjs')
  const report = sanitizeRegressionReport({
    schemaVersion: 1,
    commitSha: 'fad539b',
    providerLabel: 'opencode-go',
    model: 'hy4-flash',
    mode: 'mock',
    scenario: 'regression-all',
    startedAt: '2026-12-28T00:00:00.000Z',
    finishedAt: '2026-12-28T00:00:01.000Z',
    status: 'completed',
    stopReason: 'smoke_complete',
    maxOutputTokens: 1024,
    apiKey: 'secret-key-marker',
    relayToken: 'secret-relay-marker',
    opencodeSession: 'ses_secret_marker',
    liveUrl: 'https://opencode.ai/inference/go/openai/v1',
    rawPrompt: 'secret prompt content',
    rawResponse: 'secret response content',
    rooms: { created: 1, reachedPlaying: 1 },
    reconnects: { attempted: 1, verified: 1 },
    roomErrors: { operationUnavailable: 0, other: 0 },
    completedTurns: 1,
    postReconnectTurns: 0,
    checkpoints: {
      openingCount: 1,
      reconnectPendingTrueObserved: true,
      reconnectPendingFalseObserved: true,
      extraSecret: 'leak-marker',
    },
    metrics: {
      providerRequests: 1,
      blockedRequests: 0,
      blockedReasons: {},
      latencyMs: { count: 1, p50: 10, p95: 10, p99: 10 },
      retries: 0,
      successfulResponses: 1,
      rateLimits: 0,
      failures: 0,
      httpStatuses: { 200: 1 },
      providerErrorKinds: { invalid_key: 0 },
      estimatedSpendMicros: 1,
      spending: { committedMicros: 1 },
      usage: { optedIn: true, coverage: {}, tokenCounts: {} },
    },
  })
  const serialized = JSON.stringify(report)
  for (const marker of ['secret-key-marker', 'secret-relay-marker', 'ses_secret_marker', 'opencode.ai', 'secret prompt content', 'secret response content', 'leak-marker']) {
    assert.equal(serialized.includes(marker), false)
  }
  assert.equal(report.providerLabel, 'opencode-go')
  assert.equal(report.checkpoints.openingCount, 1)
  assert.equal(report.checkpoints.reconnectPendingTrueObserved, true)
})
