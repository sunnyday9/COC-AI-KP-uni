import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs, promisify } from 'node:util'

const root = fileURLToPath(new URL('../../', import.meta.url))
const compose = fileURLToPath(new URL('./compose.yaml', import.meta.url))
const localData = process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.local', 'share')
const runtimeRoot = path.join(localData, 'AI-COC-KP', 'worker-takeover')
const usage = 'npm run staging:docker:worker-takeover -- --output <new-directory>'
const { values } = parseArgs({ options: { output: { type: 'string' } } })
assert(values.output, 'Usage: ' + usage)
const output = path.resolve(values.output)
await mkdir(path.dirname(output), { recursive: true })
await mkdir(output, { recursive: false })

const project = 'aikp-takeover-' + randomBytes(6).toString('hex')
await mkdir(runtimeRoot, { recursive: true })
const runtime = await mkdtemp(path.join(runtimeRoot, project + '-'))
const tls = path.join(runtime, 'tls')
const envFile = path.join(runtime, 'staging.env')
const cert = path.join(tls, 'cert.pem')
const key = path.join(tls, 'key.pem')
const reportFile = path.join(output, 'verification.json')
const timelineFile = path.join(output, 'timeline.jsonl')
const exitFile = path.join(output, 'exit-code.txt')
const runStart = performance.timeOrigin + performance.now()
const report = { status: 'running', startedAt: new Date(runStart).toISOString(), deployment: { project } }
let exitCode = 1
let dockerHost
let fixtureEnv = process.env
let provisioningStarted = false
let composeProvisionStarted = false

const note = async (event, detail = {}) => {
  const entry = { at: new Date().toISOString(), elapsedMs: Math.round(performance.timeOrigin + performance.now() - runStart), event, ...detail }
  await writeFile(timelineFile, JSON.stringify(entry) + '\n', { flag: 'a' })
}
const exec = promisify(execFile)
const docker = async (...args) => (await exec('docker', [...(dockerHost ? ['--host', dockerHost] : []), ...args], {
  cwd: root, env: fixtureEnv, encoding: 'utf8', windowsHide: true, timeout: 30_000,
})).stdout.trim()
const command = async (executable, args, env = process.env) => {
  const child = spawn(executable, args, { cwd: root, env, stdio: 'inherit', windowsHide: true })
  return await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => resolve(code ?? 1))
  })
}

async function prepareCertificate() {
  await mkdir(tls, { recursive: true })
  const work = await mkdtemp(path.join(tls, 'generate-'))
  const config = path.join(work, 'openssl.cnf')
  const newCert = path.join(work, 'cert.pem')
  const newKey = path.join(work, 'key.pem')
  const gitOpenSsl = 'C:/Program Files/Git/usr/bin/openssl.exe'
  const openssl = process.env.AIKP_OPENSSL || (process.platform === 'win32' && existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl')
  try {
    await writeFile(config, '[req]\ndistinguished_name=dn\n[dn]\n', { flag: 'wx' })
    await exec(openssl, [
      'req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '2', '-config', config, '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,DNS:edge,IP:127.0.0.1', '-keyout', newKey, '-out', newCert,
    ], { windowsHide: true })
    const x509 = new X509Certificate(await readFile(newCert))
    assert(Date.parse(x509.validTo) > Date.now(), 'Generated TLS certificate is expired')
    await rename(newKey, key)
    await rename(newCert, cert)
  } finally {
    for (const file of [config, newCert, newKey]) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rmdir(work)
  }
}

try {
  const revision = (await exec('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' })).stdout.trim()
  report.deployment.revision = revision
  const fixtureRevision = revision + '-' + project
  report.deployment.image = 'aikp-local-staging:' + fixtureRevision
  const context = await docker('context', 'show')
  const endpoint = await docker('context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}')
  const candidateHost = process.env.DOCKER_CONTEXT ? endpoint : process.env.DOCKER_HOST || endpoint
  assert(candidateHost.startsWith('unix:///') || candidateHost.startsWith('npipe:////./pipe/'), 'Choose a local Docker context')
  dockerHost = candidateHost

  const stagingVars = {
    AIKP_STAGING_DB_PASSWORD: randomBytes(24).toString('hex'),
    AIKP_STAGING_JWT_SECRET: randomBytes(24).toString('hex'),
    AIKP_STAGING_OWNER_PASSWORD: randomBytes(24).toString('hex'),
    AIKP_STAGING_PROBE_PASSWORD: randomBytes(24).toString('hex'),
    AIKP_STAGING_HOME: runtime.replaceAll('\\', '/'),
    AIKP_STAGING_REVISION: fixtureRevision,
  }
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('AIKP_STAGING_')))
  fixtureEnv = { ...inherited, ...stagingVars }
  await writeFile(envFile, Object.entries(stagingVars).map(([name, value]) => name + '=' + value).join('\n') + '\n',
    { flag: 'wx', mode: 0o600 })
  await prepareCertificate()
  const composeArgs = ['--host', dockerHost, 'compose', '--project-name', project, '--env-file', envFile, '-f', compose]
  composeProvisionStarted = true
  provisioningStarted = true
  assert.equal(await command('docker', [...composeArgs, 'build', 'gateway-a'], fixtureEnv), 0, 'Docker image build failed')
  assert.equal(await command('docker', [...composeArgs, 'up', '-d', '--no-build', 'postgres', 'gateway-a', 'gateway-b', 'room-worker', 'edge'], fixtureEnv), 0,
    'Disposable Docker fixture did not start')
  const exposed = await docker('compose', '--project-name', project, '--env-file', envFile, '-f', compose, 'port', 'edge', '3443')
  assert.match(exposed, /^127\.0\.0\.1:\d+$/, 'Fixture HTTPS port must bind to loopback')
  report.deployment.gateway = 'https://' + exposed
  await note('isolated_fixture_started', report.deployment)

  const probeEnv = {
    ...process.env,
    NODE_EXTRA_CA_CERTS: cert,
    AIKP_WORKER_TAKEOVER_DOCKER_HOST: dockerHost,
    AIKP_WORKER_TAKEOVER_TRACE_START: String(runStart),
  }
  exitCode = await command(process.execPath, [
    path.join(root, 'deploy/local-staging/worker-takeover-probe.mjs'), '--project', project, '--output', output,
  ], probeEnv)
  if (exitCode !== 0) {
    report.status = 'failed'
    report.error = 'Worker takeover probe exited with code ' + exitCode
  }
} catch (error) {
  report.status = 'failed'
  report.error = error.message
  await note('launcher_failed', { message: error.message }).catch(() => {})
} finally {
  const launcherDeployment = report.deployment
  const composeArgs = provisioningStarted ? ['--host', dockerHost, 'compose', '--project-name', project, '--env-file', envFile, '-f', compose] : []
  let composeCleanup
  try {
    if (composeArgs.length && composeProvisionStarted) {
      const downCode = await command('docker', [...composeArgs, 'down', '--volumes', '--remove-orphans'], fixtureEnv)
      const label = 'label=com.docker.compose.project=' + project
      const remaining = await docker('ps', '-aq', '--filter', label)
      const volumes = await docker('volume', 'ls', '-q', '--filter', label)
      const networks = await docker('network', 'ls', '-q', '--filter', label)
      const imageTag = report.deployment.image
      const localImages = await docker('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}')
      let imageRemoved = !localImages.split(/\r?\n/).includes(imageTag)
      if (!imageRemoved) {
        await docker('image', 'rm', imageTag)
        const afterRemoval = await docker('image', 'ls', '--format', '{{.Repository}}:{{.Tag}}')
        imageRemoved = !afterRemoval.split(/\r?\n/).includes(imageTag)
      }
      composeCleanup = {
        composeDown: downCode === 0,
        remainingContainers: remaining ? remaining.split(/\r?\n/).filter(Boolean).length : 0,
        remainingVolumes: volumes ? volumes.split(/\r?\n/).filter(Boolean).length : 0,
        remainingNetworks: networks ? networks.split(/\r?\n/).filter(Boolean).length : 0,
        imageRemoved,
      }
      composeCleanup.complete = downCode === 0 && remaining === '' && volumes === '' && networks === '' && imageRemoved
    } else if (composeArgs.length) {
      composeCleanup = { complete: true, composeDown: true, remainingContainers: 0, remainingVolumes: 0, remainingNetworks: 0, imageRemoved: true }
    } else {
      composeCleanup = { complete: true, composeDown: false, provisioningStarted: false }
    }
  } catch (error) {
    composeCleanup = { complete: false, error: error.message }
  }
  let probe
  try {
    probe = JSON.parse(await readFile(reportFile, 'utf8'))
  } catch (error) {
    if (error.code !== 'ENOENT') report.error = 'Probe report could not be read: ' + error.message
  }
  try {
    for (const file of [envFile, cert, key]) await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rmdir(tls).catch(error => { if (error.code !== 'ENOENT') throw error })
    await rmdir(runtime)
    composeCleanup.runtimeRemoved = true
  } catch (error) {
    composeCleanup.runtimeRemoved = false
    composeCleanup.runtimeCleanupError = error.message
  }
  composeCleanup.complete = composeCleanup.complete && composeCleanup.runtimeRemoved
  await note('fixture_cleanup_finished', composeCleanup)
  const probeCleanup = probe?.cleanup
  const passed = exitCode === 0 && probe?.status === 'passed' && composeCleanup.complete &&
    probeCleanup?.roomEnded && probeCleanup.fixtureFilesRemoved && probeCleanup.localFixtureRemoved
  exitCode = passed ? 0 : Math.max(exitCode, 1)
  const result = {
    ...probe, ...report,
    status: passed ? 'passed' : 'failed',
    error: probe?.error ?? report.error ?? (passed ? undefined : 'Probe evidence or fixture cleanup did not pass'),
    deployment: { ...launcherDeployment, ...probe?.deployment },
    cleanup: { probe: probeCleanup ?? null, compose: composeCleanup },
    finishedAt: new Date().toISOString(),
    exitCode,
  }
  report.status = result.status
  await writeFile(reportFile, JSON.stringify(result, null, 2) + '\n')
  await writeFile(exitFile, String(exitCode) + '\n')
}

console.log(JSON.stringify({ status: report.status, output, project, exitCode }))
process.exitCode = exitCode
