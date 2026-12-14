const { computeCoverageGaps } = await import('../server/src/rag/dossier/coverageGaps.ts')
const filler = (label: string, n: number) => `${label}${'景'.repeat(n)}`
const P_OUT1 = filler('开篇综述', 3_000)
const C_TEXT = `场景丙原文${'文'.repeat(1_200)}`
const A_TEXT = `场景甲原文${'甲'.repeat(295)}`
const P_IN = `漏掉的背景${'漏'.repeat(995)}`
const story = [P_OUT1, C_TEXT, A_TEXT, P_IN, C_TEXT].join('\n\n')
const scenes = [
  { id: 'scene_c', name: '场景丙', sceneText: C_TEXT },
  { id: 'scene_a', name: '场景甲', sceneText: A_TEXT },
] as never
const g = computeCoverageGaps(story, scenes)
console.log('story len', story.length, 'gapPct', g.gapPct)
for (const sp of g.spans) console.log('span', sp.start, sp.end, sp.chars, JSON.stringify(sp.preview.slice(0, 24)))
for (const a of g.sceneAnchors) console.log('anchor', a.id, a.matched, JSON.stringify(a.starts))
console.log('A_TEXT at', story.indexOf(A_TEXT), 'P_IN at', story.indexOf(P_IN), 'C at', story.indexOf(C_TEXT), story.lastIndexOf(C_TEXT))
