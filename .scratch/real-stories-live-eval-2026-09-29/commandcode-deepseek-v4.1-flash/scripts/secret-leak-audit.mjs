import fs from 'node:fs'
import path from 'node:path'
const base=path.resolve(process.argv[2])
const configPath='F:/zcode-harness/appdata/.zcode/v2/config.json'
const config=JSON.parse(fs.readFileSync(configPath,'utf8'))
const provider=Object.values(config.provider??{}).find(p=>new URL(p?.options?.baseURL??p?.options?.baseUrl??'https://invalid.invalid').hostname==='api.commandcode.ai'&&p?.options?.apiKey)
if(!provider?.options?.apiKey)throw new Error('Provider key unavailable for internal leak audit')
const key=provider.options.apiKey
const roots=[path.join(base,'complete-real-story-evaluation-20260929'),path.join(base,'fullstream-live-evaluation'),path.join(base,'traces')]
let scanned=0
const findings=[]
for(const root of roots){
 const pending=[root]
 while(pending.length){
  const dir=pending.pop()
  for(const entry of fs.readdirSync(dir,{withFileTypes:true})){
   const file=path.join(dir,entry.name)
   if(entry.isDirectory())pending.push(file)
   else{scanned++;if(fs.readFileSync(file).includes(Buffer.from(key,'utf8')))findings.push(path.relative(base,file))}
  }
 }
}
console.log(JSON.stringify({scannedFiles:scanned,keyLeakCount:findings.length,filesWithPotentialKey:findings},null,2))