import { afterEach, expect, it, vi } from 'vitest'
import type { COCCharacterSheet } from '../../../../shared/types/character.js'
import type { KpToolDef } from '../../../../shared/tools/cocTools.js'
import { STORY_LOOKUP_TOOL_NAMES } from '../../../../shared/tools/storyLookupTools.js'
import type { ToolCallResult } from '../aiService.js'
import { createCharacterMutatorFactory } from '../../rule-engine/characterMutators.js'
import { register } from '../authService.js'
import { saveSettings } from '../settingsService.js'
import { buildRoomTurnMessages } from '../kpPromptService.js'
import { runKpTurn, type KpTurnDeps, type KpTurnHandlers } from '../kpTurnService.js'

afterEach(() => {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

const character = (hp = 8): COCCharacterSheet => ({
  playerName: '文霁', occupationId: 'doctor', occupationName: '医师',
  attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
  skills: { Art: 60, Listen: 60, 'First Aid': 60, Medicine: 60 },
  occupationSkillKeys: [], personalInterestKeys: [],
  derived: { hp, hpMax: 10, mp: 12, mpMax: 12, san: 60, sanMax: 99 },
})

type ProviderRequest = {
  stream?: boolean
  messages: { role: string; content: string; tool_call_id?: string }[]
  tools?: KpToolDef[]
}

type Reply = string | ToolCallResult[]
type TurnOptions = Partial<Pick<KpTurnDeps, 'allowedCharacterIds' | 'clueEvidence' | 'storyLookup'>> & {
  storyContext?: Record<string, unknown>
  system?: string
}

let fixtureUser = 0
const providerOrigin = 'https://kp-tool-contract.example.test'
const toolCall = (id: string, name: string, args: object): ToolCallResult => ({
  id, name, arguments: JSON.stringify(args),
})

async function play(text: string, characters: NonNullable<KpTurnDeps['characters']>, replies: Reply[], options: TurnOptions = {}) {
  vi.stubEnv('MOCK_AI', '0')
  vi.stubEnv('KP_WIRE_SAMPLING', '0')
  const { user } = await register('kp_contract_' + ++fixtureUser, 'fixture-password')
  saveSettings(user.id, { ai: {
    protocol: 'openai_chat', model: 'fixture', baseUrl: providerOrigin, apiKey: 'fixture-key',
  } })
  const requests: ProviderRequest[] = []
  const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
  const onError = vi.fn<KpTurnHandlers['onError']>()
  const onToolExecuted = vi.fn<NonNullable<KpTurnHandlers['onToolExecuted']>>()
  const cardsTouched: string[] = []
  const cluesAdded: { description: string; clueId?: string }[] = []
  vi.stubGlobal('fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init)
    expect(new URL(request.url).origin).toBe(providerOrigin)
    const body = await request.json() as ProviderRequest
    const reply = replies[requests.length]
    expect(reply).toBeDefined()
    requests.push(body)
    const delta = typeof reply === 'string' ? { content: reply } : {
      tool_calls: reply.map((call, index) => ({
        index, id: call.id, function: { name: call.name, arguments: call.arguments },
      })),
    }
    if (!body.stream) {
      return Response.json({ choices: [{ index: 0, message: delta }] })
    }
    return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n', {
      headers: { 'content-type': 'text/event-stream' },
    })
  })
  vi.spyOn(Math, 'random').mockReturnValue(0.095)
  await runKpTurn(user.id, {
    messages: [{ role: 'system', content: options.system ?? '你是守密人，本轮可使用角色技能。' }, { role: 'user', content: text }],
    storyContext: options.storyContext,
  }, {
    characters, activeCharacterId: 'actor',
    allowedCharacterIds: options.allowedCharacterIds ?? new Set(Object.keys(characters)),
    clueEvidence: options.clueEvidence, storyLookup: options.storyLookup,
    mutatorFactory: createCharacterMutatorFactory({
      resolveSheet: id => id ? characters[id] : null,
      onSheetMutated: id => { if (id) cardsTouched.push(id) },
      addClue: (description, clueId) => cluesAdded.push({ description, clueId }),
    }),
    handlers: { onChunk: () => {}, onEnd, onError, onToolExecuted },
  })
  expect(onError).not.toHaveBeenCalled()
  expect(onEnd).toHaveBeenCalledTimes(1)
  expect(requests).toHaveLength(replies.length)
  const executed = onToolExecuted.mock.calls.map(([result]) => result)
  return { requests, end: onEnd.mock.calls[0][0], cardsTouched, cluesAdded, executed }
}

it.each([
  { skillName: '其他语言', skillValue: 50, difficulty: 'regular', threshold: 50 },
  { skillName: '技艺', skillValue: 60, difficulty: 'hard', threshold: 30 },
  { skillName: '技艺', skillValue: 60, difficulty: 'extreme', threshold: 12 },
])('routes a single investigator through the $difficulty check with or without the explicit ID', async ({ threshold, ...args }) => {
  const resolve = (characterId: string | undefined) => play('我要做检定。', { actor: character() }, [
    [toolCall('check', 'skill_check', characterId ? { ...args, characterId } : args)],
    '规划结束。',
    '检定完成。',
  ])
  const explicit = await resolve('actor')
  const omitted = await resolve(undefined)
  for (const turn of [explicit, omitted]) {
    expect(turn.end.displayMessages).toMatchObject([{ result: { roll: 10, target: threshold } }])
  }
  expect(omitted.end.characterSheet).toEqual(explicit.end.characterSheet)
  expect(omitted.executed.map(({ name, resultSummary, success }) => ({ name, resultSummary, success })))
    .toEqual(explicit.executed.map(({ name, resultSummary, success }) => ({ name, resultSummary, success })))
  expect(omitted.requests[0].messages.filter(message => message.role === 'system').map(message => message.content).join('\n'))
    .toMatch(/文霁[^\n]*actor[\s\S]*当前行动者[^\n]*actor/)
  expect(omitted.end.content).toBe('检定完成。')
})

it('applies the same SAN loss with an omitted or explicit solo actor', async () => {
  const args = { currentSan: 60, successLoss: '1', failureLoss: '5' }
  const resolve = (who: object) => play('我看到恐怖景象。', { actor: character() }, [
    [toolCall('san', 'san_check', { ...args, ...who })],
    '规划结束。',
    '你稳住了心神。',
  ])
  for (const turn of [await resolve({}), await resolve({ characterId: 'actor' })]) {
    expect(turn.cardsTouched).toEqual(['actor', 'actor'])
    expect(turn.end.characterSheet).toMatchObject({ dailySanLoss: 1, derived: { san: 59 } })
    expect(turn.executed).toMatchObject([{ name: 'san_check', success: true }])
  }
})

it('permits an actor-only check with only one authorized actor in a larger roster', async () => {
  const { end, executed, requests } = await play('我要做检定。', { actor: character(), patient: character() }, [
    [toolCall('check', 'skill_check', { skillName: '技艺', skillValue: 60, difficulty: 'regular' })],
    '规划结束。',
    '检定完成。',
  ], { allowedCharacterIds: new Set(['actor']) })
  expect(requests[0].messages[0].content).toMatch(/本轮授权 characterId: actor\n/)
  expect(executed).toMatchObject([{ name: 'skill_check', success: true }])
  expect(end.displayMessages).toMatchObject([{ result: { roll: 10, target: 60 } }])
})

it('rejects the display name and an unknown ID before rolling or touching a solo card', async () => {
  const { end, executed, cardsTouched } = await play('我要做检定。', { actor: character() }, [
    [
      toolCall('display-name', 'skill_check', { skillName: '技艺', characterId: '文霁' }),
      toolCall('unknown-id', 'skill_check', { skillName: '技艺', characterId: 'unlisted' }),
    ],
    '规划结束。',
    '请确认行动者。',
  ])
  expect(executed.map(event => event.success)).toEqual([false, false])
  expect(end.displayMessages).toEqual([])
  expect(cardsTouched).toEqual([])
  expect(end.characterSheet).toEqual(character())
})

it('rejects ambiguous and unauthorized treatment targets before changing either same-name investigator', async () => {
  const actor = character(3)
  const patient = character(1)
  const { end, executed, cardsTouched } = await play('我检查伤势。', { actor, patient }, [
    [
      toolCall('omitted', 'first_aid', { success: true }),
      toolCall('display-name', 'medicine', { characterId: '文霁', success: true }),
      toolCall('unauthorized', 'medicine', { characterId: 'patient', success: true }),
    ],
    '规划结束。',
    '请明确治疗对象。',
  ], { allowedCharacterIds: new Set(['actor']) })
  expect(executed.map(event => event.success)).toEqual([false, false, false])
  expect(end.displayMessages).toEqual([])
  expect(cardsTouched).toEqual([])
  expect([actor.derived.hp, patient.derived.hp]).toEqual([3, 1])
})

it('keeps the healer and patient separate through a same-name, multi-check aid and medicine chain', async () => {
  const actor = character(7)
  const patient = { ...character(0), isDying: true, hasMajorWound: true }
  const { requests, end, executed } = await play('我要对 patient 做急救和医学检定。', { actor, patient }, [
    '',
    [
      toolCall('aid-check', 'skill_check', { characterId: 'actor', skillName: '急救', skillValue: 60 }),
      toolCall('medicine-check', 'skill_check', { characterId: 'actor', skillName: '医学', skillValue: 60 }),
    ],
    [
      toolCall('aid', 'first_aid', { characterId: 'patient', success: true }),
      toolCall('medicine', 'medicine', { characterId: 'patient', success: true }),
    ],
    '规划结束。',
    '受助者已经稳定。',
  ])
  const system = requests[0].messages.find(message => message.role === 'system')!.content
  expect(system).toMatch(/文霁[^\n]*actor/)
  expect(system).toMatch(/文霁[^\n]*patient/)
  expect(requests[1].messages.at(-1)?.content).toContain('请立即调用以下工具: skill_check')
  expect(executed.map(event => [event.name, event.args.characterId, event.success])).toEqual([
    ['skill_check', 'actor', true], ['skill_check', 'actor', true],
    ['first_aid', 'patient', true], ['medicine', 'patient', true],
  ])
  expect(actor.derived.hp).toBe(7)
  expect(patient).toMatchObject({ isDying: false, hasMajorWound: true, derived: { hp: 2 } })
  expect(end.content).toBe('受助者已经稳定。')
})

const contaminatedClue = '日记本中记载了1923年的神秘仪式'
const otherInventedExamples = ['昏暗的酒吧', '图书馆二楼', '死灵之书', '伊波恩之书']
const emptyPrompt = { storyName: '合成验收资料', scene: null, clues: [], messages: [], kpMemory: [], longTermSummary: '', characters: [] }

it.each([
  { workflow: 'rag', retrieval: 'unrelated' },
  { workflow: 'rag', retrieval: 'empty' },
  { workflow: 'rag', retrieval: 'degraded' },
  { workflow: 'dossier', retrieval: 'degraded' },
] as const)('keeps fictitious catalog facts out of $workflow provider schemas with $retrieval retrieval', async ({ workflow, retrieval }) => {
  const text = '我检查房间。'
  const knowledge = retrieval === 'unrelated' ? '桌上有一张空白纸片。' : ''
  const [system] = buildRoomTurnMessages(emptyPrompt, knowledge, text, {
    workflow, ...(workflow === 'dossier' ? { sceneBlock: knowledge } : {}),
    retrieval: {
      mode: workflow === 'rag' ? 'plain' : 'supplement',
      status: retrieval === 'unrelated' ? 'success' : retrieval,
      failureStage: retrieval === 'degraded' ? 'rerank' : null,
      degraded: retrieval === 'degraded', hasError: false, blocks: Number(!!knowledge), chars: knowledge.length,
      droppedSpoiler: 0, droppedOverlap: 0, droppedInvalidOffset: 0, droppedInvalidCitation: 0,
      droppedWrongStory: 0, droppedStale: 0, droppedDuplicate: 0, droppedUnauthorized: 0, droppedWrongScene: 0,
    },
  })
  const { requests } = await play(text, { actor: character() }, ['规划结束。', '现有信息不足以确认。'], {
    system: system.content,
    storyContext: { workflow },
    storyLookup: workflow === 'dossier' ? vi.fn(async () => ({ content: '' })) : undefined,
  })
  const request = requests[0]
  expect(request.tools).toHaveLength(24 + (workflow === 'dossier' ? STORY_LOOKUP_TOOL_NAMES.length : 0))
  expect(JSON.stringify(request.messages)).not.toContain('1923')
  for (const literal of [contaminatedClue, ...otherInventedExamples]) {
    expect(JSON.stringify(request.tools)).not.toContain(literal)
  }
})

it.each(['rag', 'dossier'])('rejects an invented grant in %s without changing clues or scene', async workflow => {
  const { end, executed, cluesAdded } = await play('我检查房间。', { actor: character() }, [
    [toolCall('unfounded', 'grant_clue', { description: contaminatedClue })],
    '规划结束。',
    '没有找到可以确认的新线索。',
  ], {
    storyContext: { workflow, sceneId: 'current' },
    clueEvidence: { disclosable: ['桌上只有一张空白纸片。'], withheld: [] },
  })
  expect(executed.map(event => event.success)).toEqual([false])
  expect(cluesAdded).toEqual([])
  expect(end.worldDeltas).toEqual({ cluesAdded: [] })
  expect(end.displayMessages).toEqual([])
  expect(end.content).toBe('没有找到可以确认的新线索。')
})

it('rejects an unverified clue ID even when its description comes from a verified raw source', async () => {
  const { executed, end, cluesAdded } = await play('我检查资料。', { actor: character() }, [
    [
      toolCall('invented-id', 'grant_clue', { description: contaminatedClue, clueId: 'invented' }),
      toolCall('wrong-id-type', 'grant_clue', { description: contaminatedClue, clueId: 0 }),
    ],
    '规划结束。',
    '这条资料的来源还需要确认。',
  ], { clueEvidence: { disclosable: [contaminatedClue], withheld: [] } })
  expect(executed.map(event => event.success)).toEqual([false, false])
  expect(cluesAdded).toEqual([])
  expect(end.worldDeltas).toEqual({ cluesAdded: [] })
})

it('still grants the same wording when the turn has verified public evidence', async () => {
  const { requests, end, cluesAdded } = await play('我检查资料。', { actor: character() }, [
    [toolCall('public', 'grant_clue', { description: contaminatedClue })],
    '规划结束。',
    contaminatedClue,
  ], {
    system: '可向玩家披露的原文：' + contaminatedClue,
    clueEvidence: { disclosable: [contaminatedClue], withheld: [] },
  })
  expect(requests.find(request => request.tools)?.messages[0].content).toContain(contaminatedClue)
  expect(cluesAdded).toEqual([{ description: contaminatedClue }])
  expect(end.worldDeltas.cluesAdded).toEqual(cluesAdded)
  expect(end.content).toBe(contaminatedClue)
})

it('filters out a provider tool call for a mundane action even when the clue text is verified', async () => {
  const { end, executed, cluesAdded } = await play('我只拿走自己的水杯。', { actor: character() }, [
    [
      toolCall('grant', 'grant_clue', { description: contaminatedClue }),
      toolCall('move', 'transition_scene', { sceneName: '另一个房间' }),
    ],
    '已按你本轮的决定保持当前状态。',
  ], { clueEvidence: { disclosable: [contaminatedClue], withheld: [] } })
  expect(executed).toEqual([])
  expect(cluesAdded).toEqual([])
  expect(end.worldDeltas).toEqual({ cluesAdded: [] })
})
