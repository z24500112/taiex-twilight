import {before, test} from 'node:test'
import assert from 'node:assert/strict'
import {Worker} from 'node:worker_threads'
import * as acorn from 'acorn'
import {workerBundle} from '../pine-worker-build.ts'
import {historyFreePass, serverRuntime} from '../src/pine-server-runtime.ts'

// Which storage calls a transpiled program keeps, by variable.
function marked(code) {
  const program=acorn.parse(code,{ecmaVersion:'latest'})
  const changed=historyFreePass(program)
  const calls={}
  const walk=n=>{
    if(!n||typeof n!=='object')return
    if(Array.isArray(n)){n.forEach(walk);return}
    if(n.type==='CallExpression'&&n.callee.type==='MemberExpression'&&n.callee.object.name==='$'&&/init/i.test(n.callee.property.name))
      calls[n.arguments[0].property.name]=n.callee.property.name
    for(const k in n)if(k!=='start'&&k!=='end')walk(n[k])
  }
  walk(program)
  return {changed,calls}
}

test('only variables read on their own bar lose their history', ()=>{
  const {changed,calls}=marked(`
    $.let.today = $.init($.let.today, 1); x = $.get($.let.today, 0)
    $.let.back = $.init($.let.back, 1); x = $.get($.let.back, 1)
    $.let.passed = $.init($.let.passed, 1); f($.let.passed)
    $.let.raw = $.init($.let.raw, 1); y = $.let.raw
    $.let.dynamic = $.init($.let.dynamic, 1); x = $.get($.let.dynamic, n)
    $$.var.count = $.initVar($$.var.count, 0); $.set($$.var.count, $.get($$.var.count, 0) + 1)
    $$.let.local = $.init($$.let.local, close); x = $.get($$.let.local, 0)
  `)
  assert.equal(changed,3)
  assert.deepEqual(calls,{today:'stockInitFree',back:'init',passed:'init',raw:'init',dynamic:'init',count:'stockInitVarFree',local:'stockInitFree'})
})

// The engine's tree shares nodes; each place a node sits in is a use.
test('a node shared by several places is judged at every place', ()=>{
  const program=acorn.parse(`
    $.let.a = $.init($.let.a, 1); x = $.get($.let.a, 0); y = $.get($.let.a, 1)
    $.let.b = $.init($.let.b, 1); x = $.get($.let.b, 0); y = $.get($.let.b, 2)
    $.let.c = $.init($.let.c, 1); x = $.get($.let.c, 0)`,{ecmaVersion:'latest'})
  const value=i=>program.body[i].expression.right
  // $.let.a: one node for today's value and for the bar before.
  value(2).arguments[0]=value(1).arguments[0]
  // $.let.b: one node for its storage and for two bars back.
  value(5).arguments[0]=value(3).arguments[0]
  // $.let.c: today's value only, read by one call in two places.
  program.body.push({type:'ExpressionStatement',expression:{type:'AssignmentExpression',operator:'=',left:{type:'Identifier',name:'z'},right:value(7)}})
  // One callee for the storage of all three.
  const callee=value(0).callee
  value(3).callee=callee
  value(6).callee=callee
  assert.equal(historyFreePass(program),1)
  assert.equal(value(0).callee.property.name,'init')
  assert.equal(value(3).callee.property.name,'init')
  assert.equal(value(6).callee.property.name,'stockInitFree')
  assert.equal(callee.property.name,'init')
})

test('a tree that holds itself is left as it is', ()=>{
  const program=acorn.parse('$.let.a = $.init($.let.a, 1); x = $.get($.let.a, 0)',{ecmaVersion:'latest'})
  program.body[1].expression.right.arguments.push(program.body[1])
  assert.equal(historyFreePass(program),0)
  assert.equal(program.body[0].expression.right.callee.property.name,'init')
})

let bundle,server
before(async()=>{
  bundle=new TextDecoder().decode(await workerBundle())
  server=serverRuntime(bundle)
})

test('the server finds each change in the engine it builds, or runs it as it is', ()=>{
  assert.equal(server.optimized,true,server.problem)
  assert.ok(server.code.startsWith('globalThis.stockHistoryFree=('))
  for(const part of ['globalThis.stockHistoryFree&&globalThis.stockHistoryFree(','stockInitFree(a,b,c){','stockInitVarFree(a,b,c){','.stockNoHistory)continue;'])
    assert.equal(server.code.split(part).length-1,1,part)
  const other=serverRuntime('const engine = "another version"')
  assert.equal(other.optimized,false)
  assert.equal(other.code,'const engine = "another version"')
  assert.match(other.problem,/找不到引擎的修改位置/)
})

const day=86_400_000, open=Date.UTC(2025,1,3,1)
const bars=Array.from({length:240},(_,i)=>({time:open+i*day,closeTime:open+i*day+4.5*3600_000,
  open:100+Math.sin(i/5)*10,high:106+Math.sin(i/5)*10+(i%7),low:94+Math.sin(i/5)*10-(i%5),close:100+Math.sin(i/4)*12,volume:500+i*3}))
// Each day's five hourly bars, for the requests of a shorter timeframe (a
// notification's one-minute candles are the same kind of request).
const hourly=bars.flatMap((b,i)=>Array.from({length:5},(_,h)=>{const t=b.time+h*3600_000,c=b.open+(b.close-b.open)*(h+1)/5+Math.cos(i+h)
  return {time:t,closeTime:t+3600_000,open:c-0.5,high:c+1+(h%2),low:c-1-(i%3),close:c,volume:100+h*10+i}}))
const symbol=ticker=>({ticker:ticker.split(':').at(-1),tickerid:ticker,prefix:ticker.split(':')[0],type:'stock',currency:'TWD',timezone:'Asia/Taipei',session:'0900-1330'})
const resource=(kind,args)=>kind==='calendar'?[]:kind==='symbol'?symbol(args[0]):
  kind==='bars'&&args[1]==='60'?hourly.filter(b=>(args[2]?.from==null||b.time>=args[2].from)&&(args[2]?.to==null||b.time<=args[2].to)):null

// A script's whole chart: every series' values and the screener's reading.
// With count, the variables the server's pass changed are counted too.
const counting=`Object.defineProperty(globalThis,'stockHistoryFree',{configurable:true,set(f){this.__pass=f},
  get(){return p=>{const n=this.__pass(p);process.stderr.write('history-free '+n+'\\n');return n}}});`
function run(code,source,count=false) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`+(count?counting:'')+code,{eval:true,stderr:true})
    let changed=0
    worker.stderr.on('data',d=>{for(const m of String(d).matchAll(/history-free (\d+)/g))changed+=Number(m[1])})
    const timer=setTimeout(()=>finish(Error('worker timed out')),30_000)
    let model
    function finish(error,result){clearTimeout(timer);void worker.terminate();if(error)reject(error);else resolve(result)}
    worker.on('error',finish)
    worker.on('message',m=>{
      if(m.kind==='error'||m.kind==='fatal')finish(Error(m.message))
      if(m.kind==='model')model=m.value
      if(m.kind==='read')worker.postMessage({kind:'data',id:m.id,value:resource(m.resource,m.args)})
      if(m.kind==='done')worker.postMessage({kind:'screener',id:7})
      if(m.kind==='reply'&&m.id===7)finish(null,count?{model,view:m.value,changed}:{model,view:m.value})
    })
    worker.postMessage({kind:'execute',source,instanceId:'screen',request:{
      market:{symbol:'TWSE:2330',timeframe:'1D',symbolInfo:{ticker:'2330',tickerid:'TWSE:2330',mintick:0.01,timezone:'Asia/Taipei',currency:'TWD',session:'0900-1330'}},
      mode:'static',bars}})
  })
}

const scripts={
  'history, var and functions':`//@version=6
indicator("h")
f(x) =>
    y = x * 2
    z = y + 1
    z + nz(z[1])
g(src, n) =>
    float s = 0.0
    for i = 0 to n - 1
        s += src[i]
    s / n
var int count = 0
count += close > open ? 1 : 0
a = close - open
b = a * 2
c = ta.sma(b, 5)
d = b[3]
e = f(close)
h = g(close, 4)
var float last = na
if close > close[1]
    last := close
k = na(last) ? 0.0 : last
plot(count, "count")
plot(c, "sma")
plot(d, "back")
plot(e, "f")
plot(h, "g")
plot(k, "last")
plot(a + b, "today")
[wk, wk2] = request.security(syminfo.tickerid, "60", [e + count, h[1]])
plot(wk, "weekly")
plot(wk2, "weekly back")`,
  'conditions and tuples':`//@version=6
indicator("t")
pair(x) =>
    hi = x + 1
    lo = x - 1
    [hi, lo]
[u, l] = pair(close)
m = math.max(u, high)
n = 0.0
if bar_index % 3 == 0
    n := m
else
    n := l
p = ta.ema(n, 3)
q = n > n[2] ? 1 : -1
var float acc = 0.0
acc := acc + q
plot(m, "m")
plot(n, "n")
plot(p, "ema")
plot(acc, "acc")
plotshape(q > 0, "up")
alertcondition(q > 0, "Up", "up")
wk = request.security(syminfo.tickerid, "60", acc + n)
plot(wk, "weekly")`,
}

for (const [title,source] of Object.entries(scripts)) {
  test(`the server's engine draws the same chart as the stock page's: ${title}`, async()=>{
    const [plain,{changed,...fast}]=await Promise.all([run(bundle,source),run(server.code,source,true)])
    assert.ok(changed>=3,`the pass changed ${changed} variables`)
    assert.deepEqual(fast,plain)
    assert.ok(plain.model.series.length>=5)
  })
}
