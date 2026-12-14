import fs from 'node:fs'
const load = (p) => JSON.parse(fs.readFileSync(p, 'utf8'))
const keys = ['-营一日的恐怖_20231103', '火焰交织的盛夏_220819_compressed']
const rows = []
for (const key of keys) {
  const srcs = [
    ['P20 档案直答', `training/eval/reports/ab-recon-annex-${key}.json`],
    ['P24 档案直答', `training/eval/reports/ab-recon-p24-${key}.json`],
  ]
  const byQ = new Map()
  for (const [label, p] of srcs) {
    if (!fs.existsSync(p)) { console.log('MISSING', p); continue }
    const st = Object.values(load(p).stories)[0]
    for (const pr of st.probes) {
      const q = String(pr.q).trim()
      if (!byQ.has(q)) byQ.set(q, { q, cat: pr.cat })
      byQ.get(q)[label] = { score: pr.judge?.score, fab: pr.judge?.fabrication }
    }
  }
  rows.push([key, [...byQ.values()]])
}
// fallback JSONs (P21 grid / P23 gaps replay) + p25 tool runs
const fb = [['P21 grid 回退', 'training/eval/reports/ab-fallback-20260909.json'], ['P23 gaps 回退', 'training/eval/reports/ab-fallback-gaps-20260910.json']]
for (const [label, p] of fb) {
  if (!fs.existsSync(p)) { console.log('MISSING', p); continue }
  const j = load(p)
  console.log(`\n## ${label}（locator=${j.locator}）`)
  for (const [key, s] of Object.entries(j.stories)) {
    if (!keys.includes(key)) continue
    for (const pr of s.probes) {
      if (!pr.fallback) continue
      console.log(`  ${key.slice(0,6)} | ${String(pr.q).slice(0,24)} | 基线${pr.baseline?.score} → ${pr.fallback.score}${pr.fallback.fabrication?'/fab':''} | ${pr.trigger?.tier ?? ''} ${String(pr.variant).slice(0,28)}`)
    }
  }
}
console.log('\n## 档案直答（P20 → P24）')
for (const [key, probes] of rows) {
  console.log(`\n### ${key}`)
  for (const pr of probes) {
    console.log(`  ${String(pr.q).slice(0, 24)} | P20 ${pr['P20 档案直答']?.score ?? '-'}${pr['P20 档案直答']?.fab?'/fab':''} | P24 ${pr['P24 档案直答']?.score ?? '-'}${pr['P24 档案直答']?.fab?'/fab':''}`)
  }
}
