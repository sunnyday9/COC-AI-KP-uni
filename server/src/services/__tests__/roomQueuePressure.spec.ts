import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '../../db/index.js'
import type { Message } from '../../../../shared/types/game.js'

const admission = vi.hoisted(() => ({
  acquire: vi.fn(),
}))

const archive = vi.hoisted(() => ({
  readRoomSummaryEnd: vi.fn(),
  readRoomSummaryPage: vi.fn(),
}))

vi.mock('../roomStorage.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../roomStorage.js')>(),
  ...archive,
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
import { summarizeLongTerm } from '../roomMemory.js'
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

  it('joins archived and live history once, excluding a pending echo across the cutoff', async () => {
    const roomId = 'room_archive_boundary'
    seedRoomRow(roomId, 36, { hasNarrative: true, turnWindowMs: 60_000 })
    const room = (await roomServiceModule.joinRoom(roomId, 36, 'user_36'))!
    const author = { userId: 36, roleName: 'KP' }
    room.appendMessage({ id: 'old', timestamp: 1, role: 'kp', content: 'Old clue' }, author)
    await room.queuePlayerChat(36, 'Examine the map', 'map-action')
    for (let i = 0; i < 40; i++) {
      room.appendMessage({ id: 'log-' + i, timestamp: i + 2, role: 'system', content: 'roll' }, author)
    }
    room.appendMessage({ id: 'new', timestamp: 42, role: 'kp', content: 'New clue' }, author)
    const archived = [...room.getMessages()]
    vi.spyOn(roomStorage, 'readArchivedTurnHistory').mockImplementation(async (_, before, excluded) =>
      archived.slice(0, archived.findIndex(m => m.id === before))
        .filter(m => m.role !== 'system' && !excluded.has(m.id)))
    await room.persistSnapshot()
    const saved = JSON.parse(snapshots.at(-1)!)
    expect(saved.messages).toHaveLength(40)
    expect.soft(room.getMessages()).toHaveLength(saved.messages.length)
    await room.flushTurn()
    const messages = vi.mocked(kpTurnService.runKpTurn).mock.calls[0]![1].messages as { content: string }[]
    expect(messages.slice(1).map(m => m.content)).toEqual(['Old clue', 'New clue', expect.stringContaining('Examine the map')])
  })

  it('allows a failed opening to retry on rejoin in the same worker and checkpoints success once', async () => {
    const roomId = 'room_open_retry'
    seedRoomRow(roomId, 37, { openingRequired: true, hasNarrative: true })
    vi.mocked(kpTurnService.runKpTurn).mockImplementationOnce(async (_, __, turn) => {
      turn.handlers.onError('temporary failure')
    })
    const room = (await roomServiceModule.joinRoom(roomId, 37, 'user_37'))!
    await expect.poll(() => room.isIdle()).toBe(true)
    expect(JSON.parse(snapshots.at(-1)!)).toMatchObject({ openingRequired: true, openingCheckpointed: false })
    expect(kpTurnService.runKpTurn).toHaveBeenCalledTimes(1)
    expect(await roomServiceModule.joinRoom(roomId, 37, 'user_37')).toBe(room)
    await expect.poll(() => room.isIdle()).toBe(true)
    expect(room.snapshot().openingCheckpointed).toBe(true)
    expect(room.snapshot().openingRequired).toBeUndefined()
    await roomServiceModule.joinRoom(roomId, 37, 'user_37')
    expect(room.isIdle()).toBe(true)
    expect(kpTurnService.runKpTurn).toHaveBeenCalledTimes(2)
    expect(room.getMessages().filter(m => m.role === 'kp')).toHaveLength(1)
  })

  it('resumes a worker summary from its archived checkpoint after materialization', async () => {
    const roomId = 'room_summary_archive'
    const backlog: Message[] = [
      { id: 'covered', timestamp: 1, role: 'kp', content: 'Already summarized' },
      { id: 'uncovered', timestamp: 2, role: 'player', playerName: 'Charlie', content: 'Read the old ledger' },
      ...Array.from({ length: 68 }, (_, index): Message => ({
        id: 'dice-' + index, timestamp: index + 3, role: 'system', content: 'Tool result ' + index,
      })),
    ]
    archive.readRoomSummaryEnd.mockResolvedValue(backlog.at(-1)!.id)
    archive.readRoomSummaryPage.mockImplementation(async (_roomId: string, after: string | null, through: string, limit: number) => {
      const start = backlog.findIndex(message => message.id === after) + 1
      const end = backlog.findIndex(message => message.id === through) + 1
      return backlog.slice(start, Math.min(start + limit, end))
    })
    seedRoomRow(roomId, 38, {
      messages: backlog.slice(-40), transcript: { before: backlog.at(-40)!.id },
      hasNarrative: true, longTermSummary: 'Existing summary', summaryThroughMessageId: 'covered',
    })
    vi.mocked(summarizeLongTerm).mockImplementation(async (_, input) => input.currentSummary)
    try {
      const room = (await roomServiceModule.joinRoom(roomId, 38, 'user_38'))!
      expect(room.getMessages().some(message => message.id === 'uncovered')).toBe(false)
      room.setScene('Archive')
      await expect.poll(() => (JSON.parse(snapshots.at(-1) ?? '{}')).summaryThroughMessageId).toBe(backlog.at(-1)!.id)
      expect(room.snapshot().longTermSummary).toBe('Existing summary')
      const sources = vi.mocked(summarizeLongTerm).mock.calls.map(([, input]) => input.recentMessagesText)
      expect(sources.join('\n')).toContain('[Charlie]: Read the old ledger')
      expect(sources.join('\n')).not.toContain('Already summarized')
      expect(vi.mocked(summarizeLongTerm).mock.calls.at(-1)?.[1].recentToolResultsText).toContain('Tool result 67')
    } finally {
      vi.mocked(summarizeLongTerm).mockImplementation(async () => '')
    }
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
