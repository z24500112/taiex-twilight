import test from 'node:test'
import assert from 'node:assert/strict'
import {band, combine, compare, coveredBy, defaultSettings, groupRows, implies, ownRows, rateText, rowStats, settingsError, targetMarks, termRows} from '../src/condition-analysis.ts'

const close = (a, b) => assert.ok(Math.abs(a-b) < 1e-12, `${a} is not ${b}`)
const over = (field, value, op = 'gte') => ({op, left: {field}, right: {value}})
const A = over('trust', .01), B = over('volume', 3)
const and = {op: 'and', children: [A, B]}, or = {op: 'or', children: [A, B]}

/** Entries of [terms, groups, profit], a profit of undefined being held. */
function fixture(rows) {
  const trips = [], entries = []
  for (const [terms, groups, value, days = 1] of rows) {
    const held = value === undefined
    entries.push({symbol: 'S'+entries.length, entry: 'd', set: 0, trip: held ? -1 : trips.length, open: held ? 0 : -1, terms, groups, values: [null]})
    if (!held) trips.push({profit: value, return: value, held_days: days})
  }
  return {entries, trips}
}

// The white paper's hundred trades (第 5 章).
const paper = []
const add = (n, terms, groups, profit) => { for (let i = 0; i < n; i++) paper.push([terms, groups, profit]) }
add(20, '11', '11', .1); add(5, '11', '11', -.05)
add(34, '10', '01', .1); add(1, '10', '01', -.05)
add(25, '01', '01', .1)
add(1, '00', '00', .1); add(14, '00', '00', -.05)
const data = {terms: [{condition: A, sets: [0]}, {condition: B, sets: [0]}],
  groups: [{condition: and, set: 0, parent: -1}, {condition: or, set: 0, root: true, name: '第 1 套', parent: -1}], operands: [{operand: {field: 'trust'}}]}

test('the white paper: single conditions and their AND and OR', () => {
  const {entries, trips} = fixture(paper)
  const stats = rows => rows.map(r => rowStats(r, entries, trips, defaultSettings))
  const terms = stats(termRows(data)), groups = stats(groupRows(data))
  assert.deepEqual(terms.map(x => [x.closed, x.wins]), [[60, 54], [50, 45]])
  assert.deepEqual(groups.map(x => [x.closed, x.wins]), [[25, 20], [85, 79]])
  close(terms[0].winRate, .9); close(terms[1].winRate, .9); close(groups[0].winRate, .8)
  assert.equal(rateText(groups[1].winRate, .87), '92.94%')
  assert.deepEqual(targetMarks(terms, .87), ['reached', 'reached'])
  assert.deepEqual(targetMarks(groups, .87), ['', 'reached'])
  // A member's own AND of the two rows is the same trades.
  const [mine] = ownRows(data, [{kind: 'group', op: 'and', members: ['t0', 't1']}], termRows(data))
  assert.deepEqual(rowStats(mine, entries, trips, defaultSettings).trips, groups[0].trips)
})

test('the white paper: return a day is the returns over the days', () => {
  const {entries, trips} = fixture([['1', '', .06, 2], ['1', '', .03, 1], ['1', '', -.02, 4], ['1', '', 0, 1], ['1', '', undefined]])
  const s = rowStats({judge: e => e.terms[0]}, entries, trips, defaultSettings)
  assert.deepEqual([s.entries, s.closed, s.open, s.wins, s.flats, s.days], [5, 4, 1, 2, 1, 8])
  close(s.winRate, .5); close(s.sum, .07); close(s.perDay, .00875); close(s.median, .015); close(s.averageDays, 2)
  assert.deepEqual(s.bands, [0, 1, 1, 2, 0])
  assert.equal(s.always, true)
})

test('the target takes the rate as it is, not as it is shown', () => {
  assert.deepEqual(targetMarks([{winRate: .84}, {winRate: .86}, {winRate: .8}], .87), ['', 'best', ''])
  assert.deepEqual(targetMarks([{winRate: .86}, {winRate: .86}, {winRate: null}], .87), ['best', 'best', ''])
  assert.deepEqual(targetMarks([{winRate: null}, {winRate: null}], .87), ['', ''])
  assert.deepEqual(targetMarks([], .87), [])
  assert.deepEqual(targetMarks([{winRate: 87/100}], .87), ['reached'])
  assert.deepEqual(targetMarks([{winRate: 0}], .87), ['best'])
  assert.deepEqual(targetMarks([{winRate: .8696}], .87), ['best'])
  assert.equal(rateText(.8696, .87), '86.96%')
  assert.equal(rateText(.869999, .87), '86.9999%')
  assert.equal(rateText(null, .87), '—')
})

test('no result, no days and missing data are not zeros', () => {
  const held = fixture([['1', '', undefined]]), row = {judge: e => e.terms[0]}
  let s = rowStats(row, held.entries, held.trips, defaultSettings)
  assert.deepEqual([s.entries, s.closed, s.open, s.winRate, s.perDay, s.sum], [1, 0, 1, null, null, null])
  const sameDay = fixture([['1', '', .02, 0], ['1', '', .01, 0]])
  s = rowStats(row, sameDay.entries, sameDay.trips, defaultSettings)
  assert.equal(s.perDay, null); assert.equal(s.winRate, 1); assert.equal(s.averageDays, 0)
  const mixed = fixture([['?', '', .02], ['-', '', .02], ['0', '', .02], ['1', '', null], ['1', '', .02, null]])
  s = rowStats(row, mixed.entries, mixed.trips, defaultSettings)
  assert.deepEqual([s.entries, s.closed, s.missing, s.notJudged, s.excluded, s.perDay], [2, 1, 1, 1, 2, null])
})

test('the bands and their edges', () => {
  const s = defaultSettings, at = r => band({profit: r, return: r, held_days: 1}, s)
  assert.deepEqual([-.11, -.1, -.09, 0, .1, .1999, .2, .5].map(at), [0, 0, 1, 2, 3, 3, 4, 4])
  assert.equal(settingsError(s), '')
  for (const bad of [{target: 0}, {target: 1.1}, {low: .1}, {low: -2}, {high: 0}, {high: NaN}, {target: NaN}]) assert.ok(settingsError({...s, ...bad}))
})

test('three-valued groups', () => {
  assert.equal(combine('and', ['1', '?']), '?'); assert.equal(combine('and', ['0', '?']), '0'); assert.equal(combine('and', ['1', '-', '?']), '-')
  assert.equal(combine('or', ['1', '-']), '1'); assert.equal(combine('or', ['0', '?']), '?'); assert.equal(combine('or', ['0', '0']), '0')
  assert.equal(compare('between', 5, 0, 5), true); assert.equal(compare('between', 5, 0), null); assert.equal(compare('cross_up', 1, 0), null)
})

test('what holds whenever another does', () => {
  const more = over('trust', .02), G2 = {op: 'and', children: [B, more]}, G3 = {op: 'and', children: [B, A]}
  assert.ok(implies(more, A)); assert.ok(!implies(A, more)); assert.ok(implies(G2, G3)); assert.ok(!implies(G3, G2))
  assert.ok(implies(over('x', 1, 'gt'), over('x', 1))); assert.ok(!implies(over('x', 1), over('x', 1, 'gt')))
  assert.ok(implies({op: 'between', left: {field: 'x'}, right: {value: 1}, upper: 2}, over('x', 2, 'lte')))
  assert.ok(implies({op: 'or', children: [G2, G3]}, A)); assert.ok(!implies(A, B)); assert.ok(!implies(over('x', 1, 'neq'), over('x', 1, 'neq')) === false)
  const root = {op: 'or', children: [G2, G3]}, rows = [root, G2, G3].map((condition, i) => ({key: 'g'+i, condition, judge: () => '1'}))
  assert.deepEqual(coveredBy(rows), [[], [2], []])
})

test('a branch that alone let an entry in', () => {
  const G2 = {op: 'and', children: [B, over('trust', .02)]}, G3 = {op: 'and', children: [B, A]}, root = {op: 'or', children: [G2, G3]}
  const d = {terms: [], operands: [], groups: [{condition: root, set: 0, root: true, name: 'x', parent: -1}, {condition: G2, set: 0, parent: 0}, {condition: G3, set: 0, parent: 0}]}
  const {entries, trips} = fixture([['', '111', .1], ['', '101', .1], ['', '101', undefined]])
  const s = groupRows(d).map(r => rowStats(r, entries, trips, defaultSettings))
  assert.deepEqual(s.map(x => [x.entries, x.alone]), [[3, 0], [1, 0], [3, 2]])
})

test('a threshold of the member\'s own reads the saved values', () => {
  const entries = [.005, .015, .03, null].map((v, i) => ({symbol: 'S', entry: 'd', set: 0, trip: i, open: -1, terms: '', groups: '', values: [v]}))
  const trips = entries.map(() => ({profit: 1, return: .1, held_days: 2}))
  const [row, ...rest] = ownRows(data, [{kind: 'threshold', operand: 0, op: 'gte', value: .015}, {kind: 'threshold', operand: 9, op: 'gte', value: 1}, {kind: 'group', op: 'and', members: ['t0', 'gone']}], termRows(data))
  assert.equal(rest.length, 0)
  const s = rowStats(row, entries, trips, defaultSettings)
  assert.deepEqual([s.trips, s.notJudged], [[1, 2], 1])
})
