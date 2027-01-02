#!/usr/bin/env node
/**
 * Multi-client room E2E (Phase B7 双客户端; ADR-0005/T5 #32 同步) — `node e2e/multiroom.journey.mjs`
 *
 * 验证服务端房间多人链路（MOCK_AI 后端，两个 WS 客户端），覆盖 ADR-0005 开局门闩与 phase gate：
 *   1. 注册两个用户 A/B（REST）
 *   2. A 建房（REST）→ 拿邀请码
 *   3. B 用邀请码加入（REST）
 *   4. A/B 各自 WS room:join 订阅同一房间
 *   5. lobby phase gate：A 发 chat → B 收到 message_appended（全序 seq），
 *      但无 KP 回合（lobby 只广播，不开回合——ADR-0005 决策 2）
 *   6. 开局门闩：B 未绑卡时 A 发 start → 409（错误文案含「未绑定角色卡」）
 *   7. A/B 各建卡绑卡（REST）→ 房主开局成功 → room_meta phase=playing
 *   8. playing 后 A 发 chat → B 收到玩家消息 + KP 回合回复（mock 侦查 → skill_check → grant_clue）
 *   9. B room:sync 增量补齐（lastSeq 后的事件，非全量）
 *   10. A/B room:leave → 清理
 *
 * 用法（仓库根）：
 *   node e2e/multiroom.journey.mjs
 * 环境变量：
 *   E2E_API_BASE  后端地址（默认 http://localhost:3100；设置后不自启后端）
 */
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
// 逐字节相同的 harness 帮助函数收编共享单源（#64）；有行为差异的副本仍留本文件。
import { createApi, createStep } from './lib/harness.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
// Node 24 原生 WebSocket 在 Windows 上连 ws:// 有兼容问题（1006）→ 用 ws 库（server 依赖）。
const require = createRequire(import.meta.url)
const WsImpl = require('ws')
const API_BASE = (process.env.E2E_API_BASE || 'http://localhost:3100').replace(/\/+$/, '')
const SELF_START_API = !process.env.E2E_API_BASE
// vite 服务绑 127.0.0.1；localhost 可能解析到 ::1（IPv6）导致 WS 连不上 → 显式 IPv4。
const WS_URL = (API_BASE.replace(/^http/, 'ws')).replace('localhost', '127.0.0.1')
const KP_REPLY_TIMEOUT_MS = 60_000

const results = []
const step = createStep(results)

function assert(cond, msg) {
  if (!cond) throw new Error(msg || 'Assertion failed')
}

const api = createApi(API_BASE)

async function registerUser(tag) {
  const username = `mr_${tag}_${Date.now()}`
  const password = ['mr', 'pass', 'word'].join('-')
  const reg = await api('POST', '/api/auth/register', { username, password })
  assert(reg.status === 200, `register ${tag} failed: ${reg.status}`)
  const login = await api('POST', '/api/auth/login', { username, password })
  assert(login.status === 200, `login ${tag} failed: ${login.status}`)
  const me = await api('GET', '/api/auth/me', undefined, login.data.token)
  return { username, password, token: login.data.token, userId: me.data?.user?.id ?? 0 }
}

/** 最小合法 COCCharacterSheet（服务端只校验 derived 存在；mock KP 读取 playerName/skills/derived）。 */
function makeSheet(name) {
  const base = { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 }
  return {
    occupationId: 'judge',
    occupationName: '法官',
    playerName: name,
    attributes: base,
    skills: { 侦查: 65, 聆听: 60, 图书馆使用: 55, 格斗: 40, 信用评级: 40 },
    occupationSkillKeys: ['侦查', '聆听', '图书馆使用', '格斗', '信用评级', '心理学', '法律', '母语', '恐吓'],
    personalInterestKeys: ['侦查', '聆听', '图书馆使用', '潜行'],
    derived: {
      hp: Math.floor((base.con + base.siz) / 10),
      hpMax: Math.floor((base.con + base.siz) / 10),
      mp: Math.floor(base.pow / 5),
      mpMax: Math.floor(base.pow / 5),
      san: base.pow,
      sanMax: base.pow,
    },
    damageBonus: '0',
    build: 0,
    mov: 8,
    armor: 0,
  }
}

/** 上传 demo 剧本（stories 库 → scriptId 入库）。 */
async function uploadScript(token) {
  const fixture = path.join(ROOT, 'e2e', 'fixtures', 'demo-story.txt')
  const content = fs.readFileSync(fixture)
  const fd = new FormData()
  fd.append('file', new Blob([content], { type: 'text/plain' }), 'demo-story.txt')
  const res = await fetch(`${API_BASE}/api/stories/upload`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}` },
    body: fd,
  })
  const data = await res.json().catch(() => ({}))
  assert(res.status === 200, `script upload failed: ${res.status} ${JSON.stringify(data)}`)
  return (data.id ?? data.scriptId ?? 'demo-story.txt')
}

/** 索引剧本（A 房主 token + scriptId）→ 返回可给 /start 的 storyId。 */
async function indexStory(token, scriptId) {
  // M1-T3：切块在服务端——只报 scriptId（服务端自读原文、自切块、自嵌入）。
  const idx = await api('POST', '/api/rag/index', {
    scriptId,
    storyMeta: { name: 'demo-story' },
  }, token)
  assert(idx.status === 200 && idx.data.ok, `rag index failed: ${idx.status} ${JSON.stringify(idx.data)}`)
  // Plain RAG also requires a usable spoiler gate before the room may start.
  const dossier = await api('POST', `/api/dossier/${encodeURIComponent(scriptId)}/generate`, {}, token)
  assert(dossier.status === 200 && dossier.data.ok, `dossier generate failed: ${dossier.status} ${JSON.stringify(dossier.data)}`)
  assert(dossier.data.truths > 0, `dossier has no reveal truth: ${JSON.stringify(dossier.data)}`)
  return scriptId
}

/** 打开 WS（JWT query），返回 { socket, frames, waitFor }。 */
function openWs(token) {
  const socket = new WsImpl(`${WS_URL}/ws?token=${encodeURIComponent(token)}`)
  const frames = []
  const waiters = []
  socket.on('open', () => console.log(`[E2E][ws] open (${token.slice(0, 6)}…)`))
  socket.on('error', (e) => console.error(`[E2E][ws] error: ${e.message || e.type}`))
  socket.on('close', (code, reason) => console.log(`[E2E][ws] close ${code} ${reason?.toString() ?? ''}`))
  socket.on('message', (data) => {
    const frame = JSON.parse(data.toString())
    frames.push(frame)
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (waiters[i].pred(frame)) {
        waiters[i].resolve(frame)
        waiters.splice(i, 1)
      }
    }
  })
  const waitFor = (pred, timeoutMs = 15_000, label = 'frame') =>
    new Promise((resolve, reject) => {
      const hit = frames.find(pred)
      if (hit) return resolve(hit)
      const timer = setTimeout(() => {
        const idx = waiters.indexOf(entry)
        if (idx >= 0) waiters.splice(idx, 1)
        reject(new Error(`timeout waiting for ${label}; frames: ${frames.map((f) => f.type).join(',')}`))
      }, timeoutMs)
      const entry = { pred, resolve: (f) => { clearTimeout(timer); resolve(f) } }
      waiters.push(entry)
    })
  const opened = new Promise((resolve, reject) => {
    socket.once('open', resolve)
    socket.once('error', () => reject(new Error('ws open failed')))
  })
  return { socket, frames, waitFor, opened }
}

async function main() {
  const children = []
  let tmpDir = ''
  if (SELF_START_API) {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mr-e2e-'))
    const server = spawn(process.execPath, ['--import', 'tsx', 'server/src/app.ts'], {
      cwd: ROOT,
      env: {
        ...process.env,
        MOCK_AI: '1',
        PORT: '3100',
        DATA_DIR: path.join(tmpDir, 'data'),
        RAG_DATA_DIR: path.join(tmpDir, 'rag'),
        MODELS_DIR: path.join(tmpDir, 'models'),
        UPLOADS_DIR: path.join(tmpDir, 'uploads'),
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    children.push(server)
    server.stdout.on('data', (d) => fs.appendFileSync(path.join(tmpDir, 'server.log'), d))
    server.stderr.on('data', (d) => fs.appendFileSync(path.join(tmpDir, 'server.log'), d))
    // 等后端就绪
    const deadline = Date.now() + 30_000
    for (;;) {
      try {
        const res = await fetch(`${API_BASE}/api/auth/me`)
        if (res.status < 500) break
      } catch { /* retry */ }
      if (Date.now() > deadline) throw new Error('backend did not start')
      await new Promise((r) => setTimeout(r, 500))
    }
    console.log('[E2E] backend started (MOCK_AI=1)')
  } else {
    console.log(`[E2E] using external backend at ${API_BASE}`)
  }

  try {
    let userA, userB, roomId, inviteCode

    await step('注册 A/B 两个用户', async () => {
      userA = await registerUser('a')
      userB = await registerUser('b')
      assert(userA.token && userB.token, 'tokens missing')
    })

    await step('A 建房 → 邀请码', async () => {
      const res = await api('POST', '/api/rooms', {}, userA.token)
      assert(res.status === 200 && res.data.ok, `create room failed: ${JSON.stringify(res.data)}`)
      roomId = res.data.roomId
      inviteCode = res.data.inviteCode
      assert(/^[A-Z0-9]{6}$/.test(inviteCode), `bad invite code: ${inviteCode}`)
    })

    await step('B 邀请码加入', async () => {
      const res = await api('POST', '/api/rooms/join', { inviteCode }, userB.token)
      assert(res.status === 200 && res.data.roomId === roomId, `join failed: ${JSON.stringify(res.data)}`)
      const detail = await api('GET', `/api/rooms/${roomId}`, undefined, userA.token)
      assert(detail.data.members.length === 2, `expected 2 members, got ${detail.data.members.length}`)
    })

    let wsA, wsB
    await step('A/B WS room:join 订阅同一房间', async () => {
      wsA = openWs(userA.token)
      wsB = openWs(userB.token)
      await Promise.all([wsA.opened, wsB.opened])
      wsA.socket.send(JSON.stringify({ type: 'room:join', roomId }))
      wsB.socket.send(JSON.stringify({ type: 'room:join', roomId }))
      await Promise.all([
        wsA.waitFor((f) => f.type === 'room:state' && f.roomId === roomId, 10_000, 'A room:state'),
        wsB.waitFor((f) => f.type === 'room:state' && f.roomId === roomId, 10_000, 'B room:state'),
      ])
    })

    await step('C2：同账号双连接（A 设备2）订阅同房间 → 收到同一广播', async () => {
      // A 用同一 token 开第二个 WS（模拟同账号另一设备）
      const wsA2 = openWs(userA.token)
      await wsA2.opened
      wsA2.socket.send(JSON.stringify({ type: 'room:join', roomId }))
      await wsA2.waitFor((f) => f.type === 'room:state' && f.roomId === roomId, 10_000, 'A2 room:state')
      // A2 发消息 → A1 与 B 都收到同一 seq
      wsA2.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content: '设备2 发来的消息。' } } }))
      const evA1 = await wsA.waitFor((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '设备2 发来的消息。', 15_000, 'A1 sees A2 msg')
      const evB2 = await wsB.waitFor((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '设备2 发来的消息。', 15_000, 'B sees A2 msg')
      assert(evA1.seq === evB2.seq, `seq mismatch across devices: A1=${evA1.seq} B=${evB2.seq}`)
      wsA2.socket.send(JSON.stringify({ type: 'room:leave', roomId }))
      wsA2.socket.close()
    })

    await step('lobby 禁 KP：A 发 chat → 只广播不开回合（ADR-0005 决策 2）', async () => {
      wsA.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content: '我调查一下书架。' } } }))
      const evB = await wsB.waitFor((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '我调查一下书架。', 15_000, 'B message event')
      assert(evB.payload.message.content === '我调查一下书架。', `content mismatch: ${evB.payload.message.content}`)
      assert(evB.payload.author.userId === userA.userId, `author mismatch: ${evB.payload.author.userId} != ${userA.userId}`)
      assert(typeof evB.payload.message.id === 'string' && typeof evB.payload.message.timestamp === 'number', '完整 Message（id/timestamp）缺失')
      assert(typeof evB.seq === 'number' && evB.seq > 0, 'seq missing')
      // A 自己也应收到（全序广播）
      const evA = await wsA.waitFor((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '我调查一下书架。', 15_000, 'A message event')
      assert(evA.seq === evB.seq, `seq mismatch: A=${evA.seq} B=${evB.seq}`)
      // lobby phase gate：等超过回合窗口（默认 5s）断言没有 kp 回合出现
      const kpWatermark = wsB.frames.filter((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp').length
      await new Promise((r) => setTimeout(r, 6_000))
      const kpAfterWait = wsB.frames.filter((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp').length
      assert(kpAfterWait === kpWatermark, `lobby chat must not trigger KP (kp count ${kpWatermark} → ${kpAfterWait})`)
    })

    await step('B room:sync lastSeq=0 → 全量快照兜底', async () => {
      // lastSeq=0（缺口超过事件日志窗口）→ 全量快照兜底
      wsB.socket.send(JSON.stringify({ type: 'room:sync', roomId, lastSeq: 0 }))
      const state = await wsB.waitFor((f) => f.type === 'room:state' && f.roomId === roomId && (f.seq ?? 0) > 0, 10_000, 'B sync full state')
      const msgs = state.snapshot?.messages ?? []
      assert(msgs.some((m) => m.content === '我调查一下书架。'), `snapshot missing chat message; msgs=${JSON.stringify(msgs).slice(0, 120)}`)
    })

    let storyId
    await step('开局门闩：B 未绑卡 → A start 409（缺项文案）', async () => {
      // 房主先索引剧本并生成 truth/gaps 揭晓锚点（rag 开局门闩要求两类材料都可用）
      const scriptId = await uploadScript(userA.token)
      storyId = await indexStory(userA.token, scriptId)
      const res = await api('POST', `/api/rooms/${roomId}/start`, { storyId }, userA.token)
      assert(res.status === 409, `start should 409 while unbound, got ${res.status}: ${JSON.stringify(res.data)}`)
      assert(
        (res.data.error ?? '').includes('未绑定角色卡'),
        `409 copy should mention unbound members: ${res.data.error}`,
      )
    })

    await step('开局门闩：非房主 start → 409 only owner', async () => {
      const res = await api('POST', `/api/rooms/${roomId}/start`, { storyId }, userB.token)
      assert(res.status === 409, `non-owner start should 409, got ${res.status}`)
      assert((res.data.error ?? '').includes('only the owner'), `409 copy mismatch: ${res.data.error}`)
    })

    await step('A/B 各建卡绑卡 → A start 成功（room_meta playing）', async () => {
      const charA = await api('POST', '/api/characters', { name: '房主调查员A', sheet: makeSheet('房主调查员A') }, userA.token)
      assert(charA.status === 200, `create char A failed: ${charA.status}`)
      const bindA = await api('POST', `/api/rooms/${roomId}/character`, { characterId: charA.data.id }, userA.token)
      assert(bindA.status === 200, `bind char A failed: ${bindA.status}`)
      const charB = await api('POST', '/api/characters', { name: '成员调查员B', sheet: makeSheet('成员调查员B') }, userB.token)
      assert(charB.status === 200, `create char B failed: ${charB.status}`)
      const bindB = await api('POST', `/api/rooms/${roomId}/character`, { characterId: charB.data.id }, userB.token)
      assert(bindB.status === 200, `bind char B failed: ${bindB.status}`)
      // 全员已绑 → start 成功 → 双端 room_meta phase=playing
      const start = await api('POST', `/api/rooms/${roomId}/start`, { storyId }, userA.token)
      assert(start.status === 200, `start failed: ${start.status} ${JSON.stringify(start.data)}`)
      const metaA = await wsA.waitFor(
        (f) => f.type === 'room:event' && f.eventType === 'room_meta' && f.payload?.phase === 'playing',
        15_000,
        'A room_meta playing',
      )
      const metaB = await wsB.waitFor(
        (f) => f.type === 'room:event' && f.eventType === 'room_meta' && f.payload?.phase === 'playing',
        15_000,
        'B room_meta playing',
      )
      assert(metaA.payload.members.length === 2, `members missing in room_meta: ${JSON.stringify(metaA.payload.members)}`)
      assert(metaA.payload.members.every((m) => m.characterId), `playing room_meta should carry bound characters`)
      assert(metaB.seq === metaA.seq, `playing room_meta seq mismatch: A=${metaA.seq} B=${metaB.seq}`)
      // 注：lobby 已聊过天（messages 非空）→ 服务端不触发 opening 开场白（ADR-0002 语义）；
      // playing 后的 KP 回合由下一步「侦查消息」验证。
    })

    await step('playing 后 A 发侦查 → B 收到 KP 回合回复（message_appended kp）', async () => {
      // 水位：只认本次回合（seq > 已见最大 kp seq，避开 opening 回合）
      const kpWatermark = wsB.frames
        .filter((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp')
        .reduce((m, f) => Math.max(m, f.seq ?? 0), 0)
      wsA.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content: '我侦查一下书架。' } } }))
      // B 应收到：玩家消息 + KP 回复（mock 侦查 → skill_check → grant_clue → 收尾）
      const kpMsg = await wsB.waitFor(
        (f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp' && (f.seq ?? 0) > kpWatermark,
        KP_REPLY_TIMEOUT_MS,
        'B kp reply',
      )
      assert(kpMsg.payload.message.content.length > 0, 'kp reply empty')
      // A 也应收到同一 KP 回复（全序广播）
      const kpMsgA = await wsA.waitFor(
        (f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp' && (f.seq ?? 0) > kpWatermark,
        KP_REPLY_TIMEOUT_MS,
        'A kp reply',
      )
      assert(kpMsgA.seq === kpMsg.seq, `kp seq mismatch: A=${kpMsgA.seq} B=${kpMsg.seq}`)
      // 骰子展示消息（skill_check 的 displayMessage）也应广播
      const dice = await wsB.waitFor(
        (f) => f.type === 'room:event' && f.eventType === 'message_appended' && typeof f.payload?.message?.content === 'string' && f.payload.message.content.includes('侦查检定'),
        KP_REPLY_TIMEOUT_MS,
        'B dice display',
      )
      assert(dice.payload.message.content.includes('侦查'), `dice content mismatch: ${dice.payload.message.content}`)
    })

    await step('B room:sync 增量补齐（lastSeq 后的事件，非全量）', async () => {
      // B 记当前最新 seq（KP 回合后），A 再发一条消息
      const beforeSeq = wsB.frames.filter((f) => f.type === 'room:event').reduce((m, f) => Math.max(m, f.seq ?? 0), 0)
      wsA.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content: '我检查一下门。' } } }))
      // 等 B 实时收到这条消息（确认 seq 已前进）
      await wsB.waitFor((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '我检查一下门。', 15_000, 'B live msg')
      // B 用「错过」的 lastSeq sync → 服务端增量补发（room:event，非全量 state）
      wsB.socket.send(JSON.stringify({ type: 'room:sync', roomId, lastSeq: beforeSeq }))
      await wsB.waitFor((f) => f.type === 'room:sync:done' && f.roomId === roomId, 10_000, 'B sync done')
      // 增量路径验证：sync 后 B 又收到一条「我检查一下门。」（增量补发，与实时那条重复）
      const msgCount = wsB.frames.filter((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '我检查一下门。').length
      assert(msgCount >= 2, `expected >=2 copies (live + incremental), got ${msgCount}`)
      // 且增量 sync 未触发全量 state（增量窗口内）
      const statesAtSyncStart = wsB.frames.filter((f) => f.type === 'room:state').length
      await new Promise((r) => setTimeout(r, 300))
      const statesAtSyncEnd = wsB.frames.filter((f) => f.type === 'room:state').length
      assert(statesAtSyncEnd === statesAtSyncStart, `unexpected full snapshot on incremental sync: ${statesAtSyncEnd} != ${statesAtSyncStart}`)
    })

    await step('A/B 窗口内各发一条 → 合并为一次 KP 回合（D4）', async () => {
      // 记录当前最大 kp 回复 seq（避免与上一回合的回复混淆）
      const kpMaxSeq = wsB.frames
        .filter((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp')
        .reduce((m, f) => Math.max(m, f.seq ?? 0), 0)
      // A、B 在默认 5s 窗口内先后发消息
      wsA.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content: '我搜索书架。' } } }))
      await new Promise((r) => setTimeout(r, 300))
      wsB.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content: '我查看窗户。' } } }))
      // 等窗口 flush 后的 KP 回合回复（seq 必须大于步骤开始时的水位）
      const kpReply = await wsB.waitFor(
        (f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp' && (f.seq ?? 0) > kpMaxSeq,
        KP_REPLY_TIMEOUT_MS,
        'merged kp reply',
      )
      assert(kpReply.payload.message.content.length > 0, 'merged kp reply empty')
      // 合并窗口只触发一次 KP 回合（窗口内两条 → 1 次推理）；等窗口稳定后再断言
      await new Promise((r) => setTimeout(r, 6_000))
      const kpAfter = wsB.frames
        .filter((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp' && (f.seq ?? 0) > kpMaxSeq)
        .length
      assert(kpAfter === 1, `expected exactly 1 merged kp reply, got ${kpAfter}`)
      // 两条玩家消息都实时广播了（聊天即时可见）
      const aSeen = wsB.frames.some((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '我搜索书架。')
      const bSeen = wsB.frames.some((f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '我查看窗户。')
      assert(aSeen && bSeen, `both player msgs should be broadcast (A=${aSeen} B=${bSeen})`)
    })

    let userC
    await step('观战者加入 playing 房间：收到实时事件且发言被 observer_read_only 拒绝', async () => {
      userC = await registerUser('obs')
      const obsJoin = await api('POST', '/api/rooms/join', { inviteCode, role: 'observer' }, userC.token)
      assert(obsJoin.status === 200 && obsJoin.data.roomId === roomId, `observer join failed: ${obsJoin.status} ${JSON.stringify(obsJoin.data)}`)
      assert(obsJoin.data.role === 'observer' && obsJoin.data.phase === 'playing', `unexpected observer join payload: ${JSON.stringify(obsJoin.data)}`)

      const wsC = openWs(userC.token)
      try {
        await wsC.opened
        wsC.socket.send(JSON.stringify({ type: 'room:join', roomId }))
        await wsC.waitFor((f) => f.type === 'room:state' && f.roomId === roomId, 10_000, 'C room:state')

        wsC.socket.send(JSON.stringify({
          type: 'room:action',
          roomId,
          actionId: 'obs_chat_blocked_1',
          action: { type: 'chat', payload: { content: '观战者尝试插嘴。' } },
        }))
        const rejected = await wsC.waitFor(
          (f) => f.type === 'room:action:result' && f.roomId === roomId && f.actionId === 'obs_chat_blocked_1',
          10_000,
          'C observer chat rejected',
        )
        assert(rejected.status === 'rejected' && rejected.code === 'observer_read_only', `expected observer_read_only rejection, got ${JSON.stringify(rejected)}`)

        wsA.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content: '我翻开桌上的日志。' } } }))
        const evA = await wsA.waitFor(
          (f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '我翻开桌上的日志。',
          15_000,
          'A journal msg',
        )
        const evC = await wsC.waitFor(
          (f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.content === '我翻开桌上的日志。',
          15_000,
          'C sees journal msg',
        )
        const kpA = await wsA.waitFor(
          (f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp' && (f.seq ?? 0) > evA.seq,
          KP_REPLY_TIMEOUT_MS,
          'A observer-step kp reply',
        )
        const kpC = await wsC.waitFor(
          (f) => f.type === 'room:event' && f.eventType === 'message_appended' && f.payload?.message?.role === 'kp' && (f.seq ?? 0) > evC.seq,
          KP_REPLY_TIMEOUT_MS,
          'C sees kp reply',
        )
        assert(evC.seq === evA.seq && kpC.seq === kpA.seq && kpC.seq > evC.seq, `observer seq mismatch: evA=${evA.seq} evC=${evC.seq} kpA=${kpA.seq} kpC=${kpC.seq}`)
      } finally {
        wsC.socket.send(JSON.stringify({ type: 'room:leave', roomId }))
        wsC.socket.close()
      }
    })

    await step('已完结存档生命周期：ending 摘要、分页历史导出、成员/观战 leave 与房主 delete', async () => {
      const endRes = await api('POST', `/api/rooms/${roomId}/end`, {}, userA.token)
      assert(endRes.status === 200 && endRes.data.ok, `end room failed: ${endRes.status} ${JSON.stringify(endRes.data)}`)

      await Promise.all([
        wsA.waitFor((f) => f.type === 'room:event' && f.eventType === 'room_meta' && f.payload?.phase === 'ended', 10_000, 'A room_meta ended'),
        wsB.waitFor((f) => f.type === 'room:event' && f.eventType === 'room_meta' && f.payload?.phase === 'ended', 10_000, 'B room_meta ended'),
      ])

      for (const [label, user, role] of [['owner', userA, 'owner'], ['member', userB, 'member'], ['observer', userC, 'observer']]) {
        const list = await api('GET', '/api/rooms', undefined, user.token)
        assert(list.status === 200 && Array.isArray(list.data), `${label} room list failed: ${list.status}`)
        const entry = list.data.find((r) => r.roomId === roomId)
        assert(entry && entry.phase === 'ended' && entry.role === role, `${label} missing ended room entry: ${JSON.stringify(entry)}`)
        assert(
          entry.ending && entry.ending.outcome === 'closed' && typeof entry.ending.title === 'string' && entry.ending.title.length > 0 && Number.isFinite(entry.ending.endedAt) && entry.ending.endedAt > 0,
          `${label} missing ending summary: ${JSON.stringify(entry?.ending)}`,
        )
      }

      const fetchAllHistory = async (token, label) => {
        const pages = []
        const seen = new Set()
        let before = null
        for (let i = 0; i < 50; i++) {
          const query = before === null ? '?limit=2' : `?before=${encodeURIComponent(before)}&limit=2`
          const res = await api('GET', `/api/rooms/${roomId}/history${query}`, undefined, token)
          assert(res.status === 200 && Array.isArray(res.data?.messages), `${label} history page ${i} failed: ${res.status}`)
          pages.push(res.data.messages)
          if (!res.data.nextBefore) break
          assert(!seen.has(res.data.nextBefore), `${label} history cursor cycle: ${res.data.nextBefore}`)
          seen.add(res.data.nextBefore)
          before = res.data.nextBefore
        }
        assert(pages.length >= 2, `${label} expected >=2 history pages, got ${pages.length}`)
        return pages.reverse().flat()
      }

      const ownerHistory = await fetchAllHistory(userA.token, 'owner')
      const observerHistory = await fetchAllHistory(userC.token, 'observer')
      assert(
        JSON.stringify(ownerHistory.map((m) => m.id)) === JSON.stringify(observerHistory.map((m) => m.id)),
        'owner and observer paginated history mismatch',
      )
      const playerIdx = ownerHistory.findIndex((m) => m.role === 'player' && m.content === '我侦查一下书架。')
      const diceIdx = ownerHistory.findIndex((m) => m.role === 'system' && typeof m.content === 'string' && m.content.includes('侦查检定'))
      const kpIdx = ownerHistory.findIndex((m, idx) => idx > diceIdx && m.role === 'kp')
      assert(playerIdx >= 0 && diceIdx > playerIdx && kpIdx > diceIdx, `unexpected chronological transcript order: player=${playerIdx} dice=${diceIdx} kp=${kpIdx}`)

      const obsDel = await api('DELETE', `/api/rooms/${roomId}`, undefined, userC.token)
      assert(obsDel.status === 409, `observer delete should 409, got ${obsDel.status}`)
      const obsLeave = await api('POST', `/api/rooms/${roomId}/leave`, {}, userC.token)
      assert(obsLeave.status === 200, `observer leave failed: ${obsLeave.status}`)
      const obsListAfter = await api('GET', '/api/rooms', undefined, userC.token)
      assert(!obsListAfter.data.some((r) => r.roomId === roomId), 'observer still sees room after leave')
      assert((await api('GET', `/api/rooms/${roomId}/history`, undefined, userC.token)).status === 404, 'observer still reads history after leave')
      assert((await api('GET', `/api/rooms/${roomId}`, undefined, userA.token)).status === 200, 'owner lost room after observer leave')
      assert((await api('GET', `/api/rooms/${roomId}`, undefined, userB.token)).status === 200, 'member lost room after observer leave')

      const memberDel = await api('DELETE', `/api/rooms/${roomId}`, undefined, userB.token)
      assert(memberDel.status === 409, `member delete should 409, got ${memberDel.status}`)
      const memberLeave = await api('POST', `/api/rooms/${roomId}/leave`, {}, userB.token)
      assert(memberLeave.status === 200, `member leave failed: ${memberLeave.status}`)
      const memberListAfter = await api('GET', '/api/rooms', undefined, userB.token)
      assert(!memberListAfter.data.some((r) => r.roomId === roomId), 'member still sees room after leave')
      assert((await api('GET', `/api/rooms/${roomId}`, undefined, userA.token)).status === 200, 'owner lost room after member leave')

      const ownerDel = await api('DELETE', `/api/rooms/${roomId}`, undefined, userA.token)
      assert(ownerDel.status === 200, `owner delete failed: ${ownerDel.status}`)
      const ownerListAfter = await api('GET', '/api/rooms', undefined, userA.token)
      assert(!ownerListAfter.data.some((r) => r.roomId === roomId), 'owner still sees room after delete')
      assert((await api('GET', `/api/rooms/${roomId}`, undefined, userA.token)).status === 404, 'deleted room detail should 404')
      assert((await api('GET', `/api/rooms/${roomId}/history`, undefined, userA.token)).status === 404, 'deleted room history should 404')
    })

    await step('A/B room:leave 清理', async () => {
      wsA.socket.send(JSON.stringify({ type: 'room:leave', roomId }))
      wsB.socket.send(JSON.stringify({ type: 'room:leave', roomId }))
      wsA.socket.close()
      wsB.socket.close()
    })

    console.log('[E2E] RESULTS')
    for (const r of results) {
      console.log(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? `  → ${r.error}` : ''}`)
    }
    const failed = results.filter((r) => !r.pass)
    if (failed.length > 0) {
      console.error(`[E2E] ${results.length - failed.length} passed, ${failed.length} failed`)
      process.exitCode = 1
    } else {
      console.log(`[E2E] ${results.length} passed, 0 failed`)
    }
  } finally {
    // 等子进程退出（process.exit 会跳过此处导致残留占用端口）
    const exits = []
    for (const c of children) {
      try {
        if (process.platform === 'win32') {
          spawn('taskkill', ['/pid', String(c.pid), '/T', '/F'], { stdio: 'ignore' })
        } else {
          // 递归杀子进程树 + 等退出
          try { spawn('pkill', ['-TERM', '-P', String(c.pid)], { stdio: 'ignore' }) } catch { /* ignore */ }
          c.kill()
        }
        exits.push(new Promise((resolve) => {
          const t = setTimeout(resolve, 3000)
          c.once('exit', () => { clearTimeout(t); resolve() })
        }))
      } catch { /* ignore */ }
    }
    await Promise.all(exits)
    // Let main().catch handle failures after child cleanup has completed.
  }
}

main().catch((err) => {
  console.error('[E2E] JOURNEY FAILED:', err.message)
  console.error('[E2E] RESULTS')
  for (const r of results) {
    console.error(`  ${r.pass ? 'PASS' : 'FAIL'}  ${r.name}${r.error ? `  → ${r.error}` : ''}`)
  }
  process.exit(1)
})
