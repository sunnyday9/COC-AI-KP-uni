/**
 * 检索补充层的服务端编排（M1-T5 / issue #49，spec #44 / ADR-0007）。
 *
 * 把零件串成"每回合一次标准检索 → 注入小节"：
 *   query 构造（T4）→ 嵌入 → 向量 top10 → 本地 cross-encoder 重排 top3（T2）
 *   → 注入装配（剧透硬闸 / 重叠剔除 / 场景内优先 / 跨场景 ≤1 / 1.6k 预算）
 *
 * 全部 IO 走注入缝（embeddings / 检索 / 重排 / gaps / 档案 / 改写），单测不触网、
 * 不加载模型、不落盘。**永不抛出**：任何一步失败都降级（空 candidates → 空小节），
 * 回合不因检索中断——与 `originalLookup`/`reranker` 的降级约定一致。
 *
 * 去重与排序都在装配层（纯函数）完成；本模块只负责"取到什么"。
 */
import { buildSceneQuery, retrieveWithRewrite, rewriteQuery, type RewriteFn } from './queryBuild.js'
import {
  assembleSupplement,
  retrieveSupplement,
  revealRegions,
  hasUsableSpoilerMetadata,
  renderBlock,
  DEFAULT_RECALL_TOP_K,
  DEFAULT_RERANK_TOP_N,
  MAX_SUPPLEMENT_CHUNKS,
  type AssembleMode,
  type AssembleResult,
  type RerankFn,
  type RetrieveFn,
  type SupplementCandidate,
} from './supplementAssembly.js'
import {
  applyPreRankPolicy,
  emptyEvidenceDropStats,
  type EvidenceDropStats,
  type EvidencePolicyContext,
  type PolicyCandidate,
  type SupplementAuthorization,
} from './evidencePolicy.js'
import { loadGaps, type CoverageGaps } from './dossier/coverageGaps.js'
import { findScene } from './dossier/sceneLookup.js'
import { selectTop } from './reranker.js'
import type { StoryDossier } from './dossier/schema.js'
import type { PreparedStoryArtifacts } from '../services/preparedStoryStorage.js'
import type { Embedder } from './embedding.js'

export type { SupplementAuthorization } from './evidencePolicy.js'

export type SupplementStatus = 'success' | 'empty' | 'degraded' | 'error'
export type SupplementFailureStage = 'metadata' | 'embedding' | 'retrieval' | 'rerank' | 'rewrite' | 'validation' | null

/** 向量检索落地口（缺省 = vectorStore.queryChunks，distance → score 取反）。 */
export type VectorQuery = (params: {
  userId: number
  scriptId: string
  query: string
  topK: number
  getEmbedding?: Embedder
}) => Promise<{ chunks: { id: string; content: string; metadata: Record<string, unknown>; distance: number }[] }>

export interface SupplementDeps {
  preparedStory?: PreparedStoryArtifacts
  /** 嵌入函数（缺省由调用方从 settings 构建；不传则检索无向量 → 空结果）。 */
  getEmbedding?: Embedder
  /** 向量检索（缺省 vectorStore.queryChunks）。 */
  queryVectors?: VectorQuery
  /** 重排（缺省 reranker.selectTop）。 */
  rerank?: RerankFn
  /** 档案 gaps（缺省 loadGaps；返回 null = 无档案锚点，归属全 none）。 */
  loadGaps?: () => Promise<CoverageGaps | null>
  /** 档案（缺省 loadDossier；用于真相锚点闸门与场景归一）。 */
  loadDossier?: () => Promise<StoryDossier | null>
  /** query 改写（缺省 = 不改写——仅当调用方显式提供时才走低分改写）。 */
  rewrite?: RewriteFn
  /** 低分改写阈值覆盖。 */
  rewriteThreshold?: number
  /** 诊断回调（KP_LLM_DEBUG 用）。 */
  onEvent?: (e: Record<string, unknown>) => void
}

export interface BuildSupplementInput {
  userId: number
  scriptId: string
  /** 本回合玩家合并发言原文（含 `【玩家名】` 前缀）。 */
  playerText?: string
  /** 当前场景名（房间 scene 字段或档案归一后的名字）。 */
  sceneName?: string
  /** Rooms begin in the first scene before the first transition. */
  useOpeningScene?: boolean
  /** 总开关（缺省开）。关闭 → 不检索、返回空。 */
  enabled?: boolean
  /** 装配模式（缺省 supplement = 档案房纹理补充；plain = rag 房标准情报块）。 */
  mode?: AssembleMode
  recallTopK?: number
  rerankTopN?: number
  /**
   * 直接指定检索 query（**跳过**场景名拼接与规则清洗）。
   * rag 房的 query 本就是"玩家发言/开场词"这类完整检索意图，套 cleanPlayerText
   * 会剥掉行动壳并截到 180 字（审查发现），故该房用这条直通口。
   */
  rawQuery?: string
  /** Optional known-clue/world/action authorization used by the shared evidence policy. */
  authorization?: SupplementAuthorization
}

export interface SupplementResult extends AssembleResult {
  /** 实际使用的检索 query（诊断/报告用；**不得渲染进提示词**）。 */
  query: string
  /** 重排不可用 → 走了纯余弦降级。 */
  degraded: boolean
  /** Explicit terminal outcome for callers/traces. */
  status: SupplementStatus
  /** Which pipeline stage caused degradation/error, when applicable. */
  failureStage: SupplementFailureStage
  /** 取消档 / 检索失败等降级原因。 */
  error?: string
  /** 命中的真相锚点区域数（剧透闸门的诊断值）。 */
  revealRegions: number
  durationMs: number
}

const EMPTY = (
  query = '',
  regionCount = 0,
  status: SupplementStatus = 'empty',
  failureStage: SupplementFailureStage = null,
  error?: string,
  degraded = false,
): SupplementResult => ({
  section: '',
  blocks: [],
  chars: 0,
  ...emptyEvidenceDropStats(),
  query,
  degraded,
  status,
  failureStage,
  ...(error ? { error } : {}),
  revealRegions: regionCount,
  durationMs: 0,
})

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function addStats(left: EvidenceDropStats, right: EvidenceDropStats): EvidenceDropStats {
  return {
    droppedSpoiler: left.droppedSpoiler + right.droppedSpoiler,
    droppedOverlap: left.droppedOverlap + right.droppedOverlap,
    droppedInvalidOffset: left.droppedInvalidOffset + right.droppedInvalidOffset,
    droppedInvalidCitation: left.droppedInvalidCitation + right.droppedInvalidCitation,
    droppedWrongStory: left.droppedWrongStory + right.droppedWrongStory,
    droppedStale: left.droppedStale + right.droppedStale,
    droppedDuplicate: left.droppedDuplicate + right.droppedDuplicate,
    droppedUnauthorized: left.droppedUnauthorized + right.droppedUnauthorized,
    droppedWrongScene: left.droppedWrongScene + right.droppedWrongScene,
  }
}

/** 默认向量检索：vectorStore.queryChunks + distance→score 取反。 */
async function defaultVectorQuery(params: {
  userId: number
  scriptId: string
  query: string
  topK: number
  getEmbedding?: Embedder
}, preparedStory?: PreparedStoryArtifacts): Promise<{ chunks: { id: string; content: string; metadata: Record<string, unknown>; distance: number }[] }> {
  const vectorStore = await import('./vectorStore.js')
  return vectorStore.queryChunks({
    userId: params.userId,
    query: params.query,
    scriptId: params.scriptId,
    topK: params.topK,
    getEmbedding: params.getEmbedding,
    preparedIndex: preparedStory?.index,
    requireIndex: true,
  })
}

/** 默认档案读取：动态导入轻核 dossierCore（拆分后查询核已无重依赖链；动态
 *  风格保持不变——回合模块图不新增静态边，见 Mimosa 门禁安全边界）。 */
async function defaultLoadDossier(userId: number, scriptId: string): Promise<StoryDossier | null> {
  const mod = await import('./dossier/dossierCore.js')
  return mod.loadDossier(userId, scriptId)
}

/** 从索引元数据取块偏移：**只认真正的有限非负数**（`null`/缺失/字符串一律 NaN —— 
 *  `Number(null) === 0` 会把"无偏移"伪装成"原文开头"，从而骗过剧透闸门）。 */
function offsetOf(metadata: Record<string, unknown> | undefined): number {
  const v = (metadata ?? {}).start
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : Number.NaN
}

/** 默认重排：reranker.selectTop（失败返回 null → 装配侧降级）。 */
const defaultRerank: RerankFn = (query, passages) => selectTop(query, passages, { topN: passages.length })

/**
 * 构建本回合的检索补充小节。永不抛出。
 *
 * 关闭开关时**不检索**（省掉嵌入 + 重排 + 档案读取的全部成本）。
 */
export async function buildSupplement(
  input: BuildSupplementInput,
  deps: SupplementDeps = {},
): Promise<SupplementResult> {
  const started = Date.now()
  const mode: AssembleMode = input?.mode === 'plain' ? 'plain' : 'supplement'
  const scriptId = String(input?.scriptId ?? '').trim()
  const userId = Number(input?.userId)
  if (input?.enabled === false || !scriptId || !Number.isFinite(userId)) return EMPTY()

  const emit = (payload: {
    status: SupplementStatus
    failureStage: SupplementFailureStage
    degraded: boolean
    error?: string
    usedPlayerText?: boolean
    rewritten?: boolean
    recalled?: number
    eligible?: number
    kept?: number
    chars?: number
    stats?: EvidenceDropStats
    revealCount?: number
    durationMs?: number
  }) => {
    const stats = payload.stats ?? emptyEvidenceDropStats()
    try {
      deps.onEvent?.({
        mode,
        status: payload.status,
        failureStage: payload.failureStage,
        usedPlayerText: payload.usedPlayerText ?? false,
        rewritten: payload.rewritten ?? false,
        recall: payload.recalled ?? 0,
        eligible: payload.eligible ?? 0,
        kept: payload.kept ?? 0,
        chars: payload.chars ?? 0,
        droppedSpoiler: stats.droppedSpoiler,
        droppedOverlap: stats.droppedOverlap,
        droppedInvalidOffset: stats.droppedInvalidOffset,
        droppedInvalidCitation: stats.droppedInvalidCitation,
        droppedWrongStory: stats.droppedWrongStory,
        droppedStale: stats.droppedStale,
        droppedDuplicate: stats.droppedDuplicate,
        droppedUnauthorized: stats.droppedUnauthorized,
        droppedWrongScene: stats.droppedWrongScene,
        revealRegions: payload.revealCount ?? 0,
        degraded: payload.degraded,
        hasError: Boolean(payload.error),
        ...(payload.error ? { errorCategory: payload.failureStage ?? 'error' } : {}),
        durationMs: payload.durationMs ?? (Date.now() - started),
      })
    } catch {
      /* 追踪失败不影响回合 */
    }
  }

  // 档案与 gaps 先读（剧透闸门与场景归一都需要；失败降级为 null = 无锚点，不阻断）
  let gaps: CoverageGaps | null = null
  let dossier: StoryDossier | null = null
  try {
    const [g, d] = await Promise.all([
      (deps.preparedStory ? Promise.resolve(deps.preparedStory.gaps) : (deps.loadGaps ?? (() => loadGaps(userId, scriptId)))()).catch(() => null),
      (deps.preparedStory ? Promise.resolve(deps.preparedStory.dossier) : (deps.loadDossier ?? (() => defaultLoadDossier(userId, scriptId)))()).catch(() => null),
    ])
    gaps = g
    dossier = d
  } catch {
    gaps = null
    dossier = null
  }
  // Plain RAG and dossier supplement share the same spoiler boundary. Retrieval can safely
  // degrade to an empty section when its source positions cannot be checked; missing metadata
  // must never turn into an unguarded retrieval fallback.
  if (!hasUsableSpoilerMetadata(gaps, dossier)) {
    const durationMs = Date.now() - started
    const result: SupplementResult = {
      ...EMPTY('', 0, 'degraded', 'metadata', 'spoiler-metadata-unavailable', true),
      durationMs,
    }
    emit({
      status: result.status,
      failureStage: result.failureStage,
      degraded: result.degraded,
      error: result.error,
      durationMs,
    })
    return result
  }
  const usableGaps = gaps as CoverageGaps
  const usableDossier = dossier as StoryDossier
  if (usableDossier.scriptId && usableDossier.scriptId !== scriptId) {
    const durationMs = Date.now() - started
    const result: SupplementResult = {
      ...EMPTY('', 0, 'error', 'validation', 'story-scope-mismatch', false),
      durationMs,
    }
    emit({
      status: result.status,
      failureStage: result.failureStage,
      degraded: result.degraded,
      error: result.error,
      durationMs,
    })
    return result
  }

  const regions = revealRegions(usableGaps, usableDossier)
  const regionCount = regions.length
  const requestedScene = String(input?.sceneName ?? '').trim()
  const scene = requestedScene ? findScene(usableDossier, requestedScene) : input.useOpeningScene ? usableDossier.scenes[0] : null
  if (requestedScene && !scene) {
    const durationMs = Date.now() - started
    const result: SupplementResult = {
      ...EMPTY('', regionCount, 'error', 'validation', 'scene-scope-unresolved', false),
      durationMs,
    }
    emit({
      status: result.status,
      failureStage: result.failureStage,
      degraded: result.degraded,
      error: result.error,
      revealCount: regionCount,
      durationMs,
    })
    return result
  }
  const sceneName = scene?.name ?? requestedScene

  // query 构造（T4）：场景名 + 清洗后的玩家发言；rawQuery 直通则原样使用
  const rawQuery = String(input?.rawQuery ?? '').trim()
  const built = buildSceneQuery({ sceneName, playerText: input?.playerText })
  const query = rawQuery || built.text
  const usedPlayerText = rawQuery ? true : built.usedPlayerText
  if (!query) {
    const durationMs = Date.now() - started
    const result: SupplementResult = { ...EMPTY('', regionCount, 'empty', null, undefined, false), durationMs }
    emit({
      status: result.status,
      failureStage: result.failureStage,
      degraded: result.degraded,
      usedPlayerText,
      revealCount: regionCount,
      durationMs,
    })
    return result
  }

  // Prepared rooms carry the pinned source. Local indexes share the original lookup cache.
  let sourceText = deps.preparedStory?.sourceText
  if (!deps.preparedStory && !deps.queryVectors) {
    const source = await import('./dossier/originalLookup.js')
      .then(m => m.loadStorySource(userId, scriptId, Date.now, usableDossier.sourceRevision))
      .catch(() => null)
    if (!source || source.length !== usableGaps.storyChars) {
      const durationMs = Date.now() - started
      const result: SupplementResult = {
        ...EMPTY('', regionCount, 'error', 'validation', 'source-unavailable', false),
        durationMs,
      }
      emit({
        status: result.status,
        failureStage: result.failureStage,
        degraded: result.degraded,
        error: result.error,
        revealCount: regionCount,
        durationMs,
      })
      return result
    }
    sourceText = source
  }
  const policyContext: EvidencePolicyContext = {
    gaps: usableGaps,
    dossier: usableDossier,
    mode,
    scriptId,
    currentScene: scene?.id ?? requestedScene,
    authorization: input?.authorization,
    revealRegions: regions,
    sourceText,
  }

  let embeddingFailed = false
  let embeddingFailureMessage: string | undefined
  const embedding: Embedder | undefined = deps.getEmbedding
    ? async (text: string) => {
        try {
          return await deps.getEmbedding!(text)
        } catch (error) {
          embeddingFailed = true
          embeddingFailureMessage = errorMessage(error)
          throw error
        }
      }
    : undefined

  const topN = Number.isFinite(input?.rerankTopN) && (input?.rerankTopN as number) > 0
    ? (input?.rerankTopN as number)
    : DEFAULT_RERANK_TOP_N
  const initialTopK = Number.isFinite(input?.recallTopK) && (input?.recallTopK as number) > 0
    ? (input?.recallTopK as number)
    : DEFAULT_RECALL_TOP_K
  const desired = Math.min(topN, MAX_SUPPLEMENT_CHUNKS)
  const maxRefetchTopK = Math.min(initialTopK * 4, Math.max(initialTopK, 40))

  const vectorQuery = deps.queryVectors ?? ((params) => defaultVectorQuery(params, deps.preparedStory))
  const statsByQuery = new Map<string, EvidenceDropStats>()
  const rawByQuery = new Map<string, number>()
  const refetchErrorByQuery = new Map<string, string>()
  let retrievalFailed = false
  const retrieve: RetrieveFn = async (q) => {
    let topK = initialTopK
    let bestRawCount = -1
    let bestAccepted: PolicyCandidate[] = []
    while (true) {
      let res: Awaited<ReturnType<VectorQuery>>
      try {
        res = await vectorQuery({
          userId,
          scriptId,
          query: q,
          topK,
          getEmbedding: embedding,
        })
      } catch (error) {
        if (topK === initialTopK) {
          retrievalFailed = true
          throw error
        }
        refetchErrorByQuery.set(q, errorMessage(error))
        return bestAccepted
      }
      const chunks = Array.isArray(res?.chunks) ? res.chunks.slice(0, topK) : []
      if (bestRawCount >= 0 && chunks.length <= bestRawCount) {
        return bestAccepted
      }
      rawByQuery.set(q, chunks.length)
      const candidates: PolicyCandidate[] = chunks.map((c) => ({
        id: String(c.id ?? ''),
        content: String(c.content ?? ''),
        start: offsetOf(c.metadata),
        // 相似度 = 1 - 距离（vectorStore 返回的是距离）
        score: 1 - (Number.isFinite(c.distance) ? c.distance : 1),
        ...(c.metadata && typeof c.metadata === 'object' && !Array.isArray(c.metadata) ? { metadata: c.metadata } : {}),
      }))
      const filtered = applyPreRankPolicy(candidates, policyContext)
      statsByQuery.set(q, filtered.stats)
      bestAccepted = filtered.accepted
      bestRawCount = chunks.length
      const hadDrops = filtered.accepted.length < chunks.length
      const exhausted = chunks.length >= topK
      if (filtered.accepted.length >= desired || !hadDrops || !exhausted || topK >= maxRefetchTopK) {
        return bestAccepted
      }
      topK = Math.min(topK * 2, maxRefetchTopK)
    }
  }

  // 低分改写与重排共用同一份候选（`retrieval.chunks` 已带偏移，正是装配需要的形态）
  const retrieval = await retrieveWithRewrite({
    query,
    retrieve,
    rewrite: deps.rewrite,
    sceneName,
    threshold: deps.rewriteThreshold,
  })
  // Ask rerank for every eligible candidate so assembly can refill after policy/overlap drops.
  const reranked = await retrieveSupplement({
    query: retrieval.query,
    retrieve: async () => retrieval.chunks,
    rerank: deps.rerank ?? defaultRerank,
    topN: Math.max(topN, retrieval.chunks.length),
  })

  const assembled = assembleSupplement({
    candidates: reranked.candidates,
    gaps: usableGaps,
    dossier: usableDossier,
    currentScene: scene?.id ?? requestedScene,
    mode,
    enabled: true,
    maxChunks: Math.min(topN, MAX_SUPPLEMENT_CHUNKS),
    scriptId,
    authorization: input?.authorization,
    sourceText,
  })

  const activeStats = statsByQuery.get(retrieval.query) ?? emptyEvidenceDropStats()
  const recallCount = rawByQuery.get(retrieval.query) ?? retrieval.chunks.length
  const stats = addStats(assembled, activeStats)
  const retrievalError = retrieval.error
  const refetchError = refetchErrorByQuery.get(retrieval.query)
  const embeddingError = embeddingFailed ? (embeddingFailureMessage || 'embedding-unavailable') : undefined
  const error = embeddingError ?? retrievalError ?? refetchError ?? reranked.error
  let status: SupplementStatus
  let failureStage: SupplementFailureStage = null
  if (embeddingFailed) {
    status = retrievalError && retrieval.chunks.length === 0 ? 'error' : 'degraded'
    failureStage = 'embedding'
  } else if (retrievalError && retrieval.chunks.length === 0) {
    status = 'error'
    failureStage = 'retrieval'
  } else if (refetchError) {
    status = assembled.blocks.length === 0 ? 'error' : 'degraded'
    failureStage = 'retrieval'
  } else if (reranked.degraded || reranked.error) {
    status = 'degraded'
    failureStage = 'rerank'
  } else if (retrievalError) {
    status = 'degraded'
    failureStage = retrievalFailed ? 'retrieval' : 'rewrite'
  } else if (assembled.blocks.length === 0) {
    status = 'empty'
    failureStage = recallCount > 0 ? 'validation' : null
  } else {
    status = 'success'
    failureStage = null
  }
  const degraded = status === 'degraded'
  const durationMs = Date.now() - started
  const result: SupplementResult = {
    section: assembled.section,
    blocks: assembled.blocks,
    chars: assembled.chars,
    ...stats,
    query: retrieval.query,
    degraded,
    status,
    failureStage,
    ...(error ? { error } : {}),
    revealRegions: regionCount,
    durationMs,
  }
  // 诊断回调：抛错被吞（同 prefetch.onEvent 的处理），不影响回合
  emit({
    status,
    failureStage,
    degraded,
    error,
    usedPlayerText,
    rewritten: retrieval.rewritten,
    recalled: recallCount,
    eligible: retrieval.chunks.length,
    kept: result.blocks.length,
    chars: result.chars,
    stats,
    revealCount: regionCount,
    durationMs,
  })
  return result
}

/** 默认改写器：一次 LLM 调用（低分才触发，见 queryBuild.retrieveWithRewrite）。 */
export function defaultRewrite(userId: number, model?: string, llm?: import('./queryBuild.js').RewriteQueryDeps['llm']): RewriteFn {
  return (query, sceneName) => rewriteQuery(query, sceneName, { userId, model, llm })
}

/** 单块渲染再导出（消费方一律用它，别裸取 block.text——跨场景前缀只在渲染层加）。 */
export { renderBlock }
