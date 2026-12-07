import assert from 'node:assert/strict'
import { execFile, spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rmdir, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs, promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

const { values } = parseArgs({ options: { output: { type: 'string' } } })
const id = randomBytes(5).toString('hex')
const name = 'stage126_' + id
const output = path.resolve(values.output ?? path.join(os.tmpdir(), 'aikp-staging-' + id))
assert(!existsSync(output), 'Choose a new report directory')
const launcher = fileURLToPath(new URL('./staging-preflight-local.mjs', import.meta.url))
const exec = promisify(execFile)
const run = (command, args, options = {}) =>
  exec(command, args, { windowsHide: true, timeout: 120_000, ...options })

async function localDocker() {
  // Pin the endpoint used by every command, including cleanup.
  const context = (await run('docker', ['context', 'show'])).stdout.trim()
  const endpoint = (await run('docker', [
    'context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}',
  ])).stdout.trim()
  const host = process.env.DOCKER_CONTEXT ? endpoint : process.env.DOCKER_HOST || endpoint
  assert(/^(?:unix:\/\/\/|npipe:\/\/\/\/\.\/pipe\/)/i.test(host),
    'Choose a local Docker context before starting the PostgreSQL fixture')
  return (args, options) => run('docker', ['--host', host, ...args], options)
}

async function databaseReady(databaseUrl) {
  const deadline = Date.now() + 30_000
  do {
    const client = new pg.Client({ connectionString: databaseUrl, connectionTimeoutMillis: 600, statement_timeout: 600 })
    try {
      await client.connect()
      await client.query('SELECT 1')
      return
    } catch {
      await delay(250)
    } finally {
      await client.end().catch(() => {})
    }
  } while (Date.now() < deadline)
  throw new Error('The disposable PostgreSQL fixture did not become ready on loopback')
}

async function runRehearsal(databaseUrl, cert, key) {
  const child = spawn(process.execPath, [
    launcher, '--output', output, '--tls-cert', cert, '--tls-key', key,
  ], {
    env: { ...process.env, STAGING_PREFLIGHT_DATABASE_URL: databaseUrl },
    stdio: 'inherit', windowsHide: true,
  })
  return new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', code => resolve(code ?? 1))
  })
}

const docker = await localDocker()
const secure = await mkdtemp(path.join(os.tmpdir(), 'aikp-staging-tls-'))
const cert = path.join(secure, 'localhost.crt')
const key = path.join(secure, 'localhost.key')
const config = path.join(secure, 'openssl.cnf')
const gitOpenSsl = 'C:/Program Files/Git/usr/bin/openssl.exe'
const openssl = process.env.AIKP_OPENSSL || (process.platform === 'win32' && existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl')
const password = randomBytes(24).toString('hex')
let containerId
try {
  await writeFile(config, '[req]\ndistinguished_name=dn\n[dn]\n', { flag: 'wx' })
  await run(openssl, [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-config', config,
    '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert,
  ])
  const fixture = await docker([
    'run', '--rm', '--detach', '--name', 'aikp-staging-' + id, '--publish', '127.0.0.1::5432',
    '--env', 'POSTGRES_USER', '--env', 'POSTGRES_PASSWORD', '--env', 'POSTGRES_DB', 'postgres:16',
  ], {
    env: { ...process.env, POSTGRES_USER: name, POSTGRES_PASSWORD: password, POSTGRES_DB: name },
  })
  containerId = fixture.stdout.trim()
  assert(/^[a-f0-9]{64}$/.test(containerId), 'Docker did not return the expected fixture container ID')
  const mapping = (await docker(['port', containerId, '5432/tcp'])).stdout.trim()
  const port = /^127\.0\.0\.1:(\d+)$/.exec(mapping)?.[1]
  assert(port, 'PostgreSQL fixture must be published only on IPv4 loopback')
  const databaseUrl = 'postgresql://' + name + ':' + password + '@127.0.0.1:' + port + '/' + name
  await databaseReady(databaseUrl)
  await mkdir(path.dirname(output), { recursive: true })
  process.exitCode = await runRehearsal(databaseUrl, cert, key)
} finally {
  try {
    if (containerId && /^[a-f0-9]{64}$/.test(containerId)) {
      await docker(['stop', containerId])
    }
  } finally {
    for (const file of [cert, key, config]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
    await rmdir(secure)
  }
}
