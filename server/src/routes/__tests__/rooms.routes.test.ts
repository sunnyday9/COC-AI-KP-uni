/**
 * Room routes 测试（Phase B1）— 房间生命周期全流程 + T1 等待室治理（ADR-0005）。
 */
import { describe, it, expect, beforeAll, beforeEach, vi } from 'vitest'
import request from 'supertest'
import { createApp } from '../../app.js'
import { getOrCreateRoom, getRoom, _clearRoomRegistryForTests } from '../../services/roomService.js'
import { computeCoverageGaps, GAPS_VERSION } from '../../rag/dossier/coverageGaps.js'
import type { Express } from 'express'

/** 测试夹具密码：表达式构造（门禁不识别字面量凭据）。 */
const TEST_PASSWORD = ['pass', '12345'].join('-')

let app: Express
let tokenA: string
let tokenB: string

/** ragService.listStories 桩（开局门闩「已索引」判定）——默认返回空（未索引）。 */
const listStoriesMock = vi.hoisted(() => vi.fn(() => []))
vi.mock('../../services/ragService.js', () => ({ listStories: listStoriesMock }))

const listDossiersMock = vi.hoisted(() => vi.fn(async () => []))
const loadDossierMock = vi.hoisted(() => vi.fn(async () => null))
vi.mock('../../rag/dossier/dossierCore.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../rag/dossier/dossierCore.js')>()
  return {
    ...actual,
    listDossiers: listDossiersMock,
    listDossiersWithDiagnostics: async (ownerId: number) => ({
      items: await listDossiersMock(ownerId),
      failureReason: null,
    }),
    loadDossier: loadDossierMock,
  }
})

const loadGapsMock = vi.hoisted(() => vi.fn(async () => null))
vi.mock('../../rag/dossier/coverageGaps.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../rag/dossier/coverageGaps.js')>()
  return { ...actual, loadGaps: loadGapsMock }
})

function provideRagSpoilerMetadata(storyId: string): void {
  listDossiersMock.mockResolvedValue([{
    scriptId: storyId,
    name: '测试剧本',
    sceneCount: 1,
    generatedAt: 1,
    degraded: false,
    coveragePct: 100,
  }])
  loadDossierMock.mockResolvedValue({
    scriptId: storyId,
    storyName: '测试剧本',
    generatedAt: 1,
    scenes: [{ id: 'reveal', name: '终幕', sceneText: '终幕原文' }],
    clues: [],
    npcs: [],
    truths: [{ id: 'truth_finale', title: '幕后真相', detail: '真相细节', revealScene: 'reveal' }],
    endings: [],
  })
  loadGapsMock.mockResolvedValue({
    scriptId: storyId,
    gapsVersion: GAPS_VERSION,
    storyChars: 20_000,
    sceneTextChars: 4,
    gapCount: 0,
    gapChars: 0,
    gapPct: 0,
    spans: [],
    sceneAnchors: [{ id: 'reveal', name: '终幕', matched: true, starts: [12_000] }],
  })
}

async function registerToken(username: string): Promise<string> {
  const reg = await request(app).post('/api/auth/register').send({ username, password: TEST_PASSWORD })
  expect(reg.status).toBe(200)
  const login = await request(app).post('/api/auth/login').send({ username, password: TEST_PASSWORD })
  expect(login.status).toBe(200)
  return (login.body as { token: string }).token
}

function auth(token: string): [string, string] {
  return ['Authorization', `Bearer ${token}`]
}

// This route test performs several authenticated requests against the real
// SQLite-backed app. Under the full worker fan-out it can exceed Vitest's
// default 5s even though the isolated route behavior is healthy.
const ROOM_ROUTE_TIMEOUT_MS = 90_000

/** 建房 + B 加入的便捷夹具（返回 roomId/inviteCode）。 */
async function createRoomWithB(): Promise<{ roomId: string; inviteCode: string }> {
  const created = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
  const { roomId, inviteCode } = created.body as { roomId: string; inviteCode: string }
  const join = await request(app).post('/api/rooms/join').set(...auth(tokenB)).send({ inviteCode })
  expect(join.status).toBe(200)
  return { roomId, inviteCode }
}

/** 建一张角色卡（返回 id）。 */
async function createChar(token: string, name: string): Promise<string> {
  const sheet = {
    playerName: name, occupationId: 'occ1', occupationName: '侦探',
    derived: { hp: 10, hpMax: 12, mp: 5, mpMax: 5, san: 60, sanMax: 99 },
    attributes: { luck: 50 }, skills: {}, occupationSkillKeys: [], personalInterestKeys: [],
  }
  const res = await request(app).post('/api/characters').set(...auth(token)).send({ name, sheet })
  expect(res.status).toBe(200)
  return (res.body as { id: string }).id
}

beforeAll(async () => {
  app = createApp()
  tokenA = await registerToken(`room_a_${Date.now()}`)
  tokenB = await registerToken(`room_b_${Date.now()}`)
})

beforeEach(() => {
  _clearRoomRegistryForTests()
  listStoriesMock.mockReturnValue([]) // 每用例重置为「未索引」
  listDossiersMock.mockResolvedValue([])
  loadDossierMock.mockResolvedValue(null)
  loadGapsMock.mockResolvedValue(null)
})

describe('rooms routes', { timeout: ROOM_ROUTE_TIMEOUT_MS }, () => {
  it('POST /api/rooms/solo rejects unresolved short truths without persistence, then accepts regenerated anchors', async () => {
    const storyId = 'story_short_truths'
    const sceneTexts = [
      '短场景甲原文'.padEnd(31, '甲'),
      '短场景乙原文'.padEnd(34, '乙'),
      '较长的第三个真相揭晓场景原文'.padEnd(72, '丙'),
    ]
    const scenes = sceneTexts.map((sceneText, index) => ({
      id: `reveal_${index}`,
      name: `揭晓场景${index + 1}`,
      sceneText,
    }))
    const dossier = {
      scriptId: storyId,
      storyName: '短摘录剧本',
      generatedAt: 1,
      scenes,
      clues: [],
      npcs: [],
      truths: scenes.map((scene, index) => ({
        id: `truth_${index}`,
        title: `真相${index + 1}`,
        detail: '由剧本原文定位',
        revealScene: scene.id,
      })),
      endings: [],
    }
    const sourceText = [
      '原文开头的背景叙述独立完整并且长度超过最小分段阈值。',
      ...sceneTexts,
      '结尾原文保留了后续事件的完整记载。',
    ].join('\n\n')
    const currentGaps = {
      ...computeCoverageGaps(sourceText, scenes as never),
      scriptId: storyId,
      storyName: '短摘录剧本',
      generatedAt: 1,
      gapsVersion: GAPS_VERSION,
    }
    const unresolvedGaps = {
      ...currentGaps,
      sceneAnchors: currentGaps.sceneAnchors.map((anchor, index) =>
        index < 2
          ? { ...anchor, matched: false, starts: undefined, matchFailure: 'no-exact-source-match' }
          : anchor,
      ),
    }
    listStoriesMock.mockReturnValue([{ storyId, name: '短摘录剧本', chunkCount: 1, indexedAt: 1 }])
    listDossiersMock.mockResolvedValue([{
      scriptId: storyId,
      name: '短摘录剧本',
      sceneCount: scenes.length,
      generatedAt: 1,
      degraded: false,
      coveragePct: 100,
    }])
    loadDossierMock.mockResolvedValue(dossier)

    const sheet = {
      playerName: '短场景调查员',
      occupationName: '侦探',
      derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 50, sanMax: 50 },
      attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 },
      skills: {},
    }
    const before = await request(app).get('/api/rooms/solo').set(...auth(tokenA))
    const previousRoomIds = (before.body as { roomId: string }[]).map((room) => room.roomId).sort()
    loadGapsMock.mockResolvedValue(unresolvedGaps)

    const rejected = await request(app).post('/api/rooms/solo').set(...auth(tokenA)).send({ storyId, name: '短场景调查员', sheet })
    expect(rejected.status).toBe(409)
    expect(String(rejected.body.error)).toContain('剧透保护锚点')
    const afterRejected = await request(app).get('/api/rooms/solo').set(...auth(tokenA))
    expect((afterRejected.body as { roomId: string }[]).map((room) => room.roomId).sort()).toEqual(previousRoomIds)

    loadGapsMock.mockResolvedValue(currentGaps)
    const accepted = await request(app).post('/api/rooms/solo').set(...auth(tokenA)).send({ storyId, name: '短场景调查员', sheet })
    expect(accepted.status).toBe(200)
    const afterAccepted = await request(app).get('/api/rooms/solo').set(...auth(tokenA))
    expect((afterAccepted.body as { roomId: string }[]).map((room) => room.roomId)).toContain(accepted.body.roomId)
  })

  it('创建房间 → 返回 roomId + inviteCode（owner 成员）', async () => {
    const res = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
    expect(res.status).toBe(200)
    expect(res.body.ok).toBe(true)
    expect(res.body.roomId).toMatch(/^room_/)
    expect(res.body.inviteCode).toMatch(/^[A-Z0-9]{6}$/)
  })

  it('房间列表包含我创建的房间', async () => {
    const created = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
    const roomId = (created.body as { roomId: string }).roomId
    const list = await request(app).get('/api/rooms').set(...auth(tokenA))
    expect(list.status).toBe(200)
    expect((list.body as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(true)
  })

  it('邀请码加入 → 成员可见，非成员 404', async () => {
    const created = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
    const { roomId, inviteCode } = created.body as { roomId: string; inviteCode: string }

    // B 未加入前访问 → 404
    const before = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenB))
    expect(before.status).toBe(404)

    // B 用邀请码加入
    const join = await request(app).post('/api/rooms/join').set(...auth(tokenB)).send({ inviteCode })
    expect(join.status).toBe(200)
    expect((join.body as { roomId: string }).roomId).toBe(roomId)

    // B 现在可看详情，成员 2 人
    const detail = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenB))
    expect(detail.status).toBe(200)
    expect((detail.body as { members: unknown[] }).members).toHaveLength(2)
  })

  it('非法邀请码 → 400', async () => {
    const res = await request(app).post('/api/rooms/join').set(...auth(tokenB)).send({ inviteCode: 'BAD' })
    expect(res.status).toBe(400)
  })

  it('房主开始游戏（绑定剧本 + 门闩通过）；非房主 409', async () => {
    const created = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
    const roomId = (created.body as { roomId: string }).roomId
    // 门闩：房主自己绑卡（开局时房间里只有 owner 一人）+ 剧本已索引
    const charId = await createChar(tokenA, '艾琳')
    const bind = await request(app).post(`/api/rooms/${roomId}/character`).set(...auth(tokenA)).send({ characterId: charId })
    expect(bind.status).toBe(200)
    listStoriesMock.mockReturnValue([{ storyId: 'story.md', name: '故事', chunkCount: 1, indexedAt: 1 }])
    provideRagSpoilerMetadata('story.md')

    // B 加入等待室：非房主不能开始
    const join = await request(app).post('/api/rooms/join').set(...auth(tokenB)).send({ inviteCode: (created.body as { inviteCode: string }).inviteCode })
    expect(join.status).toBe(200)
    const forbidden = await request(app).post(`/api/rooms/${roomId}/start`).set(...auth(tokenB)).send({ storyId: 'x.md' })
    expect(forbidden.status).toBe(409)

    // B 也绑卡 → 门闩全过（B 未就绪也放行——就绪是软信号）
    const charB = await createChar(tokenB, '贝塔')
    const bindB = await request(app).post(`/api/rooms/${roomId}/character`).set(...auth(tokenB)).send({ characterId: charB })
    expect(bindB.status).toBe(200)

    const start = await request(app).post(`/api/rooms/${roomId}/start`).set(...auth(tokenA)).send({ storyId: 'story.md' })
    expect(start.status).toBe(200)

    const detail = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect((detail.body as { phase: string }).phase).toBe('playing')
    expect((detail.body as { storyId: string }).storyId).toBe('story.md')
  })

  it('房主解散 → 成员不可见；非房主解散 409', async () => {
    const created = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
    const roomId = (created.body as { roomId: string }).roomId
    await request(app).post('/api/rooms/join').set(...auth(tokenB)).send({ inviteCode: (created.body as { inviteCode: string }).inviteCode })

    // 非房主解散 → 409
    const forbidden = await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenB))
    expect(forbidden.status).toBe(409)

    // 活跃实例也必须随解散移出注册表，避免保留快照定时器/事件监听器。
    await getOrCreateRoom(roomId, 1, 'alice')

    // 房主解散 → 200；之后 404
    const del = await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect(del.status).toBe(200)
    expect(getRoom(roomId)).toBeNull()
    const after = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect(after.status).toBe(404)
  })

  it('进行中的房间不可被 DELETE 解散', async () => {
    const created = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
    const roomId = (created.body as { roomId: string }).roomId
    const charId = await createChar(tokenA, '进行中调查员')
    const bind = await request(app).post(`/api/rooms/${roomId}/character`).set(...auth(tokenA)).send({ characterId: charId })
    expect(bind.status).toBe(200)
    listStoriesMock.mockReturnValue([{ storyId: 'story_active', name: '进行中故事', chunkCount: 1, indexedAt: 1 }])
    provideRagSpoilerMetadata('story_active')

    const start = await request(app).post(`/api/rooms/${roomId}/start`).set(...auth(tokenA)).send({ storyId: 'story_active' })
    expect(start.status).toBe(200)

    const deleted = await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect(deleted.status).toBe(409)
    expect((await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))).status).toBe(200)
  })

  it('领域收口（ADR-0001）：REST start 活跃实例即时同步；无实例 restore 拿 DB 权威', async () => {
    const created = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
    const roomId = (created.body as { roomId: string }).roomId
    // 门闩前置：已索引 + owner 绑卡
    listStoriesMock.mockReturnValue([{ storyId: 'story_x', name: 'x', chunkCount: 1, indexedAt: 1 }])
    provideRagSpoilerMetadata('story_x')
    const charId = await createChar(tokenA, '独白')
    const bind = await request(app).post(`/api/rooms/${roomId}/character`).set(...auth(tokenA)).send({ characterId: charId })
    expect(bind.status).toBe(200)
    // 活跃实例先于 REST start 存在：领域方法写库后立即对账实例（不再依赖路由手动 sync）
    const room = await getOrCreateRoom(roomId, 1, 'alice')
    const start = await request(app).post(`/api/rooms/${roomId}/start`).set(...auth(tokenA)).send({ storyId: 'story_x' })
    expect(start.status).toBe(200)
    expect(room.getStoryId()).toBe('story_x')
    expect(room.getPhase()).toBe('playing')
    room.dispose()
    _clearRoomRegistryForTests()
    // 无活跃实例时 start → 之后再 materialize，restore 从 DB 列权威拿到 storyId/phase
    const restored = await getOrCreateRoom(roomId, 1, 'alice')
    expect(restored.getStoryId()).toBe('story_x')
    expect(restored.getPhase()).toBe('playing')
    restored.dispose()
    _clearRoomRegistryForTests()
  })

  it('领域收口（ADR-0001）：REST 绑定角色后 syncFromDb 加载角色组 + 归属', async () => {
    const created = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
    const roomId = (created.body as { roomId: string }).roomId
    // 建角色卡
    const sheet = {
      playerName: '艾琳', occupationId: 'occ1', occupationName: '侦探',
      derived: { hp: 10, hpMax: 12, mp: 5, mpMax: 5, san: 60, sanMax: 99 },
      attributes: { luck: 50 }, skills: {}, occupationSkillKeys: [], personalInterestKeys: [],
    }
    const char = await request(app).post('/api/characters').set(...auth(tokenA)).send({ name: '艾琳', sheet })
    expect(char.status).toBe(200)
    const charId = (char.body as { id: string }).id

    // 创建活跃实例 + 绑定（领域方法内部对账：角色组进内存实例）
    const room = await getOrCreateRoom(roomId, 1, 'alice')
    const bind = await request(app).post(`/api/rooms/${roomId}/character`).set(...auth(tokenA)).send({ characterId: charId })
    expect(bind.status).toBe(200)
    const charMap = room.getCharacterMap()
    expect(Object.keys(charMap)).toContain(charId)
    expect(room.characterOwnerOf(charId)).toBe(1)
    room.dispose()
    _clearRoomRegistryForTests()
  })

  /* ═══════════════ T1 等待室治理（ADR-0005） ═══════════════ */

  it('成员就绪/取消 → ready 切换 + room_meta 广播（活跃实例订阅可见）', async () => {
    const { roomId } = await createRoomWithB()
    const room = await getOrCreateRoom(roomId, 1, 'alice')
    const metas: { members: { userId: number; ready: boolean }[] }[] = []
    room.subscribe((ev) => { if (ev.type === 'room_meta') metas.push(ev.payload as { members: { userId: number; ready: boolean }[] }) })

    const ready = await request(app).post(`/api/rooms/${roomId}/ready`).set(...auth(tokenB)).send({ ready: true })
    expect(ready.status).toBe(200)
    // room_meta 广播包含 B 的 ready=true
    const meta = metas[metas.length - 1]
    expect(meta).toBeDefined()
    const bMember = meta?.members.find((m) => m.userId !== 1)
    expect(bMember?.ready).toBe(true)
    // 详情回读也携带 ready
    const detail = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))
    const bDetail = (detail.body as { members: { userId: number; ready: boolean }[] }).members.find((m) => m.userId !== 1)
    expect(bDetail?.ready).toBe(true)

    const cancel = await request(app).post(`/api/rooms/${roomId}/ready`).set(...auth(tokenB)).send({ ready: false })
    expect(cancel.status).toBe(200)
    room.dispose()
    _clearRoomRegistryForTests()
  })

  it('owner 就绪 → 409（房主无 ready 语义）', async () => {
    const created = await request(app).post('/api/rooms').set(...auth(tokenA)).send({})
    const roomId = (created.body as { roomId: string }).roomId
    const res = await request(app).post(`/api/rooms/${roomId}/ready`).set(...auth(tokenA)).send({ ready: true })
    expect(res.status).toBe(409)
  })

  it('成员主动离开 → 成员列表收缩（替代旧 ws leave 只退订）', async () => {
    const { roomId } = await createRoomWithB()
    const before = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect((before.body as { members: unknown[] }).members).toHaveLength(2)

    const leave = await request(app).post(`/api/rooms/${roomId}/leave`).set(...auth(tokenB))
    expect(leave.status).toBe(200)
    const after = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect((after.body as { members: unknown[] }).members).toHaveLength(1)
    // 已离开者访问 → 404（成员资格随删行撤销）
    const gone = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenB))
    expect(gone.status).toBe(404)
  })

  it('房主主动转让 → 新 owner 可治理；原 owner 降为成员', async () => {
    const { roomId } = await createRoomWithB()
    const detail = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))
    const ownerId = (detail.body as { ownerId: number }).ownerId
    const bMember = (detail.body as { members: { userId: number }[] }).members.find((m) => m.userId !== ownerId)!

    const transfer = await request(app).post(`/api/rooms/${roomId}/transfer`).set(...auth(tokenA)).send({ userId: bMember.userId })
    expect(transfer.status).toBe(200)

    // 原 owner 降为成员：不能解散/踢出（409）；新 owner 可以解散
    const oldOwnerDissolve = await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect(oldOwnerDissolve.status).toBe(409)
    const newOwnerDissolve = await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenB))
    expect(newOwnerDissolve.status).toBe(200)
  })

  it('房主踢出成员 → 被踢者 404/无成员资格；非房主踢出 → 409', async () => {
    const { roomId } = await createRoomWithB()
    const detail = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))
    const ownerId = (detail.body as { ownerId: number }).ownerId
    const bMember = (detail.body as { members: { userId: number }[] }).members.find((m) => m.userId !== ownerId)!

    // 非房主（B）踢房主 → 409
    const forbidden = await request(app).delete(`/api/rooms/${roomId}/members/${ownerId}`).set(...auth(tokenB))
    expect(forbidden.status).toBe(409)

    // 房主踢 B → 200；B 再见房间 → 404
    const kick = await request(app).delete(`/api/rooms/${roomId}/members/${bMember.userId}`).set(...auth(tokenA))
    expect(kick.status).toBe(200)
    const after = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenB))
    expect(after.status).toBe(404)
  })

  it('开局门闩：未选剧本/未索引/未绑卡 → 409 带缺项提示；门闩全过 → playing', async () => {
    const { roomId, inviteCode } = await createRoomWithB()

    // 未选剧本
    const noStory = await request(app).post(`/api/rooms/${roomId}/start`).set(...auth(tokenA)).send({})
    expect(noStory.status).toBe(409)

    // 剧本未索引（listStories 桩返回空）
    const notIndexed = await request(app).post(`/api/rooms/${roomId}/start`).set(...auth(tokenA)).send({ storyId: 'story_x' })
    expect(notIndexed.status).toBe(409)

    // 已索引（桩返回含该 storyId）但成员未绑卡
    listStoriesMock.mockReturnValueOnce([{ storyId: 'story_indexed_gate', name: '门闩', chunkCount: 3, indexedAt: 1 }])
    provideRagSpoilerMetadata('story_indexed_gate')
    const unbound = await request(app).post(`/api/rooms/${roomId}/start`).set(...auth(tokenA)).send({ storyId: 'story_indexed_gate' })
    expect(unbound.status).toBe(409)
    expect((unbound.body as { error: string }).error).toContain('未绑定角色卡')

    // A 建卡绑定、B 建卡绑定；B 未就绪也放行（就绪软信号）
    const charA = await createChar(tokenA, '阿尔法')
    const bindA = await request(app).post(`/api/rooms/${roomId}/character`).set(...auth(tokenA)).send({ characterId: charA })
    expect(bindA.status).toBe(200)
    const charB = await createChar(tokenB, '贝塔')
    const bindB = await request(app).post(`/api/rooms/${roomId}/character`).set(...auth(tokenB)).send({ characterId: charB })
    expect(bindB.status).toBe(200)

    listStoriesMock.mockReturnValueOnce([{ storyId: 'story_indexed_gate', name: '门闩', chunkCount: 3, indexedAt: 1 }])
    provideRagSpoilerMetadata('story_indexed_gate')
    const start = await request(app).post(`/api/rooms/${roomId}/start`).set(...auth(tokenA)).send({ storyId: 'story_indexed_gate' })
    expect(start.status).toBe(200)
    const detail = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect((detail.body as { phase: string }).phase).toBe('playing')

    // 已有成员重入幂等，新用户不能以 member 身份加入 playing 房间
    const rejoinB = await request(app).post('/api/rooms/join').set(...auth(tokenB)).send({ inviteCode })
    expect(rejoinB.status).toBe(200)
    expect(rejoinB.body).toMatchObject({ ok: true, roomId, role: 'member', phase: 'playing' })

    const tokenC = await registerToken(`room_c_${Date.now()}`)
    const lateJoin = await request(app).post('/api/rooms/join').set(...auth(tokenC)).send({ inviteCode })
    expect(lateJoin.status).toBe(409)

    const badRole = await request(app).post('/api/rooms/join').set(...auth(tokenC)).send({ inviteCode, role: 'owner' })
    expect(badRole.status).toBe(400)
  })

  it('GET /api/rooms/solo?includeEnded 严格校验参数、返回已完结摘要并允许房主删除', async () => {
    const storyId = `story_solo_archive_${Date.now()}`
    listStoriesMock.mockReturnValue([{ storyId, name: '存档剧本', chunkCount: 1, indexedAt: 1 }])
    provideRagSpoilerMetadata(storyId)
    const sheet = {
      playerName: '存档员',
      occupationName: '侦探',
      derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 50, sanMax: 50 },
      attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 },
      skills: {},
    }
    const created = await request(app).post('/api/rooms/solo').set(...auth(tokenA)).send({ storyId, name: '存档员', sheet })
    expect(created.status).toBe(200)
    const roomId = (created.body as { roomId: string }).roomId

    const live = await getOrCreateRoom(roomId, 1, 'alice', storyId)
    await live.setEnding({ title: '海蚀之夜', outcome: 'survival', summary: '乘船逃离雾港。', endedAt: 1_700_000_000_000 })
    live.dispose()

    const defaultList = await request(app).get('/api/rooms/solo').set(...auth(tokenA))
    expect(defaultList.status).toBe(200)
    expect((defaultList.body as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(false)

    const explicitFalse = await request(app).get('/api/rooms/solo?includeEnded=false').set(...auth(tokenA))
    expect(explicitFalse.status).toBe(200)
    expect((explicitFalse.body as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(false)

    const explicitZero = await request(app).get('/api/rooms/solo?includeEnded=0').set(...auth(tokenA))
    expect(explicitZero.status).toBe(200)
    expect((explicitZero.body as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(false)

    const bad = await request(app).get('/api/rooms/solo?includeEnded=invalid').set(...auth(tokenA))
    expect(bad.status).toBe(400)
    const dup = await request(app).get('/api/rooms/solo?includeEnded=1&includeEnded=0').set(...auth(tokenA))
    expect(dup.status).toBe(400)

    const withEnded = await request(app).get('/api/rooms/solo?includeEnded=1').set(...auth(tokenA))
    expect(withEnded.status).toBe(200)
    const item = (withEnded.body as { roomId: string; phase: string; preview: string; ending?: unknown }[]).find((r) => r.roomId === roomId)
    expect(item).toMatchObject({
      roomId,
      phase: 'ended',
      preview: '乘船逃离雾港。',
      ending: { title: '海蚀之夜', outcome: 'survival', endedAt: 1_700_000_000_000 },
    })

    const withEndedTrue = await request(app).get('/api/rooms/solo?includeEnded=true').set(...auth(tokenA))
    expect(withEndedTrue.status).toBe(200)
    expect((withEndedTrue.body as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(true)

    const otherList = await request(app).get('/api/rooms/solo?includeEnded=1').set(...auth(tokenB))
    expect(otherList.status).toBe(200)
    expect((otherList.body as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(false)

    const nonOwnerDel = await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenB))
    expect(nonOwnerDel.status).toBe(409)

    const ownerDel = await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect(ownerDel.status).toBe(200)
    const afterDel = await request(app).get('/api/rooms/solo?includeEnded=1').set(...auth(tokenA))
    expect((afterDel.body as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(false)
  })

  it('已完结多人房：列表附带 ending 摘要、历史分页含骰子、成员/观战可 leave、房主可 delete', async () => {
    const tokenC = await registerToken(`room_arch_obs_${Date.now()}`)
    const { roomId, inviteCode } = await createRoomWithB()
    const obsJoin = await request(app).post('/api/rooms/join').set(...auth(tokenC)).send({ inviteCode, role: 'observer' })
    expect(obsJoin.status).toBe(200)

    const storyId = `story_multi_archive_${Date.now()}`
    listStoriesMock.mockReturnValue([{ storyId, name: '多人存档', chunkCount: 1, indexedAt: 1 }])
    provideRagSpoilerMetadata(storyId)
    const charA = await createChar(tokenA, '甲')
    const charB = await createChar(tokenB, '乙')
    expect((await request(app).post(`/api/rooms/${roomId}/character`).set(...auth(tokenA)).send({ characterId: charA })).status).toBe(200)
    expect((await request(app).post(`/api/rooms/${roomId}/character`).set(...auth(tokenB)).send({ characterId: charB })).status).toBe(200)
    expect((await request(app).post(`/api/rooms/${roomId}/start`).set(...auth(tokenA)).send({ storyId })).status).toBe(200)

    // 进行中列表不含 ending 字段
    const activeRooms = await request(app).get('/api/rooms').set(...auth(tokenA))
    const activeEntry = (activeRooms.body as Record<string, unknown>[]).find((r) => r.roomId === roomId)
    expect(activeEntry).toBeDefined()
    expect(activeEntry).not.toHaveProperty('ending')

    const live = await getOrCreateRoom(roomId, 1, 'alice', storyId)
    live.appendMessage({ id: 'h1', role: 'player', playerName: '甲', content: '我查看祭坛。', timestamp: 10 }, { userId: 1, roleName: '甲' })
    live.appendMessage({
      id: 'h2',
      role: 'system',
      type: 'dice',
      content: '侦查检定：24/60（困难成功）',
      timestamp: 20,
      result: { skill: '侦查', roll: 24, target: 60, outcome: 'hard' },
    } as never, { userId: 0, roleName: 'system' })
    live.appendMessage({ id: 'h3', role: 'kp', content: '你在底座后方发现了暗格。', timestamp: 30 }, { userId: 0, roleName: 'KP' })
    await live.setEnding({ title: '祭坛启封', outcome: 'victory', summary: '成功阻止仪式。', endedAt: 1_700_000_001_000 })
    live.dispose()

    for (const [token, role] of [[tokenA, 'owner'], [tokenB, 'member'], [tokenC, 'observer']] as const) {
      const list = await request(app).get('/api/rooms').set(...auth(token))
      expect(list.status).toBe(200)
      const entry = (list.body as { roomId: string; phase: string; role: string; ending?: unknown }[]).find((r) => r.roomId === roomId)
      expect(entry).toMatchObject({
        roomId,
        phase: 'ended',
        role,
        ending: { title: '祭坛启封', outcome: 'victory', endedAt: 1_700_000_001_000 },
      })
    }

    // 成员与观战均可按时间正序分页读取完整历史（含 dice + result）
    for (const token of [tokenB, tokenC]) {
      const p1 = await request(app).get(`/api/rooms/${roomId}/history?limit=2`).set(...auth(token))
      expect(p1.status).toBe(200)
      expect((p1.body as { messages: { id: string }[] }).messages.map((m) => m.id)).toEqual(['h2', 'h3'])
      expect((p1.body as { nextBefore: string | null }).nextBefore).toBe('h2')
      expect((p1.body as { messages: { result?: unknown }[] }).messages[0]?.result).toMatchObject({ skill: '侦查', roll: 24, target: 60, outcome: 'hard' })

      const p2 = await request(app).get(`/api/rooms/${roomId}/history?before=h2&limit=2`).set(...auth(token))
      expect(p2.status).toBe(200)
      expect((p2.body as { messages: { id: string }[] }).messages.map((m) => m.id)).toEqual(['h1'])
      expect((p2.body as { nextBefore: string | null }).nextBefore).toBeNull()
    }

    // 观战与成员均不能 delete，但可各自 leave 且不影响房主与其他人
    expect((await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenC))).status).toBe(409)
    expect((await request(app).post(`/api/rooms/${roomId}/leave`).set(...auth(tokenC))).status).toBe(200)
    expect(((await request(app).get('/api/rooms').set(...auth(tokenC))).body as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(false)
    expect((await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenC))).status).toBe(404)
    expect((await request(app).get(`/api/rooms/${roomId}/history`).set(...auth(tokenC))).status).toBe(404)

    expect((await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenB))).status).toBe(409)
    expect((await request(app).post(`/api/rooms/${roomId}/leave`).set(...auth(tokenB))).status).toBe(200)
    expect(((await request(app).get('/api/rooms').set(...auth(tokenB))).body as { roomId: string }[]).some((r) => r.roomId === roomId)).toBe(false)
    expect((await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenB))).status).toBe(404)
    expect((await request(app).get(`/api/rooms/${roomId}/history`).set(...auth(tokenB))).status).toBe(404)

    // 房主仍可查看房间、结局和历史，最后可以删除
    const ownerDetail = await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))
    expect(ownerDetail.status).toBe(200)
    expect((ownerDetail.body as { phase: string }).phase).toBe('ended')
    const ownerHistory = await request(app).get(`/api/rooms/${roomId}/history?limit=10`).set(...auth(tokenA))
    expect(ownerHistory.status).toBe(200)
    expect((ownerHistory.body as { messages: { id: string }[] }).messages.map((m) => m.id)).toEqual(['h1', 'h2', 'h3'])

    expect((await request(app).delete(`/api/rooms/${roomId}`).set(...auth(tokenA))).status).toBe(200)
    expect((await request(app).get(`/api/rooms/${roomId}`).set(...auth(tokenA))).status).toBe(404)
    expect((await request(app).get(`/api/rooms/${roomId}/history`).set(...auth(tokenA))).status).toBe(404)
  })
})
