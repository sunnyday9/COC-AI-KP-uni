import { afterEach, describe, expect, it, vi } from 'vitest'
import { buildToolContext } from '../../src/rule-engine/toolContextFactory.js'

function makeRealCtx() {
  return buildToolContext({
    characterSheet: null,
    updateCharacterHP: () => {},
    updateCharacterMP: () => {},
    updateCharacterSAN: () => {},
    updateCharacterLuck: () => {},
    updateCharacterPOW: () => {},
    addCharacterDailySanLoss: () => {},
    resetCharacterDailySanLoss: () => {},
    updateCharacterInsanityState: () => {},
    setCharacterMajorWound: () => {},
    setCharacterDying: () => {},
    growCharacterSkill: () => {},
    increaseCthulhuMythos: () => {},
    transitionToScene: () => {},
    addClue: () => {},
    endGame: () => {},
    generateId: () => 'id_1',
  })
}

function mockRolls(values: Array<[value: number, sides: number]>) {
  let i = 0
  return vi.spyOn(Math, 'random').mockImplementation(() => {
    const entry = values[i++]
    if (!entry) throw new Error(`unexpected extra Math.random call #${i}`)
    const [val, sides] = entry
    return (val - 1) / sides
  })
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('toolContextFactory rollD100WithModifiers', () => {
  it('奖励骰在个位为 0 时按完整 d100 值比较（不把 50 变成 100）', () => {
    mockRolls([[50, 100], [10, 10]])
    expect(makeRealCtx().rollD100WithModifiers(1, 0)).toBe(50)
  })

  it('奖励骰在 base=100 时可把结果改善为 50', () => {
    mockRolls([[100, 100], [5, 10]])
    expect(makeRealCtx().rollD100WithModifiers(1, 0)).toBe(50)
  })

  it('惩罚骰在 base=100 时保持 100（不被 50 覆盖）', () => {
    mockRolls([[100, 100], [5, 10]])
    expect(makeRealCtx().rollD100WithModifiers(0, 1)).toBe(100)
  })

  it('惩罚骰在 base=50 且惩罚骰掷出 0 时取 100', () => {
    mockRolls([[50, 100], [10, 10]])
    expect(makeRealCtx().rollD100WithModifiers(0, 1)).toBe(100)
  })
})

describe('toolContextFactory parseDiceExpr', () => {
  it('支持带正负常数修正的骰子表达式并钳制下限为 0', () => {
    mockRolls([[5, 10]])
    expect(makeRealCtx().parseDiceExpr('1d10+2')).toBe(7)

    vi.restoreAllMocks()
    mockRolls([[3, 4]])
    expect(makeRealCtx().parseDiceExpr('1d4-1')).toBe(2)

    vi.restoreAllMocks()
    mockRolls([[1, 4]])
    expect(makeRealCtx().parseDiceExpr('1d4-5')).toBe(0)
  })
})

describe('toolContextFactory MOCK_AI determinism', () => {
  it('returns deterministic rolls when MOCK_AI=1 and uses Math.random when MOCK_AI=0', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0.999)
    vi.stubEnv('MOCK_AI', '1')
    const mockCtx = makeRealCtx()
    expect(mockCtx.rollD(100)).toBe(25)
    expect(mockCtx.rollD(6)).toBe(2)
    expect(mockCtx.parseDiceExpr('1d6')).toBe(2)
    expect(mockCtx.rollD100WithModifiers(1, 0)).toBe(25)

    vi.stubEnv('MOCK_AI', '0')
    const realCtx = makeRealCtx()
    expect(realCtx.rollD(100)).toBe(100)
    expect(realCtx.rollD(6)).toBe(6)
  })
})
