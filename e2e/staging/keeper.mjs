import { createHash } from 'node:crypto'
import { registerHooks } from 'node:module'
import { isMainThread } from 'node:worker_threads'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import { setTimeout as delay } from 'node:timers/promises'
import { keeperPressureMetrics, requestKeeper } from '../../server/src/services/kpAdmission.ts'
import { roomWorkerId } from '../../server/src/services/roomStorage.ts'
import { parseDrainNotice, requestGatewayDrain } from '../../server/src/ws/gatewayDrain.ts'
import {
  connectKeeperRelayFromEnv, keeperTransportMode, sendKeeperSignal, setKeeperSignalSink,
} from './fault-transport.mjs'

const loop = monitorEventLoopDelay({ resolution: 20 })
if (isMainThread) loop.enable()
const barriers = new Set()
const barrierMetadata = new Map()
let relayRole = null
let relayTransport = null
const CAUSAL_ACK_FIELDS = ['runId', 'actionId', 'replicaId', 'instanceId', 'challengeId', 'controllerEpoch']

const isRoomWorker = () => relayRole ? relayRole === 'room-worker' : process.env.ROOM_RUNTIME === 'worker'
const isGateway = () => relayRole ? relayRole === 'gateway' : process.env.ROOM_RUNTIME === 'gateway'
const isPlainObject = (value) =>
  value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype

function correlationOf(message) {
  const correlation = {}
  for (const name of ['requestId', 'operationId', 'actionId']) {
    if (typeof message?.[name] === 'string') correlation[name] = message[name]
  }
  return correlation
}

function directIpcAvailable() {
  return typeof process.send === 'function' && process.connected === true
}

function handleCausalChallenge(message) {
  if (message?.type !== 'lifecycle-causal-challenge') return false
  if (process.env.AIKP_TARGET_CAUSAL_ACK !== '1' || !directIpcAvailable()) return false
  if (!CAUSAL_ACK_FIELDS.every((field) => typeof message[field] === 'string' && message[field].length > 0)) return false
  const acknowledgement = { type: 'lifecycle-causal-ack' }
  for (const field of CAUSAL_ACK_FIELDS) acknowledgement[field] = message[field]
  try {
    process.send(acknowledgement, () => {})
  } catch {}
  return true
}

function matchesRelayIdentity(notice) {
  if (!relayTransport) return true
  const { identity } = relayTransport
  return notice.runId === identity.runId &&
    notice.deploymentSha === identity.revision &&
    notice.replicaId === identity.replicaId &&
    notice.instanceId === identity.instanceId
}

function handleDirectDrainNotice(message) {
  try {
    if (typeof message !== 'object' || message === null || !('notice' in message)) {
      return false
    }
    const typeDesc = Object.getOwnPropertyDescriptor(message, 'type')
    if (!typeDesc || !typeDesc.enumerable || !('value' in typeDesc) || typeDesc.value !== 'drain') {
      if (typeDesc && !('value' in typeDesc)) return true
      if (message.type === 'drain') return true
      return false
    }
    if (!isPlainObject(message) || !isGateway() || !directIpcAvailable()) return true
    const keys = Reflect.ownKeys(message)
    if (keys.length !== 2 || !keys.includes('type') || !keys.includes('notice')) return true
    const noticeDesc = Object.getOwnPropertyDescriptor(message, 'notice')
    if (!noticeDesc || !noticeDesc.enumerable || !('value' in noticeDesc)) return true
    const parsed = parseDrainNotice(noticeDesc.value)
    if (!parsed || !matchesRelayIdentity(parsed)) return true
    requestGatewayDrain(parsed)
    return true
  } catch {
    return true
  }
}

function handleDirectMessage(message) {
  if (handleDirectDrainNotice(message)) return
  if (handleCausalChallenge(message)) return
  handleControlMessage(message)
}

function handleControlMessage(message) {
  if (message === 'drain' || message?.type === 'drain') {
    if (typeof message === 'object' && message !== null && 'notice' in message) return
    process.emit('SIGTERM')
    return
  }
  if (message === 'sample' || message?.type === 'sample') {
    const sample = { type: 'sample', rss: process.memoryUsage.rss(), eventLoopP99Ms: loop.percentile(99) / 1e6 }
    if (isRoomWorker()) sample.keeper = keeperPressureMetrics('synthetic-fixture')
    if (message && typeof message === 'object' && typeof message.requestId === 'string') {
      sample.requestId = message.requestId
    }
    sendKeeperSignal(sample)
    return
  }
  if (message?.type === 'arm') {
    barriers.add(message.id)
    const metadata = correlationOf(message)
    if (Object.keys(metadata).length > 0) barrierMetadata.set(message.id, metadata)
    else barrierMetadata.delete(message.id)
    return
  }
  if (message?.type === 'disarm') {
    barriers.delete(message.id)
    barrierMetadata.delete(message.id)
    sendKeeperSignal({ type: 'disarmed', id: message.id, ...correlationOf(message) })
  }
}

if (isMainThread) {
  const mode = keeperTransportMode(process.env)
  if (mode === 'relay') {
    relayTransport = await connectKeeperRelayFromEnv(process.env, { unref: true })
    relayRole = relayTransport.identity.role
    setKeeperSignalSink((message) => relayTransport.send(message))
    relayTransport.onMessage((message) => handleControlMessage(message))
    if (process.env.AIKP_TARGET_CAUSAL_ACK === '1' && directIpcAvailable()) {
      process.on('message', (message) => {
        if (handleDirectDrainNotice(message)) return
        handleCausalChallenge(message)
      })
    }
    void relayTransport.closed.then(() => {
      if (!process.exitCode) process.emit('SIGTERM')
    })
  } else {
    if (process.env.AIKP_SYNTHETIC_CHILD !== '1' || process.env.MOCK_AI !== '1' || !process.send) {
      throw new Error('Synthetic preload requires the isolated staging harness')
    }
    setKeeperSignalSink((message) => process.send(message))
    process.on('message', handleDirectMessage)
  }
  if (isRoomWorker()) sendKeeperSignal({ type: 'worker-identity', roomWorkerId })
}

/** Keep worker admission and request retry logic real. Replace only the model's response and fault barrier. */
export async function runKpTurn(_userId, { messages }, turn) {
  const input = messages.findLast((message) => message.role === 'user')?.content ?? ''
  const ids = [...new Set(Array.from(input.matchAll(/\b(load-[\w-]+)\b/g), ([, id]) => id))]
  const active = ids.at(-1) ?? 'opening'
  const seed = process.env.AIKP_FIXTURE_SEED
  const bucket = createHash('sha256').update(seed + active).digest().readUInt32LE() % 100
  const plannedMs = bucket < 20 ? 40 : bucket < 60 ? 100 : bucket < 94 ? 300 : bucket < 99 ? 800 : 3000
  const execution = turn.execution
  let attempts = 0
  const work = async (signal) => {
    const started = performance.now()
    const injectLimit = active.startsWith('load-limit-') && ++attempts === 1
    const acknowledgedFault = ids.find((id) => id.startsWith('load-ack-') && barriers.has(id))
    try {
      if (acknowledgedFault) {
        barriers.delete(acknowledgedFault)
        const metadata = barrierMetadata.get(acknowledgedFault) ?? {}
        barrierMetadata.delete(acknowledgedFault)
        sendKeeperSignal({ type: 'fault', stage: 'ack', id: acknowledgedFault, ...metadata })
        await delay(120_000, undefined, { signal })
      }
      await delay(injectLimit ? 40 : plannedMs, undefined, { signal })
      if (injectLimit) {
        throw Object.assign(new Error('synthetic origin rate limit'), {
          status: 429, headers: { 'retry-after': '1' },
        })
      }
    } finally {
      if (!acknowledgedFault) {
        sendKeeperSignal({ type: 'provider', id: active, ms: performance.now() - started, rateLimit: injectLimit })
      }
    }
  }
  if (execution) await requestKeeper(execution, work)
  else await work()
  const effectAction = ids.find((id) => id.startsWith('load-effect-'))
  if (effectAction) {
    turn.mutatorFactory(turn.activeCharacterId).updateCharacterHP(-2)
    if (barriers.delete(effectAction)) {
      const metadata = barrierMetadata.get(effectAction) ?? {}
      barrierMetadata.delete(effectAction)
      sendKeeperSignal({ type: 'fault', stage: 'effect', id: effectAction, ...metadata })
      await delay(120_000, undefined, { signal: execution?.signal })
    }
  }
  turn.handlers.onEnd({ content: 'Synthetic Keeper: ' + ids.join(' '), displayMessages: [] })
}


/** Echo a deterministic, original-source-anchored extraction for synthetic preparation. */
export async function chatForRag(_userId, { messages, signal }) {
  signal?.throwIfAborted()
  const marker = '=== 剧本内容（本节）===\n'
  const prompt = messages.at(-1)?.content
  if (typeof prompt !== 'string' || !prompt.includes(marker)) throw new Error('Invalid synthetic dossier prompt')
  const raw = prompt.slice(prompt.indexOf(marker) + marker.length).trim()
  await delay(60, undefined, { signal })
  return { content: JSON.stringify({
    meta: { title: 'Synthetic Archive' },
    scenes: [{ id: 'archive', name: 'The archive', sceneText: raw, description: 'A library archive.' }],
    clues: [{ id: 'ledger', description: 'The ledger records the missing sailors.', location: 'The archive' }],
    npcs: [],
    truths: [{ id: 'records', title: 'The archived records', detail: 'Names are recorded in the ledger.', revealScene: 'The archive' }],
    endings: [],
  }) }
}

if (isMainThread) registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '../services/storyPreparationClaims.js' && context.parentURL?.endsWith('/workers/storyPreparation.ts')) {
      return { url: new URL('./preparation-ready.mjs', import.meta.url).href, shortCircuit: true }
    }
    if ((specifier === './kpTurnService.js' && context.parentURL?.endsWith('/roomService.ts')) ||
        (specifier === '../../services/aiService.js' && context.parentURL?.endsWith('/dossierGenerate.ts'))) {
      return { url: import.meta.url, shortCircuit: true }
    }
    return next(specifier, context)
  },
})
