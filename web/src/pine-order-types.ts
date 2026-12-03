// Runs on the linked Pine AST before JavaScript generation erases enum types.
type PineNode = {type?:string; [name:string]:any}
type Bindings = Map<string,string|undefined>
const orderFunctions=new Set(['entry','order','exit','close','close_all','cancel','cancel_all'])
const positionalWhen=new Map([['close',1],['close_all',0],['cancel',1],['cancel_all',0]])
const direction='strategy_direction'

function expressionType(node:PineNode|undefined,names:Bindings):string|undefined {
  if(!node)return
  if(node.type==='Literal' && node.value!=null)return typeof node.value
  if(node.type==='Identifier')return names.get(node.name)
  if(node.type==='MemberExpression' && !node.computed && node.object?.type==='Identifier' && node.object.name==='strategy'
    && ['long','short'].includes(node.property?.name))return direction
  if(node.type==='ConditionalExpression'){
    const yes=expressionType(node.consequent,names),no=expressionType(node.alternate,names)
    if(yes===no)return yes
  }
  if(node.type==='BinaryExpression' && ['==','!=','>','>=','<','<=','and','or','&&','||'].includes(node.operator))return 'bool'
}

export function validatePineOrderTypes(ast:PineNode,version:number) {
  function rejectDirection(value:PineNode|undefined,names:Bindings,where:string){
    if(expressionType(value,names)===direction)throw Error(where+' 不接受策略方向常數 (strategy_direction)')
  }
  function visit(node:PineNode,names:Bindings,local=false){
    if(!node||typeof node!=='object')return
    if(Array.isArray(node)){for(const item of node)visit(item,names,local);return}
    if(node.type==='BlockStatement'){visit(node.body,new Map(names),true);return}
    if(node.type==='ForStatement'){
      const scope=new Map(names)
      for(const child of [node.init,node.test,node.update,node.body])visit(child,scope,true)
      return
    }
    if(node.type==='FunctionDeclaration'){
      const scope=new Map(names)
      for(const parameter of node.params??[]){
        const id=parameter.left??parameter
        scope.set(id.name,id.varType)
      }
      visit(node.body,scope,true)
      return
    }
    if(node.type==='VariableDeclarator'){
      visit(node.init,names,local)
      const declared=node.varType??node.id?.varType
      if(declared && declared!==direction)rejectDirection(node.init,names,declared+' 變數')
      if(node.id?.type==='Identifier')names.set(node.id.name,declared??expressionType(node.init,names))
      return
    }
    if(node.type==='AssignmentExpression' && node.left?.type==='Identifier'){
      const type=names.get(node.left.name)
      if(type && type!==direction)rejectDirection(node.right,names,'變數 '+node.left.name)
    }
    if(['IfStatement','WhileStatement','ConditionalExpression'].includes(node.type??''))rejectDirection(node.test,names,'條件')
    if(local&&node.type==='CallExpression'){
      const method=node.callee, owner=method?.object
      if(method?.type==='MemberExpression'&&!method.computed&&owner?.type==='MemberExpression'&&!owner.computed&&
        owner.object?.name==='strategy'&&owner.property?.name==='risk')
        throw Error('Cannot use "strategy.risk.'+method.property.name+'" in local scope')
    }
    if(node.type==='CallExpression' && node.callee?.type==='MemberExpression' && !node.callee.computed && node.callee.object?.type==='Identifier'
      && node.callee.object.name==='strategy' && orderFunctions.has(node.callee.property?.name)){
      const method=node.callee.property.name
      const args=node.arguments??[],last=args.at(-1)
      const properties:PineNode[]=last?.type==='ObjectExpression'?last.properties:[]
      const named=(name:string)=>properties.find(p=>p.key?.name===name)?.value
      const positional=(index:number)=>args[index]?.type==='ObjectExpression'?undefined:args[index]
      const when=named('when')
      if(version>=6 && when)throw Error('Pine v6 的 strategy.'+method+'() 不接受 when 參數')
      rejectDirection(when,names,'when')
      const whenIndex=positionalWhen.get(method)
      if(whenIndex!==undefined){
        const argument=positional(whenIndex)
        const type=expressionType(argument,names)
        if(version>=6 && type && ['bool','boolean','number','int','float',direction].includes(type))
          throw Error('Pine v6 的 strategy.'+method+'() 不接受位置 when 參數')
        if(version===5)rejectDirection(argument,names,'strategy.'+method+'() 的 when')
      }
      if(method==='entry'||method==='order'){
        const value=expressionType(named('direction')??positional(1),names)
        if(value && value!==direction)throw Error('strategy.'+method+'() 的 direction 需要 strategy.long 或 strategy.short')
      }
    }
    for(const [key,child] of Object.entries(node)){
      if(!key.startsWith('_') && child && typeof child==='object')visit(child,names,local)
    }
  }
  visit(ast,new Map())
}
