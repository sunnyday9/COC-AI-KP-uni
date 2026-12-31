/**
 * MOCK_AI deterministic provider (Task 11, Phase 10).
 *
 * When `MOCK_AI=1` (see `config.isMockAiMode()`), every AI/LLM entry point in
 * aiService is short-circuited into this module instead of dispatching to a
 * real provider. It is a **script**, not a stub of the graph: the KP LangGraph
 * state machine (`kpGraph.ts`) still runs for real, and each LLM node call is
 * answered with a deterministic response driven by the conversation content.
 *
 * Behavior contract (used by the H5 E2E journey `e2e/h5.journey.mjs`):
 *  - intent classifier call → kpGraph rule intent (classifyIntentByRules,
 *    single-sourced with the real graph) ?? 'narrative'
 *  - fresh-turn generate call → rule intent → matching toolCalls sequence:
 *      combat intent        → skill_check(格斗) → roll_dice → adjust_hp (-2 HP)
 *      investigate intent   → skill_check(侦查) → grant_clue(铜钥匙)
 *      skill_check intent   → skill_check(机械维修)
 *      san_encounter intent → san_check
 *      otherwise            → fixed narrative text
 *  - tool-continuation call → previous tool result → next tool in the chain
 *    (skill_check with combat skill → roll_dice → adjust_hp), so the full
 *    client-side tool-execution loop is exercised end-to-end deterministically.
 *  - force-tools call (validation retry) → one toolCall per requested name
 *  - plain chat() / chatForRag() → fixed content (+ streaming chunks)
 *  - listModels() → one fixed "mock-model" option
 *
 * Zero impact on the non-mock path: nothing in this module is imported by any
 * code that runs without MOCK_AI=1.
 */
import type { ChatBody, ChatMessage, ChatResult, ToolCallResult } from './aiService.js'
import type { ModelOption } from '../../../shared/constants/providers.js'
import { classifyIntentByRules, COMBAT_SKILLS } from '../agent/kpIntent.js'
import { combatFollowUps } from '../agent/kpToolHistory.js'

/* ═══════════════════ Constants ═══════════════════ */

/** Fixed narrative used for plain chat() and default narrative turns. */
export const MOCK_NARRATIVE = '（测试模式）守秘人回应：你听到了远处的脚步声。'

// 意图词表与战斗技能表均来自轻量共享叶子；mock 只负责把意图映射成
// 确定性的工具调用，不需要加载 LangGraph。

const MOCK_SHELF_CLUE = '书架后的暗格里藏着一把铜钥匙'

/** Deterministic arguments for each tool name (used by fresh-turn & force calls). */
const TOOL_ARGS: Record<string, Record<string, unknown>> = {
  skill_check: { skillName: '侦查', skillValue: 65, difficulty: 'regular' },
  roll_dice: { sides: 6 },
  adjust_hp: { delta: -2 },
  grant_clue: { description: MOCK_SHELF_CLUE },
  transition_scene: { sceneName: '旧图书馆' },
  san_check: { currentSan: 60, successLoss: '1', failureLoss: '1d6' },
  opposed_check: { sideAName: '调查员格斗', sideAValue: 60, sideBName: 'NPC闪避', sideBValue: 45, tieBreaker: 'attacker' },
  melee_attack: { sideAName: '调查员格斗', sideAValue: 60, sideBName: 'NPC闪避', sideBValue: 45, tieBreaker: 'attacker', damageExpr: '1d4+2', investigatorSide: 'A' },
  ranged_attack: { skillName: '手枪', skillValue: 60, difficulty: 'regular', damageExpr: '1d10', targetIsInvestigator: false },
  first_aid: { success: true },
  medicine: { success: true, healExpr: '1d3' },
  apply_major_wound: { hpMax: 10, damageDealt: 5, hpAfter: 5 },
  trigger_insanity: { sanLost: 5, intValue: 50 },
  spend_luck: { amount: 5 },
  adjust_mp: { delta: -1 },
  adjust_san: { delta: -1 },
  end_game: { outcome: 'survival', title: '真相大白', summary: '调查员揭开了真相。' },
}

/* ═══════════════════ Helpers ═══════════════════ */

function makeToolCall(name: string, args: Record<string, unknown>, idx: number): ToolCallResult {
  return {
    id: `mock_tc_${idx}`,
    name,
    arguments: JSON.stringify(args),
  }
}

function findLastUserText(messages: ChatMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role === 'user') return String(messages[i].content ?? '')
  }
  return ''
}

function parseJsonContent(content: string): Record<string, unknown> | null {
  // The client prepends a `【结果摘要】…` head to echoed tool results
  // (kpSessionService perf A4); parse from the first `{` so the JSON body
  // is still readable.
  const s = String(content ?? '').trim()
  const jsonStart = s.indexOf('{')
  const candidate = jsonStart >= 0 ? s.slice(jsonStart) : s
  try {
    const v = JSON.parse(candidate) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function isClassifierCall(messages: ChatMessage[]): boolean {
  return (
    messages.length > 0 &&
    messages[0]?.role === 'system' &&
    typeof messages[0].content === 'string' &&
    messages[0].content.includes('只回复一个英文意图关键词')
  )
}

function isNarrativeOnlyCall(messages: ChatMessage[]): boolean {
  return (
    messages.length > 0 &&
    messages[0]?.role === 'system' &&
    typeof messages[0].content === 'string' &&
    messages[0].content.includes('### 已结算规则结果（唯一事实依据）')
  )
}

function mockNarrativeReply(messages: ChatMessage[]): { content: string } {
  const sys = String(messages[0]?.content ?? '')
  const receiptIdx = sys.indexOf('### 已结算规则结果（唯一事实依据）')
  const rest = receiptIdx >= 0 ? sys.slice(receiptIdx) : ''
  const lines = rest.split(/\r?\n/)
  const collected: string[] = []
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!.trim()
    if (line.startsWith('### ')) break
    if (line.startsWith('- ')) collected.push(line.slice(2))
  }
  if (collected.length === 0) {
    return { content: MOCK_NARRATIVE }
  }
  const joined = collected.join(' ')
  if (joined.includes('已授予线索：')) {
    return { content: '（测试模式）线索已记录。' }
  }
  if (joined.includes('投掷结果：') && joined.includes('完成了一项规则结算，状态已更新。')) {
    return { content: '（测试模式）你受到了伤害，HP 下降。' }
  }
  return { content: `（测试模式）${joined.replace(/已授予线索：/g, '线索已记录：')}请说明你下一步的行动。` }
}

function isForceToolCall(messages: ChatMessage[]): boolean {
  const last = messages[messages.length - 1]
  return (
    last?.role === 'user' &&
    typeof last.content === 'string' &&
    last.content.includes('请立即调用以下工具')
  )
}

/** Force-tools retry call: one toolCall per requested tool name. */
function mockForceTools(messages: ChatMessage[]): { content: string; toolCalls: ToolCallResult[] } {
  const text = findLastUserText(messages)
  const toolCalls: ToolCallResult[] = []
  let idx = 0
  for (const name of Object.keys(TOOL_ARGS)) {
    if (text.includes(name)) {
      toolCalls.push(makeToolCall(name, TOOL_ARGS[name] ?? {}, idx++))
    }
  }
  return { content: '', toolCalls }
}

function mockContinuation(messages: ChatMessage[]): { content: string; toolCalls?: ToolCallResult[] } {
  const last = messages[messages.length - 1]
  if (last?.role !== 'tool') return { content: MOCK_NARRATIVE }

  const raw = String(last.content ?? '')
  const trimmed = raw.trimStart()
  // dossier workflow 查证链（与 roomService.buildStoryLookup 的文本输出形态对齐）：
  // scene_list（"- 场景名：…" 行）→ scene_dossier → 叙事收尾。
  if (trimmed.startsWith('- ')) {
    return { content: '', toolCalls: [makeToolCall('scene_dossier', { sceneName: '旧图书馆' }, 0)] }
  }
  if (trimmed.startsWith('场景：')) {
    return { content: '（测试模式）你确认了旧图书馆的档案：管理员阿洛伊斯在借阅台后，青瓷花瓶有夹层。' }
  }
  const parsed = parseJsonContent(raw)
  if (parsed) {
    const skillName = typeof parsed.skillName === 'string' ? parsed.skillName : ''
    if (skillName && COMBAT_SKILLS.some((s) => skillName.includes(s))) {
      if (parsed.success !== true) return { content: MOCK_NARRATIVE }
      // combat skill check → roll damage dice
      return { content: '', toolCalls: [makeToolCall('roll_dice', TOOL_ARGS.roll_dice ?? { sides: 6 }, 0)] }
    }
    if (typeof parsed.roll === 'number' && typeof parsed.sides === 'number' && !skillName && parsed.currentSan === undefined) {
      if (!combatFollowUps(messages).includes('adjust_hp')) return { content: MOCK_NARRATIVE }
      return { content: '', toolCalls: [makeToolCall('adjust_hp', TOOL_ARGS.adjust_hp ?? { delta: -2 }, 0)] }
    }
    if (skillName) {
      // non-combat check result → hand the investigator a clue (E2E asserts
      // the clue panel appears after a 侦查 turn)
      return { content: '', toolCalls: [makeToolCall('grant_clue', TOOL_ARGS.grant_clue, 0)] }
    }
    if (parsed.success === true && typeof parsed.description === 'string' && parsed.description) {
      // grant_clue / transition_scene result → conclude the investigation beat
      return { content: '（测试模式）你获得了线索。' }
    }
    if (parsed.currentSan !== undefined) {
      return { content: '（测试模式）你挺过了这次恐惧。' }
    }
    return { content: MOCK_NARRATIVE }
  }
  if (raw.includes('HP adjusted') || raw.includes('Clue granted')) {
    return { content: raw.includes('HP adjusted') ? '（测试模式）你受到了伤害，HP 下降。' : '（测试模式）线索已记录。' }
  }
  return { content: MOCK_NARRATIVE }
}

/** Fresh-turn generate call: rule intent → first tool of the chain. */
function mockFreshTurn(messages: ChatMessage[]): { content: string; toolCalls?: ToolCallResult[] } {
  const userText = findLastUserText(messages)
  // dossier workflow：查证型消息 → scene_list（查证工具链起点）。这条是 mock
  // 专属路由（对齐 roomService.buildStoryLookup 的查证链），不是 kpGraph 词表
  // 的一部分，故意排在意图推导之前。
  if (/打听|查证|查阅档案|剧本里|故事里|确认一下|情报/.test(userText)) {
    return { content: '', toolCalls: [makeToolCall('scene_list', {}, 0)] }
  }
  // 词表单源：分支条件由 kpGraph.classifyIntentByRules 派生（与真实图同一张
  // 规则表），不再手抄词面。只把图内会产生工具链的意图映射成确定性的首工具。
  const intent = classifyIntentByRules(userText)
  if (intent === 'combat') {
    return { content: '', toolCalls: [makeToolCall('skill_check', { skillName: '格斗', skillValue: 60, difficulty: 'regular' }, 0)] }
  }
  if (intent === 'skill_check') {
    return { content: '', toolCalls: [makeToolCall('skill_check', { skillName: '机械维修', skillValue: 50, difficulty: 'regular' }, 0)] }
  }
  if (intent === 'investigate') {
    return { content: '', toolCalls: [makeToolCall('skill_check', TOOL_ARGS.skill_check ?? { skillName: '侦查', skillValue: 65, difficulty: 'regular' }, 0)] }
  }
  if (intent === 'san_encounter') {
    return { content: '', toolCalls: [makeToolCall('san_check', TOOL_ARGS.san_check ?? { currentSan: 60 }, 0)] }
  }
  return { content: MOCK_NARRATIVE }
}

/* ═══════════════════ Public mock entry points ═══════════════════ */

/**
 * Deterministic agent-path LLM (mirrors the `chatForAgent` result shape):
 * classifier → keyword; force-tools → requested tools; continuation → next
 * chain tool; fresh turn → keyword tool; otherwise narrative. Streaming
 * (stream=true) invokes `onChunk` for the narrative parts, like the real
 * adapters do.
 */
export function mockChatForAgent(
  messages: ChatMessage[],
  stream: boolean,
  onChunk?: (chunk: string) => void,
): { content: string; toolCalls?: ToolCallResult[] } {
  if (isClassifierCall(messages)) {
    // The user message here is the full classifier prompt (intent examples
    // contain keywords like 战斗/攻击/射击) — classify ONLY the player's
    // message after the '玩家消息: ' marker, not the prompt itself.
    const promptText = findLastUserText(messages)
    const marker = '玩家消息: '
    const playerText = promptText.lastIndexOf(marker) >= 0 ? promptText.slice(promptText.lastIndexOf(marker) + marker.length) : promptText
    // 词表单源：与 kpGraph.analyzeInput 的规则表一致。真实图只在规则未命中
    // 时才调分类器，此时这里也返回 null → 'narrative'（mock 分类器必须总是
    // 给出一个关键词）。
    return { content: classifyIntentByRules(playerText) ?? 'narrative' }
  }
  if (isForceToolCall(messages)) {
    return mockForceTools(messages)
  }
  if (isNarrativeOnlyCall(messages)) {
    return mockNarrativeReply(messages)
  }

  const last = messages[messages.length - 1]
  const result = last?.role === 'tool' ? mockContinuation(messages) : mockFreshTurn(messages)

  if (stream && onChunk && result.content) {
    // Emit content in two chunks so the WS streaming path is exercised.
    const mid = Math.ceil(result.content.length / 2)
    onChunk(result.content.slice(0, mid))
    onChunk(result.content.slice(mid))
  }
  return result
}

/** Plain chat (api-contract §3): fixed content, streaming chunks when asked. */
export function mockChat(body: ChatBody): ChatResult {
  const stream = !!body.stream
  if (stream) {
    const chunks = [MOCK_NARRATIVE.slice(0, 12), MOCK_NARRATIVE.slice(12)]
    return { stream: true, chunks }
  }
  return { stream: false, content: MOCK_NARRATIVE }
}

/** RAG-path chat (graph extraction / summaries): fixed, parseable text. */
export function mockChatForRag(messages?: ChatMessage[]): { content: string } {
  // Dossier generation prompt (server/src/rag/dossier/prompts.ts) → return a
  // deterministic, valid dossier JSON matching e2e/fixtures/demo-story.txt
  // so the dossier workflow runs end-to-end
  // under MOCK_AI without an LLM.
  const system = messages?.find((m) => m.role === 'system')
  const userPrompt = messages?.find((m) => m.role === 'user')?.content
  if (system && typeof system.content === 'string' && system.content.includes('结构整理器')) {
    const shelfClues = typeof userPrompt === 'string' && userPrompt.includes(MOCK_SHELF_CLUE)
      ? [{ id: 'clue_fixture_shelf', description: MOCK_SHELF_CLUE, public: true, requiredClues: [] }]
      : []
    const shelfClueIds = shelfClues.map(clue => clue.id)
    // room-protocol's black-campus fixture needs a real scene anchor for its spoiler gate.
    // This excerpt is copied from that fixture so computeCoverageGaps can locate it in source.
    if (typeof userPrompt === 'string' && userPrompt.includes('潮湿的地下室，墙壁上画满诡异的符号。')) {
      return {
        content: JSON.stringify({
          scenes: [{
            id: 'scene_principal',
            name: '校长办公室',
            sceneText: '马卡拉的办公室。墙上挂着十字架与学校历年合影，办公桌上摊着学生档案。',
            clueIds: shelfClueIds,
          }, {
            id: 'scene_basement',
            name: '地下密室',
            sceneText:
              '潮湿的地下室，墙壁上画满诡异的符号。中央石台上躺着一个昏迷的学生，周围是点燃的黑蜡烛与一尊青铜神像——神像的脸与校长办公室照片里的男子一模一样。',
            description: '校长在地下密室举行仪式，失踪学生被带到石台。',
          }],
          clues: shelfClues.map(clue => ({ ...clue, location: 'scene_principal' })),
          truths: [{
            id: 'truth_ritual',
            title: '马卡拉在地下密室举行仪式',
            detail: '校长马卡拉在地下密室进行最后仪式，神像与办公室照片中的男子相同。',
            revealScene: 'scene_basement',
          }],
          endings: [],
        }),
      }
    }
    return {
      content: JSON.stringify({
        scenes: [
          {
            id: 'scene_library',
            name: '旧图书馆',
            sceneText:
              '旧图书馆常年笼罩在灰尘与霉味之中。管理员阿洛伊斯站在借阅台后，谨慎地打量着来访者。他不愿谈论地下室，只说"那里已经被封了很多年"。书架角落放着一只青瓷花瓶。花瓶旁边的桌上摊着一本破损日记，其中一页写道："铜钥匙藏在地板下，但我不知道它打开的是什么。"',
            description: '市立图书馆旧馆，管理员阿洛伊斯在此看守，青瓷花瓶暗藏夹层。',
            npcIds: ['npc_aloysius'],
            clueIds: ['clue_vase', ...shelfClueIds],
            requiredClues: [],
            hooks: ['与管理员阿洛伊斯交谈', '检查青瓷花瓶', '翻阅桌上的破损日记'],
            keywords: ['图书馆', '花瓶', '日记', '阿洛伊斯'],
          },
          {
            id: 'scene_basement',
            name: '地下室',
            sceneText:
              '地下室的门被铁链锁住。锁头看起来很旧，但并非无法撬开。门后传来水滴落下的声音，以及若有若无的低语。',
            description: '被铁链封锁的地下室，门后传来水滴与低语。',
            npcIds: [],
            clueIds: [],
            requiredClues: ['clue_key'],
            hooks: ['尝试撬开铁链锁', '倾听门后的声音'],
            keywords: ['地下室', '铁链', '低语'],
          },
          {
            id: 'scene_archive',
            name: '档案室',
            sceneText:
              '档案室里堆满了泛黄的卷宗。其中一份卷宗记载：1920 年，图书馆前馆长失踪，他的办公室后来被封存，钥匙不知所终。',
            description: '堆满卷宗的档案室，记载前馆长失踪与黑星教团的线索。',
            npcIds: [],
            clueIds: ['clue_archive'],
            requiredClues: [],
            hooks: ['翻阅泛黄的卷宗'],
            keywords: ['档案室', '卷宗', '馆长', '黑星教团'],
          },
        ],
        clues: [
          ...shelfClues.map(clue => ({ ...clue, location: 'scene_library' })),
          { id: 'clue_vase', description: '青瓷花瓶是空心的，底部有夹层。', location: 'scene_library', requiredClues: [] },
          { id: 'clue_key', description: '前馆长办公室的钥匙是一把黄铜钥匙，带有鸢尾花纹。', location: '旧图书馆地板下', requiredClues: ['clue_vase'] },
          { id: 'clue_archive', description: '档案室卷宗提到，馆长失踪前曾收到一封信，署名是"黑星教团"。', location: 'scene_archive', requiredClues: [] },
        ],
        npcs: [
          {
            id: 'npc_aloysius',
            name: '阿洛伊斯',
            role: '图书馆管理员',
            description: '谨慎、健谈但回避地下室话题。',
            details: '管理员，不愿谈论地下室，只说"那里已经被封了很多年"。',
          },
          {
            id: 'npc_mary',
            name: '玛丽',
            role: '前馆长的女儿',
            description: '住在图书馆对面的公寓，愿意谈论父亲的失踪。',
            details: '前馆长的女儿，住在图书馆对面的公寓。',
          },
        ],
        truths: [{
          id: 'truth_archive_record',
          title: '前馆长在1920年失踪且办公室被封存',
          detail: '档案室卷宗记载，前馆长在1920年失踪，办公室随后被封存，钥匙不知所踪。',
          revealScene: 'scene_archive',
        }],
        endings: [],
        meta: { title: '旧图书馆的铜钥匙' },
      }),
    }
  }
  return { content: '（测试模式）' }
}

/** Model listing: one deterministic option so the settings page picker works. */
export function mockListModels(): ModelOption[] {
  return [{ value: 'mock-model', label: 'mock-model (E2E 测试)' }]
}
