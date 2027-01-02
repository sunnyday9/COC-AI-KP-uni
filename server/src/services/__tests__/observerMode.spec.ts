import { once } from 'node:events'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { WebSocket } from 'ws'
import { MAX_ROOM_OBSERVERS, parseJoinRoomRole, roleCapabilities } from '../../../../shared/constants/roomRoles.js'
import { getDb } from '../../db/index.js'
import { signToken } from '../../middleware/auth.js'
import { GAPS_VERSION } from '../../rag/dossier/coverageGaps.js'
import { createWsServer } from '../../ws/index.js'
import {
  _clearRoomRegistryForTests,
  bindRoomCharacter,
  createRoom,
  createSoloRoom,
  endRoom,
  getOrCreateRoom,
  getRoomDetail,
  handleOwnerWsDisconnect,
  joinRoomByInviteCode,
  kickRoomMember,
  leaveRoomAsMember,
  listRoomsForUser,
  setMemberReady,
  startRoom,
  transferOwnership,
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

const suite = `obs_${Date.now()}`
let seedSeq = 0

function seedUser(tag: string): number {
  const id = 86000 + ((Date.now() % 1000) * 100 + seedSeq++)
  getDb().prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', ?)`).run(id, `${suite}_${tag}`, Date.now())
  return id
}

function seedChar(userId: number, tag: string): string {
  const id = `char_${suite}_${tag}_${seedSeq++}`
  getDb().prepare(`INSERT OR IGNORE INTO characters (id, user_id, name, sheet, updated_at) VALUES (?, ?, ?, '{}', ?)`).run(id, userId, `卡_${tag}`, Date.now())
  return id
}

function providePlayableStory(storyId: string): void {
  listStoriesMock.mockReturnValue([{ storyId, name: '测试剧本', chunkCount: 1, indexedAt: 1 }])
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

async function createStartedMultiRoom(tag: string) {
  const storyId = `story_${tag}`
  providePlayableStory(storyId)
  const owner = seedUser(`${tag}_owner`)
  const created = await createRoom(owner, null)
  const charId = seedChar(owner, `${tag}_owner_char`)
  expect((await bindRoomCharacter(owner, created.roomId, charId)).ok).toBe(true)
  expect((await startRoom(owner, created.roomId, storyId)).ok).toBe(true)
  return { owner, roomId: created.roomId, inviteCode: created.inviteCode, storyId }
}

beforeEach(() => {
  listStoriesMock.mockReset().mockReturnValue([])
  listDossiersMock.mockReset().mockResolvedValue([])
  loadDossierMock.mockReset().mockResolvedValue(null)
  loadGapsMock.mockReset().mockResolvedValue(null)
})

afterEach(() => {
  _clearRoomRegistryForTests()
})

describe('roomRoles helpers', () => {
  it('defaults blank join roles to member and rejects unknown roles', () => {
    expect(parseJoinRoomRole(undefined)).toBe('member')
    expect(parseJoinRoomRole(null)).toBe('member')
    expect(parseJoinRoomRole('')).toBe('member')
    expect(parseJoinRoomRole('member')).toBe('member')
    expect(parseJoinRoomRole('observer')).toBe('observer')
    expect(parseJoinRoomRole('owner')).toBeNull()
    expect(parseJoinRoomRole('admin')).toBeNull()
  })

  it('encodes observer read-only and kickable capabilities', () => {
    expect(roleCapabilities('observer')).toEqual({
      canChat: false,
      canBindCharacter: false,
      canToggleReady: false,
      requiresCharacterToStart: false,
      canInheritOwnership: false,
      canBeKicked: true,
    })
  })
})

describe('observer join lifecycle and limits', () => {
  it('allows observer join in lobby and playing, includes role in listRoomsForUser, and allows unbound observer on start', async () => {
    const storyId = `story_obs_lobby_${Date.now()}`
    providePlayableStory(storyId)
    const owner = seedUser('lobby_owner')
    const observerLobby = seedUser('lobby_obs')
    const observerPlaying = seedUser('playing_obs')
    const created = await createRoom(owner, null)

    const joinedLobby = await joinRoomByInviteCode(observerLobby, created.inviteCode, 'observer')
    expect(joinedLobby).toEqual({ ok: true, roomId: created.roomId, role: 'observer', phase: 'lobby' })

    const ownerRooms = await listRoomsForUser(owner)
    expect(ownerRooms.find((r) => r.roomId === created.roomId)?.role).toBe('owner')
    const obsRooms = await listRoomsForUser(observerLobby)
    expect(obsRooms.find((r) => r.roomId === created.roomId)?.role).toBe('observer')

    expect((await bindRoomCharacter(owner, created.roomId, seedChar(owner, 'owner_c'))).ok).toBe(true)
    const started = await startRoom(owner, created.roomId, storyId)
    expect(started.ok).toBe(true)

    const joinedPlaying = await joinRoomByInviteCode(observerPlaying, created.inviteCode, 'observer')
    expect(joinedPlaying).toEqual({ ok: true, roomId: created.roomId, role: 'observer', phase: 'playing' })
  })

  it('rejects observer join for solo rooms (not-found) and ended rooms (conflict)', async () => {
    const storyId = `story_solo_obs_${Date.now()}`
    providePlayableStory(storyId)
    const soloOwner = seedUser('solo_owner')
    const observer = seedUser('solo_obs')
    const solo = await createSoloRoom(soloOwner, {
      storyId,
      name: '单人调查员',
      sheet: { derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 50, sanMax: 50 } },
    })
    expect(solo.ok).toBe(true)
    if (!solo.ok) return

    expect(await joinRoomByInviteCode(observer, solo.inviteCode, 'observer')).toMatchObject({ ok: false, reason: 'not-found' })

    const multi = await createStartedMultiRoom('ended_obs')
    expect((await endRoom(multi.owner, multi.roomId)).ok).toBe(true)
    expect(await joinRoomByInviteCode(observer, multi.inviteCode, 'observer')).toMatchObject({ ok: false, reason: 'conflict' })
  })

  it('returns existing role idempotently on re-join without mutating role', async () => {
    const { roomId, inviteCode } = await createStartedMultiRoom('idem')
    const member = seedUser('idem_member')
    const observer = seedUser('idem_obs')
    const lobby = await createRoom(seedUser('idem_owner'), null)

    expect(await joinRoomByInviteCode(member, lobby.inviteCode, 'member')).toMatchObject({ ok: true, role: 'member' })
    expect(await joinRoomByInviteCode(member, lobby.inviteCode, 'observer')).toMatchObject({ ok: true, role: 'member' })

    expect(await joinRoomByInviteCode(observer, inviteCode, 'observer')).toMatchObject({ ok: true, roomId, role: 'observer', phase: 'playing' })
    expect(await joinRoomByInviteCode(observer, inviteCode, 'member')).toMatchObject({ ok: true, roomId, role: 'observer', phase: 'playing' })
  })

  it(`enforces MAX_ROOM_OBSERVERS (${MAX_ROOM_OBSERVERS})`, async () => {
    const { inviteCode } = await createStartedMultiRoom('cap')
    for (let i = 0; i < MAX_ROOM_OBSERVERS; i++) {
      const obs = seedUser(`cap_obs_${i}`)
      expect(await joinRoomByInviteCode(obs, inviteCode, 'observer')).toMatchObject({ ok: true, role: 'observer' })
    }
    const overflow = seedUser('cap_obs_overflow')
    expect(await joinRoomByInviteCode(overflow, inviteCode, 'observer')).toMatchObject({ ok: false, reason: 'conflict' })
  })
})

describe('observer read-only restrictions and governance', () => {
  it('rejects bind, ready, chat, submitPlayerChat, retryKpTurn, and transferOwnership for observers while allowing kick and leave', async () => {
    const owner = seedUser('gov_owner')
    const observer = seedUser('gov_obs')
    const otherObserver = seedUser('gov_obs_2')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(observer, created.inviteCode, 'observer')
    await joinRoomByInviteCode(otherObserver, created.inviteCode, 'observer')

    const obsChar = seedChar(observer, 'obs_char')
    expect(await bindRoomCharacter(observer, created.roomId, obsChar)).toMatchObject({ ok: false, reason: 'conflict' })
    expect(await setMemberReady(observer, created.roomId, true)).toMatchObject({ ok: false, reason: 'conflict' })
    expect(await transferOwnership(owner, created.roomId, observer)).toMatchObject({ ok: false, reason: 'conflict' })

    const room = await getOrCreateRoom(created.roomId, owner, 'gov_owner')
    expect(await room.queuePlayerChat(observer, 'with id', 'obs_act_1')).toMatchObject({
      status: 'rejected',
      code: 'observer_read_only',
    })
    expect(await room.queuePlayerChat(observer, 'without id')).toMatchObject({
      status: 'rejected',
      code: 'observer_read_only',
    })
    expect(await room.submitPlayerChat(observer, 'fallback')).toBe(false)
    expect(await room.retryKpTurn(observer)).toBe(false)
    expect(room.getMessages()).toHaveLength(0)

    expect((await kickRoomMember(owner, created.roomId, observer)).ok).toBe(true)
    expect((await leaveRoomAsMember(otherObserver, created.roomId)).ok).toBe(true)
    const detail = await getRoomDetail(owner, created.roomId)
    expect(detail.ok).toBe(true)
    if (detail.ok) expect((detail.detail.members as unknown[])).toHaveLength(1)
  })

  it('skips earlier-joined observers during owner succession and dissolves when only observers remain', async () => {
    const owner = seedUser('succ_owner')
    const earlyObserver = seedUser('succ_obs')
    const playableMember = seedUser('succ_member')
    const created = await createRoom(owner, null)
    await joinRoomByInviteCode(earlyObserver, created.inviteCode, 'observer')
    await joinRoomByInviteCode(playableMember, created.inviteCode, 'member')

    expect((await leaveRoomAsMember(owner, created.roomId)).ok).toBe(true)
    const afterHandoff = await getRoomDetail(playableMember, created.roomId)
    expect(afterHandoff).toMatchObject({ ok: true, detail: { ownerId: playableMember } })
    const obsDetail = await getRoomDetail(earlyObserver, created.roomId)
    expect(obsDetail.ok).toBe(true)

    expect((await leaveRoomAsMember(playableMember, created.roomId)).ok).toBe(true)
    expect(await getRoomDetail(earlyObserver, created.roomId)).toMatchObject({ ok: false, reason: 'not-found' })
  })

  it('notifies subscribed direct-mode observer sockets with removedReason=dissolved when the last playable owner disconnects', async () => {
    const { owner, roomId, inviteCode } = await createStartedMultiRoom('ws_dissolve')
    const observer = seedUser('ws_dissolve_obs')
    expect(await joinRoomByInviteCode(observer, inviteCode, 'observer')).toMatchObject({ ok: true, role: 'observer' })

    const server = createServer()
    const wss = createWsServer(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const { port } = server.address() as AddressInfo

    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${signToken(observer)}`)
    const frames: Record<string, unknown>[] = []
    try {
      await once(ws, 'open')
      const joined = new Promise<Record<string, unknown>>((resolve) => {
        ws.on('message', (data) => {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>
          frames.push(frame)
          if (frame.type === 'room:state') resolve(frame)
        })
      })
      ws.send(JSON.stringify({ type: 'room:join', roomId }))
      await joined

      const dissolved = new Promise<Record<string, unknown>>((resolve) => {
        const hit = frames.find((f) => f.type === 'room:error' && f.removedReason === 'dissolved')
        if (hit) return resolve(hit)
        ws.on('message', (data) => {
          const frame = JSON.parse(data.toString()) as Record<string, unknown>
          if (frame.type === 'room:error' && frame.removedReason === 'dissolved') resolve(frame)
        })
      })
      await handleOwnerWsDisconnect(roomId, owner)
      const frame = await dissolved
      expect(frame).toMatchObject({ type: 'room:error', roomId, removedReason: 'dissolved' })
      expect(await getRoomDetail(observer, roomId)).toMatchObject({ ok: false, reason: 'not-found' })
    } finally {
      for (const peer of wss.clients) peer.terminate()
      wss.close()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
