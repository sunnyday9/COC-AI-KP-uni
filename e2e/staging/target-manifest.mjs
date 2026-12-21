// Versioned StagingTopology target manifest for the distributed runner.
// This module validates offline-checkable declarations only. It does not prove
// that the target is dedicated, non-production, or owned by this run. Later
// units must resolve secret references through the staging secret store, verify
// TLS and replica identity/revision against the deployment controller, and
// confirm placement and telemetry before sending traffic.
import { createHash } from 'node:crypto'
import { readFile as readFileDefault } from 'node:fs/promises'
import path from 'node:path'

import { STORY_OBJECT_PREFIX_PATTERN } from '../../shared/constants/storyObjectPrefix.ts'

export const TARGET_MANIFEST_VERSION = 1
export const TARGET_APPROVAL_ENV = 'STAGING_TARGET_APPROVED'
export const TARGET_MANIFEST_ENV = 'STAGING_TARGET_MANIFEST'
export const REFERENCE_TARGET_LEASE_MS = 15000
export const TARGET_ROLES = Object.freeze({
  gateway: 'gateway',
  roomWorker: 'room-worker',
  preparationWorker: 'preparation-worker',
})
export const REFERENCE_TARGET_TOPOLOGY = Object.freeze({
  gateways: 6,
  roomWorkers: 5,
  preparationWorkers: 2,
})

const GIB = 1024 ** 3
export const REFERENCE_TARGET_RESOURCES = Object.freeze({
  gateway: Object.freeze({ cpuMillis: 2000, memoryBytes: 4 * GIB }),
  roomWorker: Object.freeze({ cpuMillis: 4000, memoryBytes: 8 * GIB }),
  preparationWorker: Object.freeze({ cpuMillis: 4000, memoryBytes: 8 * GIB }),
})

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SHA_PATTERN = /^[0-9a-f]{40}$/
const HASH_PATTERN = /^sha256:[0-9a-f]{64}$/
const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/
const SECRET_REF_PATTERN = /^secret:\/\/[a-z0-9][a-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})+$/
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const DATABASE_IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
const REGION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const TOP_LEVEL_FIELDS = [
  'schemaVersion', 'runId', 'deploymentSha', 'leaseMs', 'seed', 'boundary', 'secrets',
  'gateways', 'roomWorkers', 'preparationWorkers', 'database', 'objectStorage',
  'controller', 'telemetry', 'cleanup', 'placementPolicy', 'manifestHash',
]

export class TargetManifestError extends Error {
  constructor(code, field = null, detail = null) {
    const location = field ? ` at ${field}` : ''
    super(detail ? `${code}${location}: ${detail}` : `${code}${location}`)
    this.name = 'TargetManifestError'
    this.code = code
    this.field = field || null
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function fail(code, field = null, detail = null) {
  throw new TargetManifestError(code, field, detail)
}

function joinField(prefix, key) {
  return prefix ? `${prefix}.${key}` : key
}

function checkObject(value, field, required, optional = []) {
  if (!isPlainObject(value)) fail('INVALID_TYPE', field)
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      const safeKey = /^[A-Za-z0-9_]{1,64}$/.test(key) ? key : '<unknown>'
      fail('UNKNOWN_FIELD', joinField(field, safeKey))
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail('MISSING_FIELD', joinField(field, key))
  }
  return value
}

function expectString(value, field, pattern) {
  if (typeof value !== 'string' || !pattern.test(value)) fail('INVALID_VALUE', field)
  return value
}

function expectInteger(value, field, min, max) {
  if (!Number.isSafeInteger(value) || value < min || value > max) fail('INVALID_VALUE', field)
  return value
}

function checkSecretRef(value, field) {
  if (typeof value !== 'string' || !SECRET_REF_PATTERN.test(value)) fail('INVALID_SECRET_REF', field)
  return value
}

function parseIpv6Groups(host) {
  let canonical
  try {
    canonical = new URL(`https://[${host}]`).hostname.slice(1, -1)
  } catch {
    return null
  }
  const halves = canonical.split('::')
  if (halves.length > 2) return null
  let parts
  if (halves.length === 1) {
    parts = halves[0] ? halves[0].split(':') : []
    if (parts.length !== 8) return null
  } else {
    const left = halves[0] ? halves[0].split(':') : []
    const right = halves[1] ? halves[1].split(':') : []
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    parts = [...left, ...Array(missing).fill('0'), ...right]
  }
  const groups = parts.map((part) => parseInt(part, 16))
  return groups.every((group) => Number.isInteger(group) && group >= 0 && group <= 0xffff) ? groups : null
}

function isLocalhostHostname(host) {
  return host === 'localhost' || host.endsWith('.localhost') ||
    host === 'localhost.localdomain' || host.endsWith('.localhost.localdomain')
}

function isLoopbackOrTransitionIpv6(groups) {
  const [g0, g1, g2, g3, g4, g5, g6, g7] = groups
  if (g0 === 0x0064 && g1 === 0xff9b) return true
  if (g0 === 0x2002) return true
  if (g0 === 0x2001 && g1 === 0) return true
  if (g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0xffff && g5 === 0) return true
  const lowFiveZero = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0
  if (lowFiveZero && g5 === 0) {
    if (g6 === 0 && (g7 === 0 || g7 === 1)) return true
    if ((g6 & 0xff00) === 0x7f00) return true
  }
  if (lowFiveZero && g5 === 0xffff) {
    return (g6 & 0xff00) === 0x7f00 || (g6 === 0 && g7 === 0)
  }
  return false
}

function isLoopbackHost(hostname) {
  let host = String(hostname).toLowerCase()
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  host = host.replace(/\.+$/, '')
  if (!host) return false
  if (isLocalhostHostname(host)) return true
  if (host.includes(':')) {
    const groups = parseIpv6Groups(host)
    return groups !== null && isLoopbackOrTransitionIpv6(groups)
  }
  let canonical = host
  try {
    canonical = new URL('https://' + host).hostname.toLowerCase().replace(/\.+$/, '')
  } catch {
    return false
  }
  if (isLocalhostHostname(canonical)) return true
  const octets = canonical.split('.')
  if (octets.length !== 4 || !octets.every((part) => /^\d{1,3}$/.test(part))) return false
  const numbers = octets.map(Number)
  if (numbers.some((value) => value > 255)) return false
  return numbers[0] === 127 || numbers.every((value) => value === 0)
}

function checkHost(value, field) {
  if (typeof value !== 'string') fail('INVALID_VALUE', field)
  if (isLoopbackHost(value)) fail('LOOPBACK_TARGET', field)
  if (!HOST_PATTERN.test(value)) fail('INVALID_VALUE', field)
  return value
}

function checkHttpsEndpoint(value, field, { originOnly = false } = {}) {
  if (typeof value !== 'string' || value.length > 2048) fail('INVALID_VALUE', field)
  let parsed
  try {
    parsed = new URL(value)
  } catch {
    fail('INVALID_VALUE', field)
  }
  if (parsed.protocol !== 'https:') fail('INSECURE_ENDPOINT', field, 'HTTPS is required')
  if (parsed.username || parsed.password) fail('CREDENTIALS_IN_URL', field)
  if (parsed.search || parsed.hash) fail('INVALID_VALUE', field)
  if (isLoopbackHost(parsed.hostname)) fail('LOOPBACK_TARGET', field)
  if (originOnly && value !== parsed.origin) fail('INVALID_VALUE', field, 'expected canonical HTTPS origin')
  return parsed
}

function canonicalOriginKey(parsed) {
  const hostname = parsed.hostname.toLowerCase().replace(/\.+$/, '')
  return `${parsed.protocol}//${hostname}${parsed.port ? `:${parsed.port}` : ''}`
}

function validateBoundary(value) {
  checkObject(value, 'boundary', ['environment', 'production', 'dedicated'])
  if (value.environment !== 'staging') fail('NON_STAGING_BOUNDARY', 'boundary.environment')
  if (value.production !== false) fail('NON_STAGING_BOUNDARY', 'boundary.production')
  if (value.dedicated !== true) fail('NON_STAGING_BOUNDARY', 'boundary.dedicated')
}

function validateResources(value, field, expected) {
  checkObject(value, field, ['cpuMillis', 'memoryBytes'])
  expectInteger(value.cpuMillis, `${field}.cpuMillis`, 1, Number.MAX_SAFE_INTEGER)
  expectInteger(value.memoryBytes, `${field}.memoryBytes`, 1, Number.MAX_SAFE_INTEGER)
  if (value.cpuMillis !== expected.cpuMillis || value.memoryBytes !== expected.memoryBytes) {
    fail('INVALID_RESOURCES', field,
      `expected cpuMillis ${expected.cpuMillis} and memoryBytes ${expected.memoryBytes}`)
  }
}

function expectReplicaCount(value, field, expected) {
  if (!Array.isArray(value)) fail('INVALID_TYPE', field)
  if (value.length !== expected) fail('INVALID_REPLICA_COUNT', field, `expected ${expected}`)
  return value
}

function validateReplica(value, field, role, resources, requiredExtras, optionalExtras = []) {
  checkObject(value, field, ['replicaId', 'instanceId', 'role', 'revision', 'resources', ...requiredExtras], optionalExtras)
  expectString(value.replicaId, `${field}.replicaId`, ID_PATTERN)
  expectString(value.instanceId, `${field}.instanceId`, ID_PATTERN)
  if (value.role !== role) fail('INVALID_ROLE', `${field}.role`)
  expectString(value.revision, `${field}.revision`, SHA_PATTERN)
  validateResources(value.resources, `${field}.resources`, resources)
}

function validateDatabase(value) {
  checkObject(value, 'database', ['host', 'port', 'name', 'role', 'sslMode', 'credentialsSecretRef'], ['caSecretRef'])
  checkHost(value.host, 'database.host')
  expectInteger(value.port, 'database.port', 1, 65535)
  expectString(value.name, 'database.name', DATABASE_IDENTIFIER_PATTERN)
  expectString(value.role, 'database.role', DATABASE_IDENTIFIER_PATTERN)
  if (value.sslMode !== 'verify-full') fail('INVALID_TLS_MODE', 'database.sslMode')
  checkSecretRef(value.credentialsSecretRef, 'database.credentialsSecretRef')
  if (Object.hasOwn(value, 'caSecretRef')) checkSecretRef(value.caSecretRef, 'database.caSecretRef')
}

function validateObjectStorage(value) {
  checkObject(value, 'objectStorage',
    ['endpoint', 'region', 'bucket', 'forcePathStyle', 'credentialsSecretRef'], ['caSecretRef'])
  checkHttpsEndpoint(value.endpoint, 'objectStorage.endpoint', { originOnly: true })
  expectString(value.region, 'objectStorage.region', REGION_PATTERN)
  expectString(value.bucket, 'objectStorage.bucket', BUCKET_PATTERN)
  if (value.forcePathStyle !== true) fail('INVALID_VALUE', 'objectStorage.forcePathStyle')
  checkSecretRef(value.credentialsSecretRef, 'objectStorage.credentialsSecretRef')
  if (Object.hasOwn(value, 'caSecretRef')) checkSecretRef(value.caSecretRef, 'objectStorage.caSecretRef')
}

function validateHttpsService(value, field) {
  checkObject(value, field, ['endpoint', 'credentialsSecretRef'], ['caSecretRef'])
  checkHttpsEndpoint(value.endpoint, `${field}.endpoint`)
  checkSecretRef(value.credentialsSecretRef, `${field}.credentialsSecretRef`)
  if (Object.hasOwn(value, 'caSecretRef')) checkSecretRef(value.caSecretRef, `${field}.caSecretRef`)
}

function validateCleanup(value) {
  checkObject(value, 'cleanup', ['strategy', 'objectPrefix', 'verifyEmpty'])
  if (value.strategy !== 'delete-owned-staging-resources') fail('INVALID_VALUE', 'cleanup.strategy')
  if (typeof value.objectPrefix !== 'string' || !STORY_OBJECT_PREFIX_PATTERN.test(value.objectPrefix)) {
    fail('INVALID_VALUE', 'cleanup.objectPrefix')
  }
  if (value.verifyEmpty !== true) fail('INVALID_VALUE', 'cleanup.verifyEmpty')
}

function validatePlacementPolicy(value) {
  checkObject(value, 'placementPolicy', ['multiplayerAcrossGateways', 'maxRoomSubscriptionsPerGateway'])
  if (value.multiplayerAcrossGateways !== true) fail('INVALID_VALUE', 'placementPolicy.multiplayerAcrossGateways')
  if (value.maxRoomSubscriptionsPerGateway !== 1024) {
    fail('INVALID_VALUE', 'placementPolicy.maxRoomSubscriptionsPerGateway')
  }
}

export function canonicalJson(value) {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) fail('INVALID_VALUE', null, 'non-finite number')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']'
  if (isPlainObject(value)) {
    return '{' + Object.keys(value).sort()
      .map((key) => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}'
  }
  fail('INVALID_VALUE', null, 'non-JSON value')
}

export function computeManifestHash(manifest) {
  if (!isPlainObject(manifest)) fail('INVALID_TYPE', null)
  const { manifestHash: _discarded, ...body } = manifest
  return 'sha256:' + createHash('sha256').update(canonicalJson(body)).digest('hex')
}

export function sealTargetManifest(manifest) {
  if (!isPlainObject(manifest)) fail('INVALID_TYPE', null)
  const { manifestHash: _discarded, ...body } = manifest
  const cloned = JSON.parse(JSON.stringify(body))
  return { ...cloned, manifestHash: computeManifestHash(cloned) }
}

function validateManifestFields(manifest) {
  if (!isPlainObject(manifest)) fail('INVALID_TYPE', null)
  if (!Object.hasOwn(manifest, 'schemaVersion')) fail('MISSING_FIELD', 'schemaVersion')
  if (manifest.schemaVersion !== TARGET_MANIFEST_VERSION) fail('UNSUPPORTED_VERSION', 'schemaVersion')
  checkObject(manifest, '', TOP_LEVEL_FIELDS)
  expectString(manifest.runId, 'runId', ID_PATTERN)
  expectString(manifest.deploymentSha, 'deploymentSha', SHA_PATTERN)
  if (/^0{40}$/.test(manifest.deploymentSha)) fail('INVALID_VALUE', 'deploymentSha')
  if (manifest.leaseMs !== REFERENCE_TARGET_LEASE_MS) fail('INVALID_LEASE', 'leaseMs')
  expectInteger(manifest.seed, 'seed', 0, 2 ** 32 - 1)
  validateBoundary(manifest.boundary)
  checkObject(manifest.secrets, 'secrets', ['jwtSecretRef'], ['faultRelaySecretRef'])
  checkSecretRef(manifest.secrets.jwtSecretRef, 'secrets.jwtSecretRef')
  if (Object.hasOwn(manifest.secrets, 'faultRelaySecretRef')) {
    checkSecretRef(manifest.secrets.faultRelaySecretRef, 'secrets.faultRelaySecretRef')
  }

  const replicaIds = new Set()
  const instanceIds = new Set()
  const gatewayOrigins = new Set()
  const metricsTokenRefs = new Set()
  const unique = (value, field, seen, code) => {
    if (seen.has(value)) fail(code, field)
    seen.add(value)
  }

  expectReplicaCount(manifest.gateways, 'gateways', REFERENCE_TARGET_TOPOLOGY.gateways)
  manifest.gateways.forEach((replica, index) => {
    const field = `gateways[${index}]`
    validateReplica(replica, field, TARGET_ROLES.gateway, REFERENCE_TARGET_RESOURCES.gateway,
      ['origin'], ['caSecretRef'])
    unique(replica.replicaId, joinField(field, 'replicaId'), replicaIds, 'DUPLICATE_REPLICA_ID')
    unique(replica.instanceId, joinField(field, 'instanceId'), instanceIds, 'DUPLICATE_INSTANCE_ID')
    if (replica.revision !== manifest.deploymentSha) fail('SHA_MISMATCH', `${field}.revision`)
    const origin = checkHttpsEndpoint(replica.origin, `${field}.origin`, { originOnly: true })
    unique(canonicalOriginKey(origin), `${field}.origin`, gatewayOrigins, 'DUPLICATE_ORIGIN')
    if (Object.hasOwn(replica, 'caSecretRef')) checkSecretRef(replica.caSecretRef, `${field}.caSecretRef`)
  })

  expectReplicaCount(manifest.roomWorkers, 'roomWorkers', REFERENCE_TARGET_TOPOLOGY.roomWorkers)
  manifest.roomWorkers.forEach((replica, index) => {
    const field = `roomWorkers[${index}]`
    validateReplica(replica, field, TARGET_ROLES.roomWorker, REFERENCE_TARGET_RESOURCES.roomWorker,
      ['host', 'metricsTokenSecretRef'])
    unique(replica.replicaId, `${field}.replicaId`, replicaIds, 'DUPLICATE_REPLICA_ID')
    unique(replica.instanceId, `${field}.instanceId`, instanceIds, 'DUPLICATE_INSTANCE_ID')
    if (replica.revision !== manifest.deploymentSha) fail('SHA_MISMATCH', `${field}.revision`)
    checkHost(replica.host, `${field}.host`)
    checkSecretRef(replica.metricsTokenSecretRef, `${field}.metricsTokenSecretRef`)
    unique(replica.metricsTokenSecretRef, `${field}.metricsTokenSecretRef`, metricsTokenRefs,
      'DUPLICATE_METRICS_SECRET_REF')
  })

  expectReplicaCount(manifest.preparationWorkers, 'preparationWorkers', REFERENCE_TARGET_TOPOLOGY.preparationWorkers)
  manifest.preparationWorkers.forEach((replica, index) => {
    const field = `preparationWorkers[${index}]`
    validateReplica(replica, field, TARGET_ROLES.preparationWorker,
      REFERENCE_TARGET_RESOURCES.preparationWorker, ['host'])
    unique(replica.replicaId, `${field}.replicaId`, replicaIds, 'DUPLICATE_REPLICA_ID')
    unique(replica.instanceId, `${field}.instanceId`, instanceIds, 'DUPLICATE_INSTANCE_ID')
    if (replica.revision !== manifest.deploymentSha) fail('SHA_MISMATCH', `${field}.revision`)
    checkHost(replica.host, `${field}.host`)
  })

  validateDatabase(manifest.database)
  validateObjectStorage(manifest.objectStorage)
  validateHttpsService(manifest.controller, 'controller')
  validateHttpsService(manifest.telemetry, 'telemetry')
  validateCleanup(manifest.cleanup)
  validatePlacementPolicy(manifest.placementPolicy)

  if (typeof manifest.manifestHash !== 'string' || !HASH_PATTERN.test(manifest.manifestHash)) {
    fail('INVALID_MANIFEST_HASH', 'manifestHash')
  }
}

export function validateTargetManifest(input) {
  validateManifestFields(input)
  const manifestHash = computeManifestHash(input)
  if (input.manifestHash !== manifestHash) fail('MANIFEST_HASH_MISMATCH', 'manifestHash')
  return { manifest: structuredClone(input), manifestHash }
}

export function parseTargetManifestText(text) {
  if (typeof text !== 'string') fail('MANIFEST_JSON_INVALID', null)
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    fail('MANIFEST_JSON_INVALID', null)
  }
  return validateTargetManifest(parsed)
}

export function assertTargetApproval(env = process.env) {
  if (env?.[TARGET_APPROVAL_ENV] !== '1') fail('TARGET_NOT_APPROVED', TARGET_APPROVAL_ENV)
}

export async function loadTargetManifest({ env = process.env, readFile = readFileDefault } = {}) {
  assertTargetApproval(env)
  const source = env?.[TARGET_MANIFEST_ENV]
  if (typeof source !== 'string' || !source.trim()) fail('MANIFEST_PATH_REQUIRED', TARGET_MANIFEST_ENV)
  const sourcePath = path.resolve(source)
  let text
  try {
    text = await readFile(sourcePath, 'utf8')
  } catch {
    fail('MANIFEST_READ_FAILED', TARGET_MANIFEST_ENV)
  }
  return { ...parseTargetManifestText(text), sourcePath }
}
