import {adaptLegacyRender} from './pine-legacy-render-build.ts'

// OpenPineScript 0.2.0 exposes the request.* names from v5 onwards, but its
// v4 registry lacks the five earlier spellings and their enum constants.
// Register them where the native compiler resolves names and named arguments.
// Session.compile's metadata-only dry run has no host or market data.
export function adaptLegacyRequests(upstream: string) {
  const signatures: Record<string,string[]> = {
    financial: ['symbol','financial_id','period','gaps','ignore_invalid_symbol'],
    dividends: ['ticker','field','gaps','lookahead','ignore_invalid_symbol'],
    earnings: ['ticker','field','gaps','lookahead','ignore_invalid_symbol'],
    splits: ['ticker','field','gaps','lookahead','ignore_invalid_symbol'],
    quandl: ['ticker','gaps','index','ignore_invalid_symbol'],
  }
  const tickerFields = ['session.regular','session.extended','adjustment.none','adjustment.splits','adjustment.dividends']
  const fields = ['dividends.gross','dividends.net','earnings.actual','earnings.estimate','splits.numerator','splits.denominator',...tickerFields]
  const legacyDisplay = ['display.none','display.all']
  const functions = Object.entries(signatures).map(([kind,args]) =>
    `[${JSON.stringify(kind)}]:{...GENERATED["request.${kind}"],args:${JSON.stringify(args)},ref:(ctx,...values)=>ctx.stockLegacyEvent?.("${kind}",values.map(val)) ?? NaN}`)
  const mathConstants = ['math.pi','math.e','math.phi','math.rphi']
  const constants = [...fields,...mathConstants,...legacyDisplay].map(name => {
    const key=JSON.stringify(name),entry='GENERATED['+key+']'
    // Preserve the exact v4 constant observed in the original export.
    return '['+key+']:'+(name==='math.rphi'?'{...'+entry+',ref:0.6180339887498948}':entry)
  })
  const comparisons = [
    ['eq','Math.abs(x-y)<=FLOAT_TOLERANCE','x==y'],
    ['ne','Math.abs(x-y)>FLOAT_TOLERANCE','x!=y'],
    ['lt','x-y < -FLOAT_TOLERANCE','x<y'],
    ['le','x-y <= FLOAT_TOLERANCE','x<=y'],
    ['gt','x-y > FLOAT_TOLERANCE','x>y'],
    ['ge','x-y >= -FLOAT_TOLERANCE','x>=y'],
  ].map(([name,numeric,fallback])=>`function safe_${name}(a, b) {
    const x = typeof a === "number" ? a : val2(a), y = typeof b === "number" ? b : val2(b);
    if (Number.isNaN(x) || Number.isNaN(y)) return NaN;
    if (typeof x === "number" && typeof y === "number") {
      return ${numeric};
    }
    return ${fallback};
}
__name(safe_${name}, "safe_${name}");`).join('\n')
  const previousComparisons = /function safe_eq\(a, b\) \{[\s\S]+?__name\(safe_ge, "safe_ge"\);/g
  if([...upstream.matchAll(previousComparisons)].length!==1)throw Error('Revalidate OpenPineScript numeric comparison methods')
  upstream=upstream.replace(previousComparisons,()=>comparisons)
  const outerHistory=/  \/\*\*\n   \* [^\n]+ on a variable from outside the running function\.[\s\S]+?\n  callSiteHistory\(series, offset\) \{[\s\S]+?\n  \}/g
  if([...upstream.matchAll(outerHistory)].length!==1)throw Error('Revalidate OpenPineScript captured variable history')
  upstream=upstream.replace(outerHistory,()=>[
    "  /** A captured variable shares this call's chart-indexed history. */",
    "  callSiteHistory(series, offset) {",
    "    return this.stockCaptureExternal(series).get(offset);",
    "  }",
  ].join('\n'))
  const mutableSecurityCheck = `  enforceNoMutableSecurityArg(args, ctx) {
    if (!args) return;
    for (const name of this.scopes.mutated) {
      if (this.referencesIdentifier(args, name, { skipCalls: true })) {
        throw this.err(
          ctx,
          \`cannot use mutable variable '\${name}' as an argument for security(). Wrap the calculation in a function and pass the function call instead.\`
        );
      }
    }
  }
`
  // The v2 restriction is the same as in v3, but upstream defines the check
  // only on its v3 visitor. All three legacy versions point to the statement.
  const mutableSecurityByVersion=mutableSecurityCheck.replace('        throw this.err(',`        if (this.version <= 4) {
          let statement = ctx;
          for (let node = ctx; node; node = node.parent) {
            if (ruleName(node) === "Global_stmt_contentContext" || ruleName(node) === "Local_stmt_contentContext") {
              statement = node;
              break;
            }
          }
          throw this.err(statement, this.version <= 3 ? "Cannot use mutable variable as an argument for security function!" :
            "Cannot use a mutable variable as an argument of the security function.");
        }
        throw this.err(`)
  const patches = [
    ['  const raw = unwrap(input3);\n  if (raw === "barmerge.lookahead_on")',
      '  const raw = unwrap(input3);\n  if(raw===stockV3MergeOn)return "on";\n  if(raw===stockV3MergeOff)return "off";\n  if (raw === "barmerge.lookahead_on")'],
    ['var adjustment = {\n  none: "adjustment_none",\n  splits: "adjustment_splits",\n  dividends: "adjustment_dividends"\n};',
      'var adjustment = {none:"none", splits:"splits", dividends:"dividends"};'],
    ['  visitSqbr_expr(ctx) {\n    const base = this.visit(ctx.atom());',
      `  visitSqbr_expr(ctx) {
    const offsets=this.stockRequestAnalysis?.positionNameOffsets;
    if(offsets?.has(ctx)){
      const early=this.version<3;
      const types=early?["series","series__color"]:["series[na]","series[integer]","series[color]","series[bool]","series"];
      const signature=(base,index)=>"SQBR("+base+", "+index+") => "+base;
      const signatures=early?types.flatMap(base=>["integer","series"].map(index=>signature(base,index))):
        ["integer","series"].flatMap(index=>types.map(base=>signature(base,index)));
      const errors=Array.from(offsets,(node,i)=>{
        const expression=node.arith_expr(0);
        const rank=stockValueWhenArgument(expression,this,undefined,false);
        const type=rank.type==="int"?"integer":rank.type??"integer";
        const argument=rank.series?(early?"series__"+type:"series["+type+"]"):
          rank.literal||/^\\d+$/.test(expression.getText())?(early?"literal__":"literal ")+type:type;
        const quote=String.fromCharCode(96);
        const message=(this.version===1?"Error: ":"")+"Cannot call "+quote+"operator SQBR"+quote+
          " with arguments (string, "+argument+"); available overloads: "+signatures.join("; ")+(i+1<offsets.size?";":"");
        const {line,column}=stockLegacyDiagnosticSite(node,this.version).start;
        return {phase:"transpile",severity:"error",line,col:column,message};
      });
      throw Object.assign(new Error(errors[0].message),{stockNativeDiagnostic:true,stockUnavailableReadErrors:errors});
    }
    const base = this.visit(ctx.atom());`],
    [mutableSecurityCheck,''],
    ['if (noVersionLine && typeof e?.message === "string" && parsesAsNewer()) {',
      'if (noVersionLine && !e?.stockNativeDiagnostic && typeof e?.message === "string" && parsesAsNewer()) {'],
    ['var currency = {\n  NONE: "",','var currency = {\n  NONE: "NONE",'],
    ['    let out = parts2[0];\n    for (let i = 1; i < parts2.length; i++) {\n      const helper = this.operatorBefore(ctx, i) === "=="',
      '    const folded = foldedLegacyStringEquality(this,ctx);\n    if(folded!==undefined)return folded;\n    let out = parts2[0];\n    for (let i = 1; i < parts2.length; i++) {\n      const helper = this.operatorBefore(ctx, i) === "=="'],
    ['  visitId(ctx) {\n    const text6 = ctx.getText();\n    const dot = text6.indexOf(".");',
      `  visitId(ctx) {
    const text6 = ctx.getText();
    const unavailableReads=this.stockRequestAnalysis?.unavailableReads;
    if(this.version===2 && text6==="stepline" && !this.isKeywordArgumentName(ctx)
      && !this.scopes.declared.has(text6) && !this.scopes.bound.has(text6))
      stockEarlyMergeError(this,ctx,"Undeclared identifier "+String.fromCharCode(96)+text6+String.fromCharCode(96));
    if(unavailableReads?.has(ctx)){
      const quote=this.version===4?"'":String.fromCharCode(96);
      const errors=Array.from(unavailableReads,(read,index)=>{
        const {line,column}=stockLegacyDiagnosticSite(read,this.version).start;
        const message=(this.version===1?"Error: ":"")+"Undeclared identifier "+quote+read.getText()+quote+
          (index+1<unavailableReads.size?";":"");
        return {phase:"transpile",severity:"error",line,col:column,message};
      });
      throw Object.assign(new Error(errors[0].message),{stockNativeDiagnostic:true,stockUnavailableReadErrors:errors});
    }
    if(text6.startsWith("session.is") && !this.isKeywordArgumentName(ctx)){
      const field=text6.slice(8);
      const unavailable=this.version<=3&&["ismarket","ispremarket","ispostmarket"].includes(field)||
        this.version<=4&&["isfirstbar","isfirstbar_regular","islastbar","islastbar_regular"].includes(field);
      if(unavailable){
        const quote=this.version===4?"'":String.fromCharCode(96);
        stockEarlyMergeError(this,ctx,"Undeclared identifier "+quote+text6+quote);
      }
    }
    if(this.version<=2 && ["barmerge.gaps_off","barmerge.gaps_on","barmerge.lookahead_off","barmerge.lookahead_on"].includes(text6)
       && !this.isKeywordArgumentName(ctx)){
      let keyword, invalidOption=false;
      for(let node=ctx.parent;node;node=node.parent){
        if(isRule(node,"Kw_argContext"))keyword=node.id().getText();
        if(isRule(node,"Fun_callContext")){
          invalidOption=node.id().getText()==="security" && (keyword==="gaps" || keyword==="lookahead");
          break;
        }
      }
      const quote=String.fromCharCode(96);
      stockEarlyMergeError(this,ctx,"Undeclared identifier "+quote+text6+quote+(invalidOption?";":""));
    }
    if(this.version===4 && text6==="timeframe.isticks" && !this.isKeywordArgumentName(ctx))
      throw this.err(ctx,"Undeclared identifier 'timeframe.isticks';");
    const occurrences=this.stockRequestAnalysis?.unavailableCurrency?.get(text6);
    if(occurrences&&!this.isKeywordArgumentName(ctx)){
      const quote=this.version===4?"'":String.fromCharCode(96);
      const prefix=this.version===1?"Error: ":"";
      throw this.err(ctx,prefix+"Undeclared identifier "+quote+text6+quote+(occurrences>1?";":""));
    }
    const dot = text6.indexOf(".");`],
    ['      out = `opsv2_${helper}(${out}, ${parts2[i]})`;\n    }\n    return out;\n  }\n  visitCmp_expr',
      `      const site=JSON.stringify(this.getLocId(ctx)+":"+i);
      out=this.version===4?"ctx.stockColorCompare("+site+", opsv2_"+helper+", "+out+", "+parts2[i]+")":
        "opsv2_"+helper+"("+out+", "+parts2[i]+")";
    }
    return out;
  }
  visitCmp_expr`],
    ['  emitSecurity(ctx) {\n    const callId =',mutableSecurityByVersion+`  emitSecurity(ctx) {
    if (this.version === 2) this.enforceNoMutableSecurityArg(ctx.fun_actual_args(), ctx);
    const callId =`],
    ['function toEngineErrors(e) {','function toEngineErrors(e) {\n  if (e?.stockUnavailableReadErrors) return e.stockUnavailableReadErrors;'],
    ['    this.securityFunctions = this.collectSecurityFunctions(ctx);',
      `    this.securityFunctions = this.collectSecurityFunctions(ctx);
    if (this.version <= 4) {
      this.stockRequestAnalysis = analyzeLegacyRequests(ctx, this, this.version);
      if (ctx.getText().includes("security(")) this.stockRequestStatements = {variables:new Map(),functions:new Map()};
    }`],
    ['        return this.globalPrelude.length ? [...this.globalPrelude, js].join("\\n") : js;',
      `        const statement = this.globalPrelude.length ? [...this.globalPrelude, js].join("\\n") : js;
        return recordLegacyRequestStatement(this, s, statement);`],
    ['    const parts2 = ctx.global_stmt_content().map((c) => this.visit(c));',
      `    const parts2 = ctx.global_stmt_content().map((c) => {
      const first = this.globalPrelude?.length ?? 0;
      const code = this.visit(c);
      if (this.stockRequestStatements) {
        const prelude = this.globalPrelude?.slice(first) ?? [];
        recordLegacyRequestStatement(this, c, [...prelude, code].join("\\n"));
      }
      return code;
    });`],
    ['  let js;\n  try {\n    js = pipeline.createVisitor(opts).visit(tree);', `  let js,stockPlotCount;
  try {
    const visitor = pipeline.createVisitor(opts);
    js = visitor.visit(tree);
    for (const call of visitor.stockLegacyAlmaCalls ?? []) stockCheckLegacyAlmaCall(call, visitor);
    if (version <= 4) {
      assertLegacyRequestAnalysis(visitor.stockRequestAnalysis, version);
      const {count,constantTints,colorCalls,colorComparisons} = analyzeLegacyPinePlots(tree, visitor, version);
      stockPlotCount = count;
      for(const id of constantTints){
        const prefix = "ctx.call("+JSON.stringify(id)+", ";
        js=js.replaceAll(prefix+'ctx.builtin("color.new")',prefix+"(color,transp)=>ctx.stockConstTint(color,transp)");
      }
      for(const [site,entry] of colorCalls){
        js=js.replaceAll("ctx.call("+JSON.stringify(site)+", ","ctx.call("+JSON.stringify([site,site,entry])+", ");
      }
      js=js.replace(/ctx[.]stockColorCompare[(]"([^"]+)", (opsv2_safe_(?:eq|ne)), /g,(_match,site,operation)=>{
        const mode=colorComparisons.get(site);
        return mode===undefined?operation+"(":"ctx.stockColorCompare("+JSON.stringify(mode)+", "+operation+", ";
      });
    }`],
    ['  return { js, version, profile: profileFor(version) };','  return { js, version, profile: profileFor(version), stockPlotCount };'],
    ['    let js;\n    try {\n      const compiled = compileScript(source2, { libraries: opts.libraries, editorRules: true });',
      `    let js,stockPlotCount;
    try {
      const compiled = compileScript(source2, { libraries: opts.libraries, editorRules: true });
      stockPlotCount = compiled.stockPlotCount;`],
    ['      inputs: ctx.inputDefs.map((d) => toInputView(d, ctx.userInputs)),\n      properties: propertyViews(ctx),\n      errors: []',
      `      inputs: ctx.inputDefs.map((d) => toInputView(d, ctx.userInputs)),
      properties: propertyViews(ctx),
      stockPlotCount,
      errors: []`],
    ['    if (candles.length > 0) {\n      ctx.provideDatasetExtent(candles.length, candles[candles.length - 1].time);\n    }',
      `    const openingTail = opts.stockOpeningTailTime;
    if (candles.length > 0 || openingTail !== undefined) {
      ctx.provideDatasetExtent(candles.length + Number(openingTail !== undefined), openingTail ?? candles.at(-1).time);
      if (openingTail !== undefined) ctx.realtimeBars = 1;
    }`],
    ['  applyTick(time2, open2, high, low, close2, volume) {',
      '  applyTick(time2, open2, high, low, close2, volume, openingHistory = false) {'],
    ['    this.is_confirmed = false;\n    this.is_history = false;\n    this.is_realtime = true;',
      `    this.stockOpeningHistory = openingHistory;
    if (openingHistory) this.is_new = true;
    this.is_confirmed = false;
    this.is_history = false;
    this.is_realtime = true;`],
    ['    ctx.applyTick(candle.time, candle.open, candle.high, candle.low, candle.close, candle.volume);\n    this.lastTick = candle;',
      '    ctx.applyTick(candle.time, candle.open, candle.high, candle.low, candle.close, candle.volume, candle.stockOpeningHistory);\n    this.lastTick = candle;'],
    // The first calculation reports history to Pine while request merging
    // still receives the forming snapshot from the live dataset.
    ['  return ctx.is_history;\n}\n__name(ishistory, "ishistory");',
      '  return ctx.is_history || ctx.stockOpeningHistory === true;\n}\n__name(ishistory, "ishistory");'],
    ['  return ctx.is_realtime;\n}\n__name(isrealtime, "isrealtime");',
      '  return ctx.is_realtime && !ctx.stockOpeningHistory;\n}\n__name(isrealtime, "isrealtime");'],
    ['    const names = this.paramNames(head);\n    return names.length > 0 ? `\n${jsName}.__params = ${JSON.stringify(names)};` : "";',
      `    const names = this.paramNames(head);
    let params = names.length > 0 ? "\\n" + jsName + ".__params = " + JSON.stringify(names) + ";" : "";
    const history = this.stockRequestAnalysis?.parameterHistory?.get(head.parent);
    if (history?.size) params += "\\n" + jsName + ".__stockHistoryArgs = " + JSON.stringify([...history]) + ";";
    const captured = this.stockRequestAnalysis?.externalHistory?.get(head.parent);
    if (captured?.size) {
      const writes = [...captured].map(declaration => "ctx.stockCaptureExternal(" + this.visit(declaration) + ");");
      params += "\\n" + jsName + ".__stockHistoryExternal = () => { " + writes.join(" ") + " };";
    }
    if (!this.stockRequestStatements) return params;
    return params + "\\nctx.stockLegacyBindChartFunction(" + JSON.stringify(jsName) + ", " + jsName + ");";`],
    ['      if (isSimpleId) {\n        return `ctx.get(${base}, ${index2}, "${this.seriesKey(base)}")`;',
      `      if (isSimpleId) {
        const binding = this.stockRequestAnalysis?.references?.get(ctx.atom().id());
        if (binding?.parameter !== undefined) return \`ctx.stockParameterValue(\${binding.parameter}, \${index2})\`;
        // The same Series can also be passed as an argument. The syntax
        // identifies a captured variable independently of that alias.
        const captured = this.fnDepth > 0 && binding?.declaration && !binding.fn ? ", true" : "";
        return \`ctx.get(\${base}, \${index2}, "\${this.seriesKey(base)}"\${captured})\`;`],
    ['        if (Array.isArray(params) && params.length > 0) {\n          return fn(...this.bindKeywordArguments(args, params, fname));\n        }\n        return fn(...args);',
      `        const bound = Array.isArray(params) && params.length > 0 ? this.bindKeywordArguments(args, params, fname) : args;
        if (fn.__stockHistoryArgs) for (const index of fn.__stockHistoryArgs) this.stockCaptureParameter(index, bound[index]);
        fn.__stockHistoryExternal?.();
        return fn(...bound);`],
    [`    const key2 = this.seriesKey(name);
    if (this.hoisted.has(pineName)) {
      return \`\${name} = ctx.new_var("\${key2}", \${value})\`;
    }
    if (this.referencesIdentifier(ctx.arith_expr(), pineName)) {
      return \`let \${name};
\${name} = ctx.new_var("\${key2}", \${value})\`;
    }
    return \`let \${name} = ctx.new_var("\${key2}", \${value})\`;`,
      `    const key2 = this.seriesKey(name);
    const write = this.stockRequestAnalysis?.localHistory?.has(ctx.id()) ? "new_anon" : "new_var";
    const definition = \`\${name} = ctx.\${write}("\${key2}", \${value})\`;
    if (this.hoisted.has(pineName)) return definition;
    if (this.referencesIdentifier(ctx.arith_expr(), pineName)) return \`let \${name};\\n\${definition}\`;
    return "let " + definition;`],
    ['  get(target, offset, id) {', `  stockCaptureParameter(index, value) {
    this.new_anon("stock:parameter:" + index, value);
  }
  stockParameterValue(index, offset) {
    return this.vars.get(this.scoped("stock:parameter:" + index))?.get(offset) ?? NaN;
  }
  stockCaptureExternal(series) {
    return this.new_anon("stock:external:" + series.id, series);
  }
  get(target, offset, id, captured = false) {`],
    ['&& this.isOuterUserSeries(series) ? this.callSiteHistory(series, offset)',
      '&& (captured || this.isOuterUserSeries(series)) ? this.callSiteHistory(series, offset)'],
    ...['finalArgsPart','argsPart'].map(args=>{
      const call='`ctx.call(${callId}, ${transpiledName}${'+args+'})`'
      const emit=args==='finalArgsPart'
        ? 'isUserDefined ? emitLegacySelectorCall(this, ctx, callId, transpiledName, finalArgsPart) : '+call
        : call
      return ['    return '+call+';',
        '    if(this.stockRequestAnalysis?.unused.has(ctx)) return "NaN";\n'+
        '    const call = '+emit+';\n'+
        '    return this.stockRequestAnalysis?.extracted?.has(ctx) ? `ctx.stockLoopRequest(${callId}, () => (${call}))` : call;']
    }),
    // Early Pine extrema have only binary overloads. The v4 registry also
    // exposes the four named math constants.
    ['    const originalName = ctx.id().getText();\n    if (originalName === "study"', `    const originalName = ctx.id().getText();
    if (this.version <= 3 && (originalName === "max" || originalName === "min") && !this.userFunctions.has(originalName)) {
      const args = ctx.fun_actual_args();
      const positional = args?.pos_args() ? this.positionalArgs(args.pos_args()).length : 0;
      const named = args?.kw_args()?.kw_arg().length ?? 0;
      if (positional + named !== 2) (this.stockExtremaArity ??= new Set()).add(ctx);
    }
    if ((this.version === 4 && originalName === "renko" || this.version === 1 && originalName === "kagi") &&
        !this.userFunctions.has(originalName)) {
      const args=ctx.fun_actual_args();
      const count=(args?.pos_args() ? this.positionalArgs(args.pos_args()).length : 0)+(args?.kw_args()?.kw_arg().length ?? 0);
      if(count>3)throw this.err(ctx,"Too much arguments;");
      if(originalName==="kagi" && count<3)throw this.err(ctx,"kagi() requires 3 arguments");
    }
    if (originalName === "study"`],
    ...Object.entries({mintick:'mintick',currency:'currency',basecurrency:'basecurrency',description:'description',type:'symbolType'})
      .map(([field,value])=>[
        field+': /* @__PURE__ */ __name((ctx) => ctx.'+value+', "'+field+'")',
        field+': /* @__PURE__ */ __name((ctx) => ctx.stockLegacySymbolField?.("'+field+'") ?? ctx.'+value+', "'+field+'")',
      ]),
    ['const tick = Number(ctx.mintick);\n  if (!Number.isFinite(x)) return NaN;',
      'const tick = Number(ctx.stockLegacySymbolField?.("mintick") ?? ctx.mintick);\n  if (!Number.isFinite(x)) return NaN;'],
    ['  return Math.round(x / tick) * tick;\n}\n__name(round_to_mintick, "round_to_mintick");',
      `  const units = Math.sign(x) * Math.round(Math.abs(x) / tick + 1e-10);
  const scale = 1 / tick;
  // A grid such as 0.05 is exactly one twentieth. Multiplying by its
  // binary approximation changes downstream Pine expressions by one ULP.
  return Number.isSafeInteger(scale) ? units / scale : units * tick;
}
__name(round_to_mintick, "round_to_mintick");`],
    ['return Math.log(val2(x));', 'return globalThis.stockPineLog(val2(x));'],
    ...['Math.exp(val2(x))','Math.log10(val2(x))','Math.pow(val2(x), val2(y))'].map(call=>
      ['return '+call+';', 'return globalThis.stockFinitePineNumber('+call+');']),
    ['return `Math.trunc(${left2} / ${right2})`;', 'return `Math.trunc(globalThis.stockFinitePineNumber(${left2} / ${right2}))`;'],
    ['    return `(${left2} ${op} ${right2})`;\n  }\n  /** v1 through v5 truncate',
      '    if (op === "*") return `globalThis.stockPineMultiply(${left2}, ${right2})`;\n    return `(${left2} ${op} ${right2})`;\n  }\n  /** v1 through v5 truncate'],
    // TSI accepts the short length first. Its inner EMA smooths with the long
    // length first. Reversing those seed windows changes the first valid bars.
    ['function tsi(ctx, sourceInput, longLenInput, shortLenInput)', 'function tsi(ctx, sourceInput, shortLenInput, longLenInput)'],
    ['args: ["source", "longLen", "shortLen"]','args: ["source", "short_length", "long_length"]'],
    // Exports can carry more OHLC decimals than the instrument trades at.
    // Apply the broker's price grid before valuing the open position.
    ['(price - this.position.avgPrice) * this.position.size * this.accountRate()',
      '(brokerFor(this).toTick(price) - this.position.avgPrice) * this.position.size * this.accountRate()'],
    ['return ctx.position.size === 0 ? 0 : (ctx.close - ctx.position.avgPrice) * ctx.position.size;',
      'return ctx.openProfitAt(ctx.close);'],
    ['var V4_VIEW = {', `var stockV4Requests={${[...functions,...constants].join(',')}};\nvar V4_VIEW = { ...stockV4Requests,`],
    ['  ...V4_FORMAT\n};', '  ...V4_FORMAT,\n  security:{...BASE_REGISTRY.security,args:["symbol","resolution","expression","gaps","lookahead","ignore_invalid_symbol"]},\n  linebreak:{...BASE_REGISTRY.linebreak,args:["symbol","number_of_lines"]}\n};'],
    ['    this.scriptKind = this.detectDirective(ctx);','    this.stockScriptRoot = ctx;\n    this.scriptKind = this.detectDirective(ctx);'],
    ['    const aa = ctx.fun_actual_args();\n    let posList = "";', `    const aa = ctx.fun_actual_args();
    if (kind === "strategy" && this.version < 4 &&
        aa?.kw_args()?.kw_arg().some(arg => arg.id().getText() === "process_orders_on_close"))
      throw this.err(ctx, "Unknown argument \`process_orders_on_close\`;");
    if (kind === "study" && this.version === 4 && aa) {
      const order = ["title","shorttitle","overlay","format","precision","scale","max_bars_back","max_lines_count",
        "max_labels_count","resolution","resolution_gaps","max_boxes_count","explicit_plot_zorder"];
      const pos = aa.pos_args() ? this.positionalArgs(aa.pos_args()) : [];
      if (pos.length > order.length) throw this.err(ctx, "study(): too many positional arguments");
      const args = new Map(pos.map((node, index) => [order[index], node]));
      for (const kw of aa.kw_args()?.kw_arg() ?? []) {
        const name = kw.id().getText();
        if (args.has(name)) throw this.err(kw, "study(): duplicate argument " + name);
        args.set(name, kw.arith_expr() ?? kw.arith_exprs());
      }
      if (args.has("resolution_gaps") && !args.has("resolution")) {
        const next = this.stockScriptRoot.stmt().find(stmt => stmt.start?.tokenIndex > ctx.stop?.tokenIndex);
        throw this.err(next ?? ctx, "'resolution_gaps' has no effect because the 'study()' call has no 'resolution' argument.");
      }
      for (const name of ["resolution", "resolution_gaps"]) {
        const expr = args.get(name);
        if (expr && stockV4SeriesDeclaration(expr, this.scopes))
          throw this.err(expr, "study(): " + name + " requires a const value");
      }
      if (args.has("resolution")) {
        const effect = stockV4DrawingCall(this.stockScriptRoot);
        if (effect) throw this.err(effect, "study(): resolution is incompatible with " + effect.id().getText() + "()");
      }
      const named = Array.from(args, ([name, node]) => JSON.stringify(name) + ": " + this.visit(node));
      return "ctx.declareScript(\\"study\\", [], {" + named.join(", ") + "})";
    }
    let posList = "";`],
    ['var V4ToJsVisitor = class extends V3ToJsVisitor {', `function stockV4SeriesDeclaration(node, scopes, seen = new Set()) {
      if (isRule(node, "IdContext")) {
        const name = node.getText();
        if (scopes.mutated.has(name)) return true;
        const init = scopes.inits.get(name);
        if (init && !seen.has(name)) return stockV4SeriesDeclaration(init, scopes, new Set(seen).add(name));
        if (scopes.bound.has(name)) return false;
        return FLOAT_BUILTINS.has(name) || /^(bar_index|time|timenow|time_close|security|input)$/.test(name) ||
          /^(input|syminfo|timeframe|barstate|session)\\./.test(name);
      }
      return kids(node).some(child => stockV4SeriesDeclaration(child, scopes, seen));
    }
    function stockV4DrawingCall(node) {
      if (isRule(node, "Fun_callContext")) {
        const name = node.id().getText();
        if (name === "alert" || /^(line|label|box|table)\\.(new|delete|copy|clear|set_\\w+|cell\\w*)$/.test(name)) return node;
      }
      for (const child of kids(node)) {
        const effect = stockV4DrawingCall(child);
        if (effect) return effect;
      }
    }
    var V4ToJsVisitor = class extends V3ToJsVisitor {`],
    ['        precision: arg("precision") !== void 0 ? Number(arg("precision")) : void 0\n      };',
      `        precision: arg("precision") !== void 0 ? Number(arg("precision")) : void 0,
        ...(this.profile.version === 4 ? {
          format: typeof arg("format") === "string" ? arg("format").replace(/^format\\./, "") : void 0,
          stockResolution: declared("resolution"), stockResolutionGaps: declared("resolution_gaps")
        } : {})
      };`],
    ['return refuseChartType("linebreak", "Line Break bars");',
      'return globalThis.stockLinebreakTicker(String(val(_symbol)),Number(val(_lines)));'],
    ...['renko','pointfigure'].map(name=>[`    "${name}": {\n      uses_context: false,`,`    "${name}": {\n      uses_context: true,`]),
    ['function renko(_symbol, _style, _param) {','function renko(ctx, _symbol, _style, _param) {'],
    ['return refuseChartType("renko", "Renko bricks");',
      'return globalThis.stockRenkoTicker(String(val(_symbol)),String(val(_style)),Number(val(_param)),false,"Close",ctx.stockMetadataOnly);'],
    ['return refuseChartType("kagi", "Kagi lines");', 'return globalThis.stockKagiTicker(String(val(_symbol)),Number(val(_reversal)));'],
    ['function pointfigure(_symbol, _source, _style, _param, _reversal) {',
      'function pointfigure(ctx, _symbol, _source, _style, _param, _reversal) {'],
    ['return refuseChartType("pointfigure", "Point & Figure columns");',
      'return globalThis.stockPnfTicker(String(val(_symbol)),String(val(_source)),String(val(_style)),Number(val(_param)),Number(val(_reversal)),ctx.stockMetadataOnly);'],
    ['var REGISTRY = {\n  ...GENERATED,', 'var REGISTRY = {\n  ...stockV4Requests, ...GENERATED,'],
    ['  const symbolName = String(unwrap(symbolInput));\n  const requested = String(unwrap(resolutionInput));\n  const resolutionName = requested === "" ? String(ctx.resolution) : requested;',
      `  // A legacy nested request binds empty identifiers to the chart where
  // the script was attached, while its series is merged into this parent.
  const chart = ctx.profile.version <= 4 ? ctx.main ?? ctx : ctx;
  const requestedSymbol = String(unwrap(symbolInput));
  const symbolName = requestedSymbol === "" && chart !== ctx ? chart.symbol : requestedSymbol;
  const requested = String(unwrap(resolutionInput));
  const resolutionName = requested === "" ? String(chart.resolution) : requested;`],
    ['  evalSecurityBar(sub2, bar, thunk, provisional = false) {\n    const sb = this.__sandbox;',
      '  evalSecurityBar(sub2, bar, thunk, provisional = false) {\n    const sb = this.__sandbox ?? this.main?.__sandbox;'],
    ['function period(ctx) {\n  if (ctx.profile?.defaults.timeframeAlwaysMultiplied',
      'function period(ctx) {\n  if (ctx.profile?.version <= 4) return String(ctx.resolution).replace(/^1([DWM])$/, "$1");\n  if (ctx.profile?.defaults.timeframeAlwaysMultiplied'],
    ['  const n2 = parseInt(r, 10);\n  return Number.isFinite(n2) && String(n2) === r.trim() ? n2 : 0;',
      '  const match = /^(\\d*)([DWMST]?)$/i.exec(r.trim());\n  return match && (match[1] || match[2]) ? Number(match[1] || 1) : 0;'],
    ['  return interval(ctx) > 0;', '  return /^(?:\\d+|\\d*S)$/i.test(String(ctx.resolution).trim());'],
    ...['D','W','M'].map(unit=>[
      `return String(ctx.resolution).toUpperCase() === "${unit}";`,
      `return /^\\d*${unit}$/i.test(String(ctx.resolution));`,
    ]),
    ['  securitySubContext(symbol2, resolution2) {',
      `  stockLegacyChartValue(read) {
    const chart = this.main;
    const sandbox = chart?.__sandbox;
    if (!sandbox) return read();
    const active = sandbox.ctx;
    sandbox.ctx = chart;
    try { return read(); }
    finally { sandbox.ctx = active; }
  }
  stockLegacyBindChartFunction(name, fn) {
    if (!this.main) (this.stockLegacyChartFunctions ??= new Map()).set(name, fn);
  }
  stockLegacyChartCall(id, name, fn, ...args) {
    const chart = this.main ?? this;
    // A secondary copy of the function closes over that dataset's globals.
    // Selector arguments are already resolved by the caller before switching.
    const bound = chart.stockLegacyChartFunctions?.get(name) ?? fn;
    return this.stockLegacyChartValue(() => chart.call(id, bound, ...args));
  }
  stockLegacySelector(index, fallback) {
    const values = this.stockLegacySelectors?.get(this.seriesScope);
    return values?.has(index) ? values.get(index) : fallback();
  }
  stockLegacyCallWithSelectors(id, fn, bindings, ...args) {
    if (!this.main) return this.call(id, fn, ...args);
    const values = new Map();
    for (const [key, read] of bindings) {
      const index = typeof key === "number" ? key : fn.__params?.indexOf(key) ?? -1;
      if (index >= 0) values.set(index, read());
    }
    const scope = this.seriesScope + id + "|";
    const selectors = this.stockLegacySelectors ??= new Map();
    const previous = selectors.get(scope);
    selectors.set(scope, values);
    try { return this.call(id, fn, ...args); }
    finally {
      if (previous) selectors.set(scope, previous);
      else selectors.delete(scope);
    }
  }
  securitySubContext(symbol2, resolution2) {`],
    ['  const data = ctx.getSecurityData(symbolName, resolutionName, mode2 === "on");',
      '  const data = ctx.stockLegacyBars ? ctx.stockLegacyBars(symbolName, resolutionName, unwrap(ignore_invalid_symbol), mode2 === "on") : ctx.getSecurityData(symbolName, resolutionName, mode2 === "on");'],
    ['  if (!data || data.length === 0) {\n    ctx.requestSecurity(symbolName, resolutionName);',
      '  if (!data || data.length === 0) {\n    if (!ctx.stockLegacyBars) ctx.requestSecurity(symbolName, resolutionName);'],
    ['  const chartClose = periodEnd(t, String(ctx.resolution));',
      `  const chartBar=ctx.stockLegacyBar?.();
  const chartClose=chartBar?.closeTime ?? periodEnd(t, String(ctx.resolution));`],
    ['function time(ctx, _resolution, session3, timezone, bars_back, timeframe_bars_back) {',
      `function time(ctx, _resolution, session3, timezone, bars_back, timeframe_bars_back) {
  if(_resolution!=null && session3==null && timezone==null && bars_back==null && timeframe_bars_back==null){
    const stamp=ctx.stockLegacyPeriodOpen?.(val(_resolution));
    if(stamp!==undefined)return stamp;
  }
  if(session3!=null && bars_back==null && timeframe_bars_back==null){
    const stamp=ctx.stockLegacySessionTime?.("openTime",String(val(_resolution)??""),String(val(session3)),String(val(timezone)??""));
    if(stamp!==undefined)return stamp;
  }`],
    ['function time_tradingday(ctx) {',
     `function time_tradingday(ctx) {
  const bar=ctx.stockLegacyBar?.();
  if(bar){
    const closingDay=zonedFields(bar.closeTime,ctx.timezone);
    return Math.floor(closingDay/86400000)*86400000;
  }`],
    ['function time_close(ctx, resolution2, session3, timezone, bars_back, timeframe_bars_back) {',
      `function time_close(ctx, resolution2, session3, timezone, bars_back, timeframe_bars_back) {
  if(session3!=null && bars_back==null && timeframe_bars_back==null){
    const stamp=ctx.stockLegacySessionTime?.("closeTime",String(val(resolution2)??""),String(val(session3)),String(val(timezone)??""));
    if(stamp!==undefined)return stamp;
  }
  if(resolution2==null && session3==null && timezone==null && bars_back==null && timeframe_bars_back==null){
    const bar=ctx.stockLegacyBar?.();
    if(bar)return bar.pendingClose?NaN:bar.closeTime;
  }`],
    ['const next = j + 1 < data.length ? data[j + 1].time : NaN;', 'if(data[j].syntheticIndex!=null && data[j].closeTime!=null)return (data[j].pendingClose??data[j].forming)?Infinity:data[j].closeTime;\n    const next = j+1<data.length && data[j+1].time>data[j].time ? data[j+1].time : NaN;'],
    ['  while (st.done + 1 < data.length) {\n    const j = st.done + 1;\n    const visible = mode2 === "on" || sameContext',
      `  const daily=!lowerTf && !sameContext && !ctx.is_realtime && mode2==="on";
  const calendarIndex=daily ? ctx.stockLegacyDailyLookahead?.(symbolName,resolutionName,false) : undefined;
  const spanIndex=!lowerTf && !sameContext ? ctx.stockLegacyPriceSpanIndex?.(symbolName,resolutionName,mode2==="on",false) : undefined;
  const priorIndex=st.done; let firstIntrabar, foundIntrabar=false, developing=false;
  while (st.done + 1 < data.length) {
    const j = st.done + 1;
    const visible = lowerTf ? (ctx.is_realtime ? data[j].time < chartClose : ends(j) <= chartClose) : (spanIndex??calendarIndex)!==undefined ? j<=(spanIndex??calendarIndex) : ctx.is_realtime || mode2 === "on" || sameContext`],
    ['    const provisional = ctx.is_realtime && ends(j) > t;',
      '    const provisional = ctx.is_realtime && (data[j].forming === true || ends(j) > chartClose); developing=provisional;'],
    ['    st.last = ctx.evalSecurityBar(st.sub, data[j], expression, provisional);',
      `    const before=st.last;
    st.last = ctx.evalSecurityBar(st.sub, data[j], expression, provisional);
    if(lowerTf && !foundIntrabar && (ctx.is_realtime ? data[j].time >= t : ends(j) > t)){
      const usePrior=mode2==="on" && !ctx.is_realtime && j>0 && data[j].time>t &&
        ctx.stockLegacyUsesCalendarChild?.(symbolName,resolutionName);
      firstIntrabar=usePrior ? before : st.last;foundIntrabar=true;
    }`],
    ['  return st.last;\n}\n__name(security, "security");',
      `  if(unwrap(gaps)==="barmerge.gaps_on" || unwrap(gaps)===stockV3MergeOn || ctx.profile.version<=4 && unwrap(gaps)===true){
        if(developing)return NaN;
        if(lowerTf && !foundIntrabar){
          // The first empty parent can publish a closing child that
          // lookahead_on skipped when selecting the previous parent's first.
          const closingChild=mode2==="on" && !ctx.is_realtime && chartBar?.previousCloseTime===t &&
            st.done>0 && ends(st.done)===t && ends(st.done-1)>ctx.barTimes[ctx.currentBarIndex-1];
          if(!closingChild)return NaN;
        }
        if(!lowerTf && !sameContext){
          const arrival=spanIndex!==undefined ? ctx.stockLegacyPriceSpanIndex(symbolName,resolutionName,mode2==="on",true) :
            calendarIndex===undefined ? undefined : ctx.stockLegacyDailyLookahead(symbolName,resolutionName,true);
          if(arrival!==undefined){
            if(arrival<0 || st.done!==arrival)return NaN;
          }else{
            if(st.done<0 || priorIndex===st.done)return NaN;
            const edge=mode2==="on" ? data[st.done].time : ends(st.done);
            if(priorIndex<0 && (mode2==="on" ? edge<t||edge>=chartClose : edge<=t||edge>chartClose)) return NaN;
          }
        }
      }
      return lowerTf && mode2==="on" && !ctx.is_realtime && foundIntrabar ? firstIntrabar : st.last;
}\n__name(security, "security");`],
    ['      const js = this.visit(e);\n      return i === 2 ? `() => (${js})` : js;',
      `      if (i < 2) return emitLegacyRequestSelector(this, e);
      return i === 2 ? emitLegacyRequestExpression(this, e) : this.visit(e);`],
    ['        const js = this.visit(valueCtx);\n        const deferred = a.id().getText() === "expression" ? `() => (${js})` : js;',
      `        const name=a.id().getText();
        const deferred = name === "expression" ? emitLegacyRequestExpression(this, valueCtx) :
          name === "symbol" || name === "resolution" ? emitLegacyRequestSelector(this, valueCtx) : this.visit(valueCtx);
        if(this.version<=2 && name==="lookahead"){
          const quote=String.fromCharCode(96);
          stockEarlyMergeError(this,a,"Unknown argument "+quote+name+quote+";");
        }`],
  ]
  const plainTicker = 'return p ? `${p}:${t}` : t;\n}\n__name(tickerid, "tickerid");'
  patches.push(['function viewFor(version) {',
    `var stockEarlyView={...BASE_REGISTRY,kagi:{...BASE_REGISTRY.kagi,args:["symbol","source","reversal"],ref:(symbol,source,reversal)=>{
      if(val(source)!=="close")throw Error("相容性缺口：舊版 kagi 的 source="+val(source)+" 尚無價格轉換");
      return kagi(symbol,reversal);
    }},renko:{...BASE_REGISTRY.renko,args:["symbol","source","style","param"],ref:(ctx,symbol,source,style,param)=>
      globalThis.stockRenkoTicker(String(val(symbol)),String(val(style)),Number(val(param)),false,val(source)==="close"?"Close":String(val(source)),ctx.stockMetadataOnly)},
    linebreak:{...BASE_REGISTRY.linebreak,args:["symbol","source","number_of_lines"],ref:(symbol,source,lines)=>{
      if(val(source)!=="close")throw Error("相容性缺口：舊版 linebreak 的 source="+val(source)+" 尚無價格轉換");
      return linebreak(symbol,lines);
    }}};
    for(const flag of ["isdwm","isminutes","isseconds"]){
      REGISTRY[flag]=stockEarlyView[flag]=GENERATED["timeframe."+flag];
    }
    var stockV3View={...stockEarlyView,...Object.fromEntries(${JSON.stringify(tickerFields)}.map(key=>[key,GENERATED[key]]))};
    // In v3 both modes are truthy, and the two "off" constants compare equal.
    // Unique values keep user strings and primitive booleans distinct.
    var stockV3MergeOn=Symbol("barmerge on"),stockV3MergeOff=Symbol("barmerge off");
    for(const key of ["barmerge.gaps_on","barmerge.gaps_off","barmerge.lookahead_on","barmerge.lookahead_off"]){
      const on=key.endsWith("_on");
      stockV3View[key]={...GENERATED[key],ref:on?stockV3MergeOn:stockV3MergeOff};
      V4_VIEW[key]={...GENERATED[key],ref:on};
    }
    delete V4_VIEW["timeframe.isticks"];
    delete stockV3View["barstate.islastconfirmedhistory"];
    delete stockEarlyView["barstate.islastconfirmedhistory"];
    delete stockEarlyView["barstate.isconfirmed"];
    for(const name of Object.keys(stockEarlyView))if(name.startsWith("barmerge."))delete stockEarlyView[name];
    stockEarlyView.security={...BASE_REGISTRY.security,args:["symbol","resolution","expression","gaps"]};
    function viewFor(version) { if(version===3)return stockV3View;if(version<=2)return stockEarlyView;`],
    ['  get registry() {\n    return BASE_REGISTRY;', '  get registry() {\n    return this.version===3 ? stockV3View : this.version<=2 ? stockEarlyView : BASE_REGISTRY;'])
  patches.push([plainTicker, `const symbol=p?p+":"+t:t;
  const session=_session?.valueOf(), adjustment=_adjustment?.valueOf();
  const modified={symbol};
  if(session==="regular" || session==="extended")modified.session=session;
  if(["none","splits","dividends"].includes(adjustment))modified.adjustment=adjustment;
  return Object.keys(modified).length>1 ? "="+JSON.stringify(modified) : symbol;
}
__name(tickerid, "tickerid");`])
  for (const [expected,replacement] of patches) {
    if(upstream.split(expected).length!==2) throw Error('Revalidate OpenPineScript v4 registry and security adapter: '+expected)
    upstream=upstream.replace(expected,()=>replacement)
  }
  return 'import { analyzeLegacyRequests, assertLegacyRequestAnalysis, emitLegacyLoopRequests } from "stock-legacy-request-budget";\n'+
    'import { analyzeLegacyPinePlots, foldedLegacyStringEquality } from "stock-legacy-plot-budget";\n'+
    'import { pineColorAlpha, pineColorInput, pineColorOperand, pineRgb, withPineColorPlan } from "stock-pine-colors";\n'+
    'import { emitLegacyRequestExpression, emitLegacyRequestSelector, emitLegacySelectorCall, recordLegacyRequestStatement } from "stock-legacy-request-expressions";\n'+adaptLegacyRender(upstream)
}
