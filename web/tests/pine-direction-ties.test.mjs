import {test} from 'node:test'
import assert from 'node:assert/strict'
import {pineDmi} from '../src/pine-direction.ts'

// 2026-12-14 and three other days of TWSE:8926: the high rose as far as the low
// fell, but the two differences are not the same double. TradingView counts
// neither: -DI 13.1816 on 2026-12-24, where the larger double gave 13.2715.
test('equal moves of the high and the low are no directional movement',()=>{
  assert.notEqual(59.2-58.9,58.4-58.1)
  let state
  for(const [high,low,close] of [[58.9,58.4,58.5],[59.2,58.1,58.6]])state=pineDmi(state,high,low,58.5,1,1)
  assert.equal(state.plus,0)
  assert.equal(state.minus,0)
  state=pineDmi(state,59.6,58,58.6,1,1)
  assert.ok(state.plus>0&&state.minus===0)
})
