import test from 'node:test'
import assert from 'node:assert/strict'
import {readdirSync,readFileSync} from 'node:fs'
import {pineVelaCandles} from '../pine-vela-candles-build.ts'

const folder=new URL('../node_modules/@luxalgo/vela/dist/',import.meta.url)
const sources=readdirSync(folder).filter(n=>/^chunk-.*\.js$/.test(n)).map(name=>[name,readFileSync(new URL(name,folder),'utf8')])
const changed=sources.flatMap(([name,text])=>pineVelaCandles().transform(text,'C:/x/node_modules/@luxalgo/vela/dist/'+name)??[])

// The chart's own way of drawing, of bars at 0.1 a pixel, the lowest price at the bottom.
const bars=[{time:0,open:60,high:61,low:60,close:61},{time:1,open:60.8,high:60.8,low:60.8,close:60.8},{time:2,open:NaN,high:NaN,low:NaN,close:NaN},null,{time:4,open:null,high:null,low:null,close:null}]
const coords={dpr:2,bodySpacing:()=>8,logicalToX:i=>i*10,priceToY:p=>Math.round((70-p)*100)/10}
const stubs={effectiveCandlePaint:()=>({up:'up',down:'down',candle:{bodyVisible:true,wickVisible:true,borderVisible:false}}),candleStickExtent:()=>'range',
  candleGeometry:x=>({center:x,wickX:x,wickW:1,bodyX:x-3,bodyW:7}),snapY:y=>y,candleStickColor:(_,__,up)=>up?'up':'down',parseColor:c=>c}
const method=(text,name,args,after)=>{
  const at=text.indexOf('  '+name+'('+args+') {'), end=text.indexOf(after,at)
  assert.ok(at>0&&end>at,name)
  return text.slice(at,end)
}
const run=(text,name,args,after,tier,call)=>{
  const columns=/function aggregateCandleColumns\([\s\S]*?\n\}\n/.exec(text)[0]
  const host=Function('candleTier',...Object.keys(stubs),columns+'return {candleBodyAlpha:1,candleStructureAlpha:1,'+method(text,name,args,after)+'}')(()=>tier,...Object.values(stubs))
  return call(host)
}
const canvas=()=>{
  const drawn=[];let from
  return {drawn,beginPath(){},stroke(){},moveTo(x,y){from=[x,y]},lineTo(x,y){if(from[0]!==x||from[1]!==y)drawn.push(['line',...from,x,y]);from=[x,y]},fillRect(x,y,w,h){if(w>0&&h>0)drawn.push(['rect',x,y,w,h])},strokeRect(){}}
}
const gl=()=>{const drawn=[];return {drawn,rect(x,y,w,h){if(w>0&&h>0)drawn.push(['rect',x,y,w,h])},rectStroke(){}}}
const at=(drawn,x)=>drawn.filter(d=>Math.abs(d[1]-x)<=4)

test('a bar whose high is its low is drawn as a line at its price',()=>{
  assert.equal(changed.length,1)
  const text=changed[0], original=sources.find(([,t])=>t.includes('function aggregateCandleColumns('))[1]
  const draw=(source,tier)=>{
    const c=canvas(), g=gl()
    run(source,'drawCandles','ctx, scene, bars, i0, i1, coords, pane, theme, barColors','\n  /**\n   * Sub-pixel LOD',tier,h=>h.drawCandles(c,{style:{}},bars,0,4,coords,{},{},new Map()))
    run(source,'emitCandles','b, scene, bars, i0, i1, coords, pane, theme, barColors','\n  /**\n   * Sub-pixel LOD',tier,h=>h.emitCandles(g,{style:{}},bars,0,4,coords,{},{},new Map()))
    return [c.drawn,g.drawn]
  }
  for(const tier of ['full','wick']) {
    for(const drawn of draw(text,tier)) {
      // At 60.8, no higher than a pixel; the bar beside it is as it was, and those
      // without a price are not there.
      const spans=at(drawn,10).map(([kind,,y,w,h])=>kind==='rect'?[y,y+h]:[Math.min(y,h),Math.max(y,h)])
      assert.ok(spans.length>0,tier)
      for(const span of spans)assert.deepEqual(span,[92,92.5])
      if(tier==='full')assert.ok(at(drawn,10).some(([kind,,,w])=>kind==='rect'&&w===7))
      assert.ok(at(drawn,0).length>0)
      assert.equal(at(drawn,20).length+at(drawn,30).length+at(drawn,40).length,0)
    }
    for(const [i,drawn] of draw(original,tier).entries()) {
      assert.equal(at(drawn,10).length,0,'the package draws it by itself now')
      assert.deepEqual(at(drawn,0),at(draw(text,tier)[i],0))
    }
  }
})

test('and so are the bars of the other styles, and those of a chart zoomed far out',()=>{
  const text=changed[0]
  for(const tier of ['full','wick']) {
    const c=canvas(), g=gl()
    run(text,'drawBars','ctx, bars, i0, i1, coords, pane, up, down, barColors','\n  /** Close-price line',tier,h=>h.drawBars(c,bars,0,4,coords,{},'up','down',new Map()))
    run(text,'emitBars','b, bars, i0, i1, coords, pane, up, down, barColors','\n  /** Close-price line',tier,h=>h.emitBars(g,bars,0,4,coords,{},'up','down',new Map()))
    for(const drawn of [c.drawn,g.drawn]) {
      assert.ok(at(drawn,10).length>0,tier)
      assert.equal(at(drawn,20).length+at(drawn,30).length+at(drawn,40).length,0)
    }
  }
  const c=canvas(), g=gl()
  run(text,'drawCandlesAggregated','ctx, bars, i0, i1, coords, pane, colorOf2, extent = "range"','\n  drawSeries(','full',h=>h.drawCandlesAggregated(c,bars,0,4,coords,{},()=>'up'))
  run(text,'emitCandlesAggregated','b, bars, i0, i1, coords, pane, colorOf2, extent = "range"','\n  emitSeries(','full',h=>h.emitCandlesAggregated(g,bars,0,4,coords,{},()=>'up'))
  assert.deepEqual(at(c.drawn,10),[['line',10.5,92,10.5,92.5]])
  assert.deepEqual(at(g.drawn,10),[['rect',9.5,92,1,0.5]])
})
