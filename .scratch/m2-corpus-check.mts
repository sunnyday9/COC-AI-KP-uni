/**
 * M1 收尾：语料单篇性预检（与 ab-compare.mjs 的模组集守卫同口径）。
 * 判据：正文里 `在《模组名》中，…` 这类逐模组介绍句数量 > 1 → 模组集。
 * 只读文本层（不跑 OCR），够判据点用。
 */
import fs from 'node:fs'
import path from 'node:path'

const { PDFParse } = await import('pdf-parse')

const dir = 'AI-COC-KP Story Document/stories'
const files = process.argv.slice(2)
for (const f of files) {
  const abs = path.join(dir, f)
  if (!fs.existsSync(abs)) { console.log(`MISSING ${f}`); continue }
  const buf = fs.readFileSync(abs)
  const parser = new PDFParse({ data: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) })
  const { text } = await parser.getText()
  const t = (text || '').replace(/\s+/g, '')
  // 逐模组介绍句：在《…》中
  const intro = [...t.matchAll(/在《([^》]{1,30})》中/g)].map((m) => m[1])
  const uniq = [...new Set(intro)]
  // 另一形态：《…》模组 / 本模组 / 模组名
  const modWord = [...t.matchAll(/模组/g)].length
  // 标题形态：《名》（行首级）
  const titles = [...t.matchAll(/《([^》]{1,30})》/g)].map((m) => m[1])
  const titleCounts = new Map<string, number>()
  for (const x of titles) titleCounts.set(x, (titleCounts.get(x) ?? 0) + 1)
  const topTitles = [...titleCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 8)
  console.log(`\n=== ${f} ===`)
  console.log(`字符数(去空白)=${t.length}  书名号命中=${titles.length}  "模组"出现=${modWord}`)
  console.log(`「在《…》中」介绍句 ${intro.length} 处，去重 ${uniq.length}：${uniq.join(' / ') || '（无）'}`)
  console.log(`书名号高频：${topTitles.map(([k, v]) => `${k}×${v}`).join('  ')}`)
  console.log(`判定：${uniq.length > 1 ? '⚠️ 疑似模组集（>1 个不同模组介绍句）' : '✅ 单篇'}`)
}
