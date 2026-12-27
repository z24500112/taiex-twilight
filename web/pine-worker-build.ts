import { build } from 'esbuild'
import { readFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import type { Plugin } from 'vite'
import { adaptPineBroker } from './pine-broker-build.ts'
import { adaptLegacyRequests } from './pine-legacy-build.ts'
import { adaptLegacySeries } from './pine-legacy-series-build.ts'
import { adaptLegacyBroker } from './pine-legacy-broker-build.ts'
import { adaptLegacyCollections } from './pine-legacy-collections-build.ts'
import { adaptLegacyInputs } from './pine-legacy-inputs-build.ts'
import { adaptTickRequests } from './pine-tick-build.ts'
import { adaptLegacyLoopExecution, adaptPineExecution } from './pine-execution-build.ts'
import { adaptPineCollections } from './pine-collections-build.ts'
import { adaptPineRealtime, adaptVelaRealtime } from './pine-realtime-build.ts'
import { adaptPineRollback } from './pine-rollback-build.ts'
import { adaptPineDirection } from './pine-direction-build.ts'
import { adaptPineMath } from './pine-math-build.ts'
import { adaptPineWindows } from './pine-window-build.ts'
import { adaptLegacyStrings,adaptPineStrings } from './pine-strings-build.ts'
import { adaptLegacyDrawingValues,adaptPineDrawingValues,adaptVelaDrawingValues } from './pine-drawing-build.ts'
import { adaptPineDisplay,adaptVelaDisplay } from './pine-display-build.ts'
import { adaptPineScreener,adaptVelaScreener } from './pine-screener-build.ts'

const root = fileURLToPath(new URL('.', import.meta.url))
const bootstrap = `addEventListener('message', event => {
  if (event.source !== parent || !event.ports[0] || !(event.data instanceof Blob)) return
  const control = event.ports[0], url = URL.createObjectURL(event.data)
  const worker = new Worker(url)
  URL.revokeObjectURL(url)
  worker.onmessage = message => control.postMessage(message.data)
  worker.onerror = error => control.postMessage({kind:'fatal', message:error.message || '無法啟動 Pine 引擎'})
  control.onmessage = message => {
    if (message.data.kind === 'dispose') worker.terminate()
    else worker.postMessage(message.data)
  }
  control.postMessage({kind:'connected'})
}, {once:true})`

const hash = createHash('sha256').update(bootstrap).digest('base64')
const frame = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'sha256-${hash}' 'unsafe-eval'; worker-src blob:; connect-src 'none'; base-uri 'none'; form-action 'none'"><title>Pine Worker</title><script>${bootstrap}</script>`
const licenses = {vela:'@luxalgo/vela','vela-pinets':'@luxalgo/vela-pinets',pinets:'pinets',openpinescript:'openpinescript',
  'ml-matrix':'ml-matrix','is-any-array':'is-any-array','ml-array-max':'ml-array-max','ml-array-min':'ml-array-min','ml-array-rescale':'ml-array-rescale'}

export async function workerBundle() {
  const result = await build({entryPoints:[join(root,'src/pine-worker.ts')], bundle:true,
    format:'iife', platform:'browser', target:'es2022', minify:true, write:false, legalComments:'inline',
    plugins:[{name:'stock-market-session-close',setup(builder) {
      builder.onResolve({filter:/^stock-legacy-request-budget$/},()=>({path:join(root,'src/pine-legacy-request-budget.ts')}))
      builder.onResolve({filter:/^stock-legacy-plot-budget$/},()=>({path:join(root,'src/pine-legacy-plot-budget.ts')}))
      builder.onResolve({filter:/^stock-legacy-request-expressions$/},()=>({path:join(root,'src/pine-legacy-request-expressions.ts')}))
      builder.onResolve({filter:/^stock-pine-moments$/},()=>({path:join(root,'src/pine-moments.ts')}))
      builder.onResolve({filter:/^stock-pine-libm$/},()=>({path:join(root,'src/pine-libm.ts')}))
      builder.onResolve({filter:/^stock-pine-matrix$/},()=>({path:join(root,'src/pine-matrix.ts')}))
      builder.onResolve({filter:/^stock-pine-number-format$/},()=>({path:join(root,'src/pine-number-format.ts')}))
      builder.onResolve({filter:/^stock-pine-direction$/},()=>({path:join(root,'src/pine-direction.ts')}))
      builder.onResolve({filter:/^stock-pine-colors$/},()=>({path:join(root,'src/pine-colors.ts')}))
      builder.onResolve({filter:/^stock-pine-display$/},()=>({path:join(root,'src/pine-display.ts')}))
      builder.onLoad({filter:/[\\/]openpinescript[\\/]dist[\\/]index\.mjs$/},async ({path})=>{
        const upstream=adaptLegacyCollections(await readFile(path,'utf8'))
        const legacy=adaptLegacyLoopExecution(adaptLegacyRequests(adaptLegacyBroker(adaptLegacySeries(upstream))))
        return {contents:adaptLegacyDrawingValues(adaptLegacyStrings(adaptLegacyInputs(legacy))),loader:'js'}
      })
      builder.onLoad({filter:/[\\/]vela-pinets[\\/]dist[\\/]index\.js$/},async ({path})=>{
        let upstream=await readFile(path,'utf8')
        // A static session started a full calculation on every bar change
        // without waiting for the one in progress. Bar replay reveals a bar
        // a second, so a large script ran dozens of calculations at once and
        // none finished before the time limit: nothing was drawn. A change
        // that arrives during a calculation now runs once after it, on the
        // bars and inputs of that moment, and an error no longer leaves the
        // session marked as running.
        const staticRun=`    const runOnce = async () => {
      if (stopped) return;
      running = true;
      try {`
        const staticEnd=`      } catch (err) {
        handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
      }
    };
    if (!deferred) void runOnce();`
        if(upstream.split(staticRun).length!==2||upstream.split(staticEnd).length!==2)throw Error('Revalidate the vela-pinets static calculation queue')
        upstream=upstream.replace(staticRun,()=>`    let again = false;
    const runOnce = async () => {
      if (stopped) return;
      if (running) { again = true; return; }
      running = true;
      try {`).replace(staticEnd,()=>`      } catch (err) {
        handlers.onError?.(err instanceof Error ? err : new Error(String(err)));
      } finally {
        running = false;
        if (again && !stopped) { again = false; void runOnce(); }
      }
    };
    if (!deferred) void runOnce();`)
        for (const [site,replacement] of [
          ['getFootprintData: (symbol, timeframe, limit, sDate, eDate) => source(plainSymbol(symbol ?? chartSymbol()), timeframe ?? chartTimeframe(), { from: sDate, to: eDate, limit })',
           'getFootprintData: (symbol, timeframe, limit, sDate, eDate, ticksPerRow) => source(plainSymbol(symbol ?? chartSymbol()), timeframe ?? chartTimeframe(), { from: sDate, to: eDate, limit, ticksPerRow })'],
          ['function toStrategyTrades(raw) {','function toStrategyTrades(raw, context) {'],
          // The settings dialog's property names in Traditional Chinese, as
          // TradingView's Chinese interface names them; others keep the
          // humanized declaration argument.
          ['function labelOf(name) {\n  const words = name.replace(/_/g, " ");',`function labelOf(name) {
  const named = ${JSON.stringify({overlay:'疊加於主圖',format:'格式',precision:'精確度',scale:'價格座標',max_bars_back:'最大回溯 K 棒數',
    max_lines_count:'線條上限',max_labels_count:'標籤上限',max_boxes_count:'方框上限',max_polylines_count:'多段線上限',
    explicit_plot_zorder:'依程式順序繪圖',dynamic_requests:'動態資料請求',behind_chart:'繪於主圖之後',title:'標題',shorttitle:'短標題',
    pyramiding:'金字塔加碼次數',calc_on_order_fills:'成交後重新計算',calc_on_every_tick:'每次價格變動重新計算',
    backtest_fill_limits_assumption:'限價單驗證跳動點',default_qty_type:'訂單大小類型',default_qty_value:'訂單大小',initial_capital:'初始資金',
    currency:'基準貨幣',slippage:'滑價',commission_type:'手續費類型',commission_value:'手續費',process_orders_on_close:'於 K 棒收盤時成交',
    close_entries_rule:'平倉規則',margin_long:'多單保證金',margin_short:'空單保證金',risk_free_rate:'無風險利率',use_bar_magnifier:'使用 K 棒放大鏡',
    fill_orders_on_standard_ohlc:'以標準 OHLC 成交',max_drawdown:'最大回撤'})}[name];
  if (named) return named;
  const words = name.replace(/_/g, " ");`],
          ['toStrategyTrades(root.strategy) : void 0','toStrategyTrades(root.strategy, root) : void 0'],
          // TradingView pins an overlay to the symbol's scale unless the
          // declaration names one: scale.right then opens a second right
          // scale, scale.left a left one and scale.none fits the plot to the
          // pane with no scale of its own. A user's setting overrides it.
          ['const token = { source, instanceId, ...declaredOverlay !== void 0 ? { declaredOverlay } : {},',
           'const declaredScale = (scanned._ensurePropsScanned(), scanned._sourcePropArgs.scale);\n  const token = { source, instanceId, ...declaredOverlay !== void 0 ? { declaredOverlay } : {}, ...typeof declaredScale === "string" ? { declaredScale } : {},'],
          ['    model.paneHint = overlay ? "price" : "new";\n  }\n  model.inputs = prepared.inputs;',`    model.paneHint = overlay ? "price" : "new";
  }
  const declaredScale = prepared.token.declaredScale;
  const pineScale = typeof props.scale === "string" && props.scale !== (declaredScale ?? "right") ? props.scale : declaredScale;
  if (model.overlay && (pineScale === "left" || pineScale === "right" || pineScale === "none")) {
    model.ownScale = true;
    model.pineScale = pineScale;
  }
  model.inputs = prepared.inputs;`],
          ['...Array.isArray(s.opentrades) ? s.opentrades : []]', '...stockOpenTradeRows(context)]'],
          ['...optNum("pnl", t.profit),',`...optNum("pnl", t.status === "closed" ? t.profit :
        stockOpenTradeProfit(context, t, currentValue(context.data?.close))),`],
          ['const ct = closer?.(b.time);','const ct = (b.firstTrade != null||b.syntheticIndex != null) && (b.pendingClose ?? b.forming) ? NaN : b.closeTime ?? closer?.(b.time);'],
          ['const k = { openTime: b.time, open: b.open,','const k = { openTime: b.time, syntheticIndex:b.syntheticIndex, firstTrade:b.firstTrade, lastTrade:b.lastTrade, atSessionClose:b.atSessionClose, observedCloseTime:b.closeTime, auctionCloseTime:b.auctionCloseTime, forming: b.forming ?? false, availableAt: b.availableAt, open: b.open,'],
          ['const props = propsFor(scanned, defaultProps, propsVisibility);',
           'const props = propsFor(scanned, defaultProps, propsVisibility).filter(prop => !["calc_bars_count","timeframe","timeframe_gaps"].includes(prop.key));\n  const calculationKey = globalThis.stockAddCalculatedBarsInput(inputs, scanned.getDeclaredCalculatedBars());\n  const studyTimeframe = globalThis.stockStudyTimeframeInputs(inputs, ...scanned.getDeclaredTimeframe());'],
          ['const inputs = mapInputs(scanned.getInputsMeta());', `const inputs = mapInputs(scanned.getInputsMeta());
  if (/^[ \\t]*\\/\\/[ \\t]*@version[ \\t]*=[ \\t]*5\\b/m.test(source) && !scanned.getDeclaredDynamicRequests() &&
      /\\brequest[ \\t]*\\./.test(source)) {
    let fixedCount;
    // Other compilation diagnostics keep their existing delivery path.
    try { fixedCount = scanned.prepare().fn._stockFixedRequestCount; } catch {}
    if (fixedCount > 40) throw Error("Script requests too many securities: " + fixedCount + ". The limit is 40");
  }`],
          // The legend shows an input's value when its Pine display includes
          // the status line; pinets resolves the default for the input type.
          ['      min: r.minval,', '      ...(r.stockInitialActive === undefined ? {} : {pineActiveId:r.id, pineActive:r.stockInitialActive}),\n      pineDisplay: r.display ?? "all",\n      min: r.minval,'],
          ['  model.inputs = prepared.inputs;', `  model.inputs = ctx.stockInputActivity
    ? prepared.inputs.map(input => ctx.stockInputActivity.has(input.pineActiveId)
        ? {...input, pineActive:ctx.stockInputActivity.get(input.pineActiveId)} : input)
    : prepared.inputs;`],
          ['const token = { source, instanceId, ...declaredOverlay', 'const token = { source, instanceId, calculationKey, studyTimeframe, declaredPrecision:scanned.getDeclaredPrecision(), ...declaredOverlay'],
          ['const ind = new Indicator(source, inputs);',`const runtimeInputs = (cache.calculationKey || cache.studyTimeframe) ? { ...inputs } : inputs;
    if (cache.calculationKey) delete runtimeInputs[cache.calculationKey];
    if (cache.studyTimeframe) {
      delete runtimeInputs[cache.studyTimeframe.timeframeKey];
      if (cache.studyTimeframe.gapsKey) delete runtimeInputs[cache.studyTimeframe.gapsKey];
    }
    const ind = new Indicator(source, runtimeInputs);`],
          ['pineCtxToModel(ctx, instanceId, prepared, inputs, props ?? {}, bars[0]?.time)', 'pineCtxToModel(ctx, instanceId, prepared, inputs, props ?? {}, bars[0]?.time, opts.alignPlots)'],
          ['pineCtxToModel(ctx, opts.token.instanceId, opts.prepared, opts.inputs, opts.props ?? {}, anchorTime)', 'pineCtxToModel(ctx, opts.token.instanceId, opts.prepared, opts.inputs, opts.props ?? {}, anchorTime, opts.alignPlots)'],
          ['function pineCtxToModel(ctx, instanceId, prepared, inputs, props, anchorTime) {\n  const { model } = toScene(normalizeContext(ctx), instanceId);',
           `function pineCtxToModel(ctx, instanceId, prepared, inputs, props, anchorTime, alignPlots) {
  const normalized = normalizeContext(ctx);
  if (alignPlots) normalized.plots = alignPlots(normalized.plots);
  const { model } = toScene(normalized, instanceId);
  const precision = props.precision ?? prepared.token.declaredPrecision;
  if (Number.isInteger(precision)) model.precision = precision;
  model.format = normalized.meta.format;`],
          ['const base = asNumber(plot.options.histbase);',
            `if (!plot.style || plot.style === "line" || plot.style.startsWith("style_")) {
    style.pinePlotStyle = (plot.style || "line").replace(/^style_/, "");
    if (plot.options.join === true) style.pineJoin = true;
  }
  const base = asNumber(plot.options.histbase);`],
          ['const declared = parseDisplay(plot.options.display);',
           `
  if (Number.isInteger(plot.options.precision)) overlay.precision = plot.options.precision;
  if (typeof plot.options.format === "string") overlay.format = plot.options.format;
  const declared = parseDisplay(plot.options.display);`],
          ['const value = typeof d.value === "number" && Number.isFinite(d.value) ? d.value : null;',
           'const value = (plot.style === "shape" || plot.style === "char" || plot.options?.char !== undefined) && typeof d.value === "boolean" ? Number(d.value) : globalThis.stockPinePlotNumber(d.value);'],
          ['const options = p.options ?? {};\n    return {\n      key,',
           'const tailOffset=Array.isArray(p.data)?p.data.at(-1)?.options?.offset:undefined;\n    const options=tailOffset===undefined?p.options??{}:{...p.options,offset:tailOffset};\n    return {\n      key,'],
          ['      case "markers":\n        if (displayIncludesPane(plot.options.display)) labels.push(...markersToLabels(plot, instanceId, ids));\n        break;',
           `      case "markers": {
        if (displayIncludesPane(plot.options.display)) labels.push(...markersToLabels(plot, instanceId, ids));
        // A shape or char reports its series in the Data Window wherever it
        // is drawn (TradingView's plotchar(..., location.top) debugging idiom).
        if (plot.style === "shape" || plot.style === "char" || plot.options.char !== undefined || markerYLoc(asString(plot.options.location)) === "price") {
          const readout=toSeries("line",plot,ids.next(instanceId,"marker-value",title),title);
          readout.display={...readout.display,pane:false,priceScale:false};
          readout.visible=false;
          series.push(readout);
        }
        break;
      }`],
          // fill(hline1, hline2) spans the two prices; the model only fills
          // between series, so each hline a fill names gets a series of its
          // price that no surface shows (TradingView fills between hlines).
          ['  const pendingFills = [];', '  const pendingFills = [];\n  const stockHlines = new Map();'],
          ['      case "hline": {\n        const line = toPriceLine(plot, title, instanceId, ids);',
           '      case "hline": {\n        stockHlines.set(plot.key, {plot, title});\n        const line = toPriceLine(plot, title, instanceId, ids);'],
          ['  for (const fill of pendingFills) {\n    const fromId', `  for (const fill of pendingFills) for (const key of [fill.plot1, fill.plot2]) {
    const hline = key && !keyToSeriesId.has(key) ? stockHlines.get(key) : undefined;
    if (!hline) continue;
    const id = ids.next(instanceId, "hline-fill", hline.title);
    const level = toSeries("line", hline.plot, id, hline.title);
    level.visible = false;
    level.display = {pane: false, priceScale: false, legend: false, dataWindow: false};
    level.pineFillEndpoint = true;
    keyToSeriesId.set(key, id);
    series.push(level);
  }
  for (const fill of pendingFills) {
    const fromId`],
          ['    if (isArrow && (!isNum || v === 0)) continue;',
           '    if (isArrow && (!isNum || v === 0)) continue;\n    if (plot.style === "shape" && v === 0 && markerYLoc(asString(plot.options.location)) !== "price") continue;'],
          ['    const v = d.value;\n    const isNum = typeof v === "number" && Number.isFinite(v);',
           '    const absoluteShape = plot.style === "shape" && markerYLoc(asString(plot.options.location)) === "price";\n    const v = absoluteShape && typeof d.value === "boolean" ? Number(d.value) : d.value;\n    const isNum = typeof v === "number" && Number.isFinite(v);'],
          ['      size: arrowScale !== null && isNum ? arrowSize(Math.abs(v), arrowScale) : markerSize(asString(opts.size) ?? asString(plot.options.size)),',
           `      size: arrowScale !== null && isNum ? arrowSize(Math.abs(v), arrowScale) : markerSize(asString(opts.size) ?? asString(plot.options.size)),
      ...(plot.style === "shape" && ["arrowup","arrowdown"].includes(markerShape(asString(opts.shape) ?? asString(plot.options.shape)))
        ? {pineShapeArrowSize:asString(opts.size) ?? asString(plot.options.size) ?? "auto"} : {}),`],
          ['      xloc: "bar_time",\n      x: offset ? slotTime(plot.data, i + offset, interval) : d.time,',
           '      ...(i+offset>=plot.data.length?{xloc:"bar_index",x:i+offset}:{xloc:"bar_time",x:offset?slotTime(plot.data,i+offset,interval):d.time}),'],
          ['bars: getBars,\n          market:', 'bars: getBars,\n          alignPlots: req.alignPlots,\n          market:'],
          ['bars: getBars(),\n          market:', 'bars: getBars(),\n          alignPlots: req.alignPlots,\n          market:'],
          // The chart's updates come one by one (openLiveStream): whoever asks for
          // the bars from one of them on gets them, a request in a request too.
          ['      if (!dirty && sig === lastKey) return [];\n', ''],
          ['getSymbolInfo: async (sym) => syminfoForSymbol(market, sym)','getSymbolInfo: async (sym) => lookupStockInfo(market, sym)'],
          ['getSymbolInfo: async (ticker) => syminfoForSymbol(getMarket(), ticker)','getSymbolInfo: async (ticker) => lookupStockInfo(getMarket(), ticker)'],
          ['function syminfoForSymbol(market, sym)',`async function lookupStockInfo(market, sym) {
            const plain = sym || market.symbol
            if (plain === market.symbol && market.symbolInfo)
              return { ...pineSyminfo(market.symbolInfo), chartSession: market.session }
            return pineSyminfo(await market.lookupSymbol(plain))
          }
          function syminfoForSymbol(market, sym)`]
        ]) {
          if(upstream.split(site).length!==2)throw Error('Revalidate the Vela PineTS market-data adapter against the installed version')
          upstream=upstream.replace(site,replacement)
        }
        // Bar replay reveals one bar after another. A static session ran the
        // whole history again for each; it now continues its last calculation
        // on the bars appended since, through the same chart update a live
        // session uses (stockApplyChartUpdate), as TradingView's replay runs
        // each revealed bar as a new bar. A requested timeframe extends only
        // to the chart's last bar. Replay's start and end calculate afresh.
        // New inputs or a reset can arrive while a calculation runs: that
        // calculation has nothing to say any more. It is not continued, and the
        // one queued after it starts over with them. One of the whole history
        // ends at its next bar; one that continues comes to its end, for the
        // contexts it shares with the next.
        // A context kept from an earlier calculation reads the chart through the
        // source it was made with: all of them share one record of the chart's
        // bars, which every calculation renews (`stockSeries` of its market). Each
        // has a list of its own of them: it appends the bars that come.
        for(const [site,replacement] of [
          ['  const klines = toKlines(bars, market.timeframe, market.symbolInfo);\n  const source = {\n    getMarketData: (sym, tf, limit, sDate, eDate) => isChartSeries(sym, tf, market) ? Promise.resolve(klines) : secondaryKlines(fetchSeries, sym, tf, limit, sDate, eDate, syminfoForSymbol(market, sym)),',
            '  const klines = toKlines(bars, market.timeframe, market.symbolInfo);\n  const holder = Object.assign(market.stockSeries ??= {}, { klines, tail: void 0 });\n  const chartEnd = () => holder.klines.at(-1)?.closeTime;\n  const source = {\n    stockReadEnd: chartEnd,\n'+
            '    getMarketData: (sym, tf, limit, sDate, eDate) => isChartSeries(sym, tf, market) ? Promise.resolve(holder.tail !== void 0 && sDate === holder.tail ? holder.klines.filter((k) => k.openTime > sDate) : holder.klines.slice()) : secondaryKlines(fetchSeries, sym, tf, limit, sDate, eDate ?? chartEnd(), syminfoForSymbol(market, sym)),'],
          ['    reactsToViewport,\n    ctx\n', '    reactsToViewport,\n    ctx,\n    stockContinuation: { pine, ctx, holder, alerts: (ctx.alerts ?? []).length, warnings: (ctx.warnings ?? []).length }\n'],
          ['    let deferred = req.historyState === "backfill";\n    let lastCtx = null;\n    let running = false;\n',
            '    let deferred = req.historyState === "backfill";\n    let lastCtx = null;\n    let running = false;\n    let continuation = null, continuedBars = null, continuedRange = void 0, era = 0;\n    const stockRun = { pine: null };\n'+
            '    const supersede = () => {\n      continuation = null;\n      era++;\n      if (!running) return;\n      if (stockRun.pine) stockRun.pine.stockStopped = true;\n      globalThis.stockDropPineLogs?.();\n    };\n'],
          ['      try {\n        const outcome = await runPineStatic({',
            '      const started = era;\n      stockRun.pine = null;\n      try {\n        const nextBars = getBars();\n        let outcome = continuation && continuedRange === visibleRange && globalThis.stockExtendsChartBars?.(continuedBars, nextBars)\n'+
            '          ? await continuePineStatic(continuation, nextBars, req.market, req.prepared, token.instanceId, inputs, props, req.alignPlots) : null;\n'+
            '        if (!outcome) outcome = await runPineStatic({\n          stockRun,'],
          ['  const pine = new PineTS(source, chartTickerOf(market), market.timeframe, klines.length);\n  const libraries',
            '  const pine = opts.stockRun.pine = new PineTS(source, chartTickerOf(market), market.timeframe, klines.length);\n  const libraries'],
          ['      } catch (err) {\n        handlers.onError?.(err instanceof Error ? err : new Error(String(err)));\n      } finally {',
            '      } catch (err) {\n        if (started !== era) globalThis.stockDropPineLogs?.();\n        else handlers.onError?.(err instanceof Error ? err : new Error(String(err)));\n      } finally {'],
          ['        if (stopped) return;\n        lastCtx = outcome.ctx;\n        running = false;\n',
            '        if (stopped) return;\n        if (started !== era) { globalThis.stockDropPineLogs?.(); return; }\n        continuation = outcome.stockContinuation ?? continuation;\n        continuedBars = nextBars;\n        continuedRange = visibleRange;\n        lastCtx = outcome.ctx;\n        running = false;\n'],
          ['      update: (next, nextProps) => {\n        inputs = { ...inputs, ...next };\n        if (nextProps) props = { ...props, ...nextProps };\n        if (!deferred) void runOnce();',
            '      update: (next, nextProps) => {\n        inputs = { ...inputs, ...next };\n        if (nextProps) props = { ...props, ...nextProps };\n        supersede();\n        if (!deferred) void runOnce();'],
          ['      notifyBars: (reason) => {\n        if (reason === "backfill") return;\n        if (reason === "complete") deferred = false;\n        if (!deferred) void runOnce();',
            '      notifyBars: (reason) => {\n        if (reason === "backfill") return;\n        if (reason === "complete") deferred = false;\n        if (reason === "complete" || reason === "stockReset") supersede();\n        if (!deferred) void runOnce();'],
          ['function pineCtxToModel(ctx, instanceId, prepared, inputs, props, anchorTime, alignPlots) {',
            `async function continuePineStatic(state, bars, market, prepared, instanceId, inputs, props, alignPlots) {
  state.holder.klines = toKlines(bars, market.timeframe, market.symbolInfo);
  state.holder.tail = state.pine.data.at(-1)?.openTime;
  let applied;
  try { applied = await state.pine.stockApplyChartUpdate(state.ctx, false); }
  finally { state.holder.tail = void 0; }
  if (applied === "reload") return null;
  const ctx = state.ctx, alerts = ctx.alerts ?? [], warnings = ctx.warnings ?? [];
  const outcome = {
    model: declarationExecuted(ctx) ? pineCtxToModel(ctx, instanceId, prepared, inputs, props ?? {}, bars[0]?.time, alignPlots) : null,
    alerts: alerts.slice(state.alerts).map(mapAlert),
    warnings: warnings.slice(state.warnings).map(mapWarning),
    reactsToViewport: typeof state.pine.usesVisibleRange === "function" ? state.pine.usesVisibleRange() : false,
    ctx,
    stockContinuation: state
  };
  state.alerts = alerts.length;
  state.warnings = warnings.length;
  return outcome;
}
function pineCtxToModel(ctx, instanceId, prepared, inputs, props, anchorTime, alignPlots) {`],
        ]){
          if(upstream.split(site).length!==2)throw Error('Revalidate the vela-pinets static continuation')
          upstream=upstream.replace(site,()=>replacement)
        }
        return {contents:'import {stockOpenTradeProfit,stockOpenTradeRows} from "pinets";\n'+adaptVelaScreener(adaptVelaDisplay(adaptVelaDrawingValues(adaptVelaRealtime(upstream)))),loader:'js'}
      })
      // The pinned npm distribution only ships compiled JS and source maps. In
      // request/security.ts and security_lower_tf.ts the upstream provider drops
      // the exchange (for its Binance-style ticker API). Our gateway resolves the
      // full ID including the exchange. Revalidate all three sites on upgrades.
      builder.onLoad({filter:/[\\/]pinets[\\/]dist[\\/]pinets\.min\.browser\.es\.js$/},async ({path})=>{
        const upstream=await readFile(path,'utf8')
        const strip=/typeof (\w+(?:\.tickerId)?)=="string"&&\1\.includes\(":"\)\?\1\.split\(":"\)\[1\]:\1/g
        if(Array.from(upstream.matchAll(strip)).length!==3)throw Error('Revalidate the PineTS exchange-qualified symbol adapter')
        // request/methods/security.ts unconditionally drops the very first
        // gaps_on sample, including when the requested bar opens/closes inside
        // this chart bar. Keep the original cache assignment and tuple shape.
        const firstGap = 'return!Q&&T?(t.cache[P]=Tt,NaN):Array.isArray(Os)?[Os]:Os'
        if(upstream.split(firstGap).length!==2)throw Error('Revalidate the PineTS first HTF sample adapter')
        const boundary = 'if(!Q&&T)t.cache[P]=Tt;return Array.isArray(Os)?[Os]:Os'
        let contents=adaptPineScreener(adaptPineDisplay(adaptPineDrawingValues(adaptPineStrings(upstream.replace(strip,'$1').replace(firstGap,boundary)))))
        // Every series value passed to a function builds a Series. Its two
        // class fields went through Object.defineProperty, about a sixth of a
        // multi-timeframe script's run; plain assignments give the same own,
        // enumerable, writable properties in the same order.
        const seriesFields=/(class \w+\{constructor\(e,i=0\)\{this\.data=e,this\.offset=i),(\w+)\(this,"beforeStart",NaN\),\2\(this,"varip"\)\}/g
        if(Array.from(contents.matchAll(seriesFields)).length!==1)throw Error('Revalidate the PineTS Series fields')
        contents=contents.replace(seriesFields,'$1,this.beforeStart=NaN,this.varip=void 0}')
        // Match the order of floating-point additions in each OHLC source
        // for initial loads, direct requests, appends and forming-bar updates.
        for(const bar of ['t','N','i','e']){
          const high=bar+'.high',low=bar+'.low',open=bar+'.open',close=bar+'.close'
          for(const [before,after] of [
            [[high,low,open,close].join('+'),[open,high,low,close].join('+')],
            [[high,low,close,close].join('+'),high+'+'+low+'+2*'+close],
          ]){
            if(contents.split(before).length!==2)throw Error('Revalidate the PineTS OHLC sources for '+bar)
            contents=contents.replace(before,after)
          }
        }
        // TradingView calculates the bands and variance from the two
        // rounded moments. Width uses the actual upper and lower bands.
        // KC's basis can be available one bar before the full channel.
        for(const [site,replacement] of [
          ['const c=l.sum/s,u=l.values();let h=0;for(let g=0;g<s;g++)h+=Math.pow(u[g]-c,2);const p=Math.sqrt(h/s),f=c+a*p,d=c-a*p;',
            'const c=l.sum/s,p=Math.sqrt(pineWindowVariance(l.values(),l.sum)),f=c+a*p,d=c-a*p;'],
          ['const c=l.sum/s,u=l.values();let h=0;for(let m=0;m<s;m++){const _=u[m]-c;h+=_*_}const p=h/s,f=Math.sqrt(p),d=a*f;if(c===0)return t.precision(0);const g=2*d/c*100;return t.precision(g)',
            'const c=l.sum/s;if(c===0)return NaN;const d=a*Math.sqrt(pineWindowVariance(l.values(),l.sum));return ((c+d)-(c-d))/c*100'],
          ['let c=0,u=0;const h=l.values();for(let g=0;g<s;g++){const m=h[g];c+=m,u+=m*m}const p=c/s,f=u/s-p*p,d=a?f:f*s/(s-1);return t.precision(d)',
            'return pineWindowVariance(l.values(),l.sum,a)'],
          ['const c=l.sum/s;let u=0;const h=l.values();for(let d=0;d<s;d++)u+=Math.pow(h[d]-c,2);const p=a?s:s-1,f=Math.sqrt(u/p);return t.precision(f)',
            'return Math.sqrt(pineWindowVariance(l.values(),l.sum,a))'],
          ['if(m===0)return t.precision(0);const v=2*_*o/m;', 'if(m===0)return NaN;const v=2*_*o/m;'],
          ['if(isNaN(m)||isNaN(_))return[[NaN,NaN,NaN]];const v=m+_*o,E=m-_*o;', 'const v=m+_*o,E=m-_*o;'],
        ]){
          if(contents.split(site).length!==2)throw Error('Revalidate the PineTS channel width adapter')
          contents=contents.replace(site,replacement)
        }
        contents='import { pineWindowVariance, pineSignificant, pineRoundDecimals, pineSeedMean } from "stock-pine-moments";\n'+adaptPineMath(adaptPineWindows(contents))
        for(const level of ['log','warn','error']){
          const site='this.context.isSecondaryContext||console.'+level+'('
          if(contents.split(site).length!==2)throw Error('Revalidate the PineTS log adapter for '+level)
          contents=contents.replace(site,'this.context.isSecondaryContext||globalThis.stockBufferPineLog(this.context,"'+level+'",')
        }
        // Pine v5+ uses distinct barmerge enums. Its v4 boolean aliases
        // remain in the legacy engine.
        const merge='T=N===!0||N==="gaps_on",k=w===!0||w==="lookahead_on"'
        if(contents.split(merge).length!==2)throw Error('Revalidate PineTS request.security barmerge arguments')
        contents=contents.replace(merge,`T=stockBarMerge(N,"gaps"),k=stockBarMerge(w,"lookahead")`)
        contents+=`\nfunction stockBarMerge(value,name){
          if(value===undefined || value===name+"_off")return false;
          if(value===name+"_on")return true;
          throw Error("request.security() 的 "+name+" 必須使用 barmerge."+name+"_on 或 barmerge."+name+"_off");
        }`
        // Loop elements are plain JS identifiers. Use the same missing-drawing
        // receiver as ordinary Pine variables and unset fields.
        const drawingCall='&&(l||c||h)&&(t.callee.object={type:"CallExpression",callee:S.createMemberExpression(S.createContextIdentifier(),S.createIdentifier("drawingOrNa"))'
        if(contents.split(drawingCall).length!==2)throw Error('Revalidate PineTS missing drawing methods')
        contents=contents.replace(drawingCall,drawingCall.replace('l||c||h','l||c||h||o?.type==="Identifier"'))
        const linked='o=DN(n,s),l=kN(n,{version:i})'
        if(contents.split(linked).length!==2)throw Error('Revalidate the PineTS linked syntax-tree hook')
        if(!contents.includes('on=new Set(["abs","add_col","add_row","avg","binary_search",'))throw Error('Revalidate the PineTS built-in method registry')
        contents=contents.replace(linked,`stockPlotCount=globalThis.stockResolvePineBooleans(n,i,ti,Ut,Bc),o=DN(n,s),
          dynamicRequests=(globalThis.stockValidatePineCalls(n,i,ti,Ut,Bc,on),globalThis.stockResolvePineOverloads(n,i,ti,on),globalThis.stockValidateOrderTypes(n,i),stockValidatePineStrings(n,i),
            globalThis.stockValidateStudyTimeframe(n,i),globalThis.stockValidateRequestScopes(n,i,Gt,ti,jc,undefined,
              (method,args)=>new N1(null)[method](...args))),
          l=(globalThis.stockResolvePineShadows(n,i,Ut),globalThis.stockLowerPineValueBlocks(n,i),kN(n,{version:i}))`)
        // At the start of a call's argument list, TradingView reports the
        // entire dollar-prefixed token at its first character. Strings and
        // comments have already been consumed by the lexer at this point.
        const unexpected='if(!this.readOperatorOrPunctuation())throw new Error(`Unexpected character \'${e}\' at ${this.line}:${this.column}`)'
        if(contents.split(unexpected).length!==2)throw Error('Revalidate PineTS invalid call-argument tokens')
        contents=contents.replace(unexpected,()=>String.raw`if(!this.readOperatorOrPunctuation()){
          if(e==="$"&&this.tokens.at(-1)?.type===b.LPAREN&&this.tokens.at(-2)?.type===b.IDENTIFIER&&
             /^[ \t]*\/\/@version[ \t]*=[ \t]*6\b/m.test(this.source)){
            const token=/^\$[A-Za-z_][A-Za-z_0-9]*/.exec(this.source.slice(this.pos));
            if(token)throw Object.assign(Error('Mismatched input "'+token[0]+'" expecting set ")" at '+this.line+':'+this.column),{stockPineCode:'CE10013'});
          }
          throw new Error("Unexpected character '"+e+"' at "+this.line+":"+this.column)
        }`)
        for(const [site,replacement] of [
          // The analyzer has already resolved the overload and lexical scope.
          // Move the active expression into its existing call-site metadata so
          // the execution worker evaluates it exactly once with the real inputs.
          ['n.push(new za(N))}inlineDefval',`
            !this.truncatingIntDivision && u.active && (
              E.stockInitialActive = d.active === true,
              N.push(new hs(new he("__stockInputActive"),u.active.node)),
              u.active.holder[u.active.key]=new Et(true)
            ),n.push(new za(N))}inlineDefval`],
          ['e.active!==void 0&&(r.active=!!e.active)', 't.stockInitialActive!==void 0&&(r.stockInitialActive=t.stockInitialActive),e.active!==void 0&&(r.active=!!e.active)'],
          ['function Yn(t){let e,i;', 'function Yn(t){let e,i,stockActive;'],
          ['const n=t[t.length-1];n.__inputId!==void 0?', 'const n=t[t.length-1];if(n.__stockInputActive!==void 0)stockActive=y.from(n.__stockInputActive).get(0);n.__inputId!==void 0?'],
          ['const r=ye(t,wy,Sy);return', 'const r=ye(t,wy,Sy);if(typeof stockActive==="boolean")r.stockActive=stockActive;return'],
          ['function xt(t,e){return e.__inputId', `function xt(t,e){
            if (e.stockActive !== undefined && e.__inputId)
              (t.stockInputActivity ??= new Map()).set(e.__inputId,e.stockActive);
            return e.__inputId`],
          ['ast:n,tokens:r,inputs:l,imports:o.imports','ast:n,tokens:r,inputs:l,dynamicRequests,stockPlotCount,stockInvalidFixedHeikinAshi:n._stockInvalidFixedHeikinAshi,imports:o.imports'],
          ['return{code:r.code,version:i}','return{code:r.code,version:i,dynamicRequests:r.dynamicRequests,stockPlotCount:r.stockPlotCount,stockInvalidFixedHeikinAshi:r.stockInvalidFixedHeikinAshi}'],
          ['{code:r,version:n}=XN(t,','{code:r,version:n,dynamicRequests,stockPlotCount,stockInvalidFixedHeikinAshi}=XN(t,'],
          ['this._transpiledCode=r.fn,','globalThis.stockRequirePinePlotLimit(r.fn._stockPlotCount),this._transpiledCode=r.fn,'],
          ['this._transpiledCode=s.fn,','globalThis.stockRequirePinePlotLimit(s.fn._stockPlotCount),this._transpiledCode=s.fn,'],
          ['async _executeIterations(e,i,r,n){',
            'async _executeIterations(e,i,r,n){if(i._stockInvalidFixedHeikinAshi)throw globalThis.stockNestedHeikinAshiError(6);'],
        ]){
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS dynamic request declaration')
          contents=contents.replace(site,replacement)
        }
        const linkedFunction='e.callee=new he(s.functions.get(r)),!0'
        if(contents.split(linkedFunction).length!==2)throw Error('Revalidate the PineTS import call annotation')
        contents=contents.replace(linkedFunction,'e._stockWritten=i+"."+r,e._stockDot=e.callee._stockDot,e.callee=Object.assign(new he(s.functions.get(r)),{_pos:e.callee.object._pos}),e._stockImportedFunction=true,!0')
        // The parser lowers simple if-expressions to ternaries, and the linker
        // drops library declarations. Retain both original scope distinctions.
        for(const [site,replacement] of [
          ['parseStatement(e=!0){this.skipNewlines();const i=this.peek().line;',
            'parseStatement(e=!0){this.skipNewlines();const i=this.peek().line,stockStart=this.startOf(this.peek());'],
          ['const a=this.expectName().value;let o=null;this.match(b.OPERATOR,"=")',
            'const member=this.expectName(),a=member.value,pos=this.startOf(member);let o=null;this.match(b.OPERATOR,"=")'],
          ['i.push({name:a,title:o}),this.skipNewlines()', 'i.push({name:a,title:o,pos}),this.skipNewlines()'],
          ['i.map(a=>new hs(new he(a.name),new Et(a.title!==null?a.title:a.name)))',
            'i.map(a=>new hs(Object.assign(new he(a.name),{_pos:a.pos}),new Et(a.title!==null?a.title:a.name)))'],
          ["if(!p.includes(h))throw new Error(`input's defval should be in options, but '${h}' is not in [${p.join(\", \")}]${o(Ut(a))}`)",
            "if(!p.includes(h))throw Object.assign(new Error(`input's defval should be in options, but '${h}' is not in [${p.join(\", \")}]${o(Ut(a))}`),{stockPineCode:'CE10079'})"],
          ['if(r&&(r._line=i,e&&this.match(b.COMMA)))', 'if(r&&(r._line=i,r._stockStart=stockStart,e&&this.match(b.COMMA)))'],
          ['o(f,p,l?h:void 0);const d=new he(h);',
            'o(f,p,l?h:void 0);if(h==="calc_bars_count"||h==="timeframe_gaps"||h==="max_bars_back"||s==="max_bars_back")f._stockArgumentStart=this.startOf(p);const d=new he(h);'],
          // Where pine-calls.ts reports a method, a tuple and the default of a field.
          ['this.match(b.DOT)){this.advance(),this.skipNewlines();const i=this.peek();',
            'this.match(b.DOT)){const stockDot=this.startOf(this.advance());this.skipNewlines();const i=this.peek();'],
          ['this.advance(),e=new qa(e,new he(i.value),!1)}', 'this.advance(),e=Object.assign(new qa(e,new he(i.value),!1),{_stockDot:stockDot})}'],
          ['const r=this.parseTypeExpression(),n=this.expectName().value;let s=null;this.match(b.OPERATOR,"=")&&(this.advance(),this.skipNewlines(),s=this.parseExpression()),i.push({type:r,name:n,defaultValue:s})',
            'const stockField=this.peek(),r=this.parseTypeExpression(),n=this.expectName().value;let s=null;this.match(b.OPERATOR,"=")&&(this.advance(),this.skipNewlines(),s=this.parseExpression(),this.stockAssertFieldDefault(s,stockField)),i.push({type:r,name:n,defaultValue:s})'],
          ['assertParamDefault(e,i){', `stockAssertFieldDefault(e,i){
            if(this.stockVersion!==6)return;
            this.assertParamDefault(e,i);
            if(e?.type==="MemberExpression"&&e.computed)this.assertParamDefault({type:"BinaryExpression"},i);
          }assertParamDefault(e,i){`],
          ['for(;!this.match(b.RBRACKET);)this.skipNewlines(),r.push(new he(this.expect(b.IDENTIFIER).value)),this.match(b.COMMA)&&this.advance();this.expect(b.RBRACKET),e=new $c(r),i=!0',
            'for(;!this.match(b.RBRACKET);){this.skipNewlines();const name=this.expect(b.IDENTIFIER);r.push(Object.assign(new he(name.value),{_pos:this.startOf(name)}));this.match(b.COMMA)&&this.advance()}this.expect(b.RBRACKET),e=new $c(r),i=!0'],
          ['const r=this.expectName().value;e=new he(r)}if(this.match(b.KEYWORD,"in"))',
            'const r=this.expectName();e=Object.assign(new he(r.value),{_pos:this.startOf(r)})}if(this.match(b.KEYWORD,"in"))'],
          // The types of map.new<k, v>() type the pairs of a loop over the map.
          ['e=this.parseCallExpression(e),l&&a.split(",")[1]==="string"', 'e=this.parseCallExpression(e),l&&(e._stockMapTypes=a),l&&a.split(",")[1]==="string"'],
          ['new Mt(new $c(i),n)', 'new Mt(Object.assign(new $c(i),{_pos:this.startOf(e)}),n)'],
          // The statements of a function lose their places when it is linked; the name keeps its own.
          ['parseVarDeclaration(){const e=this.advance(),i=e.value;',
            'parseVarDeclaration(){const from=this.startOf(this.peek()),node=this.stockParseVarDeclaration();node.declarations[0].id._stockFrom=from;return node}stockParseVarDeclaration(){const e=this.advance(),i=e.value;'],
          ['o=this.variableName(o),i.push(new he(o))', 'o=this.variableName(o),i.push(Object.assign(new he(o),{_pos:this.startOf(a)}))'],
          ['o(u,c,l?.[r.length]),r.push(u)',
            `o(u,c,l?.[r.length]);
             if(s==="max_bars_back"||s==="indicator"&&r.length===6||s==="strategy"&&r.length===9||
                s==="request.security"&&r.length===7||s==="request.security_lower_tf"&&r.length===6)
               u._stockArgumentStart=this.startOf(c);
             r.push(u)`],
          ['{success:!1,version:i,error:r.message,stack:r.stack}',
            '{success:!1,version:i,error:stockPineParserMessage(r,i),stack:r.stack,stockTypeError:r.name==="PineTypeError"}'],
          ['const i=Xo(t,{libraries:e});if(!i.success||!i.inputs)return[];',
            'const i=Xo(t,{libraries:e});if(i.stockTypeError)throw Error(i.error);if(!i.success||!i.inputs)return[];'],
          ['parseIfExpression(){this.expect(b.KEYWORD,"if");',
            'parseIfExpression(){const start=this.startOf(this.peek()),expr=this.stockParseIfExpression();expr._stockIfBlock=true;expr._stockStart=start;return expr}stockParseIfExpression(){this.expect(b.KEYWORD,"if");'],
          ['parseIfStatement(){this.expect(b.KEYWORD,"if");',
            'parseIfStatement(){const start=this.startOf(this.peek()),stmt=this.stockParseIfStatement();stmt._stockStart=start;return stmt}stockParseIfStatement(){this.expect(b.KEYWORD,"if");'],
          ['parseSwitchExpression(){this.expect(b.KEYWORD,"switch");',
            'parseSwitchExpression(){const start=this.startOf(this.peek()),expr=this.stockParseSwitchExpression();expr._stockStart=start;return expr}stockParseSwitchExpression(){this.expect(b.KEYWORD,"switch");'],
          ['if(r.type==="IfStatement"){let n=!1;for(let s=r;s;s=s.alternate?.type==="IfStatement"?s.alternate:null){',
            'if(r.type==="IfStatement"){let n=!1;for(let s=r;s;s=s.alternate?.type==="IfStatement"?s.alternate:null){s._stockReturnsValue=true;'],
          ['s=a=>new dt(new gr("=",new he(r),a))',
            's=a=>{const assignment=new gr("=",new he(r),a);assignment._stockLoopResult=true;return new dt(assignment)}'],
          ['const a=new $N(e,this.prefixFor(e));',
            'globalThis.stockResolvePineBooleans(n,r,ti,Ut,Bc,e.path);stockValidatePineStrings(n,r);globalThis.stockValidateRequestScopes(n,r,Gt,ti,jc,e.path);globalThis.stockMarkPineLibrary(n);const a=new $N(e,this.prefixFor(e));'],
        ]){
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS request scope annotations')
          contents=contents.replace(site,()=>replacement)
        }
        // Give the expression's generated temporaries the same evaluation
        // boundary as the value passed to security or security_lower_tf.
        for(const [site,replacement] of [
          // Keep Pine's inferred int type for intrabar arrays. A synthetic
          // timestamp can have a fractional value even when its type is int.
          ['const r=new cE,n=lE(t);function s(o){',
            `const r=new cE,n=lE(t),integerValues=new WeakSet(),integerReturns=new Map();
             function s(node){
               const kind=stockInferInteger(node);
               if(kind!=="notint")integerValues.add(node);
               return kind;
             }
             function stockInferInteger(o){`],
          ['return c==="array.from"&&l.length>0&&l.every(u=>u!=="notint")&&(o.callee.property.name="__from_int"),c&&sE.has(c)?"int":"notint"',
            `if(c==="array.from"&&l.length>0&&l.every(u=>u!=="notint"))o.callee.property.name="__from_int";
             if(c==="request.security_lower_tf"){
               const expression=o.arguments[2];
               const columns=expression?.type==="ArrayExpression"?expression.elements:[expression];
               const ints=columns.map(column=>integerValues.has(column));
               if(ints.some(Boolean))expression._stockIntIntrabars=ints;
             }
             return c==="int"||sE.has(c)||c==="math.round"&&o.arguments.length===1||o.arguments.length===0&&integerReturns.get(c)?"int":"notint"`],
          ['return s(o.body),r.pop(),"notint"',
            `s(o.body);r.pop();
             // Infer a direct return from an unambiguous zero-parameter helper.
             if(o.type==="FunctionDeclaration"&&o.params.length===0){
               const name=o.id.name,statement=o.body.body[0];
               integerReturns.set(name,!integerReturns.has(name)&&o.body.body.length===1&&
                 statement?.type==="ReturnStatement"&&integerValues.has(statement.argument));
             }
             return "notint"`],
          ['t.arguments.forEach(g=>{if(g._isParamCall||ra(g)){l.push(g);return}l.push(Er(g,o,e))})',
            `t.arguments.forEach((g,index)=>{
              if(g._isParamCall||ra(g)){l.push(g);return}
              const lower=()=>Er(g,o,e);
              l.push(o==="request"&&index===2&&["security","security_lower_tf"].includes(t.callee.property.name)
                ?globalThis.stockTransformRequestExpression(g,e,lower):lower())
            })`],
          ['addHoistedStatement(e){this.hoistingStack.length>0&&!this.suppressHoisting&&(',
            'addHoistedStatement(e){this.hoistingStack.length>0&&!this.suppressHoisting&&(globalThis.stockRecordRequestHoist(this,e),'],
          ['addEagerHoistedStatement(e){return this.hoistingStack.length===0||this.inLoopTest?!1:(',
            'addEagerHoistedStatement(e){return this.hoistingStack.length===0||this.inLoopTest?!1:(globalThis.stockRecordRequestHoist(this,e),'],
          ['return this.hoistingStack[Math.min(i,this.hoistingStack.length-1)].push(e),!0}getCurrentHoistingScope',
            'return globalThis.stockRecordRequestHoist(this,e),this.hoistingStack[Math.min(i,this.hoistingStack.length-1)].push(e),!0}getCurrentHoistingScope'],
          ['if(h&&u.some(p=>!!p)){e.setFunctionReturnTupleType(s,u)',
            'if(h){e.setFunctionReturnTupleType(s,u)'],
          ['function BN(t){const e=t?.arguments?.[2];return e?.type==="Identifier"&&typeof e.name=="string"?e.name:null}',
            'function BN(t){const e=t?.arguments?.[2];return e?.type==="Identifier"?e.name:globalThis.stockPineRequestSite(e)??null}'],
        ]) {
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS request expression lowering at '+site)
          contents=contents.replace(site,()=>replacement)
        }
        // Validate the original program before pruning and rebuild both the
        // chart function and its request slices from the same optimized AST.
        const emitted='),p=Uo(o,{generator:h,comments:i});if(e.verify!==!1&&n!==null)'
        const verified='QN(g)}const f=typeof process<"u"&&process?.env?.PINETS_DISABLE_LTF_SLICING'
        for(const [site,replacement] of [
          [emitted,emitted.replace('),p=',');let stockReplay,stockFixedRequestCount;let p=')],
          [verified,verified.replace('QN(g)}',`QN(g);
            const accountArgs=n===6 && p.includes("currency_rate") && p.includes("account_currency") && globalThis.stockBindStrategyRateArguments(o);
            const pruned=globalThis.stockRemoveUnusedPineCode(o);
            if(n===5)stockFixedRequestCount=globalThis.stockCountFixedPineRequests(o);
            const deferred=globalThis.stockDeferRequestExpressions(o,globalThis.stockRequestExpressionPlans(o));
            if(deferred||pruned||accountArgs){
              p=Uo(o,{generator:h,comments:i});QN(us(p,{ecmaVersion:"latest"}))
            }
            const chart=deferred&&globalThis.stockProjectChartRequestExpressions(o,dynamicRequests);
            if(chart){
              stockReplay=p;
              globalThis.stockRemoveUnusedPineCode(chart);
              p=Uo(chart,{generator:h,comments:i});QN(us(p,{ecmaVersion:"latest"}))
            }}`)],
        ]){
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS unused calculation pass')
          contents=contents.replace(site,()=>replacement)
        }
        const compiledSlices='if(d._pineVersion=n,f&&Object.keys(f).length>0){for(const g of Object.values(f))g._pineVersion=n;d._ltfSlices=f}'
        if(contents.split(compiledSlices).length!==2)throw Error('Revalidate PineTS expression plans on chart and secondary functions')
        contents=contents.replace(compiledSlices,`d._stockFixedRequestCount=stockFixedRequestCount;d._stockPlotCount=stockPlotCount;
          d._stockInvalidFixedHeikinAshi=stockInvalidFixedHeikinAshi;
          d._stockRequestExpressions=n===null?undefined:globalThis.stockRequestExpressionPlans(o);
          d._stockRequestNeeds=o._stockRequestNeeds;d._stockRequestLastBar=o._stockRequestLastBar;
          const replay=stockReplay&&new Function("", "var _r = "+stockAddStringChecks(stockReplay,n)+"\\n; return _r;")();
          if(replay){
            d._stockRequestReplay=replay;
            replay._pineVersion=n;
            replay._stockRequestExpressions=d._stockRequestExpressions;
            replay._stockRequestNeeds=d._stockRequestNeeds;replay._stockRequestLastBar=d._stockRequestLastBar;
            replay._ltfSlices=f
          }
          if(d._pineVersion=n,f&&Object.keys(f).length>0){
            const finish=g=>{
              g._pineVersion=n;g._stockRequestExpressions=d._stockRequestExpressions;g._stockRequestNeeds=d._stockRequestNeeds;g._stockRequestLastBar=d._stockRequestLastBar;g._ltfSlices=f;
              if(replay)g._stockRequestReplay=replay;
              return g
            };
            for(const g of Object.values(f))finish(g);
            Object.defineProperty(f,"stockFinish",{value:finish});
            d._ltfSlices=f
          }`)
        for(const [site,replacement] of [
          ['d=new Function("",`var _r = ${p}\n; return _r;`)(this)',
            'd=new Function("",`var _r = ${n===null?p:stockAddStringChecks(p,n)}\n; return _r;`)(this)'],
          ['HN(o),d=new Function', 'HN(o,n),d=new Function'],
          ['function HN(t){const e=', 'function HN(t,version){let stockSyntax,stockFunctions;const e='],
          ['if(!o||o in e)continue;const l=a.some(h=>Wa(h));',
            `if(!o||o in e)continue;
             if(version===6){
               const owner=a.find(node=>node.type==="FunctionDeclaration");
               if(owner&&!stockSyntax){
                 stockSyntax=us("("+Uo(t.body[0].expression)+")",{ecmaVersion:"latest"});
                 stockFunctions=new Map(stockSyntax.body[0].expression.body.body.filter(node=>node.type==="FunctionDeclaration")
                   .map(node=>[node.id.name,node]));
               }
               const isolated=owner&&globalThis.stockProjectTimeTupleRequest(stockSyntax,o,stockFunctions.get(owner.id.name));
               if(isolated){
                 QN(isolated);
                 e["time:"+o]=new Function("", "var _r = "+stockAddStringChecks(Uo(isolated),version)+"\\n; return _r;")();
               }
             }
             // One program for each way of calls that leads to the request, on
             // which the conditions around it do not count. The first is
             // compiled now, the others when the script gets there.
             const ways=version!==null&&globalThis.stockPineRequestSlices(r.body,s);
             if(ways){
               const build=way=>GN(r,way.body,o,version,way.straightened);
               e[o]=build(ways[0]);
               if(ways.length>1)for(const way of ways)Object.defineProperty(e,way.key,{configurable:true,get(){
                 const value=way===ways[0]?e[o]:e.stockFinish(build(way));
                 Object.defineProperty(e,way.key,{configurable:true,value});
                 return value;
               }});
               continue;
             }
             const l=a.some(h=>Wa(h));`],
          ['function GN(t,e){const i=', 'function GN(t,e,site,version,straightened){const i='],
          ['},r=`var _r = ${Uo(i)}',`};const slice=structuredClone(i);
            globalThis.stockRemoveUnusedPineCode(slice,site);
            if(globalThis.stockProjectPineRequestCapture(slice,site,straightened))QN(slice);
            const code=Uo(slice);
            const r=\`var _r = \${version===null?code:stockAddStringChecks(code,version)}`],
          ['const u=GN(r,c);e[o]=u','const u=GN(r,c,o,version);e[o]=u'],
          ['const i=t.arguments?.[0];return i?.type==="Identifier"&&typeof i.name=="string"?i.name:null}function UN',
            `const arg=t.arguments?.[0];
             const fn=arg?.type==="CallExpression"&&arg.callee.object?.name==="$"&&arg.callee.property?.name==="get"?arg.arguments[0]:arg;
             return fn?.type==="Identifier"&&typeof fn.name==="string"?fn.name:null}function UN`],
          ['function UN(t,e,i){const r=t.body||[];for(let n=r.length-1;n>=0;n--){const s=r[n];if(s!==i&&WN(s,e))return n}return-1}',
            `function UN(root,name,target){
              const callers=new Set([name]), statements=root.body||[];
              const functions=statements.filter(stmt=>stmt.type==="FunctionDeclaration"&&stmt!==target);
              for(let changed=true;changed;){
                changed=false;
                for(const fn of functions){
                  if(callers.has(fn.id.name))continue;
                  if([...callers].some(callee=>WN(fn.body,callee))){
                    callers.add(fn.id.name);changed=true;
                  }
                }
              }
              return statements.findLastIndex(stmt=>!Wa(stmt)&&[...callers].some(callee=>WN(stmt,callee)))
            }`],
        ]) {
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS request slice call paths at '+site)
          contents=contents.replace(site,()=>replacement)
        }
        // Normalize declarations before the upstream declaration scanner and
        // code generator read their arguments. Reuse the Pine const evaluator.
        const analysisVersion='this.truncatingIntDivision=i.version!=null&&i.version<6'
        if(contents.split(analysisVersion).length!==2)throw Error('Revalidate PineTS declaration version binding')
        contents=contents.replace(analysisVersion,'this.stockLanguageVersion=i.version,'+analysisVersion)
        const call='case"CallExpression":{const r=Cp(e);'
        if(contents.split(call).length!==2)throw Error('Revalidate PineTS declaration argument binding')
        contents=contents.replace(call,`case"CallExpression":{
          if(e.callee?.type==="Identifier"&&["indicator","strategy"].includes(e.callee.name)){
            const stockArgs=globalThis.stockBindDeclaration(e.callee.name,e.arguments??[],
              (key,value)=>new hs(new he(key),value),properties=>new za(properties));
            if(e.callee.name==="strategy"&&this.stockLanguageVersion===5&&
                stockArgs.properties.some(argument=>argument.key.name==="calc_on_every_history_tick"))
              throw Error("The 'strategy' function does not have an argument with the name 'calc_on_every_history_tick'");
            const stockCount=stockArgs.properties.find(argument=>argument.key.name==="calc_bars_count");
            if(stockCount){
              const folded=this.fold(stockCount.value,i.scope);
              if(folded?.type!=="int"||!folded.exact)throw Error("calc_bars_count 必須是 const int");
              stockCount.value=new Et(globalThis.stockRequireCalculatedBars(Math.trunc(folded.value)));
            }
            const timeframeArg=stockArgs.properties.find(argument=>argument.key.name==="timeframe");
            const gapsArg=stockArgs.properties.find(argument=>argument.key.name==="timeframe_gaps");
            if(e.callee.name==="strategy"&&gapsArg&&!timeframeArg)throw Error("timeframe_gaps 需要同時指定 timeframe");
            if(timeframeArg){
              const value=timeframeArg.value;
              const chartPeriod=this.stockLanguageVersion===5&&value.type==="MemberExpression"&&!value.computed&&
                value.object?.name==="timeframe"&&value.property?.name==="period";
              const folded=chartPeriod?{value:"",type:"string",exact:true}:this.fold(value,i.scope);
              if(folded?.type!=="string"||!folded.exact)throw Error("timeframe 必須是 const string");
              if(folded.value)globalThis.stockParseTimeframe(folded.value);
              timeframeArg.value=new Et(folded.value);
            }
            if(gapsArg){
              const folded=this.fold(gapsArg.value,i.scope);
              if(folded?.type!=="bool"||!folded.exact)throw Error("timeframe_gaps 必須是 const bool");
              gapsArg.value=new Et(folded.value);
            }
            e.arguments=e.args=[stockArgs];
          }
          const r=Cp(e);`)
        const declarationType='getDeclarationType(){return this._ensurePropsScanned(),this._declarationType}'
        if(contents.split(declarationType).length!==2)throw Error('Revalidate PineTS calculation setting metadata')
        contents=contents.replace(declarationType,declarationType+
          'getDeclaredCalculatedBars(){this._ensurePropsScanned();return this._sourcePropArgs.calc_bars_count}'+
          'getDeclaredDynamicRequests(){this._ensurePropsScanned();return this._sourcePropArgs.dynamic_requests}'+
          'getDeclaredPrecision(){this._ensurePropsScanned();return this._sourcePropArgs.precision}'+
          'getDeclaredTimeframe(){this._ensurePropsScanned();return [this._sourcePropArgs.timeframe,this._sourcePropArgs.timeframe_gaps]}')
        // The const evaluator normally uses only the initializer. Retain an
        // explicitly widened float type so an int-only argument cannot accept it.
        for(const [site,replacement] of [
          ['init:r,scope:e,nonConst:s,inputDerived:Gc(r)', 'init:r,scope:e,nonConst:s,declaredFloat:/(^| )float$/.test(n??""),inputDerived:Gc(r)'],
          ['n.cache=Gt(n.init,this.env(n.scope))??null,n.busy=!1',
           'n.cache=Gt(n.init,this.env(n.scope))??null,n.declaredFloat&&n.cache?.type==="int"&&(n.cache={...n.cache,type:"float"}),n.busy=!1'],
        ]){
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS declared constant types')
          contents=contents.replace(site,replacement)
        }
        // Pine v5 accepts a positional when before the comment in close calls
        // and after the mandatory arguments in cancel calls. Inspect the Pine
        // series value at the current bar so a user function can supply it too.
        for(const [method,index] of [['close',1],['close_all',0],['cancel',1],['cancel_all',0]] as const){
          const guard='throw new Error("strategy.'+method+'() called before strategy() declaration");'
          if(contents.split(guard).length!==2)throw Error('Revalidate PineTS positional when for strategy.'+method)
          const whenGuard=`if(e.length>${index}){
            const stockWhen=Ie(e[${index}]);
            if(typeof stockWhen==="boolean" || typeof stockWhen==="number"){
              if(t.pineVersion>=6)throw Error("Pine v6 的 strategy.${method}() 不接受位置 when 參數");
              if(!stockWhen)return;
              e.splice(${index},1);
            }
          }`
          contents=contents.replace(guard,guard+whenGuard)
        }
        // Percentage fees are rounded at each fill, before they enter net
        // profit or are allocated across the trades that the order closes.
        const percentFee='case"percent":return Math.abs(i)*r*a*(s/100);'
        if(contents.split(percentFee).length!==2)throw Error('Revalidate PineTS percentage fill commission')
        contents=contents.replace(percentFee,'case"percent":return t.pineVersion===6?pinePercentLeg(i,r,a,s):Number((Math.abs(i)*r*a*(s/100)).toPrecision(10));')
        // An open trade deducts the fee that closing at the current mark
        // would incur. Use the same v6 leg calculation as an executed fill.
        const markedFee='case"percent":return _*f*s*(m/100);'
        if(contents.split(markedFee).length!==2)throw Error('Revalidate PineTS open trade commission')
        contents=contents.replace(markedFee,'case"percent":return t.pineVersion===6?pinePercentLeg(_,f,s,m):_*f*s*(m/100);')
        // Mark each unclosed lot for the report using the broker's normal exit
        // fee. strategy.openprofit itself remains the gross position P&L.
        if(!contents.includes('function Ea(t,e,i,r){const n=e.config.commission_type'))throw Error('Revalidate PineTS trade report leg commission')
        contents+=`\nexport function stockOpenTradeRows(context) {
          if(context.pineVersion!==6 || !context.strategy?._ledger_entries?.length)return context.strategy?.opentrades??[];
          return Kb(context).map((row,i)=>({...row,id:context.strategy._ledger_entries[i]._pineTradeId??row.id}));
        }
        export function stockOpenTradeProfit(context, trade, mark) {
          if(!Number.isFinite(mark))return;
          const gross=(mark-trade.entry_price)*trade.size*pineBrokerPointValue(context);
          return gross-(trade.commission??0)-Ea(context,context.strategy,trade.size,mark);
        }\n`;
        // Extend PineTS's existing namespace-aware variable renaming. A bare
        // user variable and a qualified corporate-event constant can coexist.
        const enumNames='"barmerge","scale","settlement_as_close"])'
        if(contents.split(enumNames).length!==2)throw Error('Revalidate PineTS namespace collision names')
        contents=contents.replace(enumNames,'"barmerge","scale","settlement_as_close","earnings","dividends","splits"])')
        // The v5 drawing probe collects in batches. Only move the collection
        // threshold; PineTS still marks the oldest active IDs up to the limit.
        // The native v6 drawings probe keeps the same five-drawing allowance
        // for lines, labels and boxes on every historical bar.
        for (const kind of ['lines','labels','boxes']) {
          const liveCount='i=this._'+kind+'.filter(r=>!r._deleted);if(i.length>e)'
          if(contents.split(liveCount).length!==2)throw Error('Revalidate PineTS '+kind+' drawing collection')
          const versions=kind==='boxes'?'this.context.pineVersion===6':'(this.context.pineVersion===5||this.context.pineVersion===6)'
          const threshold='e+('+versions+'&&e>0?5:0)'
          contents=contents.replace(liveCount,liveCount.replace('i.length>e','i.length>'+threshold))
        }
        const timeCall='const i=wu(e),r=ye(i,ny,sy),n=r.bars_back??0'
        if(contents.split(timeCall).length!==2)throw Error('Revalidate PineTS time overloads')
        contents=contents.replace(timeCall,'const i=wu(e),r=ye(i,ny,sy),stockTime=this.context.pineTime?.(this.dataField,r);if(stockTime!==undefined)return stockTime;const n=r.bars_back??0')
        // Pine v5 kept the original continuation indentation inside both
        // delimiters. The v6 lexer accepts any indentation within them.
        const wrap='handleNewline(){this.parenDepth===0&&this.bracketDepth===0&&this.braceDepth===0'
        if(contents.split(wrap).length!==2)throw Error('Revalidate PineTS line continuation lexer')
        contents=contents.replace(wrap, String.raw`stockCheckV5LineWrap(){
          const last=this.tokens.at(-1);
          if(last?.line!==this.line)return;
          for(let start=this.pos+1;start<this.source.length;){
            let end=start,width=0;
            while(this.source[end]===" "||this.source[end]==="\t"){
              width+=this.source[end]==="\t"?4:1;
              end++;
            }
            if(this.source[end]==="\n"||this.source.startsWith("//",end)){
              const next=this.source.indexOf("\n",end);
              if(next<0)return;
              start=next+1;
              continue;
            }
            if(end===this.source.length||width%4!==0)return;
            // An invalid break is reported at the end of the preceding
            // physical line. The innermost delimiter controls the message.
            let closed=0,delimiter;
            for(let index=this.tokens.length-1;index>=0;index--){
              const type=this.tokens[index].type;
              if(type===b.RPAREN||type===b.RBRACKET)closed++;
              else if(type===b.LPAREN||type===b.LBRACKET){
                if(closed===0){delimiter=type;break}
                closed--;
              }
            }
            const cause="input 'end of line without line continuation'";
            const message=delimiter===b.LPAREN?"Mismatched "+cause+" expecting ')'":"Syntax error at "+cause;
            const error=Error("第 "+this.line+" 行，第 "+this.column+" 欄："+message);
            error.name="PineTypeError";
            throw error;
          }
        }
        handleNewline(){
          if((this.parenDepth>0||this.bracketDepth>0)&&(this.stockWrapVersion??=Rs(this.source))===5)this.stockCheckV5LineWrap();
          this.parenDepth===0&&this.bracketDepth===0&&this.braceDepth===0`)
        // Inside a triple-quoted string TV keeps a backslash at the physical
        // end of a line as the two characters backslash+n. An ordinary line
        // break in the same literal remains a single line-feed character.
        const multiline='n+=this.readEscape(e);continue}n+=this.advance()}throw new Error(`Unterminated multiline string'
        if(contents.split(multiline).length!==2)throw Error('Revalidate PineTS multiline lexer')
        contents=contents.replace(multiline,'if(this.peek(1)?.charCodeAt(0)===10){this.advance();this.advance();this.line++;this.column=1;n+=String.fromCharCode(92)+"n";continue}'+multiline)
        // Pine v6 changed three color constants. Preserve the v5 RGB values
        // at the same call sites when a v5 script or library is executed.
        const v5Colors:Record<string,string>={red:'#FF5252',teal:'#00897B',yellow:'#FFEB3B'}
        for (const name of 'aqua black blue fuchsia gray green lime maroon navy olive orange purple red silver teal white yellow'.split(' ')) {
          const site=name+'(){return Oe.'+name+'}'
          if (contents.split(site).length!==2) throw Error('Revalidate PineTS color constants')
          const previous=v5Colors[name]?JSON.stringify(v5Colors[name]):'Oe.'+name
          contents=contents.replace(site,name+'(){return this.context.pineVersion===5?'+previous+':pineColorLiteral(Oe.'+name+')}')
        }
        // v6 compares the color bytes without regard to the source spelling.
        const colorLiteral='this.addToken(b.STRING,i)}readNumber(){'
        const parsedString='if(this.match(b.STRING)){const i=this.advance(),r=new Et(i.value);return '
        if (contents.split(colorLiteral).length!==2 || contents.split(parsedString).length!==2) throw Error('Revalidate PineTS color literals')
        contents=contents.replace(colorLiteral,`const version6=this.stockColorVersion6??=(/^[ \\t]*\\/\\/@version[ \\t]*=[ \\t]*6\\b/m.test(this.source));
          this.addToken(b.STRING,version6?pineColorLiteral(i):i);const token=this.tokens.at(-1);
          token._stockColorLiteral=true;token._stockColorSpelling=i;token.startColumn=e}readNumber(){`)
          .replace(parsedString,parsedString.replace(';return ',';r._stockColorLiteral=i._stockColorLiteral===true;r._stockColorSpelling=i._stockColorSpelling;return '))
        const tint='i=di(i)?100:bn(Math.trunc(i),0,100),di(e)&&(e="#000000")'
        const tintByte='const r=Math.round(255*(100-i)/100).toString(16)'
        const gradientStops='const a=hr(n)??[0,0,0,0],o=hr(s)??[0,0,0,0],l=1-bn((e-i)/(r-i),0,1)'
        const rgb='rgb(e,i,r,n){const s=u=>(u=fi(u),di(u)?0:bn(Math.trunc(u),0,255)),[a,o,l]=[s(e),s(i),s(r)];if(n=fi(n),n===void 0)return`rgb(${a}, ${o}, ${l})`;const c=di(n)?100:bn(n,0,100);return`rgba(${a}, ${o}, ${l}, ${(100-c)/100})`}'
        const bindColors='const q=new Qp(this);this.bindContextObject(q,["any","param","new","rgb","from_gradient"'
        const colorInput='function Ty(t){return(...e)=>{const i=Rt(t,e);return xt(t,i)}}'
        if ([tint,tintByte,gradientStops,rgb,bindColors,colorInput].some(site=>contents.split(site).length!==2)) throw Error('Revalidate PineTS calculated colors')
        contents='import { pineColorInput, pineColorLiteral, pineColorOperand, pineRgb, pineV6ColorAlpha, pineV6Gradient, withPineColorPlan } from "stock-pine-colors";\n'+contents
          .replace(tint,'i=di(i)?100:bn(i,0,100),di(e)&&(e="#000000")')
          .replace(tintByte,'const r=(this.context.pineVersion===6?pineV6ColorAlpha(i):Math.round(255*(100-i)/100)).toString(16)')
          .replace(gradientStops,'const a=hr(n)??[0,0,0,0],o=hr(s)??[0,0,0,0],fraction=bn((e-i)/(r-i),0,1);if(this.context.pineVersion===6)return pineV6Gradient(fraction,a,o);const l=1-fraction')
          .replace(rgb,`rgb(e,i,r,n){n=fi(n);const color=pineRgb(fi(e),fi(i),fi(r),n===void 0?0:di(n)?NaN:n,this.context.pineVersion===6);return this.context.pineVersion===5?color.toLowerCase():color}
            _stockTint(shade,opacity,site){site=fi(site);const fold=site===true||this.context.stockColorPlan?.[site]===true;
              if(fold&&di(fi(shade)))return NaN;
              return this.new(shade,fold?Math.trunc(fi(opacity)):opacity)}
            _stockTintAlpha(value,site){value=fi(value);return this.context.stockColorPlan?.[fi(site)]===true?Math.trunc(value):value}
            _stockColorOperand(value,site){site=fi(site);value=fi(value);return site===true||this.context.stockColorPlan?.[site]===true?pineColorOperand(value):value}`)
          .replace(bindColors,bindColors+',"_stockTint","_stockTintAlpha","_stockColorOperand"')
          .replace(colorInput,'function Ty(context){return(...args)=>pineColorInput(xt(context,Rt(context,args)))}')
        // Uninitialized numeric UDT fields are Pine na, including when the
        // field is inspected by str.tostring(), array methods or a library.
        const numericField='if(a>=6&&/(^|\\s)bool$/.test(n[p]??""))'
        if(contents.split(numericField).length!==2)throw Error('Revalidate PineTS UDT field defaults')
        contents=contents.replace(numericField,'if(c[p]===undefined&&/(^|\\s)(int|float)$/.test(n[p]??""))c[p]=NaN;'+numericField)
        // Time and Timeframe need the exchange's HHMM schedule. Pine source
        // sees the session identifier through the same syminfo namespace.
        // The IANA calendar formatter is immutable. Reuse it across intrabars
        // of one exchange while continuing to format each individual instant.
        const calendarFormat='new Intl.DateTimeFormat("en-US",{timeZone:e,year:"numeric",month:"numeric",day:"numeric",hour:"numeric",minute:"numeric",second:"numeric",weekday:"short",hour12:!1})'
        if(contents.split(calendarFormat+'.formatToParts').length!==2)throw Error('Revalidate PineTS zoned calendar formatter')
        contents=`let stockCalendarFormatter,stockCalendarZone;
          function stockZoneFormatter(e){
            if(!stockCalendarFormatter||stockCalendarZone!==e){
              stockCalendarFormatter=${calendarFormat};
              stockCalendarZone=e;
            }
            return stockCalendarFormatter;
          }\n`+contents.replace(calendarFormat+'.formatToParts','stockZoneFormatter(e).formatToParts')
        for(const [site,replacement] of [
          ['ey(o,c,u?.timezone||"UTC",u?.session)','ey(o,c,u?.timezone||"UTC",u?.exchangeHours)'],
          ['change(e){const i=this.resolve(e,"timeframe.change",','change(e,callId){const i=this.resolve(e,"timeframe.change",'],
          [',r=y.from(this.context.data.openTime).get(0),n=y.from(this.context.data.openTime).get(1);if(isNaN(r)||isNaN(n))return!1;const s=this.context.pine?.syminfo,a=s?.timezone||"UTC";return ya(r,i,a,s?.session)!==ya(n,i,a,s?.session)',
            `;
              const ctx=this.context, market=ctx.pine?.syminfo;
              const states=ctx.taState??={};
              const state=states[callId]??={bar:-1,previous:NaN,current:NaN};
              if(state.bar!==ctx.idx){state.previous=state.current;state.bar=ctx.idx}
              const time=y.from(ctx.data.openTime).get(0);
              if(ctx.pine.barstate.isconfirmed)state.current=time;
              if(!Number.isFinite(state.previous)||!Number.isFinite(time))return false;
              const zone=market?.timezone||"UTC", hours=market?.exchangeHours;
              return ya(time,i,zone,hours)!==ya(state.previous,i,zone,hours)`],
        ]) {
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS trading-hour consumers')
          contents=contents.replace(site,replacement)
        }
        // The secondary slice contains its own request expression. Avoid only
        // that call and its ancestors. Unrelated nested requests need their
        // own symbol, timeframe, history and library contexts in dynamic mode.
        for(const [site,replacement] of [
          ['dynamic_requests:!1,behind_chart:!0','dynamic_requests:this.context.pineVersion>=6,behind_chart:!0'],
          ['catch(Me){if(!F)throw Me;return t.cache[fe]={failed:!0}','catch(Me){if(!F||Me?.status!==404)throw Me;return t.cache[fe]={failed:!0}'],
          // Request-param indices are not part of the bare Series object.
          // The builtin fast paths and depth planner must see only offset zero.
          ['t._requestParamSources[r]=e,[n,r]', 't._requestParamSources[r]=i?void 0:e,[n,r]'],
          ['if(a.requestKey===null)a.requestKey=o;',
            't.stockCountFootprint(r,n,s);if(a.requestKey===null)a.requestKey=o;'],
          // Write the captured expression at the source bar index, including
          // when the last bar is executed again during a live tail refresh.
          ['return t.params[r].length===0?t.params[r].push(n):t.params[r][t.params[r].length-1]=n,',
            `if(t.stockCapturesRequest?.(r)){
              t.params[r].length=t.idx+1;
              t.params[r][t.idx]=stockSnapshotRequestValue(n,t);
            }else if(t.params[r].length===0)t.params[r].push(n);
            else t.params[r][t.params[r].length-1]=n;
            return `],
          ['vt=await Lu(t,cr,E)',`const expr=t.stockSecurityRequest(E)??t.stockPriceRequest(E)??Ag(t._requestParamSources?.[E],t);
            vt=await (expr&&expr.kind!=="udt"?globalThis.stockRunDirectSecurity(cr,t,E,expr):Lu(t,cr,E))`],
          ['T=Ag(w,t);','T=t.stockPriceRequest(d)??Ag(w,t);'],
          ['let f;if(n.kind==="series")f=h.map(d=>p[0](d));else if(n.kind==="tuple")f=h.map(d=>p.map(g=>g(d)));',
            `const priceAt=(row,column)=>{const candle=h[row-(n.offsets?.[column]??0)];return candle?p[column](candle):NaN;};
             let f;if(n.kind==="series")f=h.map((_,row)=>priceAt(row,0));
             else if(n.kind==="tuple")f=h.map((_,row)=>p.map((__,column)=>priceAt(row,column)));`],
          ['if(t.isSecondaryContext){const Me=xa(v)','if(t.isSecondaryContext&&!t.canNestRequest(E)){const Me=xa(v)'],
          ['if(t.isSecondaryContext)return Array.isArray(f)?[f.map(O=>new G','if(t.isSecondaryContext&&!t.canNestRequest(d))return Array.isArray(f)?[f.map(O=>new G'],
          ['cr.markAsSecondary(t);let vt','cr.markAsSecondary(t);cr.stockParent=t.stockRun;cr.requestScope=t.childRequestScope(E);let vt'],
          ['Q.markAsSecondary(t);const D=await Lu','Q.markAsSecondary(t);Q.stockParent=t.stockRun;Q.requestScope=t.childRequestScope(d);const D=await Lu'],
        ]) {
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS dynamic request scope against the installed version')
          contents=contents.replace(site,replacement)
        }
        // request.security() replays the script on the requested timeframe in
        // a new secondary context for every calculation. Read one kept from an
        // earlier calculation of this session when it still applies
        // (src/pine-request-reuse.ts), and keep a new one.
        for(const [site,replacement] of [
          ['du(t,"request.security");const cr=new tl(t.source,g,_,L,Yt,Ki);',
            'du(t,"request.security");const stockKept=!L&&!k?globalThis.stockKeptRequest?.(t,fe,E,Yt,Ki):void 0;if(stockKept)stockKept.pineTS.stockParent=t.stockRun;const cr=stockKept?stockKept.pineTS:new tl(t.source,g,_,L,Yt,Ki);'],
          ['vt=await (expr&&expr.kind!=="udt"?globalThis.stockRunDirectSecurity(cr,t,E,expr):Lu(t,cr,E))',
            'vt=stockKept?stockKept.context:await (expr&&expr.kind!=="udt"?globalThis.stockRunDirectSecurity(cr,t,E,expr):Lu(t,cr,E))'],
          ['t.cache[fe]={pineTS:cr,context:vt,dataVersion:t.dataVersion};',
            'if(!stockKept)cr.stockReadEnd=t.source?.stockReadEnd?.();if(!stockKept&&!L&&!k)globalThis.stockKeepRequest?.(t,fe,E,Yt,Ki,cr,vt);t.cache[fe]={pineTS:cr,context:vt,dataVersion:t.dataVersion};'],
        ]) {
          if(contents.split(site).length!==2)throw Error('Revalidate the PineTS secondary context reuse')
          contents=contents.replace(site,()=>replacement)
        }
        // Taiwanese footprint rows only cover price intervals present in the
        // source. Auction wicks and price gaps do not create empty rows.
        for(const [site,replacement] of [
          ['async function kl(t,e,i){const r=t.marketData','async function kl(t,e,i,ticksPerRow){const r=t.marketData'],
          ['t.source.getFootprintData(t.tickerId,t.timeframe,c,o,l)','t.source.getFootprintData(t.tickerId,t.timeframe,c,o,l,ticksPerRow)'],
          ['await kl(t,a,void 0):t.dataVersion>a.loadedVersion&&await kl(t,a,c)',
           'await kl(t,a,void 0,r):t.dataVersion>a.loadedVersion&&await kl(t,a,c,r)'],
          ['const f=p-h+1;if(f>cg)return null;const d=new Array(f)',
            `const info=e.pine?.syminfo;
             const taiwan=["TWSE","TWSE_DLY","TPEX"].includes(info?.prefix);
             const ordered=taiwan?[...c.keys()].sort((left,right)=>left-right):undefined;
             const rowAt=index=>ordered?ordered[index]:h+index;
             const edge=index=>taiwan&&info.pricescale>0&&info.minmove>0
               ? index*a*(1/info.pricescale)*info.minmove : s(index*l);
             const f=ordered?ordered.length:p-h+1;if(f>cg)return null;const d=new Array(f)`],
          ['const O=c.get(h+I)??0,K=u.get(h+I)??0','const O=c.get(rowAt(I))??0,K=u.get(rowAt(I))??0'],
          ['O+Br>=te*g[I-1]','(taiwan?O>te*g[I-1]:O+Br>=te*g[I-1])'],
          ['K+Br>=te*d[I+1]','(taiwan?K>te*d[I+1]:K+Br>=te*d[I+1])'],
          ['X=s((h+I)*l),Ee=s((h+I+1)*l)','X=edge(rowAt(I)),Ee=edge(rowAt(I)+1)'],
          ['const r=ug(i/this._rowSize)-this._firstRowIndex;',
            `if(["TWSE","TWSE_DLY","TPEX"].includes(this._context.pine?.syminfo?.prefix)){
               let left=0,right=this.rowList.length;
               while(left<right){
                 const mid=(left+right)>>>1,row=this.rowList[mid];
                 if(i<row.downPrice)right=mid;
                 else if(i>=row.upPrice)left=mid+1;
                 else return row;
               }
               return NaN;
             }
             const r=ug(i/this._rowSize)-this._firstRowIndex;`],
        ]) {
          if(contents.split(site).length!==2)throw Error('Revalidate Taiwan footprint price rows against the installed PineTS version')
          contents=contents.replace(site,replacement)
        }
        // Use the evaluated symbol and timeframe before resolving chart
        // defaults. Secondary contexts share the root's request inventory.
        for(const [site,replacement] of [
          ['const te=_t(q),H=_t(A),I=', 't.stockCountPriceRequest("security",E,u,m,T,k,F,t.stockRequestCurrency(n.currency),Gi(n.calc_bars_count));if(L===0)return NaN;const te=_t(q),H=_t(A),I='],
          ['if(Cr(v)===Cr(_))return Array.isArray(f)', 't.stockCountPriceRequest("security_lower_tf",d,l,h,fr(n.ignore_invalid_symbol)===!0,g===!0,t.stockRequestCurrency(n.currency),fr(n.calc_bars_count));if(m===0)return Array.isArray(f)?[f.map(()=>new G([],W.float,t))]:new G([],W.float,t);if(Cr(v)===Cr(_))return Array.isArray(f)'],
          ['du(t,"request.security");', ''],
          ['if(du(t,"request.security_lower_tf"),T!==null)', 'if(T!==null)'],
        ]) {
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS unique request count')
          contents=contents.replace(site,replacement)
        }
        // The bundled providers remove session and adjustment modifiers before
        // loading data. The local feed handles the original encoded ticker.
        // An equal timeframe alone doesn't make two sessions or tickers equal.
        for(const [site,replacement] of [
          ['d=ju(u===""?t.tickerId:u)','d=u===""?t.tickerId:u'],
          // Pine exposes the encoded chart ticker as a string. Keep the
          // internal suffix for chart parsing and feed selection.
          ['function tr(t){if(typeof t!="string")return{symbol:t,modifier:null};const e=t.lastIndexOf(";")',
            'function tr(t){if(typeof t!="string")return{symbol:t,modifier:null};t=globalThis.stockInternalTickerID(t);const e=t.lastIndexOf(";")'],
          ['function lc(t){const{modifier:e}=tr(t)', 'function lc(t){t=globalThis.stockInternalTickerID(t);const{modifier:e}=tr(t)'],
          ['function Vu(t,e){const{modifier:i}=tr(t)', 'function Vu(t,e){t=globalThis.stockInternalTickerID(t);const{modifier:i}=tr(t)'],
          ['heikinashi(e){return Vu(this._coerce(e),"heikinashi")}',
            'heikinashi(e){return globalThis.stockNativeTickerID(Vu(this._coerce(e),"heikinashi"))}'],
          ['inherit(e,i){const{base:r,chartType:n}=lc(this._coerce(e)),s=Vi(this._coerce(i)),a=qs(s,Yr(r).modifiers);return n&&n!=="standard"?`${a};${n}`:a}',
            `inherit(...values){
              const args=oc(values,["from_tickerid","symbol"]);
              const {base,chartType}=lc(this._coerce(args.from_tickerid));
              const modifiers=Yr(base).modifiers;
              const ticker=qs(this._coerce(args.symbol),modifiers);
              return chartType&&chartType!=="standard"
                ?globalThis.stockNativeTickerID(ticker+";"+chartType,"descending",!Object.keys(modifiers).length):ticker;
            }`],
          ['return s?`${l};${s}`:l}_applyModifiers(', 'return s?globalThis.stockNativeTickerID(`${l};${s}`,"descending"):l}_applyModifiers('],
          ['return bg.has(i)?{symbol:Yr(t.slice(0,e)).symbol,modifier:i}', 'return (bg.has(i)||/^(linebreak|renko|kagi|pnf)-/.test(i))?{symbol:Yr(t.slice(0,e)).symbol,modifier:i}'],
          ['renko(e,i,r,n,s){return this._coerce(e)}',`renko(...values){
            const a=oc(values,["symbol","style","param","request_wicks","source"]);
            return globalThis.stockRenkoTicker(this._coerce(a.symbol),this._coerce(a.style),Number(this._coerce(a.param)),
                this._coerce(a.request_wicks)==="true",this._coerce(a.source)||"Close");
          }`],
          ['is_renko(){return!1}', 'is_renko(){return this.context?.chartStyle?.startsWith("renko-")??false}'],
          ['kagi(e,i){return this._coerce(e)}',`kagi(...values){
            const a=oc(values,["symbol","reversal","style"]);
            return globalThis.stockKagiTicker(this._coerce(a.symbol),Number(this._coerce(a.reversal??a.param)),this._coerce(a.style)||"Traditional");
          }`],
          ['is_kagi(){return!1}', 'is_kagi(){return this.context?.chartStyle?.startsWith("kagi-")??false}'],
          ['pointfigure(e,i,r,n,s){return this._coerce(e)}',`pointfigure(...values){
            const a=oc(values,["symbol","source","style","param","reversal"]);
            return globalThis.stockPnfTicker(this._coerce(a.symbol),this._coerce(a.source),this._coerce(a.style),Number(this._coerce(a.param)),Number(this._coerce(a.reversal)));
          }`],
          ['is_pnf(){return!1}', 'is_pnf(){return this.context?.chartStyle?.startsWith("pnf-")??false}'],
          ['linebreak(e,i){return this._coerce(e)}',`linebreak(e,i){
            const a=oc([e,i],["symbol","number_of_lines"]);
            return globalThis.stockLinebreakTicker(this._coerce(a.symbol),Number(this._coerce(a.number_of_lines)));
          }`],
          ['is_linebreak(){return!1}', 'is_linebreak(){return this.context?.chartStyle?.startsWith("linebreak-")??false}'],
          ['n.chartStyle=s==="heikinashi"?"heikinashi":"standard"', 'n.chartStyle=s??"standard"'],
          // chart.bg_color and chart.fg_color give the stock page chart's own
          // colours (decided 2026-12-06: the site's palette, not a TradingView
          // user's theme): Vela's dark theme, or its light one when the site
          // shows the light theme (the execution request's chartTheme).
          ['bg_color(){return"#1e293b"}fg_color(){return"#d1d4dc"}',
            'bg_color(){return globalThis.stockChartTheme==="light"?"#ffffff":"#151619"}fg_color(){return globalThis.stockChartTheme==="light"?"#1e293b":"#b2b5be"}'],
          // A sparse feed may have no candle spanning the chart bar. For
          // gaps_off, Pine carries its last published expression until the next
          // source edge. With gaps_on the edge must fall inside the chart bar.
          ['function Al(t,e,i,r,n=!1,s=!1){for(let a=0;a<i.length;a++)if(i[a]<=t&&t<r[a])return n||s||e>=r[a]?a:a-1;return-1}',
            `function Al(t,e,i,r,n=false,s=false,gaps=false){
              const edge=n||s?i:r;let lo=0,hi=edge.length;
              while(lo<hi){const mid=lo+Math.floor((hi-lo)/2);if(n||s?edge[mid]<e:edge[mid]<=e)lo=mid+1;else hi=mid;}
              const index=lo-1;
              if(gaps&&index>=0){
                const stamp=n?i[index]:r[index];
                if(!(n?t<=stamp&&stamp<e:t<stamp&&stamp<=e))return -1;
              }
              return index;
            }`],
          // Two requested periods of warm-up can omit a candle needed by
          // the expression before the first visible chart bar.
          ['Yt=L?void 0:it?it-ce:void 0','Yt=L||t.stockFullSecurityHistory(g,_)?void 0:it?it-ce:void 0'],
          ['c=ju(l===""?t.tickerId:l)','c=l===""?t.tickerId:l'],
          ['I.symbol===p.symbol&&O===f','I.symbol===p.symbol&&O===f&&(!(g?.startsWith("={")||h?.startsWith("={"))||g===h)'],
          // The initial history load uses the last confirmed HTF value.
          // After a live update it can expose the developing candle, including
          // when replaying a past timestamp from a saved live snapshot.
          ['Ee=t.idx===t.length-1&&X>Date.now()', 'Ee=t.dataVersion>0&&t.pine.barstate.isrealtime'],
        ]) {
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS session and chart-type request routing')
          contents=contents.replace(site,replacement)
        }
        // Equal data contexts may share raw candles. Expressions with runtime
        // state still need their own copy of the code preceding the request.
        for(const [site,replacement] of [
          ['if(Cr(q)===Cr(A)&&K){const Me=xa(v);',
            `const stockSameDataset=Cr(q)===Cr(A)&&K;
             if(stockSameDataset&&!L&&t.stockStatelessRequest(E)){const Me=xa(v);`],
          ['if(Cr(v)===Cr(_))return Array.isArray(f)',
            `const stockSameDataset=Cr(v)===Cr(_)&&(u===t.tickerId||u===t.tickerId+";standard"&&t.chartStyle==="standard");
             if(stockSameDataset&&!m&&t.stockStatelessRequest(d))return Array.isArray(f)`],
          ['new tl(t.source,g,_,L,Yt,Ki)',
            'stockSameDataset?new tl(t.stockChartRequestSource(),t.tickerId,t.timeframe,L):new tl(t.source,g,_,L,Yt,Ki)'],
          ['Q=new tl(t.source,u,p,m,O,K)',
            'Q=stockSameDataset?new tl(t.stockChartRequestSource(),t.tickerId,t.timeframe,m):new tl(t.source,u,p,m,O,K)'],
          ['if(T!==null){const O=await Pl(t,u,p,m,T,d);',
            'if(T!==null&&!stockSameDataset){const O=await Pl(t,u,p,m,T,d);'],
          ['gn=Q?Cl(', 'gn=stockSameDataset?t.stockChartRequestIndex(Lr):Q?Cl('],
          ['Tt=Q?Cl(', 'Tt=stockSameDataset?t.stockChartRequestIndex(vt):Q?Cl('],
          // An initial snapshot can already have a developing host candle.
          // Its first historical intrabar still has to be inside the window.
          ['if(gn==-1)return NaN;const ur=Lr.params[E][gn];if(!Q&&T)',
            'if(gn<0||Q&&k&&L!==undefined&&gn===0&&!Ee&&!t.stockChartTick&&await t.stockFirstIntrabarOutsideWindow(g,_,Lr))return NaN;const ur=Lr.params[E]?.[gn]??NaN;if(!stockSameDataset&&!Q&&T)'],
          ['if(Tt==-1)return NaN;const Os=vt.params[E][Tt];if(!Q&&T)',
            'if(Tt<0||Q&&k&&L!==undefined&&Tt===0&&!Ee&&!t.stockChartTick&&await t.stockFirstIntrabarOutsideWindow(g,_,vt))return NaN;const Os=vt.params[E]?.[Tt]??NaN;if(!stockSameDataset&&!Q&&T)'],
        ]) {
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS same-chart request at '+site)
          contents=contents.replace(site,()=>replacement)
        }
        // Pine commits a local call's history only on bars where it executed.
        // The pinned nonNaWindow prepends global source values on its first call,
        // causing a moving average in a late-entered branch to warm up early.
        const initialWindow = 'if(o.lastIdx<0)for(let h=Math.min(t.idx,$_+2*r);h>=1;h--){const p=El(i,h);ri(p)||o.push(p,t.idx-h)}else l.compact(),o.bars?.compact();'
        if (contents.split(initialWindow).length!==2) throw Error('Revalidate the PineTS local window history adapter')
        contents = contents.replace(initialWindow,'if(o.lastIdx>=0){l.compact();o.bars?.compact()}')
        // Keep one consecutive-move sample per execution of this call. Pine
        // retains the count across skipped bars and across pairs touching na.
        const trendState='a=Bu(t,e,()=>({count:0,callIdx:-1,length:NaN}));let o;if(a&&a.prev.callIdx===t.idx-1&&a.prev.length===r){const l=i.get(0),c=i.get(1);o=ri(l)||ri(c)?a.prev.count:s(l,c)?a.prev.count+1:0}else{'
        const trendCommit='return a&&(a.current={count:o,callIdx:t.idx,length:r}),o>=r'
        // barssince advances once per call. A second execution of a bar uses
        // the committed count so it can replace that bar's tentative result.
        const sinceState='{lastIdx:-1,prevLastTrueIndex:null,currentLastTrueIndex:null}'
        const sinceUse='n.prevLastTrueIndex=n.currentLastTrueIndex),n.lastIdx=t.idx);const s=y.from(e).get(0);let a=n.prevLastTrueIndex;return s&&(a=t.idx),n.currentLastTrueIndex=a,a===null?NaN:t.idx-a'
        for(const [site,replacement] of [
          [trendState,'a=Bu(t,e,()=>({count:0,callIdx:-1,value:NaN}));let o;if(a){const l=i.get(0),c=a.prev.value;o=ri(l)||ri(c)?a.prev.count:s(l,c)?a.prev.count+1:0}else{'],
          [trendCommit,'return a&&(a.current={count:o,callIdx:t.idx,value:i.get(0)}),o>=r'],
          [sinceState,'{lastIdx:-1,prevCount:NaN,currentCount:NaN}'],
          [sinceUse,'n.prevCount=n.currentCount),n.lastIdx=t.idx);const s=y.from(e).get(0);return n.currentCount=s?0:n.prevCount+1'],
        ]){
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS local trend and event history')
          contents=contents.replace(site,()=>replacement)
        }
        for(const [name,sourceSlot,read,symbol,timeframe,expression] of [
          ['security','Me','Gi','g','_','E'],['security_lower_tf','O','fr','u','p','d'],
        ]){
          const site='(()=>{const '+sourceSlot+'='+read+'(n.calc_bars_count);return typeof '+sourceSlot+'=="number"&&'+sourceSlot+'>0?Math.min('+sourceSlot+',mu):void 0})()'
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS history depth for '+name)
          const planned='t.stockRequestDepth('+symbol+','+timeframe+','+read+'(n.calc_bars_count),mu,"'+name+'",'+expression+')'
          contents=contents.replace(site,()=>'(t.isSecondaryContext&&!t.canNestRequest('+expression+')?'+site+':'+planned+')')
        }
        contents=adaptPineDirection(adaptPineRollback(adaptPineRealtime(adaptPineCollections(adaptPineExecution(adaptTickRequests(adaptPineBroker(contents)))))))
        // The quote currency is part of the requested ticker and cache key.
        // Each secondary path receives its converted candles before evaluation.
        for(const [site,replacement] of [
          ['g=d,m=a instanceof y','g=t.stockRequestTicker(d,Gi(n.currency)),m=a instanceof y'],
          ['u=c,h=a instanceof y','u=t.stockRequestTicker(c,fr(n.currency)),h=a instanceof y'],
          ['new tl(t.source,g,_,L,Yt,Ki)','new tl(t.stockPriceSource(g),g,_,L,Yt,Ki)'],
          ['new tl(t.source,u,p,stockLower?(m??mu):m,O,K)','new tl(t.stockPriceSource(u),u,p,stockLower?(m??mu):m,O,K)'],
          ['l=new tl(t.source,e,i,r,a,o)','l=new tl(t.stockPriceSource(e),e,i,r,a,o)'],
          ...['Lr','vt'].map(secondary=>{
            const edge='Al(D,X,'+secondary+'.data.openTime.data,'+secondary+'.data.closeTime.data,k,Ee)'
            const gaps='t.stockMergeGaps(g,T)'
            return [edge,'(t.stockPriceSpanIndex('+secondary+',k,'+gaps+')??(k&&!Ee?t.stockCalendarLookahead('+secondary+','+gaps+'):undefined)??'+edge.replace(',Ee)',',Ee,'+gaps+')')+')']
          }),
        ]){
          if(contents.split(site).length!==2)throw Error('Revalidate PineTS requested price currency at '+site)
          contents=contents.replace(site,()=>replacement)
        }
        return {contents,loader:'js'}
      })
    }}]})
  return result.outputFiles[0].contents
}

/** The Pine Screener's host for the server (src/pine-screen-host.ts): Node
 *  runs it next to pine-runtime.js, with the stock page's data reads. */
export async function screenHostBundle() {
  const result = await build({entryPoints:[join(root,'src/pine-screen-host.ts')], bundle:true,
    format:'cjs', platform:'node', target:'node22', minify:true, write:false, legalComments:'inline'})
  return result.outputFiles[0].contents
}

/** The Pine script notification's reading of the texts a script can draw
 *  (src/pine-markers-addon.ts). The host appends it to pine-runtime.js in its
 *  own worker thread, so the worker bundle and its hash are not changed. */
export async function markersAddonBundle() {
  const result = await build({entryPoints:[join(root,'src/pine-markers-addon.ts')], bundle:true,
    format:'iife', platform:'neutral', target:'es2022', minify:true, write:false, legalComments:'inline'})
  return result.outputFiles[0].contents
}

/** The stock page's worker with the Rust engine (src/pine-rust-worker.ts). Its
 *  module, pine-engine.wasm, is built by pine-rs/tools/build-wasm.mjs: the file
 *  PINE_ENGINE_WASM names. A site without it calculates with the engine above. */
export async function rustWorkerBundle() {
  const result = await build({entryPoints:[join(root,'src/pine-rust-worker.ts')], bundle:true,
    format:'iife', platform:'browser', target:'es2022', minify:true, write:false, legalComments:'inline'})
  return result.outputFiles[0].contents
}

/** Both servers deliver a self-contained worker. Its opaque origin cannot import chunks. */
export function pineWorkerAssets(): Plugin {
  const files = new Map<string, string | Uint8Array>()
  let serving = false, enabled = false
  const prepare = async () => {
    files.set('pine-sandbox.html', frame)
    files.set('pine-runtime.js', await workerBundle())
    if (process.env.PINE_ENGINE_WASM) {
      files.set('pine-rust-worker.js', await rustWorkerBundle())
      files.set('pine-engine.wasm', await readFile(process.env.PINE_ENGINE_WASM))
    }
    files.set('pine-screen-host.cjs', await screenHostBundle())
    files.set('pine-markers-addon.js', await markersAddonBundle())
    for (const [name, pkg] of Object.entries(licenses))
      files.set('pine-licenses/' + name + '.txt', await readFile(join(root,'node_modules',pkg,'LICENSE')))
  }
  return {
    name:'stock-pine-worker',
    configResolved(config) {
      serving=config.command==='serve'
      enabled=serving||['pine-preview','pine-release','production'].includes(config.mode)
    },
    async buildStart() {
      if(!enabled){
        // The server runs the engine though the pages do not: its licences
        // are still the site's to show (see pineServerOffer).
        if(!serving&&process.env.PINE_SERVER_OFFER==='1')for(const [name,pkg] of Object.entries(licenses))
          this.emitFile({type:'asset',fileName:'pine-licenses/'+name+'.txt',source:await readFile(join(root,'node_modules',pkg,'LICENSE'))})
        return
      }
      await prepare()
      if (serving) return
      for (const [fileName, source] of files) this.emitFile({type:'asset',fileName,source})
    },
    configureServer(server) {
      server.middlewares.use(async (req,res,next) => {
        const path = req.url?.split('?')[0].slice(1) ?? ''
        if (!files.has(path)) return next()
        res.setHeader('Content-Type',path.endsWith('.js')?'application/javascript':path.endsWith('.html')?'text/html':path.endsWith('.wasm')?'application/wasm':'text/plain')
        res.end(files.get(path))
      })
      server.watcher.on('change', async path => {
        if (/[\\/]pine-(?:worker|legacy|runtime|realtime|declaration|request|seed|periods|tickers|unused|booleans|name-resolution)[^/\\]*\.ts$/.test(path)) {
          try {
            files.set('pine-runtime.js',await workerBundle())
            server.ws.send({type:'full-reload'})
          } catch(error) {server.config.logger.error(String(error))}
        }
      })
    }
  }
}
