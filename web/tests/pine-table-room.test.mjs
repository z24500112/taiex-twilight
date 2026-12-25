import {test} from 'node:test'
import assert from 'node:assert/strict'
import {labelReach,scaleBesideTables} from '../src/pine-table-room.ts'

const height=600
const at=(scale,price)=>scale.log?(Math.log(scale.max)-Math.log(price))/(Math.log(scale.max)-Math.log(scale.min))*height:(scale.max-price)/(scale.max-scale.min)*height
// Bars every ten pixels over a chart 900 wide, 100 to 200.
const bars=Array.from({length:90},(_,i)=>{const price=150+40*Math.sin(i/9);return {left:i*10,right:i*10+6,high:price+5,low:price-5,above:2,below:2}})
const covered=(scale,covers,items)=>items.filter(b=>covers.some(c=>b.right>=c.x&&b.left<=c.x+c.w&&at(scale,b.high)-b.above<c.y+c.h&&at(scale,b.low)+b.below>c.y))

test('the scale stays as it is without a table',()=>{
  const scale={min:100,max:200}
  assert.equal(scaleBesideTables(scale,height,[],bars),scale)
})

for(const log of [false,true])for(const [name,cover] of Object.entries({top:{x:500,y:10,w:390,h:240},bottom:{x:500,y:350,w:390,h:240},left:{x:10,y:10,w:300,h:200}}))
  test(`bars and their words are clear of a table: ${name}${log?', logarithmic':''}`,()=>{
    const words=bars.filter((_,i)=>i%9===0).map(b=>({...b,left:b.left-40,right:b.right+40,above:60,below:45})), all=[...bars,...words]
    const scale={min:100,max:200,log}
    assert.ok(covered(scale,[cover],all).length,'the table is over some of them at first')
    const next=scaleBesideTables(scale,height,[cover],all)
    assert.deepEqual(covered(next,[cover],all),[])
    // Nothing is cut at the edges, and the candles keep a good part of the pane.
    for(const b of all){assert.ok(at(next,b.high)-b.above>=0);assert.ok(at(next,b.low)+b.below<=height)}
    assert.ok(at(next,100)-at(next,200)>=height*.35-1)
  })

test('a table over empty chart changes nothing',()=>{
  const low=bars.map(b=>({...b,high:120,low:110})), scale={min:100,max:200}
  assert.equal(scaleBesideTables(scale,height,[{x:500,y:10,w:390,h:240}],low),scale)
})

test('candles are not flattened by a table as high as the pane',()=>{
  const next=scaleBesideTables({min:100,max:200},height,[{x:0,y:10,w:900,h:560}],bars)
  assert.ok(at(next,100)-at(next,200)>=height*.35-1)
})

test('the words of a label reach to the side its pointer is on',()=>{
  const down=labelReach({style:'label_down',text:'一\n二'},10), up=labelReach({style:'label_up',text:'一\n二'},10)
  assert.ok(down.above>30&&down.below===0)
  assert.ok(up.below>30&&up.above===0)
  assert.ok(labelReach({style:'label_down',text:'字',yloc:'abovebar'},10).above>labelReach({style:'label_down',text:'字'},10).above)
})
