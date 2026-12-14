import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../../db/index.js'

const execFileAsync = promisify(execFile)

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
import { executeRoomCommand } from '../roomCommands.js'
import * as roomServiceModule from '../roomService.js'
import * as roomStorage from '../roomStorage.js'
import * as roomStoryRevision from '../roomStoryRevision.js'

const {
  _clearRoomRegistryForTests,
  getRoom,
  joinRoom,
  releaseIdleRoomLeases,
  runPendingRoomRecovery,
} = roomServiceModule

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((next) => { resolve = next })
  return { promise, resolve }
}

function seedRoomRow(
  roomId: string, ownerId: number, inviteCode: string, state: Record<string, unknown>, storyId: string | null = null,
) {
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
    story_id: storyId,
    story_owner_id: storyId ? ownerId : null,
    kind: 'multi',
    phase: 'playing',
    state: JSON.stringify(state),
    created_at: 1,
    transcript_archived: true,
    story_preparation_revision: storyId ? 'rev-1' : null,
    story_source_revision: storyId ? 'src-1' : null,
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

  it('rejects in-flight durable chat and snapshot commands with RoomWorkerBusyError during shutdown drain instead of not_member or room_busy', async () => {
    const started = deferred()
    const hold = deferred()
    vi.mocked(kpTurnService.runKpTurn).mockImplementationOnce(async (_userId, _body, turn) => {
      started.resolve()
      await hold.promise
      turn.handlers.onEnd({
        content: 'done', displayMessages: [], toolCalls: [], worldDeltas: { cluesAdded: [] }, characterSheet: null,
      })
    })
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '6' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    seedRoomRow('room_drain_cmds', 6, 'DRAIN6', { hasNarrative: true, turnWindowMs: 0 })
    const room = await joinRoom('room_drain_cmds', 6, 'frank')
    room!.bufferPlayerChat('frank', 'hold active turn', null, 6)
    await started.promise

    // Test shuttingDown while the room is still registered, before workerShutdownDraining rejects new joins.
    room!.prepareShutdownDrain()
    await expect(
      executeRoomCommand('room_drain_cmds', 6, { name: 'chat', args: ['during prepareShutdownDrain', 'act-drain-1'] }),
    ).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)

    const draining = (releaseIdleRoomLeases as unknown as (drainMs?: number) => Promise<number>)(2_000)
    await expect(
      executeRoomCommand('room_drain_cmds', 6, { name: 'chat', args: ['during workerShutdownDraining', 'act-drain-2'] }),
    ).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)
    await expect(
      executeRoomCommand('room_drain_cmds', 6, { name: 'snapshot', args: [] }),
    ).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)

    hold.resolve()
    await draining
  })

  it('terminates releaseIdleRoomLeases promptly when the registry holds a lease-less room', async () => {
    const repoRoot = fileURLToPath(new URL('../../../../', import.meta.url))
    const script = `
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const dir = mkdtempSync(join(tmpdir(), 'aikp-leaseless-'))
process.env.DATA_DIR = dir
process.env.DEPLOYMENT_MODE = 'local'
process.env.ENABLE_SHARED_ROOMS = '0'
process.env.ENABLE_ROOM_WORKER_FAILOVER = '0'
const { getOrCreateRoom, releaseIdleRoomLeases, _clearRoomRegistryForTests } = await import('./server/src/services/roomService.ts')
const { getDb } = await import('./server/src/db/index.ts')
try {
  await getOrCreateRoom('room-no-lease', 1, 'alice')
  await releaseIdleRoomLeases(100)
  console.log('RETURNED')
} finally {
  _clearRoomRegistryForTests()
  try { getDb().close() } catch {}
  rmSync(dir, { recursive: true, force: true })
}`
    const { stdout } = await execFileAsync(
      process.execPath,
      ['--disable-warning=ExperimentalWarning', '--import', 'tsx', '--input-type=module', '-e', script],
      { cwd: repoRoot, timeout: 2_500 },
    )
    expect(stdout).toContain('RETURNED')
  })

  it('settles runPendingRoomRecovery promptly on signal abort even if claimRoomLease stalls', async () => {
    const stalled = deferred()
    const claimEntered = deferred()
    seedRoomRow('room_rec_hang', 9, 'DRAIN9', { hasNarrative: true, turnWindowMs: 0 })
    vi.spyOn(roomStorage, 'listPendingRoomRecoveries').mockResolvedValue([{ room_id: 'room_rec_hang', owner_id: 9 }])
    vi.spyOn(roomStorage, 'claimRoomLease').mockImplementation(async () => {
      claimEntered.resolve()
      await stalled.promise
      return { epoch: '1' }
    })
    const shutdown = new AbortController()
    const recovery = runPendingRoomRecovery(shutdown.signal)
    await claimEntered.promise
    shutdown.abort()

    const outcome = await Promise.race([
      recovery.then(() => 'settled'),
      new Promise<string>((resolve) => setTimeout(() => resolve('timed_out'), 300)),
    ])
    stalled.resolve()
    await recovery.catch(() => {})
    expect(outcome).toBe('settled')
  })

  it('passes AbortSignal into recovery queries and immediately releases a lease won as shutdown aborts', async () => {
    seedRoomRow('room_rec_race', 10, 'DRAIN10', { hasNarrative: true, turnWindowMs: 0 })
    let listSignal: AbortSignal | undefined
    let claimSignal: AbortSignal | undefined
    const claimEntered = deferred()
    const releaseGate = deferred()

    vi.spyOn(roomStorage, 'listPendingRoomRecoveries').mockImplementation(async (_limit, signal?: AbortSignal) => {
      listSignal = signal
      return [{ room_id: 'room_rec_race', owner_id: 10 }]
    })
    vi.spyOn(roomStorage, 'claimRoomLease').mockImplementation(async (_roomId, _ownerId, signal?: AbortSignal) => {
      claimSignal = signal
      claimEntered.resolve()
      await releaseGate.promise
      return { epoch: '10' }
    })
    const releaseSpy = vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)

    const shutdown = new AbortController()
    const recovery = runPendingRoomRecovery(shutdown.signal)
    try {
      await claimEntered.promise

      expect(listSignal).toBe(shutdown.signal)
      expect(claimSignal).toBe(shutdown.signal)

      shutdown.abort()
      await recovery
      releaseGate.resolve()
      const released = await releaseIdleRoomLeases(1_000)

      expect(released).toBe(0)
      expect(releaseSpy).toHaveBeenCalledWith('room_rec_race', { epoch: '10' })
      expect(getRoom('room_rec_race')).toBeNull()
    } finally {
      shutdown.abort()
      releaseGate.resolve()
      await recovery.catch(() => {})
    }
  })

  it('rejects snapshot and chat with RoomWorkerBusyError during shutdown drain even when capacity is full', async () => {
    vi.stubEnv('ROOM_ACTIVE_INSTANCES', '1')
    const started = deferred()
    const hold = deferred()
    vi.mocked(kpTurnService.runKpTurn).mockImplementationOnce(async (_userId, _body, turn) => {
      started.resolve()
      await hold.promise
      turn.handlers.onEnd({
        content: 'done', displayMessages: [], toolCalls: [], worldDeltas: { cluesAdded: [] }, characterSheet: null,
      })
    })
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '11' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    seedRoomRow('room_cap_a', 11, 'CAPA1', { hasNarrative: true, turnWindowMs: 0 })
    const roomA = await joinRoom('room_cap_a', 11, 'gina')
    roomA!.bufferPlayerChat('gina', 'fill capacity', null, 11)
    await started.promise

    const isMemberEntered = deferred()
    const isMemberGate = deferred()
    let capBCalls = 0
    vi.spyOn(roomStorage, 'isRoomMember').mockImplementation(async (roomId) => {
      if (roomId === 'room_cap_b') {
        capBCalls += 1
        if (capBCalls === 1) isMemberEntered.resolve()
        await isMemberGate.promise
      }
      return true
    })

    const chatCmd = executeRoomCommand('room_cap_b', 11, { name: 'chat', args: ['during cap drain', 'act-cap-chat'] })
    const snapCmd = executeRoomCommand('room_cap_b', 11, { name: 'snapshot', args: [] })
    await isMemberEntered.promise
    const draining = (releaseIdleRoomLeases as unknown as (drainMs?: number) => Promise<number>)(2_000)
    isMemberGate.resolve()

    const [chatSettled, snapSettled] = await Promise.allSettled([chatCmd, snapCmd])
    expect(chatSettled.status).toBe('rejected')
    expect((chatSettled as PromiseRejectedResult).reason).toBeInstanceOf(roomStorage.RoomWorkerBusyError)
    expect(snapSettled.status).toBe('rejected')
    expect((snapSettled as PromiseRejectedResult).reason).toBeInstanceOf(roomStorage.RoomWorkerBusyError)

    hold.resolve()
    await draining
  })

  it('rejects a queued retry command with RoomWorkerBusyError if shutdown drain starts before it executes', async () => {
    const started = deferred()
    const hold = deferred()
    vi.mocked(kpTurnService.runKpTurn).mockImplementationOnce(async (_userId, _body, turn) => {
      started.resolve()
      await hold.promise
      turn.handlers.onEnd({
        content: 'done', displayMessages: [], toolCalls: [], worldDeltas: { cluesAdded: [] }, characterSheet: null,
      })
    })
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '12' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    seedRoomRow('room_retry_drain', 12, 'RTRY1', { kpSetupRequired: true, hasNarrative: true, turnWindowMs: 0 })
    const room = await joinRoom('room_retry_drain', 12, 'henry')
    const blockers = deferred()
    const holdingQueue = room!.enqueue(async () => {
      await blockers.promise
    })

    const queuedRetry = executeRoomCommand('room_retry_drain', 12, { name: 'retry', args: [] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const draining = (releaseIdleRoomLeases as unknown as (drainMs?: number) => Promise<number>)(2_000)
    blockers.resolve()

    await holdingQueue
    await expect(queuedRetry).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)
    hold.resolve()
    await draining
  })

  it('rejects durable chat with RoomLeaseLostError when retired mid-execution before checkpoint commit', async () => {
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '13' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValueOnce(true).mockResolvedValue(false)
    vi.spyOn(roomStorage, 'getRoomMember').mockImplementationOnce(async () => {
      // Peer renewal fails and retires the worker instance while getRoomMember is in flight.
      const active = roomServiceModule.getRoom('room_retire_checkpoint')
      await active?.renewWorkerLease()
      return { user_id: 13, role: 'owner', character_id: null, ready: 0, username: 'alice' }
    })

    seedRoomRow('room_retire_checkpoint', 13, 'RETC1', { hasNarrative: true, turnWindowMs: 0 })
    await joinRoom('room_retire_checkpoint', 13, 'alice')

    await expect(
      executeRoomCommand('room_retire_checkpoint', 13, { name: 'chat', args: ['lost mid-flight', 'act-retire-ckpt'] }),
    ).rejects.toBeInstanceOf(roomStorage.RoomLeaseLostError)
  })

  it('rejects durable chat with RoomWorkerBusyError instead of room_busy when worker retires during post-materialize membership check', async () => {
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '14' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(false)
    let memberCalls = 0
    const origIsMember = roomStorage.isRoomMember.bind(roomStorage)
    vi.spyOn(roomStorage, 'isRoomMember').mockImplementation(async (roomId, userId) => {
      memberCalls += 1
      if (memberCalls === 3 && roomId === 'room_retire_activate') {
        const active = roomServiceModule.getRoom(roomId)
        await active?.renewWorkerLease()
      }
      return origIsMember(roomId, userId)
    })

    seedRoomRow('room_retire_activate', 14, 'RETA1', { hasNarrative: true, turnWindowMs: 0 })

    await expect(
      executeRoomCommand('room_retire_activate', 14, { name: 'chat', args: ['retired during activate', 'act-retire-act'] }),
    ).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)
  })

  it('rejects durable chat with RoomWorkerBusyError when retired mid-loadTurnStory instead of letting AbortError poison the row', async () => {
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '15' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValueOnce(true).mockResolvedValue(false)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)
    vi.spyOn(roomStoryRevision, 'loadRoomStory').mockImplementationOnce(async (_owner, _storyId, _pin, signal) => {
      const active = roomServiceModule.getRoom('room_retire_story')
      await active?.renewWorkerLease()
      signal.throwIfAborted()
      throw new Error('expected lifetime signal abort on retireWorker')
    })

    seedRoomRow('room_retire_story', 15, 'RETS1', {
      hasNarrative: true,
      turnWindowMs: 0,
      storyId: 'story-retire',
      storyRevision: { revision: 'rev-1', sourceRevision: 'src-1' },
    }, 'story-retire')
    await joinRoom('room_retire_story', 15, 'iris')

    await expect(
      executeRoomCommand('room_retire_story', 15, { name: 'chat', args: ['inspect secret door', 'act-retire-story'] }),
    ).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)
  })

  it('rejects chat and snapshot with RoomWorkerBusyError instead of room_busy or not_member when worker capacity is contended or full', async () => {
    vi.stubEnv('ROOM_ACTIVE_INSTANCES', '1')
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '16' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)

    seedRoomRow('room_cap_holder', 16, 'CAPH1', { hasNarrative: true, turnWindowMs: 0 })
    const origIsMember = roomStorage.isRoomMember.bind(roomStorage)
    let raceMemberCalls = 0
    const enteredRace = deferred()
    const releaseRace = deferred()
    vi.spyOn(roomStorage, 'isRoomMember').mockImplementation(async (roomId, userId) => {
      if (roomId === 'room_cap_race') {
        raceMemberCalls += 1
        if (raceMemberCalls === 2) {
          enteredRace.resolve()
          await releaseRace.promise
        }
        return true
      }
      if (roomId === 'room_cap_full') return true
      return origIsMember(roomId, userId)
    })

    const raceChat = executeRoomCommand('room_cap_race', 16, { name: 'chat', args: ['race cap', 'act-cap-race'] })
    await enteredRace.promise

    await joinRoom('room_cap_holder', 16, 'kate')
    releaseRace.resolve()

    await expect(raceChat).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)
    await expect(
      executeRoomCommand('room_cap_full', 16, { name: 'chat', args: ['full cap', 'act-cap-full'] }),
    ).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)
    await expect(
      executeRoomCommand('room_cap_full', 16, { name: 'snapshot', args: [] }),
    ).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)
  })

  it('rejects retry with RoomWorkerBusyError instead of returning true when the worker retires mid-retryKpTurn', async () => {
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '17' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValueOnce(true).mockResolvedValue(false)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    const origIsMember = roomStorage.isRoomMember.bind(roomStorage)
    let trackRetryCalls = false
    let memberCalls = 0
    vi.spyOn(roomStorage, 'isRoomMember').mockImplementation(async (roomId, userId) => {
      if (roomId === 'room_retire_retry' && trackRetryCalls) {
        memberCalls += 1
        if (memberCalls === 3) {
          await roomServiceModule.getRoom(roomId)?.renewWorkerLease()
        }
      }
      return origIsMember(roomId, userId)
    })

    seedRoomRow('room_retire_retry', 17, 'RETR1', {
      hasNarrative: true,
      turnWindowMs: 0,
      kpPauseReason: 'timeout',
      kpRetryAt: 0,
    })
    await joinRoom('room_retire_retry', 17, 'leo')
    trackRetryCalls = true

    await expect(
      executeRoomCommand('room_retire_retry', 17, { name: 'retry', args: [] }),
    ).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)
    expect(memberCalls).toBe(3)
  })

  it('rejects non-member chat with not_member instead of room_busy when another room fills capacity during failover', async () => {
    vi.stubEnv('ROOM_ACTIVE_INSTANCES', '1')
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '18' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)

    seedRoomRow('room_cap_fill_other', 18, 'CAPF1', { hasNarrative: true, turnWindowMs: 0 })
    const origIsMember = roomStorage.isRoomMember.bind(roomStorage)
    let targetMemberCalls = 0
    const enteredJoin = deferred()
    const releaseJoin = deferred()
    vi.spyOn(roomStorage, 'isRoomMember').mockImplementation(async (roomId, userId) => {
      if (roomId === 'room_cap_nonmember') {
        targetMemberCalls += 1
        if (targetMemberCalls === 1) return true
        enteredJoin.resolve()
        await releaseJoin.promise
        return false
      }
      return origIsMember(roomId, userId)
    })

    const chatPromise = executeRoomCommand('room_cap_nonmember', 18, { name: 'chat', args: ['hello', 'act-cap-nm'] })
    await enteredJoin.promise

    await joinRoom('room_cap_fill_other', 18, 'mia')
    releaseJoin.resolve()

    await expect(chatPromise).resolves.toEqual({
      status: 'rejected',
      code: 'not_member',
      error: '你已不在该房间内。',
    })
  })

  it('rejects retry with RoomWorkerBusyError instead of false when the per-room action queue is full', async () => {
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '19' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockResolvedValue(undefined)

    seedRoomRow('room_retry_queue_full', 19, 'RQF19', { hasNarrative: true, turnWindowMs: 0 })
    const room = await joinRoom('room_retry_queue_full', 19, 'nora')
    expect(room).not.toBeNull()

    const gate = deferred()
    const queued: Promise<unknown>[] = []
    for (let index = 0; index < 32; index++) {
      const task = room!.enqueueClientAction(() => gate.promise)
      expect(task).not.toBeNull()
      queued.push(task!)
    }

    try {
      await expect(
        executeRoomCommand('room_retry_queue_full', 19, { name: 'retry', args: [] }),
      ).rejects.toBeInstanceOf(roomStorage.RoomWorkerBusyError)
    } finally {
      gate.resolve()
      await Promise.all(queued)
    }

    await expect(
      executeRoomCommand('room_retry_queue_full', 19, { name: 'retry', args: [] }),
    ).resolves.toBe(true)
  })
})
