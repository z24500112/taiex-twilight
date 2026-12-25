// The names and anchors below are from the pinned PineTS browser distribution.
export function adaptPineDirection(source:string) {
  for (const [name, marker, body] of [
    ['t0', '`dmi_${n}_${s}`', `return (lengthArg, smoothingArg, id) => {
      const length = y.from(lengthArg).get(0), smoothing = y.from(smoothingArg).get(0);
      const states = t.taState ??= {};
      const key = id || "dmi_" + length + "_" + smoothing;
      const saved = states[key];
      const previous = saved?.index === t.idx ? saved.previous : saved?.current;
      const current = pineDmi(previous, t.get(t.data.high, 0), t.get(t.data.low, 0),
        t.idx > 0 ? t.get(t.data.close, 1) : NaN, length, smoothing);
      states[key] = {index:t.idx, previous, current};
      return [[current.plus, current.minus, current.adx]];
    }`],
    ['cb', '`supertrend_${y.from(e).get(0)}_${n}`', `return (factorArg, lengthArg, id) => {
      const factor = y.from(factorArg).get(0), length = y.from(lengthArg).get(0);
      const states = t.taState ??= {};
      const key = id || "supertrend_" + factor + "_" + length;
      const saved = states[key];
      const previous = saved?.index === t.idx ? saved.previous : saved?.current;
      const current = pineSupertrend(previous, t.get(t.data.high, 0), t.get(t.data.low, 0), t.get(t.data.close, 0),
        t.idx > 0 ? t.get(t.data.close, 1) : NaN, factor, length, t.idx);
      states[key] = {index:t.idx, previous, current};
      return [[current.line, current.direction]];
    }`],
  ]){
    const start = source.indexOf(`function ${name}(t){`)
    const end = source.indexOf('function ', start + 9)
    if (start < 0 || end < 0 || !source.slice(start, end).includes(marker))
      throw Error('Revalidate PineTS DMI and Supertrend adapters')
    source = source.slice(0, start) + `function ${name}(t){${body}}\n` + source.slice(end)
  }
  for (const [before, after] of [
    // The volume pressure series retain the unrounded quotient, including na on flat bars.
    ['if(a===0)return t.precision(0);const o=(2*i-r-n)/a*s;return t.precision(o)',
      'return a===0?NaN:(2*i-r-n)/a*s'],
    ['if(o===0)return t.precision(0);const l=(i-r)/o*a;return t.precision(l)',
      'return o===0?NaN:(i-r)/o*a'],
    // Volume indicators feed downstream calculations with the full v6 float.
    // Keep their existing committed/tentative state for intrabar recalculation.
    ['t.precision(r.prevCumulativeSum);const l=s-a', 'stockVolumeValue(t,r.prevCumulativeSum);const l=s-a'],
    ['t.precision(r.prevCumulativeSum);let l=0;if(!isNaN(o))', 'stockVolumeValue(t,r.prevCumulativeSum);let l=0;if(!isNaN(o))'],
    ['r.currentCumulativeSum=u,t.precision(u)', 'r.currentCumulativeSum=u,stockVolumeValue(t,u)'],
    ['r.currentCumulativeSum=c,t.precision(c)', 'r.currentCumulativeSum=c,stockVolumeValue(t,c)'],
    ['if(isNaN(s))return i.tentativeOBV=0,t.precision(0);',
      'if(t.pineVersion===6&&t.idx===0)return i.tentativeOBV=0,NaN;if(isNaN(s))return i.tentativeOBV=0,0;'],
    ['i.tentativeOBV=a,t.precision(a)', 'i.tentativeOBV=a,stockVolumeValue(t,a)'],
    ['r.currentCumulativeSum=o,t.precision(o)',
      'r.currentCumulativeSum=o,t.pineVersion===6&&t.idx===0?NaN:stockVolumeValue(t,o)'],
    ['r.tentativeNVI=p,t.precision(p)', 'r.tentativeNVI=p,stockVolumeValue(t,p)'],
    ['r.tentativePVI=p,t.precision(p)', 'r.tentativePVI=p,stockVolumeValue(t,p)'],
    // VWMA divides the two moving averages, with one rounding step in each mean.
    ['return!l||!c?NaN:t.precision(l.sum/c.sum)',
      'return!l||!c?NaN:t.pineVersion===6?(l.sum/n)/(c.sum/n):t.precision(l.sum/c.sum)'],
    // The change of a price that is as it was can be 1e-15: Pine takes that for none.
    ['return this.volume.get(e)*(this.up?r<=0?0:i:r>=0?0:i)', 'return this.volume.get(e)*(this.up?r<=1e-10?0:i:r>=-1e-10?0:i)'],
    ['a.up,n,!1,f*(p<=0?0:u))', 'a.up,n,!1,f*(p<=1e-10?0:u))'],
    ['a.down,n,!1,f*(p>=0?0:u))', 'a.down,n,!1,f*(p>=-1e-10?0:u))'],
    ['const v=100-100/(1+m/_);return t.precision(v)', 'const v=100-100/(1+m/_);return stockVolumeValue(t,v)'],
    ['if(!s)return isNaN(m)?NaN:t.precision(m)', 'if(!s)return stockVolumeValue(t,m)'],
    ['return[[t.precision(m),t.precision(m+_*E),t.precision(m-_*E)]]',
      'return[[stockVolumeValue(t,m),stockVolumeValue(t,m+_*E),stockVolumeValue(t,m-_*E)]]'],
    ['o.ring.size?o.ring.at(0):l.get(1);o.push(t.idx,u,1);const p=u-h,f=c.get(0);',
      'o.ring.size?o.ring.at(0):NaN;o.push(t.idx,u,1);const p=u-h,f=c.get(0);'],
    ['l.ring.size?l.ring.at(0):s.get(1);l.push(t.idx,c,1);const h=c-u,',
      'l.ring.size?l.ring.at(0):NaN;l.push(t.idx,c,1);const h=c-u,'],
    ['if(!p||!f)return NaN;const d=p.sum+f.sum;if(d===0)return t.precision(0);const g=100*(p.sum-f.sum)/d;return t.precision(g)',
      'if(!p||!f)return NaN;const d=p.sum+f.sum;return d===0?NaN:100*(p.sum-f.sum)/d'],
    // COG's numerator adds the newest price first. The order matters for
    // fractional weekly prices and a length that changes from bar to bar.
    ['new ci(2));u.push(t.idx,a.get(0),s,a);const h=xe(t,`${r}_sum`,a,s)',
      'new ci());u.push(t.idx,a.get(0),s,a);const h=xe(t,`${r}_sum`,a,s)'],
    ['o=h.sum,l=(s+1)*p.sum(s)-p.wsum(s)',
      'o=h.sum;const samples=p.view(s);for(let offset=0;offset<s;offset++)l+=samples[s-1-offset]*(offset+1)'],
    ['if(o===0)return NaN;const c=-l/o;return t.precision(c)', 'return o===0?NaN:-l/o'],
    ['return d===1&&(_>v?', 'return d===1&&t.idx===1&&(_>v?'],
    ['prevIsBelow:!1,prevBarIndex:0,currentResult:', 'prevIsBelow:!1,prevBarIndex:0,previousCall:-1,secondCall:-1,currentResult:'],
    ['c.prevBarIndex=c.currentBarIndex),c.lastIdx=t.idx);',
      'c.prevBarIndex=c.currentBarIndex,c.secondCall=c.previousCall,c.previousCall=c.lastIdx),c.lastIdx=t.idx);'],
    ['v=t.get(t.data.close,1),E=t.get(t.data.high,1),N=t.get(t.data.low,1),w=t.get(t.data.high,2),T=t.get(t.data.low,2);',
      `previousOffset=t.idx-c.previousCall,
       secondOffset=previousOffset===1?t.idx-c.secondCall:previousOffset,
       v=t.get(t.data.close,previousOffset),E=t.get(t.data.high,previousOffset),N=t.get(t.data.low,previousOffset),
       w=t.get(t.data.high,secondOffset),T=t.get(t.data.low,secondOffset);`],
    ['function hb(t){return(e,i)=>{let r=!0;', 'function hb(t){return(e,i)=>{let r=!1;'],
    // Time and calendar names are callable series. Tuple return expressions
    // use Context.get instead of the transpiler's direct __value shortcut.
    ['get(e,i){if((i==null||Number.isNaN(i))',
      'get(e,i){if(e instanceof dl||e instanceof Ti)e=e.__value;if((i==null||Number.isNaN(i))'],
    ['n===i&&(r==="-"||r==="/"||r==="%")&&(s=!0)',
      'n===i&&(r==="-"||r==="/"||r==="%"||r==="*"&&e.right.operator==="%")&&(s=!0)'],
  ]){
    if (source.split(before).length !== 2) throw Error('Revalidate the PineTS indicator or tuple adapter at '+before)
    source = source.replace(before, () => after)
  }
  return 'import { pineDmi, pineSupertrend } from "stock-pine-direction";\n'+source+`
    function stockVolumeValue(context, value) {
      return context.pineVersion === 6 ? value : context.precision(value);
    }`
}
