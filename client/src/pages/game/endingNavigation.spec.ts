import { nextTick, reactive, ref } from 'vue'
import { mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  onLoad: undefined as ((options?: Record<string, string>) => void) | undefined,
  onShow: undefined as (() => void) | undefined,
  downloadText: vi.fn(),
  store: undefined as ReturnType<typeof createStore> | undefined,
  uniApi: {
    navigateTo: vi.fn(),
    redirectTo: vi.fn(),
    reLaunch: vi.fn(),
  },
}))

function createStore() {
  return reactive({
    roomId: 'room-1',
    storyId: 'fog-archive',
    phase: 'ended' as 'lobby' | 'playing' | 'ended',
    scene: '档案馆',
    clues: [] as Array<{ id?: string; description: string }>,
    members: [] as Array<{ userId: number; username: string; characterId?: string; role: string }>,
    messages: [] as unknown[],
    characters: {} as Record<string, unknown>,
    selfUserId: 1,
    selfName: 'Alice',
    selfCharacterSheet: null,
    connectionState: 'joined',
    errorMessage: '',
    chatError: '',
    kpSetupRequired: false,
    kpPauseReason: null as string | null,
    kpRetryAt: 0,
    isOwner: true,
    awaitingKp: false,
    inviteCode: '',
    ending: null as Record<string, unknown> | null,
    joinRoom: vi.fn().mockResolvedValue(undefined),
    sendChat: vi.fn(),
    retryKpTurn: vi.fn(),
    retryPendingChat: vi.fn(),
    leaveRoom: vi.fn(),
    leaveAndClear: vi.fn().mockResolvedValue(undefined),
    toMessage: (m: unknown) => m,
    kickMember: vi.fn(),
    transferOwner: vi.fn(),
    setReady: vi.fn(),
  })
}

vi.mock('@dcloudio/uni-app', () => ({
  onLoad: (cb: (options?: Record<string, string>) => void) => { state.onLoad = cb },
  onShow: (cb: () => void) => { state.onShow = cb },
}))

vi.mock('../../stores/roomStore', () => ({
  useRoomStore: () => state.store,
}))

vi.mock('../../stores/settingsStore', () => ({
  useSettingsStore: () => ({ load: vi.fn().mockResolvedValue(undefined) }),
}))

vi.mock('../../utils/downloadText', () => ({
  downloadText: state.downloadText,
}))

vi.mock('../../platform', () => ({
  getBridge: () => ({
    ragListStoryPage: vi.fn().mockResolvedValue({ stories: [], nextCursor: null }),
    ragListStories: vi.fn().mockResolvedValue([]),
    roomStart: vi.fn(),
    roomDetail: vi.fn().mockResolvedValue({}),
    characterList: vi.fn().mockResolvedValue([]),
  }),
}))

vi.mock('pinia', async (importOriginal) => {
  const actual = await importOriginal<typeof import('pinia')>()
  return {
    ...actual,
    storeToRefs: (store: Record<string, unknown>) => ({
      messages: ref(store.messages),
    }),
  }
})

import GamePage from './index.vue'
import GameEndPage from './game-end/index.vue'
import RoomPage from './rooms/room.vue'

const stubs = {
  'app-layout': { template: '<div><slot /></div>' },
  'app-icon': true,
  'confirm-modal': true,
  'character-sheet-card': true,
  'player-stats-bar': true,
  'member-switcher': true,
  'chat-message': true,
  'ChatRetryNotices': true,
  'ChatHistoryControl': true,
  'scroll-view': { template: '<div><slot /></div>' },
  'Button': { template: '<button><slot /></button>' },
}

describe('ending navigation and markdown export (C-4, C-16)', () => {
  beforeEach(() => {
    state.onLoad = undefined
    state.onShow = undefined
    state.downloadText.mockReset()
    state.uniApi.navigateTo.mockReset()
    state.uniApi.redirectTo.mockReset()
    state.uniApi.reLaunch.mockReset()
    state.store = createStore()
    vi.stubGlobal('uni', state.uniApi)
    vi.stubGlobal('getCurrentPages', () => [{ options: { roomId: 'room-1' } }])
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('redirects from game-end review button with roomId, storyName, and review=1', async () => {
    state.store!.phase = 'ended'
    const wrapper = mount(GameEndPage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-1', storyName: encodeURIComponent('雾中档案') })
      await nextTick()
      await wrapper.findAll('.head-btn')[0].trigger('click')
      expect(state.uniApi.redirectTo).toHaveBeenCalledWith({
        url: `/pages/game/index?roomId=room-1&storyName=${encodeURIComponent('雾中档案')}&review=1`,
      })
    } finally {
      wrapper.unmount()
    }
  })

  it('does not bounce game-end on cold reload while joining and redirects only once joined as playing', async () => {
    state.store!.phase = 'lobby'
    state.store!.connectionState = 'joining'
    const wrapper = mount(GameEndPage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-1', storyName: encodeURIComponent('雾中档案') })
      await nextTick()
      state.onShow?.()
      expect(state.uniApi.redirectTo).not.toHaveBeenCalled()

      state.store!.phase = 'ended'
      state.store!.connectionState = 'joined'
      await nextTick()
      expect(state.uniApi.redirectTo).not.toHaveBeenCalled()

      state.store!.phase = 'playing'
      await nextTick()
      expect(state.uniApi.redirectTo).toHaveBeenCalledWith({
        url: `/pages/game/index?roomId=room-1&storyName=${encodeURIComponent('雾中档案')}`,
      })
    } finally {
      wrapper.unmount()
    }
  })

  it('redirects from game-end onShow without review=1 when already joined and not ended', async () => {
    state.store!.phase = 'playing'
    state.store!.connectionState = 'joined'
    const wrapper = mount(GameEndPage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-1', storyName: encodeURIComponent('雾中档案') })
      await nextTick()
      state.onShow?.()
      expect(state.uniApi.redirectTo).toHaveBeenCalledWith({
        url: `/pages/game/index?roomId=room-1&storyName=${encodeURIComponent('雾中档案')}`,
      })
    } finally {
      wrapper.unmount()
    }
  })

  it('suppresses game page redirects when review=1 is set', async () => {
    state.store!.phase = 'lobby'
    state.store!.connectionState = 'joining'
    const wrapper = mount(GamePage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-1', storyName: encodeURIComponent('雾中档案'), review: '1' })
      await nextTick()
      state.onShow?.()
      expect(state.uniApi.redirectTo).not.toHaveBeenCalled()

      state.store!.phase = 'ended'
      state.store!.connectionState = 'joined'
      await nextTick()
      expect(state.uniApi.redirectTo).not.toHaveBeenCalled()

      state.store!.phase = 'playing'
      await nextTick()
      state.store!.phase = 'ended'
      await nextTick()
      expect(state.uniApi.redirectTo).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

  it('redirects ended rooms after cold reload on game page once joined and on live playing to ended', async () => {
    state.store!.phase = 'lobby'
    state.store!.connectionState = 'joining'
    const wrapper = mount(GamePage, { global: { stubs } })
    const expectedUrl = `/pages/game/game-end/index?roomId=room-1&storyName=${encodeURIComponent('雾中档案')}`
    try {
      state.onLoad?.({ roomId: 'room-1', storyName: encodeURIComponent('雾中档案') })
      await nextTick()
      state.onShow?.()
      expect(state.uniApi.redirectTo).not.toHaveBeenCalled()

      state.store!.phase = 'ended'
      state.store!.connectionState = 'joined'
      await nextTick()
      expect(state.uniApi.redirectTo).toHaveBeenCalledWith({ url: expectedUrl })

      state.uniApi.redirectTo.mockReset()
      state.store!.phase = 'playing'
      await nextTick()
      state.store!.phase = 'ended'
      await nextTick()
      expect(state.uniApi.redirectTo).toHaveBeenCalledWith({ url: expectedUrl })
    } finally {
      wrapper.unmount()
    }
  })

  it('does not redirect on stale ended phase from another room before joining completes', async () => {
    state.store!.roomId = 'old-room'
    state.store!.phase = 'ended'
    state.store!.connectionState = 'joined'
    const wrapper = mount(GamePage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'new-room', storyName: encodeURIComponent('新剧本') })
      await nextTick()
      state.onShow?.()
      expect(state.uniApi.redirectTo).not.toHaveBeenCalled()
    } finally {
      wrapper.unmount()
    }
  })

  it('relaunches home when roomId is empty on game page', () => {
    state.store!.roomId = ''
    const gameWrapper = mount(GamePage, { global: { stubs } })
    try {
      state.onLoad?.({})
      expect(state.uniApi.reLaunch).toHaveBeenCalledWith({ url: '/pages/home/index' })
    } finally {
      gameWrapper.unmount()
    }
  })

  it('relaunches home when roomId is empty on game-end page', () => {
    state.store!.roomId = ''
    const endWrapper = mount(GameEndPage, { global: { stubs } })
    try {
      state.onLoad?.({})
      expect(state.uniApi.reLaunch).toHaveBeenCalledWith({ url: '/pages/home/index' })
    } finally {
      endWrapper.unmount()
    }
  })

  it('preserves roomId and storyName when waiting room transitions to ended', async () => {
    state.store!.phase = 'lobby'
    state.store!.storyId = 'fog-archive'
    const wrapper = mount(RoomPage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-1' })
      await nextTick()
      state.store!.phase = 'ended'
      await nextTick()
      expect(state.uniApi.redirectTo).toHaveBeenCalledWith({
        url: '/pages/game/game-end/index?roomId=room-1&storyName=',
      })
    } finally {
      wrapper.unmount()
    }
  })

  it('falls back to 未知 when ending.endedAt is missing, non-finite, or non-positive and formats valid timestamps', async () => {
    state.store!.phase = 'ended'
    const wrapper = mount(GameEndPage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-1', storyName: encodeURIComponent('雾中档案') })
      for (const badEndedAt of [undefined, Number.NaN, Number.POSITIVE_INFINITY, 0, -1]) {
        state.downloadText.mockReset()
        state.store!.ending = { outcome: 'victory', title: '真相大白', summary: '调查完成。', endedAt: badEndedAt }
        await nextTick()
        await wrapper.findAll('.head-btn')[1].trigger('click')
        const md = String(state.downloadText.mock.calls[0]?.[1] ?? '')
        expect(md).toContain('- **结束时间**: 未知')
        expect(md).not.toContain('Invalid Date')
      }

      state.downloadText.mockReset()
      const ts = Date.UTC(2026, 0, 2, 3, 4, 5)
      state.store!.ending = { outcome: 'victory', title: '真相大白', summary: '调查完成。', endedAt: ts }
      await nextTick()
      await wrapper.findAll('.head-btn')[1].trigger('click')
      const validMd = String(state.downloadText.mock.calls[0]?.[1] ?? '')
      expect(validMd).toContain(new Date(ts).toLocaleString('zh-CN'))
      expect(validMd).not.toContain('Invalid Date')
    } finally {
      wrapper.unmount()
    }
  })
})
