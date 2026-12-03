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

export function pineWindowVariance(values:number[],sum:number,biased=true){
  const squares={value:0,error:0}
  for(const value of values)addCompensated(squares,value*value)
  return pineMomentVariance(sum,squares.value+squares.error,values.length,biased)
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
