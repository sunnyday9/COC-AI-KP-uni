#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { api, cleanup, generateDossier, getLlmConfig, printSummary, registerUser, saveAiSettings, startServices, step, uploadAndIndex } from '../../../../test-agent/lib/common.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const artifacts = path.resolve(scriptDir, '..')
const storyPath = path.resolve(scriptDir, '../../../../test-agent/fixtures/black-campus.txt')
const modelName = 'deepseek/deepseek-v4.1-flash'
const report = { startedAt: new Date().toISOString(), provider: 'Command Code', model: modelName, realStory: 'test-agent/fixtures/black-campus.txt', mockAi: false, journeys: {} }
let tempRoot
let soloWs, ownerWs, memberWs

function assert(ok, message) { if (!ok) throw new Error(message) }
function sheet(name) {
  const attributes = { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 50, edu: 50, luck: 50 }
  return {
    occupationId: 'judge', occupationName: '法官', playerName: name, attributes,
    skills: { 侦查: 65, 聆听: 60, 图书馆使用: 55, 格斗: 40, 信用评级: 40 },
    occupationSkillKeys: ['侦查', '聆听', '图书馆使用', '格斗', '信用评级', '心理学', '法律', '母语', '恐吓'],
    personalInterestKeys: ['侦查', '聆听', '图书馆使用', '潜行'],
    derived: { hp: 10, hpMax: 10, mp: 10, mpMax: 10, san: 50, sanMax: 50 },
    damageBonus: '0', build: 0, mov: 8, armor: 0,
  }
}
function wsClient(apiBase, token) {
  const url = apiBase.replace(/^http/, 'ws').replace('localhost', '127.0.0.1') + '/ws?token=' + encodeURIComponent(token)
  const socket = new WebSocket(url)
  const frames = []
  const waiters = []
  const opened = new Promise((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject) })
  socket.on('message', raw => {
    let frame
    try { frame = JSON.parse(String(raw)) } catch { return }
    frames.push(frame)
    for (let i = waiters.length - 1; i >= 0; i--) {
      if (!waiters[i].test(frame)) continue
      const w = waiters.splice(i, 1)[0]
      clearTimeout(w.timer)
      w.resolve(frame)
    }
  })
  return {
    socket, frames, opened,
    waitFor(test, ms, label) {
      const found = frames.find(test)
      if (found) return Promise.resolve(found)
      return new Promise((resolve, reject) => {
        const w = { test, resolve, reject }
        w.timer = setTimeout(() => {
          const i = waiters.indexOf(w)
          if (i >= 0) waiters.splice(i, 1)
          reject(new Error('Timeout waiting for ' + label))
        }, ms)
        waiters.push(w)
      })
    },
    close() { try { socket.close() } catch { /* closed */ } },
  }
}
function maxSeq(client, roomId) {
  return client.frames.reduce((n, f) => f.roomId === roomId ? Math.max(n, Number(f.seq) || 0) : n, 0)
}
async function joinPlaying(client, roomId, storyId, label) {
  await client.opened
  client.socket.send(JSON.stringify({ type: 'room:join', roomId }))
  const state = await client.waitFor(f => f.type === 'room:state' && f.roomId === roomId, 15000, label + ' state')
  assert(state.snapshot?.phase === 'playing' && state.snapshot?.storyId === storyId, label + ' joined wrong room/story')
  return state
}
function kpPredicate(roomId, afterSeq) {
  return f => f.type === 'room:event' && f.roomId === roomId && f.eventType === 'message_appended' &&
    f.payload?.message?.role === 'kp' && Number(f.seq) > afterSeq
}
async function kpTurn(client, roomId, afterSeq, label) {
  const f = await client.waitFor(kpPredicate(roomId, afterSeq), 300000, label + ' live KP reply')
  assert(typeof f.payload.message.content === 'string' && f.payload.message.content.trim().length > 0, label + ' KP reply empty')
  return f
}
async function sendAction(client, roomId, content, baseline, label) {
  client.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content } } }))
  const player = await client.waitFor(f => f.type === 'room:event' && f.roomId === roomId &&
    f.eventType === 'message_appended' && f.payload?.message?.role === 'player' &&
    f.payload.message.content === content && Number(f.seq) > baseline, 30000, label + ' player echo')
  const kp = await kpTurn(client, roomId, player.seq, label)
  return { player, kp }
}
async function main() {
  process.env.MOCK_AI = '0'
  const llm = getLlmConfig()
  assert(new URL(llm.baseUrl).hostname === 'api.commandcode.ai', 'Unexpected provider host')
  assert(llm.model === modelName, 'Unexpected model: ' + llm.model)
  report.providerHost = new URL(llm.baseUrl).hostname
  const started = await startServices(3111, 5186, { web: false })
  const apiBase = started.apiBase
  tempRoot = started.tmpRoot
  const suffix = Date.now()
  const password = 'temporary-live-test-' + suffix
  let ownerToken, memberToken, storyId, soloRoomId, multiRoomId

  try {
    await step('Real Command Code provider selected; MOCK_AI disabled', async () => { assert(process.env.MOCK_AI === '0', 'MOCK_AI must be disabled'); report.realProvider = true })
    await step('Register owner/member and save live BYOK settings', async () => {
      ownerToken = await registerUser(apiBase, 'live_owner_' + suffix, password)
      memberToken = await registerUser(apiBase, 'live_member_' + suffix, password)
      await saveAiSettings(apiBase, llm, ownerToken)
      await saveAiSettings(apiBase, llm, memberToken)
    })
    await step('Upload and index Black Campus story', async () => {
      assert(fs.existsSync(storyPath), 'Real story fixture missing')
      const uploaded = await uploadAndIndex(apiBase, storyPath, ownerToken)
      storyId = uploaded.upload?.scriptId ?? uploaded.upload?.id
      assert(typeof storyId === 'string' && storyId.length > 0, 'Story upload returned no script id')
      report.storyId = storyId
      report.storyBytes = fs.statSync(storyPath).size
    })
    await step('Generate dossier until the real-story spoiler gate accepts solo start', async () => {
      const rejectedStarts = []
      const providerErrors = []
      for (let attempt = 1; attempt <= 4; attempt += 1) {
        try { await generateDossier(apiBase, storyId, ownerToken) } catch (error) {
          const message = String(error?.message ?? error)
          if (!/Connection error|ECONNRESET|UND_ERR_SOCKET|fetch failed|ETIMEDOUT/i.test(message) || attempt === 4) throw error
          providerErrors.push({ attempt, message: message.slice(0, 200) })
          await new Promise(resolve => setTimeout(resolve, 1500))
          continue
        }
        const created = await api(apiBase, 'POST', '/api/rooms/solo', {
          storyId, name: '实时模型单人调查员', sheet: sheet('实时模型单人调查员'),
        }, ownerToken)
        if (created.status === 200) {
          soloRoomId = created.json?.roomId
          const detail = await api(apiBase, 'GET', '/api/rooms/' + encodeURIComponent(soloRoomId), undefined, ownerToken)
          assert(detail.status === 200 && detail.json?.phase === 'playing', 'Solo did not enter playing')
          report.journeys.solo = { roomId: soloRoomId, startGateHttp: created.status, phase: detail.json.phase }
          report.dossierAttempts = attempt
          report.dossierProviderRetries = providerErrors
          report.dossierGate409Retries = rejectedStarts
          return
        }
        if (created.status !== 409) throw new Error('Solo start failed unexpectedly: HTTP ' + created.status + ' ' + created.text)
        rejectedStarts.push({ attempt, status: created.status })
      }
      report.dossierAttempts = 4
      report.dossierProviderRetries = providerErrors
      report.dossierGate409Retries = rejectedStarts
      throw new Error('Four live dossier attempts did not produce a startable story')
    }, 360000)
    await step('Solo: real KP opening and investigation response are persisted', async () => {
      soloWs = wsClient(apiBase, ownerToken)
      await joinPlaying(soloWs, soloRoomId, storyId, 'solo')
      const opening = await kpTurn(soloWs, soloRoomId, 0, 'solo opening')
      const action = '我根据开场调查旧档案与西翼线索，使用侦查寻找与剧本有关的人物或地点。'
      const turn = await sendAction(soloWs, soloRoomId, action, maxSeq(soloWs, soloRoomId), 'solo investigation')
      const detail = await api(apiBase, 'GET', '/api/rooms/' + encodeURIComponent(soloRoomId), undefined, ownerToken)
      const messages = detail.json?.state?.messages ?? []
      assert(detail.status === 200 && messages.some(m => m.role === 'kp' && m.content === turn.kp.payload.message.content), 'Solo KP reply was not persisted')
      report.journeys.solo.openingSeq = opening.seq
      report.journeys.solo.playerSeq = turn.player.seq
      report.journeys.solo.kpSeq = turn.kp.seq
      report.journeys.solo.kpReplyChars = turn.kp.payload.message.content.length
      report.journeys.solo.persisted = true
      report.journeys.solo.systemEvents = soloWs.frames
        .filter(f => f.type === 'room:event' && f.roomId === soloRoomId && f.eventType === 'message_appended' && f.payload?.message?.role === 'system')
        .map(f => f.payload.message.content.slice(0, 220))
    }, 300000)
    soloWs.close()
    soloWs = null

    await step('Multiplayer: invite second user and bind both characters', async () => {
      const created = await api(apiBase, 'POST', '/api/rooms', {}, ownerToken)
      assert(created.status === 200 && created.json?.roomId, 'Multiplayer create failed: HTTP ' + created.status)
      multiRoomId = created.json.roomId
      const joined = await api(apiBase, 'POST', '/api/rooms/join', { inviteCode: created.json.inviteCode }, memberToken)
      assert(joined.status === 200 && joined.json?.roomId === multiRoomId, 'Second user could not join')
      const charA = await api(apiBase, 'POST', '/api/characters', { name: '实时模型多人调查员A', sheet: sheet('实时模型多人调查员A') }, ownerToken)
      const charB = await api(apiBase, 'POST', '/api/characters', { name: '实时模型多人调查员B', sheet: sheet('实时模型多人调查员B') }, memberToken)
      assert(charA.status === 200 && charB.status === 200 && charA.json?.id && charB.json?.id, 'Character creation failed')
      const bindA = await api(apiBase, 'POST', '/api/rooms/' + multiRoomId + '/character', { characterId: charA.json.id }, ownerToken)
      const bindB = await api(apiBase, 'POST', '/api/rooms/' + multiRoomId + '/character', { characterId: charB.json.id }, memberToken)
      assert(bindA.status === 200 && bindB.status === 200, 'Could not bind both characters')
      const detail = await api(apiBase, 'GET', '/api/rooms/' + multiRoomId, undefined, ownerToken)
      assert(detail.status === 200 && detail.json?.members?.length === 2, 'Multiplayer room does not have two members')
      report.journeys.multiplayer = { roomId: multiRoomId, memberCount: detail.json.members.length }
    })
    await step('Multiplayer: start on same real story and connect both clients', async () => {
      const startedRoom = await api(apiBase, 'POST', '/api/rooms/' + multiRoomId + '/start', { storyId }, ownerToken)
      assert(startedRoom.status === 200, 'Multiplayer start failed: HTTP ' + startedRoom.status + ' ' + startedRoom.text)
      const detail = await api(apiBase, 'GET', '/api/rooms/' + multiRoomId, undefined, ownerToken)
      assert(detail.status === 200 && detail.json?.phase === 'playing', 'Multiplayer did not enter playing')
      ownerWs = wsClient(apiBase, ownerToken)
      await joinPlaying(ownerWs, multiRoomId, storyId, 'multiplayer owner')
      const opening = await kpTurn(ownerWs, multiRoomId, 0, 'multiplayer opening')
      memberWs = wsClient(apiBase, memberToken)
      const memberState = await joinPlaying(memberWs, multiRoomId, storyId, 'multiplayer member')
      assert((memberState.snapshot?.messages ?? []).some(m => m.role === 'kp'), 'Second member did not receive KP opening')
      report.journeys.multiplayer.startGateHttp = startedRoom.status
      report.journeys.multiplayer.openingSeq = opening.seq
      report.journeys.multiplayer.memberSawOpening = true
    }, 300000)
    await step('Multiplayer: member action receives same real KP reply on both clients', async () => {
      const baseA = maxSeq(ownerWs, multiRoomId)
      const baseB = maxSeq(memberWs, multiRoomId)
      const content = '我沿着刚才提到的旧档案和西翼线索继续调查，使用侦查寻找下一条线索。'
      memberWs.socket.send(JSON.stringify({ type: 'room:action', roomId: multiRoomId, action: { type: 'chat', payload: { content } } }))
      const playerA = await ownerWs.waitFor(f => f.type === 'room:event' && f.roomId === multiRoomId &&
        f.eventType === 'message_appended' && f.payload?.message?.role === 'player' &&
        f.payload.message.content === content && Number(f.seq) > baseA, 30000, 'owner sees member action')
      const playerB = await memberWs.waitFor(f => f.type === 'room:event' && f.roomId === multiRoomId &&
        f.eventType === 'message_appended' && f.payload?.message?.role === 'player' &&
        f.payload.message.content === content && Number(f.seq) > baseB, 30000, 'member sees own action')
      assert(playerA.seq === playerB.seq, 'Player event was not shared')
      const kpA = await kpTurn(ownerWs, multiRoomId, playerA.seq, 'owner')
      const kpB = await kpTurn(memberWs, multiRoomId, playerB.seq, 'member')
      assert(kpA.seq === kpB.seq, 'KP reply was not shared')
      const detail = await api(apiBase, 'GET', '/api/rooms/' + multiRoomId, undefined, ownerToken)
      const messages = detail.json?.state?.messages ?? []
      assert(detail.status === 200 && messages.some(m => m.role === 'kp' && m.content === kpA.payload.message.content), 'Multiplayer KP reply was not persisted')
      report.journeys.multiplayer.playerSeq = playerB.seq
      report.journeys.multiplayer.kpSeq = kpB.seq
      report.journeys.multiplayer.kpReplyChars = kpB.payload.message.content.length
      report.journeys.multiplayer.sameReplyToBoth = true
      report.journeys.multiplayer.persisted = true
    }, 300000)
    report.status = 'passed'
  } catch (error) {
    report.status = 'failed'
    report.error = { name: error?.name ?? 'Error', message: String(error?.message ?? error) }
    console.error('[real-room-both] FATAL ' + report.error.message)
  } finally {
    soloWs?.close()
    ownerWs?.close()
    memberWs?.close()
    report.completedAt = new Date().toISOString()
    fs.mkdirSync(path.join(artifacts, 'reports'), { recursive: true })
    fs.writeFileSync(path.join(artifacts, 'reports', 'room-live-summary.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
    printSummary('real-room-both')
    cleanup()
    if (tempRoot) { try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* best effort */ } }
  }
  if (report.status !== 'passed') process.exitCode = 1
}
main().catch(error => { console.error('[real-room-both] UNHANDLED ' + String(error?.message ?? error)); cleanup(); process.exitCode = 1 })

