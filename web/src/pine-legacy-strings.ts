import {child,kids,kind,type LexicalBinding,type Rule} from './pine-legacy-request-budget'

type LegacyCompiler = {
  version:number
  registry:Record<string,{is_value?:boolean}|undefined>
  stockRequestAnalysis?:{references?:Map<Rule,LexicalBinding>;reassigned?:Set<Rule>}
  err(rule:Rule,message:string):Error
}
type Operand = 'single'|'double'|'commission'|'integer'|'const integer'

// The first three compilers preserve the delimiter of a folded string literal
// for equality. Currency constants and constant concatenations use single
// quotes. Input values and function results use ordinary runtime comparison.
function foldedOperand(rule:Rule,compiler:LegacyCompiler,cache:Map<Rule,Operand|undefined>):Operand|undefined {
  if(cache.has(rule))return cache.get(rule)
  cache.set(rule,undefined)
  const type=kind(rule),text=rule.getText()
  let form:Operand|undefined
  if(type==='Literal'){
    if(text.startsWith('"'))form='double'
    else if(text.startsWith("'"))form='single'
    else if(/^\d+$/.test(text))form='integer'
  }else if(type==='Id'){
    const binding=compiler.stockRequestAnalysis?.references?.get(rule)
    if(binding?.initial&&binding.declaration&&!compiler.stockRequestAnalysis?.reassigned?.has(binding.declaration)){
      form=foldedOperand(binding.initial,compiler,cache)
      if(form==='integer')form='const integer'
    }else if(!binding&&compiler.registry[text]?.is_value){
      if(text.startsWith('currency.')||text.startsWith('strategy.direction.')||text.startsWith('strategy.oca.')||
        ['strategy.fixed','strategy.cash','strategy.percent_of_equity'].includes(text))form='single'
      else if(text.startsWith('strategy.commission.'))form='commission'
    }
  }else if(type!=='Fun_call'){
    const parts=kids(rule).filter(n=>!n.symbol)
    if(type==='Ternary_expr'&&parts.length===3){
      const condition=parts[0].getText()
      if(condition==='true'||condition==='false')form=foldedOperand(parts[condition==='true'?1:2],compiler,cache)
    }else if(type==='Add_expr'&&parts.length>1){
      if(kids(rule).filter(n=>n.symbol).every(n=>n.getText()==='+')&&
        parts.every(n=>isString(foldedOperand(n,compiler,cache))))form='single'
    }else if(parts.length===1&&kids(rule).every(n=>!n.symbol||['(',')'].includes(n.getText()))){
      form=foldedOperand(parts[0],compiler,cache)
    }
  }
  cache.set(rule,form)
  return form
}
function isString(form:Operand|undefined){return form==='double'||form==='single'||form==='commission'}

export function foldedLegacyStringEquality(compiler:LegacyCompiler,rule:Rule):string|undefined {
  if(compiler.version>3)return
  const parts=kids(rule).filter(n=>kind(n)==='Cmp_expr')
  if(parts.length!==2)return
  const operator=kids(rule).find(n=>n.symbol)?.getText()
  const cache=new Map<Rule,Operand|undefined>()
  const left=foldedOperand(parts[0],compiler,cache),right=foldedOperand(parts[1],compiler,cache)
  if(isString(left)&&isString(right)&&left!==right)return String(operator==='!=')
  if(compiler.version===3&&operator==='=='&&((isString(left)&&right==='integer')||(left==='integer'&&isString(right)))){
    const describe=(node:Rule,form:Operand|undefined)=>form==='integer'?'literal integer':
      /^["']/.test(node.getText())?'literal string':'const string'
    const args=describe(parts[0],left)+', '+describe(parts[1],right)
    const overloads=['string','float','bool','const string','const float','const bool','series[color]','series[bool]','series[integer]','series']
      .map(t=>'==('+t+', '+t+') => '+(t.startsWith('const ')?'const bool':t.startsWith('series')?'series[bool]':'bool')+';')
    throw compiler.err(rule,'Cannot call `operator ==` with arguments ('+args+'); available overloads: '+overloads.join(' '))
  }
}

export function legacyStringBranchDiagnostic(literals=false){
  const signatures=[
    ...['bool','integer','float','color','series','series[integer]','series[color]','string'].map(t=>['bool',t,t]),
    ...['bool','integer','float','string','color'].map(t=>['const bool','const '+t,'const '+t]),
    ...[['bool','series[bool]'],['integer','series[integer]'],['float','series'],['color','series[color]'],
      ['series[integer]','series[integer]'],['series[color]','series[color]'],['series[bool]','series[bool]'],['series','series']]
      .map(([t,result])=>['series[bool]',t,result]),
  ]
  const branch=literals?'literal string':'const string'
  return 'Cannot call `operator ?:` with arguments (series[bool], '+branch+', '+branch+'); available overloads: '+
    signatures.map(([condition,branch,result])=>'?:('+condition+', '+branch+', '+branch+') => '+result+';').join(' ')
}

export function legacyLiteralStringBranch(version:number,line:number){
  let message=legacyStringBranchDiagnostic(true)
  if(version<3){
    const signatures:string[]=[]
    for(const condition of ['bool','series__bool','float','series']){
      const series=condition.startsWith('series')
      for(const type of ['integer','float','series','series__color','bool',...(series?[]:['string'])]){
        const result=series?({integer:'series__integer',float:'series',bool:'series__bool'}[type]??type):type
        signatures.push('?:('+condition+', '+type+', '+type+') => '+result+';')
      }
    }
    message=(version===1?'Error: ':'')+'Cannot call `operator ?:` with arguments (series__bool, literal__string, literal__string); available overloads: '+signatures.join(' ')
  }
  return Object.assign(Error(message),{pine:{line:version===1?1:line,col:0}})
}
