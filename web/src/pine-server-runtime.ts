// The Pine engine as the server runs it: without the history of values a
// script never reads back (user, 2026-12-20: the original 墓盤 V2.8 took 12
// hours over the market). The engine keeps each value's history for every
// bar, and at each bar's end carries every one of them forward; in a large
// script most values are only read on their own bar, yet 61,698 one-minute
// bars kept about 70 million values, 2 GB and a fifth of the time.
//
// Three kinds of value are carried: stored variables ($.let.x, $$.var.y),
// a user function's copy of each argument ($argument_N, kept by
// $.stockFunctionParameter), and the arrays $.param, math.param and ta.param
// keep for a value passed to a function. A conservative reading of the
// transpiled script finds the values whose every use reads today's value
// only; any other use (an offset, an unknown function, a value returned)
// keeps the history. Those values keep one entry, which the engine
// overwrites each bar instead of carrying it to a new one: what today's
// value is stays the same.
//
// The stock page's engine (pine-runtime.js) is unchanged: the server applies
// this when it loads the engine. The changes are found by their shape, not by
// the minifier's names; when one is not there exactly once the engine runs
// as it is and says why.

export type ServerRuntime = {code:string;optimized:boolean;problem?:string}

/** Marks the values of a transpiled program whose history is never read, so
 *  they keep only today's value. Returns how many calls it changed. It runs
 *  inside the engine's worker, by itself: it must use nothing outside its own
 *  body.
 *
 *  What reads only today's value:
 *  - $.get(x, 0); storing x in a variable ($.init / $.initVar with two
 *    arguments read x.get(0));
 *  - passing x to a user function that copies that parameter on entry
 *    (x = $.stockFunctionParameter($$, k, x) reads x.get(0));
 *  - the built-in arguments below, each read by the engine as L.from(x).get(0)
 *    (a moving window such as ta.sma's keeps its own values, and ta.ema
 *    its last average); ta.change's source only in version 6: in version 5
 *    its first call fills its window from the source's past bars. The
 *    version is the script's, which the engine gives the projected
 *    program's context too;
 *  - $.param, math.param or ta.param with no offset: they return the series
 *    they are given, so x keeps its history when that result needs it.
 *  request.param is never changed: request.security reads its arrays by bar.
 *
 *  The engine's tree shares nodes: one `$.let.x` or one `$.get(x, 1)` object
 *  can sit in several places. The walk goes through the tree as the code is
 *  written out, a shared node once for every place it sits in, and judges
 *  every place; only a node that sits in one place is changed in place, and a
 *  changed call gets a callee of its own. */
export function historyFreePass(program:any,version?:unknown):number {
  const scopes:Record<string,true>={let:true,var:true,const:true}
  const isId=(n:any,name?:string)=>!!n&&n.type==='Identifier'&&(name===undefined||n.name===name)
  const slot=(n:any):string|null=>n&&n.type==='MemberExpression'&&!n.computed&&isId(n.property)&&
    n.object&&n.object.type==='MemberExpression'&&!n.object.computed&&(isId(n.object.object,'$')||isId(n.object.object,'$$'))&&
    isId(n.object.property)&&scopes[n.object.property.name]?n.object.property.name+'.'+n.property.name:null
  const member=(n:any,object:string,property:string)=>!!n&&n.type==='MemberExpression'&&!n.computed&&isId(n.object,object)&&isId(n.property,property)
  const call=(n:any,name:string)=>!!n&&n.type==='CallExpression'&&member(n.callee,'$',name)
  // The engine writes some constants as identifiers named by their source text
  // (0, 'p12'); the code it generates from them is the same.
  const number=(n:any)=>!n?undefined:n.type==='Literal'&&typeof n.value==='number'?n.value:
    n.type==='Identifier'&&/^\d+$/.test(n.name)?Number(n.name):undefined
  const zero=(n:any)=>number(n)===0
  const today=(n:any)=>!n||isId(n,'undefined')||zero(n)
  const isFunction=(n:any)=>!!n&&(n.type==='FunctionDeclaration'||n.type==='FunctionExpression'||n.type==='ArrowFunctionExpression')
  const callee=(old:any,name:string)=>({type:'MemberExpression',object:old.object,computed:false,optional:false,property:{type:'Identifier',name}})
  type Place={n:any;up:Place|null;key:string;index:number;kids:Place[]}
  // Every place a node sits in, and how many places each node sits in.
  const places:Place[]=[],count=new Map<any,number>()
  const stack:[any,Place|null,string,number,any[]][]=[[program,null,'',-1,[]]]
  while (stack.length) {
    const [n,up,key,index,above]=stack.pop()!
    if (!n||typeof n!=='object') continue
    if (Array.isArray(n)) { for (let i=0;i<n.length;i++) stack.push([n[i],up,key,i,above]); continue }
    // A node inside itself would never end; a tree too large to walk is left as it is.
    if (above.includes(n)||places.length>5e6) return 0
    const node=typeof n.type==='string'
    let here=up
    if (node) {
      here={n,up,key,index,kids:[]}
      if (up) up.kids.push(here)
      places.push(here)
      count.set(n,(count.get(n)||0)+1)
      // The code writes an identifier's name and a constant's text only. A
      // call the engine moved into a temporary keeps its old fields on the
      // identifier left in its place; they are no code.
      if (n.type==='Identifier'||n.type==='Literal') continue
    }
    const next=[...above,n]
    for (const f in n) if (f!=='loc'&&f!=='range'&&f!=='start'&&f!=='end'&&f!=='parent')
      stack.push([n[f],here,node?f:key,node?-1:index,next])
  }
  const kid=(p:Place|null|undefined,key:string,index=-1)=>p?p.kids.find(k=>k.key===key&&k.index===index):undefined
  const within=(p:Place,root:Place|null)=>{ if (!root) return true; for (let x:Place|null=p;x;x=x.up) if (x===root) return true; return false }
  const enclosing=(p:Place)=>{ for (let x=p.up;x;x=x.up) if (isFunction(x.n)) return x; return null }
  // The place that an identifier here declares a name for, if it does.
  const binding=(p:Place):Place|null=>{
    for (let c=p;c.up;c=c.up) {
      const u=c.up.n,k=c.key
      if (u.type==='VariableDeclarator') return k==='id'?c.up:null
      if (isFunction(u)) return k==='params'||k==='id'?c.up:null
      if (u.type==='CatchClause') return k==='param'?c.up:null
      if (u.type==='AssignmentPattern'?k!=='left':u.type==='Property'?k!=='value':
        u.type!=='ObjectPattern'&&u.type!=='ArrayPattern'&&u.type!=='RestElement') return null
    }
    return null
  }
  const declared=new Map<string,{p:Place;at:Place}[]>(),references=new Map<string,Place[]>()
  const add=<T,>(map:Map<string,T[]>,name:string,value:T)=>{ const list=map.get(name); if (list) list.push(value); else map.set(name,[value]) }
  for (const p of places) {
    if (p.n.type!=='Identifier'||!p.up) continue
    const u=p.up.n
    if (u.type==='MemberExpression'&&p.key==='property'&&!u.computed) continue
    if ((u.type==='Property'||u.type==='MethodDefinition')&&p.key==='key'&&!u.computed) continue
    if (u.type==='LabeledStatement'||u.type==='BreakStatement'||u.type==='ContinueStatement') continue
    const at=binding(p)
    if (at) add(declared,p.n.name,{p,at})
    else add(references,p.n.name,p)
  }
  // The pine namespaces, each declared once from $.pine.
  const pine:Record<string,boolean>={}
  for (const name of ['math','ta','na','nz']) {
    const d=declared.get(name)||[]
    pine[name]=d.length===1&&d[0].at.n.type==='VariableDeclarator'&&member(d[0].at.n.init,'$','pine')
  }
  // param() that passes a series on as it is, and keeps any other value in an
  // array of the script's context named by its third argument.
  const passes:Record<string,boolean>={$:true,math:pine.math,ta:pine.ta}
  // The arguments each built-in reads on today's bar only (true: all of them),
  // as the engine's code (pine-runtime.js b71af68e) reads them.
  const builtins:Record<string,Record<string,true|number[]>>={
    math:{abs:true,max:true,min:true,avg:true,ceil:true,floor:true,round:true,round_to_mintick:true,pow:true,sign:true,sqrt:true,
      exp:true,ln:true,log:true,log10:true,sin:true,cos:true,tan:true,todegrees:true,sum:[1]},
    ta:{sma:[0,1],ema:[0,1],macd:[0,1,2,3],highest:[0,1],lowest:[0,1],stdev:[0,1,2],percentrank:[1],
      change:version===6?[0,1]:[1],roc:[1],atr:[0],barssince:[0]},
  }
  const builtin=(n:any,index:number)=>{
    if (isId(n.callee,'nz')) return pine.nz&&index<=1
    const c=n.callee
    if (!c||c.type!=='MemberExpression'||c.computed||!isId(c.object)||!isId(c.property)||!pine[c.object.name]) return false
    if (c.object.name==='na') return c.property.name==='param'&&index===0&&today(n.arguments[1])
    const f=builtins[c.object.name]&&builtins[c.object.name][c.property.name]
    return f===true||Array.isArray(f)&&f.includes(index)
  }
  const paramCall=(n:any)=>!!n&&n.type==='CallExpression'&&!!n.callee&&n.callee.type==='MemberExpression'&&!n.callee.computed&&
    isId(n.callee.object)&&isId(n.callee.property,'param')&&(n.arguments.length===3||
      // The record of a history read, f(x)[1]: it differs only in what it keeps.
      n.arguments.length===4&&n.arguments[3].type==='Literal'&&n.arguments[3].value===true)
  // The string constant that names a parameter array: 'p12', or $$.id + 'p12'.
  const text=(n:any):{node:any;value:string}|null=>
    n&&n.type==='Literal'&&typeof n.value==='string'?{node:n,value:n.value}:
    n&&n.type==='Identifier'&&/^(['"])[\w$]*\1$/.test(n.name)?{node:n,value:n.name.slice(1,-1)}:null
  const idLiteral=(a:any)=>{
    if (call(a,'stockCheckStringLength')&&a.arguments.length===1) a=a.arguments[0]
    return a&&a.type==='BinaryExpression'&&a.operator==='+'?text(a.right):text(a)
  }
  const requested=new Set<string>()
  for (const p of places) if (paramCall(p.n)&&!passes[p.n.callee.object.name]) { const l=idLiteral(p.n.arguments[2]); if (l) requested.add(l.value) }
  // User functions, written once, and the parameters they copy on entry.
  type Binding={fn:Place;name:string;store:Place;left?:Place;value?:Place}
  const functions=new Map<string,{copied:boolean[]}|null>(),bindings:Binding[]=[]
  for (const p of places) {
    const n=p.n
    if (n.type!=='FunctionDeclaration'||!n.id) continue
    // A name declared anywhere else might not be this function where it is called.
    if (functions.has(n.id.name)||count.get(n)!==1||(declared.get(n.id.name)||[]).length!==1) { functions.set(n.id.name,null); continue }
    const names=n.params.map((q:any)=>isId(q)?q.name:null),copied:boolean[]=[]
    const body=kid(p,'body')
    const statements=body?body.kids.filter(k=>k.key==='body').sort((a,b)=>a.index-b.index):[]
    // Only the copies it starts with, after const $$ = $.peekCtx(): a copy
    // after anything else may come after a use of the caller's series.
    for (const s of statements) {
      const t=s.n
      if (t.type==='VariableDeclaration'&&t.declarations.length===1&&isId(t.declarations[0].id,'$$')&&call(t.declarations[0].init,'peekCtx')) continue
      const e=t.type==='ExpressionStatement'&&t.expression
      if (!e||e.type!=='AssignmentExpression'||e.operator!=='='||!isId(e.left)||!call(e.right,'stockFunctionParameter')) break
      const [ctx,k,value]=e.right.arguments,at=number(k)
      if (!isId(ctx,'$$')||at===undefined||names[at]!==e.left.name||!isId(value,e.left.name)) break
      const assign=kid(s,'expression'),store=kid(assign,'right')
      if (!store) break
      copied[at]=true
      bindings.push({fn:p,name:e.left.name,store,left:kid(assign,'left'),value:kid(store,'arguments',2)})
    }
    functions.set(n.id.name,{copied})
  }
  // Each value: whether some use reads more than today, the calls that keep
  // it, and the values its series is passed on to by param().
  type Value={key:string;history:boolean;to:Value[];stores:Set<any>;param?:any}
  const values=new Map<string,Value>()
  const value=(key:string)=>{ let v=values.get(key); if (!v) values.set(key,v={key,history:false,to:[],stores:new Set()}); return v }
  const params=new Map<Place,{decl:Place;name:string;key:string}>()
  for (const p of places) {
    const n=p.n
    if (n.type!=='VariableDeclarator'||!isId(n.id)||!paramCall(n.init)||!passes[n.init.callee.object.name]||!today(n.init.arguments[1])) continue
    const init=kid(p,'init')
    if ((declared.get(n.id.name)||[]).length!==1||!init) continue
    params.set(init,{decl:p,name:n.id.name,key:'param '+n.id.name})
  }
  // How the use at a place reads its value: 'today', the key of the param()
  // result it becomes, or 'history'.
  const use=(p:Place):string=>{
    const u=p.up
    if (!u) return 'history'
    const n=u.n
    if (n.type==='CallExpression'&&p.key==='arguments') {
      if (call(n,'get')&&p.index===0&&zero(n.arguments[1])) return 'today'
      if ((call(n,'init')||call(n,'initVar'))&&p.index===1&&n.arguments.length===2) return 'today'
      if (call(n,'call')&&p.index>=2&&isId(n.arguments[0])) {
        const f=functions.get(n.arguments[0].name)
        if (f&&f.copied[p.index-2]) return 'today'
      }
      if (p.index===0&&params.has(u)) return params.get(u)!.key
      if (builtin(n,p.index)) return 'today'
    }
    return 'history'
  }
  const read=(v:Value,p:Place)=>{ const u=use(p); if (u==='history') v.history=true; else if (u!=='today') value(u).to.push(v) }
  // Stored variables: each place is their storage or a use.
  for (const p of places) {
    const k=slot(p.n)
    if (!k) continue
    const u=p.up&&p.up.n
    const stored=u&&(p.key==='arguments'&&p.index===0&&(call(u,'init')||call(u,'initVar')||call(u,'set'))||
      u.type==='AssignmentExpression'&&u.operator==='='&&p.key==='left')
    if (!stored) read(value('slot '+k),p)
    else if (call(u,'init')||call(u,'initVar')) value('slot '+k).stores.add(u)
  }
  // Function parameters: every read inside the function.
  bindings.forEach((b,i)=>{
    const v=value('argument '+i+' '+b.name)
    v.stores.add(b.store.n)
    const own=(declared.get(b.name)||[]).filter(d=>within(d.p,b.fn))
    if (own.length!==1||own[0].at!==b.fn||count.get(b.store.n)!==1) { v.history=true; return }
    for (const r of references.get(b.name)||[]) {
      if (!within(r,b.fn)||r===b.left||r===b.value) continue
      const u=r.up!.n
      if (u.type==='AssignmentExpression'&&r.key==='left'||u.type==='UpdateExpression') { v.history=true; continue }
      read(v,r)
    }
  })
  // param() results: every read of the constant that holds one.
  for (const [at,{decl,name,key}] of params) {
    const v=value(key)
    v.param=at.n
    const scope=enclosing(decl)
    for (const r of references.get(name)||[]) {
      if (!within(r,scope)) { v.history=true; continue }
      read(v,r)
    }
  }
  // History flows back from a param() result to the value it was given.
  const work=[...values.values()].filter(v=>v.history)
  while (work.length) for (const u of work.pop()!.to) if (!u.history) { u.history=true; work.push(u) }
  let changed=0
  for (const v of values.values()) {
    if (v.history) continue
    if (v.key.startsWith('slot ')) for (const s of v.stores) {
      s.callee=callee(s.callee,s.callee.property.name==='init'?'stockInitFree':'stockInitVarFree'); changed++
    } else if (v.key.startsWith('argument ')) for (const s of v.stores) {
      s.callee=callee(s.callee,'stockFunctionParameterFree'); changed++
    } else if (v.param) {
      // A ~ at the end of its name tells the bar's end to leave the array be.
      const l=idLiteral(v.param.arguments[2])
      if (!l||requested.has(l.value)||count.get(v.param)!==1||count.get(l.node)!==1) continue
      if (l.node.type==='Literal') { l.node.value=l.value+'~'; l.node.raw=JSON.stringify(l.node.value) }
      else l.node.name=l.node.name[0]+l.value+'~'+l.node.name[0]
      changed++
    }
  }
  return changed
}

const name='[\\w$]+'
// Where the engine generates a script's code from its tree, followed by the
// code for the script's Pine version (null when it has none).
const hook=new RegExp(`globalThis\\.stockProjectPineRequestCapture\\((${name}),(${name}),${name}\\)&&${name}\\(\\1\\);`+
  `(?=let (${name})=${name}\\(\\1\\),${name}=\`var _r = \\$\\{(${name})===null\\?\\3:${name}\\(\\3,\\4\\)\\})`,'g')
// A series' storage, a function's copy of an argument, and the class of a series.
const initVar=new RegExp(`(?<![\\w$.])initVar\\((${name}),(${name}),(${name})=!1\\)\\{if\\(\\1\\)return \\1;`,'g')
const init=new RegExp(`(?<![\\w$.])init\\((${name}),(${name}),(${name})=0\\)\\{let (${name});return \\2 instanceof (${name})\\?`,'g')
const argument=new RegExp(`(?<![\\w$.])stockFunctionParameter\\((${name}),(${name}),(${name})\\)\\{`,'g')
// A bar's end: each stored series and each array carried to the next bar.
const carry=new RegExp(`for\\(let (${name}) in (${name})\\[(${name})\\]\\)\\{let (${name})=\\2\\[\\3\\]\\[\\1\\];if\\(\\4 instanceof (${name})\\)\\{let (${name})=\\4\\.get\\(0\\);\\4\\.data\\.push\\(\\6\\)\\}`+
  `else if\\(Array\\.isArray\\(\\4\\)\\)\\{let (${name})=\\4\\[\\4\\.length-1\\];\\4\\.push\\(\\7\\)\\}`,'g')

function once(code:string,pattern:RegExp):RegExpExecArray|string {
  const found=[...code.matchAll(pattern)]
  return found.length===1?found[0]:`${pattern.source.slice(0,40)}… 出現 ${found.length} 次`
}

/** The engine with values that keep no history, or as it is with why not. */
export function serverRuntime(runtime:string):ServerRuntime {
  const h=once(runtime,hook),v=once(runtime,initVar),i=once(runtime,init),a=once(runtime,argument),c=once(runtime,carry)
  for (const m of [h,v,i,a,c]) if (typeof m==='string') return {code:runtime,optimized:false,problem:'找不到引擎的修改位置：'+m}
  const [hm,vm,im,am,cm]=[h,v,i,a,c] as RegExpExecArray[]
  const series=im[5]
  if (cm[5]!==series) return {code:runtime,optimized:false,problem:`序列類別不一致：${series} 與 ${cm[5]}`}
  const [key,scope,value]=[cm[1],cm[3],cm[4]]
  const kept=`if(${value} instanceof ${series}){`, array=`else if(Array.isArray(${value})){`
  let code=runtime
  // Later positions first, so the earlier ones stay where they were found.
  const edits=[
    {at:hm.index!,length:hm[0].length,text:hm[0]+`globalThis.stockHistoryFree&&globalThis.stockHistoryFree(${hm[1]},${hm[4]});`},
    {at:vm.index!,length:0,text:`stockInitFree(a,b,c){let s=this.init(a,b,c);return s instanceof ${series}&&(s.stockNoHistory=1),s}`+
      `stockInitVarFree(a,b,c){let s=this.initVar(a,b,c);return s instanceof ${series}&&(s.stockNoHistory=1),s}`},
    {at:am.index!,length:0,text:`stockFunctionParameterFree(a,b,c){let s=this.stockFunctionParameter(a,b,c);return s instanceof ${series}&&(s.stockNoHistory=1),s}`},
    {at:cm.index!,length:cm[0].length,text:cm[0]
      .replace(kept,kept+`if(${value}.stockNoHistory)continue;`)
      .replace(array,array+`if(${scope}==="params"&&${key}.charCodeAt(${key}.length-1)===126)continue;`)},
  ].sort((a,b)=>b.at-a.at)
  for (const e of edits) code=code.slice(0,e.at)+e.text+code.slice(e.at+e.length)
  return {code:`globalThis.stockHistoryFree=(${historyFreePass.toString()});\n`+code,optimized:true}
}
