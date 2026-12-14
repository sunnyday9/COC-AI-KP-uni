const { splitStoryBlocks, normalizeText } = await import('../server/src/rag/dossier/coverageGaps.ts')
const C_TEXT = `场景丙原文${'文'.repeat(1_200)}`
const P_IN = `漏掉的背景${'漏'.repeat(995)}`
const A_TEXT = `场景甲原文${'甲'.repeat(295)}`
const story = [C_TEXT, A_TEXT, P_IN, C_TEXT].join('\n\n')
const blocks = splitStoryBlocks(story)
for (const b of blocks) {
  const norm = normalizeText(b.text)
  const needle = norm.slice(0, 40)
  console.log(b.start, b.end, b.text.length, JSON.stringify(b.text.slice(0, 14)), '| contains-in-C:', normalizeText(C_TEXT).includes(needle))
}
console.log('C first at', story.indexOf(C_TEXT), 'second at', story.lastIndexOf(C_TEXT), 'total', story.length)
