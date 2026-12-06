import assert from 'node:assert/strict'
import test from 'node:test'
import {stackPineAxisLabels} from '../src/pine-axis-labels.ts'

const tops=labels=>labels.map(l=>[l.name,l.top])

test('separate labels keep their own levels',()=>{
  const out=stackPineAxisLabels([{name:'a',y:100,order:0},{name:'b',y:50,order:1}],17,0,500)
  assert.deepEqual(tops(out),[['b',41.5],['a',91.5]])
})

test('overlapping labels touch, centred on the mean of their levels',()=>{
  // TradingView's -69 and -70 plots two pixels apart: the higher value on top.
  const out=stackPineAxisLabels([{name:'-70',y:202,order:0},{name:'-69',y:200,order:1}],17,0,500)
  assert.deepEqual(tops(out),[['-69',184],['-70',201]])
})

test('equal levels put the later plot above and the price label below',()=>{
  const out=stackPineAxisLabels([{name:'price',y:100,order:-1},{name:'first',y:100,order:0},{name:'second',y:100,order:1}],17,0,500)
  assert.deepEqual(tops(out).map(t=>t[0]),['second','first','price'])
  assert.deepEqual(tops(out).map(t=>t[1]),[74.5,91.5,108.5])
})

test('a run that grows into its neighbour absorbs it and stays inside the pane',()=>{
  const out=stackPineAxisLabels([{name:'a',y:10,order:0},{name:'b',y:12,order:1},{name:'c',y:30,order:2}],17,0,500)
  // a and b stack first; their run then overlaps c, and the three start at the pane top.
  assert.deepEqual(tops(out),[['a',0],['b',17],['c',34]])
  const bottom=stackPineAxisLabels([{name:'x',y:498,order:0}],17,0,500)
  assert.deepEqual(tops(bottom),[['x',483]])
})
