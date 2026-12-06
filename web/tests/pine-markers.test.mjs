import {after, before, test} from 'node:test'
import assert from 'node:assert/strict'
import {spawn} from 'node:child_process'
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createInterface} from 'node:readline'
import {markersAddonBundle, screenHostBundle, workerBundle} from '../pine-worker-build.ts'
import {pineMarkers} from '../src/pine-markers.ts'

// The server's three files, as a Pine build installs them side by side.
let dir
before(async()=>{
  dir=mkdtempSync(join(tmpdir(),'pine-markers-'))
  writeFileSync(join(dir,'pine-runtime.js'),await workerBundle())
  writeFileSync(join(dir,'pine-screen-host.cjs'),await screenHostBundle())
  writeFileSync(join(dir,'pine-markers-addon.js'),await markersAddonBundle())
})
after(()=>rmSync(dir,{recursive:true,force:true}))

/** Asks the host, started as the server starts it, which texts a script draws. */
function analyze(source,{nodeArgs=[],libraries={}}={}) {
  return new Promise((resolve,reject)=>{
    const host=spawn(process.execPath,[...nodeArgs,join(dir,'pine-screen-host.cjs')],{stdio:['pipe','pipe','pipe'],
      env:{PATH:process.env.PATH,SystemRoot:process.env.SystemRoot}})
    const timer=setTimeout(()=>{host.kill();reject(Error('host timed out'))},60_000)
    let stderr=''
    host.stderr.on('data',chunk=>{stderr+=chunk})
    host.on('exit',code=>{clearTimeout(timer);reject(Error('host exited '+code+': '+stderr))})
    const say=message=>host.stdin.write(JSON.stringify(message)+'\n')
    createInterface({input:host.stdout}).on('line',line=>{
      const message=JSON.parse(line)
      if(message.kind==='ready')say({kind:'analyze',id:3,source})
      if(message.kind==='read'){
        const found=libraries[message.path]
        say({kind:'data',id:message.id,status:found?200:404,body:found?{source:found}:{error:'找不到函式庫'}})
      }
      if(message.kind==='analysis'){clearTimeout(timer);host.removeAllListeners('exit');host.stdin.end();resolve(message)}
    })
  })
}

const fixture=readFileSync(new URL('./fixtures/pine-notify-markers.pine',import.meta.url),'utf8')
const row=c=>[c.text,c.kinds.join('+'),c.lines,c.dynamic]

test('the phrases a script can draw on candles are read from its syntax tree', async()=>{
  const result=await analyze(fixture)
  assert.equal(result.error,undefined)
  assert.equal(result.id,3)
  assert.equal(result.title,'通知剖析範例')
  // 8 label.new, 2 set_text on a label, 2 plotshape texts, 3 plotchar chars and texts.
  assert.equal(result.sinks,15)
  // str.tostring() and timeframe.period put text on the chart no literal holds.
  assert.equal(result.dynamic,true)
  assert.deepEqual(result.candidates.map(row),[
    // An input's choices reach the label; its title does not.
    ['提醒','label',[8],false],['訊號','label',[8],false],
    // A switch and an if with blocks, returned by functions.
    ['多方進場','label',[23],false],['空方進場','label',[24,74],false],['多方加碼','label',[25],false],['尚無事件','label',[26],false],
    ['乖離過大','label',[30],false],['乖離過小','label',[32],false],['乖離正常','label',[34],false],
    // A tuple, and a type's field read by a method.
    ['上軌','label',[41],false],['下軌','label',[41],false],['級','label',[44],false],
    ['(強勢)','label',[51],false],['(極強)','label',[51],false],['(轉強)','label',[51],false],
    ['D','label',[52],false],['分','label',[52],true],
    // Captions passed to a helper that joins them line by line.
    ['站上5MA','label',[56],false],['帶量主攻','label',[57],false],['帶量黃金交叉','label',[58],false],['黃金交叉','label',[58],false],
    ['過前高','label',[62],false],['分數:','label',[69],true],['跌破5MA','label',[74],false],
    ['狀態','label',[78],false],['多頭排列','label',[80],false],['空頭排列','label',[80],false],
    // The text around a str.format() placeholder.
    ['日線','label',[81],true],
    ['過冷','label',[83],false],['過熱','label',[83],false],['沸騰','label',[84],false],
    ['警戒','label',[92],false],['注意','label',[93],false],['突破','label',[95],false],['跌破','label',[97],false],
    // A symbol that is a label's whole text is kept; separators between phrases are not.
    ['▲','label',[101],false],
    ['金叉','shape',[107],false],['死叉','shape',[108],false],['爆','char',[109],false],['量增','char',[109],false],['★','char',[110],false]])
  const texts=new Set(result.candidates.map(c=>c.text))
  // Tooltips, titles, alerts, tables and boxes are not texts on candles.
  for(const absent of ['完整條件：','黃金交叉標記','死亡交叉標記','爆量','20MA','多方進場警示','{{ticker}} 多方進場通知','表格文字','區間','箱型文字',
    '顯示次要條件','顯示模式','完整','重點','【','】','｜','・','通知剖析範例'])assert.equal(texts.has(absent),false,absent)
})

test('a script that does not compile reports its diagnostic instead', async()=>{
  const result=await analyze('//@version=6\nindicator("broken")\nlabel.new(bar_index, high, "x"\n')
  assert.equal(result.candidates,undefined)
  assert.match(result.error,/\S/)
})

test('a script without texts on candles has no phrases', async()=>{
  const result=await analyze('//@version=6\nindicator("plain")\nplot(close, "收盤")\nplotshape(close > open, "只有標題")\n')
  assert.equal(result.error,undefined)
  assert.deepEqual(result.candidates,[])
  // plotshape() without a text draws only its shape.
  assert.equal(result.sinks,0)
  assert.equal(result.dynamic,false)
})

test('the host runs with Node limited to reading its own files', async()=>{
  const result=await analyze(fixture,{nodeArgs:['--permission','--allow-fs-read='+dir,'--allow-worker']})
  assert.equal(result.error,undefined)
  assert.equal(result.candidates.length,41)
})

test('the analysis follows text through shapes of code a tree can hold', ()=>{
  const literal=(value,line)=>({type:'Literal',value,_pos:line+':1'})
  const id=name=>({type:'Identifier',name})
  const call=(callee,...args)=>({type:'CallExpression',callee,args})
  const member=(object,property)=>({type:'MemberExpression',object:id(object),property:id(property),computed:false})
  const declare=(name,init)=>({type:'VariableDeclaration',declarations:[{type:'VariableDeclarator',id:id(name),init}]})
  const statement=expression=>({type:'ExpressionStatement',expression})
  const texts=body=>pineMarkers({type:'Program',body}).candidates.map(c=>c.text)
  // A variable that feeds itself ends: `text := text + "再加"`.
  assert.deepEqual(texts([declare('text',literal('開頭',1)),
    statement({type:'AssignmentExpression',operator:'=',left:id('text'),right:{type:'BinaryExpression',operator:'+',left:id('text'),right:literal('再加',2)}}),
    statement(call(member('label','new'),id('bar_index'),id('high'),id('text')))]),['開頭','再加'])
  // label.new(x, y) has no text; its y is not one.
  assert.equal(pineMarkers({type:'Program',body:[statement(call(member('label','new'),id('bar_index'),id('high')))]}).sinks,0)
  assert.deepEqual(pineMarkers({type:'Program',body:[]}),{candidates:[],sinks:0,dynamic:false})
})
