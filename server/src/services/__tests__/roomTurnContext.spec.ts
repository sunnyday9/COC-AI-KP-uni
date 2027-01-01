/**
 * 房间回合上下文收口直测（ADR-0002 / T2）：提示词组装、RAG/记忆注入、opening 回合。
 * 桩 kpTurnService.runKpTurn（捕获 chatMessages，模拟 onEnd）；桩 roomMemory（记忆/摘要确定性）。
 * node:sqlite 临时库（test/setup.ts）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

/** 桩 runKpTurn：记录收到的 messages/storyContext，回显内容。 */
vi.mock('../kpTurnService.js', () => ({
  runKpTurn: vi.fn(async (
    _userId: number,
    body: { messages: { role: string; content: string }[] },
    turn: { activeCharacterId: string | null; handlers: { onChunk: (c: string) => void; onEnd: (r: unknown) => void } },
  ) => {
    turn.handlers.onChunk('（测试）')
    turn.handlers.onEnd({
      content: `KP 回应: ${turn.activeCharacterId ?? 'none'}`,
      displayMessages: [],
      toolCalls: [],
      worldDeltas: { cluesAdded: [] },
      characterSheet: null,
    })
  }),
}))

/** 桩 roomMemory：记忆抽取与长期摘要确定性。 */
vi.mock('../roomMemory.js', () => ({
  extractMemoryPoints: vi.fn(async () => ['描述了雾中校门口场景', '介绍了李建国']),
  summarizeLongTerm: vi.fn(async (_userId: number, payload: { currentSummary: string }) => `${payload.currentSummary}+摘要v2`),
}))

/** 桩 ragService：剧本名 + 嵌入器确定性（避免真拉 vectorStore/transformers）。 */
vi.mock('../ragService.js', () => ({
  buildGetEmbeddingForUser: vi.fn(async () => null),
  listStories: vi.fn(() => [
    { storyId: 'story_x', name: '雾中镇', chunkCount: 1, indexedAt: 0 },
    { storyId: 'story_o', name: '雾中镇', chunkCount: 1, indexedAt: 0 },
    { storyId: 'story_r', name: '雾中镇', chunkCount: 1, indexedAt: 0 },
    { storyId: 'story_f', name: '雾中镇', chunkCount: 1, indexedAt: 0 },
  ]),
}))

const getAiSetupIssueMock = vi.hoisted(() => vi.fn((): string | null | Promise<string> => null))
vi.mock('../settingsService.js', () => ({
  getAiSetupIssue: getAiSetupIssueMock,
  getAiConfig: vi.fn(() => ({})),
  getSettings: vi.fn(() => ({ rag: { supplement: true } })),
}))

vi.mock('../startGate.js', () => ({
  checkStartGate: vi.fn(async () => ({ ok: true })),
  sanitizeWorkflow: (workflow: unknown) => workflow === 'dossier' ? 'dossier' : 'rag',
}))

/** 桩检索补充层（M1-T6）：两房知识块都出自标准管线（ADR-0007 决策 2/3）。
 *  此前桩的是 `ragService.context`（graphRag 路径），T6 起已退役。 */
vi.mock('../../rag/supplementService.js', () => ({
  buildSupplement: vi.fn(async () => ({
    section: '## 原文片段（检索补充·仅作描写素材）\nRAG 检索上下文（桩）',
    blocks: [{ id: 'c1', text: 'RAG 检索上下文（桩）', score: 0.9, attribution: 'none', scenes: [], crossScene: false }],
    chars: 40,
    droppedSpoiler: 0,
    droppedOverlap: 0,
    query: '桩',
    degraded: false,
    revealRegions: 0,
    durationMs: 1,
  })),
  defaultRewrite: () => undefined,
}))

import { runKpTurn } from '../kpTurnService.js'
import { buildSupplement } from '../../rag/supplementService.js'
import type { WebSocket } from 'ws'
import { handleRoomJoin, handleRoomLeave } from '../../ws/rooms.js'
import { RoomService, createRoom, startRoom, createSoloRoom, joinRoom, joinRoomByInviteCode, getOrCreateRoom, transferOwnership, _clearRoomRegistryForTests } from '../roomService.js'
import { buildRoomTurnMessages, buildRoomOpeningMessages, BASE_INSTRUCTIONS } from '../kpPromptService.js'
import { getDb } from '../../db/index.js'
import { updateRoomStart } from '../roomStorage.js'
import type { COCCharacterSheet } from '../../../../shared/types/character.js'
import type { Message } from '../../../../shared/types/game.js'

const runKpTurnMock = vi.mocked(runKpTurn)

let userIdSeq = 9620
function seedUser(username: string): number {
  const id = ++userIdSeq
  getDb().prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', ?)`).run(id, username, Date.now())
  return id
}

const sheet = {
  playerName: '艾丽丝',
  occupationName: '侦探',
  attributes: { str: 50, con: 60, siz: 55, dex: 70, app: 50, int: 75, pow: 60, edu: 80, luck: 55 },
  skills: { '侦察': 65 },
  derived: { hp: 10, hpMax: 12, mp: 8, mpMax: 12, san: 55, sanMax: 60, damageBonus: '0', moveRate: 8 },
} as unknown as COCCharacterSheet

beforeEach(() => {
  _clearRoomRegistryForTests()
  runKpTurnMock.mockClear()
  getAiSetupIssueMock.mockClear()
  getAiSetupIssueMock.mockReturnValue(null)
  // These context tests use a mocked KP provider; avoid coupling them to each
  // seeded user's real provider settings unless a test explicitly covers setup.
  vi.stubEnv('MOCK_AI', '1')
})

afterEach(() => {
  _clearRoomRegistryForTests()
  vi.unstubAllEnvs()
})

describe('kpPromptService 房间组装器（纯函数）', () => {
  it('turn：system 含基础指令/记忆/长期摘要/RAG/角色卡；本批行动以合并 user 收尾', () => {
    const history: Message[] = [{ id: 'k1', timestamp: Date.now(), role: 'kp', content: '上一次的叙述' } as Message]
    const input = {
      storyName: '雾中镇',
      scene: '校门口',
      clues: [{ id: 'c1', description: '泥泞脚印' }],
      messages: history,
      kpMemory: ['描述了雾中校门口场景'],
      longTermSummary: '调查员抵达雾中镇',
      characters: [sheet],
    }
    const msgs = buildRoomTurnMessages(input, 'RAG 检索片段……', '【艾丽丝】我检查校门')
    expect(msgs[0]!.role).toBe('system')
    expect(msgs[0]!.content).toContain(BASE_INSTRUCTIONS.slice(0, 20))
    expect(msgs[0]!.content).toContain('## 记忆：你（守密人）在本局已说过的内容')
    expect(msgs[0]!.content).toContain('## 长期记忆（本局至今）')
    expect(msgs[0]!.content).toContain('## 故事情报')
    expect(msgs[0]!.content).toContain('## 故事: 雾中镇')
    expect(msgs[0]!.content).toContain('## 调查员: 艾丽丝 (侦探)')
    expect(msgs.at(-1)).toEqual({ role: 'user', content: '【艾丽丝】我检查校门' })
    expect(msgs.some((m) => m.content === '上一次的叙述' && m.role === 'assistant')).toBe(true)
  })

  it('opening：system 含开场指令，无近窗对话，user 为开场白请求', () => {
    const msgs = buildRoomOpeningMessages(
      { storyName: '雾中镇', scene: null, clues: [], messages: [], kpMemory: [], longTermSummary: '', characters: [sheet] },
      'RAG 片段',
    )
    expect(msgs).toHaveLength(2)
    expect(msgs[0]!.role).toBe('system')
    expect(msgs[0]!.content).toContain('向调查员做开场白')
    expect(msgs[1]).toEqual({ role: 'user', content: '请开始游戏，向调查员做开场白。' })
  })
})

describe('RoomService 回合上下文收口', () => {
  it('flushTurn：记忆/角色组注入 system，本批 user 合并收尾；回合后 kpMemory 更新进快照', async () => {
    const userId = seedUser('ctx_turn')
    const created = await createSoloRoom(userId, { storyId: 'story_x', name: '艾丽丝', sheet })
    if (!created.ok) throw new Error('unreachable')
    const room = (await joinRoom(created.roomId, userId, 'ctx_turn'))!
    await vi.waitFor(() => expect(runKpTurnMock).toHaveBeenCalledTimes(1)) // opening 先行
    runKpTurnMock.mockClear()

    room.addClue('泥泞脚印', 'c1')
    vi.mocked(buildSupplement).mockClear()
    await room.submitPlayerChat(userId, '我检查校门')
    await vi.waitFor(() => expect(runKpTurnMock).toHaveBeenCalledTimes(1))

    const supplementCall = vi.mocked(buildSupplement).mock.calls.at(-1)?.[0]
    expect(supplementCall?.authorization).toEqual({
      knownClueIds: ['c1'],
      knownClues: ['泥泞脚印'],
      planning: true,
    })
    expect(supplementCall?.authorization).not.toHaveProperty('actionText')

    const call = runKpTurnMock.mock.calls[0]!
    const messages = call[1].messages as { role: string; content: string }[]
    expect((call[1] as { storyContext?: { openClues?: string[] } }).storyContext?.openClues).toEqual(['c1'])
    expect(messages[0]!.role).toBe('system')
    expect(messages[0]!.content).toContain('## 调查员: 艾丽丝 (侦探)')
    expect(messages[0]!.content).toContain('RAG 检索上下文（桩）')
    expect(messages.at(-1)!.content).toBe('【ctx_turn】我检查校门')
    expect(call[2].activeCharacterId).toBe(created.characterId)

    // opening + 本回合各落一次抽取要点（fire-and-forget，上限于 MAX_MEMORY_ENTRIES）
    await vi.waitFor(() => expect(room.snapshot().kpMemory?.slice(-2)).toEqual(['描述了雾中校门口场景', '介绍了李建国']))
    expect(room.snapshot().kpMemory).toHaveLength(4)
  })

  it('场景切换触发长期摘要刷新（fire-and-forget）', async () => {
    const userId = seedUser('ctx_scene')
    const room = new RoomService({ roomId: `ctxs_${Date.now()}`, ownerId: userId, ownerName: 'ctx_scene', turnWindowMs: 0 })
    room.setScene('地下室')
    await vi.waitFor(() => expect(room.snapshot().longTermSummary).toBe('+摘要v2'))
  })

  it('direct transfer restores a paused player action after restart and replays it with successor AI identity', async () => {
    vi.stubEnv('MOCK_AI', '0')
    const formerOwner = seedUser('handoff_source')
    const successor = seedUser('handoff_successor')
    const created = await createRoom(formerOwner, 'story_x')
    await joinRoomByInviteCode(successor, created.inviteCode)
    await updateRoomStart(created.roomId, 'story_x', formerOwner)
    expect((await transferOwnership(formerOwner, created.roomId, successor)).ok).toBe(true)

    const missingSetup = '请在设置中选择或输入 KP 模型。'
    getAiSetupIssueMock.mockReturnValue(missingSetup)
    const paused = await getOrCreateRoom(created.roomId, successor, 'handoff_successor')
    paused.setTurnWindowMs(0)
    await paused.submitPlayerChat(successor, '我检查保留的铜钥匙')
    await vi.waitFor(() => expect(paused.getKpSetupRequired()).toBe(true))
    await vi.waitFor(() => expect(paused.snapshot().pendingTurnMessages).toHaveLength(1))
    await vi.waitFor(() => expect(paused.isIdle()).toBe(true))
    expect(runKpTurnMock).not.toHaveBeenCalled()

    // Simulate process restart: the database snapshot and story-source column
    // are the only durable state carried into the new room instance.
    _clearRoomRegistryForTests()
    let finishStaleCheck!: (issue: string) => void
    const staleCheck = new Promise<string>((resolve) => { finishStaleCheck = resolve })
    getAiSetupIssueMock.mockReturnValueOnce(staleCheck)
    const restored = await getOrCreateRoom(created.roomId, successor, 'handoff_successor')
    try {
      await vi.waitFor(() => expect(getAiSetupIssueMock.mock.results.at(-1)?.value).toBe(staleCheck))
      expect(restored.snapshot().pendingTurnMessages).toHaveLength(1)
      expect(restored.getStoryOwnerId()).toBe(formerOwner)
      expect(runKpTurnMock).not.toHaveBeenCalled()

      getAiSetupIssueMock.mockReturnValue(null)
      expect(await restored.retryKpTurn(successor)).toBe(true)
      await vi.waitFor(() => expect(runKpTurnMock).toHaveBeenCalledTimes(1))
      await vi.waitFor(() => expect(restored.isIdle()).toBe(true))
      expect(restored.getKpSetupRequired()).toBe(false)
      const call = runKpTurnMock.mock.calls[0]!
      expect(call[0]).toBe(successor)
      expect((call[1] as { storyContext?: { storyOwnerId?: number } }).storyContext?.storyOwnerId).toBe(formerOwner)
      expect((call[1].messages as { role: string; content: string }[]).at(-1)?.content).toBe('【handoff_successor】我检查保留的铜钥匙')
    } finally {
      finishStaleCheck(missingSetup)
      await new Promise<void>((resolve) => setImmediate(resolve))
    }

    expect.soft(restored.getKpSetupRequired()).toBe(false)
    expect.soft(restored.snapshot().messages.filter(
      (message) => message.role === 'system' && message.content.startsWith('KP 已暂停：'),
    )).toHaveLength(1)
    expect(runKpTurnMock).toHaveBeenCalledTimes(1)
    expect(restored.snapshot().pendingTurnMessages).toEqual([])
  })

  it('MOCK_AI skips provider setup preflight', async () => {
    const userId = seedUser('ctx_mock_ai')
    const room = new RoomService({ roomId: `ctx_mock_${Date.now()}`, ownerId: userId, ownerName: 'ctx_mock_ai', turnWindowMs: 0 })
    room.startGame('story_x', userId)
    await room.submitPlayerChat(userId, '继续行动')
    await vi.waitFor(() => expect(runKpTurnMock).toHaveBeenCalledTimes(1))
    expect(getAiSetupIssueMock).not.toHaveBeenCalled()
    room.dispose()
  })
})

it('reports a pending player turn on solo reconnect and clears it after the reply', async () => {
  const owner = seedUser('ctx_solo_pending')
  const created = await createSoloRoom(owner, { storyId: 'story_o', name: '欧文', sheet })
  if (!created.ok) throw new Error('solo creation failed')
  const { roomId } = created
  const room = (await joinRoom(roomId, owner, 'ctx_solo_pending'))!
  await expect.poll(() => room.isIdle()).toBe(true)
  const reply = runKpTurnMock.getMockImplementation()!
  let release!: () => void
  const waiting = new Promise<void>(resolve => { release = resolve })
  runKpTurnMock.mockImplementationOnce(async (...args) => {
    await waiting
    return reply(...args)
  })
  const reconnect = async () => {
    const frames: string[] = []
    const socket = { readyState: 1, bufferedAmount: 0, send: (frame: string) => frames.push(frame) } as unknown as WebSocket
    await handleRoomJoin(socket, owner, { roomId })
    handleRoomLeave(socket, roomId)
    return JSON.parse(frames[0]!)
  }
  await room.queuePlayerChat(owner, '检查地图', 'pending-map')
  try {
    await expect.poll(() => runKpTurnMock.mock.calls.length).toBe(2)
    expect.soft(await reconnect()).toMatchObject({ type: 'room:state', kpTurnPending: true })
  } finally {
    release()
  }
  await expect.poll(() => room.isIdle()).toBe(true)
  expect(await reconnect()).toMatchObject({ type: 'room:state', kpTurnPending: false })
})

describe('opening 回合（ADR-0002）', () => {
  it.each([false, true])('opens once after lobby chat, including a cold start (%s)', async (cold) => {
    const owner = seedUser('ctx_lobby_' + cold)
    const { roomId } = await createRoom(owner, 'story_o')
    const lobby = (await joinRoom(roomId, owner, 'host'))!
    await lobby.queuePlayerChat(owner, '准备好了', 'lobby-chat')
    expect(runKpTurnMock).not.toHaveBeenCalled()
    if (cold) _clearRoomRegistryForTests()
    expect(await startRoom(owner, roomId, 'story_o')).toMatchObject({ ok: true })
    const room = cold ? (await joinRoom(roomId, owner, 'host'))! : lobby
    await expect.poll(() => room.isIdle()).toBe(true)
    expect(runKpTurnMock).toHaveBeenCalledTimes(1)
    expect(room.getMessages().map(m => m.role)).toEqual(['player', 'kp'])
    expect(room.snapshot().openingRequired).toBeUndefined()
    _clearRoomRegistryForTests()
    const restored = (await joinRoom(roomId, owner, 'host'))!
    expect(restored.isIdle()).toBe(true)
    expect(restored.getMessages().map(m => m.role)).toEqual(['player', 'kp'])
    expect(runKpTurnMock).toHaveBeenCalledTimes(1)
  })

  it('solo 房 joinRoom 触发 opening：playing + 无消息 → 一次 KP 回合；重复触发不再跑', async () => {
    const userId = seedUser('ctx_open')
    const created = await createSoloRoom(userId, { storyId: 'story_o', name: '欧文', sheet })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const room = (await joinRoom(created.roomId, userId, 'ctx_open'))!
    expect(room).not.toBeNull()
    await vi.waitFor(() => expect(runKpTurnMock).toHaveBeenCalledTimes(1))

    const messages = runKpTurnMock.mock.calls[0]![1].messages as { role: string; content: string }[]
    expect(messages[0]!.content).toContain('向调查员做开场白')
    expect(messages[0]!.content).toContain('RAG 检索上下文（桩）')
    await vi.waitFor(() => expect(room.getMessages().some((m) => m.role === 'kp')).toBe(true))

    room.beginOpeningIfPending()
    await new Promise((r) => setTimeout(r, 20))
    expect(runKpTurnMock).toHaveBeenCalledTimes(1) // 不重入
  })

  it('TTL 回收后 restore：kpMemory/longTermSummary/turnWindow 从 rooms.state 恢复', async () => {
    const userId = seedUser('ctx_restore')
    const created = await createSoloRoom(userId, { storyId: 'story_r', name: '瑞秋', sheet })
    if (!created.ok) throw new Error('unreachable')
    const room = (await joinRoom(created.roomId, userId, 'ctx_restore'))!
    await vi.waitFor(() => expect(room.snapshot().kpMemory).toHaveLength(2))
    room.setScene('地下室') // 触发长期摘要刷新
    await vi.waitFor(() => expect(room.snapshot().longTermSummary).toBe('+摘要v2'))

    await room.persistSnapshot() // 强制落库（模拟回收前的节流快照）
    _clearRoomRegistryForTests() // 模拟 TTL 回收

    const restored = await getOrCreateRoom(created.roomId, userId, 'ctx_restore')
    expect(restored.snapshot().kpMemory).toHaveLength(2)
    expect(restored.snapshot().longTermSummary).toBe('+摘要v2')
    expect(restored.getTurnWindowMs()).toBe(0)
    expect(restored.getCharacters().size).toBe(1) // 物化即对账：角色组从 DB 装载
  })

  it('opening 失败不阻塞：回合拒绝后玩家消息照常触发回合', async () => {
    const userId = seedUser('ctx_openfail')
    const created = await createSoloRoom(userId, { storyId: 'story_f', name: '菲尔', sheet })
    if (!created.ok) throw new Error('unreachable')
    runKpTurnMock.mockImplementationOnce(async () => {
      throw new Error('KP agent 不可用')
    })
    const room = (await joinRoom(created.roomId, userId, 'ctx_openfail'))!
    await vi.waitFor(() => expect(runKpTurnMock).toHaveBeenCalledTimes(1))
    expect(room.getMessages()).toHaveLength(0) // opening 失败无消息

    await room.submitPlayerChat(userId, '我环顾四周')
    await vi.waitFor(() => expect(runKpTurnMock).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(room.getMessages().some((m) => m.role === 'kp')).toBe(true))
  })

  it('非 playing / 已有消息的房间不触发 opening', async () => {
    const userId = seedUser('ctx_noopen')
    const room = new RoomService({ roomId: `ctxn_${Date.now()}`, ownerId: userId, ownerName: 'ctx_noopen', turnWindowMs: 0 })
    room.beginOpeningIfPending()
    await new Promise((r) => setTimeout(r, 20))
    expect(runKpTurnMock).not.toHaveBeenCalled()
  })
})
