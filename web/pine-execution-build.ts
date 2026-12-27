const loopLimitMs = 500
const loopMethods = (onTimeout:string, clock='globalThis.stockLoopClock()') => `
  stockLoopDeadline(){return ${clock}+${loopLimitMs}}
  stockCheckLoop(deadline){
    if(${clock}>deadline) ${onTimeout}("Loop is too long (> ${loopLimitMs} ms)");
  }
`

// Numeric for loops were introduced in v2. The legacy compiler shares this
// emitter across versions, so reject the syntax explicitly for v1.
export function adaptLegacyLoopExecution(source:string) {
  const forHeader = '  visitFor_expr(ctx) {'
  const legacyNumericFor = `${forHeader}
    const varName = this.visit(ctx.var_def().id());
    const startVal = this.visit(ctx.var_def().arith_expr());
    const endVal = this.visit(ctx.ternary_expr(0));
    this.loopDepth++;
    let rawBody;
    try {
      rawBody = this.visit(ctx.stmts_block());
    } finally {
      this.loopDepth--;
    }
    let stepVal = "1";`
  const patches = [
    ['var Context = class _Context {', 'var Context = class _Context {'+loopMethods('throw new Error')+`
  stockLoopStep(value){
    const step = Number(value);
    if(step <= 0){
      if(this.stockScanningInputs) return NaN;
      throw new Error("Error on bar " + this.currentBarIndex + ": 'step' in loop must be greater than zero.");
    }
    return step;
  }
  stockSetLoopRequest(id, compute){
    if(this.stockLoopRequestPass !== this.barPass){
      this.stockLoopRequestPass = this.barPass;
      this.stockLoopRequestValues = new Map();
    }
    const key = this.currentCallKey() + "/" + id;
    if(!this.stockLoopRequestValues.has(key)) this.stockLoopRequestValues.set(key, compute());
  }
  stockLoopRequest(id, compute){
    const key = this.currentCallKey() + "/" + id;
    const values = this.stockLoopRequestValues;
    if(this.stockLoopRequestPass === this.barPass && values?.has(key)) return values.get(key);
    return compute();
  }
`],
    ['      ctx.setBar(0, 1, 1, 1, 1, 1);\n      exec();',
      '      ctx.stockScanningInputs = true;\n      ctx.setBar(0, 1, 1, 1, 1, 1);\n      exec();'],
    ['  if (errorCount > 0) {\n    const error = new Error(',
      `  if (errorCount > 0) {
    // A body can contain newer syntax that also fails the v1 parser.
    // Report the unsupported loop if its header was encountered first.
    if (version === 1) {
      const first = errors.reduce((a, b) => b.line < a.line || b.line === a.line && b.column < a.column ? b : a);
      const startsBeforeError = node => {
        const start = node.start;
        return ruleName(node) === "For_exprContext" && start &&
          (start.line < first.line || start.line === first.line && start.column <= first.column) ||
          kids(node).some(startsBeforeError);
      };
      if (startsBeforeError(tree)) throw new Error("for requires Pine Script v2 or later");
    }
    const error = new Error(`],
    [legacyNumericFor, legacyNumericFor.replace(forHeader,forHeader+'\n    if(this.version === 1) throw new Error("for requires Pine Script v2 or later");')
      .replace('    this.loopDepth++;','    const requests = this.stockRequestAnalysis?.loopRequests?.get(ctx);\n    this.loopDepth++;')],
    ['    const loopDef = `for (let ${s} = ${startVal}, ${e} = ${endVal}, ${st} = Math.abs(${stepVal}), ${up} = ${s} <= ${e}, ${varName} = ${s}; ${up} ? ${varName} <= ${e} : ${varName} >= ${e}; ${varName} += (${up} ? ${st} : -${st}))`;', [
      '    const init = `${s} = Number(${startVal}), ${e} = Number(${endVal}), ${st} = ctx.stockLoopStep(${stepVal}), ${up} = ${s} <= ${e}`;',
      '    const requestSetup = requests ? `const ${init};\n${emitLegacyLoopRequests(this, requests, s)}` : "";',
      '    const loopDef = `for (let ${requests ? "" : `${init}, `}${varName} = ${s}; ${up} ? ${varName} <= ${e} : ${varName} >= ${e}; ${varName} += (${up} ? ${st} : -${st}))`;',
    ].join('\n')],
    ['    const loop = `let ${res} = NaN;\n  ${loopDef} {\n    ${safeBody}\n  }\n  return ${res};`;', [
      '    const loop = `let ${res} = NaN;',
      '  ${requestSetup}',
      '  const _loopDeadline${id} = ctx.stockLoopDeadline();',
      '  ${loopDef} {',
      '    ctx.stockCheckLoop(_loopDeadline${id});',
      '    ${safeBody}',
      '  }',
      '  ctx.stockCheckLoop(_loopDeadline${id});',
      '  return ${res};`;',
    ].join('\n')],
  ] as const
  for (const [site,replacement] of patches) {
    if(source.split(site).length!==2) throw Error('Revalidate OpenPineScript loop adapter at '+site)
    source=source.replace(site,()=>replacement)
  }
  return source
}

// The installed PineTS distribution ships compiled JavaScript and source maps.
export function adaptPineExecution(source:string) {
  const rangeHeader = 'const a=this.parseBlock(),o=new he(`__for_up${this.forLoopCount++}`),l=new Zt([new Mt(e,r),new Mt(o,new pi("<=",e,n))],Qt.LET),c=new Mi(o,new pi("<=",e,n),new pi(">=",e,n));let u;return s?u=new Mi(o,new gr("+=",e,s),new gr("-=",e,s)):u=new Mi(o,new Pc("++",e),new Pc("--",e)),new Mc(l,c,u,a)'
  // Pine's numeric comparison tolerance includes the boundary itself.
  const tolerance='isNaN(r)||isNaN(n)?NaN:Math.abs(r-n)'
  for(const [operator,count,replacement] of [['<',5,'<='],['>=',1,'>']] as const){
    const site=tolerance+operator+'1e-10'
    if(source.split(site).length!==count+1)throw Error('Revalidate PineTS numeric comparisons')
    source=source.replaceAll(site,tolerance+replacement+'1e-10')
  }
  const comparison=/function (F_|B_|q_|U_|W_|K_)\(t\)\{return\(e,i\)=>\{const r=y\.from\(e\)\.get\(0\),n=y\.from\(i\)\.get\(0\);return ([^}]+)\}\}/g
  if([...source.matchAll(comparison)].length!==6)throw Error('Revalidate PineTS comparison operands')
  source=source.replace(comparison,(_match,name,body)=>`function ${name}(t){return(e,i)=>{
    let r=y.from(e).get(0),n=y.from(i).get(0);
    const leftMissing=r==null||Number.isNaN(r),rightMissing=n==null||Number.isNaN(n);
    if(leftMissing||rightMissing){
      if(t.pineVersion===5)return NaN;
      if(t.pineVersion>=6){
        if(leftMissing&&typeof n==="boolean")r=false;
        else if(rightMissing&&typeof r==="boolean")n=false;
        else return false;
      }
    }
    return ${body};
  }}`)
  // Pine uses na when these floating-point operations leave the finite range.
  for(const [call,count] of [
    ['Math.exp(y.from(e).get(0))',1],['Math.log(y.from(e).get(0))',2],
    ['Math.log10(y.from(e).get(0))',1],['Math.pow(y.from(e).get(0),y.from(i).get(0))',1],
  ] as const){
    if(source.split(call).length!==count+1)throw Error('Revalidate PineTS math results')
    // The values are java.lang.Math results (pine-libm.ts, imported by pine-math-build.ts).
    const java=call.replace('Math.','stockLibm.')
    source=source.replaceAll(call,'globalThis.stockFinitePineNumber('+java+')')
  }
  const dateString = /if\(r\.dateString!==void 0\)\{const n=r\.dateString\.trim\(\);.*?return new Date\(n\)\.getTime\(\)\}return NaN\}_timestampFromComponents/s
  const constantDate = /function fN\(t\)\{const e=t\.trim\(\),i=\/\[Zz\]\$\/\.test\(e\).*?ot\(r,"int",i\)\}/s
  const guard = /init:\{type:"Literal",value:0\}\}\]\},i=\{type:"IfStatement",test:\{type:"BinaryExpression",operator:">",_skipCompare:!0,left:\{type:"UpdateExpression",operator:"\+\+",prefix:!0,argument:\{type:"Identifier",name:t\}\},right:\{type:"Identifier",name:"__maxLoops"\}\}.*?return\{counterDecl:e,guardCheck:i\}\}/s
  const forEachVisitor = /ForOfStatement\(a,o,l\)\{.*?\},(?=ForInStatement\(a,o,l\))/s
  const patches = [
    ['new Tp(r).parse()', 'Object.assign(new Tp(r),{stockVersion:i}).parse()'],
    ['new Tp(new Qo(i).tokenize()).parse()', 'Object.assign(new Tp(new Qo(i).tokenize()),{stockVersion:r}).parse()'],
    ['u=new sN(c).generate(n)','u=new sN(c).generate(globalThis.stockPrunePineLoopWrites(n,i))'],
    // Bind after JavaScript evaluates default arguments. Pine records one
    // value per chart bar at each written call path, including method calls.
    ['e.enterFunctionHoistingRoot(),i(t.body,e),e.exitFunctionHoistingRoot(),t.params.forEach',
      'e.enterFunctionHoistingRoot(),i(t.body,e),e.exitFunctionHoistingRoot(),stockBindFunctionParameters(t,r),t.params.forEach'],
    ['call(e,i,...r){this.pushId(i);', `stockFunctionParameter(frame,index,source){
      // The default color.red or math.pi arrives as the function that reads it.
      if(typeof source==="function")source=source();
      const slot="$argument_"+index, input=y.from(source);
      const value=this.init(frame.let[slot],input);
      if(input.beforeStart===false)value.beforeStart=false;
      return frame.let[slot]=value;
    }call(e,i,...r){this.pushId(i);`],
    // Pine can compare a signed result of division by zero, while na() and
    // nz() still treat that value as missing.
    ['typeof i=="number"?i!==i:i===""||typeof i=="object"&&i._deleted===!0',
      'typeof i=="number"?!Number.isFinite(i):i===""||typeof i=="object"&&i._deleted===!0'],
    ['i===""||typeof i=="number"&&isNaN(i)||typeof i=="object"&&i._deleted===!0',
      'i===""||typeof i=="number"&&!Number.isFinite(i)||typeof i=="object"&&i._deleted===!0'],
    ['return r==null||typeof r=="number"&&isNaN(r)?n:r}fixnan(e)',
      'return r==null||typeof r=="number"&&!Number.isFinite(r)?n:r}fixnan(e)'],
    // fixnan() carries the last committed value at this written call. A
    // provisional result must not persist if the closing tick skips it.
    // Signed infinity stays available to fixnan() even when na() is true.
    ['fixnan(e){const i=y.from(e);for(let r=0;r<i.length;r++){const n=i.get(r);if(n!=null&&!(typeof n=="number"&&isNaN(n)))return n}return NaN}',
      `fixnan(source,id){
        const context=this.context, value=y.from(source).get(0);
        const states=context.taState??={};
        const state=states[id]??={bar:-1,previous:NaN,current:NaN};
        if(context.idx!==state.bar){
          state.previous=state.current;
          state.bar=context.idx;
        }
        const result=value==null||Number.isNaN(value)?state.previous:value;
        if(context.pine.barstate.isconfirmed)state.current=result;
        return result;
      }`],
    ['if(t.arguments=t.arguments.map(o=>o._isParamCall||ra(o)?o:Er(o,be,e)),t.callee.name==="Type"',
      `t.arguments=t.arguments.map(o=>o._isParamCall||ra(o)?o:Er(o,be,e));
      if(t.callee.name==="fixnan"&&t.arguments.length===1&&e.isContextBound("fixnan")){
        const site=e.getNextBareCallsiteId("fixnan");
        const frame=S.createMemberExpression(S.createLocalContextIdentifier(),S.createIdentifier("id"));
        t.arguments.push(e.isInsideFunctionScope()?{type:"BinaryExpression",operator:"+",left:frame,right:site}:site);
      }
      if(t.callee.name==="Type"`],
    // Keep v5 logical calls eager even at the outermost expression. Both
    // operands contribute to the call's history regardless of their values.
    ['e&&t.operator!=="??"&&(t._strictLogical=!0)', 't.operator!=="??"&&(t._strictLogical=!0)'],
    // b and b[1] as an argument: the past of a side is read as it is in a sum.
    ['s={type:"LogicalExpression",operator:t.operator,left:r,right:n,start:t.start,end:t.end};return We(s,e,{CallExpression(a,o){a._transformed||De(a,o)}}),s}',
      's={type:"LogicalExpression",operator:t.operator,left:r,right:n,start:t.start,end:t.end,_strictLogical:t._strictLogical};return We(s,e,{CallExpression(a,o){a._transformed||De(a,o)},MemberExpression(a){we(a,"",e)}}),s}'],
    // (c ? close[1] : ta.sma(close, 2))[1]: the same inside the branches of a ?:.
    ['case"ConditionalExpression":{const r=mt(t.test,e,i),n=mt(t.consequent,e,i),s=mt(t.alternate,e,i);return{type:"ConditionalExpression",test:r,consequent:n,alternate:s,start:t.start,end:t.end}}',
      'case"ConditionalExpression":{const r=mt(t.test,e,i),n=mt(t.consequent,e,i),s=mt(t.alternate,e,i),o={type:"ConditionalExpression",test:r,consequent:n,alternate:s,start:t.start,end:t.end};return We(o,e,{CallExpression(a,l){a._transformed||De(a,l)},MemberExpression(a){we(a,"",e)}}),o}'],
    ['function L_(t){return(e,i)=>e&&i}', 'function L_(t){return(e,i)=>Boolean(y.from(e).get(0))&&Boolean(y.from(i).get(0))}'],
    ['function G_(t){return(e,i)=>e||i}', 'function G_(t){return(e,i)=>Boolean(y.from(e).get(0))||Boolean(y.from(i).get(0))}'],
    ['bool(e){const i=y.from(e).get(0);return typeof i=="boolean"?i:i!=null&&!isNaN(i)&&i!==0}',
      'bool(e){const i=y.from(e).get(0);if(i==null||Number.isNaN(i))return this.context.pineVersion===5?NaN:false;return typeof i==="boolean"?i:!isNaN(i)&&i!==0}'],
    // In chart scope, even the first access inside a conditional block can
    // read past bar and session states. Written function calls retain their own history.
    ['Si.includes(t.object.name)&&e.isContextBound(t.object.name)}function mp(t,e)',
      '(Si.includes(t.object.name)||!e.isInsideFunctionScope()&&(t.object.name==="barstate"||t.object.name==="session"&&t.property.name.startsWith("is")))&&e.isContextBound(t.object.name)}function mp(t,e)'],
    ['const r=t.object.name,n={type:"CallExpression",callee:S.createMemberExpression(S.createIdentifier(r),S.createIdentifier(t.property.name))',
      'const r=t.object.name,n=r==="barstate"||r==="session"?t:{type:"CallExpression",callee:S.createMemberExpression(S.createIdentifier(r),S.createIdentifier(t.property.name))'],
    // A missing Pine object is represented by na. Guard its receiver for
    // both a read and an assignment while keeping lazy operands conditional.
    ['object:s,property:t.property,computed:t.computed}}case"Identifier"',
      'object:s,property:t.property,computed:t.computed,_stockObjectField:t._stockObjectField}}case"Identifier"'],
    ['generateMemberExpression(e){this.getPrecedence(e.object)',
      `generateMemberExpression(e){
        if(e._stockObjectField){
          this.write("$.stockObjectReceiver(");
          this.generateExpression(e.object);
          this.write(", "+JSON.stringify(e._stockObjectField)+").");
          this.generateExpression(e.property);
          return;
        }
        this.getPrecedence(e.object)`],
    // The limit belongs to the written series, before aliases and scoped
    // references are lowered to the same JavaScript representation.
    ['this.write("["),this.generateExpression(e.property),this.write("]")',
      `this.write("["),this.stockGenerateHistoryOffset(e),this.write("]")`],
    ['}generateConditionalExpression(e){if(e.needsIIFE)', `}stockGenerateHistoryOffset(e){
      if(!e._stockHistoryLimit){this.generateExpression(e.property);return}
      const line=(Ut(e)??Ut(e.property))?.split(":")[0];
      const frame=line?(this.stockSourceFunction??"#main")+"():"+line:null;
      this.write("$.stockHistoryOffset(");
      this.generateExpression(e.property);
      this.write(", "+e._stockHistoryLimit+", "+JSON.stringify(frame)+")");
    }generateConditionalExpression(e){if(e.needsIIFE)`],
    ['function Ni(t,e){if(t.computed', 'function Ni(t,e){stockLowerHistoryOffset(t,e);if(t.computed'],
    ['function we(t,e,i){if(t.object', 'function we(t,e,i){stockLowerHistoryOffset(t,i);if(t.object'],
    // The history of a field of a value that has no name: chart.point.now(close).price[1],
    // T.new(close).v[1], points.get(0).price[1]. The field's value needs a series of its
    // own, as the result of a call has.
    ['if(t.computed&&t.object&&Ho.includes(t.object.type)&&!t._historyTransformed)',
      'if(t.computed&&t.object&&(Ho.includes(t.object.type)||stockUnnamedField(t.object))&&!t._historyTransformed)'],
    ['let c=Ho.includes(t.object.type);', 'let c=Ho.includes(t.object.type)||stockUnnamedField(t.object);'],
    // A function that ends in a built-in value (f() => ta.tr, strategy.equity) returns the
    // value, as an assignment of it does, not the accessor.
    ['const i=e.getCurrentScopeType();if(t.argument){if(t.argument.type==="ArrayExpression")',
      `const i=e.getCurrentScopeType();if(t.argument){
        if(t.argument.type==="MemberExpression"&&!t.argument.computed&&t.argument.object.type==="Identifier"&&
           Si.includes(t.argument.object.name)&&e.isContextBound(t.argument.object.name)||
           t.argument.type==="MemberExpression"&&t.argument.computed&&stockUnnamedField(t.argument.object))we(t.argument,"",e);
        if(t.argument.type==="ArrayExpression")`],
    ['stockFunctionParameter(frame,index,source){', `stockHistoryOffset(index,bound,location){
      const value=y.from(index).get(0),limit=y.from(bound).get(0);
      if(value<0||value>limit){
        const direct=limit===10000;
        const message=direct?"Invalid number of bars back specified in the history-referencing operator. It accepts a value between 0 and 10000.":
          "The script attempts to reference historical data that is too far from the current bar ("+value+" bars back). The history-referencing length for the expression must be a value between 0 and 5000.";
        throw stockBuiltinRuntimeError(this,direct?"RE10007":"RE10008",message,"[]",y.from(location).get(0));
      }
      return value;
    }stockFunctionParameter(frame,index,source){`],
    ['o=us(s,{ecmaVersion:"latest",sourceType:"module",locations:i});KS(o)',
      'o=us(s,{ecmaVersion:"latest",sourceType:"module",locations:i});if(n!==null)stockRestoreSourceMetadata(o);KS(o)'],
    ['MemberExpression(t,e){const i=e.expressionsPrecedence[t.object.type];',
      `MemberExpression(t,e){
        if(t._stockObjectField)t={...t,object:S.createCallExpression(
          S.createMemberExpression(S.createContextIdentifier(),S.createIdentifier("stockObjectReceiver")),
          [t.object,{type:"Literal",value:t._stockObjectField}])};
        const i=e.expressionsPrecedence[t.object.type];`],
    // Merge v6 Boolean and string fields using their respective missing values.
    // Numeric and object slots retain the value supplied by the requested dataset.
    ['__neq:K_,__or:G_}', `__neq:K_,__or:G_,__requestString:ctx=>value=>{
      const item=y.from(value).get(0);
      return item==null||Number.isNaN(item)?"":item;
    },__requestTuple:ctx=>(value,mask)=>{
      const slots=y.from(mask).get(0),raw=y.from(value).get(0);
      const [tuple]=ctx.toTuple(raw,slots.length);
      return [Array.from(slots,(bit,index)=>{
        const item=tuple[index];
        if(bit==="1")return Boolean(item);
        return bit==="s"&&(item==null||Number.isNaN(item))?"":item;
      })];
    }}`],
    ['generateCallExpression(e){this.getPrecedence(e.callee)', `generateCallExpression(e){
      const merge=e._stockRequestMerge;
      if(!merge)return this.generatePineCall(e);
      const tuple=merge!=="bool"&&merge!=="string";
      this.write(tuple?"math.__requestTuple(":merge==="bool"?"bool(":"math.__requestString(");
      this.generatePineCall(e);
      if(tuple)this.write(", "+JSON.stringify(merge));
      this.write(")");
    }generatePineCall(e){this.getPrecedence(e.callee)`],
    // Resolve named coordinates before passing source metadata to the
    // drawing helper. Its generic named-argument wrapper expects the named
    // object to be last, and would otherwise treat that object as a line.
    ['a=n?jc[n]??s:void 0;if(a)', 'a=n==="line.get_price"?[["id","x"]]:n?jc[n]??s:void 0;if(a)'],
    ['this.preProcessAST(e),this.generateProgram(e);else throw new Error',
      'this.stockBuiltinFrames=/\\b(?:box|set_left|set_right|set_lefttop|set_rightbottom|set_top_left_point|set_bottom_right_point|set_xloc|get_price|table|cell_set_[a-z_]+|first|set|substring|repeat|in_seconds|runtime|range|percentrank|percentile_nearest_rank|percentile_linear_interpolation|pivot_point_levels|mom|roc|change|array|matrix|map)\\b/.test(this.sourceCode??""),this.preProcessAST(e),this.generateProgram(e);else throw new Error'],
    ['this.stringVarScopes.push(c);try{this.generateBlockStatement(e.body,!1)}finally{this.stringVarScopes.pop()}',
      `this.stringVarScopes.push(c);
      const caller=this.stockSourceFunction;
      this.stockSourceFunction=e.id.name.replace(/_\\$\\d+$/,"");
      try{this.generateBlockStatement(e.body,!1)}finally{
        this.stockSourceFunction=caller;
        this.stringVarScopes.pop();
      }`],
    [';if(n&&a){const o=e.arguments.slice(0,-1),l=new Map;',
      ';let written=e.arguments.length;if(n&&a){const o=e.arguments.slice(0,-1),l=new Map;'],
    ['const h=c.slice(0,u+1);for(let p=0;p<h.length;p++)',
      'const h=c.slice(0,u+1);written=h.length;for(let p=0;p<h.length;p++)'],
    ['this.write(")")}calleePath(e){', `
      const member=!e.callee.computed?e.callee.property?.name:undefined;
      if(e._stockColorInvocation){
        const {site,entry}=e._stockColorInvocation;
        this.write((written?", ":"")+"$stockColorInvocation("+JSON.stringify(site)+", "+JSON.stringify(entry)+")");
        written++;
      }
      if(this.stockBuiltinFrames&&(member==="get_price"||member==="first"||member==="set"||stockTableCellOperation(member)||stockBoxCoordinateSetter(member)||
        stockFramedBuiltin(this.calleePath(e.callee))||stockFramedTAOperation(this.calleePath(e.callee))||this.functionParams.has(i)||
        stockCollectionCall(this.calleePath(e.callee),member)||
        this.methodParams.has(i??member))){
        const line=Number((Ut(e)??Ut(e.callee.property))?.split(":")[0]);
        if(Number.isInteger(line)&&line>0){
          const frame=(this.stockSourceFunction??"#main")+"():"+line;
          this.write((written?", ":"")+"$stockCallFrame("+JSON.stringify(frame)+(e._stockRocPrice?", true":"")+")");
        }
      }
      this.write(")")}calleePath(e){`],
    ['t.arguments=l;const c=t.callee.property.name,u=`${o}.${c}`;',
      `t.arguments=l;const c=t.callee.property.name,u=o+"."+c;
      if(t._stockCallFrame){
        if(u==="line.get_price")t.arguments.push(t._stockCallFrame);
        if(o==="table"&&stockTableCellOperation(c)||stockFramedBuiltin(u)||stockCollectionCall(u))
          t.arguments.push(stockBuiltinFrameArgument(t._stockCallFrame));
      }`],
    // The TA call identifier must retain its original argument position. Append
    // the source location after it so state still belongs to the same call.
    ['if(o==="ta"||u==="math.random"||u==="math.sum")if(e.isInsideFunctionScope())',
      'if(o==="ta"||u==="math.random"||u==="math.sum"||u==="timeframe.change")if(e.isInsideFunctionScope())'],
    ['else t.arguments.push(e.getNextTACallId());const h=t.callee.property.name',
      `else t.arguments.push(e.getNextTACallId());
      if(t._stockCallFrame&&stockFramedTAOperation(u))t.arguments.push(u==="ta.pivot_point_levels"||stockMomentumOperation(u)?
        stockBuiltinFrameArgument(t._stockCallFrame,t._stockRocPrice):t._stockCallFrame);
      const h=t.callee.property.name`],
    ['const o=e.getNextUserCallId(),l=S.createMemberExpression',
      'const o=stockCallFrameId(e.getNextUserCallId(),t._stockCallFrame,t._stockColorInvocation),l=S.createMemberExpression'],
    ['q=e.getNextUserCallId();if(w)', 'q=stockCallFrameId(e.getNextUserCallId(),t._stockCallFrame);if(w)'],
    ['t.callee.object.type==="Identifier"?Ve(t.callee.object,e):Ba(t.callee.object,t.callee,e)}if(t.arguments.forEach',
      `if((h==="table"&&stockTableCellOperation(o)||h==="box"&&(o==="new"||stockBoxCoordinateSetter(o)))&&t._stockCallFrame)
        t.arguments.push(stockBuiltinFrameArgument(t._stockCallFrame));
      t.callee.object.type==="Identifier"?Ve(t.callee.object,e):Ba(t.callee.object,t.callee,e)}if(t.arguments.forEach`],
    ['return}if(t.callee&&t.callee.type==="MemberExpression"){const o=t.callee.object,l=_p(o)',
      `return}if(t.callee&&t.callee.type==="MemberExpression"){
      if(!n&&!t._transformed&&!t.callee.computed&&t.callee.property?.name==="get_price"&&t._stockCallFrame)
        t.arguments.push(t._stockCallFrame);
      if(!n&&!t._transformed&&!t.callee.computed&&stockBoxCoordinateSetter(t.callee.property?.name)&&t._stockCallFrame)
        t.arguments.push(stockBuiltinFrameArgument(t._stockCallFrame));
      const o=t.callee.object,l=_p(o)`],
    ['call(e,i,...r){this.pushId(i);try{const n=e(...r);return n===void 0?NaN:n}finally{this.popId()}}',
      `call(e,i,...r){
        const tagged=Array.isArray(i), frame=tagged?i[1]:null;
        if(tagged&&i.length>2)return withPineColorPlan(this,i[2],i[3],()=>this.call(e,[i[0],frame],...r));
        this.pushId(tagged?i[0]:i);
        let result;
        try {result=e(...r)} catch(error){this.popId();throw stockAppendBuiltinFrame(error,frame)}
        if(!(result instanceof Promise)){this.popId();return result===undefined?NaN:result}
        // A function with a request returns at its first await and goes on
        // later. Its caller waits for it, so it stays on the call path until
        // then: what it calls behind the request belongs to this call too.
        return result.then(value=>{this.popId();return value===undefined?NaN:value},
          error=>{this.popId();throw stockAppendBuiltinFrame(error,frame)});
      }`],
    ['if(!on.has(e))return;const l=o[e];', `if(!on.has(e))return;
      if(e==="get_price"&&o instanceof _i)return o.get_price(a(s[0]),Array.isArray(i)?i[1]:undefined);
      if(o instanceof Ar&&stockBoxCoordinateSetter(e)&&Array.isArray(i))return o[e](...s.map(a),{$stockBuiltinFrame:i[1]});
      if(o instanceof Aa&&stockTableCellSetter(e)&&Array.isArray(i))return o[e](...s.map(a),{$stockBuiltinFrame:i[1]});
      if(e==="first"&&o instanceof G&&Array.isArray(i))return o.first({$stockBuiltinFrame:i[1]});
      if(e==="set"&&o instanceof G&&Array.isArray(i))return o.set(...s.map(a),{$stockBuiltinFrame:i[1]});
      const l=o[e];`],
    ['function _f(t){return e=>(e.array.length===0&&_s("first"),e.array[0])}', `function _f(context){
      return (id,frame)=>{
        if(!id.array.length){
          if(context?.pineVersion===6)throw stockBuiltinRuntimeError(context,"RE10108",
            "Cannot call \`first()\` if array is empty.","array.first",frame);
          _s("first");
        }
        return id.array[0];
      };
    }`],
    ['from_seconds(e){const i=ec(e);return i==null||isNaN(i)?NaN:Hm(i)}',
      'from_seconds(e){const seconds=ec(e);return seconds==null||isNaN(seconds)?"0D":Hm(seconds)}'],
    ['in_seconds(e){const i=this.resolve(e,"timeframe.in_seconds",r=>`Invalid value of the \'period\' argument (\'${r}\') in the \'timeframe.in_seconds()\' function.`);return _t(i)}',
      `in_seconds(...args){
        const frame=stockTakeBuiltinFrame(args), period=ec(args[0]);
        if(period==null||period===""||Number.isNaN(period))return _t(this.chart??{unit:"D",multiplier:1});
        // Duration strings can use multiples that cannot select a chart interval.
        const match=typeof period==="string"&&/^(\\d*)([SDWMT]?)$/.exec(period);
        if(match){
          const multiplier=Number(match[1]||1);
          if(Number.isSafeInteger(multiplier)&&multiplier>0)return _t({unit:match[2],multiplier});
        }
        throw stockBuiltinRuntimeError(this.context,"RE10059","Invalid value of the 'period' argument ('"+
          period+"') in the 'timeframe.in_seconds()' function.","timeframe.in_seconds",frame);
      }`],
    ['error(e){const i=y.from(e).get(0);throw new le(typeof i=="string"?i:String(i??""),"runtime.error")}',
      `get calculation(){return this.context.pineVersion===6?stockChartCalculation:undefined}
      error(...args){
        const frame=stockTakeBuiltinFrame(args), message=y.from(args[0]).get(0);
        throw stockBuiltinRuntimeError(this.context,"RE10142",String(message??""),"runtime.error",frame);
      }`],
    ['function ti(t,e){if(t)switch(t.type)', `const stockChartCalculation=Object.freeze({mode:"chart"});
      function ti(t,e){if(t?._stockChartMode)return {type:"string",qual:"simple"};if(t)switch(t.type)`],
    ['get_price(e){return this._helper?this._helper.get_price(this,e):NaN}',
      `get_price(index,frame){
        if(!this._helper)return NaN;
        if(index&&typeof index==="object"&&Object.hasOwn(index,"x"))index=index.x;
        return this._helper.get_price(this,y.from(index).get(0),frame);
      }`],
    ['get_price(e,i){if(!e||e._deleted)return NaN;if(e.xloc!=="bi")return NaN;const r=e.x2-e.x1;return r===0?e.y1:e.y1+(i-e.x1)/r*(e.y2-e.y1)}',
      `get_price(line,index,frame){
        if(!line||line._deleted)return NaN;
        if(line.xloc!=="bi"){
          throw stockBuiltinRuntimeError(this.context,"RE10119",
            "'line.get_price' must be used with lines created using 'xloc=xloc.bar_index'.","line.get_price",frame);
        }
        const width=line.x2-line.x1;
        if(width===0)return NaN;
        return line.y1+(index-line.x1)/width*(line.y2-line.y1);
      }`],
    // Extract source metadata before unpacking actual Pine named arguments.
    // Both corners must be valid before a clear changes any table state.
    ['cell(...e){let i,r,n,s="",a=0,o=0,l="#000000"',
      'cell(...e){const frame=stockTakeBuiltinFrame(e);let i,r,n,s="",a=0,o=0,l="#000000"'],
    ['const _=this._resolve(r)??0,v=this._resolve(n)??0;m.setCell(_,v,',
      `const column=Qe(this._resolve(r)??0),row=Qe(this._resolve(n)??0);
      if(!stockTableBounds(this.context,m,column,row,"table.cell",frame))return;
      m.setCell(column,row,`],
    ['s&&s[a]&&(e[a]=M(e[a].bind(e),s[a]))',
      's&&s[a]&&(e[a]=r==="table"&&stockTableCellSetter(a)?stockBindTableSetter(e[a].bind(e),s[a]):M(e[a].bind(e),s[a]))'],
    ...['text','bgcolor','text_color','text_size','height','width','tooltip','text_halign','text_valign',
      'text_font_family','text_formatting'].map(property=>{
      const text=property==='text'||property==='tooltip'
      return [
        `cell_set_${property}(e,i,r,n){this._setCellProp(e,i,r,"${property}",n${text?',!0':''})}`,
        `cell_set_${property}(e,i,r,n,frame){this._setCellProp(e,i,r,"${property}",n,${text},frame?.$stockBuiltinFrame)}`,
      ]
    }),
    ['_setCellProp(e,i,r,n,s,a=!1){const o=this._resolve(e);if(!o||o._deleted)return;const l=this._resolve(i)??0,c=this._resolve(r)??0,u=this._resolve(s);o.setCell(l,c,{[n]:a?this._resolveText(u):u})}',
      `_setCellProp(id,x,y,property,value,asText,frame){
        const table=this._resolve(id);
        if(!table||table._deleted)return;
        let column=this._resolve(x)??0,row=this._resolve(y)??0;
        if(this.context.pineVersion===6){
          // Pine converts an na integer to zero for each setter coordinate.
          column=Number.isNaN(column)?0:Qe(column);
          row=Number.isNaN(row)?0:Qe(row);
          if(!stockTableBounds(this.context,table,column,row,"table.cell_set_"+property,frame))return;
        }
        const resolved=this._resolve(value);
        table.setCell(column,row,{[property]:asText?this._resolveText(resolved):resolved});
      }`],
    ['clear(...e){let i,r,n,s,a;e=C(e,sc)',
      'clear(...e){const frame=stockTakeBuiltinFrame(e);let i,r,n,s,a;e=C(e,sc)'],
    ['for(let p=c;p<=h;p++)for(let f=l;f<=u;f++)o.clearCell(f,p)',
      `if(!stockTableBounds(this.context,o,l,c,"table.clear",frame)||
        !stockTableBounds(this.context,o,u,h,"table.clear",frame))return;
      for(let p=c;p<=h;p++)for(let f=l;f<=u;f++)o.clearCell(f,p)`],
    ['writeNaForMissingDefault(e){if(e.cases.some(n=>!n.test))return;',
      'writeNaForMissingDefault(e){if(e.cases.some(n=>!n.test))return;if(e._stockEmpty===false){this.write(this.indentStr.repeat(this.indent));this.write("return false;\\n");return}'],
    // On series with history storage these defaultless branches write only
    // when selected. Use the normal var storage and conditional assignment.
    ['const n=e.declarations[r];if(n.id?.type==="Identifier"&&n.id.name==="_"?', `const n=e.declarations[r];
      if(n._stockCarryIf){
        const fallback=n._stockCarryIf==="bool"?{type:"Literal",value:false}:{type:"Identifier",name:"na"};
        this.generateVariableDeclaration({kind:"var",declarations:[{...n,init:fallback,_stockCarryIf:undefined}]});
        const assignment={type:"AssignmentExpression",operator:"=",left:n.id,right:n.init.consequent};
        this.generateIfStatement({test:n.init.test,consequent:{type:"BlockStatement",body:[{type:"ExpressionStatement",expression:assignment}]}});
        continue;
      }
      if(n.id?.type==="Identifier"&&n.id.name==="_"?`],
    // Capture from/to/by in source order. v6 evaluates to again for the
    // first test as well as subsequent tests, retaining the initial direction.
    [rangeHeader, `
      const body = this.parseBlock(), index = this.forLoopCount++;
      const up = new he("__for_up" + index);
      const fixedEnd = this.stockVersion === 5 ? new he("__for_end$" + index) : null;
      const readEnd = !fixedEnd && !["Identifier","Literal"].includes(n.type) ? new he("__for_read$" + index) : null;
      const end = fixedEnd ?? (readEnd ? {type:"CallExpression",callee:readEnd,arguments:[]} : n);
      const declarations = [new Mt(e,r)];
      if(fixedEnd) declarations.push(new Mt(fixedEnd,n));
      if(readEnd) declarations.push(new Mt(readEnd,n));
      declarations.push(new Mt(up,new pi("<=",e,end)));
      const step = s ? new he("__for_step$" + index) : null;
      if(step) declarations.push(new Mt(step,s));
      const test = new Mi(up,new pi("<=",e,end),new pi(">=",e,end));
      const update = step ? new Mi(up,new gr("+=",e,step),new gr("-=",e,step))
        : new Mi(up,new Pc("++",e),new Pc("--",e));
      return new Mc(new Zt(declarations,Qt.LET),test,update,body);
    `],
    ['let __result;\n', 'let __result = NaN;\n'],
    // A Pine function returns the underlying float. Plot display precision
    // must not quantize return values or reduce a seeded random sequence.
    ['const r=S.createCallExpression(S.createMemberExpression(S.createContextIdentifier(),S.createIdentifier("precision")),[t.argument]);t.argument=r',''],
    ['a=xe(t,r||`sma_${n}`,s,n);return a?t.precision(a.sum/n):NaN',
      'a=xe(t,r||`sma_${n}`,s,n);return a?a.sum/n:NaN'],
    ['if(i==="mintick"){const r=this.context.pine?.syminfo?.mintick||.01,n=Math.max(0,-Math.floor(Math.log10(r)));return wr(e,n?"0."+"0".repeat(n):"0","halfUp")}',
      'if(i==="mintick")return stockFormatMinTick(e,this.context.pine?.syminfo);'],
    // The assignment keeps signed overflow, which is observable in comparisons.
    // Mark the generated product while its original assignment operator is known.
    ['n={type:"BinaryExpression",operator:a,left:o,right:t.right,start:t.start,end:t.end}',
      'n={type:"BinaryExpression",operator:a,left:o,right:t.right,start:t.start,end:t.end,_stockCompoundProduct:a==="*"}'],
    ['BinaryExpression(i,r,n){const s=TE[i.operator];', `BinaryExpression(i,r,n){
      if(i.operator==="*"&&!i._stockCompoundProduct){
        const method=S.createMemberExpression(S.createContextIdentifier(),S.createIdentifier("stockPineMultiply"));
        const call=S.createCallExpression(method,[i.left,i.right]);
        call._transformed=true;
        Object.assign(i,call);
        delete i.operator;delete i.left;delete i.right;
        return;
      }
      const s=TE[i.operator];`],
    // Install runtime guards after the dependency and request-slicing passes
    // have finished using the original expression trees.
    ['const IE={"&&":"__and","||":"__or"};', `function stockAddStringChecks(source,version){
      const displayCandidate=version===6&&source.includes("display");
      if(!source.includes("+")&&!(displayCandidate&&source.includes("-")))return source;
      const ast=us(source,{ecmaVersion:"latest",sourceType:"module"});
      let displayScript=false;
      if(displayCandidate)Wo(ast,{MemberExpression(node){if(Ac(node))displayScript=true}},{...j,LineComment:()=>{}});
      const wrap=node=>{
        const expression={type:node.type,operator:node.operator,left:node.left,right:node.right};
        const method=S.createMemberExpression(S.createContextIdentifier(),S.createIdentifier("stockCheckStringLength"));
        Object.assign(node,S.createCallExpression(method,[expression]));
        delete node.operator;delete node.left;delete node.right;
      };
      // A function parameter can carry a display value or an ordinary scalar.
      // Keep arithmetic in its original form until the request planner has
      // copied all of the expressions it needs for secondary contexts.
      Wo(ast,{BinaryExpression(node){
          if(displayScript&&(node.operator==="+"||node.operator==="-")){
            const method=S.createMemberExpression(S.createContextIdentifier(),S.createIdentifier(node.operator==="+"?"stockDisplayAdd":"stockDisplaySubtract"));
            Object.assign(node,S.createCallExpression(method,[node.left,node.right]));
            delete node.operator;delete node.left;delete node.right;
          }else if(node.operator==="+")wrap(node)
        },
        AssignmentExpression(node){if(node.operator==="+=")wrap(node)}},{...j,LineComment:()=>{}});
      return Uo(ast);
    }
    const IE={"&&":"__and","||":"__or"};`],
    // The same constant must be available during input scanning and execution.
    [dateString, 'if(r.dateString!==void 0)return globalThis.stockParseTimestampString(r.dateString,this.context.pineVersion);return NaN}_timestampFromComponents'],
    // Invalid v6 literals are diagnosed at their source position before the
    // shared constant evaluator is allowed to supply an input default.
    [constantDate, 'function fN(t){return ot(globalThis.stockParseTimestampString(t),"int",true)}'],
    ['return this._timestampFromComponents(u,n,s,a,o,l,c)', `if(this.context.pineVersion===6){
        try{return globalThis.stockTimestampComponents(u,n,s,a,o,l,c)}
        catch(error){throw stockBuiltinRuntimeError(this.context,"RE10133",error.message,"timestamp")}
      }
      return this._timestampFromComponents(u,n,s,a,o,l,c)`],
    // Cache the two most recent primitive calls per Core instance. Date ranges
    // commonly alternate between the start and end within a single loop.
    ['timestamp(...e){const i=e.map(n=>n instanceof y?n.get(0):n),r=ye(i,fy,dy);', `timestamp(...values){
      const args = values.map(value => value instanceof y ? value.get(0) : value);
      const timezone = this.context.pine?.syminfo?.timezone || "UTC";
      const first = this.stockTimestampFirst;
      const second = this.stockTimestampSecond;
      if(stockSameTimestampCall(first, timezone, args)) return first.value;
      if(stockSameTimestampCall(second, timezone, args)){
        this.stockTimestampFirst = second;
        this.stockTimestampSecond = first;
        return second.value;
      }
      const value = this.stockUncachedTimestamp(args);
      if(args.length <= 7 && args.every(arg => typeof arg === "number" || typeof arg === "string")){
        this.stockTimestampFirst = {timezone, args, value};
        this.stockTimestampSecond = first;
      }
      return value;
    }
    stockUncachedTimestamp(i){const r=ye(i,fy,dy);`],
    // The generated guard's local variable now holds a deadline. Check at
    // each iteration and upon leaving the loop, including an early break.
    ['loopError(e){throw new le(e)}', 'loopError(e){throw new le(e)}'+loopMethods('this.loopError','this.stockContextClock()')+`
      stockLoopStep(value){
        const step = value instanceof y ? value.get(0) : value;
        if(step <= 0) this.loopError("Error on bar " + this.idx + ": 'step' in loop must be greater than zero.");
        return step;
      }
      stockPineMultiply(left,right){return globalThis.stockPineMultiply(left,right)}
      stockObjectReceiver(receiver,field){
        const value = receiver instanceof y ? receiver.get(0) : receiver;
        if(value==null || Number.isNaN(value))
          throw new le("Error on bar "+this.idx+": Cannot access the '"+field+"' field of an undefined object. The object is 'na'.");
        return value;
      }
      stockCheckStringLength(value){
        if(typeof value!=="string")return value;
        const limit=this.pineVersion===5?4096:40960;
        if(value.length>limit)throw new le("Error on bar "+this.idx+": String is too long "+value.length+", max allowed length is "+limit+".");
        return value;
      }
      stockContextClock(){
        return (this.stockSecondarySince ?? globalThis.stockLoopClock()) - (this.stockSecondaryTime ?? 0);
      }
      async stockRunSecondary(run){
        if(!this.stockSecondaryRuns) this.stockSecondarySince = globalThis.stockLoopClock();
        this.stockSecondaryRuns = (this.stockSecondaryRuns ?? 0) + 1;
        try { return await run(); }
        finally {
          if(--this.stockSecondaryRuns === 0){
            this.stockSecondaryTime = (this.stockSecondaryTime ?? 0) + globalThis.stockLoopClock() - this.stockSecondarySince;
            this.stockSecondarySince = undefined;
          }
        }
      }
    `],
    [guard, 'init:stockLoopCall("stockLoopDeadline",[])}]},i=stockLoopCheck(t);return{counterDecl:e,guardCheck:i}}'],
    [forEachVisitor, 'ForOfStatement(a,o,l){stockTransformForEach(a,o,l)},'],
    // for i = 0 to (na(x) ? 1 : 3): the function na, as in an expression, not its value.
    ['function xp(t,e,i){', `function xp(t,e,i){
      for(const part of [t.init,t.test,t.update])if(part)et(part,{CallExpression(node){
        const {callee}=node;
        if(callee.type==="Identifier"&&(Si.includes(callee.name)||lt.includes(callee.name))&&e.isContextBound(callee.name))
          node.callee=S.createMemberExpression(callee,S.createIdentifier("any"));
      }},{...j,LineComment:()=>{}});`],
    // Initializer IIFEs have their own walker. They must resolve collection
    // entries and guard loops using the same rules as ordinary statements.
    // AnalysisPass wraps destructuring inside a value block in $.toTuple(rhs,
    // arity)[0]. Only the helper is generated JS. Its Pine operand still needs
    // lexical binding, request lowering and the enclosing branch's hoist scope.
    ['value:o.id.elements.length}],_transformed:!0},property:{type:"Literal",value:0},computed:!0};return}const c=e.generateTempVar',
      'value:o.id.elements.length}],_transformed:!0},property:{type:"Literal",value:0},computed:!0,_stockTupleUnpack:true};return}const c=e.generateTempVar'],
    ['MemberExpression(i,r,n){i.object&&i.object.type==="Identifier"&&(i.object.parent=i)',
      'MemberExpression(i,r,n){if(i._stockTupleUnpack){n(i.object.arguments[0],{...r,parent:i.object});return}i.object&&i.object.type==="Identifier"&&(i.object.parent=i)'],
    ['MemberExpression(n,s,a){kc(n,s,a),we(n,"",e)},AssignmentExpression(n,s,a){',
      'MemberExpression(n,s,a){if(n._stockTupleUnpack){a(n.object.arguments[0],s);return}kc(n,s,a),we(n,"",e)},AssignmentExpression(n,s,a){'],
    ['ArrowFunctionExpression(i,r,n){if(i.body)if(i.body.type==="BlockStatement")', `
      ForOfStatement(i,r,n){stockTransformForEach(i,e,child=>n(child,{...r,parent:i}))},
      ForStatement(i,r,n){j.ForStatement(i,r,n);stockGuardLoop(i,e)},
      WhileStatement(i,r,n){j.WhileStatement(i,r,n);stockGuardLoop(i,e)},
      ArrowFunctionExpression(i,r,n){if(i.body)if(i.body.type==="BlockStatement")`],
    // A request runs on every bar wherever it is written, also as an argument
    // of a call that is evaluated lazily: its operand must be captured on every
    // requested bar, not only on those where the condition holds there too.
    ['function De(t,e,i){if(!t._transformed){', `function De(t,e,i){if(!t._transformed){
      if(fE(t)&&t.callee.property?.name!=="param"&&e.shouldSuppressHoisting()&&(!e.inLoopTest||e.stockRangeBound)){
        const inTest=e.inLoopTest;
        e.setSuppressHoisting(!1);e.setInLoopTest(!1);
        try{Tc(t,e,i)}finally{e.setSuppressHoisting(!0);e.setInLoopTest(inTest)}
        return;
      }`],
    // The header's own visitor writes calls as they stand. One that needs a
    // call path, a call site or a request goes through the ordinary one.
    ['for(const a of s)a.init&&We(a.init,e,{', `for(const a of s)if(a.init&&!/^__for_up\\$?\\d/.test(a.id.name)&&stockRangeBoundCalls(a.init,e)){
      e.stockRangeBound=!0;
      try{Jo(a.init,e)}finally{e.stockRangeBound=!1}
    }else a.init&&We(a.init,e,{`],
    ['ForStatement(n,s,a){xp(n,s,a)},WhileStatement(n,s,a){vp(n,s,a)}',
      'ForOfStatement(n,s,a){stockTransformForEach(n,s,a)},ForStatement(n,s,a){xp(n,s,a)},WhileStatement(n,s,a){vp(n,s,a)}'],
    ['iter(e){return e==null?[]:', 'iter(e){if(e instanceof y)e=e.get(0);return e==null?[]:'],
    ['_matrixRows(e){return e.matrix.map((i,r)=>e.row(r))}entries(e){return', `
      *_matrixRows(matrix,indexed=false){
        for(let index=0;index<matrix.matrix.length;index++){
          const row=matrix.row(index);
          yield indexed?[index,row]:row;
        }
      }
      entries(e){if(e instanceof y)e=e.get(0);return`],
    ['this._matrixRows(e).entries()', 'this._matrixRows(e,true)'],
    ['n.init&&(this.write(" = "),s&&In(n.init)?this.write(\'""\'):this.generateExpression(n.init))', `
      n.init&&(this.write(" = "),i==="var"&&["ForStatement","WhileStatement"].includes(n.init.type)
        ? stockGenerateLoopInitializer(this,n.init)
        : s&&In(n.init)?this.write('""'):this.generateExpression(n.init))`],
    ['else if(a==="var")h=S.createInitVarCall(c,i.init,i._varip===!0);',
      'else if(a==="var")h=stockInitVarExpression(c,i.init,i._varip===!0);'],
    ['initVar(e,i,r=!1){if(e)return e;', `stockInitializedLoop(series){
      return series?.stockLoopPending?undefined:series;
    }
    stockInitLoopResult(series,result,intrabar){
      if(result===undefined){
        const pending=series??this.initVar(undefined,NaN,intrabar);
        pending.stockLoopPending=true;
        return pending;
      }
      const initialized=this.initVar(undefined,result.value,intrabar);
      if(!series)return initialized;
      series.set(0,initialized.get(0));
      series.beforeStart=initialized.beforeStart;
      delete series.stockLoopPending;
      return series;
    }
    initVar(e,i,r=!1){if(e)return e;`],
    // V6 assignments retain the result of each operation. Rounding an
    // accumulator here changes scripts that sum trade profits and fees.
    ['set(e,i){if(e instanceof y){e.set(0,typeof i=="number"?this.precision(i):i);return',
      'set(e,i){if(e instanceof y){e.set(0,this.pineVersion!==6&&typeof i==="number"?this.precision(i):i);if(e.stockLoopPending)delete e.stockLoopPending;return'],
    ['const u=$S||zo||void 0,h=Object.assign({},u,{LineComment', 'stockFinalizeLoops(o);const u=$S||zo||void 0,h=Object.assign({},u,{LineComment'],
    // Providers can include the already-committed bar at the beginning of a
    // tail response. Only true revisions roll the last calculation back.
    ['a.dataVersion++,a.length=this.data.length,this._restoreVarState(a,l),Array.isArray(a.result))',
      `a.dataVersion++,a.length=this.data.length,!f){l=null;a.pine.barstate.setLive();continue}
       if(this._restoreVarState(a,l),Array.isArray(a.result))`],
    ['n&&_>=c&&g===1?await this._executeIterations(a,this._transpiledCode,o,_)',
      'n&&_>=c&&g===1?(l??=this._snapshotVarState(a),await this._executeIterations(a,this._transpiledCode,o,_))'],
    // In bar replay a requested bar can go on behind the chart's last one. What
    // a request made on it had read by then was not all of the bar: it is
    // executed again, though the bar itself is the same.
    ['const{newCandles:i,updatedLastCandle:r}=await this._updateMarketData();if(i===0&&!r)return!1;',
      `const stockOpen=this.data[this.data.length-1].closeTime>this.stockReadEnd&&
         Object.values(e.cache??{}).some(entry=>entry?.context);
       this.stockReadEnd=this.source.stockReadEnd?.();
       const stockUpdate=await this._updateMarketData(),i=stockUpdate.newCandles,r=stockUpdate.updatedLastCandle||stockOpen;
       if(i===0&&!r)return!1;`],
    ['t.cache[N]={pineTS:Q,context:D,dataVersion:t.dataVersion}',
      'Q.stockReadEnd=t.source?.stockReadEnd?.();t.cache[N]={pineTS:Q,context:D,dataVersion:t.dataVersion}'],
    ['const n=e._varSnapshot;n?(this._restoreVarState(e,n),this._popLastBar(e)):this._removeLastResult(e),e.dataVersion=',
      'const n=e._varSnapshot;if(r){n?(this._restoreVarState(e,n),this._popLastBar(e)):this._removeLastResult(e)}e.dataVersion='],
    ['const s=this.data.length-(i+1);e.rollbackDrawings(s);const a=this.data.length;',
      'const a=this.data.length,s=a-i-(r?1:0);if(r)e.rollbackDrawings(s);if(s===a-1&&!r)e._varSnapshot=this._snapshotVarState(e);'],
    ['return o-a>1?(await this._executeIterations(n,e,a,o-1),n._varSnapshot=this._snapshotVarState(n),await this._executeIterations(n,e,o-1,o)):await this._executeIterations(n,e,a,o),n',
      `if(o>a){
        if(o-a>1)await this._executeIterations(n,e,a,o-1);
        n._varSnapshot=this._snapshotVarState(n);
        await this._executeIterations(n,e,o-1,o);
      }return n`],
    ['r={main:{},lctx:[]},n=s=>','r={main:{},lctx:[],collections:new Map()},n=s=>'],
    ['a[o][l]={len:u,lastVal:h}', `a[o][l]={len:u,lastVal:h,loopPending:c.stockLoopPending};
        if(o==="var"&&(!c.varip||h instanceof Ht))stockRememberCollection(h,r.collections)`],
    ['_restoreVarState(e,i){if(!i)return;', '_restoreVarState(e,i){if(!i)return;for(const restore of i.collections.values())restore?.();'],
    // Declarations reached for the first time on the discarded update have
    // no snapshot entry. Restore their uninitialized state unless varip.
    ['if(!(!a[o]||!s[o]))for(const l in a[o]){const c=s[o][l],u=a[o][l];c instanceof y&&u&&typeof u.len=="number"&&',
      `if(s[o])for(const l of Object.keys(s[o])){
        const c=s[o][l],u=a[o]?.[l];
        if(!(c instanceof y))continue;
        if(!u){if(c.varip)c.data.length=1;else delete s[o][l];continue}
        if(!c.varip&&c.stockLoopPending!==u.loopPending){
          if(u.loopPending)c.stockLoopPending=true;else delete c.stockLoopPending;
        }
        typeof u.len==="number"&&`],
    ['i.lctx[s]&&n(a,i.lctx[s]),s++', 'n(a,i.lctx[s]??{}),s++'],
    // A secondary dataset evaluates its own bars with its own loop clock.
    // Suspend the caller's clock for that build or realtime tail update.
    ['s=t._ltfTruncatedBodies?.[n];return e.runPretranspiled',
      's=(e.timeframe&&!e.timeframe.endsWith("T")?t._ltfTruncatedBodies?.["time:"+n]:undefined)??t._ltfTruncatedBodies?.[r]??t._ltfTruncatedBodies?.[n];return e.runPretranspiled'],
    ['return e.runPretranspiled(s??t.transpiledFn,t.inputs)',
      'return t.stockRunSecondary(()=>e.runPretranspiled(s??t.transpiledFn._stockRequestReplay??t.transpiledFn,t.inputs))'],
    ...['Me.pineTS.updateTail(Me.context)','k.pineTS.updateTail(k.context)',
      'Pl(t,u,p,m,T,d)','Pl(t,u,p,m,k._fastPathArgs.builtinExpr,d,k.context.data.openTime.data[0])'].map(call=>
      ['await '+call,'await t.stockRunSecondary(()=>'+call+')'] as const),
  ] as const
  for (const [site,replacement] of patches) {
    if(source.split(site).length!==2) throw Error('Revalidate PineTS execution adapter at '+site)
    source=source.replace(site,()=>replacement)
  }
  return source+String.raw`
    // Restore Pine source metadata before resolving the intermediate JS.
    function stockRestoreSourceMetadata(ast){
      Wo(ast,{MemberExpression(node){
        const call=node.object;
        if(node.computed||call.type!=="CallExpression"||call.callee.object?.name!=="$"||
          call.callee.property?.name!=="stockObjectReceiver"||call.arguments.length!==2)return;
        const [receiver,field]=call.arguments;
        if(field.type!=="Literal"||typeof field.value!=="string")return;
        node.object=receiver;
        node._stockObjectField=field.value;
      },CallExpression(node){
        let marker=node.arguments.at(-1);
        if(marker?.type==="CallExpression"&&marker.callee.name==="$stockCallFrame"){
          node._stockCallFrame=marker.arguments[0];
          node._stockRocPrice=marker.arguments[1]?.value===true;
          node.arguments.pop();
          marker=node.arguments.at(-1);
        }
        if(marker?.type==="CallExpression"&&marker.callee.name==="$stockColorInvocation"){
          node._stockColorInvocation=marker.arguments;
          node.arguments.pop();
        }
      }},j);
    }
    // Tuple returns and several parameter paths do not revisit the index
    // once it becomes $.get(). Resolve it in the original lexical scope.
    function stockUnnamedField(node){
      if(node.type!=="MemberExpression"||node.computed)return false;
      while(node.type==="MemberExpression"&&!node.computed)node=node.object;
      return node.type==="CallExpression"&&node.callee?.object?.name!==be;
    }
    function stockLowerHistoryOffset(member,scope){
      const guard=member.computed&&member.property;
      if(guard?.type!=="CallExpression"||guard.callee?.object?.name!=="$"||
        guard.callee.property?.name!=="stockHistoryOffset"||guard._stockOffsetLowered)return;
      guard.arguments[0]=ja(guard.arguments[0],scope);
      guard._stockOffsetLowered=true;
      guard._transformed=true;
    }
    function stockCallFrameId(id,frame,colors){
      if(colors)return {type:"ArrayExpression",elements:[id,frame??{type:"Literal",value:null},...colors]};
      return frame?{type:"ArrayExpression",elements:[id,frame]}:id;
    }
    function stockBuiltinRuntimeError(context,code,message,operation,frame){
      const line=typeof frame==="string"?frame.split(":").at(-1):null;
      const location=line?"（第 "+line+" 行）":"";
      const main=line&&(operation==="array.set"||stockMomentumOperation(operation)||operation.startsWith("table.cell_set_"))&&frame.startsWith("#main():")?" at "+frame:"";
      const error=new le(code+" · Error on bar "+context.idx+": "+message+location+main,operation);
      if(line)error.stockBuiltinFrames=[frame];
      return error;
    }
    function stockAppendBuiltinFrame(error,frame){
      const frames=error?.stockBuiltinFrames;
      if(!frame||!frames)return error;
      if(frames.length===1)error.message+=" at "+frames[0];
      error.message+=" at "+frame;
      frames.push(frame);
      return error;
    }
    function stockTableCellOperation(name){
      return name==="cell"||name==="clear"||stockTableCellSetter(name);
    }
    function stockTableCellSetter(name){
      return typeof name==="string"&&name.startsWith("cell_set_")&&Object.hasOwn(L1,name);
    }
    function stockBoxCoordinateSetter(name){
      return name==="set_left"||name==="set_right"||name==="set_lefttop"||name==="set_rightbottom"||
        name==="set_top_left_point"||name==="set_bottom_right_point"||name==="set_xloc";
    }
    // A built-in array, matrix or map call, by namespace ("array.size") or
    // by method name, takes its source line for the na id error.
    function stockCollectionCall(name,member){
      const [space,method]=name?.split(".")??[];
      const params=space==="array"?V:space==="matrix"?R:space==="map"?je:undefined;
      if(params)return Object.hasOwn(params,method);
      return member!==undefined&&(Object.hasOwn(V,member)||Object.hasOwn(R,member)||Object.hasOwn(je,member));
    }
    function stockFramedBuiltin(name){
      return name==="array.first"||name==="array.set"||name==="str.substring"||name==="str.repeat"||name==="timeframe.in_seconds"||
        name==="runtime.error"||name==="box.new"||name?.startsWith("box.")&&stockBoxCoordinateSetter(name.slice(4));
    }
    function stockFramedTAOperation(name){
      return name==="ta.range"||name==="ta.percentrank"||name==="ta.percentile_nearest_rank"||
        name==="ta.percentile_linear_interpolation"||name==="ta.pivot_point_levels"||stockMomentumOperation(name);
    }
    function stockMomentumOperation(name){
      return name==="ta.mom"||name==="ta.roc"||name==="ta.change";
    }
    function stockBuiltinFrameArgument(frame,directPrice){
      const properties=[{type:"Property",kind:"init",computed:false,shorthand:false,
        key:S.createIdentifier("$stockBuiltinFrame"),value:frame}];
      if(directPrice)properties.push({type:"Property",kind:"init",computed:false,shorthand:false,
        key:S.createIdentifier("directPrice"),value:{type:"Literal",value:true}});
      return {type:"ObjectExpression",properties};
    }
    function stockTakeBuiltinFrame(args){
      const frame=args.at(-1)?.$stockBuiltinFrame;
      if(typeof frame==="string"){args.pop();return frame}
    }
    function stockBindTableSetter(fn,parameters){
      return (...args)=>{
        // PineTS resolves named arguments from the last user argument.
        const frame=stockTakeBuiltinFrame(args),ordered=C(args,parameters);
        return frame?fn(...ordered,{$stockBuiltinFrame:frame}):fn(...ordered);
      };
    }
    function stockTableBounds(context,table,column,row,operation,frame){
      if(!Number.isFinite(column)||!Number.isFinite(row))return false;
      if(column<0||column>=table.columns)throw stockBuiltinRuntimeError(context,"RE10039",
        "Column "+column+" is out of table bounds, number of columns is "+table.columns+".",operation,frame);
      if(row<0||row>=table.rows)throw stockBuiltinRuntimeError(context,"RE10040",
        "Row "+row+" is out of table bounds, number of rows is "+table.rows+".",operation,frame);
      return true;
    }
    function stockBindFunctionParameters(fn,context){
      const start=fn.body.body.indexOf(context)+1;
      if(!start)throw Error("Pine function context is missing");
      const bind=S.createMemberExpression(S.createContextIdentifier(),S.createIdentifier("stockFunctionParameter"));
      const bindings=[];
      const parameterNames=new Set();
      for(const [index,param] of fn.params.entries()){
        const name=(param.type==="AssignmentPattern"?param.left:param).name;
        if(name===undefined)continue;
        parameterNames.add(name);
        bindings.push({type:"ExpressionStatement",expression:{type:"AssignmentExpression",operator:"=",
          left:S.createIdentifier(name),right:S.createCallExpression(bind,[S.createIdentifier("$$"),
            {type:"Literal",value:index},S.createIdentifier(name)])}});
      }
      // Capture indexed external values at function entry, including on a
      // bar when a conditional inside the function skips reading the index.
      const histories=new Map();
      stockScopeFunctionHistory(fn.body,!parameterNames.has("bar_index"),histories);
      for(const [key,{name,source}] of histories)
        bindings.unshift(S.createVariableDeclaration(name,
          S.createCallExpression(bind,[S.createIdentifier("$$"),{type:"Literal",value:key},source])));
      fn.body.body.splice(start,0,...bindings);
    }
    function stockScopeFunctionHistory(node,includeBarIndex,histories){
      if(!node||typeof node.type!=="string"||node.type==="FunctionDeclaration")return;
      const sessionFlag=value=>value?.type==="MemberExpression"&&value.object?.type==="Identifier"&&
        value.object.name==="session"&&value.property?.name?.startsWith("is");
      if(node.type==="MemberExpression"&&node.computed&&sessionFlag(node.object)){
        const read=S.createGetCall(node.object,node.property);
        delete node.object;delete node.property;delete node.computed;
        Object.assign(node,read);
      }
      if(node.type==="CallExpression"&&node.callee.object?.name==="$"&&
        (node.callee.property?.name==="get"||node.callee.property?.name==="param")){
        const [source,offset]=node.arguments;
        if(source&&offset&&!(offset.type==="Literal"&&offset.value===0)){
          let key,series=source;
          if(includeBarIndex&&source.type==="Identifier"&&source.name==="bar_index"){
            key="bar_index";
            series=S.createMemberExpression(S.createMemberExpression(S.createContextIdentifier(),
              S.createIdentifier("data")),S.createIdentifier("bar_index"));
          }else if(sessionFlag(source)){
            key="session."+source.property.name;
          }else if(!(offset.type==="Identifier"&&offset.name==="undefined")&&source.type==="MemberExpression"&&
            source.object?.type==="MemberExpression"&&source.object.object?.name==="$"&&
            /^(?:let|var|const)$/.test(source.object.property?.name)&&/^glb\d+_/.test(source.property?.name)){
            key=source.object.property.name+"."+source.property.name;
          }
          if(key!==undefined){
            let capture=histories.get(key);
            if(!capture){
              const name=key==="bar_index"?"$stock_bar_index":"$stock_history_"+histories.size;
              histories.set(key,capture={name,source:series});
            }
            node.arguments[0]=S.createIdentifier(capture.name);
          }
        }
      }
      for(const [key,value] of Object.entries(node)){
        if(key==="parent"||key.startsWith("_"))continue;
        for(const child of Array.isArray(value)?value:[value])stockScopeFunctionHistory(child,includeBarIndex,histories);
      }
    }
    function stockFormatMinTick(value, info){
      const tick = info?.mintick || 0.01;
      const move = info?.minmove, scale = info?.pricescale;
      let digits = Math.max(0, -Math.floor(Math.log10(tick)));
      if(move > 0 && scale >= 1 && move / scale === tick){
        digits = Math.ceil(Math.log10(scale));
        // Retain the format's binary scaling order at half ticks. Integral
        // inputs already have the required precision, including old prices
        // that predate a change in the symbol's quotation unit.
        if(Number.isFinite(value) && !Number.isInteger(value)){
          const units = Math.round(Math.abs(value) / (1 / scale) / move);
          value = Math.sign(value) * (units * move / scale);
        }
      }
      return wr(value, digits ? "0." + "0".repeat(digits) : "0", "halfUp");
    }
    function stockSameTimestampCall(cached, timezone, args){
      if(!cached || cached.timezone !== timezone || cached.args.length !== args.length) return false;
      for(let index = 0; index < args.length; index++){
        if(!Object.is(cached.args[index], args[index])) return false;
      }
      return true;
    }
    function stockLoopCall(method, args){
      return {type:"CallExpression",callee:{type:"MemberExpression",object:{type:"Identifier",name:"$"},
        property:{type:"Identifier",name:method},computed:false},arguments:args};
    }
    function stockLoopCheck(deadline){
      return {type:"ExpressionStatement",expression:stockLoopCall("stockCheckLoop",[{type:"Identifier",name:deadline}]),
        stockLoopGuard:deadline};
    }
    function stockInitializerTail(body,result){
      const last=body.at(-1);
      if(!last)return body;
      if(last.type==="IfStatement"){
        const consequent={...last.consequent,body:stockInitializerTail(last.consequent.body,result)};
        const alternate=last.alternate?.type==="IfStatement"?stockInitializerTail([last.alternate],result)[0]:
          last.alternate?.type==="BlockStatement"?{...last.alternate,body:stockInitializerTail(last.alternate.body,result)}:last.alternate;
        return [...body.slice(0,-1),{...last,consequent,alternate}];
      }
      let value=last.expression, prefix=body.slice(0,-1);
      if(value?.type==="Identifier"&&["break","continue"].includes(value.name))return body;
      if(value?.type==="AssignmentExpression"&&value.left.type==="Identifier"){
        prefix=body;
        value=value.left;
      }else if(last.type==="VariableDeclaration"){
        prefix=body;
        value=last.declarations.at(-1)?.id;
        if(value?.type!=="Identifier")return body;
      }else if(last.type==="ForStatement"||last.type==="WhileStatement")value=last;
      if(!value)return body;
      const captured={type:"ObjectExpression",properties:[{type:"Property",key:{type:"Identifier",name:"value"},value,
        computed:false,method:false,shorthand:false,kind:"init"}]};
      return [...prefix,
        {type:"ExpressionStatement",expression:{type:"AssignmentExpression",operator:"=",left:{type:"Identifier",name:result},right:captured},_line:last._line},
        {type:"ExpressionStatement",expression:{type:"Identifier",name:"break"},_line:last._line}];
    }
    function stockGenerateLoopInitializer(generator,loop){
      // Capture the first evaluated return expression. A skipped or empty
      // loop has no result; a return expression that produces na does.
      const result=generator.freshDiscardName();
      const body={...loop.body,body:stockInitializerTail(loop.body.body,result)};
      const initializer={...loop,body};
      generator.write("(() => {\n");
      generator.indent++;
      const indent=generator.indentStr.repeat(generator.indent);
      generator.write(indent+"\"__pineStockLoopInit\";\n"+indent+"let "+result+";\n");
      if(loop.type==="ForStatement")generator.generateForStatement(initializer);
      else generator.generateWhileStatement(initializer);
      generator.write(indent+"return "+result+";\n");
      generator.indent--;
      generator.write("})()");
    }
    function stockInitVarExpression(target,source,intrabar){
      const invocation=source.type==="AwaitExpression"?source.argument:source;
      const marker=invocation.callee?.body?.body?.[0];
      if(marker?.expression?.value!=="__pineStockLoopInit")return S.createInitVarCall(target,source,intrabar);
      // Read the existing Series before evaluating the loop. The loop may
      // write to other variables, so running it and discarding its result
      // would change later bars and realtime recalculations.
      return {type:"LogicalExpression",operator:"||",left:stockLoopCall("stockInitializedLoop",[target]),
        right:stockLoopCall("stockInitLoopResult",[target,source,{type:"Literal",value:intrabar}])};
    }
    function stockTransformForEach(loop,scope,visit){
      const declaration=loop.left?.type==="VariableDeclaration"?loop.left:undefined;
      const binding=declaration?.declarations[0]?.id;
      const indexed=binding?.type==="ArrayPattern";
      const variables=(indexed?binding.elements:[binding]).filter(id=>id?.type==="Identifier");
      if(declaration)declaration._skipTransformation=true;
      for(const id of variables)scope.addLoopVariable(id.name,id.name);
      if(loop.right){
        if(loop.right.type==="Identifier"){
          Ve(loop.right,scope);
          if(loop.right.type==="Identifier")yt(loop.right);
        }else visit(loop.right,scope);
        loop.right=stockLoopCall(indexed?"entries":"iter",[loop.right]);
      }
      if(loop.body)visit(loop.body,scope);
      stockGuardLoop(loop,scope);
      for(const id of variables)scope.removeLoopVariable(id.name);
    }
    function stockGuardLoop(loop,scope){
      const guard=Xr(scope.getNextLoopGuardName());
      scope.addHoistedStatement(guard.counterDecl);
      if(!loop.body)return;
      if(loop.body.type!=="BlockStatement")loop.body={type:"BlockStatement",body:[loop.body]};
      loop.body.body.unshift(guard.guardCheck);
    }
    function stockRangeBoundCalls(node,scope){
      if(!node?.type || /Function/.test(node.type)) return false;
      if(node.type === "CallExpression"){
        const {callee} = node, name = callee.property?.name;
        if(callee.type === "Identifier" ? !scope.isContextBound(callee.name) : !callee.computed &&
          (callee.object?.name === "request" || callee.object?.name === "math" && ["sum","random"].includes(name) ||
            scope.isUserFunction(name) && scope.isUserMethod(name))) return true;
      }
      return Object.entries(node).some(([key, child]) => key !== "parent" &&
        (Array.isArray(child) ? child.some(entry => stockRangeBoundCalls(entry,scope)) : stockRangeBoundCalls(child,scope)));
    }
    function stockRangeAwait(node){
      if(!node?.type || /Function/.test(node.type)) return false;
      if(node.type === "AwaitExpression") return true;
      return Object.entries(node).some(([key, child]) => key !== "parent" &&
        (Array.isArray(child) ? child.some(stockRangeAwait) : stockRangeAwait(child)));
    }
    function stockRangeBounds(loop){
      const declarations = loop.init?.declarations ?? [];
      const read = declarations.findIndex(decl => /^__for_read\$\d+$/.test(decl.id?.name));
      if(read < 0) return;
      const bound = declarations[read], expression = bound.init;
      const async = stockRangeAwait(expression);
      // Use one instance of the compiled expression for direction selection
      // and all tests. Calls within it share their Pine history and local var.
      bound.init = {type:"ArrowFunctionExpression",params:[],body:expression,expression:true,async,_stockRangeBound:true};
      for(const comparison of [declarations[read+1].init, loop.test.consequent, loop.test.alternate]){
        // The generated reader must not create a Pine call scope of its own.
        const call = {type:"CallExpression",callee:bound.id,arguments:[],_stockRangeBoundReader:true};
        comparison.right = async ? {type:"AwaitExpression",argument:call} : call;
      }
    }
    function stockFinalizeLoops(node, seen = new WeakSet()){
      if(!node || typeof node.type !== "string" || seen.has(node)) return;
      seen.add(node);
      for(const [key, child] of Object.entries(node)){
        if(key === "parent") continue;
        if(Array.isArray(child)) for(const entry of child) stockFinalizeLoops(entry, seen);
        else stockFinalizeLoops(child, seen);
      }
      if(node.type === "ForStatement"){
        stockRangeBounds(node);
        // Validate after transpilation, which would otherwise hoist a
        // function used as by ahead of the start and end expressions.
        const step = node.init?.declarations?.find(decl => /^__for_step\$\d+$/.test(decl.id?.name));
        if(step) step.init = stockLoopCall("stockLoopStep",[step.init]);
      }
      if(node.type !== "BlockStatement") return;
      const body = [];
      for(const statement of node.body){
        body.push(statement);
        const deadline = statement.body?.body?.[0]?.stockLoopGuard;
        if(deadline) body.push(stockLoopCheck(deadline));
      }
      node.body = body;
    }
  `
}
