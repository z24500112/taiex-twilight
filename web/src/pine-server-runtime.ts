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
 *  use nothing outside its own body.
 *
 *  The engine's tree shares nodes: one `$.let.x` or one `$.get(x, 1)` object
 *  can sit in several places of the program. Each place is a use of its own,
 *  so the walk goes through the tree as the code is written out, a shared
 *  node once for every place it sits in, and judges every place. */
export function historyFreePass(program:any):number {
  const scopes:Record<string,true>={let:true,var:true,const:true}
  const slot=(n:any):string|null=>n&&n.type==='MemberExpression'&&!n.computed&&n.property&&n.property.type==='Identifier'&&
    n.object&&n.object.type==='MemberExpression'&&!n.object.computed&&n.object.object&&n.object.object.type==='Identifier'&&
    (n.object.object.name==='$'||n.object.object.name==='$$')&&n.object.property&&scopes[n.object.property.name]
    ?n.object.property.name+'.'+n.property.name:null
  const call=(n:any,name:string)=>n&&n.type==='CallExpression'&&n.callee&&n.callee.type==='MemberExpression'&&!n.callee.computed&&
    n.callee.object&&n.callee.object.type==='Identifier'&&n.callee.object.name==='$'&&n.callee.property&&n.callee.property.name===name
  // Is the variable at this place used only as its storage or for today's value?
  const fine=(parent:any,key:string,index:number)=>parent&&(
    parent.type==='AssignmentExpression'&&parent.operator==='='&&key==='left'||
    key==='arguments'&&index===0&&(call(parent,'init')||call(parent,'initVar')||call(parent,'set')||
      call(parent,'get')&&parent.arguments[1]&&parent.arguments[1].type==='Literal'&&parent.arguments[1].value===0))
  const history=new Set<string>(),stores=new Set<any>()
  // [node, the node above it, the field it is in, its index in that field, the places above it]
  const stack:[any,any,string,number,any[]][]=[[program,null,'',-1,[]]]
  let places=0
  while (stack.length) {
    const [n,parent,key,index,above]=stack.pop()!
    if (!n||typeof n!=='object') continue
    if (Array.isArray(n)) { for (let i=0;i<n.length;i++) stack.push([n[i],parent,key,i,above]); continue }
    // A node inside itself would never end; a tree too large to walk is left as it is.
    if (above.includes(n)||++places>5e6) return 0
    const node=typeof n.type==='string'
    if (node) {
      const k=slot(n)
      if (k&&!fine(parent,key,index)) history.add(k)
      if ((call(n,'init')||call(n,'initVar'))&&slot(n.arguments[0])) stores.add(n)
    }
    const next=node?[...above,n]:above
    for (const f in n) if (f!=='loc'&&f!=='range'&&f!=='start'&&f!=='end'&&f!=='parent')
      stack.push([n[f],node?n:parent,node?f:key,node?-1:index,next])
  }
  let changed=0
  for (const n of stores) {
    if (history.has(slot(n.arguments[0])!)) continue
    // A new callee: the old one may be shared with other storage calls.
    n.callee={type:'MemberExpression',object:n.callee.object,computed:false,optional:false,
      property:{type:'Identifier',name:n.callee.property.name==='init'?'stockInitFree':'stockInitVarFree'}}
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
