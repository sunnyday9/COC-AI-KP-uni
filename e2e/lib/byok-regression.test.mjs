import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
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

test('parseMaxOutputTokens defaults regression runs to 1024 and rejects values below 768', async () => {
  const { parseMaxOutputTokens } = await import('./byok-regression.mjs')
  assert.equal(parseMaxOutputTokens({}, false), 128)
  assert.equal(parseMaxOutputTokens({ STAGING_BYOK_MAX_OUTPUT_TOKENS: '1' }, false), 1)
  assert.equal(parseMaxOutputTokens({ STAGING_BYOK_MAX_OUTPUT_TOKENS: '2560' }, false), 2560)
  assert.equal(parseMaxOutputTokens({}, true), 1024)
  assert.equal(parseMaxOutputTokens({ STAGING_BYOK_MAX_OUTPUT_TOKENS: '768' }, true), 768)
  assert.equal(parseMaxOutputTokens({ STAGING_BYOK_MAX_OUTPUT_TOKENS: '2560' }, true), 2560)
  for (const bad of ['128', '767']) {
    assert.throws(() => parseMaxOutputTokens({ STAGING_BYOK_MAX_OUTPUT_TOKENS: bad }, true), />= 768/)
  }
  for (const bad of ['0', '2561', '', 'abc', '1024.5']) {
    assert.throws(() => parseMaxOutputTokens({ STAGING_BYOK_MAX_OUTPUT_TOKENS: bad }, false))
    assert.throws(() => parseMaxOutputTokens({ STAGING_BYOK_MAX_OUTPUT_TOKENS: bad }, true))
  }
})

test('parseMaxOutputTokens accepts leading zeros and rejects whitespace and signs', async () => {
  const { parseMaxOutputTokens } = await import('./byok-regression.mjs')
  for (const regression of [false, true]) {
    assert.equal(parseMaxOutputTokens({ STAGING_BYOK_MAX_OUTPUT_TOKENS: '01024' }, regression), 1024)
    for (const value of [' ', '\t', ' 1024', '1024 ', '1024\n', '+1024', '-1024']) {
      assert.throws(
        () => parseMaxOutputTokens({ STAGING_BYOK_MAX_OUTPUT_TOKENS: value }, regression),
        /valid output token limit/,
        JSON.stringify(value),
      )
    }
  }
})

test('live regression CLI rejects STAGING_BYOK_MAX_OUTPUT_TOKENS below 768 before relay startup', () => {
  const script = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../byok-rehearsal.mjs')
  const baseEnv = {
    ...process.env,
    STAGING_BYOK_APPROVED: '1',
    STAGING_BYOK_API_KEY: 'dummy-non-secret-key',
    STAGING_BYOK_PROVIDER_URL: 'https://invalid.example/v1',
    STAGING_BYOK_MODEL: 'not-a-go-model',
    STAGING_BYOK_SPEND_CAP_MICROS: '100',
    STAGING_BYOK_REQUEST_COST_MICROS: '10',
  }
  const tooLow = spawnSync(process.execPath, [script, '--live', '--scenario', 'regression-c', '--report', 'unused-report.json'], {
    env: { ...baseEnv, STAGING_BYOK_MAX_OUTPUT_TOKENS: '128' },
    encoding: 'utf8',
  })
  assert.equal(tooLow.status, 1)
  assert.match(tooLow.stderr, /STAGING_BYOK_MAX_OUTPUT_TOKENS >= 768/)

  const unsetEnv = { ...baseEnv }
  delete unsetEnv.STAGING_BYOK_MAX_OUTPUT_TOKENS
  const defaulted = spawnSync(process.execPath, [script, '--live', '--scenario', 'regression-c', '--report', 'unused-report.json'], {
    env: unsetEnv,
    encoding: 'utf8',
  })
  assert.equal(defaulted.status, 1)
  assert.match(defaulted.stderr, /OpenCode Go base URL/)
})
