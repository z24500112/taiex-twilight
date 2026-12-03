// A for…in header uses the array's incoming value. TradingView drops a
// standalone write to that array when no subsequent expression observes it.
// If the array escapes or is persistent, earlier bars/calls can be observers.
type Node = {type:string; [key:string]:any}
type Lifetime = {escaped:boolean; lastRead:number}
type Discarded = {block:Node; statement:Node; array:Lifetime; at:number}
const mutations:Record<string,number>={push:1,pop:0,set:2}
const queries=new Set(['size','get','first','last'])
const atom=(node:Node)=>node.type==='Literal'||node.type==='Identifier'
const forIn=(node:Node)=>node.type==='ForStatement'&&node.isForIn
const iterable=(node:Node)=>node.init?.declarations?.[0]?.init

function walk(node:Node,visit:(node:Node,parent?:Node,key?:string)=>void,parent?:Node,key?:string,seen=new WeakSet<Node>()){
  if(!node||seen.has(node))return
  seen.add(node)
  visit(node,parent,key)
  for(const [name,items] of Object.entries(node)){
    if(name.startsWith('_')||name==='parent'||name==='args')continue
    for(const child of Array.isArray(items)?items:[items])if(child&&typeof child.type==='string')walk(child,visit,node,name,seen)
  }
}

function method(call:Node|undefined){
  const member=call?.type==='CallExpression'&&call.callee
  if(!member||member.type!=='MemberExpression'||member.computed||member.object.type!=='Identifier')return
  const namespace=member.object.name==='array'
  return {name:member.property.name as string,receiver:namespace?call!.arguments[0]:member.object,
    args:namespace?call!.arguments.slice(1):call!.arguments}
}

export function prunePineLoopWrites(ast:Node,version:number){
  if(version!==6||!ast.body.some(forIn))return ast
  const counts=new Map<string,number>()
  function declare(id:Node|undefined){
    if(id?.type==='Identifier')counts.set(id.name,(counts.get(id.name)??0)+1)
    else if(id?.type==='ArrayPattern')id.elements.forEach(declare)
  }
  walk(ast,node=>{
    if(node.type==='VariableDeclarator')declare(node.id)
    if(node.type==='FunctionDeclaration'){
      declare(node.id)
      for(const param of node.params)declare(param.left??param)
    }
    if(node.type==='ImportDeclaration'&&node.alias)counts.set(node.alias,2)
  })
  if(counts.has('array'))return ast

  const arrays=new Map<string,Lifetime>(),ignored=new WeakSet<Node>()
  const helpers=new Map<string,{receiver:number;arity:number}>()
  for(const top of ast.body){
    if(top.type==='FunctionDeclaration'&&!top.id.isMethod&&counts.get(top.id.name)===1){
      const [tail]=top.body.body, op=method(tail?.argument)
      if(top.body.body.length===1&&tail.type==='ReturnStatement'&&op?.receiver?.type==='Identifier'&&
        Object.hasOwn(mutations,op.name)&&op.args.length===mutations[op.name]&&top.params.every((p:Node)=>p.type==='Identifier')){
        const receiver=top.params.findIndex((p:Node)=>p.name===op.receiver.name&&/^array<|\[\]$/.test(p.varType??''))
        if(receiver>=0&&op.args.every((a:Node)=>a.type==='Literal'||a.type==='Identifier'&&top.params.some((p:Node)=>p.name===a.name)))
          helpers.set(top.id.name,{receiver,arity:top.params.length})
      }
    }
    if(top.type!=='VariableDeclaration'||top.kind!=='let')continue
    for(const {id,init} of top.declarations){
      if(counts.get(id.name)!==1||!init)continue
      const ctor=init.callee
      if(ctor?.object?.name==='array'&&!ctor.computed&&/^(?:from|__from_int|new(?:_\w+)?)$/.test(ctor.property.name)){
        arrays.set(id.name,{escaped:false,lastRead:-1});ignored.add(id)
      }else if(init.type==='Identifier'&&arrays.has(init.name)){
        arrays.set(id.name,arrays.get(init.name)!);ignored.add(id);ignored.add(init)
      }
    }
  }
  if(!arrays.size)return ast
  const candidates:Discarded[]=[]
  for(const [index,top] of ast.body.entries()){
    const at=2*index+1, header=forIn(top)?iterable(top):undefined
    const iterated=header?.type==='Identifier'&&arrays.get(header.name)
    const standalone=new WeakMap<Node,{block:Node;statement:Node}>()
    function discarded(block:Node){
      if(block?.type!=='BlockStatement')return
      for(const statement of block.body){
        if(statement.type==='ExpressionStatement'&&statement.expression.type==='CallExpression')
          standalone.set(statement.expression,{block,statement})
        if(statement.type==='IfStatement'&&!statement._stockReturnsValue){
          discarded(statement.consequent);discarded(statement.alternate)
        }
      }
    }
    if(iterated)discarded(top.body)
    const recognized=new WeakSet<Node>()
    walk(top,(node,parent,key)=>{
      if(forIn(node)){
        const id=iterable(node), array=id?.type==='Identifier'&&arrays.get(id.name)
        if(array&&top.type!=='FunctionDeclaration'){recognized.add(id);array.lastRead=Math.max(array.lastRead,node===top?at-1:at)}
      }
      if(node.type==='CallExpression'){
        const op=method(node), helper=node.callee.type==='Identifier'&&helpers.get(node.callee.name)
        const target=op?.receiver??(helper&&node.arguments[helper.receiver])
        const array=target?.type==='Identifier'&&arrays.get(target.name)
        if(array&&top.type!=='FunctionDeclaration'){
          const mutator=op?Object.hasOwn(mutations,op.name)&&op.args.length===mutations[op.name]:helper&&node.arguments.length===helper.arity
          if(mutator||op&&queries.has(op.name)){
            recognized.add(target)
            const place=standalone.get(node)
            if(mutator&&place&&array===iterated&&(op?.args??node.arguments).every(atom))
              candidates.push({...place,array,at})
            else array.lastRead=Math.max(array.lastRead,at)
          }
        }
      }
      if(node.type==='Identifier'&&arrays.has(node.name)&&!ignored.has(node)&&!recognized.has(node)&&
        !(parent?.type==='MemberExpression'&&!parent.computed&&key==='property')&&!(parent?.type==='Property'&&key==='key'))
        arrays.get(node.name)!.escaped=true
    })
  }
  for(const {block,statement,array,at} of candidates){
    if(array.escaped||array.lastRead>=at)continue
    // Keep the expression in the compiler so its argument diagnostics survive.
    const index=block.body.indexOf(statement)
    block.body[index]={type:'IfStatement',test:{type:'Literal',value:false,raw:'false'},
      consequent:{type:'BlockStatement',body:[statement]},alternate:null,_stockStart:statement._stockStart,_line:statement._line}
  }
  return ast
}
