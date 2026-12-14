import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const ARTIFACT_DIR = path.resolve(SCRIPT_DIR, '..')
const ROOT = path.resolve(SCRIPT_DIR, '../../..')
const rootForNode = ROOT.replaceAll('\\', '/')
const kind = process.argv[2]
const choices = {
  h5: { source: 'e2e/h5.journey.mjs', output: 'h5-mock-journey.mjs', log: 'h5-mock-journey.log', shots: 'h5-mock' },
  h5_current: { source: 'e2e/h5.journey.mjs', output: 'h5-current-ui-journey.mjs', log: 'h5-current-ui-mock-journey.log', shots: 'h5-current-ui-mock' },
  rooms: { source: 'e2e/rooms.journey.mjs', output: 'rooms-mock-journey.mjs', log: 'rooms-mock-journey.log', shots: 'rooms-mock' },
  multiroom: { source: 'e2e/multiroom.journey.mjs', log: 'multiroom-mock.log' },
  stress: { source: 'e2e/room-stress.mjs', log: 'room-stress-mock.log' },
}
const choice = choices[kind]
if (!choice) throw new Error('Choose h5, h5_current, rooms, multiroom, or stress')

let childScript = path.join(ROOT, choice.source)
if (choice.shots) {
  let source = fs.readFileSync(childScript, 'utf8')
  source = source.replace("from './lib/harness.mjs'", "from '../../../e2e/lib/harness.mjs'")
  source = source.replace(
    "const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')",
    `const ROOT = ${JSON.stringify(rootForNode)}`,
  )
  source = source.replace(
    "const SHOTS_DIR = path.join(E2E_DIR, 'screenshots')",
    `const SHOTS_DIR = path.join(ROOT, '.scratch', 'real-provider-retest-2026-09-28', 'screenshots', ${JSON.stringify(choice.shots)})`,
  )
  if (kind === 'h5_current') source = source.replaceAll('生成守秘人档案', '重生成档案')
  childScript = path.join(SCRIPT_DIR, choice.output)
  fs.writeFileSync(childScript, source, 'utf8')
}

const logPath = path.join(ARTIFACT_DIR, 'logs', choice.log)
const env = {
  ...process.env,
  MOCK_AI: '1',
  E2E_API_BASE: 'http://127.0.0.1:3200',
  E2E_WEB_BASE: 'http://172.19.69.209:5175',
  E2E_BROWSER: 'msedge',
  STRESS_ROOMS: '50',
}
const child = spawnSync(process.execPath, [childScript], {
  cwd: ROOT,
  env,
  encoding: 'utf8',
  maxBuffer: 64 * 1024 * 1024,
})
const output = `${child.stdout ?? ''}${child.stderr ?? ''}`
fs.writeFileSync(logPath, output, 'utf8')
console.log(JSON.stringify({ kind, exitCode: child.status ?? 1, log: path.relative(ROOT, logPath).replaceAll('\\', '/') }))
if (child.error) console.error(child.error.message)
process.exitCode = child.status ?? 1
