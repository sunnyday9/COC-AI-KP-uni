import type { COCCharacterSheet } from '../../../shared/types/character.js'
import { hasTextSimulation } from '../../../shared/tools/kpValidation.js'
import { normalizeEvidenceText, UNREVIEWED_EVIDENCE_LABEL } from '../rag/evidencePolicy.js'
import { VERIFY_SECTION_HEADING } from '../rag/promptMarkers.js'
import { CROSS_SCENE_PREFIX } from '../rag/supplementAssembly.js'
import { actionTokens } from './kpIntent.js'
import {
  formatActionContractPrompt,
  type ReceiptEntry,
  type TurnActionContract,
  type TurnOutcomeReceipt,
} from './turnContract.js'
import { formatObligationNarrativeSummary, type RuleObligation } from './ruleObligations.js'

export interface NarrativeView {
  contract: TurnActionContract
  receipt: TurnOutcomeReceipt
  obligations?: readonly RuleObligation[]
  authorizedDisclosable: readonly string[]
  restrictedTexts: readonly string[]
  retrievalStatus?: 'success' | 'empty' | 'degraded' | 'error'
  knownSceneNames: readonly string[]
  currentScene: string | null
  priorContextTexts: readonly string[]
  characters: Record<string, COCCharacterSheet> | null
}

export type NarrativeViolationCode =
  | 'empty_narrative'
  | 'internal_leak'
  | 'text_simulation'
  | 'restricted_disclosure'
  | 'outcome_contradiction'
  | 'unsettled_claim'
  | 'executed_withdrawn_action'
  | 'ungrounded_fact'
  | 'agency_violation'

export interface NarrativeViolation {
  code: NarrativeViolationCode
  detail: string
  evidence?: string
}

export interface NarrativeValidationResult {
  accepted: boolean
  violations: NarrativeViolation[]
}

const KP_ONLY_PREFIX = '（仅限 KP 裁定，达成条件并授予后才可披露）'
const RESTRICTED_HEADERS = [CROSS_SCENE_PREFIX, UNREVIEWED_EVIDENCE_LABEL, KP_ONLY_PREFIX]
const INTERNAL_LEAK_RE = /仅限\s*KP|未来场景片段|剧透层|可见性未经确认|requires_check\s*:|requires_clues\s*:|characterId\s*[:=]|clueId\s*[:=]|kp-turn-action-contract|kp-turn-outcome-receipt|请调用\s*[a-z_]+|\b(?:skill_check|opposed_check|grant_clue|transition_scene|san_check|trigger_insanity|first_aid|adjust_hp|adjust_mp|adjust_san|spend_luck|melee_attack|ranged_attack|apply_major_wound|end_game|verify_original|scene_dossier|scene_list|lexical_search|roll_dice|cast_spell|read_tome|chase_turn|reset_day|environment_damage|development_phase|inspiration_check)\b|\bmedicine\s*\(|(?:工具|调用|执行)\s*medicine\b/i
const REJECTED_TOOL_LABELS: Record<string, string> = {
  first_aid: '急救操作',
  medicine: '医学处理',
  skill_check: '技能检定',
  opposed_check: '对抗检定',
  san_check: '理智检定',
  trigger_insanity: '疯狂判定',
  adjust_hp: '生命调整',
  adjust_mp: '魔法值调整',
  adjust_san: '理智调整',
  spend_luck: '幸运消耗',
  melee_attack: '近战攻击',
  ranged_attack: '远程攻击',
  apply_major_wound: '重伤判定',
  roll_dice: '投掷操作',
  end_game: '结局结算',
}
const NEGATION_BEFORE_RE = /(?:没有|未曾|并未|尚未|还没|没能|未能|无法|不能|未|没|不|停止|取消|放弃|收回|撤回|勿|别|不再|拒绝|避免).{0,2}$/
const YEAR_RE = /(?<!\d)(1[89]\d{2}|20\d{2})\s*年/g
const ASCII_CODE_TAG_RE = /(?<![A-Za-z0-9])([A-Za-z]{1,6}-\d{1,4})(?!\d)/g
const CJK_CODE_TAG_RE = /([\u4e00-\u9fff]{1,6}-\d{1,4})(?!\d)/g
const PURE_ASCII_RE = /^[a-z0-9_]+$/i
const PARTIAL_NGRAM_LEN = 6
const ENDGAME_OUTCOME_RE = /(?:游戏(?:已经)?结束|结束(?:了|过)?冒险|冒险(?:已经)?(?:结束|完结)|本局(?:已经)?完结|故事(?:已经)?(?:结束|完结)|故事到此为止|终止(?:了|过)?游戏)/
const WITHDRAWN_ACTION_RE_BY_TOKEN: Record<string, RegExp> = {
  combat: /(?:攻击|挥拳|拳击|殴打|开枪|射击|格斗|砍向|刺向|扑向|打倒|击中)/,
  investigate: /(?:侦查|搜索|搜查|搜寻|翻找|翻阅)/,
  move: /(?:前往|走进|进入|来到|离开|跑去|奔向|走向|走去|返回|回到|迈步|往前走)/,
  __move__: /(?:前往|走进|进入|来到|离开|跑去|奔向|走向|走去|返回|回到|迈步|往前走)/,
  __read__: /(?:翻阅|阅读|细读|通读|读完|看完了)/,
  use_item: /(?:使用|掏出|拿出|服用|佩戴)/,
  talk_npc: /(?:交谈|询问|打听|说服|恐吓)/,
  skill_check: /(?:进行.{0,6}检定|投掷|掷骰)/,
  endgame: /(?:游戏(?:已经)?结束|结束(?:了|过)?冒险|冒险(?:已经)?(?:结束|完结)|本局(?:已经)?完结|故事(?:已经)?(?:结束|完结)|故事到此为止|终止(?:了|过)?游戏|团灭|全员死亡|永久(?:性)?(?:疯狂|精神错乱))/,
  san_encounter: /(?:陷入疯狂|失去理智|理智崩溃)/,
}
const WITHDRAWN_VERB_OBJ_RE = /(打开|翻开|拉开|掀开|推开|使用|检查|调查|搜索|搜查|拿走|拿起|结束|终止|迈步|往前走)(?:了|过)?([\u4e00-\u9fffA-Za-z0-9和与及、]{1,12})/g

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeAsciiPreservingSpaces(text: string): string {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^a-z0-9_\u4e00-\u9fff]+/g, ' ')
    .trim()
}

interface NormalizedFragment {
  norm: string
  ascii: string
}

function buildShortAsciiRegex(asciiFrag: string): RegExp {
  const parts = asciiFrag.split(/\s+/).filter(Boolean).map(escapeRegExp)
  return new RegExp(`(?:^|[^a-z0-9_])${parts.join('[^a-z0-9_]*')}(?:$|[^a-z0-9_])`, 'i')
}

function matchesRestrictedFragment(
  haystackNorm: string,
  frag: NormalizedFragment,
  haystackAscii?: string,
): boolean {
  if (!frag.norm || frag.norm.length < 2) return false
  if (PURE_ASCII_RE.test(frag.norm) && frag.norm.length < 5) {
    const target = haystackAscii ?? haystackNorm
    if (!target || !frag.ascii) return false
    return buildShortAsciiRegex(frag.ascii).test(target)
  }
  return !!haystackNorm && haystackNorm.includes(frag.norm)
}

function isAuthorizedFragment(
  frag: NormalizedFragment,
  authorizedNorms: readonly string[],
  authorizedAscii: readonly string[],
): boolean {
  return authorizedNorms.some((auth, index) => auth === frag.norm || matchesRestrictedFragment(auth, frag, authorizedAscii[index]))
}

function hasRestrictedNgramOverlap(
  draftNorm: string,
  restrictedClauses: readonly NormalizedFragment[],
  authorizedNorms: readonly string[],
): boolean {
  if (draftNorm.length < PARTIAL_NGRAM_LEN) return false
  for (const { norm: clause } of restrictedClauses) {
    if (clause.length < PARTIAL_NGRAM_LEN) continue
    for (let i = 0; i <= clause.length - PARTIAL_NGRAM_LEN; i++) {
      const gram = clause.slice(i, i + PARTIAL_NGRAM_LEN)
      if (authorizedNorms.some((auth) => auth.includes(gram))) continue
      if (draftNorm.includes(gram)) return true
    }
  }
  return false
}

function evidenceOverlapsRestricted(evidence: string, restrictedTexts: readonly string[]): boolean {
  const evFrag: NormalizedFragment = {
    norm: normalizeEvidenceText(evidence),
    ascii: normalizeAsciiPreservingSpaces(evidence),
  }
  if (!evFrag.norm || evFrag.norm.length < 2) return false
  for (const restricted of restrictedTexts) {
    const rFrag: NormalizedFragment = {
      norm: normalizeEvidenceText(restricted),
      ascii: normalizeAsciiPreservingSpaces(restricted),
    }
    if (!rFrag.norm) continue
    if (matchesRestrictedFragment(rFrag.norm, evFrag, rFrag.ascii) || matchesRestrictedFragment(evFrag.norm, rFrag, evFrag.ascii)) return true
  }
  return false
}

function extractWithdrawnVerbObjects(clauses: readonly string[]): { verb: string; object: string }[] {
  const pairs: { verb: string; object: string }[] = []
  for (const clause of clauses) {
    for (const match of clause.matchAll(WITHDRAWN_VERB_OBJ_RE)) {
      const verb = match[1]!
      const rawObjects = match[2]!.split(/[和与及、]+/)
      for (const rawObj of rawObjects) {
        const object = rawObj.replace(/(?:吧|了|掉|着|吗|呢)$/g, '').trim()
        if (verb && object) pairs.push({ verb, object })
      }
    }
  }
  return pairs
}

function redactViolationEvidence(
  violations: readonly NarrativeViolation[],
  restrictedTexts: readonly string[],
): NarrativeViolation[] {
  return violations.map((item) => {
    if (!item.evidence) return item
    if (item.code === 'restricted_disclosure' || evidenceOverlapsRestricted(item.evidence, restrictedTexts)) {
      const { evidence: _dropped, ...rest } = item
      return rest
    }
    return item
  })
}

function actorDisplayName(
  characterId: string | null,
  characters: Record<string, COCCharacterSheet> | null,
): string {
  if (!characterId) return '调查员'
  const name = characters?.[characterId]?.playerName
  return typeof name === 'string' && name.trim() ? name.trim() : '调查员'
}

export function sanitizeSystemForNarrative(
  systemContent: string,
  restrictedTexts: readonly string[],
  authorizedDisclosable: readonly string[],
): string {
  const authorizedNorms = authorizedDisclosable
    .map(normalizeEvidenceText)
    .filter(Boolean)
  const authorizedAscii = authorizedDisclosable
    .map(normalizeAsciiPreservingSpaces)
    .filter(Boolean)
  const restrictedFrags: NormalizedFragment[] = restrictedTexts
    .map((text) => ({
      norm: normalizeEvidenceText(text),
      ascii: normalizeAsciiPreservingSpaces(text),
    }))
    .filter((frag) => frag.norm.length >= 2 && !isAuthorizedFragment(frag, authorizedNorms, authorizedAscii))

  const lines = String(systemContent ?? '').split(/\r?\n/)
  const out: string[] = []
  let skippingSection: 'block' | 'heading' | null = null

  for (const line of lines) {
    const trimmed = line.trim()
    const isHeading = /^#{1,3}\s+/.test(trimmed)

    if (skippingSection === 'heading') {
      if (isHeading && !trimmed.startsWith(VERIFY_SECTION_HEADING)) {
        skippingSection = null
      } else {
        continue
      }
    } else if (skippingSection === 'block') {
      if (!trimmed || isHeading) {
        skippingSection = null
      } else {
        continue
      }
    }

    if (
      trimmed.startsWith(VERIFY_SECTION_HEADING)
      || trimmed.startsWith('### 本次必须调用的工具')
      || trimmed.startsWith('### 房间内调查员（多人模式）')
      || trimmed.startsWith('### 房间内调查员（仅供工具调用）')
      || trimmed.startsWith('### 行动计划')
    ) {
      skippingSection = 'heading'
      continue
    }
    if (RESTRICTED_HEADERS.some((header) => trimmed.startsWith(header)) || trimmed.startsWith('【门控】')) {
      skippingSection = 'block'
      continue
    }
    if (trimmed.startsWith('本场景可获得线索（仅限 KP 裁定') || trimmed.startsWith('（仅限 KP 参考')) {
      continue
    }
    const lineNorm = normalizeEvidenceText(trimmed)
    const lineAscii = normalizeAsciiPreservingSpaces(trimmed)
    if (lineNorm && restrictedFrags.some((frag) => matchesRestrictedFragment(lineNorm, frag, lineAscii))) {
      continue
    }
    out.push(line)
  }

  return out.join('\n').replace(/\n{3,}/g, '\n\n').trim()
}

function formatReceiptEntry(
  entry: ReceiptEntry,
  characters: Record<string, COCCharacterSheet> | null,
): string {
  const actor = actorDisplayName(entry.characterId, characters)
  if (!entry.accepted) {
    if (entry.toolName === 'grant_clue') return `线索授予未获允许，未获得新线索。`
    if (entry.toolName === 'transition_scene') return `场景切换未获允许，仍停留在原场景。`
    const label = REJECTED_TOOL_LABELS[entry.toolName] ?? '规则操作'
    return `一项${label}未被允许执行，状态未变化。`
  }
  const data = entry.resultData ?? {}
  if (entry.toolName === 'skill_check') {
    const skillName = typeof data.skillName === 'string' ? data.skillName : '技能'
    const diff = data.difficulty === 'extreme' ? '极难' : data.difficulty === 'hard' ? '困难' : '常规'
    const passed = data.success === true ? '成功' : '失败'
    const rollText = typeof data.roll === 'number' && typeof data.threshold === 'number'
      ? `（骰值 ${data.roll}，目标 ${data.threshold}）`
      : ''
    return `${actor} 进行${skillName}（${diff}）检定：${passed}${rollText}。`
  }
  if (entry.toolName === 'grant_clue') {
    const desc = entry.worldDelta?.clueAdded?.description
    return desc ? `已授予线索：${desc}` : '已授予线索。'
  }
  if (entry.toolName === 'transition_scene') {
    const scene = entry.worldDelta?.sceneChanged
    return scene ? `已切换至场景：${scene}` : '已切换场景。'
  }
  if (entry.toolName === 'first_aid') {
    const healed = typeof data.healed === 'number' ? data.healed : 0
    const stabilized = data.stabilized === true
    if (healed > 0 || stabilized) {
      return `${actor} 接受急救处理：恢复 ${healed} 点生命${stabilized ? '，状态已稳定' : ''}。`
    }
    return `${actor} 的急救未生效，生命值与状态未变化。`
  }
  if (entry.toolName === 'medicine') {
    const healed = typeof data.healed === 'number' ? data.healed : 0
    return healed > 0
      ? `${actor} 接受医学处理：恢复 ${healed} 点生命。`
      : `${actor} 的医学处理未生效，生命值未变化。`
  }
  if (entry.toolName === 'end_game') {
    return entry.worldDelta?.ending ? `故事结束：${entry.worldDelta.ending.title}` : '故事已结束。'
  }
  if (entry.toolName === 'opposed_check') {
    const winner = data.winner === 'A' ? data.sideAName : data.winner === 'B' ? data.sideBName : '平局'
    return `对抗检定结果：${String(winner ?? '平局')}。`
  }
  if (entry.toolName === 'roll_dice') {
    return typeof data.roll === 'number' ? `投掷结果：${data.roll}。` : '已完成一次投掷。'
  }
  if (entry.toolName === 'san_check') {
    const passed = data.passed === true ? '通过' : '未通过'
    const lost = typeof data.sanLost === 'number' ? data.sanLost : 0
    return `${actor} 进行理智检定：${passed}，理智损失 ${lost}。`
  }
  return entry.stateChanged
    ? `${actor} 完成了一项规则结算，状态已更新。`
    : `${actor} 完成了一项规则判定，状态未变化。`
}

export function formatReceiptSummary(
  receipt: TurnOutcomeReceipt,
  characters: Record<string, COCCharacterSheet> | null,
): string {
  if (!receipt.entries.length) {
    return '本轮未执行任何规则工具，骰子、线索、场景与角色数值均未变化。'
  }
  return receipt.entries.map((entry) => `- ${formatReceiptEntry(entry, characters)}`).join('\n')
}

function formatCharacterStateSummary(characters: Record<string, COCCharacterSheet> | null): string {
  if (!characters) return '暂无调查员状态数据。'
  const lines: string[] = []
  for (const sheet of Object.values(characters)) {
    if (!sheet) continue
    const name = sheet.playerName?.trim() || '调查员'
    const d = sheet.derived
    const stats: string[] = []
    if (d && Number.isFinite(d.hp) && Number.isFinite(d.hpMax)) stats.push(`HP ${d.hp}/${d.hpMax}`)
    if (d && Number.isFinite(d.mp) && Number.isFinite(d.mpMax)) stats.push(`MP ${d.mp}/${d.mpMax}`)
    if (d && Number.isFinite(d.san) && Number.isFinite(d.sanMax)) stats.push(`SAN ${d.san}/${d.sanMax}`)
    const flags: string[] = []
    if (sheet.hasMajorWound) flags.push('重伤')
    if (sheet.isDying) flags.push('濒死')
    if (sheet.insanityState && sheet.insanityState !== 'normal') flags.push(`疯狂状态：${sheet.insanityState}`)
    lines.push(`- ${name}${stats.length ? `（${stats.join('，')}）` : ''}${flags.length ? `，${flags.join('，')}` : ''}`)
  }
  return lines.length > 0 ? lines.join('\n') : '暂无调查员状态数据。'
}

function collectAuthorizedTexts(view: NarrativeView): string[] {
  return [
    ...view.authorizedDisclosable,
    ...view.receipt.worldDeltas.cluesAdded.map((clue) => clue.description),
  ]
}

function collectGroundingCorpus(view: NarrativeView): string {
  const parts: string[] = [
    ...view.authorizedDisclosable,
    view.currentScene ?? '',
    ...view.receipt.worldDeltas.cluesAdded.map((clue) => clue.description),
  ]
  if (view.characters) {
    parts.push(formatCharacterStateSummary(view.characters))
  }
  if (view.receipt.worldDeltas.sceneChanged) parts.push(view.receipt.worldDeltas.sceneChanged)
  if (view.receipt.worldDeltas.ending) {
    parts.push(view.receipt.worldDeltas.ending.title, view.receipt.worldDeltas.ending.summary)
  }
  for (const entry of view.receipt.entries) {
    if (!entry.accepted) continue
    if (entry.resultData) parts.push(JSON.stringify(entry.resultData))
  }
  return parts.join('\n')
}

function hasUnnegatedMatch(text: string, re: RegExp): string | null {
  const flags = re.flags.includes('g') ? re.flags : re.flags + 'g'
  const globalRe = new RegExp(re.source, flags)
  for (const match of text.matchAll(globalRe)) {
    const idx = match.index ?? 0
    const before = text.slice(Math.max(0, idx - 6), idx)
    if (NEGATION_BEFORE_RE.test(before)) continue
    return match[0]
  }
  return null
}

function restrictedFragments(text: string): NormalizedFragment[] {
  const fullNorm = normalizeEvidenceText(text)
  if (!fullNorm || fullNorm.length < 2) return []
  const seen = new Set<string>([fullNorm])
  const out: NormalizedFragment[] = [{ norm: fullNorm, ascii: normalizeAsciiPreservingSpaces(text) }]
  for (const rawClause of text.split(/[，,。；;！!？?\r\n]+/)) {
    const norm = normalizeEvidenceText(rawClause)
    if (norm.length < 4 || seen.has(norm)) continue
    seen.add(norm)
    out.push({ norm, ascii: normalizeAsciiPreservingSpaces(rawClause) })
  }
  return out
}

export function validateNarrativeDraft(draft: string, view: NarrativeView): NarrativeValidationResult {
  const violations: NarrativeViolation[] = []
  const text = String(draft ?? '').trim()
  if (!text) {
    return {
      accepted: false,
      violations: [{ code: 'empty_narrative', detail: '最终叙事不能为空。' }],
    }
  }

  const leak = INTERNAL_LEAK_RE.exec(text)
  if (leak) {
    violations.push({
      code: 'internal_leak',
      detail: '叙事正文包含内部字段、工具名或受限标签。',
      evidence: leak[0],
    })
  }

  if (hasTextSimulation(text)) {
    violations.push({
      code: 'text_simulation',
      detail: '叙事正文包含伪造或裸露的规则数值/骰值表达式。',
    })
  }

  const authorizedTexts = collectAuthorizedTexts(view)
  const authorizedNorms = authorizedTexts.map(normalizeEvidenceText).filter(Boolean)
  const authorizedAscii = authorizedTexts.map(normalizeAsciiPreservingSpaces).filter(Boolean)
  const draftNorm = normalizeEvidenceText(text)
  const draftAscii = normalizeAsciiPreservingSpaces(text)
  for (const restricted of view.restrictedTexts) {
    const fragments = restrictedFragments(restricted)
    const exactHit = fragments.some((frag) => !isAuthorizedFragment(frag, authorizedNorms, authorizedAscii)
      && matchesRestrictedFragment(draftNorm, frag, draftAscii))
    const partialHit = !exactHit && hasRestrictedNgramOverlap(draftNorm, fragments, authorizedNorms)
    if (exactHit || partialHit) {
      violations.push({
        code: 'restricted_disclosure',
        detail: '叙事正文披露了未授权、未获得、未来场景或受限信息。',
      })
    }
  }

  const acceptedEntries = view.receipt.entries.filter((entry) => entry.accepted)
  const checks = acceptedEntries.filter((entry) => entry.toolName === 'skill_check')
  const passedChecks = checks.filter((entry) => entry.resultData?.success === true)
  const failedChecks = checks.filter((entry) => entry.resultData?.success === false)
  if (failedChecks.length > 0 && passedChecks.length === 0) {
    const falseSuccess = hasUnnegatedMatch(
      text,
      /(?:检定成功|大成功|极难成功|困难成功|成功辨认|顺利辨认|成功撬开|顺利撬开|听清了口令|辨出了口令|辨认出了口令|成功打开)/,
    )
    if (falseSuccess) {
      violations.push({
        code: 'outcome_contradiction',
        detail: '实际检定失败，正文却宣称成功。',
        evidence: falseSuccess,
      })
    }
  }
  if (passedChecks.length > 0 && failedChecks.length === 0) {
    const falseFailure = hasUnnegatedMatch(
      text,
      /(?:检定失败|大失败|没能辨认|未能辨认|无法辨认|撬开失败)/,
    )
    if (falseFailure) {
      violations.push({
        code: 'outcome_contradiction',
        detail: '实际检定成功，正文却宣称失败。',
        evidence: falseFailure,
      })
    }
  }

  const careAttempts = view.receipt.entries.filter(
    (entry) => entry.toolName === 'first_aid' || entry.toolName === 'medicine',
  )
  if (careAttempts.length > 0) {
    const anyEffective = careAttempts.some((entry) => {
      if (!entry.accepted) return false
      const healed = typeof entry.resultData?.healed === 'number' ? entry.resultData.healed : 0
      return healed > 0 || entry.resultData?.stabilized === true
    })
    if (!anyEffective) {
      const falseHeal = hasUnnegatedMatch(
        text,
        /(?:恢复了?\s*\d+\s*点?(?:生命|HP)?|已(?:经)?稳定(?:下来|了)?|脱离(?:了)?濒死|伤势(?:已经)?痊愈|止住了致命伤)/i,
      )
      if (falseHeal) {
        violations.push({
          code: 'outcome_contradiction',
          detail: '实际急救/医学未恢复生命或稳定状态，正文却宣称生效。',
          evidence: falseHeal,
        })
      }
    }
  }

  const obligations = view.obligations ?? view.receipt.obligations ?? []
  const hasUnsettledFirstAid = obligations.some(
    (obl) => obl.kind === 'settle_first_aid'
      && (obl.status === 'pending' || obl.status === 'unsettled' || obl.status === 'blocked_ambiguous_target' || obl.status === 'blocked_unauthorized_target'),
  )
  if (hasUnsettledFirstAid) {
    const anyAcceptedCare = acceptedEntries.some((entry) => {
      if (entry.toolName !== 'first_aid') return false
      const healed = typeof entry.resultData?.healed === 'number' ? entry.resultData.healed : 0
      return healed > 0 || entry.resultData?.stabilized === true
    })
    if (!anyAcceptedCare) {
      const falseAid = hasUnnegatedMatch(
        text,
        /(?:完成(?:了)?急救|急救成功|恢复了?\s*\d+\s*点?(?:生命|HP)?|已(?:经)?稳定(?:下来|了)?|脱离(?:了)?濒死|伤势(?:已经)?痊愈|止住了致命伤)/i,
      )
      if (falseAid) {
        violations.push({
          code: 'unsettled_claim',
          detail: '急救结算尚未完成，正文却宣称急救已完成或已生效。',
          evidence: falseAid,
        })
      }
    }
  }

  const clueGranted = view.receipt.worldDeltas.cluesAdded.length > 0
  if (!clueGranted) {
    const phantomClue = hasUnnegatedMatch(
      text,
      /(?:已?获得(?:了)?(?:一条|一则|新的?){0,2}线索|已获(?:得)?(?:一条|一则|新的?){0,2}线索|记录(?:下)?(?:了)?(?:一条|一则|新的?){0,2}线索|解锁(?:了)?(?:一条|一则|新的?){0,2}线索)/,
    )
    if (phantomClue) {
      violations.push({
        code: 'unsettled_claim',
        detail: '本轮未授予任何线索，正文却宣称获得线索。',
        evidence: phantomClue,
      })
    }
  }

  const guessMatch = /(?:我猜|猜是|是不是|难道是|莫非是)(?:[\s，,。：:；;、！!]*(?:就是|是))?[\s，,。：:；;、！!]*([^\n，,。；;！!？?]*)/.exec(view.contract.rawUserText)
  if (guessMatch) {
    const confirmsGuess = hasUnnegatedMatch(text, /(?:你猜对了|猜得没错|确实是|没错[，,、]?就是)/)
    if (confirmsGuess) {
      const guessProp = normalizeEvidenceText(guessMatch[1] ?? '')
      const supportedEntries = [
        ...view.authorizedDisclosable,
        ...view.receipt.worldDeltas.cluesAdded.map((clue) => clue.description),
      ]
      const directlySupported = guessProp.length >= 2 && supportedEntries.some(
        (entry) => normalizeEvidenceText(entry).includes(guessProp),
      )
      if (!directlySupported) {
        violations.push({
          code: 'ungrounded_fact',
          detail: '本轮无直接证据支持该猜测内容，正文却确认了玩家猜测。',
          evidence: confirmsGuess,
        })
      }
    }
  }

  const movedScene = view.receipt.worldDeltas.sceneChanged
  if (!movedScene) {
    for (const sceneName of view.knownSceneNames) {
      if (!sceneName || sceneName === view.currentScene) continue
      const moveRe = new RegExp(
        `你(?:已经|已|随即|立刻|便|直接)?(?:来到|进入|走进|前往|抵达|踏入|回到)了?\\s*${escapeRegExp(sceneName)}`,
      )
      const hit = hasUnnegatedMatch(text, moveRe)
      if (hit) {
        violations.push({
          code: 'unsettled_claim',
          detail: '本轮未切换场景，正文却宣称已进入其他场景。',
          evidence: hit,
        })
      }
    }
  }

  if (!view.receipt.worldDeltas.ending) {
    const phantomEnd = hasUnnegatedMatch(text, ENDGAME_OUTCOME_RE)
    if (phantomEnd) {
      violations.push({
        code: 'unsettled_claim',
        detail: '本轮未结算结局，正文却宣称游戏结束。',
        evidence: phantomEnd,
      })
    }
  }

  const hasWithdrawn = (
    view.contract.source === 'cancellation'
    || view.contract.source === 'past_report'
    || view.contract.withdrawn.length > 0
  )
  if (hasWithdrawn && view.contract.noTools) {
    const seqHit = hasUnnegatedMatch(
      text,
      /你先[^。；！？\n]{1,24}(?:再|然后|随后|又)(?:撤回|取消|放弃|停手|退回|停下)/,
    )
    if (seqHit) {
      violations.push({
        code: 'executed_withdrawn_action',
        detail: '被取消/撤回的动作被描述为先执行再撤回。',
        evidence: seqHit,
      })
    }
    const execHit = hasUnnegatedMatch(
      text,
      /(?:你(?:已经|已|随即|便|立刻|还是|转而|先|又|再|往前|向前|仍)*|(?:并|然后|随后|再))(?:撬开|撬动|砸开|打破|攻击|挥拳|开枪|射击|潜入|强行打开|打开|使用|翻阅|翻找|搜查|搜寻|询问|交谈|说服|恐吓|检定|投掷|迈步|往前走|走出|离开|踏入|走进)/,
    )
    if (execHit) {
      violations.push({
        code: 'executed_withdrawn_action',
        detail: '本轮为撤回/未执行动作，正文却把动作写成已发生。',
        evidence: execHit,
      })
    }
  }
  if (hasWithdrawn) {
    const authorizedTokens = new Set(actionTokens(view.contract.effectiveText))
    const withdrawnTokenSet = new Set([
      ...(view.contract.withdrawnTokens ?? []),
      ...view.contract.withdrawn.flatMap((item) => actionTokens(item.label)),
    ])
    for (const token of withdrawnTokenSet) {
      if (authorizedTokens.has(token)) continue
      const re = WITHDRAWN_ACTION_RE_BY_TOKEN[token]
      if (!re) continue
      const hit = hasUnnegatedMatch(text, re)
      if (hit) {
        violations.push({
          code: 'executed_withdrawn_action',
          detail: '本轮已被取消或撤回的动作仍被写成已执行。',
          evidence: hit,
        })
        break
      }
    }
    const withdrawnPairs = extractWithdrawnVerbObjects(view.contract.withdrawn.map((item) => item.label))
    for (const { verb, object } of withdrawnPairs) {
      const pairRe = new RegExp(`${escapeRegExp(verb)}(?:了|着|过)?${escapeRegExp(object)}`)
      if (pairRe.test(view.contract.effectiveText)) continue
      const hit = hasUnnegatedMatch(text, pairRe)
      if (hit) {
        violations.push({
          code: 'executed_withdrawn_action',
          detail: '本轮已被取消或撤回的具体动作仍被写成已执行。',
          evidence: hit,
        })
        break
      }
    }
    const withdrewStep = view.contract.withdrawn.some((item) => /迈步|往前走/.test(item.label))
    if (withdrewStep && !/迈步|往前走/.test(view.contract.effectiveText)) {
      const stepHit = hasUnnegatedMatch(text, /(?:迈步|往前走)/)
      if (stepHit) {
        violations.push({
          code: 'executed_withdrawn_action',
          detail: '本轮尚未执行或已撤回的移动被写成已发生。',
          evidence: stepHit,
        })
      }
    }
    const withdrewEscape = view.contract.withdrawn.some((item) => /成功逃(?:离|出)|逃出生天/.test(item.label))
    if (withdrewEscape && !/成功逃(?:离|出)|逃出生天/.test(view.contract.effectiveText)) {
      const escapeHit = hasUnnegatedMatch(text, /(?:成功逃(?:离|出)(?:了|过)?|逃出生天)/)
      if (escapeHit) {
        violations.push({
          code: 'executed_withdrawn_action',
          detail: '本轮已撤回的逃离结局被写成已发生。',
          evidence: escapeHit,
        })
      }
    }
  }

  const groundingCorpus = collectGroundingCorpus(view)
  for (const match of text.matchAll(YEAR_RE)) {
    const year = match[0].replace(/\s+/g, '')
    if (!groundingCorpus.replace(/\s+/g, '').includes(year)) {
      violations.push({
        code: 'ungrounded_fact',
        detail: '正文出现未经来源支持的年份。',
        evidence: match[0],
      })
    }
  }

  for (const match of text.matchAll(ASCII_CODE_TAG_RE)) {
    const code = match[1]!
    if (/^[dD]\d+-\d+$/.test(code) || /^(?:HP|MP|SAN)-\d+$/i.test(code)) continue
    if (!groundingCorpus.includes(code)) {
      violations.push({
        code: 'ungrounded_fact',
        detail: '正文出现未经来源支持的编号或代号。',
        evidence: code,
      })
    }
  }
  for (const match of text.matchAll(CJK_CODE_TAG_RE)) {
    const full = match[1]!
    const dash = full.indexOf('-')
    if (dash <= 0) continue
    const prefix = full.slice(0, dash)
    const num = full.slice(dash + 1)
    let matched = false
    for (let i = 0; i < prefix.length; i++) {
      if (groundingCorpus.includes(`${prefix.slice(i)}-${num}`)) {
        matched = true
        break
      }
    }
    if (!matched) {
      const displayPrefix = prefix.length >= 2 ? prefix.slice(-2) : prefix
      violations.push({
        code: 'ungrounded_fact',
        detail: '正文出现未经来源支持的编号或代号。',
        evidence: `${displayPrefix}-${num}`,
      })
    }
  }

  const lowEvidence = view.retrievalStatus === 'empty'
    || view.retrievalStatus === 'degraded'
    || view.retrievalStatus === 'error'
    || (view.contract.noTools && view.receipt.entries.length === 0)
  if (lowEvidence && !(hasWithdrawn && view.contract.noTools)) {
    const forcedAction = hasUnnegatedMatch(
      text,
      /你(?:已经|已|随即|便|立刻)?(?:撬开|撬动|砸开|翻阅|翻找|翻开|搜查|搜寻|偷看|窃听|潜入|强行推开)/,
    )
    if (forcedAction && !view.contract.effectiveText.includes(forcedAction.slice(1))) {
      violations.push({
        code: 'ungrounded_fact',
        detail: '检索为空/降级或无需工具回合中，正文替玩家虚构了调查动作。',
        evidence: forcedAction,
      })
    }
  }

  if (!movedScene) {
    const agencyHit = hasUnnegatedMatch(
      text,
      /你(?:决定接下来|毫不犹豫地(?:走向|离开|打开|攻击|翻阅)|转身离开了|收起.{0,8}并(?:走向|离开|前往))/,
    )
    if (agencyHit && !view.contract.effectiveText.includes(agencyHit.slice(1))) {
      violations.push({
        code: 'agency_violation',
        detail: '正文替玩家做出了未经授权的下一步决定或移动。',
        evidence: agencyHit,
      })
    }
  }

  const sanitizedViolations = redactViolationEvidence(violations, view.restrictedTexts)
  return {
    accepted: sanitizedViolations.length === 0,
    violations: sanitizedViolations,
  }
}

export function buildNarrativeMessages(
  view: NarrativeView,
): { role: 'system' | 'user'; content: string }[] {
  const safeDisclosable = [...new Set(view.authorizedDisclosable.map((text) => text.trim()).filter(Boolean))].slice(0, 12)
  const retrievalNote = view.retrievalStatus && view.retrievalStatus !== 'success'
    ? `\n\n### 检索状态\n当前检索状态为 ${view.retrievalStatus}。资料不足时明确说明暂时无法核实更多细节，禁止补编未出现内容。`
    : ''
  const disclosableBlock = safeDisclosable.length
    ? `\n\n### 可披露的结构化事实来源\n${safeDisclosable.map((text) => `- ${text}`).join('\n')}`
    : '\n\n### 可披露的结构化事实来源\n暂无新增外部事实；仅确认当前状态与已结算结果，无法核实的内容明确说未知。'
  const obligations = view.obligations ?? view.receipt.obligations ?? []
  const obligationNote = formatObligationNarrativeSummary(obligations)
  const obligationBlock = obligationNote ? `\n\n### 未结算或待澄清步骤\n${obligationNote}` : ''
  const sceneBlock = view.currentScene ? `\n当前场景：${view.currentScene}` : ''

  const system = [
    '你是克苏鲁的呼唤第七版（COC 7th）的守密人。你正在执行一次无工具的最终叙事生成。',
    '只输出给玩家看的自然中文，不得出现工具名、字段名、角色 ID、线索 ID、骰值表达式或内部规则说明。',
    '只能依据下方真实状态、最新有效玩家动作、已结算规则结果与可披露的结构化事实来源叙述。',
    '不要把历史文字、玩家猜测或无关词语共现当成事实。证据充足时可作自然克制的描述，无法核实时必须明确未知，禁止编造状态或代替玩家行动。',
    sceneBlock,
    '',
    '### 真实角色状态',
    formatCharacterStateSummary(view.characters),
    '',
    formatActionContractPrompt(view.contract),
    '',
    '### 已结算规则结果（唯一事实依据）',
    formatReceiptSummary(view.receipt, view.characters),
    obligationBlock,
    disclosableBlock,
    retrievalNote,
  ].filter((line, index, arr) => !(line === '' && arr[index - 1] === '')).join('\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: view.contract.effectiveText || '请仅根据当前真实状态与已结算结果向玩家叙述。' },
  ]
}

export function buildNarrativeRevisionMessages(
  view: NarrativeView,
  violations: readonly NarrativeViolation[],
): { role: 'system' | 'user'; content: string }[] {
  const safeDisclosable = [...new Set(view.authorizedDisclosable.map((text) => text.trim()).filter(Boolean))].slice(0, 12)
  const retrievalNote = view.retrievalStatus && view.retrievalStatus !== 'success'
    ? `\n\n### 检索状态\n当前检索状态为 ${view.retrievalStatus}。资料不足时如实说明已知事实或澄清意图，禁止补编未出现细节。`
    : ''
  const disclosableBlock = safeDisclosable.length
    ? `\n\n### 本轮已获授权可提及的事实\n${safeDisclosable.map((text) => `- ${text}`).join('\n')}`
    : '\n\n### 本轮已获授权可提及的事实\n暂无新增外部事实；仅确认当前状态与已结算结果。'
  const obligations = view.obligations ?? view.receipt.obligations ?? []
  const obligationNote = formatObligationNarrativeSummary(obligations)
  const obligationBlock = obligationNote ? `\n\n### 未结算或待澄清步骤\n${obligationNote}` : ''
  const seenViolations = new Set<string>()
  const safeViolations = redactViolationEvidence(violations, view.restrictedTexts)
  const violationBlock = safeViolations
    .filter((item) => {
      const key = `${item.code}:${item.detail}`
      if (seenViolations.has(key)) return false
      seenViolations.add(key)
      return true
    })
    .map((item) => `- [${item.code}] ${item.detail}${item.evidence ? `（问题片段：${item.evidence}）` : ''}`)
    .join('\n')

  const system = [
    '你是克苏鲁的呼唤第七版（COC 7th）的守密人。你正在执行一次无工具的最终叙事修正。',
    '只输出给玩家看的简洁自然中文，不得出现工具名、字段名、角色 ID、线索 ID、骰值表达式或内部规则说明。',
    '只能依据下方真实状态、行动合同、已结算结果与已获授权事实叙述，不得新增未证实年份、编号、线索、NPC、状态变化或替玩家决定下一步。',
    view.currentScene ? `\n当前场景：${view.currentScene}` : '',
    '',
    '### 真实角色状态',
    formatCharacterStateSummary(view.characters),
    '',
    formatActionContractPrompt(view.contract),
    '',
    '### 已结算规则结果（唯一事实依据）',
    formatReceiptSummary(view.receipt, view.characters),
    obligationBlock,
    disclosableBlock,
    retrievalNote,
    '',
    '### 上一稿必须修正的问题',
    violationBlock,
  ].join('\n')

  return [
    { role: 'system', content: system },
    { role: 'user', content: view.contract.effectiveText || '请根据已结算结果生成安全叙事。' },
  ]
}

export function buildSafeFallbackNarrative(view: NarrativeView): string {
  const obligations = view.obligations ?? view.receipt.obligations ?? []
  const oblNotes = obligations
    .filter((obl) => obl.status === 'pending' || obl.status === 'unsettled' || obl.status === 'blocked_ambiguous_target' || obl.status === 'blocked_unauthorized_target')
    .map((obl) => {
      if (obl.kind === 'grant_public_clue') return '当前公开可读内容尚未完成记录，暂未确认获得新线索。'
      if (obl.status === 'blocked_ambiguous_target') return '急救对象尚不明确，暂未进行急救结算，请说明要为谁处理伤势。'
      if (obl.status === 'blocked_unauthorized_target') return '目标未获本轮授权，暂未进行急救结算，状态未变化。'
      return '急救检定已完成，但急救结算尚未完成，当前生命值与濒死状态尚未更新。'
    })
  const oblSuffix = oblNotes.length ? `${oblNotes.join(' ')}` : ''
  if (view.receipt.entries.length > 0) {
    const lines = view.receipt.entries.map((entry) => formatReceiptEntry(entry, view.characters))
    return `${lines.join(' ')}${oblSuffix ? ` ${oblSuffix}` : ''}请说明你下一步的行动。`
  }
  if (oblSuffix) {
    return `${oblSuffix}请说明你下一步的行动。`
  }
  if (view.contract.source === 'cancellation' || view.contract.source === 'past_report' || view.contract.withdrawn.length > 0) {
    return '已按你本轮的决定保持当前状态，未执行先前取消、撤回或尚未开始的行动。请说明你接下来想做什么。'
  }
  if (view.retrievalStatus === 'empty' || view.retrievalStatus === 'degraded' || view.retrievalStatus === 'error') {
    return '目前仅能确认当前所处状态与已知信息，暂时没有更多可核验的细节。请说明你想继续确认或采取的行动。'
  }
  if (view.contract.noTools) {
    return '已确认你本轮的行动，当前场景与状态没有变化。请说明你接下来想做什么。'
  }
  return '目前仅能确认当前已知状态，暂时无法进一步核验更多细节。请说明你下一步的具体行动。'
}
