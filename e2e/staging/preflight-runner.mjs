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
const STEP_PATTERN = /^[a-z][a-z0-9_]{0,63}$/
const MAX_OUTPUT_BYTES = 1024 * 1024
const GATEWAY_STATUSES = new Set(['passed', 'failed'])
const STEP_STATUSES = new Set(['passed', 'failed', 'skipped'])
const CROSS_GATEWAY_FAILURE_CODES = new Set(['GATEWAY_STEP_FAILED', 'ACCOUNT_MISMATCH'])
const REPORT_FIELDS = Object.freeze([
  'schemaVersion', 'status', 'roomId', 'revision', 'identitySource', 'elapsedMs', 'gateways',
  'crossGatewaySubscription',
])
const GATEWAY_FIELDS = Object.freeze(['gateway', 'origin', 'instance', 'steps', 'failureStep', 'status'])
const STEP_FIELDS = Object.freeze([
  'step', 'status', 'elapsedMs', 'blockedBy', 'code', 'httpStatus', 'systemCode', 'closeCode',
  'roomId', 'seq', 'phase',
])
const CREDENTIAL_FIELD_NAMES = new Set([
  'password', 'passwd', 'pass', 'pwd', 'username', 'user', 'credentials', 'credential', 'secret',
  'token', 'accesstoken', 'refreshtoken', 'idtoken', 'authorization', 'cookie', 'setcookie', 'apikey',
])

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

function passwordVariants(password) {
  const variants = []
  for (const variant of [password, JSON.stringify(password).slice(1, -1), encodeURIComponent(password)]) {
    if (variant && !variants.includes(variant)) variants.push(variant)
  }
  return variants
}

function containsPassword(text, variants) {
  return typeof text === 'string' && variants.some((variant) => text.includes(variant))
}

function isCredentialField(name) {
  return CREDENTIAL_FIELD_NAMES.has(String(name).toLowerCase())
}

function hasCredentialField(value) {
  const stack = [value]
  while (stack.length) {
    const current = stack.pop()
    if (current === null || typeof current !== 'object') continue
    if (Array.isArray(current)) {
      stack.push(...current)
      continue
    }
    for (const [key, entry] of Object.entries(current)) {
      if (isCredentialField(key)) return true
      stack.push(entry)
    }
  }
  return false
}

function containsText(value, needle) {
  const stack = [value]
  while (stack.length) {
    const current = stack.pop()
    if (typeof current === 'string') {
      if (current.includes(needle)) return true
      continue
    }
    if (current === null || typeof current !== 'object') continue
    if (Array.isArray(current)) stack.push(...current)
    else stack.push(...Object.values(current))
  }
  return false
}

function checkFields(value, allowedFields, field, exitCode, input) {
  const allowed = new Set(allowedFields)
  for (const [key, entry] of Object.entries(value)) {
    if (allowed.has(key)) continue
    if (isCredentialField(key) || containsText(entry, input.credentials.username)) {
      fail('PREFLIGHT_REPORT_INVALID', 'report', { exitCode })
    }
    fail('PREFLIGHT_REPORT_MISMATCH', field, { exitCode })
  }
}

function validateSteps(gateway, exitCode, input) {
  const field = `gateways.${gateway.gateway}.steps`
  if (!Array.isArray(gateway.steps)) fail('PREFLIGHT_REPORT_MISMATCH', field, { exitCode })
  const seen = new Set()
  let failedStep = null
  let sawSkipped = false
  for (let index = 0; index < gateway.steps.length; index++) {
    const step = gateway.steps[index]
    const stepField = `${field}[${index}]`
    if (!isPlainObject(step)) fail('PREFLIGHT_REPORT_MISMATCH', stepField, { exitCode })
    checkFields(step, STEP_FIELDS, stepField, exitCode, input)
    if (typeof step.step !== 'string' || !STEP_PATTERN.test(step.step) || seen.has(step.step)) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.step`, { exitCode })
    }
    seen.add(step.step)
    if (!STEP_STATUSES.has(step.status)) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.status`, { exitCode })
    }
    if (step.elapsedMs !== undefined &&
        (typeof step.elapsedMs !== 'number' || !Number.isFinite(step.elapsedMs) || step.elapsedMs < 0)) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.elapsedMs`, { exitCode })
    }
    for (const numericField of ['httpStatus', 'closeCode', 'seq']) {
      if (step[numericField] !== undefined && !Number.isSafeInteger(step[numericField])) {
        fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.${numericField}`, { exitCode })
      }
    }
    for (const codeField of ['code', 'systemCode']) {
      if (step[codeField] !== undefined &&
          (typeof step[codeField] !== 'string' || !/^[A-Z][A-Z0-9_]{0,63}$/.test(step[codeField]))) {
        fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.${codeField}`, { exitCode })
      }
    }
    if (step.roomId !== undefined && step.roomId !== input.roomId) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.roomId`, { exitCode })
    }
    if (step.phase !== undefined &&
        (typeof step.phase !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(step.phase))) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.phase`, { exitCode })
    }
    if (step.status === 'skipped') {
      if (gateway.failureStep === null || step.blockedBy !== gateway.failureStep || failedStep === null) {
        fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.status`, { exitCode })
      }
      sawSkipped = true
    } else if (step.status === 'failed') {
      if (failedStep !== null || sawSkipped || step.blockedBy !== undefined) {
        fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.status`, { exitCode })
      }
      failedStep = step.step
    } else {
      if (failedStep !== null || sawSkipped || step.blockedBy !== undefined) {
        fail('PREFLIGHT_REPORT_MISMATCH', `${stepField}.status`, { exitCode })
      }
    }
  }
  if (gateway.status === 'passed') {
    if (gateway.failureStep !== null || failedStep !== null || sawSkipped) {
      fail('PREFLIGHT_REPORT_MISMATCH', `gateways.${gateway.gateway}.status`, { exitCode })
    }
  } else if (gateway.failureStep === null || failedStep !== gateway.failureStep) {
    fail('PREFLIGHT_REPORT_MISMATCH', `gateways.${gateway.gateway}.failureStep`, { exitCode })
  }
}

function parseGatewayRows(report, exitCode, input) {
  if (!Array.isArray(report.gateways) || report.gateways.length !== 2) {
    fail('PREFLIGHT_REPORT_MISMATCH', 'gateways', { exitCode })
  }
  const expected = new Map([['A', input.gatewayA], ['B', input.gatewayB]])
  const seen = new Set()
  const failedGateways = new Map()
  for (const gateway of report.gateways) {
    if (!isPlainObject(gateway) || !expected.has(gateway.gateway) || seen.has(gateway.gateway)) {
      fail('PREFLIGHT_REPORT_MISMATCH', 'gateways', { exitCode })
    }
    seen.add(gateway.gateway)
    const field = `gateways.${gateway.gateway}`
    checkFields(gateway, GATEWAY_FIELDS, field, exitCode, input)
    const target = expected.get(gateway.gateway)
    if (gateway.origin !== target.origin || gateway.instance !== target.instanceId) {
      fail('PREFLIGHT_REPORT_MISMATCH', field, { exitCode })
    }
    if (!GATEWAY_STATUSES.has(gateway.status)) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${field}.status`, { exitCode })
    }
    const failureStep = gateway.failureStep ?? null
    if (failureStep !== null && (typeof failureStep !== 'string' || !failureStep)) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${field}.failureStep`, { exitCode })
    }
    if ((gateway.status === 'failed') !== (failureStep !== null)) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${field}.status`, { exitCode })
    }
    validateSteps({ ...gateway, failureStep }, exitCode, input)
    if (gateway.status === 'failed') failedGateways.set(gateway.gateway, failureStep)
  }
  return failedGateways
}

function validateCrossGatewaySubscription(report, exitCode, failedGateways, input) {
  const cross = report.crossGatewaySubscription
  const field = 'crossGatewaySubscription'
  if (!isPlainObject(cross) || !GATEWAY_STATUSES.has(cross.status)) {
    fail('PREFLIGHT_REPORT_MISMATCH', `${field}.status`, { exitCode })
  }
  if (exitCode === 0) {
    checkFields(cross, ['status', 'bothSocketsOpen', 'sameAccount'], field, exitCode, input)
    if (failedGateways.size !== 0) {
      fail('PREFLIGHT_REPORT_MISMATCH', 'gateways', { exitCode })
    }
    if (cross.status !== 'passed' || cross.bothSocketsOpen !== true || cross.sameAccount !== true) {
      fail('PREFLIGHT_REPORT_MISMATCH', field, { exitCode })
    }
    return
  }
  if (cross.status !== 'failed' || !CROSS_GATEWAY_FAILURE_CODES.has(cross.code)) {
    fail('PREFLIGHT_REPORT_MISMATCH', field, { exitCode })
  }
  if (cross.code === 'ACCOUNT_MISMATCH') {
    checkFields(cross, ['status', 'code', 'failedGateways'], field, exitCode, input)
    if (failedGateways.size !== 0 ||
        (cross.failedGateways !== undefined &&
          (!Array.isArray(cross.failedGateways) || cross.failedGateways.length !== 0))) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${field}.failedGateways`, { exitCode })
    }
    return
  }
  checkFields(cross, ['status', 'code', 'failedGateways'], field, exitCode, input)
  const reported = cross.failedGateways
  if (failedGateways.size === 0 || !Array.isArray(reported) || reported.length !== failedGateways.size) {
    fail('PREFLIGHT_REPORT_MISMATCH', `${field}.failedGateways`, { exitCode })
  }
  const seen = new Set()
  for (const entry of reported) {
    if (!isPlainObject(entry)) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${field}.failedGateways`, { exitCode })
    }
    checkFields(entry, ['gateway', 'step'], `${field}.failedGateways`, exitCode, input)
    if (!failedGateways.has(entry.gateway) || seen.has(entry.gateway) ||
        entry.step !== failedGateways.get(entry.gateway)) {
      fail('PREFLIGHT_REPORT_MISMATCH', `${field}.failedGateways`, { exitCode })
    }
    seen.add(entry.gateway)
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
  if (containsPassword(JSON.stringify(report), passwordVariants(input.credentials.password))) {
    fail('PREFLIGHT_REPORT_INVALID', 'report', { exitCode })
  }
  if (hasCredentialField(report)) {
    fail('PREFLIGHT_REPORT_INVALID', 'report', { exitCode })
  }
  const expectedStatus = Object.entries(PREFLIGHT_EXIT_CODES).find(([, code]) => code === exitCode)?.[0]
  if (report.status !== expectedStatus) {
    fail('PREFLIGHT_REPORT_MISMATCH', 'status', { exitCode })
  }
  if (exitCode === 0 || exitCode === 1) {
    checkFields(report, REPORT_FIELDS, 'report', exitCode, input)
    if (report.roomId !== input.roomId) {
      fail('PREFLIGHT_REPORT_MISMATCH', 'roomId', { exitCode })
    }
    if (report.revision !== input.revision) {
      fail('PREFLIGHT_REPORT_MISMATCH', 'revision', { exitCode })
    }
    if (report.identitySource !== undefined && report.identitySource !== 'operator') {
      fail('PREFLIGHT_REPORT_MISMATCH', 'identitySource', { exitCode })
    }
    if (report.elapsedMs !== undefined &&
        (typeof report.elapsedMs !== 'number' || !Number.isFinite(report.elapsedMs) || report.elapsedMs < 0)) {
      fail('PREFLIGHT_REPORT_MISMATCH', 'elapsedMs', { exitCode })
    }
    const failedGateways = parseGatewayRows(report, exitCode, input)
    validateCrossGatewaySubscription(report, exitCode, failedGateways, input)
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
  const variants = passwordVariants(input.credentials.password)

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
      if (containsPassword(stdout, variants) || containsPassword(stderr, variants)) {
        reject(new PreflightRunError('PREFLIGHT_REPORT_INVALID', { field: 'output', exitCode }))
        return
      }
      if (typeof stderr === 'string' && stderr.includes(input.credentials.username)) {
        reject(new PreflightRunError('PREFLIGHT_REPORT_INVALID', { field: 'output', exitCode }))
        return
      }
      if (!Object.values(PREFLIGHT_EXIT_CODES).includes(exitCode)) {
        reject(new PreflightRunError('PREFLIGHT_UNEXPECTED_EXIT', { exitCode }))
        return
      }
      let report
      try {
        report = parseReport(stdout, exitCode, input)
        if (containsPassword(JSON.stringify(report), variants)) {
          reject(new PreflightRunError('PREFLIGHT_REPORT_INVALID', { field: 'report', exitCode }))
          return
        }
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
