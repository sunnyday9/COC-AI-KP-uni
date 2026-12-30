import { describe, expect, it, vi } from 'vitest'
import {
  CROSS_SCENE_PREFIX,
  type SupplementCandidate,
} from '../supplementAssembly.js'
import { buildSupplement } from '../supplementService.js'
import { computeCoverageGaps, type CoverageGaps } from '../dossier/coverageGaps.js'
import type { StoryDossier } from '../dossier/schema.js'

const REVISION = 'rev-behavior-1'
const TEXTS = {
  core: '门厅的铜灯照着深红地毯，四周的摆设可以仔细查看。',
  texture: '铜灯底座刻着一圈细小的潮汐纹路。',
  known: '看守说东侧的门今晚不会上锁。',
  hiddenClue: '暗格里的登记卡写着三楼旧档案室。',
  unauthorized: '不属于本次行动的未获线索：暗格里的登记卡写着三楼旧档案室。',
  result: '轻响来自帘子靠门的一端。',
  wrong: '地下一层的道具间里摆着一只尚未展开的旧地图箱。',
  reveal: '终章真相：停摆的钟声掩盖了夜间搬运秘密货物的路线。',
} as const

type FactKey = keyof typeof TEXTS

function makeArt() {
  const order: FactKey[] = ['core', 'texture', 'known', 'hiddenClue', 'unauthorized', 'result']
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
  document += '\n'.repeat(800)
  append('reveal')

  const currentText = order.map((key) => TEXTS[key]).join('\n\n')
  const scenes = [
    { id: 'current', name: '门厅', sceneText: currentText, clueIds: ['hidden-clue'], npcIds: [] },
    { id: 'other', name: '地下室', sceneText: TEXTS.wrong, clueIds: ['wrong-clue'], npcIds: [] },
    { id: 'future', name: '终章', sceneText: TEXTS.reveal, clueIds: [], npcIds: [] },
  ]
  const dossier = {
    scriptId: 'story-behavior',
    storyName: '证据装配行为测试',
    generatedAt: 1,
    sourceRevision: REVISION,
    scenes,
    clues: [
      { id: 'hidden-clue', description: TEXTS.hiddenClue, location: 'current' },
      { id: 'wrong-clue', description: TEXTS.wrong, location: 'other' },
    ],
    npcs: [],
    truths: [{ id: 'truth', title: '终章真相', detail: TEXTS.reveal, revealScene: 'future' }],
  } as unknown as StoryDossier
  const gaps = {
    ...computeCoverageGaps(document, scenes as never),
    sourceRevision: REVISION,
  } as CoverageGaps
  return { document, facts, dossier, gaps }
}

type VectorChunk = {
  id: string
  content: string
  metadata: Record<string, unknown>
  distance: number
}

function vectorChunk(
  art: ReturnType<typeof makeArt>,
  id: string,
  key: FactKey,
  distance: number,
  metadata: Record<string, unknown> = {},
): VectorChunk {
  const fact = art.facts.get(key)!
  return {
    id,
    content: fact.text,
    metadata: { start: fact.start, ...metadata },
    distance,
  }
}

function depsFor(
  art: ReturnType<typeof makeArt>,
  ranked: VectorChunk[],
  options: {
    queryVectors?: (params: any) => Promise<{ chunks: VectorChunk[] }>
    rerank?: (query: string, passages: string[]) => Promise<{ index: number; score: number }[] | null>
    getEmbedding?: (text: string) => Promise<number[]>
    gaps?: CoverageGaps | null
    dossier?: StoryDossier | null
    onEvent?: (event: Record<string, unknown>) => void
  } = {},
) {
  const rerankPassages: string[][] = []
  const queryVectors = vi.fn(options.queryVectors ?? (async () => ({ chunks: ranked })))
  const rerank = vi.fn(options.rerank ?? (async (_query: string, passages: string[]) => {
    rerankPassages.push([...passages])
    return passages.map((_, index) => ({ index, score: 1 - index * 0.01 }))
  }))
  return {
    rerankPassages,
    queryVectors,
    deps: {
      queryVectors,
      rerank,
      loadGaps: async () => (options.gaps === undefined ? art.gaps : options.gaps),
      loadDossier: async () => (options.dossier === undefined ? art.dossier : options.dossier),
      ...(options.getEmbedding ? { getEmbedding: options.getEmbedding } : {}),
      ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    },
  }
}

const input = {
  userId: 1,
  scriptId: 'story-behavior',
  playerText: '查看门厅四周',
  sceneName: '门厅',
  mode: 'plain' as const,
  authorization: { planning: true },
}

describe('evidence assembly behavior: RAG plain and dossier supplement', () => {
  it('plain scopes to current scene and drops wrong-scene, future truth, and unauthorized hidden chunks before Top-K', async () => {
    const art = makeArt()
    const ranked = [
      vectorChunk(art, 'unauthorized-hidden', 'unauthorized', 0.01),
      vectorChunk(art, 'wrong-scene', 'wrong', 0.02),
      vectorChunk(art, 'future-truth', 'reveal', 0.03),
      vectorChunk(art, 'core', 'core', 0.04),
      vectorChunk(art, 'texture', 'texture', 0.05),
      vectorChunk(art, 'known', 'known', 0.06),
    ]
    const { deps } = depsFor(art, ranked)
    const res = await buildSupplement(input, deps) as any
    expect(res.blocks.map((b: SupplementCandidate) => b.id)).toEqual(['core', 'texture', 'known'])
    expect(res.section).not.toContain(TEXTS.wrong)
    expect(res.section).not.toContain(TEXTS.reveal)
    expect(res.section).not.toContain(TEXTS.unauthorized)
    expect(res.status).toBe('success')
    expect(res.failureStage).toBeNull()
    expect(res.droppedSpoiler).toBeGreaterThanOrEqual(1)
    expect(res.droppedWrongScene).toBeGreaterThanOrEqual(1)
    expect(res.droppedUnauthorized).toBeGreaterThanOrEqual(1)
    expect(res.blocks.map((b: any) => b.source.visibility)).toEqual(['kp_only', 'kp_only', 'kp_only'])
  })

  it('plain keeps a bare authorized hidden clue but never authorizes a marker-prefixed leak by substring', async () => {
    const art = makeArt()
    const ranked = [
      vectorChunk(art, 'authorized-hidden', 'hiddenClue', 0.01),
      vectorChunk(art, 'core', 'core', 0.02),
    ]
    const { deps } = depsFor(art, ranked)
    const res = await buildSupplement(input, deps) as any
    expect(res.blocks.map((b: any) => b.id)).toEqual(['authorized-hidden', 'core'])

    const markerRanked = [
      vectorChunk(art, 'marker-leak', 'unauthorized', 0.01),
      vectorChunk(art, 'core', 'core', 0.02),
    ]
    const { deps: markerDeps } = depsFor(art, markerRanked)
    const markerRes = await buildSupplement(input, markerDeps) as any
    expect(markerRes.blocks.map((b: any) => b.id)).toEqual(['core'])
    expect(markerRes.droppedUnauthorized).toBe(1)

    // Hidden metadata needs full coverage: a longer chunk containing the known clue
    // must not be laundered into evidence by substring authorization.
    const hiddenLeak = {
      ...vectorChunk(art, 'hidden-metadata-leak', 'hiddenClue', 0.01),
      content: `${TEXTS.hiddenClue}。钥匙藏在钟楼夹层。`,
      metadata: { start: art.facts.get('hiddenClue')!.start, visibility: 'keeper_hidden' },
    }
    const { deps: leakDeps } = depsFor(art, [hiddenLeak, vectorChunk(art, 'core', 'core', 0.02)])
    const leakRes = await buildSupplement(input, leakDeps) as any
    expect(leakRes.blocks.map((b: any) => b.id)).toEqual(['core'])
    expect(leakRes.droppedUnauthorized).toBe(1)
  })

  it('drops a clue whose resolved location is another scene even if current scene.clueIds lists it', async () => {
    const art = makeArt()
    const dossier = {
      ...art.dossier,
      scenes: art.dossier.scenes.map((scene) =>
        scene.id === 'current' ? { ...scene, clueIds: ['hidden-clue', 'wrong-clue'] } : scene,
      ),
    } as unknown as StoryDossier
    const ranked = [vectorChunk(art, 'wrong-scene', 'wrong', 0.01), vectorChunk(art, 'core', 'core', 0.02)]
    const res = await buildSupplement(input, depsFor(art, ranked, { dossier }).deps) as any
    expect(res.blocks.map((b: any) => b.id)).toEqual(['core'])
    expect(res.droppedWrongScene).toBe(1)
  })

  it('removes invalid offsets, invalid citations, wrong-story, stale, and duplicate candidates before rerank and refills Top-K', async () => {
    const art = makeArt()
    const ranked = [
      vectorChunk(art, 'missing-offset', 'core', 0.01, { start: null }),
      vectorChunk(art, 'bad-citation', 'texture', 0.02, {
        citations: [{ start: -1, end: 4 }],
      }),
      vectorChunk(art, 'wrong-story', 'known', 0.03, { storyId: 'other-story' }),
      vectorChunk(art, 'stale', 'core', 0.04, { sourceRevision: 'old-revision' }),
      vectorChunk(art, 'duplicate-high', 'core', 0.05),
      vectorChunk(art, 'duplicate-low', 'core', 0.06),
      vectorChunk(art, 'texture', 'texture', 0.07),
      vectorChunk(art, 'known', 'known', 0.08),
    ]
    const { deps, rerankPassages } = depsFor(art, ranked)
    const res = await buildSupplement(input, deps) as any
    expect(rerankPassages).toHaveLength(1)
    expect(rerankPassages[0]).toHaveLength(3)
    expect(res.blocks.map((b: any) => b.id)).toEqual(['duplicate-high', 'texture', 'known'])
    expect(res.droppedInvalidOffset).toBe(1)
    expect(res.droppedInvalidCitation).toBe(1)
    expect(res.droppedWrongStory).toBe(1)
    expect(res.droppedStale).toBe(1)
    expect(res.droppedDuplicate).toBe(1)
    expect(res.status).toBe('success')
  })

  it('excludes unrelated future scene material even from dossier supplements', async () => {
    const art = makeArt()
    const ranked = [vectorChunk(art, 'wrong-scene', 'wrong', 0.01), vectorChunk(art, 'core', 'core', 0.02)]
    const supplement = await buildSupplement({ ...input, mode: 'supplement' }, depsFor(art, ranked).deps)
    expect(supplement.droppedWrongScene).toBe(1)
    expect(supplement.section).not.toContain(TEXTS.wrong)
  })

  it('allows explicitly authorized known cross-scene clues and world facts only through the gated route', async () => {
    const art = makeArt()
    const ranked = [
      vectorChunk(art, 'wrong-scene', 'wrong', 0.01),
      vectorChunk(art, 'core', 'core', 0.02),
    ]
    const denied = await buildSupplement(input, depsFor(art, ranked).deps) as any
    expect(denied.blocks.map((b: any) => b.id)).toEqual(['core'])

    const viaClue = await buildSupplement(
      { ...input, authorization: { knownClueIds: ['wrong-clue'] } },
      depsFor(art, ranked).deps,
    ) as any
    const clueBlock = viaClue.blocks.find((b: any) => b.id === 'wrong-scene')
    expect(clueBlock).toBeTruthy()
    expect(clueBlock.crossScene).toBe(true)
    expect(viaClue.section).toContain('已知的跨场景事实')

    const viaWorld = await buildSupplement(
      { ...input, authorization: { worldFacts: [TEXTS.wrong] } },
      depsFor(art, ranked).deps,
    ) as any
    expect(viaWorld.blocks.some((b: any) => b.id === 'wrong-scene')).toBe(true)
  })

  it('reports explicit success, empty, degraded embedding/rerank, error retrieval, and metadata failure stages', async () => {
    const art = makeArt()
    const current = [vectorChunk(art, 'core', 'core', 0.01)]

    const success = await buildSupplement(input, depsFor(art, current).deps) as any
    expect(success.status).toBe('success')
    expect(success.failureStage).toBeNull()
    expect(success.degraded).toBe(false)

    const empty = await buildSupplement(input, depsFor(art, []).deps) as any
    expect(empty.status).toBe('empty')
    expect(empty.failureStage).toBeNull()
    expect(empty.degraded).toBe(false)

    const retrievalError = await buildSupplement(input, depsFor(art, current, {
      queryVectors: async () => { throw new Error('retrieval_boom') },
    }).deps) as any
    expect(retrievalError.status).toBe('error')
    expect(retrievalError.failureStage).toBe('retrieval')
    expect(retrievalError.degraded).toBe(false)
    expect(retrievalError.error).toContain('retrieval_boom')

    const rerankError = await buildSupplement(input, depsFor(art, current, {
      rerank: async () => { throw new Error('rerank_boom') },
    }).deps) as any
    expect(rerankError.status).toBe('degraded')
    expect(rerankError.failureStage).toBe('rerank')
    expect(rerankError.degraded).toBe(true)
    expect(rerankError.error).toContain('rerank_boom')
    expect(rerankError.blocks).toHaveLength(1)

    const embeddingError = await buildSupplement(input, depsFor(art, current, {
      getEmbedding: async () => { throw new Error('embedding_boom') },
      queryVectors: async (params: any) => {
        try {
          await params.getEmbedding?.(params.query)
        } catch {
          return { chunks: [] }
        }
        return { chunks: current }
      },
    }).deps) as any
    expect(embeddingError.status).toBe('degraded')
    expect(embeddingError.failureStage).toBe('embedding')
    expect(embeddingError.degraded).toBe(true)

    const metadataFailure = await buildSupplement(input, depsFor(art, current, {
      gaps: null,
    }).deps) as any
    expect(metadataFailure.status).toBe('degraded')
    expect(metadataFailure.failureStage).toBe('metadata')
    expect(metadataFailure.degraded).toBe(true)
    expect(metadataFailure.error).toBe('spoiler-metadata-unavailable')

    const unresolvedScene = depsFor(art, current)
    const sceneFailure = await buildSupplement(
      { ...input, sceneName: '档案里没有的场景' },
      unresolvedScene.deps,
    ) as any
    expect(sceneFailure.status).toBe('error')
    expect(sceneFailure.failureStage).toBe('validation')
    expect(sceneFailure.error).toBe('scene-scope-unresolved')
    expect(sceneFailure.blocks).toEqual([])
    expect(unresolvedScene.queryVectors).not.toHaveBeenCalled()

    const embeddingFatal = await buildSupplement(input, depsFor(art, current, {
      getEmbedding: async () => { throw new Error('embedding_fatal') },
      queryVectors: async (params: any) => {
        await params.getEmbedding?.(params.query)
        return { chunks: current }
      },
    }).deps) as any
    expect(embeddingFatal.status).toBe('error')
    expect(embeddingFatal.failureStage).toBe('embedding')
    expect(embeddingFatal.degraded).toBe(false)
  })

  it('emits telemetry with statuses and counters but without raw query, scene, content, or error text', async () => {
    const art = makeArt()
    const events: Record<string, unknown>[] = []
    const success = await buildSupplement(
      { ...input, rawQuery: 'SECRET_QUERY_TOKEN_737', playerText: 'SECRET_PLAYER_TOKEN_818' },
      depsFor(art, [vectorChunk(art, 'core', 'core', 0.01)], {
        onEvent: (event) => events.push(event),
      }).deps,
    )
    expect(success.blocks).toHaveLength(1)
    expect(events.length).toBeGreaterThan(0)
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain('SECRET_QUERY_TOKEN_737')
    expect(serialized).not.toContain('SECRET_PLAYER_TOKEN_818')
    expect(serialized).not.toContain(TEXTS.core)
    expect(serialized).not.toContain('门厅')
    expect(events[0]).not.toHaveProperty('query')
    expect(events[0]).not.toHaveProperty('scene')
    expect(events[0]).not.toHaveProperty('error')
    expect(events[0]).toMatchObject({
      mode: 'plain',
      status: 'success',
      failureStage: null,
      recall: 1,
      eligible: 1,
      kept: 1,
    })

    const errorEvents: Record<string, unknown>[] = []
    await buildSupplement(input, depsFor(art, [], {
      queryVectors: async () => { throw new Error('SECRET_ERROR_TOKEN_929') },
      onEvent: (event) => errorEvents.push(event),
    }).deps)
    expect(JSON.stringify(errorEvents)).not.toContain('SECRET_ERROR_TOKEN_929')
    expect(errorEvents[0]).toMatchObject({
      status: 'error',
      failureStage: 'retrieval',
    })

    const dossierEvents: Record<string, unknown>[] = []
    const extra = {
      id: 'texture-extra',
      content: '窗外有潮湿的泥土气味。',
      metadata: { start: art.facts.get('core')!.start },
      distance: 0.01,
    }
    await buildSupplement(
      { ...input, mode: undefined },
      depsFor(art, [extra], {
        onEvent: (event) => dossierEvents.push(event),
      }).deps,
    )
    expect(dossierEvents[0]).toMatchObject({ mode: 'supplement', status: 'success' })
  })
})

describe('local vector store and source offsets', () => {
  it('uses real lexical ranking when dense embedding fails, and reports a missing index separately', async () => {
    const { indexChunks } = await import('../vectorStore.js')
    const art = makeArt()
    const chunks = (['wrong', 'reveal', 'core', 'texture', 'known'] as const).map(key =>
      vectorChunk(art, key, key, 0))
    let index: import('../vectorStore.js').StoredIndex | undefined
    await indexChunks(1, input.scriptId, chunks, { name: '证据装配' }, {
      persistIndex: stored => { index = stored },
    })
    const preparedStory = {
      index: index!, dossier: art.dossier, sourceText: art.document,
      gaps: { ...art.gaps, scriptId: input.scriptId, storyName: art.dossier.storyName, generatedAt: 1 },
    }
    const res = await buildSupplement(input, {
      preparedStory,
      getEmbedding: async () => { throw Error('fixture') },
      rerank: async (_, passages) => passages.map((_, index) => ({ index, score: 1 - index / 10 })),
    })
    expect(res).toMatchObject({ status: 'degraded', failureStage: 'embedding' })
    expect(res.blocks.map(b => b.id).sort()).toEqual(['core', 'known', 'texture'])
    for (const block of res.blocks) {
      expect(art.document.slice(block.source!.start, block.source!.end)).toBe(block.text)
      expect(block.source!.scriptId).toBe(input.scriptId)
      expect(block.source!.revision).toBe(REVISION)
    }
    const missing = await buildSupplement(input, {
      preparedStory: { ...preparedStory, index: { ...index!, scriptId: 'different-story' } },
    })
    expect(missing.status).toBe('error')
    expect(missing.blocks).toEqual([])
  })
  it('emits revealRegions and error telemetry when local source loading is unavailable', async () => {
    const art = makeArt()
    const events: Record<string, unknown>[] = []
    const res = await buildSupplement(input, {
      loadGaps: async () => art.gaps,
      loadDossier: async () => art.dossier,
      onEvent: (event) => events.push(event),
    })
    expect(res).toMatchObject({ status: 'error', failureStage: 'validation', error: 'source-unavailable' })
    expect(res.revealRegions).toBeGreaterThan(0)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      status: 'error',
      failureStage: 'validation',
      errorCategory: 'validation',
      hasError: true,
      revealRegions: res.revealRegions,
    })
  })

  it('refetches beyond initial recallTopK when pre-rerank drops exhaust the initial window', async () => {
    const art = makeArt()
    const allChunks = [
      vectorChunk(art, 'wrong-scene', 'wrong', 0.01),
      vectorChunk(art, 'future-truth', 'reveal', 0.02),
      vectorChunk(art, 'valid-current', 'core', 0.03),
    ]
    const seenTopK: number[] = []
    const res = await buildSupplement(
      { ...input, recallTopK: 2, rerankTopN: 1 },
      {
        loadGaps: async () => art.gaps,
        loadDossier: async () => art.dossier,
        getEmbedding: async () => [1, 0, 0],
        queryVectors: async ({ topK }) => {
          seenTopK.push(topK)
          return { chunks: allChunks.slice(0, topK) }
        },
        rerank: async (_, passages) => passages.map((_, index) => ({ index, score: 1 - index / 10 })),
      },
    )
    expect(seenTopK.length).toBeGreaterThan(1)
    expect(seenTopK[0]).toBe(2)
    expect(seenTopK[1]).toBeGreaterThan(2)
    expect(res.status).toBe('success')
    expect(res.blocks.map(b => b.id)).toEqual(['valid-current'])
  })

  it('admits explicitly public current-scene clues without planning while keeping conditional clues blocked', async () => {
    const art = makeArt()
    const publicArt = {
      ...art,
      dossier: {
        ...art.dossier,
        clues: [
          { id: 'public-notice', description: TEXTS.core, location: 'current', public: true },
          { id: 'secret-clue', description: TEXTS.hiddenClue, location: 'current' },
        ],
      },
    }
    const ranked = [
      vectorChunk(art, 'public-core', 'core', 0.01),
      vectorChunk(art, 'hidden-secret', 'hiddenClue', 0.02),
    ]
    const res = await buildSupplement(
      { ...input, authorization: { planning: false } },
      depsFor(publicArt, ranked).deps,
    )
    expect(res.blocks.map(b => b.id)).toEqual(['public-core'])
    expect(res.blocks[0]?.kpOnly).toBe(false)
    expect(res.droppedUnauthorized).toBe(1)
  })

  it('surfaces refetch errors and preserves recall/drop stats when refetch fails or returns empty', async () => {
    const art = makeArt()
    const initialChunks = [
      vectorChunk(art, 'wrong-scene', 'wrong', 0.01),
      vectorChunk(art, 'future-truth', 'reveal', 0.02),
    ]
    const errEvents: Record<string, unknown>[] = []
    let call = 0
    const errRes = await buildSupplement(
      { ...input, recallTopK: 2, rerankTopN: 1 },
      {
        loadGaps: async () => art.gaps,
        loadDossier: async () => art.dossier,
        getEmbedding: async () => [1, 0, 0],
        queryVectors: async () => {
          call++
          if (call === 1) return { chunks: initialChunks }
          throw new Error('refetch boom')
        },
        onEvent: (event) => errEvents.push(event),
      },
    )
    expect(errRes).toMatchObject({
      status: 'error',
      failureStage: 'retrieval',
      droppedWrongScene: 1,
      droppedSpoiler: 1,
    })
    expect(errRes.error).toContain('refetch boom')
    expect(errEvents[0]).toMatchObject({
      status: 'error',
      failureStage: 'retrieval',
      hasError: true,
      recall: 2,
      droppedWrongScene: 1,
      droppedSpoiler: 1,
    })

    const emptyEvents: Record<string, unknown>[] = []
    let emptyCall = 0
    const emptyRes = await buildSupplement(
      { ...input, recallTopK: 2, rerankTopN: 1 },
      {
        loadGaps: async () => art.gaps,
        loadDossier: async () => art.dossier,
        getEmbedding: async () => [1, 0, 0],
        queryVectors: async () => {
          emptyCall++
          return { chunks: emptyCall === 1 ? initialChunks : [] }
        },
        onEvent: (event) => emptyEvents.push(event),
      },
    )
    expect(emptyRes).toMatchObject({
      status: 'empty',
      failureStage: 'validation',
      droppedWrongScene: 1,
      droppedSpoiler: 1,
    })
    expect(emptyEvents[0]).toMatchObject({
      recall: 2,
      droppedWrongScene: 1,
      droppedSpoiler: 1,
    })
  })

  it('requests and strictly parses boolean public clues in dossier generation', async () => {
    const { buildDossierPrompt } = await import('../dossier/prompts.js')
    const { parseDossierJson } = await import('../dossier/schema.js')
    const prompt = buildDossierPrompt({
      batchIndex: 0,
      storyText: '公开告示写明周三闭馆。',
      seenSceneNames: [],
      seenNpcNames: [],
      seenClueDescriptions: [],
    })
    expect(prompt).toContain('"public"')
    const parsed = parseDossierJson(JSON.stringify({
      scenes: [{ id: 's1', name: '门厅', sceneText: '公开告示写明周三闭馆。' }],
      clues: [
        { id: 'c1', description: '公开告示写明周三闭馆', location: 's1', public: true },
        { id: 'c2', description: '暗格纸条', location: 's1', public: 'true' },
      ],
      npcs: [],
    }))
    expect(parsed?.clues[0]?.public).toBe(true)
    expect(parsed?.clues[1]?.public).toBeUndefined()
  })

})
