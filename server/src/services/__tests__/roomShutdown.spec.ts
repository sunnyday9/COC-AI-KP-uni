import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../../db/index.js'

vi.mock('../../config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config.js')>(),
  ROOM_WORKER_FAILOVER_ENABLED: true,
}))

vi.mock('../settingsService.js', () => ({
  getAiSetupIssue: () => null,
  getAiConfig: () => ({}),
}))

vi.mock('../kpTurnService.js', () => ({
  runKpTurn: vi.fn(async (
    _userId: number,
    _body: unknown,
    turn: { handlers: { onEnd: (result: unknown) => void } },
  ) => {
    turn.handlers.onEnd({
      content: 'KP 回复已完成',
      displayMessages: [],
      toolCalls: [],
      worldDeltas: { cluesAdded: [] },
      characterSheet: null,
    })
  }),
}))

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

vi.mock('../roomMemory.js', () => ({
  extractMemoryPoints: vi.fn(async () => []),
  summarizeLongTerm: vi.fn(async () => ''),
}))

import * as kpTurnService from '../kpTurnService.js'
import * as roomServiceModule from '../roomService.js'
import * as roomStorage from '../roomStorage.js'

const {
  _clearRoomRegistryForTests,
  joinRoom,
  releaseIdleRoomLeases,
} = roomServiceModule

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((next) => { resolve = next })
  return { promise, resolve }
}

function seedRoomRow(roomId: string, ownerId: number, inviteCode: string, state: Record<string, unknown>) {
  getDb().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', 1)")
    .run(ownerId, `user_${ownerId}`)
  getDb().prepare(
    "INSERT OR REPLACE INTO rooms (room_id, owner_id, invite_code, kind, phase, state, version, updated_at, created_at) VALUES (?, ?, ?, 'multi', 'playing', ?, 0, 1, 1)",
  ).run(roomId, ownerId, inviteCode, JSON.stringify(state))
  getDb().prepare("INSERT OR REPLACE INTO room_members (room_id, user_id, role, character_id) VALUES (?, ?, 'owner', NULL)")
    .run(roomId, ownerId)
  vi.spyOn(roomStorage, 'getRoomRow').mockResolvedValue({
    room_id: roomId,
    owner_id: ownerId,
    invite_code: inviteCode,
    story_id: null,
    story_owner_id: null,
    kind: 'multi',
    phase: 'playing',
    state: JSON.stringify(state),
    created_at: 1,
    transcript_archived: true,
  })
}

describe('worker shutdown lease drain (#126)', () => {
  beforeEach(() => {
    _clearRoomRegistryForTests()
    vi.clearAllMocks()
    vi.stubEnv('MOCK_AI', '1')
  })

  afterEach(() => {
    _clearRoomRegistryForTests()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('drains an active flushTurn cleanly before releasing its worker lease on shutdown', async () => {
    const started = deferred()
    const hold = deferred()
    vi.mocked(kpTurnService.runKpTurn).mockImplementationOnce(async (_userId, _body, turn) => {
      started.resolve()
      await hold.promise
      turn.handlers.onEnd({
        content: 'KP 在停机排空期间完成落库',
        displayMessages: [],
        toolCalls: [],
        worldDeltas: { cluesAdded: [] },
        characterSheet: null,
      })
    })

    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '1' })
    const releaseSpy = vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    seedRoomRow('room_drain_flushing', 1, 'DRAIN1', { hasNarrative: true, turnWindowMs: 0 })

    const room = await joinRoom('room_drain_flushing', 1, 'alice')
    expect(room?.workerLease).toEqual({ epoch: '1' })
    room!.bufferPlayerChat('alice', '敲击石门', null, 1)

    await started.promise

    const drainFn = releaseIdleRoomLeases as unknown as (drainMs?: number) => Promise<number>
    const draining = drainFn(2_000)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(releaseSpy).not.toHaveBeenCalled()

    hold.resolve()
    const released = await draining
    expect(released).toBe(1)
    expect(releaseSpy).toHaveBeenCalledWith('room_drain_flushing', { epoch: '1' })
  })

  it('aborts an overlong flushTurn after drainMs and releases its lease without hanging', async () => {
    const started = deferred()
    let sawAbort = false
    vi.mocked(kpTurnService.runKpTurn).mockImplementationOnce(async (_userId, _body, turn) => {
      started.resolve()
      await new Promise<void>((resolve) => {
        const signal = (turn as { execution?: { signal: AbortSignal } }).execution?.signal
        if (signal?.aborted) {
          sawAbort = true
          resolve()
          return
        }
        signal?.addEventListener('abort', () => {
          sawAbort = true
          resolve()
        }, { once: true })
      })
    })

    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '3' })
    const releaseSpy = vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    seedRoomRow('room_drain_hung', 3, 'DRAIN3', { hasNarrative: true, turnWindowMs: 0 })

    const room = await joinRoom('room_drain_hung', 3, 'carol')
    expect(room?.workerLease).toEqual({ epoch: '3' })
    room!.bufferPlayerChat('carol', '凝视黑雾', null, 3)

    await started.promise

    const drainFn = releaseIdleRoomLeases as unknown as (drainMs?: number) => Promise<number>
    const released = await drainFn(60)
    expect(released).toBe(1)
    expect(sawAbort).toBe(true)
    expect(releaseSpy).toHaveBeenCalledWith('room_drain_hung', { epoch: '3' })
  })

  it('releases the worker lease immediately on shutdown when a room is only waiting in a buffered turn window', async () => {
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '2' })
    const releaseSpy = vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    const snapshotSpy = vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    seedRoomRow('room_drain_buffered', 2, 'DRAIN2', { hasNarrative: true, turnWindowMs: 5_000 })

    const room = await joinRoom('room_drain_buffered', 2, 'bob')
    expect(room?.workerLease).toEqual({ epoch: '2' })
    await room!.queuePlayerChat(2, '先观察窗外', 'buffered-turn-act-1')

    const drainFn = releaseIdleRoomLeases as unknown as (drainMs?: number) => Promise<number>
    const released = await drainFn(2_000)

    expect(released).toBe(1)
    expect(releaseSpy).toHaveBeenCalledWith('room_drain_buffered', { epoch: '2' })
    expect(kpTurnService.runKpTurn).not.toHaveBeenCalled()
    expect(snapshotSpy).toHaveBeenCalledTimes(1)
    const saved = JSON.parse(snapshotSpy.mock.calls[0]![1]) as { pendingTurnMessages?: { content: string; actionId?: string }[] }
    expect(saved.pendingTurnMessages).toMatchObject([{ content: '先观察窗外', actionId: 'buffered-turn-act-1' }])
  })

  it('drains an active opening turn cleanly before releasing its worker lease on shutdown', async () => {
    const started = deferred()
    const hold = deferred()
    vi.mocked(kpTurnService.runKpTurn).mockImplementationOnce(async (_userId, _body, turn) => {
      started.resolve()
      await hold.promise
      turn.handlers.onEnd({
        content: '开场旁白已完成',
        displayMessages: [],
        toolCalls: [],
        worldDeltas: { cluesAdded: [] },
        characterSheet: null,
      })
    })

    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '4' })
    const releaseSpy = vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    seedRoomRow('room_drain_opening', 4, 'DRAIN4', { openingRequired: true, hasNarrative: false, turnWindowMs: 0 })

    const room = await joinRoom('room_drain_opening', 4, 'dave')
    expect(room?.workerLease).toEqual({ epoch: '4' })
    await started.promise

    const drainFn = releaseIdleRoomLeases as unknown as (drainMs?: number) => Promise<number>
    const draining = drainFn(2_000)
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(releaseSpy).not.toHaveBeenCalled()

    hold.resolve()
    expect(await draining).toBe(1)
    expect(releaseSpy).toHaveBeenCalledWith('room_drain_opening', { epoch: '4' })
  })

  it('releases a room lease materialized while shutdown drain is already in progress', async () => {
    const claimStarted = deferred()
    const allowClaim = deferred()
    vi.spyOn(roomStorage, 'claimRoomLease').mockImplementationOnce(async () => {
      claimStarted.resolve()
      await allowClaim.promise
      return { epoch: '5' }
    })
    const releaseSpy = vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    seedRoomRow('room_drain_race', 5, 'DRAIN5', { hasNarrative: true, turnWindowMs: 0 })

    const joining = joinRoom('room_drain_race', 5, 'erin').catch(() => null)
    await claimStarted.promise

    const drainFn = releaseIdleRoomLeases as unknown as (drainMs?: number) => Promise<number>
    const draining = drainFn(1_000)
    await new Promise((resolve) => setTimeout(resolve, 20))
    allowClaim.resolve()

    await Promise.all([joining, draining])
    expect(releaseSpy).toHaveBeenCalledWith('room_drain_race', { epoch: '5' })
    expect(roomServiceModule.getRoom('room_drain_race')).toBeNull()
  })
})
