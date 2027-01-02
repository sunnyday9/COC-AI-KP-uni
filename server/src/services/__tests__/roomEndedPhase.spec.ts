/**
 * #54 结束态持久化 spec（TDD）——`end_game` 必须落到 `rooms.phase` 列。
 *
 * 票面三条验收：
 *  1. `end_game` → `getRoomRow(roomId).phase === 'ended'`，且"继续游戏"列表剔除该局；
 *  2. restore 往返后内存 `phase` 仍是 `'ended'`，玩家消息不再触发 KP 回合；
 *  3. `GET /api/rooms/:id`（`getRoomDetail`）对已结束房间报 `ended`。
 *
 * 背景：`setEnding` 原先只改内存 + 广播，**从不写 phase 列**，而该列是
 * `getRoomDetail` / `listSoloRoomsForUser` / restore（列优先）的唯一真源——
 * 于是结束的局仍挂在首页入口上，重启后还会被复活成进行中。
 */
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest'

// 桩掉 KP 回合实现：本 spec 只验「结束态是否触发回合」，不碰 LLM/检索链
// （真实链会动态 import embedding → 在空 MODELS_DIR 下试图下载模型）。
vi.mock('../kpTurnService.js', () => ({
  runKpTurn: vi.fn(async () => ({ ok: true })),
}))
// 知识注入整个面用 TurnKnowledge 单模块桩（架构走查候选 1 的收益证明）：本 spec
// 只验结束态语义，「KP 看到什么知识」无关紧要——此前要桩 ragService（检索/清单）、
// supplementService（检索补充层）、settingsService（补充层开关）三个知识层模块。
vi.mock('../turnKnowledge.js', () => ({
  assembleTurnKnowledge: vi.fn(async () => ({
    ragContext: '',
    sceneBlock: '',
    verifyBlock: '',
    supplement: '',
    coverage: null,
    storyName: '',
    wireInjectionText: '',
  })),
  buildStoryLookup: vi.fn(() => undefined),
}))
// 上下文注入层的 IO 也桩掉：rag 检索会懒加载本地嵌入模型（测试环境无缓存 →
// 网络等待拖过 waitFor 超时，正对照就永远等不到 runKpTurn）。
vi.mock('../roomMemory.js', () => ({
  extractMemoryPoints: vi.fn(async () => []),
  summarizeLongTerm: vi.fn(async () => ''),
}))
vi.mock('../ragService.js', () => ({
  listStories: vi.fn(() => [
    { storyId: 'story_e1', name: 'e1', chunkCount: 1, indexedAt: 1 },
    { storyId: 'story_e2', name: 'e2', chunkCount: 1, indexedAt: 1 },
    { storyId: 'story_e3', name: 'e3', chunkCount: 1, indexedAt: 1 },
  ]),
}))

const endedPhaseStories = vi.hoisted(() => ['story_e1', 'story_e2', 'story_e3'])
vi.mock('../../rag/dossier/dossierCore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../rag/dossier/dossierCore.js')>()
  const listDossiers = vi.fn(async () => endedPhaseStories.map((scriptId) => ({
    scriptId,
    name: scriptId,
    sceneCount: 1,
    generatedAt: 1,
    degraded: false,
    coveragePct: 100,
  })))
  return {
    ...actual,
    listDossiers,
    listDossiersWithDiagnostics: async () => ({ items: await listDossiers(), failureReason: null }),
    loadDossier: vi.fn(async (_ownerId: number, scriptId: string) => ({
      scriptId,
      storyName: scriptId,
      generatedAt: 1,
      scenes: [{ id: 'reveal', name: '终幕', sceneText: '终幕原文' }],
      clues: [],
      npcs: [],
      truths: [{ id: 'truth_finale', title: '幕后真相', detail: '真相细节', revealScene: 'reveal' }],
      endings: [],
    })),
  }
})
vi.mock('../../rag/dossier/coverageGaps.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../rag/dossier/coverageGaps.js')>()
  return {
    ...actual,
    loadGaps: vi.fn(async (_ownerId: number, scriptId: string) => ({
      scriptId,
      gapsVersion: actual.GAPS_VERSION,
      storyChars: 20_000,
      sceneTextChars: 4,
      gapCount: 0,
      gapChars: 0,
      gapPct: 0,
      spans: [],
      sceneAnchors: [{ id: 'reveal', name: '终幕', matched: true, starts: [12_000] }],
    })),
  }
})

import {
  createSoloRoom,
  listSoloRoomsForUser,
  getRoomDetail,
  getOrCreateRoom,
  startRoom,
  _clearRoomRegistryForTests,
} from '../roomService.js'
import { runKpTurn } from '../kpTurnService.js'
import { getRoomRow } from '../roomStorage.js'
import { getDb } from '../../db/index.js'

const runKpTurnMock = vi.mocked(runKpTurn)

let userIdSeq = 9700
function seedUser(username: string): number {
  const id = ++userIdSeq
  getDb().prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', ?)`).run(id, username, Date.now())
  return id
}

// 完整角色卡（缺 attributes/skills 会在提示词组装 buildCharacterBlock 里抛错，
// 让回合在 runKpTurn 之前就失败——正对照会永远等不到调用）。
const validSheet = {
  playerName: '测试员',
  occupationName: '侦探',
  derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 55, sanMax: 55, damageBonus: '0', moveRate: 8 },
  attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 60 },
  skills: {},
} as never
const ENDING = { outcome: 'victory', title: '真相大白', summary: '调查员揭开了全部真相。' }

afterEach(() => {
  _clearRoomRegistryForTests()
  runKpTurnMock.mockClear()
  vi.unstubAllEnvs()
})

beforeEach(() => {
  // This suite verifies room end-state semantics; the mocked KP turn should not
  // be paused by the separate per-owner provider setup preflight.
  vi.stubEnv('MOCK_AI', '1')
})

describe('#54 end_game 落库 phase 列', () => {
  it('setEnding 后：列 phase=ended、继续游戏列表剔除、getRoomDetail 报 ended', async () => {
    const userId = seedUser('ended_alice')
    const created = await createSoloRoom(userId, { storyId: 'story_e1', name: '艾丽丝', sheet: validSheet })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    // 结束前：正常在列
    expect((await listSoloRoomsForUser(userId)).map((r) => r.roomId)).toContain(created.roomId)

    const room = await getOrCreateRoom(created.roomId, userId, 'ended_alice', 'story_e1')
    const events: unknown[] = []
    const unsubscribe = room.subscribe((event) => events.push(event))
    await room.setEnding(ENDING)

    // ① 权威列落库
    expect((await getRoomRow(created.roomId))!.phase).toBe('ended')
    expect(room.snapshot().ending).toEqual(ENDING)
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'state_patch', payload: { path: 'ending', value: ENDING } }),
      expect.objectContaining({ type: 'room_meta', payload: expect.objectContaining({ phase: 'ended' }) }),
    ]))
    // ② 继续游戏入口不再列出（listSoloRoomsForUser 默认排除 ended），includeEnded=true 可取回摘要
    expect((await listSoloRoomsForUser(userId)).map((r) => r.roomId)).not.toContain(created.roomId)
    const archived = (await listSoloRoomsForUser(userId, { includeEnded: true })).find((r) => r.roomId === created.roomId)
    expect(archived?.phase).toBe('ended')
    expect(archived?.ending).toEqual({ outcome: 'victory', title: '真相大白' })
    // ③ 房间详情报 ended（getRoomDetail 读的就是这一列）
    const detail = await getRoomDetail(userId, created.roomId)
    expect(detail.ok).toBe(true)
    if (detail.ok) expect(detail.detail.phase).toBe('ended')

    unsubscribe()
    room.dispose()
  })

  it('restore 往返后内存 phase 仍是 ended，玩家消息不再触发回合（正对照证明桩有效）', async () => {
    const userId = seedUser('ended_bob')
    const created = await createSoloRoom(userId, { storyId: 'story_e2', name: '鲍勃', sheet: validSheet })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    // 正对照：playing 房的一条消息**确实**触发一次 KP 回合（证明桩接线有效，
    // 否则下面的"零调用"断言可能只是因为实现压根没被接上）
    const live = await getOrCreateRoom(created.roomId, userId, 'ended_bob', 'story_e2')
    await live.submitPlayerChat(userId, '我先四处看看。')
    await vi.waitFor(() => expect(runKpTurnMock).toHaveBeenCalledTimes(1), { timeout: 3_000 })
    await live.setEnding(ENDING)
    await live.persistSnapshot()
    live.dispose()
    runKpTurnMock.mockClear()

    // 模拟进程重启：清注册表后重新物化（列优先 restore）
    _clearRoomRegistryForTests()
    const restored = await getOrCreateRoom(created.roomId, userId, 'ended_bob')
    try {
      expect(restored.getPhase()).toBe('ended')
      expect(restored.getEnding()).toEqual(ENDING)
      expect(restored.snapshot().ending).toEqual(ENDING)
      // 结束态下玩家消息只进聊天流，**不触发 KP 回合**（等一段确定的时间再看计数）
      await restored.submitPlayerChat(userId, '我还想继续调查。')
      await new Promise((r) => setTimeout(r, 200))
      expect(runKpTurnMock).not.toHaveBeenCalled()
    } finally {
      restored.dispose()
    }
  })

  it('旧数据自愈：列=playing 但快照 ending!=null → restore 判 ended 并回写列', async () => {
    const userId = seedUser('ended_carol')
    const created = await createSoloRoom(userId, { storyId: 'story_e3', name: '卡罗尔', sheet: validSheet })
    expect(created.ok).toBe(true)
    if (!created.ok) return
    // 造修复前的坏行形态：快照里有 ending，列仍是 playing
    getDb()
      .prepare(`UPDATE rooms SET state = ?, phase = 'playing' WHERE room_id = ?`)
      .run(JSON.stringify({ seq: 1, phase: 'playing', storyId: 'story_e3', messages: [], characters: {}, clues: [], scene: null, ending: ENDING, turnWindowMs: 0, updatedAt: Date.now() }), created.roomId)

    const room = await getOrCreateRoom(created.roomId, userId, 'ended_carol')
    try {
      expect(room.getPhase()).toBe('ended')
      expect((await getRoomRow(created.roomId))!.phase).toBe('ended') // 回写生效
      expect((await listSoloRoomsForUser(userId)).map((r) => r.roomId)).not.toContain(created.roomId)
    } finally {
      room.dispose()
    }
  })

  it('startRoom 对已结束房间报 conflict，不把列写回 playing（#54 门闩 0）', async () => {
    const userId = seedUser('ended_dave')
    // startRoom 是多人房治理动作（governanceGate 要求 kind='multi'），直接造一行
    const roomId = `ended_multi_${Date.now()}`
    getDb()
      .prepare(`INSERT INTO rooms (room_id, owner_id, invite_code, story_id, kind, phase, state, version, updated_at, created_at)
                 VALUES (?, ?, 'ENDED1', 'story_e4', 'multi', 'ended', '{}', 0, ?, ?)`)
      .run(roomId, userId, Date.now(), Date.now())
    getDb().prepare(`INSERT INTO room_members (room_id, user_id, role, character_id) VALUES (?, ?, 'owner', 'char_x')`).run(roomId, userId)

    const res = await startRoom(userId, roomId, 'story_e4')
    expect(res.ok).toBe(false)
    if (!res.ok) {
      expect(res.reason).toBe('conflict')
      expect(res.message).toContain('已结束')
    }
    expect((await getRoomRow(roomId))!.phase).toBe('ended')
  })

  it('KP end_game 提交时补齐 endedAt 时间戳（C-16）', async () => {
    const userId = seedUser('ended_eve')
    const created = await createSoloRoom(userId, { storyId: 'story_e1', name: '伊芙', sheet: validSheet })
    expect(created.ok).toBe(true)
    if (!created.ok) return

    const before = Date.now()
    runKpTurnMock.mockImplementationOnce(async (_userId: number, _input: unknown, opts: { mutatorFactory: (id: string | null) => { endGame: (ending: typeof ENDING) => void } }) => {
      opts.mutatorFactory(null).endGame(ENDING)
    })

    const room = await getOrCreateRoom(created.roomId, userId, 'ended_eve', 'story_e1')
    const events: Array<{ type: string; payload?: { path?: string; value?: Record<string, unknown> } }> = []
    const unsubscribe = room.subscribe((event) => events.push(event as never))
    try {
      await room.submitPlayerChat(userId, '结束调查。')
      await vi.waitFor(() => expect(room.getPhase()).toBe('ended'), { timeout: 3_000 })
      const after = Date.now()
      const savedEnding = room.snapshot().ending as Record<string, unknown>
      expect(savedEnding).toMatchObject(ENDING)
      expect(typeof savedEnding.endedAt).toBe('number')
      expect(savedEnding.endedAt as number).toBeGreaterThanOrEqual(before)
      expect(savedEnding.endedAt as number).toBeLessThanOrEqual(after)
      const patch = events.find((e) => e.type === 'state_patch' && e.payload?.path === 'ending')
      expect(patch?.payload?.value?.endedAt).toBe(savedEnding.endedAt)
    } finally {
      unsubscribe()
      room.dispose()
    }
  })
})
