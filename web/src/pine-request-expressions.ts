import {pineCollectionMutators} from './pine-request-rules'

type Node = {type:string; [key:string]:any}
type CompilerScope = {getFunctionReturnTupleType:(name:string)=>unknown[]|undefined}
type Operand = {parent?:Operand; statements:Node[]; parameter?:Node; width?:number}

const currentOperand=new WeakMap<CompilerScope,Operand>()
const statementOperands=new WeakMap<Node,Operand[]>()
const parameterOperands=new WeakMap<Node,Operand>()
const datasetCalls=new Set(['security','security_lower_tf'])
const seriesStores=new Set(['let','var','const'])
const collections=new Set(['array','matrix','map'])

const id=(name:string):Node=>({type:'Identifier',name})
const literal=(value:unknown):Node=>({type:'Literal',value})

function syntaxChildren(node:Node,visit:(child:Node)=>Node) {
  for(const [key,value] of Object.entries(node)){
    if(key.startsWith('_')||['parent','loc','leadingComments','trailingComments'].includes(key))continue
    if(Array.isArray(value)){
      for(let i=0;i<value.length;i++)if(typeof value[i]?.type==='string')value[i]=visit(value[i])
    }else if(typeof value?.type==='string')node[key]=visit(value)
  }
}

function someNode(node:Node|undefined,test:(node:Node)=>boolean,seen=new WeakSet<Node>()):boolean {
  if(!node||seen.has(node))return false
  seen.add(node)
  if(test(node))return true
  let found=false
  syntaxChildren(node,child=>{found ||= someNode(child,test,seen);return child})
  return found
}

function unguard(node:Node|undefined) {
  while(node?._stockRequestGuard)node=node.consequent
  return node
}

export function pineRequestParameter(node:Node|undefined):Node|undefined {
  node=unguard(node)
  if(node?.type==='CallExpression'&&node.callee.object?.name==='request'&&node.callee.property?.name==='param')return node
}

export function pineRequestSite(node:Node|undefined):string|undefined {
  const name=pineRequestParameter(node)?.arguments[2]
  const token=name?.type==='BinaryExpression'?name.right:name
  const value=token?.type==='Literal'?token.value:/^['"](p\d+)['"]$/.exec(token?.name??'')?.[1]
  if(typeof value==='string'&&/^p\d+$/.test(value))return value
}

function writesCollection(call:Node) {
  const receiver=call.callee.object
  if(!receiver||!pineCollectionMutators.has(call.callee.property?.name))return false
  const namespace=receiver.type==='CallExpression'&&receiver.callee.object?.name==='$'&&
    receiver.callee.property?.name==='stockCollectionReceiver'?receiver.arguments[1]?.value:receiver.name
  return collections.has(namespace)
}

// Record the statements the upstream transformer moves out of the expression
// argument. Their order and lexical bindings are the same in both contexts.
export function recordPineRequestHoist(scope:CompilerScope,statement:Node) {
  const owners:Operand[]=[]
  for(let operand=currentOperand.get(scope);operand;operand=operand.parent){
    operand.statements.push(statement)
    owners.push(operand)
  }
  if(owners.length)statementOperands.set(statement,owners)
}

/** Whether a statement serves the expression of a request: on the chart it gives nothing. */
export const servesPineRequest=(statement:Node)=>statementOperands.has(statement)

export function transformPineRequestExpression(arg:Node,scope:CompilerScope,transform:()=>Node) {
  const parent=currentOperand.get(scope)
  const intColumns=arg._stockIntIntrabars
  const width=arg.type==='ArrayExpression'?arg.elements.length:
    arg.type==='CallExpression'&&arg.callee?.type==='Identifier'?
      scope.getFunctionReturnTupleType(arg.callee.name)?.length:undefined
  const operand:Operand={parent,statements:[],width}
  currentOperand.set(scope,operand)
  let value:Node
  try{value=transform()}
  finally{
    if(parent)currentOperand.set(scope,parent)
    else currentOperand.delete(scope)
  }
  const binding=value.type==='Identifier'?operand.statements.find(statement=>
    statement.type==='VariableDeclaration'&&statement.declarations[0]?.id?.name===value.name):undefined
  const parameter=pineRequestParameter(binding?.declarations[0].init??value)
  if(parameter&&pineRequestSite(parameter)){
    if(intColumns)parameter._stockIntIntrabars=intColumns
    operand.parameter=parameter
    parameterOperands.set(parameter,operand)
  }
  return value
}

// Fixed-scope requests inside another expression still need their symbol and
// timeframe bound on the chart. Find the written calls, including ones inside
// user functions, so the existing static request binder can see those paths.
export function deferPineRequestExpressions(ast:Node,plans:Record<string,{statelessOnChart:boolean}>):boolean {
  const functions=new Map<string,Node[]>()
  const definitions=new Map<string,Node[]>()
  function name(node:Node|undefined):string|undefined {
    if(node?.type==='Identifier')return node.name
    const store=node?.object
    if(node?.type==='MemberExpression'&&store?.type==='MemberExpression'&&
      (store.object?.name==='$'||store.object?.name==='$$')&&seriesStores.has(store.property?.name))
      return store.property.name+'.'+(node.property?.name??node.property?.value)
  }
  function define(target:Node,value:Node|undefined) {
    const key=name(target)
    if(!key||!value)return
    const entries=definitions.get(key)??[]
    entries.push(value)
    definitions.set(key,entries)
  }
  someNode(ast,node=>{
    if(node.type==='FunctionDeclaration'){
      const bodies=functions.get(node.id.name)??[]
      bodies.push(node.body)
      functions.set(node.id.name,bodies)
    }
    if(node.type==='VariableDeclarator')define(node.id,node.init)
    if(node.type==='AssignmentExpression')define(node.left,node.right)
    if(node.type==='CallExpression'&&node.callee.object?.name==='$'&&node.callee.property?.name==='set')
      define(node.arguments[0],node.arguments[1])
    return false
  })
  function reachesCall(node:Node,match:(call:Node)=>boolean,seen:WeakSet<Node>,values=definitions):boolean {
    return someNode(node,child=>{
      const key=name(child)
      if(key&&(values.get(key)??[]).some(value=>value!==child&&reachesCall(value,match,seen,values)))return true
      if(child.type!=='CallExpression')return false
      if(match(child))return true
      const {callee}=child
      const dispatcher=callee.object?.name==='$'?callee.property?.name:undefined
      const targets:Node[]=dispatcher==='callMethod'?child.arguments[2]?.elements?.map((entry:Node)=>entry.elements?.[0])??[]:
        [dispatcher==='call'?child.arguments[0]:callee]
      return targets.some(arg=>{
        const target=arg?.type==='CallExpression'&&arg.callee.object?.name==='$'&&arg.callee.property?.name==='get'
          ?arg.arguments[0]:arg
        return target?.type==='Identifier'&&(functions.get(target.name)??[]).some(body=>reachesCall(body,match,seen,values))
      })
    },seen)
  }
  // The requests each request expression needs: the dataset calls its operand
  // reaches through the variables and functions it reads. A variable also
  // depends on the conditions under which it is assigned. A secondary context
  // replays the whole script, and a request its expression does not need
  // would only open another secondary context for nothing (TradingView
  // evaluates just the expression's dependencies there).
  const controlled=new Map<string,Node[]>()
  function control(node:Node|undefined,tests:Node[]) {
    if(!node||typeof node.type!=='string')return
    const assign=(target:Node|undefined,value:Node|undefined)=>{
      const key=name(target)
      if(!key)return
      const entries=controlled.get(key)??[]
      if(value)entries.push(value)
      entries.push(...tests)
      controlled.set(key,entries)
    }
    switch(node.type){
      case 'FunctionDeclaration':control(node.body,[]);return
      case 'VariableDeclarator':assign(node.id,node.init);break
      case 'AssignmentExpression':assign(node.left,node.right);break
      case 'UpdateExpression':assign(node.argument,node.argument);break
      case 'CallExpression':
        if(node.callee.object?.name==='$'&&node.callee.property?.name==='set')assign(node.arguments[0],node.arguments[1])
        break
      case 'IfStatement':case 'ConditionalExpression':
        control(node.test,tests)
        control(node.consequent,[...tests,node.test])
        control(node.alternate,[...tests,node.test])
        return
      case 'LogicalExpression':
        control(node.left,tests)
        control(node.right,[...tests,node.left])
        return
      case 'WhileStatement':case 'DoWhileStatement':
        control(node.test,tests)
        control(node.body,[...tests,node.test])
        return
      case 'ForStatement':{
        const header=[node.init,node.test,node.update].filter(Boolean)
        for(const part of header)control(part,tests)
        control(node.body,[...tests,...header])
        return
      }
      case 'ForOfStatement':case 'ForInStatement':
        assign(node.left?.type==='VariableDeclaration'?node.left.declarations[0]?.id:node.left,node.right)
        control(node.right,tests)
        control(node.body,[...tests,node.right])
        return
      case 'SwitchStatement':{
        control(node.discriminant,tests)
        const arms=[...tests,node.discriminant,...node.cases.map((arm:Node)=>arm.test).filter(Boolean)]
        for(const arm of node.cases){
          control(arm.test,tests)
          for(const statement of arm.consequent)control(statement,arms)
        }
        return
      }
    }
    syntaxChildren(node,child=>{control(child,tests);return child})
  }
  control(ast,[])
  const needs:Record<string,string[]|null>=Object.create(null)
  someNode(ast,node=>{
    const operand=parameterOperands.get(node),site=operand&&pineRequestSite(node)
    if(!operand||!site||site in needs)return false
    const reached=new Set<string>(),seen=new WeakSet<Node>()
    let opaque=false
    for(const part of [...operand.statements,node])reachesCall(part,call=>{
      if(call.callee.object?.name==='$'&&call.callee.property?.name==='callMethod')opaque=true
      else if(call.callee.object?.name==='request'&&datasetCalls.has(call.callee.property?.name)){
        const sites=(call.arguments??[]).map((arg:Node)=>pineRequestSite(arg)).filter((s:string|undefined):s is string=>!!s)
        if(!sites.length)opaque=true
        for(const reachedSite of sites)reached.add(reachedSite)
      }
      return false
    },seen,controlled)
    needs[site]=opaque?null:[...reached]
    return false
  })
  ast._stockRequestNeeds=needs
  // Whether each request expression can depend on which bar is the last one:
  // the last-bar states, last_bar_index, last_bar_time and timenow, through
  // the variables, conditions and functions it reads, or a log or alert it
  // raises. An expression that cannot gives the same values on a history that
  // ends earlier, so its secondary context can serve a later calculation of
  // this script that stops at an earlier bar (bar replay).
  const lastBarStates=new Set(['islast','islastconfirmedhistory','isrealtime','isnew','isconfirmed','ishistory'])
  const lastBarValues=new Set(['last_bar_index','last_bar_time','timenow'])
  const readsLastBar=(child:Node)=>{
    if(child.type==='Identifier')return lastBarValues.has(child.name)
    if(child.type==='MemberExpression'&&child.object?.type==='Identifier')
      return child.object.name==='barstate'&&lastBarStates.has(child.property?.name)||child.object.name==='log'
    if(child.type==='CallExpression'){
      const {callee}=child
      return callee.type==='Identifier'&&(callee.name==='alert'||callee.name==='alertcondition')||
        callee.object?.name==='$'&&callee.property?.name==='callMethod'
    }
    return false
  }
  function reachesNode(node:Node,match:(child:Node)=>boolean,seen:WeakSet<Node>):boolean {
    return someNode(node,child=>{
      if(match(child))return true
      const key=name(child)
      if(key&&(controlled.get(key)??[]).some(value=>value!==child&&reachesNode(value,match,seen)))return true
      if(child.type!=='CallExpression')return false
      const {callee}=child
      const dispatcher=callee.object?.name==='$'?callee.property?.name:undefined
      const target=dispatcher==='call'?child.arguments[0]:callee
      const body=target?.type==='CallExpression'&&target.callee.object?.name==='$'&&target.callee.property?.name==='get'
        ?target.arguments[0]:target
      return body?.type==='Identifier'&&(functions.get(body.name)??[]).some(fn=>reachesNode(fn,match,seen))
    },seen)
  }
  const lastBar:Record<string,boolean>=Object.create(null)
  someNode(ast,node=>{
    const operand=parameterOperands.get(node),site=operand&&pineRequestSite(node)
    if(!operand||!site||site in lastBar)return false
    const seen=new WeakSet<Node>()
    lastBar[site]=[...operand.statements,node].some(part=>reachesNode(part,readsLastBar,seen))
    return false
  })
  ast._stockRequestLastBar=lastBar
  const guards=new Map<Operand,Node|undefined>()
  const accessesDataset=(call:Node)=>
    call.callee.object?.name==='request'&&datasetCalls.has(call.callee.property?.name)||
    call.callee.object?.name==='$'&&call.callee.property?.name==='callMethod'
  function condition(operand:Operand):Node|undefined {
    if(!operand.parameter)return
    const site=pineRequestSite(operand.parameter)
    if(!site||plans[site]?.statelessOnChart)return
    if(guards.has(operand))return guards.get(operand)
    const parts=[...operand.statements,operand.parameter]
    const reaches=(match:(call:Node)=>boolean)=>{
      const seen=new WeakSet<Node>()
      return parts.some(part=>reachesCall(part,match,seen))
    }
    // An operand can also write to collections used by the caller. Preserve
    // those writes even if the request result itself is discarded.
    if(reaches(writesCollection)){guards.set(operand,undefined);return}
    const nested=reaches(accessesDataset)
    const guard:Node={type:'CallExpression',callee:{type:'MemberExpression',object:id('$'),property:id('stockRequestEvaluation'),computed:false},
      arguments:[operand.parameter.arguments[2],literal(nested)]}
    guards.set(operand,guard)
    return guard
  }
  function guarded(value:Node,owners:Operand[],alternate:Node):Node {
    let test:Node|undefined
    for(const owner of owners){
      const next=condition(owner)
      if(next)test=test?{type:'LogicalExpression',operator:'&&',left:test,right:next}:next
    }
    if(!test)return value
    changed=true
    return {type:'ConditionalExpression',test,consequent:value,alternate,_stockRequestGuard:true}
  }
  const rewritten=new WeakMap<Node,Node>()
  let changed=false
  function rewrite(node:Node):Node {
    const existing=rewritten.get(node)
    if(existing)return existing
    rewritten.set(node,node)
    // Discover dependencies from the current expression before adding guards.
    const operand=parameterOperands.get(node),owners=statementOperands.get(node)
    if(operand)condition(operand)
    if(owners)for(const owner of owners)condition(owner)
    syntaxChildren(node,rewrite)
    let result=node
    if(operand){
      const hint=operand.width?{type:'ArrayExpression',elements:Array.from({length:operand.width},()=>id('NaN'))}:id('NaN')
      result=guarded(node,[operand],{type:'ArrayExpression',elements:[hint,node.arguments[2]]})
    }else if(owners&&node.type==='VariableDeclaration'){
      for(const declaration of node.declarations){
        const ownParameter=parameterOperands.get(pineRequestParameter(declaration.init)!)
        if(declaration.init)declaration.init=guarded(declaration.init,owners.filter(owner=>owner!==ownParameter),id('undefined'))
      }
    }else if(owners&&node.type==='ExpressionStatement'){
      node.expression=guarded(node.expression,owners,id('undefined'))
    }
    rewritten.set(node,result)
    // Two nodes can share one list of arguments: a guard met there again stays.
    rewritten.set(result,result)
    return result
  }
  rewrite(ast)
  return changed
}

// Replay deferred operands in the requested dataset. The chart can discard
// operand dependencies unless it must bind fixed nested requests.
export function projectChartRequestExpressions(ast:Node,dynamic:boolean):Node|undefined {
  const alwaysDeferred=(test:Node):boolean=>test.type==='LogicalExpression'
    ?alwaysDeferred(test.left)||alwaysDeferred(test.right):dynamic||test.arguments[1]?.value===false
  if(!someNode(ast,node=>node._stockRequestGuard&&alwaysDeferred(node.test)))return
  const chart=structuredClone(ast)
  const visited=new WeakSet<Node>()
  function project(node:Node):Node {
    if(node._stockRequestGuard&&alwaysDeferred(node.test))return project(node.alternate)
    if(!visited.has(node)){
      visited.add(node)
      syntaxChildren(node,project)
    }
    return node
  }
  return project(chart)
}
