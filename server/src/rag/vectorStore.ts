/**
 * Pure JS Vector Store — TF-IDF + Cosine Similarity
 *
 * Replaces Python rag-service entirely. No external dependencies.
 * Designed for TRPG script chunks (Chinese + English text).
 *
 * Persistence: one UUID-named JSON file per (userId, scriptId) under
 * RAG_DATA_DIR/<userId>/rag_index/. The external script id stays in the JSON
 * payload and is resolved by scanning stored metadata, never interpolated into
 * a filesystem path.
 *
 * Migrated from original/ai-trpg-web/electron/rag/vectorStore.mjs.
 * Adjustments (task-4-brief decision 1): data is isolated per user — every
 * function takes `userId` first; files live under RAG_DATA_DIR/<userId>/;
 * the in-memory cache is keyed `userId:scriptId`. All algorithms (TF-IDF
 * weights, cosine similarity, candidate-selection anti-spoiler policy) are
 * migrated line-for-line.
 */
import fs from 'node:fs'
import path from 'node:path'
import { assertPathInDir } from '../utils/pathSafety.js'
import { createJsonArtifactPath, isInternalJsonArtifactPath, replaceJsonArtifactSync } from '../utils/jsonArtifact.js'
import { findStoryArtifacts, forgetStoryArtifact, rememberStoryArtifact, storyArtifactDirectory } from '../services/storyArtifacts.js'
import { BoundedCache } from '../utils/boundedCache.js'

/* ------------------------------------------------------------------ */
/*  Persistence helpers                                                */
/* ------------------------------------------------------------------ */

function getIndexDir(userId: number): string {
  return storyArtifactDirectory('index', userId)
}

function ensureDir(dir: string): void {
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
}

function loadIndex(userId: number, scriptId: string): { data: StoredIndex; bytes: number } | null {
  const [p] = findStoryArtifacts('index', userId, scriptId)
  if (!p) return null
  try {
    const raw = fs.readFileSync(p, 'utf-8')
    const data = JSON.parse(raw) as StoredIndex
    return data?.scriptId === scriptId ? { data, bytes: Buffer.byteLength(raw) } : null
  } catch {
    return null
  }
}

function saveIndex(userId: number, idx: LoadedIndex): number {
  const dir = getIndexDir(userId)
  ensureDir(dir)
  const existing = findStoryArtifacts('index', userId, idx.scriptId)
  const current = existing.find(isInternalJsonArtifactPath)
  const target = current ?? createJsonArtifactPath(dir)
  const json = JSON.stringify(serializeIndex(idx))
  replaceJsonArtifactSync(target, json)

  // Re-indexing migrates legacy `<scriptId>.json` files to a UUID name and
  // removes duplicate artifacts for the same external id.
  for (const oldPath of existing) {
    if (oldPath !== target && fs.existsSync(oldPath)) fs.unlinkSync(oldPath)
  }
  rememberStoryArtifact('index', userId, idx.scriptId, target)
  return Buffer.byteLength(json)
}

function deleteIndexFile(userId: number, scriptId: string): boolean {
  const paths = findStoryArtifacts('index', userId, scriptId)
  for (const filePath of paths) {
    if (fs.existsSync(filePath)) fs.unlinkSync(filePath)
  }
  forgetStoryArtifact('index', userId, scriptId)
  return paths.length > 0
}

/* ------------------------------------------------------------------ */
/*  Tokenization: character n-grams for Chinese + word tokens          */
/* ------------------------------------------------------------------ */

const STOP_CHARS = new Set('，。！？、；：\u201C\u201D\u2018\u2019【】（）《》「」\n\r\t .,!?;:()[]{}\"\'/\\|-_=+*&#@%^~`')

function tokenize(text: string): Map<string, number> {
  const tokens = new Map<string, number>()
  function inc(t: string): void {
    tokens.set(t, (tokens.get(t) || 0) + 1)
  }

  const chars: string[] = []
  for (let ci = 0; ci < text.length; ci++) {
    const ch = text[ci] as string
    if (!STOP_CHARS.has(ch)) chars.push(ch.toLowerCase())
  }

  for (let i = 0; i < chars.length; i++) {
    const c = chars[i] as string
    inc(c)
    if (i + 1 < chars.length) inc(c + (chars[i + 1] as string))
    if (i + 2 < chars.length) inc(c + (chars[i + 1] as string) + (chars[i + 2] as string))
  }

  const words = text.toLowerCase().match(/[a-z]{2,}/g)
  if (words) {
    for (let wi = 0; wi < words.length; wi++) inc(words[wi] as string)
  }

  return tokens
}

/* ------------------------------------------------------------------ */
/*  TF-IDF computation                                                 */
/* ------------------------------------------------------------------ */

function buildIdfFromDocs(docs: IndexDoc[]): Map<string, number> {
  const N = docs.length
  const df = new Map<string, number>()
  for (let di = 0; di < docs.length; di++) {
    const doc = docs[di] as IndexDoc
    const seen = new Set<string>()
    const tfEntries = Array.from(doc.tf.entries())
    for (let ti = 0; ti < tfEntries.length; ti++) {
      const term = tfEntries[ti]![0]
      if (!seen.has(term)) {
        df.set(term, (df.get(term) || 0) + 1)
        seen.add(term)
      }
    }
  }
  const idf = new Map<string, number>()
  const dfEntries = Array.from(df.entries())
  for (let ii = 0; ii < dfEntries.length; ii++) {
    const t = dfEntries[ii]![0]
    const count = dfEntries[ii]![1]
    idf.set(t, Math.log((N + 1) / (count + 1)) + 1)
  }
  return idf
}

function tfidfVector(tf: Map<string, number>, idf: Map<string, number>): Map<string, number> {
  const vec = new Map<string, number>()
  let norm = 0
  const entries = Array.from(tf.entries())
  for (let i = 0; i < entries.length; i++) {
    const term = entries[i]![0]
    const freq = entries[i]![1]
    const w = freq * (idf.get(term) || 1)
    vec.set(term, w)
    norm += w * w
  }
  norm = Math.sqrt(norm) || 1
  const vecEntries = Array.from(vec.entries())
  for (let j = 0; j < vecEntries.length; j++) {
    vec.set(vecEntries[j]![0], (vecEntries[j]![1] as number) / norm)
  }
  return vec
}

function cosineSimilarity(a: Map<string, number>, b: Map<string, number>): number {
  let dot = 0
  const entries = Array.from(a.entries())
  for (let i = 0; i < entries.length; i++) {
    const wB = b.get(entries[i]![0])
    if (wB !== undefined) dot += entries[i]![1] * wB
  }
  return dot
}

/** Cosine similarity for dense vectors (number[]). Returns 0 if lengths differ or empty. */
function cosineSimilarityArray(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0
  let dot = 0
  let normA = 0
  let normB = 0
  for (let i = 0; i < a.length; i++) {
    dot += (a[i] as number) * (b[i] as number)
    normA += (a[i] as number) * (a[i] as number)
    normB += (b[i] as number) * (b[i] as number)
  }
  const norm = Math.sqrt(normA) * Math.sqrt(normB)
  return norm > 0 ? dot / norm : 0
}

/** Keep dense and lexical scores on the same [0, 1] relevance scale. */
function normalizeDenseSimilarity(value: number): number {
  if (!Number.isFinite(value)) return 0
  return Math.max(0, Math.min(1, (value + 1) / 2))
}

const DENSE_SCORE_WEIGHT = 0.7
const TFIDF_SCORE_WEIGHT = 0.3

/* ------------------------------------------------------------------ */
/*  Types (on-disk + in-memory index)                                  */
/* ------------------------------------------------------------------ */

export interface RAGChunkInput {
  id: string
  content: string
  type?: string
  metadata?: Record<string, unknown>
}

export interface StoryMeta {
  name?: string
}

interface IndexDoc {
  id: string
  content: string
  type: string
  metadata: Record<string, unknown>
  tf: Map<string, number>
  tfidf: Map<string, number>
  vector?: number[]
}

interface StoredIndexDoc {
  id: string
  content: string
  type: string
  metadata: Record<string, unknown>
  tf: [string, number][]
  tfidf: [string, number][]
  vector?: number[]
}

export interface StoredIndex {
  scriptId: string
  storyName: string
  indexedAt: number
  chunkCount: number
  docs: StoredIndexDoc[]
  idf: [string, number][]
}

/** Validate the persisted shape produced by serializeIndex before shared use. */
export function isHydratableStoredIndex(index: StoredIndex | null | undefined): index is StoredIndex {
  const text = (value: unknown) => typeof value === 'string' && value.trim().length > 0
  const weights = (value: unknown) => Array.isArray(value) && value.every((entry: unknown) =>
    Array.isArray(entry) && entry.length === 2 && text(entry[0]) && Number.isFinite(entry[1]),
  )
  return !!index && text(index.scriptId) && text(index.storyName)
    && Number.isSafeInteger(index.indexedAt) && index.indexedAt > 0
    && Array.isArray(index.docs) && index.docs.length > 0 && index.docs.length === index.chunkCount
    && weights(index.idf)
    && index.docs.every((doc) => !!doc && text(doc.id) && text(doc.type) && text(doc.content)
      && !!doc.metadata && typeof doc.metadata === 'object' && !Array.isArray(doc.metadata)
      && weights(doc.tf) && weights(doc.tfidf)
      && (doc.vector === undefined || (Array.isArray(doc.vector) && doc.vector.length > 0 && doc.vector.every(Number.isFinite))))
}

interface LoadedIndex {
  scriptId: string
  storyName: string
  indexedAt: number
  chunkCount: number
  docs: IndexDoc[]
  idf: Map<string, number>
}

/* ------------------------------------------------------------------ */
/*  In-memory index (per-user, per-script)                             */
/* ------------------------------------------------------------------ */

const memoryCache = new BoundedCache<LoadedIndex>(64 * 1024 * 1024)

export function invalidateIndexCache(userId: number, scriptId: string): void {
  memoryCache.delete(cacheKey(userId, scriptId))
}

function cacheKey(userId: number, scriptId: string): string {
  return `${userId}:${scriptId}`
}

function getOrLoadIndex(userId: number, scriptId: string): LoadedIndex | null {
  const key = cacheKey(userId, scriptId)
  const cached = memoryCache.get(key)
  if (cached) return cached
  const file = loadIndex(userId, scriptId)
  if (file) {
    const saved = file.data
    const loaded = hydrateIndex(saved)
    memoryCache.set(key, loaded, file.bytes)
    return loaded
  }
  return null
}

function hydrateIndex(saved: StoredIndex): LoadedIndex {
  return {
    scriptId: saved.scriptId,
    storyName: saved.storyName,
    indexedAt: saved.indexedAt,
    chunkCount: saved.chunkCount,
    docs: saved.docs.map((doc) => ({ ...doc, tf: new Map(doc.tf), tfidf: new Map(doc.tfidf) })),
    idf: new Map(saved.idf),
  }
}

const preparedIndexes = new WeakMap<StoredIndex, LoadedIndex>()

function getPreparedIndex(index: StoredIndex): LoadedIndex {
  const cached = preparedIndexes.get(index)
  if (cached) return cached
  const loaded = hydrateIndex(index)
  preparedIndexes.set(index, loaded)
  return loaded
}

function serializeIndex(idx: LoadedIndex): StoredIndex {
  return {
    scriptId: idx.scriptId,
    storyName: idx.storyName,
    indexedAt: idx.indexedAt,
    chunkCount: idx.chunkCount,
    docs: idx.docs.map(function (d) {
      const out: StoredIndexDoc = {
        id: d.id,
        content: d.content,
        type: d.type,
        metadata: d.metadata,
        tf: Array.from(d.tf.entries()),
        tfidf: Array.from(d.tfidf.entries()),
      }
      if (Array.isArray(d.vector)) out.vector = d.vector
      return out
    }),
    idf: Array.from(idx.idf.entries()),
  }
}

/* ------------------------------------------------------------------ */
/*  Public API                                                         */
/* ------------------------------------------------------------------ */

/**
 * Index a batch of chunks for a story/script.
 * If options.getEmbedding (async (text) => number[]) is provided, computes and stores dense vectors per chunk (TF-IDF kept as fallback).
 */
export async function indexChunks(
  userId: number,
  storyId: string,
  chunks: RAGChunkInput[],
  storyMeta: StoryMeta | undefined,
  options: {
    getEmbedding?: (text: string) => Promise<number[]>
    onChunkProgress?: (progress: { completed: number; total: number; embeddingFailures: number }) => void
    persistIndex?: (index: StoredIndex) => void | Promise<void>
  } | undefined,
): Promise<{ ok: boolean; indexed: number }> {
  if (!chunks || !chunks.length) return { ok: true, indexed: 0 }

  const docs: IndexDoc[] = chunks.map(function (c) {
    const tf = tokenize(c.content || '')
    return {
      id: c.id,
      content: c.content,
      type: c.type || 'unknown',
      metadata: normalizeMetadata(c.metadata || {}, storyId),
      tf: tf,
      tfidf: new Map(),
      vector: undefined,
    }
  })

  const idf = buildIdfFromDocs(docs)
  for (let i = 0; i < docs.length; i++) {
    ;(docs[i] as IndexDoc).tfidf = tfidfVector((docs[i] as IndexDoc).tf, idf)
  }

  const getEmbedding = options && typeof options.getEmbedding === 'function' ? options.getEmbedding : null
  let embeddingFailures = 0
  if (getEmbedding) {
    for (let j = 0; j < docs.length; j++) {
      try {
        ;(docs[j] as IndexDoc).vector = await getEmbedding((docs[j] as IndexDoc).content || '')
      } catch {
        // leave vector undefined; query will use TF-IDF for this doc
        embeddingFailures++
      }
      options?.onChunkProgress?.({ completed: j + 1, total: docs.length, embeddingFailures })
    }
  } else {
    for (let j = 0; j < docs.length; j++) {
      options?.onChunkProgress?.({ completed: j + 1, total: docs.length, embeddingFailures })
    }
  }

  const storyName = (storyMeta && storyMeta.name) ? storyMeta.name : storyId
  const idx: LoadedIndex = {
    scriptId: storyId,
    storyName: storyName,
    indexedAt: Date.now(),
    chunkCount: docs.length,
    docs: docs,
    idf: idf,
  }
  if (options?.persistIndex) await options.persistIndex(serializeIndex(idx))
  else {
    const bytes = saveIndex(userId, idx)
    memoryCache.set(cacheKey(userId, storyId), idx, bytes)
  }

  return { ok: true, indexed: docs.length }
}

/**
 * List all indexed stories for a user (reads metadata only).
 */
export function listIndexedStories(userId: number, storyId?: string): { storyId: string; name: string; chunkCount: number; indexedAt: number }[] {
  const dir = getIndexDir(userId)
  if (!fs.existsSync(dir)) return []
  const files = storyId === undefined
    ? fs.readdirSync(dir).filter((file) => file.endsWith('.json'))
    : findStoryArtifacts('index', userId, storyId).map((file) => path.basename(file))
  const results: { storyId: string; name: string; chunkCount: number; indexedAt: number }[] = []
  for (let i = 0; i < files.length; i++) {
    try {
      const filePath = assertPathInDir(dir, path.join(dir, files[i] as string), 'RAG index file')
      const raw = fs.readFileSync(filePath, 'utf-8')
      const data = JSON.parse(raw) as StoredIndex
      if (!data.scriptId || (storyId !== undefined && data.scriptId !== storyId)) continue
      const docsLen = (data.docs && data.docs.length) ? data.docs.length : 0
      results.push({
        storyId: data.scriptId,
        name: data.storyName || data.scriptId,
        chunkCount: docsLen,
        indexedAt: data.indexedAt || 0,
      })
    } catch {
      /* skip corrupt files */
    }
  }
  return results
}

/**
 * Delete all chunks for a script.
 */
export function deleteChunks(userId: number, scriptId: string): { ok: boolean; deleted: number } {
  const idx = getOrLoadIndex(userId, scriptId)
  const count = (idx && idx.docs && idx.docs.length) ? idx.docs.length : 0
  memoryCache.delete(cacheKey(userId, scriptId))
  deleteIndexFile(userId, scriptId)
  return { ok: true, deleted: count }
}

/**
 * Query for the top-K most relevant chunks.
 * Uses TF-IDF as the always-available baseline. When a query embedding and a
 * document embedding are both available, their normalized dense score is
 * fused with TF-IDF; documents missing an embedding keep their lexical score.
 * This makes MOCK_AI and partial embedding failures useful instead of turning
 * retrieval into an empty result set.
 */
export async function queryChunks(params: {
  userId: number
  query: string
  scriptId?: string
  sceneId?: string
  type?: string
  topK?: number
  getEmbedding?: (text: string) => Promise<number[]>
  preparedIndex?: StoredIndex
  requireIndex?: boolean
}): Promise<{ chunks: { id: string; content: string; metadata: Record<string, unknown>; type: string; distance: number }[] }> {
  const query = params.query
  const userId = params.userId
  const scriptId = params.scriptId
  const sceneId = params.sceneId
  const type = params.type
  const topK = params.topK || 5
  const getEmbedding = params.getEmbedding

  if (!scriptId) return { chunks: [] }
  const idx = params.preparedIndex
    ? getPreparedIndex(params.preparedIndex)
    : getOrLoadIndex(userId, scriptId)
  if (!idx || idx.scriptId !== scriptId || !idx.docs.length) {
    if (params.requireIndex) throw new Error('story-index-unavailable')
    return { chunks: [] }
  }

  const queryTfidf = tfidfVector(tokenize(query || ''), idx.idf)
  let queryVector: number[] | null = null
  if (typeof getEmbedding === 'function') {
    try {
      queryVector = await getEmbedding(query || '')
    } catch {
      queryVector = null
    }
  }
  const hasQueryVector = Array.isArray(queryVector) && queryVector.length > 0

  // Candidate selection policy (anti-spoiler):
  // - If sceneId is provided, NEVER fall back to chunks from other scenes.
  // - Prefer in-scene chunks; if none exist, use "global" chunks that have no scene_id.
  // - type is a soft filter: if it would make results empty, ignore it (within the same base candidates).
  let baseCandidates = idx.docs
  if (sceneId) {
    const inScene = idx.docs.filter(function (d) {
      const meta = d.metadata || {}
      return meta.scene_id === sceneId || meta.sceneId === sceneId
    })
    const global = idx.docs.filter(function (d) {
      const meta = d.metadata || {}
      return !meta.scene_id && !meta.sceneId
    })
    baseCandidates = inScene.length > 0 ? inScene : global
  }

  let candidates = baseCandidates
  if (type) {
    const typed = baseCandidates.filter(function (d) { return d.type === type })
    if (typed.length > 0) candidates = typed
  }

  if (!candidates || candidates.length === 0) return { chunks: [] }

  const scored = candidates.map(function (doc) {
    const lexicalScore = cosineSimilarity(queryTfidf, doc.tfidf)
    let score = lexicalScore
    if (hasQueryVector && Array.isArray(doc.vector) && doc.vector.length === queryVector!.length) {
      const denseScore = normalizeDenseSimilarity(cosineSimilarityArray(queryVector!, doc.vector))
      score = DENSE_SCORE_WEIGHT * denseScore + TFIDF_SCORE_WEIGHT * lexicalScore
    }
    return {
      id: doc.id,
      content: doc.content,
      metadata: doc.metadata,
      type: doc.type,
      distance: 1 - score,
    }
  })

  scored.sort(function (a, b) { return a.distance - b.distance })
  return { chunks: scored.slice(0, topK) }
}

/**
 * Health check - always available since this is in-process.
 */
export function checkHealth(userId: number): { status: string; service: string; indexedStoryCount: number } {
  const dir = getIndexDir(userId)
  let indexedStories: string[] = []
  try {
    if (fs.existsSync(dir)) {
      const files = fs.readdirSync(dir).filter(function (f) { return f.endsWith('.json') })
      indexedStories = files
    }
  } catch {
    indexedStories = []
  }
  return {
    status: 'ok',
    service: 'rag-embedded',
    indexedStoryCount: indexedStories.length,
  }
}

/**
 * Read the raw persisted index file for a user+script (or null).
 * Mirrors the direct fs reads in the original ragHandlers.cjs (rag:getIndex);
 * used by ragService.
 */
export function loadIndexFile(userId: number, scriptId: string): StoredIndex | null {
  return loadIndex(userId, scriptId)?.data ?? null
}

/* ------------------------------------------------------------------ */
/*  Helpers                                                            */
/* ------------------------------------------------------------------ */

function normalizeMetadata(meta: Record<string, unknown>, scriptId: string): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  const keys = Object.keys(meta)
  for (let i = 0; i < keys.length; i++) {
    out[keys[i] as string] = meta[keys[i] as string]
  }
  if (meta.scriptId) { out.script_id = meta.scriptId; delete out.scriptId }
  if (meta.sceneId) { out.scene_id = meta.sceneId; delete out.sceneId }
  if (meta.npcId) { out.npc_id = meta.npcId; delete out.npcId }
  if (!out.script_id) out.script_id = scriptId
  return out
}
