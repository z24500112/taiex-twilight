import {test} from 'node:test'
import assert from 'node:assert/strict'
import {createRequire} from 'node:module'

const {pointerAway} = createRequire(import.meta.url)('./browser/pine-pointer-away.cjs')
/** A chart whose buttons go once the pointer has been in it and left. */
function chartOf(hears) {
  const moves = []
  let inside = false, shown = true, evaluated = 0
  const page = {mouse: {async move(x, y) {
    moves.push([x, y])
    const now = x > 100
    if (inside && !now && hears()) shown = false
    inside = now
  }}}
  return {page, moves, shown: () => shown, looked: () => evaluated,
    canvas: {boundingBox: async () => ({x: 200, y: 100, width: 600, height: 300}), async evaluate() { evaluated++; return shown ? ['Maximize panel'] : [] }}}
}

test('a screenshot waits for the buttons the pointer brought out', async () => {
  const chart = chartOf(() => true)
  await pointerAway(chart.page, chart.canvas)
  assert.equal(chart.shown(), false)
  assert.deepEqual(chart.moves.at(-1), [3, 3])
  assert.equal(chart.looked(), 2)
})

test('buttons that never go are an error, not a picture', async () => {
  const chart = chartOf(() => false)
  await assert.rejects(pointerAway(chart.page, chart.canvas, 5), /Maximize panel/)
})
