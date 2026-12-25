#!/usr/bin/env node
import { open, readFile } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import {
  TargetByokError,
  parseTargetByokConfig,
  runTargetByokRehearsal,
} from './lib/byok-target.mjs'

const DIGITS_PATTERN = /^[0-9]+$/

function splitCsv(raw, code) {
  if (typeof raw !== 'string') throw new TargetByokError(code)
  return raw.split(',').map(part => part.trim())
}

async function main() {
  let values
  try {
    ({ values } = parseArgs({
      options: {
        report: { type: 'string' },
        gateways: { type: 'string' },
        'story-ids': { type: 'string' },
        workflow: { type: 'string', default: 'dossier' },
        'gateway-ca-file': { type: 'string' },
        'relay-base-url': { type: 'string' },
        'relay-port': { type: 'string' },
        scenario: { type: 'string', default: 'smoke' },
        live: { type: 'boolean', default: false },
      },
      strict: true,
    }))
  } catch {
    throw new TargetByokError('INVALID_LIVE_CONFIG')
  }

  if (!values.report || !values.report.trim()) {
    process.stderr.write('INVALID_REPORT_PATH\n')
    process.exitCode = 1
    return
  }

  let gatewayCaPem
  if (values['gateway-ca-file'] !== undefined) {
    try {
      gatewayCaPem = await readFile(path.resolve(values['gateway-ca-file']), 'utf8')
    } catch {
      throw new TargetByokError('INVALID_GATEWAY_CA')
    }
  }

  let relayBindPort
  if (values['relay-port'] !== undefined) {
    if (!DIGITS_PATTERN.test(values['relay-port'])) throw new TargetByokError('INVALID_RELAY_PORT')
    relayBindPort = Number(values['relay-port'])
  }

  const config = parseTargetByokConfig({
    options: {
      live: values.live,
      scenario: values.scenario,
      workflow: values.workflow,
      gatewayOrigins: splitCsv(values.gateways, 'INVALID_GATEWAY_ORIGINS'),
      storyIds: splitCsv(values['story-ids'], 'INVALID_STORY_IDS'),
      ...(gatewayCaPem !== undefined ? { gatewayCaPem } : {}),
      ...(values['relay-base-url'] !== undefined ? { relayBaseUrl: values['relay-base-url'] } : {}),
      ...(relayBindPort !== undefined ? { relayBindPort } : {}),
    },
    env: process.env,
  })

  const reportPath = path.resolve(values.report)
  let reportHandle
  try {
    reportHandle = await open(reportPath, 'wx', 0o600)
  } catch {
    process.stderr.write('REPORT_FILE_UNAVAILABLE\n')
    process.exitCode = 1
    return
  }

  try {
    const { report, ok } = await runTargetByokRehearsal(config)
    const output = `${JSON.stringify(report, null, 2)}\n`
    await reportHandle.writeFile(output, 'utf8')
    process.stdout.write(output)
    if (!ok) process.exitCode = 1
  } finally {
    await reportHandle.close()
  }
}

main().catch(error => {
  const code = error instanceof TargetByokError ? error.code : 'TARGET_BYOK_FAILED'
  process.stderr.write(`${code}\n`)
  process.exitCode = 1
})
