/**
 * StartGate — 开局门闩 deep module（「能否开局」的唯一判定落点，架构走查候选 4）。
 *
 * startRoom 与 createSoloRoom 共用剧本可用性判定。产物定位以剧本为单位，
 * 老版本目录文件通过存量元数据兼容读取。
 *
 * 双入口差异用 gateFor 表达（不是两份 if 链复刻）：
 *  - 'lobby-start'（startRoom）：结束态终态（#54）+ 已选剧本 + workflow 可用性
 *    （dossier 已生成→未降质；rag 已索引 + revealScene 锚点可评估，ADR-0005 防无原文/无剧透闸开局）+ 成员绑卡；
 *  - 'solo-create'（createSoloRoom）：一体动作自己绑卡、房间行尚未存在——无结束态/
 *    已选剧本/绑卡闩，但仍要求所选 workflow 的知识 artifact 已可用；否则不能直接
 *    创建 playing 房间并让 KP 在没有原文的情况下静默空跑。
 *
 * dossier 降质视图由 dossierCore 提供。RAG 的剧透保护还验证档案与 gaps 的
 * revealScene 锚点。对知识层实现（dossierCore / coverageGaps / ragService）保持动态 import。
 * governanceGate 的 multi-only 前置（kind）留在房间域——它被全部治理动作共享，不是开局门闩。
 * 本模块无状态、无 fs/db 静态运行时依赖（类型除外）：入口只喂「行摘要 + 归属」，
 * 成功路径副作用（写库/对账/opening）不在此——门闩只判定。唯一静态运行时依赖是
 * 零依赖纯函数 codec roomStateCodec（#61 rooms.state 读点收口），不引 fs/db 重量。
 */
import { SHARED_ROOM_CATALOG_ENABLED } from '../config.js'
import { roleCapabilities } from '../../../shared/constants/roomRoles.js'
import type { RoomMemberRole } from '../../../shared/types/room.js'
import type { StoryRevisionPin } from './roomStorage.js'
import type { StoryWorkflow } from './kpPromptService.js'
import type { DossierListItem } from '../rag/dossier/dossierCore.js'
import { parseRoomState } from './roomStateCodec.js'

/** 门闩入口：lobby-start = startRoom（等待室开局）；solo-create = createSoloRoom（一体动作，出生即 playing）。 */
export type StartGateFor = 'lobby-start' | 'solo-create'

/** 成员行摘要（绑卡门闩输入；lobby-start 由调用方从 room_members 行投影，solo-create 不传）。 */
export interface StartGateMemberSummary {
  characterId: string | null
  username: string
  role?: RoomMemberRole
}

/** 房间行摘要（lobby-start 由调用方从 rooms 行投影；solo-create 无房间行不传）。
 *  kind 不在此判定：multi-only 前置是 governanceGate 的共享职责（房间域）。 */
export interface StartGateRoomSummary {
  /** 结束态门闩键：'ended' → 拒绝复活成 playing。 */
  phase?: string | null
  /** rooms.state JSON（workflow 分派键藏于此；列无 workflow 列）。 */
  state?: string | null
}

/** 门闩输入：判定（含 workflow 解析与分派）全在本模块，入口只喂数据。 */
export interface StartGateInput {
  gateFor: StartGateFor
  /** 剧本 id。lobby-start 允许空串（→ 已选剧本门闩）；solo-create 的必填是入口参数
   *  校验（bad-request），不是门闩。 */
  storyId: string
  /** 开局时当前房主是剧本来源 owner；开局后转让房主时保留独立 source owner（ADR-0005）。 */
  ownerId: number
  /** lobby-start：房间行摘要。solo-create 不传（一体动作，房间行尚未存在）。 */
  room?: StartGateRoomSummary | null
  /** solo-create：请求传入的 workflow 原值（出生即定；缺省/非法 → rag，见 sanitizeWorkflow）。 */
  workflow?: unknown
  /** lobby-start：成员行摘要（绑卡门闩）。solo-create 不传（一体动作在同一事务里自己绑卡）。 */
  members?: StartGateMemberSummary[]
}

/** 门闩判定结果：放行，或 409 conflict（门闩拒绝全部映射 409，reason 单一）。 */
export type StartGateResult = { ok: true; pin?: StoryRevisionPin } | { ok: false; reason: 'conflict'; message: string }

/** 解析 workflow 入参：仅接受 'dossier'，其余（含 undefined/非法）一律 rag（现状默认）。 */
export function sanitizeWorkflow(value: unknown): StoryWorkflow {
  return value === 'dossier' ? 'dossier' : 'rag'
}

/** 房间行内 workflow（lobby 期由 createRoom 写入 state JSON；列无 workflow 列）。
 *  rooms.state 经 codec 容错解析（#61）：空值/脏 JSON/JSON null → workflow undefined → 'rag'（原语义）。 */
function roomWorkflowFromRow(room: StartGateRoomSummary): StoryWorkflow {
  return sanitizeWorkflow(parseRoomState<{ workflow?: unknown }>(room.state)?.workflow)
}

/** 读取选定剧本的档案与降质提示。 */
async function loadDossierGateMaterials(
  ownerId: number,
  storyId: string,
): Promise<{ items: DossierListItem[]; degradedNotice: string | null } | null> {
  try {
    const { listDossiersWithDiagnostics, dossierGateNotice } = await import('../rag/dossier/dossierCore.js')
    const { items } = await listDossiersWithDiagnostics(ownerId, storyId)
    return { items, degradedNotice: dossierGateNotice(items, storyId) }
  } catch {
    return null
  }
}

/** 查询选定剧本是否有索引。读取异常视为未索引。 */
async function isStoryIndexed(ownerId: number, storyId: string): Promise<boolean> {
  try {
    const { listStories } = await import('./ragService.js')
    return listStories(ownerId, storyId).some((story) => story.storyId === storyId)
  } catch {
    return false
  }
}

/**
 * rag 玩法除索引外还依赖可评估的剧透材料：已生成且未降质的档案，以及带场景原文
 * 定位锚点的 gaps sidecar。任何文件缺失/损坏、truth revealScene 未匹配锚点都拒绝开局，
 * 避免 plain RAG 在没有可执行剧透闸时把原文片段注入 KP。
 */
async function ragSpoilerMetadataNotice(ownerId: number, storyId: string): Promise<string | null> {
  const missingNotice = '该剧本缺少可用的剧透保护锚点，请先重新生成档案后再开局'
  const verificationUnavailableNotice = '暂时无法确认该剧本的剧透保护资料，请稍后重试或联系管理员'
  const logFailure = async (reason: string, error?: unknown) => {
    try {
      const { logger } = await import('../utils/logging.js')
      logger.warn('rag start gate rejected unusable spoiler metadata', {
        ownerId,
        storyId,
        reason,
        ...(error === undefined ? {} : { error: error instanceof Error ? error.message : String(error) }),
      })
    } catch {
      // Diagnostics must not change whether the start gate permits the room.
    }
  }
  try {
    const [dossierCore, coverageGaps, supplement] = await Promise.all([
      import('../rag/dossier/dossierCore.js'),
      import('../rag/dossier/coverageGaps.js'),
      import('../rag/supplementAssembly.js'),
    ])
    const dossierScan = await dossierCore.listDossiersWithDiagnostics(ownerId, storyId)
    const items = dossierScan.items
    if (!items.some((item) => item.scriptId === storyId)) {
      if (dossierScan.failureReason) {
        await logFailure(dossierScan.failureReason)
        return dossierScan.failureReason === 'artifact_scan_incomplete' ? verificationUnavailableNotice : missingNotice
      }
      await logFailure('missing_dossier')
      return '该剧本尚未生成档案，请先在「我的故事」中生成可用于剧透保护的档案'
    }
    const degradedNotice = dossierCore.dossierGateNotice(items, storyId)
    if (degradedNotice) return degradedNotice

    const [dossier, gaps] = await Promise.all([
      dossierCore.loadDossier(ownerId, storyId),
      coverageGaps.loadGaps(ownerId, storyId),
    ])
    if (!dossier) {
      await logFailure('artifact_loading_exception')
      return missingNotice
    }
    if (!gaps || !coverageGaps.isCurrentGapsVersion(gaps)) {
      const artifactFailureReason = gaps
        ? null
        : await coverageGaps.getGapsArtifactLoadFailureReason(ownerId, storyId)
      const reason = artifactFailureReason ?? 'gaps_missing_or_stale'
      await logFailure(reason)
      return reason === 'artifact_scan_incomplete' ? verificationUnavailableNotice : missingNotice
    }
    const failureReason = supplement.getSpoilerMetadataFailureReason(gaps, dossier)
    if (failureReason) {
      await logFailure(failureReason)
      return missingNotice
    }
    return null
  } catch (error) {
    await logFailure('artifact_loading_exception', error)
    return missingNotice
  }
}

/** 门闩拒绝（409）构造。 */
function gateConflict(message: string): StartGateResult {
  return { ok: false, reason: 'conflict', message }
}

/**
 * 开局门闩唯一判定入口：startRoom / createSoloRoom 各一行调用，409 reason/message
 * 与拆分前逐字节一致。判定次序：
 * 结束态 → 已选剧本 → workflow 可用性（dossier 已生成/未降质；rag 已索引/剧透锚点可用）→ 成员绑卡。
 */
export async function checkStartGate(input: StartGateInput): Promise<StartGateResult> {
  const lobby = input.gateFor === 'lobby-start'
  // 门闩 0（#54，lobby-start）：结束是终态——已结束的房间不得被 start 复活成 playing
  // （否则 updateRoomStart 会把 phase 列写回 playing，继续游戏入口重新列出该局）。
  if (lobby && input.room?.phase === 'ended') return gateConflict('对局已结束，无法重新开始')
  // 门闩 1（lobby-start）：已选剧本（storyId 必填——房间创建时允许为空，开局前必须选定）。
  if (lobby && !input.storyId) return gateConflict('请先在等待室选定剧本')
  // 门闩 2：剧本可用性按 workflow 分派（dossier=已生成+未降质；rag=已索引+可评估剧透锚点）。
  const workflow = input.room ? roomWorkflowFromRow(input.room) : sanitizeWorkflow(input.workflow)
  let pin: StoryRevisionPin | undefined
  if (SHARED_ROOM_CATALOG_ENABLED) {
    try {
      const { selectPlayableStory } = await import('./roomStoryRevision.js')
      pin = await selectPlayableStory(input.ownerId, input.storyId)
    } catch {
      return gateConflict('No complete prepared story revision is available.')
    }
  } else if (workflow === 'dossier') {
    const materials = await loadDossierGateMaterials(input.ownerId, input.storyId)
    // 「未生成」409：清单拿不到（扫描异常 → []）或 scriptId 不在集合内，均按缺档案处理。
    // solo-create 也必须过这道闩，否则它会绕过 lobby-start 直接出生为 playing。
    const generated = materials?.items.some((d) => d.scriptId === input.storyId) ?? false
    if (!generated) return gateConflict('该剧本尚未生成档案，请先在「我的故事」中为剧本生成档案')
    // 门闩 2b（#55，双入口共有）：低覆盖/分节失败的残档不再静默放行。文案与「未生成
    // 档案」分开——缺档案指引生成，残档指引重生成。判定走档案清单（readdir 磁盘扫描，
    // 文件名非请求输入）+ 纯函数：REST 可达链上不引入"以请求 id 为键"的 fs 读。
    if (materials?.degradedNotice) return gateConflict(materials.degradedNotice)
  } else {
    // rag workflow（两种入口共有）：必须已有索引，避免 playing 房没有原文上下文。
    if (!await isStoryIndexed(input.ownerId, input.storyId)) {
      return gateConflict('该剧本尚未索引，请先在「我的故事」中完成索引')
    }
    const spoilerMetadataNotice = await ragSpoilerMetadataNotice(input.ownerId, input.storyId)
    if (spoilerMetadataNotice) return gateConflict(spoilerMetadataNotice)
  }
  // 门闩 3（lobby-start 数据驱动）：每名成员已绑定角色卡（不等待就绪——软信号）。
  // solo-create 不传 members（一体动作在同一事务里自己绑卡）→ 空集放行。
  const unbound = (input.members ?? []).filter(
    (m) => roleCapabilities(m.role ?? 'member').requiresCharacterToStart && !m.characterId,
  )
  if (unbound.length > 0) {
    // 到此处必有未绑成员 → 括注名单恒在（原文案的 length>0 三元为恒真分支，输出逐字节一致）。
    return gateConflict(`${unbound.length} 名成员未绑定角色卡（${unbound.map((m) => m.username).join('、')}）`)
  }
  return pin ? { ok: true, pin } : { ok: true }
}
