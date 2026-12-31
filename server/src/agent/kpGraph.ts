/**
 * COC KP AI Agent — Enhanced LangGraph Workflow (ReAct + Validation)
 *
 * Architecture:
 *   analyzeInput → planTools → generate → validate ──→ END
 *                                            ↓ (missing tools)
 *                                       forceTools ──→ validate (max 1 retry)
 *
 * Improvements over simple linear flow:
 *  1. Explicit tool planning based on classified intent
 *  2. Text-simulation detection (catches KP faking dice/HP in prose)
 *  3. Force-retry node: tool-only LLM call when validation fails
 *  4. Tool-continuation awareness (multi-turn tool chains)
 *  5. Conditional edges for retry loop with max-retry guard
 *
 * Migrated line-by-line from
 * `original/ai-trpg-web/electron/agent/kpGraph.mjs` (Task 3).
 * State-machine topology, intent constants and prompt texts are preserved
 * verbatim; only type annotations were added. Known quirks/bugs of the
 * original are intentionally kept (see task-3-report.md).
 */
import { StateGraph, Annotation, START, END, type Runtime } from '@langchain/langgraph'
import {
  cleanTextSimulation,
  coversRequiredTools,
  hasTextSimulation,
  TOOL_EQUIVALENTS,
} from '../../../shared/tools/kpValidation.js'
import {
  findScene,
  getAvailableClues,
  getBlockedClues,
  getSceneNpcs,
  loadScriptContext,
  sceneUnlocked,
} from './scriptContext.js'
import { detectEndgameIntent, resolvePlayerAction, type ActionResolutionSource, type PlayerActionResolution } from './kpIntent.js'
import { combatFollowUps, pendingInsanity, type InsanityCheck, type ReadSanity, type ResolveTarget } from './kpToolHistory.js'
import {
  deriveRuleObligations,
  doesToolCallSatisfyObligation,
  finalizeUnsettledObligations,
  formatObligationPrompt,
  unsatisfiedPendingObligations,
  type RuleObligation,
} from './ruleObligations.js'
import { buildTurnActionContract, type TurnActionContract } from './turnContract.js'
import type { COCCharacterSheet } from '../../../shared/types/character.js'

export { extractSanStateFromHistory, parseToolResultContent, shouldTriggerInsanity, type SanState } from './kpToolHistory.js'
import { logger } from '../utils/logging.js'

// Preserve the graph module's public exports for existing callers/tests while
// keeping the implementation in a dependency-free leaf.
export { classifyIntentByRules, COMBAT_SKILLS } from './kpIntent.js'

/* ================================================================== */
/*  Types (annotations only — no behavior change)                      */
/* ================================================================== */

export interface KpMessage {
  role: string
  content: string
  tool_calls?: {
    id?: string
    function?: { name?: string; arguments?: unknown }
    _thoughtSignature?: unknown
  }[]
  tool_call_id?: string
}

export interface KpToolCall {
  id: string
  name: string
  arguments: string
  _thoughtSignature?: string
}

export type InvokeLLMResult = string | { content?: string; toolCalls?: KpToolCall[] }

/** The LLM function injected by the caller (kpAgentService builds it). */
export type InvokeLLM = (msgs: KpMessage[]) => Promise<InvokeLLMResult>

export interface KpRuleContext {
  actionContract?: TurnActionContract
  readSceneName?: string
  characters?: Record<string, COCCharacterSheet> | null
  activeCharacterId?: string | null
  allowedCharacterIds?: ReadonlySet<string>
  speakerCharacterIds?: Readonly<Record<string, string | null>>
}

const KPContext = Annotation.Root({
  readSanity: Annotation<ReadSanity | undefined>(),
  resolveTarget: Annotation<ResolveTarget | undefined>(),
  actionContract: Annotation<TurnActionContract | undefined>(),
  readSceneName: Annotation<string | undefined>(),
  characters: Annotation<Record<string, COCCharacterSheet> | null | undefined>(),
  activeCharacterId: Annotation<string | null | undefined>(),
  allowedCharacterIds: Annotation<ReadonlySet<string> | undefined>(),
  speakerCharacterIds: Annotation<Readonly<Record<string, string | null>> | undefined>(),
})

export interface KpTraceEvent {
  span: string
  type: string
  data: Record<string, unknown>
}

export interface KpGraphResult {
  content: string
  toolCalls?: KpToolCall[]
  obligations?: RuleObligation[]
  _traceEvents?: KpTraceEvent[]
}

/* ================================================================== */
/*  State                                                              */
/* ================================================================== */

const KPState = Annotation.Root({
  insanityChecks:      Annotation<InsanityCheck[]>({ reducer: (_, r) => r, default: () => [] }),
  messages:            Annotation<KpMessage[]>({ reducer: (_, r: unknown) => (Array.isArray(r) ? r : [r]), default: () => [] }),
  playerIntent:        Annotation<string>({ reducer: (_: unknown, r: string) => r, default: () => 'narrative' }),
  requiredTools:       Annotation<string[]>({ reducer: (_: unknown, r: string[]) => r, default: () => [] }),
  toolPlan:            Annotation<string>({ reducer: (_: unknown, r: string) => r, default: () => '' }),
  response:            Annotation<string>({ reducer: (_: unknown, r: string) => r, default: () => '' }),
  toolCalls:           Annotation<KpToolCall[] | undefined>({ reducer: (_: unknown, r: KpToolCall[] | undefined) => r, default: () => undefined }),
  retryCount:          Annotation<number>({ reducer: (_: unknown, r: number) => r, default: () => 0 }),
  validationResult:    Annotation<string>({ reducer: (_: unknown, r: string) => r, default: () => 'pending' }),
  agentType:           Annotation<string>({ reducer: (_: unknown, r: string) => r, default: () => 'generic' }),
  storyContext:        Annotation<Record<string, unknown> | null>({ reducer: (_: unknown, r: Record<string, unknown> | null) => r, default: () => null }),
  narrativeStallLevel: Annotation<number>({ reducer: (_: unknown, r: number) => r, default: () => 0 }),
  effectiveUserText:   Annotation<string>({ reducer: (_: unknown, r: string) => r, default: () => '' }),
  actionResolutionSource: Annotation<ActionResolutionSource>({ reducer: (_: unknown, r: ActionResolutionSource) => r, default: () => 'none' }),
  noTools:             Annotation<boolean>({ reducer: (_, r) => r, default: () => false }),
  blockedTools:        Annotation<string[]>({ reducer: (_: unknown, r: string[]) => r, default: () => [] }),
  obligations:         Annotation<RuleObligation[]>({ reducer: (_: unknown, r: RuleObligation[]) => r, default: () => [] }),
  _traceEvents:        Annotation<KpTraceEvent[]>({ reducer: (prev: KpTraceEvent[], r: unknown) => (prev || []).concat(Array.isArray(r) ? r : [r]), default: () => [] }),
})

/** The typed shape of the graph state (mirrors KPState). */
export interface KpAgentState {
  insanityChecks: InsanityCheck[]
  messages: KpMessage[]
  playerIntent: string
  requiredTools: string[]
  toolPlan: string
  response: string
  toolCalls?: KpToolCall[]
  retryCount: number
  validationResult: string
  agentType: string
  storyContext: Record<string, unknown> | null
  narrativeStallLevel: number
  effectiveUserText: string
  actionResolutionSource: ActionResolutionSource
  blockedTools: string[]
  noTools: boolean
  obligations: RuleObligation[]
  _traceEvents: KpTraceEvent[]
}

/* ================================================================== */
/*  Intent constants & helpers                                         */
/* ================================================================== */

const INTENT_TYPES = [
  'investigate', 'skill_check', 'talk_npc', 'move',
  'combat', 'explore', 'use_item', 'san_encounter', 'narrative',
]

/**
 * End-game intent: strong player expressions that the story has concluded.
 * Resolution lives in kpIntent so quotes, negation and past reports are
 * handled locally alongside action intents.
 */
function lastUserMessageText(messages: KpMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return String(messages[i].content ?? '').trim()
  }
  return ''
}

function resolutionState(resolution: PlayerActionResolution) {
  return {
    effectiveUserText: resolution.effectiveText,
    actionResolutionSource: resolution.source,
    blockedTools: resolution.blockedTools,
    noTools: resolution.noTools,
  }
}

function isLocalNonActionSource(source: string | undefined): source is 'cancellation' | 'past_report' | 'quoted' {
  return source === 'cancellation' || source === 'past_report' || source === 'quoted'
}

function effectiveTextForPlanning(state: KpAgentState): string {
  if (state.actionResolutionSource && state.actionResolutionSource !== 'none') {
    return state.effectiveUserText || ''
  }
  return state.effectiveUserText || lastUserMessageText(state.messages || [])
}

function hasStructuredTerminalEndings(storyContext: Record<string, unknown> | null): boolean {
  return Array.isArray(storyContext?.terminalEndings) && storyContext.terminalEndings.length > 0
}

const INTENT_CLASSIFIER_PROMPT =
  '你是一个 COC 7th 跑团意图分类器。根据玩家最新一条消息，从以下意图中选出最匹配的，只回复一个英文关键词。\n\n' +
  '意图类型:\n' +
  '- investigate: 搜索、侦查、检查某物，图书馆/研究\n' +
  '- skill_check: 明确要进行技能检定或投骰\n' +
  '- talk_npc: 与NPC对话、询问、说服、恐吓\n' +
  '- move: 移动、前往某处\n' +
  '- combat: 战斗、攻击、格斗、射击、闪避\n' +
  '- explore: 探索环境、观察周围\n' +
  '- use_item: 使用道具或物品\n' +
  '- san_encounter: 目睹恐怖/超自然事件\n' +
  '- narrative: 一般叙事、角色扮演\n\n' +
  '玩家消息: '

function parseIntent(raw: string | null | undefined): string {
  const s = (raw || '').trim().toLowerCase()
  for (let i = 0; i < INTENT_TYPES.length; i++) {
    if (s.includes(INTENT_TYPES[i]) || s.startsWith(INTENT_TYPES[i])) return INTENT_TYPES[i]
  }
  if (/dice|roll|投骰|检定/.test(s)) return 'skill_check'
  if (/search|exam|look|搜|查|侦/.test(s)) return 'investigate'
  if (/talk|ask|speak|说|问|劝/.test(s)) return 'talk_npc'
  if (/go|move|walk|去|前往|走/.test(s)) return 'move'
  if (/fight|attack|hit|战|攻|打|射/.test(s)) return 'combat'
  return 'narrative'
}

const STALL_PROGRESS_TOOLS = ['grant_clue', 'transition_scene', 'scene_list', 'scene_dossier', 'lexical_search', 'verify_original']

export function computeStallLevelFromHistory(messages: KpMessage[]): number {
  let stall = 0
  let hasReply = false
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m.role === 'system') break
    if (m.role === 'assistant') {
      hasReply = true
      if (!Array.isArray(m.tool_calls)) break
      if (m.tool_calls.some(tc => STALL_PROGRESS_TOOLS.includes(tc.function?.name ?? ''))) break
    } else if (m.role === 'user' && hasReply) {
      if (++stall === 10) break
      hasReply = false
    }
  }
  return stall
}

/* ================================================================== */
/*  Node 1: Analyze Input                                              */
/* ================================================================== */

function createAnalyzeNode(invokeLLM: InvokeLLM) {
  return async function analyzeInput(state: KpAgentState, { context }: Runtime<typeof KPContext.State>) {
    const msgs = state.messages || []
    const insanityChecks = pendingInsanity(msgs, context?.resolveTarget, context?.readSanity)
    const userText = lastUserMessageText(msgs)
    const resolution = resolvePlayerAction(userText)
    const resolved = resolutionState(resolution)
    if (msgs.at(-1)?.role === 'tool') {
      return { playerIntent: 'tool_continuation', insanityChecks, retryCount: 0, ...resolved }
    }

    if (!hasStructuredTerminalEndings(state.storyContext) && detectEndgameIntent(resolution.effectiveText)) {
      return {
        playerIntent: 'endgame',
        retryCount: 0,
        ...resolved,
        _traceEvents: [{ span: 'kp_agent', type: 'intent_classified', data: { intent: 'endgame', rawLLMOutput: '', source: 'detectEndgameIntent' } }],
      }
    }

    if (insanityChecks.length) {
      return {
        playerIntent: 'san_encounter',
        insanityChecks,
        retryCount: 0,
        ...resolved,
        _traceEvents: [{ span: 'kp_agent', type: 'intent_classified', data: { intent: 'san_encounter', rawLLMOutput: '', source: 'sanHistory' } }],
      }
    }

    let playerIntent = 'narrative'
    let rawLLMOutput = ''
    if (resolution.intent) {
      playerIntent = resolution.intent
      const source = resolution.source === 'active' ? 'rule' : 'local_' + resolution.source
      return {
        playerIntent,
        retryCount: 0,
        ...resolved,
        _traceEvents: [{
          span: 'kp_agent',
          type: 'intent_classified',
          data: {
            intent: playerIntent,
            rawLLMOutput: '',
            source,
            blockedTools: resolution.blockedTools.length ? resolution.blockedTools : undefined,
          },
        }],
      }
    }
    if (userText) {
      // Rule-first short-circuit (perf): deterministic keyword/action match
      // skips the classifier LLM call. Ambiguous text still uses the existing
      // classifier fallback, with canceled/past clauses removed when possible.
      try {
        const classifierText = resolution.effectiveText.trim() ? resolution.effectiveText : userText
        const result = await invokeLLM([
          { role: 'system', content: '只回复一个英文意图关键词，例如 narrative 或 investigate。不要解释。' },
          { role: 'user', content: INTENT_CLASSIFIER_PROMPT + classifierText },
        ])
        rawLLMOutput = typeof result === 'string' ? result : ((result && result.content) || '')
        playerIntent = parseIntent(rawLLMOutput)
      } catch {
        playerIntent = 'narrative'
      }
    }

    return {
      playerIntent: playerIntent,
      retryCount: 0,
      ...resolved,
      _traceEvents: [{ span: 'kp_agent', type: 'intent_classified', data: { intent: playerIntent, rawLLMOutput: rawLLMOutput } }],
    }
  }
}

/* ================================================================== */
/*  Node 1.5: Route By Intent (programmatic)                           */
/* ================================================================== */

function createRouteByIntentNode() {
  return async function routeByIntent(state: KpAgentState) {
    const intent = state.playerIntent || 'narrative'
    const agent = routeByIntentEdge(state)
    return {
      agentType: agent,
      _traceEvents: [{ span: 'kp_agent', type: 'agent_routed', data: { agentType: agent, intent: intent } }],
    }
  }
}

/* ================================================================== */
/*  Node 2: Plan Tools (programmatic — no LLM call)                    */
/* ================================================================== */

const TOOL_PLANS: Record<string, { required: string[]; plan: string }> = {
  combat: {
    required: ['skill_check'],
    plan: '战斗行动。必须用工具结算，近战优先 melee_attack，远程优先 ranged_attack。' +
      '分步结算时近战先用 opposed_check，远程先用 skill_check。仅命中后投伤害骰，按护甲减免后结算伤害并检查重伤。',
  },
  skill_check: {
    required: ['skill_check'],
    plan: '玩家请求检定。你必须调用 skill_check 工具执行检定，使用角色技能表中的技能值。' +
      '等待工具返回真实结果后再叙述后果。禁止在文字中编造投骰结果。',
  },
  san_encounter: {
    required: ['san_check'],
    plan: '恐怖/理智冲击。你必须调用 san_check 工具执行理智检定。' +
      '根据恐怖程度设定 successLoss 和 failureLoss。禁止在文字中编造 SAN 损失数字。',
  },
  investigate: {
    required: [],
    plan: '调查行动。如有隐藏线索需要检定，调用 skill_check（侦查/图书馆使用/聆听等）。' +
      '显明线索直接调用 grant_clue 给予。职业相关的常规调查可自动成功。',
  },
  talk_npc: {
    required: [],
    plan: 'NPC 对话。以 NPC 身份回应。如需社交检定（说服/恐吓/魅惑），调用 skill_check。' +
      'NPC 配合度取决于检定结果和玩家筹码。',
  },
  move: {
    required: [],
    plan: '场景移动。如果目标在故事情报中存在，调用 transition_scene(sceneName)。' +
      '目的地缺少依据时先澄清，不擅自切换场景。',
  },
  explore: {
    required: [],
    plan: '探索环境。基本描述无需检定。如有隐藏细节可触发侦查检定。只描写有依据的细节。',
  },
  use_item: {
    required: [],
    plan: '使用物品。根据物品和情境决定是否需要检定（如急救需要 skill_check）。',
  },
  narrative: {
    required: [],
    plan: '一般叙事。日常行动简短确认即可。不要重复已描述的内容。',
  },
  tool_continuation: {
    required: [],
    plan: '上一轮工具调用的结果已返回。请依据真实结果继续叙事，不要重复已完成的结算。随机事件投骰不造成伤害。',
  },
  endgame: {
    required: ['end_game'],
    plan: '故事已明确结束（真相揭示、逃离成功/失败、团灭/永久疯狂等）。' +
      '你必须调用 end_game(outcome, title, summary) 给出结局并停止继续推进对话。' +
      '调用 end_game 后，为每个调查员写一段洛氏风格的简短结语（故事结束后他们的命运、回顾其贡献），不需要掷骰。' +
      '如果玩家想结束但剧情尚未到高潮，可让最高 INT 的调查员做灵感检定（inspiration_check）决定最终场景是否处于有利位置（快进收尾）。',
  },
}

function insanityHint(checks: InsanityCheck[]) {
  return '根据已返回的 SAN 损失，对以下调查员各调用一次 trigger_insanity，不要重复 san_check：' + JSON.stringify(checks)
}

function createPlanNode(agentKind: string, userId?: number) {
  return async function planTools(state: KpAgentState, { context }: Runtime<typeof KPContext.State>) {
    const intent = state.playerIntent || 'narrative'
    const plan = TOOL_PLANS[intent] || TOOL_PLANS.narrative

    const continuing = intent === 'tool_continuation'
    const blockedTools = state.blockedTools || []
    const localNonAction = state.noTools || isLocalNonActionSource(state.actionResolutionSource)
    const stallLevel = !continuing && agentKind === 'narrative' ? computeStallLevelFromHistory(state.messages) : 0
    let required = continuing ? combatFollowUps(state.messages) : plan.required.slice()
    let continuationHint = ''
    if (continuing) {
      const previous = [...state.messages].reverse().find(m => m.role === 'assistant')?.tool_calls
      if (previous?.length) continuationHint = '【工具续接】上一轮已调用：' + previous.map(tc => tc.function?.name).join('、') + '。'
    }
    if (state.insanityChecks.length) {
      required = required.filter(name => name !== 'san_check')
      required.push('trigger_insanity')
      continuationHint += insanityHint(state.insanityChecks)
    }

    if (!localNonAction && (intent === 'investigate' || intent === 'explore' || intent === 'move')) {
      if (stallLevel >= 4) required.push('transition_scene')
      else if (stallLevel >= 2) required.push('grant_clue')
    }

    if (intent === 'endgame' && !hasStructuredTerminalEndings(state.storyContext) && required.indexOf('end_game') < 0) {
      required.push('end_game')
    }

    // Phase 2.5: narrative/generic SAN auto-check hint from storyContext
    if (!continuing && !localNonAction && (agentKind === 'narrative' || agentKind === 'generic') && (state.storyContext?.sanity as Record<string, unknown> | undefined)?.autoCheck) {
      if (required.indexOf('san_check') < 0) required.push('san_check')
    }

    // Phase 2.6: external anti-stall force transition flag (renderer side)
    if (!continuing && !localNonAction && agentKind === 'narrative' && state.storyContext?.forceTransitionScene) {
      if (required.indexOf('transition_scene') < 0) required.push('transition_scene')
    }


    // Phase 3: resourceAgent structured tool mapping
    if (agentKind === 'resource' && intent === 'use_item') {
      const text = effectiveTextForPlanning(state).toLowerCase()

      if (/luck|幸运/.test(text) && required.indexOf('spend_luck') < 0) {
        required.push('spend_luck')
      }
      if (/(mp|魔法值|法力)/.test(text) && required.indexOf('adjust_mp') < 0) {
        required.push('adjust_mp')
      }
      if (/(san|理智)/.test(text) && required.indexOf('adjust_san') < 0) {
        required.push('adjust_san')
      }
    }

    // Phase 3.5: script-gating (clue-driven story). Optional — when the
    // current script has structured or supported free-text conditions,
    // planTools renders the gate state and refuses to force transition_scene
    // for locked scenes. Ambiguous non-empty conditions remain locked.
    // Detection does NOT depend on the classifier: the player's text is
    // scanned for a known scene name (a different scene than the current one
    // is a move target); exploration turns get the scene's obtainable clues.
    let gatingHint = ''
    let loadedScriptCtx: import('./scriptContext.js').ScriptContext | null = null
    const obtainedIds: string[] = []
    if (Array.isArray(state.storyContext?.openClues)) {
      for (const c of state.storyContext.openClues) {
        const id = typeof c === 'string' ? c : ((c as { id?: unknown })?.id)
        if (typeof id === 'string' && id) obtainedIds.push(id)
      }
    }
    const currentSceneName =
      (typeof state.storyContext?.sceneName === 'string' && state.storyContext.sceneName) ||
      (typeof state.storyContext?.sceneId === 'string' && state.storyContext.sceneId) ||
      ''
    const successfulChecks = Array.isArray(state.storyContext?.successfulChecks)
      ? new Set(state.storyContext.successfulChecks.filter((skill): skill is string => typeof skill === 'string' && skill.trim().length > 0))
      : undefined
    const storyOwnerId = Number.isSafeInteger(state.storyContext?.storyOwnerId)
      && Number(state.storyContext?.storyOwnerId) > 0
      ? Number(state.storyContext?.storyOwnerId)
      : userId
    if (!state.noTools && agentKind === 'narrative' && state.storyContext?.scriptId && (storyOwnerId || state.storyContext.preparedScript)) {
      try {
        const scriptCtx = state.storyContext.preparedScript as import('./scriptContext.js').ScriptContext | undefined
          ?? (storyOwnerId ? await loadScriptContext(storyOwnerId, String(state.storyContext.scriptId)) : null)
        loadedScriptCtx = scriptCtx
        if (scriptCtx) {
          const userText = effectiveTextForPlanning(state)
          const currentScene = currentSceneName ? findScene(scriptCtx, currentSceneName) : null
          const available = currentScene ? getAvailableClues(currentScene, obtainedIds, scriptCtx, successfulChecks) : []
          const blocked = currentScene ? getBlockedClues(currentScene, obtainedIds, scriptCtx, successfulChecks) : []
          const hasCheckUnlocked = available.some((entry) => entry.reason === 'unlocked-by-check')
          if (currentScene && !available.length) required = required.filter(name => name !== 'grant_clue')

          // 1) Move-target gate: the player's text names a script scene that
          //    is NOT the current one → lock check + transition guard.
          const mentioned = findScene(scriptCtx, userText)
          if (mentioned && (!currentScene || mentioned.name !== currentScene.name)) {
            const gate = sceneUnlocked(mentioned, obtainedIds, scriptCtx)
            if (gate.unlocked === false) {
              if (gate.reason === 'ambiguous-condition') {
                gatingHint = `【门控】目标场景「${mentioned.name}」的转移条件无法安全判定（${mentioned.transitionCondition ?? ''}），因此暂时锁定。请向玩家解释该条件目前无法验证，并引导其先明确/满足条件；本轮不要调用 transition_scene。`
              } else if (gate.reason === 'unknown-clue') {
                gatingHint = `【门控】目标场景「${mentioned.name}」的转移条件引用了不存在的线索 ID：${gate.missing.join('、')}，因此暂时锁定。请向玩家说明剧本条件配置有误，并且不要调用 transition_scene。`
              } else {
                const missingDescriptions = gate.missing
                  .map((id) => scriptCtx.clues.find((c) => c.id === id)?.description || id)
                  .join('；')
                gatingHint = `【门控】目标场景「${mentioned.name}」尚未解锁，需要先获得线索：${missingDescriptions}。请只说明尚缺前置条件，不得披露未获得的线索内容；本轮不要调用 transition_scene。`
              }
              const idx = required.indexOf('transition_scene')
              if (idx >= 0) required.splice(idx, 1)
            } else if (gate.unlocked === true) {
              gatingHint = `【门控】目标场景「${mentioned.name}」已解锁（前置线索已获得），可以调用 transition_scene(sceneName: "${mentioned.name}")。`
            }
          } else if (currentScene && (
            intent === 'investigate'
            || intent === 'explore'
            || intent === 'skill_check'
            || /读|看|搜|查/.test(userText)
            || (continuing && (hasCheckUnlocked || blocked.length > 0))
          )) {
            // 2) Exploration gate: list the scene's obtainable clues so the
            //    LLM stops defaulting to skill_check-only turns, and surface
            //    conditional clues unlocked by a passing check on tool continuation.
            const hints: string[] = []
            if (available.length > 0) {
              const list = available.map((a) => {
                const reasonTag = a.reason === 'unlocked-by-check'
                  ? '（本场景本轮匹配检定已成功解锁，可授予）'
                  : a.reason === 'unlocked-by-clue'
                    ? '（前置线索已满足，可授予）'
                    : ''
                return `- ${a.clue.description}（clueId: ${a.clue.id}）${reasonTag}`
              }).join('\n')
              hints.push(`当前场景「${currentScene.name}」中可授予的线索：\n${list}\n仅限 KP 裁定。只在本轮行动相符且满足获取条件后才能通过 grant_clue 授予，隐秘线索需相应检定成功，并传入精确 clueId。`)
            }
            if (blocked.length > 0) {
              const explanations = blocked.map(({ clue, missing, reason }) => {
                if (reason === 'missing-check') {
                  return `- 线索 ${clue.id} 需要满足「${clue.obtainCondition}」。当前场景的匹配检定成功后，才可用 grant_clue 授予。`
                }
                if (reason === 'ambiguous-condition') {
                  return `- 「${clue.description}」的获取条件「${clue.obtainCondition ?? ''}」无法安全判定；该线索暂时锁定，请向玩家解释原因，不要调用 grant_clue 授予它。`
                }
                if (reason === 'unknown-clue') {
                  return `- 「${clue.description}」引用了不存在的线索 ID（${missing.join('、')}）；该线索暂时锁定，请向玩家说明剧本配置有误，不要调用 grant_clue 授予它。`
                }
                const missingDescriptions = missing
                  .map((id) => scriptCtx.clues.find((candidate) => candidate.id === id)?.description || id)
                  .join('、')
                return `- 「${clue.description}」尚缺前置线索：${missingDescriptions}；请向玩家解释条件尚未满足，不披露线索内容，先不要授予。`
              })
              hints.push(`以下未获得线索暂时锁定：\n${explanations.join('\n')}`)
            }
            gatingHint = hints.length > 0 ? `【门控】${hints.join('\n\n')}` : ''
          }
        }
      } catch {
        gatingHint = '' // script load failure → proceed without gating
      }
    }

    // Phase 4: genericAgent guardrails — never force high-impact narrative tools
    if (agentKind === 'generic' && required.length > 0) {
      const filtered: string[] = []
      for (let g = 0; g < required.length; g++) {
        if (required[g] === 'transition_scene' || required[g] === 'grant_clue' || required[g] === 'end_game') continue
        filtered.push(required[g])
      }
      required = filtered
    }

    if (blockedTools.length) required = required.filter(name => !blockedTools.includes(name) || (name === 'trigger_insanity' && state.insanityChecks.length))
    const effectiveBlockedTools = blockedTools.filter(name => !required.includes(name))
    const contract = context?.actionContract ?? buildTurnActionContract({
      turnId: 'graph',
      userText: lastUserMessageText(state.messages),
      characters: context?.characters ?? null,
      activeCharacterId: context?.activeCharacterId ?? null,
      allowedCharacterIds: context?.allowedCharacterIds,
      speakerCharacterIds: context?.speakerCharacterIds,
    })
    const obligations = deriveRuleObligations({
      messages: state.messages,
      contract,
      scriptContext: loadedScriptCtx ?? (state.storyContext?.preparedScript as import('./scriptContext.js').ScriptContext | undefined) ?? null,
      scriptId: typeof state.storyContext?.scriptId === 'string' ? state.storyContext.scriptId : undefined,
      readSceneName: context?.readSceneName ?? (currentSceneName || undefined),
      currentSceneName: currentSceneName || undefined,
      obtainedClueIds: obtainedIds,
      successfulChecks,
      characters: context?.characters,
      allowedCharacterIds: context?.allowedCharacterIds,
      activeCharacterId: context?.activeCharacterId,
      blockedTools: effectiveBlockedTools,
      noTools: state.noTools,
    })
    for (const obl of obligations) {
      if (obl.status !== 'pending') continue
      if (agentKind === 'generic' && obl.requiredTool === 'grant_clue') continue
      if (effectiveBlockedTools.includes(obl.requiredTool)) continue
      if (!required.includes(obl.requiredTool)) required.push(obl.requiredTool)
    }
    const obligationHint = formatObligationPrompt(obligations)
    let finalPlan = state.insanityChecks.length && !continuing ? TOOL_PLANS.tool_continuation.plan : plan.plan
    if (state.noTools && !required.length) finalPlan = '本轮无需工具。只确认最新有效行动；如仅撤销或意图不明，保持状态并澄清。'
    if (continuationHint) finalPlan += `\n\n${continuationHint}`
    if (gatingHint) finalPlan += `\n\n${gatingHint}`
    if (obligationHint) finalPlan += `\n\n${obligationHint}`
    if (effectiveBlockedTools.length) {
      finalPlan += `\n\n【动作解析】本轮禁止调用的工具：${effectiveBlockedTools.join('、')}。不要为被取消、否定或转述的动作调用这些工具。`
    }
    return {
      requiredTools: required,
      blockedTools: effectiveBlockedTools,
      obligations,
      toolPlan: finalPlan,
      narrativeStallLevel: stallLevel,
      _traceEvents: [{
        span: 'kp_agent',
        type: 'tool_plan_created',
        data: {
          requiredTools: required,
          blockedTools: effectiveBlockedTools.length ? effectiveBlockedTools : undefined,
          resolutionSource: state.actionResolutionSource,
          obligations: obligations.length ? obligations : undefined,
          plan: finalPlan,
          stallLevel,
          gatingHint: gatingHint || undefined,
        },
      }],
    }
  }
}

/* ================================================================== */
/*  Node 3: Generate (main LLM call)                                   */
/* ================================================================== */

function createGenerateNode(invokeLLM: InvokeLLM, agentKind: string) {
  return async function generate(state: KpAgentState) {
    const msgs = state.messages || []
    const toolPlan = state.toolPlan || ''
    const requiredTools = state.requiredTools || []
    const storyContext = state.storyContext || null

    let toolInstruction = ''
    if (requiredTools.length > 0) {
      toolInstruction = '\n\n### 本次必须调用的工具\n' +
        '你在本次回复中 **必须** 调用以下工具（不调用将被系统拒绝）:\n'
      for (let i = 0; i < requiredTools.length; i++) {
        const label = state.playerIntent === 'combat' && requiredTools[i] === 'skill_check'
          ? 'melee_attack / ranged_attack（或分步 opposed_check / skill_check）'
          : requiredTools[i]
        toolInstruction += '- ' + label + '\n'
      }
      toolInstruction += '先调用工具，然后写简短的过渡叙事。不要在文字中编造工具应该返回的数值。\n'
    }

    const blockedTools = state.blockedTools || []
    let actionResolutionGuard = ''
    if (blockedTools.length > 0) {
      actionResolutionGuard += '\n\n### 本轮禁止调用的工具\n玩家本轮已取消、否定或仅转述了相关动作，严禁调用以下工具（即使调用也会被校验移除）:\n'
      for (let i = 0; i < blockedTools.length; i++) actionResolutionGuard += '- ' + blockedTools[i] + '\n'
    }
    if (state.noTools && !requiredTools.length) actionResolutionGuard += '\n本轮不调用工具，不改变规则状态、授予线索或切换场景。\n'
    const resolutionSource = state.actionResolutionSource
    if (isLocalNonActionSource(resolutionSource)) {
      const sourceLabel = resolutionSource === 'past_report'
        ? '过去陈述/更正'
        : resolutionSource === 'quoted' ? '引用转述' : '取消/否定'
      actionResolutionGuard += '\n\n### 本轮动作解析\n玩家本轮属于' + sourceLabel + '。被取消、否定、过去或转述的动作不得执行，也不要补做工具结算；只回应玩家本轮保留的新行动或叙事。\n'
    }
    if (typeof storyContext?.turnActionContractPrompt === 'string' && storyContext.turnActionContractPrompt.trim()) {
      actionResolutionGuard += '\n\n' + storyContext.turnActionContractPrompt.trim() + '\n'
    }

    let storyContextBlock = ''
    if (storyContext && (agentKind === 'narrative' || agentKind === 'generic')) {
      const sc = storyContext
      storyContextBlock = '\n\n### 当前故事上下文（仅供你参考，不要直白念出字段名）\n'
      if (sc.sceneName || sc.sceneId) {
        storyContextBlock += '- 场景: ' + String(sc.sceneName || sc.sceneId) + (sc.sceneType ? '（类型: ' + String(sc.sceneType) + '）' : '') + '\n'
      }
      if (typeof sc.act === 'string') {
        storyContextBlock += '- 当前幕次/阶段: ' + sc.act + '\n'
      }
      if (Array.isArray(sc.openClues)) {
        const clues = sc.openClues
          .map((c: unknown) => {
            if (typeof c === 'string') return c
            if (c && typeof c === 'object') {
              const rec = c as { description?: unknown; id?: unknown }
              if (typeof rec.description === 'string' && rec.description.trim()) return rec.description
              if (typeof rec.id === 'string' && rec.id.trim()) return rec.id
            }
            return ''
          })
          .filter(c => c.trim())
        if (clues.length) storyContextBlock += '- 已获线索:\n  - ' + clues.join('\n  - ') + '\n'
      }
      if (Array.isArray(sc.activeNPCs) && sc.activeNPCs.length > 0) {
        storyContextBlock += '- 场景中重要 NPC:\n'
        for (let an = 0; an < sc.activeNPCs.length; an++) {
          const npc = sc.activeNPCs[an] as Record<string, unknown> | null | undefined
          if (npc && (npc.name || npc.role)) {
            storyContextBlock += '  - ' + String(npc.name || 'NPC') + (npc.role ? '（' + String(npc.role) + '）' : '') + '\n'
          }
        }
      }
      storyContextBlock += '仅在与最新有效行动相关时使用上述信息。不要替玩家选择后续行动。\n'
    }

    let agentHint = ''
    if (agentKind === 'combat') {
      agentHint =
        '\n\n【战斗守则】整合攻击工具已处理伤害和重伤，不要重复投骰或扣血。NPC 攻击调查员也必须通过工具结算。' +
        '禁止在文字中编造命中结果、伤害点数或 HP 变化。'
    } else if (agentKind === 'sanity') {
      agentHint =
        '\n\n【理智守则】所有 SAN 检定与疯狂状态变化必须通过 san_check / trigger_insanity / adjust_san 工具完成，' +
        '禁止在文字中编造 SAN 数值或疯狂状态变更。'
    } else if (agentKind === 'narrative' || agentKind === 'generic') {
      agentHint =
        '\n\n【叙事守则】按玩家最新有效行动及真实工具结果回应，已撤销的动作不得执行。' +
        '日常动作简短确认即可。感官、环境、NPC 行为、物件和线索须有可靠依据。' +
        '证据充足时可以生动叙述，推测要标明，不得为营造氛围、提供选项或推动剧情而添加事实。' +
        '证据不足时只确认已知事实或澄清，尊重玩家的下一步选择。' +
        '当你描述调查员首次目睹超自然现象、惨烈尸体、不可名状的恐怖、或任何足以撼动理智的场景时，**必须**调用 san_check，并根据恐怖程度设定 successLoss/failureLoss。' +
      '当故事已明确结束（真相揭示、逃离成功/失败、团灭/永久疯狂等），**必须**调用 end_game(outcome,title,summary)，然后停止继续推进对话。'
    }

    if (agentKind === 'generic') {
      agentHint +=
        '\n\n【genericAgent 限制】你主要负责规则问答、规则说明或简单闲聊：' +
        '1）简要回答即可，必要时结合当前场景提醒玩家；' +
        '2）不要主动调用 transition_scene 或 grant_clue 等高影响剧情工具，把这些留给叙事 Agent；' +
        '3）如需要让玩家回到故事，请用自然语言提醒当前场景和可以采取的行动，而不是开启全新世界观或无关剧情。'
    }

    const hintBlock = '### 行动计划\n' + toolPlan + toolInstruction + storyContextBlock +
      '\n\n【输出规则】只输出给调查员看的剧情与对话。不要出现规则说明、意图分类、工具名称或角色 ID。' +
      '工具说明、参数示例与默认值不构成故事证据。' +
      '绝对禁止在文字中编造骰子结果或数值变化，所有检定和数值变更必须通过工具实现。' +
      '【极度严厉警告】如果你需要使用工具（如 san_check 等），请直接触发底层的 Tool Call 机制！**绝对禁止**在回复的文本中写出“请调用xxx”或任何带有参数的代码指令。工具调用必须隐形！' +
      agentHint + actionResolutionGuard

    const enhancedMsgs = msgs.slice()
    let systemIdx = -1
    for (let j = 0; j < enhancedMsgs.length; j++) {
      if (enhancedMsgs[j].role === 'system') { systemIdx = j; break }
    }
    if (systemIdx >= 0) {
      enhancedMsgs[systemIdx] = {
        role: 'system',
        content: (enhancedMsgs[systemIdx].content || '') + '\n\n' + hintBlock,
      }
    } else {
      enhancedMsgs.unshift({ role: 'system', content: hintBlock })
    }

    const genStartTime = Date.now()
    const result = await invokeLLM(enhancedMsgs)
    const content = typeof result === 'string' ? result : ((result && result.content) || '')
    const toolCalls = (typeof result === 'object' && result && result.toolCalls) ? result.toolCalls : undefined
    const genDuration = Date.now() - genStartTime

    return {
      response: content || '',
      toolCalls: toolCalls,
      _traceEvents: [
        { span: 'kp_agent', type: 'llm_generate_start', data: { messageCount: enhancedMsgs.length, agentType: agentKind } },
        { span: 'kp_agent', type: 'llm_generate_end', data: { responseLength: (content || '').length, hasToolCalls: !!(toolCalls && toolCalls.length), toolCallCount: toolCalls ? toolCalls.length : 0, durationMs: genDuration } },
      ],
    }
  }
}

/* ================================================================== */
/*  Node 4: Validate (programmatic — no LLM call)                      */
/* ================================================================== */

function isToolAuthorized(state: KpAgentState, name: string): boolean {
  if ((state.requiredTools || []).includes(name)) return true
  if (state.noTools) return false
  return !(state.blockedTools || []).includes(name)
}

function allowedToolCalls(state: KpAgentState): KpToolCall[] {
  return (state.toolCalls ?? []).filter(call => isToolAuthorized(state, call.name))
}

function missingToolsFor(state: KpAgentState) {
  const names = allowedToolCalls(state).map(call => call.name)
  const missing = coversRequiredTools(names, state.requiredTools).missing
  if (state.playerIntent === 'combat' && names.includes('opposed_check')) {
    return missing.filter(name => name !== 'skill_check')
  }
  return missing
}

function createValidateNode() {
  return async function validate(state: KpAgentState, { context }: Runtime<typeof KPContext.State>) {
    const { response, retryCount } = state
    const rawToolCalls = state.toolCalls ?? []
    const allowedCalls = allowedToolCalls(state)
    const removedBlockedCalls = rawToolCalls.length - allowedCalls.length
    const missingTools = missingToolsFor(state)
    const missingObligations = unsatisfiedPendingObligations(state.obligations ?? [], allowedCalls, context?.resolveTarget)
    const missingCount = missingTools.length + missingObligations.length
    const simulated = hasTextSimulation(response)
    const result = missingCount === 0 ? 'valid' : retryCount >= 1 ? 'max_retries' : 'missing_tools'
    const nextObligations = result === 'max_retries' && missingObligations.length > 0
      ? finalizeUnsettledObligations(state.obligations ?? [], 'retry_exhausted')
      : state.obligations ?? []
    return {
      validationResult: result,
      response: simulated ? cleanTextSimulation(response) : response,
      obligations: nextObligations,
      ...(removedBlockedCalls > 0 ? { toolCalls: allowedCalls } : {}),
      _traceEvents: [{
        span: 'kp_agent', type: 'validation_result',
        data: {
          result,
          hasSimulation: simulated,
          missingTools,
          missingObligations: missingObligations.length ? missingObligations.map((o) => o.id) : undefined,
          retryCount,
          blockedToolCallsRemoved: removedBlockedCalls || undefined,
        },
      }],
    }
  }
}

/* ================================================================== */
/*  Node 5: Force Tool Call (tool-only LLM call)                       */
/* ================================================================== */

const SETTLEMENT_TOOLS = new Set([
  'adjust_hp', 'adjust_san', 'adjust_mp', 'spend_luck',
  'san_check', 'trigger_insanity', 'reset_day',
  'melee_attack', 'ranged_attack', 'apply_major_wound', 'first_aid', 'medicine',
  'cast_spell', 'read_tome', 'environment_damage', 'development_phase',
  'end_game', 'chase_turn',
])

function stableStringify(value: unknown): string {
  if (!value || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  const pairs = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b))
  return '{' + pairs.map(([k, v]) => JSON.stringify(k) + ':' + stableStringify(v)).join(',') + '}'
}

type RetryIdentity = {
  name: string
  id: string
  target: unknown
  check?: string
  argsKey: string
}

function retryIdentity({ name, id, arguments: raw }: KpToolCall, resolveTarget?: ResolveTarget): RetryIdentity | null {
  try {
    const args: unknown = JSON.parse(raw || '{}')
    if (!args || typeof args !== 'object' || Array.isArray(args)) return null
    const record = args as Record<string, unknown>
    const target = resolveTarget ? resolveTarget(name, record) : record.characterId ?? null
    let check: string | undefined
    if (name === 'skill_check') check = JSON.stringify([record.skillName, !!record.isPush])
    if (name === 'opposed_check') check = JSON.stringify([record.sideAName, record.sideBName])
    if (name === 'inspiration_check') check = JSON.stringify([record.clueDescription])
    if (name === 'roll_dice') check = String(record.sides ?? 100)
    return { name, id, target, check, argsKey: stableStringify(record) }
  } catch {
    return null
  }
}

function mergeRetryCalls(
  first: KpToolCall[],
  retry: KpToolCall[],
  missing: string[],
  resolveTarget?: ResolveTarget,
  playerIntent?: string,
  missingObligations: readonly RuleObligation[] = [],
) {
  const entries = first.map((call) => ({ call, identity: retryIdentity(call, resolveTarget), fromFirst: true }))
  const acceptsOpposed = playerIntent === 'combat' && missing.includes('skill_check')
  const requested = new Set([...missing, ...first.map((call) => call.name), ...(acceptsOpposed ? ['opposed_check'] : [])])
  const ids = new Set(first.map((call) => call.id))
  for (const call of retry) {
    const equivs = TOOL_EQUIVALENTS[call.name]
    const satisfiesMissing = !!equivs?.some((name) => missing.includes(name))
    const satisfiesObligation = missingObligations.some((obl) => doesToolCallSatisfyObligation(obl, call, resolveTarget))
    if (!requested.has(call.name) && !satisfiesMissing && !satisfiesObligation) continue
    const next = retryIdentity(call, resolveTarget)
    if (next && !satisfiesObligation && entries.some(({ identity: prior, fromFirst }) => {
      if (!prior || prior.target !== next.target) return false
      if (prior.name !== next.name) {
        if (TOOL_EQUIVALENTS[prior.name]?.includes(next.name)) return true
        return acceptsOpposed && next.name === 'opposed_check' && !!TOOL_EQUIVALENTS[prior.name]?.includes('skill_check')
      }
      if (next.check !== undefined) return fromFirst ? prior.check === next.check : prior.id === next.id
      if (SETTLEMENT_TOOLS.has(next.name)) return true
      return prior.argsKey === next.argsKey
    })) continue
    if (next && satisfiesMissing && equivs) {
      for (let i = entries.length - 1; i >= 0; i--) {
        const prior = entries[i].identity
        if (!prior || prior.target !== next.target) continue
        const supersededOpposed = acceptsOpposed && !entries[i].fromFirst && prior.name === 'opposed_check'
        if (!equivs.includes(prior.name) && !supersededOpposed) continue
        if (!entries[i].fromFirst || prior.name === 'adjust_hp') entries.splice(i, 1)
      }
    }
    let id = call.id
    while (ids.has(id)) id += '_retry'
    ids.add(id)
    entries.push({ call: id === call.id ? call : { ...call, id }, identity: next, fromFirst: false })
  }
  return entries.map((entry) => entry.call)
}

function createForceToolNode(invokeLLM: InvokeLLM) {
  return async function forceTools(state: KpAgentState, { context }: Runtime<typeof KPContext.State>) {
    const msgs = state.messages || []
    const allowedFirst = allowedToolCalls(state)
    const missingObligations = unsatisfiedPendingObligations(state.obligations ?? [], allowedFirst, context?.resolveTarget)
    const missing = [...new Set([...missingToolsFor(state), ...missingObligations.map((obl) => obl.requiredTool)])]
    const retryCount = state.retryCount || 0

    const toolList = missing.join(', ')
    const obligationGuidance = missingObligations.length ? '\n' + formatObligationPrompt(missingObligations) + '\n' : ''
    const forcePrompt =
      '你是 COC 7th 守密人 AI 的工具调度模块。\n' +
      '你必须根据当前对话上下文调用以下工具: ' + toolList + '\n\n' +
      '只结算玩家最新有效行动，禁止为撤销、否定、转述或改口前的行为调用工具。\n' +
      obligationGuidance +
      '规则:\n' +
      '1. 只输出工具调用，不要输出任何叙事文字\n' +
      '2. 只补充上述缺失工具，根据对话中的角色技能信息确定参数，不要重复已完成的结算。\n' +
      (missing.includes('skill_check') && state.playerIntent === 'combat'
        ? '近战优先 melee_attack，远程优先 ranged_attack，也可分步调用 opposed_check / skill_check。\n'
        : missing.includes('skill_check') ? '从角色技能表找到对应技能值。\n' : '') +
      (missing.includes('roll_dice') ? '根据武器/情境确定骰子面数。\n' : '') +
      (missing.includes('adjust_hp') ? '使用之前的伤害骰结果作为负数 delta。\n' : '')

    const forceMsgs: KpMessage[] = []
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i].role === 'system') {
        forceMsgs.push({ role: 'system', content: msgs[i].content + '\n\n' + forcePrompt })
      } else if (msgs[i].role === 'assistant' && Array.isArray(msgs[i].tool_calls)) {
        // Normalize malformed tool_calls before they reach the upstream LLM
        // again — bad arguments JSON would otherwise turn into an upstream
        // 400 in the retry path (test-agent AW-R-09).
        const prevCalls = msgs[i].tool_calls!
        const toolCalls: KpMessage['tool_calls'] = prevCalls.map((tc) => {
          const fn = (tc.function || {}) as { name?: string; arguments?: unknown }
          if (typeof fn.arguments === 'string') {
            try {
              JSON.parse(fn.arguments)
            } catch {
              return { ...tc, function: { ...fn, arguments: '{}' } }
            }
          }
          return tc
        })
        forceMsgs.push({ ...msgs[i], tool_calls: toolCalls })
      } else {
        forceMsgs.push(msgs[i])
      }
    }
    if (forceMsgs.length === 0 || forceMsgs[0].role !== 'system') {
      forceMsgs.unshift({ role: 'system', content: forcePrompt })
    }

    forceMsgs.push({
      role: 'user',
      content: '请立即调用以下工具: ' + toolList + '。不要输出文字，只调用工具。',
    })

    let result: InvokeLLMResult
    try {
      result = await invokeLLM(forceMsgs)
    } catch (err) {
      logger.error('kpGraph forceTools LLM call failed', {
        error: err instanceof Error ? err.message || String(err) : String(err),
        requiredTools: missing,
        retryCount,
      })
      return {
        retryCount: retryCount + 1,
        validationResult: 'max_retries',
        obligations: finalizeUnsettledObligations(state.obligations ?? [], 'retry_exhausted'),
      }
    }

    const first = allowedFirst
    const retryRaw = typeof result === 'string' ? [] : result?.toolCalls ?? []
    const retry = retryRaw.filter(call => isToolAuthorized(state, call.name))
    const merged = mergeRetryCalls(first, retry, missing, context?.resolveTarget, state.playerIntent, missingObligations)

    return {
      toolCalls: merged.length > 0 ? merged : undefined,
      retryCount: retryCount + 1,
      _traceEvents: [{
        span: 'kp_agent',
        type: 'force_tools_invoked',
        data: {
          requiredTools: missing,
          newToolCount: merged.filter((call) => !first.includes(call)).length,
          blockedRetryCallsRemoved: (retryRaw.length - retry.length) || undefined,
        },
      }],
    }
  }
}

/* ================================================================== */
/*  Routing function                                                   */
/* ================================================================== */

function routeByIntentEdge(state: KpAgentState): string {
  const intent = state.playerIntent || 'narrative'
  if (intent === 'combat') return 'combat'
  if (intent === 'san_encounter') return 'sanity'
  if (['skill_check', 'investigate', 'explore', 'talk_npc', 'move', 'tool_continuation', 'narrative', 'endgame'].includes(intent)) return 'narrative'
  if (intent === 'use_item') return 'resource'
  return 'generic'
}

function routeAfterValidation(state: KpAgentState): string {
  const result = state.validationResult || 'valid'
  if (result === 'valid' || result === 'max_retries') return 'end'
  return 'forceTools'
}

/* ================================================================== */
/*  Graph assembly                                                     */
/* ================================================================== */

export function createKPGraph(invokeLLM: InvokeLLM, userId?: number) {
  const graph = new StateGraph(KPState, { context: KPContext })
    .addNode('analyzeInput', createAnalyzeNode(invokeLLM))
    .addNode('routeByIntent', createRouteByIntentNode())
    // generic agent
    .addNode('genericPlan', createPlanNode('generic', userId))
    .addNode('genericGenerate', createGenerateNode(invokeLLM, 'generic'))
    // combat agent
    .addNode('combatPlan', createPlanNode('combat', userId))
    .addNode('combatGenerate', createGenerateNode(invokeLLM, 'combat'))
    // sanity agent
    .addNode('sanityPlan', createPlanNode('sanity', userId))
    .addNode('sanityGenerate', createGenerateNode(invokeLLM, 'sanity'))
    // narrative agent
    .addNode('narrativePlan', createPlanNode('narrative', userId))
    .addNode('narrativeGenerate', createGenerateNode(invokeLLM, 'narrative'))
    // resource agent
    .addNode('resourcePlan', createPlanNode('resource', userId))
    .addNode('resourceGenerate', createGenerateNode(invokeLLM, 'resource'))
    // shared validation / force-tools
    .addNode('validate', createValidateNode())
    .addNode('forceTools', createForceToolNode(invokeLLM))
    // edges
    .addEdge(START, 'analyzeInput')
    .addEdge('analyzeInput', 'routeByIntent')
    .addConditionalEdges('routeByIntent', routeByIntentEdge, {
      combat: 'combatPlan',
      sanity: 'sanityPlan',
      narrative: 'narrativePlan',
      resource: 'resourcePlan',
      generic: 'genericPlan',
    })
    .addEdge('genericPlan', 'genericGenerate')
    .addEdge('combatPlan', 'combatGenerate')
    .addEdge('sanityPlan', 'sanityGenerate')
    .addEdge('narrativePlan', 'narrativeGenerate')
    .addEdge('resourcePlan', 'resourceGenerate')
    .addEdge('genericGenerate', 'validate')
    .addEdge('combatGenerate', 'validate')
    .addEdge('sanityGenerate', 'validate')
    .addEdge('narrativeGenerate', 'validate')
    .addEdge('resourceGenerate', 'validate')
    .addConditionalEdges('validate', routeAfterValidation, {
      end: END,
      forceTools: 'forceTools',
    })
    .addEdge('forceTools', 'validate')

  return graph.compile()
}

/* ================================================================== */
/*  Public entry point                                                 */
/* ================================================================== */

/**
 * Run the KP Agent graph.
 * @param graph Optional pre-built graph instance (perf: kpAgentService caches
 *   non-streaming graphs; when omitted the graph is built per call).
 * @returns {Promise<{content: string, toolCalls?: Array<{id, name, arguments}>}>}
 */
export async function invokeKPAgent(
  messages: KpMessage[],
  invokeLLM: InvokeLLM,
  storyContext?: Record<string, unknown> | null,
  userId?: number,
  graph?: ReturnType<typeof createKPGraph>,
  resolveTarget?: ResolveTarget,
  readSanity?: ReadSanity,
  ruleContext?: KpRuleContext,
): Promise<KpGraphResult> {
  const instance = graph ?? createKPGraph(invokeLLM, userId)
  const initialState: Partial<KpAgentState> = { messages: messages }
  if (storyContext !== undefined && storyContext !== null) {
    initialState.storyContext = storyContext
  }
  const result = (await instance.invoke(initialState as KpAgentState, {
    context: {
      resolveTarget,
      readSanity,
      actionContract: ruleContext?.actionContract,
      readSceneName: ruleContext?.readSceneName,
      characters: ruleContext?.characters,
      activeCharacterId: ruleContext?.activeCharacterId,
      allowedCharacterIds: ruleContext?.allowedCharacterIds,
      speakerCharacterIds: ruleContext?.speakerCharacterIds,
    },
  })) as KpAgentState
  return {
    content: result.response || '',
    toolCalls: (result.toolCalls && result.toolCalls.length > 0) ? result.toolCalls : undefined,
    obligations: result.obligations || [],
    _traceEvents: result._traceEvents || [],
  }
}
