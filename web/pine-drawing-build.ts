// Script-visible strings from the native drawing exports. A code can have
// different meanings in different argument positions (e.g. "ab" or "n").
const values = {
  line:{solid:'sol',dashed:'dsh',dotted:'dot',arrow_left:'al',arrow_right:'ar',arrow_both:'ab'},
  label:{arrowdown:'adn',arrowup:'aup',circle:'cir',cross:'cr',diamond:'dia',flag:'flg',
    label_center:'lcn',label_down:'ldn',label_left:'llf',label_lower_left:'llwlf',label_lower_right:'llwrg',
    label_right:'lrg',label_up:'lup',label_upper_left:'luplf',label_upper_right:'luprg',none:'n',square:'sq',
    triangledown:'tdn',triangleup:'tup',xcross:'xcr',text_outline:'to'},
  xloc:{bar_index:'bi',bar_time:'bt'},
  yloc:{price:'pr',abovebar:'ab',belowbar:'bl'},
  extend:{none:'n',left:'l',right:'r',both:'b'},
}

function replace(source:string, site:string, replacement:string, count=1) {
  const parts=source.split(site)
  if(parts.length!==count+1)throw Error('Revalidate Pine drawing adapter: '+site)
  return parts.join(replacement)
}

function decoder(groups:Array<keyof typeof values>) {
  const maps=Object.fromEntries(groups.map(group=>[group,Object.fromEntries(
    Object.entries(values[group]).map(([name,code])=>[code,name]))]))
  return 'const stockDrawingCodes='+JSON.stringify(maps)+';\n'+
    'function stockDrawingValue(group,value){const map=stockDrawingCodes[group];return Object.hasOwn(map,value)?map[value]:value;}\n'
}

export function adaptLegacyDrawingValues(source:string) {
  for(const [group,members] of Object.entries(values)) {
    const styles=group==='line'||group==='label'
    for(const [name,code] of Object.entries(members)) {
      // The legacy interpreter ends at v4. text_outline is a later addition.
      if(group==='label' && name==='text_outline')continue
      const namespace=styles?group+'2':group, member=styles?'style_'+name:name
      source=replace(source,'ref: '+namespace+'["'+member+'"]','ref: '+JSON.stringify(code))
    }
  }
  // Store semantic properties on drawing objects. Methods such as get_price
  // and the chart.point overloads inspect the stored coordinate mode.
  source=replace(source,'const where = or(xl, "bar_index");','const where = stockDrawingValue("xloc",v(or(xl,"bar_index")));',3)
  source=replace(source,'p.xloc = v(xloc2);','p.xloc = stockDrawingValue("xloc",v(xloc2));',3)
  source=replace(source,'return val(xloc2) === "bar_time" ? num4','return stockDrawingValue("xloc",val(xloc2)) === "bar_time" ? num4')
  for(const [property,variable,fallback,group,count] of [
    ['extend','ex','none','extend',2],['style','st','solid','line',1],['style','st','label_down','label',1],
    ['border_style','bs','solid','line',1],['yloc','yl','price','yloc',1],
  ] as const) {
    const value='v(or('+variable+', "'+fallback+'"))'
    source=replace(source,property+': '+value,property+': stockDrawingValue("'+group+'",'+value+')',count)
  }
  for(const [method,property,variable,group] of [
    ['line.set_style','style','style','line'],['label.set_style','style','style','label'],
    ['label.set_yloc','yloc','yloc2','yloc'],['box.set_border_style','border_style','style','line'],
    ['line.set_extend','extend','extend2','extend'],['box.set_extend','extend','extend2','extend'],
  ]) {
    const args='setProp(ctx, id, "'+method+'", "'+property+'", '
    source=replace(source,args+variable+')',args+'stockDrawingValue("'+group+'",v('+variable+')))')
  }
  return decoder(['line','label','xloc','yloc','extend'])+source
}

export function adaptPineDrawingValues(source:string) {
  source=adaptBoxCoordinates(source)
  // TradingView v6 keeps up to five linefills over max_lines_count, like its
  // lines (see the collection threshold in pine-worker-build.ts). Measured on
  // every bar of the native v6 drawings probe
  // (testdata/pine-tv-taiwan-v6-drawings-20261203).
  source=replace(source,'let i=this._linefills.filter(r=>!r._deleted).length-e;',
    'let i=this._linefills.filter(r=>!r._deleted).length-e;if(this.context.pineVersion===6&&e>0&&i<=5)return;')
  // A linefill outlives a line that the collector deletes (linefill.all still
  // lists it), but the chart has no line to fill from and draws nothing.
  source=replace(source,'const i=this._linefills.map(s=>s.toPlotData())',
    'const i=this._linefills.filter(s=>this.context.pineVersion!==6||!s.line1?._deleted&&!s.line2?._deleted).map(s=>s.toPlotData())')
  // v6 defaults of the native drawings: a label without color or textcolor is
  // #2962FF with white text, whatever its style or background (2026-12-04,
  // TWSE_DLY:2330: yellow, white and black labels, style_none and
  // style_text_outline all keep white text); box text is white, and a table cell
  // without text_color or text_size uses color.black (#363A45) at size.auto.
  source=replace(source,'_createLabel(e,i,r="",n="bi",s="pr",a="",o="style_label_down",l="",',
    '_createLabel(e,i,r="",n="bi",s="pr",a=this.context.pineVersion===6?"#2962ff":"",o="style_label_down",l=this.context.pineVersion===6?"#ffffff":"",')
  source=replace(source,'_createBox(e,i,r,n,s="bi",a="none",o="#2962ff",l="style_solid",c=1,u="#2962ff",h="",p="#000000"',
    '_createBox(e,i,r,n,s="bi",a="none",o="#2962ff",l="style_solid",c=1,u="#2962ff",h="",p=this.context.pineVersion===6?"#ffffff":"#000000"')
  source=replace(source,',l=e[6]??l,c=e[7]??c,u=e[8]??u,h=e[9]??h,p=e[10]??p,',
    ',l=e[6]??(this.context.pineVersion===6?"#363a45":l),c=e[7]??c,u=e[8]??u,h=e[9]??(this.context.pineVersion===6?"auto":h),p=e[10]??p,')
  for(const [members,first,last] of [
    [values.line,'solid','arrow_both'],[values.label,'label_down','text_outline'],
  ] as const) {
    const accessor=(name:string)=>'get style_'+name+'(){return"style_'+name+'"}'
    const start=source.indexOf(accessor(first)),end=source.indexOf(accessor(last),start)
    if(start<0||end<start)throw Error('Revalidate Pine drawing style getters')
    const original=source.slice(start,end+accessor(last).length)
    let getters=original
    for(const [name,code] of Object.entries(members)) {
      getters=replace(getters,accessor(name),'get style_'+name+'(){return'+JSON.stringify(code)+'}')
    }
    source=replace(source,original,getters)
  }
  // A polyline owns the coordinates supplied at creation. Pine scripts can
  // keep editing those same chart.point objects to construct the next shape.
  source=replace(source,'const g=this._extractPoints(i),m=new jn(g,',
    'const g=this._extractPoints(i),m=new jn(this.context.pineVersion===6?g.map(point=>point.copy()):g,')
  // Direct persistent handles get priority. When every older drawing is
  // held, the native allocator still evicts a batch in creation order.
  const pool='i=this._polylines.filter(r=>!r._deleted);'
  const sweep='if(i.length>e){const r=i.length-e;let n=0;for(const s of this._polylines){if(n>=r)break;s._deleted||(s._deleted=!0,n++)}}'
  // The historical exports show a five-slot allowance. Small collections
  // can leave the chart over its declared count until a later allocation.
  // Settle each sweep at the next allocation, after explicit deletes on the
  // same bar. Carry an overdrawn budget through partial evictions.
  // Counting changes in the live set ignores repeated deletes of one handle.
  source=replace(source,pool+sweep,pool+`if(this.context.pineVersion===6){
    const allowance=5;
    const liveBefore=i.length-1;
    const state=this._collection??={remaining:e+allowance,target:allowance,live:0,retired:0};
    const deleted=state.live-liveBefore;
    const retired=state.retired;
    if(retired||deleted>0){
      state.target-=retired+2*deleted;
      if(state.target<=0){
        state.remaining=e+allowance-liveBefore;
        if(!deleted)state.remaining=Math.max(0,state.remaining);
        state.target=allowance;
      }else if(retired){
        state.remaining+=2*(retired+deleted)-1;
      }else{
        state.remaining+=2*deleted;
      }
    }
    state.retired=0;
    if(state.remaining<=0){
      const retained=new Set([i.at(-1)]);
      for(const scope of [this.context,...this.context.lctx.values()]){
        for(const binding of Object.values(scope.var)){
          const value=binding instanceof y?binding.get(0):binding;
          if(value instanceof jn)retained.add(value);
        }
      }
      const unheld=i.filter(line=>!retained.has(line));
      const candidates=unheld.length?unheld:i.slice(0,-1);
      for(const line of candidates.slice(0,allowance+1-state.remaining)){line._deleted=true;state.retired++}
    }else state.remaining--;
    state.live=i.length-state.retired;
    return;
  }`+sweep)
  // A forming bar can expire or delete an older drawing. Replaying the
  // pending bar must restore both its membership and the collection budget.
  const commit='this.context.plots.__polylines__.data=[{time:e'
  source=replace(source,commit,`this.stockRememberPolylines(),`+commit)
  const rollback='rollbackFromBar(e){this._polylines=this._polylines.filter(i=>i._createdAtBar<e),this.syncToPlot()}'
  source=replace(source,rollback,`stockRememberPolylines(){
    if(this.context.pineVersion!==6||!this._collection||this._restoringPolylines)return;
    const bar=this.context.idx;
    if(this._polylineClose?.bar!==bar)this._priorPolylineClose=this._polylineClose;
    this._polylineClose={bar,lines:this._polylines.slice(),collection:{...this._collection}};
  }
  rollbackFromBar(e){
    if(this.context.pineVersion!==6){this._polylines=this._polylines.filter(i=>i._createdAtBar<e);this.syncToPlot();return}
    const saved=[this._polylineClose,this._priorPolylineClose].find(point=>point&&point.bar<e);
    const restored=new Set(saved?.lines);
    for(const line of this._polylines)if(!restored.has(line))line._deleted=true;
    this._polylines=[...restored];
    for(const line of this._polylines)line._deleted=false;
    this._collection=saved?{...saved.collection}:undefined;
    if(this._polylineClose!==saved)this._priorPolylineClose=undefined;
    this._polylineClose=saved;
    this._restoringPolylines=true;
    try{this.syncToPlot()}finally{this._restoringPolylines=false}
  }`)
  return source
}

function adaptBoxCoordinates(source:string) {
  const start=source.indexOf('_createBox(e,i,r,n,s="bi"')
  const end=source.indexOf('set_bgcolor(',start)
  if(start<0 || end<start)throw Error('Revalidate Pine box coordinate methods')
  const original=source.slice(start,end)
  let helper=replace(original,'new(...e){const i=ye(e,e1,t1);',
    'new(...e){const frame=stockTakeBuiltinFrame(e);const i=ye(e,e1,t1);')
  helper=replace(helper,'return this._createBox(r,n,s,a,o,i.extend',
    'this._stockBoxX(o??"bi",r,"left","box.new",frame);this._stockBoxX(o??"bi",s,"right","box.new",frame);return this._createBox(r,n,s,a,o,i.extend')
  const setters=[
    ['set_left','left','i'],['set_right','right','i'],
    ['set_lefttop','left','i,r'],['set_rightbottom','right','i,r'],
    ['set_top_left_point','left','i'],['set_bottom_right_point','right','i'],
  ]
  for(const [method,side,args] of setters){
    const signature=method+'(e,'+args+')'
    const point=method.endsWith('_point')
    const value=point?'this._resolvePoint(i,e.xloc).x':'this._resolve(i)'
    const assignment='e.'+side+'='+value
    const body=helper.indexOf(signature), next=helper.indexOf('}',body)+1
    if(body<0 || next<=body)throw Error('Revalidate Pine box setter '+method)
    const old=helper.slice(body,next)
    const checked=replace(old,signature,method+'(e,'+args+',frame)')
    helper=replace(helper,old,replace(checked,assignment,
      'e.'+side+'=this._stockBoxX(e.xloc,'+value+',"'+side+'","box.'+method+'",frame)'))
    // A function-style call reaches the namespace directly. A method-style
    // call on the drawing forwards the same source location to its owner.
    const objectArgs=args==='i'?'e':'e,i'
    const forward=method+'('+objectArgs+'){this._helper'
    const call='this._helper.'+method+'(this,'+objectArgs+')'
    const begin=source.indexOf(forward)
    if(begin<0)throw Error('Revalidate Pine box method '+method)
    const block=source.slice(begin,source.indexOf('}',begin)+1)
    // set_left/set_right can also exist on other Pine object types.
    if(!block.includes(call))throw Error('Revalidate Pine box forwarding '+method)
    const offset=method+'('+objectArgs+')'
    source=replace(source,block,replace(replace(block,offset,method+'('+objectArgs+',frame)'),call,
      'this._helper.'+method+'(this,'+objectArgs+',frame)'))
  }
  helper=replace(helper,'set_xloc(e,i,r,n){e&&!e._deleted&&(e.left=this._resolve(i),e.right=this._resolve(r),e.xloc=this._resolve(n))}',
    `set_xloc(e,i,r,n,frame){
      if(e&&!e._deleted){
        const mode=this._resolve(n);
        const left=this._stockBoxX(mode,this._resolve(i),"left","box.set_xloc",frame);
        const right=this._stockBoxX(mode,this._resolve(r),"right","box.set_xloc",frame);
        e.left=left;e.right=right;e.xloc=mode;
      }
    }`)
  const forwardX='set_xloc(e,i,r){this._helper?this._helper.set_xloc(this,e,i,r):this._deleted||(this.left=e,this.right=i,this.xloc=r)}'
  source=replace(source,forwardX,forwardX.replace('set_xloc(e,i,r)','set_xloc(e,i,r,frame)').replace('set_xloc(this,e,i,r)','set_xloc(this,e,i,r,frame)'))
  const check=`_stockBoxX(mode,x,side,operation,marker){
    const ctx=this.context;
    if(ctx.pineVersion!==6 || (mode!=="bi" && mode!=="bar_index") || !Number.isFinite(x))return x;
    const current=ctx.data.bar_index.get(0), last=ctx.data.last_bar_index.get(0);
    const frame=typeof marker==="string"?marker:marker?.$stockBuiltinFrame;
    if(x>last+500)throw stockBuiltinRuntimeError(ctx,"RE10020",
      "Objects positioned using xloc.bar_index cannot be drawn further than 500 bars into the future.",operation,frame);
    if(x<current-10000){
      const name=operation==="box.new"?"box.new()":side==="left"?"box.set_(left*/xloc)()":"box.set_(right*/xlock)()";
      const quote=String.fromCharCode(96);
      const message="Bar index value of the "+quote+side+quote+" argument ("+x+") in "+quote+name+quote+
        " is too far from the current bar index. Try using "+quote+"time"+quote+" instead.";
      throw stockBuiltinRuntimeError(ctx,"RE10026",message,operation,frame);
    }
    return x;
  }`
  return replace(source,original,check+helper)
}

export function adaptVelaDrawingValues(source:string) {
  // label.set_text_formatting reaches the chart like a box's or a cell's.
  source=replace(source,`      tooltip: tip && tip.length > 0 ? tip : void 0,
      fontFamily: normFont(o.text_font_family),
      overlay: o.force_overlay === true`,`      tooltip: tip && tip.length > 0 ? tip : void 0,
      fontFamily: normFont(o.text_font_family),
      bold: (asString(o.text_formatting) ?? "").toLowerCase().includes("bold"),
      italic: (asString(o.text_formatting) ?? "").toLowerCase().includes("italic"),
      overlay: o.force_overlay === true`)
  const raw='(asString(raw) ?? "").toLowerCase()'
  const named=(group:string,expression:string)=>'stockDrawingValue("'+group+'",'+expression+')'
  source=replace(source,'function lineStyleOf(raw) {\n  const s = '+raw,'function lineStyleOf(raw) {\n  const s = '+named('line',raw))
  source=replace(source,raw+'.replace(/^style_/, "")',named('label',raw+'.replace(/^style_/, "")'))
  // Both polylines and linefills use the same script line style constants.
  for(const field of ['style','line_style']) {
    const original='(asString(o.'+field+') ?? "").toLowerCase()'
    source=replace(source,'const styleStr = '+original,'const styleStr = '+named('line',original+'.replace(/^style_/, "")'))
  }
  for(const arrow of ['left','right','both']) {
    source=replace(source,'styleStr === "style_arrow_'+arrow+'"','styleStr === "arrow_'+arrow+'"',arrow==='both'?4:2)
  }
  return decoder(['line','label'])+source
}
