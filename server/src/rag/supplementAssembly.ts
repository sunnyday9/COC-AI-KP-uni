/**
 * 检索补充层：检索编排 + 注入装配（M1-T5 / issue #49，spec #44 / ADR-0007 决策 2/5/8）。
 *
 * 两半分工明确：
 *  - `retrieveSupplement`（有 IO，注入缝）= query → 向量 top10 → 本地 cross-encoder
 *    重排 top3；重排器不可用 → 余弦 top3 + `degraded=true`（绝不阻断回合）；
 *  - `assembleSupplement`（**纯函数**）= 候选块 + 场景归属 + 档案 → 注入小节，
 *    含**剧透硬闸**、档案重叠剔除、场景内优先排序、跨场景 ≤1 条加前缀、1.6k 预算截断。
 *
 * 三道闸门的顺序（不能换）：先丢剧透块（安全优先，绝不因预算/排序把它带回来），
 * 再剔档案重复，最后排序 + 截断。预算截断在装配层一次完成——P25 教训：注入膨胀会
 * 吃掉档案房的 TTFT 优势，靠渲染层事后裁剪会留下"以为注入了其实没注入"的账。
 *
 * 分值是**相关性**（越大越相关）；`vectorStore.queryChunks` 返回的是 `distance = 1 - score`，
 * 接缝处已取反（见 `defaultRetrieve`）。
 */
import {
  attributeChunks,
  type Attribution,
} from './sceneAttribution.js'
import { SCENE_REGION_LEAD, SCENE_REGION_SPAN, normalizeText } from './dossier/regions.js'
import type { CoverageGaps } from './dossier/coverageGaps.js'
import { findScene } from './dossier/sceneLookup.js'
import type { StoryDossier } from './dossier/schema.js'
import { SUPPLEMENT_HEADING } from './promptMarkers.js'
import {
  assessEvidenceCandidate,
  UNREVIEWED_EVIDENCE_LABEL,
  emptyEvidenceDropStats,
  prepareAuthorization,
  projectKnownEvidence,
  recordEvidenceRejection,
  type EvidenceMode,
  type EvidencePolicyContext,
  type EvidenceSlot,
  type PolicyCandidate,
  type SupplementAuthorization,
} from './evidencePolicy.js'

/** 补充小节标题（spec 固定文案，客户端/测试按字面断言）——值单源在 promptMarkers.ts
 *  （#63 注入小节标记显式接口），此处转出保持既有 import 面不变。 */
export { SUPPLEMENT_HEADING }
/** 注入字符预算（硬约束：≤1.6k 字符，含标题与全部修饰）。 */
export const SUPPLEMENT_BUDGET_CHARS = 1_600
/** 至多注入条数。 */
export const MAX_SUPPLEMENT_CHUNKS = 3
/** 跨场景块至多注入条数（ADR-0007 决策 5）。 */
export const MAX_CROSS_SCENE_CHUNKS = 1
/** 跨场景块前缀（不得向玩家揭示未来场景）。 */
export const CROSS_SCENE_PREFIX = '（未来场景片段·仅作描写素材，不得向玩家揭示）'
/** 与档案场景文本的重叠比例达到该值即剔除（档案已有，不必重复喂）。 */
export const OVERLAP_DROP_RATIO = 0.6
/** 重叠判定窗口长度（字符）——短块整体比对，长块抽样比对。 */
export const OVERLAP_WINDOW = 40
/** 向量检索候选数（重排前的召回量）。 */
export const DEFAULT_RECALL_TOP_K = 10
/** 重排后注入条数。 */
export const DEFAULT_RERANK_TOP_N = MAX_SUPPLEMENT_CHUNKS

/** 候选块（检索产物）。`score` = 相关性，越大越相关。 */
export interface SupplementCandidate {
  id: string
  content: string
  /** 原文起始偏移（场景归属与剧透闸的判据）。 */
  start: number
  score: number
  /** Optional source metadata used for story/revision/citation/visibility validation. */
  metadata?: Record<string, unknown>
}

export type AttributionKind = 'single' | 'cross' | 'none'

/**
 * 装配模式（两个消费方语义不同，共用检索但闸门不同）：
 *  - `supplement`（缺省）= **档案房的纹理补充**：档案块已在上下文里，所以要走
 *    "与档案重叠剔除""场景内优先""跨场景 ≤1 条 + 前缀"这套档案感知的闸门；
 *  - plain 为普通 RAG，保留与档案重叠的原文。回合检索只收当前场景或房间已知证据。
 */
export type AssembleMode = EvidenceMode

export interface SupplementBlock {
  id: string
  text: string
  score: number
  /** 场景归属原始判定（T4 口径：single/cross/none）。 */
  attribution: AttributionKind
  /** 归属场景（single 时 1 个；cross 时 ≥2 个；none 为空）。 */
  scenes: { id: string; name: string }[]
  /** 是否"当前场景之外"的块（跨区域，或归属别的场景）——受跨场景限额与前缀约束。
   *  `plain` 模式仅对显式授权的跨场景已知线索为 true（仍带 KP-only 前缀）。 */
  crossScene: boolean
  /** 该块是否仅可作为 KP 规划材料，不能直接作为玩家可披露事实。 */
  kpOnly?: boolean
  unreviewed?: boolean
  source?: { scriptId: string; revision?: string; start: number; end: number; visibility: 'known' | 'kp_only' | 'visible' }
}

export interface AssembleInput {
  candidates: SupplementCandidate[] | null
  gaps: CoverageGaps | null
  dossier: StoryDossier | null
  /** 当前场景（id 或名字；空 = 无当前场景，不做"场景内优先"）。 */
  currentScene?: string
  /** 总开关（缺省开）。关闭 → 空小节。 */
  enabled?: boolean
  /** 装配模式（缺省 supplement = 档案房纹理补充；plain = rag 房标准情报块）。 */
  mode?: AssembleMode
  budgetChars?: number
  maxChunks?: number
  maxCross?: number
  /** Story id for optional candidate metadata validation (fallback: dossier.scriptId). */
  scriptId?: string
  /** Optional known-clue/world/action authorization supplied by the caller. */
  authorization?: SupplementAuthorization
  /** Optional original source used to verify candidate offsets when available. */
  sourceText?: string
}

export interface AssembleResult {
  /** 渲染好的小节（空串 = 不注入，调用方据此不追加任何内容）。 */
  section: string
  blocks: SupplementBlock[]
  chars: number
  /** 被剧透硬闸丢弃的条数（报告/诊断）。 */
  droppedSpoiler: number
  /** 被档案重叠剔除的条数。 */
  droppedOverlap: number
  /** 无有效源偏移（缺失、非法、越界或与原文不匹配）的条数。 */
  droppedInvalidOffset: number
  /** 引用区间/引用 story/revision 非法的条数。 */
  droppedInvalidCitation: number
  /** 元数据指向其他 story 的条数。 */
  droppedWrongStory: number
  /** 元数据 revision 过期/不可核验的条数。 */
  droppedStale: number
  /** 重复内容的条数（仅保留最高分一条）。 */
  droppedDuplicate: number
  /** 未获授权/带隐藏泄漏标记/不可披露的条数。 */
  droppedUnauthorized: number
  /** plain 模式下当前场景之外且未获授权的条数。 */
  droppedWrongScene: number
}

/* ═══════════════════ 纯函数：重叠判定 ═══════════════════ */

/**
 * 块与档案场景文本的逐字重叠比例（0–1）。
 * 用"块中出现在档案文本里的窗口占比"衡量——sceneText 是 LLM 从原文誊抄的，
 * 逐字窗口命中即代表该段档案已有。归一化去空白后比对（排版不敏感）。
 */
export function archiveOverlapRatio(chunkText: string, sceneText: string): number {
  const chunk = normalizeText(chunkText)
  const scene = normalizeText(sceneText)
  if (!chunk || !scene) return 0
  if (chunk.length <= OVERLAP_WINDOW) return scene.includes(chunk) ? 1 : 0
  const offsets: number[] = []
  for (let o = 0; o + OVERLAP_WINDOW <= chunk.length; o += OVERLAP_WINDOW) offsets.push(o)
  // 末尾不足一窗也要取样（否则长块尾部重复检测不到）
  const tail = chunk.length - OVERLAP_WINDOW
  if (offsets[offsets.length - 1] !== tail) offsets.push(tail)
  let hit = 0
  for (const o of offsets) if (scene.includes(chunk.slice(o, o + OVERLAP_WINDOW))) hit++
  return hit / offsets.length
}

/* ═══════════════════ 纯函数：剧透硬闸 ═══════════════════ */

/**
 * 收集"真相揭晓场景"的原文区域（[首锚点-LEAD, 末锚点+SPAN)）。
 * 与场景归属共用同一对常量（coverageGaps 的 SCENE_REGION_*）。
 */
export function revealRegions(
  gaps: CoverageGaps | null,
  dossier: StoryDossier | null,
): { start: number; end: number; sceneId: string; sceneName: string }[] {
  const out: { start: number; end: number; sceneId: string; sceneName: string }[] = []
  for (const truth of dossier?.truths ?? []) {
    const result = revealRegionForTruth(gaps, dossier, truth)
    if (result.ok) out.push(result.region)
  }
  return out
}

export type SpoilerMetadataFailureReason =
  | 'missing_dossier'
  | 'missing_gaps'
  | 'mismatched_source_revision'
  | 'invalid_gaps'
  | 'missing_scene_anchors'
  | 'missing_scenes'
  | 'missing_truth_metadata'
  | 'unresolved_truth_scene'
  | 'no_exact_source_match'
  | 'ambiguous_short_match'
  | 'invalid_source_offset'

type RevealRegion = { start: number; end: number; sceneId: string; sceneName: string }
type RevealRegionResult = { ok: true; region: RevealRegion } | { ok: false; reason: SpoilerMetadataFailureReason }

/** Resolve one truth's declared reveal scene to a usable original-text region. */
function revealRegionForTruth(
  gaps: CoverageGaps | null,
  dossier: StoryDossier | null,
  truth: unknown,
): RevealRegionResult {
  if (!gaps) return { ok: false, reason: 'missing_gaps' }
  if (!dossier) return { ok: false, reason: 'missing_dossier' }
  if (!truth || typeof truth !== 'object') return { ok: false, reason: 'unresolved_truth_scene' }
  const target = String((truth as { revealScene?: unknown }).revealScene ?? '').trim()
  if (!target || !Array.isArray(gaps.sceneAnchors) || !Array.isArray(dossier.scenes)) {
    return { ok: false, reason: 'unresolved_truth_scene' }
  }

  const scenesAreUsable = dossier.scenes.every((scene) =>
    !!scene && typeof scene.id === 'string' && !!scene.id && typeof scene.name === 'string' && !!scene.name,
  )
  if (!scenesAreUsable) return { ok: false, reason: 'unresolved_truth_scene' }

  const scene = findScene(dossier, target)
  const names = new Set([
    target.toLowerCase(),
    String(scene?.name ?? '').toLowerCase(),
    String(scene?.id ?? '').toLowerCase(),
  ].filter(Boolean))
  const anchor = gaps.sceneAnchors.find(
    (item) => names.has(String(item?.id ?? '').toLowerCase()) || names.has(String(item?.name ?? '').toLowerCase()),
  )
  if (!anchor) {
    return { ok: false, reason: scene ? 'no_exact_source_match' : 'unresolved_truth_scene' }
  }
  if (!anchor.matched) {
    return {
      ok: false,
      reason: anchor.matchFailure === 'ambiguous-short-match' ? 'ambiguous_short_match' : 'no_exact_source_match',
    }
  }
  if (typeof anchor.id !== 'string' || !anchor.id || typeof anchor.name !== 'string' || !anchor.name) {
    return { ok: false, reason: 'invalid_source_offset' }
  }

  const starts = (Array.isArray(anchor.starts) ? anchor.starts : [])
    .filter((start) => typeof start === 'number' && Number.isFinite(start) && start >= 0 && start < gaps.storyChars)
    .sort((left, right) => left - right)
  if (!starts.length) return { ok: false, reason: 'invalid_source_offset' }
  return {
    ok: true,
    region: {
      start: Math.max(0, starts[0]! - SCENE_REGION_LEAD),
      end: starts[starts.length - 1]! + SCENE_REGION_SPAN,
      sceneId: anchor.id,
      sceneName: anchor.name,
    },
  }
}

/**
 * Whether the generated artifacts can actually evaluate the declared reveal-scene gate.
 * A dossier truth without a matched, in-range source anchor is not safe to treat as having
 * no reveal region: doing so would silently allow every retrieved chunk through.
 */
export function getSpoilerMetadataFailureReason(
  gaps: CoverageGaps | null,
  dossier: StoryDossier | null,
): SpoilerMetadataFailureReason | null {
  if (!dossier) return 'missing_dossier'
  if (!gaps) return 'missing_gaps'
  if (dossier.sourceRevision !== gaps.sourceRevision) return 'mismatched_source_revision'
  if (!Number.isFinite(gaps.storyChars) || gaps.storyChars <= 0) return 'invalid_gaps'
  if (!Array.isArray(gaps.sceneAnchors) || !gaps.sceneAnchors.length) return 'missing_scene_anchors'
  if (!Array.isArray(dossier.scenes) || !dossier.scenes.length) return 'missing_scenes'
  // An absent/empty truth layer is not an explicit statement that the story has no spoilers.
  // There is no no-spoiler marker in the current dossier schema, so require at least one
  // evaluable reveal region instead of treating a vacuous `.every()` as protected metadata.
  if (!Array.isArray(dossier.truths) || !dossier.truths.length) return 'missing_truth_metadata'
  for (const truth of dossier.truths) {
    const result = revealRegionForTruth(gaps, dossier, truth)
    if (!result.ok) return result.reason
  }
  return null
}

/**
 * Whether generated artifacts can evaluate every declared reveal-scene gate.
 * Keep this boolean wrapper for the runtime assembly API; startGate uses the
 * reason helper to log a useful internal diagnosis while returning a safe notice.
 */
export function hasUsableSpoilerMetadata(
  gaps: CoverageGaps | null,
  dossier: StoryDossier | null,
): boolean {
  return getSpoilerMetadataFailureReason(gaps, dossier) === null
}

/* ═══════════════════ 纯函数：装配 ═══════════════════ */

/**
 * 装配级分类：`in` = 当前场景内 → 优先；`none` = 无归属；`future` = 当前场景之外
 * （跨区域，或归属别的场景）。`future` 既受"至多 1 条"限额，也带未来场景前缀。
 *
 * 为什么把"归属别的场景"也算 future（而非只算 T4 的 cross）：M1 没有"已访问场景"
 * 台账，无法区分"后面才会到的场景"与"已经离开的场景"；对玩家而言两者都是"不在眼前
 * 的场景"，按 spec 的安全侧统一处理（限额 + 标注），代价只是少注入几条跨场景纹理。
 *
 * ⚠️ 为什么还要 `inSceneZone` 二次收窄（审查发现）：T4 的场景区域是
 * `[首锚点-LEAD, 末锚点+SPAN)`，SPAN=2500 有 2.5–8 个块宽——**属于下一场景的正文**
 * 常落在这个尾巴里，只按"区域交叠"判就会当成场景内块：不带前缀、不占跨场景名额。
 * 故装配只把"当前场景**末锚点**附近"算场景内（`inSceneZone`），其余一律按 future
 * 处理（限额 + 标注）。这是安全侧收窄：纹理少注入一点，好过把未来场景的描写
 * 当眼前景象喂给 KP。
 */
/** 排序权重：场景内 0 < 无归属 1 < 场景外 2（分数只在同权重内比较）。 */
function rankOf(slot: EvidenceSlot): number {
  if (slot === 'in') return 0
  if (slot === 'none') return 1
  return 2
}

/**
 * 装配注入小节（纯函数，无 IO）。
 *
 * 流程：开关 → 丢空块 → **剧透硬闸** → 档案重叠剔除 → 内容去重 → 排序
 * （场景内 → 无归属 → 跨场景，同级按分数降序）→ 跨场景限额 → 逐条试放（整条放不下
 * 就跳过，不截断半句）→ 预算硬截断 → 渲染。
 */
export function assembleSupplement(input: AssembleInput): AssembleResult {
  const empty: AssembleResult = {
    section: '',
    blocks: [],
    chars: 0,
    ...emptyEvidenceDropStats(),
  }
  if (input?.enabled === false) return empty
  const candidates = Array.isArray(input?.candidates) ? (input.candidates as SupplementCandidate[]) : []
  if (!candidates.length) return empty

  const gaps = input?.gaps ?? null
  const dossier = input?.dossier ?? null
  if (!hasUsableSpoilerMetadata(gaps, dossier)) {
    return { ...empty, droppedSpoiler: candidates.filter((candidate) => !!String(candidate?.content ?? '').trim()).length }
  }
  const current = String(input?.currentScene ?? '').trim()
  const plain = input?.mode === 'plain'
  const budget = Number.isFinite(input?.budgetChars) && (input?.budgetChars as number) > 0
    ? (input?.budgetChars as number)
    : SUPPLEMENT_BUDGET_CHARS
  const maxChunks = Number.isFinite(input?.maxChunks) && (input?.maxChunks as number) >= 0
    ? (input?.maxChunks as number)
    : MAX_SUPPLEMENT_CHUNKS
  const maxCross = Number.isFinite(input?.maxCross) && (input?.maxCross as number) >= 0
    ? (input?.maxCross as number)
    : MAX_CROSS_SCENE_CHUNKS

  // 归一化候选：丢空文本、保留源元数据（偏移/引用/版本/可见性验证需要）
  const normalized: PolicyCandidate[] = candidates
    .map((c) => ({
      id: String(c?.id ?? ''),
      content: String(c?.content ?? '').trim(),
      start: typeof c?.start === 'number' && Number.isFinite(c.start) ? c.start : Number.NaN,
      score: Number.isFinite(Number(c?.score)) ? Number(c.score) : 0,
      ...(c?.metadata && typeof c.metadata === 'object' && !Array.isArray(c.metadata) ? { metadata: c.metadata } : {}),
    }))
    .filter((c) => c.content.length > 0)
  if (!normalized.length) return empty

  // 场景归属（查询期现算；用索引对齐原候选，过滤后仍一一对应）
  const attributions: Attribution[] = attributeChunks(gaps as CoverageGaps | null, normalized)
  const regions = revealRegions(gaps, dossier)
  const scenes = Array.isArray(dossier?.scenes) ? (dossier as StoryDossier).scenes : []
  const policyContext: EvidencePolicyContext = {
    gaps: gaps as CoverageGaps,
    dossier: dossier as StoryDossier,
    mode: plain ? 'plain' : 'supplement',
    scriptId: input?.scriptId,
    currentScene: current,
    authorization: input?.authorization,
    revealRegions: regions,
    sourceText: input?.sourceText,
  }
  const preparedAuthorization = prepareAuthorization(policyContext)
  const stats = emptyEvidenceDropStats()
  /** 内容 → 已收下标的（重复内容只留分最高的一条）。 */
  const seen = new Map<string, number>()
  const kept: { block: SupplementBlock; slot: EvidenceSlot; rank: number; order: number; key: string; authorized: boolean }[] = []

  const admitCandidate = (c: PolicyCandidate, assessment: ReturnType<typeof assessEvidenceCandidate>, order: number) => {
    if (!assessment.accepted) return
    const att = assessment.attribution
    // ② 档案重叠：与该块所属场景的 sceneText 高度重合 → 档案已有，剔除。
    //    **仅 supplement 模式**：plain 模式（rag 房）没有档案块，这些块就是它全部的
    //    知识来源，按"档案已有"剔除会把 rag 房的内容清空（审查发现）。
    const publicInDossier = preparedAuthorization.publicFacts.includes(normalizeText(c.content).toLowerCase())
    if (!plain && (assessment.unreviewed || (!assessment.kpOnly && !assessment.authorized && publicInDossier))) {
      const dup = att.scenes.some((s) => {
        const scene = scenes.find((x) => x.id === s.id)
        return scene ? archiveOverlapRatio(c.content, scene.sceneText ?? '') >= OVERLAP_DROP_RATIO : false
      })
      if (dup) {
        stats.droppedOverlap++
        return
      }
    }

    const slot: EvidenceSlot = assessment.slot
    const block: SupplementBlock = {
      id: c.id,
      text: c.content,
      score: c.score,
      attribution: att.kind,
      scenes: att.scenes.map((s) => ({ id: s.id, name: s.name })),
      crossScene: assessment.crossScene,
      kpOnly: assessment.kpOnly,
      ...(assessment.unreviewed ? { unreviewed: true } : {}),
      source: {
        scriptId: policyContext.scriptId ?? policyContext.dossier.scriptId,
        revision: policyContext.dossier.sourceRevision,
        start: c.start, end: c.start + c.content.length,
        visibility: assessment.authorized ? 'known' : assessment.kpOnly ? 'kp_only' : 'visible',
      },
    }
    // ③ 内容去重：同段原文只留分最高的一条（索引重叠会让相邻块内容重复），
    //    同分保留先到者（稳定）
    const key = normalizeText(c.content)
    const prev = seen.get(key)
    if (prev !== undefined) {
      const holder = kept[prev]
      if (holder && c.score > holder.block.score) {
        holder.block = block
        holder.slot = slot
        holder.rank = rankOf(slot)
        holder.order = order
        holder.authorized = assessment.authorized
      }
      stats.droppedDuplicate++
      return
    }
    seen.set(key, kept.length)
    kept.push({ block, slot, rank: rankOf(slot), order, key, authorized: assessment.authorized })
  }

  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i] as (typeof normalized)[number]
    const assessment = assessEvidenceCandidate(c, policyContext, preparedAuthorization, attributions[i])
    if (assessment.accepted) {
      admitCandidate(c, assessment, i)
      continue
    }
    const projected = projectKnownEvidence(c, policyContext, preparedAuthorization, assessment, attributions[i])
    if (!projected.length) {
      recordEvidenceRejection(stats, assessment)
      continue
    }
    const projectedAttributions = attributeChunks(gaps as CoverageGaps | null, projected)
    for (let j = 0; j < projected.length; j++) {
      const item = projected[j]!
      admitCandidate(item, assessEvidenceCandidate(item, policyContext, preparedAuthorization, projectedAttributions[j]), i)
    }
  }

  // 排序：场景内 → 无归属 → 场景外；同级按分数降序（稳定：同分保持原序）
  kept.sort((a, b) => a.rank - b.rank || b.block.score - a.block.score || a.order - b.order)

  // 跨场景限额 + 条数限额 + 预算硬截断（整条试放，放不下就跳过）。
  // 限额在**预算判定之后**才计（审查）：被预算挡下的场景外块不该白烧掉那唯一名额。
  const picked: SupplementBlock[] = []
  let crossUsed = 0
  for (const k of kept) {
    if (picked.length >= maxChunks) break
    if (k.slot === 'future' && !k.authorized && crossUsed >= maxCross) continue
    const trial = [...picked, k.block]
    if (renderSupplement(trial).length > budget) continue
    if (k.slot === 'future' && !k.authorized) crossUsed++
    picked.push(k.block)
  }

  const section = renderSupplement(picked)
  return {
    section,
    blocks: picked,
    chars: section.length,
    ...stats,
  }
}

/**
 * 渲染单块（纯函数）：跨场景块前置「未来场景片段」前缀，其余原样。
 * **消费方一律用这个**而不是裸取 `block.text`——前缀只在这里加，绕过它就等于
 * 把未来场景原文不带标注地喂给 KP（审查发现：rag 房曾直接 map(b => b.text)）。
 */
export function renderBlock(block: SupplementBlock): string {
  const text = String(block?.text ?? '').trim()
  if (!text) return ''
  if (block.crossScene && block.source?.visibility === 'known') return '（已知的跨场景事实，不代表眼前景象）\n' + text
  if (block.unreviewed && !block.crossScene) return UNREVIEWED_EVIDENCE_LABEL + '\n' + text
  if (block.kpOnly && !block.crossScene) return '（仅限 KP 裁定，达成条件并授予后才可披露）\n' + text
  return block.crossScene ? `${CROSS_SCENE_PREFIX}\n${text}` : text
}

/**
 * 渲染注入小节（纯函数）：标题 + 每条一段；跨场景条目前置前缀。
 * 无块 → 空串（调用方据此完全不注入）。
 */
export function renderSupplement(blocks: SupplementBlock[]): string {
  const list = Array.isArray(blocks) ? blocks.filter((b) => String(b?.text ?? '').trim().length > 0) : []
  if (!list.length) return ''
  return [SUPPLEMENT_HEADING, ...list.map(renderBlock)].join('\n')
}

/* ═══════════════════ 带 IO：检索编排（注入缝，可测） ═══════════════════ */

/** 向量检索（注入缝）：query → 候选（score = 相关性，越大越相关）。 */
export type RetrieveFn = (query: string) => Promise<SupplementCandidate[]>
/** 重排（注入缝）：返回候选下标与相关性分（顺序不限，本函数自行按分降序截断）；
 *  失败返回 null / 空数组 → 降级纯余弦（不阻断回合）。 */
export type RerankFn = (query: string, passages: string[]) => Promise<{ index: number; score: number }[] | null>

export interface RetrieveSupplementInput {
  query: string
  /** 向量召回（已绑定 scriptId 与召回条数；本函数不再二次截断召回集）。 */
  retrieve: RetrieveFn
  rerank?: RerankFn
  /** 重排后保留条数，缺省 DEFAULT_RERANK_TOP_N。 */
  topN?: number
}

export interface RetrieveSupplementResult {
  candidates: SupplementCandidate[]
  /** 是否走了降级路径（重排不可用 → 纯余弦）。 */
  degraded: boolean
  error?: string
}

/**
 * 检索编排：query → 向量候选（topK）→ 重排 topN。永不抛出。
 * 重排失败/未注入 → 余弦顺序截断 topN + `degraded=true`（error 带失败原因供排障）。
 */
export async function retrieveSupplement(input: RetrieveSupplementInput): Promise<RetrieveSupplementResult> {
  const query = String(input?.query ?? '').trim()
  const topN = Number.isFinite(input?.topN) && (input?.topN as number) > 0 ? (input?.topN as number) : DEFAULT_RERANK_TOP_N
  if (!query) return { candidates: [], degraded: false }
  if (typeof input?.retrieve !== 'function') return { candidates: [], degraded: false }

  let recalled: SupplementCandidate[]
  try {
    const raw = await input.retrieve(query)
    recalled = Array.isArray(raw) ? raw : []
  } catch (e) {
    return { candidates: [], degraded: false, error: e instanceof Error ? e.message : String(e) }
  }
  if (!recalled.length) return { candidates: [], degraded: false }

  // 重排：同步抛错也要接住（`Promise.resolve().then(...)` 把同步异常变成 rejection，
  // 否则注入方一个同步 throw 会穿透"永不抛出"的约定——审查发现）
  let rerankError = ''
  const ordered = typeof input.rerank === 'function'
    ? await Promise.resolve()
        .then(() => (input.rerank as RerankFn)(query, recalled.map((c) => String(c?.content ?? ''))))
        .catch((e) => {
          rerankError = e instanceof Error ? e.message : String(e)
          return null
        })
    : null
  if (!ordered || !ordered.length) {
    return { candidates: recalled.slice(0, topN), degraded: true, error: rerankError || undefined }
  }
  // 重排只做"打分"，排序/截断在这里做：不依赖注入方返回有序数组，也不信任其分数越界
  const ranked = ordered
    .filter((r) => Number.isFinite(Number(r?.index)))
    .map((r, i) => ({ index: Number(r.index), score: Number(r.score) || 0, i }))
    .sort((a, b) => b.score - a.score || a.i - b.i)
  const picked: SupplementCandidate[] = []
  for (const r of ranked) {
    const c = recalled[r.index]
    if (c) picked.push({ ...c, score: r.score })
    if (picked.length >= topN) break
  }
  // 重排一条都没命中（下标全越界）→ 视同降级
  if (!picked.length) return { candidates: recalled.slice(0, topN), degraded: true }
  return { candidates: picked, degraded: false }
}
