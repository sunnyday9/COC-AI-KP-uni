/**
 * kpTurnService — 服务端图内工具循环（Phase A2，架构方案 v2.0 D3）。
 *
 * 将原来客户端 kpSessionService.runKpAgentLoop 的多轮「invoke → 客户端执行工具
 * → 回传结果」循环整体下沉到服务端：
 *   - 图执行：复用 kpAgentService.buildInvokeLLM / getSharedGraph（图缓存命中，
 *     工具链不再每次重建图）；
 *   - 工具执行：复用 rule-engine（processToolCalls + buildToolContext），角色卡
 *     更新回调由本服务维护（sessionCharacter 快照）；
 *   - 一次 runKpTurn 调用内完成 ≤8 轮，LLM 工具结果不再经网络往返；
 *   - 工具结果摘要/截断策略原样保留（防长链劣化）。
 */
import { isKpChunkStreamEnabled, SHARED_ROOMS_ENABLED } from '../config.js'
import { KeeperPressureError, type KeeperExecution } from './kpAdmission.js'
import { getAiConfig, getSharedAiConfig } from './settingsService.js'
import { processToolCalls } from '../rule-engine/orchestrator.js'
import { resolveToolCharacter } from '../rule-engine/characterMutators.js'
import { buildToolContext } from '../rule-engine/toolContextFactory.js'
import { COC_KP_TOOLS } from '../../../shared/tools/cocTools.js'
import { STORY_LOOKUP_TOOLS, STORY_LOOKUP_TOOL_NAMES } from '../../../shared/tools/storyLookupTools.js'
import type { InvokeLLM, KpMessage, KpToolCall } from '../agent/kpGraph.js'
import type { COCCharacterSheet } from '../../../shared/types/character.js'
import type { Message } from '../../../shared/types/game.js'
import { logger } from '../utils/logging.js'
import { errorMessage } from '../utils/errors.js'
import { recordKpWireSample, recordNarrativeFallback, type KpWireSampleIteration, type KpWireSamplingMeta } from './wireSampleService.js'
import {
  buildTurnActionContract,
  formatActionContractPrompt,
  hashTurnState,
  TurnReceiptBuilder,
  type ReceiptWorldDelta,
  type TurnActionContract,
  type TurnOutcomeReceipt,
} from '../agent/turnContract.js'
import {
  buildNarrativeMessages,
  buildNarrativeRevisionMessages,
  buildSafeFallbackNarrative,
  validateNarrativeDraft,
  type NarrativeView,
  type NarrativeViolation,
} from '../agent/narrativeGate.js'
import {
  deriveRuleObligations,
  doesToolCallSatisfyObligation,
  finalizeUnsettledObligations,
  isFirstAidSkillName,
  reconcileObligationsWithReceipts,
  resolveFirstAidTarget,
  type RuleObligation,
} from '../agent/ruleObligations.js'
import { parseObjectArgs } from '../agent/kpToolHistory.js'
import type { StoryLookupHandler, TurnClueEvidence } from './turnKnowledge.js'
import { injectCharacterRoster } from './kpPromptService.js'
// 工具循环上限 + 结果回填/工具调用 wire 形态单源：离线 distill replay 直引同一实现（票 #75/#83）
import { MAX_TOOL_ITERATIONS, summarizeToolResult, toOpenAiToolCall, truncateToolResult } from './kpTurnWireShape.js'

/** 把角色花名册注入 messages 的 system 消息（B5）——实现随花名册块迁入 kpPromptService，此处再导出保持原导入面。 */
export { buildCharacterRosterPrompt, injectCharacterRoster } from './kpPromptService.js'

/** 服务端执行工具回调：角色卡更新通过 mutators 应用到 session 持有的快照。 */
export interface TurnCharacterMutators {
  updateCharacterHP(delta: number): void
  updateCharacterMP(delta: number): void
  updateCharacterSAN(delta: number): void
  updateCharacterLuck(delta: number): void
  updateCharacterPOW(delta: number): void
  addCharacterDailySanLoss(amount: number): void
  resetCharacterDailySanLoss(): void
  updateCharacterInsanityState(
    state: 'normal' | 'temporary' | 'indefinite' | 'permanent',
    phobias?: string[],
    manias?: string[],
  ): void
  setCharacterMajorWound(hasMajorWound: boolean): void
  setCharacterDying(isDying: boolean): void
  growCharacterSkill(skillId: string, newValue: number): void
  increaseCthulhuMythos(gain: number): void
  transitionToScene(sceneName: string): void
  addClue(description: string, clueId?: string): void
  endGame(ending: {
    outcome: string
    title: string
    summary: string
    epilogueOptions?: string[]
    keyFacts?: string[]
    keyTurnIds?: string[]
  }): void
  /** 生成消息/骰子展示 id。 */
  generateId(): string
}

export type NarrativeDeliveryStage = 'first_draft' | 'revised' | 'fallback'

export interface KpTurnDeliveryMeta {
  stage: NarrativeDeliveryStage
  attempts: number
  violations: readonly NarrativeViolation[]
  contract: TurnActionContract
  receipt: TurnOutcomeReceipt
  obligations: readonly RuleObligation[]
  fallbackUsed: boolean
  fallbackCount: number
}

export interface KpTurnHandlers {
  /** 流式叙事块（WS chunk 帧）。仅在最终叙事验收通过后下发。 */
  onChunk: (chunk: string) => void
  /** 工具执行事件（trace 帧/日志）。 */
  onToolExecuted?: (info: { name: string; args: Record<string, unknown>; resultSummary: string; success: boolean; durationMs: number }) => void
  /** 循环结束（end 帧）：content + 工具展示消息 + 执行过的工具调用 + 世界增量 + 更新后的角色卡 + 可选交付元数据。 */
  onEnd: (result: {
    content: string
    displayMessages: Message[]
    toolCalls: { id: string; name: string; arguments: string }[]
    /** 服务端工具执行产生的世界增量（线索/场景/结局），客户端据此对账。 */
    worldDeltas: {
      cluesAdded: { description: string; clueId?: string }[]
      sceneChanged?: string
      ending?: { outcome: string; title: string; summary: string; epilogueOptions?: string[]; keyFacts?: string[]; keyTurnIds?: string[] }
    }
    characterSheet: COCCharacterSheet | null
    delivery?: KpTurnDeliveryMeta
  }) => void
  onError: (error: string) => void
}

export interface KpTurnDeps {
  execution?: KeeperExecution
  preparedScript?: import('../agent/scriptContext.js').ScriptContext
  clueEvidence?: TurnClueEvidence
  /** 角色组（characterId → sheet；多人多卡，单人单卡） */
  characters: Record<string, COCCharacterSheet> | null
  /** Current actor and default for eligible tools. */
  activeCharacterId: string | null
  /** 变更应用器工厂（characterMutators.createCharacterMutatorFactory 产出——15 个变更语义的唯一实现） */
  mutatorFactory: (characterId: string | null) => TurnCharacterMutators
  /** Authorized investigator IDs for this turn, when restricted by the caller. */
  allowedCharacterIds?: Set<string>
  /** Optional map from merged-turn speaker header (e.g. account username) to bound characterId; null marks ambiguity. */
  speakerCharacterIds?: Record<string, string | null>
  /** wire 采样元数据（T1，spec #36「唯一新缝」）：提供且回合完整完成（图未中断、
   *  产生了最终叙事）时，把完整 wire 消息序列落库（见 wireSampleService）。 */
  sampling?: KpWireSamplingMeta
  /** dossier workflow（实验分支）：注入剧本档案查证函数。提供时查证工具
   *  (scene_list / scene_dossier / lexical_search) 在工具循环内特判执行，
   *  并把它们并入下发 LLM 的工具集。缺省 = rag workflow（无查证工具）。 */
  storyLookup?: StoryLookupHandler
  /** Guard each graph call and discard stale results if ownership changes mid-turn. */
  isOwnerCurrent?: () => boolean
  /** Preserve the player's action and retry it with the successor's AI identity. */
  onOwnerChanged?: () => void
  handlers: KpTurnHandlers
}

function getClueId(clue: unknown): string | undefined {
  if (typeof clue === 'string') return clue || undefined
  if (clue && typeof clue === 'object' && 'id' in clue && typeof clue.id === 'string' && clue.id) return clue.id
  return undefined
}

function getObtainedClueIds(storyContext: Record<string, unknown> | null | undefined): string[] {
  const openClues = storyContext?.openClues
  if (!Array.isArray(openClues)) return []
  const ids: string[] = []
  for (const clue of openClues) {
    const id = getClueId(clue)
    if (id) ids.push(id)
  }
  return ids
}

type StructuredTerminalEnding = {
  name?: unknown
  condition?: unknown
  outcome?: unknown
  relatedTruths?: unknown
}

const TERMINAL_COMPLETION_SIGNALS = [
  { phrase: /(?:真相大白|真相揭晓)/, metadata: /真相|揭晓|秘密/, outcome: 'victory' },
  { phrase: /(?:破坏|摧毁|阻止|终止)(?:了)?仪式/, metadata: /仪式/, outcome: 'victory' },
  { phrase: /(?:成功逃离|成功逃出|逃出生天)/, metadata: /逃离|逃出|逃生|脱出/, outcome: 'survival' },
  { phrase: /(?:团灭|全员死亡|调查员全灭)/, metadata: /团灭|全灭|全员死亡|调查员.{0,6}(?:死亡|阵亡)/, outcome: 'defeat' },
  { phrase: /(?:永久疯狂|永久性精神错乱|永久失去理智)/, metadata: /永久.{0,4}(?:疯狂|精神错乱|失去理智)/, outcome: 'defeat' },
  { phrase: /(?:结束冒险|冒险完结|故事结束|故事完结|调查结束|终止游戏|到此为止)/, metadata: /结束|完结|结局|终止|封存/, outcome: 'unknown' },
] as const

const ENDING_NEGATION_CORE = '(?:还没有|并没有|并未|尚未|仍未|还没|没能|未能|没有|不可能|无法|不能|没|未)'
const ENDING_COMPLETION_VERB = '(?:成功|完成|奏效|生效|达成|实现|做到|得手|得逞|见效|如愿|阻止|有结果)'
const ENDING_CONTRASTIVE_CONNECTOR = '(?:但是|然而|不过|可是|但|却)'
const ENDING_SUFFIX_ADVERB = '(?:还是|依然|仍然|最终|终究|仍|还)?'
const ENDING_POSSESSIVE_PREFIX = /^(?:于)?(?:我们|你们|他们|她们|它们|我|你|他|她|它|其|自己)的/
const ENDING_TAIL_BREAK = new RegExp(`(?:${ENDING_CONTRASTIVE_CONNECTOR}|然后|(?:而且|并|且)(?![被遭]))`)
const ENDING_SUFFIX_ADVERB_PREFIX = new RegExp(`^${ENDING_SUFFIX_ADVERB}\\s*`)
const CLAUSE_CONNECTOR_PREFIX = new RegExp(`^\\s*(?:${ENDING_CONTRASTIVE_CONNECTOR}|然后|而)${ENDING_SUFFIX_ADVERB}\\s*`)
const NEXT_SENTENCE_CONNECTOR_PREFIX = new RegExp(`^\\s*(?:${ENDING_CONTRASTIVE_CONNECTOR}|然后)${ENDING_SUFFIX_ADVERB}\\s*`)
const ENDING_NEGATION_PREDICATE_BODY = new RegExp(`^(?:${ENDING_NEGATION_CORE}(${ENDING_COMPLETION_VERB})|${ENDING_NEGATION_CORE}(?=$|\\s)|未果\\s*$|失败(了|收场了?|告终了?|过\\s*$|(?=$|\\s))|未遂(了|而终了?|(?=$|\\s)))`)
const PREMATURE_ENDING_PREFIX = new RegExp(`(?:没有成功|${ENDING_NEGATION_CORE}|从未|未曾|不曾|不|准备|打算|计划|尝试|试图|希望|想(?:要)?|要(?:去)?|必须|需要|如果|未完成)$`)
const CLAUSE_BARE_NEGATION = new RegExp(`^\\s*${ENDING_SUFFIX_ADVERB}\\s*(?:${ENDING_NEGATION_CORE}${ENDING_COMPLETION_VERB}|未果|失败(?:了|收场了?|告终了?|过)?|未遂(?:了|而终了?)?)\\s*$`)
const HYPOTHETICAL_ENDING_PREFIX = /(?:如果|假如|假设|假使|要是|倘若|万一|就算|即使|哪怕)/
const TERMINAL_CLAUSE_SEPARATORS = ['，', ',', '。', '.', '；', ';', '：', ':', '\n'] as const
const TERMINAL_CLAUSE_SPLIT = /[^，,；;：:。！？!?\r\n.]+|[，,；;：:。！？!?\r\n.]+/g
const QUESTION_ENDING_PREFIX = /(?:想知道|想问|请问|怎样|怎么|如何|是否|能否|能不能|可否|可不可以)[^，,。.;；：:\n]{0,8}$/
const QUESTION_ENDING_SUFFIX = /^(?:[^，,。.;；：:\n]{0,8}(?:需要|要满足|需要满足|必须满足|得满足|要|得|具备|满足)[^，,。.;；：:\n]{0,6}(?:什么|哪些|哪种|何种|条件|要求|办法|方法)|[^，,。.;；：:\n]{0,8}(?:吗|呢)(?:[?？])?)/

function getTerminalMatchClause(userText: string, start: number, end: number): { prefix: string; suffix: string } {
  let clauseStart = 0
  let clauseEnd = userText.length
  for (const separator of TERMINAL_CLAUSE_SEPARATORS) {
    const previous = userText.lastIndexOf(separator, start)
    const next = userText.indexOf(separator, end)
    if (previous >= 0) clauseStart = Math.max(clauseStart, previous + separator.length)
    if (next >= 0) clauseEnd = Math.min(clauseEnd, next)
  }
  return {
    prefix: userText.slice(clauseStart, start),
    suffix: userText.slice(end, clauseEnd),
  }
}

function isRelativeClauseTail(tail: string): boolean {
  if (ENDING_POSSESSIVE_PREFIX.test(tail)) return false
  const head = tail.split(ENDING_TAIL_BREAK)[0] ?? tail
  const cleaned = head.replace(/(?:我们|你们|他们|她们|它们|我|你|他|她|它|其|自己)的/g, '')
  return cleaned.includes('的')
}

function matchesEndingNegationPredicate(text: string): boolean {
  const match = ENDING_NEGATION_PREDICATE_BODY.exec(text)
  if (!match) return false
  const tail = text.slice(match[0].length)
  if (!tail) return true
  if (match[1] || match[2] === '了' || match[3] === '了') {
    return !isRelativeClauseTail(tail)
  }
  return true
}

function isNegatedAfterConnector(clause: string, connectorPrefix: RegExp): boolean {
  const match = connectorPrefix.exec(clause)
  return match !== null && matchesEndingNegationPredicate(clause.slice(match[0].length))
}

function isImmediateEndingNegation(clause: string): boolean {
  const trimmed = clause.trimStart()
  if (CLAUSE_CONNECTOR_PREFIX.test(trimmed)) {
    return isNegatedAfterConnector(trimmed, CLAUSE_CONNECTOR_PREFIX)
  }
  const withoutAdverb = trimmed.replace(ENDING_SUFFIX_ADVERB_PREFIX, '')
  if (/^(?:失败|未遂)/.test(withoutAdverb) && !isRelativeClauseTail(withoutAdverb.replace(/^(?:失败|未遂)(?:了|过)?/, ''))) {
    return true
  }
  return matchesEndingNegationPredicate(withoutAdverb)
}

function hasTrailingEndingNegation(tail: string): boolean {
  const sameSentence: string[] = []
  let nextSentence: string | null = null
  let inNextSentence = false
  let current = ''
  for (const token of tail.match(TERMINAL_CLAUSE_SPLIT) ?? []) {
    if (!/^[，,；;：:。！？!?\r\n.]+$/.test(token)) {
      current = token
      continue
    }
    if (inNextSentence) {
      nextSentence = current
      break
    }
    sameSentence.push(current)
    current = ''
    if (/[。！？!?\r\n.]/.test(token)) inNextSentence = true
  }
  if (!inNextSentence) sameSentence.push(current)
  else if (nextSentence === null) nextSentence = current || null

  if (sameSentence[0] && isImmediateEndingNegation(sameSentence[0])) return true
  for (let i = 1; i < sameSentence.length; i++) {
    const clause = sameSentence[i]!
    if (isNegatedAfterConnector(clause, CLAUSE_CONNECTOR_PREFIX) || CLAUSE_BARE_NEGATION.test(clause)) return true
  }
  return nextSentence !== null && isNegatedAfterConnector(nextSentence, NEXT_SENTENCE_CONNECTOR_PREFIX)
}

function findStructuredTerminalEnding(
  userText: string,
  rawEndings: unknown,
): { ending: StructuredTerminalEnding; outcome: string } | null {
  if (!userText || !Array.isArray(rawEndings)) return null
  const candidates: { ending: StructuredTerminalEnding; outcome: string }[] = []

  for (const rawEnding of rawEndings) {
    if (!rawEnding || typeof rawEnding !== 'object') continue
    const ending = rawEnding as StructuredTerminalEnding
    const metadata = [ending.name, ending.condition, ending.outcome]
      .filter((value): value is string => typeof value === 'string')
      .join(' ')
    if (!metadata) continue

    for (const signal of TERMINAL_COMPLETION_SIGNALS) {
      const match = signal.phrase.exec(userText)
      if (!match || !signal.metadata.test(metadata)) continue
      const matchEnd = match.index + match[0].length
      const { prefix, suffix } = getTerminalMatchClause(userText, match.index, matchEnd)
      if (
        PREMATURE_ENDING_PREFIX.test(prefix.slice(-14))
        || hasTrailingEndingNegation(userText.slice(matchEnd))
        || HYPOTHETICAL_ENDING_PREFIX.test(prefix)
        || QUESTION_ENDING_PREFIX.test(prefix)
        || QUESTION_ENDING_SUFFIX.test(suffix)
      ) continue
      candidates.push({ ending, outcome: signal.outcome })
    }
  }

  // Ambiguous metadata must not be guessed. A single story ending and outcome
  // must be supported by both the player's wording and the structured dossier.
  const unique = candidates.filter((candidate, index) =>
    candidates.findIndex((other) => other.ending === candidate.ending && other.outcome === candidate.outcome) === index,
  )
  return unique.length === 1 ? unique[0]! : null
}

function structuredEndGameCall(ending: StructuredTerminalEnding, outcome: string, id: string): KpToolCall | null {
  const title = typeof ending.name === 'string' && ending.name.trim() ? ending.name.trim() : '结局'
  const summary = typeof ending.outcome === 'string' && ending.outcome.trim()
    ? ending.outcome.trim()
    : typeof ending.condition === 'string' ? ending.condition.trim() : ''
  if (!summary) return null
  return {
    id,
    name: 'end_game',
    arguments: JSON.stringify({ outcome, title, summary, keyFacts: Array.isArray(ending.relatedTruths) ? ending.relatedTruths : [] }),
  }
}

function safeToolCallArguments(raw: string): string {
  try {
    const parsed = JSON.parse(raw) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? raw : '{}'
  } catch {
    return '{}'
  }
}

function loadKeeperAgent() {
  return Promise.all([import('../agent/kpGraph.js'), import('./kpAgentService.js')])
}

function loadKeeperStoryTools() {
  return Promise.all([import('../agent/scriptContext.js'), import('../agent/storyToolGate.js')])
}

/** Move the first module loads ahead of the short room leases in shared workers. */
export async function prepareKeeperRuntime(): Promise<void> {
  await Promise.all([loadKeeperAgent(), loadKeeperStoryTools(), import('./turnKnowledge.js')])
}

export async function runKpTurn(
  userId: number,
  body: { messages: unknown; storyContext?: Record<string, unknown> | null },
  turn: KpTurnDeps,
): Promise<void> {
  // Keep knowledge-only consumers independent of the graph and provider stack.
  const [{ invokeKPAgent }, kpAgentModule] = await loadKeeperAgent()
  const { buildInvokeLLM, normalizeMessages, getSharedGraph } = kpAgentModule
  if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
    turn.onOwnerChanged?.()
    return
  }
  let messages: KpMessage[]
  try {
    messages = normalizeMessages(body?.messages)
  } catch (err) {
    turn.handlers.onError(errorMessage(err))
    return
  }
  let scriptContext: Awaited<ReturnType<typeof import('../agent/scriptContext.js').loadScriptContext>> = null
  let resolveStoryToolCall: typeof import('../agent/storyToolGate.js').resolveStoryToolCall | null = null
  const scriptId = typeof body.storyContext?.scriptId === 'string' ? body.storyContext.scriptId : ''
  const storyOwnerId = Number.isSafeInteger(body.storyContext?.storyOwnerId) && Number(body.storyContext?.storyOwnerId) > 0
    ? Number(body.storyContext?.storyOwnerId)
    : userId
  if (scriptId) {
    try {
      const [scriptContextModule, storyToolGateModule] = await loadKeeperStoryTools()
      scriptContext = turn.preparedScript ?? await scriptContextModule.loadScriptContext(storyOwnerId, scriptId)
      if (!scriptContext && body.storyContext?.workflow === 'dossier') {
        throw new Error('Dossier story context is unavailable')
      }
      resolveStoryToolCall = storyToolGateModule.resolveStoryToolCall
    } catch (err) {
      if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
        turn.onOwnerChanged?.()
        return
      }
      logger.error('kp:story condition context unavailable; cancelling turn', { userId, storyOwnerId, scriptId, error: errorMessage(err) })
      turn.handlers.onError('Story condition context is unavailable; this turn was cancelled to prevent unchecked scene or clue changes.')
      return
    }
  }
  let graphStoryContext = turn.preparedScript
    ? { ...body.storyContext, preparedScript: turn.preparedScript }
    : body.storyContext ?? null
  const obtainedClueIds = getObtainedClueIds(body.storyContext)
  let currentSceneName = typeof body.storyContext?.sceneName === 'string'
    ? body.storyContext.sceneName
    : typeof body.storyContext?.sceneId === 'string' ? body.storyContext.sceneId : undefined
  const initialSceneName = currentSceneName
  messages = injectCharacterRoster(messages, turn.characters, turn)
  const latestPlayerText = [...messages].reverse().find((message) => message.role === 'user')?.content ?? ''
  const rawTerminalEndings = body.storyContext?.terminalEndings
  const hasStructuredTerminalMetadata = Array.isArray(rawTerminalEndings) && rawTerminalEndings.length > 0
  const terminalEnding = findStructuredTerminalEnding(latestPlayerText, rawTerminalEndings)
  const activeSheet = (turn.characters && turn.activeCharacterId ? turn.characters[turn.activeCharacterId] : null) ?? null
  if (messages.length === 0) {
    turn.handlers.onEnd({ content: '', displayMessages: [], toolCalls: [], worldDeltas: { cluesAdded: [] }, characterSheet: activeSheet })
    return
  }

  if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
    turn.onOwnerChanged?.()
    return
  }
  const ai = turn.execution?.ai ?? (SHARED_ROOMS_ENABLED ? await getSharedAiConfig(userId) : getAiConfig(userId))
  const invokeBase = buildInvokeLLM(userId, ai, {
    stream: true,
    // Raw provider chunks stay unemitted until settlement and final acceptance pass.
    execution: turn.execution,
    ...(turn.sampling?.roomId ? { sessionKey: `room:${turn.sampling.roomId}` } : {}),
    // dossier workflow: append story-lookup tools to the base COC tool set.
    tools: turn.storyLookup
      ? (COC_KP_TOOLS as unknown[]).concat(STORY_LOOKUP_TOOLS) as typeof COC_KP_TOOLS
      : undefined,
  })
  const invokeNarrativeBase = 'buildInvokeNarrative' in kpAgentModule
    && typeof kpAgentModule.buildInvokeNarrative === 'function'
    ? kpAgentModule.buildInvokeNarrative(userId, ai, {
        execution: turn.execution,
        ...(turn.sampling?.roomId ? { sessionKey: `room:${turn.sampling.roomId}` } : {}),
      })
    : async (revMsgs: KpMessage[]) => {
        const res = await invokeBase(revMsgs)
        return typeof res === 'string' ? res : (res?.content ?? '')
      }
  let providerPause: KeeperPressureError | undefined
  const invokeLLM: InvokeLLM = async (llmMessages) => {
    if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
      throw new Error('Room ownership changed during KP turn')
    }
    if (providerPause) throw providerPause
    try {
      return await invokeBase(llmMessages)
    } catch (error) {
      if (error instanceof KeeperPressureError) providerPause = error
      throw error
    }
  }

  let draftNarrative = ''
  let msgs: KpMessage[] = messages
  // wire 采样累积（T1）：初始消息 + 各工具循环轮的 assistant/tool 消息（与 msgs 追加同源）
  const wireInitialMessages: KpMessage[] = messages
  const wireIterations: KpWireSampleIteration[] = []
  let graphFailed = false
  let graphError = ''
  const allDisplayMessages: Message[] = []
  const executedToolCalls: { id: string; name: string; arguments: string }[] = []
  const worldDeltas: {
    cluesAdded: { description: string; clueId?: string }[]
    sceneChanged?: string
    ending?: { outcome: string; title: string; summary: string; epilogueOptions?: string[]; keyFacts?: string[]; keyTurnIds?: string[] }
  } = { cluesAdded: [] }
  const successfulChecks = new Set<string>()
  const turnId = `turn_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
  const actionContract = buildTurnActionContract({
    turnId,
    userText: latestPlayerText,
    characters: turn.characters,
    activeCharacterId: turn.activeCharacterId,
    allowedCharacterIds: turn.allowedCharacterIds,
    speakerCharacterIds: turn.speakerCharacterIds,
  })
  const actionContractPrompt = formatActionContractPrompt(actionContract)
  const snapshotClues = () => [
    ...obtainedClueIds.map((id) => ({ id, description: '' })),
    ...worldDeltas.cluesAdded.map((clue) => ({ id: clue.clueId ?? '', description: clue.description })),
  ]
  const currentStateSnapshot = () => ({
    characters: turn.characters,
    scene: currentSceneName ?? null,
    clues: snapshotClues(),
    ending: worldDeltas.ending ?? null,
  })
  const receiptBuilder = new TurnReceiptBuilder(actionContract, currentStateSnapshot())
  const refreshGraphStoryContext = () => {
    const base = graphStoryContext ?? {}
    graphStoryContext = {
      ...base,
      successfulChecks: [...successfulChecks],
      turnActionContractPrompt: actionContractPrompt,
    }
  }
  refreshGraphStoryContext()
  const disclosableTexts = new Set(turn.clueEvidence?.disclosable.filter(Boolean) ?? [])
  const disclosable = new Set(turn.clueEvidence?.disclosable.map((text) => text.trim()).filter(Boolean))
  const withheldTexts = new Set(turn.clueEvidence?.withheld.filter(Boolean) ?? [])
  const grantedDescriptionsThisTurn = new Set<string>()
  const rolledFirstAidActors = new Set<string>()
  const liveFirstAidObligations: Extract<RuleObligation, { kind: 'settle_first_aid' }>[] = []
  let turnObligations: RuleObligation[] = []
  let retryExhaustedObligations = false
  const generateId = (): string => `msg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`
  let pendingWorldDelta: ReceiptWorldDelta | undefined
  let lastResolvedCharacterId: string | null = null
  const createFirstAidObligationFromCheck = (toolCallId: string, skillName: string, success: boolean, isPush: boolean, roll?: number, threshold?: number, seq?: number): void => {
    const resolvedTarget = resolveFirstAidTarget(actionContract, turn.characters, turn.allowedCharacterIds, turn.activeCharacterId)
    if (isPush) {
      const supersededKeys = new Set<string>()
      for (let i = 0; i < turnObligations.length; i++) {
        const existing = turnObligations[i]!
        if (
          existing.kind === 'settle_first_aid'
          && !existing.expectedSuccess
          && !existing.settledByToolCallId
          && (existing.status === 'pending' || existing.status === 'unsettled')
        ) {
          turnObligations[i] = { ...existing, status: 'cancelled', reason: 'superseded_by_push_check' }
          supersededKeys.add(existing.idempotencyKey)
        }
      }
      for (let i = 0; i < liveFirstAidObligations.length; i++) {
        if (supersededKeys.has(liveFirstAidObligations[i]!.idempotencyKey)) {
          liveFirstAidObligations[i] = { ...liveFirstAidObligations[i]!, status: 'cancelled', reason: 'superseded_by_push_check' }
        }
      }
    }
    const target = resolvedTarget.target
    const targetKey = target.kind === 'character'
      ? target.characterId
      : target.kind === 'unauthorized'
        ? `unauth:${target.characterId}`
        : 'ambiguous'
    const careAction = actionContract.authorized.find((item) => item.expectedTools?.includes('first_aid'))
    const obl: Extract<RuleObligation, { kind: 'settle_first_aid' }> = {
      id: `obl_first_aid_${toolCallId}`,
      kind: 'settle_first_aid',
      actionId: careAction?.id ?? 'check_receipt',
      authorizedAction: careAction?.label ?? actionContract.effectiveText,
      target,
      prerequisite: {
        kind: 'skill_check_receipt',
        toolCallId,
        skillName,
        success,
        ...(roll !== undefined ? { roll } : {}),
        ...(threshold !== undefined ? { threshold } : {}),
        ...(seq !== undefined ? { seq } : {}),
      },
      requiredTool: 'first_aid',
      expectedSuccess: success,
      status: resolvedTarget.status,
      idempotencyKey: `settle_first_aid:${toolCallId}:${targetKey}`,
      ...(resolvedTarget.reason ? { reason: resolvedTarget.reason } : {}),
    }
    liveFirstAidObligations.push(obl)
    const merged = new Map<string, RuleObligation>()
    for (const item of turnObligations) merged.set(item.idempotencyKey, item)
    for (const item of liveFirstAidObligations) merged.set(item.idempotencyKey, item)
    turnObligations = [...merged.values()]
  }
  const refreshObligationsFromHistory = (graphObligations?: readonly RuleObligation[]) => {
    const derived = deriveRuleObligations({
      messages: msgs,
      contract: actionContract,
      scriptContext,
      scriptId: scriptId || undefined,
      readSceneName: initialSceneName,
      currentSceneName,
      obtainedClueIds,
      successfulChecks,
      characters: turn.characters,
      allowedCharacterIds: turn.allowedCharacterIds,
      activeCharacterId: turn.activeCharacterId,
    })
    const merged = new Map<string, RuleObligation>()
    for (const obl of turnObligations) merged.set(obl.idempotencyKey, obl)
    for (const obl of graphObligations ?? []) {
      const prior = merged.get(obl.idempotencyKey)
      if (prior && (prior.status === 'satisfied' || prior.status === 'cancelled' || prior.status === 'unsettled')) continue
      merged.set(obl.idempotencyKey, obl)
    }
    for (const obl of derived) {
      const prior = merged.get(obl.idempotencyKey)
      if (prior && (prior.status === 'satisfied' || prior.status === 'cancelled' || prior.status === 'unsettled')) continue
      merged.set(obl.idempotencyKey, obl)
    }
    for (const obl of liveFirstAidObligations) {
      const prior = merged.get(obl.idempotencyKey)
      if (prior && (prior.status === 'satisfied' || prior.status === 'unsettled')) continue
      if (obl.status === 'cancelled') {
        merged.set(obl.idempotencyKey, obl)
      } else if (!prior) {
        merged.set(obl.idempotencyKey, obl)
      }
    }
    turnObligations = reconcileObligationsWithReceipts([...merged.values()], receiptBuilder.getEntries())
  }
  const checkRuleGuard = (tc: KpToolCall, remainingCallsInBatch: readonly KpToolCall[] = []): string | null => {
    const args = parseObjectArgs(tc.arguments) ?? {}
    if (tc.name === 'grant_clue') {
      const requestedId = typeof args.clueId === 'string' ? args.clueId.trim() : ''
      const description = typeof args.description === 'string' ? args.description.trim() : ''
      if (requestedId && obtainedClueIds.includes(requestedId)) {
        return `duplicate clue grant: clue "${requestedId}" has already been obtained`
      }
      if (description && grantedDescriptionsThisTurn.has(description)) {
        return 'duplicate clue grant: this clue was already granted during this turn'
      }
      const pendingClueObls = turnObligations.filter(
        (obl): obl is Extract<RuleObligation, { kind: 'grant_public_clue' }> =>
          obl.kind === 'grant_public_clue' && (obl.status === 'pending' || obl.status === 'unsettled'),
      )
      if (pendingClueObls.length > 0 && !pendingClueObls.some((obl) => doesToolCallSatisfyObligation(obl, tc))) {
        return `grant_clue does not match the pending public clue obligation (${pendingClueObls.map((o) => o.target.clueId).join(', ')})`
      }
    }
    if (tc.name === 'skill_check' && isFirstAidSkillName(args.skillName) && args.isPush !== true) {
      try {
        const { characterId } = resolveToolCharacter(turn, tc.name, args)
        if (characterId && rolledFirstAidActors.has(characterId)) {
          return 'First Aid check already rolled this turn; settle first_aid instead of re-rolling'
        }
      } catch {
        // Invalid character errors are handled by resolveToolCharacter in processToolCalls.
      }
    }
    if (tc.name === 'first_aid') {
      const hasLaterFirstAidCheck = remainingCallsInBatch.some((later) => {
        if (later.name !== 'skill_check') return false
        const laterArgs = parseObjectArgs(later.arguments)
        return isFirstAidSkillName(laterArgs?.skillName)
      })
      if (hasLaterFirstAidCheck) {
        return 'execute and settle the First Aid skill_check before calling first_aid'
      }
      const activeFirstAidObls = turnObligations.filter(
        (obl): obl is Extract<RuleObligation, { kind: 'settle_first_aid' }> =>
          obl.kind === 'settle_first_aid' && obl.status !== 'cancelled',
      )
      if (activeFirstAidObls.length === 0) return null
      let resolvedId: string | null = null
      try {
        resolvedId = resolveToolCharacter(turn, tc.name, args).characterId
      } catch {
        return null
      }
      if (!resolvedId) return 'first_aid target is ambiguous; clarify which investigator to treat before calling first_aid'
      const pending = activeFirstAidObls.filter((obl) => obl.status === 'pending')
      if (pending.length === 0) {
        const blocked = activeFirstAidObls.find(
          (obl) => obl.status === 'blocked_ambiguous_target' || obl.status === 'blocked_unauthorized_target',
        )
        if (blocked?.status === 'blocked_ambiguous_target') {
          return 'first_aid target is ambiguous; clarify which investigator to treat before calling first_aid'
        }
        if (blocked?.status === 'blocked_unauthorized_target') {
          return 'first_aid target is not authorized for this turn'
        }
        return 'first_aid has already been settled for this check; do not apply it twice'
      }
      const requestedSuccess = args.success !== false
      const matched = pending.find(
        (obl) => obl.target.kind === 'character' && obl.target.characterId === resolvedId,
      )
      if (!matched) {
        return 'first_aid target does not match the resolved First Aid obligation target'
      }
      if (requestedSuccess !== matched.expectedSuccess) {
        return `first_aid success (${String(requestedSuccess)}) must match the settled skill_check result (${String(matched.expectedSuccess)})`
      }
    }
    return null
  }
  const contextForTool = (name: string, args: Record<string, unknown>) => {
    const { characterId, characterSheet } = resolveToolCharacter(turn, name, args)
    lastResolvedCharacterId = characterId
    const mutators = turn.mutatorFactory(characterId)
    return buildToolContext({
      ...mutators,
      characterSheet,
      generateId,
      addClue: (description, clueId) => {
        worldDeltas.cluesAdded.push({ description, clueId })
        pendingWorldDelta = { ...(pendingWorldDelta ?? {}), clueAdded: { description, clueId } }
        if (description) {
          disclosableTexts.add(description)
          const trimmed = description.trim()
          if (trimmed) {
            disclosable.add(trimmed)
            grantedDescriptionsThisTurn.add(trimmed)
          }
        }
        if (clueId && !obtainedClueIds.includes(clueId)) {
          obtainedClueIds.push(clueId)
          if (graphStoryContext) {
            const openClues = Array.isArray(graphStoryContext.openClues) ? [...graphStoryContext.openClues] : []
            if (!openClues.some((clue) => getClueId(clue) === clueId)) {
              openClues.push(clueId)
              graphStoryContext = { ...graphStoryContext, openClues }
            }
          }
        }
        mutators.addClue(description, clueId)
      },
      transitionToScene: (sceneName) => {
        if (sceneName !== currentSceneName) {
          successfulChecks.clear()
          disclosable.clear()
          disclosableTexts.clear()
        }
        worldDeltas.sceneChanged = sceneName
        pendingWorldDelta = { ...(pendingWorldDelta ?? {}), sceneChanged: sceneName }
        currentSceneName = sceneName
        if (graphStoryContext) {
          graphStoryContext = { ...graphStoryContext, sceneId: sceneName, sceneName }
        }
        refreshGraphStoryContext()
        mutators.transitionToScene(sceneName)
      },
      endGame: (ending) => {
        mutators.endGame(ending)
        worldDeltas.ending = ending
        pendingWorldDelta = { ...(pendingWorldDelta ?? {}), ending: { outcome: ending.outcome, title: ending.title, summary: ending.summary } }
      },
      resolveNarrativeToolCall: (toolName, params) => {
        const scripted = scriptContext && resolveStoryToolCall
          ? resolveStoryToolCall(toolName, params, scriptContext, obtainedClueIds, currentSceneName, successfulChecks)
          : null
        if (scripted || toolName !== 'grant_clue') return scripted
        const description = typeof params.description === 'string' ? params.description.trim() : ''
        const withoutId = params.clueId === undefined || params.clueId === ''
        if (description && withoutId && disclosable.has(description)) return null
        return { error: 'Story condition blocks this clue grant: the cited evidence has no verified disclosure authorization. Use a verified clue ID or quote an eligible source exactly.' }
      },
    })
  }
  let ownerChangeHandled = false
  const recoverForOwnerChange = (): void => {
    if (ownerChangeHandled) return
    ownerChangeHandled = true
    turn.onOwnerChanged?.()
  }

  for (let loop = 0; loop < MAX_TOOL_ITERATIONS; loop++) {
    if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
      recoverForOwnerChange()
      return
    }
    refreshGraphStoryContext()
    let r: Awaited<ReturnType<typeof invokeKPAgent>>
    try {
      // 非流式工具链复用当前回合的图实例；流式保留逐次构建。
      r = await invokeKPAgent(
        msgs,
        invokeLLM,
        graphStoryContext,
        userId,
        await getSharedGraph(invokeLLM, userId, isKpChunkStreamEnabled()),
        (name, args) => resolveToolCharacter(turn, name, args).characterId,
        (id) => {
          const sheet = turn.characters?.[id]
          return sheet && { sanAfter: sheet.derived.san, dailySanLoss: sheet.dailySanLoss ?? 0, intValue: sheet.attributes.int }
        },
        {
          actionContract,
          readSceneName: initialSceneName,
          characters: turn.characters,
          activeCharacterId: turn.activeCharacterId,
          allowedCharacterIds: turn.allowedCharacterIds,
          speakerCharacterIds: turn.speakerCharacterIds,
        },
      )
    } catch (err) {
      if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
        recoverForOwnerChange()
        return
      }
      turn.execution?.signal.throwIfAborted()
      if (providerPause) throw providerPause
      if (turn.execution) logger.warn('kp:turn graph iteration failed', { loop })
      else logger.warn('kp:turn graph iteration failed', { userId, loop, error: errorMessage(err) })
      graphError = turn.execution ? 'Keeper provider request failed' : errorMessage(err)
      graphFailed = true
      break
    }
    if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
      // The dispatched request cannot be recalled, but its stale narrative and
      // tool calls must not be applied after ownership has transferred.
      recoverForOwnerChange()
      return
    }
    turn.execution?.signal.throwIfAborted()
    if (providerPause) throw providerPause
    const iterFinal = r?.content || ''
    refreshObligationsFromHistory(r?.obligations)
    if ((r?.obligations ?? []).some((obl) => obl.status === 'unsettled' && obl.reason === 'retry_exhausted')) {
      retryExhaustedObligations = true
    }
    const toolCalls = ((r?.toolCalls ?? []) as KpToolCall[]).filter(
      (call) => !hasStructuredTerminalMetadata || call.name !== 'end_game',
    )
    if (terminalEnding) {
      const endCall = structuredEndGameCall(terminalEnding.ending, terminalEnding.outcome, `terminal_${Date.now()}_${loop}`)
      if (endCall) toolCalls.push(endCall)
    }
    // A terminal tool ends this turn. Keep one end_game call and run it last so
    // tool calls returned alongside it cannot execute after the game is ended.
    const endGameCall = toolCalls.find((call) => call.name === 'end_game')
    const endsTurn = endGameCall !== undefined
    if (endGameCall) {
      const otherCalls = toolCalls.filter((call) => call.name !== 'end_game')
      toolCalls.splice(0, toolCalls.length, ...otherCalls, endGameCall)
    }
    // Rule planning stops here; player-visible prose is generated separately by a tool-free narrative call.
    if (toolCalls.length === 0) {
      break
    }

    const results: { role: 'tool'; tool_call_id: string; content: string }[] = []
    const iterDisplay: Message[] = []
    for (let tcIndex = 0; tcIndex < toolCalls.length; tcIndex++) {
      const tc = toolCalls[tcIndex]!
      if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
        recoverForOwnerChange()
        return
      }
      const prevHash = hashTurnState(currentStateSnapshot())
      pendingWorldDelta = undefined
      lastResolvedCharacterId = null
      // dossier workflow 查证工具：只读、不进 rule-engine（同步 handler 无异步缝），
      // 由注入的 storyLookup 特判执行（结果同样经摘要+截断回填）。
      if (turn.storyLookup && STORY_LOOKUP_TOOL_NAMES.indexOf(tc.name) >= 0) {
        try {
          const args = JSON.parse(tc.arguments || '{}') as Record<string, unknown>
          const res = await turn.storyLookup(tc.name, args)
          if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
            recoverForOwnerChange()
            return
          }
          for (const text of res.withheldEvidence ?? []) {
            withheldTexts.add(text)
          }
          receiptBuilder.record({
            toolCallId: tc.id,
            toolName: tc.name,
            characterId: null,
            rawArguments: tc.arguments,
            content: res.content,
            previousStateHash: prevHash,
            nextStateHash: prevHash,
          })
          results.push({ role: 'tool', tool_call_id: tc.id, content: res.content })
        } catch (e) {
          const msg = `error: ${e instanceof Error ? e.message : String(e)}`
          receiptBuilder.record({
            toolCallId: tc.id,
            toolName: tc.name,
            characterId: null,
            rawArguments: tc.arguments,
            content: msg,
            previousStateHash: prevHash,
            nextStateHash: prevHash,
          })
          results.push({ role: 'tool', tool_call_id: tc.id, content: msg })
        }
        continue
      }
      const guardError = checkRuleGuard(tc, toolCalls.slice(tcIndex + 1))
      if (guardError) {
        const msg = `error: ${guardError}`
        turn.handlers.onToolExecuted?.({
          name: tc.name,
          args: parseObjectArgs(tc.arguments) ?? {},
          resultSummary: msg.slice(0, 300),
          success: false,
          durationMs: 0,
        })
        receiptBuilder.record({
          toolCallId: tc.id,
          toolName: tc.name,
          characterId: lastResolvedCharacterId,
          rawArguments: tc.arguments,
          content: msg,
          previousStateHash: prevHash,
          nextStateHash: prevHash,
        })
        results.push({ role: 'tool', tool_call_id: tc.id, content: msg })
        continue
      }
      const { toolResults: tr, displayMessages: dm } = processToolCalls([tc], contextForTool, {
        onToolExecuted: turn.handlers.onToolExecuted,
      })
      const content = tr[0]?.content ?? ''
      let checkData: { success?: unknown; skillName?: unknown; isPush?: unknown; roll?: unknown; threshold?: unknown } | null = null
      if (tc.name === 'skill_check' && content.startsWith('{')) {
        try {
          checkData = JSON.parse(content) as { success?: unknown; skillName?: unknown; isPush?: unknown; roll?: unknown; threshold?: unknown }
          if (checkData.success === true && typeof checkData.skillName === 'string' && checkData.skillName) {
            successfulChecks.add(checkData.skillName)
          }
          if (typeof checkData.skillName === 'string' && isFirstAidSkillName(checkData.skillName) && typeof checkData.success === 'boolean' && lastResolvedCharacterId) {
            rolledFirstAidActors.add(lastResolvedCharacterId)
          }
        } catch {
          // Malformed check output never unlocks conditional clues.
        }
      }
      const recordedEntry = receiptBuilder.record({
        toolCallId: tc.id,
        toolName: tc.name,
        characterId: lastResolvedCharacterId,
        rawArguments: tc.arguments,
        content,
        previousStateHash: prevHash,
        nextStateHash: hashTurnState(currentStateSnapshot()),
        worldDelta: pendingWorldDelta,
      })
      if (recordedEntry.accepted && tc.name === 'skill_check' && checkData && typeof checkData.skillName === 'string' && isFirstAidSkillName(checkData.skillName) && typeof checkData.success === 'boolean') {
        const parsedArgs = parseObjectArgs(tc.arguments)
        createFirstAidObligationFromCheck(
          tc.id,
          checkData.skillName,
          checkData.success,
          checkData.isPush === true || parsedArgs?.isPush === true,
          typeof checkData.roll === 'number' ? checkData.roll : undefined,
          typeof checkData.threshold === 'number' ? checkData.threshold : undefined,
          recordedEntry.seq,
        )
      }
      turnObligations = reconcileObligationsWithReceipts(turnObligations, receiptBuilder.getEntries())
      results.push(...tr)
      iterDisplay.push(...dm)
    }
    const toolResults = results
    const displayMessages = iterDisplay
    allDisplayMessages.push(...displayMessages)

    // wire 采样：回填进会话的 tool 消息与追加进 msgs 的完全同源（摘要+截断 = LLM 实际看到的 wire）
    const wireToolMessages = toolResults.map((tr) => ({
      ...tr,
      content: summarizeToolResult(tr.content) + truncateToolResult(tr.content),
    }))
    const rawToolCalls = toolCalls.map((t) => ({ id: t.id, name: t.name, arguments: t.arguments }))
    wireIterations.push({
      assistantContent: iterFinal,
      toolCalls: rawToolCalls,
      toolResults: wireToolMessages,
    })
    executedToolCalls.push(...rawToolCalls)
    msgs = [
      ...msgs,
      {
        role: 'assistant',
        content: iterFinal,
        tool_calls: toolCalls.map((call) => {
          const openAiCall = toOpenAiToolCall(call)
          return {
            ...openAiCall,
            function: {
              ...openAiCall.function,
              arguments: safeToolCallArguments(openAiCall.function.arguments),
            },
            ...(call._thoughtSignature ? { _thoughtSignature: call._thoughtSignature } : {}),
          }
        }),
      },
      ...wireToolMessages,
    ]
    // Invalid end_game arguments (for example, a missing summary) produce an
    // error tool result without an ending delta; let the model recover once.
    if (endsTurn && worldDeltas.ending) {
      break
    }
    refreshObligationsFromHistory()
  }

  if (graphFailed) {
    turn.handlers.onError(graphError || 'KP turn failed')
    return
  }

  refreshObligationsFromHistory()
  const finalObligations = finalizeUnsettledObligations(
    reconcileObligationsWithReceipts(turnObligations, receiptBuilder.getEntries()),
    retryExhaustedObligations ? 'retry_exhausted' : 'missing_rule_call',
  )
  const receipt = receiptBuilder.build(currentStateSnapshot(), successfulChecks, worldDeltas, finalObligations)
  const restrictedList = [...withheldTexts]
  if (scriptContext) {
    const obtainedSet = new Set(obtainedClueIds)
    for (const clue of scriptContext.clues) {
      if (!obtainedSet.has(clue.id) && clue.description) {
        restrictedList.push(clue.description)
      }
    }
  }
  for (const item of turn.clueEvidence?.items ?? []) {
    if (item.status === 'kp_only' || item.status === 'future') restrictedList.push(item.text)
  }
  const authorizedList = [...disclosableTexts]
  const narrativeView: NarrativeView = {
    contract: receipt.actionContract,
    receipt,
    obligations: finalObligations,
    authorizedDisclosable: authorizedList,
    restrictedTexts: restrictedList,
    retrievalStatus: turn.clueEvidence?.retrievalStatus,
    knownSceneNames: scriptContext?.scenes.map((scene) => scene.name) ?? [],
    currentScene: currentSceneName ?? null,
    // Do not feed raw conversation history or system prose into grounding.
    priorContextTexts: [],
    characters: turn.characters,
  }

  let deliveryStage: NarrativeDeliveryStage = 'first_draft'
  let attempts = 0
  let finalContent = ''
  let violations: NarrativeViolation[] = []
  let fallbackReason = ''

  if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
    recoverForOwnerChange()
    return
  }
  attempts = 1
  let firstValidation: ReturnType<typeof validateNarrativeDraft> | null = null
  try {
    draftNarrative = await invokeNarrativeBase(buildNarrativeMessages(narrativeView))
    if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
      recoverForOwnerChange()
      return
    }
    turn.execution?.signal.throwIfAborted()
    firstValidation = validateNarrativeDraft(draftNarrative, narrativeView)
    if (firstValidation.accepted) {
      finalContent = draftNarrative.trim()
      deliveryStage = 'first_draft'
      violations = []
    } else {
      violations = firstValidation.violations
    }
  } catch (err) {
    if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
      recoverForOwnerChange()
      return
    }
    turn.execution?.signal.throwIfAborted()
    if (err instanceof KeeperPressureError) throw err
    finalContent = buildSafeFallbackNarrative(narrativeView)
    deliveryStage = 'fallback'
    fallbackReason = 'first_narrative_error'
  }

  if (deliveryStage !== 'fallback' && firstValidation && !firstValidation.accepted) {
    if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
      recoverForOwnerChange()
      return
    }
    const revisionMessages = buildNarrativeRevisionMessages(narrativeView, firstValidation.violations)
    attempts = 2
    try {
      const revised = await invokeNarrativeBase(revisionMessages)
      if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
        recoverForOwnerChange()
        return
      }
      turn.execution?.signal.throwIfAborted()
      const revisedCheck = validateNarrativeDraft(revised, narrativeView)
      if (revisedCheck.accepted) {
        finalContent = revised.trim()
        deliveryStage = 'revised'
        violations = []
      } else {
        finalContent = buildSafeFallbackNarrative(narrativeView)
        deliveryStage = 'fallback'
        violations = revisedCheck.violations
        fallbackReason = 'revision_rejected'
      }
    } catch (err) {
      if (turn.isOwnerCurrent && !turn.isOwnerCurrent()) {
        recoverForOwnerChange()
        return
      }
      turn.execution?.signal.throwIfAborted()
      if (err instanceof KeeperPressureError) throw err
      finalContent = buildSafeFallbackNarrative(narrativeView)
      deliveryStage = 'fallback'
      fallbackReason = 'revision_error'
    }
  }

  if (finalContent) turn.handlers.onChunk(finalContent)

  let fallbackCount = 0
  if (deliveryStage === 'fallback') {
    const counts = recordNarrativeFallback({
      roomId: turn.sampling?.roomId ?? '__direct__',
      ownerId: userId,
      storyId: turn.sampling?.storyId ?? (scriptId || null),
      reason: fallbackReason || 'validation_failed',
      violations: violations.map((v) => v.code),
    })
    fallbackCount = counts.roomCount
  } else if (turn.sampling) {
    // wire 采样收口（T1）：只收已验收的模型首稿/修正稿；fallback 兜底文本不进 SFT 语料。
    // recordKpWireSample 内部处理开关/MOCK_AI gate，且绝不抛错（采样不影响回合）。
    recordKpWireSample({
      roomId: turn.sampling.roomId,
      ownerId: userId,
      storyId: turn.sampling.storyId,
      ragContext: turn.sampling.ragContext,
      initialMessages: wireInitialMessages,
      iterations: wireIterations,
      finalContent,
    })
  }
  const delivery: KpTurnDeliveryMeta = {
    stage: deliveryStage,
    attempts,
    violations,
    contract: receipt.actionContract,
    receipt,
    obligations: finalObligations,
    fallbackUsed: deliveryStage === 'fallback',
    fallbackCount,
  }
  turn.handlers.onEnd({
    content: finalContent,
    displayMessages: allDisplayMessages,
    toolCalls: executedToolCalls,
    worldDeltas,
    characterSheet: activeSheet,
    delivery,
  })
}
