// Runs the standalone two-gateway preflight in a child process and preserves
// its raw JSON, exact exit code, and operator-supplied identity metadata.
import { execFile } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonicalGatewayOrigin } from './placement.mjs'

export const PREFLIGHT_RUN_VERSION = 1
export const PREFLIGHT_EXIT_CODES = Object.freeze({ passed: 0, failed: 1, invalid_input: 2 })
export const PREFLIGHT_SCRIPT = fileURLToPath(new URL('../staging-preflight.mjs', import.meta.url))
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url))

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const MAX_OUTPUT_BYTES = 1024 * 1024

export class PreflightRunError extends Error {
  constructor(code, { field = null, exitCode = null, signal = null } = {}) {
    super(field ? `${code} at ${field}` : code)
    this.name = 'PreflightRunError'
    this.code = code
    this.field = field || null
    if (Number.isSafeInteger(exitCode)) this.exitCode = exitCode
    if (typeof signal === 'string') this.signal = signal
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function fail(code, field = null, info = {}) {
  throw new PreflightRunError(code, { field, ...info })
}

function validateGateway(input, label) {
  if (!isPlainObject(input)) fail('PREFLIGHT_INPUT_INVALID', label)
  let origin
  try {
    origin = canonicalGatewayOrigin(input.origin, `${label}.origin`)
  } catch {
    fail('PREFLIGHT_INPUT_INVALID', `${label}.origin`)
  }
  if (typeof input.instanceId !== 'string' || !ID_PATTERN.test(input.instanceId)) {
    fail('PREFLIGHT_INPUT_INVALID', `${label}.instanceId`)
  }
  return { origin, instanceId: input.instanceId }
}

function validateInputs(options) {
  if (!isPlainObject(options)) fail('PREFLIGHT_INPUT_INVALID')
  const gatewayA = validateGateway(options.gatewayA, 'gatewayA')
  const gatewayB = validateGateway(options.gatewayB, 'gatewayB')
  if (gatewayA.origin === gatewayB.origin) fail('PREFLIGHT_INPUT_INVALID', 'gatewayB.origin')
  if (gatewayA.instanceId === gatewayB.instanceId) fail('PREFLIGHT_INPUT_INVALID', 'gatewayB.instanceId')
  if (typeof options.revision !== 'string' || !SHA_PATTERN.test(options.revision)) {
    fail('PREFLIGHT_INPUT_INVALID', 'revision')
  }
  if (typeof options.roomId !== 'string' || !options.roomId.trim() || options.roomId.length > 256 ||
      /[\r\n]/.test(options.roomId)) {
    fail('PREFLIGHT_INPUT_INVALID', 'roomId')
  }
  const credentials = options.credentials
  if (!isPlainObject(credentials) || typeof credentials.username !== 'string' || !credentials.username ||
      typeof credentials.password !== 'string' || !credentials.password ||
      /[\r\n]/.test(credentials.username) || /[\r\n]/.test(credentials.password)) {
    fail('PREFLIGHT_INPUT_INVALID', 'credentials')
  }
  if (options.caPath !== undefined && (typeof options.caPath !== 'string' || !options.caPath)) {
    fail('PREFLIGHT_INPUT_INVALID', 'caPath')
  }
  if (options.scriptPath !== undefined && (typeof options.scriptPath !== 'string' || !path.isAbsolute(options.scriptPath))) {
    fail('PREFLIGHT_INPUT_INVALID', 'scriptPath')
  }
  const timeoutMs = options.timeoutMs ?? 20_000
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 600_000) {
    fail('PREFLIGHT_INPUT_INVALID', 'timeoutMs')
  }
  if (options.env !== undefined && !isPlainObject(options.env)) {
    fail('PREFLIGHT_INPUT_INVALID', 'env')
  }
  return {
    gatewayA,
    gatewayB,
    revision: options.revision,
    roomId: options.roomId.trim(),
    credentials: { username: credentials.username, password: credentials.password },
    caPath: options.caPath === undefined ? undefined : path.resolve(options.caPath),
    scriptPath: options.scriptPath ?? PREFLIGHT_SCRIPT,
    timeoutMs,
    env: options.env ?? process.env,
  }
}

function parseReport(stdout, exitCode, input) {
  let report
  try {
    report = JSON.parse(stdout)
  } catch {
    fail('PREFLIGHT_REPORT_INVALID', null, { exitCode })
  }
  if (!isPlainObject(report) || report.schemaVersion !== 1) {
    fail('PREFLIGHT_REPORT_INVALID', 'schemaVersion', { exitCode })
  }
  const expectedStatus = Object.entries(PREFLIGHT_EXIT_CODES).find(([, code]) => code === exitCode)?.[0]
  if (report.status !== expectedStatus) {
    fail('PREFLIGHT_REPORT_MISMATCH', 'status', { exitCode })
  }
  if (exitCode === 0 || exitCode === 1) {
    if (report.revision !== input.revision) {
      fail('PREFLIGHT_REPORT_MISMATCH', 'revision', { exitCode })
    }
    if (!Array.isArray(report.gateways) || report.gateways.length !== 2) {
      fail('PREFLIGHT_REPORT_MISMATCH', 'gateways', { exitCode })
    }
    const expected = new Map([['A', input.gatewayA], ['B', input.gatewayB]])
    for (const gateway of report.gateways) {
      if (!isPlainObject(gateway) || !expected.has(gateway.gateway)) {
        fail('PREFLIGHT_REPORT_MISMATCH', 'gateways', { exitCode })
      }
      const target = expected.get(gateway.gateway)
      if (gateway.origin !== target.origin || gateway.instance !== target.instanceId) {
        fail('PREFLIGHT_REPORT_MISMATCH', `gateways.${gateway.gateway}`, { exitCode })
      }
    }
  }
  return report
}

export async function runStagingPreflight(options = {}) {
  const input = validateInputs(options)
  const args = [
    input.scriptPath,
    '--gateway-a', input.gatewayA.origin,
    '--gateway-b', input.gatewayB.origin,
    '--room', input.roomId,
    '--revision', input.revision,
    '--instance-a', input.gatewayA.instanceId,
    '--instance-b', input.gatewayB.instanceId,
  ]
  const env = Object.fromEntries(Object.entries(input.env)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => [key, String(value)]))
  env.STAGING_PREFLIGHT_USERNAME = input.credentials.username
  env.STAGING_PREFLIGHT_PASSWORD = input.credentials.password
  if (input.caPath !== undefined) env.NODE_EXTRA_CA_CERTS = input.caPath
  const started = performance.now()

  return await new Promise((resolve, reject) => {
    execFile(process.execPath, args, {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      windowsHide: true,
      timeout: input.timeoutMs,
      maxBuffer: MAX_OUTPUT_BYTES,
    }, (error, stdout, stderr) => {
      const durationMs = +(performance.now() - started).toFixed(2)
      if (error) {
        if (error.killed && (error.signal || error.code === null || error.code === 'ETIMEDOUT')) {
          reject(new PreflightRunError('PREFLIGHT_TIMEOUT', { field: 'timeoutMs', signal: error.signal ?? null }))
          return
        }
        if (!Number.isInteger(error.code)) {
          const code = error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
            ? 'PREFLIGHT_OUTPUT_TOO_LARGE' : 'PREFLIGHT_EXEC_FAILED'
          reject(new PreflightRunError(code, { signal: error.signal ?? null }))
          return
        }
      }
      const exitCode = error ? error.code : 0
      if (!Object.values(PREFLIGHT_EXIT_CODES).includes(exitCode)) {
        reject(new PreflightRunError('PREFLIGHT_UNEXPECTED_EXIT', { exitCode }))
        return
      }
      let report
      try {
        report = parseReport(stdout, exitCode, input)
      } catch (failure) {
        reject(failure)
        return
      }
      resolve({
        schemaVersion: PREFLIGHT_RUN_VERSION,
        exitCode,
        status: report.status,
        signal: null,
        rawJson: stdout,
        report,
        durationMs,
        stderrBytes: Buffer.byteLength(stderr ?? '', 'utf8'),
      })
    })
  })
}
