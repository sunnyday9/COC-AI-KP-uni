import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SummarizePayload } from '../roomMemory.js'

interface CapturedMessage {
  role: string
  content: string
}

const state = vi.hoisted(() => ({
  prompts: [] as CapturedMessage[][],
  summaryInputs: [] as SummarizePayload[],
  turnCalls: 0,
  rejectNextSummary: false,
  rejectSummaryAt: 0,
}))

vi.mock('../kpTurnService.js', () => ({
  runKpTurn: vi.fn(async (
    _userId: number,
    body: { messages: CapturedMessage[] },
    turn: {
      handlers: {
        onEnd: (result: {
          content: string
          displayMessages: unknown[]
          toolCalls: unknown[]
          worldDeltas: { cluesAdded: unknown[] }
          characterSheet: null
        }) => void
      }
    },
  ) => {
    state.prompts.push(body.messages)
    state.turnCalls += 1
    const displayMessages = state.turnCalls === 8
      ? [{
          id: 'dice-important-result',
          timestamp: Date.now(),
          role: 'system',
          type: 'dice',
          content: '侦查检定：困难成功',
          result: { skill: '侦查', roll: 17, target: 65, outcome: '困难成功' },
        }]
      : []
    turn.handlers.onEnd({
      content: `守密人叙述 ${state.turnCalls}`,
      displayMessages,
      toolCalls: [],
      worldDeltas: { cluesAdded: [] },
      characterSheet: null,
    })
  }),
}))

vi.mock('../roomMemory.js', () => ({
  extractMemoryPoints: vi.fn(async () => []),
  summarizeLongTerm: vi.fn(async (_userId: number, payload: SummarizePayload) => {
    state.summaryInputs.push(payload)
    if (state.rejectNextSummary || state.summaryInputs.length === state.rejectSummaryAt) {
      state.rejectNextSummary = false
      throw new Error('summary service unavailable')
    }
    const checkpoint = `checkpoint-${state.summaryInputs.length}`
    return payload.currentSummary ? `${payload.currentSummary}\n${checkpoint}` : checkpoint
  }),
}))

vi.mock('../startGate.js', () => ({
  checkStartGate: vi.fn(async () => ({ ok: true })),
  sanitizeWorkflow: (workflow: unknown) => workflow === 'dossier' ? 'dossier' : 'rag',
}))

vi.mock('../turnKnowledge.js', () => ({
  assembleTurnKnowledge: vi.fn(async () => ({
    storyName: '长会话测试剧本',
    ragContext: '',
    sceneBlock: '',
    verifyBlock: '',
    supplement: '',
    wireInjectionText: '',
    terminalEndings: [],
  })),
  buildStoryLookup: vi.fn(() => undefined),
}))

import { RoomService, _clearRoomRegistryForTests, createSoloRoom, getOrCreateRoom, joinRoom } from '../roomService.js'
import { getDb } from '../../db/index.js'

const CONTEXT_BUDGET_CHARS = 320
const sheet = {
  playerName: 'Alice',
  occupationName: '侦探',
  attributes: { str: 50, con: 60, siz: 55, dex: 70, app: 50, int: 75, pow: 60, edu: 80, luck: 55 },
  skills: { 侦察: 65 },
  derived: { hp: 10, hpMax: 12, mp: 8, mpMax: 12, san: 55, sanMax: 60, damageBonus: '0', moveRate: 8 },
}

let userIdSequence = 36_000

function seedUser(username: string): number {
  const id = ++userIdSequence
  getDb().prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', ?)`).run(id, username, Date.now())
  return id
}

beforeEach(() => {
  state.prompts.length = 0
  state.summaryInputs.length = 0
  state.turnCalls = 0
  state.rejectNextSummary = false
  state.rejectSummaryAt = 0
  vi.stubEnv('MOCK_AI', '1')
  vi.stubEnv('ROOM_CONTEXT_BUDGET_CHARS', String(CONTEXT_BUDGET_CHARS))
})

afterEach(() => {
  _clearRoomRegistryForTests()
  vi.unstubAllEnvs()
})

async function createPlayingRoom(username: string) {
  const userId = seedUser(username)
  const created = await createSoloRoom(userId, {
    storyId: `story_${username}`,
    name: 'Alice',
    sheet,
  })
  if (!created.ok) throw new Error(created.message)
  const room = await joinRoom(created.roomId, userId, username)
  if (!room) throw new Error('expected room membership')
  await vi.waitFor(() => expect(state.turnCalls).toBe(1)) // Opening is the first KP call.
  return { userId, roomId: created.roomId, room }
}

function retainedConversationChars(messages: CapturedMessage[]): number {
  return messages.slice(1, -1).reduce((total, message) => total + message.content.length, 0)
}

describe('RoomService long-session context', () => {
  it('includes both speakers and character status even after more than 20 tool messages', async () => {
    const { room, userId } = await createPlayingRoom('context_summary_sources')
    const characterId = [...room.getCharacters().keys()][0]!
    room.patchCharacter(characterId, {
      derived: { ...sheet.derived, hp: 0, mp: 3, san: 24 },
      hasMajorWound: true, isDying: true, insanityState: 'indefinite',
    })
    const author = { userId, roleName: 'test' }
    room.appendMessage({ id: 'alice', timestamp: 1, role: 'player', playerName: 'Alice', content: '打开木箱' }, author)
    room.appendMessage({ id: 'bob', timestamp: 2, role: 'player', playerName: 'Bob', content: '找出地图' }, author)
    for (let index = 0; index < 24; index++) {
      room.appendMessage({ id: 'tool-' + index, timestamp: index + 3, role: 'system', content: '检定 ' + index }, author)
    }
    room.setScene('档案馆')
    await vi.waitFor(() => expect(room.snapshot().longTermSummary).toBe('checkpoint-1'))
    const [input] = state.summaryInputs
    expect.soft(input?.recentMessagesText).toContain('[Alice]: 打开木箱')
    expect.soft(input?.recentMessagesText).toContain('[Bob]: 找出地图')
    expect.soft(input?.recentToolResultsText).toContain('检定 0')
    expect.soft(input?.storyContextText).toContain('Alice')
    for (const value of ['HP 0/12', 'MP 3/12', 'SAN 24/60', '重伤', '濒死', 'indefinite']) {
      expect.soft(input?.storyContextText).toContain(value)
    }
  })

  it('resumes after the last committed summary chunk when the next chunk failed before restart', async () => {
    const { userId, roomId, room } = await createPlayingRoom('context_summary_resume')
    const author = { userId, roleName: 'Alice' }
    for (const [index, id] of ['first-chunk', 'second-chunk'].entries()) {
      room.appendMessage({ id, timestamp: index + 1, role: 'player', playerName: 'Alice', content: id + 'A'.repeat(6_500) }, author)
    }
    state.rejectSummaryAt = 2
    room.setScene('第一幕')
    await vi.waitFor(() => expect(state.summaryInputs).toHaveLength(2))
    expect(room.snapshot().longTermSummary).toBe('checkpoint-1')
    expect(state.summaryInputs[0]?.recentMessagesText).toContain('first-chunk')
    expect(state.summaryInputs[0]?.recentMessagesText).not.toContain('second-chunk')

    _clearRoomRegistryForTests()
    const restored = await getOrCreateRoom(roomId, userId, 'context_summary_resume')
    restored.setScene('第二幕')
    await vi.waitFor(() => expect(restored.snapshot().longTermSummary).toBe('checkpoint-1\ncheckpoint-3'))
    const source = state.summaryInputs.at(-1)?.recentMessagesText
    expect(source).toContain('second-chunk')
    expect(source).not.toContain('first-chunk')
    expect(state.summaryInputs.every(input => input.recentMessagesText.length <= 12_000)).toBe(true)
  })

  it('summarizes restored rooms with an invalid legacy character entry', async () => {
    const { userId, roomId, room } = await createPlayingRoom('context_summary_legacy')
    const snapshot = room.snapshot()
    _clearRoomRegistryForTests()
    getDb().prepare('UPDATE rooms SET state = ? WHERE room_id = ?')
      .run(JSON.stringify({ ...snapshot, characters: { ...snapshot.characters, legacy: null } }), roomId)

    const restored = await getOrCreateRoom(roomId, userId, 'context_summary_legacy')
    restored.setScene('旧档案室')
    await vi.waitFor(() => expect(restored.snapshot().longTermSummary).toBe('checkpoint-1'))
    expect(state.summaryInputs[0]?.storyContextText).toContain('Alice HP 10/12')
  })

  it.each([20, 40])('bounds prompts and restores compacted context after %i turns', async (turnCount) => {
    const { userId, roomId, room } = await createPlayingRoom(`context_${turnCount}`)
    room.setScene('旧图书馆')
    room.addClue('钥匙孔里的红色纤维')
    await vi.waitFor(() => expect(room.snapshot().longTermSummary).toContain('checkpoint-1'))

    for (let turn = 1; turn <= turnCount; turn += 1) {
      const expectedCalls = state.turnCalls + 1
      await room.submitPlayerChat(userId, `turn-${turn}-unique-marker ${'调查旧档案'.repeat(24)}`)
      await vi.waitFor(() => expect(state.turnCalls).toBe(expectedCalls))

      const prompt = state.prompts.at(-1)!
      expect(prompt.at(-1)?.content).toContain(`turn-${turn}-unique-marker`)
      expect(retainedConversationChars(prompt)).toBeLessThanOrEqual(CONTEXT_BUDGET_CHARS)
      if (turn % 10 === 0) {
        const expectedSummaries = 1 + turn / 10 // Initial scene summary plus periodic checkpoints.
        await vi.waitFor(() => expect(state.summaryInputs.length).toBe(expectedSummaries))
      }
    }

    const finalPrompt = state.prompts.at(-1)!
    expect(finalPrompt.slice(1, -1).some((message) => message.content.includes('turn-1-unique-marker'))).toBe(false)
    expect(state.summaryInputs.some((input) => input.recentToolResultsText?.includes('困难成功'))).toBe(true)

    const expectedSummary = room.snapshot().longTermSummary
    const fullTranscriptStillAvailable = room.snapshot().messages.some((message) => message.content.includes('turn-1-unique-marker'))
    expect(fullTranscriptStillAvailable).toBe(true)

    _clearRoomRegistryForTests()
    const restored = await getOrCreateRoom(roomId, userId, `context_${turnCount}`)
    expect(restored.snapshot().longTermSummary).toBe(expectedSummary)
    expect(restored.snapshot().contextBudgetChars).toBe(CONTEXT_BUDGET_CHARS)
    expect(restored.snapshot().scene).toBe('旧图书馆')
    expect(restored.snapshot().clues).toContainEqual(expect.objectContaining({ description: '钥匙孔里的红色纤维' }))
    expect(restored.getCharacters()).toHaveLength(1)
  })

  it('keeps a player turn successful when a scheduled summary fails', async () => {
    const { userId, room } = await createPlayingRoom('context_summary_failure')
    state.rejectNextSummary = true

    for (let turn = 1; turn <= 10; turn += 1) {
      const expectedCalls = state.turnCalls + 1
      await room.submitPlayerChat(userId, `failure-test-turn-${turn}`)
      await vi.waitFor(() => expect(state.turnCalls).toBe(expectedCalls))
    }

    expect(room.getMessages().filter((message) => message.role === 'player')).toHaveLength(10)
    expect(room.getMessages().some((message) => message.role === 'kp' && message.content.includes('守密人叙述 11'))).toBe(true)
    await vi.waitFor(() => expect(state.summaryInputs).toHaveLength(1))
    expect(room.snapshot().longTermSummary).toBe('')
  })
})
