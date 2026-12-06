// Price-scale labels that would overlap are stacked the way TradingView
// stacks them: in price order, touching one another, each run centred on the
// mean of its labels' own levels and kept inside the pane. At equal levels a
// later plot sits above an earlier one, and the symbol's price label (order
// -1) below every plot.
export type StackedLabel = {y:number;order:number;top?:number}

export function stackPineAxisLabels<T extends StackedLabel>(labels:T[],height:number,paneTop:number,paneBottom:number):T[] {
  const sorted=[...labels].sort((a,b)=>a.y-b.y||b.order-a.order)
  type Run={items:T[];sum:number;top:number}
  const place=(run:Run)=>{
    const span=run.items.length*height
    const top=run.sum/run.items.length-span/2
    run.top=Math.max(paneTop,Math.min(top,paneBottom-span))
  }
  const runs:Run[]=sorted.map(item=>({items:[item],sum:item.y,top:0}))
  runs.forEach(place)
  for(let i=0;i+1<runs.length;){
    const a=runs[i],b=runs[i+1]
    if(a.top+a.items.length*height>b.top){
      a.items.push(...b.items); a.sum+=b.sum; place(a); runs.splice(i+1,1)
      i=Math.max(0,i-1)
    }else i++
  }
  for(const run of runs)run.items.forEach((item,k)=>{item.top=run.top+k*height})
  return sorted
}
