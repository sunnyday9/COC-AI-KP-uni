// Round-6 verbatim duplicate block detector: 12-line normalized windows across files.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const ROOT = 'F:/zcode-harness/AI-COC-KP'
const SCANS = ['server/src', 'client/src', 'training/src', 'shared', 'e2e', 'scripts/eval']
const EXCLUDE = /node_modules|dist|\.d\.ts$|__tests__|\.spec\.|\.test\.|original[\/\\]/
const WINDOW = 12

function* walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name)
    if (e.isDirectory()) { if (!EXCLUDE.test(p)) yield* walk(p) }
    else if (/\.(ts|vue|mts|mjs)$/.test(e.name) && !EXCLUDE.test(p)) yield p
  }
}

const files = []
for (const base of SCANS) {
  const dir = path.join(ROOT, base)
  if (fs.existsSync(dir)) for (const f of walk(dir)) files.push(f)
}

const windows = new Map() // hash -> [{file, line, snippet}]
for (const f of files) {
  const lines = fs.readFileSync(f, 'utf8').split('\n')
  const norm = lines.map((l) => {
    let s = l.trim()
    if (s.startsWith('//') || s.startsWith('*') || s.startsWith('/*')) s = ''
    s = s.replace(/\s+/g, ' ')
    return s
  })
  for (let i = 0; i + WINDOW <= norm.length; i++) {
    const chunk = norm.slice(i, i + WINDOW)
    if (chunk.filter(Boolean).length < 8) continue // skip comment-heavy/blank windows
    const h = crypto.createHash('sha1').update(chunk.join('\n')).digest('hex')
    if (!windows.has(h)) windows.set(h, [])
    windows.get(h).push({ file: path.relative(ROOT, f), line: i + 1, snippet: lines.slice(i, i + 3).join(' | ').slice(0, 120) })
  }
}

const groups = []
for (const [h, occ] of windows) {
  const uniqFiles = new Set(occ.map((o) => o.file))
  if (uniqFiles.size >= 2) groups.push({ h, occ })
}
// merge overlapping windows in same file pairs: just print sorted by file pair
groups.sort((a, b) => a.occ[0].file.localeCompare(b.occ[0].file))
for (const g of groups.slice(0, 80)) {
  const files = [...new Set(g.occ.map((o) => `${o.file}:${o.line}`))]
  console.log('== ' + files.join('  <->  '))
  console.log('   ' + g.occ[0].snippet)
}
console.log(`dup groups: ${groups.length}`)
