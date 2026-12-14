/**
 * P27 预取注入统计（从 ab-compare 临时库读 wire 采样）。
 * 用法：node --import tsx .scratch/p27-prefetch-stats.mjs
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const cands = fs
  .readdirSync(os.tmpdir())
  .filter((x) => x.startsWith('ab-compare-'))
  .map((x) => path.join(os.tmpdir(), x))
  .filter((x) => fs.existsSync(path.join(x, 'data', 'ai-kp.db')))
cands.sort((a, b) => fs.statSync(path.join(b, 'data', 'ai-kp.db')).mtimeMs - fs.statSync(path.join(a, 'data', 'ai-kp.db')).mtimeMs)
const dir = cands[0]
console.log('using', dir.split(path.sep).pop())

const h = new DatabaseSync(path.join(dir, 'data', 'ai-kp.db'), { readOnly: true })
try {
  const rooms = h.prepare('SELECT DISTINCT room_id FROM kp_wire_samples').all().map((r) => r.room_id)
  for (const room of rooms) {
    const rows = h.prepare('SELECT turn_seq, tool_calls, wire_messages FROM kp_wire_samples WHERE room_id=? ORDER BY turn_seq').all(room)
    let pref = 0
    let verTool = 0
    const details = []
    for (const r of rows) {
      const wm = String(r.wire_messages)
      const tc = JSON.parse(r.tool_calls || '[]').map((t) => t.name)
      const idx = wm.indexOf('## 原文查证（服务端已自动检索')
      if (idx >= 0) {
        pref++
        details.push({ turn: r.turn_seq, tools: tc.join(',') || '-', text: wm.slice(idx, idx + 300) })
      }
      if (tc.includes('verify_original')) verTool++
    }
    console.log(`== room ${room.slice(-6)}: 预取注入回合 = ${pref} | KP 主动 verify_original = ${verTool} | 总回合 = ${rows.length}`)
    for (const d of details) {
      console.log(`   turn ${d.turn} | 同轮工具 ${d.tools}`)
      console.log('     ', d.text.replace(/\\n/g, ' ').slice(0, 240))
    }
  }
} finally {
  h.close()
}
