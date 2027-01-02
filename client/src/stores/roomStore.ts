/**
 * roomStore — 客户端多人房间视图模型（Phase B3/B4/C1，架构方案 v2.0 §6.3）。
 *
 * 与单机 gameStore 的关键差异：**本 store 不产生任何房间状态**，全部状态
 * 由服务端 RoomService 广播（全序 seq），本 store 只做两件事：
 *   1) 订阅 room:event 增量，按 seq 顺序应用到本地视图模型；
 *   2) 缺口过大/加入时接收 room:state 全量快照，整体替换本地状态。
 *
 * 状态来源只有一个（服务端权威），因此不存在对账冲突；客户端发送的
 * room:action 不做乐观 UI——消息会经 room:event 回灌，UI 以服务端为准。
 *
 * 生命周期（joinRoom 幂等）：
 *   idle ──joinRoom()──▶ joining ──room:state──▶ joined
 *                                        │
 *                                        ├─ 断线重连 ──room:sync──▶ 增量补齐
 *                                        └─ leaveRoom() ──▶ idle
 */
import { defineStore } from 'pinia'
import { computed, ref, shallowReactive } from 'vue'
import type { KpPauseReason, RoomPhase, RoomMemberInfo, RoomMemberRole, RoomServerFrame, RoomSnapshot, RoomEventType, RoomEventPayloadMap, RoomMessageAppendedPayload, RoomStatePatchPayload, RoomMetaPayload, RoomRemovedReason } from '../../../shared/types/room'
import type { Message, DiceMessage } from '../../../shared/types/game'
import type { COCCharacterSheet } from '../../../shared/types/character'
import { CHAT_CONFIRMATION_TIMEOUT_MS, STORAGE_RETRY_DELAYS_MS } from '../../../shared/constants/roomChatRetry'
import {
  CHAT_DURABLE_WINDOW_MS, initialChatDelivery, transitionChatDelivery, unreconciledChatWindowMs,
  type ChatDeliveryEvent, type ChatDeliverySnapshot, type ChatRetryCause, type ChatRetryPolicy,
} from '../../../shared/constants/chatRetryMachine'
import { getBridge } from '../platform'

export type RoomConnectionState = 'idle' | 'joining' | 'joined' | 'error'

/**
 * 被移出房间的原因（成员资格自检，ADR-0005 治理提示）：
 *  - kicked：房主踢出（room_meta 后成员列表不再含自己）
 *  - dissolved：房间解散（REST 轮询 roomDetail 404 兜底——解散无广播）
 * 仅非主动离开置位；leaveRoom()/leaveAndClear() 是主动离开，不触发。
 */
export type { RoomRemovedReason } from '../../../shared/types/room'

/** 全局帧订阅只挂接一次（roomStore 是 pinia 单例，多页面复用同一实例）。 */
let frameBridgeWired = false
let frameBridgeOff: (() => void) | null = null
let reconnectOff: (() => void) | null = null
let pendingSeq = 0

export interface RoomMessageRecord {
  id: string
  timestamp: number
  role: 'kp' | 'player' | 'system'
  playerName?: string
  content: string
  isStreaming?: boolean
  /** 乐观消息标记（唯一乐观面 = 自己的 chat，ADR-0002；服务端 echo 到达后移除）。 */
  pending?: boolean
  sendError?: string
  /** 结构化骰子字段透传（#79）：服务端 rule-engine DiceMessage 完整过 wire/快照，
   *  record 原样持有，toMessage 不再剥掉；旧快照消息无这两个字段（可选，正则兜底）。 */
  type?: DiceMessage['type']
  result?: DiceMessage['result']
}

interface PendingChat {
  message: RoomMessageRecord
  cause?: ChatRetryCause
  /** A server snapshot can already contain the accepted message under its server ID. */
  outsideTranscript?: boolean
  timer?: ReturnType<typeof setTimeout>
  /** Single owner of this action id's delivery budget. */
  delivery: ChatDeliverySnapshot
}

function toMessage(m: RoomMessageRecord): Message {
  if (m.role === 'player') {
    return { id: m.id, timestamp: m.timestamp, role: 'player', playerName: m.playerName ?? '调查员', content: m.content }
  }
  if (m.role === 'system') {
    // #79：结构化骰子字段透传（wire/快照里服务端已带 type/result，store 边界不再剥掉）；
    // 旧消息无字段时回落纯文本 SystemMessage，形状不变。
    if (m.type === 'dice') {
      return { id: m.id, timestamp: m.timestamp, role: 'system', type: 'dice', content: m.content, result: m.result }
    }
    return { id: m.id, timestamp: m.timestamp, role: 'system', content: m.content }
  }
  return { id: m.id, timestamp: m.timestamp, role: 'kp', content: m.content, isStreaming: m.isStreaming }
}

export const useRoomStore = defineStore('room', () => {
  /** 当前所在房间 id（未加入为 null）。 */
  const roomId = ref<string | null>(null)
  /** 房间邀请码（owner 视角展示用）。 */
  const inviteCode = ref('')
  /** 房间阶段。 */
  const phase = ref<RoomPhase>('lobby')
  /** 剧本 id（owner 开始游戏后存在）。 */
  const storyId = ref<string | null>(null)
  /** 当前场景。 */
  const scene = ref<string | null>(null)
  /** 成员列表（room_meta 事件更新；member 加入/离开无专门事件，REST 刷新兜底）。 */
  const members = ref<RoomMemberInfo[]>([])
  /** 消息流（服务端权威，按 seq 应用）。 */
  const messages = ref<RoomMessageRecord[]>([])
  const historyCursor = ref<string | null | undefined>()
  const canLoadHistory = computed(() => historyCursor.value !== undefined)
  const historyLoading = ref(false)
  const historyError = ref('')
  let transcriptGeneration = 0
  let actionReceipts = false
  /** Server acknowledges durable queue commits (`room:action:queued`). */
  let actionQueueAcks = false
  let leavingRoom: { roomId: string } | null = null
  const pendingChats = shallowReactive(new Map<string, PendingChat>())
  const chatRetryNotices = computed(() => [...pendingChats.values()].flatMap(({ message, outsideTranscript }) =>
    outsideTranscript && message.sendError ? [message] : [],
  ))
  const chatError = ref('')
  /** 线索列表。 */
  const clues = ref<{ id: string; description: string }[]>([])
  /** 角色卡组（characterId → sheet）。 */
  const characters = ref<Record<string, unknown>>({})
  /** 结局（房间 ended 后存在）。 */
  const ending = ref<unknown | null>(null)
  /** KP turn is paused until the current owner completes AI setup. */
  const kpSetupRequired = ref(false)
  const kpPauseReason = ref<KpPauseReason | null>(null)
  const kpRetryAt = ref(0)
  /** 连接状态。 */
  const connectionState = ref<RoomConnectionState>('idle')
  /** 错误信息（error 状态时展示）。 */
  const errorMessage = ref('')
  /** 已应用的最高 seq（增量对账水位；0 = 未同步）。 */
  const lastSeq = ref(0)
  /** 是否正在同步（加入/重连补齐中）。 */
  const isSyncing = ref(false)

  /** 当前用户 id（joinRoom 时经 me() 获取，用于 isOwner 判定）。 */
  const selfUserId = ref<number | null>(null)
  /** 房主 id（REST 详情）。 */
  const ownerId = ref<number | null>(null)

  /** 非主动离开房间的原因（kicked/dissolved；null = 在房内或主动离开）。 */
  const removedReason = ref<RoomRemovedReason | null>(null)
  /** 「你已成为房主」一次性提示（房主转让 → room_meta 后本人 role 变 owner 触发，展示后清除）。 */
  const promotedNotice = ref(false)

  /** 当前用户是否为房主。 */
  const isOwner = computed(() => ownerId.value !== null && ownerId.value === selfUserId.value)

  const isPlaying = computed(() => phase.value === 'playing')
  const isEnded = computed(() => phase.value === 'ended')

  /** 自己的成员信息（昵称/绑定角色卡用）。 */
  const selfMember = computed(() => members.value.find((m) => m.userId === selfUserId.value) ?? null)
  /** 当前用户在房间中的角色。 */
  const selfRole = computed<RoomMemberRole | null>(() => selfMember.value?.role ?? null)
  /** 当前用户是否为只读观战者。 */
  const isObserver = computed(() => selfRole.value === 'observer')
  /** 自己的昵称（乐观消息 + 结局页署名）。 */
  const selfName = computed(() => selfMember.value?.username ?? '调查员')
  /** 是否已就绪（等待室软信号；owner/observer 无 ready 语义，恒 false）。 */
  const selfReady = computed(() => {
    if (isOwner.value || isObserver.value) return false
    return selfMember.value?.ready === true
  })
  /** 自己绑定的角色卡（state_patch 服务端推平，客户端零变更器）。 */
  const selfCharacterSheet = computed(() => {
    const cid = selfMember.value?.characterId
    if (!cid) return null
    return (characters.value[cid] as COCCharacterSheet | undefined) ?? null
  })
  /** KP 回合进行中（发消息后置位，KP 回复到达后清位——推进中占位）。 */
  const awaitingKp = ref(false)

  /** 归一化服务端快照 → 本地视图模型。 */
  function applySnapshot(snap: RoomSnapshot): void {
    lastSeq.value = typeof snap.seq === 'number' ? snap.seq : 0
    phase.value = snap.phase ?? 'lobby'
    storyId.value = snap.storyId ?? null
    scene.value = snap.scene ?? null
    clues.value = Array.isArray(snap.clues) ? snap.clues : []
    ending.value = snap.ending ?? null
    kpSetupRequired.value = snap.kpSetupRequired === true
    kpPauseReason.value = snap.kpPauseReason ?? null
    kpRetryAt.value = snap.kpRetryAt ?? 0
    if (kpSetupRequired.value || kpPauseReason.value) awaitingKp.value = false
    characters.value = (snap.characters && typeof snap.characters === 'object') ? snap.characters : {}
    resetHistory(snap.transcript?.before)
    messages.value = Array.isArray(snap.messages) ? [...snap.messages] : []
    for (const [actionId, pending] of pendingChats) {
      if (pending.outsideTranscript) continue
      if (pending.cause === 'busy') {
        messages.value.push(pending.message)
      } else {
        pendingChats.set(actionId, { ...pending, outsideTranscript: true })
      }
    }
  }

  function resetHistory(before?: string | null): void {
    transcriptGeneration++
    historyCursor.value = before
    historyLoading.value = false
    historyError.value = ''
  }

  async function loadEarlierMessages(): Promise<void> {
    const rid = roomId.value
    const before = historyCursor.value
    if (!rid || before === undefined || historyLoading.value) return
    const generation = transcriptGeneration
    historyLoading.value = true
    historyError.value = ''
    try {
      const page = await getBridge().roomHistory(rid, before)
      if (generation !== transcriptGeneration) return
      const present = new Set(messages.value.map((message) => message.id))
      const earlier = page.messages.filter((message) => !present.has(message.id))
      messages.value = [...earlier, ...messages.value]
      historyCursor.value = page.nextBefore ?? undefined
    } catch {
      if (generation === transcriptGeneration) historyError.value = '暂时无法读取更早的消息，请重试。'
    } finally {
      if (generation === transcriptGeneration) historyLoading.value = false
    }
  }

type RoomEventPayload = RoomEventPayloadMap[RoomEventType]

  /** 应用增量事件（按 seq 严格递增，服务端已保证全序）。 */
  function applyEvent(seq: number, eventType: RoomEventType, payload: RoomEventPayload): void {
    if (seq <= lastSeq.value) return // 乱序/重复帧丢弃（幂等）
    lastSeq.value = seq

    switch (eventType) {
      case 'message_appended': {
        const p = payload as RoomMessageAppendedPayload
        if (!p?.message || typeof p.message.content !== 'string') break
        if (p.message.role === 'player' && p.author?.userId === selfUserId.value) {
          if (p.actionId) {
            clearPendingChat(p.actionId)
          } else {
            const idx = messages.value.findIndex((m) => m.pending && !pendingChats.has(m.id) && m.content === p.message.content)
            if (idx >= 0) messages.value.splice(idx, 1)
          }
        } else if (p.message.role !== 'player') {
          awaitingKp.value = false
        }
        const idx = messages.value.findIndex((m) => m.id === p.message.id)
        if (idx >= 0) messages.value[idx] = p.message
        else messages.value.push(p.message)
        break
      }
      case 'state_patch': {
        const p = payload as RoomStatePatchPayload
        if (!p || typeof p.path !== 'string') break
        applyPathPatch(p.path, p.value)
        break
      }
      case 'room_meta': {
        const p = payload as RoomMetaPayload
        if (!p) break
        if (typeof p.phase === 'string') phase.value = p.phase
        if (Array.isArray(p.members)) {
          pruneLobbyCharacters(p.members)
          applyRoomMembers(p.members)
        }
        break
      }
    }
  }

  function pruneLobbyCharacters(nextMembers: RoomMemberInfo[]): void {
    if (phase.value !== 'lobby') return
    const next = new Map(nextMembers.map((member) => [member.userId, member.characterId]))
    const changed = members.value.some(({ userId, characterId }) =>
      !next.has(userId) || (characterId && characterId !== next.get(userId)))
    if (!changed) return
    const bound = new Set(next.values())
    characters.value = Object.fromEntries(Object.entries(characters.value).filter(([id]) => bound.has(id)))
  }

  function applyRoomMembers(nextMembers: RoomMemberInfo[]): void {
    const owner = nextMembers.find((member) => member.role === 'owner')
    if (owner) {
      if (owner.userId === selfUserId.value && ownerId.value !== null && ownerId.value !== owner.userId) {
        promotedNotice.value = true
      }
      ownerId.value = owner.userId
    }
    members.value = nextMembers
    if (selfUserId.value !== null && connectionState.value !== 'idle' && removedReason.value === null &&
        leavingRoom?.roomId !== roomId.value &&
        !nextMembers.some((member) => member.userId === selfUserId.value)) {
      removedReason.value = 'kicked'
    }
  }

  /** 应用 state_patch 路径补丁（characters.<id> 全量替换 / clues 全量 / scene / ending）。 */
  function applyPathPatch(path: string, value: unknown): void {
    if (path === 'kpPauseReason') {
      kpPauseReason.value = value === 'queue_full' || value === 'provider_limited' || value === 'timeout' ? value : null
      if (kpPauseReason.value) awaitingKp.value = false
      return
    }
    if (path === 'kpRetryAt') {
      kpRetryAt.value = typeof value === 'number' ? value : 0
      return
    }
    if (path === 'kpSetupRequired') {
      kpSetupRequired.value = value === true
      if (kpSetupRequired.value) awaitingKp.value = false
      return
    }
    if (path === 'clues') {
      if (Array.isArray(value)) clues.value = value as { id: string; description: string }[]
      return
    }
    if (path === 'scene') {
      scene.value = typeof value === 'string' ? value : null
      return
    }
    if (path === 'ending') {
      ending.value = value ?? null
      return
    }
    if (path.startsWith('characters.')) {
      const id = path.slice('characters.'.length)
      if (value && typeof value === 'object') {
        const cur = characters.value[id]
        // 服务端全量 sheet 补丁：合并（保留本地展示字段）
        characters.value = { ...characters.value, [id]: { ...(cur as object), ...(value as object) } }
      }
      return
    }
    // 未知路径忽略（服务端未来扩展字段的兼容策略）
  }

  function acceptActionReceipts(supported: boolean): void {
    actionReceipts = supported
    if (!supported && pendingChats.size > 0) {
      for (const actionId of pendingChats.keys()) clearPendingChat(actionId)
      chatError.value = '当前服务器无法确认刚才的消息，请先查看聊天记录。'
    }
  }

  function finishJoin(retryChats: boolean): void {
    connectionState.value = 'joined'
    errorMessage.value = ''
    if (!retryChats || !actionReceipts || leavingRoom?.roomId === roomId.value) return
    const at = Date.now()
    for (const actionId of pendingChats.keys()) advanceChat(actionId, { type: 'resume', at })
  }

  /** 分发服务端帧（roomStore 唯一入口）。 */
  function handleServerFrame(frame: RoomServerFrame): void {
    if (!frame || typeof frame !== 'object') return
    switch (frame.type) {
      case 'room:state': {
        if (frame.roomId !== roomId.value) return
        const joining = connectionState.value === 'joining'
        isSyncing.value = false
        acceptActionReceipts(frame.actionReceipts === true)
        actionQueueAcks = frame.actionQueueAcks === true
        applySnapshot(frame.snapshot)
        if (Array.isArray(frame.members)) applyRoomMembers(frame.members)
        // A pending receipt may trigger a snapshot that already includes the Keeper reply.
        if (kpSetupRequired.value || (frame.kpTurnPending === false && pendingChats.size === 0)) {
          awaitingKp.value = false
        }
        finishJoin(joining)
        break
      }
      case 'room:event': {
        if (frame.roomId !== roomId.value) return
        applyEvent(frame.seq, frame.eventType, frame.payload)
        break
      }
      case 'room:sync:done': {
        if (frame.roomId !== roomId.value) return
        isSyncing.value = false
        actionQueueAcks = frame.actionQueueAcks === true
        if (connectionState.value === 'joining') {
          acceptActionReceipts(frame.actionReceipts === true)
          finishJoin(true)
        }
        break
      }
      case 'room:action:queued': {
        if (frame.roomId !== roomId.value || !pendingChats.has(frame.actionId)) return
        const at = Date.now()
        // The server's absolute clock may be behind or ahead; only the relative
        // hold is safe to compare against this client's timers.
        const ttlMs = typeof frame.ttlMs === 'number' ? frame.ttlMs : Math.max(0, frame.expiresAt - at)
        advanceChat(frame.actionId, { type: 'queued', at, expiresAt: at + ttlMs })
        break
      }
      case 'room:action:result': {
        if (frame.roomId !== roomId.value || !pendingChats.has(frame.actionId)) return
        if (frame.status === 'rejected') {
          clearPendingChat(frame.actionId)
          awaitingKp.value = false
          chatError.value = frame.error
          break
        }
        advanceChat(frame.actionId, {
          type: 'result', at: Date.now(), status: frame.status,
          code: 'code' in frame ? frame.code : undefined,
          error: 'error' in frame ? frame.error : undefined,
        })
        if ('messageId' in frame) {
          const pending = clearPendingChat(frame.actionId)
          if (pending && !messages.value.some((message) => message.id === frame.messageId)) {
            // A receipt can arrive when the echo was missed. Sync the authoritative transcript.
            resync()
          }
          awaitingKp.value = frame.status === 'pending' && !kpSetupRequired.value && !kpPauseReason.value
          if (frame.status === 'cancelled') chatError.value = '行动已接收，但在处理前已取消。'
        }
        break
      }
      case 'room:error': {
        if (frame.roomId && frame.roomId !== roomId.value) return
        if (frame.removedReason && removedReason.value === null && connectionState.value !== 'idle' &&
            leavingRoom?.roomId !== roomId.value) {
          removedReason.value = frame.removedReason
        }
        errorMessage.value = frame.error
        connectionState.value = 'error'
        isSyncing.value = false
        awaitingKp.value = false
        break
      }
    }
  }

  /** REST 刷新房间元信息（成员/阶段/剧本）——加入后与成员变更后调用。 */
  async function refreshMeta(): Promise<void> {
    const rid = roomId.value
    if (!rid) return
    const requestedAt = lastSeq.value
    try {
      const detail = await getBridge().roomDetail(rid)
      if (roomId.value !== rid) return
      inviteCode.value = detail.inviteCode
      if (lastSeq.value !== requestedAt) return
      phase.value = detail.phase
      storyId.value = detail.storyId
      pruneLobbyCharacters(detail.members)
      members.value = detail.members
      ownerId.value = detail.ownerId
      // 资格自检也适用于 REST 全量（room_meta 之外的路径：入房即不在成员列表 → 被移出）
      if (removedReason.value === null && selfUserId.value !== null && leavingRoom?.roomId !== roomId.value) {
        const stillMember = detail.members.some((m) => m.userId === selfUserId.value)
        if (!stillMember) removedReason.value = 'kicked'
      }
    } catch {
      // REST 失败不阻塞房间（WS 流仍可用）；成员列表留待 room_meta 事件
    }
  }

  /** 加入房间并等待全量快照。同一房间重连时保留待确认的聊天。 */
  async function joinRoom(rid: string): Promise<void> {
    if (leavingRoom?.roomId === rid) return
    if (roomId.value === rid) {
      if (connectionState.value === 'joining' || connectionState.value === 'joined') return
    } else {
      leaveRoom()
    }
    // 首次使用时挂接全局帧路由 + 重连通知（一次）
    if (!frameBridgeWired) {
      frameBridgeWired = true
      frameBridgeOff = getBridge().onRoomFrame((frame) => {
        handleServerFrame(frame)
      })
      // 审查修复 #2：断线自动重连成功后重新订阅房间（服务端 socket 订阅已丢）
      reconnectOff = getBridge().onReconnect(() => {
        const rid2 = roomId.value
        if (!rid2 || leavingRoom?.roomId === rid2 || (connectionState.value !== 'joined' && connectionState.value !== 'joining')) return
        // Timers do not burn attempts while the verified replacement socket is being established.
        const at = Date.now()
        for (const actionId of pendingChats.keys()) advanceChat(actionId, { type: 'ws_disconnected', at })
        connectionState.value = 'joining'
        isSyncing.value = true
        try {
          getBridge().sendRoomFrame('room:join', { roomId: rid2, lastSeq: lastSeq.value })
          void refreshMeta()
        } catch {
          connectionState.value = 'error'
          isSyncing.value = false
        }
      })
    }
    roomId.value = rid
    connectionState.value = 'joining'
    isSyncing.value = true
    errorMessage.value = ''

    try {
      await getBridge().connectWs()
      // 当前用户 id（isOwner 判定用）
      try {
        const me = await getBridge().me()
        selfUserId.value = Number(me.user.id)
      } catch { selfUserId.value = null }
      getBridge().sendRoomFrame('room:join', { roomId: rid, lastSeq: lastSeq.value })
      await refreshMeta()
    } catch (err) {
      connectionState.value = 'error'
      isSyncing.value = false
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  }

  /** 离开房间：发送 room:leave → 清理本地状态。 */
  function leaveRoom(): void {
    leavingRoom = null
    const rid = roomId.value
    if (rid) {
      try {
        getBridge().sendRoomFrame('room:leave', { roomId: rid })
      } catch {
        // 未连接时忽略（本地清理照常）
      }
    }
    roomId.value = null
    inviteCode.value = ''
    phase.value = 'lobby'
    storyId.value = null
    scene.value = null
    members.value = []
    for (const actionId of pendingChats.keys()) clearPendingChat(actionId)
    actionReceipts = false
    chatError.value = ''
    messages.value = []
    resetHistory()
    clues.value = []
    characters.value = {}
    ending.value = null
    kpSetupRequired.value = false
    kpPauseReason.value = null
    kpRetryAt.value = 0
    connectionState.value = 'idle'
    errorMessage.value = ''
    lastSeq.value = 0
    isSyncing.value = false
    awaitingKp.value = false
    selfUserId.value = null
    ownerId.value = null
    removedReason.value = null
    promotedNotice.value = false
  }

  /** 主动离开房间（REST 删行 + WS 退订 + 本地清理）——ADR-0005 成员离开入口。
   *  与 leaveRoom 的差别：调服务端 leave 领域动作（owner 离开会触发转让/解散）。
   *  失败仍本地清理（房间本地不再可达）。 */
  async function leaveAndClear(): Promise<void> {
    const rid = roomId.value
    if (rid) {
      if (leavingRoom?.roomId === rid) return
      const leaveToken = { roomId: rid }
      leavingRoom = leaveToken
      try {
        await getBridge().roomLeave(rid)
      } catch {
        // 服务端失败不阻塞离开：本地照常清理（REST 是尽力而为）
      }
      if (leavingRoom === leaveToken && roomId.value === rid) leaveRoom()
      if (leavingRoom === leaveToken) leavingRoom = null
      return
    }
    leaveRoom()
  }

  /** 断线重连增量补齐：向服务端请求 lastSeq 之后的增量（缺口过大 → 全量快照）。 */
  function resync(): void {
    const rid = roomId.value
    if (!rid) return
    isSyncing.value = true
    try {
      getBridge().sendRoomFrame('room:sync', { roomId: rid, lastSeq: lastSeq.value })
    } catch (err) {
      isSyncing.value = false
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  }

  function clearPendingChat(actionId: string): boolean {
    const pending = pendingChats.get(actionId)
    if (!pending) return false
    clearTimeout(pending.timer)
    pendingChats.delete(actionId)
    const idx = messages.value.findIndex((message) => message.id === actionId)
    if (idx >= 0) messages.value.splice(idx, 1)
    return true
  }

  function chatPolicy(): ChatRetryPolicy {
    return {
      confirmationMs: CHAT_CONFIRMATION_TIMEOUT_MS,
      retryDelaysMs: STORAGE_RETRY_DELAYS_MS,
      durable: actionQueueAcks,
    }
  }

  function chatWindowMs(): number {
    return actionQueueAcks ? CHAT_DURABLE_WINDOW_MS : unreconciledChatWindowMs(STORAGE_RETRY_DELAYS_MS)
  }

  /** Arm the ambiguity or backoff timer; a stale timer never advances a newer state. */
  function armChatTimer(actionId: string, at: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      const current = pendingChats.get(actionId)
      if (!current || current.timer !== timer) return
      pendingChats.set(actionId, { ...current, timer: undefined })
      // A room error or an in-flight leave keeps the chat manual until the room returns.
      if (connectionState.value !== 'joined' || leavingRoom?.roomId === roomId.value || removedReason.value !== null) {
        advanceChat(actionId, { type: 'result', at: Date.now(), status: 'retry', code: 'connection_unavailable' })
        return
      }
      advanceChat(actionId, { type: 'timer', at: Date.now() })
    }, Math.max(0, at - Date.now()))
    return timer
  }

  /**
   * Apply one delivery event and perform its single effect: send, retry timer,
   * manual notice, or settlement. Every path for one action id goes through here.
   */
  function advanceChat(actionId: string, event: ChatDeliveryEvent): void {
    const pending = pendingChats.get(actionId)
    if (!pending) return
    const step = transitionChatDelivery(pending.delivery, event, chatPolicy())
    if (
      step.state === pending.delivery
      && !step.dispatch
      && step.timerAt === undefined
      && step.manualReason === undefined
    ) {
      return
    }
    clearTimeout(pending.timer)
    const next: PendingChat = {
      ...pending,
      delivery: step.state,
      cause: step.state.state === 'exhausted' ? step.state.cause : undefined,
      timer: undefined,
    }
    const notice = step.manualReason
    if (notice !== undefined) next.message = { ...pending.message, sendError: notice }
    else if (step.state.state !== pending.delivery.state) next.message = { ...pending.message, sendError: undefined }
    if (step.timerAt !== undefined) next.timer = armChatTimer(actionId, step.timerAt)
    pendingChats.set(actionId, next)
    if (!pending.outsideTranscript && next.message !== pending.message) {
      const idx = messages.value.findIndex((entry) => entry.id === actionId)
      if (idx >= 0) messages.value[idx] = next.message
    }
    if (step.manualReason !== undefined) awaitingKp.value = false
    if (step.dispatch) sendChatFrame(actionId, next.message.content)
  }

  function sendChatFrame(actionId: string, content: string): void {
    const rid = roomId.value
    if (!rid) return
    try {
      getBridge().sendRoomFrame('room:action', {
        roomId: rid, actionId, action: { type: 'chat', payload: { content } },
      })
    } catch {
      advanceChat(actionId, { type: 'result', at: Date.now(), status: 'retry', code: 'send_failed' })
    }
  }

  function retryPendingChat(actionId: string): void {
    const pending = pendingChats.get(actionId)
    if (!actionReceipts || leavingRoom?.roomId === roomId.value || connectionState.value !== 'joined' ||
        pending?.delivery.state !== 'exhausted' || !pending.message.sendError) return
    awaitingKp.value = phase.value === 'playing' && !kpSetupRequired.value && !kpPauseReason.value
    advanceChat(actionId, { type: 'dispatch', at: Date.now(), budgetMs: chatWindowMs() })
  }

  /** 发送聊天消息：本地乐观追加，收到送达回执或服务端回显后对齐。 */
  function sendChat(content: string): void {
    const rid = roomId.value
    if (!rid || connectionState.value !== 'joined') return
    if (isObserver.value) {
      chatError.value = '观战者仅可旁观，无法发言。'
      return
    }
    const trimmed = content.trim()
    if (!trimmed) return
    chatError.value = ''
    const id = globalThis.crypto?.randomUUID?.() ??
      ['local', Date.now(), pendingSeq++, Math.random().toString(36).slice(2)].join('_')
    const draft: RoomMessageRecord = {
      id, timestamp: Date.now(), role: 'player', playerName: selfName.value, content: trimmed, pending: true,
    }
    messages.value.push(draft)
    awaitingKp.value = !actionReceipts || (phase.value === 'playing' && !kpSetupRequired.value && !kpPauseReason.value)
    if (actionReceipts) {
      pendingChats.set(id, { message: draft, delivery: initialChatDelivery(Date.now(), chatWindowMs()) })
      advanceChat(id, { type: 'dispatch', at: Date.now() })
      return
    }
    try {
      getBridge().sendRoomFrame('room:action', { roomId: rid, action: { type: 'chat', payload: { content: trimmed } } })
    } catch (err) {
      const idx = messages.value.findIndex((m) => m.id === id)
      if (idx >= 0) messages.value.splice(idx, 1)
      awaitingKp.value = false
      chatError.value = err instanceof Error ? err.message : String(err)
    }
  }

  /** Ask the current room owner to resume a preserved KP opening/turn. */
  function retryKpTurn(): void {
    const rid = roomId.value
    if (!rid || connectionState.value !== 'joined' || !isOwner.value || (!kpSetupRequired.value && !kpPauseReason.value)) return
    try {
      getBridge().sendRoomFrame('room:action', { roomId: rid, action: { type: 'retry_kp' } })
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  }

  /** 等待室就绪/取消（软信号；owner 无 ready 语义，服务端 409——UI 不暴露给房主）。 */
  async function setReady(ready: boolean): Promise<void> {
    const rid = roomId.value
    if (!rid) return
    try {
      await getBridge().roomSetReady(rid, ready)
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  }

  /** 房主踢出成员。 */
  async function kickMember(userId: number): Promise<void> {
    const rid = roomId.value
    if (!rid) return
    try {
      await getBridge().roomKickMember(rid, userId)
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  }

  /** 房主主动转让给成员（userId → 新 owner）。 */
  async function transferOwner(userId: number): Promise<void> {
    const rid = roomId.value
    if (!rid) return
    try {
      await getBridge().roomTransfer(rid, userId)
    } catch (err) {
      errorMessage.value = err instanceof Error ? err.message : String(err)
    }
  }

  return {
    roomId,
    inviteCode,
    phase,
    storyId,
    scene,
    members,
    messages,
    canLoadHistory,
    historyLoading,
    historyError,
    loadEarlierMessages,
    clues,
    characters,
    ending,
    kpSetupRequired,
    kpPauseReason,
    kpRetryAt,
    connectionState,
    errorMessage,
    lastSeq,
    isSyncing,
    isOwner,
    isObserver,
    isPlaying,
    isEnded,
    selfUserId,
    removedReason,
    promotedNotice,
    selfMember,
    selfRole,
    selfName,
    selfReady,
    selfCharacterSheet,
    awaitingKp,
    joinRoom,
    leaveRoom,
    leaveAndClear,
    resync,
    sendChat,
    retryPendingChat,
    chatRetryNotices,
    chatError,
    retryKpTurn,
    setReady,
    kickMember,
    transferOwner,
    refreshMeta,
    handleServerFrame,
    // 视图辅助
    toMessage,
  }
})
