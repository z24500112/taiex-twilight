// PineTS 0.13.1 broker symbols. Use its order queue, price path and ledger
// for risk fills so ordinary and risk exits share the same accounting.
export function adaptPineRisk(upstream:string){
  const fillSize='if(o.max_position_size!==void 0){const h=Number(o.max_position_size),p=c!==0&&Math.sign(c)!==a,f=p?Math.abs(c):0,d=p?0:Math.abs(c),g=Math.max(0,e.qty-f),m=Li(t,Math.max(0,h-d));if(g>m+1e-9){if(m<=0&&f===0){e.status="cancelled";return}e.qty=f+m,e._base_qty!==void 0&&(e._base_qty=m)}}'
  for(const [site,replacement] of [
    // Size the entry against the position at order placement. Two price
    // orders sized from flat keep their individual quantities when filled.
    [fillSize,''],
    [',T=Ao(t,l,d,Gu(w,N,_,d),N===void 0),k=m!==0&&Math.sign(m)!==d;if(T<=0&&!k)return;',
      `,k=m!==0&&Math.sign(m)!==d;
        let T=Ao(t,l,d,Gu(w,N,_,d),N===void 0);
        const max=g.risk_rules?.max_position_size;
        if(max!==undefined)T=Math.min(T,Li(t,Math.max(0,max-(k?0:Math.abs(m)))));
        if(T<=0&&!k)return;`],
    ['function Bb(t,e){const i=t.strategy._risk;return i?i.haltedFrom!==void 0&&e.bar>=i.haltedFrom?!0:i.blockFrom!==void 0&&e.bar>=i.blockFrom&&e.bar<=(i.blockTo??1/0):!1}',
      'function Bb(t,e){return stockRiskBlocksOrder(t.strategy,e.bar,e._stockRiskAlreadyPending)}'],
    ['function Io(t,e){const i=t;', 'function Io(t,e){if(stockRiskBlocksOrder(t,e.bar))return;const i=t;'],
    // Guard before entry replacements and the close commands change the
    // queue. close() and close_all() use a direct push in the pinned broker.
    ...['Xx,ev','ux,hx','iv,rv','sv,av','lv,cv'].map(signature=>[
      `const i=ye(e,${signature});if(nr(i)`,
      `const i=ye(e,${signature});if(nr(i)||stockRiskBlocksOrder(t.strategy,t.idx)`,
    ] as const),
    ['(o.status!=="pending"||o.bar!==t.idx))if(s(o))',
      '(o.status!=="pending"||o.bar!==t.idx||Bb(t,o)))if(s(o))'],
    ['for(const o of n.pending_orders)o.status==="pending"&&(o.status="cancelled");r==="day"?(s.blockedDay=s.day,s.blockFrom=t.idx,s.blockTo=void 0):s.haltedFrom=t.idx',
      `if(r==="day")stockBlockRiskSession(t,s);
      else{
        stockKeepAcceptedRiskOrders(t);
        s.haltedFrom=t.idx;
      }`],
    ['const s=Rr(t);if(s.haltedFrom!==void 0||s._closingOut)return;s.dayFills++;',
      'const s=Rr(t);if(s.day===undefined)qb(t);if(s.haltedFrom!==void 0||s._closingOut)return;s.dayFills++;'],
    ['if(n.max_intraday_filled_orders&&s.dayFills>=Number(n.max_intraday_filled_orders.count))return Xn(t,Mr.orders,e,"day");',
      `if(n.max_intraday_filled_orders&&s.dayFills>=Number(n.max_intraday_filled_orders.count)&&s.blockedDay!==s.day){
        stockBlockRiskSession(t,s);
        const at=t._pathAt??0;
        if(at>=stockPathEnd(t))s.stockRiskNextOpen=t.idx+1;
        else s.stockRiskAtPoint={at,price:e};
        return;
      }`],
    ['function bi(t,e){const i=t._excSeg;t._pathAt=i?i.offset+e*i.scale:e}',
      `function bi(t,e){
        const segment=t._excSeg, at=segment?segment.offset+e*segment.scale:e;
        stockFlushOrderCap(t,at);
        t._pathAt=at;
      }`],
    ['ts(t,"market"),Ju(t),Wr(t,"open");','stockOpenOrderCap(t),ts(t,"market"),Ju(t),stockFlushOrderCap(t),Wr(t,"open");'],
    ['ts(t,"intrabar"),Rb(t),Wr(t,"favorable")','ts(t,"intrabar"),Rb(t),stockFlushOrderCap(t),Wr(t,"favorable")'],
  ] as const){
    if(upstream.split(site).length!==2)throw Error('Revalidate PineTS risk adapter at '+site)
    upstream=upstream.replace(site,()=>replacement)
  }

  return `
    function stockRiskBlocksOrder(strategy,bar,alreadyPending=false){
      const state=strategy._risk;
      if(!state||alreadyPending)return false;
      if(state.haltedFrom!==undefined&&bar>=state.haltedFrom)return true;
      return state.blockFrom!==undefined&&bar>=state.blockFrom&&bar<=(state.blockTo??Infinity);
    }
    function stockKeepAcceptedRiskOrders(context){
      for(const order of context.strategy.pending_orders){
        if(order.bar===context.idx&&order.status==="pending")order._stockRiskAlreadyPending=true;
      }
    }
    function stockBlockRiskSession(context,state){
      if(state.blockedDay===state.day)return;
      stockKeepAcceptedRiskOrders(context);
      state.blockedDay=state.day;
      state.blockFrom=context.idx;
      state.blockTo=undefined;
    }
    // All eligible orders at the triggering price point can fill before the
    // liquidation. Earlier price orders remain eligible at later points.
    function stockFlushOrderCap(context,next=Infinity){
      const state=context.strategy?._risk, pending=state?.stockRiskAtPoint;
      if(!pending||next<=pending.at+1e-9)return;
      state.stockRiskAtPoint=undefined;
      context._pathAt=pending.at;
      Xn(context,Mr.orders,pending.price,"day");
    }
    function stockOpenOrderCap(context){
      const strategy=context.strategy,state=strategy?._risk;
      if(state?.stockRiskNextOpen!==context.idx)return;
      state.stockRiskNextOpen=undefined;
      if(!strategy.position_size)return;
      bi(context,0);
      const price=y.from(context.data.open).get(0), time=y.from(context.data.openTime).get(0);
      gi(context,Math.abs(strategy.position_size),price,time,{exitId:Mr.orders,exitComment:Mr.orders,forced:true});
      state.dayFills++;
      if(state.dayFills>=Number(strategy.risk_rules.max_intraday_filled_orders.count))stockBlockRiskSession(context,state);
    }
  `+upstream
}
