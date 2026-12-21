// Target PostgreSQL/S3 dependency configuration, fixture ownership proof, seed
// and scoped cleanup for the distributed runner. Secret values come only from
// an explicit secret store resolver; errors and proofs never include them.
import { X509Certificate } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import tls from 'node:tls'
import { STORY_OBJECT_PREFIX_PATTERN } from '../../shared/constants/storyObjectPrefix.ts'
import { seedAccounts, seedRooms } from './fixtures.mjs'
import { computeManifestHash, validateTargetManifest, TargetManifestError } from './target-manifest.mjs'

const require = createRequire(import.meta.url)
const { Pool } = require('pg')
const {
  S3Client, HeadBucketCommand, GetBucketLocationCommand, ListObjectsV2Command, DeleteObjectsCommand,
} = require('@aws-sdk/client-s3')

export const TARGET_DEPENDENCY_VERSION = 1
export const TARGET_FIXTURE_CONFIRMATION_KIND = 'aikp-staging-fixture-confirmation'
export const TARGET_FIXTURE_PROOF_KIND = 'aikp-staging-target-fixture-proof'
export const TARGET_FIXTURE_CONFIRMATION_PATH = '/v1/staging-fixture/confirm'

const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const SECRET_REF_PATTERN = /^secret:\/\/[a-z0-9][a-z0-9._-]{0,63}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,127})+$/
const HOST_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9.-]{0,251}[A-Za-z0-9])?$/
const IDENTIFIER_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,62}$/
const BUCKET_PATTERN = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/
const REGION_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
const SYSTEM_IDENTIFIER_PATTERN = /^[0-9]{1,30}$/
const REQUIRED_TABLES = [
  'users', 'settings', 'story_catalog', 'characters', 'rooms', 'room_members',
  'story_preparation_jobs', 'story_preparation_revisions', 'story_preparation_uploads',
]
const CLEANUP_TABLES = [
  'room_actions', 'room_event_outbox', 'room_events', 'room_turns', 'room_transcript',
  'room_gateway_presence', 'room_members', 'rooms', 'characters',
  'story_preparation_uploads', 'story_preparation_revisions', 'story_preparation_jobs',
  'story_preparation_dispatch', 'story_catalog', 'settings', 'users',
]

export class TargetDependencyError extends Error {
  constructor(code, field = null, detail = null) {
    const location = field ? ` at ${field}` : ''
    super(detail ? `${code}${location}: ${detail}` : `${code}${location}`)
    this.name = 'TargetDependencyError'
    this.code = code
    this.field = field || null
  }
}

const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function fail(code, field = null, detail = null) {
  throw new TargetDependencyError(code, field, detail)
}

function checkObject(value, field, required, optional = []) {
  if (!isPlainObject(value)) fail('INVALID_TYPE', field)
  const allowed = new Set([...required, ...optional])
  for (const key of Object.keys(value)) {
    if (!allowed.has(key)) {
      const safeKey = /^[A-Za-z0-9_]{1,64}$/.test(key) ? key : '<unknown>'
      fail('UNKNOWN_FIELD', field ? `${field}.${safeKey}` : safeKey)
    }
  }
  for (const key of required) {
    if (!Object.hasOwn(value, key)) fail('MISSING_FIELD', field ? `${field}.${key}` : key)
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

function expectBoolean(value, field, expected) {
  if (value !== expected) fail('INVALID_VALUE', field)
}

function checkAborted(signal, stage) {
  if (signal?.aborted) fail('ABORTED', null, stage)
}

function errorCode(error, stage = null) {
  if (error instanceof TargetDependencyError) return error.code
  if (error?.name === 'AbortError' || error?.code === 'ABORT_ERR') return 'ABORTED'
  if (typeof error?.code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(error.code)) return error.code
  if (stage === 'seed') return 'SEED_FAILED'
  if (stage === 'cleanup') return 'CLEANUP_FAILED'
  return 'TARGET_DEPENDENCY_FAILED'
}

function errorInfo(error, stage) {
  const info = { stage, code: errorCode(error, stage) }
  if (error instanceof TargetDependencyError && error.field) info.field = error.field
  return info
}

function parseSecretJson(text, field) {
  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    fail('SECRET_VALUE_INVALID', field)
  }
  if (!isPlainObject(parsed)) fail('SECRET_VALUE_INVALID', field)
  return parsed
}

function validateCertificatePem(text, field) {
  if (typeof text !== 'string') fail('INVALID_CA_CERTIFICATE', field)
  const blocks = text.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g) ?? []
  if (!blocks.length) fail('INVALID_CA_CERTIFICATE', field)
  for (const block of blocks) {
    let certificate
    try {
      certificate = new X509Certificate(block)
    } catch {
      fail('INVALID_CA_CERTIFICATE', field)
    }
    if (!certificate.ca) fail('INVALID_CA_CERTIFICATE', field)
  }
  return blocks.join('\n') + '\n'
}

function parseDatabaseCredentials(text, manifest) {
  const value = parseSecretJson(text, 'database.credentialsSecretRef')
  checkObject(value, 'database.credentialsSecretRef', ['password'], ['username'])
  if (typeof value.password !== 'string' || !value.password.length) {
    fail('SECRET_VALUE_INVALID', 'database.credentialsSecretRef')
  }
  if (Object.hasOwn(value, 'username') && value.username !== manifest.database.role) {
    fail('CREDENTIAL_IDENTITY_MISMATCH', 'database.credentialsSecretRef')
  }
  return { password: value.password }
}

function parseObjectStorageCredentials(text) {
  const value = parseSecretJson(text, 'objectStorage.credentialsSecretRef')
  checkObject(value, 'objectStorage.credentialsSecretRef',
    ['accessKeyId', 'secretAccessKey'], ['sessionToken'])
  for (const key of ['accessKeyId', 'secretAccessKey']) {
    if (typeof value[key] !== 'string' || !value[key].length) {
      fail('SECRET_VALUE_INVALID', `objectStorage.credentialsSecretRef.${key}`)
    }
  }
  if (Object.hasOwn(value, 'sessionToken') &&
      (typeof value.sessionToken !== 'string' || !value.sessionToken.length)) {
    fail('SECRET_VALUE_INVALID', 'objectStorage.credentialsSecretRef.sessionToken')
  }
  return {
    accessKeyId: value.accessKeyId,
    secretAccessKey: value.secretAccessKey,
    ...(Object.hasOwn(value, 'sessionToken') ? { sessionToken: value.sessionToken } : {}),
  }
}

function parseControllerCredentials(text) {
  const value = parseSecretJson(text, 'controller.credentialsSecretRef')
  checkObject(value, 'controller.credentialsSecretRef', ['token'])
  if (typeof value.token !== 'string' || !value.token.length) {
    fail('SECRET_VALUE_INVALID', 'controller.credentialsSecretRef')
  }
  return { token: value.token }
}

export function createTargetSecretResolver(secretStore) {
  const resolveRef = typeof secretStore === 'function'
    ? secretStore
    : typeof secretStore?.resolve === 'function'
      ? (ref) => secretStore.resolve(ref)
      : null
  if (!resolveRef) fail('SECRET_STORE_REQUIRED', 'secretStore')
  return async (ref, field) => {
    if (typeof ref !== 'string' || !SECRET_REF_PATTERN.test(ref)) fail('INVALID_SECRET_REF', field)
    let value
    try {
      value = await resolveRef(ref)
    } catch (error) {
      if (error instanceof TargetDependencyError) throw error
      fail('SECRET_RESOLUTION_FAILED', field)
    }
    if (typeof value !== 'string' || !value.length) fail('SECRET_RESOLUTION_FAILED', field)
    return value
  }
}

export async function resolveTargetDependencySecrets({ manifest, secretStore }) {
  if (!isPlainObject(manifest) || !isPlainObject(manifest.database) || !isPlainObject(manifest.objectStorage) ||
      !isPlainObject(manifest.controller)) {
    fail('INVALID_MANIFEST')
  }
  const resolve = createTargetSecretResolver(secretStore)
  const readCa = async (ref, field) => {
    if (ref === undefined) return undefined
    return validateCertificatePem(await resolve(ref, field), field)
  }
  return {
    database: {
      ...parseDatabaseCredentials(
        await resolve(manifest.database.credentialsSecretRef, 'database.credentialsSecretRef'), manifest),
      caPem: await readCa(manifest.database.caSecretRef, 'database.caSecretRef'),
    },
    objectStorage: {
      ...parseObjectStorageCredentials(
        await resolve(manifest.objectStorage.credentialsSecretRef, 'objectStorage.credentialsSecretRef')),
      caPem: await readCa(manifest.objectStorage.caSecretRef, 'objectStorage.caSecretRef'),
    },
    controller: {
      ...parseControllerCredentials(
        await resolve(manifest.controller.credentialsSecretRef, 'controller.credentialsSecretRef')),
      caPem: await readCa(manifest.controller.caSecretRef, 'controller.caSecretRef'),
    },
  }
}

export function buildTargetDatabaseConfig(database, secrets) {
  checkObject(database, 'database',
    ['host', 'port', 'name', 'role', 'sslMode', 'credentialsSecretRef'], ['caSecretRef'])
  if (database.sslMode !== 'verify-full') fail('INVALID_TLS_MODE', 'database.sslMode')
  expectString(database.host, 'database.host', HOST_PATTERN)
  expectInteger(database.port, 'database.port', 1, 65535)
  expectString(database.name, 'database.name', IDENTIFIER_PATTERN)
  expectString(database.role, 'database.role', IDENTIFIER_PATTERN)
  if (typeof secrets?.password !== 'string' || !secrets.password.length) {
    fail('SECRET_VALUE_INVALID', 'database.credentialsSecretRef')
  }
  const ssl = { rejectUnauthorized: true, checkServerIdentity: tls.checkServerIdentity }
  if (secrets.caPem !== undefined) ssl.ca = validateCertificatePem(secrets.caPem, 'database.caSecretRef')
  return {
    host: database.host,
    port: database.port,
    database: database.name,
    user: database.role,
    password: secrets.password,
    application_name: 'staging-target-fixture',
    max: 2,
    connectionTimeoutMillis: 10000,
    statement_timeout: 30000,
    ssl,
  }
}

export function buildTargetObjectStorageConfig(objectStorage, secrets) {
  checkObject(objectStorage, 'objectStorage',
    ['endpoint', 'region', 'bucket', 'forcePathStyle', 'credentialsSecretRef'], ['caSecretRef'])
  let endpoint
  try {
    endpoint = new URL(objectStorage.endpoint)
  } catch {
    fail('INVALID_VALUE', 'objectStorage.endpoint')
  }
  if (endpoint.protocol !== 'https:') fail('INSECURE_ENDPOINT', 'objectStorage.endpoint')
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash ||
      endpoint.pathname !== '/' || objectStorage.endpoint !== endpoint.origin) {
    fail('INVALID_VALUE', 'objectStorage.endpoint')
  }
  expectString(objectStorage.region, 'objectStorage.region', REGION_PATTERN)
  expectString(objectStorage.bucket, 'objectStorage.bucket', BUCKET_PATTERN)
  expectBoolean(objectStorage.forcePathStyle, 'objectStorage.forcePathStyle', true)
  if (!isPlainObject(secrets) || typeof secrets.accessKeyId !== 'string' ||
      typeof secrets.secretAccessKey !== 'string' || !secrets.accessKeyId || !secrets.secretAccessKey) {
    fail('SECRET_VALUE_INVALID', 'objectStorage.credentialsSecretRef')
  }
  const ca = secrets.caPem !== undefined
    ? validateCertificatePem(secrets.caPem, 'objectStorage.caSecretRef') : undefined
  const credentials = {
    accessKeyId: secrets.accessKeyId,
    secretAccessKey: secrets.secretAccessKey,
    ...(secrets.sessionToken !== undefined ? { sessionToken: secrets.sessionToken } : {}),
  }
  const agentOptions = { rejectUnauthorized: true, keepAlive: true }
  if (ca) agentOptions.ca = ca
  return {
    bucket: objectStorage.bucket,
    region: objectStorage.region,
    endpoint: endpoint.origin,
    forcePathStyle: true,
    tls: { rejectUnauthorized: true, ...(ca ? { ca } : {}) },
    clientConfig: {
      region: objectStorage.region,
      endpoint: endpoint.origin,
      forcePathStyle: true,
      credentials,
      requestHandler: { httpsAgent: new https.Agent(agentOptions) },
      maxAttempts: 1,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
    },
  }
}

export function validateFixtureConfirmation(manifest, confirmation, window = {}) {
  if (manifest?.boundary?.environment !== 'staging' || manifest.boundary.production !== false ||
      manifest.boundary.dedicated !== true) {
    fail('NON_STAGING_BOUNDARY', 'manifest.boundary')
  }
  checkObject(confirmation, 'confirmation', [
    'schemaVersion', 'kind', 'runId', 'manifestHash', 'deploymentSha', 'boundary',
    'fixtureId', 'database', 'objectStorage', 'cleanupAuthorization', 'confirmedAt',
  ])
  if (confirmation.schemaVersion !== TARGET_DEPENDENCY_VERSION) {
    fail('UNSUPPORTED_VERSION', 'confirmation.schemaVersion')
  }
  if (confirmation.kind !== TARGET_FIXTURE_CONFIRMATION_KIND) fail('INVALID_VALUE', 'confirmation.kind')
  if (confirmation.runId !== manifest.runId) fail('FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.runId')
  if (confirmation.manifestHash !== manifest.manifestHash) {
    fail('FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.manifestHash')
  }
  if (confirmation.deploymentSha !== manifest.deploymentSha) {
    fail('FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.deploymentSha')
  }
  checkObject(confirmation.boundary, 'confirmation.boundary', ['environment', 'production', 'dedicated'])
  if (confirmation.boundary.environment !== 'staging') {
    fail('NON_STAGING_BOUNDARY', 'confirmation.boundary.environment')
  }
  expectBoolean(confirmation.boundary.production, 'confirmation.boundary.production', false)
  expectBoolean(confirmation.boundary.dedicated, 'confirmation.boundary.dedicated', true)
  expectString(confirmation.fixtureId, 'confirmation.fixtureId', ID_PATTERN)
  const confirmedAtMs = typeof confirmation.confirmedAt === 'string'
    ? Date.parse(confirmation.confirmedAt) : NaN
  if (Number.isNaN(confirmedAtMs)) fail('INVALID_VALUE', 'confirmation.confirmedAt')
  const requestedAtMs = typeof window?.requestedAt === 'string' ? Date.parse(window.requestedAt) : NaN
  const receivedAtMs = typeof window?.receivedAt === 'string' ? Date.parse(window.receivedAt) : NaN
  if (window?.requestedAt !== undefined || window?.receivedAt !== undefined) {
    if (Number.isNaN(requestedAtMs) || Number.isNaN(receivedAtMs) || requestedAtMs > receivedAtMs ||
        confirmedAtMs < requestedAtMs || confirmedAtMs > receivedAtMs) {
      fail('FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.confirmedAt')
    }
  }

  checkObject(confirmation.database, 'confirmation.database',
    ['host', 'port', 'name', 'role', 'databaseOid', 'roleOid', 'serverVersionNum'], ['systemIdentifier'])
  for (const key of ['host', 'port', 'name', 'role']) {
    if (confirmation.database[key] !== manifest.database[key]) {
      fail('FIXTURE_CONFIRMATION_MISMATCH', `confirmation.database.${key}`)
    }
  }
  expectInteger(confirmation.database.databaseOid, 'confirmation.database.databaseOid', 1, Number.MAX_SAFE_INTEGER)
  expectInteger(confirmation.database.roleOid, 'confirmation.database.roleOid', 1, Number.MAX_SAFE_INTEGER)
  expectInteger(confirmation.database.serverVersionNum, 'confirmation.database.serverVersionNum', 90000, 999999)
  if (Object.hasOwn(confirmation.database, 'systemIdentifier')) {
    expectString(confirmation.database.systemIdentifier,
      'confirmation.database.systemIdentifier', SYSTEM_IDENTIFIER_PATTERN)
  }

  checkObject(confirmation.objectStorage, 'confirmation.objectStorage',
    ['endpoint', 'region', 'bucket', 'objectPrefix'])
  for (const key of ['endpoint', 'region', 'bucket']) {
    if (confirmation.objectStorage[key] !== manifest.objectStorage[key]) {
      fail('FIXTURE_CONFIRMATION_MISMATCH', `confirmation.objectStorage.${key}`)
    }
  }
  if (confirmation.objectStorage.objectPrefix !== manifest.cleanup?.objectPrefix) {
    fail('FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.objectStorage.objectPrefix')
  }
  expectString(confirmation.objectStorage.objectPrefix, 'confirmation.objectStorage.objectPrefix', STORY_OBJECT_PREFIX_PATTERN)

  checkObject(confirmation.cleanupAuthorization, 'confirmation.cleanupAuthorization',
    ['database', 'objectStorage', 'dropDatabase', 'dropRole', 'dropBucket'])
  if (confirmation.cleanupAuthorization.database !== 'delete-run-rows') {
    fail('CLEANUP_AUTHORIZATION_INVALID', 'confirmation.cleanupAuthorization.database')
  }
  if (confirmation.cleanupAuthorization.objectStorage !== 'delete-prefix') {
    fail('CLEANUP_AUTHORIZATION_INVALID', 'confirmation.cleanupAuthorization.objectStorage')
  }
  for (const key of ['dropDatabase', 'dropRole', 'dropBucket']) {
    if (confirmation.cleanupAuthorization[key] !== false) {
      fail('CLEANUP_AUTHORIZATION_INVALID', `confirmation.cleanupAuthorization.${key}`)
    }
  }
  return structuredClone(confirmation)
}

export async function requestFixtureConfirmation({ manifest, manifestHash, secrets, timeoutMs = 10000 }) {
  let endpoint
  try {
    endpoint = new URL(manifest.controller.endpoint)
  } catch {
    fail('INVALID_VALUE', 'controller.endpoint')
  }
  if (endpoint.protocol !== 'https:') fail('INSECURE_ENDPOINT', 'controller.endpoint')
  const token = secrets?.controller?.token
  if (typeof token !== 'string' || !token.length) fail('SECRET_VALUE_INVALID', 'controller.credentialsSecretRef')
  const body = JSON.stringify({
    schemaVersion: TARGET_DEPENDENCY_VERSION,
    runId: manifest.runId,
    manifestHash,
    deploymentSha: manifest.deploymentSha,
    boundary: manifest.boundary,
    database: {
      host: manifest.database.host, port: manifest.database.port,
      name: manifest.database.name, role: manifest.database.role,
    },
    objectStorage: {
      endpoint: manifest.objectStorage.endpoint, region: manifest.objectStorage.region,
      bucket: manifest.objectStorage.bucket, objectPrefix: manifest.cleanup.objectPrefix,
    },
    cleanup: {
      strategy: manifest.cleanup.strategy, verifyEmpty: manifest.cleanup.verifyEmpty,
    },
  })
  const requestPath = endpoint.pathname.replace(/\/$/, '') + TARGET_FIXTURE_CONFIRMATION_PATH
  const ca = secrets?.controller?.caPem !== undefined
    ? validateCertificatePem(secrets.controller.caPem, 'controller.caSecretRef') : undefined
  const response = await new Promise((resolve, reject) => {
    const req = https.request({
      protocol: 'https:',
      hostname: endpoint.hostname,
      port: endpoint.port || 443,
      path: requestPath,
      method: 'POST',
      headers: {
        accept: 'application/json',
        authorization: 'Bearer ' + token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
      ...(ca ? { ca } : {}),
      rejectUnauthorized: true,
      agent: false,
      timeout: timeoutMs,
    }, (res) => {
      let text = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => {
        text += chunk
        if (text.length > 1024 * 1024) req.destroy(new Error('response too large'))
      })
      res.on('end', () => resolve({ status: res.statusCode, text }))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', () => reject(new TargetDependencyError('FIXTURE_CONTROLLER_UNAVAILABLE', 'controller')))
    req.end(body)
  }).catch((error) => {
    if (error instanceof TargetDependencyError) throw error
    fail('FIXTURE_CONTROLLER_UNAVAILABLE', 'controller')
  })
  if (response.status !== 200) fail('FIXTURE_CONFIRMATION_REJECTED', 'controller')
  try {
    return JSON.parse(response.text)
  } catch {
    fail('FIXTURE_CONFIRMATION_INVALID', 'controller')
  }
}

export function createTargetDatabasePool(databaseConfig) {
  const pool = new Pool(databaseConfig)
  pool.on('error', () => {})
  return pool
}

export function createTargetObjectStorageClient(storage) {
  return new S3Client(storage.clientConfig)
}

export async function probeTargetDatabase(pool, confirmation) {
  const expected = confirmation?.database
  if (!isPlainObject(expected)) fail('FIXTURE_CONFIRMATION_INVALID', 'confirmation.database')
  let rows
  try {
    ({ rows } = await pool.query(`
      SELECT current_database() AS database, current_user AS role,
        (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_oid,
        (SELECT oid::text FROM pg_roles WHERE rolname = current_user) AS role_oid,
        current_setting('server_version_num') AS server_version_num,
        COALESCE((SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()), false) AS ssl
    `))
  } catch (error) {
    if (error instanceof TargetDependencyError) throw error
    fail('DATABASE_PROBE_FAILED', 'database')
  }
  const row = rows?.[0]
  if (!row) fail('DATABASE_PROBE_FAILED', 'database')
  const observed = {
    database: row.database,
    role: row.role,
    databaseOid: Number(row.database_oid),
    roleOid: Number(row.role_oid),
    serverVersionNum: Number(row.server_version_num),
    systemIdentifier: null,
    ssl: row.ssl === true,
  }
  if (observed.ssl !== true) fail('TLS_REQUIRED', 'database.sslMode')
  if (observed.database !== expected.name) fail('FIXTURE_IDENTITY_MISMATCH', 'database.name')
  if (observed.role !== expected.role) fail('FIXTURE_IDENTITY_MISMATCH', 'database.role')
  if (observed.databaseOid !== expected.databaseOid) fail('FIXTURE_IDENTITY_MISMATCH', 'database.databaseOid')
  if (observed.roleOid !== expected.roleOid) fail('FIXTURE_IDENTITY_MISMATCH', 'database.roleOid')
  if (observed.serverVersionNum !== expected.serverVersionNum) {
    fail('FIXTURE_IDENTITY_MISMATCH', 'database.serverVersionNum')
  }
  if (expected.systemIdentifier !== undefined) {
    try {
      const result = await pool.query('SELECT system_identifier::text AS system_identifier FROM pg_control_system()')
      observed.systemIdentifier = result.rows?.[0]?.system_identifier ?? null
    } catch {
      observed.systemIdentifier = null
    }
    if (observed.systemIdentifier !== expected.systemIdentifier) {
      fail('FIXTURE_IDENTITY_MISMATCH', 'database.systemIdentifier')
    }
  }
  return observed
}

export async function assertTargetDatabaseReady(pool) {
  let present
  try {
    ({ rows: present } = await pool.query(
      `SELECT t AS table_name, to_regclass('public.' || t) IS NOT NULL AS present
       FROM unnest($1::text[]) AS t`, [REQUIRED_TABLES]))
  } catch (error) {
    if (error instanceof TargetDependencyError) throw error
    fail('DATABASE_SCHEMA_NOT_READY', 'database')
  }
  const missing = present.filter((row) => !row.present).map((row) => row.table_name)
  if (missing.length) fail('DATABASE_SCHEMA_NOT_READY', 'database', missing.join(','))
  const expressions = REQUIRED_TABLES.map((table) =>
    `SELECT '${table}' AS table_name, count(*)::int AS count FROM public.${table}`)
  let counts
  try {
    const result = await pool.query(expressions.join(' UNION ALL '))
    counts = Object.fromEntries(result.rows.map((row) => [row.table_name, Number(row.count)]))
  } catch (error) {
    if (error instanceof TargetDependencyError) throw error
    fail('DATABASE_PROBE_FAILED', 'database')
  }
  const nonEmpty = Object.entries(counts).filter(([, count]) => count !== 0).map(([table]) => table)
  if (nonEmpty.length) fail('DATABASE_NOT_EMPTY', 'database', nonEmpty.join(','))
  return { tables: counts, empty: true }
}

async function listObjectKeys(client, bucket, prefix) {
  const keys = []
  let token
  do {
    const page = await client.send(new ListObjectsV2Command({
      Bucket: bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: 1000,
    }))
    for (const object of page.Contents ?? []) if (typeof object.Key === 'string') keys.push(object.Key)
    token = page.IsTruncated ? page.NextContinuationToken : undefined
  } while (token)
  return keys
}

function anonymousListStatus(storage) {
  const url = new URL(storage.endpoint)
  const requestPath = '/' + encodeURIComponent(storage.bucket) + '?list-type=2&max-keys=1'
  return new Promise((resolve, reject) => {
    const req = https.request({
      protocol: 'https:',
      hostname: url.hostname,
      port: url.port || 443,
      path: requestPath,
      method: 'GET',
      ...(storage.tls?.ca ? { ca: storage.tls.ca } : {}),
      rejectUnauthorized: true,
      agent: false,
      timeout: 5000,
    }, (res) => {
      res.resume()
      res.on('end', () => resolve(res.statusCode))
    })
    req.on('timeout', () => req.destroy(new Error('timeout')))
    req.on('error', () => reject(new TargetDependencyError('OBJECT_STORAGE_UNAVAILABLE', 'objectStorage')))
    req.end()
  }).catch((error) => {
    if (error instanceof TargetDependencyError) throw error
    fail('OBJECT_STORAGE_UNAVAILABLE', 'objectStorage')
  })
}

export async function probeTargetObjectStorage(client, storage, confirmation) {
  const expected = confirmation?.objectStorage
  if (!isPlainObject(expected)) fail('FIXTURE_CONFIRMATION_INVALID', 'confirmation.objectStorage')
  if (storage.endpoint !== expected.endpoint || storage.bucket !== expected.bucket ||
      storage.region !== expected.region || storage.forcePathStyle !== true) {
    fail('FIXTURE_CONFIRMATION_MISMATCH', 'objectStorage')
  }
  let head
  try {
    head = await client.send(new HeadBucketCommand({ Bucket: storage.bucket }))
  } catch (error) {
    const status = error?.$metadata?.httpStatusCode
    if (status === 404) fail('OBJECT_STORAGE_NOT_FOUND', 'objectStorage.bucket')
    if (status === 403) fail('OBJECT_STORAGE_ACCESS_DENIED', 'objectStorage.bucket')
    fail('OBJECT_STORAGE_UNAVAILABLE', 'objectStorage')
  }
  const headers = head?.$metadata?.httpHeaders ?? {}
  const headerRegion = headers['x-amz-bucket-region'] ?? headers['X-Amz-Bucket-Region'] ?? null
  let observedRegion = headerRegion
  if (!observedRegion) {
    try {
      const location = await client.send(new GetBucketLocationCommand({ Bucket: storage.bucket }))
      observedRegion = location.LocationConstraint || 'us-east-1'
    } catch {
      observedRegion = null
    }
  }
  if (observedRegion && observedRegion !== expected.region) {
    fail('OBJECT_STORAGE_REGION_MISMATCH', 'objectStorage.region')
  }
  const anonymousStatus = await anonymousListStatus(storage)
  if (anonymousStatus === 200) fail('OBJECT_STORAGE_PUBLIC', 'objectStorage.bucket')
  if (anonymousStatus !== 401 && anonymousStatus !== 403) {
    fail('OBJECT_STORAGE_PRIVATE_CHECK_FAILED', 'objectStorage.bucket')
  }
  let objectCount
  try {
    objectCount = (await listObjectKeys(client, storage.bucket, '')).length
  } catch (error) {
    if (error instanceof TargetDependencyError) throw error
    fail('OBJECT_STORAGE_UNAVAILABLE', 'objectStorage')
  }
  return {
    headStatus: head?.$metadata?.httpStatusCode ?? 200,
    region: observedRegion,
    anonymousStatus,
    privateAccess: true,
    objectCount,
  }
}

const PLAN_LIMITS = {
  seed: [0, 2 ** 32 - 1], owners: [2, 100000], metadataRows: [1, 10_000_000],
  largeLibrary: [1, 2_000_000], artifactsPerFormat: [1, 200], rooms: [4, 8000],
  multiRooms: [0, 8000], idle: [0, 8000],
}

export function normalizeTargetSeedPlan(plan) {
  checkObject(plan, 'seedPlan', Object.keys(PLAN_LIMITS))
  const normalized = {}
  for (const [key, [min, max]] of Object.entries(PLAN_LIMITS)) {
    normalized[key] = expectInteger(plan[key], `seedPlan.${key}`, min, max)
  }
  if (normalized.multiRooms > normalized.rooms) fail('INVALID_VALUE', 'seedPlan.multiRooms')
  if (normalized.largeLibrary > normalized.metadataRows) fail('INVALID_VALUE', 'seedPlan.largeLibrary')
  normalized.users = Math.max(normalized.owners, normalized.rooms + normalized.multiRooms + normalized.idle)
  return normalized
}

export async function seedTargetFixture({ pool, plan, preparePins, signal }) {
  const normalized = normalizeTargetSeedPlan(plan)
  checkAborted(signal, 'seed')
  try {
    await seedAccounts(pool, normalized.users, {
      metadataRows: normalized.metadataRows, largeLibrary: normalized.largeLibrary,
    })
  } catch (error) {
    if (error instanceof TargetDependencyError) throw error
    fail('SEED_FAILED', 'seed', 'accounts')
  }
  checkAborted(signal, 'seed.catalog')
  const { rows: [seeded] } = await pool.query(`
    SELECT COALESCE(sum(stories), 0) AS "metadataRows", count(*) AS "catalogOwners",
      COALESCE(max(stories), 0) AS "largestLibrary"
    FROM (SELECT count(*) AS stories FROM story_catalog WHERE deleted_at IS NULL GROUP BY owner_id) libraries
  `)
  const pins = typeof preparePins === 'function'
    ? await preparePins({ pool, plan: normalized, signal })
    : []
  checkAborted(signal, 'seed.pins')
  if (!Array.isArray(pins) || (normalized.rooms > 0 && pins.length === 0)) {
    fail('PREPARED_PINS_REQUIRED', 'seedPlan.rooms')
  }
  try {
    await seedRooms(pool, normalized.rooms, normalized.multiRooms, pins)
  } catch (error) {
    if (error instanceof TargetDependencyError) throw error
    fail('SEED_FAILED', 'seed', 'rooms')
  }
  checkAborted(signal, 'seed.complete')
  const { rows: [fixture] } = await pool.query(`
    SELECT
      (SELECT count(*)::int FROM users WHERE username ~ '^fixture-[0-9]+$' AND id <= $1) AS users,
      (SELECT count(*)::int FROM settings WHERE user_id IN
        (SELECT id FROM users WHERE username ~ '^fixture-[0-9]+$' AND id <= $1)) AS settings,
      (SELECT count(*)::int FROM characters WHERE user_id IN
        (SELECT id FROM users WHERE username ~ '^fixture-[0-9]+$' AND id <= $1)) AS characters,
      (SELECT count(*)::int FROM rooms WHERE room_id ~ '^fixture-room-[0-9]+$') AS rooms,
      (SELECT count(*)::int FROM room_members WHERE room_id ~ '^fixture-room-[0-9]+$') AS "roomMembers"
  `, [normalized.users])
  const catalog = {
    metadataRows: Number(seeded.metadataRows),
    catalogOwners: Number(seeded.catalogOwners),
    largestLibrary: Number(seeded.largestLibrary),
  }
  const fixtureCounts = Object.fromEntries(
    Object.entries(fixture).map(([key, value]) => [key, Number(value)]))
  return {
    plan: normalized,
    counts: { catalog, fixture: fixtureCounts },
    seededAt: new Date().toISOString(),
  }
}

function fixtureUserSubquery(maxUsers) {
  const limit = Number.isSafeInteger(maxUsers) ? ` AND id <= ${maxUsers}` : ''
  return `(SELECT id FROM public.users WHERE username ~ '^fixture-[0-9]+$'${limit})`
}

function planUserLimit(plan) {
  if (!plan) return undefined
  if (isPlainObject(plan) && Object.hasOwn(plan, 'users')) {
    return expectInteger(plan.users, 'seedPlan.users', 1, 1_000_000)
  }
  return normalizeTargetSeedPlan(plan).users
}

export async function cleanupTargetDatabase(pool, { confirmation, plan }) {
  const maxUsers = planUserLimit(plan)
  await probeTargetDatabase(pool, confirmation)
  const fixtureUsers = fixtureUserSubquery(maxUsers)
  const fixtureRooms = `(SELECT room_id FROM public.rooms WHERE owner_id IN ${fixtureUsers} OR room_id ~ '^fixture-room-[0-9]+$')`
  const tableSql = {
    room_actions: `DELETE FROM public.room_actions WHERE room_id IN ${fixtureRooms}`,
    room_event_outbox: `DELETE FROM public.room_event_outbox WHERE room_id IN ${fixtureRooms}`,
    room_events: `DELETE FROM public.room_events WHERE room_id IN ${fixtureRooms}`,
    room_turns: `DELETE FROM public.room_turns WHERE room_id IN ${fixtureRooms}`,
    room_transcript: `DELETE FROM public.room_transcript WHERE room_id IN ${fixtureRooms}`,
    room_gateway_presence: `DELETE FROM public.room_gateway_presence
      WHERE room_id IN ${fixtureRooms} OR user_id IN ${fixtureUsers}`,
    room_members: `DELETE FROM public.room_members
      WHERE room_id IN ${fixtureRooms} OR user_id IN ${fixtureUsers}`,
    rooms: `DELETE FROM public.rooms
      WHERE owner_id IN ${fixtureUsers} OR room_id ~ '^fixture-room-[0-9]+$'`,
    characters: `DELETE FROM public.characters
      WHERE user_id IN ${fixtureUsers} OR id ~ '^fixture-character-[0-9]+$'`,
    story_preparation_uploads: `DELETE FROM public.story_preparation_uploads
      WHERE job_id IN (SELECT job_id FROM public.story_preparation_jobs WHERE owner_id IN ${fixtureUsers})`,
    story_preparation_revisions: `DELETE FROM public.story_preparation_revisions
      WHERE owner_id IN ${fixtureUsers}`,
    story_preparation_jobs: `DELETE FROM public.story_preparation_jobs
      WHERE owner_id IN ${fixtureUsers}`,
    story_preparation_dispatch: `DELETE FROM public.story_preparation_dispatch
      WHERE owner_id IN ${fixtureUsers}`,
    story_catalog: `DELETE FROM public.story_catalog WHERE owner_id IN ${fixtureUsers}`,
    settings: `DELETE FROM public.settings WHERE user_id IN ${fixtureUsers}`,
    users: `DELETE FROM public.users WHERE username ~ '^fixture-[0-9]+$'` +
      (Number.isSafeInteger(maxUsers) ? ` AND id <= ${maxUsers}` : ''),
  }
  const deleted = Object.fromEntries(CLEANUP_TABLES.map((table) => [table, 0]))
  const client = await pool.connect()
  let fixtureUserIds = []
  try {
    await client.query('BEGIN')
    const users = await client.query(
      `SELECT id::text AS id FROM public.users WHERE username ~ '^fixture-[0-9]+$'` +
      (Number.isSafeInteger(maxUsers) ? ` AND id <= ${maxUsers}` : ''))
    fixtureUserIds = users.rows.map((row) => row.id)
    const existing = await client.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`, [CLEANUP_TABLES])
    const present = new Set(existing.rows.map((row) => row.table_name))
    for (const table of CLEANUP_TABLES) {
      if (!present.has(table)) continue
      const result = await client.query(tableSql[table])
      deleted[table] = result.rowCount ?? 0
    }
    await client.query('COMMIT')
  } catch {
    await client.query('ROLLBACK').catch(() => {})
    fail('DATABASE_CLEANUP_FAILED', 'database')
  } finally {
    client.release()
  }
  let remainingFixtureRows = 0
  let otherRows = 0
  const capturedUsers = `(SELECT jsonb_array_elements_text($1::jsonb)::bigint)`
  const userIdsJson = JSON.stringify(fixtureUserIds)
  try {
    const existing = await pool.query(
      `SELECT table_name FROM information_schema.tables
       WHERE table_schema = 'public' AND table_name = ANY($1::text[])`, [CLEANUP_TABLES])
    const present = existing.rows.map((row) => row.table_name)
    for (const table of present) {
      const total = await pool.query(`SELECT count(*)::int AS count FROM public.${table}`)
      const count = Number(total.rows[0]?.count ?? 0)
      otherRows += count
      let fixtureCount = 0
      if (table === 'users') {
        const result = await pool.query(
          `SELECT count(*)::int AS count FROM public.users
           WHERE username ~ '^fixture-[0-9]+$'` + (Number.isSafeInteger(maxUsers) ? ` AND id <= ${maxUsers}` : ''))
        fixtureCount = Number(result.rows[0]?.count ?? 0)
      } else if (table === 'story_catalog' || table === 'settings' || table === 'story_preparation_jobs' ||
          table === 'story_preparation_revisions' || table === 'story_preparation_dispatch') {
        const key = table === 'settings' ? 'user_id' : 'owner_id'
        const result = await pool.query(
          `SELECT count(*)::int AS count FROM public.${table} WHERE ${key} IN ${capturedUsers}`, [userIdsJson])
        fixtureCount = Number(result.rows[0]?.count ?? 0)
      } else if (table === 'characters') {
        const result = await pool.query(
          `SELECT count(*)::int AS count FROM public.characters
           WHERE user_id IN ${capturedUsers} OR id ~ '^fixture-character-[0-9]+$'`, [userIdsJson])
        fixtureCount = Number(result.rows[0]?.count ?? 0)
      } else if (table === 'rooms') {
        const result = await pool.query(
          `SELECT count(*)::int AS count FROM public.rooms
           WHERE owner_id IN ${capturedUsers} OR room_id ~ '^fixture-room-[0-9]+$'`, [userIdsJson])
        fixtureCount = Number(result.rows[0]?.count ?? 0)
      } else if (table === 'room_members') {
        const result = await pool.query(
          `SELECT count(*)::int AS count FROM public.room_members
           WHERE room_id ~ '^fixture-room-[0-9]+$' OR user_id IN ${capturedUsers}`, [userIdsJson])
        fixtureCount = Number(result.rows[0]?.count ?? 0)
      } else if (table === 'story_preparation_uploads') {
        const result = await pool.query(
          `SELECT count(*)::int AS count FROM public.story_preparation_uploads
           WHERE job_id IN (SELECT job_id FROM public.story_preparation_jobs WHERE owner_id IN ${capturedUsers})`,
          [userIdsJson])
        fixtureCount = Number(result.rows[0]?.count ?? 0)
      } else if (table === 'room_gateway_presence') {
        const result = await pool.query(
          `SELECT count(*)::int AS count FROM public.room_gateway_presence
           WHERE room_id ~ '^fixture-room-[0-9]+$' OR user_id IN ${capturedUsers}`, [userIdsJson])
        fixtureCount = Number(result.rows[0]?.count ?? 0)
      } else if (table === 'room_actions' || table === 'room_events' || table === 'room_turns' ||
          table === 'room_transcript' || table === 'room_event_outbox') {
        const result = await pool.query(
          `SELECT count(*)::int AS count FROM public.${table} WHERE room_id ~ '^fixture-room-[0-9]+$'`)
        fixtureCount = Number(result.rows[0]?.count ?? 0)
      }
      remainingFixtureRows += fixtureCount
    }
  } catch {
    fail('DATABASE_CLEANUP_VERIFY_FAILED', 'database')
  }
  return {
    deleted,
    totalDeleted: Object.values(deleted).reduce((sum, count) => sum + count, 0),
    remainingFixtureRows,
    otherRows,
    complete: remainingFixtureRows === 0,
    droppedResources: { database: false, role: false, schema: false },
  }
}

export async function cleanupTargetObjectStorage(client, storage, confirmation) {
  const prefix = confirmation?.objectStorage?.objectPrefix
  if (typeof prefix !== 'string' || !STORY_OBJECT_PREFIX_PATTERN.test(prefix)) {
    fail('FIXTURE_CONFIRMATION_INVALID', 'confirmation.objectStorage.objectPrefix')
  }
  await probeTargetObjectStorage(client, storage, confirmation)
  let keys
  try {
    keys = await listObjectKeys(client, storage.bucket, prefix)
  } catch (error) {
    if (error instanceof TargetDependencyError) throw error
    fail('OBJECT_STORAGE_CLEANUP_FAILED', 'objectStorage')
  }
  if (keys.some((key) => !key.startsWith(prefix))) {
    fail('OBJECT_STORAGE_CLEANUP_FAILED', 'objectStorage.objectPrefix')
  }
  let deleted = 0
  try {
    for (let index = 0; index < keys.length; index += 1000) {
      const batch = keys.slice(index, index + 1000)
      const result = await client.send(new DeleteObjectsCommand({
        Bucket: storage.bucket,
        Delete: { Objects: batch.map((Key) => ({ Key })), Quiet: false },
      }))
      if (result.Errors?.length) fail('OBJECT_STORAGE_CLEANUP_FAILED', 'objectStorage')
      deleted += result.Deleted?.length ?? batch.length
    }
  } catch (error) {
    if (error instanceof TargetDependencyError) throw error
    fail('OBJECT_STORAGE_CLEANUP_FAILED', 'objectStorage')
  }
  let prefixRemaining
  let outsidePrefix
  try {
    prefixRemaining = (await listObjectKeys(client, storage.bucket, prefix)).length
    outsidePrefix = (await listObjectKeys(client, storage.bucket, ''))
      .filter((key) => !key.startsWith(prefix)).length
  } catch {
    fail('OBJECT_STORAGE_CLEANUP_VERIFY_FAILED', 'objectStorage')
  }
  return {
    prefix,
    deleted,
    prefixRemaining,
    objectsOutsidePrefix: outsidePrefix,
    retained: outsidePrefix > 0
      ? ['Objects outside cleanup.objectPrefix were retained and not deleted.'] : [],
    complete: prefixRemaining === 0,
    droppedResources: { bucket: false },
  }
}

export async function createTargetDependencyEnvironment({ manifest, secrets, optional }) {
  if (!isPlainObject(manifest)) fail('INVALID_MANIFEST')
  if (!isPlainObject(secrets)) fail('SECRET_VALUE_INVALID')
  const base = optional?.directory ?? os.tmpdir()
  await mkdir(base, { recursive: true })
  const scratch = await mkdtemp(path.join(base, 'aikp-target-tls-'))
  const files = {}
  try {
    if (secrets.database.caPem) {
      files.databaseCa = path.join(scratch, 'database-ca.pem')
      await writeFile(files.databaseCa, secrets.database.caPem, { mode: 0o600, flag: 'wx' })
    }
    if (secrets.objectStorage.caPem) {
      files.objectStorageCa = path.join(scratch, 'object-storage-ca.pem')
      await writeFile(files.objectStorageCa, secrets.objectStorage.caPem, { mode: 0o600, flag: 'wx' })
    }
    const bundle = [secrets.database.caPem, secrets.objectStorage.caPem]
      .filter(Boolean).map((pem) => pem.trim()).join('\n') + (secrets.database.caPem || secrets.objectStorage.caPem ? '\n' : '')
    if (bundle.trim()) {
      files.extraCa = path.join(scratch, 'extra-ca.pem')
      await writeFile(files.extraCa, bundle, { mode: 0o600, flag: 'wx' })
    }
  } catch {
    await rm(scratch, { recursive: true, force: true }).catch(() => {})
    fail('TLS_MATERIAL_FAILED', 'tls')
  }
  const databaseUrl = new URL('postgresql://placeholder')
  databaseUrl.username = manifest.database.role
  databaseUrl.password = secrets.database.password
  databaseUrl.hostname = manifest.database.host
  databaseUrl.port = String(manifest.database.port)
  databaseUrl.pathname = '/' + manifest.database.name
  databaseUrl.searchParams.set('sslmode', 'verify-full')
  const env = {
    DATABASE_URL: databaseUrl.href,
    PGSSLMODE: 'verify-full',
    ...(files.databaseCa ? { PGSSLROOTCERT: files.databaseCa } : {}),
    STORY_S3_BUCKET: manifest.objectStorage.bucket,
    STORY_S3_REGION: manifest.objectStorage.region,
    STORY_S3_ENDPOINT: manifest.objectStorage.endpoint,
    STORY_S3_FORCE_PATH_STYLE: 'true',
    STORY_S3_KEY_PREFIX: manifest.cleanup.objectPrefix,
    AWS_ACCESS_KEY_ID: secrets.objectStorage.accessKeyId,
    AWS_SECRET_ACCESS_KEY: secrets.objectStorage.secretAccessKey,
    ...(secrets.objectStorage.sessionToken ? { AWS_SESSION_TOKEN: secrets.objectStorage.sessionToken } : {}),
    AWS_EC2_METADATA_DISABLED: 'true',
    ...(files.extraCa ? { NODE_EXTRA_CA_CERTS: files.extraCa } : {}),
  }
  let cleaned = false
  return {
    env,
    files,
    async cleanup() {
      if (!cleaned) {
        await rm(scratch, { recursive: true, force: true })
        cleaned = true
      }
      return { temporaryTlsRemoved: cleaned, fileCount: Object.keys(files).length }
    },
  }
}

export async function runWithTargetDependencyEnvironment(options, run) {
  if (typeof run !== 'function') fail('INVALID_VALUE', 'run')
  const material = await createTargetDependencyEnvironment(options)
  let result = null
  let error = null
  try {
    result = await run(material.env)
  } catch (caught) {
    error = caught
  }
  let cleanup
  try {
    cleanup = await material.cleanup()
  } catch {
    cleanup = { temporaryTlsRemoved: false, fileCount: Object.keys(material.files).length }
  }
  return { result, error, cleanup }
}

export function collectSecretStrings(secrets) {
  const found = []
  const visit = (value) => {
    if (typeof value === 'string') {
      if (value.length >= 4) found.push(value)
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) visit(item)
    }
  }
  visit(secrets)
  return [...new Set(found)]
}

export function redactSecrets(proof, secretValues) {
  let text = JSON.stringify(proof)
  let replacements = 0
  const variants = []
  for (const secret of new Set(secretValues)) {
    if (typeof secret !== 'string' || secret.length < 4) continue
    for (const variant of [secret, encodeURIComponent(secret), JSON.stringify(secret).slice(1, -1)]) {
      if (variant.length >= 4) variants.push(variant)
    }
  }
  variants.sort((a, b) => b.length - a.length)
  for (const variant of variants) {
    if (text.includes(variant)) {
      text = text.split(variant).join('[REDACTED]')
      replacements++
    }
  }
  return { value: JSON.parse(text), replacements }
}

function describeConfirmation(confirmation) {
  return {
    schemaVersion: confirmation.schemaVersion,
    fixtureId: confirmation.fixtureId,
    confirmedAt: confirmation.confirmedAt,
    boundary: { ...confirmation.boundary },
    database: { ...confirmation.database },
    objectStorage: { ...confirmation.objectStorage },
    cleanupAuthorization: { ...confirmation.cleanupAuthorization },
  }
}

export async function executeTargetFixtureLifecycle(options) {
  const {
    manifest, manifestHash, secretStore, fixtureController, seedPlan, beforeSeed, preparePins, runAfterSeed, beforeCleanup,
    signal, now = () => new Date(), createPool = createTargetDatabasePool,
    createStorageClient = createTargetObjectStorageClient,
    requestConfirmation = requestFixtureConfirmation,
  } = options
  const startedAt = now().toISOString()
  let proof = {
    schemaVersion: TARGET_DEPENDENCY_VERSION,
    kind: TARGET_FIXTURE_PROOF_KIND,
    status: 'failed',
    startedAt,
    finishedAt: null,
    runId: manifest?.runId ?? null,
    manifestHash: manifestHash ?? manifest?.manifestHash ?? null,
    deploymentSha: manifest?.deploymentSha ?? null,
    fixture: null,
    preflight: null,
    seed: null,
    cleanup: null,
    error: null,
  }
  let secrets
  let secretStrings = []
  let confirmation
  let pool
  let storage
  let storageClient
  let startupEntered = false
  let mutationStarted = false
  let failure = null
  let failureStage = null
  let stage = 'validate'
  try {
    if (!isPlainObject(manifest)) fail('INVALID_MANIFEST')
    const computed = computeManifestHash(manifest)
    if (manifestHash !== undefined && manifestHash !== computed) fail('MANIFEST_HASH_MISMATCH', 'manifestHash')
    if (manifest.manifestHash !== undefined && manifest.manifestHash !== computed) {
      fail('MANIFEST_HASH_MISMATCH', 'manifestHash')
    }
    proof.manifestHash = computed
    if (manifest.boundary?.environment !== 'staging' || manifest.boundary?.production !== false ||
        manifest.boundary?.dedicated !== true) {
      fail('NON_STAGING_BOUNDARY', 'boundary')
    }
    const sealedManifest = manifest.manifestHash === undefined ? { ...manifest, manifestHash: computed } : manifest
    stage = 'secrets'
    secrets = await resolveTargetDependencySecrets({ manifest, secretStore })
    secretStrings = collectSecretStrings(secrets)
    stage = 'confirmation'
    const confirmationRequestedAt = now().toISOString()
    let rawConfirmation
    if (typeof fixtureController === 'function') {
      rawConfirmation = await fixtureController({
        manifest: sealedManifest, manifestHash: computed,
        controllerToken: secrets.controller.token,
        controllerCaPem: secrets.controller.caPem ?? null, signal,
      })
    } else if (typeof fixtureController?.confirm === 'function') {
      rawConfirmation = await fixtureController.confirm({
        manifest: sealedManifest, manifestHash: computed,
        controllerToken: secrets.controller.token,
        controllerCaPem: secrets.controller.caPem ?? null, signal,
      })
    } else {
      rawConfirmation = await requestConfirmation({ manifest: sealedManifest, manifestHash: computed, secrets })
    }
    const confirmationReceivedAt = now().toISOString()
    checkAborted(signal, 'confirmation')
    confirmation = validateFixtureConfirmation(sealedManifest, rawConfirmation, {
      requestedAt: confirmationRequestedAt, receivedAt: confirmationReceivedAt,
    })
    proof.fixture = describeConfirmation(confirmation)
    stage = 'config'
    const databaseConfig = buildTargetDatabaseConfig(manifest.database, secrets.database)
    storage = buildTargetObjectStorageConfig(manifest.objectStorage, secrets.objectStorage)
    stage = 'probe'
    pool = createPool(databaseConfig)
    const databaseIdentity = await probeTargetDatabase(pool, confirmation)
    const databaseReady = await assertTargetDatabaseReady(pool)
    storageClient = createStorageClient(storage)
    const objectIdentity = await probeTargetObjectStorage(storageClient, storage, confirmation)
    if (objectIdentity.objectCount !== 0) fail('OBJECT_STORAGE_NOT_EMPTY', 'objectStorage')
    proof.preflight = {
      checkedAt: now().toISOString(),
      database: databaseIdentity,
      databaseTables: databaseReady.tables,
      objectStorage: objectIdentity,
    }
    checkAborted(signal, 'preflight')
    if (beforeSeed) {
      stage = 'beforeSeed'
      startupEntered = true
      await beforeSeed({ pool, storageClient, storage, manifest, confirmation, preflight: proof.preflight, signal })
      checkAborted(signal, 'beforeSeed')
    }
    stage = 'seed'
    mutationStarted = true
    const seed = await seedTargetFixture({ pool, plan: seedPlan, preparePins, signal })
    proof.seed = seed
    stage = 'runAfterSeed'
    if (typeof runAfterSeed === 'function') {
      await runAfterSeed({ pool, storageClient, storage, manifest, confirmation, seed, signal })
    }
    checkAborted(signal, 'runAfterSeed')
  } catch (error) {
    failure = error
    failureStage = stage
  } finally {
    const cleanupStartedAt = now().toISOString()
    const errors = []
    const quiescenceAttempted = !!beforeCleanup && (startupEntered || mutationStarted)
    if (quiescenceAttempted) {
      try {
        await beforeCleanup()
      } catch (error) {
        errors.push(errorInfo(error, 'cleanup.quiesce'))
      }
    }
    const quiescence = quiescenceAttempted ? { complete: errors.length === 0 } : null
    let database = null
    let objectStorage = null
    if (mutationStarted && errors.length === 0) {
      try {
        database = await cleanupTargetDatabase(pool, { confirmation, plan: seedPlan })
      } catch (error) {
        errors.push(errorInfo(error, 'cleanup.database'))
      }
      try {
        objectStorage = await cleanupTargetObjectStorage(storageClient, storage, confirmation)
      } catch (error) {
        errors.push(errorInfo(error, 'cleanup.objectStorage'))
      }
    }
    const complete = errors.length === 0 &&
      (!mutationStarted || database?.complete === true && objectStorage?.complete === true)
    proof.cleanup = {
      triggered: mutationStarted, complete, startedAt: cleanupStartedAt, finishedAt: now().toISOString(),
      ...(mutationStarted ? { database, objectStorage } : { reason: failure ? 'no-write-started' : 'not-needed' }),
      ...(quiescenceAttempted ? { quiescence } : {}),
      ...(mutationStarted || errors.length ? { errors } : {}),
    }
    if (!failure && !complete) {
      failure = new TargetDependencyError('CLEANUP_INCOMPLETE', 'cleanup')
      failureStage = 'cleanup'
    }
    try { await pool?.end?.() } catch {}
    try { storageClient?.destroy?.() } catch {}
  }
  if (failure) proof.error = errorInfo(failure, failureStage)
  const { value, replacements } = redactSecrets(proof, secretStrings)
  proof = value
  proof.redaction = {
    verified: true,
    secretsChecked: secretStrings.length,
    replaced: replacements,
  }
  proof.finishedAt = now().toISOString()
  proof.status = failure || replacements > 0 ? 'failed' : 'passed'
  if (replacements > 0 && !proof.error) {
    proof.error = { stage: 'redaction', code: 'SECRET_LEAK_PREVENTED' }
  }
  return proof
}

export async function runTargetFixtureLifecycle(options) {
  const { manifest } = options
  try {
    const validated = validateTargetManifest(manifest)
    return executeTargetFixtureLifecycle({
      ...options, manifest: validated.manifest, manifestHash: validated.manifestHash,
    })
  } catch (error) {
    if (error instanceof TargetManifestError) {
      throw new TargetDependencyError(error.code, error.field)
    }
    throw error
  }
}
