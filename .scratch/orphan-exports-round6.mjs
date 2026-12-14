// Round-6 architecture scan helper: find exported symbols whose name appears
// in no other file of the workspace (rough orphan-export detector).
import fs from 'node:fs'
import path from 'node:path'

const ROOT = 'F:/zcode-harness/AI-COC-KP'
const SCANS = ['server/src', 'client/src', 'training/src', 'shared', 'e2e']
const EXCLUDE = /node_modules|dist|\.d\.ts$|__tests__|\.spec\.|\.test\./

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (!EXCLUDE.test(p)) yield* walk(p) }
    else if (/\.(ts|vue|mts|cts)$/.test(e.name) && !EXCLUDE.test(p)) yield p
  }
}

const files = []
for (const base of SCANS) {
  const dir = path.join(ROOT, base)
  if (fs.existsSync(dir)) for (const f of walk(dir)) files.push(f)
}

// collect all file contents
const contents = new Map()
for (const f of files) contents.set(f, fs.readFileSync(f, 'utf8'))

// collect exported names per file
const exportRe = /export\s+(?:async\s+)?(?:function|const|let|class|type|interface|enum)\s+([A-Za-z0-9_]+)/g
const exportRe2 = /export\s*(?:type|interface)?\s*\{([^}]+)\}/g
const results = []
for (const [f, src] of contents) {
  const names = new Set()
  for (const m of src.matchAll(exportRe)) names.add(m[1])
  for (const m of src.matchAll(exportRe2)) {
    for (const part of m[1].split(',')) {
      const n = part.trim().split(/\s+as\s+/).pop()?.trim()
      if (n) names.add(n)
    }
  }
  for (const name of names) {
    if (['default'].includes(name)) continue
    // count references in other files (word boundary, exclude import-from-self)
    let refs = 0
    const refFiles = []
    for (const [g, other] of contents) {
      if (g === f) continue
      const re = new RegExp(`\\b${name}\\b`)
      if (re.test(other)) { refs++; refFiles.push(path.relative(ROOT, g)) }
    }
    if (refs === 0) results.push({ file: path.relative(ROOT, f), name })
  }
}
console.log(JSON.stringify(results, null, 1))
console.log(`total files: ${files.length}, orphans: ${results.length}`)
