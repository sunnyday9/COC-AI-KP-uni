/**
 * Room protocol types (Phase B3/B4/C1, 架构方案 v2.0 §6.2) — shared between
 * server (RoomService / ws/rooms.ts) and client (roomStore / RoomClient).
 *
 * 事件流设计（全序 seq 由服务端 RoomService 串行分配）：
 *  - 客户端帧（经共享 WS 连接，见 ws/index.ts）：
 *      room:join   { roomId, lastSeq? }
 *      room:leave  { roomId }
 *      room:sync   { roomId, lastSeq }   —— 断线重连增量补齐
 *      room:action { roomId, action }    —— 聊天/表态，串行入队
 *  - 服务端帧：
 *      room:state  { roomId, snapshot, seq }          —— 全量（加入/缺口过大）
 *      room:event  { roomId, seq, eventType, payload }—— 增量事件（全序）
 *      room:sync:done { roomId, seq }                 —— 增量补齐结束
 *      room:error  { roomId, error }
 */

import type { Message } from './game.js'

/** 房间阶段（与 server RoomPhase 一致）。 */
export type RoomPhase = 'lobby' | 'playing' | 'ended'

/** 房间成员角色（与 server MemberRole 一致）。 */
export type RoomMemberRole = 'owner' | 'member' | 'observer'
export type RoomRemovedReason = 'kicked' | 'dissolved'

export interface RoomMemberInfo {
  userId: number
  username: string
  role: RoomMemberRole
  characterId: string | null
  /** 就绪（等待室软信号，ADR-0005；绑定角色卡是开局硬前提）。 */
  ready: boolean
}

/** 房间事件 payload 单一来源（评审候选 3）。
 * 新增事件：在此加条目 → RoomEventType / RoomEventPayload / server RoomEvent 随之派生
 * → server emit → client applyEvent 加 case；三处形状由编译器对齐。 */
export interface RoomEventPayloadMap {
  message_appended: RoomMessageAppendedPayload
  state_patch: RoomStatePatchPayload
  room_meta: RoomMetaPayload
  /** KP 回复流式增量（服务端 KP_CHUNK_STREAM=1 时广播；客户端暂不消费，整段 message_appended 为准）。 */
  kp_chunk: RoomKpChunkPayload
}

/** KP 回复流式增量 payload（首帧到达时间 = TTFT 测量锚点）。 */
export interface RoomKpChunkPayload {
  content: string
}

/** 房间事件类型（从 payload map 派生）。 */
export type RoomEventType = keyof RoomEventPayloadMap

/** 增量事件 payload 联合（客户端按 eventType 分流）。 */
export type RoomEventPayload = RoomEventPayloadMap[RoomEventType]

export interface RoomMessageAppendedPayload {
  /** 服务端完整消息（id/timestamp/role/playerName）——客户端直接 append，无需重建。 */
  message: Message
  /** Client-supplied identity. Match it only for the authenticated author's own echo. */
  actionId?: string
  /** 发言者（玩家消息 roleName=username；KP 消息 roleName='KP'）。 */
  author: { userId: number; roleName: string }
}

export interface RoomStatePatchPayload {
  path: string
  value: unknown
}

export interface RoomMetaPayload {
  phase: RoomPhase
  turnWindowMs: number
  members: RoomMemberInfo[]
}

/** 服务端增量事件（room:event 帧）。 */
export interface RoomEventFrame {
  roomId: string
  seq: number
  eventType: RoomEventType
  payload: RoomEventPayload
}

export type KpPauseReason = 'queue_full' | 'provider_limited' | 'timeout'

/** 房间全量快照（room:state 帧；与 server RoomSnapshot 对齐）。 */
export interface RoomSnapshot {
  seq: number
  phase: RoomPhase
  storyId: string | null
  messages: Message[]
  /** Older messages are available through the room history endpoint. Null starts at the newest archived message. */
  transcript?: { before: string | null }
  characters: Record<string, unknown>
  clues: { id: string; description: string }[]
  scene: string | null
  ending: unknown | null
  turnWindowMs: number
  /** KP is paused until the current owner completes provider setup. */
  kpSetupRequired?: boolean
  kpPauseReason?: KpPauseReason | null
  kpRetryAt?: number
  /** Maximum retained conversation history sent to KP for this room, in characters. */
  contextBudgetChars?: number
  updatedAt: number
}

export interface RoomHistoryPage {
  messages: Message[]
  nextBefore: string | null
}

export type RoomActionReceiptStatus = 'pending' | 'completed' | 'cancelled'

export type RoomActionResult =
  | { status: RoomActionReceiptStatus; messageId: string }
  | { status: 'busy' | 'retry' | 'rejected'; error: string; code: string }

/** 服务端房间帧（room:*，统一入口，roomStore 按 type 分流）。 */
export type RoomServerFrame =
  | { type: 'room:state'; roomId: string; snapshot: RoomSnapshot; seq: number; actionReceipts?: true; actionQueueAcks?: true; kpTurnPending?: boolean; members?: RoomMemberInfo[] }
  | { type: 'room:event'; roomId: string; seq: number; eventType: RoomEventType; payload: RoomEventFrame['payload'] }
  | { type: 'room:sync:done'; roomId: string; seq: number; actionReceipts?: true; actionQueueAcks?: true }
  | RoomActionQueuedFrame
  | ({ type: 'room:action:result'; roomId: string; actionId: string } & RoomActionResult)
  | { type: 'room:error'; roomId: string; error: string; removedReason?: RoomRemovedReason }

/** 持久队列确认：邮箱已提交该行动（worker 尚未执行）；`expiresAt` = 服务端保留截止。 */
export interface RoomActionQueuedFrame {
  type: 'room:action:queued'
  roomId: string
  actionId: string
  /** Row retention from the server's receipt time; clock-skew safe. */
  ttlMs: number
  expiresAt: number
}

/** Graceful gateway drain notification frame; kept outside RoomServerFrame. */
export interface RoomDrainFrame {
  type: 'room:drain'
  runId: string
  deploymentSha: string
  actionId: string
  replicaId: string
  instanceId: string
  controllerEpoch: string
}

/** Ended room summary projected onto room list responses (game hub archive cards). */
export interface RoomEndingSummary {
  title?: string
  outcome?: string
  endedAt?: number
}

/** REST /api/rooms 响应（roomService 客户端契约）。 */
export interface RoomListItem {
  roomId: string
  inviteCode: string
  storyId: string | null
  phase: RoomPhase
  updatedAt: number
  role?: RoomMemberRole
  ending?: RoomEndingSummary
}

/** REST /api/rooms/solo 响应——默认返回未结束单人局，传入 ?includeEnded=1 时包含已完结存档（ADR-0002；solo 无邀请码）。 */
export interface SoloRoomListItem {
  roomId: string
  storyId: string | null
  phase: RoomPhase
  updatedAt: number
  /** 进度摘要（消息流最后一条内容截断；已完结且无消息时回退结局摘要或标题）。 */
  preview: string
  ending?: RoomEndingSummary
}

export interface RoomDetail {
  roomId: string
  inviteCode: string
  storyId: string | null
  phase: RoomPhase
  ownerId: number
  members: RoomMemberInfo[]
  state: Record<string, unknown>
  createdAt: number
}

export interface CharacterListItem {
  id: string
  name: string
  sheet: Record<string, unknown>
  updatedAt: number
}

/** 房间动作（room:action 帧）。 */
export type RoomAction =
  | { type: 'chat'; payload: { content: string } }
  | { type: 'retry_kp' }
