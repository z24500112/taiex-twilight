import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import test from 'node:test'
import {messagePattern,tostringPattern} from '../src/pine-number-format.ts'

const spec=JSON.parse(readFileSync(new URL('../../testdata/pine-tv-number-formats-20261228.json',import.meta.url)))
const values=spec.values.map(v=>v===null?NaN:v)
// The named formats are not patterns there; a lone quote ends the message's own.
const named={tostring:p=>['mintick','percent','volume'].includes(p),format:p=>p===''||p==='percent'||p.split("'").length%2===0}

test('numbers print as TradingView prints them, in 115 patterns',()=>{
 let compared=0
 for(const [name,f] of [['tostring',tostringPattern],['format',messagePattern]])for(const c of spec[name]){
  if(named[name](c.pattern))continue
  if(c.error){
   compared++
   assert.throws(()=>f(1,c.pattern),name==='format'?{message:c.error}:Error,`${name} ${c.pattern}`)
   continue
  }
  c.text.forEach((want,i)=>{compared++;assert.equal(f(values[i],c.pattern),want,`${name} ${JSON.stringify(c.pattern)} ${values[i]}`)})
 }
 assert.ok(compared>1500,compared)
})
test('a number that is not there needs no pattern that is right',()=>{
 assert.equal(tostringPattern(NaN,'0.0.0'),'NaN')
 assert.equal(tostringPattern(1e21,'#,##0'),'1,000,000,000,000,000,000,000')
 assert.equal(tostringPattern(1e-7,'0.0######'),'0.0000001')
 assert.equal(tostringPattern(9.995,'0.00E0'),'1.00E1')
})
