import {test} from 'node:test'
import assert from 'node:assert/strict'
import {volumeBarLabels} from '../src/volume-labels.ts'
const plot={left:54,right:835,top:12,bottom:180}
test('whole percentage labels round for display, preserve zero and ignore missing values',()=>{
 const values=[{key:'11/10',volume:6637379,ratio:120},{key:'11/11',volume:4738496,ratio:97.2076706343},{key:'zero',volume:0,ratio:0},{key:'gap',volume:null,ratio:null}]
 const labels=volumeBarLabels(values,'11/11',plot,7500000)
 assert.equal(labels.find(l=>l.key==='11/11').text,'97%');assert.equal(values[1].ratio,97.2076706343)
 assert.equal(labels.find(l=>l.key==='zero').text,'0%');assert.ok(!labels.some(l=>l.key==='gap'))
 assert.ok(labels.find(l=>l.key==='zero').y<plot.bottom)
})
test('dense labels retain the selected bar and stay inside day/minute plot boundaries',()=>{
 for(const width of [1440,390,240])for(const count of [1,5,21,126,1260])for(const selected of [0,Math.floor(count/2),count-1]){
  const bounds={...plot,right:width-65},values=Array.from({length:count},(_,i)=>({key:String(i),volume:i%3===0?1:100,ratio:i%2?500:97.2}))
  const labels=volumeBarLabels(values,String(selected),bounds,120)
  assert.ok(labels.some(l=>l.index===selected));assert.ok(labels.length<=count)
  for(let i=0;i<labels.length;i++){
   const l=labels[i];assert.ok(l.x-l.width/2>=bounds.left-.001&&l.x+l.width/2<=bounds.right+.001)
   assert.ok(l.y-7>=bounds.top&&l.y+7<=bounds.bottom)
   if(i)assert.ok(l.x-labels[i-1].x>=(l.width+labels[i-1].width)/2+3.99)
  }
 }
 assert.deepEqual(volumeBarLabels([],'',plot,1),[])
 assert.deepEqual(volumeBarLabels([{key:'a',volume:1,ratio:NaN}],'a',plot,1),[])
})
