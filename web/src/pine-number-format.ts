// The patterns a script writes in str.tostring(x, format) and
// str.format("{0,number,…}"): TradingView reads them as Java's DecimalFormat
// does, down to what it refuses. Measured on 2026-12-28 with 115 patterns and
// ten values each in both functions (testdata/pine-tv-number-formats-20261228.json).
// pine-rs/pine-num/src/java_format.rs is the same for the Rust engine.

type Rounding='halfUp'|'halfEven'
type Pattern={positive:[string,string];negative:[string,string];multiplier:number;minInt:number;maxInt:number;minFrac:number;maxFrac:number
  grouping:number;exponent:number;pointAlways:boolean}

/** The digits of String(x), x ≥ 0, before and after the decimal point. */
function splitDigits(x:number):[string,string] {
  const m=/^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$/.exec(String(x))
  if(!m)return [String(x),'']
  let digits=m[1]+(m[2]??''),point=m[1].length+Number(m[3]??0)
  if(point<=0){digits='0'.repeat(1-point)+digits;point=1}
  if(point>digits.length)digits=digits.padEnd(point,'0')
  return [digits.slice(0,point),digits.slice(point)]
}

/** The exact value of x, x ≥ 0, against the decimal int.frac: 1, 0 or -1. */
function compareExact(x:number,int:string,frac:string):number {
  const view=new DataView(new ArrayBuffer(8))
  view.setFloat64(0,x)
  const bits=view.getBigUint64(0),power=Number(bits>>52n&0x7ffn)
  let mantissa=bits&(1n<<52n)-1n,shift=-1074
  if(power){mantissa|=1n<<52n;shift=power-1075}
  let a=mantissa*10n**BigInt(frac.length),b=BigInt(int+frac||'0')
  if(shift>=0)a<<=BigInt(shift);else b<<=BigInt(-shift)
  return a>b?1:a<b?-1:0
}

/** The digits to n places after the point; `up` decides a single 5 left over. */
function roundDigits(int:string,frac:string,n:number,up:()=>boolean):[string,string] {
  if(frac.length<=n)return [int,frac]
  const kept=int+frac.slice(0,n),next=frac.charCodeAt(n)-48
  if(!(next===5&&!/[1-9]/.test(frac.slice(n+1))?up():next>=5))return [int,frac.slice(0,n)]
  const digits=String(BigInt(kept||'0')+1n).padStart(kept.length,'0'),split=digits.length-n
  return [digits.slice(0,split),digits.slice(split)]
}

/** A tie in the shortest digits of x goes by its exact value, one there by the mode. */
const roundExact=(x:number,int:string,frac:string,n:number,mode:Rounding)=>roundDigits(int,frac,n,()=>{
  const side=compareExact(x,int,frac)
  return side>0||side===0&&(mode==='halfUp'||Number((int+frac.slice(0,n)).at(-1))%2===1)
})

/** DecimalFormat.applyPattern; `currency` is what ¤ and ¤¤ stand for. Throws Java's message. */
function parsePattern(pattern:string,currency:[string,string]):Pattern {
  const refuse=(what:string):never=>{throw Error(`${what} pattern "${pattern}"`)}
  const out:Pattern={positive:['',''],negative:['',''],multiplier:1,minInt:0,maxInt:Infinity,minFrac:0,maxFrac:Infinity,grouping:3,exponent:0,pointAlways:false}
  let ownNegative=false,start=0
  for(const second of [false,true]){
    if(start>=pattern.length)break
    const affixes:[string,string]=['','']
    let left=0,zero=0,right=0,point=-1,grouping=-1,multiplier=0,quoted=false,phase=0,side=0,i=start
    while(i<pattern.length){
      const c=pattern[i]
      if(phase===1){
        if(second){
          // The digits of the negative subpattern say nothing.
          if('#0,.E'.includes(c))i++
          else {phase=2;side=1}
          continue
        }
        if(c==='#'){if(zero)right++;else left++;if(grouping>=0&&point<0)grouping++}
        else if(c==='0'){if(right)refuse("Unexpected '0' in");zero++;if(grouping>=0&&point<0)grouping++}
        else if(c===',')grouping=0
        else if(c==='.'){if(point>=0)refuse('Multiple decimal separators in');point=left+zero+right}
        else if(c==='E'){
          if(out.exponent)refuse('Multiple exponential symbols in')
          const zeros=/^0*/.exec(pattern.slice(i+1))![0].length
          if(left+zero<1||zeros<1)refuse('Malformed exponential')
          out.exponent=zeros;i+=zeros;phase=2;side=1
        }else {phase=2;side=1;continue}
        i++
        continue
      }
      if(c==="'"){
        if(pattern[i+1]==="'"){affixes[side]+="'";i++}
        else quoted=!quoted
        i++
        continue
      }
      if(!quoted){
        if('#0,.'.includes(c)){phase=1;continue}
        if(c==='¤'){
          const twice=pattern[i+1]==='¤'
          affixes[side]+=currency[twice?1:0];i+=twice?2:1
          continue
        }
        if(c===';'){
          if(phase===0||second)refuse("Unquoted special character ';' in")
          break
        }
        if(c==='%'||c==='‰'){
          if(multiplier)refuse('Too many percent/per mille characters in')
          multiplier=c==='%'?100:1000
        }
      }
      affixes[side]+=c
      i++
    }
    start=i+1
    if(!zero&&left&&point>=0){
      // "###.###", "###." and ".###" have a zero of their own.
      const n=Math.max(point,1)
      right=left-n;left=n-1;zero=1
    }
    if((point<0?right>0:point<left||point>left+zero)||grouping===0||quoted)refuse('Malformed')
    if(second){
      ownNegative=affixes[0]!==out.positive[0]||affixes[1]!==out.positive[1]
      out.negative=affixes
      continue
    }
    const total=left+zero+right
    out.minInt=(point<0?total:point)-left
    if(out.exponent)out.maxInt=left+out.minInt
    out.maxFrac=point<0?0:total-point
    out.minFrac=point<0?0:left+zero-point
    out.grouping=Math.max(grouping,0)
    out.multiplier=multiplier||1
    out.pointAlways=point>=0&&(point===0||point===total)
    out.positive=affixes
  }
  if(!ownNegative)out.negative=['-'+out.positive[0],out.positive[1]]
  return out
}

function plain(p:Pattern,value:number,int:string,frac:string,mode:Rounding):string {
  [int,frac]=roundExact(value,int,frac,Math.min(p.maxFrac,frac.length),mode)
  int=int.replace(/^0+/,'').padStart(p.minInt,'0');frac=frac.replace(/0+$/,'')
  const some=p.minFrac>0||frac!==''
  if(!int&&!some)int='0'
  if(p.grouping)int=int.replace(new RegExp(`\\B(?=(\\d{${p.grouping}})+(?!\\d))`,'g'),',')
  return int+(some||p.pointAlways?'.':'')+frac.padEnd(p.minFrac,'0')
}

function scientific(p:Pattern,value:number,int:string,frac:string,mode:Rounding):string {
  // The significant digits: 0.d₁d₂… × 10^at.
  const whole=int.replace(/^0+/,'')
  let at=whole?whole.length:-(frac.length-frac.replace(/^0+/,'').length)
  const places=p.maxInt+p.maxFrac-at,cut=int.length+places
  const [a,b]=places>=0?roundExact(value,int,frac,Math.min(places,frac.length),mode):
    // Digits before the point go: round them as a fraction.
    roundExact(value/10**-places,int.slice(0,cut),int.slice(cut)+frac,0,mode)
  let digits=(a+b).replace(/^0+/,'')
  if(places>=0){
    const grown=a.replace(/^0+/,'').length
    if(grown)at=grown
    else if(digits)at=digits.length-b.length
  }else at=digits.length-places
  digits=digits.replace(/0+$/,'')
  let minInt=p.minInt,exponent=at
  if(p.maxInt>1&&p.maxInt>minInt){
    exponent=Math.trunc((exponent>=1?exponent-1:exponent-p.maxInt)/p.maxInt)*p.maxInt
    minInt=1
  }else exponent-=minInt
  const intDigits=digits?at-exponent:minInt,total=Math.max(digits.length,p.minInt+p.minFrac,intDigits)
  const all=digits.padEnd(total,'0')
  if(!digits)exponent=0
  return all.slice(0,intDigits)+(total>intDigits||p.pointAlways?'.':'')+all.slice(intDigits)+
    'E'+(exponent<0?'-':'')+String(Math.abs(exponent)).padStart(p.exponent,'0')
}

/** DecimalFormat.format(x) of a finite number. */
function format(p:Pattern,x:number,mode:Rounding):string {
  const [prefix,suffix]=x<0||Object.is(x,-0)?p.negative:p.positive,value=Math.abs(x)*p.multiplier,[int,frac]=splitDigits(value)
  return prefix+(p.exponent?scientific(p,value,int,frac,mode):plain(p,value,int,frac,mode))+suffix
}

// A script formats with a handful of patterns, bar after bar.
const parsed=new Map<string,Pattern>()
function patternOf(pattern:string,currency:[string,string]):Pattern {
  const key=currency[0]+pattern
  let p=parsed.get(key)
  if(!p){
    p=parsePattern(pattern,currency)
    if(parsed.size>=200)parsed.clear()
    parsed.set(key,p)
  }
  return p
}

/** str.tostring(x, pattern). A pattern with a decimal point and no % gets the
 *  number rounded half up to its places first, as it is written in decimal:
 *  0.15 is 0.2 in 0.0, and nothing is left of the sign of −0.004 in 0.00. */
export function tostringPattern(x:number,pattern:string):string {
  if(!Number.isFinite(x))return String(x)
  const p=patternOf(pattern,['¤','XXX']),pointed=pattern.includes('.')
  let value=x
  if(pointed&&!pattern.includes('%')){
    const digits=splitDigits(Math.abs(x)),[int,frac]=roundDigits(...digits,Math.min(p.maxFrac,digits[1].length),()=>true)
    value=Number(int+'.'+frac+'0')
    if(x<0&&value)value=-value
  }
  const text=format(p,value,'halfUp')
  // What reads as zero without a point in the pattern has no sign either.
  return x<0&&!pointed&&/^-0+$/.test(text)?text.slice(1):text
}

/** The number of a {0,number,pattern} placeholder of str.format. */
export function messagePattern(x:number,pattern:string):string {
  return Number.isFinite(x)?format(patternOf(pattern,['$','USD']),x,'halfEven'):String(x)
}
