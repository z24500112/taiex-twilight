import {test} from 'node:test'
import assert from 'node:assert/strict'
import {readFileSync} from 'node:fs'
import {addDays,candleFinder,freeColor,linesOf,listedMarks,newTag,scriptKey,seenLines,selectedTexts,shownLines,tagColorNames,tagMarks,tagOrigin,tagProblem,tagTexts,unusableScreen} from '../src/chart-tags.ts'
import {layoutTags,tagShapes,textWidth} from '../src/chart-tag-layout.ts'
import {tagSeries} from '../src/echart-tags.ts'
import * as echarts from 'echarts/core'
import {CandlestickChart,CustomChart} from 'echarts/charts'
import {GridComponent,DataZoomComponent} from 'echarts/components'
import {SVGRenderer} from 'echarts/renderers'

const open = (date,time = '09:00') => Date.parse(`${date}T${time}:00+08:00`)
const bar = (time,high,low,extra = {}) => ({time,high,low,...extra})
const daily = [bar(open('2026-12-24'),12,10),bar(open('2026-12-25'),13,11),bar(open('2026-12-28'),14,12),bar(open('2026-12-29'),15,13,{forming:true})]
const label = (x,text,extra = {}) => ({x,text,xloc:'bar_index',yloc:'price',y:11,style:'label_center',...extra})

test('each text is found on the candle it was drawn on, on the side of it that the script chose', () => {
  const texts = tagTexts({labels:[
    label(0,'高點',{y:12}),label(0,'低點',{y:10}),label(1,'朝下',{style:'label_down',y:11}),label(1,'朝上',{style:'label_up',y:13}),
    label(2,'上方',{yloc:'abovebar',y:0}),label(2,'下方',{yloc:'belowbar',y:0}),
    {x:open('2026-12-25'),xloc:'bar_time',yloc:'belowbar',y:0,text:'依時間',tooltip:' 說明 '},
    label(5,'右側'),label(-1,'圖外'),label(0,'  '),label(NaN,'沒有位置'),{x:1,xloc:'bar_index'},
  ]},daily)
  assert.deepEqual(texts.map(t => [t.text,new Date(t.time+8*3600_000).toISOString().slice(8,10),t.side,t.forming]),[
    ['高點','24','above',false],['低點','24','below',false],['朝下','25','above',false],['朝上','25','below',false],
    ['上方','28','above',false],['下方','28','below',false],['依時間','25','below',false],['右側','29','below',true]])
  assert.equal(texts[6].tooltip,' 說明 ')
  // On a pane of its own the script's heights are no prices.
  assert.equal(tagTexts({labels:[label(0,'RSI',{y:3})]},daily,false)[0].side,'above')
  assert.deepEqual(tagTexts({labels:[]},daily),[])
  assert.deepEqual(tagTexts({labels:[label(0,'x')]},[]),[])
})
test('bar numbers count from the candle the script began on', () => {
  assert.equal(tagTexts({labels:[label(1,'x')],anchorTime:daily[1].time},daily)[0].time,daily[2].time)
  assert.deepEqual(tagTexts({labels:[label(1,'x')],anchorTime:1},daily),[])
})
test('a text is read line by line as the server reads it', () => {
  for (const {text,phrases,lines,shown} of JSON.parse(readFileSync(new URL('../../testdata/pine-text-lines.json',import.meta.url),'utf8'))) {
    assert.deepEqual([...new Set(linesOf(text))],lines,text)
    assert.deepEqual(shownLines(text,{match:'any',phrases}),shown,text)
    assert.deepEqual(shownLines(text,{match:'drawn',phrases:[]}),lines.slice(0,1),text)
  }
})
test('a tag has one mark for each side of a candle, with all it wrote there', () => {
  const texts = [{time:1,side:'above',text:'買進\n量 2 倍',forming:false},{time:1,side:'above',text:'買進\n第二次',tooltip:'說明',forming:false},
    {time:1,side:'below',text:'買進',forming:false},{time:2,side:'above',text:'賣出',forming:true},{time:9,side:'above',text:'買進',forming:false}]
  const tags = [{id:7,name:'買',color:'red',match:'any',phrases:['買進','第二'],source:'a'},{id:8,name:'全部',color:'blue',match:'drawn',phrases:[],source:'a'},
    {id:9,name:'還沒算',color:'gold',match:'drawn',phrases:[],source:'b'}]
  const marks = tagMarks(tags,source => source === 'a' ? texts : undefined,time => time < 3 ? time : -1)
  assert.deepEqual(marks.map(m => [m.tag,m.index,m.side,m.lines,m.forming]),[
    [7,1,'above',['買進','第二次'],false],[7,1,'below',['買進'],false],[8,2,'above',['賣出'],true]])
  // What one tag says, the one that shows every text does not say again: whichever was made first.
  assert.deepEqual(tagMarks([tags[1],tags[0]],() => texts,time => time < 3 ? time : -1),marks)
  assert.deepEqual(tagMarks([tags[1]],() => texts,time => time < 3 ? time : -1).map(m => [m.index,m.side]),[[1,'above'],[1,'below'],[2,'above']])
  assert.deepEqual(marks[0].full,['買進\n量 2 倍','買進\n第二次\n說明'])
  assert.deepEqual(seenLines(texts).slice(0,2),[{text:'買進',stocks:2},{text:'第二次',stocks:1}])
})
test('the page finds its own candle by time, and no neighbour of another day', () => {
  const days = ['2026-12-24','2026-12-25'], find = candleFinder(days.map(day => open(day,'00:00')),days)
  assert.equal(find(open('2026-12-25')),1)
  assert.equal(find(open('2026-12-28')),-1)
  assert.equal(find(open('2026-12-23')),-1)
  const minutes = ['09:00','09:05',null,'13:00'].map(t => t ? open('2026-12-25',t) : NaN), minute = candleFinder(minutes,minutes.map(t => t === t ? '2026-12-25' : ''))
  assert.equal(minute(open('2026-12-25','09:05')),1)
  assert.equal(minute(open('2026-12-25','09:07')),1)
  assert.equal(minute(open('2026-12-25','13:00')),3)
  assert.equal(candleFinder([],[])(1),-1)
})

const plot = {x:10,y:20,width:600,height:260}
const mark = (index,extra = {}) => ({tag:1,name:'買',color:'red',index,side:'above',lines:['買進'],full:['買進'],forming:false,...extra})
const candles = (count,high = 120,low = 170) => Array.from({length:count},(_,i) => ({x:plot.x+plot.width/count*(i+.5),high,low,top:high+10,bottom:low-10,half:plot.width/count*.3}))
const meet = (a,b) => a.x < b.x+b.width && b.x < a.x+a.width && a.y < b.y+b.height && b.y < a.y+a.height
test('boxes stay in the chart, clear of each other, of the high and low marks and of the candles', () => {
  const row = candles(40), taken = [{x:300,y:80,width:90,height:24}]
  const marks = Array.from({length:40},(_,i) => mark(i,{side:i%2 ? 'below' : 'above',lines:i%3 ? ['買進'] : ['帶量主攻 +3.2%','第二行']}))
  const placed = layoutTags(marks,row,0,plot,taken), boxes = placed.filter(p => p.box)
  assert.equal(placed.length,40)
  assert.ok(boxes.length > 10,String(boxes.length))
  for (const [i,p] of boxes.entries()) {
    const {box} = p
    assert.ok(box.x >= plot.x && box.y >= plot.y && box.x+box.width <= plot.x+plot.width && box.y+box.height <= plot.y+plot.height)
    assert.ok(p.mark.side === 'above' ? box.y+box.height < 120 : box.y > 170)
    for (const other of [...taken,...boxes.slice(0,i).map(o => o.box)]) assert.ok(!meet(box,other),JSON.stringify([box,other]))
  }
  // Those without room are dots on their own candle.
  for (const p of placed.filter(p => !p.box)) assert.ok(p.dot.x === row[p.mark.index].x && (p.mark.side === 'above' ? p.dot.y < 120 : p.dot.y > 170))
})
test('where room is short the latest have it', () => {
  const placed = layoutTags(Array.from({length:300},(_,i) => mark(i)),candles(300),0,plot)
  assert.ok(placed.at(-1).box && placed.at(-1).mark.index === 299)
  assert.ok(placed.some(p => !p.box))
})
test('days in a row that say the same have the word now and then, close to the candles, and a dot each', () => {
  // A rise and a fall, selected all along.
  const row = candles(120).map((c,i) => {const up = 60*Math.sin(i/12); return {...c,high:130-up,low:150-up,top:134-up,bottom:146-up}})
  const placed = layoutTags(Array.from({length:120},(_,i) => mark(i,{side:'below',lines:['進場']})),row,0,plot), boxes = placed.filter(p => p.box)
  assert.equal(placed.length,120)
  assert.ok(boxes.length >= 6 && boxes.length < 30,String(boxes.length))
  assert.equal(placed.at(-1).lines[0],'進場')
  // Only the first of them, which has nothing beside it, may stand further off.
  for (const {box,x,mark:{index}} of boxes.slice(0,-1)) {
    assert.ok(box.y-row[index].low <= 21 && box.y > row[index].low,JSON.stringify([index,box,row[index]]))
    assert.ok(x >= box.x-9 && x <= box.x+box.width+9)
  }
})
test('two tags on one candle stand above each other, and their dots too', () => {
  const [a,b] = layoutTags([mark(5),mark(5,{tag:2,color:'blue'})],candles(20),0,plot)
  assert.ok(a.box && b.box && !meet(a.box,b.box))
  // No room at all above: dots.
  const dots = layoutTags([mark(5),mark(5,{tag:2})],candles(20,30,170),0,plot)
  assert.deepEqual(dots.map(p => p.box),[undefined,undefined])
  assert.notEqual(dots[0].dot.y,dots[1].dot.y)
})
test('the last candle, at the edge beside the highest price, has its words to its side', () => {
  const row = candles(6), high = {x:480,y:22,width:80,height:24}
  row[5] = {...row[5],high:52,low:200,top:90,bottom:180}
  const [p] = layoutTags([mark(5,{forming:true})],row,0,plot,[high,{x:565,y:22,width:45,height:20}])
  assert.ok(p.box && !meet(p.box,high) && p.box.x+p.box.width < row[5].x,JSON.stringify(p))
  assert.deepEqual(p.leader[0],[row[5].x,50])
  assert.equal(p.leader[1][0],p.box.x+p.box.width)
})
test('marks of candles that are not on screen are left out, long lines cut and many lines counted', () => {
  assert.deepEqual(layoutTags([mark(3),mark(30)],candles(10),20,plot).map(p => p.mark.index),[])
  assert.deepEqual(layoutTags([mark(25)],candles(10),20,plot).map(p => p.mark.index),[25])
  const [p] = layoutTags([mark(5,{lines:['很長'.repeat(20),'二','三','四']})],candles(20),0,plot)
  assert.equal(p.lines.length,3)
  assert.ok(p.lines[0].endsWith('…') && textWidth(p.lines[0]) <= 18*12)
  assert.equal(p.lines[2],'…還有 2 行')
  // On a phone sooner.
  const [q] = layoutTags([mark(5,{lines:['買進 站上 5 日線']})],candles(20).map((c,i) => ({...c,x:12.5*(i+.5)})),0,{x:0,y:20,width:250,height:260})
  assert.ok(q.box && q.lines[0].startsWith('買進') && q.lines[0].endsWith('…') && q.box.width < 95,JSON.stringify(q))
  assert.deepEqual(layoutTags([mark(0)],candles(1),0,{x:0,y:0,width:20,height:20}),[])
})
test('a candle under way has a broken line, on the minute chart as on the daily one', () => {
  const shapes = tagShapes(layoutTags([mark(5,{forming:true}),mark(12)],candles(20),0,plot))
  assert.deepEqual(shapes.filter(s => s.type === 'rect').map(s => s.style.lineDash),[[3,3],undefined])
})
test('the minute chart draws the tags on its candles after a zoom', () => {
  echarts.use([CandlestickChart,CustomChart,GridComponent,DataZoomComponent,SVGRenderer])
  const bars = Array.from({length:60},(_,i) => i === 30 ? null : {open:100+i%5,close:101+i%5,low:99+i%5,high:103+i%5})
  const from = 20, marks = [mark(25,{lines:['買進']}),mark(40,{side:'below',lines:['賣出']})]
  const chart = echarts.init(null,null,{renderer:'svg',ssr:true,width:700,height:400})
  try {
  chart.setOption({animation:false,grid:{left:10,right:60,top:20,height:300},xAxis:{type:'category',data:bars.map((_,i) => String(i))},yAxis:{scale:true,boundaryGap:['20%','20%']},
    dataZoom:[{type:'inside',startValue:from,endValue:59}],series:[{type:'candlestick',data:bars.map(b => b ? [b.open,b.close,b.low,b.high] : [null,null,null,null])},
      tagSeries(marks,bars.slice(from),from,[])]})
  const svg = chart.renderToSVGString()
  assert.match(svg,/買進/); assert.match(svg,/賣出/)
  } finally { chart.dispose() }
})

test('the days a template selected say 進場 under their own candles, beside what a script says there', () => {
  const days = ['2026-12-24','2026-12-25','2026-12-28'], find = candleFinder(days.map(day => open(day,'00:00')),days)
  const screener = {id:3,kind:'screener',name:'突破',color:'gold',match:'drawn',phrases:[],source:'',screener_id:9,screener:'突破六十日高',version:'v1'}
  const script = {id:4,kind:'script',name:'買',color:'red',match:'any',phrases:['買'],source:'a',screener_id:null}
  assert.equal(tagOrigin(screener).key,'screener:9:v1')
  assert.notEqual(tagOrigin({...screener,version:'v2'}).key,tagOrigin(screener).key)
  assert.equal(tagOrigin(script).key,'a')
  const said = {'screener:9:v1':selectedTexts(['2026-12-23','2026-12-24','2026-12-28'],'突破六十日高'),a:[{time:open('2026-12-28'),side:'below',text:'買進',forming:false}]}
  const marks = tagMarks([screener,script],key => said[key],find)
  assert.deepEqual(marks.map(m => [m.tag,m.index,m.side,m.lines,m.forming]),[[3,0,'below',['進場'],false],[4,2,'below',['買進'],false],[3,2,'below',['進場'],false]])
  assert.deepEqual(marks[0].full,['進場\n選股範本「突破六十日高」選中'])
  const [a,b] = layoutTags(marks.slice(1),candles(3),0,plot)
  assert.ok(a.box && b.box && !meet(a.box,b.box) && a.box.y > 170 && b.box.y > 170)
})
test('the list has the newest first, of one tag or by its words', () => {
  const marks = [mark(1,{full:['買進\nBreakout 5 日線']}),mark(4,{tag:2,name:'出場',lines:['賣出'],full:['賣出']}),mark(9)]
  assert.deepEqual(listedMarks(marks,0,'').map(m => m.index),[9,4,1])
  assert.deepEqual(listedMarks(marks,1,' ').map(m => m.index),[9,1])
  assert.deepEqual(listedMarks(marks,0,'breakout').map(m => m.index),[1])
  assert.deepEqual(listedMarks(marks,0,'出場').map(m => m.index),[4])
  assert.deepEqual(listedMarks(marks,2,'買').map(m => m.index),[])
  assert.equal(marks[0].index,1)
})
test('a template that reads a script or 盤中價 is not offered, and one is needed', () => {
  const plain = {condition:{op:'and',children:[{op:'gt',left:{field:'close'},right:{value:1}}]},sort:{field:'close'}}
  assert.equal(unusableScreen(plain),'')
  assert.match(unusableScreen({...plain,pine:{}}),/Pine/)
  assert.match(unusableScreen({condition:{op:'and',children:[{op:'pine_text',text:{script:'x',name:'x',match:'any',phrases:['x']}}]}}),/Pine/)
  assert.match(unusableScreen({...plain,sort:{field:'intraday_price',at:'10:00'}}),/盤中價/)
  const draft = newTag('red','5','screener')
  assert.deepEqual([draft.timeframes,draft.match],[['1D'],'drawn'])
  assert.equal(tagProblem(draft).field,'tag-screener')
  assert.equal(tagProblem({...draft,screener_id:9}).field,'tag-name')
  assert.equal(tagProblem({...draft,screener_id:9,name:'突破'}),null)
  assert.equal(addDays('2026-03-01',-1),'2026-02-28')
})
test('a script has a short name of its own', () => {
  const long = 'plot(close)\n'.repeat(20_000)
  assert.ok(scriptKey(long).length < 30)
  assert.equal(scriptKey(long),scriptKey(long.slice()))
  assert.equal(new Set([long,long+' ',' '+long,long.replace('close','open_'),'',' '].map(scriptKey)).size,6)
})
test('a new tag begins with a colour of its own, and what it lacks is said', () => {
  const draft = newTag(freeColor([{color:'gold'},{color:'red'}]),'5')
  assert.equal(draft.color,'green')
  assert.deepEqual(draft.timeframes,['1D','5'])
  assert.deepEqual(newTag('gold','1D').timeframes,['1D'])
  assert.equal(freeColor(Object.keys(tagColorNames).map(color => ({color}))),'gold')
  assert.equal(tagProblem(draft).field,'tag-script')
  const whole = {...draft,source:'x',name:'買',phrases:['買']}
  assert.equal(tagProblem(whole),null)
  assert.equal(tagProblem({...whole,name:' '}).field,'tag-name')
  assert.equal(tagProblem({...whole,phrases:[]}).field,'tag-phrases')
  assert.equal(tagProblem({...whole,phrases:[],match:'drawn'}),null)
  assert.equal(tagProblem({...whole,timeframes:[]}).field,'tag-timeframes')
})
