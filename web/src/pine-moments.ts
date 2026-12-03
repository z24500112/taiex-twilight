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

// The window variance of TradingView: the window sum from the engine and the
// compensated sum of the squares. The biased form is q/n - m*m, which keeps
// the native cancellation of the v6 band precision probe (values near 1e6);
// the sample form is q/(n-1) - s*m/(n-1), as in the native ta.variance and
// ta.stdev probe (pine-tv-taiwan-v6-ta-averages) on every 2330 daily bar.
export function pineWindowVariance(values:number[],sum:number,biased=true){
  const squares={value:0,error:0}
  for(const value of values)addCompensated(squares,value*value)
  const q=squares.value+squares.error, length=values.length, mean=sum/length
  const variance=biased ? q/length-mean*mean : q/(length-1)-(sum*mean)/(length-1)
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

/**
 * Rounds to `decimals` places, half away from zero, on the shortest decimal
 * form of the value (as Java's BigDecimal.valueOf(x).setScale(n, HALF_UP)).
 * TradingView's math.round(x, precision) rounds -1.005 to -1.01.
 */
export function pineRoundDecimals(value:number,decimals:number){
  if(!Number.isFinite(value) || value===0)return value
  const [mantissa,exponent]=Math.abs(value).toExponential().split('e')
  const figures=mantissa.replace('.','').split('').map(Number)
  const kept=Number(exponent)+1+decimals
  if(kept>=figures.length)return value
  if(kept<0)return value<0?-0:0
  let digits=figures.slice(0,kept)
  if(figures[kept]>=5){
    let i=digits.length-1
    while(i>=0 && digits[i]===9){digits[i]=0;i--}
    if(i<0)digits=[1,...digits]
    else digits[i]++
  }
  const rounded=Number((digits.length?digits.join(''):'0')+'e'+(-decimals))
  return value<0?-rounded:rounded
}

/**
 * The mean of the seed samples of a running average, kept by bar index so a
 * recalculated bar replaces its own sample: TradingView seeds an EMA with
 * its SMA, whose sum is compensated (native 5-minute ta.tsi probe).
 */
export function pineSeedMean(samples:Record<number,number>,length:number){
  const sum={value:0,error:0}
  for(const value of Object.values(samples))addCompensated(sum,value)
  return (sum.value+sum.error)/length
}

