import type {Plugin} from 'vite'

function pineSeriesRenderer(code:string) {
  const install=(anchor:string,addition:string)=>{
    if(code.split(anchor).length!==2)throw Error('Revalidate Vela plot renderer: '+anchor)
    code=code.replace(anchor,()=>anchor+addition)
  }
  const visit='spec, i0, i1, off, i => coords.logicalToX(i), value => coords.priceToY(value,pane.scale,pane.bounds)'
  const before='\n    if (!isLineLikeSeries(spec)) return;'
  const anchor=(backend:string,target:string)=>'this.'+backend+'PlotCandles('+target+', spec, pane, coords, i0, i1, theme, off);\n      return;\n    }'+before
  install(anchor('emit','b'),`
    if (spec.style?.pinePlotStyle && paintPinePlot(${visit}, {
      line(x0,y0,x1,y1,color,width) { b.dashedSeg(x0,y0,x1,y1,width,parseColor(color),DASH[spec.style.lineStyle] ?? null); },
      path(vertices,color,width) {
        const ink=parseColor(color);
        const bounds={left:0,width:coords.width,top:pane.bounds.top,height:pane.bounds.height};
        visitPineDashes(vertices,pineStrokePattern(spec.style.lineStyle,width),bounds,width/2+AA_PAD,
          dash=>stockPineMeshStroke(b,dash,width,ink));
      },
      area(x0,y0,x1,y1,base,color) { b.quad(x0,y0,x1,y1,x1,base,x0,base,parseColor(color)); },
      diamond(x,y,width,color) {
        const [red,green,blue,alpha]=parseColor(color);
        paintPineStepDiamond(width,(r,opacity)=>{
          const tint=[red,green,blue,alpha*opacity];
          let [px,py]=pineDiamondContour.at(-1);
          for(const [nx,ny] of pineDiamondContour){
            b.tri(x,y,tint,x+r*px,y+r*py,tint,x+r*nx,y+r*ny,tint);
            px=nx; py=ny;
          }
        });
      }
    })) return;`)
  install(anchor('draw','ctx'),`
    if (spec.style?.pinePlotStyle) {
      ctx.save();
      setDash(ctx,spec.style.lineStyle);
      const painted=paintPinePlot(${visit}, {
        line(x0,y0,x1,y1,color,width) {
          ctx.lineWidth=width; ctx.strokeStyle=color;
          ctx.beginPath(); ctx.moveTo(x0,y0); ctx.lineTo(x1,y1); ctx.stroke();
        },
        path(vertices,color,width) {
          ctx.lineWidth=width; ctx.strokeStyle=color; ctx.lineJoin="round"; ctx.lineCap="round";
          ctx.lineDashOffset=0; ctx.setLineDash(pineStrokePattern(spec.style.lineStyle,width) ?? []);
          ctx.beginPath(); ctx.moveTo(...vertices[0]);
          for(let i=1;i<vertices.length;i++)ctx.lineTo(...vertices[i]);
          ctx.stroke();
        },
        area(x0,y0,x1,y1,base,color) {
          ctx.fillStyle=color; ctx.beginPath(); ctx.moveTo(x0,y0); ctx.lineTo(x1,y1);
          ctx.lineTo(x1,base); ctx.lineTo(x0,base); ctx.closePath(); ctx.fill();
        },
        diamond(x,y,width,color) {
          ctx.save(); ctx.fillStyle=color;
          const alpha=ctx.globalAlpha;
          paintPineStepDiamond(width,(r,opacity)=>{
            ctx.globalAlpha=alpha*opacity; ctx.beginPath();
            for(const [dx,dy] of pineDiamondContour)ctx.lineTo(x+r*dx,y+r*dy);
            ctx.closePath(); ctx.fill();
          });
          ctx.restore();
        }
      });
      ctx.restore();
      if(painted)return;
    }`)
  const width='(s.kind === "columns" ? 0.7 : 0.8) * spacing'
  if(code.split(width).length!==3)throw Error('Revalidate Vela histogram widths')
  code=code.replaceAll(width,'s.style.pinePlotStyle === "histogram" && s.kind === "histogram" ? s.style.width : '+width)
  // Pine crosses and columns keep TradingView's device-pixel sizes.
  const patch=(from:string,to:string)=>{
    if(code.split(from).length!==2)throw Error('Revalidate Vela plot markers: '+from)
    code=code.replace(from,()=>to)
  }
  patch(`      if (s.kind === "cross") {
        b.seg(x - r, y, x + r, y, 1, c);`,`      if (s.kind === "cross" && s.style.pinePlotStyle === "cross") {
        for (const [rx, ry, rw, rh] of pineCrossRects(x, y, s.style.width, coords.dpr)) b.rect(rx, ry, rw, rh, c);
      } else if (s.kind === "cross") {
        b.seg(x - r, y, x + r, y, 1, c);`)
  patch(`      if (s.kind === "cross") {
        ctx.lineWidth = 1;`,`      if (s.kind === "cross" && s.style.pinePlotStyle === "cross") {
        for (const [rx, ry, rw, rh] of pineCrossRects(x, y, s.style.width, coords.dpr)) ctx.fillRect(rx, ry, rw, rh);
      } else if (s.kind === "cross") {
        ctx.lineWidth = 1;`)
  patch('        b.circle(x, y, r, c, Math.max(16, Math.ceil(r * 2)));',`        const [cx, cy, cr] = s.style.pinePlotStyle === "circles" ? pineCircle(x, y, s.style.width, coords.dpr) : [x, y, r];
        b.circle(cx, cy, cr, c, Math.max(16, Math.ceil(cr * 2)));`)
  patch(`      } else {
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  drawPlotCandles(`,`      } else {
        const [cx, cy, cr] = s.style.pinePlotStyle === "circles" ? pineCircle(x, y, s.style.width, coords.dpr) : [x, y, r];
        ctx.beginPath();
        ctx.arc(cx, cy, cr, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
  drawPlotCandles(`)
  const column='s.style.pinePlotStyle === "columns" && s.kind === "columns" ? pineColumnSpan(x, spacing, coords.dpr) : [x - half, w]'
  patch('      b.rect(x - half, Math.min(baseY, y), w, Math.max(1, Math.abs(y - baseY)), parseColor(p.color ?? s.style.color));',
    '      const [left, width] = '+column+';\n      b.rect(left, Math.min(baseY, y), width, Math.max(1, Math.abs(y - baseY)), parseColor(p.color ?? s.style.color));')
  patch('      ctx.fillRect(x - half, Math.min(baseY, y), w, Math.max(1, Math.abs(y - baseY)));',
    '      const [left, width] = '+column+';\n      ctx.fillRect(left, Math.min(baseY, y), width, Math.max(1, Math.abs(y - baseY)));')
  const base='if (s.kind === "histogram" || s.kind === "columns") consider(s.style?.base ?? 0);\n    else if (s.style?.base != null) consider(s.style.base);'
  if(code.split(base).length!==2)throw Error('Revalidate Vela plot autoscale')
  code=code.replace(base,`if (s.kind === "histogram" || s.kind === "columns" || (s.kind === "area" && s.style?.pinePlotStyle === "area")) consider(s.style?.base ?? 0);
    else if (!s.style?.pinePlotStyle && s.style?.base != null) consider(s.style.base);`)
  install('  emitHline(b, pl, pane, coords, dataW, theme) {',`
    if(pl.pineLevel) {
      const {width,y,pattern}=stockPineLevel(pl,pane,coords);
      if(y>=pane.bounds.top&&y<=pane.bounds.top+pane.bounds.height)
        b.dashedSeg(0,y,dataW,y,width,parseColor(pl.color ?? theme.textColor),pattern);
      return;
    }`)
  install('  drawHline(ctx, pl, pane, coords, dataW, theme) {',`
    if(pl.pineLevel) {
      const {width,y,pattern}=stockPineLevel(pl,pane,coords);
      if(y>=pane.bounds.top&&y<=pane.bounds.top+pane.bounds.height) {
        ctx.save(); ctx.strokeStyle=pl.color ?? theme.textColor; ctx.lineWidth=width;
        ctx.lineCap="butt"; ctx.lineDashOffset=0; ctx.setLineDash(pattern ?? []); ctx.beginPath();
        ctx.moveTo(0,y); ctx.lineTo(dataW,y); ctx.stroke(); ctx.restore();
      }
      return;
    }`)
  return `import {paintPinePlot,paintPineStepDiamond,pineCircle,pineColumnSpan,pineCrossRects,pineDiamondContour,pineStrokePattern,visitPineDashes} from "/src/pine-plot-geometry.ts";
function stockPineLevel(pl,pane,coords) {
  const dpr=coords.dpr, pixels=Math.max(1,Math.floor((pl.width ?? 1)*dpr)), width=pixels/dpr;
  const y=(Math.round(coords.priceToY(pl.price,pane.scale,pane.bounds)*dpr)+(pixels%2)/2)/dpr;
  return {width,y,pattern:pineStrokePattern(pl.lineStyle,width)};
}
function stockPineMeshStroke(b,vertices,width,color) {
  const radius=width/2, ext=radius+AA_PAD, steps=Math.max(4,Math.ceil(joinSegments(radius)/2));
  // Only the outer semicircle is added to each butt-ended mesh segment.
  function cap([x,y],angle) {
    let px=x+ext*Math.cos(angle), py=y+ext*Math.sin(angle);
    b.ensure(steps*3);
    for(let i=1;i<=steps;i++) {
      const a=angle+Math.PI*i/steps, nx=x+ext*Math.cos(a), ny=y+ext*Math.sin(a);
      b.v(x,y,color,0,radius); b.v(px,py,color,ext,radius); b.v(nx,ny,color,ext,radius);
      px=nx; py=ny;
    }
  }
  let previousAngle;
  for(let i=1;i<vertices.length;i++) {
    const start=vertices[i-1],end=vertices[i],dx=end[0]-start[0],dy=end[1]-start[1];
    if(dx===0&&dy===0)continue;
    const angle=Math.atan2(dy,dx);
    if(previousAngle===undefined)cap(start,angle+Math.PI/2);
    else if(Math.abs(angle-previousAngle)>1e-8)b.circle(...start,radius,color,joinSegments(radius));
    b.seg(...start,...end,width,color);
    previousAngle=angle;
  }
  if(previousAngle!==undefined)cap(vertices.at(-1),previousAngle-Math.PI/2);
}
`+code
}

export function pineVelaCompatibility(): Plugin {
  return {
    name: 'stock-pine-vela',
    enforce: 'pre',
    // Apply the same changes to the prebuilt module in development and builds.
    config: () => ({optimizeDeps: {exclude: ['@luxalgo/vela']}}),
    transform(code, id) {
      const file = id.split('?', 1)[0]
      if (!/[\\/]@luxalgo[\\/]vela[\\/]dist[\\/]chunk-[^/\\]+\.js$/.test(file)) return
      // Bar replay restarted every script session when it began and ended, so
      // a script calculated its whole requested history again in a new worker.
      // A static session now keeps its worker and recalculates on the bars of
      // the replay, reusing the secondary contexts it kept
      // (src/pine-request-reuse.ts); a live session still restarts.
      if (code.includes('  reexecuteIndicators() {')) {
        for (const [site, replacement] of [
          ['const mode = this.config.live && !record.prepared.reactsToViewport && record.engine.capabilities.streaming ? "live" : "static";',
            'const mode = this.config.live && !record.prepared.reactsToViewport && record.engine.capabilities.streaming ? "live" : "static";\n    record.stockSessionMode = mode;'],
          ['  reexecuteIndicators() {\n    for (const record of this.registry.all()) {\n      if (record.hidden || !record.session) continue;\n',
            '  reexecuteIndicators(keepStatic = false) {\n    for (const record of this.registry.all()) {\n      if (record.hidden || !record.session) continue;\n' +
            '      if (keepStatic && record.stockSessionMode === "static") {\n        record.pendingStructural = true;\n        record.pendingCause = "market";\n' +
            '        this.setLoading(record, true);\n        record.session.notifyBars("stockReset");\n        continue;\n      }\n'],
          ['    this.restartChartTypeEngine();\n    this.reexecuteIndicators();\n  }', '    this.restartChartTypeEngine();\n    this.reexecuteIndicators(opts.stockReplay === true);\n  }'],
          ['    this.setBarSeries(tape.slice(0, cut));\n    this.restartBarConsumers({ blank: true });',
            '    this.setBarSeries(tape.slice(0, cut));\n    this.restartBarConsumers({ blank: true, stockReplay: true });'],
          ['        this.setBarSeries(full.length > keep ? full.slice(full.length - keep) : full);\n        this.restartBarConsumers({ blank: false });',
            '        this.setBarSeries(full.length > keep ? full.slice(full.length - keep) : full);\n        this.restartBarConsumers({ blank: false, stockReplay: true });'],
        ]) {
          if (code.split(site).length !== 2) throw Error('Revalidate the Vela replay session reuse')
          code = code.replace(site, () => replacement)
        }
      }
      const tables = code.includes('function mergeRenderPlan(')
      const labelRenderer=code.includes('  drawLabels(ctx, W, H, xOf, yOf) {')
      const indicatorReadouts=code.includes('  readoutRowsFor(model, idx, pricePane, surface) {')
      const seriesRenderer=code.includes('  drawSeries(ctx, spec, pane, coords, i0, i1, theme, off = 0) {')
      if(seriesRenderer)code=pineSeriesRenderer(code)
      if(indicatorReadouts){
        const axes='this.drawMergedScaleColumns(ctx, scene, coords, dataW);'
        if(code.split(axes).length!==2)throw Error('Revalidate the Vela Pine price labels')
        code=code.replace(axes,axes+'\n    stockPlotPriceLabels(ctx, scene, coords, theme, dataW, pricePane, this.axisTextColor, surface?.background ?? theme.background);')
        // The price scales of the Pine workspace write numbers as TradingView
        // does: digit grouping, and as many decimals as the symbol's tick
        // (none for 2330's 5) or a study pane's declared precision. Legends
        // and the Data Window keep their own format.
        const patchFormat=(from:string,to:string,count=1)=>{
          if(code.split(from).length!==count+1)throw Error('Revalidate the Vela price scale format: '+from)
          code=code.split(from).join(to)
        }
        patchFormat(`  const decimals = wideLog ? valueD === 0 ? 2 : valueD : axisDecimals(scale, heightPx, mintick);
  return fmt.price(value, { decimals, mintick, mode: "price", surface });`,`  const stockScale = surface === "priceAxis" || surface === "lastPrice" || surface === "crosshair";
  const decimals = wideLog ? valueD === 0 ? 2 : valueD : stockScale && mintick != null && mintick > 0 ? tickDecimals(mintick) : axisDecimals(scale, heightPx, mintick);
  return fmt.price(value, { decimals, mintick, mode: "price", surface, ...stockScale ? { grouping: true } : {} });`)
        patchFormat('scene.priceMintick, pane.axisFormat, scene.format, "crosshair")','stockPaneMintick(scene, pane), pane.axisFormat, scene.format, "crosshair")',2)
        {
          const start=code.indexOf('  ticksFor(scene, pane, coords) {'), end=code.indexOf('      mintick: scene.priceMintick,\n',start)
          if(start<0||end<0||code.slice(start,end+40).split('scene.priceMintick').length!==5)throw Error('Revalidate the Vela axis ticks')
          code=code.slice(0,start)+code.slice(start,end+40).replaceAll('scene.priceMintick','stockPaneMintick(scene, pane)')+code.slice(end+40)
        }
        // An overlay declared with scale.left or scale.none keeps a scale of
        // its own without a column on the right: scale.left gets a column on
        // the left of the plot, scale.none none at all.
        const patchScales=(from:string,to:string)=>{
          if(code.split(from).length!==2)throw Error('Revalidate the Vela indicator scales: '+from)
          code=code.replace(from,()=>to)
        }
        patchScales(`  ownScaleIndicatorsForPane(paneId) {
    return this.orderedIndicatorsForPane(paneId).filter((m) => m.ownScale === true);
  }`,`  ownScaleIndicatorsForPane(paneId) {
    return this.orderedIndicatorsForPane(paneId).filter((m) => m.ownScale === true);
  }
  stockRightColumnsForPane(paneId) {
    return this.ownScaleIndicatorsForPane(paneId).filter((m) => m.pineScale !== "left" && m.pineScale !== "none");
  }
  stockLeftScaleIndicator(paneId) {
    return this.ownScaleIndicatorsForPane(paneId).find((m) => m.pineScale === "left");
  }`)
        // An indicator's own scale labels its ticks in the indicator's format.
        patchScales('ctx.fillText(t9.label, x + 5, y);','ctx.fillText(stockIndicatorReadout(model, {}, t9.price, "priceAxis", scene.format) ?? t9.label, x + 5, y);')
        patchScales('const n = this.scene.ownScaleIndicatorsForPane(pane.id).length;','const n = this.scene.stockRightColumnsForPane(pane.id).length;')
        patchScales('const merged = scene.ownScaleIndicatorsForPane(pane.id);','const merged = scene.stockRightColumnsForPane(pane.id);')
        patchScales('const merged = this.scene.ownScaleIndicatorsForPane(pane.id);','const merged = this.scene.stockRightColumnsForPane(pane.id);')
        patchScales(`  refreshAxisWidth() {
    const w = RIGHT_AXIS_W + AXIS_COL_W * this.maxOwnScaleColumns();`,`  refreshAxisWidth() {
    const left = [...this.scene.panes.values()].some((p) => this.scene.stockLeftScaleIndicator(p.id)) ? AXIS_MASTER_W : 0;
    if (left !== (this.stockLeftAxisW ?? 0)) {
      this.stockLeftAxisW = left;
      this.publishGutters();
      if (this.coords.width > 0) this.syncSize();
    }
    const w = RIGHT_AXIS_W + AXIS_COL_W * this.maxOwnScaleColumns();`)
        patchScales('this.mountContainer?.style.setProperty("--vela-toolbar-gutter", `${this.toolbarGutter}px`);',
          'this.mountContainer?.style.setProperty("--vela-toolbar-gutter", `${this.toolbarGutter + (this.stockLeftAxisW ?? 0)}px`);')
        patchScales('    this.plot.style.left = `${this.toolbarGutter}px`;',`    const stockLeft = this.stockLeftAxisW ?? 0;
    this.plot.style.left = \`\${this.toolbarGutter + stockLeft}px\`;
    if (stockLeft && !this.stockLeftCanvas) {
      this.stockLeftCanvas = document.createElement("canvas");
      this.stockLeftCanvas.className = "pine-left-scale";
      Object.assign(this.stockLeftCanvas.style, { position: "absolute", top: "0", pointerEvents: "none" });
      this.wrapper.append(this.stockLeftCanvas);
      this.scene.stockLeftCanvas = this.stockLeftCanvas;
    }
    if (this.stockLeftCanvas) {
      const leftCanvas = this.stockLeftCanvas;
      leftCanvas.style.display = stockLeft ? "" : "none";
      leftCanvas.style.left = \`\${this.toolbarGutter}px\`;
      leftCanvas.style.width = \`\${stockLeft}px\`;
      leftCanvas.style.height = \`\${h}px\`;
      leftCanvas.width = Math.max(1, Math.round(stockLeft * dpr));
      leftCanvas.height = Math.max(1, Math.round(h * dpr));
    }`)
        // The symbol's price label joins the stack of plot labels.
        patchScales(`    const text = showLabel ? priceText : cdText ?? "";
    const w = ctx.measureText(text).width + PAD;
    ctx.fillStyle = color;
    ctx.fillRect(x, y - 8, w, 16);
    ctx.fillStyle = textColor;
    ctx.textAlign = "center";
    ctx.fillText(text, x + w / 2, y);`,`    const text = showLabel ? priceText : cdText ?? "";
    const w = ctx.measureText(text).width + PAD;
    const chipY = showLabel && scene.stockPriceChipY != null ? scene.stockPriceChipY : y;
    ctx.fillStyle = color;
    ctx.fillRect(x, chipY - 8, w, 16);
    ctx.fillStyle = textColor;
    ctx.textAlign = "center";
    ctx.fillText(text, x + w / 2, chipY);`)
        // A forward-shifted marker's closing legend shows its most recent
        // calculation. Hover and the Data Window still follow the selected bar.
        const readPoint='        value = s.points[idx - off]?.value;\n        color = s.points[idx - off]?.color ?? s.style.color;'
        if(code.split(readPoint).length!==2)throw Error('Revalidate Vela marker legend point selection')
        code=code.replace(readPoint,`        let point = s.points[idx - off];
        if (surface === "legend" && this.hoverLogical == null && idx === this.bars.length - 1 &&
            s.display?.pane === false && s.display?.priceScale === false && !s.style.pinePlotStyle) {
          const latest = s.points.at(-1);
          if (latest?.time > this.bars[idx]?.time) point = latest;
        }
        value = point?.value;
        color = point?.color ?? s.style.color;`)
        const missing='if (value == null || !Number.isFinite(value)) continue;\n      rows.push({ label: this.seriesTitle(s, model),'
        if(code.split(missing).length!==2)throw Error('Revalidate Vela missing plot readouts')
        code=code.replace(missing,`if (value == null || !Number.isFinite(value)) {
        if (surface === "legend" && s.style?.pinePlotStyle && s.points?.[idx - off])
          rows.push({ label: this.seriesTitle(s, model), value: "∅", color });
        continue;
      }
      rows.push({ label: this.seriesTitle(s, model),`)
        const format='this.dataWindowFmt(value, pane, surface === "legend" ? "legend" : "dataWindow")'
        if(code.split(format).length!==2)throw Error('Revalidate the Vela indicator readout formatter')
        code=code.replace(format,'stockIndicatorReadout(model, s, value, surface, this.scene.format) ?? '+format)
        code=`import {formatPineVolume} from "/src/pine-volume-format.ts";
import {stackPineAxisLabels} from "/src/pine-axis-labels.ts";
function stockLeftScale(lctx, canvas, scene, coords, theme, textColor, background) {
  const dpr = coords.dpr, w = canvas.width / dpr, h = canvas.height / dpr;
  lctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  lctx.clearRect(0, 0, w, h);
  lctx.fillStyle = background;
  lctx.fillRect(0, 0, w, h);
  lctx.strokeStyle = scene.style.borderColor ?? theme.borderColor;
  lctx.lineWidth = 1;
  lctx.beginPath(); lctx.moveTo(w - 0.5, 0); lctx.lineTo(w - 0.5, coords.height); lctx.stroke();
  if (!scene.showAxisLabels) return;
  lctx.font = scene.style.fontSize + "px " + theme.fontFamily;
  lctx.textBaseline = "middle";
  lctx.textAlign = "right";
  lctx.fillStyle = textColor;
  for (const pane of scene.orderedPanes()) {
    if (pane.collapsed) continue;
    const model = scene.stockLeftScaleIndicator(pane.id);
    const sc = model && scene.indicatorScales.get(model.id)?.scale;
    if (!sc) continue;
    for (const t9 of paneAxisTicks(sc, pane.bounds.height, void 0, scene.priceMintick, void 0, scene.format)) {
      const y = coords.priceToY(t9.price, sc, pane.bounds);
      if (y < pane.bounds.top + 6 || y > pane.bounds.top + pane.bounds.height - 4) continue;
      lctx.fillText(stockIndicatorReadout(model, {}, t9.price, "priceAxis", scene.format) ?? t9.label, w - 6, y);
    }
  }
}
function stockPlotPriceLabels(ctx, scene, coords, theme, dataW, pricePane, axisText, axisBackground) {
  scene.stockPriceChipY = null;
  const left = scene.stockLeftCanvas;
  const leftCtx = left && left.style.display !== "none" ? left.getContext("2d") : null;
  if (leftCtx) stockLeftScale(leftCtx, left, scene, coords, theme, axisText ?? theme.textColor, axisBackground ?? theme.background);
  if (!scene.showAxisLabels || !scene.showPriceLabel) return;
  const groups = new Map();
  const add = (pane, column, item) => {
    const key = pane.id + "|" + column;
    if (!groups.has(key)) groups.set(key, { pane, column, items: [] });
    groups.get(key).items.push(item);
  };
  if (pricePane && !pricePane.collapsed && !scene.candlesHidden && scene.bars.length) {
    const y = coords.priceToY(scene.bars[scene.bars.length - 1].close, pricePane.scale, pricePane.bounds);
    if (y >= pricePane.bounds.top && y <= pricePane.bounds.top + pricePane.bounds.height) add(pricePane, 0, { y, order: -1, price: true });
  }
  let order = 0;
  for (const model of scene.indicators.values()) {
    const last = scene.bars.length - 1 - scene.offsetOf(model.id);
    const ownPane = scene.panes.get(model.paneId) ?? pricePane;
    for (const s of model.series) {
      order += 1;
      if (!s.style?.pinePlotStyle || !s.display?.priceScale) continue;
      const point = s.points?.[last];
      const value = point?.value, color = point?.color ?? s.style.color;
      const pane = s.overlay ? pricePane : ownPane;
      if (!pane || pane.collapsed || !Number.isFinite(value) || !color) continue;
      const scale = s.overlay ? pane.scale : scene.scaleFor(model, pane);
      const y = coords.priceToY(value, scale, pane.bounds);
      if (y < pane.bounds.top + 8 || y > pane.bounds.top + pane.bounds.height - 8) continue;
      const own = !s.overlay && model.ownScale;
      const column = own && model.pineScale === "left" ? "left" : own && model.pineScale !== "none" ?
        scene.stockRightColumnsForPane(pane.id).findIndex((m) => m.id === model.id) + 1 : 0;
      const percent = percentScaleFor(scene, pane);
      const text = (!percent && stockIndicatorReadout(model, s, value, "priceAxis", scene.format)) ||
        formatAxisValue(scale, pane.bounds.height, value, percent, stockLabelMintick(scene), undefined, scene.format, "priceAxis");
      add(pane, column, { y, order, text, color });
    }
  }
  ctx.save();
  ctx.textAlign = "left";
  for (const { pane, column, items } of groups.values()) {
    stackPineAxisLabels(items, 17, pane.bounds.top, pane.bounds.top + pane.bounds.height);
    const moved = items.length > 1;
    const target = column === "left" ? leftCtx : ctx;
    for (const item of items) {
      const cy = moved ? item.top + 8.5 : item.y;
      if (item.price) {
        if (moved) scene.stockPriceChipY = cy;
        continue;
      }
      if (!target) continue;
      const y = Math.round(cy);
      target.save();
      target.font = ctx.font;
      target.textBaseline = "middle";
      target.textAlign = "left";
      const x = column === "left" ? 0 : axisColumnX(dataW, column) + 1;
      const w = column === "left" ? left.width / coords.dpr - 1 : target.measureText(item.text).width + 8;
      target.fillStyle = item.color;
      target.fillRect(x, y - 8, w, 16);
      target.fillStyle = tagTextColor(item.color, theme.background);
      target.fillText(item.text, x + 4, y);
      target.restore();
    }
  }
  ctx.restore();
}
// A plot's price label without a declared precision keeps two decimals at least.
function stockLabelMintick(scene) {
  const mintick = scene.priceMintick;
  return mintick != null && mintick > 0 && tickDecimals(mintick) === 0 ? 0.01 : mintick;
}
// The tick a pane's scale counts in: the symbol's on the price pane, a
// study's declared precision on its own pane, else two decimals at least.
function stockPaneMintick(scene, pane) {
  const mintick = scene.priceMintick;
  if (!pane || pane.kind === "price") return mintick;
  const master = scene.orderedIndicatorsForPane(pane.id).find((m) => m.ownScale !== true);
  const decimals = master?.precision;
  if (Number.isInteger(decimals) && decimals >= 0 && decimals <= 16) return 10 ** -decimals;
  return stockLabelMintick(scene);
}
function stockIndicatorReadout(model, series, value, surface, format) {
  const decimals = series.precision ?? model.precision;
  const kind = series.format === "inherit" ? model.format : series.format ?? model.format;
  if (kind === "volume") return formatPineVolume(value, decimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 16 || !format ||
      (kind && kind !== "inherit" && kind !== "price" && kind !== "percent")) return;
  const suffix = kind === "percent" ? "%" : "";
  if (value === 0) return (decimals < 10 ? (0).toFixed(decimals) : "0") + suffix;
  const number = format.price(Math.abs(value), {decimals, grouping:true, mode:"price", surface});
  return (value < 0 ? "−" : "") + number + suffix;
}
`+code
      }
      if(labelRenderer){
        const site='if (!lb.noFill) this.drawLabelShape(ctx, lb.style, px, py, fontPx, color);'
        if(code.split(site).length!==2)throw Error('Revalidate the Vela marker renderer for this package version')
        code='import {drawPineShapeArrow} from "/src/pine-marker-geometry.ts";\n'+code.replace(site,`if (!lb.noFill) {
          if (lb.pineShapeArrowSize !== undefined)
            drawPineShapeArrow(ctx, px, py, xOf(1)-xOf(0), lb.style, lb.pineShapeArrowSize, color);
          else this.drawLabelShape(ctx, lb.style, px, py, fontPx, color);
        }`)
      }
      if (tables) {
        const replaceTable = (original:string, replacement:string) => {
          if (code.split(original).length !== 2) throw Error('Revalidate the Vela table renderer: '+original)
          code = code.replace(original,()=>replacement)
        }
        // An origin covered by another merged range stays hidden.
        const site = '  for (const key of span.keys()) omit.delete(key);\n'
        replaceTable(site,'')
        // Named table sizes and their numeric equivalents paint the same native pane.
        const sizes = 'var SIZE_PX2 = {\n  auto: 13,\n  tiny: 10,\n  small: 11,\n  normal: 13,\n  large: 16,\n  huge: 20\n};'
        replaceTable(sizes,'var SIZE_PX2 = { auto: 14, tiny: 8, small: 10, normal: 14, large: 20, huge: 36 };')
        // The Windows native samples match the proportional and monospaced
        // glyphs of these two families. Keep a fallback on other platforms.
        replaceTable('const family = cell.fontFamily === "monospace" ? "monospace" : theme.fontFamily || "sans-serif";',
          'const family = cell.fontFamily === "monospace" ? "Consolas, monospace" : \'"Trebuchet MS", \' + (theme.fontFamily || "sans-serif");')
        // Both 100% rulers in the native captures end ten CSS pixels inside the pane.
        replaceTable('var MARGIN = 6;\nvar LINE_HEIGHT = 1.2;', 'var MARGIN = 10;\nvar LINE_HEIGHT = 1;')
        // Native one-, two- and three-line cells have one font size between
        // baselines and a third of a font size above and below the text block.
        // Each inner border adds its width to both sides of an auto-sized row.
        replaceTable('let h2 = Math.ceil(lines.length * px * LINE_HEIGHT) + 2 * PAD_Y;',
          `const pixelRatio = ctx.getTransform().d;
    const textHeight = lines.length * px + 2 * (px / 3 + Math.max(0, t9.borderWidth || 0));
    let h2 = (Math.floor(textHeight * pixelRatio) + 1) / pixelRatio;`)
        replaceTable('if (cell.width) w2 = Math.max(w2, cell.width / 100 * args.plotWidth);',
          'if (cell.width) w2 = cell.width / 100 * Math.max(0, args.plotWidth - 2 * MARGIN);')
        replaceTable('if (cell.height) h2 = Math.max(h2, cell.height / 100 * args.paneHeight);',
          'if (cell.height) h2 = cell.height / 100 * Math.max(0, args.paneHeight - 2 * MARGIN);')
        // Clipping applies to the entire merged rectangle as well as an ordinary cell.
        replaceTable('      const px = fontPxOf(cell.textSize);\n      ctx.font',`      ctx.save();
      ctx.beginPath();
      ctx.rect(rx, ry, rw, rh);
      ctx.clip();
      const px = fontPxOf(cell.textSize);
      ctx.font`)
        const drawText='lines.forEach((line, i) => ctx.fillText(line, tx, blockTop + (i + 0.5) * px * LINE_HEIGHT));'
        replaceTable(drawText,drawText+'\n      ctx.restore();')
        // A table is read, not looked through (user, 2026-12-25: 「表格每次都會很不清楚」):
        // it stands in front of the candles and of every script's drawings, and a cell
        // with a background hides them. TradingView keeps a table in its script's layer,
        // under the candles until the member brings the script to the front.
        // The borders between such cells belong to the table too.
        replaceTable('  if (t9.bgColor) {\n    ctx.fillStyle = t9.bgColor;',
          '  const stockSolid = Boolean(t9.bgColor) || layout.boxes.every((box) => box.cell.bgColor);\n  args.stockCover?.(x, y, layout.w + 2 * fw, layout.h + 2 * fw, stockSolid);\n  if (stockSolid) {\n    ctx.fillStyle = args.theme.background;\n    stockFillCell(ctx, x0, y0, layout.w, layout.h);\n  }\n  if (t9.bgColor) {\n    ctx.fillStyle = t9.bgColor;')
        // A cell's edges are pixels of the screen: neither its colour nor the seam to
        // the next cell is mixed with what is behind.
        replaceTable('    if (cell.bgColor) {\n      ctx.fillStyle = cell.bgColor;\n      ctx.fillRect(rx, ry, rw, rh);',
          '    if (cell.bgColor) {\n      ctx.fillStyle = args.theme.background;\n      stockFillCell(ctx, rx, ry, rw, rh);\n      ctx.fillStyle = cell.bgColor;\n      stockFillCell(ctx, rx, ry, rw, rh);')
        replaceTable('function paintTable(ctx, t9, args, tips) {',`function stockFillCell(ctx, x, y, w, h) {
  const m = ctx.getTransform();
  const left = Math.round(x * m.a + m.e), right = Math.round((x + w) * m.a + m.e);
  const top = Math.round(y * m.d + m.f), bottom = Math.round((y + h) * m.d + m.f);
  ctx.fillRect((left - m.e) / m.a, (top - m.f) / m.d, (right - left) / m.a, (bottom - top) / m.d);
}
function paintTable(ctx, t9, args, tips) {`)
        replaceTable('    const add = (paneId, beforeZ, entry) => {\n      const key = `${paneId}|${beforeZ}`;\n      const bucket = buckets.get(key);\n      if (bucket) bucket.entries.push(entry);',
          '    const stockTables = [];\n    const add = (paneId, beforeZ, entry) => {\n      if (entry.tables.length) {\n        stockTables.push([paneId, { ...entry, tablesOnly: true }]);\n        if (drawingSetEmpty(entry.set)) return;\n        entry = { ...entry, tables: [] };\n      }\n      stockAdd(paneId, beforeZ, entry);\n    };\n    const stockAdd = (paneId, beforeZ, entry) => {\n      const key = `${paneId}|${beforeZ}`;\n      const bucket = buckets.get(key);\n      if (bucket) bucket.entries.push(entry);')
        replaceTable('    for (const [key, { paneId, beforeZ, entries }] of buckets) {',
          '    for (const [paneId, entry] of stockTables) stockAdd(paneId, Infinity, entry);\n    for (const [key, { paneId, beforeZ, entries }] of buckets) {')
        replaceTable('    this.drawScene.setSet(e.set, e.indexOffset);\n    this.drawScene.render(','    if (!e.tablesOnly) this.drawScene.setSet(e.set, e.indexOffset);\n    if (!e.tablesOnly) this.drawScene.render(')
        // The strategy's trades are painted later, on the axes' canvas: they leave out
        // the places of such tables.
        replaceTable('    paneTips.push(...this.drawScene.labelTipRegions());\n    for (const t9 of e.tables) paintTable(ctx, t9, { paneHeight: pane.bounds.height, plotWidth: dataW, theme }, paneTips);',
          '    if (!e.tablesOnly) paneTips.push(...this.drawScene.labelTipRegions());\n    const stockCover = (x, y, w, h, solid) => this.stockCovers.push({ pane: pane.id, x, y, w, h, solid });\n    for (const t9 of e.tables) paintTable(ctx, t9, { paneHeight: pane.bounds.height, plotWidth: dataW, theme, stockCover }, paneTips);')
        replaceTable('  prepare(scene, coords, theme, ref) {\n    this.tips = [];\n    const out = /* @__PURE__ */ new Map();\n    if (ref.width',
          '  prepare(scene, coords, theme, ref) {\n    this.tips = [];\n    this.stockCovers = scene.stockCovers = [];\n    const out = /* @__PURE__ */ new Map();\n    if (ref.width')
        replaceTable('    ctx.rect(0, 0, dataW, pane.bounds.height);\n    ctx.clip();\n    renderTradeMarkers(',
          '    ctx.rect(0, 0, dataW, pane.bounds.height);\n    ctx.clip();\n    for (const cover of scene.stockCovers ?? []) if (cover.solid && cover.pane === pane.id) {\n      ctx.beginPath();\n      ctx.rect(0, 0, dataW, pane.bounds.height);\n      ctx.rect(cover.x, cover.y, cover.w, cover.h);\n      ctx.clip("evenodd");\n    }\n    renderTradeMarkers(')
        // So does the dotted line of the last price.
        replaceTable('      ctx.beginPath();\n      ctx.moveTo(0, yy);\n      ctx.lineTo(dataW, yy);\n      ctx.stroke();\n      setDash2(ctx, "solid");',
          `      ctx.save();
      for (const cover of scene.stockCovers ?? []) if (cover.solid && cover.pane === pricePane.id) {
        ctx.beginPath();
        ctx.rect(0, pricePane.bounds.top, dataW, pricePane.bounds.height);
        ctx.rect(cover.x, pricePane.bounds.top + cover.y, cover.w, cover.h);
        ctx.clip("evenodd");
      }
      ctx.beginPath();
      ctx.moveTo(0, yy);
      ctx.lineTo(dataW, yy);
      ctx.stroke();
      ctx.restore();
      setDash2(ctx, "solid");`)
        // The price scale leaves the tables' place free (src/pine-table-room.ts), and
        // the member can put them away.
        code='import {labelReach,scaleBesideTables} from "/src/pine-table-room.ts";\n'+code
        replaceTable('        const tables = (m.tables ?? []).filter((t9) => !t9.overlay);','        const tables = scene.stockTablesHidden ? [] : (m.tables ?? []).filter((t9) => !t9.overlay);')
        replaceTable('          const tables = (m.tables ?? []).filter((t9) => t9.overlay === true);','          const tables = scene.stockTablesHidden ? [] : (m.tables ?? []).filter((t9) => t9.overlay === true);')
        replaceTable('this.features = ["logScale", ','this.features = ["stockTables", "logScale", ')
        replaceTable('      case "marks":\n        this.scene.marks = mergeMarksState(this.scene.marks, value);',
          '      case "stockTables":\n        this.scene.stockTablesHidden = value === false;\n        break;\n      case "marks":\n        this.scene.marks = mergeMarksState(this.scene.marks, value);')
        replaceTable('      if (!animating || !pane.initialized) {\n        pane.scale = { ...pane.scaleTarget };',
          '      if (pane === pricePane && this.scene.stockCovers?.length) pane.scaleTarget = stockTableRoom(this, pane, i0, i1);\n      if (!animating || !pane.initialized) {\n        pane.scale = { ...pane.scaleTarget };')
        replaceTable('    this.backdropRenderer.render(this.scene, this.coords, this.theme, gridAlpha);',
          `    const stockCovers = this.scene.stockCovers.map((c) => [c.pane, Math.round(c.x), Math.round(c.y), Math.round(c.w), Math.round(c.h)].join()).join(";");
    if (stockCovers !== this.stockCoverKey) {
      this.stockCoverKey = stockCovers;
      this.scheduler?.invalidate(4);
    }
    const stockHasTables = [...this.scene.indicators.values()].some((m) => (m.tables ?? []).some(tableHasContent));
    if (stockHasTables !== this.stockHasTables) {
      this.stockHasTables = stockHasTables;
      this.dataCanvas.dispatchEvent(new CustomEvent("pine-tables", { bubbles: true, detail: stockHasTables }));
    }
    this.backdropRenderer.render(this.scene, this.coords, this.theme, gridAlpha);`)
        replaceTable('function expandScaleByPixels(scale, heightPx, abovePx, belowPx) {',`function stockTableRoom(renderer, pane, first, last) {
  const { scene, coords, bars } = renderer, standing = [];
  // The arrows and words of a strategy's trades.
  const trades = scene.tradeMarkers.visible && [...scene.indicators.values()].some((m) => m.trades?.length) ? 46 : 2;
  const half = coords.bodySpacing() / 2;
  for (let i = first; i <= last; i += 1) {
    const bar = bars[i], x = coords.logicalToX(i);
    if (bar) standing.push({ left: x - half, right: x + half, high: bar.high, low: bar.low, above: trades, below: trades });
  }
  for (const m of scene.indicatorsForPane(pane.id)) {
    if (m.ownScale === true) continue;
    const shift = scene.offsetOf(m.id);
    for (const label of m.labels ?? []) {
      if (label.yloc === "top" || label.yloc === "bottom") continue;
      const place = label.xloc === "bar_time" ? coords.timeToLogical(label.x) : label.x + shift;
      if (!(place >= first - 60 && place <= last + 60)) continue;
      const bar = label.yloc === "price" ? { high: label.y, low: label.y } : bars[Math.round(place)];
      if (!bar || !Number.isFinite(bar.high)) continue;
      const x = coords.logicalToX(place), reach = labelReach(label, fontSizePx(label.size));
      const price = label.yloc === "belowbar" ? bar.low : bar.high;
      standing.push({ left: x - reach.half, right: x + reach.half, high: price, low: price, above: reach.above, below: reach.below });
    }
  }
  return scaleBesideTables(pane.scaleTarget, pane.bounds.height, scene.stockCovers.filter((c) => c.pane === pane.id), standing);
}
function expandScaleByPixels(scale, heightPx, abovePx, belowPx) {`)
        // Borders occupy the space between cells. A merged cell owns its internal gaps.
        replaceTable('  const spanning = [];\n  for (const box of boxes)',`  const gap = t9.borderWidth > 0 ? t9.borderWidth : 0;
  const spanning = [];
  for (const box of boxes)`)
        for(const span of ['cs','rs']) {
          const start='if (box.'+span+' > 1) {\n      let sum2 = '
          replaceTable(start+'0;',start+'(box.'+span+' - 1) * gap;')
        }
        replaceTable('return { colW, rowH, w, h, boxes };',
          'return { colW, rowH, w: w + gap * (colW.length - 1), h: h + gap * (rowH.length - 1), boxes, gap };')
        replaceTable('colX.push(colX[colX.length - 1] + w);','colX.push(colX[colX.length - 1] + w + layout.gap);')
        replaceTable('rowY.push(rowY[rowY.length - 1] + h);','rowY.push(rowY[rowY.length - 1] + h + layout.gap);')
        replaceTable('const rw = colX[box.c + box.cs] - colX[box.c];',
          'const rw = colX[box.c + box.cs] - colX[box.c] - layout.gap;')
        replaceTable('const rh = rowY[box.r + box.rs] - rowY[box.r];',
          'const rh = rowY[box.r + box.rs] - rowY[box.r] - layout.gap;')
        const edges=`      const l = Math.round(x0 + colX[box.c]);
      const r = Math.round(x0 + colX[box.c + box.cs]);
      const tp = Math.round(y0 + rowY[box.r]);
      const bt = Math.round(y0 + rowY[box.r + box.rs]);
      edge(l, tp, r, tp);
      edge(l, bt, r, bt);
      edge(l, tp, l, bt);
      edge(r, tp, r, bt);`
        replaceTable(edges,`      const cEnd = box.c + box.cs, rEnd = box.r + box.rs, half = layout.gap / 2;
      const l = box.c ? x0 + colX[box.c] - half : x0;
      const r = cEnd < t9.columns ? x0 + colX[cEnd] - half : x0 + layout.w;
      const tp = box.r ? y0 + rowY[box.r] - half : y0;
      const bt = rEnd < t9.rows ? y0 + rowY[rEnd] - half : y0 + layout.h;
      if (box.r) edge(l, tp, r, tp);
      if (rEnd < t9.rows) edge(l, bt, r, bt);
      if (box.c) edge(l, tp, l, bt);
      if (cEnd < t9.columns) edge(r, tp, r, bt);`)
      }
      if (!code.includes('className: "vela-ind-dialog"')) return tables||labelRenderer||indicatorReadouts||seriesRenderer ? code : undefined

      const sites = [
        ['    const gates = [];\n    const tabGates', '    const gates = [];\n    const pineFields = new Map();\n    const tabGates'],
        ['this.buildTabBody(def.inputs, row2, gates)', 'this.buildTabBody(def.inputs, row2, gates, pineFields)'],
        ['  buildTabBody(inputs, row2, gates) {', '  buildTabBody(inputs, row2, gates, pineFields) {'],
        ['const el = this.buildInputRow(section, inputRow, row2);', `const el = this.buildInputRow(section, inputRow, row2);
        if (inputRow.some(input => input.pineActiveId !== undefined)) {
          const controls = inputRow.length > 1 ? Array.from(el.children) : [el];
          inputRow.forEach((input, index) => {
            if (input.pineActiveId !== undefined) pineFields.set(input.key, pineInputField(controls[index]));
          });
        }`],
        ['      for (const g of tabGates) tabs.setHidden(g.id, !g.visible(bag));', `      for (const g of tabGates) tabs.setHidden(g.id, !g.visible(bag));
      if (pineFields.size) for (const input of row2.inputs) pineFields.get(input.key)?.(input.pineActive !== false);`],
        ['      existing.propValues = { ...opts.propValues ?? {} };', `      existing.propValues = { ...opts.propValues ?? {} };
      if (this.inputsDialog.openId === id && inputs.some(input => input.pineActiveId !== undefined))
        this.inputsDialog.refreshVisibility?.();`],
        ['    bagOf(row2, decl)[decl.key] = value;', `    if (decl.pineActiveId !== undefined && row2.inputs.find(i => i.key === decl.key)?.pineActive === false) return;
    bagOf(row2, decl)[decl.key] = value;`],
        ['if (inp.options && inp.options.length > 0) {',
          `if (inp.type === "timeframe") {
      const allowed = inp.options?.length ? new Set(inp.options.map(pineInputTimeframe)) : null;
      const menu = new Map(TIMEFRAME_OPTIONS.map(o => [pineInputTimeframe(o.value), this.t(o.label)]));
      const selected = pineInputTimeframe(String(current));
      const intervals = allowed ?? new Set([...menu.keys(), selected]);
      const pairs = [...intervals].map(value => ({value, label:menu.get(value) ?? value}));
      return this.selectPairs(id, pairs, selected, emit);
    }
    if (inp.options && inp.options.length > 0) {`],
        ['    if (inp.type === "timeframe") return this.selectPairs(id, TIMEFRAME_OPTIONS.map((o) => ({ value: o.value, label: this.t(o.label) })), String(current), emit);\n',''],
        ['    const parts = timeParts(current);', '    const parts = pineInputDateParts(current);'],
        ['      const ms = Date.parse(`${date}T${time}:00`);', '      const ms = pineInputDateValue(date, time);'],
      ]
      for (const [site, replacement] of sites) {
        if (code.split(site).length !== 2) throw Error('Revalidate Vela Pine input controls for this package version')
        code = code.replace(site, () => replacement)
      }
      return 'import {pineInputTimeframe, pineInputDateParts, pineInputDateValue, pineInputField} from "/src/pine-input-settings.ts";\n' + code
    },
  }
}
