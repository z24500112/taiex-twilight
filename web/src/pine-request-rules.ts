// Check the linked Pine tree before code generation and unused-code removal.
import {declarationParameters} from './pine-declaration'
import {invalidNestedHeikinAshi} from './pine-tickers'

type Node = {type:string; [key:string]:any}
type Mode = {version:number; dynamic:boolean}
type Folded = {type:string; value:unknown; exact:boolean}
type Fold = (node:Node,env:{lookup:(name:string)=>Folded|undefined;enums:Map<string,unknown>;truncatingIntDivision:boolean})=>Folded|undefined
type Infer = (node:Node,env:{lookup:(name:string)=>undefined})=>{qual:string}|undefined
type Signatures = Record<string,string[][]>
type EvaluateTicker = (method:string,args:unknown[])=>unknown
type Value = {node:Node; index?:number}
type Binding = {
  name:string; annotation?:string; parameter?:boolean; initial?:Value; writes:Value[];
  loops:Set<Node>; loopInput:boolean; functionLocal:boolean; reassigned?:boolean
}
type Scope = {
  parent?:Scope; names:Map<string,Binding>; loops:Node[]; local:boolean; lazy:boolean;
  conditions:Node[]; fn?:PineFunction
}
type Site = {node:Node; scope:Scope}
type PineFunction = {node:Node; name:string; sites:Site[]; params:Binding[]; mode:Mode}
type Fact = {series:boolean; loops:Map<Node,string>; exported:Set<string>}
// resolving holds the bindings being read with their depth on that stack;
// cycles.low is the shallowest of them a read reached (Tarjan's low link).
type Frame = {parameters:Map<Binding,Fact>; resolving:Map<Binding,number>; returning:Set<PineFunction>;
  memo:Map<Binding,Fact>; cycles:{low:number}; fixedArguments?:Map<Binding,Folded>}

const empty:Fact={series:false,loops:new Map(),exported:new Set()}
const series:Fact={...empty,series:true}
const builtInCollections=new Set(['array','map','matrix'])
const extendedHistory=new Set(['open','high','low','close','volume','time','time_close','hl2','hlc3','ohlc4','hlcc4'])
const drawingTypes=new Set(['line','label','box','polyline','linefill','table'])
const v5Currencies=new Set('AUD BTC CAD CHF ETH EUR GBP HKD INR JPY KRW MYR NOK NONE NZD RUB SEK SGD TRY USD USDT ZAR'.split(' '))
export const pineCollectionMutators=new Set(['push','pop','shift','unshift','insert','remove','set','swap','clear','fill','sort',
  'reverse','concat','put','put_all','add_row','add_col','remove_row','remove_col','replace_row','replace_col','reshape'])
const collectionAnnotation=/\b(?:array|map|matrix)(?:<|\b)|\[\]/
const collectionResults:Record<string,ReadonlySet<string>>={
  array:new Set(['from','slice','copy','concat','sort_indices']),
  matrix:new Set(['copy','row','col','diag','submatrix','sum','diff','mult','transpose','pow','inv','pinv',
    'eigenvalues','eigenvectors','kron']),
  map:new Set(['copy','keys','values']),
}

function nameOf(node:Node|undefined):string|undefined {
  if(node?.type==='Identifier')return node.name
  if(node?.type==='MemberExpression'&&!node.computed && node.object?.type==='Identifier')
    return node.object.name+'.'+node.property?.name
}

function argumentsFor(node:Node,names:string[]):Map<string,Node> {
  const args=new Map<string,Node>()
  for(const [i,arg] of (node.arguments??[]).entries()){
    if(arg.type==='ObjectExpression'){
      for(const prop of arg.properties)args.set(prop.key.name,prop.value)
    }else if(names[i])args.set(names[i],arg)
  }
  return args
}

function merge(facts:Fact[],alwaysSeries=false):Fact {
  const relevant=facts.filter(f=>f!==empty&&f!==series)
  const serial=alwaysSeries||facts.some(f=>f.series)
  if(!relevant.length)return serial?series:empty
  const loops=new Map<Node,string>(),exported=new Set<string>()
  for(const fact of relevant){
    for(const [loop,name] of fact.loops)loops.set(loop,name)
    for(const name of fact.exported)exported.add(name)
  }
  return {series:serial,loops,exported}
}

function returned(node:Node|undefined):Node|undefined {
  if(node?.type==='BlockStatement')return returned(node.body.at(-1))
  if(node?.type==='ReturnStatement')return node.argument
  if(node?.type==='ExpressionStatement')return node.expression
  return node
}

function children(node:Node) {
  return Object.entries(node).flatMap(([key,value])=>{
    if(key.startsWith('_')||['type','args','consequentStmts','alternateStmts','alternateExpr'].includes(key))return []
    return (Array.isArray(value)?value:[value]).filter(child=>child&&typeof child.type==='string') as Node[]
  })
}

function typeError(message:string,position?:string):never {
  const [line,column]=position?.split(':')??[]
  const location=line&&column?`第 ${line} 行，第 ${column} 欄：`:''
  throw Object.assign(new Error(location+message),{name:'PineTypeError'})
}

export function validatePineRequestScopes(ast:Node,version:number,fold:Fold,infer:Infer,signatures:Signatures,
  library?:string,evaluateTicker?:EvaluateTicker) {
  const mode:Mode={version,dynamic:version>=6}
  const root:Scope={names:new Map(),loops:[],conditions:[],local:false,lazy:false}
  const references=new WeakMap<Node,Binding>(),nodes=new WeakSet<Node>()
  const initializers=new WeakMap<Node,Node>()
  const branches=new WeakMap<Scope,{test:Node; taken:boolean}>()
  const used=new Set<Binding>()
  const globalSites:Site[]=[],functions:PineFunction[]=[],divisions:Site[]=[]
  const declarations=new Map<string,PineFunction[]>()
  const polylineLists=new Map<Scope,{declaration:Node;binding:Binding}[]>()
  const typeFields=new Map<string,Map<string,string>>()
  let scriptDeclaration:Node|undefined

  function resolve(scope:Scope,name:string) {
    for(let current:Scope|undefined=scope;current;current=current.parent){
      const binding=current.names.get(name)
      if(binding)return binding
    }
  }
  function inner(scope:Scope,settings:Partial<Scope>={}):Scope {
    return {...scope,parent:scope,names:new Map(),...settings}
  }
  function declare(pattern:Node|undefined,scope:Scope,initial?:Value,annotation?:string,loop?:Node){
    if(pattern?.type==='ArrayPattern'){
      for(const [index,child] of pattern.elements.entries())
        declare(child,scope,initial&&{...initial,index},undefined,loop)
      return
    }
    if(pattern?.type!=='Identifier'||pattern.name==='_')return
    const binding:Binding={name:pattern.name,annotation:annotation??pattern.varType,initial,
      writes:[],loops:new Set(loop?[loop]:[]),loopInput:!!loop,functionLocal:!!scope.fn}
    scope.names.set(binding.name,binding)
    references.set(pattern,binding)
    return binding
  }
  function write(target:Node|undefined,values:Node[],scope:Scope,assignment=false) {
    const reassign=assignment&&target?.type==='Identifier'
    while(target?.type==='MemberExpression')target=target.object
    const binding=target&&references.get(target)
    if(!binding)return
    if(reassign)binding.reassigned=true
    binding.writes.push(...[...values,...scope.conditions].map(node=>({node})))
    for(const loop of scope.loops)binding.loops.add(loop)
  }
  function scan(node:Node|undefined,scope:Scope){
    if(!node||nodes.has(node))return
    nodes.add(node)
    if(node.type==='BinaryExpression'&&node.operator==='/')divisions.push({node,scope})
    const branch=(condition?:Node,local=true)=>inner(scope,{
      local:scope.local||local,conditions:condition?[...scope.conditions,condition]:scope.conditions,
      lazy:scope.lazy||!local,
    })
    switch(node.type){
      case 'Identifier':{
        if(references.has(node))return
        const binding=resolve(scope,node.name)
        if(binding){ references.set(node,binding); used.add(binding) }
        return
      }
      case 'BlockStatement':
        for(const statement of node.body)scan(statement,scope)
        return
      case 'VariableDeclaration':
        for(const d of node.declarations){
          if(d.init?.type==='CallExpression')initializers.set(d.init,d.id)
          scan(d.init,scope)
          const binding=declare(d.id,scope,d.init&&{node:d.init},d.varType)
          if(binding&&(scope.fn?.mode.version??version)===6&&node.kind==='let'&&
              nameOf(d.init)==='polyline.all'&&!references.has(d.init.object)){
            const list=polylineLists.get(scope)??[]
            list.push({declaration:d,binding})
            polylineLists.set(scope,list)
          }
        }
        return
      case 'TypeDefinition':
        typeFields.set(node.name,new Map(node.fields.map((field:{name:string;type:string})=>[field.name,field.type])))
        return
      case 'FunctionDeclaration':{
        const fn:PineFunction={node,name:node.id.name,sites:[],params:[],mode:node._stockRequestMode??mode}
        functions.push(fn)
        const list=declarations.get(fn.name)??[]
        list.push(fn)
        declarations.set(fn.name,list)
        const local=inner(scope,{fn,loops:[],conditions:[],local:false,lazy:false})
        for(const parameter of node.params){
          const initializer=parameter.type==='AssignmentPattern'?parameter.right:undefined
          scan(initializer,scope)
          const binding=declare(parameter.left??parameter,local,initializer&&{node:initializer})
          if(binding){ binding.parameter=true; fn.params.push(binding) }
        }
        scan(node.body,local)
        const receiver=fn.params[0]
        if(node.id.isMethod&&receiver&&!used.has(receiver)){
          const quote=fn.mode.version>=6?'"':"'"
          typeError(`The ${quote}${receiver.name}${quote} argument is not used. The first method argument should be used.`+
            (fn.mode.version>=6?' (CE10236)':''))
        }
        return
      }
      case 'ForStatement':{
        const loop=inner(scope,{loops:[...scope.loops,node],local:true})
        for(const d of node.init?.declarations??[]){
          scan(d.init,loop)
          declare(d.id,loop,undefined,d.varType,node)
        }
        scan(node.test,loop)
        scan(node.update,loop)
        scan(node.body,loop)
        return
      }
      case 'WhileStatement':
        scan(node.test,scope)
        scan(node.body,inner(scope,{loops:[...scope.loops,node],local:true,conditions:[...scope.conditions,node.test]}))
        return
      case 'IfStatement':case 'ConditionalExpression': {
        scan(node.test,scope)
        const local=node.type==='IfStatement'||node._stockIfBlock
        const consequent=branch(node.test,local),alternate=branch(node.test,local)
        branches.set(consequent,{test:node.test,taken:true})
        branches.set(alternate,{test:node.test,taken:false})
        scan(node.consequent,consequent)
        scan(node.alternate,alternate)
        return
      }
      case 'SwitchExpression':
        scan(node.discriminant,scope)
        for(const arm of node.cases){
          scan(arm.test,scope)
          const local=branch(arm.test??node.discriminant)
          for(const child of arm.statements?.length?arm.statements:[arm.consequent])scan(child,local)
        }
        return
      case 'BinaryExpression':case 'LogicalExpression':
        scan(node.left,scope)
        scan(node.right,['&&','||'].includes(node.operator)?branch(node.left,false):scope)
        return
      case 'MemberExpression':
        scan(node.object,scope)
        if(node.computed){
          scan(node.property,scope)
          if((scope.fn?.mode.version??version)===6){
            const limit=node.object.type==='Identifier'&&!references.has(node.object)&&extendedHistory.has(node.object.name)?10000:5000
            const offset=node.property
            if(offset.type!=='Literal'||typeof offset.value!=='number'||offset.value<0||offset.value>limit)
              node._stockHistoryLimit=limit
          }
        }
        else if((scope.fn?.mode.version??version)===5 && node.object?.type==='Identifier' && !references.has(node.object)){
          if(node.object.name==='currency' && !v5Currencies.has(node.property?.name))
            throw Error("Undeclared identifier 'currency'")
          if(node.object.name==='syminfo' && node.property?.name==='isin')
            throw Error("Undeclared identifier 'syminfo'")
          if(node.object.name==='timeframe' && node.property?.name==='main_period' ||
             node.object.name==='syminfo' && node.property?.name==='main_tickerid')
            typeError("Undeclared identifier '"+node.object.name+"'",node.object._pos)
        }
        return
      case 'Property':scan(node.value,scope);return
      case 'AssignmentExpression':
        scan(node.left,scope)
        scan(node.right,scope)
        write(node.left,[node.right],scope,true)
        return
      case 'UpdateExpression':
        scan(node.argument,scope)
        write(node.argument,[node.argument],scope,true)
        return
      case 'CallExpression':{
        const method=nameOf(node.callee)
        if(!scope.fn && method && Object.hasOwn(declarationParameters,method))scriptDeclaration??=node
        const sites=scope.fn?.sites??globalSites
        sites.push({node,scope})
        scan(node.callee,scope)
        if((method==='ta.vwap'||method==='timeframe.from_seconds')&&!references.has(node.callee.object)){
          const required=method==='ta.vwap'?'source':'seconds'
          if(!argumentsFor(node,[required]).has(required)){
            const legacy=(scope.fn?.mode.version??version)===5
            const quote=legacy?'`':'"'
            typeError('No value assigned to the '+quote+required+quote+' parameter in '+method+'()'+(legacy?'':' (CE10165)'),node.callee.object._pos)
          }
        }
        if(method==='ticker.kagi'&&(scope.fn?.mode.version??version)===5&&!references.has(node.callee.object)){
          const args=(node.arguments??[]).flatMap((arg:Node)=>arg.type==='ObjectExpression'?arg.properties:[arg])
          if(args.some((arg:Node)=>arg.type==='Property'&&arg.key.name==='style'))
            throw Error("The 'ticker.kagi' function does not have an argument with the name 'style'")
          if(args.length>2)
            throw Error('Too many arguments passed into the `ticker.kagi()` function call. Passed '+args.length+' arguments but expected 2.')
        }
        for(const arg of node.arguments??[])scan(arg,scope)
        const receiver=node.callee?.object,member=node.callee?.property?.name
        if(receiver && pineCollectionMutators.has(member)){
          const binding=references.get(receiver)
          if(!binding && builtInCollections.has(receiver.name))write(node.arguments[0],node.arguments.slice(1),scope)
          else if(binding&&isCollection(binding))write(receiver,node.arguments,scope)
        }
        return
      }
    }
    for(const child of children(node))scan(child,scope)
  }
  for(const node of ast.body??[])scan(node,root)

  // Identical plain declarations in a scope share the first list snapshot,
  // including changes made to its elements. Inline reads see the current
  // list. A persistent or reassigned variable has its own identity.
  for(const list of polylineLists.values()){
    let first:Binding|undefined
    for(const {declaration,binding} of list){
      if(binding.reassigned)continue
      if(!first){ first=binding;continue }
      const alias={type:'Identifier',name:first.name,_pos:declaration.init._pos}
      declaration.init=alias
      binding.initial={node:alias}
      references.set(alias,first)
      used.add(first)
    }
  }

  function folded(node:Node,scope:Scope,checking=new Set<Binding>()):Folded|undefined {
    return fold(node,{truncatingIntDivision:version<6,enums:new Map(),lookup(name){
      const binding=resolve(scope,name)
      if(!binding?.initial||binding.parameter||binding.writes.length||binding.loops.size||checking.has(binding)||
        /\b(simple|series)\b/.test(binding.annotation??''))return
      checking.add(binding)
      const value=folded(binding.initial.node,scope,checking)
      checking.delete(binding)
      return value
    }})
  }
  // Check const bounds in the linked tree before unused calls are removed.
  if(version>=5)for(const {node,scope} of divisions){
    if(folded(node.right,scope)?.value===0)throw Error('Division by zero')
  }
  for(const {node,scope} of [...globalSites,...functions.flatMap(fn=>fn.sites)]){
    const name=nameOf(node.callee)
    if((scope.fn?.mode.version??version)===6&&name==='max_bars_back'&&!resolve(scope,name)&&!declarations.has(name)){
      const count=argumentsFor(node,['var','num']).get('num')
      if(count)checkHistoryBounds(count,scope,name,'num')
    }
    if(name!=='math.round'||resolve(scope,'math'))continue
    const precision=argumentsFor(node,['number','precision']).get('precision')
    const value=precision&&folded(precision,scope)
    if(value?.type==='int'&&typeof value.value==='number'&&(value.value<0||value.value>100))
      throw Error("math.round() precision must be between 0 and 100")
  }
  if(scriptDeclaration){
    const declarationName=scriptDeclaration.callee.name as keyof typeof declarationParameters
    const args=argumentsFor(scriptDeclaration,declarationParameters[declarationName])
    const history=args.get('max_bars_back')
    if(version===6&&history)checkHistoryBounds(history,root,declarationName,'max_bars_back')
    const count=args.get('max_polylines_count')
    if(version===6&&count){
      const limit=folded(count,root)
      if(limit?.type==='int'&&typeof limit.value==='number'&&(limit.value<1||limit.value>100))
        typeError(`Invalid value "${limit.value}" for "max_polylines_count" parameter of the "${declarationName}()" function. It must be between 1 and 100 (CE10041)`,count._pos)
    }
    const flag=args.get('dynamic_requests')
    if(flag){
      const value=folded(flag,root)
      if(value?.type==='bool'&&typeof value.value==='boolean')mode.dynamic=value.value
      else if(version===5 && typeof value?.value==='number')mode.dynamic=Boolean(value.value)
      else throw Error('dynamic_requests 必須是 const bool')
    }
  }
  if(library)for(const fn of functions)fn.node._stockRequestMode=mode

  function checkHistoryBounds(node:Node,scope:Scope,call:string,parameter:string){
    const limit=folded(node,scope)
    if(limit?.type==='int'&&typeof limit.value==='number'&&(limit.value<0||limit.value>5000))
      typeError(`Invalid value "${limit.value}" for "${parameter}" parameter of the "${call}()" function. It must be between 0 and 5000 (CE10041)`,node._stockArgumentStart??node._pos)
  }

  const builtinTypes={lookup:()=>undefined}
  const builtinConstants={...builtinTypes,enums:new Map(),truncatingIntDivision:version<6}
  const isSeries=(node:Node)=>infer(node,builtinTypes)?.qual==='series'

  // A fixed request can supply chart properties before any bar evaluates its
  // branch. Resolve only expressions whose values the compiler already knows.
  function fixedValue(node:Node|undefined,frame:Frame,resolving=new Set<Binding>()):Folded|undefined {
    if(!node)return
    if(node.type==='Identifier'){
      const binding=references.get(node)
      if(!binding||/\bseries\b/.test(binding.annotation??''))return
      if(binding.parameter)return frame.fixedArguments?.get(binding)
      if(!binding.initial||binding.initial.index!==undefined||binding.writes.length||binding.loops.size||resolving.has(binding))return
      resolving.add(binding)
      const value=fixedValue(binding.initial.node,frame,resolving)
      resolving.delete(binding)
      return value
    }
    if(node.type==='MemberExpression'&&references.has(node.object))return
    if(node.type==='ConditionalExpression'){
      const test=fixedValue(node.test,frame,resolving)
      if(test?.type==='bool')return fixedValue(test.value?node.consequent:node.alternate,frame,resolving)
      return
    }
    if(node.type==='BinaryExpression'&&node.operator==='+'){
      const left=fixedValue(node.left,frame,resolving),right=fixedValue(node.right,frame,resolving)
      if(left?.type==='string'&&right?.type==='string')return {type:'string',value:String(left.value)+String(right.value),exact:false}
    }
    if(node.type==='CallExpression'&&node.callee?.object?.name==='ticker'&&!references.has(node.callee.object)){
      const method=node.callee.property?.name
      if(!evaluateTicker||!['new','modify','inherit','heikinashi','standard'].includes(method)||!node.arguments.length)return
      const args:unknown[]=[]
      for(const arg of node.arguments){
        if(arg.type==='ObjectExpression'){
          const entries:[string,unknown][]=[]
          for(const property of arg.properties){
            const value=fixedValue(property.value,frame,resolving)
            if(!value||!property.key?.name)return
            entries.push([property.key.name,value.value])
          }
          args.push(Object.fromEntries(entries))
        }else{
          const value=fixedValue(arg,frame,resolving)
          if(!value)return
          args.push(value.value)
        }
      }
      try {
        const value=evaluateTicker(method,args)
        if(typeof value==='string')return {type:'string',value,exact:false}
      } catch { /* An unresolved constructor retains its runtime diagnostic. */ }
      return
    }
    const name=nameOf(node)
    if(name==='session.regular'||name==='session.extended')return {type:'string',value:name.slice(8),exact:false}
    const value=fold(node,builtinConstants)
    if(value&&['bool','int','float','string'].includes(value.type))return value
  }

  function usesValue(pattern:Node):boolean {
    if(pattern.type==='ArrayPattern')return pattern.elements.some(usesValue)
    const binding=references.get(pattern)
    return !!binding&&used.has(binding)
  }
  function retainedFixedSite(scope:Scope,frame:Frame):boolean {
    if(!frame.fixedArguments||ast._stockInvalidFixedHeikinAshi)return false
    for(let current:Scope|undefined=scope;current;current=current.parent){
      const branch=branches.get(current)
      const test=branch&&fixedValue(branch.test,frame)
      if(test?.type==='bool'&&test.value!==branch!.taken)return false
    }
    return true
  }
  function isCollection(binding:Binding){
    if(collectionAnnotation.test(binding.annotation??''))return true
    const init=binding.initial?.node
    return init?.type==='CallExpression'&&builtInCollections.has(init.callee?.object?.name)
  }
  function calledFunction(node:Node,seen=new Set<Node>()):PineFunction|undefined {
    const callee=node.callee
    if(callee?.type==='Identifier'){
      const list=declarations.get(callee.name)
      return list?.length===1?list[0]:undefined
    }
    if(callee?.type==='MemberExpression'&&!callee.computed){
      const receiver=declaredType(callee.object,seen)
      const list=declarations.get(callee.property?.name)?.filter(fn=>fn.node.id.isMethod&&
        receiver && fn.params[0]?.annotation?.split(' ').at(-1)===receiver)
      return list?.length===1?list[0]:undefined
    }
  }
  function declaredType(node:Node|undefined,seen:Set<Node>):string|undefined {
    if(!node||seen.has(node))return
    seen.add(node)
    switch(node.type){
      case 'Identifier':{
        const binding=references.get(node)
        return binding?.annotation?.replace(/^(?:(?:const|input|simple|series)\s+)*/,'')||
          (binding?.initial?.index===undefined?declaredType(binding?.initial?.node,seen):undefined)
      }
      case 'MemberExpression':{
        const receiver=declaredType(node.object,seen)
        return receiver&&!node.computed?typeFields.get(receiver)?.get(node.property.name):undefined
      }
      case 'CallExpression':{
        const callee=node.callee
        if(callee?.object?.type==='Identifier'&&callee?.property?.name==='new'&&
          (typeFields.has(callee.object.name)||drawingTypes.has(callee.object.name)&&!references.has(callee.object)))
          return callee.object.name
        return declaredType(returned(calledFunction(node,seen)?.node.body),seen)
      }
    }
  }
  // A security expression runs in a requested dataset. It cannot use
  // chart drawing calls, including getters and calls hidden in a library.
  function drawingCall(node:Node|undefined,seen=new Set<Node>()):{name:string;imported?:boolean}|undefined {
    if(!node||seen.has(node))return
    seen.add(node)
    if(node.type==='Identifier'){
      const binding=references.get(node)
      if(binding)for(const value of [binding.initial,...binding.writes]){
        const effect=drawingCall(value?.node,seen)
        if(effect)return effect
      }
      return
    }
    if(node.type==='CallExpression'){
      const {object,property}=node.callee
      const namespace=object?.type==='Identifier'&&!references.has(object)&&drawingTypes.has(object.name)
        ?object.name:declaredType(object,new Set())
      if(namespace&&drawingTypes.has(namespace)&&!node.callee.computed&&property?.type==='Identifier')
        return {name:namespace+'.'+property.name}
      const fn=calledFunction(node)
      const effect=fn&&drawingCall(fn.node.body,seen)
      if(effect)return fn.node._stockRequestMode?{...effect,imported:true}:effect
    }
    for(const child of children(node)){
      const effect=drawingCall(child,seen)
      if(effect)return effect
    }
  }
  function returnsCollection(node:Node|undefined,seen=new Set<Node>()):boolean {
    if(!node||seen.has(node))return false
    seen.add(node)
    if(collectionAnnotation.test(declaredType(node,new Set())??''))return true
    if(node.type==='Identifier'){
      const binding=references.get(node)
      return !!binding&&binding.initial?.index===undefined&&returnsCollection(binding.initial?.node,seen)
    }
    if(node.type==='ConditionalExpression')
      return returnsCollection(node.consequent,seen)||returnsCollection(node.alternate,seen)
    if(node.type!=='CallExpression')return false
    const fn=calledFunction(node)
    if(fn)return returnsCollection(returned(fn.node.body),seen)
    const receiver=node.callee?.object,member=node.callee?.property?.name
    if(receiver?.type==='Identifier'){
      const binding=references.get(receiver)
      const ns=binding?.annotation?.match(collectionAnnotation)?.[0]?.replace('<','')||
        (!binding&&builtInCollections.has(receiver.name)?receiver.name:undefined)
      if(ns&&collectionResults[ns] && (collectionResults[ns].has(member) ||
        (!binding&&/^new(?:_\w+)?$/.test(member))))return true
      if(!binding&&receiver.name==='str'&&member==='split')return true
    }
    return false
  }
  function directMutable(node:Node,version:number):Binding|undefined {
    if(node.type==='Identifier'){
      const binding=references.get(node)
      if(binding?.reassigned&&(version>=6||!binding.functionLocal))return binding
      return
    }
    if(!['BinaryExpression','LogicalExpression','UnaryExpression','ConditionalExpression','MemberExpression'].includes(node.type))return
    for(const child of children(node)){
      if(node.type==='MemberExpression'&&!node.computed&&child===node.property)continue
      const binding=directMutable(child,version)
      if(binding)return binding
    }
  }
  function checkIntrabarExpression(node:Node,version:number) {
    if(node.type==='ArrayExpression'){
      for(const element of node.elements)checkIntrabarExpression(element,version)
      return
    }
    const binding=directMutable(node,version)
    if(binding)
      throw Error('request.security_lower_tf() 的 expression 不能直接引用可變變數 '+binding.name)
    if(returnsCollection(node))
      throw Error('request.security_lower_tf() 的 expression 不能直接回傳集合，請使用自訂型別包裝')
  }
  function readParameters(fn:PineFunction,call:Node|undefined,parent:Frame,exported=false):Frame {
    const names=fn.params.map(p=>p.name)
    const args=call?argumentsFor(call,call.callee.type==='MemberExpression'?names.slice(1):names):new Map<string,Node>()
    if(call?.callee.type==='MemberExpression')args.set(names[0],call.callee.object)
    const parameters=new Map<Binding,Fact>()
    const fixedArguments=parent.fixedArguments&&new Map(parent.fixedArguments)
    for(const param of fn.params){
      const node=args.get(param.name)
      const value=read(node??param.initial?.node,parent)
      const serial=/\bseries\b/.test(param.annotation??'')||collectionAnnotation.test(param.annotation??'')
      parameters.set(param,merge([value,...exported?[{...empty,exported:new Set([param.name])}]:[]],serial))
      if(fixedArguments&&!serial){
        const fixed=fixedValue(node??param.initial?.node,parent)
        if(fixed)fixedArguments.set(param,fixed)
      }
    }
    return {...parent,parameters,memo:new Map(),fixedArguments}
  }
  // A binding outside every function has the same facts in every frame: it
  // cannot read a parameter. What a call returns depends only on the facts of
  // its arguments. Both are kept across frames, so a script whose functions
  // call one another reads each body once per kind of argument.
  let factsNeeded=true
  const globalFacts=new Map<Binding,Fact>()
  const returnedFacts=new Map<PineFunction,Map<string,Fact>>()
  const factNodes=new Map<Node,number>()
  const factKey=(fact:Fact)=>(fact.series?'s':'c')+[...fact.loops].map(([loop,name])=>{
    let id=factNodes.get(loop)
    if(id===undefined){id=factNodes.size;factNodes.set(loop,id)}
    return id+'='+name
  }).join(',')+'/'+[...fact.exported].join(',')
  // Facts are unions, so a binding that reads itself through its own writes
  // (x := x + 1) gets all it ever gets from its other values, and its result
  // is final. A binding that reaches one being read further up the stack has
  // only part of that binding's facts and is read again once it is done.
  function track<T>(frame:Frame,run:()=>T):{value:T;final:boolean} {
    const depth=frame.resolving.size,outer=frame.cycles.low
    frame.cycles.low=Infinity
    const value=run()
    const low=frame.cycles.low
    frame.cycles.low=Math.min(outer,low)
    return {value,final:low>=depth}
  }
  function read(node:Node|undefined,frame:Frame,index?:number):Fact {
    if(!node||!factsNeeded)return empty
    switch(node.type){
      case 'Identifier':{
        const binding=references.get(node)
        if(!binding)return isSeries(node)?series:empty
        if(binding.parameter)return frame.parameters.get(binding)??empty
        const memo=binding.functionLocal?frame.memo:globalFacts
        const cached=memo.get(binding)
        if(cached)return cached
        const active=frame.resolving.get(binding)
        if(active!==undefined){frame.cycles.low=Math.min(frame.cycles.low,active);return empty}
        const {value:result,final}=track(frame,()=>{
          frame.resolving.set(binding,frame.resolving.size)
          const facts=[binding.initial,...binding.writes].map(v=>v?read(v.node,frame,v.index):empty)
          frame.resolving.delete(binding)
          if(binding.loops.size)facts.push({...empty,loops:new Map([...binding.loops].map(loop=>[loop,binding.name]))})
          return merge(facts,binding.loopInput||binding.loops.size>0||/\bseries\b/.test(binding.annotation??'')||
            (version>=6&&binding.writes.length>0))
        })
        if(final)memo.set(binding,result)
        return result
      }
      case 'MemberExpression':{
        if(node.computed)return merge([read(node.object,frame),read(node.property,frame)],true)
        // The later namespace pass preserves expressions such as
        // earnings.estimate even beside a series variable named earnings.
        const qualified=infer(node,builtinTypes)
        if(qualified)return qualified.qual==='series'?series:empty
        const constant=fold(node,builtinConstants)
        return constant&&constant.type!=='other'?empty:read(node.object,frame)
      }
      case 'Property':return read(node.value,frame,index)
      case 'ArrayExpression':
        return index===undefined?merge(node.elements.map((el:Node)=>read(el,frame))):read(node.elements[index],frame)
      case 'BlockStatement':case 'ReturnStatement':case 'ExpressionStatement':return read(returned(node),frame,index)
      case 'ConditionalExpression':
        return merge([read(node.test,frame),read(node.consequent,frame,index),read(node.alternate,frame,index)])
      case 'SwitchExpression':
        return merge([read(node.discriminant,frame),...node.cases.flatMap((arm:Node)=>
          [read(arm.test,frame),read(arm.consequent,frame,index)])])
      case 'CallExpression':{
        const fn=calledFunction(node)
        if(fn&&!frame.returning.has(fn)){
          const call=readParameters(fn,node,frame)
          const key=index+'|'+[...call.parameters.values()].map(factKey).join(';')
          const known=returnedFacts.get(fn)?.get(key)
          if(known)return known
          frame.returning.add(fn)
          const {value,final}=track(frame,()=>read(returned(fn.node.body),call,index))
          frame.returning.delete(fn)
          if(final){
            const facts=returnedFacts.get(fn)??new Map<string,Fact>()
            facts.set(key,value)
            returnedFacts.set(fn,facts)
          }
          return value
        }
        const method=nameOf(node.callee)
        if(method==='input.source')return series
        if(method==='input'||method?.startsWith('input.'))return empty
        const obj=node.callee?.object,binding=obj&&references.get(obj)
        const collection=binding?isCollection(binding):builtInCollections.has(obj?.name)
        return merge([read(obj,frame),...(node.arguments??[]).map((arg:Node)=>read(arg,frame))],
          !!collection||isSeries(node)||method?.startsWith('request.')===true)
      }
    }
    return merge(children(node).map(child=>read(child,frame)),isSeries(node))
  }

  const requestMethod=(node:Node)=>{
    const name=nameOf(node.callee)
    return name?.startsWith('request.')&&signatures[name]?name:undefined
  }
  const withRequests=new Set<PineFunction>(functions.filter(fn=>fn.sites.some(s=>requestMethod(s.node))))
  for(let changed=true;changed;){
    changed=false
    for(const fn of functions){
      if(!withRequests.has(fn)&&fn.sites.some(s=>withRequests.has(calledFunction(s.node)!))){
        withRequests.add(fn)
        changed=true
      }
    }
  }
  // With dynamic requests the facts decide only whether an expression depends
  // on a loop variable around its request or on a parameter of an exported
  // function, and the qualifier of a lower-timeframe calc_bars_count. A script
  // without such a request passes those checks whatever the facts are, and
  // reading them can take long: every call of a function reads its body again
  // for the facts of its arguments.
  const requestSites=[...globalSites,...functions.flatMap(fn=>fn.sites)].filter(({node})=>
    requestMethod(node)||withRequests.has(calledFunction(node)!))
  factsNeeded=!mode.dynamic||functions.some(fn=>withRequests.has(fn)&&(!fn.mode.dynamic||fn.node.exported))||
    requestSites.some(({node,scope})=>scope.loops.length>0||node._stockLowerCountError)
  const called=new Set<PineFunction>()
  const frame:Frame={parameters:new Map(),resolving:new Map(),returning:new Set(),memo:new Map(),cycles:{low:Infinity}}
  const visited=new Map<PineFunction,Set<string>>()
  const loopIds=new Map<Node,number>()
  function id(loop:Node){
    let index=loopIds.get(loop)
    if(index===undefined){index=loopIds.size;loopIds.set(loop,index)}
    return index
  }
  function checkFunction(fn:PineFunction,values:Frame,loops:Node[]){
    if(called.has(fn))return
    const key=JSON.stringify([loops.map(id),[...values.parameters.values()].map(f=>
      [f.series,[...f.loops].map(([loop,name])=>[id(loop),name]),[...f.exported]]),
      values.fixedArguments&&fn.params.map(param=>values.fixedArguments?.get(param))])
    const seen=visited.get(fn)??new Set()
    if(seen.has(key))return
    seen.add(key)
    visited.set(fn,seen)
    called.add(fn)
    check(fn.sites,fn.mode,values,loops)
    called.delete(fn)
  }
  function check(sites:Site[],rules:Mode,values:Frame,outerLoops:Node[]){
    for(const {node,scope} of sites){
      const method=requestMethod(node),fn=method?undefined:calledFunction(node)
      if(!method&&(!fn||!withRequests.has(fn)))continue
      const loops=[...outerLoops,...scope.loops]
      const local=scope.local||(rules.version>=6&&scope.lazy)
      if(!rules.dynamic && ((method&&scope.fn?.node.exported)||
        (local&&(rules.version>=6 || (method&&!scope.fn)))))
        throw Error((method??fn?.name)+'() 的局部呼叫需要 dynamic_requests=true')
      if(fn){
        const argumentsFrame=retainedFixedSite(scope,values)?values:{...values,fixedArguments:undefined}
        checkFunction(fn,readParameters(fn,node,argumentsFrame),loops)
        continue
      }
      const signature=signatures[method!][0]
      const args=argumentsFor(node,signature)
      if(method==='request.security'||method==='request.security_lower_tf'){
        const destination=initializers.get(node)
        if(rules.version>=6&&(!destination||usesValue(destination))&&retainedFixedSite(scope,values)){
          const symbol=fixedValue(args.get('symbol'),values)?.value
          if(typeof symbol==='string'&&invalidNestedHeikinAshi(symbol))ast._stockInvalidFixedHeikinAshi=true
        }
        // Pine v5 requires names for calc_bars_count and for the lower-timeframe
        // request's ignore_invalid_timeframe. The native arity error reports
        // the first excessive argument even if more arguments follow it.
        const positionalLimit=method==='request.security'?7:5
        if(rules.version===5&&node.arguments.filter((arg:Node)=>arg.type!=='ObjectExpression').length>positionalLimit){
          typeError('Too many arguments passed into the `'+method+'()` function call. Passed '+(signature.length+1)+
            ' arguments but expected '+signature.length+'.',node.callee.object?._pos)
        }
        const argument=args.get('calc_bars_count')
        const qualifierError=node._stockLowerCountError
        if(qualifierError&&read(argument,values).series)typeError(qualifierError.message,qualifierError.position)
        const constant=argument&&folded(argument,scope)
        if(constant?.type==='int'&&constant.exact&&typeof constant.value==='number'&&constant.value<0){
          const quote=rules.version===5?String.fromCharCode(96):'"'
          typeError('The '+quote+method+'()'+quote+' function cannot have a negative '+quote+'calc_bars_count'+quote+
            ' value. Use a positive value in the function call.'+(rules.version>=6?' (CE10039)':''),argument?._stockArgumentStart)
        }
      }
      for(const [name,value] of args){
        if(name!=='expression'&&rules.dynamic)continue
        const fact=read(value,values)
        if(name==='expression'){
          const varying=[...fact.loops].find(([loop])=>loops.includes(loop))
          if(varying)throw Error(method+'() 的 expression 不能依賴迴圈變數 '+varying[1])
          const param=fact.exported.values().next().value
          if(param)throw Error(method+'() 的 expression 不能依賴匯出函式參數 '+param)
          if(method==='request.security_lower_tf')checkIntrabarExpression(value,rules.version)
        }else if(fact.series)throw Error(method+'() 的 '+name+' 在 dynamic_requests=false 時必須是 simple 或更弱的型別')
      }
      if(method==='request.security'||method==='request.security_lower_tf')for(const value of args.values()){
        const effect=drawingCall(value)
        if(!effect)continue
        if(effect.imported){
          const quote=rules.version>=6?'"':"'"
          typeError(`${quote}expression${quote} argument of ${method} function should have no side effects`+
            (rules.version>=6?' (CE10061)':''))
        }
        typeError(rules.version>=6?`built-in "${effect.name}" cannot be used with any parameter of the "security()" function. (CE10057)`:
          `built-in '${effect.name}' cannot be used with any parameter of the \`security()\` function.`)
      }
    }
  }
  try{
    for(const fn of withRequests)checkFunction(fn,readParameters(fn,undefined,frame,fn.node.exported),[])
    check(globalSites,mode,version>=6&&evaluateTicker&&!library?{...frame,fixedArguments:new Map()}:frame,[])
  }catch(error){
    if(!library)throw error
    throw Error('Library "'+library+'": '+(error as Error).message)
  }
  return mode.dynamic
}
