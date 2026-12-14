import fs from 'node:fs'
const p = 'server/src/services/kpPromptService.ts'
let s = fs.readFileSync(p, 'utf8')
const from = "  opts: { workflow?: StoryWorkflow; sceneBlock?: string } = {},"
const to = "  opts: { workflow?: StoryWorkflow; sceneBlock?: string; verifyBlock?: string } = {},"
const n = s.split(from).length - 1
s = s.split(from).join(to)
fs.writeFileSync(p, s)
console.log('replaced', n)
