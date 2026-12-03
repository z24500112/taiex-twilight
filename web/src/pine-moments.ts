type CompensatedTotal = {value:number; error:number}

export function addCompensated(total:CompensatedTotal,term:number){
  const before=total.value
  const next=before+term
  total.error+=Math.abs(before)>=Math.abs(term) ? (before-next)+term : (term-next)+before
  total.value=next
}

export function pineMomentVariance(sum:number,squares:number,length:number,biased:boolean){
  const mean=sum/length
  const variance=biased ? squares/length-mean*mean : (squares-sum*mean)/(length-1)
  return Math.max(0,variance)
}

// The v6 window variance of TradingView: the plain sums of the samples and of
// their squares, added from the oldest sample, as q/n - m*m, or with Bessel's
// correction as q/(n-1) - s*m/(n-1). The native ta.variance and ta.stdev
// probes (pine-tv-taiwan-v6-ta-averages) agree on every bar.
export function pineWindowVariance(values:number[],_sum:number,biased=true){
  let sum=0,squares=0
  // The engine exposes the last sample first.
  for(let i=values.length-1;i>=0;i--){
    const value=values[i]
    sum+=value
    squares+=value*value
  }
  const length=values.length,mean=sum/length
  const variance=biased ? squares/length-mean*mean : squares/(length-1)-(sum*mean)/(length-1)
  return Math.max(0,variance)
}

export function pineMomentMean(values:number[]){
  const sum={value:0,error:0}
  // The engine exposes the last sample first.
  for(let i=values.length-1;i>=0;i--)addCompensated(sum,values[i])
  return (sum.value+sum.error)/values.length
}

export function pineCorrelation(x:number,y:number,xy:number,xx:number,yy:number){
  if([x,y,xy,xx,yy].some(Number.isNaN))return NaN
  const covariance=xy-x*y
  if(Math.abs(covariance)<=1e-10)return 0
  // The independent windows can yield a nonzero covariance when one is flat.
  const varianceX=Math.max(0,xx-x*x)
  const varianceY=Math.max(0,yy-y*y)
  return covariance/Math.sqrt(varianceX*varianceY)
}

/**
 * Rounds to `digits` significant digits, half away from zero, on the shortest
 * decimal form of the value (as Java's BigDecimal.valueOf(x).round(...)).
 * TradingView reports strategy.avg_trade, avg_winning_trade and
 * avg_losing_trade this way with ten digits: 14868.044875 becomes 14868.04488.
 */
export function pineSignificant(value:number,digits:number){
  if(!Number.isFinite(value) || value===0)return value
  const [mantissa,exponent]=Math.abs(value).toExponential().split('e')
  const figures=mantissa.replace('.','')
  if(figures.length<=digits)return value
  let kept=figures.slice(0,digits).split('').map(Number)
  if(Number(figures[digits])>=5){
    let i=kept.length-1
    while(i>=0 && kept[i]===9){kept[i]=0;i--}
    if(i<0)kept=[1,...kept]
    else kept[i]++
  }
  const shift=kept.length-digits
  const rounded=Number(kept[0]+'.'+kept.slice(1,digits).join('')+'e'+(Number(exponent)+shift))
  return value<0?-rounded:rounded
}
