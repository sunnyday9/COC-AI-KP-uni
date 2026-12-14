const { chunkStoryText } = await import('../server/src/rag/chunker.ts')
for (const [name, text] of [
  ['799甲+短', '甲'.repeat(799) + '\n\n短'],
  ['799甲+10中', '甲'.repeat(799) + '\n\n' + '中'.repeat(10)],
  ['780甲+10乙+780丙', '甲'.repeat(780) + '\n\n' + '乙'.repeat(10) + '\n\n' + '丙'.repeat(780)],
]) {
  const chunks = chunkStoryText(text)
  const joined = chunks.map((c) => c.content).join('')
  console.log(`--- ${name} | 原文${text.length} 块数${chunks.length}`)
  console.log('   块长:', chunks.map((c) => c.content.length).join(','))
  console.log('   含"短"或"中"或"乙":', joined.includes('短') || joined.includes('中') || joined.includes('乙'))
  for (const c of chunks) console.log(`     start=${c.start} len=${c.content.length} 尾:"${c.content.slice(-12)}"`)
}
