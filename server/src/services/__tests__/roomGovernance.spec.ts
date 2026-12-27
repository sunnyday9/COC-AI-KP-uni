/**
 * 等待室治理领域测试（ADR-0005 / T1）— ready/leave/kick/transfer/门闩/phase gate/锁房 join/断线转让。
 *
 * 领域方法缝（roomService 导出），node:sqlite 临时库（test/setup.ts 每 worker 独立 DATA_DIR），
 * 直接查 room_members 表断言 ready/role 列语义——治理是纯服务端状态机，wire/事件广播语义由
 * room_meta 事件（supertest 集成测试）覆盖，此处不重复。
 * ragService.listStories 用 vi.mock 桩（开局门闩的「已索引」判定来源）——不触真实索引文件。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../../db/index.js'
import { GAPS_VERSION } from '../../rag/dossier/coverageGaps.js'
import {
  _clearRoomRegistryForTests,
  bindRoomCharacter,
  createRoom,
  getRoom,
  getRoomDetail,
  getOrCreateRoom,
  handleOwnerWsDisconnect,
  joinRoomByInviteCode,
  kickRoomMember,
  leaveRoomAsMember,
  leaveRoomAsOwner,
  setMemberReady,
  startRoom,
  transferOwnership,
  type RoomService,
} from '../roomService.js'

const listStoriesMock = vi.hoisted(() => vi.fn())
vi.mock('../ragService.js', () => ({ listStories: listStoriesMock }))

const listDossiersMock = vi.hoisted(() => vi.fn())
const loadDossierMock = vi.hoisted(() => vi.fn())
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

const loadGapsMock = vi.hoisted(() => vi.fn())
vi.mock('../../rag/dossier/coverageGaps.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../rag/dossier/coverageGaps.js')>()
  return { ...actual, loadGaps: loadGapsMock }
})

const suite = `gov_${Date.now()}`

/** 每用例独立用户与房间（成员/角色状态隔离）。 */
let seedSeq = 0

function seedUser(tag: string): number {
  const id = 70000 + ((Date.now() % 1000) * 1000 + seedSeq++)
  getDb().prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', ?)`).run(id, `${suite}_${tag}`, Date.now())
  return id
}

function seedChar(userId: number, tag: string): string {
  const id = `char_${suite}_${tag}`
  getDb().prepare(`INSERT OR IGNORE INTO characters (id, user_id, name, sheet, updated_at) VALUES (?, ?, ?, '{}', ?)`).run(id, userId, `卡_${tag}`, Date.now())
  return id
}

/** Keep gate-positive governance cases aligned with rag's required truth reveal anchor. */
function provideRagSpoilerMetadata(storyId: string): void {
  listDossiersMock.mockResolvedValue([{
    scriptId: storyId,
    name: 'x',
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

beforeEach(() => {
  listStoriesMock.mockReturnValue([])
  listDossiersMock.mockReset().mockResolvedValue([])
  loadDossierMock.mockReset().mockResolvedValue(null)
  loadGapsMock.mockReset().mockResolvedValue(null)
})

function memberRow(roomId: string, userId: number): { role: string; character_id: string | null; ready: number } {
  return getDb().prepare(`SELECT role, character_id, ready FROM room_members WHERE room_id = ? AND user_id = ?`).get(roomId, userId) as {
    role: string
    character_id: string | null
    ready: number
  }
}

afterEach(() => {
  _clearRoomRegistryForTests()
})

describe('ready（就绪软信号，room_members.ready 列）', () => {
  let roomId: string
  let owner: number
  let memberA: number

  beforeEach(async () => {
    listStoriesMock.mockReturnValue([])
    owner = seedUser('ready_owner')
    memberA = seedUser('ready_a')
    const created = await createRoom(owner, null)
    roomId = created.roomId
    await joinRoomByInviteCode(memberA, created.inviteCode)
  })

  it('成员就绪 → ready=1；取消 → 0', async () => {
    expect((await setMemberReady(memberA, roomId, true)).ok).toBe(true)
    expect(memberRow(roomId, memberA).ready).toBe(1)
    expect((await setMemberReady(memberA, roomId, false)).ok).toBe(true)
    expect(memberRow(roomId, memberA).ready).toBe(0)
  })

  it('owner 设置就绪 → not-owner 拒绝（owner 无 ready 语义，role 列不动）', async () => {
    const res = await setMemberReady(owner, roomId, true)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('not-owner')
    expect(memberRow(roomId, owner).ready).toBe(0)
  })

  it('非成员设置就绪 → not-found', async () => {
    const res = await setMemberReady(seedUser('ready_out'), roomId, true)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('not-found')
  })
})

describe('大厅角色卡与成员绑定', () => {
  async function lobby(tag: string) {
    const owner = seedUser(tag + '_owner')
    const member = seedUser(tag + '_member')
    const { roomId, inviteCode } = await createRoom(owner, null)
    await joinRoomByInviteCode(member, inviteCode)
    const room = await getOrCreateRoom(roomId, owner, tag)
    const first = seedChar(owner, tag + '_first')
    const second = seedChar(member, tag + '_second')
    expect((await bindRoomCharacter(owner, roomId, first)).ok).toBe(true)
    expect((await bindRoomCharacter(member, roomId, second)).ok).toBe(true)
    await room.persistSnapshot()
    return { room, roomId, owner, member, first, second }
  }

  it.each(['active', 'cold'])('%s 换卡后快照、恢复的房间与开场名单只包含仍绑定的卡', async (mode) => {
    const { roomId, owner, second, first } = await lobby('swap_' + mode)
    if (mode === 'cold') _clearRoomRegistryForTests()
    const next = seedChar(owner, 'next_' + mode)
    expect((await bindRoomCharacter(owner, roomId, next)).ok).toBe(true)
    const saved = await getRoomDetail(owner, roomId)
    expect(saved).toMatchObject({ ok: true, detail: { state: { characters: { [next]: {}, [second]: {} } } } })
    expect(saved).not.toHaveProperty(['detail', 'state', 'characters', first])
    const room = await getOrCreateRoom(roomId, owner, 'owner')
    expect([...room.getCharacters().keys()].sort()).toEqual([next, second].sort())
    expect(room.characterOwnerOf(first)).toBeNull()
    expect(room.characterOwnerOf(next)).toBe(owner)
  })

  it.each(['kick', 'leave', 'owner-leave'])('%s 只移除离房者在大厅的角色卡', async (action) => {
    const { room, roomId, owner, member, first, second } = await lobby('remove_' + action)
    const ownerLeaves = action === 'owner-leave'
    const result = action === 'kick'
      ? await kickRoomMember(owner, roomId, member)
      : await leaveRoomAsMember(ownerLeaves ? owner : member, roomId)
    expect(result.ok).toBe(true)
    const removed = ownerLeaves ? first : second
    expect([...room.getCharacters().keys()]).toEqual([ownerLeaves ? second : first])
    expect(room.characterOwnerOf(removed)).toBeNull()
    const saved = await getRoomDetail(ownerLeaves ? member : owner, roomId)
    expect(saved.ok).toBe(true)
    expect(saved).not.toHaveProperty(['detail', 'state', 'characters', removed])
    expect(getDb().prepare('SELECT id FROM characters WHERE id = ?').get(removed)).toBeDefined()
  })

  it('旧数据中仍有成员绑定同一卡时保留该卡，并更新房内归属', async () => {
    const { room, roomId, owner, member, second } = await lobby('shared')
    getDb().prepare('UPDATE room_members SET character_id = ? WHERE room_id = ? AND user_id = ?')
      .run(second, roomId, owner)
    expect((await leaveRoomAsMember(member, roomId)).ok).toBe(true)
    expect(room.getCharacter(second)).not.toBeNull()
    expect(room.characterOwnerOf(second)).toBe(owner)
    expect(await getRoomDetail(owner, roomId)).toHaveProperty(['detail', 'state', 'characters', second])
  })

  it('局中退房保留调查员和已写入的状态', async () => {
    const { room, roomId, member, second } = await lobby('playing')
    room.setPhase('playing')
    room.patchCharacter(second, { hasMajorWound: true })
    await room.persistSnapshot()
    expect((await leaveRoomAsMember(member, roomId)).ok).toBe(true)
    expect(room.getCharacter(second)).toMatchObject({ hasMajorWound: true })
  })
})

describe('leave（成员主动离开）', () => {
  it('成员 leave → 删行 + 房间存活；owner leave → 转让给最早成员', async () => {
    const owner = seedUser('lv_owner')
    const memberA = seedUser('lv_a')
    const memberB = seedUser('lv_b')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)
    await joinRoomByInviteCode(memberB, created.inviteCode)

    const left = await leaveRoomAsMember(memberA, created.roomId)
    expect(left.ok).toBe(true)
    expect(getDb().prepare(`SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?`).get(created.roomId, memberA)).toBeUndefined()
    expect(getDb().prepare(`SELECT owner_id FROM rooms WHERE room_id = ?`).get(created.roomId)).toMatchObject({ owner_id: owner })

    // owner 离开（有成员）→ 转让给最早成员（rowid 序 = 先加入者 memberB）
    const ownerLeft = await leaveRoomAsMember(owner, created.roomId)
    expect(ownerLeft.ok).toBe(true)
    expect(getDb().prepare(`SELECT owner_id FROM rooms WHERE room_id = ?`).get(created.roomId)).toMatchObject({ owner_id: memberB })
    expect(memberRow(created.roomId, owner)).toBeUndefined()
    expect(memberRow(created.roomId, memberB).role).toBe('owner')
  })

  it('owner leave 且无其他成员 → 房间解散（rooms/room_members 行删除）', async () => {
    const owner = seedUser('lv_solo_owner')
    const created = await createRoom(owner, null)
    const res = await leaveRoomAsOwner(owner, created.roomId)
    expect(res.ok).toBe(true)
    expect(getDb().prepare(`SELECT 1 FROM rooms WHERE room_id = ?`).get(created.roomId)).toBeUndefined()
    expect(getDb().prepare(`SELECT 1 FROM room_members WHERE room_id = ?`).get(created.roomId)).toBeUndefined()
  })

  it('非成员 leave → not-found', async () => {
    const owner = seedUser('lv_owner2')
    const created = await createRoom(owner, null)
    const res = await leaveRoomAsMember(seedUser('lv_out'), created.roomId)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('not-found')
  })
})

describe('kick（房主踢出）', () => {
  it('owner 踢出成员 → 删行；房主不变', async () => {
    const owner = seedUser('kk_owner')
    const memberA = seedUser('kk_a')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)

    const kicked = await kickRoomMember(owner, created.roomId, memberA)
    expect(kicked.ok).toBe(true)
    expect(getDb().prepare(`SELECT 1 FROM room_members WHERE room_id = ? AND user_id = ?`).get(created.roomId, memberA)).toBeUndefined()
    expect(getDb().prepare(`SELECT owner_id FROM rooms WHERE room_id = ?`).get(created.roomId)).toMatchObject({ owner_id: owner })
  })

  it('非 owner 踢出 → not-owner；踢自己 → bad-request；踢非成员 → not-found', async () => {
    const owner = seedUser('kk_owner2')
    const memberA = seedUser('kk_a2')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)

    const forbidden = await kickRoomMember(memberA, created.roomId, owner)
    expect(forbidden.ok).toBe(false)
    if (!forbidden.ok) expect(forbidden.reason).toBe('not-owner')
    const self = await kickRoomMember(owner, created.roomId, owner)
    expect(self.ok).toBe(false)
    if (!self.ok) expect(self.reason).toBe('bad-request')
    const absent = await kickRoomMember(owner, created.roomId, seedUser('kk_out'))
    expect(absent.ok).toBe(false)
    if (!absent.ok) expect(absent.reason).toBe('not-found')
  })
})

describe('房主转让后的剧本来源身份', () => {
  it('直接转让与断线自动继位都保留已选剧本的来源账号', async () => {
    const owner = seedUser('story_source_owner')
    const directSuccessor = seedUser('story_source_direct')
    const autoSuccessor = seedUser('story_source_auto')
    const created = await createRoom(owner, 'story_shared')
    await joinRoomByInviteCode(directSuccessor, created.inviteCode)
    await joinRoomByInviteCode(autoSuccessor, created.inviteCode)

    expect((await transferOwnership(owner, created.roomId, directSuccessor)).ok).toBe(true)
    expect(getDb().prepare('SELECT story_owner_id FROM rooms WHERE room_id = ?').get(created.roomId)).toEqual({ story_owner_id: owner })

    await handleOwnerWsDisconnect(created.roomId, directSuccessor)
    // The original owner remains the earliest member after the direct handoff,
    // so automatic disconnect succession returns ownership to that row.
    expect(getDb().prepare('SELECT owner_id, story_owner_id FROM rooms WHERE room_id = ?').get(created.roomId)).toEqual({ owner_id: owner, story_owner_id: owner })
  })
})

describe('transfer（房主主动转让）', () => {
  it('转让 → rooms.owner_id + 双行 role 翻转；旧 owner 留房降为 member', async () => {
    const owner = seedUser('tr_owner')
    const memberA = seedUser('tr_a')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)

    const transferred = await transferOwnership(owner, created.roomId, memberA)
    expect(transferred.ok).toBe(true)
    expect(getDb().prepare(`SELECT owner_id FROM rooms WHERE room_id = ?`).get(created.roomId)).toMatchObject({ owner_id: memberA })
    expect(memberRow(created.roomId, memberA).role).toBe('owner')
    expect(memberRow(created.roomId, owner).role).toBe('member')
  })

  it('非 owner 转让 → not-owner；转让给自己 → bad-request；转让非成员 → not-found', async () => {
    const owner = seedUser('tr_owner2')
    const memberA = seedUser('tr_a2')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)

    const forbidden = await transferOwnership(memberA, created.roomId, owner)
    expect(forbidden.ok).toBe(false)
    if (!forbidden.ok) expect(forbidden.reason).toBe('not-owner')
    const self = await transferOwnership(owner, created.roomId, owner)
    expect(self.ok).toBe(false)
    if (!self.ok) expect(self.reason).toBe('bad-request')
    const absent = await transferOwnership(owner, created.roomId, seedUser('tr_out'))
    expect(absent.ok).toBe(false)
    if (!absent.ok) expect(absent.reason).toBe('not-found')
  })

  it('转让后活跃实例 owner 跟随 DB（KP/RAG 解析账号 = 现任 owner）', async () => {
    const owner = seedUser('tr_inst_owner')
    const memberA = seedUser('tr_inst_a')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)
    // 物化实例（懒激活先于转让）
    const room = await getOrCreateRoom(created.roomId, owner, 'tr_inst_owner')
    expect((await transferOwnership(owner, created.roomId, memberA)).ok).toBe(true)
    // RoomService.syncFromDb 随 syncActiveRoom 执行 → 实例 owner 已是新 owner
    expect((room as unknown as { ownerId: number }).ownerId).toBe(memberA)
    room.dispose()
  })
})

describe('开局门闩（ADR-0005 start gate）', () => {
  it('缺剧本 / 剧本未索引 / 成员未绑卡 → conflict 带缺项提示', async () => {
    listStoriesMock.mockReturnValue([])
    const owner = seedUser('gate_owner')
    const memberA = seedUser('gate_a')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)

    const noStory = await startRoom(owner, created.roomId, '')
    expect(noStory.ok).toBe(false)
    if (!noStory.ok) expect(noStory.reason).toBe('conflict')

    const notIndexed = await startRoom(owner, created.roomId, 'story_not_indexed')
    expect(notIndexed.ok).toBe(false)
    if (!notIndexed.ok) expect(notIndexed.reason).toBe('conflict')

    // 剧本已索引（mock 返回含该 storyId）但成员未绑卡
    listStoriesMock.mockReturnValue([{ storyId: 'story_gate_x', name: 'x', chunkCount: 1, indexedAt: 1 }])
    provideRagSpoilerMetadata('story_gate_x')
    const unbound = await startRoom(owner, created.roomId, 'story_gate_x')
    expect(unbound.ok).toBe(false)
    if (!unbound.ok) {
      expect(unbound.reason).toBe('conflict')
      expect(unbound.message).toContain('未绑定角色卡')
    }
  })

  it('门闩全过（已索引 + 全员绑卡）→ start 成功 phase=playing；就绪不要求', async () => {
    listStoriesMock.mockReturnValue([{ storyId: 'story_gate_ok', name: 'y', chunkCount: 1, indexedAt: 1 }])
    provideRagSpoilerMetadata('story_gate_ok')
    const owner = seedUser('gate_ok_owner')
    const memberA = seedUser('gate_ok_a')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)

    const charOwner = seedChar(owner, 'ok_owner')
    const charA = seedChar(memberA, 'ok_a')
    expect((await bindRoomCharacter(owner, created.roomId, charOwner)).ok).toBe(true)
    expect((await bindRoomCharacter(memberA, created.roomId, charA)).ok).toBe(true)

    const started = await startRoom(owner, created.roomId, 'story_gate_ok')
    expect(started.ok).toBe(true)
    const row = getDb().prepare(`SELECT phase FROM rooms WHERE room_id = ?`).get(created.roomId) as { phase: string }
    expect(row.phase).toBe('playing')
  })

  it('非房主 start → not-owner', async () => {
    listStoriesMock.mockReturnValue([])
    const owner = seedUser('gate_nowner')
    const memberA = seedUser('gate_nowner_a')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)
    const res = await startRoom(memberA, created.roomId, 'x')
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('not-owner')
  })
})

describe('phase gate（lobby 禁 KP）', () => {
  it('lobby 聊天只广播不入回合缓冲：消息流有玩家消息，无 KP 回合被触发', async () => {
    const owner = seedUser('pg_owner')
    const memberA = seedUser('pg_a')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)
    const room: RoomService = getRoom(created.roomId) ?? await getOrCreateRoom(created.roomId, owner, 'pg_owner')

    let appended = 0
    room.subscribe((ev) => { if (ev.type === 'message_appended') appended += 1 })
    await room.submitPlayerChat(memberA, 'lobby 闲聊')
    expect(appended).toBe(1)
    expect(room.getMessages()).toHaveLength(1)
    // 若 phase gate 失效，turnWindowMs=0（严格排队）会立即 flush → 触碰 LLM（本 spec 未桩）
    // ——不炸即证明 gate 生效；再等一拍确认无后续广播
    await new Promise((r) => setTimeout(r, 30))
    expect(appended).toBe(1)
    room.dispose()
  })
})

describe('playing 锁房（ADR-0005 invite 拒绝）', () => {
  it('playing 后邀请码加入 → conflict；lobby 正常加入', async () => {
    listStoriesMock.mockReturnValue([{ storyId: 'story_lock_z', name: 'z', chunkCount: 1, indexedAt: 1 }])
    provideRagSpoilerMetadata('story_lock_z')
    const owner = seedUser('lock_owner')
    const memberA = seedUser('lock_a')
    const created = await createRoom(owner, null)
    const charOwner = seedChar(owner, 'lock_oc')
    const charA = seedChar(memberA, 'lock_ac')
    await bindRoomCharacter(owner, created.roomId, charOwner)
    await joinRoomByInviteCode(memberA, created.inviteCode)
    await bindRoomCharacter(memberA, created.roomId, charA)
    expect((await startRoom(owner, created.roomId, 'story_lock_z')).ok).toBe(true)

    const res = await joinRoomByInviteCode(seedUser('lock_out'), created.inviteCode)
    expect(res.ok).toBe(false)
    if (!res.ok) expect(res.reason).toBe('conflict')
  })
})

describe('房主 WS 断线转让（handleOwnerWsDisconnect）', () => {
  it('owner 断线（有其他成员）→ 立即转让最早成员', async () => {
    const owner = seedUser('dc_owner')
    const memberA = seedUser('dc_a')
    const memberB = seedUser('dc_b')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(memberA, created.inviteCode)
    await joinRoomByInviteCode(memberB, created.inviteCode)

    await handleOwnerWsDisconnect(created.roomId, owner)
    expect(getDb().prepare(`SELECT owner_id FROM rooms WHERE room_id = ?`).get(created.roomId)).toMatchObject({ owner_id: memberA })
    expect(memberRow(created.roomId, owner).role).toBe('member')
    expect(memberRow(created.roomId, memberA).role).toBe('owner')
  })

  it('owner 断线（无其他成员）→ 解散；非 owner 断线 → 不动房间', async () => {
    const owner = seedUser('dc_owner2')
    const created = await createRoom(owner, null)
    await handleOwnerWsDisconnect(created.roomId, owner)
    expect(getDb().prepare(`SELECT 1 FROM rooms WHERE room_id = ?`).get(created.roomId)).toBeUndefined()

    const owner3 = seedUser('dc_owner3')
    const memberA3 = seedUser('dc_a3')
    const created3 = await createRoom(owner3, null)
    await joinRoomByInviteCode(memberA3, created3.inviteCode)
    await handleOwnerWsDisconnect(created3.roomId, memberA3)
    expect(getDb().prepare(`SELECT owner_id FROM rooms WHERE room_id = ?`).get(created3.roomId)).toMatchObject({ owner_id: owner3 })
  })
})
