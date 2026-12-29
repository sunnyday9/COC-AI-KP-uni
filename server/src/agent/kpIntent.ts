/**
 * Lightweight, deterministic KP intent vocabulary shared by the real graph
 * and the MOCK_AI provider. Keeping this leaf free of LangGraph dependencies
 * prevents provider setup and room tests from loading the full graph merely
 * to classify a player message.
 */

const INTENT_RULES_ORDER: Array<{ re: RegExp; intent: string }> = [
  // dossier 查证词：叙事性信息动作 → narrative（避免误判 investigate 强制授线索）
  { re: /情报确认|查证一下|查一下档案|查阅档案|确认一下/, intent: 'narrative' },
  { re: /战斗|攻击|开枪|射击|格斗|挥拳|扑向|砍|捅刺|(?:刀|匕首|长矛)刺|(?<!讽)刺(?:向|杀|击|中|伤|穿|入|[他她它你]|敌人|对方|目标|怪物)/, intent: 'combat' },
  { re: /撬锁|开锁|侦查检定|聆听检定/, intent: 'skill_check' },
  // 调查(?!员): the word 调查员 (investigator) must NOT trigger an action.
  { re: /侦查|搜索|检查|查看|搜寻|翻找|搜查|调查(?!员)/, intent: 'investigate' },
  { re: /恐怖|疯狂|尖叫|理智|诡异|吓人|毛骨悚然/, intent: 'san_encounter' },
  { re: /对话|询问|交谈|打听|说服|恐吓|问.{0,6}(?:情况|消息|下落)/, intent: 'talk_npc' },
  { re: /移动|前往|走到|走进|进入|来到|离开|跑去|奔向/, intent: 'move' },
  { re: /使用|掏出|拿出|服用|佩戴/, intent: 'use_item' },
  { re: /骰|检定|投掷/, intent: 'skill_check' },
]

export type ActionResolutionSource = 'active' | 'cancellation' | 'past_report' | 'quoted' | 'none'

export interface PlayerActionResolution {
  intent: string | null
  source: ActionResolutionSource
  effectiveText: string
  noTools: boolean
  blockedTools: string[]
}

const BLOCKED_TOOLS_BY_INTENT: Record<string, string[]> = {
  combat: ['skill_check', 'opposed_check', 'melee_attack', 'ranged_attack', 'roll_dice', 'adjust_hp', 'apply_major_wound'],
  skill_check: ['skill_check', 'opposed_check', 'roll_dice', 'inspiration_check', 'spend_luck', 'first_aid', 'medicine'],
  investigate: ['grant_clue', 'skill_check', 'scene_list', 'scene_dossier', 'lexical_search', 'verify_original'],
  san_encounter: ['san_check', 'trigger_insanity', 'adjust_san'],
  move: ['transition_scene', 'scene_list', 'scene_dossier', 'lexical_search', 'verify_original', 'skill_check', 'spend_luck'],
  use_item: ['skill_check', 'first_aid', 'medicine', 'spend_luck', 'adjust_mp', 'adjust_san', 'adjust_hp', 'grant_clue'],
  talk_npc: ['skill_check', 'opposed_check', 'spend_luck', 'inspiration_check', 'grant_clue'],
  endgame: ['end_game'],
}

const ENDGAME = /结束冒险|完结|封存|不玩了|团灭|永久疯狂|成功逃离|真相大白|终止游戏|结局吧|到此为止/
const QUOTED = /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|'[^']*(?:'|$)/g
const PAST = /^(?:我们?|他|她|你|对方)?(?:刚才|刚刚|之前|此前|先前|原本|原先|本来|本想|原想|曾经|上次|昨天|说过|说错|还没动手|还没有动手)/
const CANCEL = /取消|撤销|撤回|作废|放弃|停止|停手|算了(?!算)|收回(?:刚才|之前|命令|行动)/
const NEGATED = /(?:不再|不要|不必|不用|不想|并非|没有|尚未|并未|拒绝|禁止|别(?!人|的|处)|没|不)(?:再|也|打算|准备|做|想|要|会|愿意|去|进行|继续|立刻|是|动|碰|拿|使用|发动|尝试|执行|让|给|向|对|用|[一二三]次)*$/
const REVISION = /改成|改为|改做|改用|换成|转而|改主意|改变主意|而是/
const MUNDANE = /(?:拿走|拿起|放下|收好|收起|带走|拿回|取回)(?:了)?(?:自己的|我自己的)|(?:只|仅)(?:拿|收好|站|等|坐|留在)|站在?原地|把自己的[^，。；！？]{1,20}(?:收好|收起|拿走|拿起|放下)/
const POSITIVE = /不得不|忍不住|毫不犹豫|别忘了|不要忘记|不顾一切|不停地?|不假思索|不动声色|特别|分别|告别|区别/g

function intents(text: string): string[] {
  const hits = INTENT_RULES_ORDER.filter(rule => rule.re.test(text)).map(rule => rule.intent)
  if (ENDGAME.test(text)) hits.push('endgame')
  return hits
}

function isNegated(text: string): boolean {
  const clean = text.replace(POSITIVE, '').replace(/\s+/g, '')
  if (CANCEL.test(clean)) return true
  const matches = [...INTENT_RULES_ORDER.map(rule => rule.re), ENDGAME]
    .map(re => clean.search(re)).filter(i => i >= 0)
  if (matches.length) {
    const prefix = clean.slice(0, Math.min(...matches))
    return NEGATED.test(prefix) || /(?:不要|不再|不打算|并不|别再|没有|拒绝|禁止).{0,10}$/.test(prefix)
  }
  return /^(?:我们?|先|我先)?(?:不要|不再|不动|不去|不碰|不拿|别碰|别动|别拿|不做|放弃|算了)/.test(clean)
}

type Resolution = { retained: string[]; removed: Set<string>; source: ActionResolutionSource }

/** Resolve corrections within one speaker's message, never across a merged room turn. */
function resolveStatement(raw: string): Resolution {
  const removed = new Set<string>()
  const retained: string[] = []
  function discard(text: string) {
    for (const intent of intents(text)) removed.add(intent)
  }
  const text = raw.replace(/^\s*(?:【[^】]+】|\[[^\]]+\])\s*/, '').replace(QUOTED, quote => {
    if (intents(quote).length) {
      discard(quote)
    }
    return ' '
  })
  let source: ActionResolutionSource = removed.size ? 'quoted' : 'none'
  const clauses = text.split(/(?<=[，,。；;！!？?\n])|(?=只(?:拿|收|站|做|是|看|想)|而是|转而|现在|改成|改为|改做|改用|换成|然后|接着|随后|但我|我改)/)
  for (const part of clauses) {
    const clause = part.trim()
    if (!clause || /^[，,。；;！!？?]+$/.test(clause)) continue
    const words = clause.replace(/[，,。；;！!？?]+$/, '').trim()
    const past = PAST.test(words)
    const negated = isNegated(words)
    const revision = REVISION.test(words)
    if (!past && (revision || CANCEL.test(words))) {
      const cancelled = intents(words)
      for (let i = retained.length - 1; i >= 0; i--) {
        if (revision && /^(?:我|然后|现在)$/.test(retained[i])) continue
        if (revision || !cancelled.length || intents(retained[i]).some(intent => cancelled.includes(intent))) {
          discard(retained[i])
          retained.splice(i, 1)
        }
      }
    }
    if (negated || past) {
      discard(words)
      if (source === 'none' || CANCEL.test(words)) source = past ? 'past_report' : 'cancellation'
    } else if (!(source === 'quoted' && /^(?:我|他|她)?(?:说|提到|喊|问|转述)(?:了|过)?[：:]?$/.test(words))) {
      retained.push(clause)
    }
  }
  return { retained, removed, source }
}

export function resolvePlayerAction(userText: string): PlayerActionResolution {
  const raw = String(userText ?? '').trim()
  const statements = raw.split(/\n(?=【[^】]+】)/).map(resolveStatement)
  const inactive = new Set(statements.flatMap(s => [...s.removed]))
  const effectiveText = statements.map(s => s.retained.join('').replace(/^[，,。；;！!？?]+/, '').trim()).filter(Boolean).join('\n')
  const active = intents(effectiveText)
  const source: ActionResolutionSource = active.length ? 'active' : statements.find(s => s.source !== 'none')?.source ?? 'none'
  const intent = active.find(name => name !== 'endgame') ?? (source !== 'none' ? 'narrative' : null)
  const readAction = /读|看/
  const moveShortAction = /去(?!掉|年|世|除|留|声|过|了|拿|收|站|等|坐|找|碰|动|试|做|打|开|抢|攻击|侦查|检定|查)/
  const retainedLines = statements.map(s => s.retained.join('').replace(/^[，,。；;！!？?]+/, '').trim()).filter(Boolean)
  const mundaneOnly = retainedLines.length > 0 && retainedLines.every(line => MUNDANE.test(line))
  const hasUnclassifiedAction = /读|看|问|查证|帮助|急救|治疗|施法/.test(effectiveText) || moveShortAction.test(effectiveText)
  const noTools = !active.length && ((!!raw && !effectiveText) || mundaneOnly ||
    (source !== 'none' && !hasUnclassifiedAction))
  const needed = new Set(active.flatMap(name => BLOCKED_TOOLS_BY_INTENT[name] ?? []))
  if (!noTools) {
    if (readAction.test(effectiveText)) needed.add('grant_clue')
    if (moveShortAction.test(effectiveText)) needed.add('transition_scene')
  }
  const blocked = new Set([...inactive].flatMap(name => BLOCKED_TOOLS_BY_INTENT[name] ?? []))
  if (source !== 'none' && !active.length && !blocked.size) {
    for (const tool of BLOCKED_TOOLS_BY_INTENT.skill_check) blocked.add(tool)
  }
  const blockedTools = [...blocked].filter(name => !needed.has(name))
  return { intent: noTools ? 'narrative' : intent, source, noTools, effectiveText, blockedTools }
}

export function detectEndgameIntent(effectiveText: string): boolean {
  return ENDGAME.test(effectiveText)
}

export function classifyIntentByRules(userText: string): string | null {
  return resolvePlayerAction(userText).intent
}

/** Combat skills whose successful checks continue into a damage roll. */
export const COMBAT_SKILLS = ['格斗', '射击', '手枪', '步枪', '投掷', '弓术', '斧', '刀', '矛', '鞭', '拳']
