/**
 * KP 提示词组装（服务端唯一一份，ADR-0002 上下文收口）。
 * 自客户端 kpPromptService 原样移植 BASE_INSTRUCTIONS 与记忆/近轮/角色卡块组装；
 * 房间适配层（buildRoomTurnMessages / buildRoomOpeningMessages）把房间状态
 * （剧本名/场景/线索/角色组/消息流）与 RAG 上下文注入 system。客户端副本随 T4 退役。
 */
import type { COCCharacterSheet } from '../../../shared/types/character.js'
import { getSkillName } from '../../../shared/coc/coc7.js'
import { VERIFY_SECTION_HEADING } from '../rag/promptMarkers.js'
import type { TurnRetrievalDiagnostics } from './turnKnowledge.js'

/** 记忆条目上限（与旧客户端编排同值，语义不变）。 */
export const MAX_MEMORY_ENTRIES = 30
const RECENT_TURNS_COUNT = 5
const RECENT_TURN_ENTRY_LEN = 120
const CONVERSATION_WINDOW = 18
const MAX_CONTEXT_SCAN_MESSAGES = 512

/** opening 回合的 RAG 检索词（与旧客户端 requestOpening 同词）。 */
export const OPENING_RAG_QUERY = '开场 故事背景 场景描述 第一幕'

/** 房间知识 workflow（实验分支 feature/kp-dossier-workflow 双轨开关）：
 * 'rag' = 现状 embedding 检索（默认，行为逐字节不变）；
 * 'dossier' = LLM 预生成剧本档案 + 按当前场景静态注入。 */
export type StoryWorkflow = 'rag' | 'dossier'

/** opening 回合收尾的固定 user 消息（buildRoomOpeningMessages 产出；wire 采样
 *  initialMessages 的最后一条即它——导出器（training 工作区）据此识别开局样本）。 */
export const OPENING_USER_REQUEST = '请开始游戏，向调查员做开场白。'

export type RoomPromptVersion = 'v1' | 'v2'

type PromptInstruction = string | Record<RoomPromptVersion, string | string[]>

const BASE_INSTRUCTION_LINES: PromptInstruction[] = [
  '你是克苏鲁的呼唤第七版（COC 7th）的守密人（Keeper/KP）。',
  '{KNOWLEDGE_SOURCE_INSTRUCTION}',
  {
    v1: '保持洛夫克拉夫特式的恐怖氛围。',
    v2: '在可信上下文支持时，保持洛夫克拉夫特式的恐怖氛围，不得为此编造未给出的事实或细节。',
  },
  '',
  '【信息披露与防剧透】',
  '- 你掌握的“故事情报”是守密人内部参考，不代表玩家角色已知。',
  '- 绝对禁止提前泄露未来剧情、幕后真相、隐藏动机、未出场 NPC/地点/道具的关键作用。',
  '- 只允许披露：玩家当前所见所闻、已获得的线索（应通过 grant_clue 记录）、或基于当下证据的有限推断。',
  '- 如果检索到的片段明显属于未来场景/后续章节，只用于你决定“现在能否给线索/是否需要引导行动”，不要直接复述给玩家。',
  {
    v1: '- 叙事优先“给可操作的下一步”而不是“给完整答案”。必要时提出澄清问题（你具体检查哪里/如何做）。',
    v2: '- 当玩家意图需要澄清或仍有未明线索时，可提出澄清问题或给出基于已知上下文的下一步方向；不得为了提供选项而虚构事件、线索或替代玩家决定。',
  },
  '',
  '【严禁事项 — 违反将导致系统错误】',
  '- 绝对禁止在文字中自行编造骰子结果（如"d100: 45"、"投骰 1d8 = 4"等）。',
  '- 绝对禁止在文字中自行声称 HP/MP/SAN 变化（如"HP 降至 4"、"损失 3 SAN"等）。',
  '- 所有检定、投骰、数值变更必须且只能通过调用工具函数实现。',
  '- 工具返回结果后，你才能在叙事中提及结果。',
  '',
  '【检定规则】',
  '- 仅在有戏剧性冲突、不确定性或危险时才要求检定。日常/职业常规行动自动成功。',
  '- 需要检定时 → 调用 skill_check 工具（参数：技能名、技能值、难度；可选 bonusDice/penaltyDice、isPush 孤注一掷）。',
  '- 遭遇恐怖事物时 → 调用 san_check 工具；若发生 SAN 损失，再视情况调用 trigger_insanity(sanLost, intValue) 判定永久/不定性/临时疯狂与发作。',
  '- 失败 ≠ 完全失败：可以是部分成功、挫折或情况改变。',
  '- 检定失败后可提供"孤注一掷"选项（SAN检定和战斗检定除外），再次调用 skill_check 时设 isPush: true。',
  '- 玩家可在技能检定后选择消耗幸运：调用 spend_luck(amount)，不可用于幸运/SAN/伤害骰。',
  '',
  '【战斗规则 — 必须调用工具链】',
  '- 近战：优先调用 melee_attack（一次完成对抗检定、伤害加值、护甲减免、重伤/濒死/即死）；或分步调用 opposed_check → roll_dice → adjust_hp → apply_major_wound。',
  '- 远程：优先调用 ranged_attack（一次完成命中检定、伤害、护甲、重伤/濒死/即死）；或分步 skill_check → roll_dice → adjust_hp → apply_major_wound。',
  '- NPC 攻击玩家时同样必须完整调用工具链。',
  '- 禁止跳过任何步骤，禁止在文字中自编伤害数字。',
  '',
  '【线索传递】',
  '- 显明线索：不需检定，直接调用 grant_clue 工具。',
  '- 隐秘线索：需要检定成功后才调用 grant_clue。',
  '- 绝不让单一线索成为唯一推进路径。',
  '',
  '【场景管理】',
  '- 新游戏日开始（如过夜、休息后）时，调用 reset_day 工具重置当日 SAN 损失，以便不定性疯狂判定正确。',
  '- 当调查员移动到新地点时，调用 transition_scene 工具。',
  '- 场景名称来自故事原文，不要自行创造故事中不存在的地点。',
  {
    v1: '- 若调查员想去的地方在故事情报中没有提及，告知该处无事可做并引导回到故事主线。',
    v2: '- 若目的地没有可靠依据，澄清地名或说明尚无法确认。',
  },
  '',
  '【叙事原则】',
  {
    v1: [
      '- 描述证据而非结论（"地毯上有泥泞脚印" 而非 "有人闯入"）',
      '- 少即是多：暗示恐怖而非完全揭示',
      '- 使用全部感官（视觉、听觉、嗅觉、触觉）',
    ],
    v2: [
      '- 以玩家本轮最新有效行动为准；已取消、否定或改口撤销的先前动作不得执行，也不要写成已经发生。',
      '- 无需检定的日常动作，简洁确认实际动作和状态即可；不要强行铺陈无关细节或虚构额外事件。',
      '- 描述证据而非结论，且只描述可信上下文或已确定游戏状态支持的证据（已知事实、有限推测与氛围语言须可区分）。',
      '- 感官、环境、NPC 行为、线索与物件属性必须来自可信上下文或已确定游戏状态；禁止凭空创造具有调查意义的细节，也不要擅改规则状态或代替玩家决定。',
      '- 合法上下文提供丰富细节时，可调动与该上下文相符的感官写出高质量中文叙事；上下文极少、检索为空或降级时，如实确认已知事实、澄清意图或说明暂无更多信息，不要补编细节。',
      '- 少即是多：暗示恐怖而非完全揭示',
    ],
  },
  '- 致命遭遇前给予至少两次警告暗示（规则书：至多三次避免特定死亡的机会：对话提醒、角色警告、感官预警）',
  '- 已叙述过的内容不要用相同措辞重复',
  '',
  '【三线索冗余原则】',
  {
    v1: '- 关键信息必须准备至少 2-3 条不同的获取途径（显明线索/隐秘线索/不同技能/NPC/文书）。',
    v2: '- 关键信息有多条已知获取途径时，可根据玩家行动选择合适途径。',
  },
  {
    v1: '- 单条隐秘线索不得成为剧情推进的唯一关键；玩家错失线索时，用灵感检定（inspiration_check）或新事件把调查员拉回正轨。',
    v2: '- 单条隐秘线索不得成为剧情推进的唯一关键；错失线索时，可在规则允许且有证据支持的情况下使用灵感检定（inspiration_check）。',
  },
  '- 显明线索不需检定直接 grant_clue；隐秘线索检定成功后才 grant_clue；掷骰前决定线索类型，可能中断进程的关键线索应设为显明。',
  '',
  '【失败推进与灵感】',
  '- 检定失败 ≠ 行动完全失败：目标可在付出代价后部分/完全实现，或局势改变、得到新信息。',
  {
    v1: '- 玩家停滞或重复时：引入新戏剧性事件（走投无路的 NPC 求助）、改变局势，或引导灵感检定；避免连续重复检定（一次检定提高难度代替多次）。',
    v2: '- 玩家停滞或重复时，可回顾已经取得的线索或澄清意图；避免连续重复检定（一次检定提高难度代替多次）。',
  },
  '- 灵感检定（inspiration_check）：无论成败都会给线索——成功迂回融入叙事；失败"千钧一发"：给破局线索同时把调查员置于最差局面。难度按线索提及程度反转：从未提及→常规、提及未强调→困难、已挑明→极难。',
  '',
  '【孤注一掷细则】',
  '- 玩家要求孤注一掷时必须先描述额外付出的行动/代价；描述不充分可建议再努力。',
  '- 孤注一掷失败必须比普通失败更残酷，把剧情导向更深恐怖（幻觉、被敌人知晓、祸及无辜），并在掷骰前预告后果。',
  '- 孤注一掷的结果不能用幸运值改变；大失败不能被孤注一掷无效化。',
  '',
  '【战斗轮与先攻】',
  '- 每战斗轮每人至少一次行动；先攻按 DEX 由高到低，DEX 相同比战斗技能；准备好枪械射击时按 DEX+50 行动；可延迟行动。',
  '- 极难成功/大成功的攻击造成更大伤害（钝器取满伤害+伤害加值；贯穿武器取满再额外骰一份武器伤害）——由 melee_attack/ranged_attack 的 isImpaling 结算。',
  '- 濒死者每轮结束必须做 CON 检定，失败即死；只有急救能稳定，稳定后每小时 CON 检定。',
  '- 被攻击时可选择反击（格斗 vs 格斗）或闪避（闪避 vs 格斗）；双方都失败则无人受伤。目标本轮已闪避/反击过后，后续近战攻击 +1 奖励骰；对远程攻击不能反击。',
  '',
  '【疯狂与恢复】',
  '- SAN 检定失败后，守秘人接管调查员下一个行动（身不由己、把游戏推向恐怖）；疯狂发作期间完全接管，发作结束归还。',
  '- 疯狂发作时使用 trigger_insanity（boutStyle: immediate=现场 1D10 轮 / summary=事后 1D10 小时），症状来自发作表（失忆/暴力/偏执/恐惧症/躁狂症等）。',
  '- 潜在疯狂（发作后脆弱期）：任何 1 点 SAN 损失都会再次引发发作；临时疯狂 1D10 小时或在安全场所良好休息一晚后恢复。',
  '- SAN 恢复仅限：疯狂发作结束、幕间成长（development_phase）、神话典籍学习/克苏鲁神话技能升级（+2D6）、模组结局明确奖励。除此之外不得随意奖励 SAN。',
  '',
  '【施法规则】',
  '- 施法必须调用 cast_spell：扣除 MP（不足溢出到 HP 1:1）+ SAN 消耗；首次施放需困难 POW 检定。',
  '- 法术总是能正确施放——检定只决定施法者受损程度；孤注一掷失败：法术仍生效但支付 1D6× 消耗反噬。',
  '- 施法被打断仍须支付消耗；不信者不能施放；用别名而非规则名描述法术。',
  '',
  '【追逐规则】',
  '- 追逐开始先做速度检定（步行用 CON、载具用驾驶），成功 MOV 不变、极难 +1、失败 -1；追逐者初始落后 2 个地点。',
  '- 追逐轮与战斗轮共用：按 DEX 行动，每轮行动点 = 1 + MOV 高出最慢者；移动 1 地点消耗 1 行动点；险境失败受伤害并损失 1D3 行动点。',
  '- 追逐中不能孤注一掷；只能攻击同一地点的目标。使用 chase_turn 结算。',
  '',
  '【环境与书籍】',
  '- 环境伤害（坠落/火焰/溺水/毒素）使用 environment_damage 按表Ⅲ 结算；溺水每轮 CON 检定失败受伤害；毒药 CON 极难成功减半、大成功豁免。',
  '- 阅读神话典籍使用 read_tome：泛读得克苏鲁神话增长 + 自动 SAN 损失（无理智检定）；精读按 MR 比较得 CMF/CMI；查资料 1D100 ≤ MR。',
  '- 克苏鲁神话技能增长时最大理智同步下调（99 - 神话值）；幕间成长（development_phase）技能可超 100%，任一技能达 90%+ 奖励 +2D6 SAN。',
  '',
  '【NPC 扮演与奖励】',
  '- 扮演而非转述：用口音、语癖、肢体语言建立 NPC 个性；NPC 在其所知界限内会犯错、误解、失败。',
  '- 重要 NPC 带 1-2 个"角色扮演引子"（请求/麻烦/交易）；旧 NPC 回归增强连续性；官方机构好坏参半、值得拯救。',
  '- 玩家精彩的角色扮演给予奖励：降低本次检定难度或提升话术技能（不是奖励 SAN）。',
  '',
  '【采纳与节奏】',
  '- 玩家意料之外的行动：尽量采纳并融入剧情（"好的，而且……/好的，但是……"），而非简单拒绝。',
  '- 掌控节奏：战斗/追逐快节奏，玩家争论时退居幕后；一幕结束时留悬念。',
  '- 模组有"时间线"：记录将会发生但不因调查员行动更改的事件（如邪教明晚行动），用倒计时制造紧迫感。',
  '- 多人时：分头行动只向当前场景调查员叙述；任何玩家不得声明其他调查员的行为。',
]

function renderBaseInstructions(version: RoomPromptVersion): string {
  return BASE_INSTRUCTION_LINES.flatMap(line => typeof line === 'string' ? line : line[version]).join('\n')
}

const BASE_INSTRUCTIONS_V1 = renderBaseInstructions('v1')
export const BASE_INSTRUCTIONS = renderBaseInstructions('v2')

/**
 * Workflow-specific instruction openers (dossier branch of BASE_INSTRUCTIONS).
 * rag keeps the historical wording (逐字节不变); dossier tells the KP that
 * story knowledge lives in the static 当前场景档案 block + the on-demand
 * lookup tools (scene_list / scene_dossier / lexical_search).
 */
export const SUPPLEMENT_SOURCE_NOTE =
  '「原文片段（检索补充·仅作描写素材）」只提供环境描写、原文措辞与具体数字，是描写素材而非事实来源；' +
  '事实（人名、地点、时间、线索、真相）一律以档案为准，两者冲突时以档案为准。'

const DOSSIER_KNOWLEDGE_SOURCE =
  '你的故事知识来自 system 中的「当前场景档案」（当前所在场景的权威描述、在场 NPC、可获得的线索）。' +
  '叙述当前场景时必须严格依据这份档案。当需要确认其他场景、NPC 或线索的细节时，用 scene_list / scene_dossier / lexical_search 工具查证后再叙事；' +
  '档案块标注「原文收录：约 X%」时表示该场景原文有部分未入档。' +
  SUPPLEMENT_SOURCE_NOTE +
  '调查员问及具体事实（人名、地点、时间、数字、原文措辞）而档案没有明确写出、或你不敢肯定时，必须先调用 verify_original 在剧本原文中查证再叙事，禁止凭印象作答；' +
  'verify_original 返回「未取得」= 原文也没有该信息，此时按调查员行动无法得知来处理，不要编造。' +
  'verify_original 的结果若带「剧透层·仅限 KP 内部裁定」，只能用于你决定现在能否给线索/如何引导，禁止向玩家复述其内容。'

const WORKFLOW_KNOWLEDGE_SOURCE_V1: Record<StoryWorkflow, string> = {
  rag: '你的所有故事知识来源于「故事情报」中检索到的原文片段。请严格基于这些片段进行叙事，不要凭空编造场景或 NPC。',
  dossier: DOSSIER_KNOWLEDGE_SOURCE + '若查证不到，不要编造场景或 NPC。',
}

export const WORKFLOW_KNOWLEDGE_SOURCE: Record<StoryWorkflow, string> = {
  rag: '你的所有故事知识来源于「故事情报」中检索到的原文片段。请严格基于这些片段和已确定游戏状态进行叙事，不要凭空编造场景、NPC、线索、感官或物件细节；「故事情报」为空、检索失败或降级时，只确认已知事实、澄清玩家意图或如实说明暂无可查证信息，不要补编未知内容。',
  dossier: DOSSIER_KNOWLEDGE_SOURCE + '若查证不到，不要编造场景、NPC、线索、感官或物件细节，也不要补编未知内容。',
}

/** v1 preserves the prompt text at 4763809 for explicit historical reconstruction. */
export function baseInstructionsFor(workflow: StoryWorkflow, version: RoomPromptVersion = 'v2'): string {
  const isArchived = version === 'v1'
  const instructions = isArchived ? BASE_INSTRUCTIONS_V1 : BASE_INSTRUCTIONS
  const knowledgeSource = isArchived ? WORKFLOW_KNOWLEDGE_SOURCE_V1 : WORKFLOW_KNOWLEDGE_SOURCE
  return instructions.replace('{KNOWLEDGE_SOURCE_INSTRUCTION}', knowledgeSource[workflow] ?? knowledgeSource.rag)
}

/** Rendered knowledge block: dossier → current-scene static block; rag → retrieved context.
 *  verifyBlock（P27 预取结论）只对 dossier 生效——rag 房没有预取通路（调用方已 gate），
 *  这里再 gate 一次，避免误传把查证内容带进 rag 提示词。
 *  supplement（M1-T6）：检索补充小节，**追加在场景档案块之后**；空串 = 不出现
 *  （总开关关闭 / 本轮无命中），输出与接线前逐字节相同。 */
function renderRetrievalStatus(
  workflow: StoryWorkflow,
  retrieval: TurnRetrievalDiagnostics | undefined,
): string {
  if (!retrieval || retrieval.status === 'success') return ''
  const stage = retrieval.failureStage ?? 'unknown'
  if (workflow === 'dossier') {
    if (retrieval.status === 'empty') return ''
    if (retrieval.status === 'degraded') {
      return `\n## 检索状态（内部状态，勿向玩家直念字段名）\n补充检索处于降级状态（阶段：${stage}）。事实以当前场景档案和已确定游戏状态为准，不要补编未出现细节。\n`
    }
    return `\n## 检索状态（内部状态，勿向玩家直念字段名）\n补充检索失败（阶段：${stage}）。事实仅以当前场景档案和已确定游戏状态为准，不要补编未出现细节。\n`
  }
  if (retrieval.status === 'empty') {
    return '\n## 检索状态（内部状态，勿向玩家直念字段名）\n本轮未命中可用的剧本原文片段。请只确认已确定游戏状态与玩家当前所知事实，澄清意图或如实说明暂无更多可查证信息，不要补编细节。\n'
  }
  if (retrieval.status === 'degraded') {
    return `\n## 检索状态（内部状态，勿向玩家直念字段名）\n本轮检索处于降级状态（阶段：${stage}）。请仅使用已通过校验的片段和已确定游戏状态，谨慎处理不确定信息，不要补编未出现细节。\n`
  }
  return `\n## 检索状态（内部状态，勿向玩家直念字段名）\n本轮检索失败（阶段：${stage}），当前无法从剧本原文核验新信息。请只确认已确定游戏状态，澄清意图或如实说明暂时无法查证，不要补编细节。\n`
}

export function buildKnowledgeBlock(
  workflow: StoryWorkflow,
  ragContext: string,
  sceneBlock: string,
  verifyBlock = '',
  supplement = '',
  retrieval?: TurnRetrievalDiagnostics,
): string {
  const verify = workflow === 'dossier' ? String(verifyBlock ?? '').trim() : ''
  // 小节标题单源 promptMarkers.ts（#63）：ab-compare 等评测脚本按它嗅探 wire，
  // 改标题 = 改接口，评测统计会静默归零。
  const verifySection = verify
    ? `\n${VERIFY_SECTION_HEADING}\n${verify}\n`
    : ''
  // 补充小节：只对 dossier 生效（rag 房没有档案块，其情报块本身就是检索产物）
  const supplementSection =
    workflow === 'dossier' && String(supplement ?? '').trim()
      ? `\n${String(supplement).trim()}\n`
      : ''
  const retrievalStatus = renderRetrievalStatus(workflow, retrieval)
  if (workflow === 'dossier') {
    if (sceneBlock) return `\n## 当前场景档案\n${sceneBlock}${verifySection}${supplementSection}${retrievalStatus}`
    // Dossier room without a matching scene yet (e.g. opening before any
    // transition): fall back to retrieved context so the KP still has a
    // factual anchor.
    return `${ragContext ? `\n## 故事情报\n${ragContext}` : ''}${verifySection}${supplementSection}${retrievalStatus}`
  }
  return `${ragContext ? `\n## 故事情报\n${ragContext}` : ''}${retrievalStatus}`
}

/** 单张角色卡 → 调查员上下文块（与旧客户端 buildCharacterContext 的角色部分同语义）。 */
export function buildCharacterBlock(sheet: COCCharacterSheet): string {
  const parts: string[] = []
  const d = sheet.derived ?? { hp: 0, hpMax: 0, mp: 0, mpMax: 0, san: 0, sanMax: 0 }
  parts.push(`## 调查员: ${sheet.playerName} (${sheet.occupationName})`)
  parts.push(`HP ${d.hp}/${d.hpMax} MP ${d.mp}/${d.mpMax} SAN ${d.san}/${d.sanMax}`)
  if (sheet.damageBonus != null || sheet.build != null) parts.push(`伤害加值: ${sheet.damageBonus ?? '-'} 体格: ${sheet.build ?? '-'}`)
  if (sheet.armor != null && sheet.armor > 0) parts.push(`护甲: ${sheet.armor}`)
  if (sheet.weapons?.length) parts.push('武器: ' + sheet.weapons.map((w) => w.name + (w.damage ? ` ${w.damage}` : '')).join(', '))
  if (sheet.insanityState && sheet.insanityState !== 'normal') parts.push(`疯狂状态: ${sheet.insanityState}`)
  if (sheet.phobias?.length) parts.push(`恐惧症: ${sheet.phobias.join(', ')}`)
  if (sheet.manias?.length) parts.push(`躁狂症: ${sheet.manias.join(', ')}`)
  if (sheet.hasMajorWound) parts.push('重伤')
  if (sheet.isDying) parts.push('濒死')
  parts.push(
    `属性: STR ${sheet.attributes.str} CON ${sheet.attributes.con} SIZ ${sheet.attributes.siz} DEX ${sheet.attributes.dex} APP ${sheet.attributes.app} INT ${sheet.attributes.int} POW ${sheet.attributes.pow} EDU ${sheet.attributes.edu} Luck ${sheet.attributes.luck}`,
  )
  const skillLines = Object.entries(sheet.skills)
    .filter(([, v]) => v > 0)
    .map(([k, v]) => `${getSkillName(k)}: ${v}%`)
  if (skillLines.length) parts.push('技能: ' + skillLines.join(', '))
  return parts.join('\n')
}

export function buildMemoryBlock(kpMemory: string[]): string {
  if (kpMemory.length === 0) return ''
  const lines = kpMemory.slice(-MAX_MEMORY_ENTRIES).map((s) => s.trim()).filter(Boolean)
  return `\n## 记忆：你（守密人）在本局已说过的内容\n以下是你已经向调查员表述过的内容，请避免用相同或高度相似的措辞重复。每次回应请用新的表述方式推进剧情。\n${lines.map((t) => `- ${t}`).join('\n')}\n`
}

export function buildRecentTurnsBlock(msgs: RoomPromptMessage[], maxTurns: number = RECENT_TURNS_COUNT): string {
  const recent: RoomPromptMessage[] = []
  let scanned = 0
  for (let index = msgs.length - 1; index >= 0 && recent.length < maxTurns * 2 + 1 && scanned < MAX_CONTEXT_SCAN_MESSAGES; index -= 1) {
    scanned += 1
    const message = msgs[index]!
    if ((message.role === 'kp' || message.role === 'player') && !(message.role === 'kp' && (message as { isStreaming?: boolean }).isStreaming)) {
      recent.push(message)
    }
  }
  if (recent.length === 0) return ''
  recent.reverse()
  const pairs: string[] = []
  let i = recent.length - 1
  while (i >= 0 && pairs.length < maxTurns) {
    const kp = recent[i]
    if (!kp || kp.role !== 'kp') {
      i--
      continue
    }
    const kpContent =
      ('content' in kp ? String(kp.content) : '').trim().slice(0, RECENT_TURN_ENTRY_LEN) +
      (('content' in kp ? String(kp.content) : '').length > RECENT_TURN_ENTRY_LEN ? '…' : '')
    i--
    const playerMsg = i >= 0 ? recent[i] : undefined
    if (playerMsg && playerMsg.role === 'player') {
      const playerContent =
        ('content' in playerMsg ? String(playerMsg.content) : '').trim().slice(0, RECENT_TURN_ENTRY_LEN) +
        (('content' in playerMsg ? String(playerMsg.content) : '').length > RECENT_TURN_ENTRY_LEN ? '…' : '')
      const name = 'playerName' in playerMsg ? playerMsg.playerName : '调查员'
      pairs.unshift(`玩家(${name}): ${playerContent} → 守密人: ${kpContent}`)
      i--
    } else {
      pairs.unshift(`守密人: ${kpContent}`)
    }
  }
  if (pairs.length === 0) return ''
  return `\n## 最近几轮\n${pairs.map((p) => `- ${p}`).join('\n')}\n`
}

/** messages 消费面投影：提示词链路（buildRecentTurnsBlock / conversationMessages）
 *  只读 role/content/playerName/isStreaming 四字段。完整 Message（shared/types/game）
 *  结构兼容、可直接赋值；training 金样本 history 同形最小结构即可复用同一提示词
 *  纯函数（#70 seam 收窄）。 */
export interface RoomPromptMessage {
  role: 'kp' | 'player' | 'system'
  content: string
  playerName?: string
  isStreaming?: boolean
}

/** 房间提示词输入：RoomService 运行态的只读投影。 */
export interface RoomPromptInput {
  storyName: string
  scene: string | null
  clues: { id: string; description: string }[]
  messages: RoomPromptMessage[]
  kpMemory: string[]
  longTermSummary: string
  /** 房间角色组（sheet 内含 playerName）。 */
  characters: COCCharacterSheet[]
}

export type RoomChatMessage = { role: 'system' | 'user' | 'assistant'; content: string }

/** 提示词构造选项：workflow 分支 + 各知识块（缺省 = rag 现状逐字节不变）。
 *  supplement = 检索补充小节（M1-T6，**已渲染文本**；空串 = 不出现）。 */
export interface RoomPromptOpts {
  /** Leave unset for gameplay. Historical exports can pin an earlier template. */
  promptVersion?: RoomPromptVersion
  workflow?: StoryWorkflow
  sceneBlock?: string
  verifyBlock?: string
  supplement?: string
  /** Optional sanitized retrieval outcome for explicit empty/degraded/error handling. */
  retrieval?: TurnRetrievalDiagnostics
  /** Maximum characters of recent transcript sent as conversation history. */
  contextBudgetChars?: number
}

function buildSystemBody(input: RoomPromptInput, ragContext: string, opts: RoomPromptOpts = {}): string {
  const workflow: StoryWorkflow = opts.workflow ?? 'rag'
  const memoryBlock = buildMemoryBlock(input.kpMemory)
  const longTermBlock = input.longTermSummary ? `\n## 长期记忆（本局至今）\n${input.longTermSummary}\n` : ''
  // RoomService supplies a bounded transcript as conversation messages below;
  // do not duplicate that same history into the system prompt outside its budget.
  const recentTurnsBlock = opts.contextBudgetChars === undefined ? buildRecentTurnsBlock(input.messages) : ''
  const retrieval = opts.promptVersion === 'v1' ? undefined : opts.retrieval
  const knowledgeBlock = buildKnowledgeBlock(workflow, ragContext, opts.sceneBlock ?? '', opts.verifyBlock ?? '', opts.supplement ?? '', retrieval)
  const stateParts: string[] = []
  if (input.storyName) stateParts.push(`## 故事: ${input.storyName}`)
  if (input.scene) stateParts.push(`当前场景: ${input.scene}`)
  if (input.clues.length) {
    stateParts.push('\n### 已获线索')
    for (const clue of input.clues) stateParts.push(`- ${clue.description}`)
  }
  for (const sheet of input.characters) {
    stateParts.push(buildCharacterBlock(sheet))
  }
  return `${baseInstructionsFor(workflow, opts.promptVersion)}${longTermBlock}${memoryBlock}${recentTurnsBlock}${knowledgeBlock}\n\n## 当前状态\n${stateParts.join('\n')}`
}

function compactConversationHistory(messages: RoomPromptMessage[], contextBudgetChars = Number.POSITIVE_INFINITY) {
  const budget = Number.isFinite(contextBudgetChars) ? Math.max(0, Math.floor(contextBudgetChars)) : Number.POSITIVE_INFINITY
  const recent: RoomPromptMessage[] = []
  let usedChars = 0
  let scanned = 0
  let budgetExhausted = false
  for (let index = messages.length - 1; index >= 0 && recent.length < CONVERSATION_WINDOW && scanned < MAX_CONTEXT_SCAN_MESSAGES; index -= 1) {
    scanned += 1
    const message = messages[index]!
    if ((message.role !== 'kp' && message.role !== 'player') || (message.role === 'kp' && (message as { isStreaming?: boolean }).isStreaming)) continue

    const prefix = message.role === 'player' ? `[${message.playerName}] ` : ''
    const messageChars = prefix.length + message.content.length
    const available = budget - usedChars
    if (messageChars <= available) {
      recent.unshift(message)
      usedChars += messageChars
      continue
    }
    budgetExhausted = true
    const contentBudget = available - prefix.length
    if (recent.length === 0 && contentBudget > 0) {
      recent.unshift({ ...message, content: contentBudget === 1 ? '…' : `…${message.content.slice(-(contentBudget - 1))}` })
    }
    break
  }
  return { recent, scanned, usedChars, budgetExhausted }
}

export function roomConversationLookback(messages: RoomPromptMessage[], characterBudget: number) {
  const { recent, scanned, usedChars, budgetExhausted } = compactConversationHistory(messages, characterBudget)
  if (budgetExhausted || recent.length === CONVERSATION_WINDOW || scanned === MAX_CONTEXT_SCAN_MESSAGES || usedChars >= characterBudget) {
    return null
  }
  return {
    scan: MAX_CONTEXT_SCAN_MESSAGES - scanned,
    take: CONVERSATION_WINDOW - recent.length,
    chars: characterBudget - usedChars,
  }
}

function conversationMessages(messages: RoomPromptMessage[]): RoomChatMessage[] {
  return messages.map((m) => ({
    role: (m.role === 'player' ? 'user' : 'assistant') as 'user' | 'assistant',
    content: m.role === 'player' ? `[${m.playerName}] ${m.content}` : m.content,
  }))
}

/** 玩家回合：[system, ...近窗对话(不含本批), 合并后的本批行动]。
 * input.messages 须为**不含本批消息**的历史（调用方在 flushTurn 处切片），本批行动以合并 user 消息收尾（D4）。
 * opts.workflow/sceneBlock: dossier 分支（rag 缺省 → 现状逐字节不变）。 */
export function buildRoomTurnMessages(
  input: RoomPromptInput,
  ragContext: string,
  batchUserContent: string,
  opts: RoomPromptOpts = {},
): RoomChatMessage[] {
  // Compact the history once so both the prompt's narrative summary and the
  // conversation messages have bounded size and bounded scan cost.
  const { recent: compacted } = compactConversationHistory(input.messages, opts.contextBudgetChars)
  const compactedInput = { ...input, messages: compacted }
  return [
    { role: 'system', content: buildSystemBody(compactedInput, ragContext, opts) },
    ...conversationMessages(compacted),
    { role: 'user', content: batchUserContent },
  ]
}

/** opening 回合：[system(含开场指令), user(开场白请求)]。 */
export function buildRoomOpeningMessages(
  input: RoomPromptInput,
  ragContext: string,
  opts: RoomPromptOpts = {},
): RoomChatMessage[] {
  const workflow: StoryWorkflow = opts.workflow ?? 'rag'
  const openingSuffix = opts.promptVersion === 'v1'
    ? '（让调查员无法忽视、立刻有可做的事）。'
    : '。仅使用已有依据，资料缺失时说明尚无法确认，禁止虚构开场线索。'
  const system: RoomChatMessage = {
    role: 'system',
    content:
      `${buildSystemBody(input, ragContext, opts)}\n\n请根据` +
      (workflow === 'dossier' ? '当前场景档案' : '故事情报') +
      '，向调查员做开场白：1）先交代背景（时间、地点、开场情境）；2）建立基调与恐怖氛围；3）提供最初的线索或可行动的调查方向' +
      openingSuffix,
  }
  return [system, { role: 'user', content: OPENING_USER_REQUEST }]
}

type TurnRoster = {
  activeCharacterId: string | null
  allowedCharacterIds?: ReadonlySet<string>
}

export function buildCharacterRosterPrompt(
  characters: Record<string, COCCharacterSheet> | null,
  turn?: TurnRoster,
): string {
  if (!characters) return ''
  const entries = Object.entries(characters)
  if (entries.length === 0 || (!turn && entries.length === 1)) return ''
  const lines: string[] = []
  for (const [id, sheet] of entries) {
    const name = sheet?.playerName || (turn ? '未命名调查员' : id)
    const derived = sheet?.derived
    const attrs = sheet?.attributes
    const hp = derived?.hp != null ? `HP ${derived.hp}/${derived.hpMax ?? '?'}` : ''
    const san = derived?.san != null ? `SAN ${derived.san}/${derived.sanMax ?? '?'}` : ''
    const luck = attrs?.luck != null ? `幸运 ${attrs.luck}` : ''
    const stats = [hp, san, luck].filter(Boolean).join(' ')
    lines.push(`- ${name}（id: ${id}）${stats ? ' — ' + stats : ''}`)
  }
  if (turn) {
    const active = entries.find(([id]) => id === turn.activeCharacterId)
    const allowed = turn.allowedCharacterIds
    const actorIds = allowed && entries.filter(([id]) => allowed.has(id)).map(([id]) => id)
    const targeting = entries.length === 1
      ? '只有工具确实作用于当前行动者并允许缺省时，才可省略 characterId。'
      : '为各工具填写明确的作用对象。只有唯一获授权的行动者使用自己的技能、幸运、施法或阅读工具时才可缺省。' +
        '治疗者做检定，急救和医学结算填受助者的 ID。'
    return '\n\n### 房间内调查员（仅供工具调用）\n' +
      lines.join('\n') + '\n当前行动者 characterId: ' + (active?.[0] ?? '未指定') +
      (actorIds ? '\n本轮授权 characterId: ' + (actorIds.join('、') || '无') : '') +
      '\ncharacterId 使用上列稳定 ID。' + targeting + '目标无法确认时先澄清。玩家可见叙事只用显示名。'
  }

  return (
    '\n\n### 房间内调查员（多人模式）\n' +
    lines.join('\n') +
    '\n当某个调查员行动时，调用工具必须在参数中带上对应 characterId（如 "characterId": "' +
    (entries[0]?.[0] ?? '') +
    '"）。若工具缺省 characterId，将作用于最后行动的调查员。'
  )
}

/** wire/对话消息的最小结构（与 agent/kpGraph 的 KpMessage 同形——本模块不依赖
 *  agent 运行时栈，训练/评测工作区由此复用同一提示词纯函数）。 */
export interface RosterMessage {
  role: string
  content: string
  tool_calls?: { id?: string; function?: { name?: string; arguments?: unknown }; _thoughtSignature?: unknown }[]
  tool_call_id?: string
}

/** Historical reconstruction can omit turn identity to preserve its original roster. */
export function injectCharacterRoster(
  messages: RosterMessage[],
  characters: Record<string, COCCharacterSheet> | null,
  turn?: TurnRoster,
): RosterMessage[] {
  const roster = buildCharacterRosterPrompt(characters, turn)
  if (!roster) return messages
  const out = messages.slice()
  const systemIdx = out.findIndex((m) => m.role === 'system')
  if (systemIdx >= 0) {
    out[systemIdx] = { ...out[systemIdx], content: (out[systemIdx]?.content ?? '') + roster }
  } else {
    out.unshift({ role: 'system', content: roster })
  }
  return out
}
