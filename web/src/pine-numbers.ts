// Pine calculations retain finite values outside the chart's display range.
export function finitePineNumber(value:number) {
  return Number.isFinite(value) ? value : NaN
}

// The residual of adding two binary64 values. An EMA's seed retains this
// term even if the next term cancels its running sum.
export function pineSumResidual(total:number, term:number, next:number) {
  return Math.abs(total)>=Math.abs(term) ? (total-next)+term : (term-next)+total
}

// Evaluate ln(m) as 2*atanh((m-1)/(m+1)). Working in binary fixed point
// keeps range reduction and addition of exponent*ln(2) from rounding twice.
// Sixteen mantissa intervals bound the series argument by 1/33 per call.
const logBits = 160n
const logUnit = 1n << logBits
const logScale = Number(logUnit)
const binary64 = new DataView(new ArrayBuffer(8))
function logRatio(numerator:bigint, denominator:bigint) {
  const x = (numerator-denominator)*logUnit/(numerator+denominator)
  const x2 = x*x >> logBits
  let sum = x, power = x
  for (let odd = 3n; power !== 0n; odd += 2n) {
    power = power*x2 >> logBits
    sum += power/odd
  }
  return 2n*sum
}
const logTwo = logRatio(2n,1n)
const mantissaLogs = Array.from({length:16},(_,i)=>logRatio(BigInt(16+i),16n))
export function pineLog(value:number) {
  if (!(value>0) || !Number.isFinite(value)) return NaN
  if (value===1) return 0
  // Normalize subnormal inputs before extracting the implicit leading bit.
  const shift = value < 2**-1022 ? 52 : 0
  binary64.setFloat64(0,value * 2**shift)
  const bits = binary64.getBigUint64(0)
  const exponent = Number(bits >> 52n)-1023-shift
  const mantissa = (1n<<52n) | (bits & ((1n<<52n)-1n))
  const bin = mantissa >> 48n
  const residual = logRatio(mantissa,bin<<48n)
  return Number(BigInt(exponent)*logTwo + mantissaLogs[Number(bin)-16] + residual)/logScale
}

// Multiplication keeps the sign of infinity supplied by an operand. Overflow
// from two finite operands produces na.
export function pineMultiply(left:number,right:number) {
  const result=left*right
  return Number.isFinite(left)&&Number.isFinite(right) ? finitePineNumber(result) : result
}

export function pinePlotNumber(value:unknown) {
  return typeof value==='number' && Math.abs(value)<1e100 ? value : null
}
