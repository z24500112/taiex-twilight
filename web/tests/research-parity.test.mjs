import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {technicalSeries} from '../src/technical.ts'
test('chart and Go engine share the same fixed indicator series, warmup and gap restart',()=>{
 const fixture=JSON.parse(readFileSync(new URL('../../testdata/research-technical-parity.json',import.meta.url),'utf8'))
 const result=technicalSeries(fixture)
 for(const r of fixture){const point=result.get(r.key);for(const [key,value] of Object.entries(r.expected)){
  if(typeof value==='number')assert.ok(Math.abs(point[key]-value)<1e-8,`${r.key} ${key}`)
  else assert.equal(point[key],value,`${r.key} ${key}`)
 }}
})

