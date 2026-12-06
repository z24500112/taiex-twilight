// Adapt the pinned PineTS math namespace to the results of TradingView's Java
// runtime. The probe testdata/pine-tv-taiwan-v6-math-20261203.pine compares
// every bar from 2021 with the native values.
export function adaptPineMath(source: string) {
  for (const [site, replacement] of [
    // Java's Math.asin, Math.acos and Math.atan are the fdlibm algorithms, and
    // its sin, cos and tan the Intel libm algorithms. exp, log, log10 and pow
    // are routed through the finite-result wrappers of pine-execution-build.ts.
    ['function Uy(t){return e=>Math.acos(y.from(e).get(0))}', 'function Uy(t){return e=>stockLibm.acos(y.from(e).get(0))}'],
    ['function Yy(t){return e=>Math.cos(y.from(e).get(0))}', 'function Yy(t){return e=>stockLibm.cos(y.from(e).get(0))}'],
    ['function x_(t){return e=>Math.sin(y.from(e).get(0))}', 'function x_(t){return e=>stockLibm.sin(y.from(e).get(0))}'],
    ['function O_(t){return e=>Math.tan(y.from(e).get(0))}', 'function O_(t){return e=>stockLibm.tan(y.from(e).get(0))}'],
    ['function Wy(t){return e=>Math.asin(y.from(e).get(0))}', 'function Wy(t){return e=>stockLibm.asin(y.from(e).get(0))}'],
    ['function Ky(t){return e=>Math.atan(y.from(e).get(0))}', 'function Ky(t){return e=>stockLibm.atan(y.from(e).get(0))}'],
    // The native conversions multiply first and then divide by the constant.
    ['return i==null||Number.isNaN(i)?NaN:i*(180/Math.PI)}', 'return i==null||Number.isNaN(i)?NaN:i*180/Math.PI}'],
    ['return i==null||Number.isNaN(i)?NaN:i*(Math.PI/180)}', 'return i==null||Number.isNaN(i)?NaN:i*Math.PI/180}'],
    // TradingView keeps the full double result of the built-ins. The context
    // rounds to ten decimals only when a caller names the precision.
    ['precision(e,i=10){if(typeof e!="number")return e;const r=i===10?Ln.PRECISION_EPSILON:10**i;return Math.abs(e)*r<2**53?Math.round(e*r)/r:e}',
      'precision(e,i){if(typeof e!="number"||i===void 0)return e;const r=10**i;return Math.abs(e)*r<2**53?Math.round(e*r)/r:e}'],
    // ALMA normalizes its Gaussian weights first; the weights use Java's exp.
    ['const L=Math.exp(-Math.pow(F-N,2)/(2*w*w));T.push(L),k+=L}', 'const L=stockLibm.exp(-((F-N)*(F-N))/(2*w*w));T.push(L),k+=L}'],
    // RMA updates as (previous*(length-1)+value)/length.
    ['const h=1/n,p=o*h+u*(1-h);return a.currentRma=p,t.precision(p)}', 'const p=(u*(n-1)+o)/n;return a.currentRma=p,p}'],
    // RSI is `down == 0 ? 100 : up == 0 ? 0 : 100 - 100 / (1 + up / down)`
    // with Pine's 1e-10 equality: on a flat 1-minute stretch the native value
    // turns 100 on the bar the falling average drops below 1e-10 (2330,
    // 2026-11-24 12:05, testdata/pine-tv-taiwan-v6-ta-oscillators-20261203-1).
    ['const g=u===0?100:100-100/(1+c/u);return t.precision(g)', 'const g=Math.abs(u)<=1e-10?100:Math.abs(c)<=1e-10?0:100-100/(1+c/u);return t.precision(g)'],
    ['const d=u===0?100:100-100/(1+c/u);return t.precision(d)', 'const d=Math.abs(u)<=1e-10?100:Math.abs(c)<=1e-10?0:100-100/(1+c/u);return t.precision(d)'],
    // ROC is 100*(value-previous)/previous.
    ['const u=o.h.at(s),h=(c-u)/u*100;return t.precision(h)}', 'const u=o.h.at(s),h=100*(c-u)/u;return h}'],
    // The final HMA weighting adds the window from its oldest sample.
    ['let d=0,g=0;for(let _=0;_<a;_++){const v=a-_;d+=f.at(_)*v,g+=v}const m=d/g;return t.precision(m)}',
      'let d=0,g=0;for(let _=a-1;_>=0;_--){const v=a-_;d+=f.at(_)*v,g+=v}const m=d/g;return m}'],
    // linreg fits x = 1..length from the oldest sample, adding the window from
    // the oldest sample: slope (n*Sxy - Sx*Sy)/(n*Sxx - Sx*Sx), intercept
    // Sy/n - slope*Sx/n + slope at the oldest bar, and the value
    // intercept + slope*(length - 1 - offset). The window step returns the
    // samples, oldest first, instead of rolling sums.
    [',!this.seriesForm)return this.slots.step(e,i,r,n);const s=this.carry.h;if(!(!Ir(r)||s.size<r||s.nas(r)>0))return[s.sum(r),s.wsum(r)]}}',
      ',!this.seriesForm){if(!this.slots.step(e,i,r,n))return;const w=[];for(let u=r-1;u>=0;u--)w.push(this.slots.ring.read(e-u));return w}const s=this.carry.h;if(!(!Ir(r)||s.size<r||s.nas(r)>0))return Array.from(s.view(r))}}'],
    ['const h=s,p=h*(h-1)/2,f=(h-1)*h*(2*h-1)/6,d=u[0],g=u[1]-u[0],m=h*f-p*p;if(m===0)return l.line?t.precision(l.line[1]+l.line[0]*(s-1-a)):NaN;const _=(h*g-p*d)/m,v=(d-_*p)/h;l.line=[_,v];const E=v+_*(s-1-a);return t.precision(E)}}',
      'const h=s;let p=0,d=0,f=0,g=0;for(let k=0;k<h;k++){const x=k+1,w=u[k];p+=x,d+=w,f+=x*x,g+=x*w}const m=h*f-p*p;if(m===0)return l.line?l.line[1]+l.line[0]*(s-1-a):NaN;const _=(h*g-p*d)/m,v=d/h-_*p/h+_;l.line=[_,v];return v+_*(s-1-a)}}'],
    // The EMAs inside tsi, kc and kcw update as previous + alpha*(value - previous),
    // unlike ta.ema's value*alpha + previous*(1 - alpha).
    ['v=u*p+v*(1-p);', 'v=v+p*(u-v);'],
    ['w=h*d+w*(1-d),', 'w=w+d*(h-w),'],
    ['F=v*f+F*(1-f);', 'F=F+f*(v-F);'],
    ['A=w*g+A*(1-g),', 'A=A+g*(w-A),'],
    // tsi seeds each EMA with the compensated mean of its first samples.
    ['(_+=u,m===a&&(v=_/a))', '(_+=u,((l.stockSeed??={}).p1??={})[t.idx]=u,m===a&&(v=pineSeedMean(l.stockSeed.p1,a)))'],
    ['(N+=h,E===a&&(w=N/a))', '(N+=h,((l.stockSeed??={}).a1??={})[t.idx]=h,E===a&&(w=pineSeedMean(l.stockSeed.a1,a)))'],
    ['(k+=v,T===s&&(F=k/s))', '(k+=v,((l.stockSeed??={}).p2??={})[t.idx]=v,T===s&&(F=pineSeedMean(l.stockSeed.p2,s)))'],
    ['(q+=w,L===s&&(A=q/s))', '(q+=w,((l.stockSeed??={}).a2??={})[t.idx]=w,L===s&&(A=pineSeedMean(l.stockSeed.a2,s)))'],
    ['const A=2/(k+1),te=T*A+q*(1-A);', 'const A=2/(k+1),te=q+A*(T-q);'],
    ['const q=2/(T+1),A=w*q+L*(1-q);', 'const q=2/(T+1),A=L+q*(w-L);'],
    // kcw is (upper - lower) / basis.
    ['const v=2*_*o/m;return t.precision(v)', 'const v=((m+_*o)-(m-_*o))/m;return v'],
    // wpr is 100 * (close - highest) / (highest - lowest).
    ['const d=(h-o)/f*-100;return t.precision(d)', 'const d=100*(o-h)/f;return d'],
    // wpr is na when the window's highest equals its lowest. With a zero mean
    // deviation cci is nz(cci[1]): the previous bar's value through a flat hour
    // in the native 5-minute probe, and 0 after an na bar or from the start in
    // the native v6 band report.
    ['f=h-p;if(f===0)return t.precision(0);', 'f=h-p;if(f===0)return NaN;'],
    ['if(!u||l.h.size<s)return NaN;const h=u.sum/s,p=l.h.view(s);let f=0;for(let m=0;m<s;m++)f+=Math.abs(p[s-1-m]-h);const d=f/s;if(d===0)return 0;const g=(c-h)/(.015*d);return t.precision(g)}}',
      't.idx!==l.stockBar&&(l.stockPrevious=l.stockValue,l.stockBar=t.idx);if(!u||l.h.size<s)return l.stockValue=NaN;const h=u.sum/s,p=l.h.view(s);let f=0;for(let m=0;m<s;m++)f+=Math.abs(p[s-1-m]-h);const d=f/s;l.stockValue=d===0?(Number.isNaN(l.stockPrevious??NaN)?0:l.stockPrevious):(c-h)/(.015*d);return l.stockValue}}'],
    // rci is 100 * covariance / (stdev of the time ranks * stdev of the price
    // ranks), each divided by the length.
    ['return o===0?NaN:s/Math.sqrt(a*o)*100}', 'return o===0?NaN:s/e*100/(Math.sqrt(a/e)*Math.sqrt(o/e))}'],
    ['return o.result=v===0?NaN:t.precision(m/Math.sqrt(_*v)*100)', 'return o.result=v===0?NaN:m/n*100/(Math.sqrt(_/n)*Math.sqrt(v/n))'],
    // Array statistics as in the native arrays probe: avg is the plain sum
    // divided by the count; variance and stdev use the plain sums s and q,
    // q/n - m*m, or q/(n-1) - s/(n-1)*m for the sample; percentrank is
    // 100*(count-1)/(size-1). standardize follows avg and stdev.
    ['for(const n of e.array){const s=Number(n);isNaN(s)||(r++,i+=(s-i)/r)}return r===0?NaN:t.precision(i)}}',
      'for(const n of e.array){const s=Number(n);isNaN(s)||(r++,i+=s)}return r===0?NaN:i/r}}'],
    ['const a=r-1;return a<=0?NaN:(s-1)/a*100}}', 'const a=r-1;return a<=0?NaN:100*(s-1)/a}}'],
    ['!i&&o>1&&(c=c*o/(o-1)),', '!i&&o>1&&(c=a/(o-1)-s/(o-1)*l),'],
    ['const s=r/n;let a=0;for(const l of e.array){const c=Number(l);!isNaN(c)&&c!==null&&c!==void 0&&(a+=(c-s)*(c-s))}const o=i?n:n-1;return o<=0?NaN:t.precision(a/o)}}',
      'const s=r/n;let a=0;for(const l of e.array){const c=Number(l);!isNaN(c)&&c!==null&&c!==void 0&&(a+=c*c)}const o=i?n:n-1;return o<=0?NaN:i?a/n-s*s:a/(n-1)-r/(n-1)*s}}'],
    // matrix.det eliminates with partial pivoting (the largest magnitude in
    // the column, the first on a tie): the native v6 Cramer example gives a
    // base determinant of -5.999999999999999 and x0 = 1.0000000000000002.
    ['let s=n;for(;s<e&&i[s][n]===0;)s++;if(s===e)return 0;s!==n&&([i[n],i[s]]=[i[s],i[n]],r*=-1)',
      'let s=n;for(let a=n+1;a<e;a++)Math.abs(i[a][n])>Math.abs(i[s][n])&&(s=a);if(i[s][n]===0)return 0;s!==n&&([i[n],i[s]]=[i[s],i[n]],r*=-1)'],
    // matrix.inv uses TradingView's LU solve (pineMatrixInverse in
    // src/pine-matrix.ts, imported by the collections adapter).
    ['function $n(t){const e=t.length;if(e===0)return[];const i=new Array(e);for(let n=0;n<e;n++){i[n]=new Array(2*e);for(let s=0;s<e;s++)i[n][s]=t[n][s];for(let s=0;s<e;s++)i[n][e+s]=n===s?1:0}for(let n=0;n<e;n++){let s=Math.abs(i[n][n]),a=n;for(let l=n+1;l<e;l++){const c=Math.abs(i[l][n]);c>s&&(s=c,a=l)}if(s<1e-14)return t.map(l=>l.map(()=>NaN));if(a!==n){const l=i[n];i[n]=i[a],i[a]=l}const o=i[n][n];for(let l=n;l<2*e;l++)i[n][l]/=o;for(let l=0;l<e;l++){if(l===n)continue;const c=i[l][n];if(c!==0)for(let u=n;u<2*e;u++)i[l][u]-=c*i[n][u]}}const r=new Array(e);for(let n=0;n<e;n++){r[n]=new Array(e);for(let s=0;s<e;s++)r[n][s]=i[n][e+s]}return r}',
      'function $n(t){return pineMatrixInverse(t)??t.map(l=>l.map(()=>NaN))}'],
    // Market buys fill before sells at the open. An entry that reverses a
    // position still pending on the bar keeps the quantity fixed when it was
    // placed: the native probe buys 700 for "Add" ahead of the 1,700-share
    // "Short" reversal. Pyramiding is checked when an entry is placed, not
    // again when it fills: the native fills probe (2330 daily, 2021-07) fills
    // a fourth "L" placed while two entries were open, with pyramiding 3.
    ['if(e.category==="entry"&&Math.sign(s.position_size)===$e(e.direction)&&Xu(s,$e(e.direction))){e.status="cancelled";return}',
      'if(!1){e.status="cancelled";return}'],
    // A market entry is rejected when it is placed if the quantity it adds to
    // the position held at the time, at the bar's close, needs more margin than
    // the equity. The native "A" buy of 400 at 2,440 against 975,240 never
    // fills (the short it reverses is still pending), while a 1,700-share
    // "Short" reversing 1,200 held needs only 500. The fill check keeps the fill
    // price ("X" at 2,205).
    ['if(T<=0&&!k)return;const F=k?Math.abs(m)+T:T,L=y.from(t.data.openTime).get(0),',
      'if(T<=0&&!k)return;const F=k?Math.abs(m)+T:T,stockHeld=g.position_size,stockClosing=stockHeld!==0&&Math.sign(stockHeld)!==d?Math.min(Math.abs(stockHeld),F):0;if(v==="market"&&Tr(F-stockClosing,_,d===1?g.config.margin_long??100:g.config.margin_short??100,t.pine?.syminfo?.pointvalue??1)>g.equity)return;const L=y.from(t.data.openTime).get(0),'],
    // An entry that reverses a position still pending on the bar and cannot
    // be afforded is rejected whole, not cut to its own quantity: the native
    // "A" buy of 400 at 2,410 against 975,240 of equity never fills.
    ['te=F>w&&e._reversesPending&&c===0&&q>0&&!A(e.qty-q)&&A(q)', 'te=!1'],
    // The new side of a reversing entry is one trade, even when the position
    // shrank between placement and fill: the native "L" entry buys 200 against
    // 50 left short and opens a single 150-share trade.
    ['const h=e._base_qty;h!==void 0&&c>h+1e-9?(vn(t,e.id,s,h,i,r,e.comment,h/e.qty),vn(t,e.id,s,c-h,i,r,e.comment,(c-h)/e.qty)):vn(t,e.id,s,c,i,r,e.comment,c/e.qty)',
      'vn(t,e.id,s,c,i,r,e.comment,c/e.qty)'],
    // Trade-level percentages divide first and then multiply by 100 (the
    // excursion and closed-trade returns are in pine-broker-build.ts).
    ['return g!==0?100*d/g:NaN}', 'return g!==0?d/g*100:NaN}'],
    // Strategy summary values as in the native strategy probe: percentages
    // divide first and then multiply by 100; the average trade percentages
    // average each trade's profit over its entry cost before multiplying by
    // 100; the average trade values keep ten significant digits.
    ['return!e||!e.initial_capital?0:100*e.netprofit/e.initial_capital}}', 'return!e||!e.initial_capital?0:e.netprofit/e.initial_capital*100}}'],
    ['return!e||!e.initial_capital?0:100*e.grossprofit/e.initial_capital}}', 'return!e||!e.initial_capital?0:e.grossprofit/e.initial_capital*100}}'],
    ['return!e||!e.initial_capital?0:100*e.grossloss/e.initial_capital}}', 'return!e||!e.initial_capital?0:e.grossloss/e.initial_capital*100}}'],
    ['return i?100*e.openprofit/i:0}}', 'return i?e.openprofit/i*100:0}}'],
    ['const i=t.pine?.syminfo?.pointvalue??1;let r=0;for(const n of e.closedtrades){const s=ws(n,i);s!==0&&(r+=100*(n.profit??0)/s)}return r/e.closedtrades.length}}',
      'const i=t.pine?.syminfo?.pointvalue??1;let r=0;for(const n of e.closedtrades){const s=ws(n,i);s!==0&&(r+=(n.profit??0)/s)}return r/e.closedtrades.length*100}}'],
    ['const i=t.pine?.syminfo?.pointvalue??1;let r=0;for(const n of e.closedtrades)if((n.profit??0)>0){const s=ws(n,i);s!==0&&(r+=100*(n.profit??0)/s)}return r/e.wintrades}}',
      'const i=t.pine?.syminfo?.pointvalue??1;let r=0;for(const n of e.closedtrades)if((n.profit??0)>0){const s=ws(n,i);s!==0&&(r+=(n.profit??0)/s)}return r/e.wintrades*100}}'],
    ['const i=t.pine?.syminfo?.pointvalue??1;let r=0;for(const n of e.closedtrades)if((n.profit??0)<0){const s=ws(n,i);s!==0&&(r+=100*(n.profit??0)/s)}return r/e.losstrades}}',
      'const i=t.pine?.syminfo?.pointvalue??1;let r=0;for(const n of e.closedtrades)if((n.profit??0)<0){const s=ws(n,i);s!==0&&(r+=(n.profit??0)/s)}return r/e.losstrades*100}}'],
    ['e.closedtrades.length===0?NaN:e.netprofit/e.closedtrades.length}}', 'e.closedtrades.length===0?NaN:pineSignificant(e.netprofit/e.closedtrades.length,10)}}'],
    ['return!e||e.wintrades===0?NaN:e.wintrades_total_profit/e.wintrades}}', 'return!e||e.wintrades===0?NaN:pineSignificant(e.wintrades_total_profit/e.wintrades,10)}}'],
    ['return!e||e.losstrades===0?NaN:e.grossloss/e.losstrades}}', 'return!e||e.losstrades===0?NaN:pineSignificant(e.grossloss/e.losstrades,10)}}'],
    // A precision rounds half away from zero on the decimal form: -1.005 to
    // two places is -1.01 in the native numeric fixtures.
    ['if(!n)return gl(r);const s=10**n,a=Math.abs(r)*s*s;return!Number.isFinite(a)||a>=Number.MAX_SAFE_INTEGER?gl(r*s)/s:Math.sign(r)*Math.round(Math.round(a)/s)/s}',
      'if(!n)return gl(r);return pineRoundDecimals(r,n)}'],
  ]) {
    if (source.split(site).length !== 2) throw Error('Revalidate the PineTS math adapter at ' + site.slice(0, 60))
    source = source.replace(site, replacement)
  }
  return 'import * as stockLibm from "stock-pine-libm";\n' + source
}
