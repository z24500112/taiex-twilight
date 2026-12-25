// Resolve Boolean and conditional return types while Pine still exposes
// declared types, history references, and original argument positions.
import {annotation,inputTypes,type Infer,type Qualified} from './pine-overloads'
import {pinePlotCount} from './pine-plot-budget'
import type {PineColorCallPlan} from './pine-colors'
import {pineFormatDiagnostics} from './pine-format-diagnostics'
import {parsePineTimestampString} from './pine-timestamp'
import {declarationParameters} from './pine-declaration'
import {internalPineNames,unresolvedPineName} from './pine-name-resolution'

type Node = {type:string; [key:string]:any}
type Scope = Map<string,Qualified|null>
type Locate = (node:Node)=>string|undefined
type Describe = (node:Node,type:Qualified)=>string

const logical:Record<string,string>={'&&':'and','||':'or'}
const order:Qualified['qual'][]=['const','input','simple','series']
const comparison=new Set(['<','<=','>','>=','==','!=','===','!=='])
const emptyBranch=(node:Node|undefined)=>!node||node.type==='Literal'&&node.value===null
/** An if with a value that has an else at its end. */
function completeIf(node:Node):boolean {
  if(node.type!=='ConditionalExpression'||!node._stockIfBlock)return !emptyBranch(node)
  return node.alternateExpr?completeIf(node.alternateExpr):node.needsIIFE?Boolean(node.alternateStmts?.length):completeIf(node.alternate??{type:'Literal',value:null})
}
export const missingOverloads:Record<string,{argument:string;expected:string}>={
  na:{argument:'x',expected:'simple float'},
  nz:{argument:'source',expected:'simple int'},
  fixnan:{argument:'source',expected:'series float'},
}
const plotOffsetSlots:Record<string,number>={plot:7,plotchar:5,plotshape:5,plotarrow:4,bgcolor:1,barcolor:1}
const chartPointFields=new Set(['time','index','price'])
const almaInputs=new Set(['series','length','offset','sigma','floor'])
const momentumNames=new Set(['mom','roc','change'])
const momentumPrices=new Set(['open','high','low','close','volume'])
const tickerOptionTypes={backadjustment:'backadjustment',settlement_as_close:'settlement'} as const
const tickerOptionValues=['inherit','on','off']
const isTickerOption=(type:string|undefined)=>type==='backadjustment'||type==='settlement'
const displayMembers=['pane','data_window','status_line','price_scale','pine_screener','none','all']
const isDisplay=(type:string|undefined)=>type==='plot_display'||type==='plot_simple_display'

export function resolvePineBooleans(ast:Node,version:number,infer:Infer,locate:Locate,describe:Describe,sourceId='') {
  let plotCount=0
  const formatting=pineFormatDiagnostics(version,locate,describe,arg)
  const fields=new Map<string,Map<string,string>>()
  const enumFields=new Map<string,Set<string>>()
  const enumNamespaces=new WeakSet<Qualified>()
  const historyBranches=new WeakMap<Qualified,Node>()
  const branchResults=new WeakMap<Node,Qualified>()
  const written=new WeakSet<Qualified>()
  const constantTints=new Map<Node,Node>(), plannedTints=new Map<Node,Node>()
  const colorComparisons=new Map<Node,true|string>()
  const colorSites=new WeakMap<Node,string>()
  const colorResults=new WeakMap<Node,Qualified>()
  const tracedValues=new WeakMap<Scope,WeakMap<Node,Qualified>>()
  let nextColorSite=0, functionDepth=0
  const functions=new Map<string,Node|null>(), functionScopes=new WeakMap<Node,Scope>(), activeFunctions=new Set<Node>()
  const stringReturns=new WeakMap<Node,Qualified>()
  const libraryAliases=new Set<string>()
  const nameErrors=new Set<string>()
  let sawTickerOption=false
  for(const node of ast.body){
    if(node.type==='TypeDefinition')fields.set(node.name,new Map(node.fields.map((field:Node)=>[field.name,annotation(field.type).type??field.type])))
    if(node.type==='FunctionDeclaration'&&!node.id.isMethod)functions.set(node.id.name,functions.has(node.id.name)?null:node)
    if(node.type==='ImportDeclaration')libraryAliases.add(node.alias)
  }

  function arg(call:Node,index:number|undefined,name:string):Node|undefined {
    const positional=index===undefined?undefined:call.arguments[index]
    if(positional&&positional.type!=='ObjectExpression')return positional
    const named=call.arguments.at(-1)
    if(named?.type==='ObjectExpression')return named.properties.find((property:Node)=>(property.key.name??property.key.value)===name)?.value
  }

  function momentumCall(node:Node|undefined,scope:Scope) {
    if(version===6&&node?.type==='CallExpression'&&!node.callee.computed&&node.callee.object?.name==='ta'&&
      !scope.has('ta')&&!libraryAliases.has('ta')&&momentumNames.has(node.callee.property?.name))
      return node.callee.property.name as string
  }

  function securityValue(node:Node|undefined) {
    const callee=node?.type==='CallExpression'&&node.callee
    return callee?.object?.name==='request'&&callee.property?.name==='security'?arg(node!,2,'expression'):undefined
  }

  function binding(name:string,scope:Scope) {
    const value=scope.get(name)
    return value&&written.has(value)?{...value,qual:'series' as const}:value
  }

  function bindCall(fn:Node,call:Node,caller:Scope,declaredScope:Scope) {
    const local=new Map(declaredScope)
    for(const [index,param] of fn.params.entries()){
      const id=param.left??param, declared=annotation(id.varType)
      const supplied=arg(call,index,id.name)
      const value=supplied?typeOf(supplied,caller):typeOf(param.right,local)
      local.set(id.name,declared.type?{type:declared.type,qual:declared.qual??'series'}:value??null)
    }
    return local
  }

  function returnedType(call:Node,scope:Scope) {
    const fn=functions.get(call.callee.name), declaredScope=fn&&functionScopes.get(fn)
    if(!fn||!declaredScope||activeFunctions.has(fn))return
    const statements:Node[]=fn.body.body
    const tail=statements.at(-1)
    if(statements.length!==1||tail?.type!=='ReturnStatement')return stringReturns.get(fn)
    activeFunctions.add(fn)
    try {
      const local=bindCall(fn,call,scope,declaredScope)
      const type=typeOf(tail.argument,local)
      if(type?.type==='color'||isDisplay(type?.type)||version===6&&type?.type==='string')return type
    } finally {activeFunctions.delete(fn)}
  }

  function requestField(value:Node,scope:Scope):Qualified|undefined {
    if(version===6&&!value.computed&&value.object?.name==='syminfo'&&!scope.has('syminfo')&&!libraryAliases.has('syminfo')&&
      ['tickerid','current_contract'].includes(value.property?.name))return {type:'string',qual:'series'}
    return typeOf(value,scope)
  }

  // A security expression may obtain its tuple from a user function. Resolve
  // the elements in that function's lexical scope, including untyped call arguments.
  function tupleFields(node:Node|undefined,scope:Scope):(Qualified|undefined)[]|undefined {
    if(node?.type==='ArrayExpression')return node.elements.map((item:Node)=>requestField(item,scope))
    if(version!==6||node?.type!=='CallExpression'||node.callee.type!=='Identifier')return
    const fn=functions.get(node.callee.name), declared=fn&&functionScopes.get(fn)
    const body:Node[]|undefined=fn?.body.body, tail=body?.at(-1)
    if(!fn||!body||!declared||activeFunctions.has(fn)||tail?.type!=='ReturnStatement'||
      !['ArrayExpression','CallExpression'].includes(tail.argument?.type))return
    activeFunctions.add(fn)
    try {
      const local=bindCall(fn,node,scope,declared)
      for(const stmt of body){
        if(stmt.type!=='VariableDeclaration')continue
        for(const entry of stmt.declarations){
          if(entry.id.type==='ArrayPattern'){
            const slots=tupleFields(securityValue(entry.init)??entry.init,local)
            entry.id.elements.forEach((id:Node|undefined,i:number)=>{if(id)local.set(id.name,slots?.[i]??null)})
          }else{
            const {type,qual}=annotation(entry.varType??entry.id.varType)
            local.set(entry.id.name,type?{type,qual:qual??'series'}:entry.init?requestField(entry.init,local)??null:null)
          }
        }
      }
      return tupleFields(securityValue(tail.argument)??tail.argument,local)
    } finally {activeFunctions.delete(fn)}
  }

  function typeOf(node:Node|undefined,scope:Scope):Qualified|undefined {
    if(!node)return
    const traced=tracedValues.get(scope)?.get(node)??colorResults.get(node)
    if(traced)return traced
    if(node.type==='Literal'&&typeof node.value==='string')return {type:node._stockColorLiteral?'color':'string',qual:'const'}
    const branch=branchResults.get(node)
    if(branch)return branch
    if(node.type==='Identifier'&&node.name==='na')return {type:'na',qual:'simple'}
    if(node.type==='MemberExpression'){
      const namespace=node.object?.name
      const ownerBinding=scope.get(namespace)
      if(!node.computed&&ownerBinding&&enumNamespaces.has(ownerBinding)&&enumFields.get(namespace)?.has(node.property.name))
        return {type:namespace,qual:'const'}
      if(version===6&&namespace==='display'&&!node.computed&&!scope.has(namespace)&&!libraryAliases.has(namespace)&&
        !fields.has(namespace)&&displayMembers.includes(node.property.name))
        return {type:['all','none'].includes(node.property.name)?'plot_simple_display':'plot_display',qual:'const'}
      if(version===6&&!node.computed&&Object.hasOwn(tickerOptionTypes,namespace)&&
        !scope.has(namespace)&&!libraryAliases.has(namespace)&&!fields.has(namespace)&&tickerOptionValues.includes(node.property.name)){
        sawTickerOption=true
        return {type:tickerOptionTypes[namespace as keyof typeof tickerOptionTypes],qual:'const'}
      }
      const owner=typeOf(node.object,scope)
      if(node.computed&&owner)return {...owner,qual:'series'}
      const field=owner&&fields.get(owner.type)?.get(node.property.name)
      if(field)return {type:field,qual:'series'}
    }
    if(version===6&&node.type==='BinaryExpression'&&(node.operator==='+'||node.operator==='-')){
      const a=typeOf(node.left,scope),b=typeOf(node.right,scope)
      if(node.operator==='+' && a?.type==='string' && b?.type==='string')
        return {type:'string',qual:order[Math.max(order.indexOf(a.qual),order.indexOf(b.qual))]}
      if(a&&b&&isDisplay(a.type)&&isDisplay(b.type))
        return {type:'plot_display',qual:order[Math.max(order.indexOf(a.qual),order.indexOf(b.qual))]}
    }
    if(node.type==='ConditionalExpression'){
      const a=typeOf(node.consequent,scope),b=typeOf(node.alternate,scope)
      if(a&&b&&isDisplay(a.type)&&isDisplay(b.type)){
        const testQual=typeOf(node.test,scope)?.qual??'series'
        return {type:a.type===b.type?a.type:'plot_display',qual:order[Math.max(order.indexOf(a.qual),order.indexOf(b.qual),order.indexOf(testQual))]}
      }
      if(a&&b&&(a.type==='color'&&b.type==='na'||a.type==='na'&&b.type==='color')){
        if(node.test.type==='Literal'&&typeof node.test.value==='boolean'){
          const selected=node.test.value?a:b
          return {type:'color',qual:selected.type==='na'?'const':selected.qual}
        }
        const color=a.type==='color'?a:b
        return {type:'color',qual:order[Math.max(order.indexOf(color.qual),order.indexOf(typeOf(node.test,scope)?.qual??'series'))]}
      }
      if(a&&(emptyBranch(node.alternate)||b?.type==='na'))return {...a,qual:'series'}
      if(b&&a?.type==='na')return {...b,qual:'series'}
      if(a&&b&&a.type===b.type)return {type:a.type,qual:order[Math.max(order.indexOf(a.qual),order.indexOf(b.qual),order.indexOf(typeOf(node.test,scope)?.qual??'series'))]}
    }
    if(node.type==='SwitchExpression'){
      const types=node.cases.map((branch:Node)=>typeOf(branch.consequent,scope))
      const first=types[0]
      if(first&&types.every((value:Qualified|undefined)=>value?.type===first.type))return {...first,qual:'series'}
    }
    if(node.type==='CallExpression'){
      const {callee}=node,owner=callee.object?.name,member=callee.property?.name
      const momentum=momentumCall(node,scope)
      if(momentum){
        const type=momentum==='change'?typeOf(arg(node,0,'source'),scope)?.type:'float'
        if(type)return {type,qual:'series'}
      }
      if(owner==='input'&&member==='enum'&&enumFields.size&&!scope.has(owner)){
        const value=typeOf(arg(node,0,'defval'),scope)
        if(value&&enumFields.has(value.type))return {type:value.type,qual:'input'}
      }
      if(owner==='log'&&!scope.has(owner)&&['info','warning','error'].includes(member))return {type:'void',qual:'series'}
      if(owner==='str'&&!scope.has(owner)&&member==='tostring')return {type:'string',qual:typeOf(arg(node,0,'value'),scope)?.qual??'series'}
      if(callee.type==='Identifier'){
        if(callee.name==='na'||callee.name==='bool')return {type:'bool',qual:typeOf(arg(node,0,'x'),scope)?.qual??'series'}
        if(callee.name==='nz'||callee.name==='fixnan')return typeOf(arg(node,0,'source'),scope)
        if(callee.name==='color'&&!scope.has('color')){
          const value=typeOf(arg(node,0,'x'),scope)
          if(value)return {type:'color',qual:value.type==='na'?'const':value.qual}
        }
        if(callee.name==='input'&&!scope.has('input')){
          const value=typeOf(arg(node,0,'defval'),scope)
          if(value?.type==='color')return {type:'color',qual:'input'}
        }
        const result=returnedType(node,scope)
        if(result)return result
      }
      if(owner==='color'&&!scope.has(owner)&&['new','rgb','from_gradient'].includes(member)){
        const values:Node[]=node.arguments.flatMap((node:Node)=>node.type==='ObjectExpression'?
          node.properties.map((property:Node)=>property.value):[node])
        const types=values.map(value=>typeOf(value,scope))
        if(types.length&&types.every(value=>value!==undefined))
          return {type:'color',qual:member==='from_gradient'?'series':order[Math.max(...types.map(value=>order.indexOf(value!.qual)))]}
      }
      if(owner==='color'&&!scope.has(owner)&&['r','g','b','t'].includes(member))
        return {type:'float',qual:typeOf(arg(node,0,'color'),scope)?.qual??'series'}
      if(owner==='input'&&Object.hasOwn(inputTypes,member))return {type:inputTypes[member],qual:member==='source'?'series':'input'}
      if(owner==='timeframe'&&member==='change')return {type:'bool',qual:'series'}
      const value=typeOf(securityValue(node),scope)
      if(value)return {...value,qual:'series'}
      if(member==='new'&&fields.has(owner))return {type:owner,qual:'series'}
      if(member==='valuewhen'&&owner==='ta')return typeOf(arg(node,1,'source'),scope)
    }
    const known=infer(node,{lookup:name=>binding(name,scope)})
    if(known)return known
    if(node.type==='UnaryExpression'&&node.operator==='!')
      return {type:'bool',qual:typeOf(node.argument,scope)?.qual??'series'}
    if((node.type==='BinaryExpression'||node.type==='LogicalExpression')&&(Object.hasOwn(logical,node.operator)||comparison.has(node.operator))){
      const a=typeOf(node.left,scope),b=typeOf(node.right,scope)
      return {type:'bool',qual:a&&b?order[Math.max(order.indexOf(a.qual),order.indexOf(b.qual))]:'series'}
    }
  }

  function colorSite(node:Node) {
    let site=colorSites.get(node)
    if(!site)colorSites.set(node,site=sourceId+':'+String(++nextColorSite))
    return site
  }

  function constantTintAlpha(node:Node,scope:Scope) {
    if(node.type!=='CallExpression'||node.callee.type!=='MemberExpression'||node.callee.computed||
      node.callee.object?.name!=='color'||node.callee.property?.name!=='new'||scope.has('color'))return
    const shade=typeOf(arg(node,0,'color'),scope), alpha=arg(node,1,'transp'), opacity=typeOf(alpha,scope)
    if(shade?.qual==='const'&&shade.type==='color'&&opacity?.qual==='const'&&['int','float'].includes(opacity.type))return alpha
  }

  function compareColorBytes(node:Node,scope:Scope,inFunction=false) {
    if(version!==5||node.type!=='BinaryExpression'||!['==','!=','===','!=='].includes(node.operator))return false
    const a=typeOf(node.left,scope),b=typeOf(node.right,scope)
    if(a?.type!=='color'||b?.type!=='color')return false
    if(order.indexOf(a.qual)>=2||order.indexOf(b.qual)>=2)return true
    return inFunction&&a.qual==='const'&&b.qual==='const'
  }

  function traceColorCall(call:Node,caller:Scope,parent?:PineColorCallPlan,allowFold=true) {
    if(call.callee.type!=='Identifier')return
    const fn=functions.get(call.callee.name), declaredScope=fn&&functionScopes.get(fn)
    if(!fn||!declaredScope||activeFunctions.has(fn))return
    const statements:Node[]=fn.body.body, result=statements.at(-1)
    // A function with per-bar statements retains its own execution qualifiers.
    const straight=result?.type==='ReturnStatement'&&statements.slice(0,-1).every(node=>node.type==='VariableDeclaration'&&
      ['let','const'].includes(node.kind)&&node.declarations.every((decl:Node)=>decl.id.type==='Identifier'))
    const fold=allowFold&&straight
    const local=new Map(declaredScope), plan:PineColorCallPlan={}
    const traced=new WeakMap<Node,Qualified>()
    tracedValues.set(local,traced)
    activeFunctions.add(fn)
    try {
      for(const [index,param] of fn.params.entries()){
        const id=param.left??param,declared=annotation(id.varType),supplied=arg(call,index,id.name)
        const value=supplied?typeOf(supplied,caller):typeOf(param.right,local)
        const qual=version>=6&&value?.qual==='const'?'const':declared.qual??(declared.type?'series':value?.qual)
        local.set(id.name,qual&&(declared.type||value)?{type:declared.type??value!.type,qual}:null)
      }
      if(!straight&&(version!==5||!fn.params.some((param:Node)=>local.get((param.left??param).name)?.type==='color')))return
      const value=traceColorExpression(fn.body,local,plan,fold)
      if(Object.keys(plan).length){
        const site=colorSite(call)
        if(parent)parent[site]=plan
        call._stockColorInvocation={site,entry:parent?'':JSON.stringify(plan)}
      }
      if(straight)return value
    } finally {activeFunctions.delete(fn)}
  }

  function traceColorExpression(node:Node|undefined,scope:Scope,plan:PineColorCallPlan,fold:boolean):Qualified|undefined {
    if(!node||typeof node.type!=='string')return
    if(node.type==='BlockStatement'||node.type==='ForStatement'){
      scope=new Map(scope)
      tracedValues.set(scope,new WeakMap())
    }
    if(node.type==='BlockStatement'){
      let value:Qualified|undefined
      for(const statement of node.body)value=traceColorExpression(statement,scope,plan,fold)
      return value
    }
    if(node.type==='ForStatement'){
      traceColorExpression(node.init,scope,plan,false)
      for(const declaration of node.init?.declarations??[]){
        const index=scope.get(declaration.id.name)
        if(index)scope.set(declaration.id.name,{...index,qual:'series'})
      }
      for(const expression of [node.test,node.update,node.body])traceColorExpression(expression,scope,plan,false)
      return
    }
    for(const [key,child] of Object.entries(node)){
      if(key.startsWith('_')||['type','parent','args','consequentStmts','alternateStmts','alternateExpr'].includes(key))continue
      for(const item of Array.isArray(child)?child:[child])traceColorExpression(item,scope,plan,fold)
    }
    if(node.type==='VariableDeclarator'&&node.id.type==='Identifier'){
      const value=typeOf(node.init,scope),{type,qual}=annotation(node.varType??node.id.varType)
      scope.set(node.id.name,type?{type,qual:qual??value?.qual??'series'}:value??null)
      return
    }
    if(node.type==='AssignmentExpression'&&node.left.type==='Identifier'){
      const value=scope.get(node.left.name)
      if(value)scope.set(node.left.name,{...value,qual:'series'})
    }
    if(version===6)validateTickerOptions(node,scope)
    if(node.type==='ReturnStatement')return typeOf(node.argument,scope)
    const resolved=node.type==='CallExpression'?traceColorCall(node,scope,plan,fold):undefined
    const alpha=fold?constantTintAlpha(node,scope):undefined
    if(alpha){
      plannedTints.set(node,alpha)
      plan[colorSite(node)]=true
    }
    if(compareColorBytes(node,scope,true)){
      const site=colorSite(node)
      if(!colorComparisons.has(node))colorComparisons.set(node,site)
      plan[site]=true
    }
    const value=resolved??typeOf(node,scope)
    if(value)tracedValues.get(scope)?.set(node,value)
    return value
  }

  function fail(message:string,position:string|undefined):never {
    const [line,column]=position?.split(':')??[]
    const error=Error((line&&column?`第 ${line} 行，第 ${column} 欄：`:'')+message)
    error.name='PineTypeError'
    throw error
  }

  function argumentMessage(call:string,name:string,value:Node,actual:Qualified,expected:string,code='',spelling?:string) {
    const qualifier=value.type==='Literal'&&actual.qual==='const'?'literal':actual.qual
    const source=spelling??(describe(value,actual)||String(value.value??''))
    const quote=version===5?"'":'"'
    const quoted=(text:string)=>quote+text+quote
    const description=version===5?source.replace(/^(call )"([^"]+)"/,"$1'$2'"):source
    return `Cannot call ${quoted(call)} with argument ${quoted(name)}=${quoted(description)}. An argument of ${quoted(qualifier+' '+actual.type)} type was used but a ${quoted(expected)} is expected.${code}`
  }

  function badArgument(call:string,name:string,value:Node,actual:Qualified,expected:string,code='',spelling?:string,at?:string):never {
    fail(argumentMessage(call,name,value,actual,expected,code,spelling),at??locate(value))
  }

  function validateMomentum(node:Node,name:string,scope:Scope) {
    const call='ta.'+name,source=arg(node,0,'source'),length=arg(node,1,'length')
    const named=node.arguments.at(-1)
    const properties:Node[]=named?.type==='ObjectExpression'?named.properties:[]
    const count=node.arguments.length+(named?.type==='ObjectExpression'?properties.length-1:0)
    if(count>2){
      const first=node.arguments[0].type==='ObjectExpression'?properties[0].value:node.arguments[0]
      fail('Too many arguments passed into the "'+call+'()" function call. Passed '+count+
        ' arguments but expected 2. (CE10115)',locate(first))
    }
    const invalid=named?.type==='ObjectExpression'&&named.properties.find((p:Node)=>
      !['source','length'].includes(p.key.name??p.key.value))
    const messages:string[]=[]
    if(invalid)messages.push('The "'+call+'" function does not have an argument with the name "'+
      (invalid.key.name??invalid.key.value)+'" (CE10120)')
    const missing=!source?'source':!length&&(name!=='change'||invalid)?'length':undefined
    if(missing)messages.push('No value assigned to the "'+missing+'" parameter in '+call+'() (CE10165)')
    if(messages.length)fail(messages.join('\n'),invalid?(locate(invalid.key)??locate(invalid.value)):locate(node.callee))
    const sourceType=typeOf(source,scope),lengthType=typeOf(length,scope)
    if(source&&sourceType&&!['float','int','na'].includes(sourceType.type)&&!(name==='change'&&sourceType.type==='bool'))
      badArgument(call,'source',source,sourceType,'series float',' (CE10123)')
    if(length&&lengthType&&lengthType.type!=='int'&&lengthType.type!=='na')
      badArgument(call,'length',length,lengthType,'series int',' (CE10123)')
    // Direct price or volume has a distinct native history-limit diagnostic.
    if(name==='roc'&&source?.type==='Identifier'&&momentumPrices.has(source.name)&&!scope.has(source.name))
      node._stockRocPrice=true
  }

  function validateTickerOptions(node:Node,scope:Scope) {
    if(node.type==='CallExpression'){
      const callee=node.callee, method=callee.property?.name
      if(callee.computed||callee.object?.name!=='ticker'||scope.has('ticker')||libraryAliases.has('ticker')||
        (method!=='new'&&method!=='modify'))return
      for(const [name,type] of Object.entries(tickerOptionTypes)){
        const index=(method==='new'?4:3)+Number(name==='settlement_as_close')
        const value=arg(node,index,name), actual=typeOf(value,scope)
        if(!value||!actual)continue
        if(actual.type===type){
          if(actual.qual==='series')badArgument('ticker.'+method,name,value,actual,'simple '+type,' (CE10123)')
        }else if(actual.type!=='na'){
          const choices=tickerOptionValues.map(member=>name+'.'+member).join(', ')
          fail(`Invalid argument "${name}" in "ticker.${method}" call. Possible values: [${choices}] (CE10068)`,locate(value))
        }
      }
    }else if(sawTickerOption&&node.type==='MemberExpression'&&node.computed){
      const value=typeOf(node.object,scope)
      if(value&&isTickerOption(value.type))badArgument('operator SQBR','expr0',node.object,value,'series na',' (CE10123)')
    }else if(sawTickerOption&&node.type==='BinaryExpression'&&['+','==','===','!=','!=='].includes(node.operator)){
      const a=typeOf(node.left,scope), b=typeOf(node.right,scope)
      if(!a||!b||!(isTickerOption(a.type)||isTickerOption(b.type)))return
      if(node.operator==='+'){
        if(a.type==='string')badArgument('operator +','expr1',node.right,b,'const string',' (CE10123)')
        if(b.type==='string')badArgument('operator +','expr0',node.left,a,'const string',' (CE10123)')
      }else if(isTickerOption(a.type)&&isTickerOption(b.type)&&a.type!==b.type){
        const op=node.operator.startsWith('!')?'!=':'=='
        badArgument('operator '+op,'expr1',node.right,b,a.qual+' '+a.type,' (CE10123)')
      }
    }
  }

  function validateHistorySize(node:Node,name:'max_bars_back'|'indicator'|'strategy',scope:Scope) {
    const directive=name==='max_bars_back'
    const parameter=directive?'num':'max_bars_back'
    if(directive){
      const named=node.arguments.at(-1)
      if(named?.type==='ObjectExpression')for(const property of named.properties){
        const key=property.key.name
        if(key==='var')fail('""var"" cannot be used as a variable or function name. (CE10150)',locate(property.key))
        if(key!=='num')fail(`The "max_bars_back" function does not have an argument with the name "${key}" (CE10120)`,locate(property.key))
      }
      const target=arg(node,0,'var')
      if(target && (target.type!=='Identifier'&&target.type!=='Literal' ||
          target.type==='Identifier'&&!scope.has(target.name)&&['hl2','hlc3','ohlc4','hlcc4'].includes(target.name)))
        fail("'var' argument of 'max_bars_back' function should be a single identifier (CE10164)",target._stockArgumentStart??locate(target))
    }
    const index=directive?1:declarationParameters[name].indexOf(parameter)
    const size=arg(node,index,parameter),actual=typeOf(size,scope)
    if(size&&actual&&(actual.type!=='int'||actual.qual!=='const'))
      badArgument(name,parameter,size,actual,'const int',' (CE10123)')
  }

  function condition(value:Node,scope:Scope,operator:string,index=0,qual:Qualified['qual']='series') {
    if(version<6)return
    const known=typeOf(value,scope)
    if(!known||known.type==='bool')return
    if(operator==='if'||operator==='while')fail(`The condition of the "${operator}" statement must evaluate to a "bool" value.`,locate(value))
    badArgument('operator '+operator,'expr'+index,value,known,qual+' bool')
  }

  function unifyReturns(node:Node,results:(Qualified|undefined)[],position?:string) {
    const known=results.filter((result):result is Qualified=>!!result&&result.type!=='na')
    if(!known.length)return
    if(known.some(result=>result.type==='void')&&known.some(result=>result.type!=='void')){
      const types=known.map(result=>result.type==='void'?'void':`${result.qual} ${result.type}`).join('; ')
      const blocks=version===5?"'if' or 'switch'":'"if" or "switch"'
      fail(`Return type of one of the ${blocks} blocks is not compatible with return type of other block(s) (${types})${version>=6?' (CE10235)':''}`,position)
    }
    if(results.some(result=>result===undefined))return
    const types=new Set(known.map(result=>result.type))
    if(types.size===1||types.size===2&&types.has('int')&&types.has('float')){
      const merged={type:types.has('float')?'float':known[0].type,qual:order[Math.max(...known.map(result=>order.indexOf(result.qual)))]}
      branchResults.set(node,merged)
      return merged
    }
  }

  /** What a block gives where no branch runs: false for a bool of version 6, an empty text. */
  function markEmpty(node:Node,type:Qualified|undefined) {
    if(type?.type==='bool'&&version>=6)node._stockEmpty=false
    if(type?.type==='string')node._stockEmpty=''
  }

  /** The type of an if without an else is that of its one branch. */
  function onlyBranch(node:Node,result:Qualified|undefined) {
    if(!result||result.type==='na'||result.type==='void')return
    branchResults.set(node,result)
    return result
  }

  function visitBlock(body:Node[],scope:Scope,position?:string,needsValue=false) {
    let value:Qualified|undefined
    for(const [i,child] of body.entries())value=visit(child,scope,position,undefined,needsValue&&i===body.length-1)
    return value
  }

  function visit(node:Node|undefined,scope:Scope,position?:string,kind?:string,needsValue=false):Qualified|undefined {
    if(!node||typeof node.type!=='string')return
    position=node._stockStart??position
    if(version===6 && (node.type==='Identifier'||node.type==='MemberExpression'&&!node.computed&&node.object?.type==='Identifier')){
      const owner=node.type==='Identifier'?node.name:node.object.name
      const name=node.type==='Identifier'?owner:owner+'.'+node.property.name
      if(internalPineNames.has(name)&&!scope.has(owner)&&!functions.has(owner)&&!fields.has(owner)&&!libraryAliases.has(owner))
        nameErrors.add(unresolvedPineName(name,kind==='callee',locate(node)))
    }
    switch(node.type){
      case 'BlockStatement':{
        const local=node._sequence?scope:new Map(scope)
        return visitBlock(node.body,local,position,needsValue)
      }
      case 'FunctionDeclaration':{
        functionScopes.set(node,new Map(scope))
        const local=new Map(scope)
        for(const param of node.params){
          const id=param.left??param,{type,qual}=annotation(id.varType)
          visit(param.right,scope,position)
          local.set(id.name,type?{type,qual:qual??'series'}:null)
        }
        functionDepth++
        try {
          const result=visit(node.body,local,position)
          // The body visit resolves locals and reassignments before its final expression.
          if(version===6 && result?.type==='string')stringReturns.set(node,result)
        } finally {functionDepth--}
        return
      }
      case 'ForStatement':{
        const local=new Map(scope)
        visit(node.init,local,position)
        if(version===6){
          // The loop counter varies even when both bounds are constants.
          for(const decl of node.init?.declarations??[]){
            const counter=local.get(decl.id.name)
            if(counter)local.set(decl.id.name,{...counter,qual:'series'})
          }
        }
        for(const child of [node.test,node.update,node.body])visit(child,local,position)
        return
      }
      case 'ForOfStatement':{
        const local=new Map(scope)
        visit(node.right,scope,position)
        visit(node.left,local,position)
        visit(node.body,local,position)
        return
      }
      case 'Identifier':{
        const name=node.name
        if(version===5&&(name==='aggressor_side'||name==='aggressor')&&
          !scope.has(name)&&!functions.has(name)&&!fields.has(name)&&!libraryAliases.has(name))
          fail(`Undeclared identifier '${name}'`,locate(node))
        break
      }
      case 'VariableDeclaration':
        if(version===6&&node._enum){
          // PineTS lowers an enum to an object of titles. Keep the nominal
          // type and the names in this scope before those strings are emitted.
          const declaration=node.declarations[0],name=declaration.id.name
          const members=new Set<string>(), labels=new Map<string,string>()
          for(const field of declaration.init.properties){
            const member=field.key.name,title=field.value.value
            const previous=labels.get(member)??labels.get(title)
            if(previous!==undefined)
              fail(`The name or title of the "${name}" enum's "${previous}" field cannot match the name or title of the "${member}" field. Choose unique names and titles for all the enum's fields. (CE10283)`,locate(field.key))
            members.add(member)
            labels.set(member,member)
            labels.set(title,member)
          }
          const namespace:Qualified={type:name,qual:'const'}
          enumFields.set(name,members)
          enumNamespaces.add(namespace)
          scope.set(name,namespace)
          return
        }
        for(const declaration of node.declarations)visit(declaration,scope,position,node.kind)
        return
      case 'VariableDeclarator':{
        const init=node.init
        const defaultless=init?._stockIfBlock&&!completeIf(init)
        visit(node.init,scope,position,undefined,true)
        const {type,qual}=annotation(node.varType??node.id.varType),value=typeOf(node.init,scope)
        if(node.id.type==='Identifier'){
          if(version===6&&type==='int'&&value?.type==='float')
            fail('Cannot assign a value of the "'+value.qual+' float" type to the "'+node.id.name+
              '" variable. The variable is declared with the "'+(qual??'const')+' int" type. (CE10173)',position)
          if(version===6&&qual==='const'&&type==='string'&&value?.type==='string'&&value.qual!=='const')
            fail(`A variable declared with the "const" keyword cannot accept values of the "${value.qual} string" form. Assign a "const" value to this variable or remove the "const" keyword from its declaration. (CE10127)`,locate(init))
          if(version>=6&&type==='bool'&&value?.type==='na')fail(`Cannot assign a value of the "${value.qual} na" type to the "${node.id.name}" variable. The variable is declared with the "${qual??'const'} bool" type.`,position)
          const binding=type?{type,qual:qual??(value?.type==='na'?undefined:value?.qual)??'series'}:value&&{...value}
          scope.set(node.id.name,binding??null)
          if(kind==='let'&&defaultless&&binding&&(['int','float','string','color'].includes(binding.type)||version>=6&&binding.type==='bool'))
            historyBranches.set(binding,node)
        }else if(node.id.type==='ArrayPattern'){
          const slots=tupleFields(securityValue(node.init)??node.init,scope)
          for(const [i,id] of node.id.elements.entries())if(id?.type==='Identifier'){
            const item=slots?.[i]
            scope.set(id.name,item?{...item,qual:'series'}:null)
          }
        }
        return
      }
      case 'ExpressionStatement':return visit(node.expression,scope,position,undefined,needsValue)
      case 'ReturnStatement':return visit(node.argument,scope,position,undefined,true)
      case 'AssignmentExpression':{
        visit(node.left,scope,position)
        const right=visit(node.right,scope,position,undefined,true)
        const target=typeOf(node.left,scope)
        const assigned=node.left.type==='Identifier'?scope.get(node.left.name):undefined
        if(assigned&&(assigned.type==='color'||isTickerOption(assigned.type)||isDisplay(assigned.type)))written.add(assigned)
        // The parser introduces a temporary for a loop's trailing value. A
        // value written in its body is also visible to the enclosing return.
        const loop=node._stockLoopResult&&scope.get(node.left.name)
        if(loop&&right&&right.type!=='na'){
          loop.type=right.type
          loop.qual='series'
        }
        const value=target??right
        if(needsValue&&value)return {...value,qual:'series'}
        return
      }
      case 'MemberExpression':{
        if(version===6&&!node.computed&&!scope.has('runtime')&&!libraryAliases.has('runtime')){
          const mode=node.property.name==='mode'?node:node.object
          if(mode?.type==='MemberExpression'&&!mode.computed&&mode.property.name==='mode'&&
            mode.object?.type==='MemberExpression'&&!mode.object.computed&&mode.object.object?.name==='runtime'&&
            mode.object.property.name==='calculation'){
            if(mode===node)node._stockChartMode=true
            else if(node.property.name==='chart'||node.property.name==='alert'){
              // Pine uses the same path for a simple string and for its two named constants.
              const value=node.property.name,pos=locate(node)
              delete node.object;delete node.property;delete node.computed
              Object.assign(node,{type:'Literal',value,raw:JSON.stringify(value),_pos:pos})
              return {type:'string',qual:'const'}
            }
          }
        }
        if(node.computed&&node.object.type==='Identifier'&&node.property?.type==='Literal'&&node.property.value>0){
          const binding=scope.get(node.object.name),declaration=binding&&historyBranches.get(binding)
          if(declaration)declaration._stockCarryIf=binding.type
        }
        if(!node.computed){
          const owner=typeOf(node.object,scope)?.type, field=node.property.name
          if(owner==='chart.point'&&chartPointFields.has(field))node._stockObjectField=field
          else if(owner&&fields.get(owner)?.has(field))node._stockObjectField=owner+'.'+field
        }
        break
      }
      case 'BinaryExpression':
      case 'LogicalExpression':
        if(enumFields.size&&['==','!=','===','!=='].includes(node.operator)){
          const left=typeOf(node.left,scope),right=typeOf(node.right,scope)
          if(left&&right&&left.type!==right.type&&enumFields.has(left.type)&&enumFields.has(right.type)){
            const operator=node.operator.startsWith('!')?'!=':'=='
            badArgument('operator '+operator,'expr1',node.right,right,left.qual+' '+left.type,' (CE10123)')
          }
        }
        if(Object.hasOwn(logical,node.operator)){
          condition(node.left,scope,logical[node.operator])
          condition(node.right,scope,logical[node.operator],1)
        }
        break
      case 'UnaryExpression':
        if(node.operator==='!')condition(node.argument,scope,'not',0,'simple')
        break
      case 'ConditionalExpression':{
        condition(node.test,scope,node._stockIfBlock?'if':'?:',0,'const')
        visit(node.test,scope,position)
        if(node.needsIIFE){
          const a=visitBlock(node.consequentStmts??[],new Map(scope),position,true)
          const b=node.alternateExpr?visit(node.alternateExpr,scope,position,undefined,true):
            visitBlock(node.alternateStmts??[],new Map(scope),position,true)
          const type=node._stockIfBlock?node.alternateExpr||node.alternateStmts?.length?unifyReturns(node,[a,b],position):onlyBranch(node,a):undefined
          markEmpty(node,type)
          return type
        }
        const a=visit(node.consequent,scope,position,undefined,true)
        const b=visit(node.alternate,scope,position,undefined,true)
        if(version>=6&&node._stockIfBlock&&emptyBranch(node.alternate)&&typeOf(node.consequent,scope)?.type==='bool'){
          node.alternate={type:'Literal',value:false,_stockMissing:true}
        }
        if(node._stockIfBlock&&!emptyBranch(node.alternate)&&(a?.type==='void'||b?.type==='void'))unifyReturns(node,[a,b],position)
        const result=typeOf(node,scope)
        if(node._stockIfBlock)markEmpty(node,result??typeOf(node.consequent,scope))
        if(result?.type==='string'){
          for(const branch of ['consequent','alternate']){
            const value=node[branch]
            if(value?.type==='Identifier'&&value.name==='na')node[branch]={type:'Literal',value:''}
          }
        }
        return result
      }
      case 'SwitchExpression':{
        visit(node.discriminant,scope,position)
        const results=[]
        for(const branch of node.cases){
          visit(branch.test,scope,position)
          const local=new Map(scope)
          const value=branch.statements?.length?visitBlock(branch.statements,local,position,needsValue):
            visit(branch.consequent,local,position,undefined,needsValue)
          results.push(value)
        }
        if(version===6&&needsValue&&typeOf(node.discriminant,scope)?.qual==='series'&&results.some(value=>isDisplay(value?.type)))
          fail('const built-in variable can not be used as return value in if statement in case its condition is not constant. (CE10139)',position)
        const type=needsValue?unifyReturns(node,results,position)??typeOf(node,scope):typeOf(node,scope)
        markEmpty(node,type)
        return type
      }
      case 'IfStatement':{
        condition(node.test,scope,'if')
        visit(node.test,scope,position)
        const returns=needsValue||node._stockReturnsValue
        const a=visit(node.consequent,scope,position,undefined,returns)
        const b=visit(node.alternate,scope,position,undefined,returns)
        const type=returns?node.alternate?unifyReturns(node,[a,b],position):onlyBranch(node,a):undefined
        markEmpty(node,type)
        return type
      }
      case 'WhileStatement':condition(node.test,scope,'while');break
      case 'CallExpression':{
        const name=node.callee.type==='Identifier'?node.callee.name:''
        if(version===6&&(name==='max_bars_back'||name==='indicator'||name==='strategy')&&!scope.has(name)&&!functions.has(name))
          validateHistorySize(node,name,scope)
        if(version===6&&name==='polyline'&&!scope.has(name)&&!functions.has(name))
          fail("Could not find function or function reference 'polyline' (CE10271)",locate(node.callee)??locate(node))
        if(version===6&&name==='timestamp'&&node.arguments.length===1&&!scope.has(name)&&!functions.has(name)){
          const text=arg(node,0,'dateString')
          if(text?.type==='Literal'&&typeof text.value==='string'&&Number.isNaN(parsePineTimestampString(text.value,version)))
            fail('timestamp(s): unrecognized datetime format (CE10275)',locate(text))
        }
        if(version===5&&(name==='time'||name==='time_close')&&!scope.has(name)&&!functions.has(name)) {
          const named=node.arguments.at(-1)
          const argument=named?.type==='ObjectExpression'&&named.properties.find((p:Node)=>(p.key.name??p.key.value)==='timeframe_bars_back')
          if(argument)fail(`The '${name}' function does not have an argument with the name 'timeframe_bars_back'`,locate(argument.key)??locate(argument.value))
          const count=node.arguments.length-Number(named?.type==='ObjectExpression')
          if(count>4)fail(`Too many arguments passed into the \`${name}()\` function call. Passed ${count} arguments but expected 4.`,locate(node.arguments[0]))
        }
        if(name&&!scope.has(name))plotCount+=pinePlotCount(name,version,(index,key)=>typeOf(arg(node,index,key),scope))
        const alpha=constantTintAlpha(node,scope)
        if(alpha)constantTints.set(node,alpha)
        if(version===5&&node.callee.type==='MemberExpression'&&!node.callee.computed&&
           node.callee.object?.name==='table'&&!scope.has('table')&&!libraryAliases.has('table')){
          const method=node.callee.property?.name
          if(method==='cell'||method==='cell_set_text_size'){
            const value=arg(node,method==='cell'?9:3,'text_size'),actual=typeOf(value,scope)
            if(value&&actual?.type==='int')badArgument('table.'+method,'text_size',value,actual,'series string')
          }
        }
        if(version===6 && node.callee.object?.name==='request' && node.callee.property?.name==='security_lower_tf' &&
          !node.callee.computed && !scope.has('request') && !libraryAliases.has('request')){
          const count=arg(node,6,'calc_bars_count'),actual=typeOf(count,scope)
          if(count&&actual&&actual.type!=='int'&&actual.type!=='na')
            badArgument('request.security_lower_tf','calc_bars_count',count,actual,'simple int',' (CE10123)')
          if(count){
            // An unqualified user-function parameter inherits its qualifier from each call.
            // Preserve its Pine spelling here for the call-aware request validation pass.
            node._stockLowerCountError={
              message:argumentMessage('request.security_lower_tf','calc_bars_count',count,
                {qual:'series',type:actual?.type??'int'},'simple int',' (CE10123)'),
              position:locate(count),
            }
          }
        }
        if(version>=5&&node.callee.type==='MemberExpression'&&!node.callee.computed&&
          node.callee.object?.name==='ta'&&!scope.has('ta')&&!libraryAliases.has('ta')){
          const builtin=node.callee.property?.name
          if(version===6&&momentumNames.has(builtin))validateMomentum(node,builtin,scope)
          if(builtin==='trix')
            fail("Could not find function or function reference 'ta.trix'"+(version===6?' (CE10271)':''),locate(node.callee)??locate(node))
          if(builtin==='rci'&&version===5)
            fail("Could not find function or function reference 'ta.rci'",locate(node.callee)??locate(node))
          if(builtin==='rsi'||builtin==='rci'){
            const length=arg(node,1,'length'), type=typeOf(length,scope)
            if(length&&type&&type.type!=='na'&&(type.type!=='int'||type.qual==='series'))
              badArgument('ta.'+builtin,'length',length,type,'simple int',version>=6?' (CE10123)':'')
          }
          if(builtin==='alma'){
            const named=node.arguments.at(-1)
            if(named?.type==='ObjectExpression'){
              for(const property of named.properties){
                const input=property.key.name??property.key.value
                if(!almaInputs.has(input)){
                  const quote=version===5?"'":'"'
                  fail(`The ${quote}ta.alma${quote} function does not have an argument with the name ${quote}${input}${quote}${version>=6?' (CE10120)':''}`,
                    locate(property.key)??locate(property.value))
                }
              }
            }
          }
        }
        if(version>=6&&Object.hasOwn(plotOffsetSlots,name)&&!scope.has(name)){
          const offset=arg(node,plotOffsetSlots[name],'offset'),type=typeOf(offset,scope)
          if(offset&&type?.qual==='series')badArgument(name,'offset',offset,type,'simple int',' (CE10123)')
        }
        if(Object.hasOwn(missingOverloads,name)){
          const {argument,expected}=missingOverloads[name],value=arg(node,0,argument),known=typeOf(value,scope)
          if(known?.type==='bool'&&value){
            if(version>=6)badArgument(name,argument,value,known,expected)
            if(name==='nz'&&!arg(node,1,'replacement')){
              const fallback={type:'Literal',value:false},tail=node.arguments.at(-1)
              if(tail?.type==='ObjectExpression')tail.properties.push({type:'Property',key:{type:'Identifier',name:'replacement'},value:fallback})
              else node.arguments.push(fallback)
            }
          }
        }
        const requested=version>=6?securityValue(node):undefined
        if(requested){
          const mergeType=(field:Qualified|undefined)=>field?.type==='bool'?'1':field?.type==='string'?'s':'0'
          const fields=tupleFields(requested,scope)
          if(fields){
            const slots=fields.map(mergeType).join('')
            if(/[1s]/.test(slots))node._stockRequestMerge=slots
          }else{
            const slot=mergeType(requestField(requested,scope))
            if(slot!=='0')node._stockRequestMerge=slot==='1'?'bool':'string'
          }
        }
        break
      }
    }
    for(const [key,child] of Object.entries(node)){
      if(key.startsWith('_')||['type','parent','args','consequentStmts','alternateStmts','alternateExpr'].includes(key))continue
      if(!node.computed&&(node.type==='MemberExpression'&&key==='property'||node.type==='Property'&&key==='key'))continue
      const operand=node.type!=='Program'&&['arguments','elements','value','left','right','object'].includes(key)
      for(const item of Array.isArray(child)?child:[child])visit(item,scope,position,key==='callee'?'callee':undefined,operand)
    }
    if(version===6)validateTickerOptions(node,scope)
    if(version===6&&node.type==='BinaryExpression'&&(node.operator==='+'||node.operator==='-')){
      for(const [index,value] of [node.left,node.right].entries()){
        const type=typeOf(value,scope)
        if(type?.qual==='series'&&isDisplay(type.type))
          badArgument('operator '+node.operator,'expr'+index,value,type,'const int',' (CE10123)',undefined,value._stockGroupStart)
      }
    }
    if(node.type==='CallExpression'){
      if(version===6&&node.callee.name==='int'&&!scope.has('int')&&!functions.has('int')){
        const value=arg(node,0,'x'),actual=typeOf(value,scope)
        if(value&&actual&&isDisplay(actual.type))badArgument('int','x',value,actual,'simple int',' (CE10123)')
      }
      if(version===6&&node.callee.type==='Identifier'&&node.callee.name==='plot'&&!scope.has('plot')&&!functions.has('plot')){
        const title=arg(node,1,'title'),value=typeOf(title,scope)
        if(title&&value?.type==='string'&&value.qual!=='const')badArgument('plot','title',title,value,'const string',' (CE10123)')
        const display=arg(node,11,'display'),actual=typeOf(display,scope)
        if(display&&actual){
          if(!isDisplay(actual.type))
            fail('Invalid argument "display" in "plot" call. Possible values: ['+displayMembers.map(k=>'display.'+k).join(', ')+'] (CE10068)',locate(display))
          if(actual.qual==='series'||actual.qual==='simple')
            badArgument('plot','display',display,actual,'input plot_display',' (CE10123)',display.type==='ConditionalExpression'?'operator ?:':undefined)
        }
      }
      if(!functionDepth){
        const value=traceColorCall(node,scope)
        if(value?.type==='color')colorResults.set(node,value)
      }
      if(!scope.has(node.callee.object?.name))formatting.visit(node,value=>typeOf(value,scope))
    }
    if(compareColorBytes(node,scope))colorComparisons.set(node,true)
    if(needsValue)return typeOf(node,scope)
  }
  visit(ast,new Map())
  if(nameErrors.size)throw Object.assign(Error([...nameErrors].join('\n')),{name:'PineTypeError'})
  formatting.throwIfAny()
  function colorOperation(name:string,operand:Node,site:true|string):Node {
    return {type:'CallExpression',callee:{type:'MemberExpression',computed:false,
      object:{type:'Identifier',name:'color'},property:{type:'Identifier',name}},
      arguments:[operand,{type:'Literal',value:site}]}
  }
  for(const [call,alpha] of new Map([...plannedTints,...constantTints])){
    if(version===6){
      const shade=arg(call,0,'color')
      const site=constantTints.has(call)?true:colorSite(call)
      call.callee.property.name='_stockTint'
      call.arguments=[shade,alpha,{type:'Literal',value:site}]
      continue
    }
    const converted=constantTints.has(call)?{type:'CallExpression',callee:{type:'Identifier',name:'int'},arguments:[alpha]}:
      colorOperation('_stockTintAlpha',alpha,colorSite(call))
    const positional=call.arguments.indexOf(alpha)
    if(positional>=0)call.arguments[positional]=converted
    else call.arguments.at(-1).properties.find((property:Node)=>property.value===alpha).value=converted
  }
  for(const [node,site] of colorComparisons){
    node.left=colorOperation('_stockColorOperand',node.left,site)
    node.right=colorOperation('_stockColorOperand',node.right,site)
  }
  return plotCount
}
