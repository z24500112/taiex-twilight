// Preserve per-call drawing information that the 0.2.0 renderer discards.
// Applied to the pinned engine at build time, never to the user's Pine.
export function adaptLegacyRender(upstream:string) {
  const patches:Array<[string,string]> = [
    ['args: ["series", "title", "colorup", "colordown", "minheight", "maxheight"]',
      'args: ["series", "title", "colorup", "colordown", "transp", "offset", "minheight", "maxheight"]'],
    ['function plotarrow(ctx, series, title = "Arrow", colorup, colordown, _minheight = 5, _maxheight = 100)',
      'function plotarrow(ctx, series, title = "Arrow", colorup, colordown, transp, offset, _minheight = 5, _maxheight = 100)'],
    ['color: Number(series) >= 0 ? colorup || "#4CAF50" : colordown || "#FF5252"',
      'color: withTransp(Number(series) >= 0 ? colorup || "#4CAF50" : colordown || "#FF5252", transp), ...shown({offset})'],
    ['    const isUserDefined = this.userFunctions.has(originalName);',
      `    const isUserDefined = this.userFunctions.has(originalName);
    if(this.version===4 && !isUserDefined && ["line.copy","box.copy","table.merge_cells"].includes(originalName))
      stockLegacyDrawingDiagnostic(this,ctx,"Could not find function or function reference '"+originalName+"'.");`],
    ['  checkNamespaceMember(root, text6, ctx) {\n    if (this.registry[text6]) return;',
      `  checkNamespaceMember(root, text6, ctx) {
    if(this.version===4 && ["line.all","box.all","plot.style_stepline_diamond"].includes(text6))
      stockLegacyDrawingDiagnostic(this,ctx,"Undeclared identifier '"+text6+"';");
    if(this.version===4 && root==="display" && !this.registry[text6])
      stockLegacyDrawingDiagnostic(this,ctx,"Undeclared identifier '"+text6+"';");
    if (this.registry[text6]) return;`],
    ['const a = arr(id, "get");\n    return a[bounds', 'const a = arr(id, "get");\n    if (ctx.profile.version===4 && Number.isNaN(val(index2))) return NaN;\n    return a[bounds'],
    ['const p = ctx.getDrawing(id, "line.get_price").props;\n    if (p.x2 === p.x1) return NaN;',
      `const p = ctx.getDrawing(id, "line.get_price").props;
    if (p.xloc==="bar_time") {
      stockLegacyDrawingRuntime(ctx,"RE10119","'line.get_price' must be used with lines created using 'xloc=xloc.bar_index'.");
      return NaN;
    }
    if (p.x2 === p.x1) return NaN;`],
    ['  "table.set_border_color",\n  "table.set_border_width",\n  "table.set_frame_color",\n  "table.set_frame_width",\n', ''],
    ['const p = ctx.getDrawing(table_id, "table.cell").props;\n    p.cells.set(`${n(column)},${n(row)}`, {',
      `const p = ctx.getDrawing(table_id, "table.cell").props;
    const col=n(column), at=n(row);
    if(!stockLegacyTableBounds(ctx,p,col,at))return;
    p.cells.set(col+","+at, {`],
    ['clear: /* @__PURE__ */ __name((ctx, id) => {\n    ctx.getDrawing(id, "table.clear").props.cells.clear();',
      `clear: /* @__PURE__ */ __name((ctx, id, startColumn, startRow, endColumn=startColumn, endRow=startRow) => {
    const table=ctx.getDrawing(id,"table.clear").props;
    const left=n(startColumn), top=n(startRow), right=n(endColumn), bottom=n(endRow);
    if(!stockLegacyTableBounds(ctx,table,left,top)||!stockLegacyTableBounds(ctx,table,right,bottom))return;
    for(const key of table.cells.keys()){
      const [column,row]=key.split(",").map(Number);
      if(column>=left&&column<=right&&row>=top&&row<=bottom)table.cells.delete(key);
    }`],
    ['"table.clear": {\n      uses_context: true,\n      args: ["id"],',
      '"table.clear": {\n      uses_context: true,\n      args: ["table_id","start_column","start_row","end_column","end_row"],'],
    ['  const pine = e?.pine;', '  const pine = e?.stockNoSourceLocation ? undefined : e?.pine;'],
    ['var shown = /* @__PURE__ */', `function stockLegacyDrawingDiagnostic(visitor,node,message) {
      const {start}=stockLegacyDiagnosticSite(node,visitor.version);
      throw visitor.err({start:{line:start.line,column:0}},message);
    }
    function stockLegacyDrawingRuntime(ctx,code,message){
      if(ctx.stockScanningInputs||ctx.stockMetadataOnly)return;
      const error=new PineRuntimeError(code+" · Error on bar "+ctx.currentBarIndex+": "+message,ctx.currentBarIndex);
      // The v4 native dialog omits source locations for these drawing errors.
      error.stockNoSourceLocation=true;
      throw error;
    }
    function stockLegacyTableBounds(ctx,table,column,row){
      if(!Number.isFinite(column)||!Number.isFinite(row))return false;
      if(column<0||column>=table.columns){
        stockLegacyDrawingRuntime(ctx,"RE10039","Column "+column+" is out of table bounds, number of columns is "+table.columns+".");
        return false;
      }
      if(row<0||row>=table.rows){
        stockLegacyDrawingRuntime(ctx,"RE10040","Row "+row+" is out of table bounds, number of rows is "+table.rows+".");
        return false;
      }
      return true;
    }
    function stockLegacyShade(ctx,col,transp) {
      const value=plainValue(col);
      if(ctx.profile.version===4 && transp===undefined && typeof value==="string" && /^#[0-9a-f]{6}$/i.test(value))return color2(value,90);
      return withTransp(col,transp);
    }
    var shown = /* @__PURE__ */`],
    ['Math.round(255 * (1 - Math.min(Math.max(t, 0), 100) / 100))','Math.round(255*(100-Math.min(Math.max(t,0),100))/100)'],
    ['    const c = String(val(colorStr));\n    const t = Number(val(transp));',
      `    const source=val(colorStr);
    const c=source==null||Number.isNaN(source)?"#000000":String(source);
    const transparency=val(transp);
    const t=transparency==null?NaN:Number(transparency);`],
    ['const alpha = Math.round((100 - clamp(t, 0, 100)) * 2.55);','const alpha = pineColorAlpha(t);'],
    ['    const alphaHex = toHex(alpha);','    const alphaHex = toHex(alpha).toUpperCase();'],
    ['    const red2 = Number(val(r));\n    const grn = Number(val(g));\n    const blu = Number(val(b));\n    const trn = Number(val(transp));\n    const alpha = Math.round((100 - clamp(trn, 0, 100)) * 2.55);\n    return `#${toHex(red2)}${toHex(grn)}${toHex(blu)}${toHex(alpha)}`;',
      `    const transparency=val(transp);
    return pineRgb(Number(val(r)),Number(val(g)),Number(val(b)),transparency==null?NaN:Number(transparency)).toLowerCase();`],
    ['=> gradient(value, bottomValue, topValue, bottomColor, topColor, true), "from_gradient"',
      '=> stockLegacyColorGradient(value, bottomValue, topValue, bottomColor, topColor), "from_gradient"'],
    ['      if (entry2 && name === "color.from_gradient" && this.profile.version === 4) {\n        entry2 = { ...entry2, ref: legacyFromGradient };\n      }\n',
      ''],
    ['    "color.new": {\n      uses_context: false,\n      args: ["colorStr", "transp"],',
      '    "color.new": {\n      uses_context: false,\n      args: ["color", "transp"],'],
    ['  call(id, fn, ...args) {\n    if (typeof fn !== "function") {',
      `  call(id, fn, ...args) {
    if(Array.isArray(id))return withPineColorPlan(this,id[1],id[2],()=>this.call(id[0],fn,...args));
    if (typeof fn !== "function") {`],
    ['        if (entry2.uses_context) {\n          return fn(this, ...finalArgs);',
      `        if(fname==="color.new"&&this.stockColorPlan?.[id]===true)return this.stockConstTint(...finalArgs);
        if (entry2.uses_context) {
          return fn(this, ...finalArgs);`],
    ['  builtin(name) {\n    return this.entryFor(name)?.ref;',
      `  stockColorCompare(site,operator,left,right) {
    return site===true||this.stockColorPlan?.[site]===true?
      operator(pineColorOperand(val2(left)),pineColorOperand(val2(right))):operator(left,right);
  }
  stockConstTint(color,transparency) {
    return color_default.new(color,Math.trunc(Number(val(transparency))));
  }
  builtin(name) {
    return this.entryFor(name)?.ref;`],
    ['  "t": /* @__PURE__ */ __name((c) => {\n    const hex = String(val(c));',
      `  "t": /* @__PURE__ */ __name((c) => {
    const source=val(c);
    if(source==null||Number.isNaN(source))return 100;
    const hex=String(source);`],
    ['var color_default = color;',
      `function stockLegacyColorStop(color) {
    const shade=val(color);
    const hex=typeof shade==="string" && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(shade)?shade:"#00000000";
    return [parseInt(hex.slice(1,3),16),parseInt(hex.slice(3,5),16),parseInt(hex.slice(5,7),16),
      hex.length===7?1:parseInt(hex.slice(7,9),16)/255];
  }
  function stockLegacyColorGradient(value, bottomValue, topValue, bottomColor, topColor) {
    const current=Number(val(value)), lower=Number(val(bottomValue)), upper=Number(val(topValue));
    const clear="#00000000";
    if(Number.isNaN(current)||Number.isNaN(lower)||Number.isNaN(upper)||lower===upper)return clear;
    if(upper<lower){const bottom=val(bottomColor);return bottom==null||Number.isNaN(bottom)?clear:bottom;}
    const from=stockLegacyColorStop(bottomColor), to=stockLegacyColorStop(topColor);
    // Interpolate premultiplied RGB, then convert back to straight RGB.
    const first=1-clamp((current-lower)/(upper-lower),0,1), second=1-first;
    const alpha=from[3]*first+to[3]*second;
    if(!alpha)return clear;
    const channel=i=>toHex(Math.trunc((from[i]*from[3]*first+to[i]*to[3]*second)/alpha));
    return ("#"+channel(0)+channel(1)+channel(2)+toHex(Math.trunc(alpha*255))).toUpperCase();
  }
  var color_default = color;`],
    ['ctx.registerFill(plot1, plot22, {\n      color: withTransp(color3, transp)', 'ctx.registerFill(plot1, plot22, {\n      color: stockLegacyShade(ctx,color3,transp)'],
    ['color: withTransp(color3, transp),\n    ...shown({ offset, editable, show_last, display: display2, force_overlay })','color: stockLegacyShade(ctx,color3,transp),\n    ...shown({ offset, editable, show_last, display: display2, force_overlay })'],
    ['    type: "line",\n    value: Number(series),','    type: "line", stockDefaultStroke: ctx.profile.version <= 3 && transp === undefined,\n    value: Number(series),'],
    ['    value: Number(price),\n    title,','    stockKind: "hline", value: Number(price),\n    title,'],
    ['    let series = this.fills.get(title);','    const id=this.callStack.length ? this.callStack.top : title;\n    let series = this.fills.get(id);'],
    ['      this.fills.set(title, series);','      this.fills.set(id, series);'],
    ['    type,\n    pane: onMain', '    type, stockKind:sample?.stockKind ?? rawType, stockDefaultStroke:sample?.stockDefaultStroke, display:sample?.display, histbase:sample?.histbase, join:sample?.join,\n    pane: onMain'],
    ['  const sample = entries.find((d) => d !== null);\n  const rawType',
      '  const sample = entries.find((d) => d !== null);\n  const offset=shiftOf(entries.findLast(d=>d!==null));\n  const rawType'],
    ['...shiftOf(sample) !== 0 ? { offset: shiftOf(sample) } : {},','...offset !== 0 ? {offset} : {},'],
    ['    const c = pointColor(d);\n    return c === void 0 ? { value: v2 }',
      '    const c = pointColor(d);\n    if (d.type==="char" || d.type==="shape") return {value:v2,color:c,textColor:d.textcolor};\n    return c === void 0 ? { value: v2 }'],
    ['      const c2 = pointColor(d);\n      return c2 === void 0 ? { open: d.open, high: d.high, low: d.low, close: d.close } : { open: d.open, high: d.high, low: d.low, close: d.close, color: c2 };',
      '      const ohlc=[d.open,d.high,d.low,d.close];\n      return {open:d.open,high:Math.max(...ohlc),low:Math.min(...ohlc),close:d.close,color:d.color,wickColor:d.wickcolor,borderColor:d.bordercolor};'],
  ]
  // Pine exposes the marker constants as strings, including in plot titles.
  for(const [member,value] of Object.entries({abovebar:'AboveBar',belowbar:'BelowBar',absolute:'Absolute',top:'Top',bottom:'Bottom'}))
    patches.push(['ref: location["'+member+'"]','ref: '+JSON.stringify(value)])
  for(const member of ['xcross','cross','triangleup','triangledown','flag','circle','arrowup','arrowdown','labelup','labeldown','square','diamond']){
    const value='shape_'+member.replace(/(up|down)$/,'_$1')
    patches.push(['ref: shape["'+member+'"]','ref: '+JSON.stringify(value)])
  }
  // Capture the declared plot kind even when several calls share a title.
  // A returned plot/hline handle must match the actual stored series id.
  for (const name of ['plot','hline']) patches.push(
    ['  return title;\n}\n__name('+name+', "'+name+'");','  return ctx.callStack.length ? ctx.callStack.top : title;\n}\n__name('+name+', "'+name+'");'])
  for (const name of ['plotchar','plotshape','plotbar']) {
    const start=upstream.indexOf('function '+name+'(ctx,')
    const end=upstream.indexOf('\n}',start)
    const code=upstream.slice(start,end)
    const before=name==='plotbar'?'    type: "candle",':'  if (val6 === 0) {\n    val6 = NaN;\n  }'
    if(!code.includes(before))throw Error('Revalidate legacy Pine '+name)
    patches.push([code,code.replace(before,name==='plotbar'?'    type:"candle", stockKind:"bar",':'')])
  }
  // Record the source bar. The shift is a rendering operation after the
  // declared timeframe is merged, and v4 uses the last evaluated offset.
  const register=upstream.slice(upstream.indexOf('  registerPlot(data) {'),upstream.indexOf('  registerFill(id1, id2, options = {}) {'))
  const shifted='    const shift = Number(data.offset);\n    const at = this.currentBarIndex + (Number.isFinite(shift) ? Math.trunc(shift) : 0);\n    if (at < 0) return;'
  if(!register.includes(shifted))throw Error('Revalidate legacy Pine plot registration')
  patches.push([register,register.replace(shifted,'    const at = this.currentBarIndex;')])
  for (const [from,to] of patches) {
    if(upstream.split(from).length!==2) throw Error('Revalidate legacy Pine drawing adapter: '+from.slice(0,90))
    upstream=upstream.replace(from,()=>to)
  }
  return upstream
}
