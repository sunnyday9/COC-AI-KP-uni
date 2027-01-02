import { setTimeout as sleep } from 'node:timers/promises'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resetMailboxDatabase } from './mailboxDatabase.js'

vi.mock('../../config.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../config.js')>(),
  ROOM_RUNTIME: 'gateway',
  SHARED_ROOMS_ENABLED: true,
}))

vi.mock('../../db/postgres.js', async () => {
  const { getMailboxDatabase: database } = await import('./mailboxDatabase.js')
  return {
    getPostgresPool: () => database().pool,
    inPostgresTransaction: (run: (client: unknown) => Promise<unknown>) => run(database().pool),
    postgresError: (error: unknown) => error,
  }
})

const mockState = vi.hoisted(() => ({
  membershipDelayMs: 400,
  memberRole: 'member' as 'owner' | 'member' | 'observer' | null,
}))

vi.mock('../roomService.js', () => ({
  bindRoomCharacter: vi.fn(),
  deleteRoomAsOwner: vi.fn(),
  endRoom: vi.fn(),
  getRoomMemberRole: vi.fn(async () => {
    await sleep(mockState.membershipDelayMs)
    return mockState.memberRole
  }),
  handleOwnerWsDisconnect: vi.fn(),
  hasRoomCapacity: vi.fn(() => true),
  isRoomMember: vi.fn(async () => {
    await sleep(mockState.membershipDelayMs)
    return mockState.memberRole !== null
  }),
  joinRoom: vi.fn(),
  joinRoomByInviteCode: vi.fn(),
  kickRoomMember: vi.fn(),
  leaveRoomAsMember: vi.fn(),
  resolveRoomInvite: vi.fn(async () => 'room_invite_target'),
  setMemberReady: vi.fn(),
  setRoomTurnWindow: vi.fn(),
  startRoom: vi.fn(),
  transferOwnership: vi.fn(),
}))

import { getMailboxDatabase } from './mailboxDatabase.js'
import { initializeRoomMailbox } from '../roomMailbox.js'
import { executeRoomCommand, routeSocketCommand } from '../roomCommands.js'

describe('durable socket command relay budget (#126)', () => {
  beforeEach(() => {
    resetMailboxDatabase()
    initializeRoomMailbox()
    mockState.membershipDelayMs = 400
    mockState.memberRole = 'member'
  })

  it('hands off to stage two when pre-commit admission exceeds the legacy 250ms margin', async () => {
    const caller = new AbortController()
    let queuedExpiresAt: number | undefined

    const reply = await routeSocketCommand(
      'chat',
      7,
      'room_slow_admission',
      ['调查书桌', 'action-slow-admission'],
      caller.signal,
      (expiresAt) => {
        queuedExpiresAt = expiresAt
      },
      'action-slow-admission',
    )

    expect(queuedExpiresAt).toEqual(expect.any(Number))
    expect(reply).toMatchObject({ requestId: expect.any(String), expiresAt: expect.any(Number) })
  }, 10_000)

  it('rejects observer chat and retry before enqueuing mailbox rows, and rejects invalid invite role', async () => {
    mockState.membershipDelayMs = 0
    mockState.memberRole = 'observer'
    let queued = false

    const chatReply = await routeSocketCommand(
      'chat',
      9,
      'room_obs',
      ['旁观尝试发言', 'action-obs-1'],
      undefined,
      () => { queued = true },
      'action-obs-1',
    )
    expect(chatReply).toMatchObject({ status: 'rejected', code: 'observer_read_only' })
    expect(queued).toBe(false)

    const retryReply = await routeSocketCommand('retry', 9, 'room_obs', [])
    expect(retryReply).toBe(false)

    expect(getMailboxDatabase().rows).toHaveLength(0)

    const badInvite = await executeRoomCommand('room_invite_target', 9, { name: 'invite', args: ['ABC123', 'admin'] })
    expect(badInvite).toEqual({ ok: false, reason: 'bad-request', message: 'invalid join role' })
  })
})
