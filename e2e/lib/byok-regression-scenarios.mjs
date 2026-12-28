import { setTimeout as delay } from 'node:timers/promises'

const diceAction = '请掷一个 d6，并进行一次对抗检定和一次近战结算。'
const summaryAction = '我把地图放回桌上，等大家商议。'
const endingAction = '我们已经完成调查，主动结束游戏，请调用 end_game 给出结局。'
const summaryStatus = ['HP 0/10', 'MP 3/5', 'SAN 24/50', '重伤', '濒死', 'indefinite']
const kpEvent = frame => frame.type === 'room:event' && frame.eventType === 'message_appended' &&
  frame.payload?.message?.role === 'kp'

function requireCheckpoint(condition) {
  if (!condition) throw new Error('REGRESSION_CHECKPOINT_MISSING')
}

export function mockRegressionResponse(evidence) {
  return async ({ messages = [], stream, model, tools }) => {
    const system = messages.filter(message => message.role === 'system').map(message => message.content).join('\n')
    const last = messages.at(-1)
    const text = String(last?.content ?? '')
    let content = '调查员们在档案室听到远处的脚步声。'
    let calls = []
    if (system.includes('只回复一个英文意图关键词')) content = 'narrative'
    else if (system.includes('长期记忆整理助手')) {
      evidence.summarySourceComplete = ['[Alice]', '[Bob]', ...summaryStatus].every(item => text.includes(item)) &&
        /预置检定记录 0\n/.test(text) && text.includes('预置检定记录 21')
      content = evidence.summarySourceComplete ? `Alice 和 Bob 找到了线索。Alice 的状态为 ${summaryStatus.join('、')}。` : '预置摘要不完整。'
    } else if (last?.role === 'user' && tools?.length && text.includes(diceAction)) {
      const opponents = { sideAName: '甲', sideAValue: 60, sideBName: '乙', sideBValue: 40, tieBreaker: 'defender' }
      calls = [
        ['roll_dice', { sides: 6 }],
        ['opposed_check', opponents],
        ['melee_attack', { ...opponents, investigatorSide: 'none', damageExpr: '1d6' }],
      ]
    } else if (last?.role === 'user' && tools?.length && text.includes(endingAction)) {
      calls = [['end_game', { outcome: 'survival', title: '档案归档', summary: '调查员把档案送回保管室。' }]]
    }
    const toolCalls = calls.map(([name, args], index) => ({
      id: `call_fixture_${index}`, type: 'function', function: { name, arguments: JSON.stringify(args) },
    }))
    const message = toolCalls.length ? { role: 'assistant', content: null, tool_calls: toolCalls } : { role: 'assistant', content }
    const finishReason = toolCalls.length ? 'tool_calls' : 'stop'
    const usage = { prompt_tokens: 40, completion_tokens: 16, total_tokens: 56, completion_tokens_details: { reasoning_tokens: 2 } }
    const envelope = { id: 'chatcmpl-fixture', created: 0, model }
    if (!stream) {
      return Response.json({ ...envelope, object: 'chat.completion',
        choices: [{ index: 0, message, finish_reason: finishReason }], usage })
    }
    const event = (choices, counts) => `data: ${JSON.stringify({ ...envelope, object: 'chat.completion.chunk',
      choices, ...(counts ? { usage: counts } : {}) })}\n\n`
    const delta = toolCalls.length ? { role: 'assistant', tool_calls: toolCalls.map((call, index) => ({ ...call, index })) } : message
    return new Response(event([{ index: 0, delta, finish_reason: null }]) +
      event([{ index: 0, delta: {}, finish_reason: finishReason }]) + event([], usage) + 'data: [DONE]\n\n',
    { headers: { 'content-type': 'text/event-stream' } })
  }
}

export async function runRegression(scenario, {
  api, token, createRoom, connect, closeSocket, submitChat, seedSummary, runClientChecks, stage, report, guard, evidence,
}) {
  const detail = roomId => api(`/api/rooms/${roomId}`, token, undefined, 'GET')
  const fs = report.checkpoints
  const suites = scenario === 'regression-all' ? ['a', 'b', 'c', 'd'] : [scenario.at(-1)]
  let shared
  for (const name of suites) {
    const reuse = name === 'b' || name === 'd' ? shared : null
    const room = reuse?.room ?? await createRoom(name === 'a' ? 'multi' : 'solo')
    stage(`regression_${name}`)
    const { roomId } = room
    const snapshot = frame => frame.type === 'room:state' && frame.roomId === roomId
    const send = (ws, type) => ws.socket.send(JSON.stringify({ type, roomId }))
    if (name === 'c') await seedSummary(roomId)
    let ws = reuse?.ws
    let initial
    if (!ws) {
      ws = await connect(token)
      send(ws, 'room:join')
      initial = await ws.waitFor(snapshot)
      requireCheckpoint(initial.snapshot?.phase === (name === 'a' ? 'lobby' : 'playing'))
      if (name === 'a') {
        await submitChat(roomId, ws, '大厅里的调查员交换了档案目录。', 'completed')
        const lobby = await detail(roomId)
        requireCheckpoint(lobby.state.messages.some(message => message.role === 'player') &&
          !lobby.state.messages.some(message => message.role === 'kp'))
        await api(`/api/rooms/${roomId}/start`, token, { storyId: room.storyId })
      }
      if (name !== 'c' && !initial.snapshot?.messages?.some(message => message.role === 'kp')) {
        await ws.waitFor(frame => frame.roomId === roomId && kpEvent(frame))
      }
      report.rooms.reachedPlaying++
    }

    if (name === 'a') {
      fs.openingCount = (await detail(roomId)).state.messages.filter(message => message.role === 'kp').length
      requireCheckpoint(fs.openingCount === 1)
      // Keep the host present while the first connection drops.
      const hostDevice = await connect(token)
      send(hostDevice, 'room:join')
      await hostDevice.waitFor(snapshot)
      await api(`/api/rooms/${roomId}/settings`, token, { turnWindowMs: 3000 }, 'PUT')
      const firstAction = await submitChat(roomId, ws, '我对照目录查看桌上的档案。')
      report.reconnects.attempted++
      await closeSocket(ws.socket)
      ws = await connect(token)
      send(ws, 'room:join')
      const pending = await ws.waitFor(snapshot)
      fs.reconnectPendingTrueObserved = pending.kpTurnPending === true
      requireCheckpoint(fs.reconnectPendingTrueObserved)
      const reply = await ws.waitFor(frame => frame.roomId === roomId && kpEvent(frame) && frame.seq > pending.seq)
      send(ws, 'room:sync')
      const settled = await ws.waitFor(frame => snapshot(frame) &&
        frame.snapshot?.messages?.some(message => message.id === reply.payload.message.id))
      fs.reconnectPendingFalseObserved = settled.kpTurnPending === false
      const messages = settled.snapshot.messages
      fs.historyUnique = new Set(messages.map(message => message.id)).size === messages.length &&
        messages.filter(message => message.role === 'kp').length === 2 &&
        messages.filter(message => message.id === firstAction.messageId).length === 1
      requireCheckpoint(fs.reconnectPendingFalseObserved && fs.historyUnique)
      report.reconnects.verified++
      report.postReconnectTurns++
      await closeSocket(hostDevice.socket)
      if (scenario === 'regression-all') {
        await api(`/api/rooms/${roomId}/settings`, token, { turnWindowMs: 0 }, 'PUT')
        shared = { room, ws }
      }
    } else if (name === 'b') {
      const action = await submitChat(roomId, ws, diceAction)
      const echo = await ws.waitFor(frame => frame.roomId === roomId && frame.eventType === 'message_appended' &&
        frame.payload?.message?.id === action.messageId)
      await ws.waitFor(frame => frame.roomId === roomId && kpEvent(frame) && frame.seq > echo.seq)
      const rows = (await detail(roomId)).state.messages.filter(message => message.role === 'system')
      fs.nonD100DieOk = rows.some(message => /^投骰 d6: [1-6]$/.test(message.content) && message.result?.target === 6)
      const opposed = rows.find(message => message.content.startsWith('对抗检定'))
      const melee = rows.find(message => message.content.startsWith('近战:'))
      fs.toolOutcomesPresent = [opposed, melee].every(message => typeof message?.result?.outcome === 'string' &&
        message.result.outcome.length > 0 && !message.content.includes('平局胜'))
      fs.meleeResolved = !!melee
      requireCheckpoint(fs.nonD100DieOk && fs.toolOutcomesPresent)
    } else if (name === 'c') {
      requireCheckpoint(initial.snapshot.messages.filter(message => message.role === 'kp').length === 9 &&
        initial.snapshot.messages.filter(message => message.role === 'system').length === 22)
      await submitChat(roomId, ws, summaryAction)
      const reply = await ws.waitFor(frame => frame.roomId === roomId && kpEvent(frame) && frame.seq > initial.seq)
      let state
      do {
        state = (await detail(roomId)).state
        if (state.summaryThroughMessageId === reply.payload.message.id) break
        if (guard.expire()) throw new Error('GUARD_STOP')
        await delay(100)
      } while (true)
      fs.summaryThroughAdvanced = state.summaryThroughMessageId === reply.payload.message.id
      fs.speakersPreserved = ['Alice', 'Bob'].every(item => state.longTermSummary?.includes(item))
      fs.statusPreserved = summaryStatus.every(item => state.longTermSummary?.includes(item))
      requireCheckpoint(fs.summaryThroughAdvanced && fs.speakersPreserved && fs.statusPreserved &&
        (evidence === null || evidence.summarySourceComplete === true))
    } else {
      await submitChat(roomId, ws, endingAction)
      await ws.waitFor(frame => frame.roomId === roomId && frame.eventType === 'room_meta' && frame.payload?.phase === 'ended')
      const final = await detail(roomId)
      fs.endedAtFinite = final.phase === 'ended' && !!final.state.ending?.summary &&
        Number.isFinite(final.state.ending.endedAt) && final.state.ending.endedAt > 0
      requireCheckpoint(fs.endedAtFinite)
      await runClientChecks()
      fs.reviewNavigationOk = true
      fs.markdownDateValid = true
    }
    if (ws !== shared?.ws || name === 'd') await closeSocket(ws.socket)
  }
}
