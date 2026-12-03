import type {Qualified} from './pine-overloads'

type Node = {type:string; [key:string]:any}
type Diagnostic = {position?:string; message:string}
type Locate = (node:Node)=>string|undefined
type Describe = (node:Node,type:Qualified)=>string
type ValueType = (node:Node|undefined)=>Qualified|undefined
type Argument = (node:Node,index:number,name:string)=>Node|undefined

const primitive = new Set(['int','float','bool','string'])
const unsupportedObjects = new Set(['color','line','linefill','box','label','table','chart.point','polyline','backadjustment','settlement','plot_display','plot_simple_display'])
const logMethods = new Set(['info','warning','error'])
const seriesValues = 'series int/float/bool/string/array<int/float/bool/string>'

function incompatibleValue(type:string, allowMatrix:boolean) {
  if(unsupportedObjects.has(type)||type.startsWith('map<'))return true
  const collection=/^(array|matrix)<(.+)>$/.exec(type)
  return !!collection&&(!primitive.has(collection[2])||collection[1]==='matrix'&&!allowMatrix)
}

export function pineFormatDiagnostics(version:number,locate:Locate,describe:Describe,arg:Argument) {
  const expressions:Diagnostic[]=[], logs:Diagnostic[]=[], cascades:Diagnostic[]=[]
  const unresolved=new WeakSet<Node>()
  const quote=version===5?"'":'"'
  const quoted=(text:string)=>quote+text+quote

  function checkArguments(call:string,key:string,value:Node,actual:Qualified|undefined,expected:string,overloads=false) {
    const qualifier=value.type==='Literal'&&actual?.qual==='const'?'literal':actual?.qual
    const reference=actual&&/^(?:array|matrix|map)</.test(actual.type)
    const supplied=actual?(reference?actual.type:qualifier+' '+actual.type):'unknown'
    const source=actual?(value._stockColorSpelling??describe(value,actual))||String(value.value??''):
      'call '+quoted('str.tostring')+' (unknown)'
    const limit=overloads?`one from ${quoted(expected)} is expected`:`a ${quoted(expected)} is expected.`
    const code=version>=6?(overloads?' (CE10122)':' (CE10123)'):''
    return {position:locate(value)??locate(value.callee?.object??value),
      message:`Cannot call ${quoted(call)} with argument ${quoted(key)}=${quoted(source)}. An argument of ${quoted(supplied)} type was used but ${limit}${code}`}
  }

  function visit(call:Node,typeOf:ValueType) {
    const callee=call.callee
    if(call.type!=='CallExpression'||callee.type!=='MemberExpression'||callee.computed)return
    const name=callee.property.name, owner=callee.object.name
    if(owner==='str'&&name==='tostring'){
      const value=arg(call,0,'value'), type=typeOf(value)
      if(!value||!type||!incompatibleValue(type.type,true))return
      const format=arg(call,1,'format'), pattern=typeOf(format)
      const expected=format&&type.qual!=='series'&&pattern?.qual!=='series'?'simple float':'series float'
      expressions.push(checkArguments('str.tostring','value',value,type,expected))
      unresolved.add(call)
      return
    }
    if(version<6)return
    const isFormat=owner==='str'&&name==='format', isLog=owner==='log'&&logMethods.has(name)
    if(!isFormat&&!isLog)return
    const args:Node[]=call.arguments.filter((value:Node)=>value.type!=='ObjectExpression')
    if(isFormat&&args.length<2&&args.length===call.arguments.length){
      expressions.push({position:locate(callee.object)??locate(callee),message:`Wrong number of args: ${args.length} (CE10118)`})
      return
    }
    if(isLog&&args.length===1){
      const type=typeOf(args[0])
      if(type&&type.type!=='string'&&type.type!=='na')
        logs.push(checkArguments('log.'+name,'message',args[0],type,'series string'))
      return
    }
    const series=isLog||args.some(value=>typeOf(value)?.qual==='series')
    const expected=series?seriesValues:'simple int/float/bool/string'
    const operation=owner+'.'+name
    for(const [index,value] of args.entries()){
      if(index===0)continue
      // A bare na has no type to format: log.info("{0}", na) fails to
      // compile at the call (TradingView: Wrong type name: "na").
      if(isLog&&typeOf(value)?.type==='na'){
        logs.push({position:locate(callee.object)??locate(callee),message:'Wrong type name: '+quoted('na')})
        continue
      }
      if(unresolved.has(value)){
        (isLog?cascades:expressions).push(checkArguments(operation,'arg_'+index,value,undefined,expected,true))
      }else{
        const type=typeOf(value)
        if(type&&incompatibleValue(type.type,false))
          (isLog?logs:expressions).push(checkArguments(operation,'arg_'+index,value,type,expected,true))
      }
    }
  }

  function throwIfAny() {
    // The native compiler checks string expressions first. A broken conversion
    // also reports the unresolved result at its enclosing format argument.
    const active = [...(expressions.length?expressions:logs),...cascades].map(({position,message})=>{
      const [line,column]=position?.split(':').map(Number)??[]
      return {line,column,message}
    }).sort((a,b)=>(a.line??Infinity)-(b.line??Infinity)||(a.column??Infinity)-(b.column??Infinity))
    if(!active.length)return
    const error=Error(active.map(({line,column,message})=>line&&column?`第 ${line} 行，第 ${column} 欄：${message}`:message).join('\n'))
    error.name='PineTypeError'
    throw error
  }

  return {visit,throwIfAny}
}
