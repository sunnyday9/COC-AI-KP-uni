import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../agent/kpGraph.js', () => ({
  invokeKPAgent: vi.fn(),
  createKPGraph: vi.fn(() => ({})),
}))
vi.mock('../kpAgentService.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../kpAgentService.js')>()
  return {
    ...actual,
    buildInvokeLLM: vi.fn(() => async () => ({ content: '' })),
    getSharedGraph: vi.fn(() => ({})),
  }
})
vi.mock('../settingsService.js', () => ({
  getAiConfig: vi.fn(() => ({ protocol: 'openai_chat' })),
  getAiSetupIssue: vi.fn(() => null),
  getSettings: vi.fn(() => ({ rag: { supplement: false } })),
}))
vi.mock('../roomMemory.js', () => ({
  extractMemoryPoints: vi.fn(async () => ['旧记忆']),
  summarizeLongTerm: vi.fn(async () => '摘要'),
}))
vi.mock('../../agent/scriptContext.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agent/scriptContext.js')>(),
  loadScriptContext: vi.fn(async () => scriptContext),
}))
vi.mock('../ragService.js', () => ({
  buildGetEmbeddingForUser: vi.fn(async () => null),
  listStories: vi.fn(() => [{ storyId: 'story_atom', name: '古宅', chunkCount: 1, indexedAt: 0 }]),
}))

import { invokeKPAgent } from '../../agent/kpGraph.js'
import type { ScriptContext } from '../../agent/scriptContext.js'
import { createCharacterMutatorFactory } from '../../rule-engine/characterMutators.js'
import { getDb } from '../../db/index.js'
import { runKpTurn, type KpTurnHandlers } from '../kpTurnService.js'
import { listWireSamplesForRoom } from '../wireSampleService.js'
import { createRoom, getOrCreateRoom, _clearRoomRegistryForTests } from '../roomService.js'
import { updateRoomStart } from '../roomStorage.js'
import type { COCCharacterSheet } from '../../../../shared/types/character.js'

const invokeKPAgentMock = vi.mocked(invokeKPAgent)

const makeSheet = (playerName = '甲'): COCCharacterSheet => ({
  playerName,
  occupationId: 'doctor',
  occupationName: '医生',
  attributes: { str: 50, con: 50, siz: 50, dex: 50, app: 50, int: 50, pow: 60, edu: 50, luck: 50 },
  skills: {},
  occupationSkillKeys: [],
  personalInterestKeys: [],
  derived: { hp: 10, hpMax: 10, mp: 12, mpMax: 12, san: 60, sanMax: 99 },
})

const scriptContext: ScriptContext = {
  scenes: [
    { id: 'library', name: '书房', clueIds: ['key'] },
    { id: 'basement', name: '地下室', clueIds: ['altar'] },
  ],
  clues: [
    { id: 'key', description: '铜钥匙' },
    { id: 'altar', description: '祭坛符号' },
  ],
  npcs: [],
}

let userIdSeq = 9800
function seedUser(username: string): number {
  const id = ++userIdSeq
  getDb().prepare(`INSERT OR IGNORE INTO users (id, username, password_hash, created_at) VALUES (?, ?, 'x', ?)`).run(id, username, Date.now())
  return id
}

beforeEach(() => {
  invokeKPAgentMock.mockReset()
  _clearRoomRegistryForTests()
})

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('PR-9 runKpTurn atomicity and guards', () => {
  it('C-5: updates currentSceneName and graphStoryContext after intra-turn scene and clue changes', async () => {
    invokeKPAgentMock
      .mockResolvedValueOnce({
        content: '你推开暗门走进地下室。',
        toolCalls: [{ id: 't1', name: 'transition_scene', arguments: JSON.stringify({ sceneName: '地下室' }) }],
      })
      .mockResolvedValueOnce({
        content: '你在石台上发现祭坛符号。',
        toolCalls: [{ id: 't2', name: 'grant_clue', arguments: JSON.stringify({ description: '祭坛符号', clueId: 'altar' }) }],
      })
      .mockResolvedValueOnce({ content: '调查完成。', toolCalls: [] })

    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    const onError = vi.fn<KpTurnHandlers['onError']>()
    const characters: Record<string, COCCharacterSheet> = { a: makeSheet() }

    await runKpTurn(
      1,
      {
        messages: [{ role: 'user', content: '前往地下室调查' }],
        storyContext: { scriptId: 's1', sceneId: '书房', sceneName: '书房', openClues: ['key'] },
      },
      {
        preparedScript: scriptContext,
        characters,
        activeCharacterId: 'a',
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        handlers: { onChunk: () => {}, onEnd, onError },
      },
    )

    expect(onError).not.toHaveBeenCalled()
    expect(onEnd).toHaveBeenCalledTimes(1)
    expect(onEnd.mock.calls[0][0].worldDeltas.sceneChanged).toBe('地下室')
    expect(onEnd.mock.calls[0][0].worldDeltas.cluesAdded).toEqual([{ description: '祭坛符号', clueId: 'altar' }])
    expect(invokeKPAgentMock.mock.calls[1][2]).toMatchObject({ sceneId: '地下室', sceneName: '地下室', openClues: ['key'] })
    expect(invokeKPAgentMock.mock.calls[2][2]).toMatchObject({ sceneId: '地下室', sceneName: '地下室', openClues: ['key', 'altar'] })
  })

  it('C-7: calls onError instead of onEnd with placeholder when graph fails mid-turn or immediately', async () => {
    invokeKPAgentMock
      .mockResolvedValueOnce({
        content: '石块砸中了你。',
        toolCalls: [{ id: 'hp1', name: 'adjust_hp', arguments: '{"delta":-3}' }],
      })
      .mockRejectedValueOnce(new Error('HTTP 500 boom'))

    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    const onError = vi.fn<KpTurnHandlers['onError']>()
    const characters: Record<string, COCCharacterSheet> = { a: makeSheet() }

    await runKpTurn(
      1,
      { messages: [{ role: 'user', content: '我走进走廊' }] },
      {
        characters,
        activeCharacterId: 'a',
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: (id) => (id ? characters[id] : null) }),
        sampling: { roomId: 'room_c7_mid', storyId: null, ragContext: '' },
        handlers: { onChunk: () => {}, onEnd, onError },
      },
    )

    expect(onError).toHaveBeenCalledTimes(1)
    expect(onEnd).not.toHaveBeenCalled()
    expect(listWireSamplesForRoom('room_c7_mid')).toHaveLength(0)

    invokeKPAgentMock.mockReset()
    invokeKPAgentMock.mockRejectedValueOnce(new Error('HTTP 502 boom'))
    const onEndImmediate = vi.fn<KpTurnHandlers['onEnd']>()
    const onErrorImmediate = vi.fn<KpTurnHandlers['onError']>()
    await runKpTurn(
      1,
      { messages: [{ role: 'user', content: '我环顾四周' }] },
      {
        characters: null,
        activeCharacterId: null,
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: () => null }),
        handlers: { onChunk: () => {}, onEnd: onEndImmediate, onError: onErrorImmediate },
      },
    )
    expect(onErrorImmediate).toHaveBeenCalledTimes(1)
    expect(onEndImmediate).not.toHaveBeenCalled()
  })

  it('C-7: RoomService discards uncommitted draft mutations, rolled-back dice messages, and kpMemory on mid-turn graph failure', async () => {
    vi.stubEnv('MOCK_AI', '0')
    const userId = seedUser('room_c7_user')
    const created = await createRoom(userId, 'story_atom')
    await updateRoomStart(created.roomId, 'story_atom', userId)
    const room = await getOrCreateRoom(created.roomId, userId, 'room_c7_user')
    room.setTurnWindowMs(0)
    room.bindCharacter(userId, 'char_a', makeSheet('调查员甲'))
    room.setScene('书房')

    const beforeMemory = room.snapshot().kpMemory
    const beforeHp = room.snapshot().characters.char_a!.derived.hp
    const beforeClues = room.snapshot().clues

    invokeKPAgentMock
      .mockResolvedValueOnce({
        content: '暗箭射中了你。',
        toolCalls: [
          { id: 'sc_err', name: 'transition_scene', arguments: '{"sceneName":"地下室"}' },
          { id: 'cl_err', name: 'grant_clue', arguments: '{"description":"祭坛符号","clueId":"altar"}' },
          { id: 'hp_err', name: 'adjust_hp', arguments: '{"characterId":"char_a","delta":-4}' },
        ],
      })
      .mockRejectedValueOnce(new Error('upstream 500'))

    await room.submitPlayerChat(userId, '推开木门')
    await vi.waitFor(() => {
      const msgs = room.snapshot().messages
      expect(msgs.some((m) => m.content.includes('KP 回合失败'))).toBe(true)
    })
    expect(invokeKPAgentMock).toHaveBeenCalledTimes(2)

    const snap = room.snapshot()
    expect(snap.characters.char_a!.derived.hp).toBe(beforeHp)
    expect(snap.scene).toBe('书房')
    expect(snap.clues).toEqual(beforeClues)
    expect(snap.kpMemory).toEqual(beforeMemory)
    expect(snap.messages.some((m) => m.content.includes('守密人正在思考'))).toBe(false)
    expect(snap.messages.some((m) => m.content.includes('暗箭射中了你'))).toBe(false)
    expect(snap.messages.some((m) => m.content.includes('HP -4'))).toBe(false)
    room.dispose()
  })

  it('B-14a: sanitizes malformed and non-object tool arguments in live loop history without mutating raw wire calls', async () => {
    invokeKPAgentMock
      .mockResolvedValueOnce({
        content: '第一步。',
        toolCalls: [
          { id: 'c_bad', name: 'roll_dice', arguments: '{bad' },
          { id: 'c_arr', name: 'roll_dice', arguments: '[]' },
          { id: 'c_empty', name: 'roll_dice', arguments: '' },
          { id: 'c_ok', name: 'roll_dice', arguments: '{"sides":6}' },
        ],
      })
      .mockResolvedValueOnce({ content: '完成。', toolCalls: [] })

    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    await runKpTurn(
      1,
      { messages: [{ role: 'user', content: '掷骰' }] },
      {
        characters: null,
        activeCharacterId: null,
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: () => null }),
        handlers: { onChunk: () => {}, onEnd, onError: () => {} },
      },
    )

    const nextMessages = invokeKPAgentMock.mock.calls[1][0]
    const assistantMsg = nextMessages.find((m) => m.role === 'assistant')
    expect(assistantMsg?.tool_calls?.map((tc) => tc.function?.arguments)).toEqual([
      '{}',
      '{}',
      '{}',
      '{"sides":6}',
    ])
    expect(onEnd.mock.calls[0][0].toolCalls.map((tc) => tc.arguments)).toEqual([
      '{bad',
      '[]',
      '',
      '{"sides":6}',
    ])
  })

  it('B-14b: skips synthesizing end_game when dossier ending lacks outcome and condition', async () => {
    invokeKPAgentMock.mockResolvedValue({ content: '线索汇聚。', toolCalls: [] })

    const onEnd = vi.fn<KpTurnHandlers['onEnd']>()
    const onError = vi.fn<KpTurnHandlers['onError']>()
    await runKpTurn(
      1,
      {
        messages: [{ role: 'user', content: '真相大白' }],
        storyContext: { terminalEndings: [{ name: '真相大白' }] },
      },
      {
        characters: null,
        activeCharacterId: null,
        mutatorFactory: createCharacterMutatorFactory({ resolveSheet: () => null }),
        handlers: { onChunk: () => {}, onEnd, onError },
      },
    )

    expect(onError).not.toHaveBeenCalled()
    expect(invokeKPAgentMock).toHaveBeenCalledTimes(1)
    expect(onEnd.mock.calls[0][0].worldDeltas.ending).toBeUndefined()
  })
})
