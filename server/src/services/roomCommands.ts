import { ROOM_RUNTIME, ROOM_WORKER_FAILOVER_ENABLED } from '../config.js'
import { parseJoinRoomRole, roleCapabilities, type JoinRoomRole } from '../../../shared/constants/roomRoles.js'
import type { RoomActionResult } from '../../../shared/types/room.js'
import {
  enqueueDurableRoomChat, RoomRelayUnavailable, ROOM_RELAY_WAIT_MS, sendRoomCommand,
  type PendingRoomCommand, type RoomCommandReply, withRoomRelayDeadline,
} from './roomMailbox.js'
import {
  bindRoomCharacter, deleteRoomAsOwner, endRoom, getRoomMemberRole, handleOwnerWsDisconnect, hasRoomCapacity, isRoomMember,
  isWorkerShutdownDraining, joinRoom, joinRoomByInviteCode, kickRoomMember, leaveRoomAsMember, resolveRoomInvite,
  type RoomSnapshot, RoomWorkerBusyError, setMemberReady, setRoomTurnWindow, startRoom, transferOwnership,
} from './roomService.js'

const missing = { ok: false, reason: 'not-found', message: 'room not found' } as const
const notMember = { status: 'rejected', code: 'not_member', error: '你已不在该房间内。' } as const
const busy = { status: 'busy', code: 'room_busy', error: '房间待处理的操作已满，请稍后重试。' } as const

function assertWorkerNotDraining(): void {
  if (isWorkerShutdownDraining()) throw new RoomWorkerBusyError()
}

async function isMemberWhileActive(userId: number, roomId: string): Promise<boolean> {
  assertWorkerNotDraining()
  const member = await isRoomMember(roomId, userId)
  assertWorkerNotDraining()
  return member
}

export function isKpTurnPending(snapshot: RoomSnapshot): boolean {
  return snapshot.phase === 'playing' && !snapshot.kpSetupRequired &&
    (!snapshot.kpPauseReason || snapshot.kpPauseReason === 'queue_full') &&
    (snapshot.pendingTurnMessages?.length ?? 0) > 0
}

const commandHandlers = {
  async invite(userId: number, _roomId: string, code: string, role: JoinRoomRole = 'member') {
    return joinRoomByInviteCode(userId, code, role)
  },
  start: startRoom,
  end: endRoom,
  bind: bindRoomCharacter,
  ready: setMemberReady,
  leave: leaveRoomAsMember,
  async disconnected(userId: number, roomId: string, requestId: string) {
    await handleOwnerWsDisconnect(roomId, userId, undefined, requestId)
    return true
  },
  kick: kickRoomMember,
  transfer: transferOwnership,
  settings: setRoomTurnWindow,
  delete: deleteRoomAsOwner,
  async snapshot(userId: number, roomId: string) {
    if (!await isMemberWhileActive(userId, roomId)) return null
    if (!hasRoomCapacity(roomId)) {
      throw ROOM_WORKER_FAILOVER_ENABLED ? new RoomWorkerBusyError() : new RoomRelayUnavailable()
    }
    const room = await joinRoom(roomId, userId, 'user_' + userId)
    if (!room) return null
    room.assertWorkerOwnsRoom()
    const snapshot = room.snapshot()
    const kpTurnPending = isKpTurnPending(snapshot)
    return { snapshot, seq: snapshot.seq, members: room.getMembers(), kpTurnPending }
  },
  async chat(userId: number, roomId: string, content: string, actionId?: string): Promise<RoomActionResult> {
    if (!await isMemberWhileActive(userId, roomId)) return notMember
    if (!hasRoomCapacity(roomId)) {
      if (ROOM_WORKER_FAILOVER_ENABLED) throw new RoomWorkerBusyError()
      return busy
    }
    const room = await joinRoom(roomId, userId, 'user_' + userId)
    if (!room) return ROOM_WORKER_FAILOVER_ENABLED ? notMember : (hasRoomCapacity(roomId) ? notMember : busy)
    room.assertWorkerOwnsRoom()
    return await room.queuePlayerChat(userId, content, actionId) ?? busy
  },
  async retry(userId: number, roomId: string): Promise<boolean | 'busy'> {
    if (!await isMemberWhileActive(userId, roomId)) return false
    const room = await joinRoom(roomId, userId, 'user_' + userId)
    if (!room) return false
    room.assertWorkerOwnsRoom()
    const pending = room.enqueueClientAction(() => {
      if (isWorkerShutdownDraining()) throw new RoomWorkerBusyError()
      room.assertWorkerOwnsRoom()
      return room.retryKpTurn(userId)
    })
    if (pending) return await pending
    // Null means the per-room queue is full, or the room began draining or
    // disposed between the ownership check and the enqueue. A saturated owner
    // must answer busy: releasing the claim lets the same healthy worker
    // reclaim it until the gateway relay deadline. Only a worker that is
    // actually going away releases the row for another worker to pick up.
    if (isWorkerShutdownDraining() || room.isShuttingDown() || room.isDisposed()) {
      throw new RoomWorkerBusyError()
    }
    return 'busy'
  },
}

type RoomCommandName = keyof typeof commandHandlers
type SocketCommand = 'snapshot' | 'chat' | 'retry'
type RestCommand = Exclude<RoomCommandName, SocketCommand | 'disconnected'>

type CommandArgs<K extends RoomCommandName> =
  Parameters<typeof commandHandlers[K]> extends [number, string, ...infer Args] ? Args : never
type CommandResults = {
  [Name in RoomCommandName]: Awaited<ReturnType<typeof commandHandlers[Name]>>
}
type CommandResult<K extends RoomCommandName> = CommandResults[K]

function call<K extends RoomCommandName>(
  name: K, userId: number, roomId: string, args: CommandArgs<K>,
): Promise<CommandResult<K>> {
  const handler = commandHandlers[name] as unknown as (userId: number, roomId: string, ...args: CommandArgs<K>) => Promise<CommandResult<K>>
  return handler(userId, roomId, ...args)
}

async function relay<K extends RoomCommandName>(
  name: K, userId: number, roomId: string, args: CommandArgs<K>, signal: AbortSignal, expiresAt: number,
  onEnqueued?: (expiresAt: number) => void, durableActionId?: string, disarmDeadline?: () => void,
): Promise<RoomCommandReply> {
  // Mailbox rows are written by authenticated server processes only. The worker
  // rechecks room membership and invokes the same domain handlers as direct mode.
  const command = { name, args }
  if (durableActionId !== undefined) {
    return await enqueueDurableRoomChat(roomId, userId, durableActionId, command, signal, expiresAt, onEnqueued, disarmDeadline)
  }
  return await sendRoomCommand(roomId, userId, command, signal, expiresAt, onEnqueued)
}

function settled<T>(reply: RoomCommandReply): T | PendingRoomCommand {
  return reply.pending ? reply.command : reply.value as T
}

export async function routeRoomMutation<K extends RestCommand>(
  name: K, userId: number, roomId: string, args: CommandArgs<K>, signal?: AbortSignal,
): Promise<CommandResult<K> | typeof missing> {
  if (ROOM_RUNTIME !== 'gateway') return call(name, userId, roomId, args)
  return withRoomRelayDeadline<CommandResult<K> | typeof missing>(signal, async (pending, expiresAt) => {
    if (!await isRoomMember(roomId, userId)) return missing
    const reply = await relay(name, userId, roomId, args, pending, expiresAt)
    if (reply.pending) throw new RoomRelayUnavailable()
    return reply.value as CommandResult<K>
  })
}

const invalidJoinRole = { ok: false, reason: 'bad-request', message: 'invalid join role' } as const

export async function routeRoomInvite(
  userId: number,
  code: string,
  role: JoinRoomRole = 'member',
  signal?: AbortSignal,
): Promise<CommandResult<'invite'> | typeof missing | typeof invalidJoinRole> {
  if (ROOM_RUNTIME !== 'gateway') return joinRoomByInviteCode(userId, code, role)
  return withRoomRelayDeadline(signal, async (pending, expiresAt) => {
    const roomId = await resolveRoomInvite(code)
    if (!roomId) return missing
    const reply = await relay('invite', userId, roomId, [code, role], pending, expiresAt)
    if (reply.pending) throw new RoomRelayUnavailable()
    return reply.value as CommandResult<'invite'> | typeof invalidJoinRole
  })
}

/**
 * Socket commands keep the typed chat durable: a mailbox commit outlives the
 * gateway wait and resolves as a `PendingRoomCommand` for stage-two delivery.
 */
export async function routeSocketCommand<K extends SocketCommand>(
  name: K, userId: number, roomId: string, args: CommandArgs<K>, signal?: AbortSignal,
  onEnqueued?: (expiresAt: number) => void, durableActionId?: string,
): Promise<CommandResult<K> | PendingRoomCommand | null> {
  const durable = durableActionId !== undefined
  return withRoomRelayDeadline<CommandResult<K> | PendingRoomCommand | null>(signal, async (pending, expiresAt, disarm) => {
    const role = await getRoomMemberRole(roomId, userId)
    if (!role) return null
    if (name === 'chat' && !roleCapabilities(role).canChat) {
      return { status: 'rejected', code: 'observer_read_only', error: '观战者仅可旁观，无法发言。' } as CommandResult<K>
    }
    if (name === 'retry' && role === 'observer') {
      return false as CommandResult<K>
    }
    const reply = await relay(name, userId, roomId, args, pending, expiresAt, onEnqueued, durableActionId, durable ? disarm : undefined)
    return settled<CommandResult<K>>(reply)
  }, ROOM_RELAY_WAIT_MS)
}

export async function executeRoomCommand(roomId: string, userId: number, raw: unknown): Promise<unknown> {
  const command = raw as { name: RoomCommandName; args: CommandArgs<RoomCommandName> }
  if (!Object.hasOwn(commandHandlers, command.name) || !Array.isArray(command.args)) throw new RoomRelayUnavailable()
  if (command.name !== 'snapshot' && command.name !== 'chat' && command.name !== 'retry' && command.name !== 'disconnected') {
    if (command.name === 'invite') {
      const [invite, rawRole] = command.args
      const parsedRole = parseJoinRoomRole(rawRole)
      if (!parsedRole) return invalidJoinRole
      if (typeof invite !== 'string' || await resolveRoomInvite(invite) !== roomId) return missing
      return call('invite', userId, roomId, [invite, parsedRole])
    } else if (!await isRoomMember(roomId, userId)) {
      return missing
    }
    // RoomService holds the actor lease or acquires a temporary lease for a
    // dormant room. REST commands do not use an active room slot.
  }
  return call(command.name, userId, roomId, command.args)
}
