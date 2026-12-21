import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  REFERENCE_TARGET_LEASE_MS, REFERENCE_TARGET_RESOURCES, REFERENCE_TARGET_TOPOLOGY,
  TargetManifestError, assertTargetApproval, computeManifestHash, loadTargetManifest,
  parseTargetManifestText, sealTargetManifest, validateTargetManifest,
} from './target-manifest.mjs'

const root = fileURLToPath(new URL('../..', import.meta.url))
const entryPath = path.join(root, 'e2e', 'staging-load.mjs')
const manifestCliPath = path.join(root, 'e2e', 'staging-target-manifest.mjs')
const SHA = 'd4e7f73edf23d75e57edecc664e4c7cf893d193e'

function baseManifest() {
  return {
    schemaVersion: 1,
    runId: 'aikp-126-unit1-fixture',
    deploymentSha: SHA,
    leaseMs: REFERENCE_TARGET_LEASE_MS,
    seed: 126,
    boundary: { environment: 'staging', production: false, dedicated: true },
    secrets: { jwtSecretRef: 'secret://staging-runner/jwt-signing' },
    gateways: Array.from({ length: 6 }, (_, index) => ({
      replicaId: `gateway-${index + 1}`,
      instanceId: `gateway-instance-${index + 1}`,
      role: 'gateway',
      revision: SHA,
      origin: `https://gateway-${index + 1}.staging.example.test`,
      caSecretRef: 'secret://staging-runner/gateway-ca',
      resources: { ...REFERENCE_TARGET_RESOURCES.gateway },
    })),
    roomWorkers: Array.from({ length: 5 }, (_, index) => ({
      replicaId: `room-worker-${index + 1}`,
      instanceId: `room-worker-instance-${index + 1}`,
      role: 'room-worker',
      revision: SHA,
      host: `room-worker-${index + 1}.staging.example.test`,
      metricsTokenSecretRef: `secret://staging-runner/room-worker-${index + 1}-metrics-token`,
      resources: { ...REFERENCE_TARGET_RESOURCES.roomWorker },
    })),
    preparationWorkers: Array.from({ length: 2 }, (_, index) => ({
      replicaId: `preparation-worker-${index + 1}`,
      instanceId: `preparation-worker-instance-${index + 1}`,
      role: 'preparation-worker',
      revision: SHA,
      host: `preparation-worker-${index + 1}.staging.example.test`,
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
      objectPrefix: 'stage126/aikp-126-unit1/',
      verifyEmpty: true,
    },
    placementPolicy: { multiplayerAcrossGateways: true, maxRoomSubscriptionsPerGateway: 1024 },
  }
}

function sealedManifest() {
  return sealTargetManifest(baseManifest())
}

function assignPath(target, path, value) {
  const parts = path.replace(/\[(\d+)\]/g, '.$1').split('.')
  for (let index = 0; index < parts.length - 1; index++) target = target[parts[index]]
  target[parts.at(-1)] = value
}

function expectManifestError(run, code, field) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof TargetManifestError)
    assert.equal(error.code, code)
    if (field !== undefined) assert.equal(error.field, field)
    return true
  })
}

function expectManifestRejection(manifest, code, field) {
  expectManifestError(() => validateTargetManifest(manifest), code, field)
}

async function expectLoadRejection(options, code, field) {
  await assert.rejects(loadTargetManifest(options), (error) => {
    assert.ok(error instanceof TargetManifestError)
    assert.equal(error.code, code)
    if (field !== undefined) assert.equal(error.field, field)
    return true
  })
}

function cleanEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('STAGING_')))
}

function runProcess(script, args, env, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [script, ...args], {
      cwd: root, env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', (chunk) => { stdout += chunk })
    child.stderr.on('data', (chunk) => { stderr += chunk })
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('process timeout: ' + path.basename(script)))
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      reject(error)
    })
    child.on('exit', (code, signal) => {
      clearTimeout(timer)
      resolve({ code, signal, stdout, stderr })
    })
  })
}

test('valid reference manifest validates offline with a stable hash', () => {
  assert.equal(REFERENCE_TARGET_TOPOLOGY.gateways, 6)
  assert.equal(REFERENCE_TARGET_TOPOLOGY.roomWorkers, 5)
  assert.equal(REFERENCE_TARGET_TOPOLOGY.preparationWorkers, 2)
  assert.equal(REFERENCE_TARGET_LEASE_MS, 15000)
  assert.deepEqual(REFERENCE_TARGET_RESOURCES.gateway, { cpuMillis: 2000, memoryBytes: 4 * 1024 ** 3 })
  assert.deepEqual(REFERENCE_TARGET_RESOURCES.roomWorker, { cpuMillis: 4000, memoryBytes: 8 * 1024 ** 3 })
  assert.deepEqual(REFERENCE_TARGET_RESOURCES.preparationWorker, { cpuMillis: 4000, memoryBytes: 8 * 1024 ** 3 })

  const manifest = sealedManifest()
  assert.match(manifest.manifestHash, /^sha256:[0-9a-f]{64}$/)
  const validated = validateTargetManifest(manifest)
  assert.deepEqual(validated.manifest, manifest)
  assert.equal(validated.manifestHash, manifest.manifestHash)
  assert.equal(computeManifestHash(baseManifest()), manifest.manifestHash)
  assert.equal(computeManifestHash(manifest), manifest.manifestHash)

  const reordered = Object.fromEntries(Object.entries(manifest).reverse())
  assert.equal(computeManifestHash(reordered), manifest.manifestHash)
  assert.equal(parseTargetManifestText(JSON.stringify(manifest, null, 2)).manifestHash, manifest.manifestHash)
})

test('requires explicit approval marker and manifest path before reading any file', async () => {
  expectManifestError(() => assertTargetApproval({}), 'TARGET_NOT_APPROVED', 'STAGING_TARGET_APPROVED')
  expectManifestError(() => assertTargetApproval({ STAGING_TARGET_APPROVED: '0' }), 'TARGET_NOT_APPROVED')
  assert.doesNotThrow(() => assertTargetApproval({ STAGING_TARGET_APPROVED: '1' }))

  let reads = 0
  const readFile = async () => { reads++; return JSON.stringify(sealedManifest()) }
  await expectLoadRejection({ env: {}, readFile }, 'TARGET_NOT_APPROVED')
  assert.equal(reads, 0)
  await expectLoadRejection({ env: { STAGING_TARGET_APPROVED: '1' }, readFile },
    'MANIFEST_PATH_REQUIRED', 'STAGING_TARGET_MANIFEST')
  assert.equal(reads, 0)

  const loaded = await loadTargetManifest({
    env: { STAGING_TARGET_APPROVED: '1', STAGING_TARGET_MANIFEST: 'target.json' },
    readFile,
  })
  assert.equal(reads, 1)
  assert.equal(loaded.manifestHash, sealedManifest().manifestHash)
  assert.equal(loaded.sourcePath, path.resolve('target.json'))
  await expectLoadRejection({
    env: { STAGING_TARGET_APPROVED: '1', STAGING_TARGET_MANIFEST: 'target.json' },
    readFile: async () => { throw new Error('missing') },
  }, 'MANIFEST_READ_FAILED', 'STAGING_TARGET_MANIFEST')
})

test('rejects non-staging, production, or shared boundaries', () => {
  for (const [key, value] of [['environment', 'production'], ['environment', 'development'],
    ['production', true], ['dedicated', false]]) {
    const manifest = sealedManifest()
    manifest.boundary[key] = value
    expectManifestRejection(manifest, 'NON_STAGING_BOUNDARY', 'boundary.' + key)
  }
  const missing = sealedManifest()
  delete missing.boundary
  expectManifestRejection(missing, 'MISSING_FIELD', 'boundary')
})

test('requires the fixed 15 second lease and valid run fields', () => {
  for (const leaseMs of [3000, 12000, 30000, '15000']) {
    const manifest = sealedManifest()
    manifest.leaseMs = leaseMs
    expectManifestRejection(manifest, 'INVALID_LEASE', 'leaseMs')
  }
  const badSeed = sealedManifest()
  badSeed.seed = -1
  expectManifestRejection(badSeed, 'INVALID_VALUE', 'seed')
  const badRunId = sealedManifest()
  badRunId.runId = 'has space'
  expectManifestRejection(badRunId, 'INVALID_VALUE', 'runId')
  const badVersion = sealedManifest()
  badVersion.schemaVersion = 2
  expectManifestRejection(badVersion, 'UNSUPPORTED_VERSION', 'schemaVersion')
})

test('requires a full deployment SHA on every replica', () => {
  const shortSha = sealedManifest()
  shortSha.deploymentSha = 'd4e7f73'
  expectManifestRejection(shortSha, 'INVALID_VALUE', 'deploymentSha')

  const upperSha = sealedManifest()
  upperSha.deploymentSha = SHA.toUpperCase()
  expectManifestRejection(upperSha, 'INVALID_VALUE', 'deploymentSha')

  for (const field of ['gateways', 'roomWorkers', 'preparationWorkers']) {
    const manifest = sealedManifest()
    manifest[field][0].revision = 'f'.repeat(40)
    expectManifestRejection(manifest, 'SHA_MISMATCH', `${field}[0].revision`)
  }
  const abbreviated = sealedManifest()
  abbreviated.gateways[0].revision = 'd4e7f73'
  expectManifestRejection(abbreviated, 'INVALID_VALUE', 'gateways[0].revision')
})

test('requires exactly 6 gateways, 5 room workers, 2 preparation workers, and role matches', () => {
  const missingGateway = sealedManifest()
  missingGateway.gateways.pop()
  expectManifestRejection(missingGateway, 'INVALID_REPLICA_COUNT', 'gateways')
  const extraGateway = sealedManifest()
  extraGateway.gateways.push({ ...extraGateway.gateways[0] })
  expectManifestRejection(extraGateway, 'INVALID_REPLICA_COUNT', 'gateways')
  const missingWorker = sealedManifest()
  missingWorker.roomWorkers.pop()
  expectManifestRejection(missingWorker, 'INVALID_REPLICA_COUNT', 'roomWorkers')
  const missingPrep = sealedManifest()
  missingPrep.preparationWorkers.pop()
  expectManifestRejection(missingPrep, 'INVALID_REPLICA_COUNT', 'preparationWorkers')
  const wrongRole = sealedManifest()
  wrongRole.gateways[0].role = 'room-worker'
  expectManifestRejection(wrongRole, 'INVALID_ROLE', 'gateways[0].role')
  const wrongWorkerRole = sealedManifest()
  wrongWorkerRole.roomWorkers[0].role = 'gateway'
  expectManifestRejection(wrongWorkerRole, 'INVALID_ROLE', 'roomWorkers[0].role')
})

test('enforces reference CPU and memory limits per replica role', () => {
  const cases = [
    ['gateways', 0, { cpuMillis: 1000, memoryBytes: 4 * 1024 ** 3 }],
    ['gateways', 0, { cpuMillis: 2000, memoryBytes: 2 * 1024 ** 3 }],
    ['roomWorkers', 0, { cpuMillis: 2000, memoryBytes: 8 * 1024 ** 3 }],
    ['roomWorkers', 0, { cpuMillis: 4000, memoryBytes: 4 * 1024 ** 3 }],
    ['preparationWorkers', 0, { cpuMillis: 2000, memoryBytes: 8 * 1024 ** 3 }],
    ['preparationWorkers', 0, { cpuMillis: 4000, memoryBytes: 16 * 1024 ** 3 }],
  ]
  for (const [field, index, resources] of cases) {
    const manifest = sealedManifest()
    manifest[field][index].resources = resources
    expectManifestRejection(manifest, 'INVALID_RESOURCES', `${field}[${index}].resources`)
  }
  const missing = sealedManifest()
  delete missing.gateways[0].resources.cpuMillis
  expectManifestRejection(missing, 'MISSING_FIELD', 'gateways[0].resources.cpuMillis')
  const extra = sealedManifest()
  extra.roomWorkers[0].resources.gpus = 1
  expectManifestRejection(extra, 'UNKNOWN_FIELD', 'roomWorkers[0].resources.gpus')
})

test('requires unique replica IDs, instance IDs, gateway origins, and metrics tokens', () => {
  const duplicateReplica = sealedManifest()
  duplicateReplica.gateways[1].replicaId = duplicateReplica.gateways[0].replicaId
  expectManifestRejection(duplicateReplica, 'DUPLICATE_REPLICA_ID', 'gateways[1].replicaId')

  const duplicateInstance = sealedManifest()
  duplicateInstance.preparationWorkers[0].instanceId = duplicateInstance.gateways[0].instanceId
  expectManifestRejection(duplicateInstance, 'DUPLICATE_INSTANCE_ID', 'preparationWorkers[0].instanceId')

  const duplicateOrigin = sealedManifest()
  duplicateOrigin.gateways[1].origin = duplicateOrigin.gateways[0].origin
  expectManifestRejection(duplicateOrigin, 'DUPLICATE_ORIGIN', 'gateways[1].origin')

  const duplicateMetrics = sealedManifest()
  duplicateMetrics.roomWorkers[1].metricsTokenSecretRef = duplicateMetrics.roomWorkers[0].metricsTokenSecretRef
  expectManifestRejection(duplicateMetrics, 'DUPLICATE_METRICS_SECRET_REF', 'roomWorkers[1].metricsTokenSecretRef')

  const missingId = sealedManifest()
  delete missingId.roomWorkers[0].instanceId
  expectManifestRejection(missingId, 'MISSING_FIELD', 'roomWorkers[0].instanceId')
})

test('requires HTTPS/TLS endpoints and rejects target loopback addresses', () => {
  const gatewayHttp = sealedManifest()
  gatewayHttp.gateways[0].origin = 'http://gateway-1.staging.example.test'
  expectManifestRejection(gatewayHttp, 'INSECURE_ENDPOINT', 'gateways[0].origin')
  const gatewayPath = sealedManifest()
  gatewayPath.gateways[0].origin = 'https://gateway-1.staging.example.test/ws'
  expectManifestRejection(gatewayPath, 'INVALID_VALUE', 'gateways[0].origin')
  const gatewayCreds = sealedManifest()
  gatewayCreds.gateways[0].origin = 'https://user:pass@gateway-1.staging.example.test'
  expectManifestRejection(gatewayCreds, 'CREDENTIALS_IN_URL', 'gateways[0].origin')
  const gatewayLoopback = sealedManifest()
  gatewayLoopback.gateways[0].origin = 'https://127.0.0.1:8443'
  expectManifestRejection(gatewayLoopback, 'LOOPBACK_TARGET', 'gateways[0].origin')

  const s3Http = sealedManifest()
  s3Http.objectStorage.endpoint = 'http://s3.staging.example.test'
  expectManifestRejection(s3Http, 'INSECURE_ENDPOINT', 'objectStorage.endpoint')
  const s3Path = sealedManifest()
  s3Path.objectStorage.endpoint = 'https://s3.staging.example.test/bucket'
  expectManifestRejection(s3Path, 'INVALID_VALUE', 'objectStorage.endpoint')
  const s3Loopback = sealedManifest()
  s3Loopback.objectStorage.endpoint = 'https://localhost:9000'
  expectManifestRejection(s3Loopback, 'LOOPBACK_TARGET', 'objectStorage.endpoint')
  const s3PathStyle = sealedManifest()
  s3PathStyle.objectStorage.forcePathStyle = false
  expectManifestRejection(s3PathStyle, 'INVALID_VALUE', 'objectStorage.forcePathStyle')

  const databaseTls = sealedManifest()
  databaseTls.database.sslMode = 'require'
  expectManifestRejection(databaseTls, 'INVALID_TLS_MODE', 'database.sslMode')
  const databaseLoopback = sealedManifest()
  databaseLoopback.database.host = '127.0.0.1'
  expectManifestRejection(databaseLoopback, 'LOOPBACK_TARGET', 'database.host')
  const databasePort = sealedManifest()
  databasePort.database.port = 0
  expectManifestRejection(databasePort, 'INVALID_VALUE', 'database.port')

  const controllerHttp = sealedManifest()
  controllerHttp.controller.endpoint = 'http://controller.staging.example.test'
  expectManifestRejection(controllerHttp, 'INSECURE_ENDPOINT', 'controller.endpoint')
  const telemetryHttp = sealedManifest()
  telemetryHttp.telemetry.endpoint = 'http://telemetry.staging.example.test'
  expectManifestRejection(telemetryHttp, 'INSECURE_ENDPOINT', 'telemetry.endpoint')
  const controllerLoopback = sealedManifest()
  controllerLoopback.controller.endpoint = 'https://localhost:8443'
  expectManifestRejection(controllerLoopback, 'LOOPBACK_TARGET', 'controller.endpoint')
})

test('rejects every canonicalized loopback host representation while keeping real hostnames', () => {
  const cases = [
    ['gateways[0].origin', 'https://localhost.'],
    ['gateways[0].origin', 'https://api.localhost.'],
    ['gateways[0].origin', 'https://[::ffff:7f00:1]'],
    ['gateways[0].origin', 'https://[::ffff:7f00:1]:8443'],
    ['gateways[0].origin', 'https://[0:0:0:0:0:ffff:7f00:1]'],
    ['gateways[0].origin', 'https://[::ffff:127.0.0.1]'],
    ['gateways[0].origin', 'https://[::7f00:1]'],
    ['gateways[0].origin', 'https://127.1'],
    ['gateways[0].origin', 'https://2130706433'],
    ['gateways[0].origin', 'https://0x7f000001'],
    ['objectStorage.endpoint', 'https://localhost.'],
    ['objectStorage.endpoint', 'https://[::ffff:7f00:1]'],
    ['database.host', 'localhost.'],
    ['database.host', '::ffff:7f00:1'],
    ['database.host', '2130706433'],
    ['database.host', '0x7f000001'],
    ['database.host', '127.1'],
    ['roomWorkers[0].host', 'localhost.'],
    ['preparationWorkers[0].host', '127.1'],
    ['controller.endpoint', 'https://localhost.'],
    ['telemetry.endpoint', 'https://[::ffff:7f00:1]'],
  ]
  for (const [field, value] of cases) {
    const manifest = sealedManifest()
    assignPath(manifest, field, value)
    expectManifestRejection(manifest, 'LOOPBACK_TARGET', field)
  }
  const control = sealedManifest()
  assert.equal(validateTargetManifest(control).manifestHash, control.manifestHash)
  const publicIpv6 = sealedManifest()
  publicIpv6.gateways[0].origin = 'https://[2001:db8::1]'
  expectManifestError(() => validateTargetManifest(publicIpv6), 'MANIFEST_HASH_MISMATCH', 'manifestHash')
})

test('rejects gateway origins that duplicate after trailing DNS dots are normalized', () => {
  const duplicate = baseManifest()
  duplicate.gateways[0].origin = 'https://gateway-a.staging.example.test:8443'
  duplicate.gateways[1].origin = 'https://gateway-a.staging.example.test.:8443'
  expectManifestError(() => validateTargetManifest(sealTargetManifest(duplicate)),
    'DUPLICATE_ORIGIN', 'gateways[1].origin')

  const distinct = baseManifest()
  distinct.gateways[0].origin = 'https://gateway-a.staging.example.test.'
  distinct.gateways[1].origin = 'https://gateway-a.staging.example.test:8443'
  const sealed = sealTargetManifest(distinct)
  assert.equal(validateTargetManifest(sealed).manifestHash, sealed.manifestHash)
})

test('rejects IPv4-embedding IPv6 transition prefixes that can unwrap to loopback', () => {
  const endpointFields = [
    'gateways[0].origin',
    'objectStorage.endpoint',
    'controller.endpoint',
    'telemetry.endpoint',
  ]
  const hostFields = [
    'database.host',
    'roomWorkers[0].host',
    'preparationWorkers[0].host',
  ]
  const transitionHosts = [
    '64:ff9b::7f00:1',
    '64:ff9b:1::7f00:1',
    '64:ff9b:1::c000:201',
    '64:ff9b:c000:201::',
    '2002:7f00:1::1',
    '2002:c000:201::1',
    '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    '::ffff:0:7f00:1',
    '::ffff:0:c000:201',
  ]
  for (const field of endpointFields) {
    for (const host of transitionHosts) {
      const manifest = sealedManifest()
      assignPath(manifest, field, `https://[${host}]`)
      expectManifestRejection(manifest, 'LOOPBACK_TARGET', field)
    }
  }
  for (const field of hostFields) {
    for (const host of transitionHosts) {
      const manifest = sealedManifest()
      assignPath(manifest, field, host)
      expectManifestRejection(manifest, 'LOOPBACK_TARGET', field)
    }
  }

  const canonicalizedHosts = [
    '64:FF9B::7F00:1',
    '0064:ff9b:0000:0000:0000:0000:7f00:0001',
    '64:ff9b::127.0.0.1',
    '2002:C000:201::1',
    '2002:7f00:1::127.0.0.1',
    '2001:0000:4136:E378:8000:63BF:3FFF:FDD2',
    '::FFFF:0:7F00:1',
    '::ffff:0:127.0.0.1',
  ]
  for (const host of canonicalizedHosts) {
    const manifest = sealedManifest()
    manifest.database.host = host
    expectManifestRejection(manifest, 'LOOPBACK_TARGET', 'database.host')
  }
  const noncanonicalOrigins = [
    'https://[64:FF9B::7F00:1]',
    'https://[64:ff9b::127.0.0.1]',
    'https://[2002:C000:201::1]',
    'https://[2001:0:4136:E378:8000:63BF:3FFF:FDD2]',
    'https://[::FFFF:0:127.0.0.1]',
  ]
  for (const origin of noncanonicalOrigins) {
    const manifest = sealedManifest()
    manifest.gateways[0].origin = origin
    expectManifestRejection(manifest, 'LOOPBACK_TARGET', 'gateways[0].origin')
  }
})

test('rejects localhost.localdomain and subdomains across endpoints and hosts', () => {
  const endpointFields = [
    'gateways[0].origin',
    'objectStorage.endpoint',
    'controller.endpoint',
    'telemetry.endpoint',
  ]
  const hostFields = [
    'database.host',
    'roomWorkers[0].host',
    'preparationWorkers[0].host',
  ]
  const localdomainHosts = [
    'localhost.localdomain',
    'api.localhost.localdomain',
    'LOCALHOST.LOCALDOMAIN',
    'LOCALHOST.LOCALDOMAIN.',
    'API.LOCALHOST.LOCALDOMAIN.',
    'api.localhost.localdomain.',
  ]
  for (const field of endpointFields) {
    for (const host of localdomainHosts) {
      const manifest = sealedManifest()
      assignPath(manifest, field, `https://${host}`)
      expectManifestRejection(manifest, 'LOOPBACK_TARGET', field)
    }
  }
  for (const field of hostFields) {
    for (const host of localdomainHosts) {
      const manifest = sealedManifest()
      assignPath(manifest, field, host)
      expectManifestRejection(manifest, 'LOOPBACK_TARGET', field)
    }
  }
})

test('keeps public IPv6 and unrelated localhost-like hostnames valid', () => {
  const manifest = baseManifest()
  manifest.gateways[0].origin = 'https://[2001:db8::1]'
  manifest.gateways[1].origin = 'https://[2606:4700:4700::1111]'
  manifest.gateways[2].origin = 'https://notlocalhost.localdomain'
  manifest.gateways[3].origin = 'https://api.localhost.example.test'
  manifest.objectStorage.endpoint = 'https://notlocalhost.localdomain'
  manifest.controller.endpoint = 'https://api.localhost.example.test'
  manifest.database.host = 'notlocalhost.localdomain'
  manifest.roomWorkers[0].host = 'api.localhost.example.test'
  manifest.preparationWorkers[0].host = 'notlocalhost.localdomain'
  const sealed = sealTargetManifest(manifest)
  assert.equal(validateTargetManifest(sealed).manifestHash, sealed.manifestHash)
})

test('accepts only secret store references and never inline sensitive values', () => {
  const rawPassword = 'super-secret-value-126'
  const inlineDb = sealedManifest()
  inlineDb.database.password = rawPassword
  assert.throws(() => validateTargetManifest(inlineDb), (error) => {
    assert.equal(error.code, 'UNKNOWN_FIELD')
    assert.equal(error.field, 'database.password')
    assert.ok(!error.message.includes(rawPassword))
    return true
  })
  const inlineS3 = sealedManifest()
  inlineS3.objectStorage.credentials = { accessKeyId: 'AKIAFIXTURE', secretAccessKey: rawPassword }
  expectManifestRejection(inlineS3, 'UNKNOWN_FIELD', 'objectStorage.credentials')
  const inlineJwt = sealedManifest()
  inlineJwt.secrets.jwtSecret = rawPassword
  expectManifestRejection(inlineJwt, 'UNKNOWN_FIELD', 'secrets.jwtSecret')
  const invalidSecretRef = sealedManifest()
  invalidSecretRef.secrets.jwtSecretRef = rawPassword
  assert.throws(() => validateTargetManifest(invalidSecretRef), (error) => {
    assert.equal(error.code, 'INVALID_SECRET_REF')
    assert.equal(error.field, 'secrets.jwtSecretRef')
    assert.ok(!error.message.includes(rawPassword))
    return true
  })
  const missingMetricsRef = sealedManifest()
  delete missingMetricsRef.roomWorkers[0].metricsTokenSecretRef
  expectManifestRejection(missingMetricsRef, 'MISSING_FIELD', 'roomWorkers[0].metricsTokenSecretRef')
  const inlineMetricsRef = sealedManifest()
  inlineMetricsRef.roomWorkers[0].metricsTokenSecretRef = 'plain-metrics-token'
  expectManifestRejection(inlineMetricsRef, 'INVALID_SECRET_REF', 'roomWorkers[0].metricsTokenSecretRef')
  const inlineCaRef = sealedManifest()
  inlineCaRef.database.caSecretRef = 'not-a-secret-ref'
  expectManifestRejection(inlineCaRef, 'INVALID_SECRET_REF', 'database.caSecretRef')
})

test('verifies the manifest hash against canonical content', () => {
  const tampered = sealedManifest()
  tampered.seed = 127
  expectManifestRejection(tampered, 'MANIFEST_HASH_MISMATCH', 'manifestHash')
  const malformed = sealedManifest()
  malformed.manifestHash = 'sha256:not-hex'
  expectManifestRejection(malformed, 'INVALID_MANIFEST_HASH', 'manifestHash')
  const missing = sealedManifest()
  delete missing.manifestHash
  expectManifestRejection(missing, 'MISSING_FIELD', 'manifestHash')
  expectManifestError(() => parseTargetManifestText('{'), 'MANIFEST_JSON_INVALID')
  expectManifestError(() => validateTargetManifest([]), 'INVALID_TYPE')
  const unknown = sealedManifest()
  unknown.extra = true
  expectManifestRejection(unknown, 'UNKNOWN_FIELD', 'extra')
})

test('enforces placement, cleanup, and seed declarations', () => {
  const placementAcross = sealedManifest()
  placementAcross.placementPolicy.multiplayerAcrossGateways = false
  expectManifestRejection(placementAcross, 'INVALID_VALUE', 'placementPolicy.multiplayerAcrossGateways')
  const placementCap = sealedManifest()
  placementCap.placementPolicy.maxRoomSubscriptionsPerGateway = 2048
  expectManifestRejection(placementCap, 'INVALID_VALUE', 'placementPolicy.maxRoomSubscriptionsPerGateway')
  const cleanupStrategy = sealedManifest()
  cleanupStrategy.cleanup.strategy = 'delete-everything'
  expectManifestRejection(cleanupStrategy, 'INVALID_VALUE', 'cleanup.strategy')
  const cleanupPrefix = sealedManifest()
  cleanupPrefix.cleanup.objectPrefix = '../production/'
  expectManifestRejection(cleanupPrefix, 'INVALID_VALUE', 'cleanup.objectPrefix')
  const cleanupVerify = sealedManifest()
  cleanupVerify.cleanup.verifyEmpty = false
  expectManifestRejection(cleanupVerify, 'INVALID_VALUE', 'cleanup.verifyEmpty')
  const seedOverflow = sealedManifest()
  seedOverflow.seed = 2 ** 32
  expectManifestRejection(seedOverflow, 'INVALID_VALUE', 'seed')
})

test('offline CLI verifies a manifest without network access', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aikp-target-cli-'))
  try {
    const manifest = sealedManifest()
    const validPath = path.join(dir, 'valid.json')
    await writeFile(validPath, JSON.stringify(manifest))
    const valid = await runProcess(manifestCliPath, [validPath], cleanEnv())
    assert.equal(valid.code, 0, valid.stderr)
    assert.deepEqual(JSON.parse(valid.stdout), {
      valid: true, manifestHash: manifest.manifestHash, runId: manifest.runId, deploymentSha: manifest.deploymentSha,
    })

    const tampered = { ...manifest, seed: 127 }
    const tamperedPath = path.join(dir, 'tampered.json')
    await writeFile(tamperedPath, JSON.stringify(tampered))
    const invalid = await runProcess(manifestCliPath, [tamperedPath], cleanEnv())
    assert.equal(invalid.code, 1)
    assert.equal(JSON.parse(invalid.stderr).code, 'MANIFEST_HASH_MISMATCH')

    const missing = await runProcess(manifestCliPath, [], cleanEnv())
    assert.equal(missing.code, 1)
    assert.equal(JSON.parse(missing.stderr).code, 'MANIFEST_PATH_REQUIRED')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('target entry validates offline and exits before any connection or spawn', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'aikp-target-entry-'))
  let connections = 0
  const sentinel = createServer((socket) => {
    connections++
    socket.destroy()
  })
  await new Promise((resolve) => sentinel.listen(0, '127.0.0.1', resolve))
  const port = sentinel.address().port
  try {
    const manifest = sealedManifest()
    const manifestPath = path.join(dir, 'target.json')
    await writeFile(manifestPath, JSON.stringify(manifest))
    const reportPath = path.join(dir, 'report.json')
    const targetEnv = {
      ...cleanEnv(),
      STAGING_PROFILE: 'target',
      STAGING_TARGET_APPROVED: '1',
      STAGING_TARGET_MANIFEST: manifestPath,
      STAGING_DATABASE_URL: `postgresql://stage126_abcdef0123:pw@127.0.0.1:${port}/stage126_abcdef0123`,
      STAGING_S3_FIXTURE: JSON.stringify({
        endpoint: `http://127.0.0.1:${port}/`, region: 'us-east-1', bucket: 'fixture-stage126-abcdef0123',
        forcePathStyle: true, credentials: { accessKeyId: 'fixture', secretAccessKey: 'fixture' },
      }),
      STAGING_REPORT: reportPath,
    }

    const valid = await runProcess(entryPath, [], targetEnv)
    assert.equal(valid.code, 3, valid.stderr)
    assert.match(valid.stderr, /validates offline; set STAGING_TARGET_RUNTIME=1/)
    assert.ok(valid.stderr.includes(manifest.manifestHash))

    const disabledConfig = await runProcess(entryPath, [], { ...targetEnv, STAGING_TARGET_RUNTIME: '1' })
    assert.equal(disabledConfig.code, 3)
    assert.match(disabledConfig.stderr, /TARGET_CONFIG_MISMATCH/)

    const runnable = baseManifest()
    runnable.secrets.faultRelaySecretRef = 'secret://staging-runner/relay'
    const runnablePath = path.join(dir, 'runnable.json')
    await writeFile(runnablePath, JSON.stringify(sealTargetManifest(runnable)))
    const enabledEnv = { ...targetEnv, STAGING_TARGET_RUNTIME: '1', STAGING_TARGET_MANIFEST: runnablePath }
    const missingSecrets = await runProcess(entryPath, [], enabledEnv)
    assert.equal(missingSecrets.code, 3, missingSecrets.stderr)
    assert.match(missingSecrets.stderr, /TARGET_SECRET_FILE_REQUIRED/)

    const invalidLease = await runProcess(entryPath, [], { ...enabledEnv, STAGING_LEASE_MS: '3000' })
    assert.equal(invalidLease.code, 3)
    assert.match(invalidLease.stderr, /TARGET_CONFIG_MISMATCH/)


    const unapproved = await runProcess(entryPath, [], { ...targetEnv, STAGING_TARGET_APPROVED: '0' })
    assert.equal(unapproved.code, 2)
    assert.match(unapproved.stderr, /\[TARGET_NOT_APPROVED\]/)

    const tamperedPath = path.join(dir, 'tampered.json')
    await writeFile(tamperedPath, JSON.stringify({ ...manifest, seed: 127 }))
    const tampered = await runProcess(entryPath, [], { ...targetEnv, STAGING_TARGET_MANIFEST: tamperedPath })
    assert.equal(tampered.code, 2)
    assert.match(tampered.stderr, /\[MANIFEST_HASH_MISMATCH\]/)

    const remoteDatabase = await runProcess(entryPath, [], {
      ...targetEnv,
      STAGING_DATABASE_URL: 'postgresql://user:pass@203.0.113.10:5432/prod',
    })
    assert.equal(remoteDatabase.code, 3)
    assert.equal(connections, 0)
    assert.equal(existsSync(reportPath), false)
  } finally {
    await new Promise((resolve) => sentinel.close(resolve))
    await rm(dir, { recursive: true, force: true })
  }
})

test('local and reference profiles retain the loopback dependency guard', async () => {
  const env = {
    ...cleanEnv(),
    STAGING_DATABASE_URL: 'postgresql://stage126_abcdef0123:pw@db.example.test:5432/stage126_abcdef0123',
  }
  for (const profile of ['local', 'reference']) {
    const result = await runProcess(entryPath, [], { ...env, STAGING_PROFILE: profile })
    assert.equal(result.code, 1)
    assert.match(result.stderr, /dedicated stage126 PostgreSQL database/)
  }
})

test('fixture cleanup namespace matches the server object key prefix contract', () => {
  for (const objectPrefix of ['stage126/run', 'stage126//run/', 'stage126/.hidden/']) {
    const manifest = baseManifest()
    manifest.cleanup.objectPrefix = objectPrefix
    assert.throws(() => validateTargetManifest(sealTargetManifest(manifest)), {
      code: 'INVALID_VALUE', field: 'cleanup.objectPrefix',
    })
  }
})
