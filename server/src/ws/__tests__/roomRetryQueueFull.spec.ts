/**
 * Split gateway retry (#126 P0).
 *
 * A live worker can still own its room while its per-room action queue is full.
 * That state is busy, not lost ownership: releasing the mailbox claim lets the
 * same healthy worker reclaim the row, so the gateway spins until its relay
 * deadline and the client only sees a generic failure.
 *
 * Composition: the real gateway `handleRoomAction`, the real mailbox, real
 * `executeRoomCommand`, and a real RoomService room. Only the PostgreSQL lease
 * and AI seams are doubled, matching the existing room-service specs.
 */
import type { WebSocket } from 'ws'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config.js')>(),
  ROOM_RUNTIME: 'gateway',
  ROOM_WORKER_FAILOVER_ENABLED: true,
}))

vi.mock('../../services/settingsService.js', () => ({
  getAiSetupIssue: () => null,
  getAiConfig: () => ({}),
}))

vi.mock('../../services/kpTurnService.js', () => ({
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

vi.mock('../../services/turnKnowledge.js', () => ({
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

vi.mock('../../services/roomMemory.js', () => ({
  extractMemoryPoints: vi.fn(async () => []),
  summarizeLongTerm: vi.fn(async () => ''),
}))

vi.mock('../../db/postgres.js', async () => {
  const { getMailboxDatabase } = await import('../../services/__tests__/mailboxDatabase.js')
  return {
    getPostgresPool: () => getMailboxDatabase().pool,
    inPostgresTransaction: (run: (client: unknown) => Promise<unknown>) => run(getMailboxDatabase().pool),
    postgresError: (error: unknown) => error,
    queryPostgresWithSignal: async () => { throw new Error('unexpected postgres read in retry queue-full spec') },
  }
})

import { getDb } from '../../db/index.js'
import { getMailboxDatabase, resetMailboxDatabase } from '../../services/__tests__/mailboxDatabase.js'
import { initializeRoomMailbox, runRoomMailbox } from '../../services/roomMailbox.js'
import { executeRoomCommand } from '../../services/roomCommands.js'
import * as roomServiceModule from '../../services/roomService.js'
import * as roomStorage from '../../services/roomStorage.js'
import { handleRoomAction } from '../rooms.js'

const ROOM_ID = 'room_retry_split_full'
const USER_ID = 21
const BUSY_ERROR = '房间待处理的操作已满，请稍后重试。'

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
    story_preparation_revision: null,
    story_source_revision: null,
  })
}

function fakeSocket(frames: Record<string, unknown>[]): WebSocket {
  return {
    readyState: 1,
    bufferedAmount: 0,
    send: (data: string, callback?: (error?: Error) => void) => {
      frames.push(JSON.parse(String(data)) as Record<string, unknown>)
      callback?.()
    },
    terminate: () => {},
  } as unknown as WebSocket
}

describe('split gateway retry queue saturation (#126)', () => {
  let clock: ReturnType<typeof setInterval> | undefined

  beforeEach(async () => {
    roomServiceModule._clearRoomRegistryForTests()
    vi.clearAllMocks()
    vi.stubEnv('MOCK_AI', '1')
    const db = resetMailboxDatabase()
    db.now = Date.now()
    clock = setInterval(() => { getMailboxDatabase().now = Date.now() }, 20)
    await initializeRoomMailbox()
  })

  afterEach(() => {
    if (clock) clearInterval(clock)
    roomServiceModule._clearRoomRegistryForTests()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('answers busy once for a live worker whose per-room retry queue is full instead of re-claiming the row', async () => {
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '21' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)

    seedRoomRow(ROOM_ID, USER_ID, 'RQS21', { hasNarrative: true, turnWindowMs: 0 })
    const room = await roomServiceModule.joinRoom(ROOM_ID, USER_ID, 'nora')
    expect(room).not.toBeNull()

    // Saturate the real per-room client action queue so `enqueueClientAction` returns null.
    const gate = deferred()
    const queued: Promise<unknown>[] = []
    for (let index = 0; index < 32; index++) {
      const task = room!.enqueueClientAction(() => gate.promise)
      expect(task).not.toBeNull()
      queued.push(task!)
    }

    const workerAbort = new AbortController()
    let executions = 0
    const worker = runRoomMailbox('worker-retry-split-full', async (roomId, userId, command) => {
      executions += 1
      return await executeRoomCommand(roomId, userId, command)
    }, { signal: workerAbort.signal, drainMs: 100 })

    const frames: Record<string, unknown>[] = []
    let failure: unknown
    try {
      await handleRoomAction(fakeSocket(frames), USER_ID, {
        roomId: ROOM_ID,
        action: { type: 'retry_kp' },
      })
    } catch (error) {
      failure = error
    } finally {
      workerAbort.abort()
      await worker
      gate.resolve()
      await Promise.all(queued)
    }

    expect(failure).toBeUndefined()
    expect(frames).toEqual([expect.objectContaining({ type: 'room:error', roomId: ROOM_ID, error: BUSY_ERROR })])
    expect(executions).toBe(1)
  }, 20_000)
})
