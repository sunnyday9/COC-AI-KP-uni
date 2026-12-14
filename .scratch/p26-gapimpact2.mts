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
for (const key of ['-营一日的恐怖_20231103', '火焰交织的盛夏_220819_compressed', '巫_20220928_nocom', '模组集-古城诡秘_2011b']) {
  const p = path.join(STORY, `${key}.pdf`)
  if (!fs.existsSync(p)) { console.log(key, 'no pdf'); continue }
  const text = (await pdfText(fs.readFileSync(p))).trim()
  const d = JSON.parse(fs.readFileSync(path.join(CACHE, `${key}_pdf.json`), 'utf8'))
  const g = computeCoverageGaps(text, d.scenes)
  console.log(`${key} | 旧 gapPct ${d.coverageGaps?.pct} → 新 ${g.gapPct} | 旧 chars ${d.coverageGaps?.chars} → 新 ${g.gapChars} | spans ${d.coverageGaps?.count} → ${g.gapCount}`)
}
