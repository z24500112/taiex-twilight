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
    // ROC is 100*(value-previous)/previous.
    ['const u=o.h.at(s),h=(c-u)/u*100;return t.precision(h)}', 'const u=o.h.at(s),h=100*(c-u)/u;return h}'],
    // The final HMA weighting adds the window from its oldest sample.
    ['let d=0,g=0;for(let _=0;_<a;_++){const v=a-_;d+=f.at(_)*v,g+=v}const m=d/g;return t.precision(m)}',
      'let d=0,g=0;for(let _=a-1;_>=0;_--){const v=a-_;d+=f.at(_)*v,g+=v}const m=d/g;return m}'],
    // A precision rounds the scaled value half up and scales it back.
    ['if(!n)return gl(r);const s=10**n,a=Math.abs(r)*s*s;return!Number.isFinite(a)||a>=Number.MAX_SAFE_INTEGER?gl(r*s)/s:Math.sign(r)*Math.round(Math.round(a)/s)/s}',
      'if(!n)return gl(r);const s=10**n;return Math.round(r*s)/s}'],
  ]) {
    if (source.split(site).length !== 2) throw Error('Revalidate the PineTS math adapter at ' + site.slice(0, 60))
    source = source.replace(site, replacement)
  }
  return 'import * as stockLibm from "stock-pine-libm";\n' + source
}
