import fs from 'node:fs'
import path from 'node:path'
const { computeCoverageGaps } = await import('../server/src/rag/dossier/coverageGaps.ts')
const STORY = 'AI-COC-KP Story Document/stories'
const CACHE = 'training/eval/dossier-cache/1'
async function pdfText(buf) {
  const { PDFParse } = await import('pdf-parse')
  const parser = new PDFParse({ data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) })
  const d = await parser.getText()
  return String(d?.text ?? '')
}
const files = fs.readdirSync(CACHE).filter((f) => f.endsWith('.json') && !f.includes('.annex.') && !f.includes('.gaps.'))
for (const f of files) {
  const key = f.replace(/_pdf\.json$|\.json$/, '')
  const pdf = path.join(STORY, `${key}.pdf`)
  if (!fs.existsSync(pdf)) { console.log('[skip]', key, '无 pdf'); continue }
  const text = (await pdfText(fs.readFileSync(pdf))).trim()
  if (!text) { console.log('[skip]', key, '文本为空'); continue }
  const d = JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8'))
  const g = computeCoverageGaps(text, d.scenes ?? [])
  const out = { ...g, scriptId: d.scriptId ?? key, storyName: d.storyName ?? key, generatedAt: Date.now(), regapsAt: Date.now(), regapsNote: 'P26 closeGap 修复后重算' }
  fs.writeFileSync(path.join(CACHE, f.replace(/\.json$/, '.gaps.json')), JSON.stringify(out, null, 2), 'utf8')
  console.log(`${key} | gapPct ${d.coverageGaps?.pct} → ${g.gapPct} | spans ${g.gapCount}`)
}
