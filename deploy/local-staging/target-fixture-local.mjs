// Local disposable PostgreSQL 16 + MinIO TLS fixture for runner unit 2.
// Starts only containers created by this invocation, uses exact captured
// container IDs for cleanup, and never contacts any shared or target service.
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import https from 'node:https'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { initializePostgresAccounts } from '../../server/src/db/postgresAccountsSchema.ts'
import { initializePostgresStories } from '../../server/src/db/postgresStoriesSchema.ts'
import { initializePostgresStoryPreparation } from '../../server/src/db/postgresStoryPreparationSchema.ts'
import { installPostgresRoomSchema } from '../../server/src/db/postgresRoomsSchema.ts'
import { sealTargetManifest } from '../../e2e/staging/target-manifest.mjs'
import {
  cleanupTargetDatabase, cleanupTargetObjectStorage, createTargetDependencyEnvironment,
  executeTargetFixtureLifecycle, runWithTargetDependencyEnvironment, seedTargetFixture,
} from '../../e2e/staging/target-dependencies.mjs'

const require = createRequire(import.meta.url)
const { Pool } = require('pg')
const {
  S3Client, HeadBucketCommand, CreateBucketCommand, ListObjectsV2Command,
  PutObjectCommand, DeleteObjectCommand, PutBucketPolicyCommand, DeleteBucketPolicyCommand,
} = require('@aws-sdk/client-s3')

const root = fileURLToPath(new URL('../../', import.meta.url))
const exec = promisify(execFile)
const { values } = parseArgs({ options: { output: { type: 'string' } } })
assert(values.output, 'Usage: npm run staging:target-fixture:local -- --output <directory>')
const output = path.resolve(values.output)
await mkdir(output, { recursive: true })
const git = async (...args) => (await exec('git', args, { cwd: root, encoding: 'utf8' })).stdout.trim()
const revision = await git('rev-parse', 'HEAD')
const gitOpenSsl = 'C:/Program Files/Git/usr/bin/openssl.exe'
const openssl = process.env.AIKP_OPENSSL ||
  (process.platform === 'win32' && existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl')
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const id = randomBytes(5).toString('hex')
const runId = 'aikp-126-unit2-local-' + id
const dbName = 'stage126_' + id
const dbRole = dbName
const bucket = 'fixture-stage126-' + id
const objectPrefix = 'stage126/' + id + '/'
const dbPassword = randomBytes(18).toString('hex')
const s3User = 'aikpfixture' + id
const s3Password = randomBytes(18).toString('hex')
const controllerToken = randomBytes(18).toString('hex')
const secretsToProtect = [dbPassword, s3Password, controllerToken, s3User]
const report = {
  schemaVersion: 1,
  kind: 'aikp-staging-target-fixture-local-proof',
  status: 'running',
  startedAt: new Date().toISOString(),
  finishedAt: null,
  revision,
  node: process.version,
  fixture: { id, runId, database: { name: dbName, role: dbRole }, objectStorage: { bucket, prefix: objectPrefix } },
  scenarios: [],
  containerCleanup: null,
  temporaryFilesCleanup: null,
}
let exitCode = 1
let temp
let containerHost
let pgId
let s3Id
let controllerServer
let pgPort
let s3Port
let dbIdentity
let manifest
let caPem
let secretsMap
let controllerMode = 'valid'
let controllerRequests = 0

async function docker(...args) {
  const result = await exec('docker', [...(containerHost ? ['--host', containerHost] : []), ...args], {
    cwd: root, encoding: 'utf8', windowsHide: true, timeout: 120000, maxBuffer: 8 * 1024 * 1024,
  })
  return result.stdout.trim()
}

function secretStore() {
  return async (ref) => {
    if (!Object.hasOwn(secretsMap, ref)) throw new Error('unknown local fixture secret reference')
    return secretsMap[ref]
  }
}

function localConfirmation(request) {
  if (controllerMode === 'reject') return { status: 403, body: { error: 'rejected' } }
  const base = {
    schemaVersion: 1,
    kind: 'aikp-staging-fixture-confirmation',
    runId: manifest.runId,
    manifestHash: manifest.manifestHash,
    deploymentSha: manifest.deploymentSha,
    boundary: { ...manifest.boundary },
    fixtureId: 'fixture-' + id,
    database: {
      host: manifest.database.host, port: manifest.database.port,
      name: manifest.database.name, role: manifest.database.role,
      databaseOid: dbIdentity.databaseOid + (controllerMode === 'wrong-identity' ? 1 : 0),
      roleOid: dbIdentity.roleOid,
      serverVersionNum: dbIdentity.serverVersionNum,
      systemIdentifier: dbIdentity.systemIdentifier,
    },
    objectStorage: {
      endpoint: manifest.objectStorage.endpoint, region: manifest.objectStorage.region,
      bucket: manifest.objectStorage.bucket, objectPrefix: manifest.cleanup.objectPrefix,
    },
    cleanupAuthorization: {
      database: 'delete-run-rows', objectStorage: 'delete-prefix',
      dropDatabase: false, dropRole: false, dropBucket: false,
    },
    confirmedAt: new Date().toISOString(),
  }
  if (controllerMode === 'non-dedicated') base.boundary.dedicated = false
  if (controllerMode === 'production') base.boundary.production = true
  if (controllerMode === 'wrong-prefix') base.objectStorage.objectPrefix = 'other-prefix/'
  if (request.manifestHash !== manifest.manifestHash) return { status: 409, body: { error: 'hash mismatch' } }
  return { status: 200, body: base }
}

async function startController() {
  const cert = await readFile(path.join(temp, 'certs', 'server.crt'))
  const key = await readFile(path.join(temp, 'certs', 'server.key'))
  controllerServer = https.createServer({ key, cert }, (req, res) => {
    controllerRequests++
    if (req.method !== 'POST' || req.url !== '/v1/staging-fixture/confirm' ||
        req.headers.authorization !== 'Bearer ' + controllerToken) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end('{"error":"forbidden"}')
      return
    }
    let text = ''
    req.setEncoding('utf8')
    req.on('data', (chunk) => { text += chunk })
    req.on('end', () => {
      let body
      try {
        body = JSON.parse(text)
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' })
        res.end('{"error":"invalid"}')
        return
      }
      const reply = localConfirmation(body)
      res.writeHead(reply.status, { 'content-type': 'application/json' })
      res.end(JSON.stringify(reply.body))
    })
  })
  await new Promise((resolve) => controllerServer.listen(0, '127.0.0.1', resolve))
  return controllerServer.address().port
}

async function prepareCertificate() {
  const certs = path.join(temp, 'certs')
  const s3Certs = path.join(temp, 's3-certs')
  await mkdir(certs, { recursive: true })
  await mkdir(path.join(s3Certs, 'CAs'), { recursive: true })
  const run = async (args) => exec(openssl, args, { cwd: temp, windowsHide: true, encoding: 'utf8' })
  await writeFile(path.join(temp, 'ext.cnf'),
    'subjectAltName=IP:127.0.0.1,DNS:localhost\nextendedKeyUsage=serverAuth\n', { flag: 'wx' })
  await run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'ca.key', '-out', 'ca.crt',
    '-days', '2', '-subj', '/CN=aikp-target-fixture-ca',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
  await run(['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'server.key', '-out', 'server.csr',
    '-subj', '/CN=127.0.0.1'])
  await run(['x509', '-req', '-in', 'server.csr', '-CA', 'ca.crt', '-CAkey', 'ca.key', '-CAcreateserial',
    '-out', 'server.crt', '-days', '2', '-sha256', '-extfile', 'ext.cnf'])
  await run(['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', 'other-ca.key',
    '-out', 'other-ca.crt', '-days', '2', '-subj', '/CN=aikp-target-fixture-other-ca',
    '-addext', 'basicConstraints=critical,CA:TRUE', '-addext', 'keyUsage=critical,keyCertSign,cRLSign'])
  for (const name of ['server.crt', 'server.key', 'ca.crt']) {
    await cp(path.join(temp, name), path.join(certs, name))
  }
  await cp(path.join(temp, 'server.crt'), path.join(s3Certs, 'public.crt'))
  await cp(path.join(temp, 'server.key'), path.join(s3Certs, 'private.key'))
  await cp(path.join(temp, 'ca.crt'), path.join(s3Certs, 'CAs', 'ca.crt'))
  caPem = await readFile(path.join(temp, 'ca.crt'), 'utf8')
  return {
    pgCerts: certs.replaceAll('\\', '/'),
    s3Certs: s3Certs.replaceAll('\\', '/'),
    caPem,
    otherCaPem: await readFile(path.join(temp, 'other-ca.crt'), 'utf8'),
    certPath: path.join(temp, 'server.crt'),
    keyPath: path.join(temp, 'server.key'),
  }
}

function buildManifest(controllerPort) {
  return sealTargetManifest({
    schemaVersion: 1,
    runId,
    deploymentSha: revision,
    leaseMs: 15000,
    seed: 126,
    boundary: { environment: 'staging', production: false, dedicated: true },
    secrets: { jwtSecretRef: 'secret://local-fixture/jwt-signing' },
    database: {
      host: '127.0.0.1', port: pgPort, name: dbName, role: dbRole, sslMode: 'verify-full',
      credentialsSecretRef: 'secret://local-fixture/postgres-credentials',
      caSecretRef: 'secret://local-fixture/postgres-ca',
    },
    objectStorage: {
      endpoint: 'https://127.0.0.1:' + s3Port, region: 'us-east-1', bucket, forcePathStyle: true,
      credentialsSecretRef: 'secret://local-fixture/s3-credentials',
      caSecretRef: 'secret://local-fixture/s3-ca',
    },
    controller: {
      endpoint: 'https://127.0.0.1:' + controllerPort,
      credentialsSecretRef: 'secret://local-fixture/controller-credentials',
      caSecretRef: 'secret://local-fixture/controller-ca',
    },
    telemetry: {
      endpoint: 'https://127.0.0.1:1',
      credentialsSecretRef: 'secret://local-fixture/telemetry-credentials',
    },
    cleanup: { strategy: 'delete-owned-staging-resources', objectPrefix, verifyEmpty: true },
    placementPolicy: { multiplayerAcrossGateways: true, maxRoomSubscriptionsPerGateway: 1024 },
  })
}

function buildSecrets(certs) {
  return {
    'secret://local-fixture/postgres-credentials': JSON.stringify({ password: dbPassword, username: dbRole }),
    'secret://local-fixture/postgres-ca': certs.caPem,
    'secret://local-fixture/s3-credentials': JSON.stringify({ accessKeyId: s3User, secretAccessKey: s3Password }),
    'secret://local-fixture/s3-ca': certs.caPem,
    'secret://local-fixture/controller-credentials': JSON.stringify({ token: controllerToken }),
    'secret://local-fixture/controller-ca': certs.caPem,
  }
}

function storageClientFromManifest() {
  return new S3Client({
    region: manifest.objectStorage.region,
    endpoint: manifest.objectStorage.endpoint,
    forcePathStyle: true,
    credentials: { accessKeyId: s3User, secretAccessKey: s3Password },
    requestHandler: { httpsAgent: new https.Agent({ ca: caPem, rejectUnauthorized: true, keepAlive: true }) },
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
}

const SEED_PLAN = {
  seed: 126, owners: 8, metadataRows: 120, largeLibrary: 40,
  artifactsPerFormat: 1, rooms: 6, multiRooms: 4, idle: 2,
}

async function createPreparedPin(pool) {
  const { rows: [story] } = await pool.query(
    `SELECT owner_id, story_id, source_revision FROM story_catalog
     WHERE owner_id = 1 AND story_id LIKE 'metadata-%' ORDER BY story_id LIMIT 1`)
  const jobId = randomUUID()
  const revisionId = randomUUID()
  await pool.query(
    `INSERT INTO story_preparation_jobs
      (job_id, owner_id, story_id, source_revision, state, stage, percent, attempt, operation_id)
     VALUES ($1, $2, $3, $4, 'complete', 'complete', 100, 1, $5)`,
    [jobId, story.owner_id, story.story_id, story.source_revision, 'unit2-local-' + jobId])
  const objects = { source: { size: 16 } }
  await pool.query(
    `INSERT INTO story_preparation_revisions
      (revision, job_id, owner_id, story_id, source_revision, prepared_at, chunk_count, objects)
     VALUES ($1, $2, $3, $4, $5, 0, 1, $6::jsonb)`,
    [revisionId, jobId, story.owner_id, story.story_id, story.source_revision, JSON.stringify(objects)])
  await pool.query(
    `UPDATE story_catalog SET source_size = 16, active_preparation_revision = $1, active_prepared_at = 0
     WHERE owner_id = $2 AND story_id = $3`, [revisionId, story.owner_id, story.story_id])
  return [{
    story_id: story.story_id, story_owner_id: story.owner_id, revision: revisionId,
    source_revision: story.source_revision, objects, job_id: jobId,
  }]
}

async function withPool(fn) {
  const pool = new Pool({
    host: '127.0.0.1', port: pgPort, user: dbRole, password: dbPassword, database: dbName,
    ssl: { ca: caPem, rejectUnauthorized: true }, max: 3,
    connectionTimeoutMillis: 5000, statement_timeout: 15000,
  })
  pool.on('error', () => {})
  try {
    return await fn(pool)
  } finally {
    await pool.end().catch(() => {})
  }
}

async function databaseEmptyCount(pool) {
  const tables = ['users', 'settings', 'story_catalog', 'characters', 'rooms', 'room_members',
    'story_preparation_jobs', 'story_preparation_revisions', 'story_preparation_uploads']
  const result = await pool.query(tables.map((table) =>
    `SELECT '${table}' AS table_name, count(*)::int AS count FROM public.${table}`).join(' UNION ALL '))
  return Object.fromEntries(result.rows.map((row) => [row.table_name, Number(row.count)]))
}

async function bucketKeys() {
  const client = storageClientFromManifest()
  try {
    const keys = []
    let token
    do {
      const page = await client.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token, MaxKeys: 1000 }))
      for (const object of page.Contents ?? []) if (object.Key) keys.push(object.Key)
      token = page.IsTruncated ? page.NextContinuationToken : undefined
    } while (token)
    return keys
  } finally {
    client.destroy()
  }
}

async function putObject(key, body = 'fixture') {
  const client = storageClientFromManifest()
  try {
    await client.send(new PutObjectCommand({ Bucket: bucket, Key: key, Body: body }))
  } finally {
    client.destroy()
  }
}

async function deleteObject(key) {
  const client = storageClientFromManifest()
  try {
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }))
  } finally {
    client.destroy()
  }
}

async function lifecycleOptions(overrides = {}) {
  return {
    manifest,
    manifestHash: manifest.manifestHash,
    secretStore: secretStore(),
    seedPlan: SEED_PLAN,
    preparePins: async ({ pool }) => createPreparedPin(pool),
    ...overrides,
  }
}

function assertNoSecretLeak(value, label) {
  const text = JSON.stringify(value)
  for (const secret of secretsToProtect) {
    assert.equal(text.includes(secret), false, label + ' leaked a fixture secret')
  }
}

async function runScenario(name, fn) {
  const startedAt = new Date().toISOString()
  try {
    const evidence = await fn()
    report.scenarios.push({ name, status: 'passed', startedAt, finishedAt: new Date().toISOString(), evidence })
  } catch (error) {
    const safe = error instanceof Error ? { name: error.name, message: String(error.message).slice(0, 500) } : { name: 'Error' }
    assertNoSecretLeak(safe, 'scenario failure')
    report.scenarios.push({ name, status: 'failed', startedAt, finishedAt: new Date().toISOString(), error: safe })
  }
}

async function main() {
  const context = await exec('docker', ['context', 'show'], { encoding: 'utf8', windowsHide: true })
  const contextName = context.stdout.trim()
  const endpoint = await exec('docker', ['context', 'inspect', contextName, '--format', '{{.Endpoints.docker.Host}}'],
    { encoding: 'utf8', windowsHide: true })
  const candidate = process.env.DOCKER_CONTEXT ? endpoint.stdout.trim()
    : process.env.DOCKER_HOST || endpoint.stdout.trim()
  assert.match(candidate, /^(?:unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/i, 'Choose a local Docker context')
  containerHost = candidate

  temp = await mkdtemp(path.join(os.tmpdir(), 'aikp-target-fixture-'))
  const certs = await prepareCertificate()
  report.fixture.temporaryDirectory = path.basename(temp)

  const pgCerts = certs.pgCerts
  const s3Certs = certs.s3Certs
  const pgName = 'aikp-target-pg-' + id
  const s3Name = 'aikp-target-s3-' + id
  pgId = await docker('run', '-d', '--name', pgName, '--label', 'aikp.target-fixture=' + id,
    '-p', '127.0.0.1::5432', '-v', pgCerts + ':/certs:ro',
    '-e', 'POSTGRES_USER=' + dbRole, '-e', 'POSTGRES_PASSWORD=' + dbPassword, '-e', 'POSTGRES_DB=' + dbName,
    'postgres:16', 'sh', '-c',
    'mkdir -p /run/certs && cp /certs/* /run/certs/ && chown postgres:postgres /run/certs/* && ' +
    'chmod 600 /run/certs/server.key && chmod 644 /run/certs/server.crt /run/certs/ca.crt && ' +
    'exec docker-entrypoint.sh postgres -c ssl=on -c ssl_cert_file=/run/certs/server.crt ' +
    '-c ssl_key_file=/run/certs/server.key -c ssl_ca_file=/run/certs/ca.crt')
  assert.match(pgId, /^[a-f0-9]{64}$/, 'Docker did not return a PostgreSQL container ID')
  const pgMapping = await docker('port', pgId, '5432/tcp')
  const pgMatch = /^127\.0\.0\.1:(\d+)$/.exec(pgMapping)
  assert(pgMatch, 'PostgreSQL fixture must publish on IPv4 loopback')
  pgPort = Number(pgMatch[1])

  s3Id = await docker('run', '-d', '--name', s3Name, '--label', 'aikp.target-fixture=' + id,
    '-p', '127.0.0.1::9000', '-v', s3Certs + ':/certs:ro',
    '-e', 'MINIO_ROOT_USER=' + s3User, '-e', 'MINIO_ROOT_PASSWORD=' + s3Password,
    'minio/minio:latest', 'server', '/data', '--certs-dir', '/certs',
    '--address', ':9000', '--console-address', ':9001')
  assert.match(s3Id, /^[a-f0-9]{64}$/, 'Docker did not return an object-storage container ID')
  const s3Mapping = await docker('port', s3Id, '9000/tcp')
  const s3Match = /^127\.0\.0\.1:(\d+)$/.exec(s3Mapping)
  assert(s3Match, 'Object-storage fixture must publish on IPv4 loopback')
  s3Port = Number(s3Match[1])
  report.fixture.containerIds = { postgres: pgId, objectStorage: s3Id }
  report.fixture.ports = { postgres: pgPort, objectStorage: s3Port }

  let ready = false
  for (let attempt = 0; attempt < 60; attempt++) {
    const client = new Pool({
      host: '127.0.0.1', port: pgPort, user: dbRole, password: dbPassword, database: dbName,
      ssl: { ca: certs.caPem, rejectUnauthorized: true }, connectionTimeoutMillis: 800,
    })
    try {
      const result = await client.query(`
        SELECT current_database() AS database, current_user AS role,
          (SELECT oid::text FROM pg_database WHERE datname = current_database()) AS database_oid,
          (SELECT oid::text FROM pg_roles WHERE rolname = current_user) AS role_oid,
          current_setting('server_version_num') AS server_version_num,
          (SELECT system_identifier::text FROM pg_control_system()) AS system_identifier,
          (SELECT ssl FROM pg_stat_ssl WHERE pid = pg_backend_pid()) AS ssl`)
      const row = result.rows[0]
      dbIdentity = {
        database: row.database, role: row.role,
        databaseOid: Number(row.database_oid), roleOid: Number(row.role_oid),
        serverVersionNum: Number(row.server_version_num),
        systemIdentifier: row.system_identifier, ssl: row.ssl,
      }
      assert.equal(dbIdentity.ssl, true)
      ready = true
      await client.end()
      break
    } catch {
      await client.end().catch(() => {})
      await sleep(500)
    }
  }
  assert(ready, 'Disposable PostgreSQL fixture did not become ready')
  report.fixture.databaseIdentity = dbIdentity

  await withPool(async (pool) => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      await initializePostgresAccounts(client)
      await initializePostgresStories(client)
      await initializePostgresStoryPreparation(client)
      await installPostgresRoomSchema(client, true, true)
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {})
      throw error
    } finally {
      client.release()
    }
  })

  let bucketReady = false
  for (let attempt = 0; attempt < 60; attempt++) {
    const client = storageClientFromManifestFor(certs, s3Port)
    try {
      try {
        await client.send(new HeadBucketCommand({ Bucket: bucket }))
      } catch (error) {
        if (error?.$metadata?.httpStatusCode === 404) {
          await client.send(new CreateBucketCommand({ Bucket: bucket }))
        } else {
          throw error
        }
      }
      const head = await client.send(new HeadBucketCommand({ Bucket: bucket }))
      report.fixture.objectStorageHead = {
        status: head.$metadata?.httpStatusCode ?? 200,
        regionHeader: head.$metadata?.httpHeaders?.['x-amz-bucket-region'] ?? null,
      }
      bucketReady = true
      client.destroy()
      break
    } catch {
      client.destroy()
      await sleep(500)
    }
  }
  assert(bucketReady, 'Disposable object-storage fixture did not become ready')

  const controllerPort = await startController()
  manifest = buildManifest(controllerPort)
  secretsMap = buildSecrets(certs)
  report.fixture.controllerPort = controllerPort
  report.fixture.manifestHash = manifest.manifestHash

  await runScenario('success-seed-cleanup-idempotent', async () => {
    controllerMode = 'valid'
    await withPool(async (pool) => {
      assert.deepEqual(Object.values(await databaseEmptyCount(pool)).every((count) => count === 0), true)
    })
    assert.deepEqual(await bucketKeys(), [])
    const prefixObjectKeys = [objectPrefix + 'stories/1/source.txt', objectPrefix + 'stories/1/prepared.bin']
    const outsideObjectKey = 'unrelated/retain.txt'
    const proof = await executeTargetFixtureLifecycle(await lifecycleOptions({
      runAfterSeed: async ({ storageClient, storage }) => {
        for (const key of prefixObjectKeys) {
          await storageClient.send(new PutObjectCommand({ Bucket: storage.bucket, Key: key, Body: 'synthetic' }))
        }
        await storageClient.send(new PutObjectCommand({
          Bucket: storage.bucket, Key: outsideObjectKey, Body: 'retain',
        }))
      },
    }))
    assertNoSecretLeak(proof, 'success proof')
    assert.equal(proof.status, 'passed')
    assert.equal(proof.error, null)
    assert.equal(proof.seed.counts.catalog.metadataRows, 120)
    assert.equal(proof.seed.counts.catalog.catalogOwners, 12)
    assert.equal(proof.seed.counts.catalog.largestLibrary, 40)
    assert.deepEqual(proof.seed.counts.fixture, {
      users: 12, settings: 12, characters: 10, rooms: 6, roomMembers: 10,
    })
    assert.equal(proof.cleanup.triggered, true)
    assert.equal(proof.cleanup.complete, true)
    assert.equal(proof.cleanup.database.remainingFixtureRows, 0)
    assert.equal(proof.cleanup.database.otherRows, 0)
    assert.equal(proof.cleanup.database.deleted.users, 12)
    assert.equal(proof.cleanup.database.deleted.settings, 12)
    assert.equal(proof.cleanup.database.deleted.story_catalog, 120)
    assert.equal(proof.cleanup.database.deleted.rooms, 6)
    assert.equal(proof.cleanup.database.deleted.room_members, 10)
    assert.equal(proof.cleanup.database.deleted.characters, 10)
    assert.equal(proof.cleanup.objectStorage.deleted, 2)
    assert.equal(proof.cleanup.objectStorage.prefixRemaining, 0)
    assert.equal(proof.cleanup.objectStorage.objectsOutsidePrefix, 1)
    assert.equal(proof.cleanup.objectStorage.retained.length, 1)
    assert.deepEqual(proof.cleanup.database.droppedResources, { database: false, role: false, schema: false })
    assert.deepEqual(proof.cleanup.objectStorage.droppedResources, { bucket: false })
    assert.equal(proof.redaction.verified, true)
    assert.equal(proof.redaction.replaced, 0)

    const postDatabase = await withPool(async (pool) => {
      const counts = await databaseEmptyCount(pool)
      const schema = await pool.query(`
        SELECT count(*)::int AS count FROM pg_tables WHERE schemaname = 'public'
          AND tablename = ANY($1::text[])`, [['users', 'rooms', 'story_catalog']])
      const identity = await pool.query('SELECT current_database() AS database, current_user AS role')
      const roleStillExists = await pool.query(
        'SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = current_user) AS exists')
      return {
        tables: counts,
        schemaTablesStillPresent: Number(schema.rows[0].count),
        databaseStillExists: identity.rows[0].database === dbName,
        roleStillExists: roleStillExists.rows[0].exists === true,
      }
    })
    assert.equal(Object.values(postDatabase.tables).every((count) => count === 0), true)
    assert.equal(postDatabase.schemaTablesStillPresent, 3)
    assert.equal(postDatabase.databaseStillExists, true)
    assert.equal(postDatabase.roleStillExists, true)
    const remainingKeys = await bucketKeys()
    assert.deepEqual(remainingKeys, [outsideObjectKey])
    assert.equal(remainingKeys.includes(prefixObjectKeys[0]), false)
    assert.equal(remainingKeys.includes(prefixObjectKeys[1]), false)

    const secondCleanup = await (async () => {
      const confirmation = proof.fixture
      return await withPool(async (pool) => {
        const database = await cleanupTargetDatabase(pool, { confirmation, plan: SEED_PLAN })
        const storage = storageClientFromManifest()
        try {
          const objectStorage = await cleanupTargetObjectStorage(storage, {
            bucket: manifest.objectStorage.bucket, region: manifest.objectStorage.region,
            endpoint: manifest.objectStorage.endpoint, forcePathStyle: true,
            tls: { ca: caPem, rejectUnauthorized: true },
            clientConfig: {},
          }, confirmation)
          return { database, objectStorage }
        } finally {
          storage.destroy()
        }
      })
    })()
    assert.equal(secondCleanup.database.totalDeleted, 0)
    assert.equal(secondCleanup.database.remainingFixtureRows, 0)
    assert.equal(secondCleanup.database.complete, true)
    assert.equal(secondCleanup.objectStorage.deleted, 0)
    assert.equal(secondCleanup.objectStorage.prefixRemaining, 0)
    assert.equal(secondCleanup.objectStorage.objectsOutsidePrefix, 1)
    await deleteObject(outsideObjectKey)
    assert.deepEqual(await bucketKeys(), [])

    const environment = await createTargetDependencyEnvironment({
      manifest, secrets: {
        database: { password: dbPassword, caPem },
        objectStorage: {
          accessKeyId: s3User, secretAccessKey: s3Password, caPem,
        },
        controller: { token: controllerToken, caPem },
      },
      optional: { directory: path.join(temp, 'injection') },
    })
    const injectedUrl = new URL(environment.env.DATABASE_URL)
    assert.equal(injectedUrl.username, dbRole)
    assert.equal(injectedUrl.password, dbPassword)
    assert.equal(injectedUrl.searchParams.get('sslmode'), 'verify-full')
    assert.equal(environment.env.AWS_EC2_METADATA_DISABLED, 'true')
    assert.equal(environment.env.STORY_S3_FORCE_PATH_STYLE, 'true')
    const envCheck = {
      databaseUrlSslMode: injectedUrl.searchParams.get('sslmode'),
      s3ForcePathStyle: environment.env.STORY_S3_FORCE_PATH_STYLE,
      metadataDisabled: environment.env.AWS_EC2_METADATA_DISABLED,
      caFileCount: Object.keys(environment.files).length,
    }
    const envCleanup = await environment.cleanup()
    assert.equal(envCleanup.temporaryTlsRemoved, true)
    await assert.rejects(readFile(environment.files.extraCa), (error) => error.code === 'ENOENT')
    const failedInjection = await runWithTargetDependencyEnvironment({
      manifest, secrets: {
        database: { password: dbPassword, caPem },
        objectStorage: { accessKeyId: s3User, secretAccessKey: s3Password, caPem },
        controller: { token: controllerToken, caPem },
      },
      optional: { directory: path.join(temp, 'injection-failure') },
    }, async (env) => {
      assert.equal(env.AWS_EC2_METADATA_DISABLED, 'true')
      throw new Error('simulated injected environment failure ' + dbPassword)
    })
    assert.ok(failedInjection.error instanceof Error)
    assert.equal(failedInjection.cleanup.temporaryTlsRemoved, true)

    return {
      seed: proof.seed,
      preflight: { database: proof.preflight.database, objectStorage: proof.preflight.objectStorage },
      cleanup: proof.cleanup,
      postCleanupDatabase: postDatabase,
      postCleanupObjects: { retainedOutsidePrefix: 1, prefixEmpty: true },
      idempotentCleanup: {
        database: { totalDeleted: secondCleanup.database.totalDeleted, remainingFixtureRows: 0 },
        objectStorage: { deleted: secondCleanup.objectStorage.deleted, prefixRemaining: 0 },
      },
      injection: { ...envCheck, scratchCleanup: envCleanup, failureScratchCleanup: failedInjection.cleanup },
      redaction: proof.redaction,
    }
  })

  await runScenario('failure-after-seed-cleans-up-and-redacts', async () => {
    controllerMode = 'valid'
    assert.deepEqual(await bucketKeys(), [])
    const outsideObjectKey = 'unrelated/keep-on-failure.txt'
    const proof = await executeTargetFixtureLifecycle(await lifecycleOptions({
      runAfterSeed: async ({ storageClient, storage }) => {
        await storageClient.send(new PutObjectCommand({
          Bucket: storage.bucket, Key: objectPrefix + 'stories/failure.txt', Body: 'partial',
        }))
        await storageClient.send(new PutObjectCommand({
          Bucket: storage.bucket, Key: outsideObjectKey, Body: 'retain',
        }))
        throw new Error('simulated failure ' + dbPassword + ' ' + s3Password)
      },
    }))
    assertNoSecretLeak(proof, 'failure proof')
    assert.equal(proof.status, 'failed')
    assert.equal(proof.error.stage, 'runAfterSeed')
    assert.equal(proof.cleanup.triggered, true)
    assert.equal(proof.cleanup.complete, true)
    assert.equal(proof.cleanup.database.remainingFixtureRows, 0)
    assert.equal(proof.cleanup.database.deleted.users, 12)
    assert.equal(proof.cleanup.database.deleted.story_catalog, 120)
    assert.equal(proof.cleanup.database.deleted.story_preparation_jobs, 1)
    assert.equal(proof.cleanup.database.deleted.story_preparation_revisions, 1)
    assert.equal(proof.cleanup.objectStorage.deleted, 1)
    assert.equal(proof.cleanup.objectStorage.prefixRemaining, 0)
    assert.equal(proof.cleanup.objectStorage.objectsOutsidePrefix, 1)
    assert.equal(proof.redaction.replaced, 0)
    assert.deepEqual(await bucketKeys(), [outsideObjectKey])
    await deleteObject(outsideObjectKey)
    const database = await withPool((pool) => databaseEmptyCount(pool))
    assert.equal(Object.values(database).every((count) => count === 0), true)
    return {
      error: proof.error,
      cleanup: {
        database: {
          totalDeleted: proof.cleanup.database.totalDeleted,
          remainingFixtureRows: proof.cleanup.database.remainingFixtureRows,
        },
        objectStorage: {
          deleted: proof.cleanup.objectStorage.deleted,
          prefixRemaining: proof.cleanup.objectStorage.prefixRemaining,
          objectsOutsidePrefix: proof.cleanup.objectStorage.objectsOutsidePrefix,
        },
      },
      redaction: proof.redaction,
    }
  })

  await runScenario('partial-seed-failure-cleans-catalog-characters-and-users', async () => {
    controllerMode = 'valid'
    const proof = await executeTargetFixtureLifecycle(await lifecycleOptions({
      preparePins: async () => [{
        story_id: 'metadata-1.txt', story_owner_id: 1, revision: randomUUID(),
        source_revision: randomUUID(), objects: {}, job_id: randomUUID(),
      }],
    }))
    assertNoSecretLeak(proof, 'partial seed proof')
    assert.equal(proof.status, 'failed')
    assert.equal(proof.error.stage, 'seed')
    assert.equal(proof.error.code, 'SEED_FAILED')
    assert.equal(proof.cleanup.triggered, true)
    assert.equal(proof.cleanup.complete, true)
    assert.equal(proof.cleanup.database.remainingFixtureRows, 0)
    assert.equal(proof.cleanup.database.deleted.users, 12)
    assert.equal(proof.cleanup.database.deleted.story_catalog, 120)
    assert.equal(proof.cleanup.database.deleted.characters, 10)
    assert.equal(proof.cleanup.database.deleted.rooms, 0)
    assert.equal(proof.cleanup.objectStorage.deleted, 0)
    const database = await withPool((pool) => databaseEmptyCount(pool))
    assert.equal(Object.values(database).every((count) => count === 0), true)
    return {
      error: proof.error,
      cleanup: {
        database: {
          deleted: {
            users: proof.cleanup.database.deleted.users,
            settings: proof.cleanup.database.deleted.settings,
            story_catalog: proof.cleanup.database.deleted.story_catalog,
            characters: proof.cleanup.database.deleted.characters,
            rooms: proof.cleanup.database.deleted.rooms,
          },
          remainingFixtureRows: proof.cleanup.database.remainingFixtureRows,
        },
        objectStorage: { deleted: proof.cleanup.objectStorage.deleted, prefixRemaining: 0 },
      },
    }
  })

  await runScenario('abort-during-seed-cleans-partial-initialization', async () => {
    controllerMode = 'valid'
    const controller = new AbortController()
    const proof = await executeTargetFixtureLifecycle(await lifecycleOptions({
      signal: controller.signal,
      preparePins: async ({ pool }) => {
        const { rows: [count] } = await pool.query('SELECT count(*)::int AS count FROM story_catalog')
        assert.equal(Number(count.count), 120)
        controller.abort()
        return []
      },
    }))
    assertNoSecretLeak(proof, 'abort proof')
    assert.equal(proof.status, 'failed')
    assert.equal(proof.error.stage, 'seed')
    assert.equal(proof.error.code, 'ABORTED')
    assert.equal(proof.cleanup.triggered, true)
    assert.equal(proof.cleanup.complete, true)
    assert.equal(proof.cleanup.database.remainingFixtureRows, 0)
    assert.equal(proof.cleanup.database.deleted.users, 12)
    assert.equal(proof.cleanup.database.deleted.story_catalog, 120)
    const database = await withPool((pool) => databaseEmptyCount(pool))
    assert.equal(Object.values(database).every((count) => count === 0), true)
    return {
      error: proof.error,
      cleanup: {
        database: {
          deleted: {
            users: proof.cleanup.database.deleted.users,
            story_catalog: proof.cleanup.database.deleted.story_catalog,
          },
          remainingFixtureRows: proof.cleanup.database.remainingFixtureRows,
        },
      },
    }
  })

  await runScenario('failed-or-aborted-startup-runs-quiescence-without-asset-deletion', async () => {
    controllerMode = 'valid'
    const cases = []
    for (const cancelled of [false, true]) {
      const controller = new AbortController()
      let quiescenceCalls = 0
      const proof = await executeTargetFixtureLifecycle(await lifecycleOptions({
        signal: controller.signal,
        beforeSeed: async () => {
          if (cancelled) controller.abort()
          else throw new Error('simulated readiness failure')
        },
        preparePins: async () => {
          assert.fail('startup failure must prevent seeding')
        },
        beforeCleanup: async () => {
          quiescenceCalls++
          if (cancelled) throw Object.assign(new Error('simulated controller timeout'), { code: 'LIFECYCLE_TIMEOUT' })
        },
      }))
      assert.equal(quiescenceCalls, 1)
      assert.equal(proof.status, 'failed')
      assert.equal(proof.error.stage, 'beforeSeed')
      assert.equal(proof.seed, null)
      assert.equal(proof.cleanup.triggered, false)
      assert.equal(proof.cleanup.reason, 'no-write-started')
      assert.deepEqual(proof.cleanup.quiescence, { complete: !cancelled })
      assert.equal(proof.cleanup.complete, !cancelled)
      if (cancelled) {
        assert.equal(proof.error.code, 'ABORTED')
        assert.deepEqual(proof.cleanup.errors, [{ code: 'LIFECYCLE_TIMEOUT', stage: 'cleanup.quiesce' }])
      }
      cases.push({ cancelled, error: proof.error, cleanup: proof.cleanup })
    }
    const database = await withPool((pool) => databaseEmptyCount(pool))
    assert.ok(Object.values(database).every((count) => count === 0))
    assert.deepEqual(await bucketKeys(), [])
    return cases
  })

  await runScenario('verification-failures-never-modify-remote-fixture', async () => {
    const results = {}
    controllerMode = 'valid'
    const sentinelUser = { id: 999999, username: 'sentinel-keep', password_hash: 'fixture-only', created_at: 0 }
    const insertSentinel = () => withPool((pool) => pool.query(
      'INSERT INTO users (id, username, password_hash, created_at) VALUES ($1, $2, $3, $4)',
      [sentinelUser.id, sentinelUser.username, sentinelUser.password_hash, sentinelUser.created_at]))
    const sentinelPresent = () => withPool(async (pool) => {
      const result = await pool.query('SELECT username FROM users WHERE id = $1', [sentinelUser.id])
      return result.rows[0]?.username === sentinelUser.username
    })
    const cleanupSentinel = () => withPool((pool) => pool.query('DELETE FROM users WHERE id = $1', [sentinelUser.id]))

    const baseStore = secretsMap
    const cases = [
      {
        name: 'wrong-database-ca',
        store: { ...baseStore, 'secret://local-fixture/postgres-ca': await readFile(path.join(temp, 'other-ca.crt'), 'utf8') },
        expected: { stage: 'probe', code: 'DATABASE_PROBE_FAILED' },
      },
      {
        name: 'wrong-database-password',
        store: { ...baseStore,
          'secret://local-fixture/postgres-credentials': JSON.stringify({ password: 'wrong-password' }) },
        expected: { stage: 'probe', code: 'DATABASE_PROBE_FAILED' },
      },
      {
        name: 'controller-identity-mismatch',
        mode: 'wrong-identity',
        expected: { stage: 'probe', code: 'FIXTURE_IDENTITY_MISMATCH' },
      },
      {
        name: 'controller-non-dedicated',
        mode: 'non-dedicated',
        expected: { stage: 'confirmation', code: 'INVALID_VALUE' },
      },
      {
        name: 'controller-production-boundary',
        mode: 'production',
        expected: { stage: 'confirmation', code: 'INVALID_VALUE' },
      },
      {
        name: 'controller-wrong-prefix',
        mode: 'wrong-prefix',
        expected: { stage: 'confirmation', code: 'FIXTURE_CONFIRMATION_MISMATCH' },
      },
    ]
    await insertSentinel()
    try {
      for (const entry of cases) {
        controllerMode = entry.mode ?? 'valid'
        const proof = await executeTargetFixtureLifecycle(await lifecycleOptions({
          secretStore: async (ref) => {
            if (!Object.hasOwn(entry.store ?? baseStore, ref)) throw new Error('unknown ref')
            return (entry.store ?? baseStore)[ref]
          },
        }))
        assertNoSecretLeak(proof, entry.name + ' proof')
        assert.equal(proof.status, 'failed', entry.name)
        assert.equal(proof.error.stage, entry.expected.stage, entry.name)
        assert.equal(proof.error.code, entry.expected.code, entry.name)
        assert.equal(proof.cleanup.triggered, false, entry.name)
        assert.equal(await sentinelPresent(), true, entry.name + ' modified users')
        const fixtureUsers = await withPool((pool) => pool.query(
          `SELECT count(*)::int AS count FROM users WHERE username ~ '^fixture-[0-9]+$'`))
        assert.equal(Number(fixtureUsers.rows[0].count), 0, entry.name + ' wrote fixture rows')
        results[entry.name] = {
          error: proof.error, cleanupTriggered: false, sentinelPreserved: true,
        }
      }
    } finally {
      controllerMode = 'valid'
      await cleanupSentinel()
    }

    const sentinelKey = 'sentinel/keep-verification.txt'
    await putObject(sentinelKey)
    try {
      const s3Cases = [
        {
          name: 'wrong-object-storage-ca',
          store: { ...baseStore, 'secret://local-fixture/s3-ca': await readFile(path.join(temp, 'other-ca.crt'), 'utf8') },
          expected: { stage: 'probe', code: 'OBJECT_STORAGE_UNAVAILABLE' },
        },
        {
          name: 'wrong-object-storage-credentials',
          store: { ...baseStore,
            'secret://local-fixture/s3-credentials': JSON.stringify({
              accessKeyId: 'wrong-access-key', secretAccessKey: 'wrong-secret-key',
            }) },
          expected: { stage: 'probe', code: 'OBJECT_STORAGE_ACCESS_DENIED' },
        },
        {
          name: 'non-empty-bucket',
          expected: { stage: 'probe', code: 'OBJECT_STORAGE_NOT_EMPTY' },
        },
      ]
      for (const entry of s3Cases) {
        controllerMode = 'valid'
        const proof = await executeTargetFixtureLifecycle(await lifecycleOptions({
          secretStore: async (ref) => {
            if (!Object.hasOwn(entry.store ?? baseStore, ref)) throw new Error('unknown ref')
            return (entry.store ?? baseStore)[ref]
          },
        }))
        assertNoSecretLeak(proof, entry.name + ' proof')
        assert.equal(proof.status, 'failed', entry.name)
        assert.equal(proof.error.stage, entry.expected.stage, entry.name)
        assert.equal(proof.error.code, entry.expected.code, entry.name)
        assert.equal(proof.cleanup.triggered, false, entry.name)
        assert.deepEqual(await bucketKeys(), [sentinelKey], entry.name + ' modified bucket')
        const database = await withPool((pool) => databaseEmptyCount(pool))
        assert.equal(Object.values(database).every((count) => count === 0), true, entry.name)
        results[entry.name] = {
          error: proof.error, cleanupTriggered: false, sentinelObjectPreserved: true,
        }
      }

      controllerMode = 'valid'
      const policyClient = storageClientFromManifest()
      try {
        await policyClient.send(new PutBucketPolicyCommand({
          Bucket: bucket,
          Policy: JSON.stringify({
            Version: '2012-10-17',
            Statement: [{
              Effect: 'Allow', Principal: { AWS: ['*'] }, Action: ['s3:ListBucket'],
              Resource: ['arn:aws:s3:::' + bucket],
            }],
          }),
        }))
        const proof = await executeTargetFixtureLifecycle(await lifecycleOptions())
        assertNoSecretLeak(proof, 'public bucket proof')
        assert.equal(proof.status, 'failed')
        assert.equal(proof.error.stage, 'probe')
        assert.equal(proof.error.code, 'OBJECT_STORAGE_PUBLIC')
        assert.equal(proof.cleanup.triggered, false)
        assert.deepEqual(await bucketKeys(), [sentinelKey])
        results['public-bucket-policy'] = {
          error: proof.error, cleanupTriggered: false, sentinelObjectPreserved: true,
        }
      } finally {
        await policyClient.send(new DeleteBucketPolicyCommand({ Bucket: bucket })).catch(() => {})
        policyClient.destroy()
      }
    } finally {
      await deleteObject(sentinelKey)
    }
    return results
  })

  await runScenario('cleanup-requires-exact-confirmed-identity', async () => {
    controllerMode = 'valid'
    const proof = await executeTargetFixtureLifecycle(await lifecycleOptions())
    assert.equal(proof.status, 'passed')
    // Seed again directly so cleanup can be attempted with a wrong identity.
    await withPool(async (pool) => {
      await seedTargetFixture({ pool, plan: SEED_PLAN, preparePins: async () => createPreparedPin(pool) })
      const before = await pool.query('SELECT count(*)::int AS count FROM users')
      assert.equal(Number(before.rows[0].count), 12)
      const wrongConfirmation = structuredClone(proof.fixture)
      wrongConfirmation.database.databaseOid += 1
      await assert.rejects(cleanupTargetDatabase(pool, { confirmation: wrongConfirmation, plan: SEED_PLAN }),
        (error) => error.code === 'FIXTURE_IDENTITY_MISMATCH')
      const stillThere = await pool.query('SELECT count(*)::int AS count FROM users')
      assert.equal(Number(stillThere.rows[0].count), 12)
      const cleanup = await cleanupTargetDatabase(pool, { confirmation: proof.fixture, plan: SEED_PLAN })
      assert.equal(cleanup.remainingFixtureRows, 0)
      assert.equal(cleanup.deleted.users, 12)
      assert.equal(cleanup.complete, true)
    })

    const storage = storageClientFromManifest()
    try {
      const prefixKey = objectPrefix + 'stories/guard.txt'
      await storage.send(new PutObjectCommand({ Bucket: bucket, Key: prefixKey, Body: 'guard' }))
      const wrongStorage = {
        bucket, region: manifest.objectStorage.region, endpoint: manifest.objectStorage.endpoint,
        forcePathStyle: true, tls: { ca: caPem, rejectUnauthorized: true }, clientConfig: {},
      }
      const wrongConfirmation = structuredClone(proof.fixture)
      wrongConfirmation.objectStorage.bucket = 'other-bucket'
      await assert.rejects(cleanupTargetObjectStorage(storage, wrongStorage, wrongConfirmation),
        (error) => error.code === 'FIXTURE_CONFIRMATION_MISMATCH')
      assert.deepEqual(await bucketKeys(), [prefixKey])
      const cleanup = await cleanupTargetObjectStorage(storage, wrongStorage, proof.fixture)
      assert.equal(cleanup.deleted, 1)
      assert.equal(cleanup.prefixRemaining, 0)
      assert.equal(cleanup.complete, true)
      assert.deepEqual(await bucketKeys(), [])
    } finally {
      storage.destroy()
    }
    return {
      wrongIdentityRejectedWithoutDeletes: true,
      wrongBucketRejectedWithoutDeletes: true,
      exactIdentityCleanupComplete: true,
    }
  })

  const databaseFinal = await withPool((pool) => databaseEmptyCount(pool))
  report.finalFixtureState = { database: databaseFinal, bucketKeys: await bucketKeys() }
  assert.equal(Object.values(databaseFinal).every((count) => count === 0), true)
  assert.deepEqual(report.finalFixtureState.bucketKeys, [])
  assert.equal(report.scenarios.every((scenario) => scenario.status === 'passed'), true)
  exitCode = 0
}

// Factory used before manifest exists.
function storageClientFromManifestFor(certs, s3PortValue) {
  return new S3Client({
    region: 'us-east-1',
    endpoint: 'https://127.0.0.1:' + s3PortValue,
    forcePathStyle: true,
    credentials: { accessKeyId: s3User, secretAccessKey: s3Password },
    requestHandler: { httpsAgent: new https.Agent({ ca: certs.caPem, rejectUnauthorized: true, keepAlive: true }) },
    maxAttempts: 1,
    requestChecksumCalculation: 'WHEN_REQUIRED',
    responseChecksumValidation: 'WHEN_REQUIRED',
  })
}

let runError = null
try {
  await main()
} catch (error) {
  runError = error
  exitCode = 1
  report.error = error instanceof Error ? { name: error.name, message: String(error.message).slice(0, 500) } : { name: 'Error' }
} finally {
  if (controllerServer) {
    await new Promise((resolve) => controllerServer.close(resolve))
  }
  const containerCleanup = {}
  for (const [role, containerId] of [['postgres', pgId], ['objectStorage', s3Id]]) {
    if (!containerId || !/^[a-f0-9]{64}$/.test(containerId)) continue
    let removed = false
    try {
      await docker('rm', '-f', containerId)
    } catch {}
    try {
      await docker('inspect', containerId)
    } catch {
      removed = true
    }
    containerCleanup[role] = { id: containerId, removed }
  }
  containerCleanup.complete = Object.values(containerCleanup)
    .filter((entry) => entry && typeof entry === 'object')
    .every((entry) => entry.removed === true)
  report.containerCleanup = containerCleanup
  if (temp) {
    let removed = true
    await rm(temp, { recursive: true, force: true })
    try {
      await stat(temp)
      removed = false
    } catch (error) {
      removed = error.code === 'ENOENT'
    }
    report.temporaryFilesCleanup = { directory: path.basename(temp), removed }
  } else {
    report.temporaryFilesCleanup = { directory: null, removed: true }
  }
  if (!report.containerCleanup.complete || !report.temporaryFilesCleanup.removed) exitCode = 1
  if (runError && !report.error) {
    report.error = { name: runError.name, message: String(runError.message).slice(0, 500) }
  }
  report.finishedAt = new Date().toISOString()
  report.fixture.controllerConfirmationRequests = controllerRequests
  report.exitCode = exitCode
  report.status = exitCode === 0 ? 'passed' : 'failed'
  const safe = JSON.stringify(report)
  let leaked = false
  for (const secret of secretsToProtect) if (safe.includes(secret)) leaked = true
  if (leaked) {
    report.status = 'failed'
    report.exitCode = 1
    report.error = { name: 'SecretLeakPrevented', message: 'fixture proof contained a secret value' }
    // Rebuild without raw error text as a final boundary.
    const clean = { ...report }
    delete clean.error
    clean.error = { name: 'SecretLeakPrevented', message: 'fixture proof contained a secret value' }
    await writeFile(path.join(output, 'fixture-proof.json'), JSON.stringify(clean, null, 2) + '\n')
    exitCode = 1
  } else {
    await writeFile(path.join(output, 'fixture-proof.json'), JSON.stringify(report, null, 2) + '\n')
  }
  await writeFile(path.join(output, 'exit-code.txt'), String(report.exitCode) + '\n')
  console.log(JSON.stringify({
    status: report.status, exitCode: report.exitCode,
    scenarioCount: report.scenarios.length,
    passedScenarios: report.scenarios.filter((scenario) => scenario.status === 'passed').length,
    fixtureProof: path.join(output, 'fixture-proof.json'),
  }))
  process.exitCode = report.exitCode
}
