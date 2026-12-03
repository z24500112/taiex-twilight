// Keep the upstream window and its rollback journal when adapting the
// pinned PineTS implementation to the native ordering of missing values.
export function adaptPineWindows(source:string){
  // Resize the previous window before admitting the current sample. A wider
  // window restores older samples, then the usual rotation drops the oldest.
  const previousInsert='this.lastTick=s,this.insert(a),this.held.push(a),this.undoLog.push(()=>this.held.pop());'+
    'this.held.length-this.head>r;){const l=this.held[this.head++];this.undoLog.push(()=>this.head--),this.removeValue(l)}'
  const changeCall = 'const a=r||`change_${s}`,o=(n=t.taState)[a]??(n[a]=new ci),l=y.from(e),c=l.get(0);if(o.push(t.idx,c,s,'
  for(const [site,replacement] of [
    // A v6 change call starts with its first evaluated sample. In particular
    // the right side of a short-circuited condition has no earlier call history.
    // Keep the upstream window for skipped bars and same-bar recalculations.
    [changeCall + 'l)', changeCall + 't.pineVersion===6?undefined:l)'],
    ['change:zg,','change:stockCheckedMomentum(zg,"change"),'],
    ['mom:k0,','mom:stockCheckedMomentum(k0,"mom"),'],
    ['roc:eb,','roc:stockCheckedMomentum(eb,"roc"),'],
    // A two-way cross retains the last unequal pair through a tie. The
    // directional variants compare to the last valid pair, including a tie.
    ['function No(t,e,i,r){','function No(t,e,i,r,skipEqual=false){'],
    ['if(!ri(u)&&!ri(h)){o=u,l=h;break}}if(a){const c=!ri(n)&&!ri(s);',
      'if(!ri(u)&&!ri(h)&&(!skipEqual||u!==h)){o=u,l=h;break}}if(a){const c=!ri(n)&&!ri(s)&&(!skipEqual||n!==s);'],
    ['No(t,r,y.from(e),y.from(i));if(isNaN(n)||isNaN(s)||isNaN(a)||isNaN(o))return!1;',
      'No(t,r,y.from(e),y.from(i),true);if(ri(n)||ri(s))return t.pineVersion===5?NaN:false;if(ri(a)||ri(o))return false;'],
    ['No(t,r,y.from(e),y.from(i));return a<=o&&n>s','No(t,r,y.from(e),y.from(i));return ri(n)||ri(s)?(t.pineVersion===5?NaN:false):a<=o&&n>s'],
    ['No(t,r,y.from(e),y.from(i));return a>=o&&n<s','No(t,r,y.from(e),y.from(i));return ri(n)||ri(s)?(t.pineVersion===5?NaN:false):a>=o&&n<s'],
    ['range:K0,','range:stockCheckedWindow(K0,"range"),'],
    ['return t.precision((o>Number.MIN_VALUE?o:Number.MIN_VALUE)-a.min())',
      'return Math.max(o,Number.MIN_VALUE)-a.min()'],
    ['function z0(t){return(e,i,...r)=>{const n=typeof r[r.length-1]',
      'function z0(t){return(e,i,...r)=>{const frame=stockTakeBuiltinFrame(r);const n=typeof r[r.length-1]'],
    ['if(!q0.includes(s))throw new le(', 'if(!q0.includes(s))throw stockBuiltinRuntimeError(t,"RE10005",'],
    ['"ta.pivot_point_levels");if(o&&s==="Woodie")throw new le(',
      '"ta.pivot_point_levels",frame);if(o&&s==="Woodie")throw stockBuiltinRuntimeError(t,"RE10128",'],
    ['"ta.pivot_point_levels");t.taState||', '"ta.pivot_point_levels",frame);t.taState||'],
    // The eleven levels are used directly in later expressions. Give each bar
    // its own array so a script can edit it without overwriting the fixed levels.
    ['return new G(f.map(d=>t.precision(d)),W.float,t)}}function U0',
      'return new G(f.slice(),W.float,t)}}function U0'],
    ['percentile_linear_interpolation:R0,percentile_nearest_rank:O0,percentrank:V0,',
      'percentile_linear_interpolation:stockCheckedWindow(R0,"percentile_linear_interpolation"),'+
      'percentile_nearest_rank:stockCheckedWindow(O0,"percentile_nearest_rank"),percentrank:stockCheckedWindow(V0,"percentrank"),'],
    // Rank is a count of preceding samples. Scale the integer numerator
    // before division and keep the full result for subsequent Pine calls.
    ['return t.precision(l/s*100)}}function L0', 'return (l*100)/s}}function L0'],
    // The native stochastic keeps its full value for smoothing and crosses.
    ['function Ws(t,e,i){return Number.isNaN(i)?(e.cur=e.prev,e.prev):(e.cur=i,t.precision(i))}',
      'function Ws(t,e,i){return e.cur=Number.isNaN(i)?e.prev:i}'],
    // Numeric windows skip non-finite inputs without changing what direct
    // comparisons or arithmetic see in the source series.
    ['ri(c)||o.push(c,t.idx)', 'Number.isFinite(c)&&o.push(c,t.idx)'],
    ['Ks=t=>t==null||Number.isNaN(t)', 'Ks=t=>!Number.isFinite(t)'],
    ['xb=(t,e)=>Number.isNaN(t)?e:t', 'xb=(t,e)=>Number.isFinite(t)?t:e'],
    ['if(o==null||isNaN(o))return NaN;let l=a.prevInitCount,c=a.prevInitSum,u=a.prevEma;',
      `if(!Number.isFinite(o)){
        a.currentEma=a.prevEma;a.currentInitSum=a.prevInitSum;a.currentInitCount=a.prevInitCount;
        a.currentResidual=a.prevResidual;
        return NaN;
      }let l=a.prevInitCount,c=a.prevInitSum,u=a.prevEma;`],
    ['if(o==null||Number.isNaN(o))return a.currentRma=a.prevRma',
      'if(!Number.isFinite(o))return a.currentRma=a.prevRma'],
    // Keep the unrounded seed, recursive EMA, and first difference when another
    // calculation consumes them, as in a triple-smoothed logarithmic return.
    ['a.prevEma=a.currentEma,a.prevInitSum=a.currentInitSum', 'a.prevEma=a.currentEma,a.prevResidual=a.currentResidual,a.prevInitSum=a.currentInitSum'],
    ['if(c+=o,l++,a.currentInitSum=c,a.currentInitCount=l,l===n){const f=c/n;return a.currentEma=f,t.precision(f)}',
      'a.currentResidual=(a.prevResidual??0)+globalThis.stockPineSumResidual(c,o,c+o);'+
      'c+=o;l++;a.currentInitSum=c;a.currentInitCount=l;if(l===n)return a.currentEma=(c+a.currentResidual)/n;'],
    ['const h=2/(n+1),p=o*h+u*(1-h);return a.currentEma=p,t.precision(p)',
      'const h=2/(n+1);return a.currentEma=u+h*(o-u)'],
    ['const u=c-o.h.at(s);return t.precision(u)', 'return c-o.h.at(s)'],
    ['if(isNaN(s))return n.currentCumulativeSum=n.prevCumulativeSum,NaN',
      'if(!Number.isFinite(s))return n.currentCumulativeSum=n.prevCumulativeSum,NaN'],
    ['if(A===0)return t.precision(0);const te=F/A;', 'if(A===0)return NaN;const te=F/A;'],
    // RCI leaves a missing bar's slot untouched and returns the prior result.
    // A later call sees the value last written to that slot, or zero.
    ['write(e,i){const r=this.ring.slot(e);this.remove(this.ring.valueOf(r),r),this.ring.write(e,i),this.insert(i,r)}',
      `step(index,value){
        const ring=this.ring,slot=ring.slot(index);
        if(this.index!==index){
          this.index=index;
          this.previousResult=this.result??NaN;
          this.previousSlot=[ring.vals[slot],ring.bars[slot],ring.byCall[slot]];
          this.written=false;
        }
        if(Number.isNaN(value)){
          if(this.written){
            this.remove(ring.valueOf(slot),slot);
            [ring.vals[slot],ring.bars[slot],ring.byCall[slot]]=this.previousSlot;
            this.insert(ring.valueOf(slot),slot);
            this.written=false;
          }
          return false;
        }
        this.remove(ring.valueOf(slot),slot);
        ring.write(index,value);
        this.insert(value,slot);
        this.written=true;
        return true;
      }`],
    ['if(o.write(l,c??NaN),n<2||l<n)return NaN;', `if(!o.step(l,c??NaN))return o.result=o.previousResult;
      if(n<2||l<n)return o.result=NaN;`],
    ['if(Number.isNaN(k)||l-w<0)return NaN;u.stalePrefill(T,l-w)&&(f=!0)',
      'if(l-w<0)return o.result=NaN;(Number.isNaN(k)||u.stalePrefill(T,l-w))&&(f=!0)'],
    ['w.push(u.read(l-k));const T=Z0(w,n);return Number.isNaN(T)?NaN:t.precision(T)',
      'w.push(u.read(l-k)||0);const T=Z0(w,n);return o.result=Number.isNaN(T)?NaN:t.precision(T)'],
    ['return v===0?NaN:t.precision(m/Math.sqrt(_*v)*100)', 'return o.result=v===0?NaN:t.precision(m/Math.sqrt(_*v)*100)'],
    ['c+1<e&&t[i[c+1]]===t[i[l]]', 'c+1<e&&Math.abs(t[i[c+1]]-t[i[l]])<=1e-10'],
    ['k+1<E.length&&E[k+1]===E[w]', 'k+1<E.length&&Math.abs(E[k+1]-E[w])<=1e-10'],
    [previousInsert,'this.lastTick=s;this.held.length-this.head>r;)this.dropOldest();'],
    ['const N=E.values();let w=0;for(let T=0;T<s;T++)w+=N[T];return w/s','return pineMomentMean(E.values())'],
    ['if([u,h,p,f,d].some(_=>Number.isNaN(_)))return NaN;const g=f-u*u,m=d-h*h;return g<=0||m<=0?t.precision(0):t.precision((p-u*h)/Math.sqrt(g*m))',
      'return pineCorrelation(u,h,p,f,d)'],
    ['this.held.length-this.head<r&&o.size>this.held.length-this.head;){const l=o.at(this.held.length-this.head);',
      'this.held.length-this.head<r&&o.size>this.held.length-this.head+1;){const l=o.at(this.held.length-this.head+1);'],
    ['this.insert(l)}return this.held.length-this.head<r?void 0:this.arr}commit(){this.undoLog.length=0,',
      `this.insert(l)}
      this.insert(a);
      this.held.push(a);
      this.undoLog.push(()=>this.held.pop());
      if(this.held.length-this.head>r)this.dropOldest();
      return this.held.length-this.head<r?void 0:this.arr;
    }
    dropOldest(){
      const first=this.held[this.head++];
      this.undoLog.push(()=>this.head--);
      this.removeValue(first);
    }
    commit(){this.undoLog.length=0,`],
    ['if(this.nan===0&&!Ci(e))return pn(i,e);let r=0;for(;r<i.length&&!(e<i[r]);)r++;return r',
      'if(this.nan===0&&!Ci(e))return bs(i,e);let r=0;for(;r<i.length&&!(e<=i[r]);)r++;return r'],
  ]){
    if(source.split(site).length!==2)throw Error('Revalidate the PineTS series window adapter at '+site)
    source=source.replace(site,()=>replacement)
  }
  return 'import { pineMomentMean, pineCorrelation } from "stock-pine-moments";\n'+source+`
    function stockCheckedMomentum(make,name){
      return context=>{
        const calculate=make(context);
        return (...args)=>{
          const directPrice=args.at(-1)?.directPrice===true;
          const frame=stockTakeBuiltinFrame(args);
          if(context.pineVersion===6){
            const defaultLength=name==="change"&&(args.length===1||typeof args[1]==="string");
            const length=defaultLength?1:y.from(args[1]).get(0);
            const missing=length==null||Number.isNaN(length);
            if(missing||length<=0){
              const quoted=name==="change"?"''change''":"'"+name+"'";
              const message="Invalid value of the 'length' argument"+(missing?"":" ("+length+")")+
                " in the "+quoted+" function. It must "+(missing?"not be na":"be > 0.");
              throw stockBuiltinRuntimeError(context,missing?"RE10003":"RE10001",message,"ta."+name,frame);
            }
            if(length>5000){
              const path=name==="change"?"'change'":name==="mom"?"'mom'->'change'":directPrice?"roc":"'roc'->'offset'";
              throw stockBuiltinRuntimeError(context,"RE10004","The "+path+" function references too many historical candles ("+
                length+"), the limit is 5000.","ta."+name,frame);
            }
          }
          return calculate(...args);
        };
      };
    }
    function stockCheckedWindow(make,name){
      return context=>{
        const calculate=make(context), isPercentile=name.startsWith("percentile_"), frameIndex=isPercentile?4:3;
        return (...args)=>{
          const length=y.from(args[1]).get(0);
          const missing=length==null||Number.isNaN(length);
          if(missing&&isPercentile)return calculate(...args);
          if(missing||length<=0){
            const reason=missing ? " in the '"+name+"' function. It must not be na"
              : " ("+length+") in the '"+name+"' function. It must be > 0.";
            throw stockBuiltinRuntimeError(context,missing?"RE10003":"RE10001",
              "Invalid value of the 'length' argument"+reason,"ta."+name,args[frameIndex]);
          }
          return calculate(...args);
        };
      };
    }`
}
