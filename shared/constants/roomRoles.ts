import type { RoomMemberRole } from '../types/room.js'

export type JoinRoomRole = 'member' | 'observer'

export const MAX_ROOM_OBSERVERS = 10

export interface RoomRoleCapabilities {
  readonly canChat: boolean
  readonly canBindCharacter: boolean
  readonly canToggleReady: boolean
  readonly requiresCharacterToStart: boolean
  readonly canInheritOwnership: boolean
  readonly canBeKicked: boolean
}

export const ROOM_ROLE_CAPABILITIES: Record<RoomMemberRole, RoomRoleCapabilities> = {
  owner: {
    canChat: true,
    canBindCharacter: true,
    canToggleReady: false,
    requiresCharacterToStart: true,
    canInheritOwnership: false,
    canBeKicked: false,
  },
  member: {
    canChat: true,
    canBindCharacter: true,
    canToggleReady: true,
    requiresCharacterToStart: true,
    canInheritOwnership: true,
    canBeKicked: true,
  },
  observer: {
    canChat: false,
    canBindCharacter: false,
    canToggleReady: false,
    requiresCharacterToStart: false,
    canInheritOwnership: false,
    canBeKicked: true,
  },
}

export function parseRoomMemberRole(value: unknown): RoomMemberRole | null {
  if (value === 'owner' || value === 'member' || value === 'observer') return value
  return null
}

export function parseJoinRoomRole(value: unknown): JoinRoomRole | null {
  if (value === undefined || value === null || value === '') return 'member'
  if (value === 'member' || value === 'observer') return value
  return null
}

export function roleCapabilities(role: RoomMemberRole): RoomRoleCapabilities {
  return ROOM_ROLE_CAPABILITIES[role]
}
