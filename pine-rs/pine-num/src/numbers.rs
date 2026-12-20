// SPDX-License-Identifier: AGPL-3.0-only

//! The number helpers of the JavaScript engine (`web/src/pine-numbers.ts`).

/// Pine calculations retain finite values only: an infinity becomes `na`.
/// The JavaScript engine wraps `math.exp`, `math.log`, `math.log10` and
/// `math.pow` (and integer division in v1 to v5) in this.
#[inline]
pub fn finite_pine_number(value: f64) -> f64 {
    if value.is_finite() {
        value
    } else {
        f64::NAN
    }
}

/// The residual of adding two binary64 values. An EMA's seed retains this
/// term even if the next term cancels its running sum.
#[inline]
pub fn pine_sum_residual(total: f64, term: f64, next: f64) -> f64 {
    if total.abs() >= term.abs() {
        (total - next) + term
    } else {
        (term - next) + total
    }
}

/// Multiplication keeps the sign of infinity supplied by an operand. Overflow
/// from two finite operands produces `na`.
#[inline]
pub fn pine_multiply(left: f64, right: f64) -> f64 {
    let result = left * right;
    if left.is_finite() && right.is_finite() {
        finite_pine_number(result)
    } else {
        result
    }
}

/// A plotted value, or `None` for `na` and magnitudes from 1e100 up.
#[inline]
pub fn pine_plot_number(value: f64) -> Option<f64> {
    (value.abs() < 1e100).then_some(value)
}

/// The natural logarithm rounded from a 160-bit fixed-point evaluation, as the
/// JavaScript engine computes `math.log` of Pine v1 to v5 scripts (the legacy
/// runtime, `web/pine-legacy-build.ts`).
///
/// ln(m) is evaluated as 2*atanh((m-1)/(m+1)). Working in binary fixed point
/// keeps range reduction and addition of exponent*ln(2) from rounding twice.
/// Sixteen mantissa intervals bound the series argument by 1/33 per call.
pub fn pine_log(value: f64) -> f64 {
    if value.is_nan() || value <= 0.0 || value.is_infinite() {
        return f64::NAN;
    }
    if value == 1.0 {
        return 0.0;
    }
    // Normalize subnormal inputs before extracting the implicit leading bit.
    let shift = if value < f64::MIN_POSITIVE { 52 } else { 0 };
    let bits = (value * pow2(shift)).to_bits();
    let exponent = (bits >> 52) as i64 - 1023 - shift as i64;
    let mantissa = (1u64 << 52) | (bits & ((1u64 << 52) - 1));
    let bin = mantissa >> 48;
    let residual = log_ratio(mantissa, bin << 48);
    let tables = log_tables();
    let positive = tables.mantissa[(bin - 16) as usize].add(&residual);
    let scaled = tables.two.mul_small(exponent.unsigned_abs());
    let total = if exponent >= 0 {
        positive.add(&scaled).to_f64()
    } else if positive.ge(&scaled) {
        positive.sub(&scaled).to_f64()
    } else {
        -scaled.sub(&positive).to_f64()
    };
    total / pow2(LOG_BITS)
}

/// The bits of the fixed-point fractions.
const LOG_BITS: u32 = 160;

#[inline]
fn pow2(exponent: u32) -> f64 {
    f64::from_bits(u64::from(1023 + exponent) << 52)
}

struct LogTables {
    two: Wide,
    mantissa: [Wide; 16],
}

fn log_tables() -> &'static LogTables {
    static TABLES: std::sync::OnceLock<LogTables> = std::sync::OnceLock::new();
    TABLES.get_or_init(|| LogTables {
        two: log_ratio(2, 1),
        mantissa: std::array::from_fn(|i| log_ratio(16 + i as u64, 16)),
    })
}

/// ln(numerator/denominator) * 2^160, truncated as the JavaScript BigInt
/// evaluation truncates, for numerator >= denominator.
fn log_ratio(numerator: u64, denominator: u64) -> Wide {
    debug_assert!(numerator >= denominator);
    let x = Wide::from_u64(numerator - denominator)
        .shl(LOG_BITS)
        .div_small(numerator + denominator);
    let x2 = x.mul(&x).shr(LOG_BITS);
    let mut sum = x;
    let mut power = x;
    let mut odd = 3u64;
    while !power.is_zero() {
        power = power.mul(&x2).shr(LOG_BITS);
        sum = sum.add(&power.div_small(odd));
        odd += 2;
    }
    sum.add(&sum)
}

/// A 384-bit unsigned integer, least significant limb first. The values of
/// `pine_log` stay below 2^330.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
struct Wide([u64; 6]);

impl Wide {
    const LIMBS: usize = 6;

    fn from_u64(value: u64) -> Self {
        let mut limbs = [0; Self::LIMBS];
        limbs[0] = value;
        Wide(limbs)
    }

    fn is_zero(&self) -> bool {
        self.0.iter().all(|&l| l == 0)
    }

    fn add(&self, other: &Wide) -> Wide {
        let mut out = [0; Self::LIMBS];
        let mut carry = false;
        for (i, limb) in out.iter_mut().enumerate() {
            let (s, c1) = self.0[i].overflowing_add(other.0[i]);
            let (s, c2) = s.overflowing_add(u64::from(carry));
            *limb = s;
            carry = c1 || c2;
        }
        debug_assert!(!carry);
        Wide(out)
    }

    /// self - other, for self >= other.
    fn sub(&self, other: &Wide) -> Wide {
        let mut out = [0; Self::LIMBS];
        let mut borrow = false;
        for (i, limb) in out.iter_mut().enumerate() {
            let (d, b1) = self.0[i].overflowing_sub(other.0[i]);
            let (d, b2) = d.overflowing_sub(u64::from(borrow));
            *limb = d;
            borrow = b1 || b2;
        }
        debug_assert!(!borrow);
        Wide(out)
    }

    fn ge(&self, other: &Wide) -> bool {
        for i in (0..Self::LIMBS).rev() {
            if self.0[i] != other.0[i] {
                return self.0[i] > other.0[i];
            }
        }
        true
    }

    /// The product; both operands' bit lengths sum to at most 384.
    fn mul(&self, other: &Wide) -> Wide {
        let mut out = [0u64; Self::LIMBS];
        for i in 0..Self::LIMBS {
            if self.0[i] == 0 {
                continue;
            }
            let mut carry = 0u128;
            for j in 0..Self::LIMBS - i {
                let t =
                    u128::from(self.0[i]) * u128::from(other.0[j]) + u128::from(out[i + j]) + carry;
                out[i + j] = t as u64;
                carry = t >> 64;
            }
            debug_assert!(carry == 0);
        }
        Wide(out)
    }

    fn mul_small(&self, factor: u64) -> Wide {
        let mut out = [0u64; Self::LIMBS];
        let mut carry = 0u128;
        for (i, limb) in out.iter_mut().enumerate() {
            let t = u128::from(self.0[i]) * u128::from(factor) + carry;
            *limb = t as u64;
            carry = t >> 64;
        }
        debug_assert!(carry == 0);
        Wide(out)
    }

    /// The quotient, truncated.
    fn div_small(&self, divisor: u64) -> Wide {
        let mut out = [0u64; Self::LIMBS];
        let mut remainder = 0u128;
        for i in (0..Self::LIMBS).rev() {
            let current = (remainder << 64) | u128::from(self.0[i]);
            out[i] = (current / u128::from(divisor)) as u64;
            remainder = current % u128::from(divisor);
        }
        Wide(out)
    }

    fn shl(&self, bits: u32) -> Wide {
        let (limbs, bits) = ((bits / 64) as usize, bits % 64);
        let mut out = [0u64; Self::LIMBS];
        for i in (limbs..Self::LIMBS).rev() {
            let source = i - limbs;
            out[i] = self.0[source] << bits;
            if bits > 0 && source > 0 {
                out[i] |= self.0[source - 1] >> (64 - bits);
            }
        }
        debug_assert!(bits == 0 || self.0[Self::LIMBS - 1 - limbs] >> (64 - bits) == 0);
        Wide(out)
    }

    fn shr(&self, bits: u32) -> Wide {
        let (limbs, bits) = ((bits / 64) as usize, bits % 64);
        let mut out = [0u64; Self::LIMBS];
        for (i, limb) in out.iter_mut().enumerate().take(Self::LIMBS - limbs) {
            let source = i + limbs;
            *limb = self.0[source] >> bits;
            if bits > 0 && source + 1 < Self::LIMBS {
                *limb |= self.0[source + 1] << (64 - bits);
            }
        }
        Wide(out)
    }

    fn bit_length(&self) -> u32 {
        for i in (0..Self::LIMBS).rev() {
            if self.0[i] != 0 {
                return 64 * i as u32 + (64 - self.0[i].leading_zeros());
            }
        }
        0
    }

    fn bit(&self, index: u32) -> bool {
        (self.0[(index / 64) as usize] >> (index % 64)) & 1 == 1
    }

    /// The nearest binary64 value, ties to even, as JavaScript's
    /// Number(bigint) rounds.
    fn to_f64(self) -> f64 {
        let length = self.bit_length();
        if length <= 64 {
            return self.0[0] as f64;
        }
        let drop = length - 53;
        let mut mantissa = self.shr(drop).0[0];
        let half = self.bit(drop - 1);
        let sticky = (0..drop - 1).any(|i| self.bit(i));
        if half && (sticky || mantissa & 1 == 1) {
            mantissa += 1;
        }
        // mantissa <= 2^53, so the product is exact.
        mantissa as f64 * pow2(drop)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pine_log_retains_binary64_precision_across_exponent_boundaries() {
        // web/tests/pine-worker.test.mjs
        for (x, expected) in [
            (1.0, 0.0),
            (2445.0, 7.801800401908973),
            (f64::MIN_POSITIVE, -708.3964185322641),
            (f64::from_bits(1), -744.4400719213812),
            (f64::MAX, 709.782712893384),
            (1.0 + f64::EPSILON, 2.2204460492503128e-16),
            (1.0 - f64::EPSILON / 2.0, -1.1102230246251565e-16),
        ] {
            assert_eq!(pine_log(x).to_bits(), f64::to_bits(expected), "{x}");
        }
        for value in [0.0, -1.0, f64::INFINITY, f64::NAN, -0.0, f64::NEG_INFINITY] {
            assert!(pine_log(value).is_nan(), "{value}");
        }
    }

    #[test]
    fn number_helpers() {
        assert!(finite_pine_number(f64::INFINITY).is_nan());
        assert_eq!(finite_pine_number(-2.5), -2.5);
        assert!(pine_multiply(1e300, 1e300).is_nan());
        assert_eq!(pine_multiply(f64::INFINITY, -2.0), f64::NEG_INFINITY);
        assert_eq!(pine_multiply(3.0, 4.0), 12.0);
        assert_eq!(pine_plot_number(1e99), Some(1e99));
        assert_eq!(pine_plot_number(-1e100), None);
        assert_eq!(pine_plot_number(f64::NAN), None);
        assert_eq!(pine_sum_residual(1.0, 1e-17, 1.0), 1e-17);
        assert_eq!(pine_sum_residual(1e-17, 1.0, 1.0), 1e-17);
    }

    #[test]
    fn wide_rounding_is_ties_to_even() {
        // 2^53 + 1 is a tie between 2^53 and 2^53 + 2: even wins.
        let tie = Wide::from_u64(1).shl(53).add(&Wide::from_u64(1)).shl(70);
        assert_eq!(tie.to_f64(), 2f64.powi(53 + 70));
        let above = tie.add(&Wide::from_u64(1));
        assert_eq!(above.to_f64(), (2f64.powi(53) + 2.0) * 2f64.powi(70));
        // 2^53 + 3 is a tie between 2^53 + 2 (odd mantissa) and 2^53 + 4.
        let odd_tie = Wide::from_u64(1).shl(53).add(&Wide::from_u64(3)).shl(70);
        assert_eq!(odd_tie.to_f64(), (2f64.powi(53) + 4.0) * 2f64.powi(70));
        // Values of 64 bits or fewer convert directly.
        assert_eq!(Wide::from_u64(u64::MAX).to_f64(), 2f64.powi(64));
    }
}
