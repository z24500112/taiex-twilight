// The Pine engine as the server runs it: without the history of variables a
// script never reads back (user, 2026-12-20: the original 墓盤 V2.8 took 12
// hours over the market). The engine keeps each variable's value for every
// bar, and at each bar's end carries every one of them forward; in a large
// script most variables are only read on their own bar, yet 61,698 one-minute
// bars kept about 70 million values, 2 GB and a fifth of the time.
//
// A conservative reading of the transpiled script finds the variables whose
// every use is their own storage ($.init, $.initVar, $.set, the assignment)
// or today's value ($.get(x, 0)); any other use — an offset, an argument to a
// function, a value passed along — keeps the history. Those variables keep
// one value, which the engine overwrites each bar instead of carrying it to a
// new one: what $.get(x, 0) returns is the same.
//
// The stock page's engine (pine-runtime.js) is unchanged: the server applies
// this when it loads the engine. The changes are found by their shape, not by
// the minifier's names; when one is not there exactly once the engine runs
// as it is and says why.

export type ServerRuntime = {code:string;optimized:boolean;problem?:string}

/** Marks the stored variables of a transpiled program that never have their
 *  history read, so they keep only today's value. Returns how many storage
 *  calls it changed. It runs inside the engine's worker, by itself: it must
 *  use nothing outside its own body. */
export function historyFreePass(program:any):number {
  const scopes:Record<string,true>={let:true,var:true,const:true}
  const slot=(n:any):string|null=>n&&n.type==='MemberExpression'&&!n.computed&&n.property&&n.property.type==='Identifier'&&
    n.object&&n.object.type==='MemberExpression'&&!n.object.computed&&n.object.object&&n.object.object.type==='Identifier'&&
    (n.object.object.name==='$'||n.object.object.name==='$$')&&n.object.property&&scopes[n.object.property.name]
    ?n.object.property.name+'.'+n.property.name:null
  const call=(n:any,name:string)=>n&&n.type==='CallExpression'&&n.callee&&n.callee.type==='MemberExpression'&&!n.callee.computed&&
    n.callee.object&&n.callee.object.type==='Identifier'&&n.callee.object.name==='$'&&n.callee.property&&n.callee.property.name===name
  const nodes:any[]=[],fine=new Set<any>(),history=new Set<string>(),stores:any[]=[]
  const seen=new WeakSet<object>(),stack:any[]=[program]
  while (stack.length) {
    const n=stack.pop()
    if (!n||typeof n!=='object'||seen.has(n)) continue
    seen.add(n)
    if (Array.isArray(n)) { for (const c of n) stack.push(c); continue }
    if (typeof n.type==='string') {
      nodes.push(n)
      const zero=n.arguments&&n.arguments[1]&&n.arguments[1].type==='Literal'&&n.arguments[1].value===0
      if (call(n,'get')&&zero&&slot(n.arguments[0])) fine.add(n.arguments[0])
      if ((call(n,'init')||call(n,'initVar')||call(n,'set'))&&slot(n.arguments[0])) {
        fine.add(n.arguments[0])
        if (!call(n,'set')) stores.push(n)
      }
      if (n.type==='AssignmentExpression'&&n.operator==='='&&slot(n.left)) fine.add(n.left)
    }
    for (const k in n) if (k!=='loc'&&k!=='range'&&k!=='start'&&k!=='end'&&k!=='parent') stack.push(n[k])
  }
  for (const n of nodes) { const k=slot(n); if (k&&!fine.has(n)) history.add(k) }
  let changed=0
  for (const n of stores) {
    if (history.has(slot(n.arguments[0])!)) continue
    n.callee.property.name=n.callee.property.name==='init'?'stockInitFree':'stockInitVarFree'
    changed++
  }
  return changed
}

const name='[\\w$]+'
// Where the engine generates a script's code from its tree.
const hook=new RegExp(`globalThis\\.stockProjectPineRequestCapture\\((${name}),(${name})\\)&&${name}\\(\\1\\);`,'g')
// A series' storage, and the class of a series.
const initVar=new RegExp(`(?<![\\w$.])initVar\\((${name}),(${name}),(${name})=!1\\)\\{if\\(\\1\\)return \\1;`,'g')
const init=new RegExp(`(?<![\\w$.])init\\((${name}),(${name}),(${name})=0\\)\\{let (${name});return \\2 instanceof (${name})\\?`,'g')
// A bar's end: each stored series carried to the next bar.
const carry=new RegExp(`for\\(let (${name}) in (${name})\\[(${name})\\]\\)\\{let (${name})=\\2\\[\\3\\]\\[\\1\\];if\\(\\4 instanceof (${name})\\)\\{let (${name})=\\4\\.get\\(0\\);\\4\\.data\\.push\\(\\6\\)\\}`,'g')

function once(code:string,pattern:RegExp):RegExpExecArray|string {
  const found=[...code.matchAll(pattern)]
  return found.length===1?found[0]:`${pattern.source.slice(0,40)}… 出現 ${found.length} 次`
}

/** The engine with variables that keep no history, or as it is with why not. */
export function serverRuntime(runtime:string):ServerRuntime {
  const h=once(runtime,hook),v=once(runtime,initVar),i=once(runtime,init),c=once(runtime,carry)
  for (const m of [h,v,i,c]) if (typeof m==='string') return {code:runtime,optimized:false,problem:'找不到引擎的修改位置：'+m}
  const [hm,vm,im,cm]=[h,v,i,c] as RegExpExecArray[]
  const series=im[5]
  if (cm[5]!==series) return {code:runtime,optimized:false,problem:`序列類別不一致：${series} 與 ${cm[5]}`}
  let code=runtime
  // Later positions first, so the earlier ones stay where they were found.
  const edits=[
    {at:hm.index!,length:hm[0].length,text:hm[0]+`globalThis.stockHistoryFree&&globalThis.stockHistoryFree(${hm[1]});`},
    {at:vm.index!,length:0,text:`stockInitFree(a,b,c){let s=this.init(a,b,c);return s instanceof ${series}&&(s.stockNoHistory=1),s}`+
      `stockInitVarFree(a,b,c){let s=this.initVar(a,b,c);return s instanceof ${series}&&(s.stockNoHistory=1),s}`},
    {at:cm.index!,length:cm[0].length,text:cm[0].replace(`if(${cm[4]} instanceof ${series}){`,`if(${cm[4]} instanceof ${series}){if(${cm[4]}.stockNoHistory)continue;`)},
  ].sort((a,b)=>b.at-a.at)
  for (const e of edits) code=code.slice(0,e.at)+e.text+code.slice(e.at+e.length)
  return {code:`globalThis.stockHistoryFree=(${historyFreePass.toString()});\n`+code,optimized:true}
}
