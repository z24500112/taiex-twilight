import assert from 'node:assert/strict'
import test from 'node:test'
import {createRequestHistory,requestHistoryDepth} from '../src/pine-request-history.ts'

test('requests share the widest window within a ticker and timeframe',()=>{
  const history=createRequestHistory()
  assert.equal(history.depth('TPEX:6488','D',3),3)
  assert.equal(history.depth('TPEX:6488','1D',8),8)
  assert.equal(history.depth('TPEX:6488','D',3),8)
  assert.equal(history.pending(),true)
  history.acknowledge()
  assert.equal(history.depth('TWSE:2330','D',3),3)
  assert.equal(history.depth('TPEX:6488','1W',3),3)
  assert.equal(history.depth('={"symbol":"TPEX:6488","currency":"USD"}','D',3),3)
  assert.equal(history.pending(),false)
})

test('an unrestricted call supplies the same dataset in either call order',()=>{
  const history=createRequestHistory()
  const read=limit=>history.depth('TWSE:2330','60',limit)
  assert.equal(read(50),50)
  assert.equal(read(),undefined)
  assert.equal(history.pending(),true)
  history.acknowledge()
  assert.equal(read(10),undefined)
  assert.equal(history.pending(),false)
  history.reset()
  assert.equal(read(),undefined)
  assert.equal(read(50),undefined)
  assert.equal(history.pending(),false)
})

test('request depth uses the declaration window unless it receives a positive count',()=>{
  const read=(arg,count,chart='1W',source='1M')=>requestHistoryDepth(arg,200_000,count,chart,source)
  assert.equal(read(undefined,0),undefined)
  assert.equal(read(undefined,4),0)
  assert.equal(read(undefined,5),1)
  assert.equal(read(undefined,75),16)
  assert.equal(read(undefined,76),17)
  assert.equal(read(NaN,75),16)
  assert.equal(read(3,75),3)
  assert.equal(read(undefined,31,'1W','1D'),217)
  assert.equal(read(undefined,62,'1D','1M'),2)
  assert.throws(()=>read(0,75),/argument \(0\)/)
  assert.throws(()=>read(-2,75),/argument \(-2\)/)
})
