import fs from 'node:fs'
import path from 'node:path'
const base = path.resolve(process.argv[2])
const input = JSON.parse(fs.readFileSync(path.join(base, 'fullstream-live-evaluation', 'reports', 'analysis-extract.json'), 'utf8'))
const out = Object.fromEntries(Object.entries(input.report.journeys).map(([story, modes]) => [story, Object.fromEntries(Object.entries(modes).map(([mode, room]) => [mode, {
  roomId: room.roomId,
  finalPhase: room.finalPhase,
  finalState: room.finalState,
  messages: room.messages.map(message => ({ role: message.role, playerName: message.playerName, seq: message.seq, content: message.content })),
}]))]))
console.log(JSON.stringify(out))