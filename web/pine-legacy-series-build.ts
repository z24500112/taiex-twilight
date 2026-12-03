import {adaptLegacyRsi} from './pine-legacy-rsi-build.ts'
import {legacyValueWhenChecks} from './pine-legacy-valuewhen-build.ts'

function replaceFunction(upstream:string,name:string,replacements:readonly (readonly [string,string])[]|string){
  const start=upstream.indexOf('function '+name+'(')
  const end=upstream.indexOf('\n__name('+name+',',start)
  if(start<0||end<0)throw Error('Revalidate OpenPineScript '+name)
  const original=upstream.slice(start,end)
  if(typeof replacements==='string'){
    const signature=original.indexOf(' {\n')
    if(signature<0)throw Error('Revalidate OpenPineScript '+name+' signature')
    return upstream.slice(0,start)+original.slice(0,signature+3)+replacements+'\n}'+upstream.slice(end)
  }
  let body=original
  for(const [site,next] of replacements){
    if(body.split(site).length!==2)throw Error('Revalidate OpenPineScript '+name+' at '+site)
    body=body.replace(site,()=>next)
  }
  return upstream.slice(0,start)+body+upstream.slice(end)
}

export function adaptLegacySeries(upstream:string){
  upstream=adaptLegacyRsi(upstream)
  // These legacy views share the session accumulator for both spellings.
  // TradingView's variable form uses the current bar's HLC3.
  const versionRegistry='var REGISTRY = {\n  ...GENERATED,'
  if(upstream.split(versionRegistry).length!==2)throw Error('Revalidate OpenPineScript legacy VWAP registration')
  upstream=upstream.replace(versionRegistry,()=>`
    const stockLegacyVwap = {
      ...GENERATED.vwap, args:["x"], is_getter:true,
      ref(ctx, source) {
        // The v1 and v2 compilers accept the named x but use HLC3.
        const typical = source === undefined || (ctx.profile.version < 3 && ctx.keywordArguments.has("x"));
        return vwap(ctx, typical ? (val5(ctx.high) + val5(ctx.low) + val5(ctx.close)) / 3 : source);
      },
    };
    BASE_REGISTRY.vwap=stockLegacyVwap;
    V4_VIEW.vwap=stockLegacyVwap;
    const stockLegacyTrueRange = {
      ...GENERATED.tr, args:["handle_na"], returns:{kind:"series",type:"float"},
      ref(ctx,handleNa=false) {
        const previousClose = ctx.currentBarIndex>0 ? val5(ctx.vars.get(PREFIX+"close").get(1)) : NaN;
        if (Number.isNaN(previousClose)) return val5(handleNa) ? ctx.high-ctx.low : NaN;
        return Math.max(ctx.high-ctx.low,Math.abs(ctx.high-previousClose),Math.abs(ctx.low-previousClose));
      },
    };
    BASE_REGISTRY.tr=stockLegacyTrueRange;
    V4_VIEW.tr=stockLegacyTrueRange;
    V4_VIEW.alma={...GENERATED.alma,args:["series","length","offset","sigma","floor"]};
    ${versionRegistry}`)
  // Pine v1–v4 keeps the sign of infinity for numeric comparisons. The
  // explicit na() and nz() calls test whether its numeric input is finite.
  for(const name of ['na','nz']){
    upstream=replaceFunction(upstream,name,[
      ['typeof v2 === "number" && isNaN(v2)','typeof v2 === "number" && !Number.isFinite(v2)'],
    ])
  }
  upstream=replaceFunction(upstream,'valuewhen',[
    ['  const occurrence = Math.floor(val5(occurrenceInput));',`  const occurrence = Math.floor(val5(occurrenceInput));
  if (occurrence < 0) {
    if (ctx.stockMetadataOnly) return NaN;
    throw Error("Error on bar " + ctx.currentBarIndex + ": Invalid value of the 'occurrence' argument (" +
      occurrence + ") in the 'valuewhen' function. It must be >= 0.");
  }`],
    ['  if (occurrence < 0 || occurrence >= state.history.length) return NaN;',
     '  if (occurrence >= state.history.length) return NaN;'],
  ])
  const registry='var GENERATED = getGeneratedRegistry();'
  if(upstream.split(registry).length!==2)throw Error('Revalidate OpenPineScript offset registration')
  upstream=upstream.replace(registry,()=>registry+`
    GENERATED.offset = {
      uses_context:true, args:["series","offset"], is_getter:false, is_value:false, returns:{kind:"series",type:"any"},
      ref(ctx,source,lag) {
        const bars=Number(val(lag));
        if(Number.isNaN(bars))return NaN;
        if(!Number.isSafeInteger(bars)||bars<=0){
          if(ctx.stockMetadataOnly)return NaN;
          throw Error("offset() requires a positive integer at bar "+ctx.currentBarIndex+" (received "+bars+")");
        }
        const series=source instanceof Series ? source : ctx.new_anon(PREFIX+"offset_"+ctx.callStack.path,source);
        return ctx.get(series,bars,series.id);
      }
    };
    const stockLegacyCalendarSeries=new Set(["time","year","month","weekofyear","dayofmonth","dayofweek","hour","minute","second"]);
    function stockLegacySeriesArgument(node,visitor,seen=new Set()) {
      const {scopes}=visitor;
      if(isRule(node,"IdContext")){
        const name=node.getText(), definitions=scopes.scopesOf?.get(name)??[];
        const at=node.start?.tokenIndex;
        if(definitions.some(scope=>scope && scope.start<=at && at<=scope.stop))return false;
        if(definitions.includes(null)){
          if(scopes.mutated.has(name) && !scopes.functionScoped.has(name))return true;
          const initial=scopes.inits?.get(name);
          return Boolean(initial && !seen.has(initial) &&
            stockLegacySeriesArgument(initial,visitor,new Set(seen).add(initial)));
        }
        if(scopes.bound.has(name))return false;
        const entry=visitor.registry[name];
        return RUNTIME_GLOBALS.has(name) || stockLegacyCalendarSeries.has(name) ||
          Boolean(entry?.is_getter && entry.returns?.kind==="series");
      }
      if(isRule(node,"Sqbr_exprContext") && node.arith_expr(0))return true;
      if(isRule(node,"Fun_callContext")){
        const callee=node.id().getText(), entry=visitor.registry[callee];
        if(visitor.userFunctions.has(callee) || callee==="input")return false;
        if(callee==="time" || callee==="security" || (entry?.uses_context && entry.returns?.kind==="series"))return true;
        return stockLegacySeriesArgument(node.fun_actual_args(),visitor,seen);
      }
      if(isRule(node,"Kw_argContext"))
        return stockLegacySeriesArgument(node.arith_expr()??node.arith_exprs(),visitor,seen);
      return kids(node).some(child=>stockLegacySeriesArgument(child,visitor,seen));
    }
    function stockLegacyDiagnosticSite(ctx,version) {
      if(version===1)return {start:{line:1,column:0}};
      while(ctx.parent && !["Global_stmt_contentContext","Local_stmt_contentContext"].includes(ruleName(ctx)))
        ctx=ctx.parent;
      return ctx;
    }
    function stockLegacyMissingFunction(ctx,version,name) {
      const {line,column}=stockLegacyDiagnosticSite(ctx,version).start;
      throw Object.assign(new Error("Could not find function or function reference '"+name+"'."),{
        pine:{line,col:column},stockNativeDiagnostic:true
      });
    }
    function stockEarlyMergeError(visitor,ctx,message) {
      const error=visitor.err(stockLegacyDiagnosticSite(ctx,visitor.version),(visitor.version===1?"Error: ":"")+message);
      error.stockNativeDiagnostic=true;
      throw error;
    }
    ${legacyValueWhenChecks}
    function stockCheckLegacyVwapCall(ctx,visitor) {
      const actual=ctx.fun_actual_args();
      const pos=actual?.pos_args() ? visitor.positionalArgs(actual.pos_args()) : [];
      const named=actual?.kw_args()?.kw_arg()??[];
      const unknown=named.find(arg=>arg.id().getText()!=="x");
      const count=pos.length+named.length;
      if(count===1 && !unknown)return;
      const {version}=visitor;
      const at=stockLegacyDiagnosticSite(ctx,version);
      if(version===4){
        if(unknown){
          const argument=unknown.arith_expr()??unknown.arith_exprs();
          const type=inferredTypeOf(argument)??visitor.scopes.staticTypes.get(argument.getText())??
            (isStaticallyBool(argument,visitor.scopes.booleans)?"bool":"float");
          const qualified=stockLegacySeriesArgument(argument,visitor)?"series["+type+"]":"literal "+type;
          throw visitor.err(at,"Unknown argument '"+unknown.id().getText()+"' of type '"+qualified+"'");
        }
        throw visitor.err(at,count ? "Too much arguments" : "Unassigned argument x");
      }
      const types=[...pos,...named.map(arg=>arg.arith_expr()??arg.arith_exprs())].map(arg=>{
        if(stockLegacySeriesArgument(arg,visitor))return "series";
        const type=inferredTypeOf(arg);
        return type ? "literal"+(version<3?"__":" ")+type : "unknown";
      });
      throw visitor.err(at,(version===1?"Error: ":"")+"Cannot call \`vwap\` with arguments ("+types.join(", ")+
        "); available overloads: vwap(series) => series");
    }
    function stockCheckLegacyAlmaCall(ctx,visitor) {
      const actual=ctx.fun_actual_args();
      const positional=actual?.pos_args() ? visitor.positionalArgs(actual.pos_args()) : [];
      const named=actual?.kw_args()?.kw_arg()??[];
      const length=named.find(arg=>arg.id().getText()==="length")??positional[1];
      if(!length || !stockLegacySeriesArgument(length,visitor))return;
      const {version}=visitor, separator=version<3?"__":" ";
      const types=[...positional,...named.map(arg=>arg.arith_expr()??arg.arith_exprs())].map(arg=>{
        if(stockLegacySeriesArgument(arg,visitor))return "series";
        const type=inferredTypeOf(arg);
        return type ? "literal"+separator+(type==="int"?"integer":type) : "unknown";
      });
      throw visitor.err(stockLegacyDiagnosticSite(ctx,version),(version===1?"Error: ":"")+
        "Cannot call \`alma\` with arguments ("+types.join(", ")+"); available overloads: alma(series, integer, float, float) => series;");
    }
    function stockLegacyExtreme(ctx,source,length,min,offset,waitForLength=true,countSamples=false) {
      const state=ctx.getPersistentState(() => ({
        buffer:[],dequeVals:[],dequeIdxs:[],globalIdx:0,prevLength:0,sampleBars:[],evaluations:0
      }));
      const value=globalThis.stockFinitePineNumber(val5(source));
      if(!Number.isNaN(value))state.sampleBars.push(ctx.currentBarIndex);
      updateMonotonicDeque(state,value,length,min,true);
      const discard=state.sampleBars.length-state.buffer.length;
      if(discard)state.sampleBars.splice(0,discard);
      state.evaluations++;
      const count=countSamples?state.globalIdx:state.evaluations;
      if((count<Math.floor(val5(length)) && waitForLength) || !state.dequeVals.length)return NaN;
      if(!offset)return state.dequeVals[0];
      const firstRetained=state.globalIdx-state.sampleBars.length;
      return state.sampleBars[state.dequeIdxs[0]-firstRetained]-ctx.currentBarIndex;
    }
    function stockLegacyCross(ctx,xInput,yInput,direction) {
      const x=val5(xInput), y=val5(yInput);
      if(Number.isNaN(x)||Number.isNaN(y))return NaN;
      const side=x>y ? 1 : x<y ? -1 : 0;
      const state=ctx.getPersistentState(() => ({side:NaN}));
      const previous=state.side;
      if(!direction && !side)return false;
      state.side=side;
      return direction ? side===direction && (previous===0 || previous===-side) : previous===-side;
    }
    function stockLegacyTrend(ctx,source,length,up) {
      const value=val5(source);
      const state=ctx.getPersistentState(() => ({previous:NaN,count:0}));
      const previous=state.previous;
      state.previous=value;
      if(!Number.isNaN(value) && !Number.isNaN(previous))
        state.count=(up ? value>previous : value<previous) ? state.count+1 : 0;
      return state.count>=Math.floor(val5(length));
    }
    function stockLegacyPivot(ctx,source,leftInput,rightInput,high) {
      const [value,left,right]=pivotArgs(source,leftInput,rightInput,high ? ctx.high : ctx.low);
      const width=left+right+1;
      const {buffer}=ctx.getPersistentState(() => ({buffer:[]}));
      buffer.push(value);
      const limit=Math.max(MAX_BUFFER_SIZE,Number.isFinite(width)?width:0);
      if(buffer.length>limit+500)buffer.splice(0,buffer.length-limit);
      if(!(left>=0 && right>=0 && buffer.length>=width))return NaN;
      const candidateIndex=buffer.length-1-right, candidate=buffer[candidateIndex];
      if(Number.isNaN(candidate))return NaN;
      let remaining=width;
      for(let i=buffer.length-1;i>=0 && remaining>0;i--){
        const sample=buffer[i];
        if(Number.isNaN(sample))continue;
        remaining--;
        if((high ? sample>candidate : sample<candidate) || (sample===candidate && i>candidateIndex))return NaN;
      }
      return candidate;
    }
    function stockLegacyMomentWindow(ctx,value,length,trackSquares) {
      if(!(length>=1))return;
      const state=ctx.getPersistentState(() => ({
        buffer:[],length:0,steps:0,sum:{value:0,error:0},squares:{value:0,error:0}
      }));
      const appended=Number.isFinite(value);
      if(appended)state.buffer.push(value);
      const buffer=state.buffer;
      const start=Math.max(0,buffer.length-length);
      const add=(sample,sign) => {
        addCompensated(state.sum,sign*sample);
        if(trackSquares)addCompensated(state.squares,sign*(sample*sample));
      };
      if(state.length!==length || (appended && ++state.steps>=HEAL_SMA_INTERVAL)){
        state.sum.value=state.sum.error=0;
        state.squares.value=state.squares.error=0;
        state.length=length;
        state.steps=0;
        for(let i=start;i<buffer.length;i++)add(buffer[i],1);
      }else if(appended){
        add(value,1);
        if(start>0)add(buffer[start-1],-1);
      }
      if(buffer.length>MAX_BUFFER_SIZE && buffer.length>length+500)
        buffer.splice(0,buffer.length-length-500);
      if(buffer.length<length)return;
      return state;
    }
    function stockLegacyCarrySample(ctx,state,value,length) {
      const index=ctx.currentBarIndex;
      const {buffer,lastBar}=state;
      if(ctx.profile.version===4 && lastBar!==undefined){
        const previous=buffer.at(-1);
        const skipped=Math.min(index-lastBar-1,Math.max(MAX_BUFFER_SIZE,length));
        for(let i=0;i<skipped;i++)buffer.push(previous);
      }
      state.lastBar=index;
      buffer.push(value);
    }
    // Fixed-length v4 calls select slots by chart bar. A skipped bar can
    // therefore read the slot written one rotation earlier.
    function stockLegacyLinregSamples(ctx,state,source,value,length) {
      stockLegacyCarrySample(ctx,state,value,length);
      if(ctx.profile.version!==4 || !(length>=1))return;
      const index=ctx.currentBarIndex;
      state.firstLength??=length;
      if(state.firstLength!==length)state.seriesLength=true;
      if(state.seriesLength)return;
      const size=length+1;
      if(!state.slots){
        state.slots=[];
        for(let bar=Math.max(0,index-length);bar<index;bar++){
          const sample=source instanceof Series ? val5(source.get(index-bar)) : value;
          state.slots[bar%size]={bar,value:sample};
        }
      }
      state.slots[index%size]={value};
      return offset => {
        const bar=index-offset;
        if(bar<0)return NaN;
        const slot=state.slots[bar%size];
        return slot && (slot.bar===undefined || slot.bar===bar) ? slot.value : 0;
      };
    }
    function stockLegacyCheckWindowLength(ctx,length,name) {
      if(ctx.stockMetadataOnly||ctx.stockScanningInputs)return;
      const missing=Number.isNaN(length);
      if(missing&&name.startsWith("percentile_") || length>0)return;
      const reason=missing ? " in the '"+name+"' function. It must not be na"
        : " ("+length+") in the '"+name+"' function. It must be > 0.";
      const code=missing?"RE10003":"RE10001";
      throw Error(code+" · Error on bar "+ctx.currentBarIndex+": Invalid value of the 'length' argument"+reason);
    }
    function stockLegacyPercentile(ctx,sourceInput,lengthInput,percentageInput,linear) {
      const length=Math.floor(val5(lengthInput));
      stockLegacyCheckWindowLength(ctx,length,linear?"percentile_linear_interpolation":"percentile_nearest_rank");
      if(!(length>=1))return NaN;
      const value=val5(sourceInput), rate=val5(percentageInput)/100;
      const state=ctx.getPersistentState(() => ({buffer:[],held:[],ranked:[]}));
      stockLegacyCarrySample(ctx,state,value,length);
      const {buffer,held,ranked}=state;
      const removeOldest=() => {
        const value=held.shift();
        const position=ranked.findIndex(entry=>entry===value || Number.isNaN(entry) && Number.isNaN(value));
        ranked.splice(position,1);
      };
      const insert=sample => {
        const position=ranked.findIndex(entry=>sample<=entry);
        ranked.splice(position<0?ranked.length:position,0,sample);
      };
      while(held.length>length)removeOldest();
      while(held.length<length && buffer.length>held.length+1){
        const previous=buffer.at(-held.length-2);
        held.unshift(previous);
        insert(previous);
      }
      held.push(value);
      insert(value);
      if(held.length>length)removeOldest();
      const keep=Math.max(MAX_BUFFER_SIZE,length+1);
      if(buffer.length>keep+500)buffer.splice(0,buffer.length-keep);
      if(held.length<length)return NaN;
      const position=Math.max(0,Math.min(rate*length-(linear?0.5:0),linear?length-1:length));
      if(!linear)return ranked[Math.max(0,Math.ceil(position)-1)];
      const lo=Math.floor(position);
      return lo>=length-1 ? ranked[lo] : ranked[lo]+(position-lo)*(ranked[lo+1]-ranked[lo]);
    }
    function stockTupleFloat(node,visitor,seen=new Set()){
      const value=unwrap2(node);
      if(!value || seen.has(value))return false;
      if(isProvablyFloat(value,visitor.scopes))return true;
      const next=new Set(seen).add(value);
      if(isRule(value,"IdContext"))
        return stockTupleFloat(visitor.scopes.inits.get(value.getText()),visitor,next);
      if(isRule(value,"Ternary_exprContext") && value.COND())
        return value.ternary_expr().some(branch=>stockTupleFloat(branch,visitor,next));
      return false;
    }
    function stockCheckLegacyTupleBranches(ctx,arith,visitor){
      const branches=arith?.if_expr?.()?.stmts_block?.()??[];
      if(branches.length!==2)return;
      const shape=branch=>{
        const tail=lastContents(branch)?.at(-1);
        const list=tail?.arith_exprs?.()?.arith_expr?.();
        if(list){
          const types=list.map(value=>{
            if(unwrap2(value)?.getText()==="float(na)")return "input float";
            if(stockTupleFloat(value,visitor) && stockLegacySeriesArgument(value,visitor))return "series[float]";
          });
          return types.every(Boolean)?{literal:true,types}:undefined;
        }
        const call=unwrap2(tail?.arith_expr?.()??tail?.fun_call?.());
        if(!isRule(call,"Fun_callContext"))return;
        const name=call.id().getText(),result=visitor.registry[name]?.returns;
        if(visitor.userFunctions.has(name)||result?.kind!=="tuple"||
          !result.itemTypes?.every(item=>item.kind==="series" && /(?:^| )float$/.test(item.type)))return;
        return {literal:false,types:result.itemTypes.map(()=>"series[float]")};
      };
      const [left,right]=branches.map(shape);
      if(!left||!right)return false;
      if(left.literal!==right.literal)
        throw visitor.err(ctx,"Return type of one of the 'if' blocks is not compatible with return type of other block(s) (["+
          left.types.join(", ")+"]; ["+right.types.join(", ")+"])");
      return left.types.length===ctx.ids_array().id().length && left.types.length===right.types.length &&
        left.types.every((type,index)=>type===right.types[index]);
    }`)

  const tupleCheck='  checkTupleSource(ctx, ids) {\n    const arith = ctx.arith_expr();\n    const findFunCall'
  if(upstream.split(tupleCheck).length!==2)throw Error('Revalidate OpenPineScript v4 tuple branches')
  upstream=upstream.replace(tupleCheck,()=>tupleCheck.replace('    const findFunCall',
    '    if(this.version===4 && stockCheckLegacyTupleBranches(ctx,arith,this))return;\n    const findFunCall'))

  // The early highest() overloads and v1 offset() require an integer whose
  // value is available on the first bar. Follow global aliases and expressions
  // using the compiler's parse tree and scope information.
  const callSite='    const isUserDefined = this.userFunctions.has(originalName);'
  if(upstream.split(callSite).length!==2)throw Error('Revalidate OpenPineScript legacy series call arguments')
  const strategyContext='    if (originalName.startsWith("strategy.")) {\n      this.enforceStrategyContext(originalName, ctx);'
  if(upstream.split(strategyContext).length!==2)throw Error('Revalidate OpenPineScript strategy call resolution')
  // The trade counters exist in early versions. Their per-trade functions arrived in v5.
  upstream=upstream.replace(strategyContext,()=>`
    if(this.version<=4 && !this.userFunctions.has(originalName) &&
       (originalName.startsWith("strategy.opentrades.") || originalName.startsWith("strategy.closedtrades.")))
      stockLegacyMissingFunction(ctx,this.version,originalName);
`+strategyContext)
  const unavailableCall='    if (!this.registry[originalName] && !this.userFunctions.has(originalName) && originalName in REGISTRY) {'
  if(upstream.split(unavailableCall).length!==2)throw Error('Revalidate OpenPineScript legacy unavailable functions')
  upstream=upstream.replace(unavailableCall,()=>unavailableCall+`
      if(this.version<=4 && originalName==="strategy.default_entry_qty" ||
          this.version<=3 && (originalName==="cmo" || originalName==="financial"))
        stockLegacyMissingFunction(ctx,this.version,originalName);
      if(this.version===3 && (originalName==="wpr" || originalName==="int"))
        throw this.err(stockLegacyDiagnosticSite(ctx,this.version),"Could not find function or function reference '"+originalName+"'.");`)
  upstream=upstream.replace(callSite,()=>callSite+`
    if(!isUserDefined && originalName==="trix")stockLegacyMissingFunction(ctx,this.version,originalName);
    if(!isUserDefined && this.version===4 && originalName==="pivot_point_levels")
      throw this.err(stockLegacyDiagnosticSite(ctx,this.version),"Could not find function or function reference 'pivot_point_levels'.");
    if(!isUserDefined && this.version<=2 && originalName==="tr"){
      const {pos,named}=stockLegacyActual(ctx,this);
      if(named.some(arg=>arg.name==="handle_na")){
        const types=[...pos,...named.map(arg=>arg.value)].map(arg=>{
          if(stockLegacySeriesArgument(arg,this))return "series";
          const type=inferredTypeOf(arg);
          return type ? "literal__"+(type==="int"?"integer":type) : "unknown";
        });
        throw this.err(stockLegacyDiagnosticSite(ctx,this.version),(this.version===1?"Error: ":"")+
          "Cannot call \`tr\` with arguments ("+types.join(", ")+"); available overloads: tr(bool) => series;");
      }
    }
    if(!isUserDefined && this.version<=4 && originalName==="vwap")stockCheckLegacyVwapCall(ctx,this);
    if(!isUserDefined && this.version<=3 && originalName==="alma")
      (this.stockLegacyAlmaCalls??=[]).push(ctx);
    const earlyHighest=this.version<=3 && originalName==="highest";
    const earlyVwma=this.version<=3 && originalName==="vwma";
    const earlyOffset=this.version===1 && originalName==="offset";
    const earlyPlot=this.version<=3 && originalName==="plot";
    if(!isUserDefined && (earlyHighest || earlyVwma || earlyOffset || earlyPlot)){
      const parameter=earlyHighest||earlyVwma?"length":"offset";
      const actual=ctx.fun_actual_args();
      const pos=actual?.pos_args() ? this.positionalArgs(actual.pos_args()) : [];
      const keywords=actual?.kw_args()?.kw_arg()??[];
      const named=keywords.find(kw=>kw.id().getText()===parameter);
      const argument=named ?? (earlyPlot ? pos[this.registry.plot.args.indexOf("offset")] : earlyHighest && pos.length===1 ? pos[0] : pos[1]);
      if(argument && stockLegacySeriesArgument(argument,this)){
        if(earlyVwma){
          const source=keywords.find(kw=>kw.id().getText()==="source")??pos[0];
          const location=stockLegacyDiagnosticSite(ctx,this.version);
          if(source && stockLegacySeriesArgument(source,this))
            throw this.err(location,(this.version===1?"Error: ":"")+
              "Cannot call \`vwma\` with arguments (series, series); available overloads: vwma(series, integer) => series;");
          throw this.err(location,"vwma() requires a simple int length in Pine Script v"+this.version);
        }
        throw this.err(argument,originalName+"() requires a simple int "+parameter+" in Pine Script v"+this.version);
      }
    }
    if(this.version<=4){
      if(isUserDefined && this.scopes.stockValueWhenFunctions)stockValueWhenFunction(ctx,this);
      else if(!isUserDefined && originalName==="valuewhen")stockCheckLegacyValueWhen(ctx,this);
    }`)

  // Session.compile samples a dummy bar to discover script inputs. The positive
  // offset check belongs to chart execution, where the selected input is known.
  const metadataProbe='      ctx.setBar(0, 1, 1, 1, 1, 1);\n      exec();'
  if(upstream.split(metadataProbe).length!==2)throw Error('Revalidate OpenPineScript metadata execution')
  upstream=upstream.replace(metadataProbe,()=>`      ctx.stockMetadataOnly=true;
${metadataProbe}`)

  const multiplication=`    const parts2 = ctx.unary_expr().map((e) => this.visit(e));
    if (parts2.length === 1) return parts2[0];
    let out = parts2[0];
    for (let i = 1; i < parts2.length; i++) {
      out = this.emitMultOp(out, this.operatorBefore(ctx, i), parts2[i], ctx, i);
    }`
  if(upstream.split(multiplication).length!==2)throw Error('Revalidate OpenPineScript arithmetic grouping')
  upstream=upstream.replace(multiplication,()=>`    const operands = ctx.unary_expr();
    let out = this.visit(operands[0]);
    for (let i = 1; i < operands.length; i++) {
      const operator = this.operatorBefore(ctx, i);
      if (this.version <= 4 && operator === "*") {
        // The old compiler binds a series remainder after the multiplication.
        // A const remainder is folded independently before it is multiplied.
        const right = unwrap2(operands[i]);
        if (isRule(right, "Mult_exprContext") && right.unary_expr().length === 2 &&
            this.operatorBefore(right, 1) === "%" && !isConstNumber(right, this.scopes)) {
          const [dividend, divisor] = right.unary_expr();
          out = "(" + this.emitMultOp(out, "*", this.visit(dividend), ctx, i) + " % " + this.visit(divisor) + ")";
          continue;
        }
      }
      out = this.emitMultOp(out, operator, this.visit(operands[i]), ctx, i);
    }`)

  // The legacy functions use the latest non-na window. Accumulate both
  // moments without discarding the low bits before evaluating the variance.
  for(const name of ['sma','sum','variance','bb']){
    const trackSquares=name==='variance'||name==='bb'
    const result=name==='sma'?'total/length':name==='sum'?'total':
      name==='variance'?'pineMomentVariance(total,state.squares.value+state.squares.error,length,true)':
        '[middle,middle+deviation,middle-deviation]'
    const bands=name==='bb'?`
    const middle=total/length;
    const deviation=mult*Math.sqrt(pineMomentVariance(total,state.squares.value+state.squares.error,length,true));`:''
    upstream=replaceFunction(upstream,name,[
      ['  const state = ctx.getPersistentState', `  if(ctx.profile.version<=4){
    const state=stockLegacyMomentWindow(ctx,source2,length,${trackSquares});
    if(!state)return ${name==='bb'?'[NaN,NaN,NaN]':'NaN'};
    const total=state.sum.value+state.sum.error;${bands}
    return ${result};
  }
  const state = ctx.getPersistentState`],
    ])
  }
  upstream=replaceFunction(upstream,'alma',[
    ['sigmaInput = 6) {', 'sigmaInput = 6, floorInput = false) {'],
    ['  state.buffer.push(source2);', '  stockLegacyCarrySample(ctx,state,source2,length);'],
    ['  const m2 = offset * (length - 1);',
      '  const peak=offset*(length-1);\n  const m2=val5(floorInput) ? Math.floor(peak) : peak;'],
  ])
  upstream=replaceFunction(upstream,'cog',[
    ['  state.buffer.push(source2);', `  stockLegacyCarrySample(ctx,state,source2,length);
  // The sum uses the actual calls, skipping missing inputs. The weighted
  // numerator below uses carried chart-bar values.
  const sum=ctx.profile.version===4 ? sub(ctx,"cog_sum",()=>stockLegacyMomentWindow(ctx,source2,length,false)) : undefined;`],
    ['  let num4 = 0, den = 0;', `  if(ctx.profile.version===4){
    const denominator=sum ? sum.sum.value+sum.sum.error : NaN;
    let numerator=0;
    for(let offset=0;offset<length;offset++)
      numerator+=state.buffer[state.buffer.length-1-offset]*(offset+1);
    return denominator===0 ? NaN : -numerator/denominator;
  }
  let num4 = 0, den = 0;`],
    ['  return den === 0 ? 0 : -num4 / den;', '  return den===0 ? NaN : -num4/den;'],
  ])
  upstream=replaceFunction(upstream,'swma',[
    ['  state.buffer.push(source2);\n  if (state.buffer.length > 4) state.buffer.shift();',
      '  stockLegacyCarrySample(ctx,state,source2,4);\n  if(state.buffer.length>4)state.buffer.splice(0,state.buffer.length-4);'],
  ])
  upstream=replaceFunction(upstream,'wpr',[
    ['const h = highest(ctx, ctx.high, length);',
      'const h=ctx.profile.version===4 ? stockLegacyExtreme(ctx,ctx.high,length,false,false,false) : highest(ctx,ctx.high,length);'],
    ['const l = lowest(ctx, ctx.low, length);',
      'const l=ctx.profile.version===4 ? stockLegacyExtreme(ctx,ctx.low,length,true,false,false) : lowest(ctx,ctx.low,length);'],
    ['  if (h === l) return 0;',
      '  if(ctx.profile.version===4 && ctx.currentBarIndex+1<length)return NaN;\n  if (h === l) return 0;'],
  ])
  upstream=replaceFunction(upstream,'tsi',[
    ['  if (isNaN(source2)) return NaN;', '  if (isNaN(source2)) { state.prevSrc=NaN; return NaN; }'],
    ['return apcSmooth === 0 ? 0 : pcSmooth / apcSmooth;', 'return apcSmooth === 0 ? NaN : pcSmooth / apcSmooth;'],
  ])
  upstream=replaceFunction(upstream,'cci',[
    ['  return (source2 - ma) / (0.015 * (meanDev / length));',
      '  if(ctx.profile.version<=4 && meanDev===0)return 0;\n  return (source2 - ma) / (0.015 * (meanDev / length));'],
  ])
  upstream=replaceFunction(upstream,'bbw',[
    ['  const basis = sub(ctx, "bbw_basis", () => sma(ctx, source2, length));',`  if(ctx.profile.version<=4){
    const [basis,upper,lower]=bb(ctx,source2,length,multInput);
    return basis===0 ? NaN : ((upper-lower)/basis)*100;
  }
  const basis = sub(ctx, "bbw_basis", () => sma(ctx, source2, length));`],
  ])
  upstream=replaceFunction(upstream,'correlation',`  const x=val5(source1Input), y=val5(source2Input);
  const length=Math.floor(val5(lengthInput));
  const mean=(tag,value,squares) => sub(ctx,tag,()=>{
    const state=stockLegacyMomentWindow(ctx,value,length,squares);
    if(!state)return [NaN,NaN];
    const {sum}=state;
    const second=squares ? (state.squares.value+state.squares.error)/length : NaN;
    return [(sum.value+sum.error)/length,second];
  });
  const [xMean,xxMean]=mean("corr_x",x,true);
  const [yMean,yyMean]=mean("corr_y",y,true);
  const [productMean]=mean("corr_product",x*y,false);
  return pineCorrelation(xMean,yMean,productMean,xxMean,yyMean);`)
  upstream=replaceFunction(upstream,'linreg',[
    ['  state.buffer.push(source2);','  const sample=stockLegacyLinregSamples(ctx,state,sourceInput,source2,length);'],
    ['  if (state.buffer.length < length) return NaN;',
      '  if (!(length>=1) || (sample ? ctx.currentBarIndex+1 : state.buffer.length)<length)return NaN;'],
    ['    const y = state.buffer[start + i];','    const y = sample ? sample(length-1-i) : state.buffer[start+i];'],
  ])
  upstream=replaceFunction(upstream,'percentrank',[
    ['  const length = Math.floor(val5(lengthInput));',
      '  const length = Math.floor(val5(lengthInput));\n  stockLegacyCheckWindowLength(ctx,length,"percentrank");'],
    ['  state.buffer.push(source2);','  stockLegacyCarrySample(ctx,state,source2,length);'],
    ['  return count / length * 100;', '  return (count * 100) / length;'],
  ])
  upstream=replaceFunction(upstream,'range2',`  const length=Math.floor(val5(lengthInput));
  stockLegacyCheckWindowLength(ctx,length,"range");
  if(!(length>=1))return NaN;
  const hi=sub(ctx,"range_hi",()=>stockLegacyExtreme(ctx,sourceInput,length,false,false,true,true));
  const lo=sub(ctx,"range_lo",()=>stockLegacyExtreme(ctx,sourceInput,length,true,false,true,true));
  return Math.max(Number.MIN_VALUE,hi)-lo;`)
  upstream=replaceFunction(upstream,'median',[
    ['  const w = window(ctx, val5(sourceInput), length);',
      '  const state=stockLegacyMomentWindow(ctx,val5(sourceInput),length,false);\n  const w=state?.buffer.slice(-length)??[];'],
  ])
  for(const [name,linear] of [['percentile_nearest_rank',false],['percentile_linear_interpolation',true]] as const){
    upstream=replaceFunction(upstream,name,
      `  return stockLegacyPercentile(ctx,sourceInput,lengthInput,percentageInput,${linear});`)
  }
  upstream=replaceFunction(upstream,'kc',[
    [`  const trueRange = sub(ctx, "kc_tr", () => tr(ctx));
  const span = useTrueRangeInput === false ? ctx.high - ctx.low : trueRange;`,
    `  let span;
  if(ctx.profile.version<=4){
    const prevClose=ctx.currentBarIndex>0 ? val5(ctx.vars.get(PREFIX+"close").get(1)) : NaN;
    span=ctx.truthy(useTrueRangeInput)
      ? Math.max(ctx.high-ctx.low,Math.abs(ctx.high-prevClose),Math.abs(ctx.low-prevClose))
      : ctx.high-ctx.low;
  }else{
    const trueRange=sub(ctx,"kc_tr",()=>tr(ctx));
    span=useTrueRangeInput===false ? ctx.high-ctx.low : trueRange;
  }`],
  ])
  upstream=replaceFunction(upstream,'kcw',[
    ['  return (upper - lower) / basis;',
      '  if(ctx.profile.version<=4 && basis===0)return NaN;\n  return (upper - lower) / basis;'],
  ])
  upstream=replaceFunction(upstream,'dmi',`  const state = ctx.getPersistentState(() => ({}));
  const previousClose = ctx.currentBarIndex > 0 ? val5(ctx.vars.get(PREFIX+"close").get(1)) : NaN;
  const current = pineDmi(state.current, ctx.high, ctx.low, previousClose, val5(diLengthInput), val5(adxSmoothingInput));
  state.current = current;
  return [current.plus, current.minus, current.adx];`)
  upstream=replaceFunction(upstream,'supertrend',`  if (ctx.stockMetadataOnly) return [NaN, NaN];
  const state = ctx.getPersistentState(() => ({}));
  const previousClose = ctx.currentBarIndex > 0 ? val5(ctx.vars.get(PREFIX+"close").get(1)) : NaN;
  const current = pineSupertrend(state.current, ctx.high, ctx.low, ctx.close, previousClose,
    val5(factorInput), val5(atrPeriodInput), ctx.currentBarIndex);
  state.current = current;
  return [current.line, current.direction];`)
  upstream=replaceFunction(upstream,'cmo',[
    ['const gain = isNaN(delta) ? 0 : Math.max(delta, 0);\n  const loss = isNaN(delta) ? 0 : -Math.min(delta, 0);',
      'const gain = delta >= 0 ? delta : 0;\n  const loss = delta >= 0 ? 0 : -delta;'],
    ['return total === 0 ? 0 : 100 * (gains - losses) / total;',
      'return total === 0 ? NaN : 100 * (gains - losses) / total;'],
  ])
  upstream=replaceFunction(upstream,'mfi',`  const value = val5(sourceInput);
  const length = val5(lengthInput);
  const state = ctx.getPersistentState(() => ({ previous: NaN }));
  const change = value - state.previous;
  state.previous = value;
  const upper = sub(ctx, "mfi_up", () => sum(ctx, ctx.volume * (change <= 0 ? 0 : value), length));
  const lower = sub(ctx, "mfi_down", () => sum(ctx, ctx.volume * (change >= 0 ? 0 : value), length));
  if (Number.isNaN(upper) || Number.isNaN(lower)) return NaN;
  return lower === 0 ? 100 : 100 - 100 / (1 + upper / lower);`)
  upstream=replaceFunction(upstream,'sar',[
    ['if (bar === 1) {','if (bar === 1 && ctx.currentBarIndex === 1) {'],
    ['    prevHigh2: NaN,','    prevHigh2: NaN,\n    previousCall: -1,'],
    ['    state.bars = bar + 1;','    state.bars = bar + 1;\n    state.previousCall = ctx.currentBarIndex;'],
    ['  if (state.isBelow) {\n    state.result = Math.min(state.result, state.prevLow);',
      '  const carried = state.previousCall < ctx.currentBarIndex - 1;\n  if (state.isBelow) {\n    state.result = Math.min(state.result, state.prevLow);'],
    ['Math.min(state.result, state.prevLow2)','Math.min(state.result, carried ? state.prevLow : state.prevLow2)'],
    ['Math.max(state.result, state.prevHigh2)','Math.max(state.result, carried ? state.prevHigh : state.prevHigh2)'],
  ])
  // Legacy WMA waits for length non-na inputs. Missing bars occupy a weighted
  // slot with the previous input, and their own output stays na.
  upstream=replaceFunction(upstream,'wma',[
    ['  const source2 = val5(sourceInput);','  let source2 = val5(sourceInput);'],
    ['    numerator: 0,\n    counter: 0,','    numerator: 0,\n    seen: 0,\n    counter: 0,'],
    ['  state.buffer.push(source2);', `  const legacy=ctx.profile.version<=4;
  const missing=legacy && !Number.isFinite(source2);
  if(missing) {
    if(!state.buffer.length)return NaN;
    source2=state.buffer.at(-1);
  } else if(legacy)state.seen++;
  state.buffer.push(source2);`],
    ['  if (state.buffer.length < length) return NaN;',
      '  if (missing || (legacy ? state.seen : state.buffer.length) < length) return NaN;'],
  ])
  for(const name of ['ema','rma']){
    upstream=replaceFunction(upstream,name,[
      ['  if (isNaN(source2)) return NaN;','  if (!Number.isFinite(source2)) return NaN;'],
    ])
  }
  upstream=replaceFunction(upstream,'ema',[
    ['state.prev = state.seed.reduce((a, b) => a + b, 0) / length;',`
    let seed=0, residual=0;
    for(const value of state.seed){
      const next=seed+value;
      residual+=globalThis.stockPineSumResidual(seed,value,next);
      seed=next;
    }
    state.prev=(seed+residual)/length;`],
    ['source2 * alpha + state.prev * (1 - alpha)', 'state.prev + alpha * (source2 - state.prev)'],
  ])
  upstream=replaceFunction(upstream,'cum',[
    ['  state.total += isNaN(source2) ? 0 : source2;',
      '  if(ctx.profile.version<=4 && !Number.isFinite(source2))return NaN;\n  state.total += isNaN(source2) ? 0 : source2;'],
  ])
  upstream=replaceFunction(upstream,'dev',[
    ['  const state = ctx.getPersistentState(() => ({ buffer: [] }));',
      '  const state = ctx.getPersistentState(() => ({ buffer: [],finiteSamples:0 }));\n  if(Number.isFinite(source2))state.finiteSamples++;'],
    ['  let sum2 = 0;\n  for (let i = start; i < state.buffer.length; i++) sum2 += state.buffer[i];',
      `  let sum2 = 0, infinite = false;
  for(let i=start;i<state.buffer.length;i++){
    const value=state.buffer[i];
    if(Number.isNaN(value))return NaN;
    if(!Number.isFinite(value))infinite=true;
    sum2+=value;
  }
  // The average uses finite samples, and deviations use the raw window.
  if(infinite)return state.finiteSamples>=length ? Infinity : NaN;`],
  ])
  upstream=replaceFunction(upstream,'rsi',[
    ['(ctx, sourceInput, lengthInput)','(ctx, sourceInput, lengthInput, legacyFlags=0)'],
    ['  const state = ctx.getPersistentState(() => ({ prevSrc: void 0 }));',
      `  if(ctx.profile.version<=4 && legacyFlags){
    if(Number.isNaN(source2) || Number.isNaN(length))return NaN;
    if(length===0)return 100;
    const denominator=1+source2/length;
    return denominator===0 ? NaN : 100-100/denominator;
  }
  const state = ctx.getPersistentState(() => ({ prevSrc: void 0 }));`],
    [`  if (isNaN(source2)) return NaN;
  if (state.prevSrc === void 0 || isNaN(state.prevSrc)) {
    state.prevSrc = source2;
    return NaN;
  }
  const change2 = source2 - state.prevSrc;
  state.prevSrc = source2;`,
    `  const previous=state.prevSrc;
  if(ctx.profile.version<=4 || !Number.isNaN(source2))state.prevSrc=source2;
  if(Number.isNaN(source2) || previous===void 0 || Number.isNaN(previous))return NaN;
  const change2=source2-previous;`],
  ])
  upstream=replaceFunction(upstream,'stoch',[
    ['  if (h === l) return 0;',`  if(ctx.profile.version<=4){
    const state=ctx.getPersistentState(() => ({previous:NaN}));
    if(h===l && source2!==l){
      state.previous=NaN;
      return NaN;
    }
    const result=100*(source2-l)/(h-l);
    if(!Number.isNaN(result))state.previous=result;
    return state.previous;
  }
  if (h === l) return 0;`],
  ])
  // Reuse the monotonic queue. Its indexes count included samples, while
  // the public *bars variants return offsets on the chart's bar index.
  // Keep the initial chart warm-up separate from missing source samples.
  upstream=replaceFunction(upstream,'updateMonotonicDeque',[
    ['lengthInput, isMin) {','lengthInput, isMin, omitNa=false) {'],
    ['  state.buffer.push(source2);',
      '  const appended=!omitNa || !Number.isNaN(source2);\n  if(appended)state.buffer.push(source2);\n  const newest=state.globalIdx-(appended?0:1);'],
    ['const idx = state.globalIdx - (state.buffer.length - 1 - i);','const idx = newest - (state.buffer.length - 1 - i);'],
    ['  } else {\n    if (isMin) {','  } else if(appended) {\n    if (isMin) {'],
    ['  state.globalIdx++;','  if(appended)state.globalIdx++;'],
  ])
  for(const [name,min,offset] of [
    ['highest',false,false],['lowest',true,false],['highestbars',false,true],['lowestbars',true,true],
  ] as const){
    upstream=replaceFunction(upstream,name,[
      ['  const state = ctx.getPersistentState',
        '  if(ctx.profile.version<=4)return stockLegacyExtreme(ctx,source2,length,'+min+','+offset+');\n  const state = ctx.getPersistentState'],
    ])
  }
  for(const [name,direction] of [['cross',0],['crossover',1],['crossunder',-1]] as const){
    upstream=replaceFunction(upstream,name,[
      ['  const x = val5(xInput);','  if(ctx.profile.version<=4)return stockLegacyCross(ctx,xInput,yInput,'+direction+');\n  const x = val5(xInput);'],
    ])
  }
  // Pine carries the streak across pairs touching na. The pivot candidate is
  // rightbars calls back, while its comparison window counts non-na samples.
  for(const [name,helper,parameters,flag] of [
    ['rising','stockLegacyTrend','sourceInput, lengthInput',true],
    ['falling','stockLegacyTrend','sourceInput, lengthInput',false],
    ['pivothigh','stockLegacyPivot','sourceInput, leftbarsInput, rightbarsInput',true],
    ['pivotlow','stockLegacyPivot','sourceInput, leftbarsInput, rightbarsInput',false],
  ] as const){
    const start=upstream.indexOf('function '+name+'(ctx, '+parameters+') {')
    const bodyStart=upstream.indexOf('\n',start)
    const end=upstream.indexOf('\n__name('+name+',',start)
    if(start<0 || bodyStart<0 || end<0)throw Error('Revalidate OpenPineScript '+name)
    upstream=upstream.slice(0,bodyStart)+'\n  return '+helper+'(ctx, '+parameters+', '+flag+');\n}'+upstream.slice(end)
  }
  return 'import { addCompensated, pineCorrelation, pineMomentVariance } from "stock-pine-moments";\n'+
    'import { pineDmi, pineSupertrend } from "stock-pine-direction";\n'+upstream
}
