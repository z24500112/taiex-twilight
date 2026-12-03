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
    // A precision rounds the scaled value half up and scales it back.
    ['if(!n)return gl(r);const s=10**n,a=Math.abs(r)*s*s;return!Number.isFinite(a)||a>=Number.MAX_SAFE_INTEGER?gl(r*s)/s:Math.sign(r)*Math.round(Math.round(a)/s)/s}',
      'if(!n)return gl(r);const s=10**n;return Math.round(r*s)/s}'],
  ]) {
    if (source.split(site).length !== 2) throw Error('Revalidate the PineTS math adapter at ' + site.slice(0, 60))
    source = source.replace(site, replacement)
  }
  return 'import * as stockLibm from "stock-pine-libm";\n' + source
}
