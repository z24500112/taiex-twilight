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

test('function parameters and param arrays keep history only when something reads it', ()=>{
  const program=acorn.parse(`
    const {ta, math, na, nz, request} = $.pine
    function f(a, b, c) {
      const $$ = $.peekCtx();
      a = $.stockFunctionParameter($$, 0, a);
      b = $.stockFunctionParameter($$, 1, b);
      c = $.stockFunctionParameter($$, 2, c);
      const p1 = ta.param(a, undefined, $.stockCheckStringLength($$.id + 'p1'));
      const p2 = ta.param(14, undefined, $.stockCheckStringLength($$.id + 'p2'));
      const t1 = ta.sma(p1, p2);
      const p3 = ta.param(b, undefined, $.stockCheckStringLength($$.id + 'p3'));
      const p4 = ta.param(c, undefined, $.stockCheckStringLength($$.id + 'p4'));
      const t2 = ta.crossover(p3, p4);
      const p5 = $.param(c, undefined, $.stockCheckStringLength($$.id + 'p5'));
      const p6 = $.param(2, undefined, $.stockCheckStringLength($$.id + 'p6'));
      return $.call(g, ["_fn0", "f():3"], p5, p6) + nz($.get(a, 0)) + t1 + t2;
    }
    function g(x, y) {
      const $$ = $.peekCtx();
      x = $.stockFunctionParameter($$, 0, x);
      y = $.stockFunctionParameter($$, 1, y);
      return $.get(x, 1) + $.get(y, 0);
    }
    const p7 = math.param(close, undefined, 'p7');
    const p8 = math.param(open, undefined, 'p8');
    const m = math.max(p7, p8);
    const p9 = request.param(close, undefined, 'p9');
    const p10 = $.param(high, 1, 'p10');
    x = $.get(p10, 0)`,{ecmaVersion:'latest'})
  const changed=historyFreePass(program)
  const stores={},ids={}
  const walk=n=>{
    if(!n||typeof n!=='object')return
    if(Array.isArray(n)){n.forEach(walk);return}
    if(n.type==='CallExpression'&&/stockFunctionParameter/.test(n.callee.property?.name??''))
      stores[n.arguments[2].name+(stores[n.arguments[2].name+'']?'2':'')]=n.callee.property.name
    if(n.type==='Literal'&&typeof n.value==='string'&&/^p\d+~?$/.test(n.value))ids[n.value.replace('~','')]=n.value.endsWith('~')
    for(const k in n)if(k!=='start'&&k!=='end')walk(n[k])
  }
  walk(program)
  // a: today and a moving average; b, c: a crossover reads the bar before;
  // x: g reads the bar before; y: today.
  assert.deepEqual(stores,{a:'stockFunctionParameterFree',b:'stockFunctionParameter',c:'stockFunctionParameter',
    x:'stockFunctionParameter',y:'stockFunctionParameterFree'})
  // p3, p4: crossover; p5, p6: passed to g, which copies today's value;
  // p9: request.param; p10: an offset.
  assert.deepEqual(ids,{p1:true,p2:true,p3:false,p4:false,p5:true,p6:true,p7:true,p8:true,p9:false,p10:false})
  assert.equal(changed,8)
})

// Which param arrays keep their history, by id, for a program of one version.
function arrays(code,version) {
  const program=acorn.parse(code,{ecmaVersion:'latest'})
  historyFreePass(program,version)
  const ids={}
  const walk=n=>{
    if(!n||typeof n!=='object')return
    if(Array.isArray(n)){n.forEach(walk);return}
    if(n.type==='Literal'&&typeof n.value==='string'&&/^p\d+~?$/.test(n.value))ids[n.value.replace('~','')]=n.value.endsWith('~')
    for(const k in n)if(k!=='start'&&k!=='end')walk(n[k])
  }
  walk(program)
  return ids
}

test("ta.change reads its source's past bars only before version 6", ()=>{
  const code=`
    const {ta, math} = $.pine
    const p1 = ta.param(close, undefined, 'p1'), p2 = ta.param(2, undefined, 'p2');
    const c = ta.change(p1, p2);
    const p3 = ta.param(close, undefined, 'p3'), p4 = ta.param(3, undefined, 'p4');
    const r = ta.roc(p3, p4);
    const p5 = ta.param(close, undefined, 'p5'), p6 = ta.param(12, undefined, 'p6'), p7 = ta.param(26, undefined, 'p7'), p8 = ta.param(9, undefined, 'p8');
    const [m] = ta.macd(p5, p6, p7, p8);
    const p9 = ta.param(close, undefined, 'p9'), p10 = ta.param(5, undefined, 'p10');
    const e = ta.ema(p9, p10);
    const p11 = math.param(close, undefined, 'p11'), p12 = math.param(1, undefined, 'p12'), p13 = math.param(open, undefined, 'p13');
    const k = math.round(p11, p12) + math.floor(p13);
    const p14 = math.param(close, undefined, 'p14'), p15 = math.param(3, undefined, 'p15');
    const s = math.sum(p14, p15);`
  // roc's and math.sum's source: a window filled from the past bars.
  const always={p2:true,p3:false,p4:true,p5:true,p6:true,p7:true,p8:true,p9:true,p10:true,p11:true,p12:true,p13:true,p14:false,p15:true}
  assert.deepEqual(arrays(code,6),{p1:true,...always})
  assert.deepEqual(arrays(code,5),{p1:false,...always})
  assert.deepEqual(arrays(code,null),{p1:false,...always})
})

test('constants the engine writes as identifiers count as constants', ()=>{
  const program=acorn.parse(`
    const {ta} = $.pine
    const p1 = ta.param(close, undefined, 'p1');
    const t = ta.sma(p1, 5);
    $.let.a = $.init($.let.a, 1); x = $.get($.let.a, 0)`,{ecmaVersion:'latest'})
  // As the engine builds them: 'p1' and 0 as identifiers named by their text.
  const id=program.body[1].declarations[0].init.arguments
  id[2]={type:'Identifier',name:"'p1'"}
  const get=program.body[4].expression.right
  get.arguments[1]={type:'Identifier',name:'0'}
  assert.equal(historyFreePass(program),2)
  assert.equal(id[2].name,"'p1~'")
  assert.equal(program.body[3].expression.right.callee.property.name,'stockInitFree')
})

test('the old fields of a call moved into a temporary are no use', ()=>{
  const program=acorn.parse(`
    const {ta} = $.pine
    const p1 = ta.param(close, undefined, 'p1');
    const p2 = ta.param(open, undefined, 'p2');
    const temp_1 = ta.sma(p1, 5);
    x = temp_1`,{ecmaVersion:'latest'})
  // As the engine leaves it: the identifier still holds the call it replaced.
  const temp=program.body[4].expression.right
  Object.assign(temp,{callee:acorn.parse('ta.crossover',{ecmaVersion:'latest'}).body[0].expression,
    arguments:[{type:'Identifier',name:'p1'},{type:'Identifier',name:'p2'}]})
  assert.equal(historyFreePass(program),2)
  assert.equal(program.body[1].declarations[0].init.arguments[2].value,'p1~')
  // p2 is read nowhere but in those old fields: nothing reads its history either.
  assert.equal(program.body[2].declarations[0].init.arguments[2].value,'p2~')
})

test('a parameter read through a shared node keeps its history', ()=>{
  const program=acorn.parse(`
    function f(a) {
      const $$ = $.peekCtx();
      a = $.stockFunctionParameter($$, 0, a);
      return $.get(a, 0) + $.get(a, 1);
    }`,{ecmaVersion:'latest'})
  const fn=program.body[0],ret=fn.body.body[2].argument
  // One identifier node for the parameter, as the engine builds it.
  const id=fn.params[0]
  fn.body.body[1].expression.left=id
  fn.body.body[1].expression.right.arguments[2]=id
  ret.left.arguments[0]=id
  ret.right.arguments[0]=id
  assert.equal(historyFreePass(program),0)
  assert.equal(fn.body.body[1].expression.right.callee.property.name,'stockFunctionParameter')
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
  for(const part of ['globalThis.stockHistoryFree&&globalThis.stockHistoryFree(','stockInitFree(a,b,c){','stockInitVarFree(a,b,c){',
    'stockFunctionParameterFree(a,b,c){','.stockNoHistory)continue;','==="params"&&'])
    assert.equal(server.code.split(part).length-1,1,part)
  // The pass is given the tree and the script's version.
  const [,tree,version]=server.code.match(/globalThis\.stockHistoryFree\(([\w$]+),([\w$]+)\);let /)
  assert.ok(server.code.includes(`${version}===null?`)&&tree!==version)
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
// With count, the variables the server's pass changed are counted too; with a
// version, the pass is told that version instead of the script's.
const counting=version=>`Object.defineProperty(globalThis,'stockHistoryFree',{configurable:true,set(f){this.__pass=f},
  get(){return (p,version)=>{const n=this.__pass(p,${version??'version'}),s=JSON.stringify(p,(k,v)=>k==='parent'?undefined:v);
    process.stderr.write('history-free '+n+' '+(s.match(/stockFunctionParameterFree/g)||[]).length+' '+(s.match(/p\\d+~/g)||[]).length+'\\n');return n}}});`
function run(code,source,count=false,version) {
  return new Promise((resolve,reject)=>{
    const worker=new Worker(`const {parentPort}=require('node:worker_threads');global.self=global;
      self.postMessage=m=>parentPort.postMessage(m);parentPort.on('message',data=>self.onmessage({data}));`+(count?counting(version):'')+code,{eval:true,stderr:true})
    let changed=0,args=0,arrays=0
    worker.stderr.on('data',d=>{for(const m of String(d).matchAll(/history-free (\d+) (\d+) (\d+)/g)){changed+=Number(m[1]);args+=Number(m[2]);arrays+=Number(m[3])}})
    const timer=setTimeout(()=>finish(Error('worker timed out')),30_000)
    let model
    function finish(error,result){clearTimeout(timer);void worker.terminate();if(error)reject(error);else resolve(result)}
    worker.on('error',finish)
    worker.on('message',m=>{
      if(m.kind==='error'||m.kind==='fatal')finish(Error(m.message))
      if(m.kind==='model')model=m.value
      if(m.kind==='read')worker.postMessage({kind:'data',id:m.id,value:resource(m.resource,m.args)})
      if(m.kind==='done')worker.postMessage({kind:'screener',id:7})
      if(m.kind==='reply'&&m.id===7)finish(null,count?{model,view:m.value,changed,args,arrays}:{model,view:m.value})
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
  'built-ins and function arguments':`//@version=6
indicator("p")
score(src, len) =>
    m = ta.sma(src, len)
    hi = ta.highest(src, len)
    lo = ta.lowest(src, len)
    sd = ta.stdev(src, len)
    rank = ta.percentrank(src, len)
    ch = ta.change(src, 2)
    up = ta.crossover(src, m)
    bs = ta.barssince(up)
    base = nz(m, src)
    (hi - lo) / math.max(sd, 0.0001) + rank / 100 + math.abs(ch) + math.min(bs, 50) + (na(base) ? 0 : base * 0.001)
prev(x) =>
    x - nz(x[1])
both(a, b) =>
    a > b ? a : b
flat(v) =>
    v * 2
s1 = score(close, 10)
s2 = prev(close)
s3 = both(high, low[1])
s4 = flat(ta.atr(5))
plot(s1, "score")
plot(s2, "prev")
plot(s3, "both")
plot(s4, "flat")
[r1, r2, r3, r4] = request.security(syminfo.tickerid, "60", [score(close, 5), prev(hl2), both(high, low), flat(close)])
plot(r1, "r1")
plot(r2, "r2")
plot(r3, "r3")
plot(r4, "r4")`,
}

// ta.change first called on the fourth bar, of a value kept in a param array:
// on a first call version 5 may fill its window from the source's past bars,
// version 6 reads today's value only.
const versioned=version=>`//@version=${version}
indicator("v")
lvl(src) =>
    r = math.round(src, 1) + math.floor(src) + math.ceil(src * 1.5) + math.round_to_mintick(src)
    [m, sg, hist] = ta.macd(src, 6, 13, 5)
    roc = ta.roc(src, 3)
    e = ta.ema(src, 4)
    float ch = na
    if bar_index % 4 == 3
        ch := ta.change(src * 2, 2)
    r + nz(m) + nz(sg) + nz(hist) + nz(roc) + nz(e) + nz(ch) + math.sum(src, 3) + math.avg(src, open) + math.pow(src, 1.01) + math.sign(src - open) + math.sqrt(src)
s = lvl(close)
plot(s, "lvl")
plot(ta.change(close, 3), "change")
wk = request.security(syminfo.tickerid, "60", lvl(hl2))
plot(wk, "lvl 60")`

test("the server's engine draws the same chart in version 5 and 6, where ta.change's source keeps no history", async()=>{
  const chart=({model,view})=>({model,view})
  const [plain5,fast5,plain6,fast6,asIf5]=await Promise.all([run(bundle,versioned(5)),run(server.code,versioned(5),true),
    run(bundle,versioned(6)),run(server.code,versioned(6),true),run(server.code,versioned(6),true,5)])
  assert.deepEqual(chart(fast5),plain5)
  assert.deepEqual(chart(fast6),plain6)
  assert.deepEqual(chart(asIf5),plain6)
  // The same version 6 script keeps more arrays when the pass reads it as version 5.
  assert.ok(fast6.arrays>asIf5.arrays,`as version 6 ${fast6.arrays} arrays, as version 5 ${asIf5.arrays}`)
  assert.ok(plain6.model.series.length>=3)
})

for (const [title,source] of Object.entries(scripts)) {
  test(`the server's engine draws the same chart as the stock page's: ${title}`, async()=>{
    const [plain,{changed,args,arrays,...fast}]=await Promise.all([run(bundle,source),run(server.code,source,true)])
    assert.ok(changed>=3,`the pass changed ${changed} calls`)
    if(title==='built-ins and function arguments')assert.ok(args>0&&arrays>0,`arguments ${args}, arrays ${arrays}`)
    assert.deepEqual(fast,plain)
    assert.ok(plain.model.series.length>=5)
  })
}
