// Which texts can a Pine script draw on a candle? The notification page lists
// them before the script ever runs, so the member can tick the ones to be told
// about. A label's text is rarely one literal: scripts build it line by line
// from captions passed through their own functions. This follows every string
// literal that can reach the text of label.new(), label.set_text(), plotshape()
// or plotchar(), through variables, concatenation, branches, the script's
// functions, collections and type fields, without regard to which branch is
// taken. The list therefore errs on the side of too many: a caption the
// script's settings never show is still listed.
//
// The input is the syntax tree PineTS parses the script into, the same tree
// the script is then run from.

export type MarkerKind = 'label'|'shape'|'char'
/** A phrase: one line, or part of a line, of a text on the chart. */
export type MarkerCandidate = {text:string;kinds:MarkerKind[];lines:number[]
  /** The line carries a number or other computed text next to this phrase. */
  dynamic:boolean}
export type MarkerAnalysis = {candidates:MarkerCandidate[]
  /** How many calls draw text on candles. */
  sinks:number
  /** Some text comes from where no literal can be read: a number, a symbol
   *  name, an imported library. The chart can show texts the list lacks. */
  dynamic:boolean}

type Node = {type:string;[key:string]:any}
type Piece = {text:string;line:number;joined:boolean;dynamic:boolean}
type Source = {pieces:Piece[];edges:{to:Source;joined:boolean}[];open:boolean;defined:boolean}
type Fn = {scope:string;method:boolean;params:{name:string;initial?:Node}[];locals:Set<string>;returns:Source;results:Node[]}

const candidateLimit = 2000
// Built-in functions that return one of their string arguments, or text made
// of them: the positions that carry text, and their names when passed by name.
const every = Array.from({length:64},(_,at)=>at)
const passes: Record<string,{at:number[];named:string[]}> = {
  'array.from':{at:every,named:[]},
  'str.format':{at:[0],named:['formatString']}, 'str.replace_all':{at:[0,2],named:['source','replacement']},
  'str.replace':{at:[0,2],named:['source','replacement']}, 'str.upper':{at:[0],named:['source']}, 'str.lower':{at:[0],named:['source']},
  'str.trim':{at:[0],named:['source']}, 'str.substring':{at:[0],named:['source']}, 'str.repeat':{at:[0,2],named:['source','separator']},
  'str.split':{at:[0],named:['string']}, 'nz':{at:[0,1],named:['source','replacement']}, 'fixnan':{at:[0],named:['source']},
  'array.get':{at:[0],named:['id']}, 'array.first':{at:[0],named:['id']}, 'array.last':{at:[0],named:['id']}, 'array.pop':{at:[0],named:['id']},
  'array.shift':{at:[0],named:['id']}, 'array.remove':{at:[0],named:['id']}, 'array.join':{at:[0,1],named:['id','separator']},
  'array.copy':{at:[0],named:['id']}, 'array.slice':{at:[0],named:['id']}, 'array.concat':{at:[0,1],named:['id1','id2']},
  'array.new_string':{at:[1],named:['initial_value']}, 'map.get':{at:[0],named:['id']}, 'map.values':{at:[0],named:['id']},
  'request.security':{at:[2],named:['expression']}, 'request.security_lower_tf':{at:[2],named:['expression']},
  'input.string':{at:[0],named:['defval','options']}, 'input.text_area':{at:[0],named:['defval']}, 'input':{at:[0],named:['defval']},
}
// Text made of numbers, dates or the argument's own digits.
const computed = new Set(['str.tostring','str.format','str.format_time','str.split'])
// Methods of a collection that return its elements, and those that add one:
// the position of the added value among the method's arguments.
const elementReads = new Set(['get','first','last','pop','shift','remove','join','copy','slice','concat','values'])
const elementWrites: Record<string,number> = {push:0,unshift:0,set:1,insert:1,fill:0,put:1}

const lineOf = (node:Node|undefined) => Number(String(node?._pos??'').split(':')[0])||0
const named = (call:Node):Node[] => {
  const last = call.args?.at(-1)
  return last?.type==='ObjectExpression' ? last.properties : []
}
const positional = (call:Node):Node[] => (call.args??[]).filter((arg:Node)=>arg?.type!=='ObjectExpression')
const argument = (call:Node,name:string,at:number):Node|undefined =>
  named(call).find(property=>property.key?.name===name)?.value ?? (at<0 ? undefined : positional(call)[at])
/** `label.new`, `str.tostring`, `f_line`: a callee spelled with names only. */
function nameOf(node:Node|undefined):string {
  if (node?.type==='Identifier') return node.name
  if (node?.type==='MemberExpression' && !node.computed) {
    const object = nameOf(node.object)
    return object && node.property?.type==='Identifier' ? object+'.'+node.property.name : ''
  }
  return ''
}
/** The value of a block used as an expression is its last statement's. */
function valueOf(node:Node|undefined):Node|undefined {
  if (node?.type!=='BlockStatement') return node
  const last = node.body.at(-1)
  return last?.type==='ExpressionStatement' ? last.expression : last?.type==='ReturnStatement' ? last.argument : undefined
}
function operands(node:Node):Node[] {
  return node.type==='BinaryExpression' && node.operator==='+' ? [...operands(node.left),...operands(node.right)] : [node]
}

export function pineMarkers(ast:unknown):MarkerAnalysis {
  const program = ast as Node
  const functions = new Map<string,Fn[]>(), scopes = new Map<string,Fn>()
  const types = new Map<string,string[]>(), fields = new Map<string,Source>()
  const variables = new Map<string,Source>(), declared = new Map<string,string>()
  const sinks: {kind:MarkerKind;source:Source}[] = []
  const fresh = ():Source => ({pieces:[],edges:[],open:false,defined:false})
  const within = (scope:string,name:string) => scope && scopes.get(scope)!.locals.has(name) ? scope : ''
  const key = (scope:string,name:string) => within(scope,name)+'\n'+name
  function variable(scope:string,name:string) {
    const id = key(scope,name)
    let found = variables.get(id)
    if (!found) variables.set(id,found=fresh())
    return found
  }
  function field(name:string) {
    let found = fields.get(name)
    if (!found) fields.set(name,found=fresh())
    return found
  }

  // Declarations first: a function is called above its definition's use of
  // globals, and a name is local to a function only if declared inside it.
  function locals(node:any,into:Set<string>) {
    if (!node || typeof node!=='object') return
    if (Array.isArray(node)) {for (const item of node) locals(item,into); return}
    if (node.type==='VariableDeclarator') {
      if (node.id?.type==='Identifier') into.add(node.id.name)
      else if (node.id?.type==='ArrayPattern') for (const element of node.id.elements) if (element?.type==='Identifier') into.add(element.name)
    }
    for (const name in node) if (name!=='arguments') locals(node[name],into)
  }
  for (const statement of program.body??[]) {
    if (statement.type==='TypeDefinition') types.set(statement.name,statement.fields.map((f:Node)=>f.name))
    if (statement.type!=='FunctionDeclaration') continue
    const name = statement.id.name, list = functions.get(name) ?? []
    const params = statement.params.map((param:Node)=>param.type==='AssignmentPattern'
      ? {name:param.left.name,initial:param.right} : {name:param.name})
    const fn:Fn = {scope:name+'#'+list.length,method:!!statement.id.isMethod,params,locals:new Set(params.map((p:{name:string})=>p.name)),returns:fresh(),results:[]}
    fn.returns.defined = true
    locals(statement.body,fn.locals)
    list.push(fn); functions.set(name,list); scopes.set(fn.scope,fn)
    statement._markerScope = fn.scope
  }
  const fieldNames = new Set([...types.values()].flat())

  /** Where the value of an expression can take its text from. */
  function flow(node:Node|undefined,scope:string,target:Source,joined:boolean,besideComputed=false,template=false) {
    node = valueOf(node)
    if (!node) return
    switch (node.type) {
      case 'Literal':
        if (typeof node.value!=='string') return
        // The text around a str.format() placeholder: "{0} 日線" shows as "20 日線".
        if (template) for (const text of node.value.split(/\{\d+[^}]*\}/)) target.pieces.push({text,line:lineOf(node),joined:true,dynamic:true})
        else target.pieces.push({text:node.value,line:lineOf(node),joined,dynamic:besideComputed})
        return
      case 'Identifier':
        if (node.name!=='na') target.edges.push({to:variable(scope,node.name),joined})
        return
      case 'BinaryExpression': {
        if (node.operator!=='+') return
        const parts = operands(node)
        parts.forEach((part,i)=>{
          const text = part.type==='Literal' && typeof part.value==='string' ? part.value as string : undefined
          const beside = text!==undefined && ((i>0 && isComputed(parts[i-1]) && !text.startsWith('\n')) ||
            (i<parts.length-1 && isComputed(parts[i+1]) && !text.endsWith('\n')))
          flow(part,scope,target,true,beside)
        })
        return
      }
      case 'ConditionalExpression':
        flow(node.consequent,scope,target,joined); flow(node.alternate,scope,target,joined); return
      case 'SwitchExpression':
        for (const item of node.cases) flow(item.consequent,scope,target,joined)
        return
      case 'ArrayExpression':
        for (const element of node.elements) flow(element,scope,target,joined)
        return
      case 'MemberExpression':
        // A history reference or an element is the series or the collection.
        if (node.computed) flow(node.object,scope,target,joined)
        else if (node.property?.type==='Identifier' && fieldNames.has(node.property.name)) target.edges.push({to:field(node.property.name),joined})
        else target.open = true
        return
      case 'CallExpression': {
        const name = nameOf(node.callee), method = node.callee?.type==='MemberExpression' ? node.callee.property?.name : undefined
        const own = functions.get(name) ?? (method ? functions.get(method)?.filter(fn=>fn.method) : undefined)
        if (own?.length) {for (const fn of own) target.edges.push({to:fn.returns,joined}); return}
        const pass = passes[name]
        if (pass) {
          const template = name==='str.format'
          for (const at of pass.at) flow(positional(node)[at],scope,target,joined,false,template)
          for (const property of named(node)) if (pass.named.includes(property.key?.name)) flow(property.value,scope,target,joined,false,template)
        } else if (method && elementReads.has(method) && !name.startsWith('str.')) {
          flow(node.callee.object,scope,target,joined)
          if (method==='join') flow(positional(node)[0],scope,target,true)
        }
        if (!pass && !(method && elementReads.has(method)) || computed.has(name)) target.open = true
        return
      }
    }
  }
  function isComputed(node:Node):boolean {
    if (node.type==='Literal') return typeof node.value==='number'
    if (node.type==='CallExpression') return computed.has(nameOf(node.callee))
    return node.type==='MemberExpression' && !node.computed && !fieldNames.has(node.property?.name)
  }
  /** One value of a tuple: `[a, b] = f()` takes each from f's returned list. */
  function tuple(node:Node|undefined,at:number,scope:string,target:Source,depth=0) {
    node = valueOf(node)
    if (!node || depth>8) return
    switch (node.type) {
      case 'ArrayExpression': flow(node.elements[at],scope,target,false); return
      case 'ConditionalExpression': tuple(node.consequent,at,scope,target,depth+1); tuple(node.alternate,at,scope,target,depth+1); return
      case 'SwitchExpression': for (const item of node.cases) tuple(item.consequent,at,scope,target,depth+1); return
      case 'CallExpression': {
        const name = nameOf(node.callee), own = functions.get(name)
        if (own) {for (const fn of own) for (const result of fn.results) tuple(result,at,fn.scope,target,depth+1); return}
        if (name.startsWith('request.security')) {tuple(argument(node,'expression',2),at,scope,target,depth+1); return}
      }
    }
    target.open = true
  }

  /** The statements and calls that define where text comes from. The tree
   *  repeats some nodes (a branch and its statements): each counts once. */
  const visited = new WeakSet<object>()
  function visit(node:any,scope:string) {
    if (!node || typeof node!=='object') return
    if (Array.isArray(node)) {for (const item of node) visit(item,scope); return}
    if (visited.has(node)) return
    visited.add(node)
    switch (node.type) {
      case 'FunctionDeclaration': {
        const fn = scopes.get(node._markerScope)
        if (!fn) return
        for (const param of fn.params) {
          const source = variable(fn.scope,param.name)
          source.defined = true
          if (param.initial) {flow(param.initial,fn.scope,source,false); visit(param.initial,fn.scope)}
        }
        visit(node.body,fn.scope)
        return
      }
      case 'TypeDefinition':
        for (const item of node.fields) {
          field(item.name).defined = true
          if (item.defaultValue) flow(item.defaultValue,'',field(item.name),false)
        }
        return
      case 'ReturnStatement': {
        const fn = scopes.get(scope)
        if (fn) {flow(node.argument,scope,fn.returns,false); fn.results.push(node.argument)}
        break
      }
      case 'ForStatement':
        if (node.isForIn) {
          // `for item in list` and `for [index, item] in list`.
          const loop = node.init?.declarations?.[0]
          const item = loop?.id?.type==='ArrayPattern' ? loop.id.elements[1] : loop?.id
          if (item?.type==='Identifier') {
            const source = variable(scope,item.name)
            source.defined = true
            flow(loop.init,scope,source,false)
          }
          visit(node.body,scope)
          return
        }
        break
      case 'VariableDeclarator':
        if (node.id?.type==='Identifier') {
          const source = variable(scope,node.id.name)
          source.defined = true
          declared.set(key(scope,node.id.name),String(node.varType??node.id.varType??'')+' '+nameOf(valueOf(node.init)?.callee))
          flow(node.init,scope,source,false)
        } else if (node.id?.type==='ArrayPattern') node.id.elements.forEach((element:Node,at:number)=>{
          if (element?.type!=='Identifier') return
          const source = variable(scope,element.name)
          source.defined = true
          tuple(node.init,at,scope,source)
        })
        break
      case 'AssignmentExpression': {
        const target = node.left?.type==='Identifier' ? variable(scope,node.left.name)
          : node.left?.type==='MemberExpression' && !node.left.computed && node.left.property?.type==='Identifier' ? field(node.left.property.name) : undefined
        if (target) {target.defined = true; flow(node.right,scope,target,node.operator!=='=')}
        break
      }
      case 'CallExpression': call(node,scope); break
    }
    for (const name in node) if (name!=='arguments' && name!=='_markerScope') visit(node[name],scope)
  }
  function call(node:Node,scope:string) {
    const name = nameOf(node.callee), args = positional(node)
    const member = node.callee?.type==='MemberExpression' && !node.callee.computed ? node.callee : undefined
    const method:string|undefined = member?.property?.name
    const sink = (kind:MarkerKind,text:Node|undefined) => {
      if (!text) return
      const source = fresh()
      flow(text,scope,source,false)
      sinks.push({kind,source})
    }
    // Calls of the script's own functions give their parameters their text.
    const own = functions.get(name), methods = own ? undefined : method ? functions.get(method)?.filter(fn=>fn.method) : undefined
    for (const fn of own ?? methods ?? []) {
      const given = methods ? [member!.object,...args] : args
      fn.params.forEach((param,at)=>{
        const value = named(node).find(property=>property.key?.name===param.name)?.value ?? given[at]
        if (value) flow(value,scope,variable(fn.scope,param.name),false)
      })
    }
    if (own || methods?.length) return
    if (name==='label.new') {
      // label.new(x, y, text, …) or label.new(point, text, …).
      const first = args[0]
      const point = nameOf(first?.callee).startsWith('chart.point') ||
        (first?.type==='Identifier' && (declared.get(key(scope,first.name))??'').includes('chart.point'))
      sink('label',argument(node,'text',point?1:2))
    } else if (name==='label.set_text') sink('label',argument(node,'text',1))
    else if (name==='plotshape') sink('shape',argument(node,'text',6))
    else if (name==='plotchar') {sink('char',argument(node,'char',2)); sink('char',argument(node,'text',6))}
    else if (method==='set_text' && member!.object?.type==='Identifier' && !types.has(member!.object.name)) {
      // A method call: the text of a label, unless the variable holds a box.
      const kind = declared.get(key(scope,member!.object.name)) ?? ''
      if (!/\bbox\b/.test(kind) && !['box','table'].includes(member!.object.name)) sink('label',argument(node,'text',0))
    }
    // Text enters a collection or a type's field where it is added.
    const element = (owner:Node|undefined,value:Node|undefined) => {
      const target = owner?.type==='Identifier' ? variable(scope,owner.name)
        : owner?.type==='MemberExpression' && !owner.computed && owner.property?.type==='Identifier' ? field(owner.property.name) : undefined
      if (target && value) {target.defined = true; flow(value,scope,target,false)}
    }
    const [space,operation] = name.split('.')
    if ((space==='array'||space==='map') && operation in elementWrites && name.split('.').length===2) element(args[0],args[elementWrites[operation]+1])
    else if (method && method in elementWrites && member!.object?.type==='Identifier' && !['array','map','matrix'].includes(member!.object.name))
      element(member!.object,args[elementWrites[method]])
    if (member && method==='new' && member.object?.type==='Identifier' && types.has(member.object.name)) {
      const order = types.get(member.object.name)!
      args.forEach((value,at)=>{if (order[at]) flow(value,scope,field(order[at]),false)})
      for (const property of named(node)) if (property.key?.name) flow(property.value,scope,field(property.key.name),false)
    }
  }
  visit(program.body,'')

  // Every literal that can reach a text, and whether it arrives joined to
  // other text.
  const found = new Map<string,{kinds:Set<MarkerKind>;lines:Set<number>;dynamic:boolean}>()
  let dynamic = false
  for (const {kind,source} of sinks) {
    const seen = new Map<Source,number>(), queue: [Source,boolean][] = [[source,false]]
    while (queue.length) {
      const [at,joined] = queue.pop()!
      // 1: reached joined; 2: reached as the whole text, which also covers 1.
      const state = joined?1:2
      if ((seen.get(at)??0)>=state) continue
      seen.set(at,state)
      if (at.open || (at!==source && !at.defined && !at.pieces.length && !at.edges.length)) dynamic = true
      for (const piece of at.pieces) {
        const glued = joined || piece.joined
        for (const line of piece.text.split('\n')) {
          const text = line.trim()
          // Brackets and separators between phrases are not phrases.
          if (!text || text.length>200 || (glued && !/[\p{L}\p{N}]/u.test(text))) continue
          let entry = found.get(text)
          if (!entry) {
            if (found.size>=candidateLimit) continue
            found.set(text,entry={kinds:new Set(),lines:new Set(),dynamic:false})
          }
          entry.kinds.add(kind)
          if (piece.line) entry.lines.add(piece.line)
          entry.dynamic ||= piece.dynamic
        }
      }
      for (const edge of at.edges) queue.push([edge.to,joined||edge.joined])
    }
  }
  const order: MarkerKind[] = ['label','shape','char']
  const candidates = [...found].map(([text,entry])=>({text,kinds:order.filter(kind=>entry.kinds.has(kind)),
    lines:[...entry.lines].sort((a,b)=>a-b),dynamic:entry.dynamic}))
    .sort((a,b)=>(a.lines[0]??Infinity)-(b.lines[0]??Infinity) || (a.text<b.text?-1:a.text>b.text?1:0))
  return {candidates,sinks:sinks.length,dynamic}
}
