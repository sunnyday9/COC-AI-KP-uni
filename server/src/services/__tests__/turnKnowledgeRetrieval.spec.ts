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

vi.mock('../aiService.js', () => ({ chatForAgent: vi.fn() }))
vi.mock('../roomMemory.js', () => ({
  extractMemoryPoints: vi.fn(async () => []),
  summarizeLongTerm: vi.fn(async () => ''),
}))

vi.mock('../../rag/supplementService.js', async (importOriginal) => {
  const service = await importOriginal<typeof import('../../rag/supplementService.js')>()
  return { ...service, buildSupplement: vi.fn(service.buildSupplement) }
})

import { buildSupplement, type SupplementResult } from '../../rag/supplementService.js'
import { getDb } from '../../db/index.js'
import { chatForAgent } from '../aiService.js'
import { createKeeperExecution, keeperLane, type KeeperAiSettings } from '../kpAdmission.js'
import { buildRoomTurnMessages } from '../kpPromptService.js'
import { createRoom, getOrCreateRoom, _clearRoomRegistryForTests } from '../roomService.js'
import type { COCCharacterSheet } from '../../../../shared/types/character.js'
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

function latestSupplement(): Promise<SupplementResult> {
  return vi.mocked(buildSupplement).mock.results.at(-1)!.value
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
  _clearRoomRegistryForTests()
  vi.restoreAllMocks()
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
    const result = await latestSupplement()
    expect(result.blocks).toEqual([expect.objectContaining({
      id: 'chunk-listenResult', kpOnly: true,
      source: expect.objectContaining({ start: fact.start, end: fact.end, visibility: 'kp_only' }),
    })])
    expect(knowledge.wireInjectionText).toContain('仅限 KP')
    expect(knowledge.wireInjectionText).toContain(TEXTS.listenResult)
  })
})

describe('legacy metadata and authoritative disclosure', () => {
  it.each(['rag', 'dossier'] as const)('requires source-bound public metadata in %s', async workflow => {
    const art = makeArt()
    const core = chunk(art, 'core', 0.03)
    harness.chunks = [
      { ...chunk(art, 'texture', 0.01), metadata: { start: art.facts.get('texture')!.start, visibility: 'unknown' } },
      { ...chunk(art, 'listenResult', 0.02), metadata: { start: art.facts.get('listenResult')!.start, visibility: 'visible' } },
      { ...core, metadata: { ...core.metadata, visibility: 'visible', storyId: art.dossier.scriptId, sourceRevision: REVISION } },
    ]
    const knowledge = await assembleTurnKnowledge({ ...baseInput(art), workflow, playerText: '我环顾四周' })
    const retrieved = await latestSupplement()
    expect(retrieved.blocks.map(block => [block.id, block.source?.visibility, block.kpOnly])).toEqual([
      ['chunk-texture', 'kp_only', true],
      ['chunk-listenResult', 'kp_only', true],
      ['chunk-core', 'visible', false],
    ])
    expect(knowledge.wireInjectionText).toContain(TEXTS.core)
  })

  it.each([
    ['rag', true], ['dossier', true], ['rag', false], ['dossier', false],
  ] as const)('enforces clue publication in %s with scripted binding %s', async (workflow, bound) => {
    const art = makeArt()
    const clue = {
      id: 'listen-result', description: TEXTS.listenResult, location: 'current',
      obtainCondition: 'requires_check: Listen', public: true,
    }
    art.dossier.scenes[0]!.sceneText += '\n' + TEXTS.listenResult
    const fact: (typeof harness.chunks)[number] = chunk(art, 'listenResult', 0.01)
    if (bound) {
      art.dossier.scenes[0]!.clueIds = [clue.id]
      art.dossier.clues.push(clue)
      fact.metadata = { ...fact.metadata, visibility: 'visible', storyId: art.dossier.scriptId, sourceRevision: REVISION }
    }
    harness.chunks = [fact]

    const userId = 7601 + (workflow === 'dossier' ? 1 : 0) + (bound ? 0 : 2)
    const actor = 'listening-investigator'
    const username = '阿岚'
    getDb().prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'fixture', 1)")
      .run(userId, username + userId)
    const { roomId } = await createRoom(userId, art.dossier.scriptId, { workflow })
    let room = await getOrCreateRoom(roomId, userId, username)
    room.setScene('登记棚')
    room.bindCharacter(userId, actor, {
      playerName: username, occupationId: 'fixture', occupationName: '访客',
      attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 },
      skills: { Listen: 60, 'Spot Hidden': 60 }, occupationSkillKeys: [], personalInterestKeys: [],
      derived: { hp: 10, hpMax: 10, mp: 10, mpMax: 10, san: 50, sanMax: 99 },
    } satisfies COCCharacterSheet)
    const mockProvider = vi.mocked(chatForAgent)
    const checkText = '我做聆听检定，确认木门摩擦声的来处。'
    const readText = '我回想已经知道的事。'
    const unresolvedResponse = '你暂时无法确认声音的来源。'
    const assemble = async (playerText: string) => {
      const snapshot = room.snapshot()
      const knowledge = await assembleTurnKnowledge({
        ...baseInput(art), roomId, workflow, playerText,
        openClues: snapshot.clues.map(known => known.id),
        knownClues: snapshot.clues.map(known => known.description),
      })
      const retrieved = await latestSupplement()
      return { knowledge, block: retrieved.blocks.find(block => block.id === fact.id), snapshot }
    }

    const before = await assemble(readText)
    if (bound) {
      expect(before.knowledge.wireInjectionText).not.toContain(TEXTS.listenResult)
      expect(before.block).toBeUndefined()
    } else {
      expect(before.knowledge.clueEvidence?.withheld).toContain(TEXTS.listenResult)
    }
    const runCheck = async (skillName: string, random: number, success: boolean, awarded: boolean) => {
      const { knowledge, block, snapshot } = await assemble(checkText)
      if (bound || workflow === 'rag') {
        expect(block?.source?.visibility).toBe('kp_only')
        expect(block?.kpOnly).toBe(true)
      } else {
        expect(knowledge.clueEvidence?.withheld).toContain(TEXTS.listenResult)
      }
      const dossierReferences = knowledge.sceneBlock.split('\n').filter(line => line.includes(TEXTS.listenResult))
      if (workflow === 'dossier') {
        expect(dossierReferences).toHaveLength(1)
        expect(dossierReferences[0]).toContain(bound ? '仅限 KP 裁定' : '仅限 KP 参考')
      } else {
        expect(dossierReferences).toEqual([])
      }
      const messages = buildRoomTurnMessages({
        storyName: art.dossier.storyName, scene: snapshot.scene, clues: snapshot.clues,
        messages: snapshot.messages, kpMemory: snapshot.kpMemory ?? [],
        longTermSummary: snapshot.longTermSummary ?? '', characters: Object.values(snapshot.characters),
      }, knowledge.ragContext, checkText, { workflow, ...knowledge })
      mockProvider.mockReset()
      mockProvider.mockResolvedValueOnce({ content: '', toolCalls: [
        { id: 'check', name: 'skill_check', arguments: JSON.stringify({ skillName, skillValue: 60, characterId: actor }) },
        { id: 'grant', name: 'grant_clue', arguments: JSON.stringify({ clueId: clue.id, description: clue.description }) },
      ] })
      mockProvider.mockImplementationOnce(async (_owner, input) => {
        expect(room.snapshot().clues).toEqual([])
        const toolMessages = input.messages.filter(message => message.role === 'tool')
        const checkResult = toolMessages.find(message => message.tool_call_id === 'check')
        const grant = toolMessages.find(message => message.tool_call_id === 'grant')?.content ?? ''
        expect(checkResult?.content).toContain('"success":' + success)
        if (awarded) {
          expect(grant).toContain(TEXTS.listenResult)
          expect(grant).not.toContain('error:')
        } else {
          expect(grant).toContain(bound ? 'required skill check has not succeeded' : 'evidence has no verified disclosure authorization')
          expect(grant).not.toContain(TEXTS.listenResult)
        }
        return { content: '规划结束。' }
      })
      mockProvider.mockImplementationOnce(async (_owner, input) => {
        expect(input.tools).toBeUndefined()
        expect(input.stream).toBe(false)
        return { content: awarded ? TEXTS.listenResult : unresolvedResponse }
      })
      const dice = vi.spyOn(Math, 'random').mockReturnValue(random)
      const ai = { protocol: 'openai_chat', maxTokens: 256, temperature: 0 } as KeeperAiSettings
      const execution = createKeeperExecution(ai, keeperLane(userId, ai), new AbortController().signal)
      try {
        await room.runKpTurnForRoom(userId, messages, {
          workflow, scriptId: art.dossier.scriptId, storyOwnerId: userId, sceneId: '登记棚',
          openClues: snapshot.clues.map(known => known.id),
        }, actor, () => {}, new Set([actor]), knowledge.wireInjectionText, undefined, undefined,
        art.preparedStory, execution, knowledge.clueEvidence)
      } finally {
        execution.close()
        dice.mockRestore()
      }
      expect(mockProvider).toHaveBeenCalledTimes(3)
      const input = mockProvider.mock.calls[0]![1]
      const system = input.messages.find(message => message.role === 'system')?.content
      expect(system).toContain(bound ? '仅限 KP 裁定，达成条件并授予后才可披露' : '可见性未经确认')
      expect(system).toContain(TEXTS.listenResult)
      const playerOutput = room.snapshot().messages.filter(message => message.role === 'kp').at(-1)?.content
      expect(playerOutput).toBe(awarded ? TEXTS.listenResult : unresolvedResponse)
      expect(room.snapshot().clues).toEqual(awarded ? [{ id: clue.id, description: clue.description }] : [])
    }

    await runCheck('聆听', 0.89, false, false)
    expect((await assemble(readText)).block?.source?.visibility).not.toBe('known')
    await runCheck('侦查', 0.19, true, false)
    expect((await assemble(readText)).block?.source?.visibility).not.toBe('known')
    await runCheck('聆听', 0.19, true, bound)

    _clearRoomRegistryForTests()
    room = await getOrCreateRoom(roomId, userId, username)
    const restored = await assemble(readText)
    if (bound) {
      expect(restored.snapshot.clues).toEqual([{ id: clue.id, description: clue.description }])
      expect(restored.block?.source?.visibility).toBe('known')
      expect(restored.block?.kpOnly).toBe(false)
    } else {
      expect(restored.snapshot.clues).toEqual([])
      expect(restored.block?.source?.visibility).not.toBe('known')
      expect(restored.knowledge.clueEvidence?.withheld).toContain(TEXTS.listenResult)
    }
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
    const retrieved = await latestSupplement()
    expect(retrieved.blocks.map(block => block.text)).toEqual([TEXTS.texture])
    expect(result.ragContext).toContain(TEXTS.texture)
  })

  it.each(['rag', 'dossier'] as const)('extracts only authorized known cross-scene clue spans from mixed chunks in %s', async workflow => {
    const art = makeArt()
    const mixedStart = art.facts.get('wrong')!.start
    const prefix = '跨场景前缀不应泄露。'
    const suffix = '跨场景隐藏后缀不应泄露。'
    const mixedText = prefix + TEXTS.wrong + suffix + TEXTS.otherExtra
    const document = art.document.slice(0, mixedStart) + mixedText + art.document.slice(mixedStart + TEXTS.wrong.length)
    const gaps = { ...computeCoverageGaps(document, art.dossier.scenes as never), sourceRevision: REVISION }
    const preparedStory = { sourceText: document, index: {}, dossier: art.dossier, gaps } as never
    harness.chunks = [
      {
        id: 'chunk-mixed-other',
        content: mixedText,
        metadata: { start: mixedStart, end: mixedStart + mixedText.length, storyId: 'story-int', sourceRevision: REVISION, visibility: 'visible' },
        distance: 0.01,
      },
      {
        id: 'chunk-mixed-wrong-story',
        content: mixedText,
        metadata: { start: mixedStart, storyId: 'other-story', sourceRevision: REVISION, visibility: 'visible' },
        distance: 0.02,
      },
    ]
    const result = await assembleTurnKnowledge({
      ...baseInput(art),
      preparedStory,
      workflow,
      playerText: '我回想后山木箱的线索',
      knownClues: [TEXTS.wrong],
    })
    const retrieved = await latestSupplement()
    expect(retrieved.blocks).toHaveLength(1)
    expect(retrieved.blocks[0]).toMatchObject({
      text: TEXTS.wrong,
      crossScene: true,
      kpOnly: false,
      source: {
        start: mixedStart + prefix.length,
        end: mixedStart + prefix.length + TEXTS.wrong.length,
        visibility: 'known',
      },
    })
    expect(result.wireInjectionText).toContain('已知的跨场景事实')
    expect(result.wireInjectionText).toContain(TEXTS.wrong)
    expect(result.wireInjectionText).not.toContain(prefix)
    expect(result.wireInjectionText).not.toContain(suffix)
    expect(result.wireInjectionText).not.toContain(TEXTS.otherExtra)
  })

  it('withholds dossier-retained conditional clue text even when grant_clue alters punctuation', async () => {
    const art = makeArt()
    const clue = {
      id: 'listen-result',
      description: TEXTS.listenResult,
      location: 'current',
      obtainCondition: 'requires_check: Listen',
      public: true,
    }
    art.dossier.scenes[0]!.clueIds = [clue.id]
    art.dossier.clues.push(clue)
    harness.chunks = []

    const knowledge = await assembleTurnKnowledge({
      ...baseInput(art),
      workflow: 'dossier',
      playerText: '我做聆听检定，确认木门摩擦声的来处。',
    })
    expect(knowledge.sceneBlock).toContain(TEXTS.listenResult)
    expect(knowledge.clueEvidence?.withheld).toContain(TEXTS.listenResult)

    const userId = 7610
    const actor = 'punct-investigator'
    const username = '小周'
    getDb().prepare("INSERT INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'fixture', 1)")
      .run(userId, username + userId)
    const { roomId } = await createRoom(userId, art.dossier.scriptId, { workflow: 'dossier' })
    const room = await getOrCreateRoom(roomId, userId, username)
    room.setScene('登记棚')
    room.bindCharacter(userId, actor, {
      playerName: username, occupationId: 'fixture', occupationName: '访客',
      attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 },
      skills: { Listen: 60 }, occupationSkillKeys: [], personalInterestKeys: [],
      derived: { hp: 10, hpMax: 10, mp: 10, mpMax: 10, san: 50, sanMax: 99 },
    } satisfies COCCharacterSheet)
    const mockProvider = vi.mocked(chatForAgent)
    mockProvider.mockReset()
    mockProvider.mockResolvedValueOnce({ content: '', toolCalls: [
      { id: 'check', name: 'skill_check', arguments: JSON.stringify({ skillName: '聆听', skillValue: 60, characterId: actor }) },
      { id: 'grant', name: 'grant_clue', arguments: JSON.stringify({ description: TEXTS.listenResult.replace('。', '.') }) },
    ] })
    mockProvider.mockImplementationOnce(async (_owner, input) => {
      const grant = input.messages.find(message => message.role === 'tool' && message.tool_call_id === 'grant')?.content ?? ''
      expect(grant).toContain('required skill check has not succeeded')
      return { content: '你还没有确认声音的来源。' }
    })
    const snapshot = room.snapshot()
    const messages = buildRoomTurnMessages({
      storyName: art.dossier.storyName, scene: snapshot.scene, clues: snapshot.clues,
      messages: snapshot.messages, kpMemory: snapshot.kpMemory ?? [],
      longTermSummary: snapshot.longTermSummary ?? '', characters: Object.values(snapshot.characters),
    }, knowledge.ragContext, '我做聆听检定。', { workflow: 'dossier', ...knowledge })
    const dice = vi.spyOn(Math, 'random').mockReturnValue(0.89)
    const ai = { protocol: 'openai_chat', maxTokens: 256, temperature: 0 } as KeeperAiSettings
    const execution = createKeeperExecution(ai, keeperLane(userId, ai), new AbortController().signal)
    try {
      await room.runKpTurnForRoom(userId, messages, {
        workflow: 'dossier', scriptId: art.dossier.scriptId, storyOwnerId: userId, sceneId: '登记棚',
        openClues: [],
      }, actor, () => {}, new Set([actor]), knowledge.wireInjectionText, undefined, undefined,
      art.preparedStory, execution, knowledge.clueEvidence)
    } finally {
      execution.close()
      dice.mockRestore()
    }
    expect(room.snapshot().clues).toEqual([])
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
