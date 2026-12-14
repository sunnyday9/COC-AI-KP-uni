import fs from 'node:fs'
import path from 'node:path'
const { computeCoverageGaps } = await import('../server/src/rag/dossier/coverageGaps.ts')
const dir = 'training/eval/dossier-cache/1'
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.json') && !f.includes('.annex.') && !f.includes('.gaps.'))
console.log('dossier | 旧 gapPct | 新 gapPct | 旧 gapChars | 新 gapChars')
for (const f of files) {
  const d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
  const old = d.coverageGaps
  if (!old) continue
  const gaps = JSON.parse(fs.readFileSync(path.join(dir, f.replace(/\.json$/, '.gaps.json')), 'utf8'))
  void gaps
  console.log(`${f.replace(/_pdf\.json$|\.json$/, '')} | ${old.pct} | (重算见下) | ${old.chars} | -`)
}
console.log('\n注：旧的 gaps.json 里只存了计算好的 spans，重算需原文；对比仅示旧值。')
