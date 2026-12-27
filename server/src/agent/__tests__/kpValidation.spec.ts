import { describe, expect, it } from 'vitest'
import { cleanTextSimulation, hasTextSimulation } from '../../../../shared/tools/kpValidation.js'

describe('KP narrative validation', () => {
  it.each([
    'd100: 45', 'D100 45', '1d8 = 4', '投骰: 45', '投骰结果：45',
    'HP 降至 4', 'HP 变为 4/10', 'SAN 损失 2', 'SAN 减少 3', 'MP 消耗 2',
    'SAN 下降了 4 点', '受到 3 点来自远古怪物的精神伤害', '受到 3 点（灼烧）伤害',
    '伤害 1d6', '伤害 1d6 + 2', '目标值 45', '目标≤45',
    '**d100: 45**', '（1d8 = 4）', 'd100: 45 / 目标≤50 → 成功', '**d100: 45** → 成功',
    '**侦查检定（d100: 45 / 目标≤50）→ 成功**',
    '受到 3 点（d100: 45）伤害', 'SAN 下降了d100: 45 4 点',
    '（受到 3 点）伤害', '（受到 3 点）来自远古怪物的精神伤害',
  ])('removes %s without dropping the next sentence', (simulation) => {
    const raw = simulation + ' 你命中了。'
    expect(hasTextSimulation(raw)).toBe(true)
    expect(cleanTextSimulation(raw)).toBe('你命中了。')
    const placeholder = cleanTextSimulation(simulation)
    expect(placeholder.trim()).toMatch(/[\p{L}…]/u)
    expect(hasTextSimulation(placeholder)).toBe(false)
    expect(cleanTextSimulation(placeholder)).toBe(placeholder)
  })

  it.each([
    '你把**钥匙**放进口袋，因为刚才的检定已经结束**了**。',
    '你看见（id2）和编号（d2）的标签。',
    '你记下**检定规则**，又读了一遍（需要 d100）。',
    'SAN 损失很惨重。第 3 扇门开了。',
    '代号 id100: 45 仍然可见。',
    '你看见路线图上的“起点 → 成功之门”。',
  ])('preserves prose around a separate simulated roll in %s', (text) => {
    expect(hasTextSimulation(text)).toBe(false)
    expect(cleanTextSimulation(text)).toBe(text)
    expect(cleanTextSimulation('d100: 45 ' + text + ' 1d8 = 4')).toBe(text)
  })

  it('keeps the words inside mixed bold and parenthetical spans', () => {
    expect(cleanTextSimulation('**门开了。d100: 45**（HP 降至 4风停了。）')).toBe('**门开了。**（风停了。）')
  })

  it('preserves sentence boundaries when the removed effect has punctuation', () => {
    expect(cleanTextSimulation('HP 变为：7/10，房门震动。')).toBe('房门震动。')
    expect(cleanTextSimulation('你翻开书。受到 3 点 灼烧 伤害。门开了。')).toBe('你翻开书。门开了。')
    expect(cleanTextSimulation('SAN 损失：3 点。')).toBe(cleanTextSimulation('SAN 减少 3'))
    expect(cleanTextSimulation('你推开了门 d100: 45，然后灯灭了。')).toBe('你推开了门，然后灯灭了。')
    expect(cleanTextSimulation('d100: 45 → 成功之门打开了。')).toBe('→ 成功之门打开了。')
    expect(cleanTextSimulation('你躲闪不及，（受到 3 点）伤害。')).toBe('你躲闪不及。')
  })

  it('evaluates long whitespace after 目标值 in linear time', () => {
    const pathological = '目标值' + ' '.repeat(25_000) + 'x'
    const started = performance.now()
    expect(hasTextSimulation(pathological)).toBe(false)
    expect(performance.now() - started).toBeLessThan(100)
  })
})
