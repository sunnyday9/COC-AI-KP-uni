/**
 * PlatformBridge (Task 6) — replaces `window.electronAPI` with HTTP + WS calls
 * through the uni.* API, per api-contract §9 (the mapping table is the source
 * of truth; every method below maps 1:1 to a contract endpoint).
 *
 * Design notes:
 * - Single implementation for H5 / mp-weixin / app: uni.request,
 *   uni.uploadFile, uni.connectSocket and uni storage work on all three.
 * - Token: stored under `aikp_token` (token.ts); every request attaches
 *   `Authorization: Bearer`. A 401 (except on login/register, where it means
 *   bad credentials) clears the token and fires `onUnauthorized` — the bridge
 *   only emits the event; page navigation is the page layer's job (Task 8).
 * - KP 回合只走房间协议（ADR-0002）：room:action{chat} → room:event 回灌；
 *   kp: 前缀帧与 /api/kp/invoke 已退役。
 * - Uploads (importStory): uni.uploadFile multipart field `file`; responses
 *   parsed to `{ ok, name?, id?, error? }`.
 * - Runtime dependencies: none beyond uni globals (type-only imports from
 *   shared/ — no runtime import, so no bundling concerns).
 */
import type { AppSettings } from '../../../shared/types/settings'
import type { RoomServerFrame, RoomSnapshot, RoomAction, RoomListItem, RoomDetail, RoomHistoryPage, CharacterListItem, SoloRoomListItem, RoomMemberRole, RoomPhase } from '../../../shared/types/room'
import type { JoinRoomRole } from '../../../shared/constants/roomRoles'
import type {
  AuthResult,
  BridgeUser,
  IndexedStory,
  IndexedStoryPage,
  Platform,
  RagGetIndexResult,
  RAGContextParams,
  RAGIndexParams,
  RAGQueryParams,
  StoryDossierGenerateResult,
  StoryDossierSummary,
  StoryOperationProgress,
  StoryCatalogPage,
  StoryPreparationStatus,
} from '../../../shared/types/bridge'
import { getBaseUrl, getPlatform, joinApiUrl } from './config'
import { clearToken, emitUnauthorized, getToken, setToken } from './token'
import { WSService } from './ws'

/** Error surfaced by the bridge — message only, no stack content. */
export class BridgeError extends Error {
  readonly isBridgeError = true
  readonly statusCode?: number
  readonly networkError: boolean
  constructor(message: string, options: { statusCode?: number; networkError?: boolean } = {}) {
    super(message)
    this.name = 'BridgeError'
    this.statusCode = options.statusCode
    this.networkError = options.networkError ?? false
  }
}

type HttpMethod = 'GET' | 'POST' | 'PUT' | 'DELETE'

const CREDENTIAL_ENDPOINTS = new Set(['/api/auth/login', '/api/auth/register'])

function isBridgeError(err: unknown): err is BridgeError {
  return err instanceof BridgeError || (typeof err === 'object' && err !== null && (err as { isBridgeError?: unknown }).isBridgeError === true)
}

function parseBody<T>(data: unknown): T {
  if (typeof data === 'string') {
    try {
      return JSON.parse(data) as T
    } catch {
      return data as unknown as T
    }
  }
  return data as T
}

function extractError(data: unknown, fallback: string): string {
  if (data && typeof data === 'object' && typeof (data as { error?: unknown }).error === 'string') {
    const msg = (data as { error: string }).error
    if (msg) return msg
  }
  if (typeof data === 'string' && data) return data.slice(0, 200)
  return fallback
}

/** Generic JSON request with bearer-token attachment and 401 handling. */
function request<T>(method: HttpMethod, path: string, body?: unknown): Promise<T> {
  const base = getBaseUrl()
  if (!base) {
    return Promise.reject(new BridgeError('Bridge: 未配置后端地址 — 小程序/App 需设置 VITE_API_BASE 为绝对 URL，H5 默认同源 /api'))
  }
  const url = joinApiUrl(base, path)
  const header: Record<string, string> = { 'Content-Type': 'application/json' }
  const token = getToken()
  if (token) header.Authorization = `Bearer ${token}`
  return new Promise<T>((resolve, reject) => {
    uni.request({
      url,
      method,
      ...(body !== undefined ? { data: body as UniApp.RequestOptions['data'] } : {}),
      header,
      success: (res) => {
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(parseBody<T>(res.data))
        } else if (res.statusCode === 401 && !CREDENTIAL_ENDPOINTS.has(path)) {
          // JWT expired / invalid → clear token and notify (login page handles nav)
          emitUnauthorized()
          reject(new BridgeError('未登录或登录已过期'))
        } else {
          reject(new BridgeError(extractError(res.data, `请求失败 (${res.statusCode})`), { statusCode: res.statusCode }))
        }
      },
      fail: (err) => {
        const msg = err && typeof err === 'object' && typeof (err as { errMsg?: unknown }).errMsg === 'string' ? (err as { errMsg: string }).errMsg : ''
        reject(new BridgeError(`网络错误：${msg || '请求失败'}`, { networkError: true }))
      },
    })
  })
}

export interface UploadResult {
  ok: boolean
  error?: string
  id?: string
  name?: string
}

/** multipart upload (field `file`) with the same auth/401 handling as request(). */
function uploadFile(path: string, filePath: string): Promise<UploadResult> {
  const base = getBaseUrl()
  if (!base) {
    return Promise.reject(new BridgeError('Bridge: 未配置后端地址 — 小程序/App 需设置 VITE_API_BASE 为绝对 URL，H5 默认同源 /api'))
  }
  const url = joinApiUrl(base, path)
  const header: Record<string, string> = {}
  const token = getToken()
  if (token) header.Authorization = `Bearer ${token}`
  return new Promise<UploadResult>((resolve, reject) => {
    uni.uploadFile({
      url,
      filePath,
      name: 'file',
      header,
      success: (res) => {
        const data = parseBody<UploadResult>(res.data)
        if (res.statusCode >= 200 && res.statusCode < 300) {
          resolve(data && typeof data === 'object' ? data : { ok: true })
        } else if (res.statusCode === 401) {
          emitUnauthorized()
          reject(new BridgeError('未登录或登录已过期'))
        } else {
          reject(new BridgeError(extractError(res.data, `上传失败 (${res.statusCode})`)))
        }
      },
      fail: (err) => {
        const msg = err && typeof err === 'object' && typeof (err as { errMsg?: unknown }).errMsg === 'string' ? (err as { errMsg: string }).errMsg : ''
        reject(new BridgeError(`网络错误：${msg || '上传失败'}`))
      },
    })
  })
}

export class PlatformBridge {
  readonly platform: Platform = getPlatform()

  private readonly ws: WSService

  constructor(ws?: WSService) {
    this.ws = ws ?? new WSService()
  }

  /** Explicit WS open (preconnect / warm-up). Idempotent. */
  connectWs(): Promise<void> {
    return this.ws.connect()
  }

  // ── Auth ─────────────────────────────────────────────────────────────────

  async login(params: { username: string; password: string }): Promise<AuthResult> {
    const result = await request<AuthResult>('POST', '/api/auth/login', params)
    if (!result || typeof result.token !== 'string' || !result.token) {
      throw new BridgeError('登录响应异常：缺少 token')
    }
    setToken(result.token)
    return result
  }

  async register(params: { username: string; password: string }): Promise<AuthResult> {
    const result = await request<AuthResult>('POST', '/api/auth/register', params)
    if (!result || typeof result.token !== 'string' || !result.token) {
      throw new BridgeError('注册响应异常：缺少 token')
    }
    setToken(result.token)
    return result
  }

  async logout(): Promise<void> {
    clearToken()
    this.ws.close()
  }

  me(): Promise<{ user: BridgeUser }> {
    return request<{ user: BridgeUser }>('GET', '/api/auth/me')
  }

  // ── Settings ─────────────────────────────────────────────────────────────

  getSettings(): Promise<AppSettings> {
    return request<AppSettings>('GET', '/api/settings')
  }

  setSettings(settings: AppSettings): Promise<{ ok: true }> {
    return request<{ ok: true }>('PUT', '/api/settings', settings)
  }

  // ── Stories ──────────────────────────────────────────────────────────────

  listStories(): Promise<{ name: string; id: string }[]> {
    return request<{ name: string; id: string }[]>('GET', '/api/stories')
  }

  importStory(filePath?: string): Promise<UploadResult> {
    if (!filePath) return Promise.resolve({ ok: false, error: 'no file selected' })
    return uploadFile('/api/stories/upload', filePath)
  }

  async deleteStory(id: string): Promise<void> {
    await request<{ ok: boolean }>('DELETE', `/api/stories/${encodeURIComponent(id)}`)
  }

  // ── AI ───────────────────────────────────────────────────────────────────

  aiChat(params: {
    messages: { role: string; content: string }[]
    temperature?: number
    maxTokens?: number
    stream?: boolean
  }): Promise<{ stream: boolean; content?: string; chunks?: string[] }> {
    return request('POST', '/api/ai/chat', params)
  }

  aiListModels(params: { purpose?: 'chat' | 'embeddings' } = {}): Promise<{ value: string; label: string }[]> {
    const purpose = params.purpose ?? 'chat'
    return request('GET', `/api/ai/models?purpose=${encodeURIComponent(purpose)}`)
  }

  // ── Rooms（Phase B3，多人联机）──────────────────────────────────────────
  roomCreate(storyId?: string): Promise<{ ok: boolean; roomId: string; inviteCode: string; ownerId: number; ownerName: string }> {
    return request('POST', '/api/rooms', { ...(storyId ? { storyId } : {}) })
  }
  roomList(): Promise<RoomListItem[]> {
    return request<RoomListItem[]>('GET', '/api/rooms')
  }
  roomJoin(inviteCode: string, options?: { role?: JoinRoomRole }): Promise<{ ok: boolean; roomId: string; role?: RoomMemberRole; phase?: RoomPhase }> {
    return request('POST', '/api/rooms/join', { inviteCode, ...(options?.role ? { role: options.role } : {}) })
  }
  roomDetail(roomId: string): Promise<RoomDetail> {
    return request<RoomDetail>('GET', `/api/rooms/${encodeURIComponent(roomId)}`)
  }

  roomHistory(roomId: string, before: string | null, limit?: number): Promise<RoomHistoryPage> {
    const params: string[] = []
    if (before !== null) params.push(`before=${encodeURIComponent(before)}`)
    if (limit !== undefined) params.push(`limit=${encodeURIComponent(String(limit))}`)
    const query = params.length > 0 ? `?${params.join('&')}` : ''
    return request('GET', `/api/rooms/${encodeURIComponent(roomId)}/history${query}`)
  }
  roomStart(roomId: string, storyId: string): Promise<{ ok: boolean }> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/start`, { storyId })
  }
  listStoryPage(cursor?: string): Promise<StoryCatalogPage> {
    const query = cursor ? `limit=50&cursor=${encodeURIComponent(cursor)}` : 'limit=50'
    return request<StoryCatalogPage>('GET', `/api/stories?${query}`)
  }

  prepareStory(id: string, operationId: string): Promise<StoryPreparationStatus> {
    return request('POST', `/api/stories/${encodeURIComponent(id)}/preparation`, { operationId })
  }

  retryStoryPreparation(id: string, jobId: string, operationId: string): Promise<StoryPreparationStatus> {
    return request('POST', `/api/stories/${encodeURIComponent(id)}/preparation/${encodeURIComponent(jobId)}/retry`, { operationId })
  }

  cancelStoryPreparation(id: string, jobId: string): Promise<StoryPreparationStatus> {
    return request('POST', `/api/stories/${encodeURIComponent(id)}/preparation/${encodeURIComponent(jobId)}/cancel`)
  }

  readStoryPreparation(id: string): Promise<StoryPreparationStatus> {
    return request('GET', `/api/stories/${encodeURIComponent(id)}/preparation`)
  }

  readStory(id: string, preview = false): Promise<{ name: string; content: string; truncated?: boolean }> {
    return request('GET', `/api/stories/${encodeURIComponent(id)}${preview ? '?preview=1' : ''}`)
  }

  /** B6 房主控制：修改回合窗口（0..60000，0=严格排队）。 */
  roomSetTurnWindow(roomId: string, turnWindowMs: number): Promise<{ ok: boolean; turnWindowMs?: number }> {
    return request('PUT', `/api/rooms/${encodeURIComponent(roomId)}/settings`, { turnWindowMs })
  }
  roomBindCharacter(roomId: string, characterId: string): Promise<{ ok: boolean }> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/character`, { characterId })
  }
  roomDelete(roomId: string): Promise<{ ok: boolean }> {
    return request('DELETE', `/api/rooms/${encodeURIComponent(roomId)}`)
  }
  /** ADR-0005 等待室治理：成员就绪/取消（软信号）。 */
  roomSetReady(roomId: string, ready: boolean): Promise<{ ok: boolean }> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/ready`, { ready })
  }
  /** ADR-0005 等待室治理：成员主动离开（owner 离开 → 转让/解散）。 */
  roomLeave(roomId: string): Promise<{ ok: boolean }> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/leave`)
  }
  /** ADR-0005 等待室治理：房主踢出成员。 */
  roomKickMember(roomId: string, userId: number): Promise<{ ok: boolean }> {
    return request('DELETE', `/api/rooms/${encodeURIComponent(roomId)}/members/${userId}`)
  }
  /** ADR-0005 等待室治理：房主主动转让（userId → 新 owner）。 */
  roomTransfer(roomId: string, userId: number): Promise<{ ok: boolean }> {
    return request('POST', `/api/rooms/${encodeURIComponent(roomId)}/transfer`, { userId })
  }
  /** ADR-0002 单人开局一体动作：服务端落角色卡 + 建 solo 房 + 绑卡 + start。 */
  roomCreateSolo(params: { storyId: string; name: string; sheet: unknown }): Promise<{ ok: boolean; roomId: string; inviteCode: string; characterId: string }> {
    return request('POST', '/api/rooms/solo', params)
  }
  /** 单人局列表（默认未结束；includeEnded=true 时含已完结存档）。 */
  roomListSolo(options?: { includeEnded?: boolean }): Promise<SoloRoomListItem[]> {
    const query = options?.includeEnded ? '?includeEnded=1' : ''
    return request<SoloRoomListItem[]>('GET', `/api/rooms/solo${query}`)
  }
  /** 房间 WS 帧：订阅（返回取消函数）。 */
  onRoomFrame(handler: (frame: RoomServerFrame) => void): () => void {
    return this.ws.onRoomFrame(handler)
  }
  onStoryProgress(handler: (progress: StoryOperationProgress) => void): () => void {
    return this.ws.onStoryProgress(handler)
  }
  /** 断线自动重连通知（roomStore 重新订阅房间）。返回取消函数。 */
  onReconnect(handler: () => void): () => void {
    return this.ws.onReconnect(handler)
  }
  /** 房间 WS 帧：发送（join/leave/sync/action）。 */
  sendRoomFrame(type: 'room:join' | 'room:leave' | 'room:sync' | 'room:action', body: Record<string, unknown>): void {
    this.ws.sendRoomFrame(type, body)
  }

  // ── Characters（Phase B4，角色卡持久化）───────────────────────────────
  characterCreate(name: string, sheet: unknown): Promise<{ ok: boolean; id: string; name: string }> {
    return request('POST', '/api/characters', { name, sheet })
  }
  characterList(): Promise<CharacterListItem[]> {
    return request<CharacterListItem[]>('GET', '/api/characters')
  }

  // ── RAG ──────────────────────────────────────────────────────────────────

  ragHealth(): Promise<{ status: string; service: string }> {
    return request('GET', '/api/rag/health')
  }

  ragTestEmbedding(): Promise<{ ok: boolean; vectorLength?: number; error?: string }> {
    return request('POST', '/api/rag/test-embedding')
  }

  ragIndex(params: RAGIndexParams): Promise<{ ok: boolean; indexed: number; warning?: string; error?: string }> {
    return request('POST', '/api/rag/index', params)
  }

  ragDelete(scriptId: string): Promise<{ ok: boolean; deleted: number }> {
    return request('DELETE', `/api/rag/index/${encodeURIComponent(scriptId)}`)
  }

  ragQuery(params: RAGQueryParams): Promise<{ chunks: { content: string; metadata: Record<string, string>; distance: number }[] }> {
    return request('POST', '/api/rag/query', params)
  }

  ragContext(params: RAGContextParams): Promise<{ context: string; chunkCount?: number }> {
    return request('POST', '/api/rag/context', params)
  }

  ragListStories(): Promise<IndexedStory[]> {
    return request<IndexedStory[]>('GET', '/api/rag/stories')
  }

  ragListStoryPage(cursor?: string): Promise<IndexedStoryPage> {
    const query = cursor ? `limit=50&cursor=${encodeURIComponent(cursor)}` : 'limit=50'
    return request<IndexedStoryPage>('GET', `/api/rag/stories?${query}`)
  }


  dossierList(): Promise<StoryDossierSummary[]> {
    return request<StoryDossierSummary[]>('GET', '/api/dossier')
  }

  dossierGenerate(scriptId: string, operationId?: string): Promise<StoryDossierGenerateResult> {
    return request<StoryDossierGenerateResult>('POST', `/api/dossier/${encodeURIComponent(scriptId)}/generate`, operationId ? { operationId } : {})
  }

  ragGetIndex(params: { scriptId: string }): Promise<RagGetIndexResult> {
    return request<RagGetIndexResult>('GET', `/api/rag/index/${encodeURIComponent(params.scriptId)}`)
  }
}
