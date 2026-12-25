import test from 'node:test'
import assert from 'node:assert/strict'
import {chosenKey, comboName, expand, outdated, ruleAverages, ruleText, sameKey, splitSet} from '../src/strategy-rules.ts'

const c = v => ({op: 'gt', left: {field: 'close'}, right: {value: v}})
test('a set comes apart into its rules', () => {
  const set = {name: 'x', entry: {...c(1), _key: 'k'}, exit: c(2), hold_days: 5, take_profit: 0, stop_loss_if: c(3), hold_if: c(4), add_if: c(5), max_adds: 1}
  assert.deepEqual(splitSet(set), {entry: {condition: c(1)}, exit: {condition: c(2), hold_days: 5, take_profit: 0}, stop: {condition: c(3)}, hold: {condition: c(4)}, add: {condition: c(5), max_adds: 1}})
  assert.deepEqual(Object.keys(splitSet({entry: c(1), exit: c(2)})), ['entry', 'exit'])
  assert.deepEqual(splitSet({entry: c(1), exit: c(2), stop_loss: 0}).stop, {stop_loss: 0})
})
test('the same rule whatever the order of its keys', () => {
  assert.equal(sameKey({b: 1, a: {d: [1, 2], c: null}}), sameKey({a: {c: null, d: [1, 2]}, b: 1, e: undefined, left: {}}))
  assert.notEqual(sameKey({a: 1}), sameKey({a: '1'})); assert.notEqual(sameKey({a: [1, 2]}), sameKey({a: [2, 1]}))
})
test('every combination, and none without an entry and an exit', () => {
  const all = expand({entry: [1, 2], exit: [3], stop: [], hold: [0, 5], add: []})
  assert.deepEqual(all, [{entry: 1, exit: 3}, {entry: 1, exit: 3, hold: 5}, {entry: 2, exit: 3}, {entry: 2, exit: 3, hold: 5}])
  assert.deepEqual(all.map(chosenKey), ['1-3-0-0-0', '1-3-0-5-0', '2-3-0-0-0', '2-3-0-5-0'])
  assert.deepEqual(expand({entry: [1], exit: [], stop: [2], hold: [], add: []}), [])
})
test('what each rule gave on average', () => {
  const rule = (kind, name, version = 1) => ({kind, name, version})
  const item = (total_return, win_rate, max_drawdown, ...rules) => ({state: 'completed', performance: {total_return, win_rate, max_drawdown}, combo: {rules}})
  const items = [item(.5, .8, -.1, rule('entry', '甲'), rule('exit', '丙'), rule('stop', '停')), item(-.1, .4, -.3, rule('entry', '甲'), rule('exit', '丙')),
    item(.1, null, -.2, rule('entry', '乙', 2), rule('exit', '丙'), rule('stop', '停')), {state: 'running', performance: null, combo: {rules: [rule('entry', '丁')]}}, {state: 'completed_with_errors', performance: {total_return: 9, win_rate: 1, max_drawdown: 0}, combo: {rules: [rule('entry', '戊')]}}]
  const kinds = ruleAverages(items)
  // The exit is the same in all, and no combination holds on or adds: nothing to compare.
  assert.deepEqual(kinds.map(k => k.kind), ['entry', 'stop'])
  const [a, b] = kinds[0].rules
  assert.deepEqual([a.name, a.count, a.won, b.name, b.count, b.win], ['甲', 2, 1, '乙（第 2 版）', 1, null])
  assert.ok(Math.abs(a.total - .2) < 1e-12 && Math.abs(a.win - .6) < 1e-12 && Math.abs(a.drawdown + .2) < 1e-12)
  assert.deepEqual(kinds[1].rules.map(r => [r.name, r.count]), [['停', 2], ['沿用共用停損', 1]])
  assert.deepEqual(ruleAverages([]), [])
})
test('names and texts', () => {
  const rules = [{id: 1, name: '均線多頭'}, {id: 3, name: '跌破均線'}]
  assert.equal(comboName({entry: 1, exit: 3}, rules), '均線多頭＋跌破均線')
  assert.equal(comboName({entry: 1, exit: 3}, rules.map(r => ({...r, name: r.name.repeat(8)}))).length, 40)
  const fields = [{id: 'close', name: '收盤價', unit: '元'}]
  assert.equal(ruleText('stop', {stop_loss: .08}, fields), '虧損達 8%'); assert.equal(ruleText('stop', {stop_loss: 0}, fields), '不停損')
  assert.match(ruleText('add', {condition: c(1)}, fields), /每次 50%、最多 2 次/)
  assert.match(ruleText('exit', {condition: c(1), hold_days: 5, take_profit: .1}, fields), /停利 10%；持有 5 日/)
  const ref = (version, latest) => ({version, latest})
  assert.deepEqual(outdated({rules: {entry: ref(1, 2), exit: ref(2, 2)}}), ['entry'])
})
