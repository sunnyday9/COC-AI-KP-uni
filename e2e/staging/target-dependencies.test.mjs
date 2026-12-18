import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import test from 'node:test'
import tls from 'node:tls'
import {
  REFERENCE_TARGET_LEASE_MS, REFERENCE_TARGET_RESOURCES, sealTargetManifest,
} from './target-manifest.mjs'
import {
  TargetDependencyError, buildTargetDatabaseConfig, buildTargetObjectStorageConfig,
  collectSecretStrings, createTargetDependencyEnvironment, executeTargetFixtureLifecycle,
  normalizeTargetSeedPlan, redactSecrets, requestFixtureConfirmation,
  resolveTargetDependencySecrets, runTargetFixtureLifecycle, runWithTargetDependencyEnvironment,
  seedTargetFixture, validateFixtureConfirmation,
} from './target-dependencies.mjs'

const SHA = 'd4e7f73edf23d75e57edecc664e4c7cf893d193e'
const CA = tls.rootCertificates[0]

function baseManifest(overrides = {}) {
  return sealTargetManifest({
    schemaVersion: 1,
    runId: 'aikp-126-unit2-fixture',
    deploymentSha: SHA,
    leaseMs: REFERENCE_TARGET_LEASE_MS,
    seed: 126,
    boundary: { environment: 'staging', production: false, dedicated: true },
    secrets: { jwtSecretRef: 'secret://staging-runner/jwt-signing' },
    gateways: Array.from({ length: 6 }, (_, index) => ({
      replicaId: `gateway-${index + 1}`, instanceId: `gateway-instance-${index + 1}`,
      role: 'gateway', revision: SHA, origin: `https://gateway-${index + 1}.staging.example.test`,
      resources: { ...REFERENCE_TARGET_RESOURCES.gateway },
    })),
    roomWorkers: Array.from({ length: 5 }, (_, index) => ({
      replicaId: `room-worker-${index + 1}`, instanceId: `room-worker-instance-${index + 1}`,
      role: 'room-worker', revision: SHA, host: `room-worker-${index + 1}.staging.example.test`,
      metricsTokenSecretRef: `secret://staging-runner/room-worker-${index + 1}-metrics-token`,
      resources: { ...REFERENCE_TARGET_RESOURCES.roomWorker },
    })),
    preparationWorkers: Array.from({ length: 2 }, (_, index) => ({
      replicaId: `preparation-worker-${index + 1}`, instanceId: `preparation-worker-instance-${index + 1}`,
      role: 'preparation-worker', revision: SHA, host: `preparation-worker-${index + 1}.staging.example.test`,
      resources: { ...REFERENCE_TARGET_RESOURCES.preparationWorker },
    })),
    database: {
      host: 'postgres.staging.example.test', port: 5432, name: 'aikp_stage126_target',
      role: 'aikp_stage126_role', sslMode: 'verify-full',
      credentialsSecretRef: 'secret://staging-runner/postgres-credentials',
      caSecretRef: 'secret://staging-runner/postgres-ca',
    },
    objectStorage: {
      endpoint: 'https://s3.staging.example.test', region: 'staging-1',
      bucket: 'aikp-stage126-target', forcePathStyle: true,
      credentialsSecretRef: 'secret://staging-runner/s3-credentials',
      caSecretRef: 'secret://staging-runner/s3-ca',
    },
    controller: {
      endpoint: 'https://controller.staging.example.test',
      credentialsSecretRef: 'secret://staging-runner/controller-credentials',
      caSecretRef: 'secret://staging-runner/controller-ca',
    },
    telemetry: {
      endpoint: 'https://telemetry.staging.example.test',
      credentialsSecretRef: 'secret://staging-runner/telemetry-credentials',
      caSecretRef: 'secret://staging-runner/telemetry-ca',
    },
    cleanup: {
      strategy: 'delete-owned-staging-resources',
      objectPrefix: 'stage126/aikp-126-unit2/',
      verifyEmpty: true,
    },
    placementPolicy: { multiplayerAcrossGateways: true, maxRoomSubscriptionsPerGateway: 1024 },
    ...overrides,
  })
}

function confirmationFor(manifest, overrides = {}) {
  return {
    schemaVersion: 1,
    kind: 'aikp-staging-fixture-confirmation',
    runId: manifest.runId,
    manifestHash: manifest.manifestHash,
    deploymentSha: manifest.deploymentSha,
    boundary: { environment: 'staging', production: false, dedicated: true },
    fixtureId: 'aikp-126-unit2-fixture',
    database: {
      host: manifest.database.host, port: manifest.database.port,
      name: manifest.database.name, role: manifest.database.role,
      databaseOid: 16384, roleOid: 16385, serverVersionNum: 160016,
    },
    objectStorage: {
      endpoint: manifest.objectStorage.endpoint, region: manifest.objectStorage.region,
      bucket: manifest.objectStorage.bucket,
      objectPrefix: manifest.cleanup.objectPrefix,
    },
    cleanupAuthorization: {
      database: 'delete-run-rows', objectStorage: 'delete-prefix',
      dropDatabase: false, dropRole: false, dropBucket: false,
    },
    confirmedAt: '2026-12-18T00:00:00.000Z',
    ...overrides,
  }
}

function secretStore(manifest, overrides = {}) {
  const values = {
    [manifest.database.credentialsSecretRef]: JSON.stringify({ password: 'db-fixture-password-126' }),
    [manifest.database.caSecretRef]: CA,
    [manifest.objectStorage.credentialsSecretRef]: JSON.stringify({
      accessKeyId: 'AKIAFIXTURE126', secretAccessKey: 's3-fixture-secret-126', sessionToken: 's3-session-token-126',
    }),
    [manifest.objectStorage.caSecretRef]: CA,
    [manifest.controller.credentialsSecretRef]: JSON.stringify({ token: 'controller-fixture-token-126' }),
    [manifest.controller.caSecretRef]: CA,
    ...overrides,
  }
  const seen = []
  return {
    seen,
    resolve: async (ref) => {
      seen.push(ref)
      if (!Object.hasOwn(values, ref)) throw new Error('missing secret ' + ref)
      return values[ref]
    },
  }
}

const SEED_PLAN = {
  seed: 126, owners: 8, metadataRows: 120, largeLibrary: 40, artifactsPerFormat: 1,
  rooms: 2, multiRooms: 1, idle: 1,
}

function expectDependencyError(run, code, field) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof TargetDependencyError)
    assert.equal(error.code, code)
    if (field !== undefined) assert.equal(error.field, field)
    return true
  })
}

async function expectDependencyRejection(run, code, field) {
  await assert.rejects(run, (error) => {
    assert.ok(error instanceof TargetDependencyError)
    assert.equal(error.code, code)
    if (field !== undefined) assert.equal(error.field, field)
    return true
  })
}

test('resolves PostgreSQL, S3, CA and controller secrets only through an explicit resolver', async () => {
  const manifest = baseManifest()
  const store = secretStore(manifest)
  const secrets = await resolveTargetDependencySecrets({ manifest, secretStore: store })
  assert.equal(secrets.database.password, 'db-fixture-password-126')
  assert.equal(secrets.database.caPem, CA.trim() + '\n')
  assert.deepEqual(secrets.objectStorage, {
    accessKeyId: 'AKIAFIXTURE126', secretAccessKey: 's3-fixture-secret-126',
    sessionToken: 's3-session-token-126', caPem: CA.trim() + '\n',
  })
  assert.equal(secrets.controller.token, 'controller-fixture-token-126')
  assert.deepEqual(store.seen, [
    manifest.database.credentialsSecretRef, manifest.database.caSecretRef,
    manifest.objectStorage.credentialsSecretRef, manifest.objectStorage.caSecretRef,
    manifest.controller.credentialsSecretRef, manifest.controller.caSecretRef,
  ])

  await expectDependencyRejection(
    resolveTargetDependencySecrets({ manifest, secretStore: null }), 'SECRET_STORE_REQUIRED', 'secretStore')

  const secretValue = 'do-not-print-this-secret-126'
  await expectDependencyRejection(resolveTargetDependencySecrets({
    manifest,
    secretStore: { resolve: async () => { throw new Error('upstream said ' + secretValue) } },
  }), 'SECRET_RESOLUTION_FAILED', 'database.credentialsSecretRef')

  await expectDependencyRejection(resolveTargetDependencySecrets({
    manifest,
    secretStore: { resolve: async () => JSON.stringify({ password: 'pw', unexpected: secretValue }) },
  }), 'UNKNOWN_FIELD', 'database.credentialsSecretRef.unexpected')

  await expectDependencyRejection(resolveTargetDependencySecrets({
    manifest,
    secretStore: { resolve: async () => JSON.stringify({ password: 'pw', username: 'other-role' }) },
  }), 'CREDENTIAL_IDENTITY_MISMATCH', 'database.credentialsSecretRef')

  const badCa = secretStore(manifest, { [manifest.database.caSecretRef]: 'not a certificate' })
  await expectDependencyRejection(
    resolveTargetDependencySecrets({ manifest, secretStore: badCa }),
    'INVALID_CA_CERTIFICATE', 'database.caSecretRef')
})

test('builds explicit verify-full PostgreSQL and private HTTPS S3 configs without credential-chain fallback', () => {
  const manifest = baseManifest()
  const secrets = {
    database: { password: 'db-secret-value', caPem: CA },
    objectStorage: {
      accessKeyId: 'AKIAFIXTURE126', secretAccessKey: 's3-secret-value',
      sessionToken: 's3-session-value', caPem: CA,
    },
  }
  const previous = {
    PGPASSWORD: process.env.PGPASSWORD, AWS_ACCESS_KEY_ID: process.env.AWS_ACCESS_KEY_ID,
    AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
  }
  process.env.PGPASSWORD = 'production-pg-password'
  process.env.AWS_ACCESS_KEY_ID = 'PRODUCTIONACCESSKEY'
  process.env.AWS_SECRET_ACCESS_KEY = 'production-secret-key'
  try {
    const database = buildTargetDatabaseConfig(manifest.database, secrets.database)
    assert.equal(database.host, manifest.database.host)
    assert.equal(database.port, 5432)
    assert.equal(database.database, manifest.database.name)
    assert.equal(database.user, manifest.database.role)
    assert.equal(database.password, secrets.database.password)
    assert.equal(database.ssl.rejectUnauthorized, true)
    assert.equal(database.ssl.ca, CA.trim() + '\n')
    assert.equal(typeof database.ssl.checkServerIdentity, 'function')
    assert.equal(Object.hasOwn(database, 'connectionString'), false)

    const storage = buildTargetObjectStorageConfig(manifest.objectStorage, secrets.objectStorage)
    assert.equal(storage.endpoint, 'https://s3.staging.example.test')
    assert.equal(storage.bucket, manifest.objectStorage.bucket)
    assert.equal(storage.forcePathStyle, true)
    assert.equal(storage.clientConfig.forcePathStyle, true)
    assert.equal(storage.clientConfig.endpoint, 'https://s3.staging.example.test')
    assert.deepEqual(storage.clientConfig.credentials, {
      accessKeyId: 'AKIAFIXTURE126', secretAccessKey: 's3-secret-value', sessionToken: 's3-session-value',
    })
    assert.equal(storage.clientConfig.requestHandler.httpsAgent.options.rejectUnauthorized, true)
    assert.equal(storage.clientConfig.requestHandler.httpsAgent.options.ca, CA.trim() + '\n')
    assert.equal(Object.hasOwn(storage.clientConfig, 'credentialDefaultProvider'), false)
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }

  expectDependencyError(
    () => buildTargetDatabaseConfig({ ...manifest.database, sslMode: 'require' }, secrets.database),
    'INVALID_TLS_MODE', 'database.sslMode')
  expectDependencyError(
    () => buildTargetObjectStorageConfig({ ...manifest.objectStorage, endpoint: 'http://s3.example.test' }, secrets.objectStorage),
    'INSECURE_ENDPOINT', 'objectStorage.endpoint')
  expectDependencyError(
    () => buildTargetObjectStorageConfig({ ...manifest.objectStorage, forcePathStyle: false }, secrets.objectStorage),
    'INVALID_VALUE', 'objectStorage.forcePathStyle')
  expectDependencyError(
    () => buildTargetObjectStorageConfig(manifest.objectStorage, { accessKeyId: 'a' }),
    'SECRET_VALUE_INVALID', 'objectStorage.credentialsSecretRef')
})

test('requires controller-confirmed staging ownership and bounded cleanup authorization', () => {
  const manifest = baseManifest()
  const valid = confirmationFor(manifest)
  assert.deepEqual(validateFixtureConfirmation(manifest, valid), valid)

  const cases = [
    [{ runId: 'other-run' }, 'FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.runId'],
    [{ manifestHash: 'sha256:' + '0'.repeat(64) }, 'FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.manifestHash'],
    [{ deploymentSha: 'f'.repeat(40) }, 'FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.deploymentSha'],
    [{ boundary: { environment: 'production', production: false, dedicated: true } }, 'NON_STAGING_BOUNDARY', 'confirmation.boundary.environment'],
    [{ boundary: { environment: 'staging', production: true, dedicated: true } }, 'INVALID_VALUE', 'confirmation.boundary.production'],
    [{ boundary: { environment: 'staging', production: false, dedicated: false } }, 'INVALID_VALUE', 'confirmation.boundary.dedicated'],
    [{ database: { ...valid.database, databaseOid: 0 } }, 'INVALID_VALUE', 'confirmation.database.databaseOid'],
    [{ database: { ...valid.database, serverVersionNum: 1 } }, 'INVALID_VALUE', 'confirmation.database.serverVersionNum'],
    [{ cleanupAuthorization: { ...valid.cleanupAuthorization, dropDatabase: true } }, 'CLEANUP_AUTHORIZATION_INVALID', 'confirmation.cleanupAuthorization.dropDatabase'],
    [{ cleanupAuthorization: { ...valid.cleanupAuthorization, dropRole: true } }, 'CLEANUP_AUTHORIZATION_INVALID', 'confirmation.cleanupAuthorization.dropRole'],
    [{ cleanupAuthorization: { ...valid.cleanupAuthorization, dropBucket: true } }, 'CLEANUP_AUTHORIZATION_INVALID', 'confirmation.cleanupAuthorization.dropBucket'],
    [{ cleanupAuthorization: { ...valid.cleanupAuthorization, database: 'drop-database' } }, 'CLEANUP_AUTHORIZATION_INVALID', 'confirmation.cleanupAuthorization.database'],
  ]
  for (const [override, code, field] of cases) {
    expectDependencyError(
      () => validateFixtureConfirmation(manifest, confirmationFor(manifest, override)), code, field)
  }
  const wrongDatabase = confirmationFor(manifest)
  wrongDatabase.database.host = 'other.staging.example.test'
  expectDependencyError(() => validateFixtureConfirmation(manifest, wrongDatabase),
    'FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.database.host')
  const wrongBucket = confirmationFor(manifest)
  wrongBucket.objectStorage.bucket = 'other-bucket'
  expectDependencyError(() => validateFixtureConfirmation(manifest, wrongBucket),
    'FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.objectStorage.bucket')
  const wrongPrefix = confirmationFor(manifest)
  wrongPrefix.objectStorage.objectPrefix = 'other-prefix/'
  expectDependencyError(() => validateFixtureConfirmation(manifest, wrongPrefix),
    'FIXTURE_CONFIRMATION_MISMATCH', 'confirmation.objectStorage.objectPrefix')
  const extra = confirmationFor(manifest)
  extra.extra = true
  expectDependencyError(() => validateFixtureConfirmation(manifest, extra), 'UNKNOWN_FIELD', 'confirmation.extra')
  const sharedManifest = { ...manifest, boundary: { ...manifest.boundary, dedicated: false } }
  expectDependencyError(() => validateFixtureConfirmation(sharedManifest, valid),
    'NON_STAGING_BOUNDARY', 'manifest.boundary')
})

test('manifest self-claim or rejected controller confirmation never opens dependencies or mutates remote', async () => {
  const manifest = baseManifest()
  let poolCalls = 0
  let storageCalls = 0
  const proof = await executeTargetFixtureLifecycle({
    manifest,
    seedPlan: SEED_PLAN,
    secretStore: secretStore(manifest),
    fixtureController: async () => confirmationFor(manifest, {
      boundary: { environment: 'staging', production: false, dedicated: false },
    }),
    createPool: () => { poolCalls++; return { query: async () => { throw new Error('must not query') }, end: async () => {} } },
    createStorageClient: () => { storageCalls++; return { send: async () => { throw new Error('must not send') } } },
  })
  assert.equal(proof.status, 'failed')
  assert.equal(proof.error.stage, 'confirmation')
  assert.equal(proof.error.code, 'INVALID_VALUE')
  assert.equal(proof.cleanup.triggered, false)
  assert.equal(proof.cleanup.complete, true)
  assert.equal(proof.cleanup.reason, 'no-write-started')
  assert.equal(poolCalls, 0)
  assert.equal(storageCalls, 0)
})

test('live database identity mismatch fails closed before seed and runs no write statement', async () => {
  const manifest = baseManifest()
  const confirmation = confirmationFor(manifest)
  const queries = []
  const pool = {
    async query(sql) {
      queries.push(sql)
      if (sql.includes('current_database()')) {
        return {
          rows: [{
            database: manifest.database.name, role: manifest.database.role,
            database_oid: '99999', role_oid: String(confirmation.database.roleOid),
            server_version_num: String(confirmation.database.serverVersionNum), ssl: true,
          }],
        }
      }
      throw new Error('unexpected query ' + sql)
    },
    async end() {},
  }
  let storageCalls = 0
  const proof = await executeTargetFixtureLifecycle({
    manifest,
    seedPlan: SEED_PLAN,
    secretStore: secretStore(manifest),
    fixtureController: async () => confirmation,
    createPool: () => pool,
    createStorageClient: () => { storageCalls++; return { send: async () => ({}), destroy() {} } },
  })
  assert.equal(proof.status, 'failed')
  assert.equal(proof.error.stage, 'probe')
  assert.equal(proof.error.code, 'FIXTURE_IDENTITY_MISMATCH')
  assert.equal(proof.error.field, 'database.databaseOid')
  assert.equal(proof.cleanup.triggered, false)
  assert.equal(storageCalls, 0)
  assert.ok(queries.length >= 1)
  for (const sql of queries) {
    assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE)\b/i)
  }
})

test('non-empty or incomplete schema preflight fails closed without writes', async () => {
  const manifest = baseManifest()
  const confirmation = confirmationFor(manifest)
  for (const [mode, code] of [['nonempty', 'DATABASE_NOT_EMPTY'], ['missing', 'DATABASE_SCHEMA_NOT_READY']]) {
    const queries = []
    const pool = {
      async query(sql, params) {
        queries.push(sql)
        if (sql.includes('current_database()')) {
          return {
            rows: [{
              database: manifest.database.name, role: manifest.database.role,
              database_oid: String(confirmation.database.databaseOid),
              role_oid: String(confirmation.database.roleOid),
              server_version_num: String(confirmation.database.serverVersionNum), ssl: true,
            }],
          }
        }
        if (sql.includes('to_regclass')) {
          const tables = params[0]
          return {
            rows: tables.map((table_name) => ({
              table_name, present: !(mode === 'missing' && table_name === 'rooms'),
            })),
          }
        }
        if (sql.includes('UNION ALL')) {
          return {
            rows: ['users', 'settings', 'story_catalog', 'characters', 'rooms', 'room_members',
              'story_preparation_jobs', 'story_preparation_revisions', 'story_preparation_uploads']
              .map((table_name) => ({ table_name, count: mode === 'nonempty' && table_name === 'users' ? 1 : 0 })),
          }
        }
        throw new Error('unexpected query ' + sql)
      },
      async end() {},
    }
    const proof = await executeTargetFixtureLifecycle({
      manifest,
      seedPlan: SEED_PLAN,
      secretStore: secretStore(manifest),
      fixtureController: async () => confirmation,
      createPool: () => pool,
      createStorageClient: () => { throw new Error('must not create storage client') },
    })
    assert.equal(proof.status, 'failed')
    assert.equal(proof.error.stage, 'probe')
    assert.equal(proof.error.code, code)
    assert.equal(proof.cleanup.triggered, false)
    for (const sql of queries) {
      assert.doesNotMatch(sql, /\b(?:INSERT|UPDATE|DELETE|TRUNCATE|DROP|ALTER|CREATE)\b/i)
    }
  }
})

test('seed plan validation rejects invalid inputs before any database query', async () => {
  for (const [bad, code] of [
    [{ ...SEED_PLAN, metadataRows: 0 }, 'INVALID_VALUE'],
    [{ ...SEED_PLAN, largeLibrary: 0 }, 'INVALID_VALUE'],
    [{ ...SEED_PLAN, largeLibrary: 121 }, 'INVALID_VALUE'],
    [{ ...SEED_PLAN, multiRooms: 3 }, 'INVALID_VALUE'],
    [{ ...SEED_PLAN, owners: 1 }, 'INVALID_VALUE'],
    [{ ...SEED_PLAN, extra: true }, 'UNKNOWN_FIELD'],
  ]) {
    expectDependencyError(() => normalizeTargetSeedPlan(bad), code)
    let calls = 0
    const pool = { query: async () => { calls++; return { rows: [] } } }
    await expectDependencyRejection(
      seedTargetFixture({ pool, plan: bad, preparePins: async () => [] }), code)
    assert.equal(calls, 0)
  }
})

test('environment injection keeps TLS material in an isolated scratch directory and removes it', async () => {
  const manifest = baseManifest()
  const secrets = await resolveTargetDependencySecrets({ manifest, secretStore: secretStore(manifest) })
  const material = await createTargetDependencyEnvironment({ manifest, secrets })
  try {
    const url = new URL(material.env.DATABASE_URL)
    assert.equal(url.protocol, 'postgresql:')
    assert.equal(url.username, manifest.database.role)
    assert.equal(url.password, 'db-fixture-password-126')
    assert.equal(url.hostname, manifest.database.host)
    assert.equal(url.port, '5432')
    assert.equal(url.pathname, '/' + manifest.database.name)
    assert.equal(url.searchParams.get('sslmode'), 'verify-full')
    assert.equal(material.env.PGSSLMODE, 'verify-full')
    assert.equal(material.env.STORY_S3_BUCKET, manifest.objectStorage.bucket)
    assert.equal(material.env.STORY_S3_REGION, manifest.objectStorage.region)
    assert.equal(material.env.STORY_S3_ENDPOINT, manifest.objectStorage.endpoint)
    assert.equal(material.env.STORY_S3_FORCE_PATH_STYLE, 'true')
    assert.equal(material.env.AWS_ACCESS_KEY_ID, 'AKIAFIXTURE126')
    assert.equal(material.env.AWS_SECRET_ACCESS_KEY, 's3-fixture-secret-126')
    assert.equal(material.env.AWS_SESSION_TOKEN, 's3-session-token-126')
    assert.equal(material.env.AWS_EC2_METADATA_DISABLED, 'true')
    assert.equal(material.env.NODE_EXTRA_CA_CERTS, material.files.extraCa)
    for (const file of [material.files.databaseCa, material.files.objectStorageCa, material.files.extraCa]) {
      assert.equal((await stat(file)).isFile(), true)
    }
  } finally {
    const cleanup = await material.cleanup()
    assert.equal(cleanup.temporaryTlsRemoved, true)
    assert.equal(cleanup.fileCount, 3)
  }
  await assert.rejects(stat(material.files.extraCa), (error) => error.code === 'ENOENT')
  const second = await material.cleanup()
  assert.equal(second.temporaryTlsRemoved, true)

  const failed = await runWithTargetDependencyEnvironment({ manifest, secrets }, async (env) => {
    assert.equal(env.AWS_EC2_METADATA_DISABLED, 'true')
    throw new Error('caller failed with db-fixture-password-126')
  })
  assert.equal(failed.cleanup.temporaryTlsRemoved, true)
  assert.equal(failed.cleanup.fileCount, 3)
  assert.match(failed.error.message, /caller failed/)
})

test('proof redaction removes raw, encoded and JSON-escaped secrets and error text never enters proof', async () => {
  const manifest = baseManifest()
  const secrets = await resolveTargetDependencySecrets({ manifest, secretStore: secretStore(manifest) })
  const secretStrings = collectSecretStrings(secrets)
  const leaky = {
    message: 'db-fixture-password-126 db-fixture-password-126 s3-fixture-secret-126 ' +
      'controller-fixture-token-126 ' + encodeURIComponent('db-fixture-password-126'),
    nested: ['AKIAFIXTURE126', 's3-session-token-126'],
  }
  const redacted = redactSecrets(leaky, secretStrings)
  assert.ok(redacted.replacements > 0)
  const rendered = JSON.stringify(redacted.value)
  for (const value of [
    'db-fixture-password-126', encodeURIComponent('db-fixture-password-126'),
    's3-fixture-secret-126', 'controller-fixture-token-126', 's3-session-token-126',
  ]) {
    assert.equal(rendered.includes(value), false)
  }
  assert.match(rendered, /\[REDACTED\]/)

  const proof = await executeTargetFixtureLifecycle({
    manifest,
    seedPlan: SEED_PLAN,
    secretStore: secretStore(manifest),
    fixtureController: async () => {
      throw new Error('controller rejected db-fixture-password-126 and s3-fixture-secret-126')
    },
  })
  assert.equal(proof.status, 'failed')
  assert.equal(proof.error.stage, 'confirmation')
  assert.equal(proof.cleanup.triggered, false)
  const proofText = JSON.stringify(proof)
  for (const secret of [
    'db-fixture-password-126', 's3-fixture-secret-126', 's3-session-token-126',
    'controller-fixture-token-126', 'AKIAFIXTURE126',
  ]) {
    assert.equal(proofText.includes(secret), false)
  }
  assert.equal(proof.redaction.verified, true)
})

test('controller HTTP client refuses insecure or unauthenticated confirmation requests before network', async () => {
  const manifest = baseManifest()
  const secrets = await resolveTargetDependencySecrets({ manifest, secretStore: secretStore(manifest) })
  await expectDependencyRejection(requestFixtureConfirmation({
    manifest: { ...manifest, controller: { ...manifest.controller, endpoint: 'http://controller.staging.example.test' } },
    manifestHash: manifest.manifestHash, secrets,
  }), 'INSECURE_ENDPOINT', 'controller.endpoint')
  await expectDependencyRejection(requestFixtureConfirmation({
    manifest, manifestHash: manifest.manifestHash,
    secrets: { ...secrets, controller: { ...secrets.controller, token: '' } },
  }), 'SECRET_VALUE_INVALID', 'controller.credentialsSecretRef')
})

test('target lifecycle wrapper rejects loopback manifests before resolving any secret', async () => {
  const manifest = baseManifest({
    database: {
      ...baseManifest().database, host: '127.0.0.1', port: 5432,
    },
  })
  let resolutions = 0
  await assert.rejects(runTargetFixtureLifecycle({
    manifest,
    secretStore: async () => { resolutions++; return 'secret' },
  }), (error) => {
    assert.ok(error instanceof TargetDependencyError)
    assert.equal(error.code, 'LOOPBACK_TARGET')
    assert.equal(error.field, 'database.host')
    return true
  })
  assert.equal(resolutions, 0)
})
