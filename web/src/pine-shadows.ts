// A script can give a variable the name of a built-in one. Pine keeps both: the
// built-in outside the variable's scope, the variable inside. The transpiler has
// one JavaScript name for the two and drops the built-in once any scope declares
// it, so the script's variable gets a name of its own here.
type Node = {type:string; [key:string]:any}
type Locate = (node:Node)=>string|undefined
type Declaration = {names:Node[]; library:boolean; parameter:boolean}
type Scope = {names:Map<string,Declaration>; parent?:Scope; own?:boolean}

export const builtinVariables=new Set(['open','high','low','close','volume','bid','ask','hl2','hlc3','ohlc4','hlcc4',
  'bar_index','last_bar_index','last_bar_time','time','time_close','time_tradingday','timenow',
  'year','month','weekofyear','dayofmonth','dayofweek','hour','minute','second'])

export function markPineLibrary(ast:Node) {
  for(const node of ast.body)node._stockLibrary=true
}

export function resolvePineShadows(ast:Node,version:number,locate:Locate) {
  const declarations:[string,Declaration][]=[]
  // Built-in variables read so far by the script itself, and by anyone.
  const read=new Set<string>(), builtin=new Set<string>()
  const seen=new WeakSet<Node>()

  // A var in a block, and any variable in a loop over a collection, shares the JavaScript
  // name of an outer variable: it gets one of its own.
  const inner:[string,Declaration][]=[]
  function hides(name:string,scope:Scope) {
    for(let at=scope.parent;at;at=at.parent)if(at.names.has(name))return true
    return false
  }
  const looped=(scope:Scope|undefined):boolean=>!!scope&&(scope.own===true||looped(scope.parent))

  function declare(id:Node|undefined,scope:Scope,library:boolean,parameter=false,kept=false) {
    if(!id)return
    if(id.type==='ArrayPattern'){
      for(const item of id.elements)declare(item,scope,library,parameter,kept)
      return
    }
    // A block with a value holds its last statement twice.
    if(id.type!=='Identifier'||seen.has(id))return
    seen.add(id)
    if(version===6&&!parameter&&!library&&read.has(id.name)){
      const [line,column]=locate(id)?.split(':')??[]
      throw Object.assign(Error((line&&column?`第 ${line} 行，第 ${column} 欄：`:'')+
        `Cannot shadow the built-in variable "${id.name}" because it has already been used as a built-in. (CE10190)`),{name:'PineTypeError'})
    }
    const declaration={names:[id],library,parameter}
    if(!parameter&&(kept||looped(scope))&&hides(id.name,scope))inner.push([id.name,declaration])
    scope.names.set(id.name,declaration)
    if(builtinVariables.has(id.name))declarations.push([id.name,declaration])
  }

  function block(body:Node[],parent:Scope,library:boolean) {
    const scope:Scope={names:new Map(),parent}
    for(const node of body)visit(node,scope,library)
  }

  function visit(node:Node|undefined|null,scope:Scope,library:boolean):void {
    if(!node||typeof node.type!=='string')return
    if(node.type==='Identifier'){
      if(seen.has(node))return
      seen.add(node)
      for(let at:Scope|undefined=scope;at;at=at.parent){
        const declaration=at.names.get(node.name)
        if(declaration){declaration.names.push(node);return}
      }
      if(builtinVariables.has(node.name)){
        builtin.add(node.name)
        if(!library)read.add(node.name)
      }
      return
    }
    switch(node.type){
      case 'FunctionDeclaration':{
        // A library's function reads the built-in even if the script that
        // imports it has a variable of that name.
        library||=node._stockLibrary===true
        const local:Scope={names:new Map(),parent:node._stockLibrary?undefined:scope}
        for(const parameter of node.params){
          if(parameter.type==='AssignmentPattern')visit(parameter.right,local,library)
          declare(parameter.left??parameter,local,library,true)
        }
        block(node.body.type==='BlockStatement'?node.body.body:[node.body],local,library)
        return
      }
      case 'BlockStatement':
        if(node._sequence)for(const child of node.body)visit(child,scope,library)
        else block(node.body,scope,library)
        return
      case 'VariableDeclaration':
        for(const declarator of node.declarations){
          visit(declarator.init,scope,library)
          declare(declarator.id,scope,library,false,node.kind==='var'||node.kind==='varip')
        }
        return
      case 'ForStatement':{
        const local:Scope={names:new Map(),parent:scope,own:node.isForIn===true}
        for(const child of [node.init,node.test,node.update,node.body])visit(child,local,library)
        return
      }
      case 'ConditionalExpression':
        visit(node.test,scope,library)
        if(node.needsIIFE){
          block(node.consequentStmts??[],scope,library)
          if(node.alternateExpr)visit(node.alternateExpr,scope,library)
          else block(node.alternateStmts??[],scope,library)
        }
        visit(node.consequent,scope,library)
        visit(node.alternate,scope,library)
        return
      case 'SwitchExpression':
        visit(node.discriminant,scope,library)
        for(const branch of node.cases){
          visit(branch.test,scope,library)
          if(branch.statements?.length)block(branch.statements,scope,library)
          visit(branch.consequent,scope,library)
        }
        return
      case 'MemberExpression':
        // dayofweek.monday is the constant wherever a variable has that name.
        if(!node.computed&&node.object.type==='Identifier'&&node.object.name==='dayofweek')builtin.add('dayofweek')
        else visit(node.object,scope,library)
        if(node.computed)visit(node.property,scope,library)
        return
      case 'CallExpression':
        // time("D") and year(time) call the function, not the variable.
        if(node.callee.type==='Identifier'&&builtinVariables.has(node.callee.name))builtin.add(node.callee.name)
        else visit(node.callee,scope,library)
        for(const argument of node.arguments)visit(argument,scope,library)
        return
      case 'Property':
        if(node.computed)visit(node.key,scope,library)
        visit(node.value,scope,library)
        return
    }
    for(const [key,value] of Object.entries(node)){
      if(key.startsWith('_')||key==='type'||key==='parent'||key==='args')continue
      for(const child of Array.isArray(value)?value:[value])visit(child,scope,library)
    }
  }

  const script:Scope={names:new Map()}
  for(const node of ast.body)visit(node,script,node._stockLibrary===true)
  for(const [name,declaration] of declarations)
    if(!declaration.parameter&&builtin.has(name))
      for(const id of declaration.names)id.name=name+'$own'
  for(const [i,[name,declaration]] of inner.entries())for(const id of declaration.names)id.name=name+'$'+(i+1)
}
