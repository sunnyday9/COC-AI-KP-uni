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
  { re: /移动|前往|走到|走进|进入|来到|离开|跑去|奔向|(?:走向|走去|走往)(?!原地|原处|原位)|(?:往|向|朝)(?!原地|原处|原位|(?:我|咱|我们)(?:这(?:边|里|儿)?|那(?:边|里|儿)?)?走)[^，。；！？]{1,8}走|返回|回到(?!原地|原处|原位)/, intent: 'move' },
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

export interface StatementClauseEntry {
  text: string
  speaker?: string
  expectedTools?: string[]
}

export interface PlayerActionResolutionDetails extends PlayerActionResolution {
  rawText: string
  retainedClauses: string[]
  withdrawnClauses: string[]
  retainedEntries: StatementClauseEntry[]
  withdrawnEntries: StatementClauseEntry[]
  withdrawnTokens: string[]
  activeIntents: string[]
  neededTools: string[]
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
  __read__: ['grant_clue'],
  __move__: ['transition_scene'],
}

const ALL_ACTION_TOOLS = [...new Set([
  ...Object.values(BLOCKED_TOOLS_BY_INTENT).flat(),
  'cast_spell', 'read_tome', 'chase_turn', 'reset_day', 'environment_damage', 'development_phase',
])]

const ENDGAME = /结束冒险|完结|封存|不玩了|团灭|永久疯狂|成功逃离|真相大白|终止游戏|结局吧|到此为止/
const QUOTED = /“[^”]*(?:”|$)|「[^」]*(?:」|$)|『[^』]*(?:』|$)|‘[^’]*(?:’|$)|"[^"]*(?:"|$)|'[^']*(?:'|$)/g
const PAST_UNFINISHED_VERB = '(?:动手|迈步|动身|开始|行动|出手|打开|进去|离开|走)'
const PAST = new RegExp(`^(?:我们?|他|她|你|对方)?(?:刚才|刚刚|之前|此前|先前|原本|原先|本来|本想|原想|曾经|上次|昨天|说过|说错|还没(?:有)?${PAST_UNFINISHED_VERB}|尚未${PAST_UNFINISHED_VERB})`)
const PAST_COMMA_LEAD = new RegExp(`(?:说过|说错|尚未${PAST_UNFINISHED_VERB}?|还没(?:有)?${PAST_UNFINISHED_VERB})$`)
const REPORT_CLAUSE = /^(?:上面|下面|里面|外面|背面|这里|那里|纸上|信上|告示上?|通知上?|牌子上?|黑板上?|墙上?|屏幕上?|书上|日志上|记录上|它|他|她|那|这).{0,8}(?:写着|写有|注明|印着|刻着|标着|显示|提到|记录着?|说(?:着)?|发现|停止|取消|放弃)|(?:发现|看到|看见|听到|显示|写着|写有|注明|印着|刻着|标着).{0,8}(?:取消|撤销|撤回|作废|放弃|停止)/
const CANCEL_LEAD = '(?:我|咱|我们|还是|等等|不过|但|那|就|先|现在|刚才|决定|打算|准备|要|把|将|立刻|立即|马上|赶紧|赶快|赶忙|只好|只能|直接|干脆|彻底|暂且|暂时|重新)*'
const CANCEL_DIRECT = new RegExp(`^${CANCEL_LEAD}(?:算了(?!算)|停手|收回(?:(?:刚才|之前|先前)?[^，。；！？]{0,8}(?:话|命令|行动|动作|决定|攻击|检定|侦查|移动)|(?:刚才|之前|先前))|不干了|不做了)(?:吧|了)?$`)
const CANCEL_PREFIX = new RegExp(`^${CANCEL_LEAD}(?:取消|撤销|撤回|作废|放弃|停止)`)
const CANCEL_WORLD_OBJECT = new RegExp(`^${CANCEL_LEAD}(?:取消|撤销|撤回|作废|放弃|停止)(?:聚会|活动|会议|预约|订单|资格|通知|航班|演出|比赛|行程|登记|运转|运行|呼吸|心跳|流动|工作|发出|响动|转动|渗漏|滴水|燃烧|晃动|摇晃|振动|哭泣|尖叫|流血|抵抗|挣扎|防守|希望|机会|逃跑|开关|按钮|标志|提示|牌|灯|阀|的(?:原因|理由|时间|地点|方式|位置|状态|情况|结果|消息|通知|提示|标志|信号))`)
const CANCEL_TRAILING = /(?:刚才|之前|先前|命令|行动|动作|检定|攻击|侦查|搜索|检查|移动|结束|回合).{0,6}(?:取消|撤销|撤回|作废|放弃|停止)(?:吧|了|掉)?$/
const NEGATED_READ_VERB = /(?<![照好难眼])(?:读(?![者物书本])|看(?:到|见)?(?!护|守|管|病|诊|法|待|重|轻|齐|来|起|似|出|成|作|错|好|坏|清|懂|透|破|样子))/
const MOVE_SHORT_VERB = /(?<![失死褪消抹免省删逝])去(?!(?:掉|年|世|除|留|声|过|了|找|碰|动|试|做|打|开|抢|攻击|侦查|检定|查|拿|收|站|等|坐|向|问|看|读|帮|救|治|谈|说|听|睡|吃|喝|买|卖|处|意|职))/
const REOPEN_READ = /(?:读|阅读|念)(?![者物书本])|(?<![照好难眼])看(?!护|守|管|病|诊|法|待|重|轻|齐|来|起|似|出|成|作|错|好|坏|清|懂|透|破|样子)着?[^，。；！？]{0,6}(?:告示|公告|便条|字条|纸条|通知|信|书|册|日记|记录|档案|文件|招牌|登记牌|牌子|黑板|时间表|课程表|演出牌|铭牌|说明)/
const REOPEN_MOVE = /去(?:往|到)?(?:走廊|大厅|门厅|庭院|花园|地下室|仓库|街道|楼上|楼下|后台|前台|隔壁|外面|里面|那边|那里|[^，。；！？的了着]{1,8}(?:室|厅|间|廊|楼|层|门|口|处|房|屋|棚|院|馆|台|站|港|场|街|路|巷|园|洞|梯|库|仓|窖|柜|堂|阁|亭|桥|塔|岸|边))/
const REOPEN_LISTEN = /(?:偷听(?!器|装置|设备|线|记录)|窃听(?!器|装置|设备|线|麦克风|记录|笔记)|聆听(?!技能|记录|者)|侧耳(?:倾听|听))/
const REOPEN_CARE = /(?:包扎|急救(?!箱|包|袋|用品|室|车|药|队|员|证|手册|指南|记录|笔记|知识|技能)|止血|治疗(?!药水|药|剂|费|室|床|记录|方案|手册|指南|仪|器|设备|过程|师|者|手段|效果)|医治|救治|护理(?!室|床|站|员|液|用品|包|箱|记录|手册|指南|费))/
const REOPEN_SPELL = /(?:施法|念咒|施展法术|吟唱法术|发动法术)(?!材料|道具|物品|工具|阵|书|笔记|记录|者|人|过程|痕迹|迹象|残留)/
const THIRD_PARTY_WATCHED = /(?:^|[，,。；;！!？?\n]\s*)(?:(?:站|留|坐|呆|待)(?:着|在|于)?(?:原地|原处|原位)(?:不动)?)?(?:但是|不过|可是|然而|却|然后|接着|随后|现在|此时|这时|同时|但|而|并)*(?:看着|看|瞧|望|盯)(?:着)?(?:他|她|它|对方|别人|他们|她们)(?!的[^，,。；;！!？?\n]{0,8}(?:记录|笔记|日记|档案|信|便条|告示|文件|书))[^，,。；;！!？?\n]*/g
const THIRD_PARTY_SUBJECT = /(?:^|[，,。；;！!？?\n]\s*)(?:(?:站|留|坐|呆|待)(?:着|在|于)?(?:原地|原处|原位)(?:不动)?)?(?:但是|不过|可是|然而|却|然后|接着|随后|现在|此时|这时|同时|只见|看见|看到|但|而|并)*(?:他|她|它|对方|别人|他们|她们)[^，,。；;！!？?\n]*/g
const REOPEN_OPEN = /(?:打开|翻开|拉开|掀开|推开(?!他|她|它|对方|别人|他们|她们|人))(?!.{0,2}(?:话题|思路|局面|心扉))/
const REOPEN_SKILL = /(?:潜行|悄悄(?:过去|靠近|接近|移动)|躲(?:到|进|在|开|避|藏|起来)|藏(?:到|进|在|起来)|隐蔽)/
const NEGATED = /(?:不太|并不|没太|从未|从来不|从来没|不再|不要|不需要|没必要|无需|免去|免除|不必|不用|不想|并非|没有|尚未|并未|懒得|拒绝|禁止|避免|免得|不参加|不参与|不愿意|不肯|别(?!人|的|处)|没|不)(?:太|怎么|真的|再|也|打算|准备|做|想|要|会|愿意|肯|参加|参与|去|帮忙|进行|继续|立刻|马上|急着|是|动|碰|拿|使用|发动|尝试|执行|让|给|向|对|用|懒得)*$/
const REVISION = /改成|改为|改做|改用|换成|转而|改主意|改变主意|而是/
const MUNDANE_CONJ = '(?:但后来|但是|不过|可是|然而|却|而且|并且|同时|然后|接着|随后|于是|所以|那么|但|并|而|那)'
const MUNDANE_SUBJECT = '(?:我|咱|我们)'
const MUNDANE_ADVERB = '(?:后来|现在|此刻|目前|暂时|暂且|先|还是|依旧|仍然|依然|仍旧|仍|照旧|继续|就|再|也|都|干脆|直接|只好|只能|改为|改成|改做)'
const MUNDANE_LEAD = `(?:(?:${MUNDANE_CONJ}*${MUNDANE_SUBJECT}?)${MUNDANE_ADVERB}*)`
const MUNDANE_OBJECT = '[^，。；！？、并和与然后再]{1,16}'
const MUNDANE_SCOPE = '(?:只(?:是)?|仅(?:仅)?)?'
const STATIONARY_PLACE = '原(?:地|处|位)'
const STATIONARY_ACTIVITY = '(?:待命|不动|等(?:待|候)?)'
const STATIONARY_ACTION = `(?:${MUNDANE_SCOPE}(?:(?:站|留|坐|待|停)(?:(?:在|于)${STATIONARY_PLACE}着?${STATIONARY_ACTIVITY}?|着?${STATIONARY_PLACE}${STATIONARY_ACTIVITY}?|着${STATIONARY_ACTIVITY}?|${STATIONARY_ACTIVITY})|(?:在|于)?${STATIONARY_PLACE}${STATIONARY_ACTIVITY}|保持(?:${STATIONARY_PLACE}${STATIONARY_ACTIVITY}?|${STATIONARY_ACTIVITY})|不动手|不动|等待|等候|什么都不做|什么也不做|不做任何事))`
const MUNDANE_CLAUSE = new RegExp(
  `^${MUNDANE_LEAD}(?:` +
    `(?:把(?:自己|我自己的|个人)(?:的)?${MUNDANE_OBJECT}(?:收好|收起|拿走|拿起|放下|放好|放回|整理好))` +
    `|(?:(?:只|仅)?(?:拿(?:走|起)?|放下|放好|放回|收好|收起|带走|拿回|取回)(?:了)?(?:自己|我自己的|个人)(?:的)?${MUNDANE_OBJECT})` +
    `|(?:(?:只|仅)(?:拿(?:走|起)?|收(?:好|起)|放(?:下|好|回))[^，。；！？、并和与然后再]{1,12})` +
    `|(?:整理(?:了)?(?:自己|我自己的|个人)(?:的)?${MUNDANE_OBJECT})` +
    `|${STATIONARY_ACTION}` +
  `)(?:而已|罢了)?$`
)
const BARE_CONNECTOR = /^(?:但我|但是|不过|但后来|后来|现在|然后|接着|随后|改成|改为|改做|改用|换成|转而|而是|我|咱|我们|还是)$/
const POSITIVE = /不得不|忍不住|毫不犹豫|别忘了|不要忘记|不顾一切|不停地?|不假思索|不动声色|(?:原地|原处|原位|保持|站着|坐着|待着|停着)不动|特别|分别|告别|区别/g

function intents(text: string): string[] {
  const hits = INTENT_RULES_ORDER.filter(rule => rule.re.test(text)).map(rule => rule.intent)
  if (ENDGAME.test(text)) hits.push('endgame')
  return hits
}

export function actionTokens(text: string): string[] {
  const hits = intents(text)
  if (NEGATED_READ_VERB.test(text)) hits.push('__read__')
  if (MOVE_SHORT_VERB.test(text)) hits.push('__move__')
  return hits
}

const PRIMARY_TOOLS_BY_INTENT: Record<string, string[]> = {
  ...BLOCKED_TOOLS_BY_INTENT,
  skill_check: ['skill_check', 'opposed_check', 'roll_dice', 'inspiration_check', 'spend_luck'],
  use_item: ['first_aid', 'medicine', 'spend_luck', 'adjust_mp', 'adjust_san', 'adjust_hp', 'grant_clue'],
}

function expectedToolsForClause(clause: string): string[] {
  if (MUNDANE_CLAUSE.test(clause)) return []
  const clauseText = clause.replace(THIRD_PARTY_WATCHED, '').replace(THIRD_PARTY_SUBJECT, '')
  const tools = new Set(intents(clauseText).flatMap(name => PRIMARY_TOOLS_BY_INTENT[name] ?? []))
  if (REOPEN_READ.test(clauseText) || REOPEN_OPEN.test(clauseText)) tools.add('grant_clue')
  if (REOPEN_MOVE.test(clauseText)) tools.add('transition_scene')
  if (REOPEN_CARE.test(clauseText)) {
    tools.add('first_aid')
    tools.add('medicine')
  }
  if (REOPEN_LISTEN.test(clauseText) || REOPEN_SKILL.test(clauseText)) {
    tools.add('skill_check')
  }
  if (REOPEN_SPELL.test(clauseText)) {
    for (const tool of ['cast_spell', 'adjust_mp', 'adjust_san']) tools.add(tool)
  }
  return [...tools]
}

function isPlayerCancellation(text: string): boolean {
  const clean = text.replace(POSITIVE, '').replace(/\s+/g, '')
  if (REPORT_CLAUSE.test(clean)) return false
  if (CANCEL_DIRECT.test(clean)) return true
  if (CANCEL_PREFIX.test(clean) && !CANCEL_WORLD_OBJECT.test(clean)) return true
  return CANCEL_TRAILING.test(clean)
}

function isNegated(text: string): boolean {
  const clean = text.replace(POSITIVE, '').replace(/\s+/g, '')
  if (isPlayerCancellation(clean)) return true
  const matches = [...INTENT_RULES_ORDER.map(rule => rule.re), ENDGAME, NEGATED_READ_VERB, MOVE_SHORT_VERB, REOPEN_LISTEN, REOPEN_CARE, REOPEN_SPELL, REOPEN_OPEN, REOPEN_SKILL]
    .map(re => clean.search(re)).filter(i => i >= 0)
  if (matches.length) {
    const prefix = clean.slice(0, Math.min(...matches))
    return NEGATED.test(prefix) || /(?:不太|从未|从来不|从来没|不要|不需要|没必要|无需|不再|不打算|并不|不参加|不参与|不愿意|不肯|别再|没有|拒绝|禁止|懒得).{0,10}$/.test(prefix)
  }
  return /^(?:我们?|先|我先)?(?:不要|不再|不动|不去|不碰|不拿|别碰|别动|别拿|不做|放弃|算了)/.test(clean)
}

type Resolution = {
  speaker?: string
  retained: string[]
  withdrawn: string[]
  removed: Set<string>
  source: ActionResolutionSource
}

const FIRST_AID_RECIPIENT_PHRASE = /^(?:(?:然后|接着|随后|再|并|并且|同时|以及|而且|还有)[ \t\u3000]*)?(?:我们?|咱)?[ \t\u3000]*(?:刚才|刚刚|之前|此前|先前|原本|原先|本来|本想|原想|曾经|上次|昨天)?[ \t\u3000]*(?:先|要|想|打算|准备)?[ \t\u3000]*(?:对|给|替|为)[ \t\u3000]*([^\r\n]+?)[ \t\u3000]*[，,]$/
const FIRST_AID_ACTION_START = new RegExp(
  '^[ \\t\\u3000]*(?:(?:先|做|进行)[ \\t\\u3000]*)*' + REOPEN_CARE.source,
)

/** Resolve corrections within one speaker's message, never across a merged room turn. */
function resolveStatement(raw: string, knownCharacterIds?: ReadonlySet<string>): Resolution {
  const removed = new Set<string>()
  const retained: string[] = []
  const withdrawn: string[] = []
  function discard(text: string) {
    for (const token of actionTokens(text)) removed.add(token)
  }
  const speakerMatch = raw.match(/^\s*(?:【([^】]+)】|\[([^\]]+)\])\s*/)
  const speaker = (speakerMatch?.[1] ?? speakerMatch?.[2])?.trim() || undefined
  const text = raw.replace(/^\s*(?:【[^】]+】|\[[^\]]+\])\s*/, '').replace(QUOTED, quote => {
    if (intents(quote).length) {
      discard(quote)
      withdrawn.push(quote)
    }
    return ' '
  })
  let source: ActionResolutionSource = removed.size ? 'quoted' : 'none'
  const clauses = text.split(/(?<=[，,。；;！!？?\n])|(?=只(?:拿|收|站|做|是|看|想)|而是|转而|现在|改成|改为|改做|改用|换成|然后|接着|随后|但我|我改)/)
  let prevPastComma = false
  for (let index = 0; index < clauses.length; index++) {
    let clause = clauses[index]!.trim()
    let joinedRecipients = false
    if (knownCharacterIds) {
      let end = index
      let matched = true
      while (end < clauses.length) {
        const candidate = clauses[end]!.trim()
        const recipientId = FIRST_AID_RECIPIENT_PHRASE.exec(candidate)?.[1]?.trim().toLowerCase()
        if (!recipientId || !knownCharacterIds.has(recipientId)) {
          matched = false
          break
        }
        end += 1
        if (end < clauses.length && FIRST_AID_ACTION_START.test(clauses[end]!)) break
      }
      if (end > index && matched && end < clauses.length && FIRST_AID_ACTION_START.test(clauses[end]!)) {
        clause = clauses.slice(index, end + 1).map((part) => part.trim()).join('')
        joinedRecipients = true
        index = end
      }
    }
    if (!clause || /^[，,。；;！!？?]+$/.test(clause)) continue
    const words = clause.replace(/[，,。；;！!？?]+$/, '').trim()
    // Only a bare recipient continuation after a speech/unfinished past lead inherits past_report.
    const past: boolean = PAST.test(words) || (joinedRecipients && prevPastComma && /^(?:对|给|替|为)/.test(words))
    const cancel = isPlayerCancellation(words)
    const negated = isNegated(words)
    const revision = REVISION.test(words)
    if (!past && (revision || cancel)) {
      const cancelled = actionTokens(words)
      for (let i = retained.length - 1; i >= 0; i--) {
        if (revision && /^(?:我|然后|现在)$/.test(retained[i])) continue
        if (revision || !cancelled.length || actionTokens(retained[i]).some(token => cancelled.includes(token))) {
          discard(retained[i])
          withdrawn.push(retained[i])
          retained.splice(i, 1)
          if (source === 'none') source = 'cancellation'
        }
      }
    }
    if (negated || past) {
      discard(words)
      withdrawn.push(words)
      if (source === 'none' || cancel) source = past ? 'past_report' : 'cancellation'
    } else if (!(source === 'quoted' && /^(?:我|他|她)?(?:说|提到|喊|问|转述)(?:了|过)?[：:]?$/.test(words))) {
      retained.push(clause)
    }
    prevPastComma = past && /[，,]$/.test(clause) && PAST_COMMA_LEAD.test(words)
  }
  return { speaker, retained, withdrawn, removed, source }
}

export function resolvePlayerActionDetails(
  userText: string,
  knownCharacterIds?: ReadonlySet<string>,
): PlayerActionResolutionDetails {
  const raw = String(userText ?? '').trim()
  const statements = raw.split(/\n(?=【[^】]+】)/).map((statement) => resolveStatement(statement, knownCharacterIds))
  const inactive = new Set(statements.flatMap(s => [...s.removed]))
  const stripClause = (value: string) => value.replace(/^[，,。；;！!？?]+/, '').replace(/[，,。；;！!？?]+$/, '').trim()
  const retainedEntries: StatementClauseEntry[] = statements
    .flatMap(s => s.retained
      .map(stripClause)
      .filter(clause => clause && !BARE_CONNECTOR.test(clause))
      .map(text => ({
        text,
        ...(s.speaker ? { speaker: s.speaker } : {}),
        expectedTools: expectedToolsForClause(text),
      })))
  const withdrawnEntries: StatementClauseEntry[] = statements
    .flatMap(s => s.withdrawn
      .map(stripClause)
      .filter(clause => clause && !BARE_CONNECTOR.test(clause))
      .map(text => ({
        text,
        ...(s.speaker ? { speaker: s.speaker } : {}),
      })))
  const retainedClauses = retainedEntries.map(entry => entry.text)
  const withdrawnClauses = withdrawnEntries.map(entry => entry.text)
  const effectiveText = statements.map(s => s.retained.join('').replace(/^[，,。；;！!？?]+/, '').trim()).filter(Boolean).join('\n')
  const playerActionText = effectiveText.replace(THIRD_PARTY_WATCHED, '').replace(THIRD_PARTY_SUBJECT, '')
  const active = intents(playerActionText)
  const source: ActionResolutionSource = active.length ? 'active' : statements.find(s => s.source !== 'none')?.source ?? 'none'
  const intent = active.find(name => name !== 'endgame') ?? (source !== 'none' ? 'narrative' : null)
  const mundaneOnly = retainedClauses.length > 0 && retainedClauses.every(clause => MUNDANE_CLAUSE.test(clause))
  const needed = new Set(active.flatMap(name => BLOCKED_TOOLS_BY_INTENT[name] ?? []))
  if (!mundaneOnly) {
    if (REOPEN_READ.test(playerActionText) || REOPEN_OPEN.test(playerActionText)) needed.add('grant_clue')
    if (REOPEN_MOVE.test(playerActionText)) needed.add('transition_scene')
    if (REOPEN_LISTEN.test(playerActionText) || REOPEN_SKILL.test(playerActionText)) needed.add('skill_check')
    if (REOPEN_CARE.test(playerActionText)) {
      for (const tool of ['first_aid', 'medicine', 'skill_check', 'adjust_hp']) needed.add(tool)
    }
    if (REOPEN_SPELL.test(playerActionText)) {
      for (const tool of ['cast_spell', 'adjust_mp', 'adjust_san']) needed.add(tool)
    }
  }
  const noTools = !active.length && ((!!raw && !effectiveText) || mundaneOnly || (source !== 'none' && !needed.size))
  const allowlistOnly = source !== 'none' && !active.length && needed.size > 0
  const blocked = new Set(
    allowlistOnly
      ? ALL_ACTION_TOOLS
      : [...inactive].flatMap(name => BLOCKED_TOOLS_BY_INTENT[name] ?? [])
  )
  if (source !== 'none' && !active.length && !blocked.size) {
    for (const tool of BLOCKED_TOOLS_BY_INTENT.skill_check) blocked.add(tool)
  }
  const blockedTools = [...blocked].filter(name => !needed.has(name))
  return {
    rawText: raw,
    intent: noTools ? 'narrative' : intent,
    source,
    noTools,
    effectiveText,
    blockedTools,
    retainedClauses,
    withdrawnClauses,
    retainedEntries,
    withdrawnEntries,
    withdrawnTokens: [...inactive],
    activeIntents: active,
    neededTools: [...needed],
  }
}

export function resolvePlayerAction(userText: string): PlayerActionResolution {
  const { intent, source, noTools, effectiveText, blockedTools } = resolvePlayerActionDetails(userText)
  return { intent, source, noTools, effectiveText, blockedTools }
}

export function detectEndgameIntent(effectiveText: string): boolean {
  return ENDGAME.test(effectiveText)
}

export function isExplicitReadClause(clause: string): boolean {
  if (MUNDANE_CLAUSE.test(clause)) return false
  const cleaned = clause.replace(THIRD_PARTY_WATCHED, '').replace(THIRD_PARTY_SUBJECT, '')
  if (!cleaned.trim() || isNegated(cleaned)) return false
  return REOPEN_READ.test(cleaned) || REOPEN_OPEN.test(cleaned) || intents(cleaned).includes('investigate')
}

export function isFirstAidClause(clause: string): boolean {
  if (MUNDANE_CLAUSE.test(clause)) return false
  const cleaned = clause.replace(THIRD_PARTY_WATCHED, '').replace(THIRD_PARTY_SUBJECT, '')
  if (!cleaned.trim() || isNegated(cleaned)) return false
  return REOPEN_CARE.test(cleaned)
}

export function classifyIntentByRules(userText: string): string | null {
  return resolvePlayerAction(userText).intent
}

/** Combat skills whose successful checks continue into a damage roll. */
export const COMBAT_SKILLS = ['格斗', '射击', '手枪', '步枪', '投掷', '弓术', '斧', '刀', '矛', '鞭', '拳']
