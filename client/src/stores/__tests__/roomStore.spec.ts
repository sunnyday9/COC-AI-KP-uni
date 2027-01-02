/**
 * roomStore unit tests (Phase B3/C1) — event-driven view model.
 *
 * Driven through the uni stub (no real network): stubUni provides MockSocket
 * for WS frames; REST endpoints (roomDetail/me) are served by requestResponder.
 *
 * Module isolation: the bridge singleton + WSService + the module-level
 * frame-wiring flag live in module scope, so every test reloads the platform
 * and roomStore modules via vi.resetModules() to get fresh instances.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { stubUni, type UniMockState } from '../../platform/__tests__/uniMock'
import { useRoomStore } from '../roomStore'

type RoomStore = ReturnType<typeof useRoomStore>

describe('roomStore', () => {
  let state: UniMockState
  let store: RoomStore

  beforeEach(async () => {
    vi.useFakeTimers()
    vi.resetModules()
    const s = stubUni()
    state = s.state
    state.requestResponder = ({ url }) => {
      if (url.includes('/api/rooms/') && !url.endsWith('/rooms')) {
        return { statusCode: 200, data: { roomId: 'room_x', inviteCode: 'ABC123', storyId: null, phase: 'lobby', ownerId: 1, members: [{ userId: 1, username: 'alice', role: 'owner', characterId: null }], state: {}, createdAt: 1 } }
      }
      if (url.includes('/api/auth/me')) {
        return { statusCode: 200, data: { user: { id: '1', username: 'alice' } } }
      }
      return { statusCode: 200, data: { ok: true } }
    }
    setActivePinia(createPinia())
    const platform = await import('../../platform')
    platform.setToken('test-token')
    const roomModule = await import('../roomStore')
    store = roomModule.useRoomStore()
  })

  afterEach(() => {
    vi.useRealTimers()
    vi.unstubAllGlobals()
  })

  function openSocket(): void {
    const sock = state.sockets[0]
    expect(sock).toBeDefined()
    sock.emitOpen()
  }

  function emitFrame(frame: unknown): void {
    state.sockets[0].emitMessage(frame)
  }

  function sentFrames(): Record<string, unknown>[] {
    return state.sockets[0].sent.map((f) => JSON.parse(f) as Record<string, unknown>)
  }

  const SNAP0 = {
    seq: 0,
    phase: 'lobby',
    storyId: null,
    messages: [],
    characters: {},
    clues: [],
    scene: null,
    ending: null,
    turnWindowMs: 5000,
    updatedAt: 1,
  }

  async function joinAndSync(): Promise<void> {
    const p = store.joinRoom('room_x')
    openSocket()
    await p
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0 })
  }

  /** 以成员身份加入（REST 详情 ownerId=2，我=1 是 member）——治理场景夹具。 */
  async function joinAndSyncAsMember(): Promise<void> {
    state.requestResponder = ({ url }) => {
      if (url.includes('/api/rooms/') && !url.endsWith('/rooms')) {
        return { statusCode: 200, data: { roomId: 'room_x', inviteCode: 'ABC123', storyId: null, phase: 'lobby', ownerId: 2, members: [{ userId: 1, username: 'alice', role: 'member', characterId: null }, { userId: 2, username: 'bob', role: 'owner', characterId: null }], state: {}, createdAt: 1 } }
      }
      if (url.includes('/api/auth/me')) {
        return { statusCode: 200, data: { user: { id: '1', username: 'alice' } } }
      }
      return { statusCode: 200, data: { ok: true } }
    }
    await joinAndSync()
  }

  it('joins a room: connects WS, sends room:join, applies full snapshot', async () => {
    const p = store.joinRoom('room_x')
    expect(store.connectionState).toBe('joining')
    openSocket()
    await p
    expect(store.connectionState).toBe('joining') // still waiting for room:state
    expect(store.isSyncing).toBe(true)

    // Server answers with the full snapshot
    emitFrame({
      type: 'room:state',
      roomId: 'room_x',
      seq: 5,
      snapshot: {
        ...SNAP0,
        seq: 5,
        phase: 'playing',
        storyId: 'story_1',
        messages: [{ id: 'm1', timestamp: 1, role: 'kp', content: 'welcome' }],
        clues: [{ id: 'c1', description: '铜钥匙' }],
        scene: '旧图书馆',
      },
    })
    expect(store.connectionState).toBe('joined')
    expect(store.isSyncing).toBe(false)
    expect(store.lastSeq).toBe(5)
    expect(store.phase).toBe('playing')
    expect(store.storyId).toBe('story_1')
    expect(store.messages).toHaveLength(1)
    expect(store.clues[0].description).toBe('铜钥匙')
    expect(store.scene).toBe('旧图书馆')
    expect(store.isOwner).toBe(true) // me().id=1 == ownerId=1
    expect(store.inviteCode).toBe('ABC123')

    // join frame actually sent on the socket
    expect(sentFrames().some((f) => f.type === 'room:join' && f.roomId === 'room_x')).toBe(true)
  })

  it('applies incremental events in seq order and drops duplicates', async () => {
    await joinAndSync()

    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'message_appended', payload: { message: { id: 'm1', timestamp: 1720000000000, role: 'player', playerName: 'bob', content: 'hello' }, author: { userId: 2, roleName: 'bob' } } })
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'state_patch', payload: { path: 'scene', value: '地下室' } })
    // duplicate seq=1 — must be ignored
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'message_appended', payload: { message: { id: 'm1', timestamp: 1720000000000, role: 'player', playerName: 'bob', content: 'hello' }, author: { userId: 2, roleName: 'bob' } } })

    expect(store.lastSeq).toBe(2)
    expect(store.messages).toHaveLength(1)
    expect(store.messages[0].content).toBe('hello')
    expect(store.scene).toBe('地下室')
  })

  it('loads earlier transcript pages without changing the live cursor or duplicating messages', async () => {
    await joinAndSync()
    const previous = { id: 'm1', timestamp: 1, role: 'system', content: 'A ledger was found.' }
    const recent = { id: 'm2', timestamp: 1, role: 'kp', content: 'The archive is quiet.' }
    const historyRequest = vi.fn(({ url }: { url: string }) => {
      expect(url).toContain('/api/rooms/room_x/history?before=m2')
      return { statusCode: 200, data: { messages: [previous, recent], nextBefore: null } }
    })
    state.requestResponder = historyRequest
    emitFrame({
      type: 'room:state', roomId: 'room_x', seq: 29,
      snapshot: { ...SNAP0, seq: 29, messages: [recent], transcript: { before: 'm2' } },
    })
    expect(store.canLoadHistory).toBe(true)
    await store.loadEarlierMessages()
    expect(historyRequest).toHaveBeenCalledTimes(1)
    expect(store.messages).toEqual([previous, recent])
    expect(store.lastSeq).toBe(29)
    expect(store.canLoadHistory).toBe(false)
  })

  it('applies characters state_patch by merging', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: { ...SNAP0, characters: { char_a: { derived: { hp: 10 } } } } })

    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'state_patch', payload: { path: 'characters.char_a', value: { derived: { hp: 8 } } } })
    expect((store.characters.char_a as { derived: { hp: number } }).derived.hp).toBe(8)
    expect(Object.keys(store.characters.char_a as object)).toEqual(['derived'])
  })

  it('message_appended 携带结构化骰子消息 → record/toMessage 透传 type/result（#79）', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 3, eventType: 'message_appended', payload: { message: { id: 'd1', timestamp: 1720000000000, role: 'system', type: 'dice', content: '侦查检定(常规) d100: 45 / 目标≤60 → 成功', result: { roll: 45, target: 60 } }, author: { userId: 0, roleName: 'KP' } } })
    expect(store.messages).toHaveLength(1)
    expect(store.messages[0].type).toBe('dice')
    expect(store.messages[0].result).toEqual({ roll: 45, target: 60 })
    const m = store.toMessage(store.messages[0])
    expect(m).toMatchObject({ role: 'system', type: 'dice', content: '侦查检定(常规) d100: 45 / 目标≤60 → 成功', result: { roll: 45, target: 60 } })
  })

  it('旧快照/无字段系统消息 → toMessage 产出纯文本形状（正则兜底路径不变，#79）', async () => {
    await joinAndSync()
    // 快照携带存量无字段骰子消息（老局历史）
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 1, snapshot: { ...SNAP0, seq: 1, messages: [{ id: 'd0', timestamp: 1720000000000, role: 'system', content: 'SAN检定 d100: 30 / 目标≤65 → 成功' }] } })
    expect(store.messages).toHaveLength(1)
    expect(store.messages[0].type).toBeUndefined()
    const m = store.toMessage(store.messages[0])
    expect(m).toEqual({ id: 'd0', timestamp: 1720000000000, role: 'system', content: 'SAN检定 d100: 30 / 目标≤65 → 成功' })
    // 增量同样无字段 → 仍纯文本形状
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'message_appended', payload: { message: { id: 'd2', timestamp: 1720000000001, role: 'system', content: 'HP -2' }, author: { userId: 0, roleName: 'KP' } } })
    expect(store.toMessage(store.messages[1])).toEqual({ id: 'd2', timestamp: 1720000000001, role: 'system', content: 'HP -2' })
  })

  it('lobby room_meta drops only unbound cards and playing departures keep their cards', async () => {
    await joinAndSync()
    const alice = { userId: 1, username: 'alice', role: 'owner', characterId: 'a' }
    const bob = { userId: 2, username: 'bob', role: 'member', characterId: 'b' }
    const characters = { a: { playerName: 'alice' }, b: { playerName: 'bob' } }
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: { ...SNAP0, characters }, members: [alice, bob] })
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'room_meta',
      payload: { phase: 'lobby', members: [{ ...alice, characterId: 'new' }, bob] } })
    expect(store.characters).toEqual({ b: characters.b })
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'state_patch',
      payload: { path: 'characters.new', value: { playerName: 'new' } } })
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 3, eventType: 'room_meta',
      payload: { phase: 'playing', members: [{ ...alice, characterId: 'new' }] } })
    expect(Object.keys(store.characters).sort()).toEqual(['b', 'new'])
  })

  it('a lobby ready change keeps the roster until a binding is removed', async () => {
    await joinAndSync()
    const alice = { userId: 1, username: 'alice', role: 'owner', characterId: 'a' }
    const bob = { userId: 2, username: 'bob', role: 'member', characterId: 'a' }
    const characters = { a: { playerName: 'alice' }, old: { playerName: 'previous' } }
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: { ...SNAP0, characters }, members: [alice, bob] })
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'room_meta',
      payload: { phase: 'lobby', members: [alice, { ...bob, ready: true }] } })
    expect(store.characters).toEqual(characters)
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'room_meta',
      payload: { phase: 'lobby', members: [alice] } })
    expect(store.characters).toEqual({ a: characters.a })
  })

  it('room_meta updates phase and members', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 4, eventType: 'room_meta', payload: { phase: 'playing', turnWindowMs: 5000, members: [{ userId: 1, username: 'alice', role: 'owner', characterId: null }, { userId: 2, username: 'bob', role: 'member', characterId: null }] } })
    expect(store.phase).toBe('playing')
    expect(store.members).toHaveLength(2)
  })

  it('room_meta 成员资格自检：成员列表不再含自己 → removedReason=kicked（被踢感知）', async () => {
    await joinAndSyncAsMember()
    expect(store.removedReason).toBeNull()
    expect(store.isOwner).toBe(false)
    // 房主把我（1）移出：room_meta 成员列表只剩 owner（2）→ kicked
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'room_meta', payload: { phase: 'lobby', turnWindowMs: 5000, members: [{ userId: 2, username: 'bob', role: 'owner', characterId: null }] } })
    expect(store.removedReason).toBe('kicked')
  })

  it('room_meta 转让：本人成为 owner → promotedNotice 一次 + isOwner 翻转为 true', async () => {
    await joinAndSyncAsMember()
    // owner（2）把房主转让给我（1）：role member → owner → 一次性提示 + isOwner 翻转
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'room_meta', payload: { phase: 'lobby', turnWindowMs: 5000, members: [{ userId: 1, username: 'alice', role: 'owner', characterId: null }, { userId: 2, username: 'bob', role: 'member', characterId: null }] } })
    expect(store.promotedNotice).toBe(true)
    expect(store.isOwner).toBe(true)
    // 后续 room_meta（成员状态变化）不再重复提示
    store.promotedNotice = false
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'room_meta', payload: { phase: 'lobby', turnWindowMs: 5000, members: [{ userId: 1, username: 'alice', role: 'owner', characterId: null, ready: false }, { userId: 2, username: 'bob', role: 'member', characterId: null, ready: true }] } })
    expect(store.promotedNotice).toBe(false)
  })

  it('selfReady 只反映非房主成员的就绪状态（owner 无 ready 语义）', async () => {
    await joinAndSyncAsMember()
    // 我是 member 且未就绪
    expect(store.selfReady).toBe(false)
    // 就绪 → true
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'room_meta', payload: { phase: 'lobby', turnWindowMs: 5000, members: [{ userId: 1, username: 'alice', role: 'member', characterId: null, ready: true }, { userId: 2, username: 'bob', role: 'owner', characterId: null, ready: false }] } })
    expect(store.selfReady).toBe(true)
    // 被转让成 owner → 无 ready 语义（服务端 owner 行 ready 恒 0）
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'room_meta', payload: { phase: 'lobby', turnWindowMs: 5000, members: [{ userId: 1, username: 'alice', role: 'owner', characterId: null, ready: false }, { userId: 2, username: 'bob', role: 'member', characterId: null, ready: false }] } })
    expect(store.selfReady).toBe(false)
  })

  it('治理动作 REST：setReady / leaveAndClear / kickMember / transferOwner 走对应端点', async () => {
    await joinAndSync()
    await store.setReady(true)
    const readyReq = state.requests.find((r) => r.url.includes('/ready'))
    expect(readyReq).toBeDefined()
    expect(readyReq!.data).toEqual({ ready: true })

    await store.kickMember(2)
    expect(state.requests.some((r) => r.url.includes('/members/2') && r.method === 'DELETE')).toBe(true)

    await store.transferOwner(2)
    const transferReq = state.requests.find((r) => r.url.includes('/transfer'))
    expect(transferReq).toBeDefined()
    expect(transferReq!.data).toEqual({ userId: 2 })

    // leaveAndClear：REST leave + 本地清理（room:leave 也发）
    await store.leaveAndClear()
    expect(state.requests.some((r) => r.url.includes('/leave') && r.method === 'POST')).toBe(true)
    expect(store.roomId).toBeNull()
    expect(store.removedReason).toBeNull() // 主动离开不置被移出标记
    expect(store.promotedNotice).toBe(false)
  })

  it('sendChat appends an optimistic pending message and sends room:action (ADR-0002)', async () => {
    await joinAndSync()
    store.sendChat('  我要调查书架  ')
    // 唯一乐观面：自己的消息立即显示（pending 标记）+ KP 推进中
    expect(store.messages).toHaveLength(1)
    expect(store.messages[0].pending).toBe(true)
    expect(store.messages[0].content).toBe('我要调查书架')
    expect(store.awaitingKp).toBe(true)
    const action = sentFrames().find((f) => f.type === 'room:action')
    expect(action).toBeDefined()
    expect(action!.roomId).toBe('room_x')
    expect((action!.action as { type: string }).type).toBe('chat')
    expect(((action!.action as { payload: { content: string } }).payload).content).toBe('我要调查书架')
  })

  it('retries a busy chat with the original action ID and reconciles identical messages independently', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    store.sendChat('调查书架')
    store.sendChat('调查书架')
    const [first, second] = sentFrames().filter((frame) => frame.type === 'room:action')
    expect(first.actionId).toEqual(expect.any(String))
    expect(second.actionId).not.toBe(first.actionId)

    emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: second.actionId, status: 'busy', error: '房间忙，请稍后重试。' })
    const failed = store.messages.find((message) => message.sendError)
    expect(failed?.sendError).toBe('房间忙，请稍后重试。')
    expect(store.connectionState).toBe('joined')
    store.retryPendingChat(failed!.id)
    expect(sentFrames().at(-1)).toEqual(second)

    const echo = { id: 'second-message', timestamp: 1, role: 'player', playerName: 'alice', content: '调查书架' }
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'message_appended', payload: { message: echo, author: { userId: 1, roleName: 'alice' }, actionId: second.actionId } })
    emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: second.actionId, status: 'completed', messageId: echo.id })
    expect(store.messages.map((message) => [message.id, !!message.pending])).toEqual([[expect.any(String), true], [echo.id, false]])
  })

  it('automatically retries an unavailable chat with the same action on the joined socket', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    store.sendChat('调查故障后的档案')
    const action = sentFrames().at(-1)!
    emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
      status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达。' })

    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toEqual([action])
    await vi.advanceTimersByTimeAsync(1500)

    expect(store.connectionState).toBe('joined')
    expect(state.sockets).toHaveLength(1)
    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toEqual([action, action])
  })

  it.each(['receipt', 'echo'] as const)('cancels a scheduled storage retry on a late %s', async (confirmation) => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    const content = '查阅档案'
    store.sendChat(content)
    const action = sentFrames().at(-1)!
    const retry = { type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
      status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达。' }
    emitFrame(retry)
    if (confirmation === 'receipt') {
      emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
        status: 'pending', messageId: 'accepted' })
    } else {
      emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'message_appended', payload: {
        actionId: action.actionId, author: { userId: 1, roleName: 'alice' },
        message: { id: 'accepted', timestamp: 1, role: 'player', playerName: 'alice', content },
      } })
    }
    emitFrame(retry)
    await vi.advanceTimersByTimeAsync(5500)

    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toEqual([action])
    expect(store.messages.filter((message) => message.pending || message.sendError)).toEqual([])
  })

  it('offers manual retry once an unavailable chat exhausts four automatic retries', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    store.sendChat('继续调查')
    const action = sentFrames().at(-1)!
    const retry = { type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
      status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达。' }
    for (let attempt = 1; attempt <= 4; attempt++) {
      emitFrame(retry)
      await vi.advanceTimersByTimeAsync(5500)
      expect(sentFrames().filter((frame) => frame.type === 'room:action')).toEqual(Array(attempt + 1).fill(action))
    }
    emitFrame(retry)
    await vi.advanceTimersByTimeAsync(5500)

    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toHaveLength(5)
    expect(store.messages.at(-1)).toMatchObject({ id: action.actionId, sendError: retry.error })
    store.retryPendingChat(String(action.actionId))
    expect(sentFrames().at(-1)).toEqual(action)
    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toHaveLength(6)
  })

  describe('storage retry lifecycle', () => {
    async function joinWithReceipts(phase = 'lobby'): Promise<void> {
      await joinAndSync()
      emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: { ...SNAP0, phase }, actionReceipts: true })
    }

    function chatFrames(): Record<string, unknown>[] {
      return sentFrames().filter((frame) => frame.type === 'room:action')
    }

    function storageUnavailable(actionId: unknown): void {
      emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId,
        status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达。' })
    }

    it('keeps manual retry available when a room error interrupts backoff before a snapshot restores the room', async () => {
      await joinWithReceipts()
      store.sendChat('调查档案')
      const original = chatFrames()[0]
      storageUnavailable(original.actionId)
      const otherMessages = ['调查门厅', '调查书房'].map((content, index) => ({
        id: `other-${index}`, timestamp: 1, role: 'player', playerName: 'alice', content,
      }))
      for (const message of otherMessages) store.sendChat(message.content)
      const submitted = chatFrames()
      otherMessages.forEach((message, index) => {
        emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: submitted[index + 1].actionId,
          status: 'completed', messageId: message.id })
      })
      expect(sentFrames().filter((frame) => frame.type === 'room:sync')).toHaveLength(2)
      emitFrame({ type: 'room:error', roomId: 'room_x', error: 'room operation unavailable' })
      await vi.advanceTimersByTimeAsync(1_000)
      expect(chatFrames()).toEqual(submitted)

      emitFrame({ type: 'room:state', roomId: 'room_x', seq: 2, actionReceipts: true, kpTurnPending: false,
        snapshot: { ...SNAP0, seq: 2, messages: otherMessages } })
      expect(store.connectionState).toBe('joined')
      expect(store.chatRetryNotices).toMatchObject([{ id: original.actionId, sendError: expect.any(String) }])
      store.retryPendingChat(String(original.actionId))
      expect(chatFrames()).toEqual([...submitted, original])
    })

    it('does not resend while the explicit room leave request is in flight', async () => {
      await joinWithReceipts()
      store.sendChat('调查门厅')
      const original = chatFrames()[0]
      storageUnavailable(original.actionId)
      let finishLeave!: (response: { statusCode: number; data: { ok: boolean } }) => void
      state.requestResponder = () => new Promise((resolve) => { finishLeave = resolve })
      const leaving = store.leaveAndClear()
      expect(state.requests.at(-1)).toMatchObject({ method: 'POST', url: expect.stringMatching(/rooms\/room_x\/leave$/) })
      await vi.advanceTimersByTimeAsync(1_000)
      const sentDuringLeave = chatFrames()
      finishLeave({ statusCode: 200, data: { ok: true } })
      await leaving

      expect(store.connectionState).toBe('idle')
      expect(sentDuringLeave).toEqual([original])
    })

    it('keeps the new room joined after an earlier leave request finishes', async () => {
      await joinWithReceipts()
      const respond = state.requestResponder!
      let finishLeave!: (response: { statusCode: number; data: { ok: boolean } }) => void
      state.requestResponder = (request) => request.url.endsWith('/room_x/leave')
        ? new Promise((resolve) => { finishLeave = resolve })
        : respond(request)
      const leaving = store.leaveAndClear()

      await store.joinRoom('room_y')
      emitFrame({ type: 'room:state', roomId: 'room_y', seq: 0, snapshot: SNAP0, actionReceipts: true })
      finishLeave({ statusCode: 200, data: { ok: true } })
      await leaving

      expect(store.roomId).toBe('room_y')
      expect(store.connectionState).toBe('joined')
      expect(sentFrames().filter((frame) => frame.type === 'room:leave')).toEqual([{ type: 'room:leave', roomId: 'room_x' }])
    })

    it('keeps Keeper progress visible when the retry echo precedes the pending receipt', async () => {
      await joinWithReceipts('playing')
      const content = '查看书架'
      store.sendChat(content)
      const original = chatFrames()[0]
      storageUnavailable(original.actionId)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(chatFrames()).toEqual([original, original])

      emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'message_appended', payload: {
        actionId: original.actionId, author: { userId: 1, roleName: 'alice' },
        message: { id: 'player-message', timestamp: 1, role: 'player', playerName: 'alice', content },
      } })
      emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: original.actionId,
        status: 'pending', messageId: 'player-message' })
      expect(store.awaitingKp).toBe(true)

      emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'message_appended', payload: {
        message: { id: 'keeper-message', timestamp: 2, role: 'kp', content: '书架后有一扇暗门。' },
      } })
      expect(store.awaitingKp).toBe(false)
      expect(chatFrames()).toEqual([original, original])
    })
  })

  it('reconciles a Keeper reply delivered in the snapshot after the receipt', async () => {
    await joinAndSync()
    const playing = { ...SNAP0, phase: 'playing' }
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: playing, actionReceipts: true })
    store.sendChat('查看书架')
    const action = sentFrames().at(-1)!
    const echo = { id: 'accepted-chat', timestamp: 1, role: 'player', content: '查看书架' }
    emitFrame({
      type: 'room:action:result', roomId: 'room_x', actionId: action.actionId, status: 'pending', messageId: echo.id,
    })
    expect(sentFrames().at(-1)).toMatchObject({ type: 'room:sync', roomId: 'room_x', lastSeq: 0 })

    emitFrame({
      type: 'room:state', roomId: 'room_x', seq: 1, actionReceipts: true, kpTurnPending: true,
      snapshot: { ...playing, seq: 1, messages: [echo] },
    })
    expect(store.awaitingKp).toBe(true)

    const reply = { id: 'keeper-reply', timestamp: 2, role: 'kp', content: '书架的背板是空心的。' }
    emitFrame({
      type: 'room:state', roomId: 'room_x', seq: 2, actionReceipts: true, kpTurnPending: false,
      snapshot: { ...playing, seq: 2, messages: [echo, reply] },
    })
    expect(store.messages).toEqual([echo, reply])
    expect(store.awaitingKp).toBe(false)
  })

  it('shows the existing kick notice when a gateway revokes the subscription', async () => {
    await joinAndSyncAsMember()
    emitFrame({ type: 'room:error', roomId: 'room_x', error: 'not a room member', removedReason: 'kicked' })
    expect(store.removedReason).toBe('kicked')
  })

  it('tracks observer role, blocks sendChat, and surfaces removedReason=dissolved on room:error', async () => {
    await joinAndSyncAsMember()
    emitFrame({
      type: 'room:event',
      roomId: 'room_x',
      seq: 1,
      eventType: 'room_meta',
      payload: {
        phase: 'playing',
        turnWindowMs: 5000,
        members: [
          { userId: 1, username: 'alice', role: 'observer', characterId: null, ready: false },
          { userId: 2, username: 'bob', role: 'owner', characterId: 'c1', ready: false },
        ],
      },
    })
    expect(store.selfRole).toBe('observer')
    expect(store.isObserver).toBe(true)
    expect(store.isOwner).toBe(false)
    expect(store.selfReady).toBe(false)

    store.sendChat('试图发言')
    expect(store.messages).toHaveLength(0)
    expect(store.chatError).toBe('观战者仅可旁观，无法发言。')
    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toHaveLength(0)

    emitFrame({ type: 'room:error', roomId: 'room_x', error: '房间已解散', removedReason: 'dissolved' })
    expect(store.removedReason).toBe('dissolved')
    expect(store.connectionState).toBe('error')
  })

  it('retains the original chat ID when the player retries the same room after an error', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    store.sendChat('查看走廊')
    const action = sentFrames().at(-1)!
    emitFrame({ type: 'room:error', roomId: 'room_x', error: '房间暂时无法连接。' })
    expect(store.connectionState).toBe('error')

    await store.joinRoom('room_x')
    expect(sentFrames().some((frame) => frame.type === 'room:leave')).toBe(false)
    expect(sentFrames().at(-1)).toMatchObject({ type: 'room:join', roomId: 'room_x' })
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    expect(sentFrames().at(-1)).toEqual(action)
  })

  it('checks the server capability before resending an uncertain chat after a manual rejoin', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    store.sendChat('查看走廊')
    emitFrame({ type: 'room:error', roomId: 'room_x', error: '房间暂时无法连接。' })
    await store.joinRoom('room_x')
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0 })
    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toHaveLength(1)
    expect(store.messages).toEqual([])
    expect(store.chatError).toBe('当前服务器无法确认刚才的消息，请先查看聊天记录。')
  })

  it('rechecks a lost receipt with the same ID after reconnect without duplicating the snapshot message', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    store.sendChat('查阅档案')
    const action = sentFrames().at(-1)!
    await vi.advanceTimersByTimeAsync(8_000)
    expect(store.messages.at(-1)?.sendError).toContain('暂未确认送达')
    state.sockets[0].emitClose()
    await vi.advanceTimersByTimeAsync(1_000)
    const reconnect = state.sockets[1]
    reconnect.emitOpen()
    expect(JSON.parse(reconnect.sent[0])).toMatchObject({ type: 'room:join', roomId: 'room_x' })
    const echo = { id: 'existing-message', timestamp: 1, role: 'player', playerName: 'alice', content: '查阅档案' }
    reconnect.emitMessage({
      type: 'room:state', roomId: 'room_x', seq: 1, snapshot: { ...SNAP0, seq: 1, messages: [echo] }, actionReceipts: true,
    })
    expect(JSON.parse(reconnect.sent.at(-1)!)).toEqual(action)
    expect(store.messages).toEqual([echo])
    reconnect.emitMessage({
      type: 'room:state', roomId: 'room_x', seq: 1, snapshot: { ...SNAP0, seq: 1, messages: [echo] }, actionReceipts: true,
    })
    expect(reconnect.sent.filter((sent) => JSON.parse(sent).type === 'room:action')).toHaveLength(1)
    reconnect.emitMessage({ type: 'room:action:result', roomId: 'room_x', actionId: action.actionId, status: 'completed', messageId: echo.id })
    expect(store.messages).toEqual([echo])
  })

  it('reattaches at the last applied sequence and retries only chats missing from replay', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 5, snapshot: { ...SNAP0, seq: 5 }, actionReceipts: true })
    store.sendChat('Inspect the ledger')
    const confirmed = sentFrames().at(-1)!
    store.sendChat('Open the cabinet')
    const uncertain = sentFrames().at(-1)!

    state.sockets[0].emitClose()
    await vi.advanceTimersByTimeAsync(1_000)
    const reconnect = state.sockets[1]
    reconnect.emitOpen()
    expect(JSON.parse(reconnect.sent[0])).toMatchObject({ type: 'room:join', roomId: 'room_x', lastSeq: 5 })
    const echo = { id: 'replayed-message', timestamp: 1, role: 'player', playerName: 'alice', content: 'Inspect the ledger' }
    const replay = { type: 'room:event', roomId: 'room_x', seq: 6, eventType: 'message_appended',
      payload: { message: echo, author: { userId: 1, roleName: 'alice' }, actionId: confirmed.actionId } }
    reconnect.emitMessage(replay)
    reconnect.emitMessage(replay)
    reconnect.emitMessage({ type: 'room:sync:done', roomId: 'room_x', seq: 6, actionReceipts: true })

    expect(store.connectionState).toBe('joined')
    expect(store.isSyncing).toBe(false)
    expect(store.lastSeq).toBe(6)
    expect(store.messages.filter((message) => message.id === echo.id)).toEqual([echo])
    expect(reconnect.sent.map((frame) => JSON.parse(frame)).filter((frame) => frame.type === 'room:action')).toEqual([uncertain])
  })

  it('applies membership and ownership when a snapshot replaces missed room events', async () => {
    await joinAndSync()
    expect(store.isOwner).toBe(true)
    const members = [
      { userId: 1, username: 'alice', role: 'member', characterId: null, ready: true },
      { userId: 2, username: 'bob', role: 'owner', characterId: null, ready: false },
    ]
    store.resync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 210, snapshot: { ...SNAP0, seq: 210 }, members, actionReceipts: true })
    expect(store.isOwner).toBe(false)
    expect(store.members).toEqual(members)
    expect(store.selfReady).toBe(true)
    expect(store.connectionState).toBe('joined')
  })

  it('offers manual recovery if the automatic recheck is still uncertain and keeps the transcript authoritative', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    store.sendChat('查阅档案')
    const action = sentFrames().at(-1)!
    emitFrame({ type: 'room:error', roomId: 'room_x', error: '短暂断线' })
    await store.joinRoom('room_x')
    const message = { id: 'committed-message', timestamp: 1, role: 'player', content: '查阅档案' }
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 1, snapshot: { ...SNAP0, seq: 1, messages: [message] }, actionReceipts: true })
    await vi.advanceTimersByTimeAsync(8_000)
    expect(store.messages).toEqual([message])
    expect(store.chatRetryNotices).toMatchObject([{ id: action.actionId, content: '查阅档案', sendError: expect.stringContaining('暂未确认送达') }])
    store.retryPendingChat(String(action.actionId))
    expect(sentFrames().at(-1)).toEqual(action)
  })

  it('keeps a busy rejection available for manual retry across rejoin', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    store.sendChat('继续调查')
    const action = sentFrames().at(-1)!
    emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: action.actionId, status: 'busy', error: '房间忙，请稍后重试。' })
    emitFrame({ type: 'room:error', roomId: 'room_x', error: '短暂断线' })
    await store.joinRoom('room_x')
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toHaveLength(1)
    expect(store.messages.at(-1)).toMatchObject({ content: '继续调查', sendError: '房间忙，请稍后重试。' })
    store.retryPendingChat(String(action.actionId))
    expect(sentFrames().at(-1)).toEqual(action)
  })

  it('restores the setup pause from snapshots and sends owner-only retry actions', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: { ...SNAP0, kpSetupRequired: true } })
    expect(store.kpSetupRequired).toBe(true)

    store.retryKpTurn()
    const retry = sentFrames().find((frame) => frame.type === 'room:action')
    expect(retry?.action).toEqual({ type: 'retry_kp' })

    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'state_patch', payload: { path: 'kpSetupRequired', value: false } })
    expect(store.kpSetupRequired).toBe(false)
  })

  it('shows a provider pause without turning a durable pending receipt into a failed chat', async () => {
    await joinAndSync()
    const retryAt = Date.now() + 15_000
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: { ...SNAP0, kpPauseReason: 'provider_limited', kpRetryAt: retryAt }, actionReceipts: true })
    expect(store.kpPauseReason).toBe('provider_limited')
    expect(store.kpRetryAt).toBe(retryAt)
    store.sendChat('调查窗台')
    const action = sentFrames().at(-1)!
    emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: action.actionId, status: 'pending', messageId: 'm_pending' })
    expect(store.awaitingKp).toBe(false)
    expect(store.chatRetryNotices).toEqual([])
    store.retryKpTurn()
    expect(sentFrames().at(-1)?.action).toEqual({ type: 'retry_kp' })
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'state_patch', payload: { path: 'kpPauseReason', value: null } })
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'state_patch', payload: { path: 'kpRetryAt', value: 0 } })
    expect(store.kpPauseReason).toBeNull()
    expect(store.kpRetryAt).toBe(0)
  })

  it('does not send the retry action for a non-owner', async () => {
    await joinAndSyncAsMember()
    expect(store.isOwner).toBe(false)
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'state_patch', payload: { path: 'kpSetupRequired', value: true } })
    store.retryKpTurn()
    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toHaveLength(0)
  })

  it('server echo of my own message aligns the optimistic entry and KP reply clears awaitingKp', async () => {
    await joinAndSync()
    store.sendChat('我要调查书架')
    expect(store.messages).toHaveLength(1)
    expect(store.messages[0].pending).toBe(true)

    // 我自己的 echo 到达（author.userId = selfUserId 1）→ pending 移除，服务端权威消息替换
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'message_appended', payload: { message: { id: 'm_own', timestamp: 1720000000000, role: 'player', playerName: 'alice', content: '我要调查书架' }, author: { userId: 1, roleName: 'alice' } } })
    expect(store.messages).toHaveLength(1)
    expect(store.messages[0].id).toBe('m_own')
    expect(store.messages[0].pending).toBeUndefined()

    // KP 回复到达 → 推进中清位
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'message_appended', payload: { message: { id: 'm_kp', timestamp: 1720000000001, role: 'kp', content: '你发现…' }, author: { userId: 1, roleName: 'KP' } } })
    expect(store.awaitingKp).toBe(false)
    expect(store.messages).toHaveLength(2)
  })

  it('selfCharacterSheet resolves my bound character from state_patch', async () => {
    await joinAndSync()
    expect(store.selfCharacterSheet).toBeNull() // 未绑定
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'state_patch', payload: { path: 'characters.char_a', value: { playerName: 'alice', derived: { hp: 10 } } } })
    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 2, eventType: 'room_meta', payload: { phase: 'playing', turnWindowMs: 0, members: [{ userId: 1, username: 'alice', role: 'owner', characterId: 'char_a' }] } })
    expect(store.selfCharacterSheet).not.toBeNull()
    expect((store.selfCharacterSheet as { playerName: string }).playerName).toBe('alice')
    expect(store.selfName).toBe('alice')
  })

  it('resync requests delta with lastSeq watermark', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 7, snapshot: { ...SNAP0, seq: 7 } })
    store.resync()
    const sync = sentFrames().find((f) => f.type === 'room:sync')
    expect(sync).toBeDefined()
    expect(sync!.lastSeq).toBe(7)
    expect(store.isSyncing).toBe(true)
  })

  it('leaveRoom clears state and sends room:leave', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })
    store.sendChat('hi')

    store.leaveRoom()
    expect(store.roomId).toBeNull()
    expect(store.connectionState).toBe('idle')
    expect(store.messages).toHaveLength(0)
    expect(sentFrames().some((f) => f.type === 'room:leave')).toBe(true)
  })

  it('room:error frame surfaces the error and drops the joining state', async () => {
    const p = store.joinRoom('room_x')
    openSocket()
    await p
    emitFrame({ type: 'room:error', roomId: 'room_x', error: 'not a room member' })
    expect(store.connectionState).toBe('error')
    expect(store.errorMessage).toBe('not a room member')
    expect(store.isSyncing).toBe(false)
  })

  it('ignores frames for a room the client has left', async () => {
    await joinAndSync()
    store.leaveRoom()

    emitFrame({ type: 'room:event', roomId: 'room_x', seq: 1, eventType: 'message_appended', payload: { message: { id: 'm1', timestamp: 1720000000000, role: 'player', playerName: 'bob', content: 'late' }, author: { userId: 2, roleName: 'bob' } } })
    expect(store.messages).toHaveLength(0)
    expect(store.roomId).toBeNull()
  })

  it('holds a queued chat past the ambiguity timer and settles on the late durable result', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true, actionQueueAcks: true })
    store.sendChat('调查地窖')
    const action = sentFrames().at(-1)!
    // The server clock is 15s behind the client; only the relative ttl is safe.
    emitFrame({ type: 'room:action:queued', roomId: 'room_x', actionId: action.actionId, expiresAt: Date.now() + 1_000, ttlMs: 16_000 })

    // The 8s ambiguity timer must not fail a chat the server has queued.
    await vi.advanceTimersByTimeAsync(8_100)
    expect(store.messages.filter((message) => message.sendError)).toEqual([])
    expect(store.chatRetryNotices).toEqual([])
    expect(sentFrames().filter((frame) => frame.type === 'room:sync')).toEqual([])
    expect(store.messages.at(-1)).toMatchObject({ content: '调查地窖', pending: true })
    expect(sentFrames().filter((frame) => frame.type === 'room:action')).toHaveLength(1)

    // A late durable result still settles the optimistic entry.
    emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: action.actionId, status: 'pending', messageId: 'm_queued' })
    expect(store.messages.filter((message) => message.pending)).toEqual([])
  })

  it('resends a queued chat once after reconnect and outlives fast storage retries', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true, actionQueueAcks: true })
    store.sendChat('检查留声机')
    const action = sentFrames().at(-1)!
    emitFrame({ type: 'room:action:queued', roomId: 'room_x', actionId: action.actionId, expiresAt: Date.now() + 16_000, ttlMs: 16_000 })

    state.sockets[0].emitClose()
    await vi.advanceTimersByTimeAsync(1_000)
    const reconnect = state.sockets[1]
    reconnect.emitOpen()
    reconnect.emitMessage({ type: 'room:state', roomId: 'room_x', seq: 1, snapshot: { ...SNAP0, seq: 1 }, actionReceipts: true, actionQueueAcks: true })
    const resent = reconnect.sent.map((frame) => JSON.parse(frame) as Record<string, unknown>)
    expect(resent.filter((frame) => frame.type === 'room:action')).toEqual([action])

    // Fast storage failures must not exhaust the four-delay budget before the server hold.
    const retry = {
      type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
      status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达。',
    }
    for (let attempt = 0; attempt < 5; attempt++) {
      reconnect.emitMessage(retry)
      await vi.advanceTimersByTimeAsync(5_500)
    }
    // The snapshot kept the unconfirmed chat outside the transcript; it must stay retryable.
    expect(store.chatRetryNotices).toEqual([])
    expect(store.messages.filter((message) => message.sendError)).toEqual([])

    reconnect.emitMessage({ type: 'room:action:result', roomId: 'room_x', actionId: action.actionId, status: 'completed', messageId: 'm_durable' })
    expect(store.chatRetryNotices).toEqual([])
    expect(store.messages.filter((message) => message.pending)).toEqual([])
  })

  it('exhausts durable chat retries at the initial window despite repeated queue acks', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true, actionQueueAcks: true })

    store.sendChat('确认窗格边界')
    const sentActions = () => sentFrames().filter((frame) => frame.type === 'room:action')
    const action = sentActions().at(-1)!
    emitFrame({ type: 'room:action:queued', roomId: 'room_x', actionId: action.actionId, expiresAt: Date.now() + 30_000, ttlMs: 30_000 })

    for (let step = 0; step < 6; step++) {
      emitFrame({
        type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
        status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达。',
      })
      await vi.advanceTimersByTimeAsync(6_000)
      if (store.messages.some((message) => message.sendError)) break
      emitFrame({ type: 'room:action:queued', roomId: 'room_x', actionId: action.actionId, expiresAt: Date.now() + 30_000, ttlMs: 30_000 })
    }

    emitFrame({
      type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
      status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达。',
    })

    expect(store.messages.filter((message) => message.sendError)).toHaveLength(1)

    const countAtExhaustion = sentActions().length
    await vi.advanceTimersByTimeAsync(15_000)
    expect(sentActions()).toHaveLength(countAtExhaustion)

    // Manual retry after exhaustion gets its own bounded retry budget instead of stalling on the expired window.
    store.retryPendingChat(String(action.actionId))
    expect(sentActions()).toHaveLength(countAtExhaustion + 1)
    expect(store.messages.filter((message) => message.sendError)).toEqual([])
    emitFrame({ type: 'room:action:queued', roomId: 'room_x', actionId: action.actionId, expiresAt: Date.now() + 30_000, ttlMs: 30_000 })
    emitFrame({
      type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
      status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达。',
    })
    expect(store.messages.filter((message) => message.sendError)).toEqual([])

    await vi.advanceTimersByTimeAsync(6_000)
    expect(sentActions()).toHaveLength(countAtExhaustion + 2)
    emitFrame({ type: 'room:action:result', roomId: 'room_x', actionId: action.actionId, status: 'completed', messageId: 'm_manual_recovered' })
    expect(store.messages.filter((message) => message.pending)).toEqual([])
  })

  it('stops automatic reconnect resends once the anchored durable budget has elapsed', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true, actionQueueAcks: true })

    store.sendChat('限制重连滑动窗口')
    const sentActions = () => state.sockets.flatMap((sock) => sock.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>)).filter((f) => f.type === 'room:action')
    const action = sentActions().at(-1)!
    emitFrame({ type: 'room:action:queued', roomId: 'room_x', actionId: action.actionId, expiresAt: Date.now() + 30_000, ttlMs: 30_000 })

    // Reconnect within the initial 30s budget succeeds once and receives another 30s queue ack.
    await vi.advanceTimersByTimeAsync(28_000)
    state.sockets[0].emitClose()
    await vi.advanceTimersByTimeAsync(1_000)
    const sock1 = state.sockets[1]
    sock1.emitOpen()
    sock1.emitMessage({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true, actionQueueAcks: true })
    expect(sentActions()).toHaveLength(2)
    sock1.emitMessage({ type: 'room:action:queued', roomId: 'room_x', actionId: action.actionId, expiresAt: Date.now() + 30_000, ttlMs: 30_000 })

    // Initial 30s window ends shortly after, so queued wait must surface manual recovery without sliding.
    await vi.advanceTimersByTimeAsync(1_500)
    expect(store.chatRetryNotices).toHaveLength(1)

    // Later disconnects past the 30s budget must never automatically resend the exhausted action.
    for (let idx = 1; idx <= 2; idx++) {
      state.sockets[idx].emitClose()
      await vi.advanceTimersByTimeAsync(1_000)
      const nextSock = state.sockets[idx + 1]
      nextSock.emitOpen()
      nextSock.emitMessage({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true, actionQueueAcks: true })
    }
    expect(sentActions()).toHaveLength(2)
  })

  it('ignores duplicate storage_unavailable frames during backoff and resets retries on manual non-durable resend', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true })

    store.sendChat('退避去重与手动重置')
    const sentActions = () => sentFrames().filter((frame) => frame.type === 'room:action')
    const action = sentActions().at(-1)!
    const unavailable = () => emitFrame({
      type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
      status: 'retry', code: 'storage_unavailable', error: 'storage down',
    })

    // Duplicate unavailability frames in the same backoff window must consume only one retry.
    unavailable()
    unavailable()
    unavailable()
    unavailable()
    unavailable()
    expect(store.messages.filter((message) => message.sendError)).toEqual([])
    expect(sentActions()).toHaveLength(1)

    for (const delay of [750, 1_500, 3_000, 5_000]) {
      await vi.advanceTimersByTimeAsync(delay)
      expect(sentActions()).toHaveLength(1 + [750, 1_500, 3_000, 5_000].indexOf(delay) + 1)
      unavailable()
    }
    expect(sentActions()).toHaveLength(5)
    expect(store.messages.filter((message) => message.sendError)).toHaveLength(1)

    // Manual resend resets the non-durable retry budget back to delay #0 (750ms).
    store.retryPendingChat(String(action.actionId))
    expect(sentActions()).toHaveLength(6)
    unavailable()
    await vi.advanceTimersByTimeAsync(800)
    expect(sentActions()).toHaveLength(7)
  })

  it('surfaces a manual retry notice within the durable window when reconnect rejoin gets room:error', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true, actionQueueAcks: true })

    store.sendChat('重连被拒后按期兜底提示')
    const action = sentFrames().at(-1)!
    emitFrame({ type: 'room:action:queued', roomId: 'room_x', actionId: action.actionId, expiresAt: Date.now() + 30_000, ttlMs: 30_000 })

    state.sockets[0].emitClose()
    await vi.advanceTimersByTimeAsync(2_000)
    const sock1 = state.sockets[1]
    sock1.emitOpen()
    sock1.emitMessage({ type: 'room:error', roomId: 'room_x', error: 'room unavailable' })

    await vi.advanceTimersByTimeAsync(35_000)
    const playerMsg = store.messages.find((message) => message.role === 'player')
    expect(playerMsg?.sendError ?? '').toContain('暂未确认送达')
    expect(sock1.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>).filter((f) => f.type === 'room:action')).toHaveLength(0)
  })

  it('stops durable backoff timers at exact windowEndsAt without dispatching a boundary attempt', async () => {
    await joinAndSync()
    emitFrame({ type: 'room:state', roomId: 'room_x', seq: 0, snapshot: SNAP0, actionReceipts: true, actionQueueAcks: true })

    store.sendChat('精确窗口上界停止自动重试')
    const sentActions = () => sentFrames().filter((frame) => frame.type === 'room:action')
    const action = sentActions().at(-1)!
    emitFrame({ type: 'room:action:queued', roomId: 'room_x', actionId: action.actionId, expiresAt: Date.now() + 30_000, ttlMs: 30_000 })

    // Advance so storage_unavailable + 750ms backoff lands directly on exact 30,000ms windowEndsAt.
    await vi.advanceTimersByTimeAsync(29_250)
    emitFrame({
      type: 'room:action:result', roomId: 'room_x', actionId: action.actionId,
      status: 'retry', code: 'storage_unavailable', error: '暂时无法确认消息是否送达。',
    })
    await vi.advanceTimersByTimeAsync(1_000)

    expect(sentActions()).toHaveLength(1)
    expect(store.messages.find((message) => message.role === 'player')?.sendError ?? '').toContain('暂未确认送达')
  })

  it('does not set removedReason when room_meta or room:error arrives during voluntary leaveAndClear', async () => {
    await joinAndSyncAsMember()
    const observedReasons: (string | null)[] = []
    state.requestResponder = ({ url }) => {
      if (url.includes('/api/rooms/room_x/leave')) {
        emitFrame({
          type: 'room:event',
          roomId: 'room_x',
          seq: 1,
          eventType: 'room_meta',
          payload: { phase: 'lobby', turnWindowMs: 5000, members: [{ userId: 2, username: 'bob', role: 'owner', characterId: null, ready: false }] },
        })
        observedReasons.push(store.removedReason)
        emitFrame({ type: 'room:error', roomId: 'room_x', error: 'not a room member', removedReason: 'kicked' })
        observedReasons.push(store.removedReason)
        return { statusCode: 200, data: { ok: true } }
      }
      return { statusCode: 200, data: { ok: true } }
    }
    await store.leaveAndClear()
    expect(observedReasons).toEqual([null, null])
    expect(store.removedReason).toBeNull()
    expect(store.connectionState).toBe('idle')
  })
})
