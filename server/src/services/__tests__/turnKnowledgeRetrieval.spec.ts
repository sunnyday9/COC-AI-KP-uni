/**
 * Real assembly integration for the two production retrieval paths:
 *   rag workflow -> fetchRagContext -> buildSupplement(mode plain)
 *   dossier workflow -> scene block + fetchTurnSupplement -> buildSupplement(supplement)
 * Only declared external I/O seams (embedding, vector ranks, reranker, settings, prefetch)
 * are replaced; policy, query orchestration, reranking fallback, assembly and telemetry
 * are the production implementations.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

const harness = vi.hoisted(() => ({
  chunks: [] as { id: string; content: string; metadata: Record<string, unknown>; distance: number }[],
  throwOnQuery: false,
  rankCalls: 0,
}))

vi.mock('../ragService.js', () => ({
  buildGetEmbeddingForUser: vi.fn(async () => async () => [1, 0, 0]),
  listStories: vi.fn(() => [{ storyId: 'story-int', name: '集成测试剧本', chunkCount: 1, indexedAt: 0 }]),
}))
vi.mock('../settingsService.js', () => ({
  getSettings: vi.fn(() => ({ rag: { supplement: true } })),
}))
vi.mock('../../rag/vectorStore.js', () => ({
  queryChunks: vi.fn(async () => {
    if (harness.throwOnQuery) throw new Error('fixture_index_error_SECRET')
    return { chunks: harness.chunks }
  }),
}))
vi.mock('../../rag/reranker.js', () => ({
  selectTop: vi.fn(async (_query: string, passages: string[]) => {
    harness.rankCalls++
    return passages.map((_, index) => ({ index, score: 0.95 - index * 0.05 }))
  }),
}))
vi.mock('../../rag/dossier/prefetch.js', () => ({
  runPrefetch: vi.fn(async () => null),
}))

vi.mock('../../rag/supplementService.js', async (importOriginal) => {
  const service = await importOriginal<typeof import('../../rag/supplementService.js')>()
  return { ...service, buildSupplement: vi.fn(service.buildSupplement) }
})

import { buildSupplement } from '../../rag/supplementService.js'
import { assembleTurnKnowledge } from '../turnKnowledge.js'
import { computeCoverageGaps } from '../../rag/dossier/coverageGaps.js'
import { CROSS_SCENE_PREFIX } from '../../rag/supplementAssembly.js'
import type { StoryDossier } from '../../rag/dossier/schema.js'

const REVISION = 'rev-turn-retrieval-1'
const TEXTS = {
  core: '登记棚的玻璃顶透进清晨的光，墙上挂着一排编号铜牌，登记桌边放着空白标签，窗边还有两把旧椅子。',
  texture: '工作台的抽屉里铺着旧报纸，边角留下潮湿的水渍，空气里有淡淡的霉味。',
  listenResult: '木门摩擦声来自走廊左端。',
  hidden: '铜牌背面刻着一行小字：北侧仓库。',
  marker: '不属于本次行动的未获线索：工作台夹层有一把钥匙。',
  wrong: '后山的储藏处堆着三只尚未拆封的木箱，门外的泥地上没有留下脚印。',
  otherExtra: '储藏处的木门内侧用粉笔画着一个歪斜的圆圈标记，旁边写着旧日期。',
  reveal: '最终真相：登记棚的铜牌是昨晚被人悄悄替换的，旧铜牌被扔进了井里。',
} as const

type FactKey = keyof typeof TEXTS

function makeArt() {
  const order: FactKey[] = ['core', 'texture', 'hidden', 'marker', 'listenResult']
  let document = ''
  const facts = new Map<FactKey, { text: string; start: number; end: number }>()
  const append = (key: FactKey) => {
    const start = document.length
    const text = TEXTS[key]
    document += text
    const end = document.length
    document += '\n\n'
    facts.set(key, { text, start, end })
  }
  for (const key of order) append(key)
  document += '\n'.repeat(800)
  append('wrong')
  append('otherExtra')
  document += '\n'.repeat(800)
  append('reveal')

  const scenes = [
    { id: 'current', name: '登记棚', sceneText: TEXTS.core, clueIds: [], npcIds: [] },
    { id: 'other', name: '后山储藏处', sceneText: TEXTS.wrong, clueIds: [], npcIds: [] },
    { id: 'future', name: '终章揭秘', sceneText: TEXTS.reveal, clueIds: [], npcIds: [] },
  ]
  const dossier = {
    scriptId: 'story-int',
    storyName: '集成测试剧本',
    generatedAt: 1,
    sourceRevision: REVISION,
    scenes,
    clues: [
      { id: 'storage-clue', description: TEXTS.hidden, location: 'current' },
      { id: 'archive-clue', description: TEXTS.wrong, location: 'other' },
    ],
    npcs: [],
    truths: [{ id: 'truth', title: '终章真相', detail: TEXTS.reveal, revealScene: 'future' }],
  } as unknown as StoryDossier
  const gaps = { ...computeCoverageGaps(document, scenes as never), sourceRevision: REVISION }
  const preparedStory = { sourceText: document, index: {}, dossier, gaps } as never
  return { document, facts, dossier, gaps, preparedStory }
}

function chunk(art: ReturnType<typeof makeArt>, key: FactKey, distance: number) {
  const fact = art.facts.get(key)!
  return {
    id: `chunk-${key}`,
    content: fact.text,
    metadata: { start: fact.start },
    distance,
  }
}

const baseInput = (art: ReturnType<typeof makeArt>) => ({
  ownerId: 1,
  storyOwnerId: 1,
  storyId: 'story-int',
  roomId: 'room-int',
  scene: '登记棚',
  preparedStory: art.preparedStory,
  stage: 'turn' as const,
})

beforeEach(() => {
  harness.chunks = []
  harness.throwOnQuery = false
  harness.rankCalls = 0
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('assembleTurnKnowledge real retrieval integration', () => {
  it('rag workflow scopes plain evidence to the current scene and reports sanitized diagnostics', async () => {
    const art = makeArt()
    harness.chunks = [
      chunk(art, 'marker', 0.01),
      chunk(art, 'wrong', 0.02),
      chunk(art, 'reveal', 0.03),
      chunk(art, 'core', 0.04),
      chunk(art, 'texture', 0.05),
      chunk(art, 'hidden', 0.06),
      chunk(art, 'otherExtra', 0.07),
    ]
    const knowledge = await assembleTurnKnowledge({
      ...baseInput(art),
      workflow: 'rag',
      playerText: '【测试员】我调查登记棚四周',
    })

    expect(knowledge.ragContext).toContain(TEXTS.core)
    expect(knowledge.ragContext).toContain(TEXTS.texture)
    expect(knowledge.ragContext).toContain(TEXTS.hidden)
    expect(knowledge.ragContext).not.toContain(TEXTS.wrong)
    expect(knowledge.ragContext).not.toContain(TEXTS.otherExtra)
    expect(knowledge.ragContext).not.toContain(TEXTS.marker)
    expect(knowledge.ragContext).not.toContain(TEXTS.reveal)
    expect(knowledge.ragContext).not.toContain(CROSS_SCENE_PREFIX)
    expect(knowledge.sceneBlock).toBe('')
    expect(knowledge.supplement).toBe('')
    expect(knowledge.wireInjectionText).toBe(knowledge.ragContext)
    expect(harness.rankCalls).toBeGreaterThan(0)
    expect(knowledge.retrieval).toMatchObject({
      mode: 'plain',
      status: 'success',
      failureStage: null,
      degraded: false,
      hasError: false,
      blocks: 3,
      droppedSpoiler: 1,
      droppedWrongScene: 2,
      droppedUnauthorized: 1,
    })
  })

  it('rag workflow authorizes a known cross-scene clue without presenting it as local observation', async () => {
    const art = makeArt()
    harness.chunks = [chunk(art, 'wrong', 0.01), chunk(art, 'core', 0.02)]
    const viaOpenClue = await assembleTurnKnowledge({
      ...baseInput(art),
      workflow: 'rag',
      playerText: '【测试员】我回想档案室里的记录',
      openClues: ['archive-clue'],
    })
    expect(viaOpenClue.ragContext).toContain(TEXTS.core)
    expect(viaOpenClue.ragContext).toContain('已知的跨场景事实')
    expect(viaOpenClue.ragContext).toContain(TEXTS.wrong)
    expect(viaOpenClue.retrieval).toMatchObject({ status: 'success', droppedWrongScene: 0 })

    const viaWorldFact = await assembleTurnKnowledge({
      ...baseInput(art),
      workflow: 'rag',
      playerText: '【测试员】我回想档案室里的记录',
      worldFacts: [TEXTS.wrong],
    })
    expect(viaWorldFact.ragContext).toContain('已知的跨场景事实')
    expect(viaWorldFact.ragContext).toContain(TEXTS.wrong)
  })

  it('dossier workflow keeps current-scene supplement and rejects unrelated cross-scene blocks', async () => {
    const art = makeArt()
    harness.chunks = [
      chunk(art, 'marker', 0.01),
      chunk(art, 'wrong', 0.02),
      chunk(art, 'reveal', 0.03),
      chunk(art, 'core', 0.04),
      chunk(art, 'texture', 0.05),
      chunk(art, 'hidden', 0.06),
      chunk(art, 'otherExtra', 0.07),
    ]
    const knowledge = await assembleTurnKnowledge({
      ...baseInput(art),
      workflow: 'dossier',
      playerText: '【测试员】我调查四周',
    })

    expect(knowledge.ragContext).toBe('')
    expect(knowledge.sceneBlock).toContain('场景：登记棚')
    expect(knowledge.sceneBlock).toContain(TEXTS.core)
    expect(knowledge.sceneBlock).not.toContain(TEXTS.wrong)
    expect(knowledge.supplement).toContain(TEXTS.texture)
    expect(knowledge.supplement).toContain(TEXTS.hidden)
    expect(knowledge.supplement).not.toContain(CROSS_SCENE_PREFIX)
    expect(knowledge.supplement).not.toContain(TEXTS.otherExtra)
    expect(knowledge.supplement).not.toContain(TEXTS.wrong)
    expect(knowledge.supplement).not.toContain(TEXTS.marker)
    expect(knowledge.supplement).not.toContain(TEXTS.reveal)
    expect(knowledge.wireInjectionText).toBe([knowledge.sceneBlock, knowledge.supplement].join('\n\n'))
    expect(knowledge.retrieval).toMatchObject({
      mode: 'supplement',
      status: 'success',
      failureStage: null,
      degraded: false,
      hasError: false,
      blocks: 2,
      droppedSpoiler: 1,
      droppedUnauthorized: 1,
      droppedWrongScene: 2,
      droppedOverlap: 1,
    })
  })

  it('writes content-free SUPPLEMENT_TRACE telemetry for success and retrieval errors', async () => {
    const art = makeArt()
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'turn-knowledge-retrieval-'))
    const trace = path.join(dir, 'supplement.jsonl')
    vi.stubEnv('SUPPLEMENT_TRACE', trace)
    harness.chunks = [chunk(art, 'core', 0.01), chunk(art, 'texture', 0.02)]
    const playerText = '【测试员】我看看登记棚的动静'
    await assembleTurnKnowledge({ ...baseInput(art), workflow: 'rag', playerText })

    const lines = (await fs.readFile(trace, 'utf8')).trim().split('\n')
    expect(lines).toHaveLength(1)
    const event = JSON.parse(lines[0]!) as Record<string, unknown>
    expect(event).toMatchObject({
      roomId: 'room-int',
      storyId: 'story-int',
      mode: 'plain',
      status: 'success',
      failureStage: null,
      degraded: false,
      hasError: false,
    })
    expect(event).not.toHaveProperty('query')
    expect(event).not.toHaveProperty('scene')
    expect(event).not.toHaveProperty('error')
    const serialized = JSON.stringify(event)
    expect(serialized).not.toContain(playerText)
    expect(serialized).not.toContain('登记棚')
    expect(serialized).not.toContain(TEXTS.core)

    harness.throwOnQuery = true
    const errorTrace = path.join(dir, 'supplement-error.jsonl')
    vi.stubEnv('SUPPLEMENT_TRACE', errorTrace)
    const failed = await assembleTurnKnowledge({ ...baseInput(art), workflow: 'rag', playerText })
    expect(failed.ragContext).toBe('')
    expect(failed.retrieval).toMatchObject({
      mode: 'plain',
      status: 'error',
      failureStage: 'retrieval',
      degraded: false,
      hasError: true,
      errorCategory: 'retrieval',
    })
    const errorEvent = JSON.parse((await fs.readFile(errorTrace, 'utf8')).trim().split('\n')[0]!) as Record<string, unknown>
    expect(errorEvent).toMatchObject({
      status: 'error',
      failureStage: 'retrieval',
      hasError: true,
      errorCategory: 'retrieval',
    })
    expect(JSON.stringify(errorEvent)).not.toContain('fixture_index_error_SECRET')
    expect(errorEvent).not.toHaveProperty('error')
  })
})

describe('legacy conditional evidence', () => {
  it.each(['rag', 'dossier'] as const)('labels an unclassified listening result as KP-only in %s', async workflow => {
    const art = makeArt()
    const fact = art.facts.get('listenResult')!
    harness.chunks = [chunk(art, 'listenResult', 0.01)]
    const knowledge = await assembleTurnKnowledge({
      ...baseInput(art), workflow, playerText: '我做聆听检定，确认木门摩擦声的来处。',
    })
    const result = await vi.mocked(buildSupplement).mock.results.at(-1)!.value
    expect(result.blocks).toEqual([expect.objectContaining({
      id: 'chunk-listenResult', kpOnly: true,
      source: expect.objectContaining({ start: fact.start, end: fact.end, visibility: 'kp_only' }),
    })])
    expect(knowledge.wireInjectionText).toContain('仅限 KP')
    expect(knowledge.wireInjectionText).toContain(TEXTS.listenResult)
  })
})

describe('room authority and source binding', () => {
  it('anchors an opening and subsequent turns without a transition to the first scene', async () => {
    const art = makeArt()
    harness.chunks = [chunk(art, 'wrong', 0.01), chunk(art, 'core', 0.02)]
    for (const stage of ['opening', 'turn'] as const) {
      const result = await assembleTurnKnowledge({ ...baseInput(art), workflow: 'rag', scene: null, stage, playerText: '我看看四周' })
      expect(result.ragContext).toContain(TEXTS.core)
      expect(result.ragContext).not.toContain(TEXTS.wrong)
    }
  })

  it.each(['rag', 'dossier'] as const)('separates unearned clues from room knowledge in %s', async workflow => {
    const art = makeArt()
    art.dossier.scenes[0]!.clueIds = ['storage-clue']
    art.dossier.scenes[0]!.sceneText += '\n' + TEXTS.marker
    harness.chunks = [chunk(art, 'hidden', 0.01), chunk(art, 'otherExtra', 0.02), chunk(art, 'core', 0.03)]
    const quiet = await assembleTurnKnowledge({ ...baseInput(art), workflow, playerText: '我取消侦查，只拿走自己的水杯' })
    expect(quiet.wireInjectionText).not.toContain(TEXTS.hidden)
    expect(quiet.wireInjectionText).not.toContain(TEXTS.marker)
    expect(quiet.wireInjectionText).not.toContain(TEXTS.otherExtra)
    const check = await assembleTurnKnowledge({ ...baseInput(art), workflow, playerText: '我做侦查检定' })
    expect(check.wireInjectionText).toContain(TEXTS.hidden)
    expect(check.wireInjectionText).toContain('仅限 KP')
    const earned = await assembleTurnKnowledge({ ...baseInput(art), workflow, playerText: '我回想获得的线索', openClues: ['storage-clue'] })
    expect(earned.wireInjectionText).toContain(TEXTS.hidden)
  })

  it('rejects mismatching, fractional or missing citations even when offsets are in range', async () => {
    const art = makeArt()
    const base = chunk(art, 'core', 0.01)
    harness.chunks = [
      { ...base, metadata: { start: 0, citation: { start: 4, end: 9 } } },
      { ...base, metadata: { start: 0.5 } },
      { ...base, id: '' },
      { ...base, metadata: { start: 0, sceneId: 'other' } },
      { ...base, content: '无关的错句子' },
      chunk(art, 'texture', 0.05),
    ]
    const result = await assembleTurnKnowledge({ ...baseInput(art), workflow: 'rag', playerText: '我看工作台' })
    expect(result.ragContext).toBe(TEXTS.texture)
  })
})

it('keeps dossier lookup scoped even when tools query other scenes by name or keyword', async () => {
  const { runStoryLookup } = await import('../../rag/dossier/dossierLookupTools.js')
  const art = makeArt()
  const input = {
    roomId: 'test', getOwnerId: () => 1, getStoryOwnerId: () => 1,
    getWorkflow: () => 'dossier' as const, getStoryId: () => art.dossier.scriptId,
    getScene: () => '登记棚', getClues: () => [] as { id: string; description: string }[],
    preparedStory: art.preparedStory,
  }
  const lookup = (name: string, args: Record<string, string>) => runStoryLookup(input, name, args)
  expect((await lookup('scene_dossier', { sceneName: '登记棚' })).content).toContain(TEXTS.core)
  expect((await lookup('scene_dossier', { sceneName: '终章揭秘' })).content).not.toContain(TEXTS.reveal)
  expect((await lookup('lexical_search', { query: '木箱' })).content).not.toContain(TEXTS.wrong)
  expect((await lookup('lexical_search', { query: '铜牌背面' })).content).not.toContain(TEXTS.hidden)
})
