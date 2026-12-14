import fs from 'node:fs'
import path from 'node:path'
const base=path.resolve(process.argv[2])
const report=JSON.parse(fs.readFileSync(path.join(base,'fullstream-live-evaluation','reports','live-evaluation-summary.json'),'utf8'))
const ws=fs.readFileSync(path.join(base,'traces','fullstream-final-real-stories-20260929-ws-frames.jsonl'),'utf8').trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line))
const result={}
for(const [story,journeys] of Object.entries(report.journeys??{})){
 for(const mode of ['solo','multiplayer']){
  const room=journeys[mode]
  const state=room?.finalState??{}
  const frames=ws.filter(row=>row.frame?.roomId===room?.roomId)
  const types={}
  const messageRoles={}
  const patches={}
  for(const row of frames){
   const f=row.frame
   if(f.eventType) types[f.eventType]=(types[f.eventType]??0)+1
   if(f.payload?.message?.role) messageRoles[f.payload.message.role]=(messageRoles[f.payload.message.role]??0)+1
   for(const patch of f.payload?.patches??[]) patches[patch.path]=(patches[patch.path]??0)+1
   if(f.payload?.patch?.path) patches[f.payload.patch.path]=(patches[f.payload.patch.path]??0)+1
  }
  result[story+'-'+mode]={
   roomId:room?.roomId,
   actions:room?.actions?.length,
   finalPhase:room?.finalPhase,
   stateKeys:Object.keys(state),
   stateSummary:Object.fromEntries(Object.entries(state).filter(([key])=>!['messages','characters','clues','sceneHistory','inventory','relationship','eventLog'].includes(key))),
   clues:Array.isArray(state.clues)?state.clues.map(item=>typeof item==='string'?item:(item.id??item.clueId??item.title??item.name??Object.keys(item))):state.clues,
   scene:state.scene??state.currentScene??state.sceneId??null,
   ending:state.ending??null,
   wsFrameCount:frames.length,
   eventTypes:types,
   messageRoles,
   patchPaths:patches,
  }
 }
}
console.log(JSON.stringify(result,null,2))