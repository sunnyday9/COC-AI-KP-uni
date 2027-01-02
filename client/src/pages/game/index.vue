<script setup lang="ts">
import { ref, watch, nextTick, computed, onMounted } from 'vue'
import { onLoad, onShow } from '@dcloudio/uni-app'
import { storeToRefs } from 'pinia'
import { useRoomStore } from '../../stores/roomStore'
import { useSettingsStore } from '../../stores/settingsStore'
import ChatMessage from './components/ChatMessage.vue'
import ChatRetryNotices from './components/ChatRetryNotices.vue'
import ChatHistoryControl from './components/ChatHistoryControl.vue'
import PlayerStatsBar from './components/PlayerStatsBar.vue'
import MemberSwitcher from './components/MemberSwitcher.vue'
import CharacterSheetCard from '../../components/domain/CharacterSheetCard.vue'
import AppIcon from '../../components/ui/AppIcon.vue'
import ConfirmModal from '../../components/ui/ConfirmModal.vue'
import AppLayout from '../../components/layout/AppLayout.vue'
import type { RoomMemberInfo, RoomRemovedReason } from '../../../../shared/types/room'
import { roleCapabilities } from '../../../../shared/constants/roomRoles'
import type { COCCharacterSheet } from '../../../../shared/types/character'

const roomStore = useRoomStore()
const settingsStore = useSettingsStore()

/**
 * 背景图（Task 9 分包）：H5 走主包 public 目录（src/static/bg，H5 仅拷贝该目录）；
 * MP 子包页面引用子包内 static（pages/game/static，WeChat 子包可引用自身资源）。
 */
let pageBg = '/static/bg/bg_game.webp'
// #ifndef H5
pageBg = '/pages/game/static/bg_game.webp'
// #endif

/** 页面级故事名（从导航参数带入；服务端权威是 roomStore.storyId）。 */
const storyName = ref('')
const roomId = ref('')
const isReview = ref(false)

function gameEndUrl(): string {
  const rid = roomId.value || roomStore.roomId
  return `/pages/game/game-end/index?roomId=${encodeURIComponent(rid)}&storyName=${encodeURIComponent(storyName.value)}`
}

const { messages } = storeToRefs(roomStore)
const isEnded = computed(() => roomStore.phase === 'ended')
const playerName = computed(() => roomStore.selfName)
const currentScene = computed(() => roomStore.scene)
const cluesObtained = computed(() => roomStore.clues)
const isJoined = computed(() => roomStore.connectionState === 'joined')

/* ── T4 队友档案切换（#31，ADR-0005 决策 8）：桌面右栏 + 移动 dossier sheet 共用的成员档案选择 ── */

/** 可看档案的可参演成员（排除只读观战者）。 */
const dossierMembers = computed(() =>
  roomStore.members.filter((m) => roleCapabilities(m.role).requiresCharacterToStart),
)
/** 多位调查员在列（>1）才显示切换器（单人局天然单成员，隐藏）。 */
const showMemberPicker = computed(() => dossierMembers.value.length > 1)
/** 移动端档案按钮：至少有一名可参演成员时展示入口。 */
const showMobileDossier = computed(() => dossierMembers.value.length > 0)
/** 当前选中查看的成员 id（默认自己；成员离开/自己不在列 → 回落自己）。 */
const selectedMemberId = ref<number | null>(null)
function normalizeMemberPick(): void {
  const mine = roomStore.selfUserId
  const list = dossierMembers.value
  const stillThere = (id: number | null) => id !== null && list.some((m) => m.userId === id)
  if (selectedMemberId.value !== null && stillThere(selectedMemberId.value)) return
  // 默认自己；自己不在列（理论不发生——还在房间里）→ 取首个成员兜底
  selectedMemberId.value = mine !== null && list.some((m) => m.userId === mine) ? mine : (list[0]?.userId ?? null)
}
// members 响应式刷新（新绑卡/换绑/离开都会触发）→ 选中项合法性随动
watch(dossierMembers, normalizeMemberPick, { deep: true })
// 页面进入时初始化选中：roomStore 是全局单例（等待室已 join → 状态已是
// joined），immediate 保证本页 setup 即使不再有状态变迁也完成默认选中。
watch(() => roomStore.connectionState, (s) => {
  if (s === 'joined') normalizeMemberPick()
}, { immediate: true })

/** 选中成员行（members 中不存在 → null，卡区显示兜底）。 */
const selectedMember = computed<RoomMemberInfo | null>(
  () => dossierMembers.value.find((m) => m.userId === selectedMemberId.value) ?? null,
)
/** 选中成员的角色卡（characterId → roomStore.characters；换绑随 room_meta/state_patch 自动生效）。 */
const selectedSheet = computed<COCCharacterSheet | null>(() => {
  const cid = selectedMember.value?.characterId
  if (!cid) return null
  return (roomStore.characters[cid] as COCCharacterSheet | undefined) ?? null
})
/** 选中成员的档案区空态文案：未绑卡 / 已绑卡但档案未到（时序兜底）/ 成员不在列。 */
const dossierEmptyText = computed(() => {
  const m = selectedMember.value
  if (!m) return '档案加载中…'
  if (!m.characterId) return `${m.username} 尚未绑定角色卡`
  return '档案加载中…'
})
function pickMember(userId: number): void {
  selectedMemberId.value = userId
}

const inputText = ref('')
const textareaFocus = ref(false)
const lastMsgAnchor = ref('')
const cluesPanelOpen = ref(false)
/** T5：移动端 bottom sheet（clues | dossier），桌面不弹 sheet。 */
const sheetOpen = ref<'clues' | 'dossier' | null>(null)
/** 沉浸退出确认弹窗（复用项目 ConfirmModal，暗色哥特风）。 */
const exitOpen = ref(false)
/** 被移出房间（踢出/解散）提示覆盖。 */
const removedKind = ref<RoomRemovedReason | null>(null)
const leavingObserver = ref(false)

/** 消息列表自动滚底：scroll-into-view 锚点 = 最后一条消息 id（替代 scrollIntoView） */
function scrollToBottom() {
  nextTick(() => {
    const last = messages.value[messages.value.length - 1]
    if (last) lastMsgAnchor.value = 'msg-' + last.id
  })
}

watch(() => messages.value.at(-1), () => scrollToBottom(), { deep: true })

onLoad((options) => {
  const rid = String(options?.roomId ?? '')
  if (!rid) {
    try { uni.reLaunch({ url: '/pages/home/index' }) } catch { /* 导航失败不抛出 */ }
    return
  }
  roomId.value = rid
  isReview.value = String(options?.review ?? '') === '1'
  storyName.value = decodeURIComponent(String(options?.storyName ?? ''))
  // 加入 solo 房间即续玩（ADR-0002：服务端快照权威，重进=恢复）
  void roomStore.joinRoom(rid)
})

// DebugPanel 等子组件挂载后读取设置（持久化偏好）
onMounted(() => {
  settingsStore.load().catch(() => {})
  scrollToBottom()
})

function redirectToEndingIfNeeded(): void {
  if (isReview.value || !isEnded.value) return
  const rid = roomId.value || roomStore.roomId
  if (!rid || roomStore.roomId !== rid || roomStore.connectionState !== 'joined') return
  uni.redirectTo({ url: gameEndUrl() })
}

onShow(() => {
  redirectToEndingIfNeeded()
})

watch(
  [() => roomStore.phase, () => roomStore.connectionState, () => roomStore.roomId],
  () => redirectToEndingIfNeeded(),
)

watch(() => roomStore.removedReason, (reason) => {
  if (!reason || removedKind.value !== null) return
  removedKind.value = reason
  roomStore.leaveRoom()
})

function removedBackHome() {
  removedKind.value = null
  uni.reLaunch({ url: '/pages/home/index' })
}

async function leaveObserver() {
  if (leavingObserver.value) return
  leavingObserver.value = true
  try {
    await roomStore.leaveAndClear()
  } finally {
    leavingObserver.value = false
    uni.reLaunch({ url: '/pages/game/hub' })
  }
}

function returnToEnding() {
  uni.redirectTo({ url: gameEndUrl() })
}

function handleSend() {
  const text = inputText.value.trim()
  if (!text || isEnded.value || !isJoined.value || roomStore.isObserver) return
  inputText.value = ''
  roomStore.sendChat(text)
}

function reconnectRoom() {
  const roomId = roomStore.roomId
  if (roomId) void roomStore.joinRoom(roomId)
}

function openAiSettings() {
  uni.navigateTo({ url: '/pages/settings/index' })
}

const kpPressureText = computed(() => {
  if (roomStore.kpPauseReason === 'queue_full') return 'KP 正忙，待处理的行动已保留。'
  if (roomStore.kpPauseReason === 'timeout') return 'KP 响应超时，待处理的行动已保留。'
  return 'AI 服务暂时繁忙，待处理的行动已保留。'
})
const kpRetryTime = computed(() => roomStore.kpRetryAt > 0
  ? new Date(roomStore.kpRetryAt).toLocaleTimeString()
  : '')

function retryKpTurn() {
  roomStore.retryKpTurn()
}

function handleKeydown(e: KeyboardEvent) {
  // H5 回车发送（不拦截 Shift+Enter 换行）
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault()
    handleSend()
  }
}

function handleOptionSelected(opt: string) {
  if (isEnded.value || !isJoined.value || roomStore.isObserver) return
  inputText.value = opt
  textareaFocus.value = true
  nextTick(() => { textareaFocus.value = false })
}

/** 沉浸模式退出入口：打开确认弹窗（复用 ConfirmModal，暗色哥特风）。 */
function handleExit() {
  exitOpen.value = true
}

/** 确认离开：离开当前房间回首页。 */
function confirmExit() {
  exitOpen.value = false
  try {
    roomStore.leaveRoom()
  } catch { /* 忽略登出清理异常 */ }
  uni.reLaunch({ url: '/pages/home/index' })
}
</script>

<template>
  <app-layout active="game" :bg="pageBg" :overlay="0.8" :chrome="false">
    <view class="game-root">
      <!-- ══ 桌面左栏：场景 + 线索列表（≥1024px 常显） ══ -->
      <view class="left-rail">
        <view class="rail-block scene-block">
          <view class="rail-title-row">
            <app-icon name="scroll" :size="14" class="rail-title-icon" />
            <text class="rail-title">当前场景</text>
          </view>
          <text class="scene-text">{{ currentScene || '（未切换场景）' }}</text>
        </view>

        <view class="rail-block clues-rail">
          <view class="rail-title-row">
            <app-icon name="search" :size="14" class="rail-title-icon" />
            <text class="rail-title">线索簿</text>
            <text v-if="cluesObtained.length" class="clue-badge">{{ cluesObtained.length }}</text>
          </view>
          <scroll-view class="clues-rail-body" scroll-y>
            <view v-if="cluesObtained.length === 0" class="clues-empty">
              <text class="clues-empty-text">尚未发现线索…</text>
            </view>
            <view v-for="clue in cluesObtained" :key="clue.id || clue.description" class="clue-card">
              <text decode>{{ clue.description }}</text>
            </view>
          </scroll-view>
        </view>
      </view>

      <!-- ══ 主列：顶栏 + 对话流 + 输入 ══ -->
      <view class="main-col">
        <!-- 顶栏 -->
        <view class="game-header">
          <view class="header-info">
            <text class="header-title">{{ storyName || roomStore.storyId || '单人局' }}</text>
            <view class="header-meta">
              <text class="header-player">{{ playerName }}</text>
              <text v-if="currentScene" class="header-scene header-scene-mobile">
                <app-icon name="scroll" :size="11" class="scene-icon" />{{ currentScene }}
              </text>
            </view>
          </view>

          <!-- 移动端：档案/线索 sheet 唤起（桌面常显栏位不重复） -->
          <view class="mobile-actions">
            <button v-if="showMobileDossier" class="action-btn" @click="sheetOpen = 'dossier'">
              <app-icon name="users" :size="13" />
              <text>档案</text>
            </button>
            <button v-if="cluesObtained.length > 0" class="action-btn" @click="sheetOpen = 'clues'">
              <app-icon name="search" :size="13" />
              <text>线索</text>
              <text class="clue-badge">{{ cluesObtained.length }}</text>
            </button>
          </view>

          <!-- 退出（沉浸模式无全局导航；主列顶栏右缘，桌面/移动均显示，不碰右栏） -->
          <view class="game-exit" @click="handleExit">
            <app-icon name="x" :size="13" />
            <text>退出</text>
          </view>
        </view>

        <view v-if="roomStore.connectionState === 'error'" class="room-connection-error" role="alert">
          <text class="room-connection-message">{{ roomStore.errorMessage || '房间连接失败，请重试。' }}</text>
          <button class="room-connection-retry" @click="reconnectRoom">重新连接</button>
        </view>

        <view v-if="roomStore.kpSetupRequired" class="kp-setup-banner" role="status">
          <view class="kp-setup-copy">
            <text class="kp-setup-title">KP 暂停中</text>
            <text class="kp-setup-text">
              {{ roomStore.isOwner
                ? '请先完成 AI 设置。待处理的行动已保留，配置后可以重试 KP。'
                : '待处理的行动已保留，请当前房主完成 AI 设置后重试 KP。' }}
            </text>
          </view>
          <view v-if="roomStore.isOwner" class="kp-setup-actions">
            <button class="kp-setup-button" @click="openAiSettings">打开 AI 设置</button>
            <button class="kp-setup-button kp-setup-retry" @click="retryKpTurn">重试 KP</button>
          </view>
        </view>

        <view v-else-if="roomStore.kpPauseReason" class="kp-setup-banner" role="status">
          <view class="kp-setup-copy">
            <text class="kp-setup-title">KP 暂停中</text>
            <text class="kp-setup-text">{{ kpPressureText }}</text>
            <text v-if="kpRetryTime" class="kp-setup-text">可在 {{ kpRetryTime }} 后重试。</text>
          </view>
          <view v-if="roomStore.isOwner" class="kp-setup-actions">
            <button class="kp-setup-button kp-setup-retry" @click="retryKpTurn">重试 KP</button>
          </view>
        </view>

        <!-- 聊天区（scroll-view 自动滚底） -->
        <scroll-view class="chat-area vignette-overlay" :scroll-into-view="lastMsgAnchor" scroll-y scroll-with-animation>
          <ChatHistoryControl />
          <text v-if="messages.length === 0 && !roomStore.awaitingKp" class="chat-empty">
            "黑暗中，一个故事正在苏醒..."
          </text>
          <view
            v-for="msg in messages"
            :id="'msg-' + msg.id"
            :key="msg.id"
            class="msg-wrap"
            :class="{ 'msg-pending': msg.pending }"
          >
            <chat-message
              :msg="roomStore.toMessage(msg)"
              :pending="msg.pending"
              :send-error="msg.sendError"
              :retry-disabled="!isJoined"
              @retry="roomStore.retryPendingChat(msg.id)"
              @select-option="handleOptionSelected"
            />
          </view>
          <view v-if="roomStore.awaitingKp" class="kp-pending">
            <view class="sigil-spinner small-spinner" />
            <text class="kp-pending-text">KP 推进中…</text>
          </view>
        </scroll-view>

        <!-- 移动端底部状态胶囊（桌面状态在右栏） -->
        <view class="stats-mobile-wrap">
          <player-stats-bar />
        </view>

        <!-- 输入区 / 已结束只读回看栏 / 观战只读栏 -->
        <view v-if="isEnded" class="ended-review-bar">
          <text class="ended-review-text">本局调查已结束（只读回看）</text>
          <button class="ended-review-btn" @click="returnToEnding">返回结局页</button>
        </view>
        <view v-else-if="roomStore.isObserver" class="observer-bar">
          <text class="observer-bar-text">观战中（只读）</text>
          <button class="observer-exit-btn" :disabled="leavingObserver" @click="leaveObserver">退出观战</button>
        </view>
        <view v-else class="input-area">
          <ChatRetryNotices />
          <text v-if="roomStore.chatError" role="alert">{{ roomStore.chatError }}</text>
          <view class="input-row">
            <textarea
              v-model="inputText"
              :focus="textareaFocus"
              :placeholder="isEnded ? '游戏已结束，请前往结局总结' : (isJoined ? '描述你的行动...' : '正在连接房间...')"
              :disabled="isEnded || !isJoined"
              placeholder-class="gothic-ph"
              confirm-type="send"
              auto-height
              :maxlength="-1"
              @confirm="handleSend"
              @keydown="handleKeydown"
              class="chat-input"
            />
            <button
              class="gothic-btn send-btn"
              :class="{ 'is-disabled': !inputText.trim() || isEnded || !isJoined }"
              hover-class="send-btn-hover"
              @click="handleSend"
            >
              <text>发送</text>
            </button>
          </view>
        </view>
      </view>

      <!-- ══ 桌面右栏：状态胶囊 + CharacterSheet 档案（≥1024px 常显） ══ -->
      <view class="right-rail">
        <player-stats-bar />
        <view class="dossier-block">
          <view class="rail-title-row">
            <app-icon name="users" :size="14" class="rail-title-icon" />
            <text class="rail-title">调查员档案</text>
          </view>
          <!-- T4 队友档案切换：多人在列才显示（单人局单成员无切换器，零回归） -->
          <member-switcher
            v-if="showMemberPicker"
            class="dossier-switcher"
            :members="dossierMembers"
            :selected-id="selectedMemberId"
            :self-user-id="roomStore.selfUserId"
            @select="pickMember"
          />
          <character-sheet-card v-if="selectedSheet" :sheet="selectedSheet" />
          <view v-else class="dossier-empty">{{ dossierEmptyText }}</view>
        </view>
      </view>

      <!-- ══ 移动端 bottom sheet（clues / dossier） ══ -->
      <view v-if="sheetOpen" class="sheet-mask" @click="sheetOpen = null">
        <view class="sheet-panel" @click.stop>
          <view class="sheet-head">
            <text class="sheet-title">{{ sheetOpen === 'clues' ? '线索簿' : '调查员档案' }}</text>
            <text class="sheet-close" @click="sheetOpen = null">✕</text>
          </view>
          <scroll-view class="sheet-body" scroll-y>
            <template v-if="sheetOpen === 'clues'">
              <view v-if="cluesObtained.length === 0" class="clues-empty">
                <text class="clues-empty-text">尚未发现线索…</text>
              </view>
              <view v-for="clue in cluesObtained" :key="clue.id || clue.description" class="clue-card">
                <text decode>{{ clue.description }}</text>
              </view>
            </template>
            <template v-else>
              <!-- T4 队友档案切换：移动 sheet 顶部；多人在列才显示（单人局无切换器） -->
              <member-switcher
                v-if="showMemberPicker"
                class="dossier-switcher sheet-switcher"
                :members="dossierMembers"
                :selected-id="selectedMemberId"
                :self-user-id="roomStore.selfUserId"
                @select="pickMember"
              />
              <character-sheet-card v-if="selectedSheet" :sheet="selectedSheet" />
              <view v-else class="dossier-empty">{{ dossierEmptyText }}</view>
            </template>
          </scroll-view>
        </view>
      </view>

      <!-- 退出确认弹窗（项目 ConfirmModal：暗色卡片底 + 危险红确认） -->
      <confirm-modal
        v-if="exitOpen"
        title="离开房间"
        message="调查进度已保存在服务端，随时可回来继续。"
        confirm-text="离开房间"
        cancel-text="留下"
        tone="danger"
        @confirm="confirmExit"
        @cancel="exitOpen = false"
      />

      <!-- 被移出提示（踢出 / 解散） -->
      <view v-if="removedKind" class="removed-mask">
        <view class="removed-card">
          <text class="removed-title">{{ removedKind === 'dissolved' ? '房间已解散' : '你已被移出房间' }}</text>
          <text class="removed-desc">
            {{ removedKind === 'dissolved' ? '房主已离开或解散了房间，你已回到大厅。' : '房主将你移出了房间，你已回到大厅。' }}
          </text>
          <button class="gothic-btn" @click="removedBackHome">回到大厅</button>
        </view>
      </view>
    </view>
  </app-layout>
</template>

<style scoped lang="scss">
.game-root {
  display: flex;
  height: 100%;
  min-height: 0;
  position: relative;
  width: 100%;
}

/* 退出入口（沉浸模式无全局导航；置于主列顶栏右缘，随 header 布局不碰右栏） */
.game-exit {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px 10px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--c-blood-500) 35%, transparent);
  background: color-mix(in srgb, var(--c-blood-900) 60%, var(--c-void));
  color: var(--c-blood-100);
  font-size: 0.75rem;
  line-height: 1.2;
  letter-spacing: 0.04em;
  cursor: pointer;
  transition: all 0.25s;
}
.game-exit:hover {
  color: var(--c-blood-50);
  border-color: color-mix(in srgb, var(--c-blood-300) 90%, transparent);
  background: color-mix(in srgb, var(--c-blood-700) 92%, transparent);
  box-shadow: 0 0 10px color-mix(in srgb, var(--c-blood-400) 35%, transparent);
}

.main-col {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-width: 0;
  min-height: 0;
}

/* ── 顶栏 ── */
.game-header {
  display: flex;
  align-items: center;
  gap: 16px;
  padding: 12px 20px;
  flex-shrink: 0;
  border-bottom: 1px solid color-mix(in srgb, var(--c-slate) 50%, transparent);
  background: color-mix(in srgb, var(--c-abyss) 98%, transparent);
  flex-wrap: wrap;
}
.header-info {
  flex: 1;
  min-width: 0;
}
.header-title {
  display: block;
  font-family: $font-display;
  font-size: 1.125rem;
  letter-spacing: 0.05em;
  word-break: break-all;
  color: var(--c-paper-100);
  text-shadow: 0 2px 10px rgba(0, 0, 0, 0.9);
}
.header-meta {
  display: flex;
  align-items: center;
  gap: 12px;
  margin-top: 2px;
  font-size: 12px;
  color: var(--c-fog);
  flex-wrap: wrap;
}
.header-player {
  font-family: $font-serif;
}
.header-scene {
  display: flex;
  align-items: center;
  gap: 4px;
  color: var(--c-eld-200);
}
.scene-icon { font-size: 12px; }
.mobile-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

.action-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 12px;
  border-radius: 0.5rem;
  font-size: 12px;
  font-weight: 500;
  line-height: 1.5;
  box-sizing: border-box;
  background: color-mix(in srgb, var(--c-obsidian) 70%, transparent);
  border: 1px solid color-mix(in srgb, var(--c-slate) 50%, transparent);
  color: var(--c-fog);
}
.action-btn:active {
  background: color-mix(in srgb, var(--c-obsidian-light) 80%, transparent);
  color: var(--c-paper-600);
  border-color: color-mix(in srgb, var(--c-slate-light) 80%, transparent);
}
.clue-badge {
  margin-left: 4px;
  padding: 2px 6px;
  border-radius: 9999px;
  font-size: 10px;
  font-family: $font-mono;
  background: color-mix(in srgb, var(--c-paper-900) 50%, transparent);
  color: var(--c-paper-300);
}

/* ── 聊天区 ── */
.chat-area {
  flex: 1;
  min-height: 0;
  padding: 20px 16px;
  box-sizing: border-box;
}
.chat-empty {
  display: block;
  text-align: center;
  padding: 48px 0;
  font-family: $font-serif;
  font-size: 0.875rem;
  font-style: italic;
  color: var(--c-fog);
  text-shadow: 0 1px 3px rgba(0, 0, 0, 0.8);
}
.msg-wrap {
  padding: 8px 0;
}
.msg-pending {
  opacity: 0.55;
}
.kp-pending {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 4px 16px;
}
.kp-pending-text {
  font-family: $font-serif;
  font-size: 0.8125rem;
  font-style: italic;
  color: var(--c-fog);
}

.kp-setup-banner,
.room-connection-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-bottom: 1px solid color-mix(in srgb, var(--c-blood-400) 45%, transparent);
  background: color-mix(in srgb, var(--c-blood-950) 82%, var(--c-abyss));
}
.kp-setup-copy {
  display: flex;
  flex-direction: column;
  gap: 3px;
  min-width: 0;
}
.kp-setup-title {
  color: var(--c-blood-100);
  font-family: $font-display;
  font-size: 0.875rem;
}
.kp-setup-text,
.room-connection-message {
  color: var(--c-paper-300);
  font-size: 0.75rem;
  line-height: 1.5;
}
.kp-setup-actions {
  display: flex;
  flex-shrink: 0;
  gap: 8px;
}
.kp-setup-button,
.room-connection-retry {
  margin: 0;
  padding: 7px 10px;
  border: 1px solid color-mix(in srgb, var(--c-paper-400) 40%, transparent);
  border-radius: 6px;
  background: color-mix(in srgb, var(--c-obsidian) 70%, transparent);
  color: var(--c-paper-100);
  font-size: 0.75rem;
  line-height: 1.2;
}
.kp-setup-retry,
.room-connection-retry {
  border-color: color-mix(in srgb, var(--c-eld-300) 55%, transparent);
  color: var(--c-eld-100);
}

.room-connection-retry {
  flex-shrink: 0;
}

/* ── 观战只读栏 / 已结束回看栏 & 被移出遮罩 ── */
.observer-bar,
.ended-review-bar {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 16px;
  border-top: 1px solid color-mix(in srgb, var(--c-slate) 50%, transparent);
  background: var(--c-abyss);
}
.observer-bar-text,
.ended-review-text {
  color: var(--c-paper-300);
  font-size: 0.875rem;
}
.observer-exit-btn,
.ended-review-btn {
  margin: 0;
  padding: 6px 14px;
  border-radius: 6px;
  border: 1px solid color-mix(in srgb, var(--c-ash) 55%, transparent);
  background: rgba(0, 0, 0, 0.4);
  color: var(--c-paper-100);
  font-size: 0.8125rem;
  line-height: 1.4;
}
.removed-mask {
  position: fixed;
  inset: 0;
  z-index: 9500;
  display: flex;
  align-items: center;
  justify-content: center;
  background: color-mix(in srgb, var(--c-void) 86%, transparent);
  padding: 24px;
  box-sizing: border-box;
}
.removed-card {
  width: 340px;
  max-width: 100%;
  background: var(--c-abyss);
  border: 1px solid color-mix(in srgb, var(--c-slate-light) 80%, transparent);
  border-radius: 0.75rem;
  padding: 24px 20px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 14px;
  text-align: center;
}
.removed-title {
  font-family: $font-display;
  font-size: 1.125rem;
  color: var(--c-blood-100);
}
.removed-desc {
  font-size: 0.875rem;
  line-height: 1.6;
  color: var(--c-paper-500);
  font-family: $font-serif;
}

/* ── 输入区 ── */
.input-area {
  flex-shrink: 0;
  border-top: 1px solid color-mix(in srgb, var(--c-slate) 50%, transparent);
  background: var(--c-abyss);
  padding: 12px 16px;
}
.input-row {
  display: flex;
  align-items: flex-end;
  gap: 8px;
}
.chat-input {
  flex: 1;
  min-height: 40px;
  padding: 8px 12px;
  border-radius: 8px;
  font-size: 0.875rem;
  line-height: 1.6;
  font-family: $font-serif;
  background: color-mix(in srgb, var(--c-abyss) 85%, transparent);
  color: var(--c-paper-300);
  border: 1px solid var(--c-slate);
  box-sizing: border-box;
}
.send-btn {
  flex-shrink: 0;
  padding: 8px 20px;
  align-self: flex-end;
}
/* 发送主 CTA 按压态（Task 9 / Task 8 Minor ③：MP 端 :active 不生效 → hover-class） */
.send-btn-hover {
  background: color-mix(in srgb, var(--c-eld-600) 85%, transparent);
  border-color: var(--c-eld-500);
}
.small-spinner {
  width: 16px;
  height: 16px;
  border-width: 2px;
}

/* ═══════ 三栏布局（桌面 ≥1024px） ═══════ */

/* 桌面左栏：场景 + 线索（移动端隐藏——线索改 bottom sheet） */
.left-rail {
  display: none;
}
/* 桌面右栏：状态胶囊 + 档案（移动端隐藏——档案改 bottom sheet） */
.right-rail {
  display: none;
}
/* 桌面隐藏移动端状态胶囊与场景行内小字 */
.stats-mobile-wrap {
  flex-shrink: 0;
}
.header-scene-mobile {
  display: none;
}

@media (min-width: 768px) {
  .left-rail {
    display: flex;
    flex-direction: column;
    width: 200px;
    flex-shrink: 0;
    border-right: 1px solid var(--c-slate);
    background: color-mix(in srgb, var(--c-abyss) 98%, transparent);
    min-height: 0;
  }
  .right-rail {
    display: flex;
    flex-direction: column;
    width: 232px;
    flex-shrink: 0;
    border-left: 1px solid var(--c-slate);
    background: color-mix(in srgb, var(--c-abyss) 98%, transparent);
    min-height: 0;
    overflow-y: auto;
    gap: 16px;
    padding: 16px 12px;
    box-sizing: border-box;
  }
  .stats-mobile-wrap {
    display: none;
  }
  .mobile-actions {
    display: none;
  }
  .header-scene-mobile {
    display: flex;
  }
}
@media (min-width: 1024px) {
  .left-rail {
    width: 248px;
  }
  .right-rail {
    width: 280px;
  }
}

.rail-block {
  display: flex;
  flex-direction: column;
  padding: 14px 12px;
  box-sizing: border-box;
}
.scene-block {
  border-bottom: 1px solid var(--c-slate);
  gap: 8px;
}
.clues-rail {
  flex: 1;
  min-height: 0;
  gap: 8px;
}
.clues-rail-body {
  flex: 1;
  min-height: 0;
}
.rail-title-row {
  display: flex;
  align-items: center;
  gap: 6px;
}
.rail-title-icon {
  color: var(--c-eld-400);
}
.rail-title {
  font-family: $font-display;
  font-size: 0.8125rem;
  letter-spacing: 0.08em;
  color: var(--c-paper-300);
}
.scene-text {
  font-family: $font-serif;
  font-size: 13px;
  line-height: 1.6;
  color: var(--c-eld-200);
}
.clues-empty {
  padding: 16px 0;
  text-align: center;
}
.clues-empty-text {
  font-family: $font-serif;
  font-size: 12px;
  font-style: italic;
  color: var(--c-ash);
}
.clue-card {
  padding: 10px 12px;
  border-radius: 8px;
  font-size: 12px;
  line-height: 1.6;
  font-family: $font-serif;
  background: color-mix(in srgb, var(--c-paper-900) 25%, transparent);
  border: 1px solid color-mix(in srgb, var(--c-paper-800) 20%, transparent);
  color: var(--c-paper-400);
  margin-bottom: 8px;
}
.dossier-block {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 10px;
}
/* 切换器与档案卡同宽（两者都是块宽 100%） */
.dossier-block > .dossier-switcher {
  width: 100%;
}
/* 移动 sheet：切换器与卡之间的间距（sheet-body 已有 padding） */
.sheet-body > .dossier-switcher {
  width: 100%;
  margin-bottom: 12px;
}
.dossier-empty {
  font-family: $font-serif;
  font-style: italic;
  font-size: 12px;
  color: var(--c-ash);
  padding: 32px 0;
  text-align: center;
}

/* ═══════ 移动 bottom sheet ═══════ */
.sheet-mask {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 60;
  background: color-mix(in srgb, var(--c-void) 60%, transparent);
  display: flex;
  align-items: flex-end;
  justify-content: center;
}
.sheet-panel {
  width: 100%;
  max-width: 720px;
  max-height: 72vh;
  background: var(--c-abyss);
  border-radius: 16px 16px 0 0;
  border: 1px solid var(--c-slate);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.sheet-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 14px 18px;
  border-bottom: 1px solid var(--c-slate);
  flex-shrink: 0;
}
.sheet-title {
  font-family: $font-display;
  font-size: 0.9375rem;
  letter-spacing: 0.06em;
  color: var(--c-paper-100);
}
.sheet-close {
  font-size: 14px;
  color: var(--c-ash);
  padding: 0 6px;
}
.sheet-body {
  flex: 1;
  min-height: 0;
  padding: 16px;
  box-sizing: border-box;
}
@media (min-width: 768px) {
  .sheet-mask {
    display: none;
  }
}
</style>
