#!/usr/bin/env node
// Offline verification for a versioned staging target manifest. This validates
// schema, reference topology, TLS/secret-reference shapes and manifest hash
// without reading secrets or opening any network connection.
import { readFile } from 'node:fs/promises'
import { parseArgs } from 'node:util'
import { parseTargetManifestText, TARGET_MANIFEST_ENV, TargetManifestError } from './staging/target-manifest.mjs'

let values
let positionals
try {
  ({ values, positionals } = parseArgs({
    allowPositionals: true,
    options: { manifest: { type: 'string', short: 'm' } },
  }))
} catch {
  console.error(JSON.stringify({ valid: false, code: 'INVALID_ARGUMENTS', field: null }))
  process.exit(1)
}
const file = values.manifest ?? positionals[0] ?? process.env[TARGET_MANIFEST_ENV]
if (!file) {
  console.error(JSON.stringify({ valid: false, code: 'MANIFEST_PATH_REQUIRED', field: TARGET_MANIFEST_ENV }))
  process.exit(1)
}
try {
  const text = await readFile(file, 'utf8')
  const { manifest, manifestHash } = parseTargetManifestText(text)
  console.log(JSON.stringify({
    valid: true, manifestHash, runId: manifest.runId, deploymentSha: manifest.deploymentSha,
  }))
} catch (error) {
  const known = error instanceof TargetManifestError
  console.error(JSON.stringify({
    valid: false,
    code: known ? error.code : 'MANIFEST_READ_FAILED',
    field: known ? error.field : TARGET_MANIFEST_ENV,
  }))
  process.exit(1)
}
