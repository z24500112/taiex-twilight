// TradingView runs Pine on the Java platform. Its math.asin, math.acos and
// math.atan return java.lang.Math results, which delegate to StrictMath, the
// fdlibm algorithms. JavaScript engines implement these functions differently,
// so the last bit of a result can depend on the user's browser. These are
// ports of fdlibm 5.3, verified bit for bit against Java's StrictMath.
//
// ====================================================
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//
// Developed at SunSoft, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
// ====================================================

const buffer = new DataView(new ArrayBuffer(8))
function high(x: number) { buffer.setFloat64(0, x); return buffer.getInt32(0) }
function low(x: number) { buffer.setFloat64(0, x); return buffer.getUint32(4) }
function fromWords(hi: number, lo: number) { buffer.setInt32(0, hi | 0); buffer.setUint32(4, lo >>> 0); return buffer.getFloat64(0) }
// The value with the low 32 bits of x cleared.
function clearLow(x: number) { return fromWords(high(x), 0) }

const one = 1, huge = 1e300
const pio2Hi = fromWords(0x3FF921FB, 0x54442D18), pio2Lo = fromWords(0x3C91A626, 0x33145C07)
const pio4Hi = fromWords(0x3FE921FB, 0x54442D18), pi = fromWords(0x400921FB, 0x54442D18)
const pS0 = fromWords(0x3FC55555, 0x55555555), pS1 = fromWords(0xBFD4D612, 0x03EB6F7D),
  pS2 = fromWords(0x3FC9C155, 0x0E884455), pS3 = fromWords(0xBFA48228, 0xB5688F3B),
  pS4 = fromWords(0x3F49EFE0, 0x7501B288), pS5 = fromWords(0x3F023DE1, 0x0DFDF709),
  qS1 = fromWords(0xC0033A27, 0x1C8A2D4B), qS2 = fromWords(0x40002AE5, 0x9C598AC8),
  qS3 = fromWords(0xBFE6066C, 0x1B8D0159), qS4 = fromWords(0x3FB3B8C5, 0xB12E9282)

export function asin(x: number): number {
  let t = 0, w, p, q, c, r, s
  const hx = high(x), ix = hx & 0x7fffffff
  if (ix >= 0x3ff00000) {
    if (((ix - 0x3ff00000) | low(x)) === 0) return x * pio2Hi + x * pio2Lo
    return (x - x) / (x - x)
  } else if (ix < 0x3fe00000) {
    if (ix < 0x3e400000) {
      if (huge + x > one) return x
    } else t = x * x
    p = t * (pS0 + t * (pS1 + t * (pS2 + t * (pS3 + t * (pS4 + t * pS5)))))
    q = one + t * (qS1 + t * (qS2 + t * (qS3 + t * qS4)))
    w = p / q
    return x + x * w
  }
  w = one - Math.abs(x)
  t = w * 0.5
  p = t * (pS0 + t * (pS1 + t * (pS2 + t * (pS3 + t * (pS4 + t * pS5)))))
  q = one + t * (qS1 + t * (qS2 + t * (qS3 + t * qS4)))
  s = Math.sqrt(t)
  if (ix >= 0x3FEF3333) {
    w = p / q
    t = pio2Hi - (2.0 * (s + s * w) - pio2Lo)
  } else {
    w = clearLow(s)
    c = (t - w * w) / (s + w)
    r = p / q
    p = 2.0 * s * r - (pio2Lo - 2.0 * c)
    q = pio4Hi - 2.0 * w
    t = pio4Hi - (p - q)
  }
  return hx > 0 ? t : -t
}

export function acos(x: number): number {
  let z, p, q, r, w, s, c, df
  const hx = high(x), ix = hx & 0x7fffffff
  if (ix >= 0x3ff00000) {
    if (((ix - 0x3ff00000) | low(x)) === 0) return hx > 0 ? 0.0 : pi + 2.0 * pio2Lo
    return (x - x) / (x - x)
  }
  if (ix < 0x3fe00000) {
    if (ix <= 0x3c600000) return pio2Hi + pio2Lo
    z = x * x
    p = z * (pS0 + z * (pS1 + z * (pS2 + z * (pS3 + z * (pS4 + z * pS5)))))
    q = one + z * (qS1 + z * (qS2 + z * (qS3 + z * qS4)))
    r = p / q
    return pio2Hi - (x - (pio2Lo - x * r))
  } else if (hx < 0) {
    z = (one + x) * 0.5
    p = z * (pS0 + z * (pS1 + z * (pS2 + z * (pS3 + z * (pS4 + z * pS5)))))
    q = one + z * (qS1 + z * (qS2 + z * (qS3 + z * qS4)))
    s = Math.sqrt(z)
    r = p / q
    w = r * s - pio2Lo
    return pi - 2.0 * (s + w)
  }
  z = (one - x) * 0.5
  s = Math.sqrt(z)
  df = clearLow(s)
  c = (z - df * df) / (s + df)
  p = z * (pS0 + z * (pS1 + z * (pS2 + z * (pS3 + z * (pS4 + z * pS5)))))
  q = one + z * (qS1 + z * (qS2 + z * (qS3 + z * qS4)))
  r = p / q
  w = r * s + c
  return 2.0 * (df + w)
}

const atanHi = [fromWords(0x3FDDAC67, 0x0561BB4F), fromWords(0x3FE921FB, 0x54442D18),
  fromWords(0x3FEF730B, 0xD281F69B), fromWords(0x3FF921FB, 0x54442D18)]
const atanLo = [fromWords(0x3C7A2B7F, 0x222F65E2), fromWords(0x3C81A626, 0x33145C07),
  fromWords(0x3C700788, 0x7AF0CBBD), fromWords(0x3C91A626, 0x33145C07)]
const aT = [fromWords(0x3FD55555, 0x5555550D), fromWords(0xBFC99999, 0x9998EBC4), fromWords(0x3FC24924, 0x920083FF),
  fromWords(0xBFBC71C6, 0xFE231671), fromWords(0x3FB745CD, 0xC54C206E), fromWords(0xBFB3B0F2, 0xAF749A6D),
  fromWords(0x3FB10D66, 0xA0D03D51), fromWords(0xBFADDE2D, 0x52DEFD9A), fromWords(0x3FA97B4B, 0x24760DEB),
  fromWords(0xBFA2B444, 0x2C6A6C2F), fromWords(0x3F90AD3A, 0xE322DA11)]

export function atan(x: number): number {
  let id: number
  const hx = high(x), ix = hx & 0x7fffffff
  if (ix >= 0x44100000) {
    if (ix > 0x7ff00000 || (ix === 0x7ff00000 && low(x) !== 0)) return x + x
    return hx > 0 ? atanHi[3] + atanLo[3] : -atanHi[3] - atanLo[3]
  }
  if (ix < 0x3fdc0000) {
    if (ix < 0x3e200000) {
      if (huge + x > one) return x
    }
    id = -1
  } else {
    x = Math.abs(x)
    if (ix < 0x3ff30000) {
      if (ix < 0x3fe60000) { id = 0; x = (2.0 * x - one) / (2.0 + x) } else { id = 1; x = (x - one) / (x + one) }
    } else if (ix < 0x40038000) { id = 2; x = (x - 1.5) / (one + 1.5 * x) } else { id = 3; x = -1.0 / x }
  }
  const z = x * x, w = z * z
  const s1 = z * (aT[0] + w * (aT[2] + w * (aT[4] + w * (aT[6] + w * (aT[8] + w * aT[10])))))
  const s2 = w * (aT[1] + w * (aT[3] + w * (aT[5] + w * (aT[7] + w * aT[9]))))
  if (id < 0) return x - x * (s1 + s2)
  const result = atanHi[id] - ((x * (s1 + s2) - atanLo[id]) - x)
  return hx < 0 ? -result : result
}

// The remaining java.lang.Math functions that Pine exposes.
export { sin, cos, tan, exp, log, log10, pow } from './pine-intel-libm.ts'
