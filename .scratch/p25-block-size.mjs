import fs from 'node:fs'
import path from 'node:path'
const { buildSceneBlock } = await import('../server/src/rag/dossier/storyDossierService.ts')
const est = (s) => { const cjk = (s.match(/[\u4e00-\u9fff]/g) || []).length; return Math.round(cjk * 0.9 + (s.length - cjk) / 3.5) }
for (const key of ['火焰交织的盛夏_220819_compressed', '-营一日的恐怖_20231103']) {
  const f = `training/eval/dossier-cache/1/${key}_pdf.json`
  if (!fs.existsSync(f)) { console.log(key, 'no cache'); continue }
  const d = JSON.parse(fs.readFileSync(f, 'utf8'))
  const rows = d.scenes.map((s) => ({ name: s.name, chars: buildSceneBlock(d, s.id).length }))
  const avg = Math.round(rows.reduce((a, r) => a + r.chars, 0) / rows.length)
  console.log(key, '| scenes', d.scenes.length, '| 场景块平均', avg, '字符 ≈', est('甲'.repeat(avg)), 'token | 范围', Math.min(...rows.map(r=>r.chars)), '-', Math.max(...rows.map(r=>r.chars)))
  console.log('   ', rows.map((r) => `${r.name}:${r.chars}`).join(' '))
}
