import crypto from 'node:crypto'
import type { COCCharacterSheet } from '../../../shared/types/character.js'
import { resolvePlayerActionDetails, type ActionResolutionSource } from './kpIntent.js'
import type { RuleObligation } from './ruleObligations.js'

export const TURN_ACTION_CONTRACT_VERSION = 'kp-turn-action-contract/v1' as const
export const TURN_OUTCOME_RECEIPT_VERSION = 'kp-turn-outcome-receipt/v1' as const

export interface TurnActorRef {
  characterId: string
  displayName: string
  authorized: boolean
  isActive: boolean
}

export interface ContractActionItem {
  id: string
  label: string
  source: ActionResolutionSource | 'tool'
  intent?: string
  toolName?: string
  toolCallId?: string
  expectedTools?: readonly string[]
  characterId?: string | null
  state: 'authorized' | 'withdrawn' | 'pending' | 'executed' | 'settled'
}

export interface TurnActionContract {
  schemaVersion: typeof TURN_ACTION_CONTRACT_VERSION
  turnId: string
  rawUserText: string
  effectiveText: string
  source: ActionResolutionSource
  intent: string | null
  noTools: boolean
  blockedTools: readonly string[]
  allowedToolsHint: readonly string[]
  withdrawnTokens: readonly string[]
  actors: readonly TurnActorRef[]
  activeCharacterId: string | null
  allowedCharacterIds: readonly string[]
  authorized: readonly ContractActionItem[]
  withdrawn: readonly ContractActionItem[]
  pending: readonly ContractActionItem[]
  executed: readonly ContractActionItem[]
  settled: readonly ContractActionItem[]
}

export type EvidenceDisclosureStatus =
  | 'disclosable_this_turn'
  | 'known_cross_scene'
  | 'kp_only'
  | 'future'
  | 'unknown'

export interface StructuredEvidenceSource {
  scriptId: string
  revision?: string
  start?: number
  end?: number
  sceneId?: string
  visibility: 'known' | 'kp_only' | 'visible' | 'unreviewed'
}

export interface StructuredEvidenceItem {
  id: string
  clueId?: string
  text: string
  status: EvidenceDisclosureStatus
  obtained: boolean
  condition?: string
  source?: StructuredEvidenceSource
}

export interface ReceiptWorldDelta {
  clueAdded?: { description: string; clueId?: string }
  sceneChanged?: string
  ending?: { outcome: string; title: string; summary: string }
}

export interface ReceiptEntry {
  seq: number
  toolCallId: string
  toolName: string
  characterId: string | null
  rawArguments: string
  accepted: boolean
  rejectReason?: string
  resultSummary: string
  resultData?: Record<string, unknown>
  stateChanged: boolean
  worldDelta?: ReceiptWorldDelta
}

export interface TurnWorldDeltas {
  cluesAdded: { description: string; clueId?: string }[]
  sceneChanged?: string
  ending?: {
    outcome: string
    title: string
    summary: string
    epilogueOptions?: string[]
    keyFacts?: string[]
    keyTurnIds?: string[]
  }
}

export interface TurnOutcomeReceipt {
  schemaVersion: typeof TURN_OUTCOME_RECEIPT_VERSION
  contractVersion: typeof TURN_ACTION_CONTRACT_VERSION
  turnId: string
  actorIds: readonly string[]
  activeCharacterId: string | null
  beforeStateHash: string
  afterStateHash: string
  entries: readonly ReceiptEntry[]
  successfulChecks: readonly string[]
  worldDeltas: TurnWorldDeltas
  actionContract: TurnActionContract
  obligations?: readonly RuleObligation[]
}

export interface TurnStateSnapshot {
  characters: Record<string, COCCharacterSheet> | null
  scene: string | null
  clues: readonly { id?: string; description?: string }[]
  ending: unknown | null
}

function stableJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return '[' + value.map(stableJson).join(',') + ']'
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, entry]) => entry !== undefined)
    .sort(([a], [b]) => a.localeCompare(b))
  return '{' + entries.map(([key, entry]) => JSON.stringify(key) + ':' + stableJson(entry)).join(',') + '}'
}

export function hashTurnState(snapshot: TurnStateSnapshot): string {
  const normalizedCharacters = snapshot.characters
    ? Object.fromEntries(
        Object.entries(snapshot.characters)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([id, sheet]) => [id, sheet ?? null]),
      )
    : null
  const normalizedClues = snapshot.clues.map((clue) => ({
    id: clue.id ?? '',
    description: clue.description ?? '',
  }))
  const payload = stableJson({
    characters: normalizedCharacters,
    scene: snapshot.scene ?? null,
    clues: normalizedClues,
    ending: snapshot.ending ?? null,
  })
  return crypto.createHash('sha256').update(payload).digest('hex')
}

export interface BuildTurnActionContractInput {
  turnId: string
  userText: string
  characters: Record<string, COCCharacterSheet> | null
  activeCharacterId: string | null
  allowedCharacterIds?: ReadonlySet<string>
  speakerCharacterIds?: Readonly<Record<string, string | null>>
}

function resolveSpeakerCharacterId(
  speaker: string | undefined,
  actors: readonly TurnActorRef[],
  fallbackId: string | null,
  speakerCharacterIds?: Readonly<Record<string, string | null>>,
): string | null {
  if (!speaker) return fallbackId
  if (speakerCharacterIds && Object.hasOwn(speakerCharacterIds, speaker)) {
    return speakerCharacterIds[speaker] ?? null
  }
  const matches = actors.filter((actor) => actor.displayName === speaker)
  return matches.length === 1 ? matches[0]!.characterId : null
}

export function buildTurnActionContract(input: BuildTurnActionContractInput): TurnActionContract {
  const allowedSet = input.allowedCharacterIds
    ? new Set(input.allowedCharacterIds)
    : input.characters
      ? new Set(Object.keys(input.characters))
      : new Set<string>()
  const actors: TurnActorRef[] = input.characters
    ? Object.entries(input.characters).map(([characterId, sheet]) => ({
        characterId,
        displayName: sheet?.playerName || characterId,
        authorized: allowedSet.has(characterId),
        isActive: characterId === input.activeCharacterId,
      }))
    : []
  const knownCharacterTargets = new Set(
    actors
      .flatMap(({ characterId, displayName }) => [characterId.toLowerCase(), displayName.trim().toLowerCase()])
      .filter(Boolean),
  )
  const details = resolvePlayerActionDetails(input.userText, knownCharacterTargets)
  const authorized: ContractActionItem[] = details.retainedEntries.map((entry, index) => ({
    id: `auth_${index + 1}`,
    label: entry.text,
    source: details.source,
    ...(details.intent ? { intent: details.intent } : {}),
    ...(entry.expectedTools ? { expectedTools: entry.expectedTools } : {}),
    characterId: resolveSpeakerCharacterId(entry.speaker, actors, input.activeCharacterId, input.speakerCharacterIds),
    state: 'authorized',
  }))
  const withdrawn: ContractActionItem[] = details.withdrawnEntries.map((entry, index) => ({
    id: `withdrawn_${index + 1}`,
    label: entry.text,
    source: details.source === 'none' ? 'cancellation' : details.source,
    characterId: resolveSpeakerCharacterId(entry.speaker, actors, input.activeCharacterId, input.speakerCharacterIds),
    state: 'withdrawn',
  }))
  const pending: ContractActionItem[] = details.noTools
    ? []
    : authorized.map((item) => ({ ...item, state: 'pending' }))
  return {
    schemaVersion: TURN_ACTION_CONTRACT_VERSION,
    turnId: input.turnId,
    rawUserText: details.rawText,
    effectiveText: details.effectiveText,
    source: details.source,
    intent: details.intent,
    noTools: details.noTools,
    blockedTools: details.blockedTools,
    allowedToolsHint: details.neededTools,
    withdrawnTokens: details.withdrawnTokens,
    actors,
    activeCharacterId: input.activeCharacterId,
    allowedCharacterIds: [...allowedSet],
    authorized,
    withdrawn,
    pending,
    executed: [],
    settled: [],
  }
}

function isActionResolvedByEntry(item: ContractActionItem, entry: ReceiptEntry): boolean {
  if (!entry.accepted) return false
  if (item.characterId && entry.characterId && item.characterId !== entry.characterId) return false
  if (item.expectedTools && item.expectedTools.length > 0) {
    return item.expectedTools.includes(entry.toolName)
  }
  return true
}

export function updateContractWithReceipts(
  contract: TurnActionContract,
  entries: readonly ReceiptEntry[],
): TurnActionContract {
  const executed: ContractActionItem[] = entries.map((entry) => ({
    id: `exec_${entry.seq}`,
    label: entry.toolName,
    source: 'tool',
    toolName: entry.toolName,
    toolCallId: entry.toolCallId,
    characterId: entry.characterId,
    state: 'executed',
  }))
  const settled: ContractActionItem[] = entries
    .filter((entry) => entry.accepted)
    .map((entry) => ({
      id: `settled_${entry.seq}`,
      label: entry.toolName,
      source: 'tool',
      toolName: entry.toolName,
      toolCallId: entry.toolCallId,
      characterId: entry.characterId,
      state: 'settled',
    }))
  const remaining = entries.filter((entry) => entry.accepted)
  const resolvedIds = new Set<string>()
  const consumeFor = (item: ContractActionItem): void => {
    const idx = remaining.findIndex((entry) => isActionResolvedByEntry(item, entry))
    if (idx >= 0) {
      remaining.splice(idx, 1)
      resolvedIds.add(item.id)
    }
  }
  if (!contract.noTools) {
    // Match items with explicit expectedTools first so generic clauses cannot steal a targeted receipt.
    for (const item of contract.authorized) {
      if (item.expectedTools && item.expectedTools.length > 0) consumeFor(item)
    }
    for (const item of contract.authorized) {
      if (!resolvedIds.has(item.id) && (!item.expectedTools || item.expectedTools.length === 0)) consumeFor(item)
    }
  }
  const pending: ContractActionItem[] = contract.noTools
    ? []
    : contract.authorized
        .filter((item) => !resolvedIds.has(item.id))
        .map((item) => ({ ...item, state: 'pending' }))
  return { ...contract, pending, executed, settled }
}

export function formatActionContractPrompt(contract: TurnActionContract): string {
  const lines: string[] = ['### 回合行动合同（仅供内部约束，勿直白念出字段名）']
  lines.push(`- 动作来源: ${contract.source}`)
  if (contract.authorized.length) {
    lines.push(`- 玩家本轮保留的有效行动: ${contract.authorized.map((item) => item.label).join('；')}`)
  } else {
    lines.push('- 玩家本轮保留的有效行动: 无新增可执行动作')
  }
  if (contract.withdrawn.length) {
    lines.push(`- 已撤回/否定/未执行的表述（禁止写成已发生）: ${contract.withdrawn.map((item) => item.label).join('；')}`)
  }
  lines.push(`- 已结算工具数: ${contract.settled.length}；未结算前不得宣称成功、获得线索、移动场景或数值变化`)
  if (contract.pending.length && !contract.noTools) {
    lines.push(`- 待处理授权动作: ${contract.pending.map((item) => item.label).join('；')}`)
  }
  lines.push('- 禁止代替玩家决定或执行未授权的下一步。')
  return lines.join('\n')
}

function parseResultJson(content: string): Record<string, unknown> | undefined {
  const trimmed = content.trim()
  const idx = trimmed.indexOf('{')
  if (idx < 0) return undefined
  try {
    const parsed: unknown = JSON.parse(trimmed.slice(idx))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined
  } catch {
    return undefined
  }
}

export function classifyToolRejection(content: string): string | undefined {
  const trimmed = content.trimStart()
  if (trimmed.startsWith('error:')) return trimmed.slice('error:'.length).trim() || 'tool_error'
  const data = parseResultJson(trimmed)
  if (typeof data?.error === 'string' && data.error.trim()) return data.error.trim()
  return undefined
}

export class TurnReceiptBuilder {
  private readonly entries: ReceiptEntry[] = []
  private readonly beforeStateHash: string
  private readonly turnId: string
  private readonly contract: TurnActionContract

  constructor(contract: TurnActionContract, initialState: TurnStateSnapshot) {
    this.turnId = contract.turnId
    this.contract = contract
    this.beforeStateHash = hashTurnState(initialState)
  }

  record(input: {
    toolCallId: string
    toolName: string
    characterId: string | null
    rawArguments: string
    content: string
    previousStateHash: string
    nextStateHash: string
    worldDelta?: ReceiptWorldDelta
  }): ReceiptEntry {
    const rejectReason = classifyToolRejection(input.content)
    const resultData = parseResultJson(input.content)
    const accepted = rejectReason === undefined
    const entry: ReceiptEntry = {
      seq: this.entries.length + 1,
      toolCallId: input.toolCallId,
      toolName: input.toolName,
      characterId: input.characterId,
      rawArguments: input.rawArguments,
      accepted,
      ...(rejectReason !== undefined ? { rejectReason } : {}),
      resultSummary: input.content.slice(0, 300),
      ...(resultData ? { resultData } : {}),
      stateChanged: accepted && input.previousStateHash !== input.nextStateHash,
      ...(accepted && input.worldDelta ? { worldDelta: input.worldDelta } : {}),
    }
    this.entries.push(entry)
    return entry
  }

  getEntries(): readonly ReceiptEntry[] {
    return this.entries
  }

  build(
    finalState: TurnStateSnapshot,
    successfulChecks: ReadonlySet<string>,
    worldDeltas: TurnWorldDeltas,
    obligations?: readonly RuleObligation[],
  ): TurnOutcomeReceipt {
    const updatedContract = updateContractWithReceipts(this.contract, this.entries)
    return {
      schemaVersion: TURN_OUTCOME_RECEIPT_VERSION,
      contractVersion: this.contract.schemaVersion,
      turnId: this.turnId,
      actorIds: this.contract.allowedCharacterIds,
      activeCharacterId: this.contract.activeCharacterId,
      beforeStateHash: this.beforeStateHash,
      afterStateHash: hashTurnState(finalState),
      entries: [...this.entries],
      successfulChecks: [...successfulChecks],
      worldDeltas: {
        cluesAdded: [...worldDeltas.cluesAdded],
        ...(worldDeltas.sceneChanged !== undefined ? { sceneChanged: worldDeltas.sceneChanged } : {}),
        ...(worldDeltas.ending !== undefined ? { ending: worldDeltas.ending } : {}),
      },
      actionContract: updatedContract,
      ...(obligations !== undefined ? { obligations } : {}),
    }
  }
}
