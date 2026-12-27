// The chart supplies complete snapshots in order. Consume them from the
// browser worker notifications instead of polling a provider's mutable tail.
export function adaptVelaRealtime(upstream:string) {
  const start=upstream.indexOf('function openLiveStream(opts) {')
  const end=upstream.indexOf('\nasync function lookupStockInfo(',start)
  if(start<0||end<0)throw Error('Revalidate Vela PineTS live chart execution')
  const change='if (started) stream?.markDirty();'
  if(upstream.split(change).length!==2)throw Error('Revalidate Vela PineTS live update dispatch')
  return upstream.slice(0,start)+`function openLiveStream(opts) {
    ensurePineTablePatch();
    ensurePineMarkerPatch();
    const ind = indicatorFor(opts.cache, opts.token.source, opts.inputs, opts.props ?? {});
    let bars = opts.bars(), range = opts.visibleRange;
    let stopped = false, context = null, provider, pine;
    let work = Promise.resolve();
    function publish(){
      if(stopped || !declarationExecuted(context))return;
      const warnings = context.warnings.splice(0);
      const alerts = context.alerts.splice(0);
      opts.onModel(pineCtxToModel(context, opts.token.instanceId, opts.prepared, opts.inputs,
        opts.props ?? {}, bars[0]?.time, opts.alignPlots));
      for(const warning of warnings)opts.onWarning?.(mapWarning(warning));
      for(const alert of alerts)opts.onAlert?.(mapAlert(alert));
    }
    function enqueue(run){
      work = work.then(()=>{if(!stopped)return run()}).catch(error=>{
        if(stopped)return;
        stopped=true;
        opts.onError?.(error instanceof Error ? error : new Error(String(error)));
      });
    }
    async function reload(){
      if(!bars.length)return;
      const market=opts.market();
      provider=makeLiveProvider(()=>bars,opts.market,opts.fetchSeries,opts.footprints);
      provider.stockLiveChart=true;
      if(ind.getDeclarationType()==="strategy"){
        provider.stockLiveStrategy={
          everyTick:ind.prop.calc_on_every_tick===true,
          onFill:ind.prop.calc_on_order_fills===true,
        };
      }
      pine=new PineTS(provider,chartTickerOf(market),market.timeframe,bars.length);
      if(opts.token.libraries)pine.setImportResolver(linkerFor(opts.token.libraries));
      if(range)pine.setVisibleRange(range.left,range.right);
      context=await pine.run(ind);
      publish();
    }
    enqueue(reload);
    return {
      stop:()=>{
        stopped=true;
        if(pine)pine.stockStopped=true;
        globalThis.stockDropPineLogs?.();
      },
      markDirty:(secondary=false)=>{
        const next=opts.bars();
        enqueue(async()=>{
          bars=next;
          if(!context)return reload();
          provider.markDirty();
          if(await pine.stockApplyChartUpdate(context,secondary)==="reload")return reload();
          publish();
        });
      },
      setVisibleRange:(left,right)=>{
        range={left,right};
        enqueue(async()=>{
          if(!pine)return;
          pine.setVisibleRange(left,right);
          if(pine.usesVisibleRange())await reload();
        });
      },
      lastCtx:()=>context,
    };
  }
`+upstream.slice(end).replace(change,'if (started) stream?.markDirty(reason === "secondary");')
}

export function adaptPineRealtime(upstream:string) {
  const sites=[
    // Position, orders and realized trades persist across script rollback.
    ['_restoreVarState(e,i){if(!i)return;', '_restoreVarState(e,i,keepBroker=false){if(!i)return;'],
    ['ox(e.strategy,i.strategy)}_initializeContext', 'if(!keepBroker)ox(e.strategy,i.strategy)}_initializeContext'],
    ['_popLastBar(e){if(Array.isArray(e.result))',
      '_popLastBar(e){if(e.stockSkippedChartBar)e.stockSkippedChartBar=false;else if(Array.isArray(e.result))'],
    // These are the eligibility checks in processPendingOrders() and the
    // market-exit phase of processExitOrders(). A queued order becomes eligible
    // on the next price update, even if the candle's bar_index has not advanced.
    ['m.status!=="pending"||m.bar>=t.idx||m.type==="market"',
      'm.status!=="pending"||!stockOrderIsReady(t,m)||m.type==="market"'],
    ['e&&m._deferredPastExits!==t.idx||m.bar>=t.idx',
      'e&&m._deferredPastExits!==t.idx||!stockOrderIsReady(t,m)'],
    ['&&(T.category??"entry")!=="exit"&&T.bar<t.idx&&',
      '&&(T.category??"entry")!=="exit"&&stockOrderIsReady(t,T)&&'],
    ['T.stop!==void 0&&T.bar<t.idx&&(T.category??"entry")!=="exit"',
      'T.stop!==void 0&&stockOrderIsReady(t,T)&&(T.category??"entry")!=="exit"'],
    ['if(e==="open"||_.bar>=t.idx)continue', 'if(e==="open"||!stockOrderIsReady(t,_))continue'],
    ['fe.type==="market"&&fe.bar<t.idx', 'fe.type==="market"&&stockOrderIsReady(t,fe)'],
    // The pinned broker lacks the historical tick-feed execution mode.
    ['function sx(t,e){const i={title:', `function sx(t,e){
      if((t._propOverrides?.calc_on_every_history_tick??e.calc_on_every_history_tick)===true)
        throw Error("本站尚未實作 calc_on_every_history_tick=true 的每個歷史 tick 執行：本站未收錄歷史逐筆成交");
      const i={title:`],
    // With the bar magnifier a bar's price path runs through its lower
    // timeframe bars, so the close is the path's last point instead of the
    // fourth one of open, high, low and close.
    ['async _processBarWithOrderFills(e,i,r){', 'async _processBarWithOrderFills(e,i,r,stockPath){'],
    ['u=ni(o.open,o.high,o.low,o.close);', 'u=stockPath??ni(o.open,o.high,o.low,o.close);'],
    ['s=t._fillOnVertex??(r===0||r===3)', 's=t._fillOnVertex??(r===0||r===stockPathEnd(t))'],
    ['(t._pathAt??0)>0&&(t._pathAt??0)<3', '(t._pathAt??0)>0&&(t._pathAt??0)<stockPathEnd(t)'],
    ['function Hb(t,e,i,r,n){let s=t._pathAt??3;', 'function Hb(t,e,i,r,n){let s=t._pathAt??stockPathEnd(t);'],
    ['n&&Na(t,s,a,s._obsFrom??-.5,3,!0),s._obsFrom=3',
      'n&&Na(t,s,a,s._obsFrom??-.5,stockPathEnd(t),!0),s._obsFrom=stockPathEnd(t)'],
    ['n&&Na(t,s,s._dir??Math.sign(e.position_size),s._obsFrom??-.5,3,!0),s._obsFrom=3',
      'n&&Na(t,s,s._dir??Math.sign(e.position_size),s._obsFrom??-.5,stockPathEnd(t),!0),s._obsFrom=stockPathEnd(t)'],
    // A regular close order waits for a later price update. The declaration
    // option can fill on an actual close, while immediately=true uses this tick.
    ['function Ob(t){const e=t.strategy;', 'function Ob(t,intrabarPrice){const e=t.strategy;'],
    ['const i=e.config.process_orders_on_close===!0,r=y.from(t.data.close).get(0)',
      'const i=intrabarPrice===undefined&&e.config.process_orders_on_close===!0&&(!t.source?.stockLiveStrategy||t.pine.barstate.isconfirmed),r=intrabarPrice??y.from(t.data.close).get(0)'],
    // Historical fill callbacks read the completed OHLC. Immediate exits
    // submitted by the callback still fill at the simulated price of that tick.
    ['let h=null;for(let p=0;p<u.length;p++){const f=p===0?u[0]:u[p-1],d=u[p];',
      'let h=null,recalcAfterImmediate=false;for(let p=0;p<u.length;p++){const f=p===0?u[0]:u[p-1],d=u[p];'],
    ['e._excSeg=p===0?{offset:0,scale:0}:{offset:p-1,scale:1/3},zl(e),e._excSeg=void 0;',
      'const segment=p===0?{offset:0,scale:0}:{offset:p-1,scale:1/3};e._excSeg=segment;zl(e);e._excSeg=void 0;'],
    ['if(p===u.length-1||(n._fillCount??0)===g)continue;',
      'const needsExecution=recalcAfterImmediate||(n._fillCount??0)!==g;recalcAfterImmediate=false;if(p===u.length-1||!needsExecution)continue;'],
    ['e._fillPointPrice=void 0;for(const v of n.pending_orders)!_.has(v)',
      `e._fillPointPrice=void 0;
      if(n.pending_orders.some(order=>order.bar===e.idx&&order.status==="pending"&&order.immediately===true)){
        const before=n._fillCount??0;
        e._excSeg=segment;
        try{Ob(e,d)}finally{e._excSeg=undefined}
        recalcAfterImmediate=(n._fillCount??0)!==before;
      }
      for(const v of n.pending_orders)!_.has(v)`],
    ['for(let a=r;a<n;a++){if(e.idx=a,e._execTick=',
      `e.stockRun=this;for(let a=r;a<n;a++){if(stockHasStopped(this))throw Error("Pine 執行已停止");e.idx=a,e._execTick=`],
    ['e.data.bar_index.data.push(a),e.strategy){const c=this._snapBarForBroker(e);rh(e),qb(e),Qb(e),e.strategy.config?.calc_on_order_fills?await this._processBarWithOrderFills(e,i,c):zl(e),ex(e),c&&this._restoreRawBar(e,c)}const o=await i(e);',
      `e.data.bar_index.data.push(a);
      const liveStrategy=!e.isSecondaryContext&&e.source?.stockLiveStrategy;
      const liveTick=liveStrategy&&e.stockChartTick;
      const previousFills=e.strategy?._fillCount??0;
      if(e.strategy){
        const snapped=this._snapBarForBroker(e);
        if(liveTick){
          // A requested series can wake the script without a new price
          // entering the broker emulator's primary chart.
          if(!e.stockChartTick.secondary)this.stockProcessBrokerTick(e);
        }
        else{
          rh(e);qb(e);Qb(e);
          const stockPath=await this.stockMagnifiedPath(e,a);
          if(stockPath)e._exc.path=stockPath;
          if(e.strategy.config?.calc_on_order_fills)await this._processBarWithOrderFills(e,i,snapped,stockPath);
          else if(stockPath)this.stockProcessMagnifiedBar(e,stockPath);
          else zl(e);
        }
        ex(e);
        if(snapped)this._restoreRawBar(e,snapped);
      }
      // A fill during price processing can trigger an execution for a strategy
      // that otherwise only runs at the close. A closing order processed after
      // the script does not schedule a second run of that closed bar.
      const recalculate=liveTick&&liveStrategy.onFill&&(e.strategy?._fillCount??0)>previousFills;
      if(liveStrategy&&!liveStrategy.everyTick&&!(e.stockChartTick?.confirmed??!this.data[a].forming)&&!recalculate){
        e.stockSkippedChartBar=true;
        continue;
      }
      const o=await i(e);`],
    ['return a-s>1?(await this._executeIterations(n,r.fn,s,a-1),n._varSnapshot=this._snapshotVarState(n),await this._executeIterations(n,r.fn,a-1,a)):await this._executeIterations(n,r.fn,s,a),n',
      `if(a>s){
        if(a-s>1)await this._executeIterations(n,r.fn,s,a-1);
        n._varSnapshot=this._snapshotVarState(n);
        await this._executeIterations(n,r.fn,a-1,a);
      }return n`],
    ['async updateTail(e){if(this.data.length===0||Array.isArray(this.source))return!1;',
      `// The bar magnifier reads the chart symbol's lower timeframe bars once
      // and fills orders along their prices. Bars without them, or whose lower
      // timeframe bars miss the chart bar's high or low, keep the usual path.
      async stockMagnifiedPath(context,index){
        if(context.isSecondaryContext||context.strategy?.config?.use_bar_magnifier!==true)return;
        if(this.stockIntrabars===undefined){
          this.stockIntrabars=null;
          const lower=stockMagnifierTimeframe(this.timeframe);
          if(lower&&!Array.isArray(this.source)&&this.data.length){
            const first=this.data[0],last=this.data[this.data.length-1];
            try{
              const rows=await this.source.getMarketData(this.tickerId,lower,undefined,first.openTime,last.closeTime??last.openTime);
              this.stockIntrabars=stockGroupIntrabars(this.data,rows??[]);
            }catch{
              // Without lower timeframe data each bar keeps the usual path.
            }
          }
        }
        const rows=this.stockIntrabars?.get(index);
        if(!rows)return;
        const read=key=>y.from(context.data[key]).get(0);
        const mintick=this._fillsOnTickGrid?context.pine?.syminfo?.mintick:undefined;
        return stockIntrabarPath({open:read("open"),high:read("high"),low:read("low"),close:read("close")},rows,mintick);
      }
      // As with calc_on_order_fills, each leg of the path is processed in turn,
      // without executing the script between them.
      stockProcessMagnifiedBar(context,path){
        const read=key=>y.from(context.data[key]).get(0);
        const bar={open:read("open"),high:read("high"),low:read("low"),close:read("close")};
        try{
          for(let p=0;p<path.length;p++){
            const from=p===0?path[0]:path[p-1],to=path[p];
            this._setBar(context,{open:from,high:Math.max(from,to),low:Math.min(from,to),close:to});
            context._excSeg=p===0?{offset:0,scale:0}:{offset:p-1,scale:1/3};
            zl(context);
            context._excSeg=void 0;
            for(const trade of context.strategy.opentrades)if(trade._intrabarEntry?.bar===context.idx)trade._intrabarEntry=void 0;
          }
        }finally{
          context._excSeg=void 0;
          this._setBar(context,bar);
        }
      }
      stockProcessBrokerTick(context){
        const read=key=>y.from(context.data[key]).get(0);
        const bar={open:read("open"),high:read("high"),low:read("low"),close:read("close")};
        const price=bar[context.stockChartTick.priceField];
        const lastPrice=context.stockChartTick.isNew?price:bar.close;
        this._setBar(context,{open:price,high:Math.max(price,lastPrice),low:Math.min(price,lastPrice),close:lastPrice});
        context.stockBrokerTick=true;
        try{
          rh(context);qb(context);Qb(context);zl(context);
        }finally{
          context.stockBrokerTick=false;
          this._setBar(context,bar);
        }
      }
      async stockExecuteChartTick(context,index,isNew,confirmed,secondary=false,priceField=isNew?"open":"close"){
        context.stockChartTick={isNew,confirmed,secondary,priceField};
        try{await this._executeIterations(context,this._transpiledCode,index,index+1)}
        finally{context.stockChartTick=undefined}
      }
      async stockApplyChartUpdate(context,secondary){
        const previousIndex=this.data.length-1;
        if(previousIndex<0)return "reload";
        const previous=this.data[previousIndex];
        const {newCandles,updatedLastCandle}=await this._updateMarketData();
        if(!newCandles&&!updatedLastCandle)return;
        if(updatedLastCandle&&!previous.forming)return "reload";
        context.dataVersion=(context.dataVersion||0)+1;
        context.length=this.data.length;
        if(previous.forming){
          const replacement=this.data[previousIndex];
          const confirmed=!replacement.forming||newCandles>0;
          const onlySecondary=secondary&&!confirmed&&
            ["open","high","low","close","volume","closeTime","lastTrade","atSessionClose","availableAt"]
              .every(field=>Object.is(previous[field],replacement[field]));
          let priceField="close";
          if(!confirmed){
            // A forming bar can contain a new extreme before the last print.
            // A pending market order can fill there while Pine sees the full snapshot.
            const newHigh=replacement.high>previous.high;
            const newLow=replacement.low<previous.low;
            if(newHigh!==newLow)priceField=newHigh?"high":"low";
          }
          if(confirmed&&replacement.forming)this.data[previousIndex]={...replacement,forming:false};
          this._restoreVarState(context,context._varSnapshot,!!context.source?.stockLiveStrategy);
          this._popLastBar(context);
          context.rollbackDrawings(previousIndex);
          await this.stockExecuteChartTick(context,previousIndex,false,confirmed,onlySecondary,priceField);
        }
        // A bar that arrives after the chart went live is a real-time bar, even
        // when its first update already closes it: TradingView's delayed TWSE
        // feed delivers each minute that way (new, confirmed and real-time in
        // one execution; testdata/pine-tv-taiwan-v6-realtime-20261208.json).
        for(let index=previousIndex+1;index<this.data.length;index++){
          context._varSnapshot=this._snapshotVarState(context);
          await this.stockExecuteChartTick(context,index,true,!this.data[index].forming);
        }
      }
      async updateTail(e){if(this.data.length===0||Array.isArray(this.source))return!1;`],
  ]
  for(const [site,replacement] of sites){
    if(upstream.split(site).length!==2)throw Error('Revalidate PineTS chart update at '+site)
    upstream=upstream.replace(site,()=>replacement)
  }
  return `// Nobody waits for what this run comes to, nor for a request of it.
  function stockHasStopped(run){
    for(;run;run=run.stockParent)if(run.stockStopped)return true;
    return false;
  }
  function stockOrderIsReady(context,order){
    return order.bar<context.idx || context.stockBrokerTick===true;
  }
  // The position of the bar's close on its price path.
  function stockPathEnd(context){
    const path=context._exc?.bar===context.idx?context._exc.path:undefined;
    return path?path.length-1:3;
  }
  // The site holds minute bars and daily bars: weekly and monthly charts read
  // daily bars, daily and multi-minute charts read one-minute bars.
  function stockMagnifierTimeframe(timeframe){
    const tf=String(timeframe).toUpperCase(), period=/^\\d*([DWM])$/.exec(tf);
    if(period)return period[1]==="D"?"1":"D";
    const minutes=/^\\d+$/.test(tf)?Number(tf):NaN;
    return minutes>1?"1":undefined;
  }
  // Like TradingView, read at most 200,000 lower timeframe bars, the latest.
  function stockGroupIntrabars(bars,rows){
    const sorted=rows.filter(row=>Number.isFinite(row?.openTime)&&[row.open,row.high,row.low,row.close].every(Number.isFinite))
      .sort((a,b)=>a.openTime-b.openTime).slice(-200000);
    const groups=new Map();
    let next=0;
    for(let index=0;index<bars.length;index++){
      const start=bars[index].openTime,end=bars[index+1]?.openTime??Infinity,list=[];
      while(next<sorted.length&&sorted[next].openTime<start)next++;
      while(next<sorted.length&&sorted[next].openTime<end)list.push(sorted[next++]);
      if(list.length)groups.set(index,list);
    }
    return groups;
  }
  // Each lower timeframe bar moves like a chart bar: open, the nearer
  // extreme, the other one, close. Prices passed on the way between two
  // turning points are dropped. The path starts at the chart bar's open and
  // ends at its close, and must reach its high and low.
  function stockIntrabarPath(bar,rows,mintick){
    const points=[bar.open];
    for(const row of rows)for(const price of ni(row.open,row.high,row.low,row.close))
      points.push(mintick>0?Ri(price,mintick):price);
    points.push(bar.close);
    if(Math.max(...points)!==bar.high||Math.min(...points)!==bar.low)return;
    const path=[];
    for(const price of points){
      const last=path.length-1;
      if(last>=0&&path[last]===price)continue;
      if(last>=1&&(path[last]-path[last-1])*(price-path[last])>0)path[last]=price;
      else path.push(price);
    }
    return path.length>1?path:undefined;
  }\n`+upstream
}
