// Pine v1–v4 choose the ratio overload from the source type and qualifier.
// OpenPineScript lowers both simple and series numbers to the same value, so
// preserve the argument facts while the original parse tree is available.
export function adaptLegacyRsi(upstream:string) {
  function replace(site:string,next:string) {
    if(upstream.split(site).length!==2)throw Error('Revalidate OpenPineScript RSI binding at '+site)
    upstream=upstream.replace(site,()=>next)
  }
  const analyse='  const c = new Collector();\n  c.walk(tree);'
  replace(analyse,String.raw`  const c = new Collector();
  const source=tree.getText(), stockHasRsi=/\brsi\(/.test(source);
  const stockHasValueWhen=/\bvaluewhen\(/.test(source);
  if(stockHasRsi || stockHasValueWhen)c.stockLegacyBindings=new Map();
  if(stockHasValueWhen)c.stockValueWhenFunctions=new Map();
  c.walk(tree);`)
  replace('    inits: c.inits\n','    inits: c.inits,\n    stockLegacyBindings: c.stockLegacyBindings,\n    stockValueWhenFunctions: c.stockValueWhenFunctions,\n    stockHasRsi\n')
  const functionName='          this.functions.add(name);\n          this.bound.add(name);'
  replace(functionName,functionName+'\n          this.stockValueWhenFunctions?.set(name,node);')
  replace('  record(name) {\n    const scope = this.scopeStack.length ? this.scopeStack[this.scopeStack.length - 1] : null;',
    `  record(name, binding) {
    const scope = this.scopeStack.length ? this.scopeStack[this.scopeStack.length - 1] : null;
    if(binding && this.stockLegacyBindings){
      const bindings=this.stockLegacyBindings.get(name)??[];
      bindings.push({...binding,scope});
      this.stockLegacyBindings.set(name,bindings);
    }`)
  replace('        for (const p of params) {\n          const name2 = textOf(p);',
    '        for (const [index,p] of params.entries()) {\n          const name2 = textOf(p);')
  replace('          this.record(name2);','          this.record(name2,{at:p.start?.tokenIndex,parameter:index});')
  const def='          this.record(name);\n          if (this.fnDepth === 0 && !this.declared.has(name))'
  // The identically shaped tuple case comes after the scalar declaration.
  const statement='      case "Var_defContext": {\n        const name = textOf(node.id?.());\n        if (name) {\n          this.bound.add(name);\n'+def
  replace(statement,statement.replace('this.record(name);',
    'this.record(name,{at:node.start?.tokenIndex,end:node.stop?.tokenIndex,type:declaredTypeOf(node),init:node.arith_expr?.()});'))
  const assignment='      case "Var_assignContext": {\n        const name = textOf(node.id?.());\n        if (name) {\n          this.bound.add(name);'
  replace(assignment,assignment+`
          const binding=stockLegacyBindingAt(this.stockLegacyBindings,name,node.start?.tokenIndex,false);
          if(binding)binding.assigned=true;`)

  // Let the v4 compiler's normal integer-length check apply to the other
  // indicators. RSI has its own binding below, and the v5+ overload is removed.
  const intLength='    if (!bare || !INT_LENGTH_CALLS.has(bare)) return;'
  replace(intLength,intLength+'\n    if(this.version===4 && bare==="rsi")return;')
  const callHead='    const isUserDefined = this.userFunctions.has(originalName);'
  replace(callHead,callHead+`
    if(!isUserDefined && originalName==="rsi" && this.version<=4){
      const emitted=stockRsiEmit(ctx,this);
      if(emitted!==undefined)return emitted;
    }`)
  const callTail='    return \`ctx.call(\${callId}, \${transpiledName}\${finalArgsPart})\`;'
  replace(callTail,`
    if(isUserDefined && this.version<=4 && this.scopes.stockHasRsi){
      const actual=stockLegacyActual(ctx,this);
      const flags=actual.pos.map(value=>stockRsiFlags(value,this));
      if(actual.named.length)flags.push("{"+actual.named.map(({name,value})=>
        JSON.stringify(this.PREFIX+name)+":"+stockRsiFlags(value,this)).join(",")+"}");
      return "ctx.stockRsiCall("+callId+", "+transpiledName+", ["+flags.join(",")+"]"+finalArgsPart+")";
    }
`+callTail)
  const invoke='  call(id, fn, ...args) {'
  replace(invoke,`  stockRsiCall(id,fn,flags,...args) {
    const previous=this.stockRsiFlags;
    this.stockRsiFlags=this.bindKeywordArguments(flags,fn.__params??[],removePrefix(extractFunctionName(id)));
    try {
      return this.call(id,fn,...args);
    } finally {
      this.stockRsiFlags=previous;
    }
  }
`+invoke)

  const registry='var GENERATED = getGeneratedRegistry();'
  replace(registry,registry+`
    // Bit 1 is a float, bit 2 a series. Parameter facts can be different at
    // every written call of the same user-defined function.
    function stockLegacyBindingAt(bindings,name,at,allowForward){
      const entries=bindings?.get(name);
      if(!entries)return;
      return entries.findLast(entry=>entry.at<=at &&
        (!entry.scope || entry.scope.start<=at && at<=entry.scope.stop)) ??
        (allowForward ? entries.find(entry=>!entry.scope) : undefined);
    }
    function stockLegacyActual(call,visitor){
      const args=call.fun_actual_args();
      const pos=args?.pos_args() ? visitor.positionalArgs(args.pos_args()) : [];
      const named=(args?.kw_args()?.kw_arg()??[]).map(arg=>({
        name:arg.id().getText(),value:arg.arith_expr()??arg.arith_exprs(),arg
      }));
      return {pos,named};
    }
    function stockMergeRsiFlags(...values){
      const fixed=values.reduce((bits,value)=>typeof value==="number" ? bits|value : bits,0);
      if(fixed===3)return fixed;
      const dynamic=[...new Set(values.filter(value=>typeof value==="string"))];
      if(!dynamic.length)return fixed;
      if(fixed)dynamic.push(fixed);
      return "("+dynamic.join(" | ")+")";
    }
    function stockRsiSeriesFlag(flags){
      return typeof flags==="number" ? flags&2 : "("+flags+" & 2)";
    }
    function stockRsiFlags(value,visitor,seen=new Set()){
      const node=unwrap2(value),kind=ruleName2(node);
      if(!node)return 0;
      if(kind==="Num_literalContext")return node.INT_LITERAL?.() ? 0 : 1;
      if(kind==="IdContext"){
        const name=node.getText(), at=node.start?.tokenIndex;
        const binding=stockLegacyBindingAt(visitor.scopes.stockLegacyBindings,name,at,visitor.version<=2);
        if(binding){
          if(seen.has(binding))return binding.assigned ? 2 : 0;
          const flags=binding.parameter===undefined
            ? stockRsiFlags(binding.init,visitor,new Set(seen).add(binding))
            : "(ctx.stockRsiFlags?.["+binding.parameter+"] ?? 0)";
          return binding.assigned ? stockMergeRsiFlags(flags,2) : flags;
        }
        if(visitor.scopes.bound.has(name))return 0;
        const entry=visitor.registry[name],type=entry?.returns?.type;
        const floating=FLOAT_BUILTINS.has(name) || type==="float";
        const series=RUNTIME_GLOBALS.has(name) || entry?.returns?.kind==="series" ||
          ["time","year","month","weekofyear","dayofmonth","dayofweek","hour","minute","second","timenow"].includes(name);
        return (floating ? 1 : 0) | (series ? 2 : 0);
      }
      if(kind==="Fun_callContext"){
        const name=node.id().getText();
        if(visitor.userFunctions.has(name))return 0;
        const {pos,named}=stockLegacyActual(node,visitor);
        const arg=(slot,key)=>pos[slot]??named.find(entry=>entry.name===key)?.value;
        if(name==="input"){
          const type=arg(2,"type")?.getText();
          if(type==="input.float")return 1;
          if(type==="input.integer")return 0;
          if(type==="input.source")return 3;
          return stockRsiFlags(arg(0,"defval"),visitor,seen);
        }
        const inherited=stockMergeRsiFlags(...pos.concat(named.map(entry=>entry.value)).map(arg=>stockRsiFlags(arg,visitor,seen)));
        if(["int","floor","ceil","round"].includes(name))return stockRsiSeriesFlag(inherited);
        if(name==="float")return stockMergeRsiFlags(1,stockRsiSeriesFlag(inherited));
        const entry=visitor.registry[name];
        if(name==="security" || name==="time" || entry?.returns?.kind==="series")
          return stockMergeRsiFlags(2,entry?.returns?.type==="float" ? 1 : inherited);
        return FLOAT_CALLS.has(name) ? stockMergeRsiFlags(1,inherited) : inherited;
      }
      if(kind==="Sqbr_exprContext" && node.arith_expr(0))
        return stockMergeRsiFlags(2,stockRsiFlags(node.atom(),visitor,seen));
      if(kind==="Ternary_exprContext" && node.COND()){
        const condition=stockRsiSeriesFlag(stockRsiFlags(node.or_expr(),visitor,seen));
        const branches=node.ternary_expr().map(branch=>stockRsiFlags(branch,visitor,seen));
        return stockMergeRsiFlags(condition,...branches);
      }
      const flags=stockMergeRsiFlags(...kids(node).filter(child=>!child.symbol).map(child=>stockRsiFlags(child,visitor,seen)));
      const boolean=["Or_exprContext","And_exprContext","Eq_exprContext","Cmp_exprContext"].includes(kind) || node.NOT?.();
      return boolean ? stockRsiSeriesFlag(flags) : flags;
    }
    function stockRsiEmit(call,visitor){
      const {pos,named}=stockLegacyActual(call,visitor);
      // These named calls fail in the native v1/v2 compiler. Leave their
      // validation to the original registry view.
      if(named.length && visitor.version<=2)return;
      if(pos.length>2)throw visitor.err(call,"rsi() expects two arguments");
      const bound=[...pos];
      for(const {name,value,arg} of named){
        const index=["x","y"].indexOf(name);
        if(index<0){
          const flags=stockRsiFlags(value,visitor);
          const type=typeof flags==="number" && flags&1 ? "float" : "integer";
          const qualified=typeof flags==="number" && flags&2 ? "series["+type+"]" : type;
          let statement=call;
          while(statement.parent?.start && statement.parent.start.line===call.start.line)statement=statement.parent;
          throw visitor.err(statement,"Unknown argument '"+name+"' of type '"+qualified+"'");
        }
        if(bound[index])throw visitor.err(arg,"The '"+name+"' argument is specified more than once");
        bound[index]=value;
      }
      const [x,y]=bound;
      if(!x||!y)return;
      const flags=stockRsiFlags(y,visitor);
      const id=JSON.stringify("rsi"+visitor.getLocId(call));
      return "ctx.call("+id+", ctx.builtin("+JSON.stringify("rsi")+"), "+visitor.visit(x)+", "+visitor.visit(y)+", "+flags+")";
    }`)
  return upstream
}
