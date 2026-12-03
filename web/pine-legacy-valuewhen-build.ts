// This fragment shares OpenPineScript's lexical bindings and parser helpers.
// An untyped function parameter takes the qualifier of its actual argument at
// that written call. Analyze types without evaluating calls or sharing series.
export const legacyValueWhenChecks = `
    function stockValueWhenAssignment(call) {
      const statement=stockLegacyDiagnosticSite(call,4);
      for(let node=call.parent;node && node!==statement;node=node.parent){
        if(["Var_defContext","Var_defsContext","Var_assignContext"].includes(ruleName(node)))return true;
      }
      return false;
    }
    function stockValueWhenArgument(input,visitor,frame,assignment) {
      const node=unwrap2(input);
      if(!node)return {};
      const globalFacts=visitor.stockValueWhenGlobalFacts??=[new WeakMap(),new WeakMap()];
      const facts=frame?.facts??globalFacts[assignment?1:0];
      if(facts.has(node))return facts.get(node);
      const value=stockReadValueWhenArgument(node,visitor,frame,assignment);
      facts.set(node,value);
      return value;
    }
    function stockReadValueWhenArgument(node,visitor,frame,assignment) {
      const {scopes,registry}=visitor;
      if(isRule(node,"IdContext")){
        const name=node.getText(), at=node.start?.tokenIndex;
        const binding=stockLegacyBindingAt(scopes.stockLegacyBindings,name,at,visitor.version<=2);
        if(binding?.parameter!==undefined){
          if(frame && binding.scope?.start===frame.scope)return {...frame.values[binding.parameter],literal:false};
          return {};
        }
        if(binding){
          const value=binding.end<at ? stockValueWhenArgument(binding.init,visitor,frame,assignment) : {};
          return {type:binding.type??value.type,series:binding.assigned||value.series};
        }
        const type=scopes.staticTypes.get(name)??(scopes.booleans.has(name)?"bool":
          stockLegacyCalendarSeries.has(name)||["bar_index","n"].includes(name)?"int":
          FLOAT_BUILTINS.has(name)?"float":registry[name]?.returns?.type);
        return {type,series:stockLegacySeriesArgument(node,visitor)};
      }
      if(isRule(node,"Fun_callContext")){
        const name=node.id().getText();
        if(visitor.userFunctions.has(name))return stockValueWhenFunction(node,visitor,frame,assignment);
        const {pos,named}=stockLegacyActual(node,visitor);
        if(name==="input"){
          const initial=named.find(arg=>arg.name==="defval")?.value??pos[0];
          const value=stockValueWhenArgument(initial,visitor,frame,assignment);
          return {type:value.type,series:value.series===true};
        }
        const builtin=registry[name], result=builtin?.returns;
        if(name==="security"||name==="time"||builtin?.uses_context&&result?.kind==="series")
          return {type:name==="time"?"int":result?.type,series:true};
        const args=[...pos,...named.map(arg=>arg.value)].map(arg=>stockValueWhenArgument(arg,visitor,frame,assignment));
        return {type:["int","float","bool","string","color"].includes(name)?name:result?.type,
          series:stockValueWhenSeries(args)};
      }
      const type=inferredTypeOf(node);
      if(isRule(node,"Num_literalContext")||isRule(node,"Other_literalContext"))
        return {type,series:false,literal:!!type};
      if(isRule(node,"Sqbr_exprContext")&&node.arith_expr(0))
        return {type:stockValueWhenArgument(node.atom(),visitor,frame,assignment).type,series:true};
      const values=kids(node).filter(part=>!part.symbol).map(part=>stockValueWhenArgument(part,visitor,frame,assignment));
      const branches=isRule(node,"Ternary_exprContext")&&node.COND?.()?values.slice(1):values;
      const types=[...new Set(branches.map(value=>value.type))];
      const numeric=types.length>1&&types.every(type=>type==="int"||type==="float");
      return {type:isStaticallyBool(node,{has:()=>false})?"bool":type??(numeric?"float":types.length===1?types[0]:undefined),
        series:stockValueWhenSeries(values)};
    }
    function stockValueWhenSeries(values){
      if(values.some(value=>value.series===true))return true;
      if(values.every(value=>value.series===false))return false;
    }
    function stockValueWhenFunction(call,visitor,parent,assignment=stockValueWhenAssignment(call)) {
      const definition=visitor.scopes.stockValueWhenFunctions?.get(call.id().getText());
      if(!definition)return {};
      const analysis=visitor.stockValueWhenAnalysis??=new Map();
      let entry=analysis.get(definition);
      if(!entry){
        const single=definition.fun_body_singleline?.(), multi=definition.fun_body_multiline?.();
        const contents=single?.local_stmt_singleline?.()?.local_stmt_content?.()??lastContents(multi);
        const calls=[];
        const collect=node=>{
          if(!node || node.symbol)return;
          for(const part of kids(node))collect(part);
          if(isRule(node,"Fun_callContext")){
            const name=node.id().getText();
            if(name==="valuewhen"||visitor.userFunctions.has(name))calls.push(node);
          }
        };
        collect(single??multi);
        entry={calls,result:contents?.at(-1)?.arith_expr?.(),params:visitor.paramNames(definition.fun_head()),instances:new Map()};
        analysis.set(definition,entry);
      }
      // The compiler diagnoses recursion separately. Prevent return-type
      // analysis from recursing while it is evaluating the same definition.
      if(entry.active)return {};
      const {pos,named}=stockLegacyActual(call,visitor);
      const values=entry.params.map((name,index)=>stockValueWhenArgument(named.find(arg=>arg.name===name)?.value??pos[index],visitor,parent,assignment));
      const key=JSON.stringify([assignment,values.map(({type,series})=>[type,series])]);
      if(entry.instances.has(key))return entry.instances.get(key);
      const frame={scope:definition.start.tokenIndex,values,facts:new WeakMap()};
      entry.active=true;
      try {
        for(const nested of entry.calls){
          if(visitor.userFunctions.has(nested.id().getText()))stockValueWhenFunction(nested,visitor,frame,assignment);
          else stockCheckLegacyValueWhen(nested,visitor,frame,assignment);
        }
        const result={...stockValueWhenArgument(entry.result,visitor,frame,assignment),literal:false};
        entry.instances.set(key,result);
        return result;
      } finally {entry.active=false;}
    }
    function stockCheckLegacyValueWhen(ctx,visitor,frame,assignment=stockValueWhenAssignment(ctx)) {
      const {version}=visitor, {pos,named}=stockLegacyActual(ctx,visitor);
      const args=["condition","source","occurrence"].map((name,index)=>
        stockValueWhenArgument(named.find(arg=>arg.name===name)?.value??pos[index],visitor,frame,assignment));
      const [,source,rank]=args;
      const seriesRank=rank.series===true, boolSource=version>=3 && source.type==="bool";
      if(!seriesRank && !boolSource)return;
      const statement=stockLegacyDiagnosticSite(ctx,version);
      const at={start:{line:statement.start.line,column:0}};
      const suffix=assignment?";":"", separator=version<3?"__":" ";
      const typeName=type=>type==="int"?"integer":type;
      const types=args.map(({type,series,literal})=>{
        if(series || (type==="bool" && series===undefined)){
          if(type==="bool")return version<3?"series__bool":"series[bool]";
          return "series";
        }
        return type?(literal?"literal"+separator:"")+typeName(type):"series";
      });
      if(version===4){
        if(boolSource)throw visitor.err(at,"Cannot call 'valuewhen' with 'source'="+types[1]+". The argument should be of type: series[float]"+suffix);
        throw visitor.err(at,"Cannot call 'valuewhen' with 'occurrence'=series["+typeName(rank.type??"int")+"]. The argument should be of type: integer"+suffix);
      }
      const conditionType=version===3?"series[bool]":"series";
      throw visitor.err(at,(version===1?"Error: ":"")+"Cannot call \`valuewhen\` with arguments ("+types.join(", ")+
        "); available overloads: valuewhen("+conditionType+", series, integer) => series"+suffix);
    }
`
