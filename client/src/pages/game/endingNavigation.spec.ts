import { nextTick, reactive, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  onLoad: undefined as ((options?: Record<string, string>) => void) | undefined,
  onShow: undefined as (() => void) | undefined,
  downloadText: vi.fn(),
  roomHistory: vi.fn(),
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
    isObserver: false,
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
    roomHistory: state.roomHistory,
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
  'character-sheet-card': { props: ['sheet'], template: '<div class="sheet-stub">{{ sheet?.playerName }}</div>' },
  'player-stats-bar': true,
  'member-switcher': { props: ['members'], template: '<div class="switcher-stub">{{ members.length }}</div>' },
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
    state.roomHistory.mockReset().mockResolvedValue({ messages: [], nextBefore: null })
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
        await wrapper.find('.export-md-btn').trigger('click')
        await flushPromises()
        expect(state.downloadText).toHaveBeenCalledTimes(1)
        const md = String(state.downloadText.mock.calls[0]?.[1] ?? '')
        expect(md).toContain('- **结束时间**: 未知')
        expect(md).not.toContain('Invalid Date')
      }

      state.downloadText.mockReset()
      const ts = Date.UTC(2026, 0, 2, 3, 4, 5)
      state.store!.ending = { outcome: 'victory', title: '真相大白', summary: '调查完成。', endedAt: ts }
      await nextTick()
      await wrapper.find('.export-md-btn').trigger('click')
      await flushPromises()
      expect(state.downloadText).toHaveBeenCalledTimes(1)
      const validMd = String(state.downloadText.mock.calls[0]?.[1] ?? '')
      expect(validMd).toContain(new Date(ts).toLocaleString('zh-CN'))
      expect(validMd).not.toContain('Invalid Date')
    } finally {
      wrapper.unmount()
    }
  })

  it('exports Markdown and JSON independently via single downloadText call with paginated transcript and aborts on error', async () => {
    state.store!.phase = 'ended'
    state.store!.ending = { outcome: 'victory', title: '全量战报', summary: '完整归档。' }
    state.roomHistory
      .mockResolvedValueOnce({
        messages: [
          { id: 'm2', role: 'system', type: 'dice', content: '侦查检定：24/60', result: { skill: '侦查', roll: 24, target: 60, outcome: 'hard' }, timestamp: 20 },
          { id: 'm3', role: 'kp', content: '发现暗门。', timestamp: 30 },
        ],
        nextBefore: 'm2',
      })
      .mockResolvedValueOnce({
        messages: [{ id: 'm1', role: 'player', playerName: 'Alice', content: '我查看地板。', timestamp: 10 }],
        nextBefore: null,
      })

    const wrapper = mount(GameEndPage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-1', storyName: encodeURIComponent('雾中档案') })
      await nextTick()

      await wrapper.find('.export-md-btn').trigger('click')
      await flushPromises()
      expect(state.downloadText).toHaveBeenCalledTimes(1)
      expect(state.downloadText.mock.calls[0]?.[0]).toMatch(/\.md$/)
      expect(state.downloadText.mock.calls[0]?.[2]).toBe('text/markdown;charset=utf-8')
      const md = String(state.downloadText.mock.calls[0]?.[1] ?? '')
      expect(md.indexOf('我查看地板。')).toBeLessThan(md.indexOf('侦查检定：24/60'))
      expect(md.indexOf('侦查检定：24/60')).toBeLessThan(md.indexOf('发现暗门。'))

      state.downloadText.mockReset()
      state.roomHistory
        .mockResolvedValueOnce({
          messages: [{ id: 'm2', role: 'kp', content: '第二页', timestamp: 20 }],
          nextBefore: 'm2',
        })
        .mockResolvedValueOnce({
          messages: [{ id: 'm1', role: 'player', playerName: 'Alice', content: '第一页', timestamp: 10 }],
          nextBefore: null,
        })

      await wrapper.find('.export-json-btn').trigger('click')
      await flushPromises()
      expect(state.downloadText).toHaveBeenCalledTimes(1)
      expect(state.downloadText.mock.calls[0]?.[0]).toMatch(/\.json$/)
      expect(state.downloadText.mock.calls[0]?.[2]).toBe('application/json;charset=utf-8')
      const payload = JSON.parse(String(state.downloadText.mock.calls[0]?.[1] ?? '{}')) as { transcript: { id: string }[] }
      expect(payload.transcript.map((m) => m.id)).toEqual(['m1', 'm2'])

      state.downloadText.mockReset()
      state.roomHistory.mockRejectedValueOnce(new Error('history failed'))
      await wrapper.find('.export-md-btn').trigger('click')
      await flushPromises()
      expect(state.downloadText).not.toHaveBeenCalled()
      expect(wrapper.find('.export-error').text()).toContain('history failed')
    } finally {
      wrapper.unmount()
    }
  })

  it('allows observer to view playable investigator sheets on game-end page', async () => {
    state.store!.phase = 'ended'
    state.store!.selfUserId = 99
    state.store!.selfCharacterSheet = null
    state.store!.members = [
      { userId: 1, username: 'host', role: 'owner', characterId: 'c1' },
      { userId: 2, username: 'mate', role: 'member', characterId: 'c2' },
      { userId: 99, username: 'watcher', role: 'observer' },
    ]
    state.store!.characters = {
      c1: { playerName: 'Arthur', occupationName: '侦探', derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 50, sanMax: 50 } },
      c2: { playerName: 'Bella', occupationName: '学者', derived: { hp: 9, hpMax: 10, mp: 6, mpMax: 6, san: 48, sanMax: 50 } },
    }
    const wrapper = mount(GameEndPage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-1' })
      await nextTick()
      expect(wrapper.find('.switcher-stub').text()).toBe('2')
      expect(wrapper.find('.sheet-stub').text()).toBe('Arthur')
    } finally {
      wrapper.unmount()
    }
  })

  it('disables export until the route room is joined, snapshots state before awaiting, and blocks concurrent exports', async () => {
    state.store!.phase = 'ended'
    state.store!.roomId = 'other-room'
    state.store!.connectionState = 'joining'
    state.store!.storyId = 'fog-archive'
    state.store!.ending = { outcome: 'victory', title: '原始结局', summary: '完整归档。' }
    state.store!.clues = [{ id: 'c1', description: '线索甲' }]

    const wrapper = mount(GameEndPage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-1', storyName: encodeURIComponent('雾中档案') })
      await nextTick()

      expect(wrapper.find('.export-md-btn').attributes('disabled')).toBeDefined()
      expect(wrapper.find('.export-json-btn').attributes('disabled')).toBeDefined()
      await wrapper.find('.export-md-btn').trigger('click')
      await flushPromises()
      expect(state.roomHistory).not.toHaveBeenCalled()
      expect(state.downloadText).not.toHaveBeenCalled()

      let resolvePage!: (value: { messages: unknown[]; nextBefore: string | null }) => void
      state.roomHistory.mockImplementationOnce(() => new Promise((resolve) => { resolvePage = resolve }))
      state.store!.roomId = 'room-1'
      state.store!.connectionState = 'joined'
      await nextTick()

      expect(wrapper.find('.export-md-btn').attributes('disabled')).toBeUndefined()
      await wrapper.find('.export-md-btn').trigger('click')
      await wrapper.find('.export-json-btn').trigger('click')
      expect(state.roomHistory).toHaveBeenCalledTimes(1)
      expect(state.roomHistory).toHaveBeenCalledWith('room-1', null, 100)

      state.store!.roomId = 'switched-room'
      state.store!.storyId = 'wrong-story'
      state.store!.ending = null
      state.store!.clues = []
      resolvePage({
        messages: [{ id: 'm1', role: 'kp', content: '归档对话', timestamp: 10 }],
        nextBefore: null,
      })
      await flushPromises()

      expect(state.downloadText).toHaveBeenCalledTimes(1)
      expect(state.downloadText.mock.calls[0]?.[0]).toBe('ending-report-room-1.md')
      const md = String(state.downloadText.mock.calls[0]?.[1] ?? '')
      expect(md).toContain('# 结局报告：原始结局')
      expect(md).toContain('- **故事**: 雾中档案')
      expect(md).toContain('- **房间**: room-1')
      expect(md).toContain('- 线索甲')
      expect(md).toContain('归档对话')
      expect(md).not.toContain('wrong-story')
    } finally {
      wrapper.unmount()
    }
  })

  it('shows read-only ended review bar for both player and observer without calling leaveAndClear', async () => {
    for (const isObserver of [false, true]) {
      state.uniApi.redirectTo.mockReset()
      state.store!.leaveAndClear.mockReset()
      state.store!.phase = 'ended'
      state.store!.connectionState = 'joined'
      state.store!.isObserver = isObserver

      const wrapper = mount(GamePage, { global: { stubs } })
      try {
        state.onLoad?.({ roomId: 'room-1', storyName: encodeURIComponent('雾中档案'), review: '1' })
        await nextTick()
        expect(wrapper.find('.ended-review-bar').exists()).toBe(true)
        expect(wrapper.find('.input-area').exists()).toBe(false)
        expect(wrapper.find('.observer-bar').exists()).toBe(false)
        expect(wrapper.find('.ended-review-text').text()).toBe('本局调查已结束（只读回看）')

        await wrapper.find('.ended-review-btn').trigger('click')
        expect(state.store!.leaveAndClear).not.toHaveBeenCalled()
        expect(state.uniApi.redirectTo).toHaveBeenCalledWith({
          url: `/pages/game/game-end/index?roomId=room-1&storyName=${encodeURIComponent('雾中档案')}`,
        })
      } finally {
        wrapper.unmount()
      }
    }
  })
})
