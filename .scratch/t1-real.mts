import fs from 'node:fs'
const { chunkStoryText } = await import('../server/src/rag/chunker.ts')
const dir = 'AI-COC-KP Story Document/stories'
const files = fs.readdirSync(dir).filter((f) => f.endsWith('.txt') || f.endsWith('.md'))
if (!files.length) { console.log('（目录无 txt/md，用演示夹具）') }
else {
  for (const f of files.slice(0, 2)) {
    const text = fs.readFileSync(`${dir}/${f}`, 'utf8')
    const chunks = chunkStoryText(text)
    const bad = chunks.filter((c) => text.slice(c.start, c.start + c.content.length) !== c.content)
    const lens = chunks.map((c) => c.content.length)
    const long = lens.filter((l) => l > 800 * 1.5).length
    const empty = chunks.filter((c) => !c.content.trim()).length
    console.log(`${f} | 原文${text.length} 块${chunks.length} | 偏移违规${bad.length} 超长${long} 空块${empty} | min${Math.min(...lens)} max${Math.max(...lens)} avg${Math.round(lens.reduce((a,b)=>a+b,0)/lens.length)}`)
  }
}
// 档案 JSON 的 sceneText 也是语料（更大的真实样本）
const d = 'training/eval/dossier-cache/1/模组集-古城诡秘_2011b_pdf.json'
if (fs.existsSync(d)) {
  const j = JSON.parse(fs.readFileSync(d, 'utf8'))
  const text = j.scenes.map((s) => s.sceneText).join('\n\n')
  const chunks = chunkStoryText(text)
  const bad = chunks.filter((c) => text.slice(c.start, c.start + c.content.length) !== c.content)
  const lens = chunks.map((c) => c.content.length)
  console.log(`档案 scenes 拼接 | 原文${text.length} 块${chunks.length} | 偏移违规${bad.length} | min${Math.min(...lens)} max${Math.max(...lens)} avg${Math.round(lens.reduce((a,b)=>a+b,0)/lens.length)}`)
}
