import {child,functionRules,kids,kind,nameOf,priceSeries,type Rule} from './pine-legacy-request-budget'
import {pinePlotCount} from './pine-plot-budget'
import type {Qualified} from './pine-overloads'
import type {PineColorCallPlan} from './pine-colors'
import {legacyLiteralStringBranch,legacyStringBranchDiagnostic} from './pine-legacy-strings'
export {foldedLegacyStringEquality} from './pine-legacy-strings'

type Compiler={
  positionalArgs(node:Rule):Rule[]
  paramNames(node:Rule):string[]
  callFunctionName(name:string,node:Rule):string
  err(location:{start:{line:number;column:number}},message:string):Error
  getLocId(node:Rule):string
  userFunctions:Set<string>
  stockExtremaArity?:Set<Rule>
  registry:Record<string,{args?:string[]; is_value?:boolean; is_getter?:boolean; uses_context?:boolean}|undefined>
}
type Value=Qualified & {literal?:true}
type Scope=Map<string,Value|undefined>
type Argument={parameter:string|undefined; name?:string; value:Value|undefined}
const colors=new Set('aqua black blue fuchsia gray green lime maroon navy olive orange purple red silver teal white yellow'.split(' '))
const castTypes=new Set(['color','int','float','bool','string'])
const colorConstructors=new Set(['color.new','color.rgb','color.from_gradient'])
const scalar=(type:string,qual:Qualified['qual']='const'):Value=>({type,qual})
const legacyTypes:Record<string,string>={int:'integer',float:'float',bool:'bool',string:'string',color:'color'}
const qualifiers:Record<Qualified['qual'],number>={const:0,input:1,simple:2,series:3}
const mergeFlags=new Set(['barmerge.gaps_off','barmerge.gaps_on','barmerge.lookahead_off','barmerge.lookahead_on'])
const comparisonOperators=new Set(['==','!=','<','>','<=','>=','and','or','not'])

function literal(text:string):Value {
  let type='literal'
  if(/^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(text))type='color'
  else if(/^\d+$/.test(text))type='int'
  else if(/^(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(text))type='float'
  else if(text[0]==='"'||text[0]==="'")type='string'
  else if(text==='true'||text==='false')type='bool'
  return {...scalar(type),literal:true}
}

function strongest(values:(Value|undefined)[]):Qualified['qual'] {
  let qual:Qualified['qual']='const'
  for(const value of values)if(value&&qualifiers[value.qual]>qualifiers[qual])qual=value.qual
  return qual
}

function argumentsOf(rule:Rule,compiler:Compiler) {
  const args=child(rule,'Fun_actual_args'), pos=args&&child(args,'Pos_args'), keywords=args&&child(args,'Kw_args')
  const positional=pos?compiler.positionalArgs(pos):[]
  const named=new Map<string,Rule|undefined>()
  for(const arg of keywords?kids(keywords):[])if(kind(arg)==='Kw_arg')
    named.set(nameOf(arg),child(arg,'Arith_expr')??child(arg,'Arith_exprs'))
  return {positional,named}
}

function hlineTypeDiagnostic(version:number,args:Argument[]) {
  const invalid=args.find(({parameter,value})=>value?.qual==='series'&&(
    parameter==='color'&&value.type==='color'||parameter==='price'&&['int','float'].includes(value.type)))
  if(!invalid?.value)return
  if(version===4){
    const actual=legacyTypes[invalid.value.type], expected=invalid.parameter==='price'?'float':'color'
    return `Cannot call 'hline' with '${invalid.parameter}'=series[${actual}]. The argument should be of type: input ${expected}`
  }
  const provided=args.map(({name,value})=>{
    const type=value&&legacyTypes[value.type]
    if(!type||!value)return
    const qual=value.literal?'literal':value.qual
    if(version===2)return `${qual}__${type}`
    const description=qual==='series'?`series[${type}]`:`${qual} ${type}`
    return name?`${name}=${description}`:description
  })
  if(provided.some(value=>value===undefined))return
  const style=version===2?['literal__string','literal__bool']:['const string','const bool']
  return 'Cannot call `hline` with arguments ('+provided.join(', ')+'); available overloads: '+
    `hline(float, ${style[0]}, color, integer, integer, ${style[1]}, string) => hline`
}

function securityModeDiagnostic(version:number,args:Argument[]) {
  const invalid=args.find(a=>(a.parameter==='gaps'||a.parameter==='lookahead')&&a.value?.type==='bool'&&a.value.qual!=='const')
  if(!invalid?.value)return
  if(version===4){
    const actual=invalid.value.qual==='series'?'series[bool]':invalid.value.qual+' bool'
    return `Cannot call 'security' with '${invalid.parameter}'=${actual}. The argument should be of type: const bool`
  }
  const supplied=args.map(({name,value})=>{
    const prefix=name?name+'=':''
    if(!value)return prefix+'series'
    const type=legacyTypes[value.type]??value.type
    if(value.qual==='series')return prefix+(['float','value'].includes(type)?'series':'series['+type+']')
    if(value.qual==='input')return prefix+type
    return prefix+(value.literal?'literal':value.qual)+' '+type
  })
  const signatures=['series[integer]','series','series[bool]','series[color]'].map(type=>
    'security(string, string, '+type+', const bool, const bool, string) => '+type)
  return 'Cannot call `security` with arguments ('+supplied.join(', ')+'); available overloads: '+signatures.join('; ')
}

function extremaArityDiagnostic(version:number,name:string,args:Argument[]) {
  const supplied=args.map(({name:keyword,value})=>{
    if(!value)return
    const type=legacyTypes[value.type]
    let label
    if(value.qual==='series'){
      if(value.type==='value'||type==='float')label='series'
      else if(type&&version===3)label='series['+type+']'
    }else if(type){
      if(version===3)label=(value.literal?'literal':value.qual)+' '+type
      else label=(value.literal?'literal__':'')+type
    }
    return label&&(keyword?keyword+'='+label:label)
  })
  if(supplied.some(arg=>!arg))return
  const types=version===3?['const integer','integer','series[integer]','const float','float','series']:['integer','float']
  const signatures=types.map(type=>name+'('+type+', '+type+') => '+type)
  if(version<3)for(const pair of ['float, series','series, float','series, series'])signatures.push(name+'('+pair+') => series')
  return 'Cannot call `'+name+'` with arguments ('+supplied.join(', ')+'); available overloads: '+signatures.join('; ')
}

export function analyzeLegacyPinePlots(tree:Rule,compiler:Compiler,version:number) {
  let count=0
  const constantTints:string[]=[]
  const colorComparisons=new Map<string,true|string>()
  const colorCalls=new Map<string,string>()
  const functions=new Map<string,{rule:Rule;scope:Scope}>(),activeFunctions=new Set<Rule>()
  const tracedValues=new WeakMap<Scope,WeakMap<Rule,Value>>()
  const returnedColors=new WeakMap<Rule,Value>()
  const written=new WeakSet<Value>()
  const colorError=version===3?'Assertion failed: Incorrect hex color':version===4?'Syntax error: Incorrect hex color':undefined
  const aliases=new WeakMap<Value,Value>()
  const staticPlotColors=new Set<Value>()
  const levelMetadata:Value[]=[]
  const tableSizeErrors:{line:number;message:string}[]=[]
  const typeErrors:{line:number;message:string;aggregate:boolean}[]=[]
  let plotIndex=0
  const extremaErrors=new Map<Rule,string>()
  function typeOf(rule:Rule|undefined,scope:Scope):Value|undefined {
    if(!rule)return
    const traced=tracedValues.get(scope)?.get(rule)??returnedColors.get(rule)
    if(traced)return traced
    const type=kind(rule)
    if(type==='Literal')return literal(rule.getText())
    if(type==='Id'){
      const name=rule.getText()
      if(scope.has(name)){
        const binding=scope.get(name)
        return binding&&written.has(binding)?scalar(binding.type,'series'):binding
      }
      if(name==='na')return scalar('na','series')
      if(version>=3&&mergeFlags.has(name))return scalar('bool')
      if((name.startsWith('color.')&&colors.has(name.slice(6)))||colors.has(name))return scalar('color')
      const builtin=compiler.registry[name]
      if(priceSeries.has(name))return scalar('float','series')
      if(builtin?.is_getter)return scalar('value','series')
      if(builtin?.is_value)return scalar('value',builtin.uses_context?'series':'const')
      return
    }
    if(type==='Sqbr_expr'&&kids(rule).some(part=>part.symbol&&part.getText()==='['))return scalar('value','series')
    if(type==='Fun_call'){
      const name=nameOf(rule)
      if(compiler.userFunctions.has(name))return
      if(name==='input'||name.startsWith('input.')){
        const {positional,named}=argumentsOf(rule,compiler)
        const initial=typeOf(named.get('defval')??positional[0],scope)
        return scalar(initial?.type??'value',initial?.qual==='series'&&initial.type!=='na'?'series':'input')
      }
      if(name==='security'||['financial','dividends','earnings','splits','quandl'].includes(name))return scalar('value','series')
      if(name==='color.from_gradient')return scalar('color','series')
      if(['color.r','color.g','color.b','color.t'].includes(name)){
        const {positional,named}=argumentsOf(rule,compiler)
        return scalar('float',typeOf(named.get('color')??positional[0],scope)?.qual??'series')
      }
      if(!castTypes.has(name)&&!colorConstructors.has(name))return
      const {positional,named}=argumentsOf(rule,compiler)
      const values=[...positional,...named.values()].map(value=>typeOf(value,scope))
      const qual=strongest(values.filter(value=>!(castTypes.has(name)&&value?.type==='na')))
      const resultType=castTypes.has(name)?name:'color'
      if(qual!=='const')return scalar(resultType,qual)
      if(values.length&&values.every(Boolean))return scalar(resultType)
      return
    }
    const types=kids(rule).filter(part=>!part.symbol).map(part=>typeOf(part,scope))
    if(kids(rule).some(part=>part.symbol&&comparisonOperators.has(part.getText())))return scalar('bool',strongest(types))
    if(types.length===1)return types[0]
    const qual=strongest(types)
    if(type==='Ternary_expr'&&types.length===3&&types.slice(1).every(value=>value?.type==='int'))return scalar('int',qual)
    if(type==='Ternary_expr'&&types.length===3&&types.slice(1).every(value=>value?.type==='bool'))return scalar('bool',qual)
    if(type==='Ternary_expr'&&types.length===3&&types.slice(1).every(value=>value?.type==='color'))return scalar('color',qual)
    if(qual!=='const')return scalar('value',qual)
    if(types.length&&types.every(Boolean))return scalar('value')
  }

  function isConstantTint(rule:Rule,scope:Scope) {
    if(kind(rule)!=='Fun_call'||nameOf(rule)!=='color.new'||compiler.userFunctions.has('color.new'))return false
    const {positional,named}=argumentsOf(rule,compiler)
    const base=typeOf(named.get('color')??positional[0],scope)
    const tint=typeOf(named.get('transp')??positional[1],scope)
    return base?.type==='color'&&base.qual==='const'&&tint?.qual==='const'
  }

  function compareColorBytes(rule:Rule,scope:Scope,inFunction=false) {
    if(kind(rule)!=='Eq_expr')return false
    const operands=kids(rule).filter(node=>kind(node)==='Cmp_expr')
    if(operands.length!==2)return false
    const a=typeOf(operands[0],scope),b=typeOf(operands[1],scope)
    if(a?.type!=='color'||b?.type!=='color')return false
    if(qualifiers[a.qual]>=2||qualifiers[b.qual]>=2)return true
    return inFunction&&a.qual==='const'&&b.qual==='const'
  }

  function traceColorCall(call:Rule,caller:Scope,parent?:PineColorCallPlan,allowFold=true) {
    const name=nameOf(call),fn=functions.get(name)
    if(!fn||activeFunctions.has(fn.rule))return
    const head=child(fn.rule,'Fun_head')
    const single=child(fn.rule,'Fun_body_singleline'),multi=child(fn.rule,'Fun_body_multiline')
    const body=single&&child(single,'Local_stmt_singleline')
    const multiline=multi&&child(multi,'Local_stmts_multiline')
    const list=multiline&&child(multiline,'Local_stmts_list')
    const statements=body?[body]:list?kids(list).filter(rule=>kind(rule)==='Local_stmt_multiline'):[]
    const contents=statements.flatMap(line=>kids(line).filter(rule=>kind(rule)==='Local_stmt_content'))
    const tail=contents.at(-1), result=tail&&child(tail,'Arith_expr')
    const declarations=contents.slice(0,-1).map(line=>child(line,'Var_def'))
    if(!head)return
    const straight=!!result&&declarations.every(declaration=>declaration&&!child(declaration,'Decl_mod'))
    const fold=allowFold&&straight
    const local=new Map(fn.scope),plan:PineColorCallPlan={}
    tracedValues.set(local,new WeakMap())
    const {positional,named}=argumentsOf(call,compiler)
    const params=compiler.paramNames(head)
    for(const [index,param] of params.entries()){
      local.set(param,typeOf(named.get(param)??positional[index],caller))
    }
    if(!straight&&!params.some(name=>local.get(name)?.type==='color'))return
    activeFunctions.add(fn.rule)
    try {
      for(const statement of contents)traceColorExpression(statement,local,plan,fold)
      if(Object.keys(plan).length){
        const id=compiler.callFunctionName(name,call)+compiler.getLocId(call)
        if(parent)parent[id]=plan
        colorCalls.set(id,parent?'':JSON.stringify(plan))
      }
      if(straight)return typeOf(result,local)
    } finally {activeFunctions.delete(fn.rule)}
  }

  function traceColorExpression(rule:Rule,scope:Scope,plan:PineColorCallPlan,fold:boolean):Value|undefined {
    const type=kind(rule)
    if(['Local_stmts_list','Stmts_block','For_expr'].includes(type)){
      scope=new Map(scope)
      tracedValues.set(scope,new WeakMap())
    }
    for(const part of kids(rule))if(!part.symbol){
      traceColorExpression(part,scope,plan,fold&&type!=='For_expr')
      if(type==='For_expr'&&kind(part)==='Var_def')scope.set(nameOf(part),scalar('int','series'))
    }
    if(type==='Var_def')scope.set(nameOf(rule),typeOf(child(rule,'Arith_expr'),scope))
    if(type==='Var_assign'){
      const name=nameOf(rule),value=scope.get(name)
      if(value)scope.set(name,scalar(value.type,'series'))
    }
    const resolved=type==='Fun_call'?traceColorCall(rule,scope,plan,fold):undefined
    if(fold&&isConstantTint(rule,scope))plan['color.new'+compiler.getLocId(rule)]=true
    if(compareColorBytes(rule,scope,true)){
      const id=compiler.getLocId(rule)+':1'
      colorComparisons.set(id,id)
      plan[id]=true
    }
    const value=resolved??typeOf(rule,scope)
    if(value)tracedValues.get(scope)?.set(rule,value)
    return value
  }

  function dependsOnWrite(binding:Value|undefined) {
    for(;binding;binding=aliases.get(binding))if(written.has(binding))return true
    return false
  }

  function visit(rule:Rule,scope:Scope) {
    const type=kind(rule)
    if(functionRules.has(type)){
      if(version===4)functions.set(nameOf(rule),{rule,scope:new Map(scope)})
      return
    }
    if(type==='Stmts_block'||type==='Local_stmts_list')scope=new Map(scope)
    if(version<=3&&type==='Ternary_expr'){
      const operands=kids(rule).filter(node=>!node.symbol)
      if(operands.length===3&&typeOf(operands[0],scope)?.qual==='series'){
        const branches=operands.slice(1)
        if(branches.every(node=>/^(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')$/.test(node.getText()))){
          let condition=operands[0]
          while(kids(condition).length===1)condition=kids(condition)[0]
          if(typeOf(condition,scope)?.type==='bool'||kids(condition).some(n=>n.symbol&&['==','!=','>','>=','<','<=','not','and','or'].includes(n.getText())))
            throw legacyLiteralStringBranch(version,rule.start?.line??1)
        }
        if(version===3&&branches.every(node=>{
          const value=typeOf(node,scope)
          return value?.type==='string'&&value.qual==='const'
        }))throw compiler.err({start:{line:rule.start?.line??1,column:0}},legacyStringBranchDiagnostic())
      }
    }
    if(type==='Fun_call'){
      const name=nameOf(rule), signature=compiler.registry[name]?.args
      if(compiler.stockExtremaArity?.has(rule)){
        const {positional,named}=argumentsOf(rule,compiler)
        const argumentType=(arg:Rule|undefined)=>{
          if(!arg)return
          const value=typeOf(arg,scope)
          return value?.literal&&/^[+-]/.test(arg.getText()) ? scalar(value.type,'const') : value
        }
        const args:Argument[]=[...positional.map(arg=>({parameter:undefined,value:argumentType(arg)})),
          ...Array.from(named,([name,arg])=>({parameter:name,name,value:argumentType(arg)}))]
        const message=extremaArityDiagnostic(version,name,args)
        if(message)extremaErrors.set(rule,message)
      }
      if((version===3||version===4)&&!compiler.userFunctions.has(name)){
        if(name==='security'){
          const {positional,named}=argumentsOf(rule,compiler)
          if(positional.length>3||named.has('gaps')||named.has('lookahead')){
            const parameters=['symbol','resolution','expression','gaps','lookahead','ignore_invalid_symbol']
            const args=[...positional.map((arg,i)=>({parameter:parameters[i],value:typeOf(arg,scope)})),
              ...Array.from(named,([name,arg])=>({parameter:name,name,value:typeOf(arg,scope)}))]
            const problem=securityModeDiagnostic(version,args)
            if(problem)typeErrors.push({line:rule.start?.line??1,message:problem,aggregate:version===3})
          }
        }
        if(name==='plot'){
          const {positional,named}=argumentsOf(rule,compiler)
          const value=typeOf(named.get('series')??positional[0],scope)
          if(value?.type==='bool'&&value.qual==='const')typeErrors.push({line:rule.start?.line??1,aggregate:true,
            message:version===3?'root_data expression of plot_'+plotIndex+' has invalid type: series__bool expected series':
              "Cannot call 'plot' with 'series'=const bool. The argument should be of type: series[float]"})
          plotIndex++
        }
      }
      if(version===4&&(name==='table.cell'||name==='table.cell_set_text_size')&&!compiler.userFunctions.has(name)){
        const {positional,named}=argumentsOf(rule,compiler)
        const argument=named.get('text_size')??positional[name==='table.cell'?9:3]
        const value=typeOf(argument,scope)
        if(argument&&value?.type==='int'){
          const literalInt=value.literal&&/^\d+$/.test(argument.getText())
          const provided=value.qual==='series'?'series[integer]':(literalInt?'literal':value.qual)+' integer'
          tableSizeErrors.push({line:rule.start?.line??1,message:
            `Cannot call '${name}' with 'text_size'=${provided}. The argument should be of type: series[string]`})
        }
      }
      if(signature&&!compiler.userFunctions.has(name)){
        if(version===4&&name==='tostring'){
          const {positional,named}=argumentsOf(rule,compiler)
          const value=typeOf(named.get('x')??positional[0],scope)
          if(value?.type==='color'){
            const provided=value.qual==='series'?'series[color]':`${value.qual} color`
            throw compiler.err({start:{line:rule.start?.line??1,column:0}},
              `Cannot call 'tostring' with 'x'=${provided}. The argument should be of type: series[float];`)
          }
        }
        if(version===4&&isConstantTint(rule,scope))constantTints.push(name+compiler.getLocId(rule))
        if(name==='hline'&&version>=2){
          const {positional,named}=argumentsOf(rule,compiler)
          const supplied:Argument[]=[
            ...positional.map((argument,index)=>({parameter:signature[index],value:typeOf(argument,scope)})),
            ...Array.from(named,([name,argument])=>({parameter:name,name,value:typeOf(argument,scope)})),
          ]
          const problem=hlineTypeDiagnostic(version,supplied)
          if(problem)throw Error(problem)
          for(const {value} of supplied)if(value&&(value.qual==='const'||value.qual==='input'))levelMetadata.push(value)
        }
        let args:ReturnType<typeof argumentsOf>|undefined
        count+=pinePlotCount(name,version,(_position,parameter)=>{
          args??=argumentsOf(rule,compiler)
          const value=typeOf(args.named.get(parameter)??args.positional[signature.indexOf(parameter)],scope)
          if(colorError&&value?.type==='color'&&value.qual==='const')staticPlotColors.add(value)
          return value
        })
      }
    }
    for(const part of kids(rule))if(!part.symbol)visit(part,scope)
    if(version===4&&type==='Fun_call'){
      const value=traceColorCall(rule,scope)
      if(value?.type==='color')returnedColors.set(rule,value)
    }
    if(version===4&&compareColorBytes(rule,scope))colorComparisons.set(compiler.getLocId(rule)+':1',true)
    if(type==='Var_def'){
      const name=nameOf(rule), init=child(rule,'Arith_expr')??child(rule,'Arith_exprs')
      const value=typeOf(init,scope)
      if(name){
        const binding=value&&{...value}
        scope.set(name,binding)
        if(binding&&value)aliases.set(binding,value)
      }
    }else if(type==='Var_assign'){
      const value=scope.get(nameOf(rule))
      if(value)written.add(value)
    }
  }
  visit(tree,new Map())
  if(compiler.stockExtremaArity?.size){
    const [first]=compiler.stockExtremaArity
    const message=extremaErrors.get(first)
    throw compiler.err({start:{line:first.start?.line??1,column:first.start?.column??0}},message
      ? message+(compiler.stockExtremaArity.size>1?';':'')
      : nameOf(first)+'() requires exactly two arguments')
  }
  if(typeErrors.length){
    const first=typeErrors[0]
    throw compiler.err({start:{line:first.line,column:0}},first.message+(first.aggregate&&typeErrors.length>1?';':''))
  }
  if(tableSizeErrors.length){
    const first=tableSizeErrors[0]
    throw compiler.err({start:{line:first.line,column:0}},first.message+(tableSizeErrors.length>1?';':''))
  }
  // Horizontal level metadata is evaluated outside the per-bar calculation.
  // Each input-dependent argument gets its own slot in the written argument order.
  let slot=0
  for(const value of levelMetadata){
    if(dependsOnWrite(value))throw Error(`Output rm_${slot} depends on mutable variable. Enclose code with mutable vars in a function call`)
    if(value.qual==='input')slot++
  }
  // v3/v4 resolve simple color bindings as plot metadata until their first write.
  // A copied binding retains that dependency, even if its source was already written at the plot call.
  if(colorError&&Array.from(staticPlotColors).some(dependsOnWrite))throw Error(colorError)
  return {count,constantTints,colorCalls,colorComparisons}
}
