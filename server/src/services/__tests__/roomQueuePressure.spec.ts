import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../../db/index.js'

const admission = vi.hoisted(() => ({
  acquire: vi.fn(),
}))

vi.mock('../../config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config.js')>(),
  ROOM_WORKER_FAILOVER_ENABLED: true,
}))

vi.mock('../kpAdmission.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../kpAdmission.js')>()
  return { ...actual, acquireKpTurn: admission.acquire }
})

vi.mock('../settingsService.js', () => ({
  getAiSetupIssue: () => null,
  getSharedAiSetupIssue: () => null,
  getAiConfig: () => ({}),
  getSharedAiConfig: () => ({}),
}))

vi.mock('../kpTurnService.js', () => ({
  runKpTurn: vi.fn(async (
    _userId: number,
    _body: unknown,
    turn: { handlers: { onEnd: (result: unknown) => void } },
  ) => {
    turn.handlers.onEnd({
      content: 'KP reply after recovery',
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

import * as kpAdmission from '../kpAdmission.js'
import * as kpTurnService from '../kpTurnService.js'
import * as roomServiceModule from '../roomService.js'
import * as roomStorage from '../roomStorage.js'

function seedRoomRow(roomId: string, ownerId: number, state: Record<string, unknown>) {
  getDb().prepare("INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', 1)")
    .run(ownerId, `user_${ownerId}`)
  getDb().prepare(
    "INSERT OR REPLACE INTO rooms (room_id, owner_id, invite_code, kind, phase, state, version, updated_at, created_at) VALUES (?, ?, ?, 'multi', 'playing', ?, 0, 1, 1)",
  ).run(roomId, ownerId, `Q${ownerId}`.slice(0, 6).padEnd(6, 'X'), JSON.stringify(state))
  getDb().prepare("INSERT OR REPLACE INTO room_members (room_id, user_id, role, character_id) VALUES (?, ?, 'owner', NULL)")
    .run(roomId, ownerId)
  vi.spyOn(roomStorage, 'getRoomRow').mockResolvedValue({
    room_id: roomId,
    owner_id: ownerId,
    invite_code: `Q${ownerId}`.slice(0, 6).padEnd(6, 'X'),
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

describe('room transient queue pressure recovery (#126)', () => {
  let snapshots: string[]

  beforeEach(() => {
    roomServiceModule._clearRoomRegistryForTests()
    vi.clearAllMocks()
    vi.stubEnv('MOCK_AI', '1')
    snapshots = []
    admission.acquire.mockReset()
    admission.acquire.mockResolvedValue(() => {})
    vi.spyOn(roomStorage, 'claimRoomLease').mockResolvedValue({ epoch: '30' })
    vi.spyOn(roomStorage, 'releaseRoomLease').mockResolvedValue(undefined)
    vi.spyOn(roomStorage, 'renewRoomLease').mockResolvedValue(true)
    vi.spyOn(roomStorage, 'updateRoomStateSnapshot').mockImplementation(async (_roomId, state) => {
      snapshots.push(state)
    })
  })

  afterEach(() => {
    roomServiceModule._clearRoomRegistryForTests()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('retries queue_full with backoff instead of pausing or dropping the accepted action', async () => {
    vi.mocked(kpTurnService.runKpTurn).mockClear()
    admission.acquire
      .mockRejectedValueOnce(new kpAdmission.KeeperPressureError('queue_full'))
      .mockResolvedValueOnce(() => {})
    seedRoomRow('room_queue_retry', 31, { hasNarrative: true, turnWindowMs: 0 })
    const room = await roomServiceModule.joinRoom('room_queue_retry', 31, 'user_31')
    expect(room).not.toBeNull()

    const result = await room!.queuePlayerChat(31, 'Retry after capacity frees', 'act-retry-1')
    expect(result).toMatchObject({ status: 'pending', messageId: expect.any(String) })
    await expect.poll(() => admission.acquire.mock.calls.length, { timeout: 2_000 }).toBe(1)
    await expect.poll(() => room!.isIdle(), { timeout: 2_000 }).toBe(false)

    expect(room!.snapshot().kpPauseReason).toBeUndefined()
    expect(room!.snapshot().pendingTurnMessages).toHaveLength(1)
    expect(room!.snapshot().messages.some((message) => message.role === 'system')).toBe(false)
    expect(snapshots.some((state) => JSON.parse(state).kpPauseReason === 'queue_full')).toBe(false)

    await expect.poll(() => admission.acquire.mock.calls.length, { timeout: 3_000 }).toBe(2)
    await expect.poll(() => room!.snapshot().pendingTurnMessages, { timeout: 3_000 }).toEqual([])
    expect(kpTurnService.runKpTurn).toHaveBeenCalledTimes(1)
    expect(room!.snapshot().kpPauseReason).toBeUndefined()
    expect(JSON.parse(snapshots.at(-1)!).kpPauseReason).toBeUndefined()
  })

  it('keeps provider timeouts as a permanent pause without scheduling a queue retry', async () => {
    admission.acquire.mockRejectedValueOnce(new kpAdmission.KeeperPressureError('timeout'))
    seedRoomRow('room_permanent_timeout', 32, { hasNarrative: true, turnWindowMs: 0 })
    const room = await roomServiceModule.joinRoom('room_permanent_timeout', 32, 'user_32')
    expect(room).not.toBeNull()
    await room!.queuePlayerChat(32, 'Timed out turn', 'act-timeout-1')

    await expect.poll(() => room!.snapshot().kpPauseReason, { timeout: 2_000 }).toBe('timeout')
    expect(room!.snapshot().pendingTurnMessages).toHaveLength(1)
    expect(room!.snapshot().messages.some((message) => message.role === 'system')).toBe(true)
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(admission.acquire).toHaveBeenCalledTimes(1)
  })

  it('clears a pending queue retry timer on dispose', async () => {
    admission.acquire.mockRejectedValue(new kpAdmission.KeeperPressureError('queue_full'))
    seedRoomRow('room_queue_dispose', 33, { hasNarrative: true, turnWindowMs: 0 })
    const room = await roomServiceModule.joinRoom('room_queue_dispose', 33, 'user_33')
    expect(room).not.toBeNull()
    await room!.queuePlayerChat(33, 'Queued before disposal', 'act-dispose-1')
    await expect.poll(() => admission.acquire.mock.calls.length, { timeout: 2_000 }).toBe(1)
    await expect.poll(() => room!.isIdle(), { timeout: 2_000 }).toBe(false)

    room!.dispose()
    await new Promise((resolve) => setTimeout(resolve, 350))
    expect(admission.acquire).toHaveBeenCalledTimes(1)
  })

  it('self-heals a restored legacy queue_full pause and resumes its queued action', async () => {
    vi.mocked(kpTurnService.runKpTurn).mockClear()
    const legacyState = {
      hasNarrative: true,
      turnWindowMs: 0,
      kpPauseReason: 'queue_full',
      kpRetryAt: 12345,
      kpPauseOwnerId: 34,
      pendingTurnMessages: [{
        username: 'user_34', content: 'Legacy pending action', characterId: null,
        authorUserId: 34, actionId: 'legacy-act-1', messageId: 'legacy-msg-1',
      }],
      messages: [{ id: 'legacy-msg-1', timestamp: 1, role: 'player', playerName: 'user_34', content: 'Legacy pending action' }],
    }
    seedRoomRow('room_legacy_queue_full', 34, legacyState)
    const room = await roomServiceModule.joinRoom('room_legacy_queue_full', 34, 'user_34')
    expect(room).not.toBeNull()
    expect(room!.snapshot().kpPauseReason).toBeUndefined()

    await expect.poll(() => vi.mocked(kpTurnService.runKpTurn).mock.calls.length, { timeout: 3_000 }).toBe(1)
    await expect.poll(() => room!.snapshot().pendingTurnMessages, { timeout: 3_000 }).toEqual([])
    const saved = JSON.parse(snapshots.at(-1)!) as { kpPauseReason?: string; pendingTurnMessages?: unknown[]; messages: { role?: string }[] }
    expect(saved.kpPauseReason).toBeUndefined()
    expect(saved.pendingTurnMessages).toEqual([])
    expect(saved.messages.some((message) => message.role === 'system')).toBe(false)
  })

  it('self-heals a restored legacy queue_full opening-only room and runs its opening', async () => {
    vi.mocked(kpTurnService.runKpTurn).mockClear()
    seedRoomRow('room_legacy_opening', 35, {
      hasNarrative: false,
      openingRequired: true,
      openingCheckpointed: false,
      kpPauseReason: 'queue_full',
      turnWindowMs: 0,
      messages: [],
      pendingTurnMessages: [],
    })
    const room = await roomServiceModule.joinRoom('room_legacy_opening', 35, 'user_35')
    expect(room).not.toBeNull()
    await expect.poll(() => vi.mocked(kpTurnService.runKpTurn).mock.calls.length, { timeout: 3_000 }).toBe(1)
    await expect.poll(() => room!.snapshot().openingCheckpointed, { timeout: 3_000 }).toBe(true)
    expect(room!.snapshot().kpPauseReason).toBeUndefined()
    expect(room!.snapshot().pendingTurnMessages).toEqual([])
    const saved = JSON.parse(snapshots.at(-1)!) as { kpPauseReason?: string; openingCheckpointed?: boolean }
    expect(saved.kpPauseReason).toBeUndefined()
    expect(saved.openingCheckpointed).toBe(true)
  })
})
