import {pineRequestSite} from './pine-request-expressions'

type Node = {type:string; [key:string]:any}
/** One node on the way from a statement to what it leads to. */
type Step = {node:Node; key:string; index?:number}

const id=(name:string):Node=>({type:'Identifier',name})
const block=(body:Node[]):Node=>({type:'BlockStatement',body})
const functions=new Set(['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'])
const loops=new Set(['ForStatement','ForOfStatement','ForInStatement','WhileStatement','DoWhileStatement'])
/** A script whose functions call each other this many ways keeps the plain slices. */
const mostPaths=400

// The parts each kind of node runs. The transformer rewrites nodes in place
// and leaves the parts of what they were behind.
const parts:Record<string,string[]>={
  Program:['body'],ExpressionStatement:['expression'],BlockStatement:['body'],ReturnStatement:['argument'],
  VariableDeclaration:['declarations'],VariableDeclarator:['id','init'],
  FunctionDeclaration:['params','body'],FunctionExpression:['params','body'],ArrowFunctionExpression:['params','body'],
  IfStatement:['test','consequent','alternate'],ConditionalExpression:['test','consequent','alternate'],
  ForStatement:['init','test','update','body'],ForOfStatement:['left','right','body'],ForInStatement:['left','right','body'],
  WhileStatement:['test','body'],DoWhileStatement:['body','test'],SwitchStatement:['discriminant','cases'],SwitchCase:['test','consequent'],
  CallExpression:['callee','arguments'],NewExpression:['callee','arguments'],MemberExpression:['object','property'],
  BinaryExpression:['left','right'],LogicalExpression:['left','right'],AssignmentExpression:['left','right'],AssignmentPattern:['left','right'],
  UnaryExpression:['argument'],UpdateExpression:['argument'],AwaitExpression:['argument'],SpreadElement:['argument'],RestElement:['argument'],
  ArrayExpression:['elements'],ArrayPattern:['elements'],ObjectExpression:['properties'],ObjectPattern:['properties'],Property:['key','value'],
  SequenceExpression:['expressions'],ChainExpression:['expression'],TemplateLiteral:['expressions'],
  Identifier:[],Literal:[],BreakStatement:[],ContinueStatement:[],EmptyStatement:[],
}

function children(node:Node,visit:(child:Node,key:string,index?:number)=>void) {
  const keys=parts[node.type]
  if(!keys)throw Error('Revalidate request slices at '+node.type)
  for(const key of keys){
    const value=node[key]
    if(Array.isArray(value))value.forEach((child,i)=>{if(child)visit(child,key,i)})
    else if(value)visit(value,key)
  }
}

/** The way from a node down to the first one that matches; without the node itself. */
function trail(from:Node,match:(node:Node)=>boolean):Step[]|undefined {
  const seen=new WeakSet<Node>()
  function walk(node:Node):Step[]|undefined {
    if(seen.has(node))return
    seen.add(node)
    let found:Step[]|undefined
    children(node,(child,key,index)=>{
      if(found)return
      const step={node:child,key,index}
      if(match(child))found=[step]
      else{
        const rest=walk(child)
        if(rest)found=[step,...rest]
      }
    })
    return found
  }
  return walk(from)
}

const follow=(from:Node,steps:Step[]):Step[]=>{
  let node=from
  return steps.map(({key,index})=>{
    node=index===undefined?node[key]:node[key][index]
    return {node,key,index}
  })
}

function text(node:Node|undefined):string|undefined {
  if(node?.type==='ArrayExpression')node=node.elements[0]
  if(node?.type==='Literal'&&typeof node.value==='string')return node.value
  return node?.type==='Identifier'?/^(['"])(.*)\1$/.exec(node.name)?.[2]:undefined
}

const direct=(node:Node|undefined)=>node?.type==='CallExpression'&&node.callee.object?.name==='$'&&
  node.callee.property?.name==='get'?node.arguments[0]:node

/** The functions a call of the engine can run, as the nodes that name them. */
function targets(node:Node):Node[] {
  if(node.type!=='CallExpression'||node.callee.object?.name!=='$')return []
  const method=node.callee.property?.name
  const named=method==='call'?[direct(node.arguments[0])]:
    method==='callMethod'?(node.arguments[2]?.elements??[]).map((entry:Node)=>direct(entry.elements?.[0])):[]
  return named.filter((fn:Node|undefined)=>fn?.type==='Identifier')
}
const callId=(node:Node)=>text(node.arguments[1])

/** Jumps that belong to a loop whose body runs once in the slice. */
function withoutJumps(node:Node,inSwitch=false):Node|undefined {
  if(node.type==='ContinueStatement'||node.type==='BreakStatement'&&!inSwitch)return
  if(functions.has(node.type)||loops.has(node.type))return node
  if(node.type==='BlockStatement')return {...node,body:node.body.map((child:Node)=>withoutJumps(child,inSwitch)).filter(Boolean)}
  if(node.type==='IfStatement')return {...node,consequent:withoutJumps(node.consequent,inSwitch)??block([]),
    alternate:node.alternate?withoutJumps(node.alternate,inSwitch)??null:null}
  if(node.type==='SwitchStatement')return {...node,cases:node.cases.map((arm:Node)=>
    ({...arm,consequent:arm.consequent.map((child:Node)=>withoutJumps(child,true)).filter(Boolean)}))}
  return node
}

const returns=(node:Node):boolean=>{
  if(node.type==='ReturnStatement')return true
  if(functions.has(node.type))return false
  let found=false
  children(node,child=>{found ||= returns(child)})
  return found
}

/**
 * The statements that lead to the end of `steps` on every bar: the blocks
 * around it are entered whatever their conditions, a loop's body runs once,
 * and nothing behind the target is left.
 *
 * TradingView, 2026-12-23 (1303, daily, 1,693 bars): a request's expression is
 * calculated on every bar of the requested context. The conditions around the
 * request, also those around the calls that lead to it, decide only whether
 * the chart takes the value; the other branches of the same `if` do not run.
 */
function straight(list:Node[],steps:Step[],at:number):Node[] {
  return [...list.slice(0,steps[at].index),...lead(steps,at)]
}

function lead(steps:Step[],at:number):Node[] {
  const {node}=steps[at],next=steps[at+1]
  const expression=()=>{
    const target=steps.at(-1)!.node,above=steps.at(-2)?.node
    return [{type:'ExpressionStatement',expression:above?.type==='AwaitExpression'?above:target}]
  }
  if(!next)return node.type.endsWith('Statement')||node.type.endsWith('Declaration')?[node]:expression()
  switch(node.type){
    case 'BlockStatement':return [{...node,body:straight(node.body,steps,at+1)}]
    case 'IfStatement':return next.key==='test'?expression():lead(steps,at+1)
    case 'SwitchStatement':return next.key==='cases'?lead(steps,at+1):expression()
    case 'SwitchCase':return next.key==='consequent'?[block(straight(node.consequent,steps,at+1))]:expression()
    case 'ForStatement':case 'ForOfStatement':case 'ForInStatement':case 'WhileStatement':case 'DoWhileStatement': {
      if(next.key!=='body')return expression()
      const setup=node.init??node.left,names:Node[]=[]
      // The body runs with the loop's first value: the start of a counted
      // loop, the first element of a collection.
      const first=():Node=>({type:'MemberExpression',computed:true,optional:false,property:{type:'Literal',value:0,raw:'0'},
        object:{type:'ArrayExpression',elements:[{type:'SpreadElement',argument:node.right}]}})
      if(setup?.type==='VariableDeclaration')for(const declaration of setup.declarations){
        // The generated bounds, direction and step of a counted loop go with it.
        if(/^__for_/.test(declaration.id.name??''))continue
        names.push({type:'VariableDeclaration',kind:'let',declarations:[{...declaration,
          init:declaration.init??(node.type==='ForStatement'?null:declaration.id.type==='Identifier'?first():
            {type:'LogicalExpression',operator:'??',left:first(),right:{type:'ArrayExpression',elements:[]}})}]})
      }
      const guard=node.body.body?.[0]?.stockLoopGuard
      const inner=lead(steps,at+1)
      const body=(inner[0].type==='BlockStatement'?inner[0].body:inner) as Node[]
      return [block([...names,...body.filter(statement=>!guard||statement.stockLoopGuard!==guard)
        .map(statement=>withoutJumps(statement)).filter((statement):statement is Node=>!!statement)])]
    }
  }
  // A value that is an if, a switch or a loop: its statements, in a function
  // of their own. Those that return belong to another branch.
  const inner=steps.findIndex((step,i)=>i>at&&functions.has(step.node.type))
  if(inner>=0){
    if(steps[inner+1]?.key!=='body'||steps[inner+1].node.type!=='BlockStatement'||!steps[inner+2])return expression()
    const list=steps[inner+1].node.body as Node[],first=steps[inner+2].index!
    return [block([...list.slice(0,first).filter(statement=>!returns(statement)),...lead(steps,inner+2)])]
  }
  const lazy=steps.slice(at,-1).some(({node:above},i)=>{
    const key=steps[at+i+1].key
    return above.type==='ConditionalExpression'&&!above._stockRequestGuard&&key!=='test'||above.type==='LogicalExpression'&&key==='right'
  })
  return lazy||node.type==='ReturnStatement'?expression():[node]
}

export type PineRequestSlice = {key:string; body:Node[]; straightened:boolean}

/**
 * The programs of one request site: one for each way of calls that leads to
 * it, under the name the request has there (`_fn3|_fn7p13`).
 */
export function pineRequestSlices(root:Node,call:Node):PineRequestSlice[]|undefined {
  const site=pineRequestSite(call.arguments?.[2])??text(call.arguments?.[2])??/^p\d+$/.exec(call.arguments?.[2]?.name??'')?.[0]
  if(!site)return
  const declared=new Map<string,Node>()
  for(const statement of root.body)if(statement.type==='FunctionDeclaration')declared.set(statement.id.name,statement)
  const owner=(steps:Step[])=>steps[0].node.type==='FunctionDeclaration'?steps[0].node:undefined
  const own=trail(root,node=>node===call)
  if(!own)return
  // Every call of each function, by the statement of the script it stands in.
  const calls=new Map<string,Step[][]>()
  const seen=new WeakSet<Node>()
  function index(node:Node,steps:Step[]) {
    if(seen.has(node))return
    seen.add(node)
    for(const fn of targets(node)){
      const entries=calls.get(fn.name)??[]
      entries.push(steps)
      calls.set(fn.name,entries)
    }
    children(node,(child,key,i)=>index(child,[...steps,{node:child,key,index:i}]))
  }
  index(root,[])
  const ways:Step[][][]=[]
  let tooMany=false
  function climb(way:Step[][],active:Set<string>) {
    const fn=owner(way[0])
    if(!fn){
      if(ways.length>=mostPaths)tooMany=true
      else ways.push(way)
      return
    }
    if(active.has(fn.id.name)||tooMany)return
    for(const steps of calls.get(fn.id.name)??[])climb([steps,...way],new Set([...active,fn.id.name]))
  }
  climb([own],new Set())
  if(!ways.length||tooMany)return
  return ways.map(way=>{
    const ids=way.slice(0,-1).map(steps=>callId(steps.at(-1)!.node))
    const copies:Node[]=[]
    let straightened=false
    // From the request outwards: each function on the way gets a copy that
    // leads to the next one, the calls on the way run the copies.
    let next:string|undefined
    for(let i=way.length-1;i>=0;i--){
      const fn=owner(way[i])
      const from=fn?structuredClone(fn):structuredClone({...root,body:root.body.slice(0,way[i][0].index!+1)})
      const steps=follow(from,fn?way[i].slice(1):way[i])
      const last=steps.at(-1)!.node
      if(next)for(const name of targets(last))if(name.name===owner(way[i+1])!.id.name)name.name=next
      if(i===way.length-1){
        const parameter=trail(from,node=>node.type==='CallExpression'&&node.callee.property?.name==='param'&&
          node.callee.object?.name==='request'&&pineRequestSite(node)===site)
        if(parameter)parameter.at(-1)!.node._stockRequestCapture=true
      }
      // A function's own steps start at its body.
      const list=fn?from.body.body as Node[]:from.body as Node[],start=fn?1:0
      const body=straight(list,steps,start)
      straightened ||= !!fn||body.length!==steps[start].index!+1||body.at(-1)!==steps[start].node
      if(!fn)return {key:ids.join('|')+site,body:[...copies.reverse(),...body],straightened}
      next=fn.id.name+'$request'+i
      copies.push({...from,id:id(next),body:{...from.body,body}})
    }
    throw Error('unreachable')
  })
}
