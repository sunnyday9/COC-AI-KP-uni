import fs from 'node:fs'
import path from 'node:path'
const { computeCoverageGaps, GAPS_VERSION } = await import('../server/src/rag/dossier/coverageGaps.ts')
const STORY = 'AI-COC-KP Story Document/stories'
const CACHE = 'training/eval/dossier-cache/1'
async function pdfText(buf) {
  const { PDFParse } = await import('pdf-parse')
  const parser = new PDFParse({ data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) })
  const d = await parser.getText()
  return String(d?.text ?? '')
}
for (const f of fs.readdirSync(CACHE).filter((x) => x.endsWith('.json') && !x.includes('.annex.') && !x.includes('.gaps.'))) {
  const key = f.replace(/_pdf\.json$|\.json$/, '')
  const pdf = path.join(STORY, `${key}.pdf`)
  if (!fs.existsSync(pdf)) continue
  const text = (await pdfText(fs.readFileSync(pdf))).trim()
  if (!text) continue
  const d = JSON.parse(fs.readFileSync(path.join(CACHE, f), 'utf8'))
  const g = computeCoverageGaps(text, d.scenes ?? [])
  const gp = path.join(CACHE, f.replace(/\.json$/, '.gaps.json'))
  const prev = fs.existsSync(gp) ? JSON.parse(fs.readFileSync(gp, 'utf8')) : {}
  fs.writeFileSync(gp, JSON.stringify({ ...g, scriptId: d.scriptId ?? key, storyName: d.storyName ?? key, generatedAt: prev.generatedAt ?? Date.now(), gapsVersion: GAPS_VERSION, regapsAt: Date.now(), regapsNote: `P26a closeGap 修复 + 版本戳 v${GAPS_VERSION}` }, null, 2), 'utf8')
  console.log(`${key} | v${prev.gapsVersion ?? 1} → v${GAPS_VERSION} | gapPct ${prev.gapPct ?? '?'} → ${g.gapPct}`)
}
