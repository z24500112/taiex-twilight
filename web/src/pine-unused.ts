import {pineRequestParameter,pineRequestSite,servesPineRequest} from './pine-request-expressions'

// PineTS has already resolved the Pine identifiers and verified the generated
// JavaScript. Follow the values needed by outputs across both JavaScript
// temporaries and Pine's persistent series slots.
type Node = {type:string; [key:string]:any}
type Key = string|symbol
type Unit = {parent?:Unit; reads:Set<Key>; activates:Unit[]}
type Binding = {key:symbol; native?:string; data?:string}
type Scope = {parent?:Scope; variableScope?:Scope; names:Map<string,Binding>}
type Scopes = WeakMap<Node,Scope>

const contexts=new Set(['$','$$'])
const stores=new Set(['let','var','const'])
const contextReads=new Set(['get','param','init','initVar','precision','toTuple','entries','peekCtx',
  'stockCollectionReceiver','stockFinitePineNumber','stockPineMultiply','stockLoopDeadline','stockLoopStep','stockRequestEvaluation','stockRequestAccountCurrency','drawingOrNa'])
const pureBuiltIns=new Set(['na','nz','fixnan','int','float','bool','string','timestamp','dayofweek','dayofmonth',
  'year','month','weekofyear','hour','minute','second'])
const queries:Record<string,ReadonlySet<string>>={
  array:new Set(['get','size','first','last','includes','indexof','lastindexof','binary_search','binary_search_leftmost',
    'binary_search_rightmost','avg','min','max','sum','median','mode','range','join','stdev','variance','covariance',
    'percentrank','percentile_linear_interpolation','percentile_nearest_rank','sort_indices','copy','slice','from','__from_int']),
  matrix:new Set(['get','rows','columns','elements_count','row','col','submatrix','copy','det','trace','avg','max','min',
    'sum','diff','mult','transpose']),
  map:new Set(['get','size','contains','keys','values','copy']),
  footprint:new Set(['rows','poc','vah','val','buy_volume','sell_volume','total_volume','delta','row_at_price']),
  volume_row:new Set(['up_price','down_price','buy_volume','sell_volume','total_volume','delta',
    'has_buy_imbalance','has_sell_imbalance']),
  request:new Set(['security','security_lower_tf','financial','dividends','earnings','splits','currency_rate',
    'economic','seed','quandl','footprint']),
}
const pureExpressions=new Set(['BinaryExpression','LogicalExpression','ConditionalExpression','UnaryExpression',
  'MemberExpression','ChainExpression','ArrayExpression','ObjectExpression','Property','SequenceExpression','AwaitExpression'])

function children(node:Node,visit:(child:Node,key:string)=>void) {
  for(const [key,value] of Object.entries(node)){
    if(key==='parent'||key==='loc'||key==='leadingComments'||key==='trailingComments'||key.startsWith('_'))continue
    if(Array.isArray(value)){
      for(const child of value) if(typeof child?.type==='string')visit(child,key)
    }else if(typeof value?.type==='string')visit(value,key)
  }
}

function property(node:Node|undefined):string|undefined {
  if(node?.type!=='MemberExpression')return
  if(!node.computed && node.property?.type==='Identifier')return node.property.name
  if(node.property?.type==='Literal' && typeof node.property.value==='string')return node.property.value
}

function contextProperty(node:Node|undefined):string|undefined {
  if(node?.object?.type==='Identifier' && contexts.has(node.object.name))return property(node)
}

function slot(node:Node|undefined):string|undefined {
  const name=property(node),store=contextProperty(node?.object)
  if(name!==undefined && store && stores.has(store))return 'series:'+store+'.'+name
}

function names(pattern:Node|undefined,visit:(name:string)=>void) {
  switch(pattern?.type){
    case 'Identifier':visit(pattern.name);break
    case 'ObjectPattern':for(const prop of pattern.properties)names(prop.value??prop.argument,visit);break
    case 'ArrayPattern':for(const item of pattern.elements)names(item,visit);break
    case 'AssignmentPattern':names(pattern.left,visit);break
    case 'RestElement':names(pattern.argument,visit);break
  }
}

function lookup(scope:Scope,name:string):Binding|undefined {
  for(let frame:Scope|undefined=scope;frame;frame=frame.parent){
    const binding=frame.names.get(name)
    if(binding)return binding
  }
}

function indexScopes(root:Node) {
  const global:Scope={names:new Map()},scopes:Scopes=new WeakMap()
  const blocks=new Set(['BlockStatement','ForStatement','ForOfStatement','ForInStatement','SwitchStatement','CatchClause'])
  const functions=new Set(['FunctionDeclaration','FunctionExpression','ArrowFunctionExpression'])
  function declare(scope:Scope,pattern:Node|undefined){
    names(pattern,name=>{if(!scope.names.has(name))scope.names.set(name,{key:Symbol(name)})})
  }
  function visit(node:Node,scope:Scope){
    if(node.type==='FunctionDeclaration'||node.type==='ClassDeclaration')declare(scope,node.id)
    if(functions.has(node.type)||blocks.has(node.type)){
      const frame:Scope={parent:scope,variableScope:scope.variableScope,names:new Map()}
      if(functions.has(node.type)){
        frame.variableScope=frame
        if(node.type==='FunctionExpression')declare(frame,node.id)
        for(const param of node.params)declare(frame,param)
      }
      if(node.type==='CatchClause')declare(frame,node.param)
      scope=frame
      scopes.set(node,scope)
    }
    if(node.type==='VariableDeclaration'){
      const frame=node.kind==='var'?scope.variableScope??global:scope
      for(const declaration of node.declarations){
        declare(frame,declaration.id)
        const namespace=contextProperty(declaration.init)
        if((namespace!=='pine'&&namespace!=='data')||declaration.id.type!=='ObjectPattern')continue
        for(const prop of declaration.id.properties){
          if(!prop.computed&&prop.key?.type==='Identifier'&&prop.value?.type==='Identifier')
            frame.names.get(prop.value.name)![namespace==='pine'?'native':'data']=prop.key.name
        }
      }
    }
    children(node,child=>visit(child,scope))
  }
  visit(root,global)
  return {global,scopes}
}

function requestParameterSite(node:Node|undefined,scope:Scope):string|undefined {
  const parameter=pineRequestParameter(node)
  if(parameter&&lookup(scope,parameter.callee.object.name)?.native==='request')return pineRequestSite(parameter)
}

// A direct strategy.account_currency operand in currency_rate resolves using
// the declaration. A Pine variable assigned that same value uses the chart
// currency. Preserve the distinction before the generated temporaries run.
export function bindStrategyRateArguments(ast:Node):boolean {
  const {global,scopes}=indexScopes(ast), direct=new Set<symbol>()
  let changed=false
  function builtin(node:Node|undefined,scope:Scope,ns:string,method:string){
    const member=node?.callee
    return node?.type==='CallExpression' && property(member)===method && member.object?.type==='Identifier' &&
      lookup(scope,member.object.name)?.native===ns
  }
  function visit(node:Node,parent:Scope){
    const scope=scopes.get(node)??parent
    if(node.type==='VariableDeclarator' && node.id.type==='Identifier' && builtin(node.init,scope,'strategy','account_currency')){
      const binding=lookup(scope,node.id.name)
      if(binding)direct.add(binding.key)
    }
    if(builtin(node,scope,'request','currency_rate')){
      for(const i of [0,1]){
        const arg=node.arguments[i], binding=arg?.type==='Identifier'?lookup(scope,arg.name):undefined
        if(!(binding && direct.has(binding.key)) && !builtin(arg,scope,'strategy','account_currency'))continue
        node.arguments[i]={type:'CallExpression',callee:{type:'MemberExpression',computed:false,
          object:{type:'Identifier',name:'$'},property:{type:'Identifier',name:'stockRequestAccountCurrency'}},arguments:[arg]}
        changed=true
      }
    }
    children(node,child=>visit(child,scope))
  }
  visit(ast,global)
  return changed
}

export type PriceRequestExpression = {kind:'series'|'tuple'; builtinNames:string[]; offsets:number[]}
export type RequestExpressionPlan = {price?:PriceRequestExpression; security?:PriceRequestExpression; intColumns?:boolean[]; statelessOnChart:boolean; quotaKey?:string; imported?:boolean}
const prices=new Set(['open','close','high','low','volume','hl2','hlc3','ohlc4','hlcc4','time','openTime','closeTime'])
const integerPrices=new Set(['time','openTime','closeTime'])
const symbolFields=new Set(['tickerid','expiration_date','current_contract'])

// Recognize price and time references that can be evaluated using just the
// requested candles. In particular, close[1] and [open[1], close[1]] must not
// require replaying the request's enclosing function or chart-side guards.
export function requestExpressionPlans(ast:Node):Record<string,RequestExpressionPlan> {
  const {global,scopes}=indexScopes(ast)
  const plans:Record<string,RequestExpressionPlan>=Object.create(null)
  function field(value:Node|undefined,offset:Node|undefined,scope:Scope) {
    const clock=value?.type==='MemberExpression'&&property(value)==='__value'&&value.object?.type==='Identifier'
      ? lookup(scope,value.object.name)?.native : undefined
    const name=value?.type==='Identifier'?lookup(scope,value.name)?.data:
      clock==='time'?'openTime':clock==='time_close'?'closeTime':undefined
    const index=offset===undefined||offset.type==='Identifier'&&offset.name==='undefined'?0:
      offset.type==='Literal'?offset.value:undefined
    if(name&&prices.has(name)&&Number.isSafeInteger(index)&&index>=0)return {name,index}
  }
  function point(value:Node,scope:Scope) {
    if(value?.type==='CallExpression'&&contextProperty(value.callee)==='get')return field(value.arguments[0],value.arguments[1],scope)
    return field(value,undefined,scope)
  }
  function symbolField(value:Node,scope:Scope) {
    const name=property(value)
    if(name&&symbolFields.has(name)&&value.object?.type==='Identifier'&&lookup(scope,value.object.name)?.native==='syminfo')
      return {name:'syminfo.'+name,index:0}
  }
  function direct(tuple:boolean,fields:({name:string;index:number}|undefined)[]):PriceRequestExpression|undefined {
    if(fields.length&&fields.every(entry=>entry!==undefined))return {
      kind:tuple?'tuple':'series',builtinNames:fields.map(entry=>entry.name),offsets:fields.map(entry=>entry.index),
    }
  }
  // Only reuse chart values that depend on immutable candles and literals.
  // A TA call, user variable or collection can have a distinct history.
  function stableExpression(value:Node|undefined,scope:Scope):unknown[]|undefined {
    if(!value)return
    const combine=(operator:string,values:Node[])=>{
      const operands=values.map(operand=>stableExpression(operand,scope))
      if(operands.every(operand=>operand!==undefined))return [operator,...operands]
    }
    switch(value.type) {
      case 'Literal':return ['literal',value.value]
      case 'UnaryExpression':return combine('unary '+value.operator,[value.argument])
      case 'BinaryExpression':case 'LogicalExpression':
        return combine('operator '+value.operator,[value.left,value.right])
      case 'ConditionalExpression':
        return combine('conditional',[value.test,value.consequent,value.alternate])
      case 'ArrayExpression':return combine('tuple',value.elements)
      case 'CallExpression':
        if(['stockFinitePineNumber','stockPineMultiply'].includes(contextProperty(value.callee)??''))return combine('number',value.arguments)
    }
    const series=point(value,scope)
    if(series)return ['series',series.name,series.index]
  }
  function scan(node:Node,scope:Scope,library:boolean) {
    scope=scopes.get(node)??scope
    // The linker prefixes imported function names with author$name$version$.
    library ||= node.type==='FunctionDeclaration' && /\$\d+\$/.test(node.id.name)
    const id=node.type==='CallExpression'?requestParameterSite(node,scope):undefined
    if(id){
      const [value,offset]=node.arguments
      const unindexed=offset?.type==='Identifier'&&offset.name==='undefined'
      const tuple=value?.type==='ArrayExpression'&&unindexed
      const operands:Node[]=tuple?value.elements:[value]
      const fields=tuple?operands.map(entry=>point(entry,scope)):[field(value,offset,scope)]
      const price=direct(tuple,fields)
      // security() can read these operands directly from the secondary context.
      // The lower-timeframe candle-only evaluator cannot supply symbol metadata.
      const security=!price&&unindexed?direct(tuple,operands.map((item,i)=>fields[i]??symbolField(item,scope))):undefined
      const shape=price?['prices',price.kind,price.builtinNames,price.offsets]:unindexed?stableExpression(value,scope):undefined
      const intColumns:boolean[]|undefined=node._stockIntIntrabars??price?.builtinNames.map(name=>integerPrices.has(name))
      if(shape||intColumns||security||library)plans[id]={price,security,intColumns,statelessOnChart:!!shape,
        quotaKey:shape&&!library?JSON.stringify(shape):undefined,imported:library||undefined}
    }
    children(node,child=>scan(child,scope,library))
  }
  scan(ast,global,false)
  return plans
}

function referenceKeys(expression:Node|undefined,reads:Set<Key>,scope:Scope,scopes:Scopes) {
  const seen=new WeakSet<Node>()
  function visit(node:Node,scope:Scope){
    scope=scopes.get(node)??scope
    if(node.type==='Identifier'){
      const binding=lookup(scope,node.name)
      if(binding)reads.add(binding.key)
      return
    }
    if(seen.has(node))return
    seen.add(node)
    const series=slot(node)
    if(series)reads.add(series)
    children(node,(child,key)=>{
      if(node.type==='MemberExpression' && key==='property' && !node.computed)return
      if(node.type==='Property' && key==='key' && !node.computed)return
      visit(child,scope)
    })
  }
  if(expression)visit(expression,scope)
}

const chartOutputs=new Set(['plot','plotshape','plotchar','plotcandle','plotbar','plotarrow','fill','hline','bgcolor','barcolor'])

type Evaluation = 'chart'|'request'|'requestRoot'

function hasEffects(expression:Node|undefined,scope:Scope,evaluation:Evaluation):boolean {
  if(!expression)return false
  const {type}=expression
  if(type==='Identifier'||type==='Literal'||type==='ArrowFunctionExpression'||type==='FunctionExpression')return false
  if(type==='CallExpression'){
    if(expression._stockRangeBoundReader)return false
    const {callee}=expression
    const name=callee.type==='Identifier'?lookup(scope,callee.name)?.native:undefined
    const method=property(callee)
    const contextCall=contextProperty(callee)
    let namespace:string|undefined
    if(callee.object?.type==='Identifier')namespace=lookup(scope,callee.object.name)?.native
    else if(contextProperty(callee.object?.object)==='pine')namespace=property(callee.object)
    else if(callee.object?.type==='CallExpression'&&contextProperty(callee.object.callee)==='stockCollectionReceiver')
      namespace=callee.object.arguments[1]?.value
    const known=(name && pureBuiltIns.has(name))||(contextCall && contextReads.has(contextCall))||
      (evaluation!=='chart' && (name && chartOutputs.has(name) || namespace && chartOutputs.has(namespace) && method==='any'))||
      // A chart-level guard does not contribute to the requested value. In
      // contrast, errors in a function used by the expression are observable
      // in that requested calculation and stay with the function.
      (evaluation==='requestRoot'&&namespace==='runtime'&&method==='error')||
      (namespace && method && (method==='param'||method==='any'&&pureBuiltIns.has(namespace)||
        (Object.hasOwn(queries,namespace)&&queries[namespace].has(method))||
        ((namespace==='array'||namespace==='matrix'||namespace==='map')&&/^new(?:_\w+)?$/.test(method))||
        namespace==='ta'||namespace==='str'||namespace==='color'||(namespace==='math'&&method!=='random')))
    if(!known)return true
    return hasEffects(callee.object,scope,evaluation)||expression.arguments.some((arg:Node)=>hasEffects(arg,scope,evaluation))
  }
  if(!pureExpressions.has(type))return true
  let effect=false
  children(expression,child=>{effect ||= hasEffects(child,scope,evaluation)})
  return effect
}

const requestConstants=new Set(['syminfo','timeframe','barmerge','currency'])
const fixedQuotaParameters:Record<string,string[]>={
  security:['symbol','timeframe','expression','gaps','lookahead','ignore_invalid_symbol','currency','calc_bars_count'],
  security_lower_tf:['symbol','timeframe','expression','ignore_invalid_symbol','currency','ignore_invalid_timeframe','calc_bars_count'],
  currency_rate:['from','to','ignore_invalid_currency'],
  splits:['ticker','field','gaps','lookahead','ignore_invalid_symbol'],
  dividends:['ticker','field','gaps','lookahead','ignore_invalid_symbol','currency'],
  earnings:['ticker','field','gaps','lookahead','ignore_invalid_symbol','currency'],
  financial:['symbol','financial_id','period','gaps','ignore_invalid_symbol','currency'],
}
const fixedQuotaDefaults:Record<string,unknown>={
  gaps:'gaps_off',lookahead:'lookahead_off',ignore_invalid_symbol:false,
  ignore_invalid_timeframe:false,ignore_invalid_currency:false,currency:'NONE',
}
const defaultEventField:Record<string,string>={splits:'numerator',dividends:'gross',earnings:'actual'}
const scalarTA=new Set(['alma','atr','change','cmo','correlation','dev','ema','highest','highestbars','hma','linreg',
  'lowest','lowestbars','median','mom','rma','roc','rsi','sma','stdev','swma','tr','variance','vwma','wma'])
const blockTransfers=new Set(['IfStatement','WhileStatement','DoWhileStatement','ForStatement','ForOfStatement',
  'ForInStatement','SwitchStatement','BreakStatement','ContinueStatement','ReturnStatement','TryStatement'])

// A chart-side branch decides whether to issue a request, even when its
// expression uses only the requested series. Replaying that branch on the
// requested ticker can skip the calculation entirely. Lift expressions that
// are closed over their own functions and the source context's built-ins.
export function projectPineRequestCapture(ast:Node,site:string,explicitCapture=false):boolean {
  const root=ast.body?.[0]?.expression
  if(root?.type!=='ArrowFunctionExpression'||root.params[0]?.name!=='$'||root.body.type!=='BlockStatement')return false
  const {global,scopes}=indexScopes(ast)
  const sourceScope=scopes.get(root.body)??global
  let target:{parameter:Node; scope:Scope}|undefined
  let ambiguous=false
  // Next to the copy of a function that leads to the request, the function
  // itself still serves its other calls.
  let marked=false
  const look=(node:Node)=>{marked ||= !!node._stockRequestCapture;if(!marked)children(node,look)}
  look(root.body)
  function scan(node:Node,scope:Scope,guarded:boolean){
    scope=scopes.get(node)??scope
    if(guarded&&node.type==='CallExpression'&&(!marked||node._stockRequestCapture)&&requestParameterSite(node,scope)===site){
      if(target)ambiguous=true
      else target={parameter:node,scope}
    }
    const nested=guarded||blockTransfers.has(node.type)||node.type==='FunctionDeclaration'||node.type==='ConditionalExpression'&&!node._stockRequestGuard
    children(node,child=>scan(child,scope,nested))
  }
  scan(root.body,sourceScope,explicitCapture)
  if(!target||ambiguous)return false

  const declarations=new Map<Key,Node>()
  for(const statement of root.body.body){
    if(statement.type==='FunctionDeclaration'){
      const key=sourceScope.names.get(statement.id.name)?.key
      if(key)declarations.set(key,statement)
    }else if(statement.type==='VariableDeclaration'&&statement.declarations.length===1){
      const declaration=statement.declarations[0]
      const namespace=contextProperty(declaration.init)
      if(namespace!=='pine'&&namespace!=='data')continue
      names(declaration.id,name=>{
        const key=lookup(sourceScope,name)?.key
        if(key)declarations.set(key,statement)
      })
    }
  }

  const needed=new Set<Node>()
  function independent(node:Node,scope:Scope,functionScope?:Scope):boolean {
    scope=scopes.get(node)??scope
    if(node.type==='Identifier'){
      const binding=lookup(scope,node.name)
      if(!binding)return ['undefined','NaN','Infinity'].includes(node.name)||/^(['"])p\d+\1$/.test(node.name)
      for(let frame:Scope|undefined=scope;functionScope&&frame&&frame!==functionScope.parent;frame=frame.parent)
        if(frame.names.get(node.name)===binding)return true
      if(binding===lookup(scopes.get(root)??global,'$'))return true
      const declaration=declarations.get(binding.key)
      if(!declaration)return false
      if(needed.has(declaration))return true
      needed.add(declaration)
      if(declaration.type!=='FunctionDeclaration')return true
      const local=scopes.get(declaration)!
      return declaration.params.every((param:Node)=>independent(param,local,local))&&independent(declaration.body,local,local)
    }
    // A chart variable's initialization and nested dataset requests may
    // depend on the caller's execution path. Keep using the full slice then.
    if(node.type==='MemberExpression'&&node.object?.name==='$'&&stores.has(property(node)??''))return false
    if(node.type==='CallExpression'&&node.callee.type==='MemberExpression'){
      const receiver=node.callee.object
      if(receiver?.type==='Identifier'&&lookup(scope,receiver.name)?.native==='request')return false
      if(contextProperty(node.callee)==='callMethod')return false
    }
    let ok=true
    children(node,(child,key)=>{
      if(node.type==='MemberExpression'&&key==='property'&&!node.computed||node.type==='Property'&&key==='key'&&!node.computed)return
      if(node.type==='FunctionDeclaration'&&key==='id')return
      ok &&= independent(child,scope,functionScope)
    })
    return ok
  }

  const {parameter,scope}=target
  if(![parameter.callee.object,...parameter.arguments.slice(0,2)].every(node=>independent(node,scope)))return false
  const captureKey={type:'CallExpression',callee:{type:'MemberExpression',object:root.params[0],
    property:{type:'Identifier',name:'stockRequestCaptureKey'},computed:false},arguments:[]}
  root.body.body=root.body.body.filter((statement:Node)=>needed.has(statement)).concat({
    type:'ExpressionStatement',expression:{...parameter,arguments:[...parameter.arguments.slice(0,2),captureKey]},
  })
  return true
}

// A destructured, unmodified tuple from a closed function can be evaluated
// in the requested dataset without replaying its caller, siblings or plots.
// Keep the ordinary slice for tick charts and for any unrecognized operand.
export function projectTimeTupleRequest(ast:Node,site:string,owner:Node):Node|undefined {
  const root=ast.body?.[0]?.expression
  if(root?.type!=='ArrowFunctionExpression'||root.body.type!=='BlockStatement'||!owner)return
  const getSlot=(node:Node|undefined)=>node?.type==='CallExpression'&&contextProperty(node.callee)==='get'&&
    node.arguments[1]?.value===0&&node.arguments[0]?.object?.object?.name==='$$'?slot(node.arguments[0]):undefined
  function tupleSource(fn:Node):{call:Node; parameter:Node}|undefined {
    const writes=new Map<string,Node[]>(),unconditional=new Set<Node>()
    let soFar:Map<string,Node>|undefined,parameter:Node|undefined,ambiguous=false
    function scan(node:Node,straight:boolean) {
      const p=pineRequestParameter(node)
      if(p&&pineRequestSite(p)===site){
        if(parameter&&parameter!==p)ambiguous=true
        else if(!parameter){
          parameter=p
          soFar=new Map([...writes].filter(([,entries])=>entries.length===1&&unconditional.has(entries[0]))
            .map(([key,entries])=>[key,entries[0]]))
        }
      }
      if(node.type==='ExpressionStatement'){
        const expr=node.expression
        const target=expr.type==='AssignmentExpression'?expr.left:contextProperty(expr.callee)==='set'?expr.arguments[0]:undefined
        const key=slot(target)
        if(key){
          const prior=writes.get(key)??[]
          prior.push(expr);writes.set(key,prior)
          if(straight&&expr.operator==='='&&contextProperty(expr.right?.callee)==='init'&&slot(expr.right.arguments[0])===key)
            unconditional.add(expr)
        }
      }
      children(node,child=>scan(child,straight&&node.type==='BlockStatement'))
    }
    scan(fn.body,true)
    const operand=parameter?.arguments[0]
    if(!parameter||ambiguous||!soFar||operand?.type!=='ArrayExpression'||!operand.elements.length||
       parameter.arguments[1]?.name!=='undefined')return
    const init=(key:string|undefined)=>key&&writes.get(key)?.length===1?soFar!.get(key)?.right.arguments[1]:undefined
    const consumed=new Set<Node>()
    const watch=new Set<string>()
    let temp:string|undefined
    for(const [index,item] of operand.elements.entries()){
      const field=getSlot(item)
      if(!field)return
      const projection=init(field)
      if(projection?.type!=='MemberExpression'||!projection.computed||projection.property?.value!==index)return
      const source=getSlot(projection.object)
      if(!source||index>0&&source!==temp)return
      watch.add(field)
      consumed.add(item.arguments[0])
      consumed.add(projection.object.arguments[0])
      temp=source
    }
    if(!temp)return
    watch.add(temp)
    for(const key of watch){
      const definition=soFar.get(key)
      if(!definition||writes.get(key)?.length!==1)return
      consumed.add(definition.left)
      consumed.add(definition.right.arguments[0])
    }
    // An escaped reference may have been mutated before the request.
    function onlyTupleReads(node:Node):boolean {
      if(watch.has(slot(node)??'')&&!consumed.has(node))return false
      let safe=true
      children(node,child=>{if(safe)safe=onlyTupleReads(child)})
      return safe
    }
    if(!onlyTupleReads(fn.body))return
    const tuple=init(temp)
    if(contextProperty(tuple?.callee)!=='toTuple'||tuple.arguments[1]?.value!==operand.elements.length)return
    const call=tuple.arguments[0]?.type==='AwaitExpression'?tuple.arguments[0].argument:tuple.arguments[0]
    if(call?.type!=='CallExpression'||contextProperty(call.callee)!=='call'||call.arguments.length!==2||
       call.arguments[0]?.type!=='Identifier')return
    return {call:tuple,parameter}
  }
  const source=tupleSource(owner)
  if(!source)return
  const parameter={...source.parameter,arguments:[{type:'MemberExpression',computed:true,object:source.call,
    property:{type:'Literal',value:0}},source.parameter.arguments[1],{type:'Literal',value:site}]}
  const definitions=root.body.body.filter((statement:Node)=>statement.type==='FunctionDeclaration'&&statement.id.name!==owner.id.name||
    statement.type==='VariableDeclaration'&&statement.declarations.every((d:Node)=>['data','pine'].includes(contextProperty(d.init)??'')))
  const candidate=structuredClone({type:'Program',sourceType:'module',body:[{type:'ExpressionStatement',expression:{
    ...root,body:{type:'BlockStatement',body:[...definitions,{type:'ExpressionStatement',expression:parameter}]},
  }}]})
  // Remove tick-only branches before checking the function's dependencies.
  // For example a tick branch can request quotes unavailable on minute bars.
  const {global,scopes}=indexScopes(candidate)
  function timeBranches(node:Node,scope:Scope){
    scope=scopes.get(node)??scope
    if(node.type==='IfStatement'&&property(node.test)==='isticks'&&
       node.test.object?.type==='Identifier'&&lookup(scope,node.test.object.name)?.native==='timeframe'){
      node.body=node.alternate?[node.alternate]:[]
      node.type='BlockStatement'
      delete node.test
      delete node.consequent
      delete node.alternate
    }
    children(node,child=>timeBranches(child,scope))
  }
  timeBranches(candidate,global)
  if(!projectPineRequestCapture(candidate,site,true))return
  const result=candidate.body[0].expression.body.body as Node[]
  const functions=result.filter(n=>n.type==='FunctionDeclaration')
  // A numeric helper owns its series history in the requested context. Code
  // that touches collections, random state, orders, logs, or chart drawings
  // can observe other statements and must use the ordinary replay.
  const namespaces=new Set(['math','timeframe','ta','syminfo','na','nz'])
  const methods=new Set(['get','set','init','initVar','peekCtx','stockFunctionParameter','param','call','toTuple',
    'stockFinitePineNumber','stockPineMultiply'])
  function numeric(node:Node,scope:Scope):boolean {
    scope=scopes.get(node)??scope
    if(node.type==='CallExpression'){
      const {callee}=node
      const context=contextProperty(callee)
      const ns=callee.object?.type==='Identifier'?lookup(scope,callee.object.name)?.native:
        contextProperty(callee.object?.object)==='pine'?property(callee.object):undefined
      if(callee.type!=='ArrowFunctionExpression'&&!(context&&methods.has(context))&&
         !(ns&&namespaces.has(ns)&&property(callee)!=='random')&&
         !(callee.type==='Identifier'&&['na','nz'].includes(lookup(scope,callee.name)?.native??'')))return false
    }
    if(node.type==='MemberExpression'){
      const ns=node.object?.type==='Identifier'?lookup(scope,node.object.name)?.native:undefined
      if(ns&&!namespaces.has(ns))return false
      if(contextProperty(node.object)==='pine'&&!namespaces.has(property(node)??''))return false
    }
    let safe=true
    children(node,child=>{if(safe)safe=numeric(child,scope)})
    return safe
  }
  if(!functions.every(fn=>numeric(fn,global)))return
  const selected=new Set(functions.map(fn=>fn.id.name))
  const metadata=root.body.body.filter((stmt:Node)=>{
    const expr=stmt.expression
    return expr?.type==='AssignmentExpression'&&expr.operator==='='&&
      property(expr.left)==='__pineParamTypes__'&&selected.has(expr.left.object?.name)&&
      expr.right?.type==='ObjectExpression'&&expr.right.properties.every((p:Node)=>p.value?.type==='Literal')
  })
  result.splice(-1,0,...metadata)
  return candidate
}

// Each fingerprint describes a scalar in this block, independent of mutable
// user state. Treat an indexed source as distinct and keep data contexts and
// arguments intact. A repeated security call reads the same merged result even
// on a gaps_on bar. Lower-timeframe calls share the source and still each build
// their own arrays.
function inspectSecurityCalls(block:Node,root:Scope,scopes:Scopes,inventory?:Set<number>):boolean {
  const shapes=new Map<string,number>(),temps=new Map<Key,number>()
  const params=new Map<Key,Node>()
  const requests=new Map<number,{result:string;scope:Scope;site?:Node}>()
  const results=new WeakMap<Node,number>()
  let changed=false
  function intern(...parts:(string|number|boolean|null|undefined)[]) {
    const shape=JSON.stringify(parts)
    let id=shapes.get(shape)
    if(id===undefined){id=shapes.size;shapes.set(shape,id)}
    return id
  }
  function combine(label:string,operands:Node[],scope:Scope):number|undefined {
    const keys=operands.map(operand=>fingerprint(operand,scope))
    if(keys.every(key=>key!==undefined))return intern(label,...keys)
  }
  function namespace(node:Node,scope:Scope):string|undefined {
    if(node?.type==='Identifier')return lookup(scope,node.name)?.native
    if(contextProperty(node?.object)==='pine')return property(node)
  }
  function fingerprint(node:Node|undefined|null,scope:Scope):number|undefined {
    if(!node)return
    switch(node.type){
      case 'AwaitExpression':return inventory?fingerprint(node.argument,scope):undefined
      case 'Literal':return intern('literal',typeof node.value,String(node.value))
      case 'Identifier': {
        const binding=lookup(scope,node.name)
        if(binding?.data)return intern('data',binding.data)
        return binding?temps.get(binding.key):node.name==='undefined'?intern('undefined'):undefined
      }
      case 'MemberExpression': {
        const owner=namespace(node.object,scope),name=property(node)
        if(inventory&&owner&&name){
          if(owner==='currency'||owner==='barmerge')return intern('literal','string',name)
          if(defaultEventField[owner])return intern('event',owner,name)
        }
        if(owner && name && requestConstants.has(owner))return intern('constant',owner,name)
        return
      }
      case 'UnaryExpression':return combine('unary '+node.operator,[node.argument],scope)
      case 'BinaryExpression':case 'LogicalExpression':return combine('binary '+node.operator,[node.left,node.right],scope)
      case 'ConditionalExpression':return combine('conditional',[node.test,node.consequent,node.alternate],scope)
      case 'ArrayExpression':return combine('tuple',node.elements,scope)
      case 'CallExpression': {
        const owner=namespace(node.callee.object,scope),method=property(node.callee),args=node.arguments
        const contextMethod=contextProperty(node.callee)
        if(inventory&&contextMethod==='call')return results.get(node)
        if((owner==='request'||owner==='ta') && method==='param' && args.length===3){
          if(inventory&&owner==='request'&&args[1]?.type==='Identifier'&&args[1].name==='undefined')
            return fingerprint(args[0],scope)
          return combine(owner+'.param',args.slice(0,2),scope)
        }
        if(inventory&&contextMethod==='param'&&args[1]?.type==='Identifier'&&args[1].name==='undefined')
          return fingerprint(args[0],scope)
        if(contextMethod==='get'){
          const point=args[0]
          if(inventory&&point?.type==='Identifier'&&args[1]?.type==='Literal'&&args[1].value===0&&
              !lookup(scope,point.name)?.data)return fingerprint(point,scope)
          return combine('get',args,scope)
        }
        if(owner==='math'&&method?.startsWith('__'))return combine('math.'+method,args,scope)
        if(owner==='ta' && method && scalarTA.has(method)){
          const site=args.at(-1)
          if(site?.type==='Literal' && /^_ta\d+$/.test(site.value))return combine('ta.'+method,args.slice(0,-1),scope)
        }
      }
    }
  }
  function countFixedCall(method:string,args:Node[],scope:Scope){
    if(!Object.hasOwn(fixedQuotaParameters,method))return
    const parameters=fixedQuotaParameters[method]
    const bound=new Map<string,Node>()
    for(const [i,arg] of args.entries()){
      if(arg.type==='ObjectExpression'){
        for(const prop of arg.properties){
          const name=prop.key.name??prop.key.value
          if(!parameters.includes(name))return
          bound.set(name,prop.value)
        }
      }else if(parameters[i])bound.set(parameters[i],arg)
      else return
    }
    const values=parameters.map(name=>{
      if(bound.has(name))return fingerprint(bound.get(name),scope)
      if(name==='calc_bars_count')return intern('undefined')
      if(name==='field'&&defaultEventField[method])return intern('event',method,defaultEventField[method])
      if(Object.hasOwn(fixedQuotaDefaults,name)){
        const value=fixedQuotaDefaults[name]
        return intern('literal',typeof value,String(value))
      }
    })
    if(values.some(value=>value===undefined))return
    const key=intern('request.'+method,...values)
    inventory?.add(key)
    return key
  }
  function compileDeclaration(declaration:Node,scope:Scope,operand:boolean){
    const {id,init}=declaration
    if(id.type!=='Identifier'||!init)return
    const binding=scope.names.get(id.name)?.key
    const call=init.type==='AwaitExpression'?init.argument:inventory?init:undefined
    const method=call?.type==='CallExpression'&&namespace(call.callee.object,scope)==='request'?property(call.callee):undefined
    const shape=inventory&&method&&method!=='param'?countFixedCall(method,call.arguments,scope):fingerprint(init,scope)
    if(binding && shape!==undefined)temps.set(binding,shape)
    else if(binding && inventory)temps.delete(binding)
    if(binding && property(init.callee)==='param' && namespace(init.callee.object,scope)==='request')
      params.set(binding,init)
    if(method!=='security'&&method!=='security_lower_tf')return
    if(inventory)return
    const key=combine(method,call.arguments,scope)
    if(key===undefined)return
    const expr=call.arguments[2]
    const exprBinding=expr?.type==='Identifier'?lookup(scope,expr.name):undefined
    const param=exprBinding&&params.get(exprBinding.key)
    const previous=requests.get(key)
    if(!previous){
      // A request inside another one's expression has no value on the chart
      // that a later request like it could take.
      if(!operand)requests.set(key,{result:id.name,scope,site:param?.arguments[2]})
    }else if(method==='security'&&previous.scope===scope){
      declaration.init={type:'Identifier',name:previous.result}
      changed=true
    }else if(method==='security_lower_tf'&&param&&previous.site){
      param.arguments[2]={...previous.site}
      changed=true
    }
  }
  const functions=new Map<Key,Node>(),invocations=new Map<Node,Map<string,number|undefined>>(),activeFunctions=new Set<Node>()
  function visitCalls(node:Node|undefined,scope:Scope){
    if(!node||node.type==='ConditionalExpression'||node.type==='FunctionDeclaration'||node.type==='ArrowFunctionExpression')return
    children(node,child=>visitCalls(child,scope))
    if(node.type==='CallExpression'&&contextProperty(node.callee)==='call'){
      const [callee,,...args]=node.arguments
      const binding=callee?.type==='Identifier'?lookup(scope,callee.name):undefined
      const fn=binding&&functions.get(binding.key)
      if(fn&&!activeFunctions.has(fn)){
        const local=scopes.get(fn)!
        const values=fn.params.map((_:Node,i:number)=>fingerprint(args[i],scope))
        const key=JSON.stringify(values)
        const seen=invocations.get(fn)??new Map<string,number|undefined>()
        if(!seen.has(key)){
          invocations.set(fn,seen)
          activeFunctions.add(fn)
          for(const [i,param] of fn.params.entries()){
            const variable=local.names.get(param.name)?.key
            if(variable===undefined)continue
            const value=values[i]
            if(value===undefined)temps.delete(variable)
            else temps.set(variable,value)
          }
          seen.set(key,scan(fn.body,scopes.get(fn.body)??local))
          activeFunctions.delete(fn)
        }
        const result=seen.get(key)
        if(result===undefined)results.delete(node)
        else results.set(node,result)
      }
    }
  }
  function scan(current:Node,scope:Scope):number|undefined {
    if(inventory)for(const statement of current.body){
      if(statement.type!=='FunctionDeclaration'||/\$\d+\$/.test(statement.id.name)||
        statement.body.type!=='BlockStatement'||
        !statement.params.every((param:Node)=>param.type==='Identifier')||
        !statement.body.body.every((child:Node)=>['VariableDeclaration','ExpressionStatement','ReturnStatement','FunctionDeclaration'].includes(child.type)))continue
      const key=scope.names.get(statement.id.name)?.key
      if(key)functions.set(key,statement)
    }
    for(const statement of current.body){
      if(statement.type==='VariableDeclaration' && statement.kind==='const'){
        for(const declaration of statement.declarations){
          if(inventory)visitCalls(declaration.init,scope)
          compileDeclaration(declaration,scope,servesPineRequest(statement))
        }
      }else if(inventory){
        if(statement.type==='ExpressionStatement')visitCalls(statement.expression,scope)
        if(statement.type==='ReturnStatement'){
          visitCalls(statement.argument,scope)
          return fingerprint(statement.argument,scope)
        }
      }
      // The transpiler wraps tuple assignment in a JavaScript block that
      // always executes in its parent's Pine scope.
      if(statement.type==='BlockStatement' &&
        statement.body.every((child:Node)=>child.type==='VariableDeclaration'||child.type==='ExpressionStatement') &&
        statement.body.some((child:Node)=>contextProperty(child.expression?.right?.arguments?.[1]?.callee)==='toTuple'))
        scan(statement,scopes.get(statement)??scope)
      // A prior loop or branch can leave the rest of this block unexecuted.
      if(blockTransfers.has(statement.type))requests.clear()
    }
  }
  scan(block,root)
  return changed
}

// Count requests with known arguments after dead-code elimination. Inspect
// unconditional function calls with the arguments supplied at each call site.
export function countFixedPineRequests(ast:Node):number {
  const body=ast.body?.[0]?.expression?.body
  if(body?.type!=='BlockStatement')return 0
  const {global,scopes}=indexScopes(ast)
  const inventory=new Set<number>()
  inspectSecurityCalls(body,scopes.get(body)??global,scopes,inventory)
  return inventory.size
}

export function removeUnusedPineCode(ast:Node,capture?:string):boolean {
  const root=ast.body?.[0]?.expression
  if(root?.type!=='ArrowFunctionExpression'||root.params[0]?.name!=='$'||root.body.type!=='BlockStatement')return false

  const {global,scopes}=indexScopes(ast)
  const units=new WeakMap<Node,Unit>(),definitions=new Map<Key,Unit[]>()
  const roots:Unit[]=[],blocks:Node[][]=[],singleChildren:{owner:Node;key:string;node:Node}[]=[]
  const loopOwners=new Map<string,Unit>(),guards:{unit:Unit;owner:string;roots:Unit[]}[]=[]
  let changed=false,captured=false

  function define(key:Key|undefined,unit:Unit){
    if(key===undefined)return
    const entries=definitions.get(key)
    if(entries)entries.push(unit)
    else definitions.set(key,[unit])
  }
  function visitBlock(block:Node,parent:Unit|undefined,effects:Unit[],scope:Scope,loop?:Unit){
    blocks.push(block.body)
    const local=scopes.get(block)??scope
    if(!capture&&inspectSecurityCalls(block,local,scopes))changed=true
    for(const statement of block.body)visit(statement,parent,effects,local,loop)
  }
  function visitChild(owner:Node,key:string,parent:Unit,effects:Unit[],scope:Scope,loop?:Unit){
    const child=owner[key]
    if(!child)return
    if(child.type==='BlockStatement')visitBlock(child,parent,effects,scope,loop)
    else{
      singleChildren.push({owner,key,node:child})
      visit(child,parent,effects,scope,loop)
    }
  }
  function visit(node:Node,parent:Unit|undefined,effects:Unit[],enclosing:Scope,loop?:Unit){
    const scope=scopes.get(node)??enclosing
    const unit:Unit={parent,reads:new Set(),activates:[]}
    units.set(node,unit)
    const read=(expression:Node|undefined)=>referenceKeys(expression,unit.reads,scope,scopes)
    const observe=(expression:Node|undefined)=>{
      read(expression)
      if(capture&&requestParameterSite(expression,scope)===capture){
        captured=true
        effects.push(unit)
      }else if(hasEffects(expression,scope,capture?(effects===roots?'requestRoot':'request'):'chart'))effects.push(unit)
    }
    const local=(declaration:Node,kind:string)=>{
      const frame=kind==='var'?scope.variableScope??global:scope
      names(declaration.id,name=>define(frame.names.get(name)?.key,unit))
      // Range-loop readers are invoked during the header. Their generated
      // calls have no additional effects beyond the bound expression itself.
      observe(declaration.init?._stockRangeBound?declaration.init.body:declaration.init)
    }
    switch(node.type){
      case 'BlockStatement':visitBlock(node,unit,effects,scope,loop);return
      case 'VariableDeclaration':for(const declaration of node.declarations)local(declaration,node.kind);return
      case 'FunctionDeclaration':
        define(enclosing.names.get(node.id.name)?.key,unit)
        for(const parameter of node.params)read(parameter)
        visitBlock(node.body,unit,unit.activates,scope)
        return
      case 'IfStatement':
        observe(node.test)
        visitChild(node,'consequent',unit,effects,scope,loop)
        visitChild(node,'alternate',unit,effects,scope,loop)
        return
      case 'ForStatement':case 'ForOfStatement':case 'WhileStatement':case 'DoWhileStatement': {
        const guard=node.body?.body?.[0]?.stockLoopGuard
        if(guard)loopOwners.set(guard,unit)
        const setup=node.init??node.left
        const loopNames=new Set<string>()
        if(setup?.type==='VariableDeclaration'){
          for(const declaration of setup.declarations){
            local(declaration,setup.kind)
            names(declaration.id,name=>loopNames.add(name))
          }
        }else observe(setup)
        observe(node.test??node.right)
        // The transpiler emits increments of local loop indices. Keep any
        // other evaluation in the header if it might have a visible effect.
        function update(expr:Node|undefined){
          if(expr?.type==='UpdateExpression'&&loopNames.has(expr.argument?.name))read(expr)
          else if(expr?.type==='AssignmentExpression'&&loopNames.has(expr.left?.name))observe(expr.right)
          else if(expr?.type==='ConditionalExpression'){
            observe(expr.test)
            update(expr.consequent)
            update(expr.alternate)
          }else observe(expr)
        }
        update(node.update)
        visitChild(node,'body',unit,effects,scope,unit)
        return
      }
      case 'BreakStatement':case 'ContinueStatement':
        (loop?.activates??effects).push(unit)
        return
      case 'ExpressionStatement': {
        if(node.stockLoopGuard){
          read(node.expression)
          guards.push({unit,owner:node.stockLoopGuard,roots:effects})
          return
        }
        const expression=node.expression
        const destination=expression.type==='AssignmentExpression'
          ? slot(expression.left)??(expression.left?.type==='Identifier'?lookup(scope,expression.left.name)?.key:undefined)
          : expression.type==='CallExpression'&&contextProperty(expression.callee)==='set'?slot(expression.arguments[0]):undefined
        if(destination){
          define(destination,unit)
          // A write kept for what its value does still names the function's frame.
          read((expression.type==='AssignmentExpression'?expression.left:expression.arguments[0]).object?.object)
          if(expression.type==='AssignmentExpression')observe(expression.right)
          else for(const value of expression.arguments.slice(1))observe(value)
        }else observe(expression)
        return
      }
      default:
        // Returns, throws and unfamiliar statements retain their full subtree.
        read(node)
        effects.push(unit)
    }
  }

  visitBlock(root.body,undefined,roots,scopes.get(root)??global)
  if(capture&&!captured)return false
  for(const guard of guards)(loopOwners.get(guard.owner)?.activates??guard.roots).push(guard.unit)
  const live=new Set<Unit>(),work=[...roots]
  for(let unit=work.pop();unit;unit=work.pop()){
    if(live.has(unit))continue
    live.add(unit)
    if(unit.parent)work.push(unit.parent)
    for(const required of unit.activates)work.push(required)
    for(const read of unit.reads)for(const definition of definitions.get(read)??[])work.push(definition)
  }
  const retained=(node:Node)=>live.has(units.get(node)!)
  for(const list of blocks){
    const kept=list.filter(retained)
    if(kept.length===list.length)continue
    changed=true
    list.length=0
    for(const statement of kept)list.push(statement)
  }
  for(const child of singleChildren){
    if(retained(child.node))continue
    changed=true
    child.owner[child.key]=child.key==='alternate'?null:{type:'BlockStatement',body:[]}
  }
  return changed
}
