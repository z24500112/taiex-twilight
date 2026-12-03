import assert from 'node:assert/strict'
import test from 'node:test'
import {paintPinePlot,paintPineStepDiamond,pineDiamondContour,pineStrokePattern,visitPineDashes} from '../src/pine-plot-geometry.ts'

function render(kind,name,values,{first=0,last=values.length-1,offset=0,join=false,base=0}={}){
  const calls={line:[],area:[],diamond:[]}
  const painter=Object.fromEntries(Object.keys(calls).map(key=>[key,(...args)=>calls[key].push(args)]))
  const points=values.map(value=>({value}))
  const style={color:'blue',width:2,pinePlotStyle:name,pineJoin:join,base}
  const handled=paintPinePlot({kind,style,points},first,last,offset,i=>i,p=>p,painter)
  assert.deepEqual(points.map(p=>p.value),values)
  return {...calls,handled}
}

test('continuous and broken lines spanning a viewport containing only missing bars',()=>{
  const bars=[12,null,null,null,16]
  const viewport={first:4,last:4,offset:2}
  assert.deepEqual(render('line','line',bars,viewport).line,[[2,12,6,16,'blue',2]])
  assert.deepEqual(render('line','linebr',bars,viewport).line,[])
  assert.deepEqual(render('line','line',[null,null,4,null,null]).line,[])
  assert.deepEqual(render('line','linebr',[1,2,null,3,4]).line,[[0,1,1,2,'blue',2],[3,3,4,4,'blue',2]])
})

test('plot dash origins follow the latest point of each connected stroke',()=>{
  const paths=[]
  const style={color:'blue',width:2,pinePlotStyle:'linebr',lineStyle:'dashed'}
  const points=[{value:1},{value:2},{value:3},{value:null},{value:5},{value:6,color:'red'},{value:7}]
  paintPinePlot({kind:'line',points,style},0,6,0,i=>i,v=>v,{
    line:assert.fail,area:assert.fail,diamond:assert.fail,path:(v,c)=>paths.push([v,c]),
  })
  assert.deepEqual(paths,[[[[2,3],[1,2],[0,1]],'blue'],[[[5,6],[4,5]],'red'],[[[6,7],[5,6]],'blue']])
})

test('WebGL dashes retain their phase across corners and outside the pane',()=>{
  const pane={left:0,top:0,width:100,height:100}
  const strokes=(v,style,w,b=pane)=>{
    const out=[]
    visitPineDashes(v,pineStrokePattern(style,w),b,0,part=>out.push(part))
    return out
  }
  assert.deepEqual(strokes([[20,10],[17,10],[17,15],[17,25]],'dashed',1),[
    [[20,10],[17,10],[17,12]],[[17,18],[17,23]],
  ])
  assert.deepEqual(strokes([[20,0],[0,0]],'dotted',2),[[[20,0],[18,0]],[[12,0],[10,0]],[[4,0],[2,0]]])
  assert.deepEqual(strokes([[1100011,5],[0,5]],'dashed',1,{...pane,width:11}),[[[11,5],[6,5]]])
})

test('area fills split where a segment crosses its baseline and respect missing bars',()=>{
  const bars=[-10,null,10]
  assert.deepEqual(render('area','area',bars,{base:5}).area,[
    [0,-10,1.5,5,5,'blue'],[1.5,5,2,10,5,'blue']])
  assert.deepEqual(render('area','areabr',bars,{base:5}).area,[])
})

test('stepped paths turn at half slots, hold over gaps, and mark changes and resumptions',()=>{
  const bars=[12,null,14,14,null,14,12]
  const step=render('step','stepline_diamond',bars)
  assert.deepEqual(step.diamond,[[0,12,2,'blue'],[1.5,14,2,'blue'],[4.5,14,2,'blue'],[5.5,12,2,'blue']])
  const paths=name=>render('step',name,bars).line.map(args=>args.slice(0,4))
  assert.deepEqual(paths('steplinebr'),[[0,12,0.5,12],[1.5,14,2.5,14],[2.5,14,3.5,14],[4.5,14,5.5,14],
    [5.5,14,5.5,12],[5.5,12,6,12]])
  assert.deepEqual(paths('stepline'),[[0,12,0.5,12],[0.5,12,1.5,12],[1.5,12,1.5,14],[1.5,14,2.5,14],
    [2.5,14,3.5,14],[3.5,14,4.5,14],[4.5,14,5.5,14],[5.5,14,5.5,12],[5.5,12,6,12]])
  assert.deepEqual(render('step','steplinebr',[null,2,null],{offset:2}).line,[[2.5,2,3.5,2,'blue',2]])
  const panned=render('step','stepline_diamond',[1,1,1,1,1],{first:3,last:3})
  assert.deepEqual(panned.diamond,[])
})

test('diamond markers have a translucent surround and an opaque center in both backends',()=>{
  for(const [width,radius] of [[1,4],[2,7],[4,10]]){
    const fills=[]
    paintPineStepDiamond(width,(r,opacity)=>fills.push([r,opacity]))
    assert.deepEqual(fills,[[radius*2.5,0.15],[radius,1]])
  }
  assert.ok(pineDiamondContour.every(([x,y])=>Math.abs(x)+Math.abs(y)<=1+Number.EPSILON))
})

test('legacy default opacity belongs to the stroke and preserves the plotted colors',()=>{
  const style={color:'#304ffe',width:2,pinePlotStyle:'line',pineLegacyStroke:true}
  const points=[{value:1},{value:1},{value:2,color:'#ff6d0080'}],colors=[]
  paintPinePlot({kind:'line',style,points},0,2,0,x=>x,y=>y,{
    line:(_x0,_y0,_x1,_y1,color)=>colors.push(color),area:assert.fail,diamond:assert.fail,
  })
  assert.deepEqual(colors,['#304ffea6','#ff6d0080'])
  assert.equal(style.color,'#304ffe')
  assert.equal(points[2].color,'#ff6d0080')
})

test('point markers keep their Vela glyph and draw a one-pixel line only for join',()=>{
  for(const name of ['cross','circles']){
    assert.deepEqual(render(name,name,[1,2]).line,[])
    const joined=render(name,name,[1,null,2],{join:true})
    assert.equal(joined.handled,false)
    assert.deepEqual(joined.line,[[0,1,2,2,'blue',1]])
  }
  assert.equal(render('columns','columns',[1,2]).handled,false)
  assert.equal(render('histogram','histogram',[1,2]).handled,false)
  assert.equal(render('step','line',[1,2]).handled,false)
})
