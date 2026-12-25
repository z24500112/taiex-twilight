// Errors TradingView reports before it calculates a bar, in the parts of a
// script the transpiler accepts as written: how many values a tuple has, the
// arguments of the script's own and imported functions, methods, fields and
// history of a constant. The pass reads the linked syntax tree, where the
// functions of the imported libraries stand beside the script's own.
// Evidence: testdata/pine-tv-taiwan-call-errors-20261225.json.
import {annotation,pineTypes,type Infer,type Qualified,type Scope,type Variant} from './pine-overloads'
import {missingOverloads} from './pine-booleans'
import {declarationParameters} from './pine-declaration'

type Node = {type:string; [key:string]:any}
type Locate = (node:Node)=>string|undefined
type Describe = (node:Node,type:Qualified)=>string
// How many values an expression gives: a tuple's types, or one value.
type Shape = (Qualified|undefined)[]|'single'|undefined

const scalars=new Set(['int','float','bool','string','color'])
const collection=/^(?:array|matrix|map)</
const drawings=new Set(['line','label','box','table','polyline','linefill','chart.point','footprint','volume_row'])
const pointFields=new Map([['time','int'],['index','int'],['price','float']])
const tupleBuiltins:Record<string,number>={macd:3,bb:3,kc:3,dmi:3,supertrend:2}
// A built-in's namespace wins over a value of the same name: timeframe.change()
// in a function that has a parameter named timeframe.
const namespaces=new Set(['ta','math','str','color','array','matrix','map','ticker','timeframe','input','request','strategy','syminfo','session',
  'barstate','line','label','box','table','polyline','linefill','chart','log','runtime','footprint','volume_row'])
// ta.* functions whose value is a float whatever they read; the type of ta.change,
// ta.valuewhen and others follows their source.
const floats=new Set(['sma','ema','rma','wma','hma','vwma','swma','alma','rsi','atr','tr','stdev','variance','dev','cci','cmo','cog','mfi','linreg',
  'sar','tsi','wpr','bbw','kcw','correlation','percentrank','obv','accdist','nvi','pvi','pvt','wad','wvad','iii'])
const bools=new Set(['cross','crossover','crossunder','rising','falling'])
const integers=new Set(['barssince','highestbars','lowestbars'])
const valueNamespaces=new Set(['ta','math','str','color','array','matrix','map','ticker','timeframe','input','syminfo'])
const constantNamespaces=new Set(['shape','location','size','position','text','xloc','yloc','extend','display','format','currency',
  'dayofweek','order','scale','adjustment','barmerge','font','hline','plot'])
const constantMembers=new Set(['math.pi','math.e','math.phi','math.rphi','strategy.long','strategy.short','strategy.fixed','strategy.cash',
  'strategy.percent_of_equity','alert.freq_all','alert.freq_once_per_bar','alert.freq_once_per_bar_close','session.regular','session.extended'])
const drawn=new Set(['line','label','box','table','linefill','polyline']), collections=new Set(['array','matrix','map'])
const constructors=new Set(['from'])
const unknownNa='Value with NA type cannot be assigned to a variable that was defined without type keyword'
const notFound=(name:string)=>`Could not find method or method reference '${name}' (CE10271)`

export function validatePineCalls(ast:Node,version:number,infer:Infer,locate:Locate,describe:Describe,builtinMethods:ReadonlySet<string>) {
  if(version!==6)return
  const unsure=new WeakMap<Node,boolean>()
  // The transpiler's table types every other ta.* function as a float.
  function sourced(node:Node):boolean {
    const found=unsure.get(node)
    if(found!==undefined)return found
    const {callee}=node, name=callee?.object?.name==='ta'&&!callee.computed?callee.property.name:undefined
    const own=node.type==='CallExpression'&&name!==undefined&&!floats.has(name)&&!bools.has(name)&&!integers.has(name)
    const result=own||Object.entries(node).some(([key,value])=>!key.startsWith('_')&&key!=='parent'&&key!=='args'&&
      (Array.isArray(value)?value:[value]).some(child=>typeof child?.type==='string'&&sourced(child)))
    unsure.set(node,result)
    return result
  }
  const {byName,fields,declarations,callFrame,callArgs,valueType,bindVariable,bindElements}=
    pineTypes(ast,version,(node,env)=>sourced(node)?undefined:infer(node,env))
  const enums=new Map<string,Set<string>>(), written=new Map<string,string>()
  const reading=new Set<Node>()
  // Read for its declaration alone, a script stands without its libraries: a method may be theirs.
  const unlinked=ast.body.some((node:Node)=>node.type==='ImportDeclaration')
  const called=new Set<string>()
  ;(function calls(node:Node):void {
    if(node.type==='CallExpression'&&node.callee.type==='Identifier')called.add(node.callee.name)
    for(const [key,value] of Object.entries(node))
      if(!key.startsWith('_')&&key!=='parent'&&key!=='args')for(const child of Array.isArray(value)?value:[value])if(typeof child?.type==='string')calls(child)
  })(ast)
  for(const node of ast.body)
    if(node.type==='VariableDeclaration'&&node._enum)
      enums.set(node.declarations[0].id.name,new Set(node.declarations[0].init.properties.map((p:Node)=>p.key.name??p.key.value)))

  function fail(message:string,position:string|undefined):never {
    const [line,column]=position?.split(':')??[]
    throw Object.assign(Error((line&&column?`第 ${line} 行，第 ${column} 欄：`:'')+message),{name:'PineTypeError'})
  }

  // A linked function has its library's path in its name; the script wrote alias.name.
  function spelled(value:Node,type:Qualified) {
    let text=describe(value,type)
    for(const [linked,name] of written)text=text.replaceAll('"'+linked+'"','"'+name+'"')
    return text
  }

  function badArgument(call:string,name:string,value:Node,actual:Qualified,expected:string,code=' (CE10123)'):never {
    const qualifier=value.type==='Literal'&&actual.qual==='const'?'literal':actual.qual
    fail(`Cannot call "${call}" with argument "${name}"="${spelled(value,actual)||String(value.value??'')}". `+
      `An argument of "${qualifier} ${actual.type}" type was used but a "${expected}" is expected.${code}`,locate(value))
  }

  function userFunction(node:Node):Variant|undefined {
    const {callee}=node
    const list=callee.type==='Identifier'?byName.get(callee.name):
      callee.computed?undefined:byName.get(callee.property.name)?.filter(v=>v.node.id.isMethod)
    return list?.length===1?list[0]:undefined
  }

  function joined(shapes:Shape[]):Shape {
    const known=shapes.filter(shape=>shape!==undefined)
    if(known.length!==shapes.length)return
    const tuples=known.filter(shape=>Array.isArray(shape))
    if(!tuples.length)return known.length?'single':undefined
    if(tuples.length!==known.length||tuples.some(t=>t.length!==tuples[0].length))return
    return tuples[0]
  }

  const empty=(node:Node|undefined)=>!node||node.type==='Literal'&&node.value===null||node.type==='Identifier'&&node.name==='na'

  // The shapes of the branches of an if or switch that gives a value.
  function branches(node:Node,scope:Scope):Shape[]|undefined {
    if(node.type==='ConditionalExpression'){
      const list=node.needsIIFE?[last(node.consequentStmts??[],scope),
        node.alternateExpr?shape(node.alternateExpr,scope):node.alternateStmts?.length?last(node.alternateStmts,scope):null]:
        [shape(node.consequent,scope),empty(node.alternate)?null:shape(node.alternate,scope)]
      return list.filter(item=>item!==null) as Shape[]
    }
    if(node.type==='SwitchExpression')
      return node.cases.filter((c:Node)=>!empty(c.consequent)).map((c:Node)=>c.statements?.length?last(c.statements,scope):shape(c.consequent,scope))
    if(node.type==='IfStatement')
      return [node.consequent,node.alternate].filter(Boolean).map((b:Node)=>b.type==='BlockStatement'?last(b.body,scope):shape(b,scope))
  }

  function last(statements:Node[],scope:Scope):Shape {
    const local=new Map(scope), tail=statements.at(-1)
    for(const statement of statements)
      if(statement.type==='VariableDeclaration'&&!statement._enum)for(const d of statement.declarations)bindVariable(d,local)
    if(!tail)return
    if(tail.type==='ReturnStatement')return shape(tail.argument,local)
    if(tail.type==='ExpressionStatement')return shape(tail.expression,local)
    if(tail.type==='VariableDeclaration')return tail.declarations.at(-1).id.type==='Identifier'?'single':undefined
    if(tail.type==='IfStatement')return joined(branches(tail,local)??[undefined])
  }

  function shape(node:Node|undefined,scope:Scope):Shape {
    if(!node)return
    switch(node.type){
      case 'ArrayExpression':return node.elements.map((item:Node)=>valueType(item,scope))
      // The parser's own variable for the value of a loop has no place in the source.
      case 'Identifier':return node._pos?'single':undefined
      case 'Literal':case 'MemberExpression':case 'BinaryExpression':case 'LogicalExpression':case 'UnaryExpression':return 'single'
      case 'ConditionalExpression':case 'SwitchExpression':return joined(branches(node,scope)??[undefined])
      case 'CallExpression':{
        const {callee}=node, variant=userFunction(node)
        if(variant){
          if(variant.node.returnType??variant.node.id.returnType)return 'single'
          if(reading.has(variant.node))return
          const frame=callFrame(variant,callArgs(node),scope)
          if(!frame)return
          reading.add(variant.node)
          try {
            const {body}=variant.node
            return body.type==='BlockStatement'?last(body.body,frame.local):shape(body,frame.local)
          } finally {reading.delete(variant.node)}
        }
        const owner=callee.type==='MemberExpression'&&!callee.computed&&callee.object.type==='Identifier'?callee.object.name:undefined
        if(!owner||scope.has(owner))return
        const name=callee.property.name
        if(owner==='request'&&['security','security_lower_tf'].includes(name))return shape(argument(node,2,'expression'),scope)
        if(owner==='ta'&&Object.hasOwn(tupleBuiltins,name))return Array.from({length:tupleBuiltins[name]},()=>({type:'float',qual:'series' as const}))
        if(owner==='ta'&&name==='vwap')return argument(node,2,'stdev_mult')?
          Array.from({length:3},()=>({type:'float',qual:'series' as const})):'single'
        return valueNamespaces.has(owner)?'single':undefined
      }
    }
  }

  function argument(call:Node,index:number,name:string):Node|undefined {
    const positional=call.arguments[index]
    if(positional&&positional.type!=='ObjectExpression')return positional
    const named=call.arguments.at(-1)
    if(named?.type==='ObjectExpression')return named.properties.find((p:Node)=>(p.key.name??p.key.value)===name)?.value
  }

  const listed=(types:(Qualified|undefined)[],elements?:Node[])=>'['+types.map((type,i)=>type?
    (elements?.[i]?.type==='Literal'&&type.qual==='const'?'literal':type.qual)+' '+type.type:'series float').join(', ')+']'

  function tupleDeclaration(node:Node,scope:Scope) {
    const {init}=node, parts:Shape[]|undefined=init&&branches(init,scope)
    if(parts){
      const sizes=new Set(parts.filter(part=>part!==undefined).map(part=>part==='single'?1:part!.length))
      if(sizes.size>1){
        const known=parts.every(part=>Array.isArray(part)&&part.every(Boolean))
        const elements=(branch:Node|undefined)=>branch?.type==='ArrayExpression'?branch.elements:undefined
        const lists=init.type==='ConditionalExpression'?[elements(init.consequent),elements(init.alternate)]:init.cases?.map((c:Node)=>elements(c.consequent))
        const types=known?' ('+parts.map((part,i)=>listed(part as Qualified[],lists?.[i])).join('; ')+')':''
        fail(`Return type of one of the "if" or "switch" blocks is not compatible with return type of other block(s)${types} (CE10235)`,init._stockStart)
      }
    }
    const right=shape(init,scope), left=node.id.elements.length
    const lists=init?.type==='SwitchExpression'?init.cases.map((c:Node)=>c.consequent):
      init?.type==='CallExpression'&&init.callee.object?.name==='request'?[argument(init,2,'expression')]:[]
    if(lists.length&&Array.isArray(right)&&lists.every((list:Node|undefined)=>list?.type==='ArrayExpression'))
      for(const [i,name] of node.id.elements.entries())
        if(lists.every((list:Node)=>list.elements[i]?.type==='Identifier'&&list.elements[i].name==='na'))fail(`${unknownNa} (CE10097)`,name._pos??node.id._pos)
    if(right==='single')
      fail('Cannot assign a variable to a tuple. The right side must be a function call or structure ("if", "switch", "for", "while") '+
        'returning a tuple with the same number of elements. (CE10172)',node.id._pos)
    if(right&&right.length!==left)
      fail('Syntax error: The quantities of tuple elements on each side of the assignment operator do not match. '+
        `The right side has ${right.length} but the left side has ${left}. (CE10239)`,node.id._pos)
  }

  function userCall(node:Node,scope:Scope) {
    if(node.callee.type!=='Identifier')return
    const name=node.callee.name, list=byName.get(name)
    const alias=node._stockWritten??name
    const start=locate(node.callee)
    const args:Node[]=node.arguments, named:Node[]=args.at(-1)?.type==='ObjectExpression'?args.at(-1)!.properties:[]
    const positional=named.length?args.slice(0,-1):args.filter(a=>a.type!=='ObjectExpression')
    if(!list)return
    if(list.length>1)return
    const {params}=list[0], count=positional.length+named.length
    if(count>params.length)
      fail(`Too many arguments passed into the "${alias}()" function call. Passed ${count} arguments but expected ${params.length}. (CE10115)`,
        locate(positional[0]??named[0]?.value)??start)
    for(const {key} of named)
      if(!params.some(p=>p.name===(key.name??key.value)))
        fail(`The "${alias}" function does not have an argument with the name "${key.name??key.value}" (CE10120)`,key._pos??start)
    const given=(i:number)=>positional[i]??named.find(p=>(p.key.name??p.key.value)===params[i].name)?.value
    for(const [i,parameter] of params.entries())
      if(!parameter.optional&&!given(i))
        fail(`No value assigned to the "${parameter.name}" parameter in ${alias}() (CE10165)`,node._stockDot??start)
    for(const [i,parameter] of params.entries()){
      const value=given(i)
      if(!value)continue
      if(Array.isArray(shape(value,scope)))
        fail(`The "${parameter.name}" parameter of the "${alias}()" function cannot accept a tuple as an argument. Pass a single argument to this parameter. (CE10066)`,start)
      const actual=valueType(value,scope)
      if(!parameter.type||!actual||!scalars.has(parameter.type)||!scalars.has(actual.type))continue
      if(actual.type===parameter.type||actual.type==='int'&&parameter.type==='float')continue
      badArgument(alias,parameter.name,value,actual,(parameter.qual??'series')+' '+parameter.type)
    }
  }

  // A method of a value: the built-in ones belong to collections and drawings,
  // the script's own to the type of their first parameter.
  function method(node:Node,scope:Scope) {
    const {callee}=node
    if(callee.type!=='MemberExpression'||callee.computed||unlinked)return
    const {object}=callee, name=callee.property.name
    if(object.type==='Identifier'&&namespaces.has(object.name))return
    const type=valueType(object,scope)?.type
    if(!type||type==='na')return
    const own=byName.get(name)?.filter(v=>v.node.id.isMethod)??[]
    const takes=own.some(v=>!v.params[0]?.type||v.params[0].type===type)
    if(takes)return
    if(scalars.has(type)){
      const receiver=object.type==='Identifier'?object.name:type==='int'?'integer':type
      fail(notFound(receiver+'.'+name),callee._stockDot??locate(node))
    }
    if(fields.has(type)?name!=='copy'&&!own.length:(collection.test(type)||drawings.has(type))&&!own.length&&!builtinMethods.has(name))
      fail(notFound((object.type==='Identifier'?object.name:type)+'.'+name),callee._stockDot??locate(node))
  }

  function constant(node:Node,scope:Scope) {
    if(node.type==='Literal')return node.value!==null
    if(node.type!=='MemberExpression'||node.computed||node.object.type!=='Identifier'||scope.has(node.object.name))return false
    const owner=node.object.name, name=owner+'.'+node.property.name
    if(enums.has(owner))return true
    if(['color','line','label','box'].includes(owner))return owner==='color'||node.property.name.startsWith('style_')
    return constantNamespaces.has(owner)||constantMembers.has(name)
  }

  function member(node:Node,scope:Scope,callee:boolean) {
    if(node.computed){
      const counter=node.object.type==='Identifier'?scope.get(node.object.name):undefined
      if(counter&&counters.has(counter))fail(`Variable "${node.object.name}" doesn't have history values. (CE10070)`,locate(node.object))
      if(constant(node.object,scope))
        fail('The history-referencing operator can not be used on literals or built-in constants. (CE10167)',node.object._stockGroupStart??locate(node.object))
      // The field of an object with a name: (object[1]).field reads the past. A field of
      // a call's result, chart.point.now(close).price[1], has a history of its own.
      let root=node.object
      while(root.type==='MemberExpression'&&!root.computed)root=root.object
      if(root===node.object||root.type!=='Identifier'||!scope.has(root.name))return
      const owner=valueType(node.object.object,scope)?.type
      if(owner&&(owner==='chart.point'||fields.has(owner)))
        fail('Cannot use the history-referencing operator on fields of user-defined types. Reference the history of the object first by enclosing it '+
          'in parentheses, and then request the field, e.g. "(object[1]).field" instead of "object.field[1]". (CE10290)',node.object._stockGroupStart??locate(node))
      return
    }
    if(callee)return
    const name=node.property.name
    const members=node.object.type==='Identifier'&&!scope.has(node.object.name)?enums.get(node.object.name):undefined
    const type=members?undefined:valueType(node.object,scope)?.type
    const known=members??(type===undefined?undefined:type==='chart.point'?pointFields:fields.get(type))
    if(known&&!known.has(name))fail(`Object has no field ${name} (CE10198)`,locate(node))
  }

  function declaration(node:Node,scope:Scope) {
    const name=node.callee.type==='Identifier'?node.callee.name as keyof typeof declarationParameters:undefined
    if(!name||!Object.hasOwn(declarationParameters,name)||scope.has(name)||byName.has(name))return
    const named=node.arguments.at(-1)
    if(named?.type!=='ObjectExpression')return
    for(const {key} of named.properties)
      if(!(declarationParameters[name] as string[]).includes(key.name??key.value)&&(key.name??key.value)!=='calc_on_every_history_tick')
        fail(`The "${name}" function does not have an argument with the name "${key.name??key.value}" (CE10120)`,key._pos??locate(node))
  }

  // The variables of a loop have a value for each turn, not for each bar.
  const counters=new WeakSet<Qualified>()
  function count(id:Node,scope:Scope) {
    for(const {name} of id.type==='ArrayPattern'?id.elements:[id]){
      const type=scope.get(name)
      if(!type)continue
      const own={...type}
      counters.add(own)
      scope.set(name,own)
    }
  }

  // A drawing's or a collection's function called without the one it works on, or with
  // another value first: label.get_y() stays the namespace's function where a variable
  // is named label.
  function ownerCall(node:Node,scope:Scope) {
    const {callee}=node
    if(callee.type!=='MemberExpression'||callee.computed||callee.object.type!=='Identifier')return
    const owner=callee.object.name, name=callee.property.name, call=owner+'.'+name
    if(!drawn.has(owner)&&!collections.has(owner)||constructors.has(name)||/^new(?:_|$)/.test(name))return
    if(collections.has(owner)&&!builtinMethods.has(name)||drawn.has(owner)&&!/^(?:[gs]et_|delete$|copy$|cell(?:_set_|$)|clear$|merge_cells$)/.test(name))return
    const value=argument(node,0,'id')??argument(node,0,'id1')
    if(!value)fail(`No value assigned to the "id" parameter in ${call}() (CE10165)`,locate(node))
    const actual=valueType(value,scope)
    if(actual&&scalars.has(actual.type))badArgument(call,'id',value,actual,drawn.has(owner)?'series '+owner:owner+'<any>')
  }

  /** What the branches of an if or a switch end with, if each ends with an expression. */
  function ends(node:Node|undefined):Node[]|undefined {
    const all=(list:(Node|undefined)[])=>{const found=list.map(ends);return found.every(Boolean)?found.flat() as Node[]:undefined}
    switch(node?.type){
      case 'ReturnStatement':return ends(node.argument)
      case 'ExpressionStatement':return ends(node.expression)
      case 'BlockStatement':return ends(node.body.at(-1))
      case 'IfStatement':return all([node.consequent,node.alternate].filter(Boolean))
      case 'SwitchExpression':return all(node.cases.map((c:Node)=>c.statements?.at(-1)??c.consequent))
      case 'ConditionalExpression':
        if(node.needsIIFE)return all([node.consequentStmts.at(-1),node.alternateExpr??node.alternateStmts?.at(-1)].filter(Boolean))
        return node._stockIfBlock?all([node.consequent,node.alternate?.value===null?undefined:node.alternate].filter(Boolean)):[node]
      case 'Identifier':case 'ArrayExpression':case 'Literal':case 'BinaryExpression':case 'CallExpression':case 'MemberExpression':
      case 'LogicalExpression':case 'UnaryExpression':return [node!]
    }
  }

  /** A function gives no na, alone or in a tuple: its type would be unknown. One without
      types for its parameters is only read where it is called. */
  function missingValue(node:Node,scope:Scope) {
    const body=node.body.type==='BlockStatement'?node.body.body:[node.body], tail=body.at(-1)
    const value=tail?.type==='ReturnStatement'?tail.argument:tail?.type==='ExpressionStatement'?tail.expression:tail
    if(!value||node.params.some((parameter:Node)=>!annotation((parameter.left??parameter).varType).type)&&!called.has(node.id.name))return
    const lost=(item:Node|undefined)=>item?.type==='Identifier'&&item.name==='na'&&!scope.has('na')
    if(value.type==='ArrayExpression'&&value.elements.some(lost))
      fail(`${unknownNa} (CE10097)`,value._pos??tail._stockStart??locate(value))
    if(lost(value))fail(`The "${node.id.name}()" function cannot return "na". (CE10096)`,locate(value))
    // The last block: every branch gives na, alone or in one place of its tuples.
    const found=ends(value), start=value._stockStart??tail._stockStart??locate(value)
    if(!found?.length)return
    if(found.every(lost))fail(`The "${node.id.name}()" function cannot return "na". (CE10096)`,start)
    if(found.every(item=>item.type==='ArrayExpression')&&found[0].elements.some((_:Node,i:number)=>found.every(item=>lost(item.elements[i]))))
      fail(`${unknownNa} (CE10097)`,start)
  }

  function builtinCall(node:Node,scope:Scope) {
    const {callee}=node
    const name=callee.type==='Identifier'?callee.name:callee.computed||callee.object.type!=='Identifier'||scope.has(callee.object.name)?undefined:
      callee.object.name+'.'+callee.property.name
    if(!name||callee.type==='Identifier'&&(byName.has(name)||scope.has(name)))return
    if(Object.hasOwn(missingOverloads,name)){
      const {argument:parameter,expected}=missingOverloads[name], value=argument(node,0,parameter), actual=valueType(value,scope)
      if(value&&actual&&(actual.type==='bool'||actual.type==='string'&&name==='nz'))
        // A bool that reaches here came through a function or a tuple, which gives a series.
        badArgument(name,parameter,value,actual.type==='bool'?{...actual,qual:'series'}:actual,expected,actual.type==='bool'?'':' (CE10123)')
    }
    if(name==='plot'){
      const value=argument(node,0,'series'), given=shape(value,scope)
      if(value&&Array.isArray(given)){
        const types=listed(given)
        fail(`Cannot call "plot" with argument "series"="${spelled(value,{type:'tuple',qual:'series'}).replace('(series tuple)','('+types+')')}". `+
          `An argument of "${types}" type was used but a "series float" is expected. (CE10123)`,locate(value))
      }
    }
  }

  function visitAll(list:Node[],scope:Scope,checked:boolean) {
    for(const node of list)visit(node,scope,checked)
  }

  function visit(node:Node|undefined|null,scope:Scope,checked:boolean,position?:string,callee=false):void {
    if(!node||typeof node.type!=='string')return
    position=node._stockStart??position
    switch(node.type){
      case 'FunctionDeclaration':{
        declarations.set(node,new Map(scope))
        const local=new Map(scope)
        for(const parameter of node.params){
          const id=parameter.left??parameter, {type,qual}=annotation(id.varType)
          visit(parameter.right,scope,checked,position)
          local.set(id.name,type?{type,qual:qual??'series'}:null)
        }
        // A library's own source is checked when it is read, not in each script that imports it.
        const body=node.body.type==='BlockStatement'?node.body.body:[node.body]
        for(const child of body)visit(child,local,checked&&!node._stockLibrary,position)
        if(checked&&!node._stockLibrary)missingValue(node,local)
        return
      }
      case 'TypeDefinition':
        for(const {defaultValue} of node.fields)
          if(checked&&!node._stockLibrary&&defaultValue?.type==='Identifier'&&scope.has(defaultValue.name))
            fail(`Cannot use "${defaultValue.name}" as the default value of a type's field. The default value cannot be a function, variable or calculation. (CE10132)`,
              locate(defaultValue))
        return
      case 'BlockStatement':
        visitAll(node.body,node._sequence?scope:new Map(scope),checked)
        return
      case 'ForStatement':{
        const local=new Map(scope)
        if(node.isForIn){
          visit(node.init.declarations[0].init,scope,checked,position)
          bindElements(node,local)
          count(node.init.declarations[0].id,local)
          visit(node.body,local,checked,position)
          return
        }
        visit(node.init,local,checked,position)
        count(node.init.declarations[0].id,local)
        for(const child of [node.test,node.update,node.body])visit(child,local,checked,position)
        return
      }
      case 'VariableDeclaration':
        if(node._enum)return
        for(const d of node.declarations){
          visit(d.init,scope,checked,position)
          // The parser gives a written tuple its place; a loop over a collection declares its pair without one.
          if(checked&&d.id.type==='ArrayPattern'&&d.id._pos)tupleDeclaration(d,scope)
          if(checked&&d.id.type==='Identifier'&&d.init&&Array.isArray(shape(d.init,scope)))
            fail(`Invalid assignment. Cannot assign a tuple to a variable "${d.id.name}". (CE10092)`,position)
          // x = na: only a type can tell what the variable holds.
          if(checked&&d.id.type==='Identifier'&&(node._stockStart??d.id._stockFrom??d.id._pos)!==undefined&&d.init&&!annotation(d.varType??d.id.varType).type&&!scope.has('na')&&
            (d.init.type==='Identifier'||d.init._stockIfBlock||d.init.type==='SwitchExpression')&&ends(d.init)?.every(item=>item.type==='Identifier'&&item.name==='na'))
            fail(`${unknownNa} (CE10097)`,node._stockStart??d.id._stockFrom??d.id._pos)
          bindVariable(d,scope)
          // j = i in a loop takes the counter's type, and has a past of its own.
          if(d.id.type==='Identifier'){
            const type=scope.get(d.id.name)
            if(type&&counters.has(type))scope.set(d.id.name,{...type})
          }
        }
        return
      case 'AssignmentExpression':
        visit(node.right,scope,checked,position)
        if(checked&&node.left.type==='Identifier'&&!node._stockLoopResult&&Array.isArray(shape(node.right,scope))){
          const type=scope.get(node.left.name)?.type
          if(type)fail(`Cannot assign a value of the "tuple" type to the "${node.left.name}" variable. The variable is declared with the "${type}" type. (CE10173)`,position)
        }
        if(node.left.type!=='Identifier')visit(node.left,scope,checked,position)
        return
      case 'ConditionalExpression':
        visit(node.test,scope,checked,position)
        if(node.needsIIFE){
          visitAll(node.consequentStmts??[],new Map(scope),checked)
          if(node.alternateExpr)visit(node.alternateExpr,scope,checked,position)
          else visitAll(node.alternateStmts??[],new Map(scope),checked)
        }else{
          visit(node.consequent,scope,checked,position)
          visit(node.alternate,scope,checked,position)
        }
        return
      case 'SwitchExpression':
        visit(node.discriminant,scope,checked,position)
        for(const branch of node.cases){
          visit(branch.test,scope,checked,position)
          if(branch.statements?.length)visitAll(branch.statements,new Map(scope),checked)
          else visit(branch.consequent,scope,checked,position)
        }
        return
      case 'MemberExpression':
        visit(node.object,scope,checked,position)
        if(node.computed)visit(node.property,scope,checked,position)
        if(checked)member(node,scope,callee)
        return
      case 'Property':
        visit(node.value,scope,checked,position)
        return
      case 'CallExpression':
        if(node._stockWritten&&node.callee.type==='Identifier')written.set(node.callee.name,node._stockWritten)
        visit(node.callee,scope,checked,position,true)
        visitAll(node.arguments,scope,checked)
        if(!checked)return
        declaration(node,scope)
        userCall(node,scope)
        method(node,scope)
        ownerCall(node,scope)
        builtinCall(node,scope)
        return
    }
    for(const [key,value] of Object.entries(node)){
      if(key.startsWith('_')||key==='type'||key==='parent'||key==='args')continue
      for(const child of Array.isArray(value)?value:[value])visit(child,scope,checked,position)
    }
  }
  visitAll(ast.body,new Map(),true)
}
