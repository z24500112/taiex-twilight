import {child,functionRules,identifiers,kids,kind,nameOf,requestNames,type LexicalBinding,type Rule} from './pine-legacy-request-budget'

type References={variables:Set<string>; functions:Set<string>; eventRequest:boolean}
type Statement={code:string; position:number; names:string[]; references:References}
type Statements={variables:Map<string,Statement>; functions:Map<string,Statement>}
type Visitor={
  visit(rule:Rule):string
  visitId(rule:Rule):string
  positionalArgs(rule:Rule):Rule[]
  PREFIX:string
  hoisted:Set<string>
  scopes:{mutated:Set<string>; declared:Map<string,unknown>; bound:Set<string>; scopesOf:Map<string,({start:number;stop:number}|null)[]>}
  securityFunctions:Set<string>
  userFunctions:Set<string>
  stockRequestAnalysis?:{references?:Map<Rule,LexicalBinding>}
  stockRequestStatements?:Statements
}

const topLevelRules=new Set(['Stmt','Fun_def_stmt','Global_stmt_content'])

function referencesIn(rule:Rule,compiler:Visitor):References {
  const found:References={variables:new Set(),functions:new Set(),eventRequest:false}
  function walk(node:Rule){
    const type=kind(node)
    if(type==='Fun_head'||type==='Ids_array')return
    if(type==='Id'){
      const name=node.getText(), position=node.start?.tokenIndex
      if(position!==undefined&&!compiler.scopes.scopesOf.get(name)?.some(scope=>
        scope!==null&&scope.start<=position&&position<=scope.stop))found.variables.add(name)
      return
    }
    const hasName=type==='Fun_call'||type==='Kw_arg'||type==='Var_def'||type==='Var_assign'||functionRules.has(type)
    const label=hasName?child(node,'Id'):undefined
    if(type==='Fun_call'&&label){
      const name=label.getText()
      found.functions.add(name)
      if(name!=='security'&&requestNames.has(name))found.eventRequest=true
    }
    for(const part of kids(node))if(part!==label&&!part.symbol)walk(part)
  }
  walk(rule)
  return found
}

export function recordLegacyRequestStatement(compiler:Visitor,statement:Rule,code:string) {
  const statements=compiler.stockRequestStatements
  if(!statements)return code
  let body=statement
  while(topLevelRules.has(kind(body))){
    const next=kids(body).find(part=>!part.symbol)
    if(!next)return code
    body=next
  }
  const type=kind(body), position=body.start?.tokenIndex
  if(position===undefined)return code
  const isFunction=functionRules.has(type)
  const tuple=type==='Var_defs'?child(body,'Ids_array'):undefined
  const names=tuple?identifiers(tuple).map(id=>id.getText()):isFunction||type==='Var_def'?[nameOf(body)]:[]
  if(!names.length||!isFunction&&names.some(name=>compiler.scopes.mutated.has(name)))return code
  const references=referencesIn(body,compiler)
  if(references.eventRequest)return code
  const entry={code,position,names:isFunction?[]:names,references}
  const table=isFunction?statements.functions:statements.variables
  for(const name of names)if(name&&!/^_+$/.test(name))table.set(name,entry)
  return code
}

export function emitLegacyRequestExpression(compiler:Visitor,expression:Rule) {
  const code=compiler.visit(expression), statements=compiler.stockRequestStatements
  if(!statements)return `() => (${code})`
  const {variables,functions}=statements
  const copied=new Set<Statement>()
  function include(entry:Statement|undefined){
    if(!entry||copied.has(entry))return
    copied.add(entry)
    resolve(entry.references)
  }
  function resolve(references:References){
    for(const name of references.variables)include(variables.get(name))
    for(const name of references.functions)include(functions.get(name))
  }
  resolve(referencesIn(expression,compiler))
  if(!copied.size)return `() => (${code})`
  // Reuse the emitter's original statements and history temporaries. They
  // execute inside the secondary context with its own values and call states.
  const dependencies=[...copied].sort((a,b)=>a.position-b.position)
  const hoisted=[...new Set(dependencies.flatMap(entry=>entry.names))].filter(name=>compiler.hoisted.has(name))
  return `() => {\n${hoisted.length?'let '+hoisted.map(name=>compiler.PREFIX+name).join(', ')+';\n':''}`+
    dependencies.map(entry=>entry.code).join(';\n')+`;\nreturn (${code});\n}`
}

const chartPeriods=['period','isintraday','isdaily','isweekly','ismonthly']
const chartProperties=new Set(['ticker','tickerid','syminfo.ticker','syminfo.tickerid',
  ...chartPeriods,...chartPeriods.map(name=>'timeframe.'+name)])
const selectorCalls=new WeakMap<Visitor,Set<Rule>>()

// Only the selector projects names and calls onto the attached chart. The
// same function can still compute an ordinary value in a requested dataset.
function chartSelector(compiler:Visitor,expression:Rule,ancestry=new Set<Rule>()):string|undefined {
  const bindings=compiler.stockRequestAnalysis?.references
  if(!bindings||ancestry.has(expression))return
  const original=compiler.visitId
  const replacements=new Map<Rule,string>(), calls=new Set<Rule>()
  function collect(node:Rule):boolean {
    const type=kind(node)
    if(type==='Call_suffix'||type==='Sqbr_expr'&&child(node,'Arith_expr'))return false
    if(type==='Fun_call'){
      const name=nameOf(node)
      if(requestNames.has(name))return false
      if(compiler.userFunctions.has(name))calls.add(node)
    }
    if(type!=='Id'){
      const label=type==='Fun_call'||type==='Kw_arg'?child(node,'Id'):undefined
      return kids(node).every(part=>part===label||part.symbol||collect(part))
    }
    const binding=bindings?.get(node),name=node.getText()
    if(binding?.parameter!==undefined){
      replacements.set(node,`ctx.stockLegacySelector(${binding.parameter}, () => (${original.call(compiler,node)}))`)
    }else if(binding?.initial&&!compiler.scopes.mutated.has(name)){
      const inherited=chartSelector(compiler,binding.initial,new Set(ancestry).add(expression))
      if(inherited)replacements.set(node,`(${inherited})`)
    }else if(!binding&&chartProperties.has(name)&&!compiler.scopes.declared.has(name)&&!compiler.scopes.bound.has(name)){
      replacements.set(node,`ctx.stockLegacyChartValue(() => (${original.call(compiler,node)}))`)
    }
    return true
  }
  if(!collect(expression)||!replacements.size&&!calls.size)return
  const previous=selectorCalls.get(compiler)
  selectorCalls.set(compiler,calls)
  compiler.visitId=node=>replacements.get(node)??original.call(compiler,node)
  try{return compiler.visit(expression)}
  finally{
    compiler.visitId=original
    if(previous)selectorCalls.set(compiler,previous)
    else selectorCalls.delete(compiler)
  }
}

export function emitLegacyRequestSelector(compiler:Visitor,expression:Rule) {
  const code=compiler.visit(expression),projected=chartSelector(compiler,expression)
  return projected?`(ctx.main ? (${projected}) : (${code}))`:code
}

export function emitLegacySelectorCall(compiler:Visitor,rule:Rule,id:string,callee:string,args:string) {
  if(selectorCalls.get(compiler)?.has(rule))return `ctx.stockLegacyChartCall(${id}, ${JSON.stringify(callee)}, ${callee}${args})`
  const standard=`ctx.call(${id}, ${callee}${args})`
  if(!compiler.securityFunctions.has(nameOf(rule)))return standard
  const actual=child(rule,'Fun_actual_args')
  if(!actual)return standard
  const positional=child(actual,'Pos_args'),keywords=child(actual,'Kw_args')
  const selectors:string[]=[]
  function add(name:string|number,expression:Rule|undefined){
    const projected=expression&&chartSelector(compiler,expression)
    if(projected)selectors.push(`[${JSON.stringify(name)}, () => (${projected})]`)
  }
  if(positional)compiler.positionalArgs(positional).forEach((rule,index)=>add(index,rule))
  if(keywords)for(const kw of kids(keywords).filter(part=>kind(part)==='Kw_arg'))
    add(nameOf(kw),child(kw,'Arith_expr')??child(kw,'Arith_exprs'))
  return selectors.length?`ctx.stockLegacyCallWithSelectors(${id}, ${callee}, [${selectors.join(', ')}]${args})`:standard
}
