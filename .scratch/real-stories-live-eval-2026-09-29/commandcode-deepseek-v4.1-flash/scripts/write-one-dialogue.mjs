import fs from 'node:fs'
import path from 'node:path'
const base=path.resolve(process.argv[2])
const story=process.argv[3]
const mode=process.argv[4]
const rooms=JSON.parse(fs.readFileSync(path.join(base,'fullstream-live-evaluation','reports','dialogue-review-input.json'),'utf8'))
const room=rooms[story][mode]
const lines=[story+' / '+mode+' / '+room.roomId+' / phase='+room.finalPhase+' / ending='+JSON.stringify(room.finalState?.ending)]
for(const message of room.messages) lines.push('\n['+message.role+' seq='+message.seq+(message.playerName?' player='+message.playerName:'')+']\n'+message.content)
fs.writeFileSync(path.join(base,'fullstream-live-evaluation','reports','one-dialogue-review.txt'),lines.join('\n'),'utf8')