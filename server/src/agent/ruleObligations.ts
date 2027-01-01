import { COC7_SKILLS } from '../../../shared/coc/coc7.js'
import type { COCCharacterSheet } from '../../../shared/types/character.js'
import { isExplicitReadClause, isFirstAidClause } from './kpIntent.js'
import { parseObjectArgs, parseToolResultContent, toolBatches, type ResolveTarget } from './kpToolHistory.js'
import { findScene, isDirectlyReadablePublicClue, type ScriptContext } from './scriptContext.js'
import type { ReceiptEntry, TurnActionContract } from './turnContract.js'

export const RULE_OBLIGATION_SCHEMA_VERSION = 'kp-rule-obligation/v1' as const

export type RuleObligationStatus =
  | 'pending'
  | 'satisfied'
  | 'unsettled'
  | 'blocked_ambiguous_target'
  | 'blocked_unauthorized_target'
  | 'cancelled'

export type RuleObligationPrerequisite =
  | { kind: 'explicit_read'; clause: string }
  | {
      kind: 'skill_check_receipt'
      toolCallId: string
      skillName: string
      success: boolean
      roll?: number
      threshold?: number
      seq?: number
    }

export type FirstAidTarget =
  | { kind: 'character'; characterId: string; displayName: string }
  | { kind: 'ambiguous'; candidates: readonly string[]; rawTarget?: string }
  | { kind: 'unauthorized'; characterId: string; displayName?: string }

export type RuleObligation =
  | {
      id: string
      kind: 'grant_public_clue'
      actionId: string
      authorizedAction: string
      target: { kind: 'clue'; clueId: string; description: string; sceneName: string }
      prerequisite: Extract<RuleObligationPrerequisite, { kind: 'explicit_read' }>
      requiredTool: 'grant_clue'
      status: RuleObligationStatus
      idempotencyKey: string
      settledByToolCallId?: string
      reason?: string
    }
  | {
      id: string
      kind: 'settle_first_aid'
      actionId: string
      authorizedAction: string
      target: FirstAidTarget
      prerequisite: Extract<RuleObligationPrerequisite, { kind: 'skill_check_receipt' }>
      requiredTool: 'first_aid'
      expectedSuccess: boolean
      status: RuleObligationStatus
      idempotencyKey: string
      settledByToolCallId?: string
      reason?: string
    }

export interface ObligationMessageLike {
  role: string
  content: string
  tool_calls?: {
    id?: string
    function?: { name?: string; arguments?: unknown }
    _thoughtSignature?: unknown
  }[]
  tool_call_id?: string
}

export interface ObligationToolCallLike {
  id: string
  name: string
  arguments: string
}

export interface DeriveRuleObligationsInput {
  messages: readonly ObligationMessageLike[]
  contract: TurnActionContract
  scriptContext?: ScriptContext | null
  scriptId?: string
  /** Scene active when the player's read clause was uttered; never replaced by a mid-turn transition target. */
  readSceneName?: string
  currentSceneName?: string
  obtainedClueIds?: readonly string[]
  successfulChecks?: ReadonlySet<string>
  characters?: Record<string, COCCharacterSheet> | null
  allowedCharacterIds?: ReadonlySet<string>
  activeCharacterId?: string | null
  blockedTools?: readonly string[]
  noTools?: boolean
}

function normalizeSkillId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const label = value.trim().toLowerCase()
  if (!label) return undefined
  return COC7_SKILLS.find((skill) => skill.id.toLowerCase() === label || skill.name === label)?.id
}

export function isFirstAidSkillName(value: unknown): boolean {
  return normalizeSkillId(value) === 'First Aid'
}

function normalizeClueKey(value: unknown): string {
  return String(value ?? '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

function charBigrams(text: string): Set<string> {
  const norm = normalizeClueKey(text)
  const out = new Set<string>()
  if (norm.length < 2) return out
  for (let i = 0; i <= norm.length - 2; i++) {
    out.add(norm.slice(i, i + 2))
  }
  return out
}

const READ_STOP_WORDS = /(?:我|我们|咱|先|再|然后|接着|随后|去|来|读一下|读一遍|看一下|看一眼|看看|查阅|阅读|翻阅|检查一下|调查一下|一下|一遍|这里|那里|这个|那个|这些|那些|里面|外面|上面|下面|墙上|桌上|的|了|和|与|及|、)/g

function clueOverlapScore(clause: string, description: string, sceneName?: string): number {
  let stripped = clause
  if (sceneName) stripped = stripped.split(sceneName).join('')
  stripped = stripped.replace(READ_STOP_WORDS, '')
  const clauseNorm = normalizeClueKey(stripped)
  const descNorm = normalizeClueKey(description)
  if (!clauseNorm || !descNorm) return 0
  if (descNorm.includes(clauseNorm) || clauseNorm.includes(descNorm)) return Math.max(clauseNorm.length, 4)
  const left = charBigrams(clauseNorm)
  const right = charBigrams(descNorm)
  let shared = 0
  for (const gram of left) {
    if (right.has(gram)) shared += 1
  }
  return shared
}

function selectTopScoredClues(
  text: string,
  candidates: readonly { id: string; description: string }[],
  sceneName?: string,
): { id: string; description: string }[] {
  const scored = candidates
    .map((clue) => ({ clue, score: clueOverlapScore(text, clue.description, sceneName) }))
    .filter((entry) => entry.score > 0)
    .sort((a, b) => b.score - a.score)
  if (scored.length === 0) return []
  const topScore = scored[0]!.score
  return scored.filter((entry) => entry.score === topScore).map((entry) => entry.clue)
}

function selectPublicCluesForRead(
  readClauses: readonly { id: string; text: string }[],
  candidates: readonly { id: string; description: string }[],
  sceneName?: string,
): { actionId: string; clause: string; clue: { id: string; description: string } }[] {
  if (!readClauses.length || !candidates.length) return []
  const selected = new Map<string, { actionId: string; clause: string; clue: { id: string; description: string } }>()
  for (const clause of readClauses) {
    const pieces = clause.text.split(/(?:还有|以及|和|与|及|、)/).map((part) => part.trim()).filter(Boolean)
    let matchedAny = false
    if (pieces.length > 1) {
      for (const piece of pieces) {
        const top = selectTopScoredClues(piece, candidates, sceneName)
        if (top.length > 0) {
          matchedAny = true
          for (const clue of top) {
            if (!selected.has(clue.id)) {
              selected.set(clue.id, { actionId: clause.id, clause: clause.text, clue })
            }
          }
        }
      }
    }
    if (!matchedAny) {
      const top = selectTopScoredClues(clause.text, candidates, sceneName)
      if (top.length > 0) {
        matchedAny = true
        for (const clue of top) {
          if (!selected.has(clue.id)) {
            selected.set(clue.id, { actionId: clause.id, clause: clause.text, clue })
          }
        }
      }
    }
    if (!matchedAny && candidates.length === 1 && !selected.has(candidates[0]!.id)) {
      // Only a single directly readable public clue exists in the scene and the player explicitly read/investigated.
      selected.set(candidates[0]!.id, { actionId: clause.id, clause: clause.text, clue: candidates[0]! })
    }
  }
  return [...selected.values()]
}

export function resolveFirstAidTarget(
  contract: TurnActionContract,
  characters: Record<string, COCCharacterSheet> | null | undefined,
  allowedCharacterIds: ReadonlySet<string> | undefined,
  activeCharacterId: string | null | undefined,
): { target: FirstAidTarget; status: 'pending' | 'blocked_ambiguous_target' | 'blocked_unauthorized_target'; reason?: string } {
  if (!characters || Object.keys(characters).length === 0) {
    return {
      target: { kind: 'ambiguous', candidates: [] },
      status: 'blocked_ambiguous_target',
      reason: 'missing_character_roster',
    }
  }

  const careClauses = contract.authorized.filter((item) => isFirstAidClause(item.label))
  const careText = careClauses.map((item) => item.label).join(' ')
  const speakerId = careClauses.find((item) => item.characterId)?.characterId ?? activeCharacterId ?? contract.activeCharacterId
  const entries = Object.entries(characters).map(([id, sheet]) => ({
    id,
    displayName: (sheet?.playerName || id).trim(),
  }))
  const allowed = (id: string) => !allowedCharacterIds || allowedCharacterIds.has(id)

  if (/(?:给自己|对自己|替自己|为自己|急救自己|包扎自己|止血自己|治疗自己|自救)/.test(careText)) {
    if (!speakerId || !Object.hasOwn(characters, speakerId)) {
      return {
        target: { kind: 'ambiguous', candidates: entries.map((e) => e.id), rawTarget: '自己' },
        status: 'blocked_ambiguous_target',
        reason: 'ambiguous_self_target',
      }
    }
    if (!allowed(speakerId)) {
      return {
        target: { kind: 'unauthorized', characterId: speakerId, displayName: characters[speakerId]?.playerName },
        status: 'blocked_unauthorized_target',
        reason: 'unauthorized_target',
      }
    }
    return {
      target: { kind: 'character', characterId: speakerId, displayName: characters[speakerId]?.playerName || speakerId },
      status: 'pending',
    }
  }

  const idMatchedEntries = entries.filter((entry) => {
    const escaped = entry.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    if (entry.id.length >= 2) {
      return new RegExp(`(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`, 'i').test(careText)
    }
    return new RegExp(`(?:对|给|替|为|救|治|急救|包扎|止血|治疗)\\s*${escaped}(?![A-Za-z0-9_])(?!\\s+[A-Za-z])`, 'i').test(careText)
  })
  const uniqueNames = [...new Set(entries.map((entry) => entry.displayName).filter(Boolean))]
    .sort((a, b) => b.length - a.length)
  const matchedNames = uniqueNames.filter((name) => careText.includes(name))
  if (idMatchedEntries.length > 0) {
    const nameMatchedEntries = entries.filter((entry) => matchedNames.includes(entry.displayName))
    const unionEntries = entries.filter((entry) =>
      idMatchedEntries.some((m) => m.id === entry.id) || nameMatchedEntries.some((m) => m.id === entry.id))
    if (unionEntries.length === 1) {
      const chosen = unionEntries[0]!
      if (!allowed(chosen.id)) {
        return {
          target: { kind: 'unauthorized', characterId: chosen.id, displayName: chosen.displayName },
          status: 'blocked_unauthorized_target',
          reason: 'unauthorized_target',
        }
      }
      return {
        target: { kind: 'character', characterId: chosen.id, displayName: chosen.displayName },
        status: 'pending',
      }
    }
    return {
      target: {
        kind: 'ambiguous',
        candidates: unionEntries.map((entry) => entry.id),
        rawTarget: [...new Set([...idMatchedEntries.map((entry) => entry.id), ...matchedNames])].join('、'),
      },
      status: 'blocked_ambiguous_target',
      reason: 'ambiguous_character_id',
    }
  }
  if (matchedNames.length > 0) {
    let matchedEntries = entries.filter((entry) => matchedNames.includes(entry.displayName))
    if (matchedNames.length > 1 && speakerId) {
      const nonSpeaker = matchedEntries.filter((entry) => entry.id !== speakerId)
      if (nonSpeaker.length > 0) matchedEntries = nonSpeaker
    }
    if (matchedEntries.length === 1) {
      const chosen = matchedEntries[0]!
      if (!allowed(chosen.id)) {
        return {
          target: { kind: 'unauthorized', characterId: chosen.id, displayName: chosen.displayName },
          status: 'blocked_unauthorized_target',
          reason: 'unauthorized_target',
        }
      }
      return {
        target: { kind: 'character', characterId: chosen.id, displayName: chosen.displayName },
        status: 'pending',
      }
    }
    return {
      target: {
        kind: 'ambiguous',
        candidates: matchedEntries.map((entry) => entry.id),
        rawTarget: matchedNames.join('、'),
      },
      status: 'blocked_ambiguous_target',
      reason: 'ambiguous_display_name',
    }
  }

  if (entries.length === 1) {
    const sole = entries[0]!
    if (!allowed(sole.id)) {
      return {
        target: { kind: 'unauthorized', characterId: sole.id, displayName: sole.displayName },
        status: 'blocked_unauthorized_target',
        reason: 'unauthorized_target',
      }
    }
    return {
      target: { kind: 'character', characterId: sole.id, displayName: sole.displayName },
      status: 'pending',
    }
  }

  return {
    target: { kind: 'ambiguous', candidates: entries.map((entry) => entry.id) },
    status: 'blocked_ambiguous_target',
    reason: 'unspecified_multi_investigator_target',
  }
}

export function deriveRuleObligations(input: DeriveRuleObligationsInput): RuleObligation[] {
  const obligations: RuleObligation[] = []
  const blocked = new Set([...(input.blockedTools ?? []), ...input.contract.blockedTools])
  const noTools = input.noTools ?? input.contract.noTools

  // 1. Directly readable public clue obligations (bound to the scene active at read time, never a later destination scene).
  const readSceneName = input.readSceneName ?? input.currentSceneName
  if (input.scriptContext && readSceneName) {
    const scene = findScene(input.scriptContext, readSceneName)
    const obtained = input.obtainedClueIds ?? []
    const readClauses = input.contract.authorized
      .filter((item) => isExplicitReadClause(item.label))
      .map((item) => ({ id: item.id, text: item.label }))
    if (scene && readClauses.length > 0) {
      // Keep already-obtained readable clues in scoring so obtaining one never shrinks the scene to trigger a single-clue fallback on an unrelated clue.
      const obtainedSet = new Set(obtained)
      const publicCandidates = (scene.clueIds ?? [])
        .map((clueId) => input.scriptContext!.clues.find((clue) => clue.id === clueId))
        .filter((clue): clue is NonNullable<typeof clue> =>
          !!clue && isDirectlyReadablePublicClue(clue, obtained.filter((id) => id !== clue.id), input.scriptContext!, input.successfulChecks))
      const matched = selectPublicCluesForRead(readClauses, publicCandidates, scene.name)
        .filter((item) => !obtainedSet.has(item.clue.id))
      for (const item of matched) {
        const cancelled = noTools || blocked.has('grant_clue')
        obligations.push({
          id: `obl_clue_${item.clue.id}`,
          kind: 'grant_public_clue',
          actionId: item.actionId,
          authorizedAction: item.clause,
          target: { kind: 'clue', clueId: item.clue.id, description: item.clue.description, sceneName: scene.name },
          prerequisite: { kind: 'explicit_read', clause: item.clause },
          requiredTool: 'grant_clue',
          status: cancelled ? 'cancelled' : 'pending',
          idempotencyKey: `grant_public_clue:${input.scriptId ?? 'script'}:${scene.id}:${item.clue.id}`,
          ...(cancelled ? { reason: 'action_blocked_or_no_tools' } : {}),
        })
      }
    }
  }

  // 2. Cancelled care / clue actions produce explicit cancelled obligations for auditability only when withdrawn.
  if (noTools || blocked.has('grant_clue')) {
    const withdrawnRead = input.contract.withdrawn.filter((item) => isExplicitReadClause(item.label))
    if (withdrawnRead.length > 0 && !obligations.some((o) => o.kind === 'grant_public_clue')) {
      obligations.push({
        id: 'obl_clue_cancelled',
        kind: 'grant_public_clue',
        actionId: withdrawnRead[0]!.id,
        authorizedAction: withdrawnRead[0]!.label,
        target: { kind: 'clue', clueId: '', description: '', sceneName: input.currentSceneName ?? '' },
        prerequisite: { kind: 'explicit_read', clause: withdrawnRead[0]!.label },
        requiredTool: 'grant_clue',
        status: 'cancelled',
        idempotencyKey: `grant_public_clue_cancelled:${input.contract.turnId}`,
        reason: 'withdrawn_by_player',
      })
    }
  }

  // 3. First Aid follow-up obligations bound to a real settled First Aid skill_check receipt (success OR failure).
  let lastUserIdx = input.messages.length - 1
  while (lastUserIdx >= 0 && input.messages[lastUserIdx]?.role !== 'user') lastUserIdx -= 1
  const turnMessages = input.messages.slice(lastUserIdx + 1)
  const careAction = input.contract.authorized.find((item) => isFirstAidClause(item.label))
  let seq = 0
  const checks: { toolCallId: string; skillName: string; success: boolean; isPush: boolean; roll?: number; threshold?: number; seq: number }[] = []
  const settledFirstAid: { toolCallId: string; characterId: string | null; success: boolean; seq: number }[] = []

  for (const batch of toolBatches([...turnMessages])) {
    for (const item of batch.results) {
      seq += 1
      const data = parseToolResultContent(item.content)
      if (item.name === 'skill_check' && isFirstAidSkillName(data?.skillName) && typeof data?.success === 'boolean') {
        const args = parseObjectArgs(item.args)
        checks.push({
          toolCallId: item.id,
          skillName: String(data.skillName),
          success: data.success,
          isPush: data.isPush === true || args?.isPush === true,
          ...(typeof data.roll === 'number' ? { roll: data.roll } : {}),
          ...(typeof data.threshold === 'number' ? { threshold: data.threshold } : {}),
          seq,
        })
      } else if (item.name === 'first_aid') {
        const args = parseObjectArgs(item.args)
        const characterId = typeof args?.characterId === 'string' && args.characterId.trim()
          ? args.characterId.trim()
          : input.activeCharacterId ?? input.contract.activeCharacterId ?? null
        settledFirstAid.push({
          toolCallId: item.id,
          characterId,
          success: args?.success !== false,
          seq,
        })
      }
    }
  }

  for (let i = 0; i < checks.length; i++) {
    const check = checks[i]!
    const cancelled = noTools || blocked.has('first_aid')
    const resolvedTarget = cancelled
      ? {
          target: { kind: 'ambiguous' as const, candidates: [] },
          status: 'cancelled' as const,
          reason: 'withdrawn_by_player',
        }
      : resolveFirstAidTarget(input.contract, input.characters, input.allowedCharacterIds, input.activeCharacterId)
    const target = resolvedTarget.target
    const targetKey = target.kind === 'character'
      ? target.characterId
      : target.kind === 'unauthorized'
        ? `unauth:${target.characterId}`
        : 'ambiguous'
    const matchedSettlement = target.kind === 'character'
      ? settledFirstAid.find((fa) =>
          fa.seq > check.seq
          && fa.characterId === target.characterId
          && fa.success === check.success)
      : undefined
    // If an earlier failed check was followed by a pushed check before any first_aid settled, supersede the failed obligation.
    const supersededByPush = !cancelled && !matchedSettlement && !check.success
      && checks.slice(i + 1).some((later) => later.isPush)
    const status: RuleObligationStatus = matchedSettlement
      ? 'satisfied'
      : supersededByPush
        ? 'cancelled'
        : resolvedTarget.status
    const reason = supersededByPush
      ? 'superseded_by_push_check'
      : resolvedTarget.reason && !matchedSettlement
        ? resolvedTarget.reason
        : undefined
    obligations.push({
      id: `obl_first_aid_${check.toolCallId}`,
      kind: 'settle_first_aid',
      actionId: careAction?.id ?? 'check_receipt',
      authorizedAction: careAction?.label ?? input.contract.effectiveText,
      target: resolvedTarget.target,
      prerequisite: {
        kind: 'skill_check_receipt',
        toolCallId: check.toolCallId,
        skillName: check.skillName,
        success: check.success,
        ...(check.roll !== undefined ? { roll: check.roll } : {}),
        ...(check.threshold !== undefined ? { threshold: check.threshold } : {}),
        seq: check.seq,
      },
      requiredTool: 'first_aid',
      expectedSuccess: check.success,
      status,
      idempotencyKey: `settle_first_aid:${check.toolCallId}:${targetKey}`,
      ...(matchedSettlement ? { settledByToolCallId: matchedSettlement.toolCallId } : {}),
      ...(reason ? { reason } : {}),
    })
  }

  return obligations
}

export function doesToolCallSatisfyObligation(
  obligation: RuleObligation,
  call: ObligationToolCallLike,
  resolveTarget?: ResolveTarget,
): boolean {
  if (obligation.status !== 'pending') return false
  if (call.name !== obligation.requiredTool) return false
  const args = parseObjectArgs(call.arguments)
  if (!args) return false

  if (obligation.kind === 'grant_public_clue') {
    const clueId = typeof args.clueId === 'string' ? args.clueId.trim() : ''
    if (clueId && clueId === obligation.target.clueId) return true
    if (!clueId) {
      const desc = normalizeClueKey(args.description)
      return !!desc && desc === normalizeClueKey(obligation.target.description)
    }
    return false
  }

  if (obligation.target.kind !== 'character') return false
  const targetId = resolveTarget
    ? resolveTarget(call.name, args)
    : typeof args.characterId === 'string' && args.characterId.trim()
      ? args.characterId.trim()
      : null
  if (targetId !== obligation.target.characterId) return false
  return (args.success !== false) === obligation.expectedSuccess
}

export function unsatisfiedPendingObligations(
  obligations: readonly RuleObligation[],
  calls: readonly ObligationToolCallLike[],
  resolveTarget?: ResolveTarget,
): RuleObligation[] {
  return obligations.filter(
    (obligation) => obligation.status === 'pending' && !calls.some((call) => doesToolCallSatisfyObligation(obligation, call, resolveTarget)),
  )
}

export function reconcileObligationsWithReceipts(
  obligations: readonly RuleObligation[],
  entries: readonly ReceiptEntry[],
): RuleObligation[] {
  return obligations.map((obligation) => {
    if (obligation.status !== 'pending' && obligation.status !== 'unsettled') return obligation
    if (obligation.kind === 'grant_public_clue') {
      const hit = entries.find((entry) => {
        if (!entry.accepted || entry.toolName !== 'grant_clue') return false
        const added = entry.worldDelta?.clueAdded
        if (!added) return false
        if (added.clueId && added.clueId === obligation.target.clueId) return true
        return normalizeClueKey(added.description) === normalizeClueKey(obligation.target.description)
      })
      if (hit) {
        return { ...obligation, status: 'satisfied', settledByToolCallId: hit.toolCallId, reason: undefined }
      }
      return obligation
    }
    const target = obligation.target
    if (target.kind !== 'character') return obligation
    const checkEntry = entries.find((entry) => entry.toolCallId === obligation.prerequisite.toolCallId)
    const minSeq = checkEntry?.seq ?? 0
    const hit = entries.find((entry) => {
      if (!entry.accepted || entry.toolName !== 'first_aid') return false
      if (entry.seq <= minSeq) return false
      if (entry.characterId !== target.characterId) return false
      const args = parseObjectArgs(entry.rawArguments)
      if (!args) return false
      return (args.success !== false) === obligation.expectedSuccess
    })
    if (hit) {
      return { ...obligation, status: 'satisfied', settledByToolCallId: hit.toolCallId, reason: undefined }
    }
    return obligation
  })
}

export function finalizeUnsettledObligations(
  obligations: readonly RuleObligation[],
  reason: 'retry_exhausted' | 'missing_rule_call' | 'rejected',
): RuleObligation[] {
  return obligations.map((obligation) =>
    obligation.status === 'pending'
      ? { ...obligation, status: 'unsettled', reason: obligation.reason ?? reason }
      : obligation,
  )
}

export function formatObligationPrompt(obligations: readonly RuleObligation[]): string {
  const active = obligations.filter((o) => o.status === 'pending')
  const blocked = obligations.filter((o) => o.status === 'blocked_ambiguous_target' || o.status === 'blocked_unauthorized_target')
  const lines: string[] = []
  if (active.length > 0) {
    lines.push('【待履行的规则义务】')
    for (const obl of active) {
      if (obl.kind === 'grant_public_clue') {
        lines.push(`- 公开线索义务：必须调用 grant_clue(clueId: "${obl.target.clueId}", description: "${obl.target.description}")，仅授予一次。`)
      } else if (obl.target.kind === 'character') {
        lines.push(
          `- 急救结算义务：已完成急救检定（${obl.prerequisite.success ? '成功' : '失败'}），必须对受助者调用一次 first_aid(characterId: "${obl.target.characterId}", success: ${String(obl.expectedSuccess)})，禁止重复骰点或再次执行 skill_check。`,
        )
      }
    }
  }
  if (blocked.length > 0) {
    lines.push('【待澄清/受限的规则义务】')
    for (const obl of blocked) {
      if (obl.status === 'blocked_ambiguous_target') {
        lines.push('- 急救目标尚不明确（可能重名或未指定对象），禁止猜测 characterId 或执行 first_aid；请向玩家澄清对象。')
      } else if (obl.status === 'blocked_unauthorized_target') {
        lines.push('- 急救目标未获本轮授权，禁止执行 first_aid 修改其状态。')
      }
    }
  }
  return lines.join('\n')
}

export function formatObligationNarrativeSummary(obligations: readonly RuleObligation[]): string {
  const lines: string[] = []
  for (const obl of obligations) {
    if (obl.status === 'satisfied' || obl.status === 'cancelled') continue
    if (obl.kind === 'grant_public_clue' && (obl.status === 'pending' || obl.status === 'unsettled')) {
      lines.push('- 有一项公开可读线索尚未完成记录，不要宣称已经获得新线索。')
    } else if (obl.kind === 'settle_first_aid') {
      if (obl.status === 'blocked_ambiguous_target') {
        lines.push('- 急救对象尚不明确，尚未执行急救结算；请提醒玩家先说明要急救哪位调查员。')
      } else if (obl.status === 'blocked_unauthorized_target') {
        lines.push('- 急救对象未获本轮授权，尚未执行急救结算，目标状态未变化。')
      } else if (obl.status === 'pending' || obl.status === 'unsettled') {
        lines.push(`- 急救检定虽已完成（${obl.expectedSuccess ? '成功' : '失败'}），但急救结算尚未完成，当前生命值与濒死状态尚未更新，不要宣称已经完成治疗或已稳定。`)
      }
    }
  }
  return lines.join('\n')
}
