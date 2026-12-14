import fs from 'node:fs'
import path from 'node:path'
const base = path.resolve(process.argv[2])
const reportPath = path.join(base, 'fullstream-live-evaluation', 'reports', 'live-evaluation-summary.json')
const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'))
const keys = ['cocoon-of-abyss', 'ignorance-happiness']
const conversations = {}
for (const key of keys) for (const mode of ['solo', 'multiplayer']) {
  const name = key + '-' + mode
  const file = path.join(base, 'fullstream-live-evaluation', 'conversations', name + '.json')
  conversations[name] = JSON.parse(fs.readFileSync(file, 'utf8'))
}
const tracePath = path.join(base, 'traces', 'fullstream-final-real-stories-20260929-http.jsonl')
const rows = fs.readFileSync(tracePath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
const providerRows = rows.filter(row => String(row.request?.url ?? '').includes('api.commandcode.ai'))
const tools = []
const finishReasons = {}
let eventTotal = 0
let streamed = 0
let toolResultMessages = 0
const statuses = {}
for (const row of providerRows) {
  const status = row.response?.status ?? 'error'
  statuses[status] = (statuses[status] ?? 0) + 1
  const body = row.response?.body
  if (body?.stream) {
    streamed++
    eventTotal += Number(body.eventCount ?? 0)
    const accum = new Map()
    for (const event of body.events ?? []) {
      for (const choice of event.choices ?? []) {
        if (choice.finish_reason) finishReasons[choice.finish_reason] = (finishReasons[choice.finish_reason] ?? 0) + 1
        for (const call of choice.delta?.tool_calls ?? []) {
          const index = call.index ?? accum.size
          const current = accum.get(index) ?? { id: '', name: '', arguments: '' }
          if (call.id) current.id += call.id
          if (call.function?.name) current.name += call.function.name
          if (call.function?.arguments) current.arguments += call.function.arguments
          accum.set(index, current)
        }
      }
    }
    for (const call of accum.values()) if (call.name) {
      let args = call.arguments
      try { args = JSON.parse(args) } catch {}
      tools.push({ at: row.at, name: call.name, arguments: args })
    }
  } else if (body?.choices?.[0]?.message?.tool_calls) {
    for (const call of body.choices[0].message.tool_calls) {
      let args = call.function?.arguments ?? ''
      try { args = JSON.parse(args) } catch {}
      tools.push({ at: row.at, name: call.function?.name ?? 'unknown', arguments: args })
    }
  }
  const messages = row.request?.body?.messages
  if (Array.isArray(messages)) toolResultMessages += messages.filter(message => message.role === 'tool').length
}
const toolCounts = Object.fromEntries([...new Set(tools.map(call => call.name))].map(name => [name, tools.filter(call => call.name === name).length]))
const wsPath = path.join(base, 'traces', 'fullstream-final-real-stories-20260929-ws-frames.jsonl')
const wsRows = fs.readFileSync(wsPath, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
const wsTypes = {}
for (const row of wsRows) {
  const type = row.frame?.type ?? 'unknown'
  wsTypes[type] = (wsTypes[type] ?? 0) + 1
}
const journeyOutput = {}
for (const [key, journey] of Object.entries(report.journeys ?? {})) {
  journeyOutput[key] = {}
  for (const mode of ['solo', 'multiplayer']) {
    const room = journey[mode]
    journeyOutput[key][mode] = {
      roomId: room?.roomId ?? null,
      actionCount: room?.actions?.length ?? 0,
      actions: room?.actions ?? [],
      finalPhase: room?.finalPhase ?? null,
      finalState: room?.finalState ? {
        seq: room.finalState.seq,
        phase: room.finalState.phase,
        storyId: room.finalState.storyId,
        scene: room.finalState.scene ?? null,
        clues: room.finalState.clues ?? null,
        characters: room.finalState.characters ?? null,
        ending: room.finalState.ending ?? null,
        status: room.finalState.status ?? null,
      } : null,
      messages: conversations[key + '-' + mode]?.messages?.map(message => ({
        role: message.role,
        playerName: message.playerName ?? null,
        seq: message.seq ?? null,
        content: message.content ?? '',
      })) ?? [],
    }
  }
}
const output = {
  report: {
    status: report.status,
    provider: report.provider,
    model: report.model,
    endpointHost: report.endpointHost,
    mockAi: report.mockAi,
    startedAt: report.startedAt,
    completedAt: report.completedAt,
    realProvider: report.realProvider,
    users: report.users,
    storySources: (report.storySources ?? []).map(source => ({
      key: source.key,
      title: source.title,
      originalPdf: source.originalPdf,
      bytes: source.bytes,
      storyId: source.storyId,
      ragIndex: source.ragIndex,
      dossier: source.dossier,
    })),
    storyErrors: report.storyErrors ?? [],
    journeys: journeyOutput,
  },
  trace: {
    rawHttpRows: rows.length,
    providerRequests: providerRows.length,
    responseStatuses: statuses,
    streamResponses: streamed,
    providerEvents: eventTotal,
    finishReasons,
    reconstructedToolCalls: tools.length,
    toolCounts,
    tools,
    toolResultMessages,
    wsRows: wsRows.length,
    wsTypes,
  },
}
fs.writeFileSync(path.join(base, 'fullstream-live-evaluation', 'reports', 'analysis-extract.json'), JSON.stringify(output, null, 2) + '\n')
console.log(JSON.stringify({
  status: output.report.status,
  provider: output.report.provider,
  model: output.report.model,
  startedAt: output.report.startedAt,
  completedAt: output.report.completedAt,
  roomCounts: Object.fromEntries(Object.entries(journeyOutput).map(([story, modes]) => [story, Object.fromEntries(Object.entries(modes).map(([mode, room]) => [mode, { roomId: room.roomId, turns: room.actionCount, ending: room.finalState?.ending }]))])),
  trace: { rawHttpRows: rows.length, providerRequests: providerRows.length, streamResponses: streamed, providerEvents: eventTotal, finishReasons, reconstructedToolCalls: tools.length, toolCounts, toolResultMessages, wsRows: wsRows.length, wsTypes },
}, null, 2))