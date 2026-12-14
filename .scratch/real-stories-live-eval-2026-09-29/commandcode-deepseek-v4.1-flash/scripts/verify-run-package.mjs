import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
const base=path.resolve(process.argv[2])
const run=path.join(base,'complete-real-story-evaluation-20260929','runs','fullstream-final-live-real-stories-20260929')
const manifest=JSON.parse(fs.readFileSync(path.join(run,'reports','trace-manifest.json'),'utf8'))
const report=JSON.parse(fs.readFileSync(path.join(run,'reports','live-evaluation-summary.json'),'utf8'))
const failures=[]
for(const item of manifest.files){
 const file=path.join(run,item.path)
 if(!fs.existsSync(file)){failures.push('missing:'+item.path);continue}
 const data=fs.readFileSync(file)
 if(data.length!==item.bytes)failures.push('size:'+item.path)
 const hash=crypto.createHash('sha256').update(data).digest('hex')
 if(hash!==item.sha256)failures.push('hash:'+item.path)
}
const journeys=Object.entries(report.journeys??{})
const actionCount=journeys.reduce((sum,[,modes])=>sum+(modes.solo?.actions?.length??0)+(modes.multiplayer?.actions?.length??0),0)
const convoFiles=fs.readdirSync(path.join(run,'conversations')).length
const httpRows=fs.readFileSync(path.join(run,'traces','provider-http-and-local-api.jsonl'),'utf8').trim().split(/\r?\n/).length
const wsRows=fs.readFileSync(path.join(run,'traces','websocket-frames.jsonl'),'utf8').trim().split(/\r?\n/).length
console.log(JSON.stringify({manifestEntries:manifest.files.length,manifestFileCount:manifest.fileCount,failures,runStatus:report.status,journeys:journeys.length,actions:actionCount,conversationFiles:convoFiles,httpRows,websocketRows:wsRows},null,2))
if(failures.length||report.status!=='passed'||journeys.length!==2||actionCount!==20||convoFiles!==8||httpRows!==177||wsRows!==422)process.exitCode=1