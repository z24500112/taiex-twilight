// The transpiler writes `x = if …` out as statements, and every other block with a
// value (a switch, a loop, any of them behind := or in a tuple) as a function called in
// place. There a `var` is an ordinary JavaScript variable and the past of a variable is
// lost. Every block with a value is written out here, as are the other shapes below which
// it lowers wrongly in one place only. The rules are TradingView's, tried 2026-12-25.
type Node = {type:string; [key:string]:any}
type Give = (value:Node)=>Node[]

const collectionReads=new Set(['get','first','last','pop','shift','remove','size','sum','avg','max','min','copy','slice','indexof','includes','contains'])
const drawings=new Set(['line','label','box','table','polyline','linefill'])
/** What a function reads when only its other arguments are given, by name. */
const defaultSources:Record<string,string>={highest:'high',highestbars:'high',pivothigh:'high',lowest:'low',lowestbars:'low',pivotlow:'low'}
const namespaces=new Set(['math','ta','str','color','array','matrix','map'])
const boxSetters:Record<string,string[]>={set_lefttop:['left','top'],set_rightbottom:['right','bottom'],set_xloc:['left','right','xloc']}
/** Built-in values that are read through a function in the runtime. */
const accessors=/^(ta|math|strategy)$/, texts=new Set(['position_entry_name','account_currency'])

const id=(name:string):Node=>({type:'Identifier',name})
const na=()=>id('na')
const literal=(value:unknown):Node=>({type:'Literal',value})
const statement=(expression:Node):Node=>({type:'ExpressionStatement',expression})
const assign=(left:Node,right:Node)=>statement({type:'AssignmentExpression',operator:'=',left,right})
const block=(body:Node[]):Node=>({type:'BlockStatement',body})
const declare=(name:string,init:Node,varType:unknown=null,kind='let'):Node=>
  ({type:'VariableDeclaration',kind,declarations:[{type:'VariableDeclarator',id:id(name),init,varType}]})

function children(node:Node):Node[] {
  return Object.entries(node).flatMap(([key,value])=>key.startsWith('_')||key==='parent'||key==='args'?[]:
    (Array.isArray(value)?value:[value]).filter(child=>typeof child?.type==='string'))
}
const some=(node:Node,test:(node:Node)=>boolean):boolean=>test(node)||children(node).some(child=>some(child,test))

const isIf=(node:Node|undefined)=>node?.type==='ConditionalExpression'&&(node.needsIIFE||node._stockIfBlock)
const isLoop=(node:Node|undefined)=>(node?.type==='ForStatement'||node?.type==='WhileStatement'||node?.type==='ForOfStatement')&&node.isExpression===true
const isBlock=(node:Node|undefined):node is Node=>!!node&&(node.type==='SwitchExpression'||isLoop(node)||isIf(node)===true)
const none=(node:Node|undefined)=>!node||node._stockMissing||node.type==='Literal'&&node.value===null
/** What a block gives where no branch runs: false for a bool, an empty text. The mark is on
    the last else if where each branch is one expression. */
const emptyOf=(node:Node):unknown=>node._stockEmpty??
  [node.alternateExpr,node.alternate].map(part=>isIf(part)||part?.type==='IfStatement'?emptyOf(part):undefined).find(value=>value!==undefined)
const missing=(node:Node)=>emptyOf(node)===undefined?na():literal(emptyOf(node))
/** Whether every way through an if ends in a branch, those of an if at a branch's end too. */
const hasElse=(node:Node|null|undefined):boolean=>!!node&&(node.type==='BlockStatement'?node.body.at(-1)?.type!=='IfStatement'||hasElse(node.body.at(-1)):
  node.type!=='IfStatement'||hasElse(node.consequent)&&hasElse(node.alternate))
const makesDrawing=(node:Node)=>node.type==='CallExpression'&&node.callee.type==='MemberExpression'&&!node.callee.computed&&
  drawings.has(node.callee.object?.name)&&node.callee.property.name==='new'
const past=(node:Node)=>node.type==='MemberExpression'&&node.computed
/** The same value, as an expression that the transpiler gives a series of its own. */
const itself=(node:Node):Node=>({type:'ConditionalExpression',test:literal(true),consequent:node,alternate:na()})
function pastField(node:Node):boolean {
  if(node.type!=='MemberExpression'||node.computed)return false
  let inside=node
  while(inside.type==='MemberExpression'&&!inside.computed)inside=inside.object
  return past(inside)
}
const dotted=(node:Node|undefined):string|undefined=>node?.type==='MemberExpression'&&!node.computed&&node.object.type==='Identifier'?node.object.name:undefined
/** A script's variable of that name hides neither a namespace nor its functions. */
const become=(node:Node,other:Node)=>{for(const key of Object.keys(node))if(!key.startsWith('_')&&key!=='parent')delete node[key];Object.assign(node,other)}

export function lowerPineValueBlocks(ast:Node) {
  let count=0
  const uses=new Map<string,number>(), functions=new Set<string>()
  ;(function names(node:Node):void {
    if(node.type==='Identifier')uses.set(node.name,(uses.get(node.name)??0)+1)
    if(node.type==='FunctionDeclaration')functions.add(node.id.name)
    children(node).forEach(names)
  })(ast)
  /** The variables a node declares, the parameters of a function with them. */
  function namesIn(node:Node,found=new Set<string>()) {
    const add=(target:Node)=>{for(const {name} of target.type==='ArrayPattern'?target.elements:[target.left??target])found.add(name)}
    node.params?.forEach(add)
    if(node.type==='VariableDeclarator')add(node.id)
    for(const child of children(node))if(child.type!=='FunctionDeclaration')namesIn(child,found)
    return found
  }
  const chart=namesIn(ast)
  /** A call that can do or read something which another bar changes. */
  const acts=(node:Node)=>makesDrawing(node)||node.type==='CallExpression'&&(node.callee.type==='Identifier'?functions.has(node.callee.name):
    node.callee.type==='MemberExpression'&&!node.callee.computed&&!['math','ta','str'].includes(node.callee.object.name)&&
      (collectionReads.has(node.callee.property.name)||functions.has(node.callee.property.name)))
  const fresh=(what:string)=>'__stock_'+what+count++

  /** The statements of a block with a value, which `give` receives; `empty` where no branch
      runs, but for an `open` if without an else. */
  function written(node:Node,give:Give,empty:Node|null=missing(node),open=false):Node[] {
    const otherwise=()=>empty&&!(open&&node.type==='ConditionalExpression')?block(give({...empty})):null
    if(node.type==='SwitchExpression'){
      const before:Node[]=[]
      let subject=node.discriminant
      if(subject&&subject.type!=='Literal'&&!(subject.type==='Identifier'&&(uses.get(subject.name)??0)>0&&!builtin(subject))){
        const name=fresh('switch')
        before.push(declare(name,accessor(subject)))
        subject=id(name)
      }
      let chain:Node|null=node.cases.some((branch:Node)=>!branch.test)?null:otherwise()
      for(const branch of node.cases.toReversed()){
        const body=block(ended(branch.statements?.length?branch.statements:[statement(branch.consequent)],give,empty))
        chain=branch.test?{type:'IfStatement',test:subject?{type:'BinaryExpression',operator:'==',left:{...subject},right:branch.test}:branch.test,
          consequent:body,alternate:chain}:body
      }
      return chain?[...before,chain]:before
    }
    if(node.type==='ConditionalExpression'){
      const other=node.alternateExpr?block(written(node.alternateExpr,give,empty,open)):node.alternateStmts?.length?block(ended(node.alternateStmts,give,empty)):
        node.needsIIFE||none(node.alternate)?otherwise():isIf(node.alternate)?block(written(node.alternate,give,empty,open)):block(ended([statement(node.alternate)],give,empty))
      return [{type:'IfStatement',test:node.test,consequent:block(ended(node.needsIIFE?node.consequentStmts:[statement(node.consequent)],give,empty)),alternate:other}]
    }
    return [{...node,isExpression:undefined,body:block(ended(node.body.body,give,empty))}]
  }
  const builtin=(node:Node)=>node.name==='timenow'

  /** A branch, its last value given on. */
  function ended(statements:Node[],give:Give,empty:Node|null):Node[] {
    const last=statements.at(-1), before=statements.slice(0,-1)
    if(!last)return []
    if(last.type==='VariableDeclaration'){
      const {id:target}=last.declarations.at(-1)
      return target.type==='Identifier'?[...statements,...give(id(target.name))]:statements
    }
    if(last.type==='IfStatement'){
      const inner=(node:Node|null):Node|null=>!node?empty?block(give({...empty})):null:
        node.type==='IfStatement'?{...node,consequent:inner(node.consequent),alternate:inner(node.alternate)}:
        block(ended(node.type==='BlockStatement'?node.body:[node],give,empty))
      return [...before,inner(last)!]
    }
    // A loop at the end of a branch or of another loop gives its own last value.
    if(['ForStatement','WhileStatement','ForOfStatement'].includes(last.type))
      return [...before,{...last,body:block(ended(last.body.body,give,empty))}]
    if(last.type!=='ExpressionStatement')return statements
    const {expression}=last
    if(isBlock(expression))return [...before,...written(expression,give,empty)]
    // x := 1 and object.field := 1 give what they set.
    if(expression.type==='AssignmentExpression')return expression.left.type==='ArrayPattern'?statements:[...statements,...give(structuredClone(expression.left))]
    if(expression.type==='Identifier'&&(expression.name==='break'||expression.name==='continue'))return statements
    return [...before,...give(expression)]
  }

  function lowered(node:Node):Node[] {
    if(node.type==='VariableDeclaration'&&node.declarations.length===1&&!node._enum){
      const [declarator]=node.declarations, {id:target,init}=declarator
      if(!init)return [node]
      if(node.kind==='let'||node.kind==='const'){
        if(!isBlock(init))return [node]
        if(target.type==='Identifier'){
          const to:Give=value=>[assign(id(target.name),value)]
          // The past of an if without an else is read: it keeps its value where no branch runs.
          if(declarator._stockCarryIf){
            const {_stockCarryIf:_,...kept}=declarator
            return [{...node,kind:'var',declarations:[{...kept,init:missing(init)}]},...written(init,to,missing(init),true)]
          }
          if(isIf(init)&&!init.needsIIFE&&!some(init,n=>n!==init&&(n.needsIIFE||n.type==='SwitchExpression'||n.type==='AssignmentExpression'||isLoop(n)))){complete(init);return [node]}
          return [{...node,declarations:[{...declarator,init:missing(init)}]},...written(init,to,isLoop(init)?undefined:null)]
        }
        const names:string[]=target.elements.map((name:Node|null)=>name?.name??fresh('part'))
        return [...names.map(name=>declare(name,na())),...written(init,into(names),null)]
      }
      if((node.kind==='var'||node.kind==='varip')&&target.type==='Identifier'){
        // The transpiler makes a drawing when its variable is first read, so one nobody reads
        // is missing. Of a table that shows nothing, and its declaration tells t.cell() what t
        // is: an error of it names the line.
        if(makesDrawing(init)&&init.callee.object.name==='table'&&!children(init).some(part=>some(part,acts)))return [node]
        if(isBlock(init)||some(init,acts))return once(node,declarator)
      }
    }
    if(node.type==='ExpressionStatement'){
      const {expression}=node
      if(expression.type==='AssignmentExpression'&&isBlock(expression.right)){
        if(!isLoop(expression.right))return written(expression.right,value=>[{...node,expression:{...expression,right:value}}])
        const name=fresh('value')
        return [declare(name,missing(expression.right)),...written(expression.right,into([name])),{...node,expression:{...expression,right:id(name)}}]
      }
      // Its conditions are read one after the other, as far as the first that holds. The
      // branches of a JavaScript switch also share their variables, and take no tuple apart.
      if(expression.type==='SwitchExpression')return written(expression,value=>[statement(value)],null)
    }
    if(node.type==='ReturnStatement'&&node.argument){
      const {argument}=node
      if(isBlock(argument))return returned(written(argument,value=>[{type:'ReturnStatement',argument:value}],null),missing(argument))
      const before:Node[]=[], own=(value:Node)=>{
        if(!ownVariable(value))return value
        const name=fresh('value')
        before.push(declare(name,value))
        return id(name)
      }
      const value=argument.type==='ArrayExpression'?{...argument,elements:argument.elements.map(own)}:own(argument)
      if(before.length)return [...before,{...node,argument:value}]
    }
    if(node.type==='IfStatement'&&node._stockReturnsValue&&(emptyOf(node)!==undefined&&!hasElse(node)||
      returns([node]).some(value=>value.type!=='Identifier'&&value.type!=='Literal'&&value.type!=='CallExpression')))return returned([node],missing(node))
    return [node]
  }

  /** An if of one expression: na, or false, where it has no branch. */
  function complete(node:Node,empty=missing(node)) {
    if(isIf(node.alternate))complete(node.alternate,empty)
    else if(none(node.alternate))node.alternate=empty
  }

  /** The past or a call in a part that is not always read. */
  const lazy=(node:Node)=>some(node,part=>(part.type==='ConditionalExpression'||part.type==='LogicalExpression')&&
    some(part,inside=>past(inside)||inside.type==='CallExpression'))

  /** A function's last expression that needs a variable of its own: the past, a copy or a
      method's result of a local object read by a field, and the past inside a call, a ?:, an
      and or an or, wherever it stands: it is the past of the function, not of that part. */
  function ownVariable(node:Node):boolean {
    if(['CallExpression','ConditionalExpression','LogicalExpression','BinaryExpression','UnaryExpression'].includes(node.type))
      return lazy(node)||some(node,part=>part.type==='CallExpression'&&some(part,past))
    if(node.type!=='MemberExpression'||node.computed)return false
    let inside=node
    while(inside?.type==='MemberExpression'&&!inside.computed)inside=inside.object
    return inside.type==='CallExpression'||inside.type==='MemberExpression'
  }

  /** What a branch gives, put into variables: a tuple one by one. */
  function into(names:string[]):Give {
    return value=>{
      if(names.length===1)return [assign(id(names[0]),value)]
      if(value.type==='ArrayExpression')return names.map((name,i)=>assign(id(name),value.elements[i]))
      const parts=names.map(()=>fresh('part'))
      return [{type:'VariableDeclaration',kind:'const',declarations:[{type:'VariableDeclarator',id:{type:'ArrayPattern',elements:parts.map(id)},init:value,varType:null}]},
        ...names.map((name,i)=>assign(id(name),id(parts[i])))]
    }
  }

  /** The values returned by these statements, without those of a function called in place. */
  const returns=(statements:Node[]):Node[]=>statements.flatMap(node=>node.type==='ReturnStatement'?node.argument?[node.argument]:[]:
    node.type==='IfStatement'?returns([node.consequent,node.alternate].filter(Boolean)):
    node.type==='BlockStatement'?returns(node.body):node.type==='ForStatement'||node.type==='WhileStatement'||node.type==='ForOfStatement'?returns([node.body]):[])

  /** The end of a function whose branches return: they set a variable, which is returned. */
  function returned(statements:Node[],empty:Node):Node[] {
    const width=returns(statements).find(value=>value.type==='ArrayExpression')?.elements.length
    const names=Array.from({length:width??1},()=>fresh('value')), give=into(names)
    const replaced=(node:Node):Node[]=>node.type==='ReturnStatement'?node.argument?give(node.argument):[]:
      node.type==='BlockStatement'?[{...node,body:node.body.flatMap(replaced)}]:
      node.type==='IfStatement'?[{...node,_stockReturnsValue:undefined,consequent:replaced(node.consequent)[0],alternate:node.alternate?replaced(node.alternate)[0]:null}]:
      node.type==='ForStatement'||node.type==='WhileStatement'||node.type==='ForOfStatement'?[{...node,body:replaced(node.body)[0]}]:[node]
    return [...names.map(name=>declare(name,width===undefined?empty:na())),...statements.flatMap(replaced),
      {type:'ReturnStatement',argument:width===undefined?id(names[0]):{type:'ArrayExpression',elements:names.map(id)}}]
  }

  /** A first value that does something is computed when it is taken, once. A loop stops
      after its first whole turn. One left by break, and an if without an else that does not
      hold, give no value: the next bar tries again. */
  function once(node:Node,declarator:Node):Node[] {
    const {id:target,init}=declarator, first=fresh('first'), {callee}=init
    const type=declarator.varType??(dotted(callee)&&callee.property.name==='new'?callee.object.name:null)
    const done=()=>assign(id(first),literal(false)), set=(value:Node)=>assign(id(target.name),value)
    let taken:Node[]
    if(isLoop(init)){
      taken=written(init,value=>[set(value)])
      taken.at(-1)!.body.body.push(done(),statement(id('break')))
    }else taken=isBlock(init)?written(init,value=>[done(),set(value)],missing(init),true):[done(),set(init)]
    return [declare(first,literal(true),'bool',node.kind),{...node,declarations:[{...declarator,init:missing(init),varType:type}]},
      {type:'IfStatement',test:id(first),consequent:block(taken),alternate:null}]
  }

  /** ta.tr, math.pi or strategy.opentrades where the runtime takes the function for the value. */
  const accessor=(node:Node):Node=>accessors.test(dotted(node)??'')&&!texts.has(node.property.name)?{type:'UnaryExpression',operator:'+',prefix:true,argument:node}:node

  function call(node:Node,own:Set<string>|undefined) {
    const {callee}=node, args:Node[]=node.arguments, named=args.at(-1)?.type==='ObjectExpression'?args.at(-1)!.properties as Node[]:[]
    // (object[1]).field as an argument: the transpiler loses the object's name there.
    for(const [i,argument] of args.entries())
      if(!['ObjectExpression','CallExpression'].includes(argument.type)&&!isBlock(argument)&&some(argument,pastField))args[i]=itself(argument)
    if(callee.type!=='MemberExpression'||callee.computed)return
    const owner=callee.object.type==='Identifier'?callee.object.name:undefined, name=callee.property.name
    if(callee.object.type==='Literal'&&typeof callee.object.value==='number')callee.object={type:'UnaryExpression',operator:'+',prefix:true,argument:callee.object}
    // In a function the past of a chart variable counts the calls, also as an argument itself.
    if(own&&owner&&namespaces.has(owner)&&owner!=='request')for(const [i,argument] of args.entries())
      if(past(argument)&&argument.object.type==='Identifier'&&chart.has(argument.object.name)&&!own.has(argument.object.name))
        args[i]={...argument,object:itself(argument.object)}
    if(owner==='request'&&(name==='security'||name==='security_lower_tf')){
      if(args[2]&&args[2].type!=='ObjectExpression')args[2]=accessor(args[2])
      for(const property of named)if((property.key.name??property.key.value)==='expression')property.value=accessor(property.value)
    }
    if(!named.length)return
    const key=(property:Node)=>property.key.name??property.key.value
    if(owner==='ta'&&args.length===1&&Object.hasOwn(defaultSources,name)&&!named.some(property=>key(property)==='source'))
      named.unshift({type:'Property',key:id('source'),value:id(defaultSources[name]),kind:'init',computed:false,shorthand:false})
    // The runtime reads the names of the arguments of a line, a label and a table, not of a box.
    if(name.startsWith('set_')&&!functions.has(name)&&(owner==='box'||owner===undefined||!drawings.has(owner))){
      const rest=named.filter(property=>key(property)!=='id'), own=named.find(property=>key(property)==='id')
      const order=boxSetters[name]
      if(order?rest.every(property=>order.includes(key(property))):rest.length===1){
        const values=order?[...rest].sort((a,b)=>order.indexOf(key(a))-order.indexOf(key(b))):rest
        node.arguments=[...own?[own.value]:[],...args.slice(0,-1),...values.map(property=>property.value)]
      }
    }
  }

  let states:Node[]=[]
  function visit(node:Node,own?:Set<string>) {
    if(node.type==='FunctionDeclaration'){own=namesIn(node);states=[]}
    if(node.type==='CallExpression')call(node,own)
    if(past(node)){
      const {object,property}=node, owner=dotted(object)
      // (x[1])[1] is the past of a value, which counts the turns of its block; the clock, the symbol and the timeframe are the same on every bar there is.
      if(object.type==='Identifier'&&object.name==='na')become(node,na())
      else if(past(object))node.object=itself(object)
      else if(object.type==='Identifier'&&object.name==='timenow'||owner==='timeframe'||owner==='syminfo')
        become(node,{type:'ConditionalExpression',test:{type:'BinaryExpression',operator:'>=',left:id('bar_index'),right:property},consequent:object,alternate:na()})
      else if(own&&(owner==='barstate'||owner==='session')){
        // Its past counts the turns of the function, not those of the branch it stands in.
        const name=fresh('state')
        states.push(declare(name,{type:'ConditionalExpression',test:object,consequent:literal(true),alternate:literal(false)}))
        node.object=id(name)
      }
    }
    for(const list of [node.type==='BlockStatement'?node.body:undefined,node.statements,node.consequentStmts,node.alternateStmts])if(Array.isArray(list))loopEnd(list)
    for(const [key,value] of Object.entries(node)){
      if(key.startsWith('_')||key==='parent'||key==='args')continue
      if(Array.isArray(value)){
        for(const child of value)if(typeof child?.type==='string')visit(child,own)
        // Lists of statements; what is already written out is not looked at again.
        if((key==='body'||key==='statements'||key==='consequentStmts'||key==='alternateStmts')&&value.some(child=>/Statement$|^VariableDeclaration$/.test(child?.type)))
          node[key]=value.flatMap(lowered)
      }else if(typeof value?.type==='string')visit(value,own)
    }
    if(node.type==='FunctionDeclaration'&&states.length){node.body.body.unshift(...states);states=[]}
  }

  /** The parser gives a loop at a function's end a variable that starts anew each turn. A turn
      left by break or continue keeps the value before it; one whose last if runs no branch gives na. */
  function loopEnd(statements:Node[]) {
    for(const node of statements){
      if(node.type!=='ForStatement'&&node.type!=='WhileStatement'&&node.type!=='ForOfStatement')continue
      const [first]=node.body.body??[]
      if(first?.type!=='ExpressionStatement'||!first.expression._stockLoopResult||!some(node.body,n=>n.type==='Identifier'&&(n.name==='break'||n.name==='continue')))continue
      node.body.body.shift()
      const last=node.body.body.at(-1)
      const close=(tail:Node):void=>{if(tail.alternate?.type==='IfStatement')close(tail.alternate);else tail.alternate??=block([{...first}])}
      if(last?.type==='IfStatement')close(last)
    }
  }
  visit(ast)
}
