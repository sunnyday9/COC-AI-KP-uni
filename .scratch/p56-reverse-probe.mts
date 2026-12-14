/**
 * #56 临时语义抽查（不提交）：真实 fs 档案 + 真实 sceneLookup，
 * 验证「档案唯一场景名含房间短名」时 turnKnowledge 走的是**场景块注入**而非
 * renderSceneUncovered —— 即 fetchDossierContext 中 matched 非 null 的那条链。
 * 跑法：cd server && npx tsx ../.scratch/p56-reverse-probe.mts
 */
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'p56-probe-'))
process.env.UPLOADS_DIR = path.join(tmp, 'uploads')
process.env.DOSSIER_DATA_DIR = path.join(tmp, 'dossiers')

const { persist, loadDossier, findScene, buildSceneBlock, renderSceneUncovered } = await import('../server/src/rag/dossier/dossierCore.js')

const mkScene = (id: string, name: string) => ({
  id, name, sceneText: `${name}的现场描述。`, description: '', npcIds: [], clueIds: [], requiredClues: [], hooks: [],
})

// ── 用例 1：唯一反向命中（房间报「图书馆」，档案场景「市立图书馆旧馆」唯一包含它）
const unique = {
  scriptId: 'story-unique.txt', storyName: '抽屉剧本', generatedAt: 1,
  scenes: [mkScene('s1', '市立图书馆旧馆'), mkScene('s2', '码头仓库')],
  clues: [], npcs: [],
}
await persist(7, unique as never)
const d1 = await loadDossier(7, 'story-unique.txt')
const m1 = d1 ? findScene(d1, '图书馆') : null
if (!m1 || m1.id !== 's1') throw new Error(`唯一反向命中失败：${String(m1)}`)
const block1 = buildSceneBlock(d1!, m1.id, null)
if (!block1.includes('场景：市立图书馆旧馆')) throw new Error('注入块不是目标场景块')
if (block1.includes('档案未覆盖')) throw new Error('不该出现未覆盖提示')
console.log('[PASS] 唯一反向：房间「图书馆」→ 场景「市立图书馆旧馆」，turnKnowledge 注入该场景块（非 renderSceneUncovered）')

// ── 用例 2：歧义反向（「图书馆」同时 ⊂ 两个场景名）→ findScene null → 走 renderSceneUncovered
const ambig = {
  scriptId: 'story-ambig.txt', storyName: '抽屉剧本2', generatedAt: 1,
  scenes: [mkScene('a1', '市立图书馆旧馆'), mkScene('a2', '旧图书馆')],
  clues: [], npcs: [],
}
await persist(7, ambig as never)
const d2 = await loadDossier(7, 'story-ambig.txt')
const m2 = d2 ? findScene(d2, '图书馆') : null
if (m2 !== null) throw new Error('歧义反向应落 null')
const uncover2 = renderSceneUncovered('图书馆', d2!.scenes.map((s) => s.name))
if (!uncover2.includes('档案未覆盖')) throw new Error('未覆盖文案缺失')
console.log('[PASS] 歧义反向：「图书馆」指向两个场景 → null → renderSceneUncovered（不顶替）')

// ── 用例 3：单字「馆」→ 单字噪声防护 → null
const m3 = d2 ? findScene(d2, '馆') : null
if (m3 !== null) throw new Error('单字 query 应落 null')
console.log('[PASS] 单字防护：「馆」→ null')

await fs.rm(tmp, { recursive: true, force: true })
console.log('p56 probe: all green')
