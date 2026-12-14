const { chunkStoryText } = await import('../server/src/rag/chunker.ts')
const text = Array.from({ length: 8 }, (_, i) => `第${i + 1}段正文：${'字'.repeat(200)}。`).join('\n\n')
const chunks = chunkStoryText(text, { chunkChars: 500, overlap: 60 })
console.log('原文长度', text.length, '块数', chunks.length)
for (const [i, c] of chunks.entries()) {
  console.log(`#${i} start=${c.start} len=${c.content.length} 头:"${c.content.slice(0, 24)}" 尾:"${c.content.slice(-16)}"`)
}
// 重叠验证：相邻块在原文上的交叠量
for (let i = 1; i < chunks.length; i++) {
  const prev = chunks[i - 1], cur = chunks[i]
  const prevEnd = prev.start + prev.content.length
  console.log(`  重叠 #${i - 1}->#${i}: ${prevEnd - cur.start} 字符`)
}
