/**
 * CharacterMutators — 角色卡变更工厂（架构评审候选 1 / D-34）。
 *
 * TurnCharacterMutators 的 15 个 sheet 变更语义（负值钳制、dailySanLoss 累加、
 * 疯狂状态写入、技能成长……）的**唯一实现**：单人路径（kp:turn 单卡）与房间
 * 路径（RoomService 多卡 + state_patch 广播）都从这里取，消灭两份逐字手写。
 * 世界级变更（场景/线索/结局）与变更通知由调用方经 deps 注入——单人路径
 * 不注入（worldDeltas 由 kpTurnService 收集，随 end 帧回传）。
 */
import type { COCCharacterSheet } from '../../../shared/types/character.js'
import { INVESTIGATOR_TOOL_NAMES } from '../../../shared/tools/cocTools.js'
import type { KpTurnDeps, TurnCharacterMutators } from '../services/kpTurnService.js'

export function isUsableCharacterSheet(sheet: COCCharacterSheet | null): sheet is COCCharacterSheet {
  return !!sheet?.attributes && typeof sheet.attributes === 'object' &&
    !!sheet.skills && typeof sheet.skills === 'object' &&
    Number.isFinite(sheet.derived?.hp) && Number.isFinite(sheet.derived?.mp) && Number.isFinite(sheet.derived?.san)
}

const ACTIVE_ACTOR_TOOLS = new Set(['skill_check', 'spend_luck', 'cast_spell', 'read_tome'])

export function resolveToolCharacter(
  { characters, activeCharacterId, allowedCharacterIds }: Pick<KpTurnDeps, 'characters' | 'activeCharacterId' | 'allowedCharacterIds'>,
  name: string,
  args: Record<string, unknown>,
) {
  if (!INVESTIGATOR_TOOL_NAMES.has(name) ||
      (name === 'melee_attack' && args.investigatorSide === 'none') ||
      ((name === 'ranged_attack' || name === 'environment_damage') && args.targetIsInvestigator === false)) {
    return { characterId: null, characterSheet: null }
  }

  const requested = args.characterId
  let characterId = activeCharacterId
  if (requested !== undefined) {
    if (typeof requested !== 'string' || !requested || !characters || !Object.hasOwn(characters, requested)) {
      throw new Error('Unknown characterId; use a stable ID from the roster')
    }
    characterId = requested
  } else if (characters && Object.keys(characters).length > 1 &&
      !(allowedCharacterIds?.size === 1 && ACTIVE_ACTOR_TOOLS.has(name))) {
    throw new Error('Explicit characterId required for this tool in a multi-investigator room')
  }
  if (characterId && allowedCharacterIds && !allowedCharacterIds.has(characterId)) {
    throw new Error('characterId is not authorized for this turn')
  }
  const characterSheet = characterId && characters && Object.hasOwn(characters, characterId)
    ? characters[characterId] : null
  if (!isUsableCharacterSheet(characterSheet)) throw new Error('Missing or invalid character sheet')
  return { characterId, characterSheet }
}

export type CharacterEnding = {
  outcome: string
  title: string
  summary: string
  epilogueOptions?: string[]
  keyFacts?: string[]
  keyTurnIds?: string[]
}

export interface CharacterMutatorDeps {
  resolveSheet: (characterId: string | null) => COCCharacterSheet | null
  /** 变更后通知（房间路径 emit state_patch；单人路径可省略）。 */
  onSheetMutated?: (characterId: string | null, sheet: COCCharacterSheet) => void
  /** 世界级变更（房间路径接 RoomService；单人路径可省略）。 */
  transitionToScene?: (sceneName: string) => void
  addClue?: (description: string, clueId?: string) => void
  endGame?: (ending: CharacterEnding) => void
}

const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value))

const finiteOrZero = (value: number): number => (Number.isFinite(value) ? value : 0)

/**
 * 构造按 characterId 分派的变更应用器工厂。
 * 返回值即 runKpTurn 的 `mutatorFactory`——同一工厂既服务单卡路径
 * （characterId 恒为行动者）也服务多卡路径（D5 按 args.characterId 分派）。
 */
export function createCharacterMutatorFactory(
  deps: CharacterMutatorDeps,
): (characterId: string | null) => TurnCharacterMutators {
  const { resolveSheet, onSheetMutated } = deps
  return (characterId: string | null): TurnCharacterMutators => {
    const mutate = (fn: (sheet: COCCharacterSheet) => void): void => {
      const sheet = resolveSheet(characterId)
      if (!isUsableCharacterSheet(sheet)) throw new Error('Missing or invalid character sheet')
      fn(sheet)
      onSheetMutated?.(characterId, sheet)
    }
    return {
      updateCharacterHP: (delta) =>
        mutate((s) => {
          if (!s.derived) return
          const next = (s.derived.hp ?? 0) + finiteOrZero(delta)
          s.derived.hp =
            typeof s.derived.hpMax === 'number' && Number.isFinite(s.derived.hpMax)
              ? clamp(next, 0, Math.max(0, s.derived.hpMax))
              : Math.max(0, next)
        }),
      updateCharacterMP: (delta) =>
        mutate((s) => {
          if (!s.derived) return
          const next = (s.derived.mp ?? 0) + finiteOrZero(delta)
          s.derived.mp =
            typeof s.derived.mpMax === 'number' && Number.isFinite(s.derived.mpMax)
              ? clamp(next, 0, Math.max(0, s.derived.mpMax))
              : Math.max(0, next)
        }),
      updateCharacterSAN: (delta) =>
        mutate((s) => {
          if (!s.derived) return
          const mythos = clamp(finiteOrZero(s.cthulhuMythos ?? 0), 0, 99)
          const maxSan = 99 - mythos
          s.derived.san = clamp((s.derived.san ?? 0) + finiteOrZero(delta), 0, maxSan)
        }),
      updateCharacterLuck: (delta) => mutate((s) => { if (s.attributes) s.attributes.luck = Math.max(0, (s.attributes.luck ?? 0) + delta) }),
      updateCharacterPOW: (delta) =>
        mutate((s) => {
          if (!s.attributes) return
          const nextPow = Math.max(0, finiteOrZero(s.attributes.pow ?? 0) + finiteOrZero(delta))
          s.attributes.pow = nextPow
          if (s.derived) {
            const nextMpMax = Math.floor(nextPow / 5)
            s.derived.mpMax = nextMpMax
            if (typeof s.derived.mp === 'number') {
              s.derived.mp = clamp(s.derived.mp, 0, nextMpMax)
            }
          }
        }),
      addCharacterDailySanLoss: (amount) => mutate((s) => { s.dailySanLoss = (s.dailySanLoss ?? 0) + amount }),
      resetCharacterDailySanLoss: () => mutate((s) => { s.dailySanLoss = 0 }),
      updateCharacterInsanityState: (state, phobias?, manias?) =>
        mutate((s) => {
          s.insanityState = state
          if (phobias) s.phobias = phobias
          if (manias) s.manias = manias
        }),
      setCharacterMajorWound: (v) => mutate((s) => { s.hasMajorWound = v }),
      setCharacterDying: (v) => mutate((s) => { s.isDying = v }),
      growCharacterSkill: (skillId, newValue) => mutate((s) => { if (s.skills) s.skills[skillId] = newValue }),
      increaseCthulhuMythos: (gain) =>
        mutate((s) => {
          const next = clamp(finiteOrZero(s.cthulhuMythos ?? 0) + finiteOrZero(gain), 0, 99)
          s.cthulhuMythos = next
          if (s.skills) s.skills['Cthulhu Mythos'] = next
          if (s.derived && typeof s.derived.san === 'number') {
            s.derived.san = clamp(s.derived.san, 0, 99 - next)
          }
        }),
      transitionToScene: (sceneName) => { deps.transitionToScene?.(sceneName) },
      addClue: (description, clueId) => { deps.addClue?.(description, clueId) },
      endGame: (ending) => { deps.endGame?.(ending) },
      generateId: () => `msg_${Date.now()}_${Math.random().toString(36).slice(2, 9)}`,
    }
  }
}
