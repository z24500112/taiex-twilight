import { pineOrderPathSource } from './pine-order-path-build.ts'
import { adaptPineRisk } from './pine-risk-build.ts'

// PineTS 0.13.1, namespaces/strategy/utils.ts, exitCapacity(). One strategy.exit
// call places a distinct bracket for each matching entry. A fixed qty is a cap
// on each bracket, including when reserving lots for earlier exit orders.
// https://www.tradingview.com/pine-script-docs/concepts/strategies/#exits-for-multiple-entries
export function adaptPineBroker(upstream: string): string {
  const patches: [string, string, number?][] = [
    ['o=r.currency||t.pine?.syminfo?.currency||s.currency||"USD";t.strategy=',
      'o=(t.stockStrategyRate&&r.currency==="NONE"?undefined:r.currency)||t.pine?.syminfo?.currency||s.currency||"USD";t.stockDeclaredCurrency=r.currency||"NONE";t.strategy='],
    ['function yv(t){return e=>{const i=t.strategy','function yv(t){return e=>{if(t.stockStrategyRate)return e===0?0:e*t.stockStrategyRate();const i=t.strategy'],
    ['function _v(t){return e=>{const i=t.strategy','function _v(t){return e=>{if(t.stockStrategyRate)return e/t.stockStrategyRate();const i=t.strategy'],
    // TradingView treats an empty order comment as omitted when selecting
    // the signal name. Spaces inside a supplied comment remain significant.
    ['r(i.comment)', 'pineOrderComment(r(i.comment))', 3],
    ['Ie(i.comment)', 'pineOrderComment(Ie(i.comment))', 2],
    ['r(i.comment_profit)', 'pineOrderComment(r(i.comment_profit))'],
    ['r(i.comment_loss)', 'pineOrderComment(r(i.comment_loss))'],
    ['r(i.comment_trailing)', 'pineOrderComment(r(i.comment_trailing))'],
    // The order-size and per-order commission constants yield the same Pine
    // string. Keep accepting "cash" from previously saved property overrides.
    ['function Sx(t){return()=>"cash"}','function Sx(t){return()=>"cash_per_order"}'],
    ['case"cash":u=l/(r*c);','case"cash":case"cash_per_order":u=l/(r*c);'],
    ['options:["fixed","cash","percent_of_equity"]','options:["fixed","cash_per_order","percent_of_equity"]'],
    // Pine scripts can inspect OCA values as strings. Use the same constants
    // in the broker when it groups entries or creates an implicit exit group.
    ['vv={none:"none",cancel:"cancel",reduce:"reduce"}','vv={none:"NONE",cancel:"ONE_CANCEL_OTHERS",reduce:"REDUCE_SIZE"}'],
    ['t.oca_type==="cancel"||t.oca_type==="reduce"','t.oca_type===vv.cancel||t.oca_type===vv.reduce'],
    ['e.oca_type==="cancel"?s.status','e.oca_type===vv.cancel?s.status'],
    ['e.oca_type==="reduce"&&Mo','e.oca_type===vv.reduce&&Mo'],
    ['_.oca_type==="reduce"&&Mo','_.oca_type===vv.reduce&&Mo'],
    ['oca_type:r(i.oca_name)?"reduce"','oca_type:r(i.oca_name)?vv.reduce'],
    // With pending price orders in a v6 OCA cancel group, explicitly
    // cancelling one also cancels the pending siblings in that group.
    ['t.strategy.pending_orders.filter(n=>!(n.status==="pending"&&n.id===r))',
      'pineCancelPending(t.strategy.pending_orders,r,t.pineVersion)'],
    ['function ni(t,e,i,r){return Math.abs(e-t)<=Math.abs(t-i)?[t,e,i,r]:[t,i,e,r]}',
      'function ni(t,e,i,r){return pineBarPath(t,e,i,r)}'],
    ['u=Math.abs(o-a)<=Math.abs(a-l)?[a,o,l,c]:[a,l,o,c]', 'u=ni(a,o,l,c)'],
    ['F=Math.abs(s-n)<=Math.abs(n-a)', 'F=pineHighFirst(n,s,a)'],
    ['a=Math.abs(n-r)<=Math.abs(r-s);return i===1?!a:a', 'a=pineHighFirst(r,n,s);return i===1?!a:a'],
    // Count the symbol's price-scale units before dividing by minmove so
    // 44.025 remains a half step on the 0.05 grid in the 0050 fill capture.
    ['function Ri(t,e){return!e||e<=0||!Number.isFinite(t)?t:fn(Math.round(t/e),e)}',
      `function Ri(price,info){
        const tick=info?.mintick, move=info?.minmove, scale=info?.pricescale;
        if(!tick || tick<=0 || !Number.isFinite(price))return price;
        const steps=move>0&&scale>=1&&move/scale===tick ? price/(1/scale)/move : price/tick;
        return fn(Math.round(steps),tick);
      }`],
    ['Ri(e,t.pine?.syminfo?.mintick)', 'Ri(e,t.pine?.syminfo)'],
    ['function ko(t){const e=t.pine?.syminfo?.mintick;if(!t._fillsOnTickGrid||!e)return;',
      'function ko(t){const e=t.pine?.syminfo;if(!t._fillsOnTickGrid||!e?.mintick)return;'],
    ['_snapBarForBroker(e){if(!this._fillsOnTickGrid||!e.strategy)return null;const i=e.pine?.syminfo?.mintick;if(!i||i<=0)return null;',
      '_snapBarForBroker(e){if(!this._fillsOnTickGrid||!e.strategy)return null;const i=e.pine?.syminfo;if(!i?.mintick||i.mintick<=0)return null;'],
    // openTrade(): retain the creation bar of the originating order. A limit
    // or stop can fill many bars after it was submitted.
    // Two calls remain after pine-math-build.ts opens a reversal's new side as one trade.
    ['vn(t,e.id,s,','vn(t,e,s,',2],
    ['function vn(t,e,i,r,n,s,a,o){const l=t.strategy',
      'function vn(t,entryOrder,i,r,n,s,a,o){const e=entryOrder.id,l=t.strategy'],
    ['g._entry_qty=Math.abs(g.size),l.opentrades.push(g)',
      'g._pineEntryOrderBar=entryOrder.bar,g._entry_qty=Math.abs(g.size),l.opentrades.push(g)'],
    ['h.set(f,g),c.qty&&c.qty>0&&(p-=g)', 'h.set(f,g)'],
    // An exit without from_entry continues to bracket future additions to this
    // position, even after its individual orders on today's lots were filled.
    // fillExitAtClose() and processExitOrders() use separate fill paths.
    ['u&&(!h||c<=1e-9)&&(e.status="filled"',
      'u&&(!n.opentrades.length||e.from_entry&&(!h||c<=1e-9))&&(e.status="filled"'],
    ['fe&&(X()<=1e-9||D<=1e-9)&&(_.status="filled"',
      'fe&&(X()<=1e-9||_.from_entry&&D<=1e-9)&&(_.status="filled"'],
    ['v=v.filter(D=>!D._exits_filled?.has(_.id)),v.length===0){e==="intrabar"&&(_.status="cancelled")',
      'v=v.filter(D=>!D._exits_filled?.has(_.id)),v.length===0){_.from_entry&&e==="intrabar"&&(_.status="cancelled")'],
    // Native v5/v6 market fills leave OCA quantities alone at the open and close.
    ['function Gs(t){return!!t.oca_name', 'function Gs(t){return t.type!=="market"&&!!t.oca_name'],
    // processOrdersOnClose() fills market orders, stops and verified limits in
    // that order. A price-based fill updates its group before the next fill.
    ['for(const[a,o]of e.pending_orders.entries())if(!(o.status!=="pending"||o.bar!==t.idx))',
      'const slack=i?Ss(t):0,queue=i?pineCloseOrderQueue(e.pending_orders,t.idx,r,slack):e.pending_orders;for(const[a,o]of queue.entries())if(!(o.status!=="pending"||o.bar!==t.idx))'],
    ['i&&(o.category??"entry")!=="exit"&&jb(o,r)?(Pr(t,r),Sa(t,o,r,n,r)):i&&',
      'i&&(o.category??"entry")!=="exit"&&jb(o,r,slack)?(Pr(t,r),Sa(t,o,r,n,r),o.status==="filled"&&Gs(o)&&Mo(e,o)):i&&'],
    // A take-profit placed at the close must pass the same limit verification
    // as a take-profit encountered on the historical price path.
    ['_=!m&&d!==void 0&&(o===1?i>=d:i<=d);if(!m&&!_)continue;',
      '_=!m&&d!==void 0&&(o===1?i>=d+Ss(t):i<=d-Ss(t));if(!m&&!_)continue;'],
    ['function jb(t,e){const i=$e(t.direction),r=t.limit===void 0||(i===1?e<=t.limit:e>=t.limit),n=t.stop===void 0||(i===1?e>=t.stop:e<=t.stop);return(t.type==="limit"||t.type==="stop"||t.type==="stop-limit")&&r&&n}',
      `function jb(order,price,slack){
        const limit=pineVerifiedLimit(order,slack);
        if(limit!==undefined&&!pineLimitReached(order,price,limit))return false;
        if(order.type==="stop-limit")return order._stopTriggered===true;
        if(order.type==="stop")return pineStopReached(order,price);
        return order.type==="limit";
      }`],
    // Report the remaining entry fee from the original fill after a partial
    // margin liquidation. Keep the residual wallet and risk accounting intact.
    ['entry_comment:g.entry_comment,qty:r,commission:d};',
      'entry_comment:g.entry_comment,qty:r,commission:d,_pineTradeId:g.id,_pineInitialQty:r,_pineInitialCommission:d,_pineUnitFee:t.pineVersion===6&&h==="percent"?Ea(t,l,1,n):undefined};'],
    ['const I={id:`trade_${s.opentrades.length+s.closedtrades.length+c.length}`',
      `const reportedEntryFee=pineReportEntryFee(L,s.config.commission_type??"percent",n,L.rec&&u?.rec===L.rec?Math.abs(u.row.size):0);
      releasedEntryFees+=reportedEntryFee;
      const I={id:\`trade_\${s.opentrades.length+s.closedtrades.length+c.length}\``],
    ['commission:L.commission+q,_entry_commission:L.commission',
      'commission:reportedEntryFee+q,_entry_commission:s.config.commission_type==="cash_per_order"?reportedEntryFee:L.commission'],
    ['profit:A-L.commission-q', 'profit:A-reportedEntryFee-q'],
    // One exit order that closes several trades splits its fixed fee by
    // quantity, each share at ten significant digits (native fills probe,
    // 2330 daily: 9.983193277 of 20 for 297 of 595 shares).
    ['T=N?Ea(t,s,e,i)*(e>0?E/e:1):Ea(t,s,E,i)', 'T=N?pineExitFeeShare(Ea(t,s,e,i),E,e):Ea(t,s,E,i)'],
    // For a partially closed entry with a fixed per-order fee, Pine reports
    // the allocated fee and currency excursions at ten significant digits.
    // They retain this precision when the script uses them in arithmetic.
    ['max_drawdown:H.drawdown,max_runup:H.runup',
      '...pineTradeExcursions(H,L.rec,L.qty,s.config.commission_type,te.fav,te.adv,a)'],
    ['O.max_runup=K.runup,O.max_drawdown=K.drawdown',
      'Object.assign(O,pineTradeExcursions(K,L.rec,Math.abs(O.size),s.config.commission_type,te.fav,te.adv,a))'],
    ['commission:s.commission,max_runup:o.runup,max_drawdown:o.drawdown',
      'commission:pineOpenEntryFee(s,e.config.commission_type,t.pineVersion),...pineTradeExcursions(o,s,s.qty,e.config.commission_type,s._fav,s._adv,r)'],
    ['const d=o(f);return d>0?100*f.max_drawdown/d:0','return f._pineDrawdownPercent??pineExcursionPercent(f.max_drawdown,o(f))'],
    ['const d=o(f);return d>0?100*f.max_runup/d:0','return f._pineRunupPercent??pineExcursionPercent(f.max_runup,o(f))'],
    ['const u=o(c);return u>0?100*c.max_drawdown/u:0','return c._pineDrawdownPercent??pineExcursionPercent(c.max_drawdown,o(c))'],
    ['const u=o(c);return u>0?100*c.max_runup/u:0','return c._pineRunupPercent??pineExcursionPercent(c.max_runup,o(c))'],
    // The v6 chart reports unrealized P&L from the position's weighted
    // entry price, including the floating-point remainder of that average.
    ['let n=0;for(const s of Po(i)){const a=s.dir===1?e-s.entry_price:s.entry_price-e;n+=a*s.qty*r}i.openprofit=n',
      'let n=0;if(t.pineVersion===6){if(i.position_size!==0)n=(e-i.position_avg_price)*i.position_size*r}else for(const s of Po(i)){const a=s.dir===1?e-s.entry_price:s.entry_price-e;n+=a*s.qty*r}i.openprofit=n'],
    // Reconstruct the percent-fee balance after the broker finishes a fill.
    // Summing the successive net cash flows loses precision on reversals.
    ['l.netprofit-=d,l.grossloss+=d','l.netprofit-=d,l.grossloss+=d,pinePercentBalance(t,d)'],
    ['const l=s.netprofit,c=[...s.opentrades];','let releasedEntryFees=0;const firstEvent=t._exc?.events.length??0,l=s.netprofit,c=[...s.opentrades];'],
    ['const h=s.position_size,p=Math.sign(h)*e;', 'pinePercentBalance(t,-releasedEntryFees);pineFillBalance(t,firstEvent);const h=s.position_size,p=Math.sign(h)*e;'],
    // The broker posts the settled cash once per fill. At a margin call this
    // includes fees for every closed slice. Preserve separately sequenced
    // price events when deferred orders are replayed in another order.
    ['np:-d,add:{ref:m','np:-d,netAfter:t.pineVersion===6&&h==="percent"&&d?l.netprofit:undefined,add:{ref:m'],
    ['let a=i.start.netprofit;const o=u=>{','let a=i.start.netprofit;const ordered=i.events.every((event,index,events)=>!index||event.at>=events[index-1].at);const o=(u,entryCash)=>{'],
    ['a+=u.np};for(const u of i.pre)', 'a=ordered&&u.netAfter!==undefined?u.netAfter:a+u.np};for(const u of i.pre)'],
    // excReplay() samples equity after each fill and at the bar's path vertices.
    // An entry's commission is paid out of realized equity even when an older
    // lot has an unrealized gain. Include the post-entry cash balance as a
    // drawdown observation at this fill. Run-up still uses marked equity.
    // A close fill after the script runs becomes visible on the following
    // calculation. Save the cash balance at each fee-bearing entry because
    // another order can fill at the same close.
    ['_excPreTicks=[])).push(e.price)', '_excPreTicks=[])).push({price:e.price,entryCash:e.add?.comm>0?t.strategy.initial_capital+t.strategy.netprofit:undefined})'],
    ['for(const u of i.pre)o(u);','for(const tick of i.pre)o(tick.price,tick.entryCash);'],
    ['const g=n.equity_peak-f,m=f-n.equity_trough;',
      'const drawdownEquity=entryCash===undefined?f:Math.min(f,entryCash);const g=n.equity_peak-drawdownEquity,m=f-n.equity_trough;'],
    ['for(const u of c)u.vertex||l(u),o(u.price)','for(const u of c){if(!u.vertex)l(u);o(u.price,u.add?.comm>0?e.initial_capital+a:undefined)}'],
    ['d=e.initial_capital+a+p;n.equity_peak', 'd=t.pineVersion===6?e.initial_capital+(a+p):e.initial_capital+a+p;n.equity_peak'],
    ['Math.max(d-p,f)', 'Math.max(t.pineVersion===6?e.initial_capital+a:d-p,f)'],
    ['100*g/n.equity_peak','t.pineVersion===6?g/n.equity_peak*100:100*g/n.equity_peak'],
    ['100*m/f','t.pineVersion===6?m/f*100:100*m/f'],
    // processPendingOrders(): activation can precede the fill by several
    // price movements. Use the actual fill point for OCA and exit precedence.
    ['const c=Ss(t),u=ni(n,s,a,o),h=m=>{', `const c=Ss(t),u=ni(n,s,a,o),stopLimitPlans=new Map;
      const stopLimitPlan=order=>{
        if(!stopLimitPlans.has(order)) stopLimitPlans.set(order,pineStopLimitPlan(order,u,c));
        return stopLimitPlans.get(order);
      };
      const fillPosition=(order,price)=>{
        if(order.type!=="stop-limit") return Hs(order,price,u);
        if(order._deferredPastExits===t.idx&&order._deferredFillAt!==undefined) return order._deferredFillAt;
        return stopLimitPlan(order)?.fill?.at;
      };
      const h=m=>{`],
    ['const _=$e(m.direction),v=m.type==="limit"?m.limit:m.stop;return',
      'if(m.type==="stop-limit")return fillPosition(m)??Infinity;const _=$e(m.direction),v=m.type==="limit"?m.limit:m.stop;return'],
    // A stop-limit fills through the limit queue once its stop has activated.
    ['m.type==="limit"?2:1,d=(m,_)=>{if(_!==0||m.type==="market"||(m.category??"entry")==="exit")return 0;const v=m.type==="limit"?m.limit:m.stop;',
      'm.limit!==undefined?2:1,d=(m,_)=>{if(_!==0||m.type==="market"||(m.category??"entry")==="exit")return 0;const v=pineVerifiedLimit(m,c)??m.stop;'],
    ['case"stop-limit":if(m.stop!==void 0&&m.limit!==void 0){const N=$e(m.direction);let w;m._stopTriggered?w=n:(N===1?s>=m.stop:a<=m.stop)&&(m._stopTriggered=!0,w=N===1?Math.max(n,m.stop):Math.min(n,m.stop)),w!==void 0&&((N===1?w<=m.limit:w>=m.limit)?(_=!0,v=w):(N===1?a<=m.limit-c:s>=m.limit+c)&&(_=!0,v=m.limit))}break',
      `case"stop-limit":{
        const plan=stopLimitPlan(m);
        if(plan){
          m._stopTriggered=true;
          if(plan.fill){_=true;v=plan.fill.price}
        }
        break;
      }`],
    ['k=oi(T,v,m.type==="limit"?N===-1:N===1),F=', 'k=fillPosition(m,v),F='],
    ['m._deferredPastExits=t.idx,m._deferredFillPrice=v;continue',
      'm._deferredPastExits=t.idx,m._deferredFillPrice=v;if(m.type==="stop-limit")m._deferredFillAt=k;continue'],
    ['const N=ni(n,s,a,o),w=Hs(m,v,N);if(r.some', 'const w=fillPosition(m,v);if(r.some'],
    ['(Hs(T,void 0,N)??1/0)<(w??1/0)', '(fillPosition(T)??1/0)<(w??1/0)'],
    ['bi(t,m.type==="market"?0:Hs(m,v,u)??0)', 'bi(t,fillPosition(m,v)??0)'],
    ['m.status==="filled"&&m.type!=="market"&&v!==n',
      'm.status==="filled"&&m.type!=="market"&&(v!==n||m.type==="stop-limit"&&fillPosition(m,v)>0)'],
    ['T._intrabarEntry={bar:t.idx,level:v,type:w,dir:$e(m.direction)}',
      'T._intrabarEntry={bar:t.idx,level:v,type:w,dir:$e(m.direction),at:m.type==="stop-limit"?fillPosition(m,v):undefined}'],
    // Attached orders use the suffix of the path beginning at the entry.
    ['let f=-1;for(let g=0;g<3;g++){const m=u[g],_=u[g+1];if(h?m>=p&&_<=p:m<=p&&_>=p)',
      'let f=t.at===undefined?-1:Math.floor(t.at);for(let g=0;f<0&&g<3;g++){const m=u[g],_=u[g+1];if(h?m>=p&&_<=p:m<=p&&_>=p)'],
    ['s=oi(i,r.level,n);if(s!==void 0)return{at:s,price:r.level}',
      's=r.at??oi(i,r.level,n);if(s!==void 0)return{at:s,price:r.level}'],
  ]
  // Preserve the same set of matching entries during price-path ordering,
  // reservation, individual fills and post-fill matching quantity checks.
  for (const [order,lot,count] of [['_', 'D', 1], ['_', 'P', 1], ['e', 'p', 2], ['c', 'h', 1]] as const) {
    patches.push([`!${order}.from_entry||${lot}.entry_id===${order}.from_entry`, `pineExitTargets(${order},${lot})`, count])
  }
  for (const [order,lot] of [['l','c'],['e','o'],['e','s']]) {
    patches.push([`${order}.from_entry&&${lot}.entry_id!==${order}.from_entry`, `!pineExitTargets(${order},${lot})`])
  }
  // These 18 broker sites value positions, orders, fees or trade statistics.
  // Price levels and the public syminfo.pointvalue stay in the symbol currency.
  patches.push(['=t.pine?.syminfo?.pointvalue??1','=pineBrokerPointValue(t)',18])
  patches.push(['_bracket_entry:d._bracket_entry,entry_bar_index:L.entry_bar_index',
    '...(pineForeignAccount(t)?{_pineExitPointValue:a,_pineExitFee:q}:{}),_bracket_entry:d._bracket_entry,entry_bar_index:L.entry_bar_index'])
  patches.push(['return Math.abs(t.size)*t.entry_price*e+i','return Math.abs(t.size)*t.entry_price*(t._pineExitPointValue??e)+i'])
  patches.push(['const u=o(c);return u!==0?100*c.profit/u:NaN',
    'const u=o(c);if(c._pineExitPointValue!==undefined)return pineForeignReturn(c,u);return u!==0?c.profit/u*100:NaN'])
  patches.push(['O.commission=(O.commission??0)+(I.commission??0)',
    'O.commission=(O.commission??0)+(I.commission??0),O._pineExitFee!==undefined&&(O._pineExitFee+=I._pineExitFee)'])
  // Record each path vertex in the account currency prevailing at that vertex.
  // Once converted, a prior day's favorable/adverse move keeps that value.
  patches.push(['function $o(t,e,i){const r=e*(i-t.entry_price);',
    'function $o(t,e,i,ctx){const r=e*(i-t.entry_price)*(pineForeignAccount(ctx)?pineBrokerPointValue(ctx):1);'])
  patches.push(['$o(e,i,a[o])','$o(e,i,a[o],t)'],['$o(e,i,n[r])','$o(e,i,n[r],t)'])
  // An opening fill at the preceding close has no new price movement.
  // Preserve the previous excursion rather than revaluing that last tick.
  patches.push(['$o(a,i,r),{fav:a._fav','(pineForeignAccount(t)&&s===0&&e._openBar!==t.idx&&r===t.marketData[t.idx-1]?.close)||$o(a,i,r,t),{fav:a._fav'])
  for(const args of ['g._fav,g._adv,r,E,d','te.fav,te.adv,L.qty,a,L.commission',
    'te.fav,te.adv,Math.abs(O.size),a,O._entry_commission??0','s._fav,s._adv,s.qty,r,s.commission',
    's._fav,s._adv,Math.abs(s.size),i,s.commission??0']){
    patches.push(['sn('+args+')','pineObservedExcursion(t,'+args+')'])
  }
  for(const label of ['te.fav,te.adv,a','s._fav,s._adv,r'])patches.push([label+')',label+',pineForeignAccount(t))',label.startsWith('te')?2:1])
  for (const [site,replacement,count=1] of patches) {
    if (upstream.split(site).length !== count+1) {
      throw Error('Revalidate the PineTS strategy broker adapter at '+site.slice(0,100)+' (expected '+count+', found '+(upstream.split(site).length-1)+')')
    }
    upstream = upstream.replaceAll(site,replacement)
  }
  // Qi() is the pinned build's isMarketCloseOrder(). strategy.close orders
  // already carry their target trade snapshot and retain their original scope.
  return pineOrderPathSource + `function pineCancelPending(orders,id,version) {
    const groups=new Set();
    if(version===6){
      for(const order of orders){
        if(order.status==="pending"&&order.id===id&&order.oca_type===vv.cancel&&order.oca_name)groups.add(order.oca_name);
      }
    }
    return orders.filter(order=>order.status!=="pending"||
      (order.id!==id&&!(order.oca_type===vv.cancel&&groups.has(order.oca_name))));
  }
  function pineForeignAccount(ctx) {
    return !!ctx.stockStrategyRate && ctx.strategy?.account_currency!==ctx.pine.syminfo.currency;
  }
  function pineBrokerPointValue(ctx) {
    const value=ctx.pine?.syminfo?.pointvalue??1, rate=ctx.stockStrategyRate?.();
    // Before a registered rate series has a first value, the historical
    // broker settles at par. The public conversion functions still return na.
    return Number.isFinite(rate)?value*rate:value;
  }
  function pineForeignReturn(trade,basis) {
    if(!basis)return NaN;
    const qty=Math.abs(trade.size), point=trade._pineExitPointValue;
    const proceeds=trade.exit_price*qty*point, principal=trade.entry_price*qty*point;
    const income=(proceeds-principal)*Math.sign(trade.size)-trade._pineExitFee-trade._entry_commission;
    return income/basis*100;
  }
  function pineObservedExcursion(ctx,favorable,adverse,qty,point,fee) {
    return sn(favorable,adverse,qty,pineForeignAccount(ctx)?1:point,fee);
  }
  function pineOrderComment(value) {
    return value === "" ? undefined : value;
  }
  function pinePercentLeg(qty, price, pointValue, rate) {
    const unitFee=pineTradePrecision(price*pointValue*(rate/100));
    return pineTradePrecision(Math.abs(qty)*unitFee);
  }
  function pineTradePrecision(value) {
    if (!Number.isFinite(value) || value===0) return value;
    // Shift the decimal representation so an exact tie, e.g. 1.7901234405,
    // rounds away from zero even when its binary representation lies below it.
    const [mantissa, exponent]=Math.abs(value).toExponential().split("e");
    const digits=Math.round(Number(mantissa+"e9"));
    return Math.sign(value)*Number(digits+"e"+(Number(exponent)-9));
  }
  function pineFillBalance(context, firstEvent) {
    const events=context._exc?.events;
    if(context.pineVersion===6 && (context.strategy.config.commission_type??"percent")==="percent" &&
      context.strategy.config.commission_value && events?.length>firstEvent)
      events[events.length-1].netAfter=context.strategy.netprofit;
  }
  function pinePercentBalance(context, paid=0) {
    const strategy=context.strategy;
    if(pineForeignAccount(context) && !strategy.config.commission_value){
      strategy.netprofit=strategy.grossprofit-strategy.grossloss;
      return;
    }
    if(context.pineVersion!==6 || !strategy.config.commission_value ||
      (!pineForeignAccount(context) && !["percent","cash_per_order"].includes(strategy.config.commission_type??"percent")))return;
    // Debit the full fee at entry and release each trade's allocated share at
    // exit. Independently rounded slices can leave a small cash balance after
    // liquidation, even once the position is flat. A fixed fee per order is
    // kept the same way: the native fills probe (2330 daily) reports gross
    // loss as the closed losses plus the open entries' fees, and net profit as
    // gross profit less gross loss.
    strategy._pineOutstandingFees=(strategy._pineOutstandingFees??0)+paid;
    strategy.grossloss=strategy.losstrades_total_loss+strategy._pineOutstandingFees;
    strategy.netprofit=strategy.grossprofit-strategy.grossloss;
  }
  function pineVerifiedLimit(order, slack) {
    return order.limit === undefined ? undefined : order.limit - $e(order.direction) * slack;
  }
  function pineLimitReached(order, price, limit) {
    return $e(order.direction) === 1 ? price <= limit : price >= limit;
  }
  function pineStopReached(order, price) {
    return order.stop !== undefined && ($e(order.direction) === 1 ? price >= order.stop : price <= order.stop);
  }
  function pineCloseOrderQueue(orders, bar, price, slack) {
    const pending = orders.filter(order => order.bar === bar && order.status === "pending");
    // A stop reached at the close remains armed when its limit cannot fill.
    for (const order of pending) {
      if (order.type === "stop-limit" && pineStopReached(order, price)) order._stopTriggered = true;
    }
    const rank = order => {
      if (order.type === "market") return 0;
      if (order.category === "exit") return 3;
      return order.limit === undefined ? 1 : 2;
    };
    const distance = order => {
      if (order.type === "market" || order.category === "exit") return 0;
      const level = pineVerifiedLimit(order, slack) ?? order.stop;
      return Math.abs((level ?? price) - price);
    };
    return pending.sort((a,b) => rank(a) - rank(b) || distance(a) - distance(b));
  }
  function pineSliceCash(entry, qty, commissionType, amount) {
    return commissionType === "cash_per_order" && qty < entry?._pineInitialQty
      ? Number(amount.toPrecision(10)) : amount;
  }
  function pineExitFeeShare(fee, qty, total) {
    return total > 0 && qty < total ? Number((fee * qty / total).toPrecision(10)) : fee;
  }
  function pineOpenEntryFee(entry, type, version) {
    if (version===6 && type==="percent" && entry.qty<entry._pineInitialQty) {
      return pineTradePrecision(entry._pineInitialCommission*entry.qty/entry._pineInitialQty);
    }
    return pineSliceCash(entry,entry.qty,type,entry.commission);
  }
  function pineExcursionPercent(amount, basis) {
    // Divide first, as the native trade percentages do.
    return basis > 0 ? amount / basis * 100 : 0;
  }
  function pineTradeExcursions(money, entry, qty, commissionType, favorable, adverse, pointValue, foreign) {
    const fields = {
      max_runup: pineSliceCash(entry, qty, commissionType, money.runup),
      max_drawdown: pineSliceCash(entry, qty, commissionType, money.drawdown),
    };
    if (entry?._pineUnitFee>0 || (foreign && commissionType==="cash_per_contract" && entry?._pineInitialQty>0)) {
      const fee=entry._pineUnitFee??entry._pineInitialCommission/entry._pineInitialQty;
      const unit=sn(favorable,adverse,1,foreign?1:pointValue,fee);
      fields.max_runup=pineTradePrecision(unit.runup*qty);
      fields.max_drawdown=pineTradePrecision(unit.drawdown*qty);
    }
    if (commissionType === "cash_per_order" && entry?._pineInitialQty > 0) {
      // Percentages follow one share through a partial close. Both pieces
      // retain the same percentage even when their rounded cash values differ.
      const unitFee = Number((entry._pineInitialCommission / entry._pineInitialQty).toPrecision(10));
      const basis = entry.entry_price * pointValue + unitFee;
      const unit = sn(favorable, adverse, 1, foreign?1:pointValue, unitFee);
      fields._pineRunupPercent = pineExcursionPercent(unit.runup, basis);
      fields._pineDrawdownPercent = pineExcursionPercent(unit.drawdown, basis);
    }
    return fields;
  }
  function pineReportEntryFee(slice, commissionType, close, alreadyClosed) {
    const entry = slice.rec;
    if (commissionType === "cash_per_order") return pineSliceCash(entry, slice.qty, commissionType, slice.commission);
    if (!entry || commissionType !== "percent") return slice.commission;
    if (close?.forced) {
      if (close.exitComment === "Margin call") entry._pinePartiallyLiquidated = true;
      return entry._pineUnitFee===undefined ? slice.commission : pineTradePrecision(entry._pineInitialCommission*slice.qty/entry._pineInitialQty);
    }
    if (!entry._pinePartiallyLiquidated) return slice.commission;
    const portion = qty => Number((entry._pineInitialCommission * qty / entry._pineInitialQty).toPrecision(10));
    return portion(alreadyClosed + slice.qty) - portion(alreadyClosed);
  }
  function pineExitTargets(order, lot) {
    if (!order.from_entry) return true;
    if (lot.entry_id !== order.from_entry) return false;
    return lot._pineEntryOrderBar <= order.bar || Qi(order);
  }
  function pineStopLimitPlan(order, path, slack) {
    if (order.stop === undefined || order.limit === undefined) return;
    return pineStopLimitPath(path, order.stop, order.limit, pineVerifiedLimit(order, slack),
      $e(order.direction) === 1, order._stopTriggered);
  }\n` + adaptPineRisk(upstream)
}
