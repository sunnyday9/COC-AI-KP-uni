import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pageLifecycle = vi.hoisted(() => ({
  onShow: undefined as (() => void) | undefined,
  roomListSolo: vi.fn(),
  roomList: vi.fn(),
  roomDelete: vi.fn(),
  roomLeave: vi.fn(),
  store: {
    roomId: null as string | null,
    leaveRoom: vi.fn(),
  },
}))

vi.mock('@dcloudio/uni-app', () => ({
  onShow: (callback: () => void) => { pageLifecycle.onShow = callback },
}))

vi.mock('../../platform', () => ({
  getBridge: () => ({
    roomListSolo: pageLifecycle.roomListSolo,
    roomList: pageLifecycle.roomList,
    roomDelete: pageLifecycle.roomDelete,
    roomLeave: pageLifecycle.roomLeave,
  }),
}))

vi.mock('../../stores/roomStore', () => ({
  useRoomStore: () => pageLifecycle.store,
}))

import HubPage from './hub.vue'

const stubs = {
  AppLayout: { template: '<div><slot /></div>' },
  AppIcon: true,
  Button: { template: '<button @click="$emit(\'click\')"><slot /></button>' },
  EmptyState: true,
  ConfirmModal: {
    props: ['title', 'message', 'confirmText', 'tone', 'loading'],
    template: `
      <div class="confirm-modal-stub" :data-tone="tone">
        <span class="cm-title">{{ title }}</span>
        <button class="cm-confirm" @click="$emit('confirm')">{{ confirmText }}</button>
        <button class="cm-cancel" @click="$emit('cancel')">取消</button>
      </div>
    `,
  },
}

describe('game hub page lifecycle and ended archives', () => {
  const uniApi = { navigateTo: vi.fn(), redirectTo: vi.fn(), reLaunch: vi.fn() }

  beforeEach(() => {
    pageLifecycle.onShow = undefined
    pageLifecycle.roomListSolo.mockReset().mockResolvedValue([])
    pageLifecycle.roomList.mockReset().mockResolvedValue([{
      roomId: 'room-1',
      inviteCode: 'ABC123',
      storyId: null,
      phase: 'playing',
      updatedAt: 1,
    }])
    pageLifecycle.roomDelete.mockReset().mockResolvedValue({ ok: true })
    pageLifecycle.roomLeave.mockReset().mockResolvedValue({ ok: true })
    pageLifecycle.store.roomId = null
    pageLifecycle.store.leaveRoom.mockReset()
    uniApi.navigateTo.mockReset()
    uniApi.redirectTo.mockReset()
    uniApi.reLaunch.mockReset()
    vi.stubGlobal('uni', uniApi)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('loads on first show with includeEnded=true and refreshes on return', async () => {
    const wrapper = mount(HubPage, { global: { stubs } })
    expect(pageLifecycle.onShow).toBeTypeOf('function')
    expect(pageLifecycle.roomListSolo).not.toHaveBeenCalled()
    expect(pageLifecycle.roomList).not.toHaveBeenCalled()

    await pageLifecycle.onShow?.()
    await flushPromises()
    expect(pageLifecycle.roomListSolo).toHaveBeenCalledTimes(1)
    expect(pageLifecycle.roomListSolo).toHaveBeenCalledWith({ includeEnded: true })
    expect(pageLifecycle.roomList).toHaveBeenCalledTimes(1)

    await pageLifecycle.onShow?.()
    await flushPromises()
    expect(pageLifecycle.roomListSolo).toHaveBeenCalledTimes(2)
    expect(pageLifecycle.roomList).toHaveBeenCalledTimes(2)

    await wrapper.find('.investigation-card').trigger('click')
    expect(uniApi.navigateTo).toHaveBeenCalledWith({ url: '/pages/game/index?roomId=room-1' })

    wrapper.unmount()
  })

  it('shows an observer badge on multiplayer rooms joined as observer', async () => {
    pageLifecycle.roomList.mockResolvedValue([{
      roomId: 'room-obs',
      inviteCode: 'OBS123',
      storyId: 'story-1',
      phase: 'playing',
      updatedAt: 2,
      role: 'observer',
    }])
    const wrapper = mount(HubPage, { global: { stubs } })
    await pageLifecycle.onShow?.()
    await flushPromises()
    expect(wrapper.find('.room-role-badge').text()).toBe('观战')
    wrapper.unmount()
  })

  it('renders ended solo, multi, and observer archives sorted by endedAt descending and navigates to game-end', async () => {
    pageLifecycle.roomListSolo.mockResolvedValue([{
      roomId: 'solo-ended',
      storyId: 'story-solo',
      phase: 'ended',
      updatedAt: 100,
      preview: '单人摘要',
      ending: { title: '单人结局', outcome: 'victory', endedAt: 3000 },
    }])
    pageLifecycle.roomList.mockResolvedValue([
      {
        roomId: 'multi-member-ended',
        inviteCode: 'MEM123',
        storyId: 'story-mem',
        phase: 'ended',
        updatedAt: 200,
        role: 'member',
        ending: { title: '成员结局', outcome: 'survival', endedAt: 2000 },
      },
      {
        roomId: 'multi-obs-ended',
        inviteCode: 'OBS999',
        storyId: 'story-obs',
        phase: 'ended',
        updatedAt: 300,
        role: 'observer',
        ending: { title: '观战结局', outcome: 'closed', endedAt: 5000 },
      },
    ])

    const wrapper = mount(HubPage, { global: { stubs } })
    await pageLifecycle.onShow?.()
    await flushPromises()

    expect(wrapper.find('.inline-empty').exists()).toBe(true)
    const cards = wrapper.findAll('.archive-card')
    expect(cards).toHaveLength(3)
    expect(cards[0].text()).toContain('观战结局')
    expect(cards[0].text()).toContain('观战')
    expect(cards[0].text()).toContain('房主结束')
    expect(cards[0].text()).toContain('移除')
    expect(cards[1].text()).toContain('单人结局')
    expect(cards[1].text()).toContain('单人')
    expect(cards[1].text()).toContain('胜利')
    expect(cards[1].text()).toContain('删除')
    expect(cards[2].text()).toContain('成员结局')
    expect(cards[2].text()).toContain('多人')
    expect(cards[2].text()).toContain('幸存')
    expect(cards[2].text()).toContain('移除')

    await cards[1].trigger('click')
    expect(uniApi.navigateTo).toHaveBeenCalledWith({ url: '/pages/game/game-end/index?roomId=solo-ended' })
    wrapper.unmount()
  })

  it('supports owner delete and member/observer leave with confirm modal and keeps item on failure', async () => {
    pageLifecycle.store.roomId = 'solo-ended'
    pageLifecycle.roomListSolo.mockResolvedValue([{
      roomId: 'solo-ended',
      storyId: 'story-solo',
      phase: 'ended',
      updatedAt: 10,
      preview: '单人摘要',
      ending: { title: '单人结局', outcome: 'victory', endedAt: 3000 },
    }])
    pageLifecycle.roomList.mockResolvedValue([
      {
        roomId: 'multi-owner-ended',
        inviteCode: 'OWN123',
        storyId: 'story-own',
        phase: 'ended',
        updatedAt: 20,
        role: 'owner',
        ending: { title: '房主结局', outcome: 'closed', endedAt: 2500 },
      },
      {
        roomId: 'multi-member-ended',
        inviteCode: 'MEM123',
        storyId: 'story-mem',
        phase: 'ended',
        updatedAt: 30,
        role: 'member',
        ending: { title: '成员结局', outcome: 'survival', endedAt: 2000 },
      },
      {
        roomId: 'multi-obs-ended',
        inviteCode: 'OBS123',
        storyId: 'story-obs',
        phase: 'ended',
        updatedAt: 40,
        role: 'observer',
        ending: { title: '观战结局', outcome: 'defeat', endedAt: 1000 },
      },
    ])

    const wrapper = mount(HubPage, { global: { stubs } })
    await pageLifecycle.onShow?.()
    await flushPromises()

    // Cancel delete does nothing
    await wrapper.findAll('.archive-action-btn')[0].trigger('click')
    expect(wrapper.find('.confirm-modal-stub').attributes('data-tone')).toBe('danger')
    await wrapper.find('.cm-cancel').trigger('click')
    expect(pageLifecycle.roomDelete).not.toHaveBeenCalled()

    // Confirm delete removes solo-ended and clears active roomStore
    await wrapper.findAll('.archive-action-btn')[0].trigger('click')
    await wrapper.find('.cm-confirm').trigger('click')
    await flushPromises()
    expect(pageLifecycle.roomDelete).toHaveBeenCalledWith('solo-ended')
    expect(pageLifecycle.store.leaveRoom).toHaveBeenCalledTimes(1)
    expect(wrapper.findAll('.archive-card')).toHaveLength(3)

    // Failing delete keeps multi-owner-ended intact and displays error
    pageLifecycle.roomDelete.mockRejectedValueOnce(new Error('删除接口失败'))
    await wrapper.findAll('.archive-action-btn')[0].trigger('click')
    await wrapper.find('.cm-confirm').trigger('click')
    await flushPromises()
    expect(wrapper.findAll('.archive-card')).toHaveLength(3)
    expect(wrapper.find('[role="alert"]').text()).toContain('删除接口失败')

    // Member leave calls roomLeave with warning tone
    await wrapper.findAll('.archive-action-btn')[1].trigger('click')
    expect(wrapper.find('.confirm-modal-stub').attributes('data-tone')).toBe('warning')
    await wrapper.find('.cm-confirm').trigger('click')
    await flushPromises()
    expect(pageLifecycle.roomLeave).toHaveBeenCalledWith('multi-member-ended')
    expect(wrapper.findAll('.archive-card')).toHaveLength(2)

    // Observer leave calls roomLeave
    await wrapper.findAll('.archive-action-btn')[1].trigger('click')
    await wrapper.find('.cm-confirm').trigger('click')
    await flushPromises()
    expect(pageLifecycle.roomLeave).toHaveBeenCalledWith('multi-obs-ended')
    expect(wrapper.findAll('.archive-card')).toHaveLength(1)

    wrapper.unmount()
  })
})
