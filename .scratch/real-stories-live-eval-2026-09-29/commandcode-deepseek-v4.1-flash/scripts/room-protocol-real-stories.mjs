#!/usr/bin/env node
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { WebSocket } from 'ws'
import { api, cleanup, generateDossier, getLlmConfig, printSummary, registerUser, saveAiSettings, startServices, step, uploadAndIndex } from '../../../../test-agent/lib/common.mjs'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const artifacts = path.resolve(scriptDir, '..')
const root = path.resolve(scriptDir, '../../../../')
const modelName = 'deepseek/deepseek-v4.1-flash'
process.env.KEEP_REAL_STORY_SERVER = '1'
const password = 'KP-Eval-Session-20260929!'
const stories = [
  {
    key: 'cocoon-of-abyss',
    title: '奈落之蛹',
    file: path.join(root, 'AI-COC-KP Story Document', 'stories', '奈落之蛹_20220810.pdf'),
    facts: path.join(root, 'scripts', 'eval', 'ab-facts', '奈落之蛹_20220810.json'),
    cachedDossier: path.join(root, 'training', 'eval', 'dossier-cache', '1', '奈落之蛹_20220810_pdf.json'),
    cachedGaps: path.join(root, 'training', 'eval', 'dossier-cache', '1', '奈落之蛹_20220810_pdf.gaps.json'),
    actions: [
      '我先向古科附中校方和家长了解祝可、李嘉冉的失踪经过，核对书包里的勒索信、时间和交接要求。',
      '我调查古科附中校长室和教学楼，核对史建林、两名学生最近的行踪、校方记录和可能被遗漏的证词。',
      '我搜查教学楼地下工具间附近，确认被旧桌椅堵住的入口是否有人为遮挡，并寻找里面传出的动静或异样痕迹。',
      '我结合警方记录与校内线索，查清勒索信是否在转移注意力，并确认失踪学生可能被带往何处及时间期限。',
      '在晚上九点的最后期限前，我和同伴进入地下工具间，优先救出祝可和李嘉冉、阻止蛹中的生物孵化，并协作应对夏盖妖虫。',
    ],
  },
  {
    key: 'ignorance-happiness',
    title: '无知的幸福',
    file: path.join(root, 'AI-COC-KP Story Document', 'stories', '无知的幸福_20231101.pdf'),
    facts: path.join(root, 'scripts', 'eval', 'ab-facts', '无知的幸福_20231101.json'),
    cachedDossier: path.join(root, 'training', 'eval', 'dossier-cache', '1', '无知的幸福_20231101_pdf.json'),
    cachedGaps: path.join(root, 'training', 'eval', 'dossier-cache', '1', '无知的幸福_20231101_pdf.gaps.json'),
    actions: [
      '我先查看二千年桥附近新发现骸骨的河堤、修缮痕迹和流浪汉棚屋，寻找与受害者或记者有关的线索。',
      '我去久留米警察署找时村警部，询问新明纱叶案的旧调查、记者西莲寺敬文失踪案，以及市长一家遇害案之间有没有关联。',
      '我调查西莲寺敬文的公寓和新闻社工位，查看他失踪前留下的调查记录、录音和跟踪对象。',
      '我沿着记者留下的线索调查天诚生物研究中心，核实“幸福计划”的真实用途和大楼不对外公开的地下结构。',
      '如果已经找到进入实验区的线索，我继续前往地下研究室寻找西莲寺和市长一家的证据，并优先保护幸存者、应对异常生物。',
    ],
  },
]

const report = {
  startedAt: new Date().toISOString(), provider: 'Command Code', model: modelName,
  endpointHost: null, mockAi: false, scope: 'Two original PDF stories; five real-provider KP actions in solo and alternating two-player rooms. Reused pre-existing source-derived story dossiers; rebuilt only the source-anchor gap sidecars from each uploaded original PDF with the current production algorithm. No fresh dossier generation in this gameplay run.',
  journeys: {}, storySources: [],
}
let tempRoot
let isolatedDossierRoot
let apiBase
let ownerToken
let memberToken
let ownerName
let memberName
let ownerWs
let memberWs

function assert(ok, message) { if (!ok) throw new Error(message) }
function sheet(name) {
  const attributes = { str: 50, con: 55, siz: 55, dex: 60, app: 50, int: 65, pow: 60, edu: 65, luck: 55 }
  return {
    occupationId: 'investigator', occupationName: '调查员', playerName: name, attributes,
    skills: { 侦查: 70, 聆听: 60, 图书馆使用: 65, 心理学: 60, 话术: 55, 法律: 50, 潜行: 45, 急救: 45, 格斗: 40, 母语: 70 },
    occupationSkillKeys: ['侦查', '聆听', '图书馆使用', '心理学', '话术', '法律', '潜行', '急救', '格斗', '母语'],
    personalInterestKeys: ['侦查', '图书馆使用', '潜行', '心理学'],
    derived: { hp: 11, hpMax: 11, mp: 12, mpMax: 12, san: 60, sanMax: 60 },
    damageBonus: '0', build: 0, mov: 8, armor: 0,
  }
}
function wsClient(token) {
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
function frameSeq(client, roomId) {
  return client.frames.reduce((n, f) => f.roomId === roomId ? Math.max(n, Number(f.seq) || 0) : n, 0)
}
function eventPredicate(roomId, afterSeq, role, content) {
  return f => f.type === 'room:event' && f.roomId === roomId && f.eventType === 'message_appended' &&
    f.payload?.message?.role === role && (content === undefined || f.payload.message.content === content) && Number(f.seq) > afterSeq
}
async function joinPlaying(client, roomId, storyId, label) {
  await client.opened
  client.socket.send(JSON.stringify({ type: 'room:join', roomId }))
  const state = await client.waitFor(f => f.type === 'room:state' && f.roomId === roomId, 15000, label + ' state')
  assert(state.snapshot?.phase === 'playing' && state.snapshot?.storyId === storyId, label + ' joined wrong room/story')
  return state
}
async function waitKp(client, roomId, afterSeq, label) {
  const frame = await client.waitFor(eventPredicate(roomId, afterSeq, 'kp'), 300000, label + ' KP reply')
  const content = frame.payload.message.content
  assert(typeof content === 'string' && content.trim() && !content.includes('\u5b88\u5bc6\u4eba\u6b63\u5728\u601d\u8003'), label + ' KP reply was empty or fallback')
  return frame
}
function transcriptFor(clients, roomId) {
  const byId = new Map()
  for (const client of clients) for (const f of client.frames) {
    if (f.roomId !== roomId) continue
    let message, seq
    if (f.type === 'room:event' && f.eventType === 'message_appended') { message = f.payload?.message; seq = Number(f.seq) }
    else if (f.type === 'room:state') for (const m of f.snapshot?.messages ?? []) {
      if (m?.id) byId.set(m.id, { seq: Number(m.seq) || 0, role: m.role, content: m.content, id: m.id, at: m.createdAt ?? null, playerName: m.playerName ?? null })
    }
    if (message?.id) byId.set(message.id, { seq: seq || Number(message.seq) || 0, role: message.role, content: message.content, id: message.id, at: message.createdAt ?? null, playerName: message.playerName ?? null })
  }
  return [...byId.values()].sort((a,b) => a.seq - b.seq || String(a.at).localeCompare(String(b.at)))
}
function writeConversation(key, mode, roomId, clients, persisted) {
  const messages = transcriptFor(clients, roomId)
  const file = path.join(artifacts, 'conversations', key + '-' + mode + '.json')
  fs.writeFileSync(file, JSON.stringify({ story: key, mode, roomId, messages, persistedMessages: persisted ?? [] }, null, 2) + '\n', { mode: 0o600 })
  const lines = [`# ${key} — ${mode}`, '', `Room: ${roomId}`, '']
  for (const m of messages) lines.push(`## ${m.role}${m.playerName ? ' — ' + m.playerName : ''}${m.seq ? ' (seq ' + m.seq + ')' : ''}`, '', m.content ?? '', '')
  fs.writeFileSync(path.join(artifacts, 'conversations', key + '-' + mode + '.md'), lines.join('\n'), { mode: 0o600 })
  return messages
}
async function createStoryRooms(storyId, storyKey) {
  const solo = await api(apiBase, 'POST', '/api/rooms/solo', { storyId, name: '实测调查员单人', sheet: sheet('实测调查员单人') }, ownerToken)
  assert(solo.status === 200 && solo.json?.roomId, 'Solo room start failed: HTTP ' + solo.status + ' ' + solo.text)
  const soloId = solo.json.roomId
  const soloDetail = await api(apiBase, 'GET', '/api/rooms/' + encodeURIComponent(soloId), undefined, ownerToken)
  assert(soloDetail.status === 200 && soloDetail.json?.phase === 'playing', 'Solo room was not playing')
  report.journeys[storyKey] = report.journeys[storyKey] || {}
  report.journeys[storyKey].solo = { roomId: soloId, startGateHttp: solo.status, phase: soloDetail.json.phase, actions: [] }

  const created = await api(apiBase, 'POST', '/api/rooms', {}, ownerToken)
  assert(created.status === 200 && created.json?.roomId && created.json?.inviteCode, 'Multiplayer room create failed')
  const multiId = created.json.roomId
  const joined = await api(apiBase, 'POST', '/api/rooms/join', { inviteCode: created.json.inviteCode }, memberToken)
  assert(joined.status === 200 && joined.json?.roomId === multiId, 'Second user could not join multiplayer room')
  const charA = await api(apiBase, 'POST', '/api/characters', { name: storyKey + ' 实测调查员A', sheet: sheet('调查员A') }, ownerToken)
  const charB = await api(apiBase, 'POST', '/api/characters', { name: storyKey + ' 实测调查员B', sheet: sheet('调查员B') }, memberToken)
  assert(charA.status === 200 && charB.status === 200 && charA.json?.id && charB.json?.id, 'Character creation failed')
  const bindA = await api(apiBase, 'POST', '/api/rooms/' + multiId + '/character', { characterId: charA.json.id }, ownerToken)
  const bindB = await api(apiBase, 'POST', '/api/rooms/' + multiId + '/character', { characterId: charB.json.id }, memberToken)
  assert(bindA.status === 200 && bindB.status === 200, 'Character binding failed')
  const started = await api(apiBase, 'POST', '/api/rooms/' + multiId + '/start', { storyId }, ownerToken)
  assert(started.status === 200, 'Multiplayer start gate failed: HTTP ' + started.status + ' ' + started.text)
  const multiDetail = await api(apiBase, 'GET', '/api/rooms/' + multiId, undefined, ownerToken)
  assert(multiDetail.status === 200 && multiDetail.json?.phase === 'playing' && multiDetail.json?.members?.length === 2, 'Multiplayer room was not playing with two users')
  report.journeys[storyKey].multiplayer = { roomId: multiId, memberCount: multiDetail.json.members.length, startGateHttp: started.status, actions: [] }
  return { soloId, multiId }
}
async function runSolo(story, storyId, roomId) {
  ownerWs = wsClient(ownerToken)
  await joinPlaying(ownerWs, roomId, storyId, story.key + ' solo')
  const opening = await waitKp(ownerWs, roomId, 0, story.key + ' solo opening')
  report.journeys[story.key].solo.openingSeq = opening.seq
  for (let i = 0; i < story.actions.length; i++) {
    const before = frameSeq(ownerWs, roomId)
    const content = story.actions[i]
    ownerWs.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content } } }))
    const player = await ownerWs.waitFor(eventPredicate(roomId, before, 'player', content), 30000, story.key + ' solo player action ' + (i + 1))
    const kp = await waitKp(ownerWs, roomId, player.seq, story.key + ' solo turn ' + (i + 1))
    const detail = await api(apiBase, 'GET', '/api/rooms/' + encodeURIComponent(roomId), undefined, ownerToken)
    const messages = detail.json?.state?.messages ?? []
    assert(detail.status === 200 && messages.some(m => m.role === 'kp' && m.content === kp.payload.message.content), 'Solo KP turn was not persisted')
    report.journeys[story.key].solo.actions.push({ turn: i + 1, playerSeq: player.seq, kpSeq: kp.seq, kpChars: kp.payload.message.content.length, persisted: true })
    writeConversation(story.key, 'solo', roomId, [ownerWs], messages)
  }
  const detail = await api(apiBase, 'GET', '/api/rooms/' + encodeURIComponent(roomId), undefined, ownerToken)
  report.journeys[story.key].solo.finalPhase = detail.json?.phase ?? null
  report.journeys[story.key].solo.finalState = detail.json?.state ?? null
  writeConversation(story.key, 'solo', roomId, [ownerWs], detail.json?.state?.messages ?? [])
  ownerWs.close(); ownerWs = null
}
async function runMulti(story, storyId, roomId) {
  ownerWs = wsClient(ownerToken)
  memberWs = wsClient(memberToken)
  await joinPlaying(ownerWs, roomId, storyId, story.key + ' multiplayer owner')
  const opening = await waitKp(ownerWs, roomId, 0, story.key + ' multiplayer opening')
  await joinPlaying(memberWs, roomId, storyId, story.key + ' multiplayer member')
  assert((memberWs.frames.find(f => f.type === 'room:state' && f.roomId === roomId)?.snapshot?.messages ?? []).some(m => m.role === 'kp'), 'Member did not receive multiplayer opening')
  report.journeys[story.key].multiplayer.openingSeq = opening.seq
  for (let i = 0; i < story.actions.length; i++) {
    const sender = i % 2 === 0 ? memberWs : ownerWs
    const beforeA = frameSeq(ownerWs, roomId)
    const beforeB = frameSeq(memberWs, roomId)
    const content = story.actions[i]
    sender.socket.send(JSON.stringify({ type: 'room:action', roomId, action: { type: 'chat', payload: { content } } }))
    const [playerA, playerB] = await Promise.all([
      ownerWs.waitFor(eventPredicate(roomId, beforeA, 'player', content), 30000, story.key + ' owner sees player ' + (i + 1)),
      memberWs.waitFor(eventPredicate(roomId, beforeB, 'player', content), 30000, story.key + ' member sees player ' + (i + 1)),
    ])
    assert(playerA.seq === playerB.seq, 'Multiplayer player event differs between clients')
    const [kpA, kpB] = await Promise.all([
      waitKp(ownerWs, roomId, playerA.seq, story.key + ' owner KP ' + (i + 1)),
      waitKp(memberWs, roomId, playerB.seq, story.key + ' member KP ' + (i + 1)),
    ])
    assert(kpA.seq === kpB.seq && kpA.payload.message.content === kpB.payload.message.content, 'Multiplayer KP event differs between clients')
    const detail = await api(apiBase, 'GET', '/api/rooms/' + encodeURIComponent(roomId), undefined, ownerToken)
    const messages = detail.json?.state?.messages ?? []
    assert(detail.status === 200 && messages.some(m => m.role === 'kp' && m.content === kpA.payload.message.content), 'Multiplayer KP turn was not persisted')
    report.journeys[story.key].multiplayer.actions.push({ turn: i + 1, actor: i % 2 === 0 ? 'member' : 'owner', playerSeq: playerA.seq, kpSeq: kpA.seq, kpChars: kpA.payload.message.content.length, identicalToBothClients: true, persisted: true })
    writeConversation(story.key, 'multiplayer', roomId, [ownerWs, memberWs], messages)
  }
  const detail = await api(apiBase, 'GET', '/api/rooms/' + encodeURIComponent(roomId), undefined, ownerToken)
  report.journeys[story.key].multiplayer.finalPhase = detail.json?.phase ?? null
  report.journeys[story.key].multiplayer.finalState = detail.json?.state ?? null
  writeConversation(story.key, 'multiplayer', roomId, [ownerWs, memberWs], detail.json?.state?.messages ?? [])
  ownerWs.close(); ownerWs = null
  memberWs.close(); memberWs = null
}
async function persistReport() {
  fs.writeFileSync(path.join(artifacts, 'reports', 'live-evaluation-summary.json'), JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
}
async function main() {
  fs.mkdirSync(path.join(artifacts, 'reports'), { recursive: true })
  fs.mkdirSync(path.join(artifacts, 'conversations'), { recursive: true })
  process.env.MOCK_AI = '0'
  const llm = getLlmConfig()
  assert(new URL(llm.baseUrl).hostname === 'api.commandcode.ai', 'Unexpected real provider endpoint host')
  assert(llm.model === modelName, 'Unexpected model: ' + llm.model)
  report.endpointHost = new URL(llm.baseUrl).hostname
  const runSuffix = Date.now()
  isolatedDossierRoot = path.join(artifacts, 'runtime-data', 'dossiers-' + runSuffix)
  process.env.DOSSIER_DATA_DIR = isolatedDossierRoot
  const started = await startServices(3217, 8081, { web: false })
  apiBase = started.apiBase
  tempRoot = started.tmpRoot
  process.env.DATA_DIR = path.join(tempRoot, 'data')
  process.env.RAG_DATA_DIR = path.join(tempRoot, 'rag')
  process.env.DOSSIER_DATA_DIR = isolatedDossierRoot
  process.env.UPLOADS_DIR = path.join(tempRoot, 'uploads')
  process.env.MODELS_DIR = path.join(tempRoot, 'models')
  const suffix = Date.now()
  ownerName = 'live_eval_owner_' + suffix
  memberName = 'live_eval_member_' + suffix
  try {
    await step('Confirm real provider selected and MOCK_AI is disabled', async () => { assert(process.env.MOCK_AI === '0', 'MOCK_AI must remain disabled'); report.realProvider = true })
    await step('Register isolated owner/member accounts and save real BYOK settings', async () => {
      ownerToken = await registerUser(apiBase, ownerName, password)
      memberToken = await registerUser(apiBase, memberName, password)
      await saveAiSettings(apiBase, llm, ownerToken)
      await saveAiSettings(apiBase, llm, memberToken)
      report.users = { owner: ownerName, member: memberName }
    })
    for (const story of stories) {
      try {
        await step('Upload and index original PDF: ' + story.title, async () => {
          assert(fs.existsSync(story.file), 'Original story PDF is missing: ' + story.file)
          assert(fs.existsSync(story.facts), 'Source-fact reference file is missing: ' + story.facts)
          const uploaded = await uploadAndIndex(apiBase, story.file, ownerToken)
          const storyId = uploaded.upload?.scriptId ?? uploaded.upload?.id
          assert(typeof storyId === 'string' && storyId, 'Upload returned no story id')
          report.storySources.push({ key: story.key, title: story.title, originalPdf: path.relative(root, story.file), sourceFactFile: path.relative(root, story.facts), cachedDossier: path.relative(root, story.cachedDossier), cachedGaps: path.relative(root, story.cachedGaps), bytes: fs.statSync(story.file).size, storyId, ragIndex: { ok: uploaded.index?.ok === true, indexed: uploaded.index?.indexed ?? null, warning: uploaded.index?.warning ?? null } })
          assert(uploaded.index?.ok === true && Number(uploaded.index?.indexed) > 0, 'Original PDF RAG indexing did not succeed: ' + JSON.stringify(uploaded.index))
          story.storyId = storyId
        }, 300000)
        await step('Seed source-derived cached dossier and coverage gaps: ' + story.title, async () => {
          assert(fs.existsSync(story.cachedDossier) && fs.existsSync(story.cachedGaps), 'Prebuilt source-derived dossier/gaps missing')
          const me = await api(apiBase, 'GET', '/api/auth/me', undefined, ownerToken)
          const userId = me.json?.user?.id
          assert(Number.isInteger(userId), 'Could not resolve test user id')
          const dossier = JSON.parse(fs.readFileSync(story.cachedDossier, 'utf8'))
          const cachedGaps = JSON.parse(fs.readFileSync(story.cachedGaps, 'utf8'))
          assert(dossier.scriptId === story.storyId && cachedGaps.scriptId === story.storyId, 'Cached dossier does not match uploaded original PDF id')
          const { persist } = await import('../../../../server/src/rag/dossier/dossierCore.ts')
          const { computeCoverageGaps, persistGaps, GAPS_VERSION } = await import('../../../../server/src/rag/dossier/coverageGaps.ts')
          const { getSpoilerMetadataFailureReason } = await import('../../../../server/src/rag/supplementAssembly.ts')
          await persist(userId, dossier)
          const { PDFParse } = await import('pdf-parse')
          const parser = new PDFParse({ data: fs.readFileSync(story.file) })
          const parsedStory = await parser.getText()
          await parser.destroy?.()
          assert(typeof parsedStory.text === 'string' && parsedStory.text.length > 0, 'Could not extract original PDF text for current source anchors')
          const computed = computeCoverageGaps(parsedStory.text, dossier.scenes)
          const gaps = { ...computed, scriptId: story.storyId, storyName: dossier.storyName ?? story.title, generatedAt: Date.now(), gapsVersion: GAPS_VERSION }
          await persistGaps(userId, gaps)
          const metadataFailureReason = getSpoilerMetadataFailureReason(gaps, dossier)
          const listed = await api(apiBase, 'GET', '/api/dossier', undefined, ownerToken)
          const entry = listed.json?.find(x => x.scriptId === story.storyId)
          assert(listed.status === 200 && entry, 'Seeded dossier was not visible to room spoiler gate')
          assert(entry.degraded !== true, 'Cached dossier is degraded and should not be used for gameplay')
          const source = report.storySources.find(x => x.key === story.key)
          source.dossier = { provenance: 'pre-existing source-derived dossier cache; current source-anchor sidecar recomputed from uploaded original PDF', freshGenerationThisRun: false, cachedGeneratedAt: dossier.generatedAt, sceneCount: dossier.scenes?.length ?? 0, clueCount: dossier.clues?.length ?? 0, truthCount: dossier.truths?.length ?? 0, legacyCachedGapsVersion: cachedGaps.gapsVersion ?? 1, currentGapsVersion: gaps.gapsVersion, sourceChars: gaps.storyChars, refreshedCoveragePct: Math.round((100 - gaps.gapPct) * 10) / 10, matchedAnchors: gaps.sceneAnchors.filter(a => a.matched).length, anchorCount: gaps.sceneAnchors.length, spoilerMetadataFailureReason: metadataFailureReason, degraded: entry.degraded ?? false }
          assert(metadataFailureReason === null, 'Source-derived dossier still has unusable spoiler metadata: ' + metadataFailureReason)
        }, 30000)
        let roomIds
        await step('Create live solo and two-member rooms: ' + story.title, async () => { roomIds = await createStoryRooms(story.storyId, story.key) })
        await step('Run five live solo investigation actions: ' + story.title, async () => { await runSolo(story, story.storyId, roomIds.soloId) }, 1800000)
        await step('Run five live alternating two-player actions: ' + story.title, async () => { await runMulti(story, story.storyId, roomIds.multiId) }, 1800000)
      } catch (error) {
        report.status = 'partial'
        report.storyErrors = report.storyErrors ?? []
        report.storyErrors.push({ story: story.key, message: String(error?.message ?? error).slice(0, 700) })
        console.error('[real-stories] story failed: ' + story.key + ': ' + String(error?.message ?? error))
        ownerWs?.close(); ownerWs = null
        memberWs?.close(); memberWs = null
        await persistReport()
      }
    }
    report.status = report.storySources.length === stories.length && Object.keys(report.journeys).length === stories.length && Object.values(report.journeys).every(j => j.solo?.actions?.length === 5 && j.multiplayer?.actions?.length === 5) ? 'passed' : (report.storySources.length ? 'partial' : 'failed')
    report.completedAt = new Date().toISOString()
    await persistReport()
    console.log(JSON.stringify({ status: report.status, apiBase, webBase: started.webBase, users: report.users, journeys: Object.fromEntries(Object.entries(report.journeys).map(([k,v]) => [k, { soloRoomId: v.solo?.roomId, multiRoomId: v.multiplayer?.roomId, soloTurns: v.solo?.actions?.length ?? 0, multiTurns: v.multiplayer?.actions?.length ?? 0 }])) }, null, 2))
    if (process.env.KEEP_REAL_STORY_SERVER === '1') {
      console.log('READY_FOR_PLAYWRIGHT: finish with Enter after the browser UI checks.')
      await new Promise(resolve => process.stdin.once('data', resolve))
    }
  } catch (error) {
    report.status = 'failed'
    report.error = String(error?.message ?? error).slice(0, 1000)
    console.error('[real-stories] fatal: ' + report.error)
  } finally {
    ownerWs?.close(); memberWs?.close()
    report.completedAt = new Date().toISOString()
    await persistReport()
    printSummary('real-stories-live-evaluation')
    cleanup()
    if (tempRoot) { try { fs.rmSync(tempRoot, { recursive: true, force: true }) } catch { /* best effort */ } }
    if (isolatedDossierRoot) { try { fs.rmSync(isolatedDossierRoot, { recursive: true, force: true }) } catch { /* best effort */ } }
  }
  if (report.status !== 'passed') process.exitCode = 1
}
main().catch(error => { console.error('[real-stories] unhandled: ' + String(error?.message ?? error)); cleanup(); process.exitCode = 1 })
