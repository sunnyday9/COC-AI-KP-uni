/**
 * Shared evidence admission policy for RAG and dossier retrieval.
 *
 * The same pure rules run before reranking (so invalid or out-of-scope chunks do not
 * consume final Top-K slots) and again inside assembly (defense in depth for direct
 * callers). Everything here is content-safe: callers receive drop counters, never raw
 * query/scene/chunk text from this module.
 */
import { attributeChunks, type Attribution } from './sceneAttribution.js'
import { SCENE_REGION_LEAD, normalizeText } from './dossier/regions.js'
import type { CoverageGaps } from './dossier/coverageGaps.js'
import { findScene } from './dossier/sceneLookup.js'
import type { StoryDossier } from './dossier/schema.js'

export type EvidenceMode = 'supplement' | 'plain'
export type EvidenceSlot = 'in' | 'none' | 'future'

export interface SupplementAuthorization {
  /** Dossier clue ids already obtained/known; resolved to clue descriptions. */
  knownClueIds?: string[]
  /** Explicit known clue descriptions that may authorize matching evidence. */
  knownClues?: string[]
  /** Explicit world facts/state strings supplied by the caller. */
  worldFacts?: string[]
  /** Allows local clues for adjudication only. Never grants a clue. */
  planning?: boolean
}

export interface PolicyCandidate {
  id: string
  content: string
  start: number
  score: number
  metadata?: Record<string, unknown>
}

export interface RevealRegion {
  start: number
  end: number
  sceneId?: string
  sceneName?: string
}

export interface EvidencePolicyContext {
  gaps: CoverageGaps
  dossier: StoryDossier
  mode: EvidenceMode
  scriptId?: string
  currentScene?: string
  authorization?: SupplementAuthorization
  revealRegions: RevealRegion[]
  sourceText?: string
}

export interface EvidenceDropStats {
  droppedSpoiler: number
  droppedOverlap: number
  droppedInvalidOffset: number
  droppedInvalidCitation: number
  droppedWrongStory: number
  droppedStale: number
  droppedDuplicate: number
  droppedUnauthorized: number
  droppedWrongScene: number
}

export function emptyEvidenceDropStats(): EvidenceDropStats {
  return {
    droppedSpoiler: 0,
    droppedOverlap: 0,
    droppedInvalidOffset: 0,
    droppedInvalidCitation: 0,
    droppedWrongStory: 0,
    droppedStale: 0,
    droppedDuplicate: 0,
    droppedUnauthorized: 0,
    droppedWrongScene: 0,
  }
}

export type EvidenceRejectReason =
  | 'invalid_offset'
  | 'invalid_citation'
  | 'wrong_story'
  | 'stale'
  | 'unauthorized'
  | 'wrong_scene'
  | 'reveal'

export interface EvidenceRejection {
  accepted: false
  reason: EvidenceRejectReason
  /** Legacy fail-closed report: invalid offsets also count as spoiler drops. */
  spoiler?: boolean
}

export interface EvidenceAcceptance {
  accepted: true
  attribution: Attribution
  slot: EvidenceSlot
  authorized: boolean
  crossScene: boolean
  kpOnly: boolean
  unreviewed: boolean
}

export type EvidenceAssessment = EvidenceAcceptance | EvidenceRejection

export interface PreparedAuthorization {
  known: string[]
  publicFacts: string[]
  local: string[]
  other: string[]
  secrets: string[]
}

export interface PreRankPolicyResult {
  accepted: PolicyCandidate[]
  stats: EvidenceDropStats
}

export function recordEvidenceRejection(stats: EvidenceDropStats, rejection: EvidenceRejection): void {
  if (rejection.spoiler) stats.droppedSpoiler++
  switch (rejection.reason) {
    case 'invalid_offset':
      stats.droppedInvalidOffset++
      break
    case 'invalid_citation':
      stats.droppedInvalidCitation++
      break
    case 'wrong_story':
      stats.droppedWrongStory++
      break
    case 'stale':
      stats.droppedStale++
      break
    case 'unauthorized':
      stats.droppedUnauthorized++
      break
    case 'wrong_scene':
      stats.droppedWrongScene++
      break
    case 'reveal':
      break
  }
}

/** Current scene's "actually in front of the player" upper bound. */
export function inSceneUpperBound(currentId: string, gaps: CoverageGaps | null): number {
  const anchors = Array.isArray(gaps?.sceneAnchors) ? gaps.sceneAnchors : []
  const target = String(currentId ?? '').toLowerCase()
  const anchor = anchors.find((a) => String(a?.id ?? '').toLowerCase() === target)
  const starts = Array.isArray(anchor?.starts)
    ? anchor.starts.filter((s): s is number => typeof s === 'number' && Number.isFinite(s))
    : []
  return starts.length ? Math.max(...starts) + SCENE_REGION_LEAD : Number.POSITIVE_INFINITY
}

/** Classify a candidate relative to the current scene using existing attribution semantics. */
export function slotOf(att: Attribution, chunkStart: number, currentId: string, gaps: CoverageGaps | null): EvidenceSlot {
  if (att.kind === 'cross') return 'future'
  if (att.kind === 'none') return 'none'
  if (!currentId) return 'future'
  if ((att.scenes[0]?.id ?? '').toLowerCase() !== currentId) return 'future'
  if (!Number.isFinite(chunkStart)) return 'future'
  return chunkStart <= inSceneUpperBound(currentId, gaps) ? 'in' : 'future'
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function textValue(value: unknown): string {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

export function normalizeEvidenceText(value: unknown): string {
  return textValue(value).toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')
}

function normalizedAuthorizationText(value: unknown): string {
  return normalizeText(textValue(value)).toLowerCase()
}

function clueIdsFrom(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => textValue(item).toLowerCase()).filter(Boolean) : []
}

function textList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => textValue(item)).filter(Boolean) : []
}

/** Only room-owned state grants knowledge. Scene membership grants no disclosure. */
export function prepareAuthorization(ctx: Pick<EvidencePolicyContext, 'dossier' | 'currentScene' | 'authorization'>): PreparedAuthorization {
  const { dossier, authorization: auth } = ctx
  const ids = new Set(clueIdsFrom(auth?.knownClueIds))
  const known = [...textList(auth?.knownClues), ...textList(auth?.worldFacts)].map(normalizedAuthorizationText)
  const current = ctx.currentScene ? findScene(dossier, ctx.currentScene) : null
  const secrets = (dossier.truths ?? []).flatMap(t => [t.detail, t.title]).map(normalizedAuthorizationText).filter(Boolean)
  const publicFacts: string[] = []
  const local: string[] = []
  const other: string[] = []
  for (const clue of dossier.clues ?? []) {
    const description = normalizedAuthorizationText(clue?.description)
    if (!description || !clue.id) continue
    if (ids.has(clue.id.toLowerCase())) {
      known.push(description)
      continue
    }
    const located = clue.location ? findScene(dossier, clue.location) : null
    const here = current && (located ? located.id === current.id : current.clueIds?.includes(clue.id))
    const isOpenPublic = here
      && clue.public === true
      && !textValue(clue.obtainCondition)
      && !(Array.isArray(clue.requiredClues) && clue.requiredClues.length > 0)
      && !hasHiddenMarker(description)
      && !secrets.some(secret => description.includes(secret))
    if (isOpenPublic) publicFacts.push(description)
    else if (here) local.push(description)
    else other.push(description)
  }
  return { known: known.filter(Boolean), publicFacts, local, other, secrets }
}

const HIDDEN_MARKER = /未(?:获(?:得)?|公开)(?:的)?线索|尚未获得|仅限(?:守[秘密]人|kp)|守[秘密]人专用|不(?:得|可)向玩家(?:揭示|透露)|剧透警告/i

export const UNREVIEWED_EVIDENCE_LABEL = '（仅限 KP 参考，可见性未经确认，不得向玩家披露）'

/** Keep the scene narrative separate from the KP's conditional clues. */
export function scopedSceneDossier(dossier: StoryDossier, sceneId: string, authorization: SupplementAuthorization) {
  const withheldEvidence: string[] = []
  const auth = prepareAuthorization({ dossier, currentScene: sceneId, authorization })
  const allowed = (line: string) => {
    const norm = normalizedAuthorizationText(line)
    if (auth.known.includes(norm)) return true
    return !hasHiddenMarker(line) && ![...auth.secrets, ...auth.other, ...auth.local].some(t => norm.includes(t))
  }
  const label = (line: string) => {
    const norm = normalizedAuthorizationText(line)
    if (!norm || auth.known.includes(norm) || auth.publicFacts.includes(norm)) return line
    withheldEvidence.push(line)
    return UNREVIEWED_EVIDENCE_LABEL + line
  }
  const clean = (s: string) => s.split(/\r?\n/).filter(allowed).map(label).join('\n')
  const scenes = dossier.scenes.map(scene => scene.id !== sceneId ? scene : {
    ...scene, sceneText: clean(scene.sceneText ?? ''), description: scene.description && clean(scene.description),
    hooks: scene.hooks?.filter(allowed).map(label),
    clueIds: scene.clueIds?.filter(id => {
      const clue = dossier.clues?.find(c => c.id === id)
      const text = normalizedAuthorizationText(clue?.description)
      const keep = allowed(text) || (authorization.planning && auth.local.includes(text) && !hasHiddenMarker(text)
        && !auth.secrets.some(secret => text.includes(secret)))
      if (keep && clue?.description && !auth.known.includes(text) && (!auth.publicFacts.includes(text) || auth.local.includes(text))) {
        withheldEvidence.push(clue.description)
      }
      return keep
    }),
  })
  return { dossier: { ...dossier, scenes }, withheldEvidence }
}

const HIDDEN_VISIBILITY = new Set([
  'keeper_hidden',
  'keeper-hidden',
  'hidden',
  'secret',
  'spoiler',
  'kp_only',
  'kp-only',
  'gm_only',
  'gm-only',
  'restricted',
])

function hasHiddenMarker(content: string): boolean {
  const normalized = normalizeText(content).toLowerCase()
  return HIDDEN_MARKER.test(normalized)
}

const EXCLUDED_VISIBILITY = new Set(['future_truth', 'future-truth', 'future', 'wrong_scene', 'wrong-scene'])

function metadataVisibility(meta: Record<string, unknown>): 'visible' | 'restricted' | 'unreviewed' | 'excluded' {
  const labels = ['visibility', 'playerVisibility', 'player_visibility', 'disclosure', 'knowledgeVisibility']
    .filter(key => key in meta)
    .map(key => textValue(meta[key]).toLowerCase())
  if (labels.some(label => EXCLUDED_VISIBILITY.has(label))) return 'excluded'
  if (labels.some(label => HIDDEN_VISIBILITY.has(label))
      || meta.hidden === true
      || meta.playerDisclosable === false
      || meta.player_disclosable === false
      || meta.playerVisible === false
      || meta.disclosable === false
      || meta.obtainCondition != null
      || meta.revealCondition != null
      || (Array.isArray(meta.requiredClues) && meta.requiredClues.length > 0)) return 'restricted'
  return labels.length && labels.every(label => label === 'visible' || label === 'public') ? 'visible' : 'unreviewed'
}

function intersectsReveal(regions: RevealRegion[], start: number, length: number): boolean {
  if (!Number.isFinite(start) || start < 0 || length <= 0) return false
  const end = start + length
  return regions.some((region) => start < region.end && end > region.start)
}

const STORY_KEYS = ['storyId', 'story_id', 'scriptId', 'script_id']
const REVISION_KEYS = ['sourceRevision', 'source_revision', 'revision', 'storyRevision', 'story_revision']

function validateScopeMetadata(
  meta: Record<string, unknown>,
  expectedStory: string,
  expectedRevision: string,
): EvidenceRejectReason | null {
  for (const key of STORY_KEYS) {
    if (!(key in meta)) continue
    const value = textValue(meta[key])
    if (value && (!expectedStory || value !== expectedStory)) return 'wrong_story'
  }
  for (const key of REVISION_KEYS) {
    if (!(key in meta)) continue
    const value = textValue(meta[key])
    if (value && (!expectedRevision || value !== expectedRevision)) return 'stale'
  }
  return null
}

function validateCitations(
  meta: Record<string, unknown>, start: number, end: number, story: string, revision: string,
): EvidenceRejectReason | null {
  for (const key of ['citations', 'citation']) {
    if (!(key in meta)) continue
    const raw = meta[key]
    const refs = Array.isArray(raw) ? raw : [raw]
    if (!refs.length) return 'invalid_citation'
    for (const item of refs) {
      const ref = asRecord(item)
      if (ref.start !== start || ref.end !== end) return 'invalid_citation'
      const mismatch = validateScopeMetadata(ref, story, revision)
      if (mismatch) return mismatch
    }
  }
  return null
}

export function assessEvidenceCandidate(
  candidate: PolicyCandidate,
  ctx: EvidencePolicyContext,
  prepared?: PreparedAuthorization,
  knownAttribution?: Attribution,
): EvidenceAssessment {
  const content = textValue(candidate?.content)
  const meta = asRecord(candidate?.metadata)
  const gaps = ctx.gaps
  const dossier = ctx.dossier
  const storyChars = Number.isFinite(gaps?.storyChars) ? gaps.storyChars : 0
  const start = typeof candidate?.start === 'number' && Number.isFinite(candidate.start) ? candidate.start : Number.NaN

  if (!textValue(candidate.id)) return { accepted: false, reason: 'invalid_citation' }
  if (!content || !Number.isSafeInteger(start) || start < 0 || storyChars <= 0 || start >= storyChars || start + content.length > storyChars) {
    return { accepted: false, reason: 'invalid_offset', spoiler: ctx.revealRegions.length > 0 }
  }
  if ('end' in meta && meta.end !== undefined && meta.end !== null) {
    if (typeof meta.end !== 'number' || !Number.isFinite(meta.end) || meta.end < start || meta.end > storyChars || meta.end - start !== content.length) {
      return { accepted: false, reason: 'invalid_offset', spoiler: ctx.revealRegions.length > 0 }
    }
  }
  if (typeof ctx.sourceText === 'string') {
    if (start + content.length > ctx.sourceText.length || ctx.sourceText.slice(start, start + content.length) !== content) {
      return { accepted: false, reason: 'invalid_offset', spoiler: ctx.revealRegions.length > 0 }
    }
  }

  const expectedStory = textValue(ctx.scriptId ?? dossier?.scriptId)
  const expectedRevision = textValue(dossier?.sourceRevision ?? gaps?.sourceRevision)
  const scopeFailure = validateScopeMetadata(meta, expectedStory, expectedRevision)
  if (scopeFailure) return { accepted: false, reason: scopeFailure }
  const citationFailure = validateCitations(meta, start, start + content.length, expectedStory, expectedRevision)
  if (citationFailure) return { accepted: false, reason: citationFailure }

  const attribution = knownAttribution ?? attributeChunks(gaps, [{ start, content }])[0] ?? { index: 0, kind: 'none' as const, scenes: [] }
  const current = ctx.currentScene ? findScene(dossier, ctx.currentScene) : null
  const currentId = textValue(current?.id ?? ctx.currentScene).toLowerCase()
  const slot = slotOf(attribution, start, currentId, gaps)
  if (intersectsReveal(ctx.revealRegions, start, content.length)) {
    return { accepted: false, reason: 'reveal', spoiler: true }
  }

  const authorization = prepared ?? prepareAuthorization(ctx)
  const normalized = normalizeText(content).toLowerCase()
  const known = authorization.known.includes(normalized)
  const declaredScene = textValue(meta.sceneId ?? meta.scene_id)
  if (declaredScene && !attribution.scenes.some(s => s.id === declaredScene || s.name === declaredScene)) {
    return { accepted: false, reason: 'wrong_scene' }
  }
  const local = authorization.local.some(t => normalized.includes(t))
  const declaredVisibility = metadataVisibility(meta)
  const boundPublic = declaredVisibility === 'visible' && typeof ctx.sourceText === 'string'
    && !!expectedStory && STORY_KEYS.some(key => textValue(meta[key]) === expectedStory)
    && !!expectedRevision && REVISION_KEYS.some(key => textValue(meta[key]) === expectedRevision)
  if (!known) {
    if (declaredVisibility === 'excluded') return { accepted: false, reason: 'unauthorized' }
    if (hasHiddenMarker(content) || authorization.secrets.some(t => normalized.includes(t))) {
      return { accepted: false, reason: 'unauthorized' }
    }
    if (slot !== 'in' && (ctx.mode === 'plain' || ctx.scriptId)) return { accepted: false, reason: 'wrong_scene' }
    if (authorization.other.some(t => normalized.includes(t))) return { accepted: false, reason: 'wrong_scene' }
    if ((local && !ctx.authorization?.planning) ||
        (declaredVisibility === 'restricted' && !(ctx.authorization?.planning && authorization.local.includes(normalized)))) {
      return { accepted: false, reason: 'unauthorized' }
    }
  }
  const unreviewed = !known && !local && !boundPublic && !authorization.publicFacts.includes(normalized)
  return {
    accepted: true, attribution, slot, authorized: known,
    crossScene: slot === 'future' || (known && slot !== 'in'),
    kpOnly: !known && (slot !== 'in' || local || unreviewed),
    unreviewed,
  }
}

function findKnownSpan(content: string, target: string): { start: number; end: number } | null {
  if (!target) return null
  if (target.length < 4) {
    let offset = 0
    for (const rawLine of content.split(/\r?\n/)) {
      const lineEnd = offset + rawLine.length
      if (normalizedAuthorizationText(rawLine) === target) {
        const leading = rawLine.length - rawLine.trimStart().length
        const trailing = rawLine.length - rawLine.trimEnd().length
        return { start: offset + leading, end: lineEnd - trailing }
      }
      offset = lineEnd + (content.slice(lineEnd, lineEnd + 2) === '\r\n' ? 2 : 1)
    }
    return null
  }
  const chars: string[] = []
  const starts: number[] = []
  const ends: number[] = []
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!
    if (/\s/.test(ch)) continue
    const lower = ch.toLowerCase()
    for (let j = 0; j < lower.length; j++) {
      chars.push(lower[j]!)
      starts.push(i)
      ends.push(i + 1)
    }
  }
  const pos = chars.join('').indexOf(target)
  if (pos === -1) return null
  return { start: starts[pos]!, end: ends[pos + target.length - 1]! }
}

/** Extract only verbatim known-clue spans when a valid chunk would be rejected for surrounding text. */
export function projectKnownEvidence(
  candidate: PolicyCandidate,
  ctx: EvidencePolicyContext,
  prepared: PreparedAuthorization,
  initial: EvidenceAssessment,
  knownAttribution?: Attribution,
): PolicyCandidate[] {
  if (initial.accepted || (initial.reason !== 'wrong_scene' && initial.reason !== 'unauthorized')) return []
  const meta = asRecord(candidate.metadata)
  const declaredScene = textValue(meta.sceneId ?? meta.scene_id)
  if (declaredScene) {
    const attribution = knownAttribution ?? attributeChunks(ctx.gaps, [{ start: candidate.start, content: candidate.content }])[0]
    if (!attribution?.scenes.some(s => s.id === declaredScene || s.name === declaredScene)) return []
  }
  const spans: { start: number; end: number }[] = []
  for (const target of new Set(prepared.known)) {
    const span = findKnownSpan(candidate.content, target)
    if (span) spans.push(span)
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end)
  const out: PolicyCandidate[] = []
  let coveredEnd = -1
  for (const span of spans) {
    if (span.end <= coveredEnd) continue
    const excerpt = candidate.content.slice(span.start, span.end)
    const nextStart = candidate.start + span.start
    const nextMeta: Record<string, unknown> = { ...meta }
    delete nextMeta.citations
    delete nextMeta.citation
    if ('start' in nextMeta && nextMeta.start !== undefined && nextMeta.start !== null) {
      nextMeta.start = nextStart
    }
    if ('end' in nextMeta && nextMeta.end !== undefined && nextMeta.end !== null) {
      nextMeta.end = nextStart + excerpt.length
    }
    const projected: PolicyCandidate = {
      id: `${candidate.id}#known:${span.start}`,
      content: excerpt,
      start: nextStart,
      score: candidate.score,
      ...(candidate.metadata ? { metadata: nextMeta } : {}),
    }
    const check = assessEvidenceCandidate(projected, ctx, prepared)
    if (check.accepted && check.authorized) {
      out.push(projected)
      coveredEnd = span.end
    }
  }
  return out
}

/** Apply all pre-rerank admission rules, including content deduplication, in one pass. */
export function applyPreRankPolicy(
  candidates: PolicyCandidate[] | null | undefined,
  ctx: EvidencePolicyContext,
): PreRankPolicyResult {
  const stats = emptyEvidenceDropStats()
  const prepared = prepareAuthorization(ctx)
  const accepted: PolicyCandidate[] = []
  const seen = new Map<string, number>()
  const ids = new Set<string>()
  const admit = (candidate: PolicyCandidate) => {
    if (ids.has(candidate.id)) {
      stats.droppedDuplicate++
      return
    }
    ids.add(candidate.id)
    const key = normalizeText(candidate.content)
    const previous = seen.get(key)
    if (previous !== undefined) {
      stats.droppedDuplicate++
      const previousCandidate = accepted[previous]!
      if (candidate.score > previousCandidate.score) accepted[previous] = candidate
      return
    }
    seen.set(key, accepted.length)
    accepted.push(candidate)
  }
  for (const raw of Array.isArray(candidates) ? candidates : []) {
    const content = textValue(raw?.content)
    if (!content) continue
    const candidate: PolicyCandidate = {
      id: String(raw?.id ?? ''),
      content,
      start: typeof raw?.start === 'number' && Number.isFinite(raw.start) ? raw.start : Number.NaN,
      score: Number.isFinite(Number(raw?.score)) ? Number(raw.score) : 0,
      ...(raw?.metadata && typeof raw.metadata === 'object' && !Array.isArray(raw.metadata) ? { metadata: raw.metadata } : {}),
    }
    const assessment = assessEvidenceCandidate(candidate, ctx, prepared)
    if (assessment.accepted) {
      admit(candidate)
      continue
    }
    const projected = projectKnownEvidence(candidate, ctx, prepared, assessment)
    if (projected.length) {
      for (const item of projected) admit(item)
      continue
    }
    recordEvidenceRejection(stats, assessment)
  }
  return { accepted, stats }
}
