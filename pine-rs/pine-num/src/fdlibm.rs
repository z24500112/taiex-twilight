// SPDX-License-Identifier: AGPL-3.0-only
//
// TradingView runs Pine on the Java platform. Its math.asin, math.acos and
// math.atan return java.lang.Math results, which delegate to StrictMath, the
// fdlibm algorithms. These are ports of fdlibm 5.3 (via web/src/pine-libm.ts),
// verified bit for bit against Java's StrictMath and Math.
//
// ====================================================
// Copyright (C) 1993 by Sun Microsystems, Inc. All rights reserved.
//
// Developed at SunSoft, a Sun Microsystems, Inc. business.
// Permission to use, copy, modify, and distribute this
// software is freely granted, provided that this notice
// is preserved.
// ====================================================

//! fdlibm 5.3 `asin`, `acos` and `atan` (Java's StrictMath, and Math on
//! OpenJDK 17).

#[inline(always)]
fn high(x: f64) -> i32 {
    (x.to_bits() >> 32) as i32
}

#[inline(always)]
fn low(x: f64) -> u32 {
    x.to_bits() as u32
}

const fn from_words(hi: u32, lo: u32) -> f64 {
    f64::from_bits(((hi as u64) << 32) | lo as u64)
}

/// The value with the low 32 bits of x cleared.
#[inline(always)]
fn clear_low(x: f64) -> f64 {
    f64::from_bits(x.to_bits() & 0xffff_ffff_0000_0000)
}

const ONE: f64 = 1.0;
const HUGE: f64 = 1e300;
const PIO2_HI: f64 = from_words(0x3FF921FB, 0x54442D18);
const PIO2_LO: f64 = from_words(0x3C91A626, 0x33145C07);
const PIO4_HI: f64 = from_words(0x3FE921FB, 0x54442D18);
const PI: f64 = from_words(0x400921FB, 0x54442D18);
const PS0: f64 = from_words(0x3FC55555, 0x55555555);
const PS1: f64 = from_words(0xBFD4D612, 0x03EB6F7D);
const PS2: f64 = from_words(0x3FC9C155, 0x0E884455);
const PS3: f64 = from_words(0xBFA48228, 0xB5688F3B);
const PS4: f64 = from_words(0x3F49EFE0, 0x7501B288);
const PS5: f64 = from_words(0x3F023DE1, 0x0DFDF709);
const QS1: f64 = from_words(0xC0033A27, 0x1C8A2D4B);
const QS2: f64 = from_words(0x40002AE5, 0x9C598AC8);
const QS3: f64 = from_words(0xBFE6066C, 0x1B8D0159);
const QS4: f64 = from_words(0x3FB3B8C5, 0xB12E9282);

/// The rational approximation's numerator and denominator at t.
#[inline(always)]
fn rational(t: f64) -> (f64, f64) {
    let p = t * (PS0 + t * (PS1 + t * (PS2 + t * (PS3 + t * (PS4 + t * PS5)))));
    let q = ONE + t * (QS1 + t * (QS2 + t * (QS3 + t * QS4)));
    (p, q)
}

/// fdlibm `__ieee754_asin`.
// (x - x) / (x - x) is fdlibm's NaN for an argument outside [-1, 1].
#[allow(clippy::eq_op)]
pub fn asin(x: f64) -> f64 {
    let mut t = 0.0;
    let hx = high(x);
    let ix = hx & 0x7fffffff;
    if ix >= 0x3ff00000 {
        // |x| >= 1
        if ((ix - 0x3ff00000) as u32 | low(x)) == 0 {
            // asin(1) = +-pi/2 with inexact
            return x * PIO2_HI + x * PIO2_LO;
        }
        // asin(|x| > 1) is NaN
        return (x - x) / (x - x);
    } else if ix < 0x3fe00000 {
        // |x| < 0.5
        if ix < 0x3e400000 {
            // if |x| < 2**-27, return x with inexact if x != 0
            if HUGE + x > ONE {
                return x;
            }
        } else {
            t = x * x;
        }
        let (p, q) = rational(t);
        let w = p / q;
        return x + x * w;
    }
    // 1 > |x| >= 0.5
    let w = ONE - x.abs();
    let t = w * 0.5;
    let (p, q) = rational(t);
    let s = t.sqrt();
    let t = if ix >= 0x3FEF3333 {
        // if |x| > 0.975
        let w = p / q;
        PIO2_HI - (2.0 * (s + s * w) - PIO2_LO)
    } else {
        let w = clear_low(s);
        let c = (t - w * w) / (s + w);
        let r = p / q;
        let p = 2.0 * s * r - (PIO2_LO - 2.0 * c);
        let q = PIO4_HI - 2.0 * w;
        PIO4_HI - (p - q)
    };
    if hx > 0 {
        t
    } else {
        -t
    }
}

/// fdlibm `__ieee754_acos`.
#[allow(clippy::eq_op)]
pub fn acos(x: f64) -> f64 {
    let hx = high(x);
    let ix = hx & 0x7fffffff;
    if ix >= 0x3ff00000 {
        // |x| >= 1
        if ((ix - 0x3ff00000) as u32 | low(x)) == 0 {
            // |x| == 1
            return if hx > 0 { 0.0 } else { PI + 2.0 * PIO2_LO };
        }
        // acos(|x| > 1) is NaN
        return (x - x) / (x - x);
    }
    if ix < 0x3fe00000 {
        // |x| < 0.5
        if ix <= 0x3c600000 {
            // if |x| < 2**-57
            return PIO2_HI + PIO2_LO;
        }
        let z = x * x;
        let (p, q) = rational(z);
        let r = p / q;
        return PIO2_HI - (x - (PIO2_LO - x * r));
    } else if hx < 0 {
        // x < -0.5
        let z = (ONE + x) * 0.5;
        let (p, q) = rational(z);
        let s = z.sqrt();
        let r = p / q;
        let w = r * s - PIO2_LO;
        return PI - 2.0 * (s + w);
    }
    // x > 0.5
    let z = (ONE - x) * 0.5;
    let s = z.sqrt();
    let df = clear_low(s);
    let c = (z - df * df) / (s + df);
    let (p, q) = rational(z);
    let r = p / q;
    let w = r * s + c;
    2.0 * (df + w)
}

const ATAN_HI: [f64; 4] = [
    from_words(0x3FDDAC67, 0x0561BB4F), // atan(0.5)hi
    from_words(0x3FE921FB, 0x54442D18), // atan(1.0)hi
    from_words(0x3FEF730B, 0xD281F69B), // atan(1.5)hi
    from_words(0x3FF921FB, 0x54442D18), // atan(inf)hi
];
const ATAN_LO: [f64; 4] = [
    from_words(0x3C7A2B7F, 0x222F65E2), // atan(0.5)lo
    from_words(0x3C81A626, 0x33145C07), // atan(1.0)lo
    from_words(0x3C700788, 0x7AF0CBBD), // atan(1.5)lo
    from_words(0x3C91A626, 0x33145C07), // atan(inf)lo
];
const AT: [f64; 11] = [
    from_words(0x3FD55555, 0x5555550D),
    from_words(0xBFC99999, 0x9998EBC4),
    from_words(0x3FC24924, 0x920083FF),
    from_words(0xBFBC71C6, 0xFE231671),
    from_words(0x3FB745CD, 0xC54C206E),
    from_words(0xBFB3B0F2, 0xAF749A6D),
    from_words(0x3FB10D66, 0xA0D03D51),
    from_words(0xBFADDE2D, 0x52DEFD9A),
    from_words(0x3FA97B4B, 0x24760DEB),
    from_words(0xBFA2B444, 0x2C6A6C2F),
    from_words(0x3F90AD3A, 0xE322DA11),
];

/// fdlibm `atan`.
pub fn atan(x: f64) -> f64 {
    let mut x = x;
    let hx = high(x);
    let ix = hx & 0x7fffffff;
    if ix >= 0x44100000 {
        // if |x| >= 2^66
        if ix > 0x7ff00000 || (ix == 0x7ff00000 && low(x) != 0) {
            // NaN
            return x + x;
        }
        return if hx > 0 {
            ATAN_HI[3] + ATAN_LO[3]
        } else {
            -ATAN_HI[3] - ATAN_LO[3]
        };
    }
    let id = if ix < 0x3fdc0000 {
        // |x| < 0.4375
        if ix < 0x3e200000 {
            // |x| < 2^-29
            if HUGE + x > ONE {
                // raise inexact
                return x;
            }
        }
        None
    } else {
        x = x.abs();
        if ix < 0x3ff30000 {
            // |x| < 1.1875
            if ix < 0x3fe60000 {
                // 7/16 <= |x| < 11/16
                x = (2.0 * x - ONE) / (2.0 + x);
                Some(0)
            } else {
                // 11/16 <= |x| < 19/16
                x = (x - ONE) / (x + ONE);
                Some(1)
            }
        } else if ix < 0x40038000 {
            // |x| < 2.4375
            x = (x - 1.5) / (ONE + 1.5 * x);
            Some(2)
        } else {
            // 2.4375 <= |x| < 2^66
            x = -1.0 / x;
            Some(3)
        }
    };
    // end of argument reduction
    let z = x * x;
    let w = z * z;
    // break sum from i=0 to 10 aT[i]z**(i+1) into odd and even poly
    let s1 = z * (AT[0] + w * (AT[2] + w * (AT[4] + w * (AT[6] + w * (AT[8] + w * AT[10])))));
    let s2 = w * (AT[1] + w * (AT[3] + w * (AT[5] + w * (AT[7] + w * AT[9]))));
    let Some(id) = id else {
        return x - x * (s1 + s2);
    };
    let result = ATAN_HI[id] - ((x * (s1 + s2) - ATAN_LO[id]) - x);
    if hx < 0 {
        -result
    } else {
        result
    }
}
