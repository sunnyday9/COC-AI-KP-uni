import fs from 'node:fs'
import path from 'node:path'
const base=path.resolve(process.argv[2])
const report=JSON.parse(fs.readFileSync(path.join(base,'fullstream-live-evaluation','reports','live-evaluation-summary.json'),'utf8'))
const rows=fs.readFileSync(path.join(base,'traces','fullstream-final-real-stories-20260929-ws-frames.jsonl'),'utf8').trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line))
const samples=rows.filter(row=>row.frame?.type==='room:event').slice(0,4).map(row=>({
  direction:row.direction,
  role:row.processRole,
  at:row.at,
  keys:Object.keys(row.frame??{}),
  frameType:row.frame?.type,
  roomId:row.frame?.roomId,
  payloadKeys:Object.keys(row.frame?.payload??{}),
  payloadType:row.frame?.payload?.type,
  eventType:row.frame?.payload?.event?.type,
  eventKeys:Object.keys(row.frame?.payload?.event??{}),
}))
const rooms={}
for(const [story,journeys] of Object.entries(report.journeys)){
 for(const mode of ['solo','multiplayer']){
  const roomId=journeys[mode]?.roomId
  const matched=rows.filter(row=>row.frame?.roomId===roomId)
  const kinds={}
  const eventTypes={}
  for(const row of matched){
   const f=row.frame
   kinds[f.type]=(kinds[f.type]??0)+1
   const typ=f.payload?.event?.type??f.payload?.type
   if(typ) eventTypes[typ]=(eventTypes[typ]??0)+1
  }
  rooms[story+'-'+mode]={roomId,matchedFrames:matched.length,kinds,eventTypes}
 }
}
const http=fs.readFileSync(path.join(base,'traces','fullstream-final-real-stories-20260929-http.jsonl'),'utf8').trim().split(/\r?\n/).filter(Boolean).map(line=>JSON.parse(line))
const provider=http.filter(row=>String(row.request?.url??'').includes('api.commandcode.ai'))
const toolCalls=[]
for(const row of provider){
 const body=row.response?.body
 if(!body?.stream) continue
 const acc=new Map()
 for(const event of body.events??[])for(const choice of event.choices??[])for(const call of choice.delta?.tool_calls??[]){
  const index=call.index??acc.size
  const item=acc.get(index)??{name:'',arguments:''}
  item.name+=call.function?.name??''
  item.arguments+=call.function?.arguments??''
  acc.set(index,item)
 }
 for(const item of acc.values())if(item.name){let args=item.arguments;try{args=JSON.parse(args)}catch{};toolCalls.push({at:row.at,name:item.name,args})}
}
console.log(JSON.stringify({
 sampleRoomEvents:samples,
 rooms,
 toolCalls:toolCalls.map(call=>({at:call.at,name:call.name,args:call.args})),
 providerStatusCounts:Object.fromEntries([...new Set(provider.map(row=>String(row.response?.status??'error')))].map(s=>[s,provider.filter(row=>String(row.response?.status??'error')===s).length])),
 traceErrors:http.filter(row=>row.error).map(row=>({at:row.at,role:row.processRole,url:row.request?.url,code:row.error.code,name:row.error.name,message:row.error.message})),
},null,2))