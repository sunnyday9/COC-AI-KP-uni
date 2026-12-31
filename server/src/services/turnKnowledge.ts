/**
 * TurnKnowledge — 回合知识装配的 deep module（「KP 本回合看到什么知识」的唯一 interface）。
 *
 * 收编自 RoomService 的回合知识装配私有方法（fetchKnowledge / fetchRagContext /
 * fetchDossierContext / fetchTurnSupplement / prefetchVerification / fetchStoryName）
 * 与两份 trace JSONL helper——此前 flushTurn 与 opening 两条回合入口各装配一遍、
 * 「同口径」的注入列拼装在两处重复。本模块**无状态**：RoomService 的运行时状态
 * （房间 id / owner / 剧本 / 场景 / 玩家发言）以参数传入；不持有实例、不 import
 * roomStorage、不读房间表。
 *
 * 两个入口：assembleTurnKnowledge（知识装配唯一实现）+ buildStoryLookup（查证工具
 * 供给的 workflow 门——执行器本体在档案域 dossierLookupTools，此处薄委托）：
 *  - workflow 分派：rag = 玩家发言当 query 的标准检索情报块（plain 模式，ADR-0007 决策 2）；
 *    dossier = 当前场景档案块（含「未覆盖」分支）+ 检索补充层（supplement 模式，ADR-0007 决策 5）
 *  - P27 预取触发（事实层深挖；仅玩家回合——opening 无玩家问句，不触发）
 *  - P27 预取触发（事实层深挖；仅玩家回合——opening 无玩家问句，不触发）
 *  - PREFETCH_TRACE / SUPPLEMENT_TRACE 逐行 JSONL 落盘（实验追踪，默认关；两份
 *    曾复制的 helper 在此归一）
 *  - wire 采样「注入列」拼装：`[sceneBlock, supplement].filter(nonEmpty).join('\n\n') || ragContext`
 *    ——该口径**只存在于此**（ab-compare 报告按此格式统计注入量与还原现场）
 *
 * 对知识层实现（dossierCore / coverageGaps / supplementService / supplementAssembly /
 * prefetch / dossierLookupTools / ragService / settingsService）保持动态 import（Mimosa
 * 门禁安全边界：轻消费方不背重依赖链，RoomService → 本模块同样走动态 import）。
 * 装配失败不阻断回合。检索状态与注入文本分开传递。
 */
import { resolvePlayerAction } from '../agent/kpIntent.js'
import type { StructuredEvidenceItem } from '../agent/turnContract.js'
import type { SupplementBlock } from '../rag/supplementAssembly.js'
import { scopedSceneDossier, UNREVIEWED_EVIDENCE_LABEL } from '../rag/evidencePolicy.js'
import { SHARED_ROOMS_ENABLED } from '../config.js'
import { appendFileSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'
import { OPENING_RAG_QUERY, type StoryWorkflow } from './kpPromptService.js'
import type { SceneCoverage } from '../rag/dossier/coverageGaps.js'
import type { StoryLookupHandler, StoryLookupInput } from '../rag/dossier/dossierLookupTools.js'
import type { RoomStoryBundle } from './roomStoryRevision.js'
import type { DossierEnding } from '../rag/dossier/schema.js'
import type {
  SupplementAuthorization, SupplementResult,
  SupplementFailureStage,
  SupplementStatus,
} from '../rag/supplementService.js'
import { logger } from '../utils/logging.js'
import { keeperAuxiliaryChat, type KeeperExecution } from './kpAdmission.js'

/** 查证工具执行器的输入/Handler 形态单源在档案域 dossierLookupTools（类型擦除的
 *  re-export——保持本模块既有导出面，调用方零变化）。 */
export type { StoryLookupHandler, StoryLookupInput }

/** 回合阶段：玩家回合（flushTurn） vs 开场回合（opening）。两条路径的知识差异全在此：
 *  rag 检索 query（玩家合并发言 vs OPENING_RAG_QUERY）、补充层 query（玩家合并发言
 *  vs ''——T4 契约：无玩家文本退化为纯场景名）、预取（触发 vs 不触发）。 */
export type TurnStage = 'turn' | 'opening'

/** 装配输入：RoomService 运行态的一次性快照（装配时刻读取，与原两处装配同时刻）。 */
export interface TurnKnowledgeInput {
  preparedStory?: RoomStoryBundle
  execution?: KeeperExecution
  /** 房间知识 workflow：rag = 检索情报块；dossier = 档案场景块 + 补充层。 */
  workflow: StoryWorkflow
  /** Current room owner: AI settings, embeddings, and lookup calls use this identity. */
  ownerId: number
  /** Persisted story source owner; story files and indexes use this identity. */
  storyOwnerId?: number
  /** 剧本 id（null = 未绑定剧本 → 全部落空降级为空）。 */
  storyId: string | null
  /** 房间 id（trace JSONL / KP_LLM_DEBUG 日志标识）。 */
  roomId: string
  /** 房间当前场景（null = 新局还没切过场景；有值但对不上档案 → renderSceneUncovered 分支）。 */
  scene: string | null
  /** 玩家合并发言（含【玩家名】前缀；rag 检索 / 补充层 / 预取共用）。opening 传 ''。 */
  playerText: string
  stage: TurnStage
  /** Known clue ids (e.g. room openClues) used to authorize cross-scene evidence. */
  openClues?: string[]
  /** Known clue descriptions authorized for this turn (room clues / granted clues). */
  knownClues?: string[]
  /** World/state facts that may authorize matching cross-scene evidence. */
  worldFacts?: string[]

}

/** Content-free retrieval diagnostics for the turn (safe for traces/tests). */
export interface TurnRetrievalDiagnostics {
  mode: 'plain' | 'supplement'
  status: SupplementStatus
  failureStage: SupplementFailureStage
  degraded: boolean
  hasError: boolean
  errorCategory?: string
  blocks: number
  chars: number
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

/** 装配产物：提示词知识块（buildRoomTurn/OpeningMessages 的直通参数）+ 采样注入列。 */
export interface TurnClueEvidence {
  disclosable: readonly string[]
  withheld: readonly string[]
  items?: readonly StructuredEvidenceItem[]
  retrievalStatus?: SupplementStatus
}

export interface TurnKnowledge {
  /** rag 房检索情报块（dossier 房恒 ''——其事实权威是场景块）。 */
  ragContext: string
  /** dossier 当前场景档案块（含「未覆盖」提示分支；'' = 无）。 */
  sceneBlock: string
  /** P27 预取查证结论（仅玩家回合触发；'' = 未触发 / 未取得 / 失败降级）。 */
  verifyBlock: string
  /** 检索补充小节（已渲染文本；'' = 不注入——开关关闭或本轮无命中）。 */
  supplement: string
  /** 归一后的场景名（档案匹配口径；错配时 = 房间场景名，回落时 = 首场景名）。 */
  sceneName?: string
  /** 当前场景覆盖度（P27 预取判定复用；unmatched 时 null 且不读 gaps）。 */
  coverage?: SceneCoverage | null
  /** 剧本名（提示词「## 故事:」行；失败回退 ''）。 */
  storyName: string
  /** Explicit dossier ending conditions used only by server-side terminal adjudication. */
  terminalEndings: DossierEnding[]
  /** wire 采样「注入列」——拼装口径全仓唯一（见模块头注释）。 */
  wireInjectionText: string
  clueEvidence?: TurnClueEvidence
  /** Retrieval outcome/telemetry (present when retrieval ran; no raw content). */
  retrieval?: TurnRetrievalDiagnostics
}

/** 实验追踪（PREFETCH_TRACE / SUPPLEMENT_TRACE=<path>，默认关）：逐行 JSONL，
 *  供报告统计触发/命中。字段顺序 { at, roomId, storyId, ...e }（两份旧 helper 的并集形态）。 */
function appendTraceFile(envName: string, roomId: string, storyId: string | null, event: Record<string, unknown>): void {
  const trace = process.env[envName]
  if (!trace) return
  try {
    mkdirSync(dirname(trace), { recursive: true })
    appendFileSync(trace, JSON.stringify({ at: Date.now(), roomId, storyId, ...event }) + '\n')
  } catch {
    /* 追踪失败不影响回合 */
  }
}

function buildAuthorization(input: TurnKnowledgeInput): SupplementAuthorization {
  const intent = resolvePlayerAction(input.playerText).intent
  return {
    knownClueIds: input.openClues,
    knownClues: input.knownClues,
    worldFacts: input.worldFacts,
    planning: input.stage === 'turn' && (intent === 'investigate' || intent === 'skill_check'),
  }
}

function retrievalDiagnostics(mode: 'plain' | 'supplement', result: SupplementResult): TurnRetrievalDiagnostics {
  const { blocks, chars, status, failureStage, degraded, error } = result
  return {
    mode, status, failureStage, degraded, hasError: !!error || status === 'error',
    ...(error ? { errorCategory: failureStage ?? 'error' } : {}),
    blocks: blocks.length, chars,
    droppedSpoiler: result.droppedSpoiler,
    droppedOverlap: result.droppedOverlap,
    droppedInvalidOffset: result.droppedInvalidOffset,
    droppedInvalidCitation: result.droppedInvalidCitation,
    droppedWrongStory: result.droppedWrongStory,
    droppedStale: result.droppedStale,
    droppedDuplicate: result.droppedDuplicate,
    droppedUnauthorized: result.droppedUnauthorized,
    droppedWrongScene: result.droppedWrongScene,
  }
}

function failedRetrievalDiagnostics(mode: 'plain' | 'supplement'): TurnRetrievalDiagnostics {
  return {
    mode,
    status: 'error',
    failureStage: 'retrieval',
    degraded: false,
    hasError: true,
    errorCategory: 'retrieval',
    blocks: 0,
    chars: 0,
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

/**
 * 回合知识装配唯一入口：两条回合路径（flushTurn / opening）各一行调用。
 * 内部次序与原两处装配逐一同构：知识块与剧本名并行 → 预取与补充层并行
 * （opening 不触发预取）→ 注入列拼装。
 */
export async function assembleTurnKnowledge(input: TurnKnowledgeInput): Promise<TurnKnowledge> {
  const isOpening = input.stage === 'opening'
  const action = resolvePlayerAction(input.playerText)
  const effective = action.blockedTools.length ? action.effectiveText : input.playerText
  const ragQuery = isOpening ? OPENING_RAG_QUERY : effective
  const supplementQuery = isOpening ? '' : effective
  // Both dossier operations dynamically import dossierCore. Keeping them out
  // of the same Promise.all avoids duplicate concurrent module loads in the
  // Vitest mocker and still leaves the independent RAG operations parallel.
  let knowledge: Awaited<ReturnType<typeof fetchKnowledge>>
  let storyName = ''
  if (input.workflow === 'dossier') {
    knowledge = await fetchKnowledge(input, ragQuery)
    storyName = knowledge.storyName ?? ''
  } else {
    ;[knowledge, storyName] = await Promise.all([fetchKnowledge(input, ragQuery), fetchStoryName(input)])
  }
  // P27（预取）+ M1-T6（检索补充）并行：预取是事实层深挖（玩家发言是事实问句且
  // 档案对不上措辞时先跑一次查证，结论并入本轮 system，对玩家不可见——P26 已证
  // 纯提示词无法让 KP 主动查证）；补充层是纹理（ADR-0007）。两者互不依赖，失败
  // 一律静默降级为空。opening 不触发预取（无玩家问句）。
  const [verifyBlock, supplementOutcome] = await Promise.all([
    isOpening ? '' : prefetchVerification(input, effective, knowledge),
    fetchTurnSupplement(input, supplementQuery, knowledge),
  ])
  const supplement = supplementOutcome.text
  // wire 采样注入列（M1-T6 语义扩展）：注入列 = 场景档案块 + 检索补充小节
  // （此前只有 rag 房的 ragContext）。采样落库的注入文本即"KP 本轮实际看到的
  // 知识块"，供 A/B 报告统计注入量与还原现场。
  const wireInjectionText =
    [knowledge.sceneBlock, supplement].filter((s) => !!s && s.trim().length > 0).join('\n\n') || knowledge.ragContext
  const result = input.workflow === 'dossier' ? supplementOutcome : knowledge
  const blocks = result.blocks ?? []
  const clueEvidence: TurnClueEvidence | undefined = input.storyId ? (() => {
    const items: StructuredEvidenceItem[] = []
    const alignedOpenClues = input.openClues?.length === input.knownClues?.length ? input.openClues : undefined
    for (const [index, text] of (input.knownClues ?? []).entries()) {
      const clueId = alignedOpenClues?.[index]
      items.push({
        id: clueId ? `known:${clueId}` : `known:${index}`,
        ...(clueId ? { clueId } : {}),
        text,
        status: 'disclosable_this_turn',
        obtained: true,
        source: { scriptId: input.storyId!, visibility: 'known' },
      })
    }
    for (const block of blocks) {
      const status = block.crossScene && block.source?.visibility === 'known'
        ? 'known_cross_scene'
        : block.crossScene
          ? 'future'
          : block.kpOnly
            ? 'kp_only'
            : block.source?.visibility === 'visible' || block.source?.visibility === 'known'
              ? 'disclosable_this_turn'
              : 'unknown'
      items.push({
        id: block.id,
        text: block.text,
        status,
        obtained: block.source?.visibility === 'known',
        ...(block.source ? {
          source: {
            scriptId: block.source.scriptId,
            ...(block.source.revision ? { revision: block.source.revision } : {}),
            start: block.source.start,
            end: block.source.end,
            ...(block.scenes[0]?.id ? { sceneId: block.scenes[0].id } : {}),
            visibility: block.unreviewed ? 'unreviewed' : block.source.visibility,
          },
        } : {}),
      })
    }
    for (const [index, text] of (knowledge.withheldEvidence ?? []).entries()) {
      const matched = knowledge.withheldItems?.[index]
      items.push(matched ?? {
        id: `withheld:${index}`,
        text,
        status: 'kp_only',
        obtained: false,
        source: { scriptId: input.storyId!, ...(knowledge.sceneName ? { sceneId: knowledge.sceneName } : {}), visibility: 'kp_only' },
      })
    }
    if (verifyBlock) {
      items.push({
        id: 'verify:prefetch',
        text: verifyBlock,
        status: 'kp_only',
        obtained: false,
        source: { scriptId: input.storyId!, ...(knowledge.sceneName ? { sceneId: knowledge.sceneName } : {}), visibility: 'kp_only' },
      })
    }
    return {
      disclosable: [...(input.knownClues ?? []), ...blocks
        .filter(block => block.source?.visibility === 'visible' || block.source?.visibility === 'known')
        .map(block => block.text)],
      withheld: [...(knowledge.withheldEvidence ?? []), ...blocks.filter(block => block.kpOnly).map(block => block.text),
        ...(verifyBlock ? [verifyBlock] : [])],
      items,
      ...(result.retrieval ? { retrievalStatus: result.retrieval.status } : {}),
    }
  })() : undefined
  return {
    ragContext: knowledge.ragContext,
    sceneBlock: knowledge.sceneBlock,
    verifyBlock,
    supplement,
    sceneName: knowledge.sceneName,
    coverage: knowledge.coverage,
    storyName,
    terminalEndings: knowledge.terminalEndings,
    wireInjectionText,
    ...(result.retrieval ? { retrieval: result.retrieval } : {}),
    ...(clueEvidence ? { clueEvidence } : {}),
  }
}

/** 房间知识注入（workflow 分派）：rag → 检索上下文；dossier → 静态场景块 + 场景 id。
 *  覆盖度随块一并回传（P27 预取判定复用，同一回合不重复读 gaps）。 */
async function fetchKnowledge(
  input: TurnKnowledgeInput,
  ragQuery: string,
): Promise<{
  ragContext: string
  sceneBlock: string
  sceneName?: string
  coverage?: SceneCoverage | null
  storyName?: string
  terminalEndings: DossierEnding[]
  retrieval?: TurnRetrievalDiagnostics
  blocks?: SupplementBlock[]
  withheldEvidence?: string[]
  withheldItems?: StructuredEvidenceItem[]
}> {
  if (!input.storyId) return { ragContext: '', sceneBlock: '', terminalEndings: [] }
  if (input.workflow === 'dossier') {
    const d = await fetchDossierContext(input)
    return {
      ragContext: '',
      sceneBlock: d.block,
      sceneName: d.sceneName,
      coverage: d.coverage,
      storyName: d.storyName,
      terminalEndings: d.terminalEndings,
      withheldEvidence: d.withheldEvidence,
      ...(d.withheldItems ? { withheldItems: d.withheldItems } : {}),
    }
  }
  const rag = await fetchRagContext(input, ragQuery)
  return {
    ragContext: rag.text,
    sceneBlock: '',
    terminalEndings: [],
    ...(rag.retrieval ? { retrieval: rag.retrieval, blocks: rag.blocks } : {}),
  }
}

/** 剧本名（rag 索引清单 / dossier 档案；失败回退 ''）。 */
async function fetchStoryName(input: TurnKnowledgeInput): Promise<string> {
  if (!input.storyId) return ''
  if (input.preparedStory) return input.preparedStory.dossier.storyName
  try {
    if (input.workflow === 'dossier') {
      const { loadDossier } = await import('../rag/dossier/dossierCore.js')
      const dossier = await loadDossier(input.storyOwnerId ?? input.ownerId, input.storyId)
      if (dossier?.storyName) return dossier.storyName
    }
    const { listStories } = await import('./ragService.js')
    return listStories(input.storyOwnerId ?? input.ownerId).find((s) => s.storyId === input.storyId)?.name ?? ''
  } catch {
    return ''
  }
}

/**
 * RAG 房情报块（M1-T6）：**标准管线，无图路径**（ADR-0007 决策 2/3）。
 * query → 嵌入 → 向量召回 → 本地 cross-encoder rerank → 渲染块文本。
 *
 * 与档案房的差别（同一套检索，两种装配语义）：
 *  - `mode: 'plain'`——rag 房没有档案块，所以不做档案重叠剔除；但按共享证据策略
 *    严格收窄到当前场景（以及显式已知线索/世界事实授权的跨场景块）；
 *  - `rawQuery`——玩家发言就是检索意图，不套场景名拼接与规则清洗；
 *  - 渲染块文本用 `renderBlock`（跨场景前缀必须保留），不另起小节标题
 *    （那属于档案房的双轨标注）。
 * 剧透硬闸两房共有。失败回退 ''——回合不因检索中断。
 */
async function fetchRagContext(input: TurnKnowledgeInput, query: string): Promise<{ text: string; retrieval?: TurnRetrievalDiagnostics; blocks?: SupplementBlock[] }> {
  if (!input.storyId) return { text: '' }
  try {
    const { buildSupplement, defaultRewrite } = await import('../rag/supplementService.js')
    // renderBlock 取自装配模块本体（纯函数）——不经服务层 re-export，
    // 这样测试桩 supplementService（IO 层）时渲染口径仍是真的。
    const { renderBlock } = await import('../rag/supplementAssembly.js')
    const { buildGetEmbeddingForUser } = await import('./ragService.js')
    const authorization = buildAuthorization(input)
    const res = await buildSupplement(
      {
        userId: input.storyOwnerId ?? input.ownerId,
        scriptId: input.storyId,
        rawQuery: query,
        sceneName: input.scene ?? undefined,
        mode: 'plain',
        useOpeningScene: !input.scene,
        enabled: true,
        authorization,
      },
      {
        ...(input.preparedStory ? { preparedStory: input.preparedStory } : {}),
        getEmbedding: (await buildGetEmbeddingForUser(input.ownerId, input.execution)) ?? undefined,
        // 标准管线的低分改写对两房一致启用（否则 A/B 对照臂被削——审查发现）
        rewrite: defaultRewrite(input.ownerId, undefined, input.execution && keeperAuxiliaryChat(input.execution, input.ownerId)),
        onEvent: (e) => {
          if (process.env.KP_LLM_DEBUG === '1') logger.debug('rag fetch event', { roomId: input.roomId, event: e })
          appendTraceFile('SUPPLEMENT_TRACE', input.roomId, input.storyId, e)
        },
      },
    )
    const text = res.blocks.map(renderBlock).join('\n\n')
    if (process.env.KP_LLM_DEBUG === '1') logger.debug('rag fetch complete', { roomId: input.roomId, chars: text.length, degraded: res.degraded })
    return { text, blocks: res.blocks, retrieval: retrievalDiagnostics('plain', res) }
  } catch (err) {
    if (process.env.KP_LLM_DEBUG === '1') logger.debug('rag fetch failed', { roomId: input.roomId })
    return { text: '', retrieval: failedRetrievalDiagnostics('plain') }
  }
}

/**
 * dossier workflow：按当前场景取档案静态块 + 场景清单（场景名归一 + 覆盖度）。
 */
async function fetchDossierContext(
  input: TurnKnowledgeInput,
): Promise<{
  block: string
  sceneName?: string
  coverage?: SceneCoverage | null
  storyName?: string
  terminalEndings: DossierEnding[]
  withheldEvidence?: string[]
  withheldItems?: StructuredEvidenceItem[]
}> {
  if (!input.storyId) return { block: '', terminalEndings: [] }
  try {
    const { loadDossier, buildSceneBlock, listScenes, findScene, renderSceneUncovered } = await import('../rag/dossier/dossierCore.js')
    const { computeSceneCoverage, loadGaps } = await import('../rag/dossier/coverageGaps.js')
    const dossier = input.preparedStory?.dossier ?? await loadDossier(input.storyOwnerId ?? input.ownerId, input.storyId)
    if (!dossier || (dossier.scriptId && dossier.scriptId !== input.storyId)) return { block: '', terminalEndings: [] }
    const scenes = listScenes(dossier)
    // 场景归属（#53）：房间 scene 为空（新局，还没切过场景）→ 回落档案首场景；
    // **有值但对不上任何档案场景 → 绝不安到别的场景上**（错喂 B 场景的块/在场 NPC/
    // 覆盖率，KP 会照着讲述眼前并不存在的东西）。名字先过 findScene 归一
    // （大小写/包含），与检索补充层、原文查证共用同一套匹配口径。
    const wanted = String(input.scene ?? '').trim()
    const matched = wanted ? findScene(dossier, wanted) : null
    // 回落只在"房间还没有场景"时发生；id 与 name 取自**同一个**已解析场景，
    // 否则空场景会退化成"有块没名字"——补充层的 query 锚与预取的定位窗口全丢。
    const resolved = matched ?? (!wanted ? scenes[0] : undefined)
    const unmatched = !!wanted && !matched
    if (unmatched && process.env.KP_LLM_DEBUG === '1') {
      logger.debug('room scene did not match dossier scene', {
        roomId: input.roomId,
        storyId: input.storyId,
        scene: wanted.slice(0, 80),
        dossierSceneCount: scenes.length,
      })
    }
    const sceneName = unmatched ? wanted : resolved?.name
    // P26：场景块附覆盖提示（该场景原文有多少未入档）——P25 观测到 KP 缺少
    // "档案可能不全"的信号，从不主动查原文。loadGaps 内部已吞错返回 null。
    // 未覆盖时不取覆盖率：那是别的场景的数据，报出来就是冒充。
    const gaps = unmatched ? null : input.preparedStory?.gaps ?? await loadGaps(input.storyOwnerId ?? input.ownerId, input.storyId)
    const coverage = resolved?.id ? computeSceneCoverage(gaps, resolved.id) : null
    const scope = resolved ? scopedSceneDossier(dossier, resolved.id, buildAuthorization(input)) : undefined
    const block = unmatched
      ? renderSceneUncovered(wanted, scenes.map((s) => s.name))
      : buildSceneBlock(scope?.dossier ?? dossier, resolved?.id ?? '', coverage)
    const withheldItems: StructuredEvidenceItem[] | undefined = scope?.withheldEvidence.map((text, index) => {
      const clue = dossier.clues?.find((candidate) => candidate.description === text)
      const condition = clue?.obtainCondition?.trim()
        || (clue?.requiredClues?.length ? `requires_clues: ${clue.requiredClues.join(', ')}` : undefined)
      return {
        id: clue?.id ? `clue:${clue.id}` : `withheld:${index}`,
        ...(clue?.id ? { clueId: clue.id } : {}),
        text,
        status: 'kp_only',
        obtained: false,
        ...(condition ? { condition } : {}),
        source: {
          scriptId: input.storyId!,
          ...(dossier.sourceRevision ? { revision: dossier.sourceRevision } : {}),
          ...(resolved?.id ? { sceneId: resolved.id } : {}),
          visibility: 'kp_only',
        },
      }
    })
    return {
      block, sceneName, coverage, storyName: dossier.storyName, terminalEndings: dossier.endings ?? [],
      withheldEvidence: scope?.withheldEvidence,
      ...(withheldItems ? { withheldItems } : {}),
    }
  } catch (err) {
    // 静默降级为空块（既有约定：注入失败不阻断回合），但留可见诊断——
    // 否则"档案块凭空消失"（含 mock 缺导出这类编程错误）线上无从发现。
    if (process.env.KP_LLM_DEBUG === '1') {
      logger.debug('dossier scene assembly failed', { roomId: input.roomId, storyId: input.storyId })
    }
    return { block: '', terminalEndings: [] }
  }
}

/**
 * 检索补充小节（M1-T6 / spec #44 / ADR-0007 决策 5/6）：档案房每回合固定检索一次，
 * 注入 ≤3 块 / ≤1.6k 字符的原文纹理。返回**已渲染小节**（空串 = 不注入）。
 *
 * 只在 dossier workflow 生效；rag 房的情报块本身就是检索产物（标准管线，见 fetchRagContext）。
 * 总开关 `rag.supplement`（默认开）关闭时直接返回 ''——不读档案、不检索、不加载模型。
 * 永不抛出：任何失败都降级为空小节（回合不因纹理补充中断）。
 */
async function fetchTurnSupplement(
  input: TurnKnowledgeInput,
  playerText: string,
  knowledge: { sceneName?: string } = {},
): Promise<{ text: string; retrieval?: TurnRetrievalDiagnostics; blocks?: SupplementBlock[] }> {
  if (input.workflow !== 'dossier' || !input.storyId) return { text: '' }
  try {
    const accountSettings = await import('./settingsService.js')
    const settings = SHARED_ROOMS_ENABLED
      ? await accountSettings.getGatewaySettings(input.ownerId)
      : accountSettings.getSettings(input.ownerId)
    if (settings?.rag?.supplement === false) return { text: '' }
    const { buildSupplement, defaultRewrite } = await import('../rag/supplementService.js')
    const { buildGetEmbeddingForUser } = await import('./ragService.js')
    const authorization = buildAuthorization(input)
    const res = await buildSupplement(
      {
        userId: input.storyOwnerId ?? input.ownerId,
        scriptId: input.storyId,
        playerText,
        sceneName: knowledge.sceneName ?? input.scene ?? undefined,
        enabled: true,
        authorization,
      },
      {
        ...(input.preparedStory ? { preparedStory: input.preparedStory } : {}),
        getEmbedding: (await buildGetEmbeddingForUser(input.ownerId, input.execution)) ?? undefined,
        // 低分改写（ADR-0007 决策 6）：仅在检索最高分低于阈值时触发一次
        rewrite: defaultRewrite(input.ownerId, undefined, input.execution && keeperAuxiliaryChat(input.execution, input.ownerId)),
        onEvent: (e) => {
          if (process.env.KP_LLM_DEBUG === '1') logger.debug('dossier supplement event', { roomId: input.roomId, event: e })
          appendTraceFile('SUPPLEMENT_TRACE', input.roomId, input.storyId, e)
        },
      },
    )
    return { text: res.section, blocks: res.blocks, retrieval: retrievalDiagnostics('supplement', res) }
  } catch (err) {
    if (process.env.KP_LLM_DEBUG === '1') logger.debug('dossier supplement failed', { roomId: input.roomId })
    return { text: '', retrieval: failedRetrievalDiagnostics('supplement') }
  }
}

/**
 * P27 预取：事实问句 + 档案对不上措辞 → 服务端先查证，结论并入本轮 system。
 * 仅在 dossier 房生效；任何失败/超时返回 ''（不回填、不阻断回合）。
 * 覆盖度复用 fetchDossierContext 算好的那份（不再单独读 gaps）；查证本身若触发，
 * `verifyOriginal` 会自行读一次 gaps/原文（各有 TTL 缓存）——口径一致，非重复劳动。
 *
 * 动态 import 也包在 try 里（审查）：模块加载失败会让 `Promise.all` 拒绝，
 * 而调用方（flushTurn）没有外层 catch → 整个回合静默丢失。
 */
async function prefetchVerification(
  input: TurnKnowledgeInput,
  playerText: string,
  knowledge: { sceneBlock: string; sceneName?: string; coverage?: SceneCoverage | null },
): Promise<string> {
  if (input.workflow !== 'dossier' || !input.storyId) return ''
  try {
    const { runPrefetch } = await import('../rag/dossier/prefetch.js')
    const res = await runPrefetch(
      { playerText, sceneBlock: knowledge.sceneBlock, sceneName: knowledge.sceneName, coverage: knowledge.coverage ?? null },
      {
        userId: input.ownerId,
        storyOwnerId: input.storyOwnerId ?? input.ownerId,
        scriptId: input.storyId,
        ask: input.execution && keeperAuxiliaryChat(input.execution, input.ownerId),
        ...(input.preparedStory ? { preparedStory: input.preparedStory } : {}),
        onEvent: (e) => {
          if (process.env.KP_LLM_DEBUG === '1') logger.debug('dossier prefetch event', { roomId: input.roomId, event: e })
          appendTraceFile('PREFETCH_TRACE', input.roomId, input.storyId, e)
        },
      },
    )
    if (!res?.content) return ''
    return res.meta.spoiler === 'kp_only' ? res.content : UNREVIEWED_EVIDENCE_LABEL + '\n' + res.content
  } catch {
    // 预取链路失败（含动态 import 失败）→ 静默降级为空（回合照常）
    return ''
  }
}

/** dossier 查证工具执行器（架构走查候选 3，**薄委托**）：本模块只保留「回合内要不要
 *  提供查证工具」的决策——workflow 门（dossier 房且已绑剧本）在装配时刻同步判定
 *  （rag 房连档案模块都不加载，返回 undefined = 无查证工具）；scene_list /
 *  scene_dossier / lexical_search / verify_original 的执行语义（回包文案/数据源/
 *  活值 getter）单源归档案域 dossierLookupTools，动态 import 转发（Mimosa 轻消费方
 *  边界）。签名与调用面与收编前一致——供 RoomService 的 KP 回合执行器挂接。 */
export function buildStoryLookup(input: StoryLookupInput): StoryLookupHandler | undefined {
  if (input.getWorkflow() !== 'dossier' || !input.getStoryId()) return undefined
  return async (toolName, args) => {
    const { runStoryLookup } = await import('../rag/dossier/dossierLookupTools.js')
    return runStoryLookup(input, toolName, args)
  }
}
