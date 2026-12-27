// The pinned distribution ships transpiled JS and source maps. Validate the
// time-based and tick intrabar hook sites on every upgrade.
export function adaptTickRequests(source:string) {
  const scalar=(secondary:string)=>`A.unit==="T"?(()=>{const [from,to]=t.stockTickRange(${secondary}.marketData,g);return to===from?-1:k&&!t.marketData[t.idx]?.forming?from:to-1})():`
  const end='(t.marketData?.length>0?t.marketData[t.marketData.length-1].closeTime:0)||t.eDate||Date.now()'
  for(const [site,replacement] of [
    // The last chart index and time are series. Each bar commits the right
    // edge visible when it executed, including in a requested context.
    ['bar_index:new y([])}),J(this,"indicator")',
     'bar_index:new y([]),last_bar_index:new y([]),last_bar_time:new y([])}),J(this,"indicator")'],
    ['get last_bar_index(){const A=p.marketData;return Array.isArray(A)&&A.length>0?A.length-1:p.data.close.length-1}',
     'get last_bar_index(){return p.data.last_bar_index}'],
    ['get last_bar_time(){const A=p.marketData;return Array.isArray(A)&&A.length>0?A[A.length-1].openTime:p.data.openTime.get(0)}',
     'get last_bar_time(){return p.data.last_bar_time}'],
    ['e.data.closeTime.data.push(this.closeTime[a]),e.data.bar_index.data.push(a)',
     'e.data.closeTime.data.push(this.closeTime[a]),e.data.last_bar_index.data.push(e.marketData.length-1),e.data.last_bar_time.data.push(e.marketData.at(-1)?.openTime??NaN),e.data.bar_index.data.push(a)'],
    ...['a','e'].map(ctx=>[ctx+'.data.bar_index.data.pop()',
      ctx+'.data.bar_index.data.pop(),'+ctx+'.data.last_bar_index.data.pop(),'+ctx+'.data.last_bar_time.data.pop()']),
    // Taiwan candles and trade prints have no aggressor classification.
    // Keep a series of missing values, including its history references.
    ['get bid(){return NaN},get time_tradingday()', 'get bid(){return NaN},aggressor_side:new y([]),get time_tradingday()'],
    // Preserve history for direct subscripts as well as reads in secondary contexts.
    ['get time_tradingday(){const A=y.from(p.data.closeTime).get(0);if(isNaN(A))return NaN;const te=p.pine?.syminfo?.timezone||"UTC",H=Bi(A,te);return Date.UTC(H.year,H.month-1,H.day,0,0,0)}',
     `get time_tradingday(){
        const closes=p.data.closeTime, zone=p.pine?.syminfo?.timezone||"UTC";
        let cache=p.stockTradingDays;
        if(!cache||cache.source!==closes||cache.zone!==zone){
          cache=p.stockTradingDays={source:closes,zone,days:[]};
        }
        for(let i=cache.days.length;i<closes.data.length;i++){
          const stamp=closes.data[i];
          const date=Number.isFinite(stamp)?Bi(stamp,zone):null;
          cache.days.push(date?Date.UTC(date.year,date.month-1,date.day):NaN);
        }
        return new y(cache.days,closes.offset)
      }`],
    ...['a','e'].map(ctx=>{
      const pop=ctx+'.data.closeTime&&'+ctx+'.data.closeTime.data.pop()'
      return [pop,pop+',('+ctx+'.stockTradingDays&&('+ctx+'.stockTradingDays.days.length=Math.min('+ctx+'.stockTradingDays.days.length,'+ctx+'.data.closeTime.data.length)))']
    }),
    ['"timenow","ask","bid","inputs"', '"timenow","ask","bid","aggressor_side","aggressor","inputs"'],
    ['const lu={order:si,currency:Ja,','const lu={aggressor:Object.freeze({buy:1,sell:2}),order:si,currency:Ja,'],
    ['lr("series","int",["bar_index",','lr("const","int",["aggressor.buy","aggressor.sell"]);lr("series","int",["aggressor_side","time_tradingday","last_bar_time","bar_index",'],
    ['const nE=new Set(["bar_index",','const nE=new Set(["aggressor_side","time_tradingday","last_bar_time","bar_index",'],
    ['hlcc4:"float",bar_index:"int",','hlcc4:"float",aggressor_side:"int",time_tradingday:"int",last_bar_time:"int",bar_index:"int",'],
    ['case"S":case"s":s={unit:"S",multiplier:n};break;', 'case"T":s=[1,10,100,1000].includes(n)?{unit:"T",multiplier:n}:null;break;case"S":case"s":s={unit:"S",multiplier:n};break;'],
    ['function Cr(t,e=!1){return', 'function stockRequestRank(tf){return tf.unit==="T"?tf.multiplier-1001:_t(tf)}function Cr(t,e=!1){if(t.unit==="T")return t.multiplier+"T";return'],
    ['get isticks(){return!1}', 'get isticks(){return this.chart?.unit==="T"}'],
    ['function _t(t){switch(t.unit){','function _t(t){switch(t.unit){case"T":return NaN;'],
    ['const c=s[l];c.openTime===n?(this._replaceCandle(r,c),a=!0):c.openTime>n&&(this._appendCandle(c),o++)',
     `const c=s[l];const previous=this.data[r];const delta=c.openTime-n||(c.firstTrade??0)-(previous.firstTrade??0)||(c.syntheticIndex??0)-(previous.syntheticIndex??0);
      if(delta===0){
        const sameClosedBar=previous.forming===false&&c.forming===false&&
          ["open","high","low","close","volume","closeTime","lastTrade","atSessionClose","availableAt"].every(field=>Object.is(previous[field],c[field]));
        if(!sameClosedBar){this._replaceCandle(r,c);a=true}
      }else if(delta>0){this._appendCandle(c);o++}`],
    ['const E=_t(_);if(_t(v)>E)','const E=stockRequestRank(_);if(stockRequestRank(v)>E)'],
    ['const Q=te>H,D=', 'const Q=stockRequestRank(q)>stockRequestRank(A),D='],
    ['2*H*1e3','2*(H||0)*1e3'],
    ['function Cl(t,e,i,r,n=!1,s,a=!1){for(let o=i.length-1;o>=0;o--){if(r[o]<=e&&i[o]>=t){if(n){let l=o;for(;l>0&&i[l-1]>=t;)l--;return l}return o}if(r[o]<t)break}return-1}',
     `function Cl(open,close,opens,closes,lookahead,gaps,realtime,previous,calendarFirst){
        // With the default merge options, a live request can see the latest
        // source bar even when its scheduled close is past the parent close.
        if(realtime&&!lookahead&&!gaps)return stockTimeBound(opens,close,false)-1;
        const [from,to]=stockIntrabarRange(closes,open,close);
        const last=to-1;
        if(from<to){
          // The prior daily value remains visible on the calendar opening
          // day of a week or month when the requested stock is halted.
          if(lookahead&&!realtime&&calendarFirst&&from>0&&opens[from]>open)return from-1;
          return lookahead?from:last;
        }
        if(!gaps)return last;
        // A halt can leave the whole Taiwan calendar period without daily
        // children. The prior period's final child gets one sparse delivery
        // when the prior period had already selected an earlier child.
        if(lookahead&&!realtime&&calendarFirst&&previous&&closes[last-1]>previous.openTime)return last;
        // When the first child was selected in the preceding parent,
        // lookahead_on can emit the closing child at the empty boundary.
        return lookahead&&previous?.closeTime===open&&closes[last]===open&&closes[last-1]>previous.openTime?last:-1;
      }`],
    ['async function Pl(t,e,i,r,n,s){const a=t.sDate||(t.marketData?.length>0?t.marketData[0].openTime:void 0)',
      `async function Pl(t,e,i,r,n,s,stockFirst){
        const stockLower=stockHasTimeBasedIntrabars(i,t.timeframe)||t.stockUsesPriceSpans(tr(e).modifier??"");
        // calc_bars_count is the history a request begins with. A chart that
        // goes on reads on from the first bar it had, as an expression does
        // (updateTail): the bars that come are more than those.
        if(stockFirst!==undefined)r=undefined;
        else if(stockLower)r??=mu;
        const a=stockFirst!==undefined?stockFirst:stockLower||r&&t.pineVersion===6?undefined:t.sDate||(t.marketData?.length>0?t.marketData[0].openTime:void 0)`],
    ['const O=t.sDate||(t.marketData?.length>0?t.marketData[0].openTime:void 0),K=',
      `const stockLower=stockHasTimeBasedIntrabars(p,t.timeframe)||t.stockUsesPriceSpans(tr(u).modifier??"");
       const O=stockLower||m&&t.pineVersion===6?undefined:t.sDate||(t.marketData?.length>0?t.marketData[0].openTime:void 0),K=`],
    ['new tl(t.source,u,p,m,O,K)','new tl(t.source,u,p,stockLower?(m??mu):m,O,K)'],
    ['Pl(t,u,p,m,k._fastPathArgs.builtinExpr,d)','Pl(t,u,p,m,k._fastPathArgs.builtinExpr,d,k.context.data.openTime.data[0])'],
    ['Ki='+end+';', 'Ki=stockRequestedEnd(t,_);'],
    ['o='+end+',l=new tl(t.source,e,i,r,a,o)','o=stockRequestedEnd(t,i),l=new tl(t.source,e,i,r,a,o)'],
    ['K='+end+',Q=stockSameDataset?', 'K=stockRequestedEnd(t,p),Q=stockSameDataset?'],
    ['return{data:{openTime:{data:c},closeTime:{data:u}},params:{[s]:f}}',
      'return{marketData:h,chartStyle:tr(e).modifier,data:{openTime:{data:c},closeTime:{data:u}},params:{[s]:f}}'],
    ['if(t.isSecondaryContext&&!t.canNestRequest(d))return Array.isArray(f)?[f.map(O=>new G([O],dr(O),t))]:new G([f],dr(f),t);',
     `const intColumns=t.stockIntIntrabars(d);
      const intrabarArray=(values,column=0)=>new G(values,intColumns?.[column]?W.int:values.length?dr(values[0]):W.float,t);
      const wrapIntrabars=(value,empty=false)=>Array.isArray(value)
        ?[value.map((item,column)=>intrabarArray(empty?[]:[item],column))]:intrabarArray(empty?[]:[value]);
      if(t.isSecondaryContext&&!t.canNestRequest(d))return wrapIntrabars(f);`],
    ['if(stockSameDataset&&!m&&t.stockStatelessRequest(d))return Array.isArray(f)?[f.map(O=>new G([O],dr(O),t))]:new G([f],dr(f),t);',
     'if(stockSameDataset&&!m&&t.stockStatelessRequest(d))return wrapIntrabars(f);'],
    ['if(m===0)return Array.isArray(f)?[f.map(()=>new G([],W.float,t))]:new G([],W.float,t);',
     'if(m===0)return wrapIntrabars(f,true);'],
    ['if(!H)return Array.isArray(f)?[f.map(()=>new G([],W.float,t))]:new G([],W.float,t);',
     'if(!H)return wrapIntrabars(f,true);'],
    ['const I=[];for(let O=0;O<A.length;O++){const K=A[O];',
     `const priceSpans=t.stockUsesPriceSpans(F.chartStyle??"")&&!t.pine.barstate.isrealtime;
      const I=[];
      if(stockSameDataset){
        const index=t.stockChartRequestIndex(F);
        if(index>=0)I.push(H[index]??NaN)
      }else if(v.unit==="T"){
        const [from,to]=t.stockTickRange(F.marketData,u);
        for(let i=from;i<to;i++)I.push(H[i])
      }else if(stockRequestRank(v)<E||priceSpans){
        const [from,to]=stockIntrabarRange(te,L,q);
        const start=priceSpans&&F.chartStyle.startsWith("renko-")&&v.unit==="D"&&v.multiplier===1
          ? stockFirstDailyRenkoIntrabar(F.marketData,from,to,L,Cr(v)===Cr(_)):from;
        for(let i=start;i<to;i++)I.push(H[i])
      }else for(let O=0;O<A.length;O++){const K=A[O];`],
    ['if(I.length>0&&Array.isArray(I[0]))',
      `if(!I.length){
        const tuple=Array.isArray(f)?f:H.find(Array.isArray);
        return wrapIntrabars(tuple,true);
      }
      if(I.length>0&&Array.isArray(I[0]))`],
    ['const D=I.map(Ee=>Ee[Q]),X=D.length>0?dr(D[0]):W.float;K.push(new G(D,X,t))',
     'K.push(intrabarArray(I.map(row=>row[Q]),Q))'],
    ['const O=I.length>0?dr(I[0]):W.float;return new G(I,O,t)',
     'return intrabarArray(I)'],
    ...['Lr','vt'].map(ctx=>{
      const regular='Cl(D,X,'+ctx+'.data.openTime.data,'+ctx+'.data.closeTime.data,k,t.eDate,T)'
      const clock=regular.replace(',k,t.eDate,T)',',k,t.stockMergeGaps(g,T),t.pine.barstate.isrealtime,t.marketData[t.idx-1],t.stockUsesTaiwanCalendarChild(g,_))')
      return [regular,'('+scalar(ctx)+clock+')']
    }),
  ]) {
    if(source.split(site).length!==2)throw Error('Revalidate PineTS tick request adapter at '+site)
    source=source.replace(site,()=>replacement)
  }
  return source+`
    function stockRequestedEnd(context,timeframe){
      const last=context.marketData?.at(-1);
      const auction=He(timeframe)?.unit==="T"?last?.auctionCloseTime:undefined;
      return auction||last?.closeTime||context.eDate||Date.now();
    }
    function stockTimeBound(stamps,stamp,inclusive){
      let first=0,last=stamps.length;
      while(first<last){
        const middle=first+Math.floor((last-first)/2);
        const value=stamps[middle];
        if(value<stamp||inclusive&&value===stamp)first=middle+1;
        else last=middle;
      }
      return first;
    }
    // Use the source's scheduled close for membership, including on a live
    // update of an eligible child. Its opening may precede the parent open.
    function stockIntrabarRange(closes,open,close){
      return [stockTimeBound(closes,open,true),stockTimeBound(closes,close,true)];
    }
    function stockFirstDailyRenkoIntrabar(bars,from,to,parentOpen,samePeriod){
      if(samePeriod)return Math.max(from,to-1);
      // The next brick identifies the source session that closed this one.
      // Skip the earlier subdivisions at the host's opening daily boundary.
      while(from+1<to){
        const next=bars[from+1];
        if(next.openTime-(next.syntheticIndex??0)!==parentOpen)break;
        from++;
      }
      return from;
    }
    // Retain the source history preceding the first chart bar, within the
    // request's depth, for spanning candles and expressions with warm-up.
    function stockHasTimeBasedIntrabars(source,chart){
      const requested=He(source), parent=He(chart);
      return requested && parent && requested.unit!=="T" && stockRequestRank(requested)<stockRequestRank(parent);
    }`
}
