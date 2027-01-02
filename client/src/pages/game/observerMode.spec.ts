import { nextTick, reactive, ref } from 'vue'
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  onLoad: undefined as ((options?: Record<string, string>) => void) | undefined,
  onShow: undefined as (() => void) | undefined,
  roomJoin: vi.fn(),
  roomList: vi.fn(),
  store: undefined as ReturnType<typeof createStore> | undefined,
  uniApi: {
    navigateTo: vi.fn(),
    redirectTo: vi.fn(),
    reLaunch: vi.fn(),
    navigateBack: vi.fn(),
  },
}))

function createStore() {
  return reactive({
    roomId: 'room-obs',
    storyId: 'story-1',
    phase: 'playing' as 'lobby' | 'playing' | 'ended',
    scene: '旧宅',
    clues: [] as Array<{ id?: string; description: string }>,
    members: [
      { userId: 1, username: 'host', role: 'owner', characterId: 'c1', ready: false },
      { userId: 2, username: 'watcher', role: 'observer', characterId: null, ready: false },
    ],
    messages: [] as unknown[],
    characters: {
      c1: {
        playerName: 'Arthur',
        occupationName: '侦探',
        derived: { hp: 10, hpMax: 10, mp: 5, mpMax: 5, san: 50, sanMax: 50 },
        attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 },
        skills: {},
      },
    } as Record<string, unknown>,
    selfUserId: 2,
    selfName: 'watcher',
    selfRole: 'observer',
    selfCharacterSheet: null,
    connectionState: 'joined',
    errorMessage: '',
    chatError: '',
    kpSetupRequired: false,
    kpPauseReason: null as string | null,
    kpRetryAt: 0,
    isOwner: false,
    isObserver: true,
    removedReason: null as 'kicked' | 'dissolved' | null,
    promotedNotice: false,
    awaitingKp: false,
    inviteCode: 'OBS123',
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

vi.mock('../../platform', () => ({
  getBridge: () => ({
    roomJoin: state.roomJoin,
    roomList: state.roomList,
    roomCreate: vi.fn(),
    ragListStoryPage: vi.fn().mockResolvedValue({ stories: [], nextCursor: null }),
    ragListStories: vi.fn().mockResolvedValue([]),
    characterList: vi.fn().mockResolvedValue([]),
    roomDetail: vi.fn().mockResolvedValue({}),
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
import LobbyPage from './rooms/room.vue'
import RoomsListPage from './rooms/index.vue'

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
  'EmptyState': true,
  'scroll-view': { template: '<div><slot /></div>' },
  'Button': { template: '<button><slot /></button>' },
}

describe('observer UI', () => {
  beforeEach(() => {
    state.onLoad = undefined
    state.onShow = undefined
    state.roomJoin.mockReset()
    state.roomList.mockReset().mockResolvedValue([])
    state.uniApi.navigateTo.mockReset()
    state.uniApi.redirectTo.mockReset()
    state.uniApi.reLaunch.mockReset()
    state.uniApi.navigateBack.mockReset()
    state.store = createStore()
    vi.stubGlobal('uni', state.uniApi)
    vi.stubGlobal('getCurrentPages', () => [{ options: { roomId: 'room-obs' } }])
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('game page hides composer, excludes observer from dossier, handles exit and dissolved notice', async () => {
    const wrapper = mount(GamePage, { global: { stubs } })
    try {
      state.onLoad?.({ roomId: 'room-obs' })
      await nextTick()
      expect(wrapper.find('.input-area').exists()).toBe(false)
      expect(wrapper.find('.observer-bar-text').text()).toBe('观战中（只读）')
      expect(wrapper.find('.sheet-stub').text()).toBe('Arthur')
      expect(wrapper.find('.switcher-stub').exists()).toBe(false)

      await wrapper.find('.observer-exit-btn').trigger('click')
      await flushPromises()
      expect(state.store!.leaveAndClear).toHaveBeenCalledTimes(1)
      expect(state.uniApi.reLaunch).toHaveBeenCalledWith({ url: '/pages/game/hub' })

      state.store!.removedReason = 'dissolved'
      await nextTick()
      expect(wrapper.find('.removed-title').text()).toBe('房间已解散')
      expect(state.store!.leaveRoom).toHaveBeenCalledTimes(1)
    } finally {
      wrapper.unmount()
    }
  })

  it('lobby hides preparation/chat composer for observers and excludes observers from startHint and transfer', async () => {
    state.store!.phase = 'lobby'
    const obsWrapper = mount(LobbyPage, { global: { stubs } })
    try {
      expect(obsWrapper.find('.me-panel').exists()).toBe(false)
      expect(obsWrapper.find('.chat-input-row').exists()).toBe(false)
      expect(obsWrapper.find('.observer-banner').text()).toContain('观战模式（只读）')
    } finally {
      obsWrapper.unmount()
    }

    state.store!.isOwner = true
    state.store!.isObserver = false
    state.store!.selfUserId = 1
    state.store!.storyId = 'story-1'
    const ownerWrapper = mount(LobbyPage, { global: { stubs } })
    try {
      expect(ownerWrapper.find('.start-hint').exists()).toBe(false)
      const observerRow = ownerWrapper.findAll('.member-row')[1]
      expect(observerRow.text()).toContain('观战')
      expect(observerRow.text()).toContain('踢出')
      expect(observerRow.text()).not.toContain('转让')
    } finally {
      ownerWrapper.unmount()
    }
  })

  it('rooms list joins as observer and routes playing rooms directly to game page', async () => {
    state.roomJoin.mockResolvedValue({ ok: true, roomId: 'room-live', role: 'observer', phase: 'playing' })
    const wrapper = mount(RoomsListPage, { global: { stubs } })
    try {
      await wrapper.find('.code-input').setValue('abc123')
      await wrapper.find('.observer-btn').trigger('click')
      await flushPromises()
      expect(state.roomJoin).toHaveBeenCalledWith('ABC123', { role: 'observer' })
      expect(state.uniApi.navigateTo).toHaveBeenCalledWith({ url: '/pages/game/index?roomId=room-live' })
    } finally {
      wrapper.unmount()
    }
  })

  it('rooms list routes ended rooms directly to game-end page', async () => {
    state.roomList.mockResolvedValue([{
      roomId: 'room-done',
      inviteCode: 'END123',
      storyId: 'story-1',
      phase: 'ended',
      updatedAt: 10,
      role: 'observer',
    }])
    const wrapper = mount(RoomsListPage, { global: { stubs } })
    try {
      await flushPromises()
      await wrapper.find('.room-row').trigger('click')
      expect(state.uniApi.navigateTo).toHaveBeenCalledWith({ url: '/pages/game/game-end/index?roomId=room-done' })
    } finally {
      wrapper.unmount()
    }
  })
})
