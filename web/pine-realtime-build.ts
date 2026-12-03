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
      stop:()=>{stopped=true},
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
      if((t._propOverrides?.use_bar_magnifier??e.use_bar_magnifier)===true)
        throw Error("本站尚未實作 use_bar_magnifier=true 的低週期成交模擬：本站未收錄歷史逐筆成交，官方分鐘 K 只涵蓋部分商品與期間");
      if((t._propOverrides?.calc_on_every_history_tick??e.calc_on_every_history_tick)===true)
        throw Error("本站尚未實作 calc_on_every_history_tick=true 的每個歷史 tick 執行：本站未收錄歷史逐筆成交");
      const i={title:`],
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
      'for(let a=r;a<n;a++){e.idx=a,e._execTick='],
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
          if(e.strategy.config?.calc_on_order_fills)await this._processBarWithOrderFills(e,i,snapped);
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
      `stockProcessBrokerTick(context){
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
        for(let index=previousIndex+1;index<this.data.length;index++){
          context._varSnapshot=this._snapshotVarState(context);
          if(this.data[index].forming)await this.stockExecuteChartTick(context,index,true,false);
          else await this._executeIterations(context,this._transpiledCode,index,index+1);
        }
      }
      async updateTail(e){if(this.data.length===0||Array.isArray(this.source))return!1;`],
  ]
  for(const [site,replacement] of sites){
    if(upstream.split(site).length!==2)throw Error('Revalidate PineTS chart update at '+site)
    upstream=upstream.replace(site,()=>replacement)
  }
  return `function stockOrderIsReady(context,order){
    return order.bar<context.idx || context.stockBrokerTick===true;
  }\n`+upstream
}
