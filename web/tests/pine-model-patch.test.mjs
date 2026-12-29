import {test} from 'node:test'
import assert from 'node:assert/strict'
import {handedOut, patched, unpacked} from '../src/pine-model-patch.ts'

const frozen = value => { if (value && typeof value === 'object') Object.values(value).forEach(frozen); return Object.freeze(value) }
const before = frozen({id: 'x', title: 't', series: [{id: 'a', paneId: 'unrouted', points: [{time: 1, value: 1}, {time: 2, value: 2}], style: {color: '#fff'}}, {id: 'b', points: []}],
  labels: [{text: 'x'}, {text: 'y'}, {text: 'z'}], tables: []})

test('a patch makes the next model of the one before, and shares what stays', () => {
  assert.equal(patched(before, null), before)
  const next = patched(before, {o: {title: {v: 'u'}, series: {i: [[0, {o: {points: {a: [1, 0, [{time: 2, value: 3}, {time: 3, value: null}]]}}}]]}, labels: {a: [1, 1, []]}}})
  assert.deepEqual(next, {...before, title: 'u', series: [{...before.series[0], points: [{time: 1, value: 1}, {time: 2, value: 3}, {time: 3, value: null}]}, before.series[1]],
    labels: [{text: 'x'}, {text: 'z'}]})
  assert.equal(next.series[1], before.series[1])
  assert.equal(next.series[0].points[0], before.series[0].points[0])
  assert.deepEqual(patched([1, 2, 3], {a: [0, 2, [0, 1]]}), [0, 1, 2, 3])
  assert.deepEqual(patched([1, 2], {a: [0, 0, []]}), [])
  assert.equal(patched({a: 1}, {v: null}), null)
})

test('the chart writes on what it is given, but for the points', () => {
  const given = handedOut(before)
  assert.deepEqual(given, before)
  given.id = 'y'; given.series[0].paneId = 'price'; given.series[0].style.color = '#000'; given.labels[0].paneId = 'price'
  assert.equal(given.series[0].points, before.series[0].points)
  assert.equal(before.series[0].paneId, 'unrouted')
})

test('the points of a long series come as columns', () => {
  const told = array => Buffer.from(array.buffer).toString('base64')
  const time = told(new Float64Array([5, 6, 7])), value = (...values) => told(new Float64Array(values))
  const model = {series: [{points: {$points: {time, value: value(1, NaN, -0), color: told(new Uint16Array([2, 0, 1])), colors: ['#fff', '#000']}}},
    {points: {$points: {time: 0, value: value(Infinity, 2, 3)}}}, {points: [{time: 1, value: null}]}], inputs: [null, 'x']}
  for (const native of [Uint8Array.fromBase64, undefined]) {
    Uint8Array.fromBase64 = native
    assert.deepEqual(unpacked(structuredClone(model)), {series: [{points: [{time: 5, value: 1, color: '#000'}, {time: 6, value: null}, {time: 7, value: -0, color: '#fff'}]},
      {points: [{time: 5, value: Infinity}, {time: 6, value: 2}, {time: 7, value: 3}]}, {points: [{time: 1, value: null}]}], inputs: [null, 'x']})
  }
  assert.deepEqual(patched([{time: 1, value: 1}], unpacked({a: [1, 0, {$points: {time, value: value(1, 2, 3)}}]})).map(p => p.time), [1, 5, 6, 7])
})
