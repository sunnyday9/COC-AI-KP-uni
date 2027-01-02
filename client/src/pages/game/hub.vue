<script setup lang="ts">
import { computed, ref } from 'vue'
import { onShow } from '@dcloudio/uni-app'
import { getBridge } from '../../platform'
import { useRoomStore } from '../../stores/roomStore'
import { formatOutcomeLabel, formatTimestamp } from '../../utils/investigationReport'
import type { RoomEndingSummary, RoomListItem, RoomMemberRole, RoomPhase, SoloRoomListItem } from '../../../../shared/types/room'
import AppLayout from '../../components/layout/AppLayout.vue'
import AppIcon from '../../components/ui/AppIcon.vue'
import Button from '../../components/ui/Button.vue'
import ConfirmModal from '../../components/ui/ConfirmModal.vue'
import EmptyState from '../../components/ui/EmptyState.vue'

interface ArchivedRoomItem {
  roomId: string
  storyId: string | null
  kind: 'solo' | 'multi'
  role: RoomMemberRole
  updatedAt: number
  preview: string
  ending?: RoomEndingSummary
}

const roomStore = useRoomStore()
const soloRooms = ref<SoloRoomListItem[]>([])
const multiRooms = ref<RoomListItem[]>([])
const isLoading = ref(false)
const errorMsg = ref('')
const actionError = ref('')
const pendingAction = ref<{ room: ArchivedRoomItem; mode: 'delete' | 'leave' } | null>(null)
const actionBusy = ref(false)

const activeSoloRooms = computed(() => soloRooms.value.filter((room) => room.phase !== 'ended'))
const activeMultiRooms = computed(() => multiRooms.value.filter((room) => room.phase !== 'ended'))
const hasActiveRooms = computed(() => activeSoloRooms.value.length > 0 || activeMultiRooms.value.length > 0)

const archivedRooms = computed<ArchivedRoomItem[]>(() => {
  const solo: ArchivedRoomItem[] = soloRooms.value
    .filter((room) => room.phase === 'ended')
    .map((room) => ({
      roomId: room.roomId,
      storyId: room.storyId,
      kind: 'solo',
      role: 'owner',
      updatedAt: room.updatedAt,
      preview: room.preview,
      ending: room.ending,
    }))
  const multi: ArchivedRoomItem[] = multiRooms.value
    .filter((room) => room.phase === 'ended')
    .map((room) => ({
      roomId: room.roomId,
      storyId: room.storyId,
      kind: 'multi',
      role: room.role ?? 'member',
      updatedAt: room.updatedAt,
      preview: '',
      ending: room.ending,
    }))
  return [...solo, ...multi].sort((a, b) => {
    const timeDiff = (b.ending?.endedAt ?? b.updatedAt) - (a.ending?.endedAt ?? a.updatedAt)
    return timeDiff !== 0 ? timeDiff : a.roomId.localeCompare(b.roomId)
  })
})

const hasArchivedRooms = computed(() => archivedRooms.value.length > 0)

async function loadRooms() {
  isLoading.value = true
  errorMsg.value = ''
  actionError.value = ''

  const bridge = getBridge()
  const [soloResult, multiResult] = await Promise.allSettled([
    bridge.roomListSolo({ includeEnded: true }),
    bridge.roomList(),
  ])

  if (soloResult.status === 'fulfilled') {
    soloRooms.value = soloResult.value
  }
  if (multiResult.status === 'fulfilled') {
    multiRooms.value = multiResult.value
  }
  if (soloResult.status === 'rejected' && multiResult.status === 'rejected') {
    errorMsg.value = '进行中的调查暂时无法加载，请稍后重试'
  }

  isLoading.value = false
}

function phaseLabel(phase: RoomPhase): string {
  return phase === 'playing' ? '调查中' : '等待开局'
}

function archiveKindLabel(room: ArchivedRoomItem): string {
  if (room.kind === 'solo') return '单人'
  return room.role === 'observer' ? '观战' : '多人'
}

function isArchiveOwner(room: ArchivedRoomItem): boolean {
  return room.kind === 'solo' || room.role === 'owner'
}

function openSolo(room: SoloRoomListItem) {
  uni.navigateTo({ url: `/pages/game/index?roomId=${encodeURIComponent(room.roomId)}` })
}

function openMulti(room: RoomListItem) {
  if (room.phase === 'playing') {
    uni.navigateTo({ url: `/pages/game/index?roomId=${encodeURIComponent(room.roomId)}` })
    return
  }
  uni.navigateTo({ url: `/pages/game/rooms/room?roomId=${encodeURIComponent(room.roomId)}` })
}

function openArchived(room: ArchivedRoomItem) {
  uni.navigateTo({ url: `/pages/game/game-end/index?roomId=${encodeURIComponent(room.roomId)}` })
}

function requestArchiveAction(room: ArchivedRoomItem) {
  actionError.value = ''
  pendingAction.value = { room, mode: isArchiveOwner(room) ? 'delete' : 'leave' }
}

function cancelArchiveAction() {
  if (actionBusy.value) return
  pendingAction.value = null
}

async function confirmArchiveAction() {
  const target = pendingAction.value
  if (!target || actionBusy.value) return
  actionBusy.value = true
  actionError.value = ''
  try {
    const bridge = getBridge()
    if (target.mode === 'delete') {
      await bridge.roomDelete(target.room.roomId)
    } else {
      await bridge.roomLeave(target.room.roomId)
    }
    if (roomStore.roomId === target.room.roomId) {
      roomStore.leaveRoom()
    }
    if (target.room.kind === 'solo') {
      soloRooms.value = soloRooms.value.filter((room) => room.roomId !== target.room.roomId)
    } else {
      multiRooms.value = multiRooms.value.filter((room) => room.roomId !== target.room.roomId)
    }
    pendingAction.value = null
  } catch (err) {
    actionError.value = err instanceof Error && err.message
      ? err.message
      : (target.mode === 'delete' ? '删除存档失败，请稍后重试' : '移除存档失败，请稍后重试')
    pendingAction.value = null
  } finally {
    actionBusy.value = false
  }
}

function goRooms() {
  uni.navigateTo({ url: '/pages/game/rooms/index' })
}

// onShow runs once for the initial display and again after returning from a detail page.
onShow(() => { void loadRooms() })
</script>

<template>
  <app-layout active="game" bg="/static/bg/bg_home.webp" :overlay="0.75">
    <view class="page-root">
      <view class="head">
        <view class="head-copy">
          <text class="head-title">进行中的调查</text>
          <text class="head-sub">从这里继续单人调查，或返回多人等待室</text>
        </view>
        <Button variant="ghost" extra-class="refresh-btn" :loading="isLoading" @click="loadRooms">
          刷新
        </Button>
      </view>

      <text v-if="errorMsg" class="err-text">{{ errorMsg }}</text>
      <text v-if="actionError" class="err-text" role="alert">{{ actionError }}</text>

      <view v-if="isLoading && !hasActiveRooms && !hasArchivedRooms" class="loading-card">
        <view class="sigil-spinner" />
        <text class="loading-text">查阅调查档案中...</text>
      </view>

      <template v-else-if="hasActiveRooms || hasArchivedRooms">
        <template v-if="hasActiveRooms">
          <view v-if="activeSoloRooms.length" class="section">
            <view class="section-head">
              <app-icon name="feather" :size="16" class="section-icon" />
              <text class="section-title">单人调查</text>
            </view>
            <view class="room-list">
              <view
                v-for="room in activeSoloRooms"
                :key="room.roomId"
                class="investigation-card"
                hover-class="investigation-card-hover"
                @click="openSolo(room)"
              >
                <view class="room-mark solo-mark"><app-icon name="feather" :size="18" /></view>
                <view class="room-copy">
                  <text class="room-story">{{ room.storyId || '未命名故事' }}</text>
                  <text class="room-preview">{{ room.preview || '调查尚未留下新的记录' }}</text>
                </view>
                <view class="room-status" :class="'status-' + room.phase">
                  <text class="status-dot" />
                  <text>{{ phaseLabel(room.phase) }}</text>
                </view>
              </view>
            </view>
          </view>

          <view v-if="activeMultiRooms.length" class="section">
            <view class="section-head">
              <app-icon name="users" :size="16" class="section-icon" />
              <text class="section-title">多人房间</text>
            </view>
            <view class="room-list">
              <view
                v-for="room in activeMultiRooms"
                :key="room.roomId"
                class="investigation-card"
                hover-class="investigation-card-hover"
                @click="openMulti(room)"
              >
                <view class="room-mark multi-mark"><app-icon name="users" :size="18" /></view>
                <view class="room-copy">
                  <text class="room-story">{{ room.storyId || '等待选择故事' }}</text>
                  <text class="room-preview">邀请码 {{ room.inviteCode }} · {{ room.roomId }}</text>
                </view>
                <view class="room-tags">
                  <text v-if="room.role === 'observer'" class="room-role-badge">观战</text>
                  <view class="room-status" :class="'status-' + room.phase">
                    <text class="status-dot" />
                    <text>{{ phaseLabel(room.phase) }}</text>
                  </view>
                </view>
              </view>
            </view>
          </view>
        </template>
        <view v-else class="inline-empty">
          <text class="inline-empty-text">当前没有进行中的调查</text>
          <Button variant="outline" @click="goRooms">进入多人房间</Button>
        </view>

        <view v-if="hasArchivedRooms" class="section archive-section">
          <view class="section-head">
            <app-icon name="scroll" :size="16" class="section-icon" />
            <text class="section-title">已完结的调查</text>
          </view>
          <view class="room-list">
            <view
              v-for="room in archivedRooms"
              :key="room.roomId"
              class="archive-card"
              hover-class="archive-card-hover"
              @click="openArchived(room)"
            >
              <view class="room-mark archive-mark"><app-icon name="scroll" :size="18" /></view>
              <view class="room-copy">
                <text class="room-story">{{ room.storyId || '未命名故事' }}</text>
                <text class="room-preview">{{ room.ending?.title || room.preview || '已完结调查' }}</text>
                <text class="archive-time">{{ formatTimestamp(room.ending?.endedAt ?? room.updatedAt) }}</text>
              </view>
              <view class="room-tags">
                <text class="room-role-badge">{{ archiveKindLabel(room) }}</text>
                <view class="room-status status-ended">
                  <text>{{ formatOutcomeLabel(room.ending?.outcome, '已完结') }}</text>
                </view>
                <button
                  class="archive-action-btn"
                  :class="isArchiveOwner(room) ? 'archive-delete-btn' : 'archive-leave-btn'"
                  @click.stop="requestArchiveAction(room)"
                >
                  {{ isArchiveOwner(room) ? '删除' : '移除' }}
                </button>
              </view>
            </view>
          </view>
        </view>
      </template>

      <empty-state
        v-else-if="!isLoading"
        icon="sword"
        title="没有进行中的调查"
        desc="新的调查会从首页故事卡启动；多人调查可以从房间入口加入。"
      >
        <template #action>
          <Button variant="outline" @click="goRooms">进入多人房间</Button>
        </template>
      </empty-state>

      <confirm-modal
        v-if="pendingAction"
        :title="pendingAction.mode === 'delete' ? '删除调查存档' : '移除调查存档'"
        :message="pendingAction.mode === 'delete'
          ? '删除后房间记录与完整战报将被永久移除，无法恢复。'
          : '移除后该存档将不再显示在你的列表中，房主及其他成员仍可查看。'"
        :confirm-text="pendingAction.mode === 'delete' ? '确认删除' : '确认移除'"
        cancel-text="取消"
        :tone="pendingAction.mode === 'delete' ? 'danger' : 'warning'"
        :loading="actionBusy"
        @confirm="confirmArchiveAction"
        @cancel="cancelArchiveAction"
      />
    </view>
  </app-layout>
</template>

<style scoped lang="scss">
.page-root {
  min-height: 100%;
  padding: 32px 24px 48px;
  max-width: 840px;
  margin: 0 auto;
  width: 100%;
  box-sizing: border-box;
}
.head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 28px;
}
.head-copy {
  min-width: 0;
}
.head-title {
  display: block;
  font-family: $font-display;
  font-size: 1.5rem;
  font-weight: bold;
  color: var(--c-paper-100);
}
.head-sub {
  display: block;
  margin-top: 6px;
  font-size: 0.875rem;
  color: var(--c-ash);
  font-family: $font-serif;
}
.refresh-btn {
  flex-shrink: 0;
  min-width: 60px;
}
.err-text {
  display: block;
  margin: 0 0 16px;
  color: var(--c-blood-200);
  font-size: 0.875rem;
}
.loading-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 48px 24px;
  border: 1px solid color-mix(in srgb, var(--c-slate) 70%, transparent);
  background: rgba(0, 0, 0, 0.42);
}
.loading-text {
  display: block;
  margin-top: 16px;
  font-size: 0.875rem;
  font-family: $font-serif;
  font-style: italic;
  color: var(--c-ash);
}
.section {
  margin-bottom: 28px;
}
.section-head {
  display: flex;
  align-items: center;
  gap: 9px;
  margin-bottom: 12px;
}
.section-icon {
  color: var(--c-eld-400);
}
.section-title {
  font-family: $font-display;
  font-size: 1rem;
  font-weight: bold;
  letter-spacing: 0.06em;
  color: var(--c-paper-100);
}
.room-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.investigation-card {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
  padding: 16px;
  border: 1px solid color-mix(in srgb, var(--c-obsidian-light) 80%, transparent);
  border-left: 3px solid color-mix(in srgb, var(--c-eld-500) 50%, transparent);
  border-radius: 0.5rem;
  background: rgba(0, 0, 0, 0.58);
  transition: all 0.2s;
}
.investigation-card-hover {
  background: rgba(0, 0, 0, 0.78);
  border-left-color: var(--c-eld-400);
  transform: translateY(-1px);
}
.room-mark {
  display: flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: 42px;
  height: 42px;
  border-radius: 0.5rem;
  color: var(--c-eld-100);
}
.solo-mark {
  background: color-mix(in srgb, var(--c-eld-900) 70%, transparent);
  border: 1px solid color-mix(in srgb, var(--c-eld-700) 60%, transparent);
}
.multi-mark {
  background: color-mix(in srgb, var(--c-ritual-900) 70%, transparent);
  border: 1px solid color-mix(in srgb, var(--c-ritual-700) 60%, transparent);
  color: var(--c-ritual-100);
}
.room-copy {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}
.room-story {
  overflow: hidden;
  color: var(--c-paper-50);
  font-family: $font-serif;
  font-size: 1rem;
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.room-preview {
  overflow: hidden;
  color: var(--c-fog);
  font-family: $font-mono;
  font-size: 11px;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.room-tags {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.room-role-badge {
  padding: 3px 8px;
  border: 1px solid color-mix(in srgb, var(--c-ash) 55%, transparent);
  border-radius: 9999px;
  color: var(--c-paper-300);
  font-size: 11px;
}
.room-status {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  padding: 5px 9px;
  border: 1px solid;
  border-radius: 9999px;
  font-size: 11px;
}
.status-playing {
  color: var(--c-eld-200);
  border-color: color-mix(in srgb, var(--c-eld-600) 50%, transparent);
}
.status-lobby {
  color: var(--c-ritual-200);
  border-color: color-mix(in srgb, var(--c-ritual-600) 50%, transparent);
}
.inline-empty {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 24px;
  padding: 14px 16px;
  border: 1px solid color-mix(in srgb, var(--c-slate) 65%, transparent);
  border-radius: 0.5rem;
  background: rgba(0, 0, 0, 0.42);
}
.inline-empty-text {
  color: var(--c-ash);
  font-family: $font-serif;
  font-size: 0.875rem;
}
.archive-card {
  display: flex;
  align-items: center;
  gap: 14px;
  min-width: 0;
  padding: 16px;
  border: 1px solid color-mix(in srgb, var(--c-obsidian-light) 80%, transparent);
  border-left: 3px solid color-mix(in srgb, var(--c-paper-500) 45%, transparent);
  border-radius: 0.5rem;
  background: rgba(0, 0, 0, 0.5);
  transition: all 0.2s;
}
.archive-card-hover {
  background: rgba(0, 0, 0, 0.72);
  border-left-color: var(--c-paper-300);
}
.archive-mark {
  background: color-mix(in srgb, var(--c-paper-900) 65%, transparent);
  border: 1px solid color-mix(in srgb, var(--c-paper-700) 55%, transparent);
  color: var(--c-paper-200);
}
.archive-time {
  color: var(--c-ash);
  font-family: $font-mono;
  font-size: 10px;
}
.status-ended {
  color: var(--c-paper-200);
  border-color: color-mix(in srgb, var(--c-paper-600) 50%, transparent);
}
.archive-action-btn {
  margin: 0;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid;
  background: rgba(0, 0, 0, 0.35);
  font-size: 11px;
  line-height: 1.4;
}
.archive-delete-btn {
  border-color: color-mix(in srgb, var(--c-blood-500) 55%, transparent);
  color: var(--c-blood-200);
}
.archive-leave-btn {
  border-color: color-mix(in srgb, var(--c-ritual-500) 55%, transparent);
  color: var(--c-ritual-200);
}
.status-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}
@media (max-width: 480px) {
  .investigation-card,
  .archive-card {
    align-items: flex-start;
  }
  .room-tags {
    margin-left: auto;
  }
  .room-preview {
    max-width: 42vw;
  }
}
</style>
