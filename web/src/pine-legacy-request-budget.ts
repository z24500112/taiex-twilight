// The legacy compiler applies the limit to the requests that survive compilation.
// Its parse tree already distinguishes bindings, call arguments and expressions.
export type Rule = {constructor:{name:string}; children?:Rule[]; parent?:Rule; start?:{line:number;column?:number;tokenIndex:number}; getText():string; symbol?:unknown}
type Compiler = {
  positionalArgs(node:Rule):Rule[]
  paramNames(node:Rule):string[]
  registry:Record<string,{args?:string[]} | undefined>
}
export type LexicalBinding = {declaration?:Rule; fn?:Rule; loop?:Rule; initial?:Rule; parameter?:number; counter?:boolean}
type Invocation = {call:Rule; args:(Rule|undefined)[]; caller?:Invocation; loop?:LoopFrame}
type Projection = {rule:Rule; substitutions:Map<Rule,Projection|null>}
type LoopRequest = {calls:Rule[]; expression:Projection}
type Value = {id:number; uses:Value[]; site?:Rule; constant?:boolean; mutable?:true; loopCall?:Rule;
  transfer?:LoopFrame; exit?:true; floatSeries?:boolean; diagnostic?:Diagnostic}
type Bindings<T> = {bindings:Map<string,T>; parent?:Bindings<T>}
type LoopFrame = {rule:Rule; owner:number; parent?:LoopFrame; writes:Set<Value>; jump?:Value}
type Scope = Bindings<Value> & {id:number; effects:Value[]; guards:Value[]; loop?:LoopFrame; loopCall?:Rule; invocation?:Invocation}
type Diagnostic = {line:number; message:string}
type RequestAnalysis = {count:number; unused:Set<Rule>; diagnostic?:Diagnostic; loopRequests?:Map<Rule,LoopRequest[]>; extracted?:Set<Rule>;
  references?:Map<Rule,LexicalBinding>; reassigned?:Set<Rule>; unavailableCurrency?:Map<string,number>; unavailableReads?:Set<Rule>; positionNameOffsets?:Set<Rule>; parameterHistory?:Map<Rule,Set<number>>; localHistory?:Set<Rule>; externalHistory?:Map<Rule,Set<Rule>>}

const requestNames=new Set(['security','financial','dividends','earnings','splits','quandl'])
const modernStrategyReturns=new Set([
  'strategy.avg_trade','strategy.avg_trade_percent','strategy.avg_winning_trade','strategy.avg_winning_trade_percent',
  'strategy.avg_losing_trade','strategy.avg_losing_trade_percent','strategy.netprofit_percent','strategy.openprofit_percent',
  'strategy.grossprofit_percent','strategy.grossloss_percent',
])
const priceSeries=new Set(['open','high','low','close','volume','hl2','hlc3','ohlc4'])
const functionRules=new Set(['Fun_def_singleline','Fun_def_multiline'])
const sequenceRules=new Set(['Pine_script','Stmt','Global_stmt','Global_stmt_content','Local_stmt_singleline',
  'Local_stmt_multiline','Local_stmt_content','Local_stmts_multiline','Local_stmts_list','Fun_body_singleline',
  'Fun_body_multiline','Stmts_block'])
const effects=/^(?:study|strategy|plot(?:bar|candle|shape|char|arrow)?|hline|fill|barcolor|bgcolor|alert(?:condition)?|strategy\.(?:order|entry|exit|close(?:_all)?|cancel(?:_all)?|risk\.[\w]+)|(?:array|label|line|box|table)\.[\w]+)$/
const kind=(rule:Rule)=>rule.constructor.name.replace(/Context$/,'')
const kids=(rule:Rule)=>rule.children??[]
const child=(rule:Rule, name:string)=>kids(rule).find(node=>kind(node)===name)
const nameOf=(rule:Rule)=>child(rule,'Id')?.getText()??''
const bodyOf=(rule:Rule)=>child(rule,'Fun_body_singleline')??child(rule,'Fun_body_multiline')
const identifiers=(rule:Rule)=>kids(rule).filter(node=>kind(node)==='Id')
const lineOf=(rule:Rule)=>rule.start?.line??1

export {child,functionRules,identifiers,kids,kind,nameOf,priceSeries,requestNames}

function historyIndexTemporaries(node:Rule):number {
  const index=kind(node)==='Sqbr_expr'?child(node,'Arith_expr'):undefined
  let temporaries=0
  if(index){
    let expr=index
    while(kids(expr).length===1&&!['Id','Literal'].includes(kind(expr)))expr=kids(expr)[0]!
    if(kind(expr)!=='Literal'&&kind(expr)!=='Id')temporaries++
  }
  return kids(node).reduce((total,part)=>total+historyIndexTemporaries(part),temporaries)
}

function tupleRequestDiagnostic(sites:Set<Rule>,unused:Set<Rule>):Diagnostic|undefined {
  let nextTemporary=0
  for(const site of sites){
    if(nameOf(site)!=='security'||unused.has(site))continue
    let expr=site
    while(expr.parent&&kids(expr.parent).length===1)expr=expr.parent
    const parent=expr.parent
    const directReturn=parent&&kind(parent)==='Arith_exprs'&&parent.parent&&kind(parent.parent)==='Local_stmt_content'
    // The v4 compiler allocates temporaries in source order for live written
    // requests, including the expression and each computed history index.
    nextTemporary+=1+historyIndexTemporaries(site)
    if(directReturn)return {line:lineOf(parent),message:`Undeclared identifier '#loc_${nextTemporary}';`}
    const assigned=parent&&['Var_def','Var_defs','Var_assign'].includes(kind(parent))&&child(parent,'Arith_expr')===expr
    if(!assigned)nextTemporary++
  }
}

function bindingFor<T>(scope:Bindings<T>,name:string):T|undefined {
  for(let frame:Bindings<T>|undefined=scope;frame;frame=frame.parent){
    const binding=frame.bindings.get(name)
    if(binding!==undefined)return binding
  }
}

export function analyzeLegacyRequests(tree:Rule,compiler:Compiler,version:number):RequestAnalysis | undefined {
  const sites=new Set<Rule>(), functions=new Map<string,Rule>(), declarations=new Set<string>()
  const localSites=new Set<Rule>(), reassigned=new Set<Rule>(), loopsWithJumps=new Set<Rule>()
  const references=new Map<Rule,LexicalBinding>(), loopParents=new Map<Rule,Rule>(), loopScopes=new Map<Rule,Bindings<LexicalBinding>>()
  const parameterHistory=new Map<Rule,Set<number>>(), localHistory=new Set<Rule>(), externalHistory=new Map<Rule,Set<Rule>>()
  const unavailableCurrency=new Map<string,number>()
  const unavailableReads=new Set<Rule>()
  const positionNameOffsets=new Set<Rule>()
  const historyAnalysis={references,reassigned,unavailableCurrency,unavailableReads,positionNameOffsets,parameterHistory,localHistory,externalHistory}
  const requestInvocations:{value:Value; site:Rule; invocation:Invocation}[]=[]
  const early=version===2||version===3
  let reliable=true
  function collect(rule:Rule,scope:Bindings<LexicalBinding>,local=false,loop?:Rule,owner?:Rule) {
    const type=kind(rule)
    if(version<=3&&type==='Sqbr_expr'&&child(rule,'Atom')?.getText()==='strategy.position_entry_name'&&child(rule,'Arith_expr'))
      positionNameOffsets.add(rule)
    const block=type==='For_expr'||type==='Stmts_block'
    const fn=functionRules.has(type)
    if(type==='For_expr'&&version===4){
      if(loop)loopParents.set(rule,loop)
      // The request is emitted before the loop counter or body locals exist.
      const visible=new Map<string,LexicalBinding>()
      for(let frame:Bindings<LexicalBinding>|undefined=scope;frame;frame=frame.parent)
        for(const [name,binding] of frame.bindings)if(!visible.has(name))visible.set(name,binding)
      loopScopes.set(rule,{bindings:visible})
    }
    if(block||fn)scope={parent:scope,bindings:new Map()}
    if(fn){
      functions.set(nameOf(rule),rule)
      owner=rule
      loop=undefined
      const head=child(rule,'Fun_head')
      if(head)for(const [index,parameter] of compiler.paramNames(head).entries())
        scope.bindings.set(parameter,{fn:rule,parameter:index})
    }
    if(type==='For_expr')loop=rule
    if(loop&&(type==='Loop_break'||type==='Loop_continue'))loopsWithJumps.add(loop)
    local=local||block
    if(type==='Fun_call'&&requestNames.has(nameOf(rule))&&compiler.registry[nameOf(rule)]){
      sites.add(rule)
      if(local)localSites.add(rule)
    }
    const variables=type==='Var_def'?identifiers(rule):type==='Var_defs'?identifiers(child(rule,'Ids_array')??rule):[]
    if(type==='Id'){
      const declaration=bindingFor(scope,rule.getText())
      const name=rule.getText()
      const chartFlag=/^chart\.is_(standard|heikinashi|kagi|linebreak|pnf|range|renko)$/.test(name)
      const mainContext=name==='timeframe.main_period'||name==='syminfo.main_tickerid'
      const unavailable=version<=4&&(modernStrategyReturns.has(name)||chartFlag||mainContext)||
        version<=3&&(name==='iii'||name==='wvad')
      if(unavailable&&!declaration&&rule.parent&&kind(rule.parent)==='Atom')
        unavailableReads.add(rule)
      if(!declaration&&rule.parent&&kind(rule.parent)==='Atom'&&
        (name==='currency.TWD'||version<=3&&name==='syminfo.currency')){
        unavailableCurrency.set(name,(unavailableCurrency.get(name)??0)+1)
      }
      if(declaration){
        references.set(rule,declaration)
        const atom=rule.parent, subscript=atom?.parent
        if(owner&&atom&&kind(atom)==='Atom'&&
          subscript&&kind(subscript)==='Sqbr_expr'&&child(subscript,'Arith_expr')){
          if(declaration.fn===owner&&declaration.parameter!==undefined){
            let parameters=parameterHistory.get(owner)
            if(!parameters)parameterHistory.set(owner,parameters=new Set())
            parameters.add(declaration.parameter)
          }else if(declaration.declaration){
            if(declaration.fn===owner)localHistory.add(declaration.declaration)
            else if(!declaration.fn){
              let captured=externalHistory.get(owner)
              if(!captured)externalHistory.set(owner,captured=new Set())
              captured.add(declaration.declaration)
            }
          }
        }
      }
    }
    if(type==='Var_assign'){
      const binding=bindingFor(scope,nameOf(rule))
      if(binding?.declaration)reassigned.add(binding.declaration)
    }
    for(const node of kids(rule))collect(node,scope,local,loop,owner)
    for(const id of variables){
      declarations.add(id.getText())
      scope.bindings.set(id.getText(),{declaration:id,fn:owner,loop,counter:!!loop&&child(loop,'Var_def')===rule,
        initial:type==='Var_def'&&!child(rule,'Decl_mod')?child(rule,'Arith_expr'):undefined})
    }
  }
  collect(tree,{bindings:new Map()})
  for(const rule of sites)if(nameOf(rule)!=='security'&&functions.has(nameOf(rule)))sites.delete(rule)
  if(!sites.size&&!(early&&loopsWithJumps.size>1)&&!(version===4&&loopsWithJumps.size))
    return version<=3||unavailableCurrency.size||unavailableReads.size||parameterHistory.size||localHistory.size||externalHistory.size?{count:0,unused:new Set(),...historyAnalysis}:undefined
  const prohibited=version>=2&&[...localSites].find(site=>sites.has(site))
  if(prohibited){
    const message=version===4 ? "Cannot call 'security' or 'financial' inside 'if' or 'for'" : "Can't call 'security' inside: 'if', 'for'"
    return {count:0,unused:new Set(),diagnostic:{line:lineOf(prohibited),message},...historyAnalysis}
  }

  const keys=new Map<string,number>(), activeFunctions=new Set<Rule>()
  function key(parts:unknown[]) {
    const text=JSON.stringify(parts)
    const existing=keys.get(text)
    if(existing!==undefined)return existing
    const id=keys.size+1
    keys.set(text,id)
    return id
  }
  function value(tag:string,uses:Value[]=[],extra:unknown[]=[]):Value {
    return {id:key([tag,...extra,uses.map(expr=>expr.id)]),uses}
  }
  const missing=value('absent')
  const global:Scope={id:0,bindings:new Map(),effects:[],guards:[]}
  const unused=new Set(sites)

  function lookup(name:string,scope:Scope):Value {
    const binding=bindingFor(scope,name)
    if(binding)return binding
    if(declarations.has(name)&&!compiler.registry[name])reliable=false
    return {...value('identifier',[],[name]),floatSeries:priceSeries.has(name)}
  }

  function bind(scope:Scope,id:Rule,initial:Value):Value {
    // Any use of a reassigned series keeps its initial value and all its
    // writes, including writes after the last use on the current bar.
    const stored=reassigned.has(id)?{
      ...value('binding',[],[scope.id,id.start?.tokenIndex]),uses:[initial],mutable:true as const,
    }:initial
    scope.bindings.set(id.getText(),stored)
    return stored
  }

  function block(parent:Scope,guards:Value[]):Scope {
    return {id:parent.id,parent,bindings:new Map(),effects:[],guards:[...parent.guards,...guards],
      loop:parent.loop,loopCall:parent.loopCall,invocation:parent.invocation}
  }

  function literal(text:string):Value {
    if(text==='true'||text==='false')return {...value('literal',[],[text]),constant:text==='true'}
    if(/^(['"])[^'"\\]*\1$/.test(text))return value('string',[],[text.slice(1,-1)])
    return value('literal',[],[text])
  }

  function argsOf(rule:Rule,scope:Scope,parameters:string[]) {
    const args=child(rule,'Fun_actual_args'), positional=args&&child(args,'Pos_args'), named=args&&child(args,'Kw_args')
    const nodes:(Rule|undefined)[]=positional?compiler.positionalArgs(positional):[]
    const actual=nodes.map(node=>read(node,scope))
    for(const node of named?kids(named):[]) {
      if(kind(node)!=='Kw_arg')continue
      const name=nameOf(node), index=parameters.indexOf(name)
      const argument=child(node,'Arith_expr')??child(node,'Arith_exprs')
      const expr=read(argument,scope)
      if(index===-1)actual.push(value('named',[expr],[name]))
      else {
        actual[index]=expr
        nodes[index]=argument
      }
    }
    return {nodes,values:Array.from({length:actual.length},(_,index)=>actual[index]??missing)}
  }

  function request(rule:Rule,name:string,args:Value[],scope:Scope):Value {
    if(name==='security'){
      const defaults=version<=2?[literal('false')]:[
        value('identifier',[],['barmerge.gaps_off']),value('identifier',[],['barmerge.lookahead_off']),literal('false'),
      ]
      for(const [index,fallback] of defaults.entries()){
        const position=index+3
        if(!args[position]||args[position]===missing)args[position]=fallback
      }
    }
    const result={...value('request',args,[scope.id,name]),site:rule,loopCall:scope.loopCall,
      floatSeries:name==='security'?args[2]?.floatSeries:true}
    if(scope.invocation)requestInvocations.push({value:result,site:rule,invocation:scope.invocation})
    return result
  }

  function planLoopRequest(site:Rule,invocation:Invocation) {
    // The request uses the starting indices of the enclosing loops. Ordinary
    // evaluation of the function still receives each iteration's arguments.
    const path:Rule[]=[]
    let owner:LoopFrame|undefined, calls:Rule[]|undefined, boundary:Invocation|undefined
    for(let frame:Invocation|undefined=invocation;frame;frame=frame.caller){
      path.unshift(frame.call)
      if(!frame.loop)continue
      owner=frame.loop
      while(owner.parent)owner=owner.parent
      calls=path.slice()
      boundary=frame.caller
    }
    if(!owner||!calls)return
    const loop=owner.rule, visible=loopScopes.get(loop)
    const isLocalToLoop=(source:Rule|undefined)=>{
      for(let node=source;node;node=loopParents.get(node))if(node===loop)return true
      return false
    }

    function project(rule:Rule,frame:Invocation|undefined,request=false):Projection|undefined {
      const substitutions:Projection['substitutions']=new Map()
      function include(node:Rule,historyBase=false):boolean {
        const type=kind(node)
        if(type==='If_expr'||type==='For_expr'||type==='Fun_call'&&(!request||sites.has(node)&&node!==site))return false
        if(type==='Id'){
          const binding=references.get(node), name=node.getText()
          if(!binding||!isLocalToLoop(binding.loop)&&!(binding.fn&&frame!==boundary)){
            // A reference to a different binding with the same spelling cannot
            // be emitted unchanged in the loop's lexical scope.
            return !visible||bindingFor(visible,name)===binding
          }
          if(historyBase||binding.declaration&&reassigned.has(binding.declaration))return false
          if(binding.counter&&binding.loop===loop){substitutions.set(node,null);return true}
          const argument=binding.parameter===undefined?binding.initial:frame?.args[binding.parameter]
          const originFrame=binding.parameter===undefined?frame:frame?.caller
          const projected=argument&&project(argument,originFrame)
          if(!projected)return false
          substitutions.set(node,projected)
          return true
        }
        const label=type==='Fun_call'||type==='Kw_arg'?child(node,'Id'):undefined
        const index=type==='Sqbr_expr'?child(node,'Arith_expr'):undefined
        return kids(node).every(part=>part===label||include(part,historyBase||!!index&&kind(part)==='Atom'))
      }
      if(include(rule))return {rule,substitutions}
    }
    const expression=project(site,invocation,true)
    if(expression)return {loop,entry:{calls,expression}}
  }

  function call(rule:Rule,scope:Scope):Value {
    const name=nameOf(rule), fn=functions.get(name), head=fn&&child(fn,'Fun_head')
    const parameters=head?compiler.paramNames(head):compiler.registry[name]?.args??[]
    const {nodes,values:args}=argsOf(rule,scope,parameters)
    if(sites.has(rule))return request(rule,name,args,scope)
    if(fn){
      if(activeFunctions.has(fn)){reliable=false;return missing}
      const inner:Scope={id:key(['call',scope.id,name,args.map(arg=>arg.id)]),parent:global,
        bindings:new Map(parameters.map((parameter,index)=>[parameter,args[index]??missing])),effects:[],guards:scope.guards,
        loopCall:scope.loopCall??(scope.loop?rule:undefined),
        invocation:version===4?{call:rule,args:nodes,caller:scope.invocation,loop:scope.loop}:undefined}
      activeFunctions.add(fn)
      const result=read(bodyOf(fn),inner)
      activeFunctions.delete(fn)
      scope.effects.push(...inner.effects)
      return value('function result',[result],[inner.id])
    }
    // Separate input controls may choose different contexts even with the same default.
    const result=value('builtin',args,name==='input'?[name,keys.size]:[name])
    if(effects.test(name))scope.effects.push(result)
    return result
  }

  function conditional(rule:Rule,scope:Scope,type:string):Value {
    const ternary=type==='Ternary_expr'
    const condition=read(child(rule,ternary?'Or_expr':'Ternary_expr'),scope)
    const branches=kids(rule).filter(node=>ternary?kind(node)==='Ternary_expr':kind(node)==='Stmts_block'||kind(node)==='If_expr')
    const selected=condition.constant===undefined?branches:[branches[condition.constant?0:1]]
    const results=selected.map(branch=>{
      const inner=block(scope,[condition])
      const result=read(branch,inner)
      for(const effect of inner.effects)scope.effects.push(value('conditional effect',[condition,effect]))
      return result
    })
    if(condition.constant!==undefined)return results[0]??missing
    const result=value(type,[condition,...results])
    if(version===4&&!ternary&&results.length===2&&results.some(branch=>branch.exit)&&results.some(branch=>branch.floatSeries)){
      const types=results.map(branch=>branch.exit?'void':'series[float]').join('; ')
      result.diagnostic={line:lineOf(rule),message:`Return type of one of the 'if' blocks is not compatible with return type of other block(s) (${types})`}
    }
    return result
  }

  function loop(rule:Rule,scope:Scope):Value {
    const header=child(rule,'Var_def'), id=header&&child(header,'Id')
    if(!header||!id){reliable=false;return missing}
    const bounds=[read(child(header,'Arith_expr'),scope),...kids(rule)
      .filter(node=>kind(node)==='Ternary_expr').map(node=>read(node,scope))]
    const inner=block(scope,bounds)
    const frame:LoopFrame={rule,owner:scope.id,parent:scope.loop,writes:new Set()}
    inner.loop=frame
    // The loop owns one written invocation. The index is a local series
    // input to that invocation, regardless of the number of iterations.
    bind(inner,id,value('loop index',bounds,[rule.start?.tokenIndex]))
    const result=read(child(rule,'Stmts_block'),inner)
    const controls=frame.jump?[...bounds,frame.jump]:bounds
    if(frame.jump)for(const binding of frame.writes)binding.uses.push(frame.jump)
    for(const effect of inner.effects)scope.effects.push(value('loop effect',[...controls,effect]))
    return {...value('loop result',[...controls,result],[rule.start?.tokenIndex]),transfer:frame.jump?frame:undefined}
  }

  function read(rule:Rule|undefined,scope:Scope):Value {
    if(!rule)return missing
    const type=kind(rule)
    if(type==='Fun_def_stmt'||functionRules.has(type))return missing
    if(type==='Id')return lookup(rule.getText(),scope)
    if(type==='Literal')return literal(rule.getText())
    if(type==='Fun_call')return call(rule,scope)
    if(type==='For_expr')return loop(rule,scope)
    if(type==='Loop_break'||type==='Loop_continue'){
      // The compiler still counts output dependencies after a jump. The
      // condition that causes the jump is also used by the enclosing loop.
      const frame=scope.loop
      if(frame){
        frame.jump??=value('loop transfer',[],[scope.id,frame.rule.start?.tokenIndex])
        frame.jump.uses.push(...scope.guards)
      }
      return {...missing,exit:true}
    }
    if(type==='Var_assign'){
      const result=read(child(rule,'Arith_expr'),scope), binding=bindingFor(scope,nameOf(rule))
      if(!binding?.mutable){reliable=false;return result}
      binding.uses.push(scope.guards.length?value('guarded write',[result,...scope.guards]):result)
      for(let frame=scope.loop;frame;frame=frame.parent)frame.writes.add(binding)
      return binding
    }
    if(type==='Var_def'||type==='Var_defs'){
      const result=read(child(rule,'Arith_expr'),scope)
      if(type==='Var_def'){
        const stored=child(rule,'Decl_mod')?value('persistent',[result],[scope.id,keys.size]):result
        const id=child(rule,'Id')
        return id?bind(scope,id,stored):stored
      }
      for(const [index,id] of identifiers(child(rule,'Ids_array')??rule).entries())bind(scope,id,value('tuple item',[result],[index]))
      return result
    }
    if(type==='If_expr'||type==='Ternary_expr'&&child(rule,'Ternary_expr'))return conditional(rule,scope,type)
    const children=kids(rule)
    if(!children.length)return literal(rule.getText())
    if(sequenceRules.has(type)){
      let result=missing
      for(const node of children)if(!node.symbol)result=read(node,scope)
      return result
    }
    if(children.length===1)return read(children[0],scope)
    if(type==='Atom'&&child(rule,'Arith_expr'))return read(child(rule,'Arith_expr'),scope)
    const operands=children.map(node=>read(node,scope)), result=value(type,operands)
    if(type==='Sqbr_expr')result.floatSeries=operands[0]?.floatSeries
    if(type==='Add_expr'||type==='Mult_expr')result.floatSeries=operands.some(operand=>operand.floatSeries)
    return result
  }

  read(tree,global)
  if(!reliable)return
  const reachable=new Set<Value>(), distinct=new Set<number>(), pending=[...global.effects]
  const transfers=new Set<LoopFrame>(), loopRequests=new Map<Rule,LoopRequest[]>(), extracted=new Set<Rule>()
  let loopDiagnostic:Diagnostic|undefined, typeDiagnostic:Diagnostic|undefined
  while(pending.length){
    const next=pending.pop()!
    if(reachable.has(next))continue
    reachable.add(next)
    if(next.diagnostic&&(!typeDiagnostic||next.diagnostic.line<typeDiagnostic.line))typeDiagnostic=next.diagnostic
    if(next.transfer)transfers.add(next.transfer)
    if(next.site){
      unused.delete(next.site)
      distinct.add(next.id)
      if(early&&next.loopCall){
        // These versions report an unresolved generated identifier for a
        // used request through a loop. v2 points at the caller, v3 at the request.
        const line=lineOf(version===2?next.loopCall:next.site)
        if(!loopDiagnostic||line<loopDiagnostic.line)loopDiagnostic={line,message:'Undeclared identifier `#a1`;'}
      }
    }
    for(const dependency of next.uses)pending.push(dependency)
  }
  if(early&&!loopDiagnostic){
    const nested=(frame:LoopFrame,ancestor:Rule)=>{
      for(let parent=frame.parent;parent;parent=parent.parent)if(parent.rule===ancestor)return true
      return false
    }
    const frames=[...transfers]
    const independent=frames.some((frame,index)=>frames.slice(index+1).some(other=>frame.owner===other.owner&&
      frame.rule!==other.rule&&!nested(frame,other.rule)&&!nested(other,frame.rule)))
    if(independent){
      const first=kids(tree).find(rule=>kind(rule)==='Stmt'&&!/^(study|strategy)\(/.test(rule.getText()))
      loopDiagnostic={line:first?lineOf(first):1,message:'Assertion failed: widest() is not applicable to not mutually nested scopes'}
    }
  }
  for(const candidate of requestInvocations){
    if(!reachable.has(candidate.value))continue
    const plan=planLoopRequest(candidate.site,candidate.invocation)
    if(!plan)continue
    const {loop,entry}=plan
    const requests=loopRequests.get(loop)??[]
    if(requests.some(request=>request.expression.rule===candidate.site&&request.calls.length===entry.calls.length&&
      request.calls.every((call,index)=>call===entry.calls[index])))continue
    requests.push(entry)
    loopRequests.set(loop,requests)
    extracted.add(candidate.site)
  }
  const diagnostic=typeDiagnostic??(version===4?tupleRequestDiagnostic(sites,unused):loopDiagnostic)
  return {count:distinct.size,unused,diagnostic,loopRequests,extracted,...historyAnalysis}
}

type Emitter = {visit(node:Rule):string; visitId(node:Rule):string; getLocId(node:Rule):string; callFunctionName(name:string,node:Rule):string}

export function emitLegacyLoopRequests(compiler:Emitter,requests:LoopRequest[],start:string) {
  const original=compiler.visitId
  function emit(projection:Projection):string {
    const previous=compiler.visitId
    try {
      compiler.visitId=node=>{
        const substitute=projection.substitutions.get(node)
        if(substitute===undefined)return original.call(compiler,node)
        return substitute===null?start:`(${emit(substitute)})`
      }
      return compiler.visit(projection.rule)
    } finally {compiler.visitId=previous}
  }
  return requests.map(({expression,calls})=>{
    const site=expression.rule
    const id=JSON.stringify(nameOf(site)+compiler.getLocId(site))
    const read=`ctx.stockSetLoopRequest(${id}, () => (${emit(expression)}))`
    // Recreate the written call path for the provider state and cache key.
    // These callbacks run only the request expression, outside the UDF body.
    return calls.reduceRight((body,call)=>{
      const callee=compiler.callFunctionName(nameOf(call),call)
      const frame=JSON.stringify(callee+compiler.getLocId(call))
      return `ctx.call(${frame}, () => ${body})`
    },read)+';'
  }).join('\n')
}

export function assertLegacyRequestAnalysis(analysis:RequestAnalysis|undefined,version:number) {
  if(analysis?.diagnostic){
    const {line,message}=analysis.diagnostic
    throw Object.assign(new Error(message),{pine:{line,col:0}})
  }
  const limit=40
  if(!analysis||analysis.count<=limit)return
  const message=`Script requests too many securities: ${analysis.count}. The limit is ${limit}${version===4?'.':''}`
  throw Object.assign(new Error(message),{pine:{line:1,col:0}})
}
