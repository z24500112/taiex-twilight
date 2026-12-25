// The linker preserves every Pine overload under the same qualified name.
// Resolve the written call before code generation would give the declarations
// one JavaScript name and let the last definition replace the others.
type Node = {type:string; [key:string]:any}
type Qualifier = 'const'|'input'|'simple'|'series'
export type Qualified = {type:string; qual:Qualifier}
export type Infer = (node:Node, env:{lookup:(name:string)=>Qualified|null|undefined})=>Qualified|undefined
export type Scope = Map<string,Qualified|null>
type Parameter = {name:string; type?:string; qual?:Qualifier; optional:boolean}
export type Variant = {node:Node; name:string; params:Parameter[]}
type Result = Qualified | (Qualified|undefined)[] | undefined

const rank:Record<Qualifier,number>={const:0,input:1,simple:2,series:3}
export const inputTypes:Record<string,string>={int:'int',float:'float',bool:'bool',string:'string',timeframe:'string',
  session:'string',symbol:'string',text_area:'string',time:'int',color:'color',source:'float'}
const numeric=new Set(['int','float'])
const drawingTypes=new Set(['line','label','box','table','polyline','linefill'])
const comparisons=new Set(['==','===','!=','!==','<','<=','>','>=','&&','||','!'])

function joinedScalar(left:Qualified|undefined,right:Qualified|undefined):Qualified|undefined {
  if(!left||!right)return
  const qual=rank[left.qual]>=rank[right.qual]?left.qual:right.qual
  if(left.type===right.type||right.type==='na')return {...left,qual}
  if(left.type==='na')return {...right,qual}
  if(numeric.has(left.type)&&numeric.has(right.type))return {type:'float',qual}
}

function joinedResult(left:Result,right:Result):Result {
  if(Array.isArray(left)){
    if(Array.isArray(right)&&left.length===right.length)return left.map((item,i)=>joinedScalar(item,right[i]))
  }else if(!Array.isArray(right))return joinedScalar(left,right)
}

function children(node:Node):Node[] {
  const result:Node[]=[]
  for(const [key,value] of Object.entries(node)){
    if(key.startsWith('_')||['type','parent','args','consequentStmts','alternateStmts','alternateExpr'].includes(key))continue
    for(const child of Array.isArray(value)?value:[value])if(typeof child?.type==='string')result.push(child)
  }
  return result
}

export function annotation(raw:string|undefined) {
  const match=/^(?:(const|input|simple|series)\s+)?(.+)$/.exec(raw?.trim()??'')
  const qual=match?.[1] as Qualifier|undefined
  const name=match?.[2].replace(/\s+/g,'')
  const type=name?.endsWith('[]')?'array<'+name.slice(0,-2)+'>':name
  return {type,qual}
}

function supplied(variant:Variant,args:Node[]):Map<Parameter,Node>|undefined {
  const bound=new Map<Parameter,Node>()
  for(const [i,argument] of args.entries()){
    if(argument.type==='ObjectExpression'){
      for(const property of argument.properties){
        const parameter=variant.params.find(p=>p.name===(property.key.name??property.key.value))
        if(!parameter||bound.has(parameter))return
        bound.set(parameter,property.value)
      }
    }else{
      const parameter=variant.params[i]
      if(!parameter)return
      bound.set(parameter,argument)
    }
  }
  if(variant.params.every(p=>p.optional||bound.has(p)))return bound
}

// The functions a script declares and the types its expressions have, for the
// passes that read calls: the choice of an overload and pine-calls.ts.
export function pineTypes(ast:Node,version:number,infer:Infer) {
  const byName=new Map<string,Variant[]>()
  const fields=new Map<string,Map<string,string>>()
  for(const node of ast.body){
    if(node.type==='TypeDefinition')fields.set(node.name,new Map(node.fields.map((field:Node)=>[field.name,field.type])))
    if(node.type!=='FunctionDeclaration'||(node.id.isMethod&&version!==6))continue
    const key=node.id.name,list=byName.get(key)??[]
    const params=node.params.map((parameter:Node)=>{
      const id=parameter.left??parameter
      return {name:id.name,...annotation(id.varType),optional:parameter.type==='AssignmentPattern'}
    })
    list.push({node,name:key+'$overload'+(list.length+1),params})
    byName.set(key,list)
  }
  const selected=new WeakMap<Node,Variant>()
  const variants=new Map([...byName.values()].flat().map(v=>[v.node,v]))
  const declarations=new Map<Node,Scope>()
  const inferring=new Set<Variant>()
  const returnTypes=new Map<Variant,Map<string,Result>>()

  function callFrame(variant:Variant,args:Node[],caller:Scope){
    const bound=supplied(variant,args)
    if(!bound)return
    const local=new Map(declarations.get(variant.node))
    const signature:string[]=[]
    for(const [i,p] of variant.params.entries()){
      const arg=bound.get(p)
      const type=p.type?{type:p.type,qual:p.qual??'series'}:arg?valueType(arg,caller):valueType(variant.node.params[i].right,local)
      local.set(p.name,type??null)
      signature.push(type?type.qual+' '+type.type:'?')
    }
    return {local,key:signature.join(',')}
  }

  function callArgs(node:Node):Node[] {
    return node.callee.type==='MemberExpression'?[node.callee.object,...node.arguments]:node.arguments
  }

  function functionResult(variant:Variant,args:Node[],scope:Scope):Result {
    const frame=callFrame(variant,args,scope)
    if(!frame||inferring.has(variant))return
    const cache=returnTypes.get(variant)??new Map<string,Result>()
    if(cache.has(frame.key))return cache.get(frame.key)
    returnTypes.set(variant,cache)
    inferring.add(variant)
    try {
      const result=returned(variant.node.body,frame.local)
      cache.set(frame.key,result)
      return result
    }finally{inferring.delete(variant)}
  }

  function returned(node:Node|undefined,scope:Scope):Result {
    if(!node)return
    if(node.type==='ReturnStatement')return expressionType(node.argument,scope)
    if(node.type==='IfStatement')return joinedResult(returned(node.consequent,new Map(scope)),
      node.alternate?returned(node.alternate,new Map(scope)):{type:'na',qual:'series'})
    if(node.type==='BlockStatement'){
      for(const statement of node.body){
        if(statement.type==='VariableDeclaration')for(const d of statement.declarations)bindVariable(d,scope)
      }
      return returned(node.body.at(-1),scope)
    }
  }

  function valueType(node:Node|undefined,scope:Scope):Qualified|undefined {
    const result=expressionType(node,scope)
    return Array.isArray(result)?undefined:result
  }

  function expressionType(node:Node|undefined,scope:Scope):Result {
    if(!node)return
    if(version===6&&node.type==='ArrayExpression')return node.elements.map((item:Node)=>valueType(item,scope))
    if(version===6&&node.type==='SwitchExpression'){
      const types:Result[]=node.cases.map((c:Node)=>expressionType(c.consequent,scope))
      if(types.length)return types.reduce(joinedResult)
    }
    // Let the existing qualifier rules type the operation after resolving its
    // operands. They cannot see a user function's result inside an operand.
    if(version===6&&['BinaryExpression','LogicalExpression','UnaryExpression','ConditionalExpression'].includes(node.type)){
      const slots=node.type==='UnaryExpression'?['argument']:node.type==='ConditionalExpression'?['test','consequent','alternate']:['left','right']
      const operands=new Map<string,Qualified|null>()
      const operation={...node}
      for(const slot of slots){
        operands.set(slot,valueType(node[slot],scope)??null)
        operation[slot]={type:'Identifier',name:slot}
      }
      const type=infer(operation,{lookup:name=>operands.get(name)})
      if(type)return node.operator==='/'&&type.type==='int'?{...type,type:'float'}:type
      // The return type of a comparison is known even when an operand is
      // produced by a built-in for which the qualifier table has no entry.
      if(comparisons.has(node.operator))return {type:'bool',qual:'series'}
    }
    if(node.type==='CallExpression'){
      const {callee}=node
      const method=callee.property?.name,receiver=callee.object?.name
      if(receiver==='timeframe'&&method==='change')return {type:'bool',qual:'series'}
      if(receiver==='input'&&Object.hasOwn(inputTypes,method))
        return {type:inputTypes[method],qual:method==='source'?'series':'input'}
      if(version===6&&receiver==='str'&&method==='length'){
        const arg=node.arguments[0]
        const value=arg?.type==='ObjectExpression'?arg.properties[0]?.value:arg
        return {type:'int',qual:valueType(value,scope)?.qual??'series'}
      }
      if(callee.type==='Identifier'&&['time','time_close'].includes(callee.name))return {type:'int',qual:'series'}
      if(method==='new'&&fields.has(receiver))return {type:receiver,qual:'series'}
      if(version===6 && receiver==='array' && !scope.has(receiver) && method==='from'){
        const elements:(Qualified|undefined)[]=node.arguments.map((arg:Node)=>valueType(arg,scope))
        const item=elements.length?elements.reduce(joinedScalar):undefined
        if(item)return {type:'array<'+item.type+'>',qual:'series'}
      }
      if(version===6 && (receiver==='array'||receiver==='matrix') && !scope.has(receiver) && method?.startsWith('new_'))
        return {type:receiver+'<'+method.slice(4)+'>',qual:'series'}
      if(version===6 && receiver==='map' && !scope.has(receiver) && method==='new' && node._stockMapTypes)
        return {type:'map<'+node._stockMapTypes+'>',qual:'series'}
      // A drawing's constructor gives its type, so a user method sharing a
      // built-in drawing method's name (method get_price(Sample self, ...))
      // does not take a line receiver: line.get_price applies, as on
      // TradingView (testdata/pine-tv-taiwan-runtime-locations-20261126.json).
      if(version===6 && drawingTypes.has(receiver) && !scope.has(receiver) && (method==='new'||method==='copy'))
        return {type:receiver,qual:'series'}
      if(version===6 && method==='copy' && callee.type==='MemberExpression' && !callee.computed){
        const owner=valueType(callee.object,scope)
        if(owner&&drawingTypes.has(owner.type))return {type:owner.type,qual:'series'}
      }
      if(version===6 && callee.object?.type==='MemberExpression' && !callee.object.computed &&
         callee.object.object?.name==='chart' && callee.object.property?.name==='point' && !scope.has('chart') &&
         ['new','from_index','from_time','now','copy'].includes(method))
        return {type:'chart.point',qual:'series'}
      const defs=byName.get(callee.name)
      const variant=selected.get(node)??defs?.at(-1)
      if(variant){
        const declared=annotation(variant.node.returnType??variant.node.id.returnType)
        if(declared.type)return {type:declared.type,qual:declared.qual??'series'}
        if(version===6&&(selected.has(node)||defs?.length===1))return functionResult(variant,callArgs(node),scope)
      }
      if(version===6&&callee.type==='Identifier'&&['int','float','bool','string','color'].includes(callee.name)){
        return {type:callee.name,qual:valueType(node.arguments[0],scope)?.qual??'series'}
      }
    }
    if(node.type==='MemberExpression'&&!node.computed){
      const owner=valueType(node.object,scope)
      const field=owner&&fields.get(owner.type)?.get(node.property.name)
      if(field)return {type:annotation(field).type??field,qual:'series'}
    }
    if(node.type==='MemberExpression'&&node.computed){
      const owner=valueType(node.object,scope)
      if(owner)return {...owner,qual:'series'}
    }
    const known=infer(node,{lookup:name=>scope.get(name)})
    if(known&&node.type==='BinaryExpression'&&node.operator==='/'&&version>=6&&known.type==='int')
      return {...known,type:'float'}
    return known
  }

  function bindVariable(node:Node,scope:Scope){
    const declared=annotation(node.varType??node.id.varType)
    const result=expressionType(node.init,scope)
    if(node.id.type==='Identifier'){
      const type=Array.isArray(result)?undefined:result
      scope.set(node.id.name,declared.type?{type:declared.type,qual:declared.qual??type?.qual??'series'}:type??null)
    }else for(const [i,id] of (node.id.elements??[]).entries()){
      if(id?.type==='Identifier')scope.set(id.name,Array.isArray(result)?result[i]??null:null)
    }
  }

  // The variables of a for...in loop are declared with the collection as their
  // value: they are its elements, and before them the index.
  function bindElements(node:Node,scope:Scope){
    const {id,init}=node.init.declarations[0]
    const [,kind,types]=/^(array|matrix|map)<(.+)>$/.exec(valueType(init,scope)?.type??'')??[]
    const series=(type:string|undefined):Qualified|null=>type?{type,qual:'series'}:null
    // A map gives its pairs, a matrix its rows.
    const [key,value]=kind==='map'?types.split(',').map(t=>t.trim()):[kind&&'int',kind==='matrix'?`array<${types}>`:types]
    if(id.type==='Identifier')scope.set(id.name,series(value))
    else for(const [i,part] of id.elements.entries())if(part)scope.set(part.name,series(i===0?key:value))
  }

  return {byName,fields,selected,variants,declarations,callFrame,callArgs,valueType,bindVariable,bindElements}
}

export function resolvePineOverloads(ast:Node,version:number,infer:Infer,builtinMethods:ReadonlySet<string>) {
  const {byName,selected,variants,declarations,callFrame,callArgs,valueType,bindVariable,bindElements}=pineTypes(ast,version,infer)
  // A single user method can also overload a built-in. Give its declaration a
  // separate name so calls matching only the built-in still reach that method.
  const groups=new Map([...byName].filter(([name,list])=>list.length>1||list[0].node.id.isMethod&&builtinMethods.has(name)))
  if(!groups.size)return
  const specializations=new Map<Variant,Map<string,Variant>>()

  // Only untyped functions whose bodies reach an overloaded call need
  // separate compiled bodies. Each written call still owns its Pine history.
  const references=new Map<Variant,Set<string>>()
  for(const variant of variants.values()){
    if(version!==6||!variant.params.some(p=>!p.type))continue
    const names=new Set<string>()
    function collect(node:Node){
      if(node.type==='CallExpression')names.add(node.callee.name??node.callee.property?.name)
      for(const child of children(node))collect(child)
    }
    collect(variant.node.body)
    references.set(variant,names)
  }
  const typedCalls=new Set(groups.keys())
  for(let previous=-1;previous!==specializations.size;){
    previous=specializations.size
    for(const [variant,names] of references){
      if(!specializations.has(variant)&&[...names].some(name=>typedCalls.has(name))){
        specializations.set(variant,new Map())
        typedCalls.add(variant.node.id.name)
      }
    }
  }

  function choose(call:Node,candidates:Variant[],scope:Scope,owner?:Node):Variant|undefined {
    const current=candidates.findIndex(variant=>variant.node===owner)
    const matching:{variant:Variant; casts:number; unknown:number}[]=[]
    const argumentsList=callArgs(call)
    for(const variant of current<0?candidates:candidates.slice(0,current)){
      if(call._stockImportedFunction&&!variant.node.exported)continue
      const args=supplied(variant,argumentsList)
      if(!args)continue
      let valid=true,casts=0,unknown=0
      for(const [parameter,argument] of args){
        const actual=valueType(argument,scope)
        if(!actual||!parameter.type){unknown++;continue}
        if(parameter.qual&&rank[actual.qual]>rank[parameter.qual]){valid=false;break}
        if(actual.type===parameter.type)continue
        if(actual.type==='int'&&parameter.type==='float')casts++
        else if(version===5&&parameter.type==='bool'&&numeric.has(actual.type))casts+=2
        else{valid=false;break}
      }
      if(valid)matching.push({variant,casts,unknown})
    }
    matching.sort((a,b)=>a.casts-b.casts||a.unknown-b.unknown)
    const member=call.callee.property?.name
    if(!matching.length && member && builtinMethods.has(member))return
    const name=(member??call.callee.name).split('$').at(-1)
    if(!matching.length)throw Error('函式 '+name+'() 的引數無法對應任何覆載')
    if(matching[1]?.casts===matching[0].casts&&matching[1].unknown===matching[0].unknown)
      throw Error('無法判定函式 '+name+'() 的覆載')
    return matching[0].variant
  }

  function visit(node:Node|undefined,scope:Scope,owner?:Node) {
    if(!node)return
    switch(node.type){
      case 'FunctionDeclaration':{
        declarations.set(node,new Map(scope))
        const variant=variants.get(node)
        if(variant&&specializations.has(variant))return
        const local=new Map(scope)
        for(const parameter of node.params){
          const id=parameter.left??parameter
          const declared=annotation(id.varType)
          visit(parameter.right,scope,owner)
          local.set(id.name,declared.type?{type:declared.type,qual:declared.qual??'series'}:null)
        }
        visit(node.body,local,node)
        return
      }
      case 'BlockStatement':{
        const local=node._sequence?scope:new Map(scope)
        for(const statement of node.body)visit(statement,local,owner)
        return
      }
      case 'ForStatement':{
        const local=new Map(scope)
        if(node.isForIn){
          visit(node.init.declarations[0].init,scope,owner)
          bindElements(node,local)
          visit(node.body,local,owner)
          return
        }
        for(const statement of [node.init,node.test,node.update,node.body])visit(statement,local,owner)
        return
      }
      case 'VariableDeclarator':{
        visit(node.init,scope,owner)
        bindVariable(node,scope)
        return
      }
      case 'CallExpression':{
        visit(node.callee.object,scope,owner)
        for(const argument of node.arguments)visit(argument,scope,owner)
        const member=node.callee.type==='MemberExpression'&&!node.callee.computed
        const name=member?node.callee.property.name:node.callee.name
        const defs=byName.get(name)
        if(defs){
          const receiver=node.callee.object
          if(member && receiver.type==='Identifier'&&!scope.has(receiver.name)&&!valueType(receiver,scope))return
          const candidates=member?defs.filter(v=>v.node.id.isMethod):defs
          if(!candidates.length)return
          const variant=groups.has(name)?choose(node,candidates,scope,owner):candidates[0]
          if(!variant)return
          // Bind the receiver exactly once as the first argument. This also
          // preserves the named/default argument layout for bare method calls.
          if(member && (groups.has(name)||specializations.has(variant))){
            node.arguments=callArgs(node)
            node.callee={type:'Identifier',name}
          }
          const instances=specializations.get(variant)
          if(instances){
            const frame=callFrame(variant,node.arguments,scope)
            if(!frame)throw Error('函式 '+node.callee.name+'() 的引數無法對應參數')
            let instance=instances.get(frame.key)
            if(!instance){
              const body=structuredClone(variant.node)
              body.id.name=variant.name+'$type'+(instances.size+1)
              instance={...variant,node:body,name:body.id.name}
              instances.set(frame.key,instance)
              declarations.set(body,declarations.get(variant.node)??new Map())
              visit(body.body,frame.local,variant.node)
            }
            selected.set(node,instance)
            node.callee.name=instance.name
          }else{
            selected.set(node,variant)
            if(groups.has(name))node.callee.name=variant.name
          }
        }
        return
      }
    }
    for(const child of children(node))visit(child,scope,owner)
  }
  visit(ast,new Map())
  for(const variants of groups.values())for(const variant of variants)variant.node.id.name=variant.name
  if(specializations.size)ast.body=ast.body.flatMap((node:Node)=>{
    const variant=variants.get(node), instances=variant&&specializations.get(variant)
    return instances?.size?[...instances.values()].map(v=>v.node):[node]
  })
}
