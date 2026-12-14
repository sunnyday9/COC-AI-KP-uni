const { splitStoryBlocks, normalizeText } = await import('../server/src/rag/dossier/coverageGaps.ts')
const filler = (label: string, n: number) => `${label}${'景'.repeat(n)}`
const P_OUT1 = filler('开篇综述', 3_000)
const C_TEXT = `场景丙原文${'文'.repeat(1_200)}`
const A_TEXT = `场景甲原文${'甲'.repeat(295)}`
const P_IN = `漏掉的背景${'漏'.repeat(995)}`
const story = [P_OUT1, C_TEXT, A_TEXT, P_IN, C_TEXT].join('\n\n')
const blocks = splitStoryBlocks(story)
const normC = normalizeText(C_TEXT)
for (const b of blocks) {
  const norm = normalizeText(b.text)
  const needle = norm.slice(0, 40)
  console.log(b.start, b.end, b.text.length, JSON.stringify(b.text.slice(0, 12)), 'coveredC:', normC.includes(needle))
}
