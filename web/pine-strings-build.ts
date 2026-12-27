// Keep v4's original names and reuse the number and message formatters from
// the installed chart engines.
export function adaptLegacyStrings(source:string) {
  const patches=[
    ...['inherit','mintick','percent','price','volume'].map(name => [
      name+': "format.'+name+'"', name+': "'+name+'"',
    ]),
    ['if (spec.startsWith(FORMAT_PREFIX)) {','if (Object.hasOwn(format, spec)) {'],
    ['return formatNumber(v2, spec.slice(FORMAT_PREFIX.length));','return formatNumber(v2, spec);'],
    ['var V5_REGISTRY = aliasesFrom(V5_RENAMES, V4_VIEW,', `V4_VIEW.na = {...V4_VIEW.na, ref:x=>val2(x)==="" || na(x)};
var V5_REGISTRY = aliasesFrom(V5_RENAMES, V4_VIEW,`],
    ['  visitVar_def(ctx) {\n    const pineName = ctx.id().getText();',
      `  stockDeclaredValue(ctx,name) {
    const expression=this.visit(ctx.arith_expr());
    const type=(ctx.field_type?.() ?? ctx.type_name?.())?.getText();
    if(type==="string")return "ctx.stockStringDeclaration("+JSON.stringify(this.seriesKey(name))+","+expression+")";
    return expression;
  }
  visitVar_def(ctx) {
    const pineName = ctx.id().getText();`],
    ...['this.seriesKey(name);', 'this.getLocId(ctx);\n    const ip = persistence'].map(next=>[
      'const value = this.visit(ctx.arith_expr());\n    const key2 = '+next,
      'const value = this.stockDeclaredValue(ctx,name);\n    const key2 = '+next,
    ]),
    ['  new_var(name, val6) {', `  stockStringDeclaration(name,value) {
    (this.stockStringVariables ??= new Set()).add(this.scoped(name));
    return value;
  }
  new_var(name, val6) {`],
    ['    return series.update(resolvedVal);', `    if((resolvedVal==null || Number.isNaN(resolvedVal)) && this.stockStringVariables?.has(key2))resolvedVal="";
    return series.update(resolvedVal);`],
    [String.raw`    "tostring": {
      uses_context: false,
      args: ["x"],
      is_getter: false,
      returns: { "kind": "scalar", "type": "any" },
      is_value: false,
      ref: tostring
    },`,
     String.raw`    "tostring": {
      uses_context: true,
      args: ["x", "y"],
      is_getter: false,
      returns: { "kind": "scalar", "type": "string" },
      is_value: false,
      ref: str.tostring
    },`],
    ['var GENERATED = getGeneratedRegistry();',
      'var GENERATED = getGeneratedRegistry();\nGENERATED.tonumber = {...GENERATED["str.tonumber"],args:["x"],ref:value=>parseFloat(text3(value))};'],
    ['  "str.replace_all"\n];','  "str.replace_all",\n  "str.length",\n  "str.split",\n  "str.format",\n  "tonumber"\n];'],
    ['(formatString, ...args) => format2(formatString, args), "format"',
      '(formatString, ...args) => stockFormatPineMessage(text3(formatString), ...args.map(val)), "format"'],
    ['    const isUserDefined = this.userFunctions.has(originalName);',
      `    const isUserDefined = this.userFunctions.has(originalName);
    if(this.version===4 && originalName==="tostring" && !isUserDefined){
      const keywords=ctx.fun_actual_args()?.kw_args()?.kw_arg()??[];
      if(keywords.some(argument=>!["x","y"].includes(argument.id().getText())))
        throw this.err({start:{line:ctx.start.line,column:0}},"Too much arguments");
    }`],
  ]
  for(const [before,after] of patches){
    if(source.split(before).length!==2)throw Error('Revalidate OpenPineScript string functions at '+before)
    source=source.replace(before,()=>after)
  }
  return 'import { stockFormatPineMessage } from "pinets";\n'+source
}

export function adaptPineStrings(source:string) {
  const patches=[
    // A namespace history read has its own per-bar series. A plain string
    // argument still passes through to callees such as strategy.entry().
    ['}],_transformed:!0,_isParamCall:!0};i.addOuterHoistedStatement(S.createVariableDeclaration(s,a))',
      '},{type:"Literal",value:true}],_transformed:!0,_isParamCall:!0};i.addOuterHoistedStatement(S.createVariableDeclaration(s,a))'],
    // The same for the history of any other expression, f(x)[1]: Pine records
    // a string, a color, a drawing, an object or a collection as it records a
    // number (TradingView, 2026-12-22: 1,694 daily bars of 30 forms, also in
    // functions, branches and loops). The record reaches the expression as a
    // statement of its own, or as an argument of the call that reads it.
    ['arguments:[t.object,ji(),Zi(i,l)],_transformed:!0,_isParamCall:!0};let u=c;',
      'arguments:[t.object,ji(),Zi(i,l),{type:"Literal",value:true}],_transformed:!0,_isParamCall:!0};let u=c;'],
    ['arguments:[t.object,ji(),Zi(i,_)],_transformed:!0,_isParamCall:!0};let E=v;',
      'arguments:[t.object,ji(),Zi(i,_),{type:"Literal",value:true}],_transformed:!0,_isParamCall:!0};let E=v;'],
    ['param(e,i,r){if(typeof e=="string")return e;if(e instanceof y)',
      'param(e,i,r,recordHistory=false){if(typeof e=="string"&&!recordHistory)return e;if(e instanceof y)'],
    ['Hn(e)&&(e=e.__value),!Array.isArray(e)&&typeof e=="object"?e:(this.params[r]',
      'Hn(e)&&(e=e.__value),!Array.isArray(e)&&typeof e=="object"&&!recordHistory?e:(this.params[r]'],
    ['tostring(e,i){if(typeof e!="number")',`tostring(e,i){
      if(i && e instanceof G)return "["+e.array.map(value=>this.tostring(value,i)).join(", ")+"]";
      if(i && e instanceof pe)return e.matrix.map(row=>"["+row.map(value=>this.tostring(value,i)).join(", ")+"]").join("\\n");
      if(typeof e!="number")`],
    // A script's own patterns go by DecimalFormat's rules, which an empty one
    // is under too (src/pine-number-format.ts); the engine reads any text.
    ['if(!i)return hu(e);if(i==="mintick")','if(!i&&i!=="")return hu(e);if(i==="mintick")'],
    ['i==="volume"?Tf(e):wr(e,i,"halfUp")}','i==="volume"?Tf(e):typeof i==="string"?stockTostringPattern(this.context,e,i):wr(e,i,"halfUp")}'],
    ['Number.isNaN(t)?"NaN":wr(t,yh[""],"halfEven")','Number.isNaN(t)?"NaN":messagePattern(t,yh[""])'],
    ['Number.isNaN(l)?"NaN":wr(l,yh[r.trim().toLowerCase()]??r,"halfEven")','Number.isNaN(l)?"NaN":messagePattern(l,yh[r.trim().toLowerCase()]??r)'],
    ['const o=i.trim().toLowerCase();if(o!==""&&o!=="number"){if(o==="date"||o==="time"||o==="choice")return n;',
      `const o=i.trim().toLowerCase();if(o!==""&&o!=="number"){
        if((o==="date"||o==="time")&&r.trim()&&typeof s[a]==="number"&&Number.isFinite(s[a]))
          return Xl(s[a],r,"UTC");
        if(o==="date"||o==="time"||o==="choice")return n;`],
    ['trim(e){return de(e).trim()}',String.raw`trim(e){return de(e).replace(/^[\u0000-\u0020]+|[\u0000-\u0020]+$/g,"")}`],
    ['replace_all(e,i,r){return de(e).replaceAll(de(i),de(r))}',
      'replace_all(e,i,r){const replacement=de(r);return de(e).replaceAll(de(i),()=>replacement)}'],
    ['if(a==="")return s;let c=0,u=0;for(;;){const h=s.indexOf(a,c);',
      'if(a===""){const index=Math.min(l,s.length);return index<0?s:s.slice(0,index)+o+s.slice(index)}let c=0,u=0;for(;;){const h=s.indexOf(a,c);'],
    ['substring(e,i,r){return de(e).substring(i,r)}',`substring(...args){
      const frame=stockTakeBuiltinFrame(args);
      const [source,begin,end]=args,text=de(source),start=Number(begin)||0;
      const stop=end===undefined?text.length:Math.min(text.length,Number(end)||0);
      if(start<0||start>stop){
        throw stockBuiltinRuntimeError(this.context,"RE10124",
          "Invalid value '"+start+"' for 'begin_pos' parameter of the 'str.substring' function. It must be >= 0 or lower than the 'end_pos': ("+stop+")..",
          "str.substring",frame);
      }
      return text.slice(start,stop)
    }`],
    ['repeat(e,i,r=""){const n=typeof i=="number"&&i>0?Math.floor(i):0;',
      `repeat(...args){const frame=stockTakeBuiltinFrame(args),[e,i,r=""]=args;
      if(i<0)throw stockBuiltinRuntimeError(this.context,"RE10126",
        "Invalid value of the 'repeat' parameter '"+i+"' in the 'str.repeat' function. It must be >= 0.","str.repeat",frame);
      const n=typeof i=="number"&&i>0?Math.floor(i):0;`],
  ]
  for(const [before,after] of patches){
    if(source.split(before).length!==2)throw Error('Revalidate PineTS string functions')
    source=source.replace(before,()=>after)
  }
  const strings=[...source.matchAll(/class ([\w$]+)\{constructor\(e\)\{this\.context=e\}param\(e,i=0,r\)\{return y\.from\(e\)\.get\(i\)\}tostring\(e,i\)/g)]
  if(strings.length!==1)throw Error('Revalidate the PineTS message formatter')
  const formatter=strings[0][1]+'.prototype'
  return 'import { messagePattern, tostringPattern } from "stock-pine-number-format";\n'+source+'\nexport const stockFormatPineMessage = '+formatter+'.format.bind('+formatter+');\n'+
    String.raw`function stockTostringPattern(context,x,pattern){
      try{return tostringPattern(x,pattern)}
      catch{throw stockBuiltinRuntimeError(context,"RE10050","Incorrect \`format\` used in \`str.tostring()\`: \""+pattern+"\".","str.tostring")}
    }
    function stockPineParserMessage(error,version){
      if(version===6&&error.stockPineCode){
        const position=/^(.*) at (\d+):(\d+)$/.exec(error.message);
        error.name="PineTypeError";
        const message=position?"第 "+position[2]+" 行，第 "+position[3]+" 欄："+position[1]:error.message;
        return message+" ("+error.stockPineCode+")";
      }
      const reserved=version===6&&/^("[^"]+" cannot be used as a variable or function name\.) at (\d+):(\d+)$/.exec(error.message);
      if(!reserved)return error.message;
      error.name="PineTypeError";
      return "第 "+reserved[2]+" 行，第 "+reserved[3]+" 欄："+reserved[1]+" (CE10150)";
    }
    function stockValidatePineStrings(ast,version){
      if(version<6)return;
      const seen=new WeakSet();
      function checkRepeat(node){
        const argumentsList=node.arguments,last=argumentsList.at(-1);
        const repeat=(last?.type==="ObjectExpression"?
          last.properties.find(property=>(property.key.name??property.key.value)==="repeat")?.value:undefined)??
          (argumentsList[1]?.type==="ObjectExpression"?undefined:argumentsList[1]);
        const value=repeat?.type==="Literal"?repeat.value:
          repeat?.type==="UnaryExpression"&&repeat.operator==="-"&&repeat.argument.type==="Literal"&&
            typeof repeat.argument.value==="number"?-repeat.argument.value:undefined;
        if(typeof value==="number"&&value<0){
          const error=Error('The "str.repeat()" function cannot have a negative "repeat" value. Use a positive value in the function call. (CE10039)');
          error.name="PineTypeError";
          throw error;
        }
      }
      function visit(node){
        if(Array.isArray(node)){for(const child of node)visit(child);return}
        if(!node||typeof node.type!=="string"||seen.has(node))return;
        seen.add(node);
        const callee=node.type==="CallExpression"?node.callee:undefined;
        if(callee?.object?.name==="str"&&callee.property?.name==="repeat"&&!callee.computed)checkRepeat(node);
        for(const [key,child] of Object.entries(node))if(key!=="parent")visit(child);
      }
      visit(ast);
    }`
}
