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
}))

vi.mock('../roomService.js', () => ({
  bindRoomCharacter: vi.fn(),
  deleteRoomAsOwner: vi.fn(),
  endRoom: vi.fn(),
  handleOwnerWsDisconnect: vi.fn(),
  hasRoomCapacity: vi.fn(() => true),
  isRoomMember: vi.fn(async () => {
    await sleep(mockState.membershipDelayMs)
    return true
  }),
  joinRoom: vi.fn(),
  joinRoomByInviteCode: vi.fn(),
  kickRoomMember: vi.fn(),
  leaveRoomAsMember: vi.fn(),
  resolveRoomInvite: vi.fn(),
  setMemberReady: vi.fn(),
  setRoomTurnWindow: vi.fn(),
  startRoom: vi.fn(),
  transferOwnership: vi.fn(),
}))

import { initializeRoomMailbox } from '../roomMailbox.js'
import { routeSocketCommand } from '../roomCommands.js'

describe('durable socket command relay budget (#126)', () => {
  beforeEach(() => {
    resetMailboxDatabase()
    initializeRoomMailbox()
    mockState.membershipDelayMs = 400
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
})
