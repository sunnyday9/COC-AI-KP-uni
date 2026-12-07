import assert from 'node:assert/strict'
import { execFileSync, spawn } from 'node:child_process'
import { randomBytes, X509Certificate } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../../', import.meta.url))
const compose = fileURLToPath(new URL('./compose.yaml', import.meta.url))
const runtime = path.join(process.env.LOCALAPPDATA ?? path.join(os.homedir(), '.local', 'share'),
  'AI-COC-KP', 'docker-local-staging')
const envFile = path.join(runtime, 'staging.env')
const tls = path.join(runtime, 'tls')
const reports = path.join(runtime, 'reports')
const revision = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim()
const env = { ...process.env, AIKP_STAGING_HOME: runtime.replaceAll('\\', '/'), AIKP_STAGING_REVISION: revision }
const secret = () => randomBytes(24).toString('hex')

async function command(executable, args) {
  const child = spawn(executable, args, { cwd: root, env, stdio: 'inherit', windowsHide: true })
  const status = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', resolve)
  })
  assert.equal(status, 0, executable + ' ' + args[0] + ' failed')
}

async function prepareCertificate() {
  const cert = path.join(tls, 'cert.pem')
  const key = path.join(tls, 'key.pem')
  try {
    const x509 = new X509Certificate(await readFile(cert))
    if (existsSync(key) && Date.parse(x509.validTo) > Date.now()) return
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }

  const work = await mkdtemp(path.join(tls, 'generate-'))
  const config = path.join(work, 'openssl.cnf')
  const newCert = path.join(work, 'cert.pem')
  const newKey = path.join(work, 'key.pem')
  const gitOpenSsl = 'C:/Program Files/Git/usr/bin/openssl.exe'
  const openssl = process.env.AIKP_OPENSSL || (process.platform === 'win32' && existsSync(gitOpenSsl) ? gitOpenSsl : 'openssl')
  try {
    await writeFile(config, '[req]\ndistinguished_name=dn\n[dn]\n', { flag: 'wx' })
    execFileSync(openssl, [
      'req', '-x509', '-newkey', 'rsa:2048', '-noenc', '-days', '365', '-config', config, '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=DNS:localhost,DNS:edge,IP:127.0.0.1', '-keyout', newKey, '-out', newCert,
    ], { stdio: 'ignore', windowsHide: true })
    await rename(newKey, key)
    await rename(newCert, cert)
  } finally {
    for (const file of [config, newCert, newKey]) {
      await unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
    }
    await rmdir(work)
  }
}

await mkdir(tls, { recursive: true })
await mkdir(reports, { recursive: true })
await writeFile(envFile, [
  'AIKP_STAGING_DB_PASSWORD=' + secret(),
  'AIKP_STAGING_JWT_SECRET=' + secret(),
  'AIKP_STAGING_OWNER_PASSWORD=' + secret(),
  'AIKP_STAGING_PROBE_PASSWORD=' + secret(),
].join('\n') + '\n', { flag: 'wx', mode: 0o600 }).catch(error => {
  if (error.code !== 'EEXIST') throw error
})
await prepareCertificate()

const context = execFileSync('docker', ['context', 'show'], { encoding: 'utf8', windowsHide: true }).trim()
const endpoint = execFileSync('docker', [
  'context', 'inspect', context, '--format', '{{.Endpoints.docker.Host}}',
], { encoding: 'utf8', windowsHide: true }).trim()
const host = process.env.DOCKER_CONTEXT ? endpoint : process.env.DOCKER_HOST || endpoint
assert(host.startsWith('unix:///') || host.startsWith('npipe:////./pipe/'), 'Choose a local Docker context')
const args = ['--host', host, 'compose', '--env-file', envFile, '-f', compose]
await command('docker', [...args, 'build', 'gateway-a'])
await command('docker', [...args, 'up', '-d', '--no-build'])
console.log('Docker Desktop project: aikp-local-staging')
console.log('Preflight report directory: ' + reports)
await command('docker', [...args, 'port', 'edge', '3443'])
await command('docker', [...args, 'port', 'edge', '3444'])
await command('docker', [...args, 'wait', 'generator'])
