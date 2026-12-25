// SPDX-License-Identifier: AGPL-3.0-only

//! JavaScript number semantics the engine itself relies on (DESIGN.md §2.8):
//! `Number.prototype.toString`, `toExponential()`, `Math.round`,
//! `Math.max`/`Math.min`, `Math.sign`. Rust's own functions differ on ties,
//! signed zeros and NaN, so these are written out.

/// `Number.prototype.toString()` (and `String(x)`): the shortest round-trip
/// digits, in plain notation for decimal exponents in [-7, 21), otherwise
/// as `d.ddde+n`.
pub fn number_to_string(value: f64) -> String {
    if value.is_nan() {
        return "NaN".to_string();
    }
    if value.is_infinite() {
        return if value > 0.0 { "Infinity" } else { "-Infinity" }.to_string();
    }
    if value == 0.0 {
        return "0".to_string();
    }
    let sign = if value < 0.0 { "-" } else { "" };
    let (digits, exponent) = shortest_digits(value.abs());
    let k = digits.len() as i32;
    let n = exponent + 1;
    let body = if k <= n && n <= 21 {
        let mut s = digits.clone();
        s.extend(std::iter::repeat_n('0', (n - k) as usize));
        s
    } else if 0 < n && n <= 21 {
        format!("{}.{}", &digits[..n as usize], &digits[n as usize..])
    } else if -6 < n && n <= 0 {
        format!("0.{}{}", "0".repeat((-n) as usize), digits)
    } else {
        let e = n - 1;
        let e_sign = if e < 0 { '-' } else { '+' };
        if k == 1 {
            format!("{}e{}{}", digits, e_sign, e.abs())
        } else {
            format!("{}.{}e{}{}", &digits[..1], &digits[1..], e_sign, e.abs())
        }
    };
    format!("{sign}{body}")
}

/// The shortest round-trip decimal digits of a positive finite `value` and
/// the decimal exponent of the first digit: `(digits, e)` with
/// `value ≈ d.ddd × 10^e`. These are the digits of `toString` and of
/// `toExponential()` without an argument: among the shortest digit strings
/// that read back as `value`, the one closest to it, and of two equally
/// close the even one (Number::toString, step 5). Rust's `{:e}` gives the
/// shortest closest digits but resolves an exact tie the other way
/// (262616225085966.125 prints as ...966.13; JavaScript prints ...966.12).
pub fn shortest_digits(value: f64) -> (String, i32) {
    let (digits, exponent) = split_exponent(&format!("{:e}", value));
    let k = digits.len();
    // An exact tie needs the exact expansion to end in a 5 right after the
    // k digits; the k + 1 significant digits show whether that is possible.
    let (wider, wider_exponent) = split_exponent(&format!("{:.*e}", k, value));
    if wider_exponent != exponent || !wider.ends_with('5') {
        return (digits, exponent);
    }
    // 767 significant digits hold any double exactly.
    let (exact, exact_exponent) = split_exponent(&format!("{:.*e}", 800, value));
    let tail = &exact[k..];
    if exact_exponent != exponent || !tail.starts_with('5') || !tail[1..].bytes().all(|b| b == b'0')
    {
        return (digits, exponent);
    }
    // value lies exactly halfway between low and low + 1 (k digits each).
    let low = exact[..k].to_string();
    let candidate = if low.as_bytes()[k - 1] % 2 == 0 {
        low
    } else {
        increment(&low)
    };
    if candidate.len() == k && candidate != digits && reads_back(&candidate, exponent, value) {
        let trimmed = candidate.trim_end_matches('0');
        return (trimmed.to_string(), exponent);
    }
    (digits, exponent)
}

/// `d.ddde±x` → ("dddd", x).
fn split_exponent(sci: &str) -> (String, i32) {
    let (mantissa, exponent) = sci.split_once('e').expect("exponent");
    let exponent: i32 = exponent.parse().expect("exponent digits");
    (mantissa.chars().filter(|c| *c != '.').collect(), exponent)
}

/// A decimal digit string plus one ("129" → "130").
fn increment(digits: &str) -> String {
    let mut bytes = digits.as_bytes().to_vec();
    let mut i = bytes.len();
    while i > 0 {
        i -= 1;
        if bytes[i] == b'9' {
            bytes[i] = b'0';
        } else {
            bytes[i] += 1;
            return String::from_utf8(bytes).expect("digits");
        }
    }
    let mut out = String::from("1");
    out.push_str(std::str::from_utf8(&bytes).expect("digits"));
    out
}

fn reads_back(digits: &str, exponent: i32, value: f64) -> bool {
    format!("{}.{}e{}", &digits[..1], &digits[1..], exponent)
        .parse::<f64>()
        .is_ok_and(|v| v == value)
}

/// `Math.round`: the nearest integer, ties towards +∞; `-0` and values in
/// [-0.5, 0) give `-0`.
pub fn math_round(x: f64) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x;
    }
    if x > 0.0 && x < 0.5 {
        return 0.0;
    }
    if (-0.5..0.0).contains(&x) {
        return -0.0;
    }
    let floor = x.floor();
    if x - floor >= 0.5 {
        floor + 1.0
    } else {
        floor
    }
}

/// `Math.sign`: keeps `±0` and NaN.
pub fn math_sign(x: f64) -> f64 {
    if x.is_nan() || x == 0.0 {
        x
    } else if x > 0.0 {
        1.0
    } else {
        -1.0
    }
}

/// `Math.max` of numbers: NaN if any is NaN, `+0` above `-0`, `-Infinity`
/// for none.
pub fn math_max(values: impl IntoIterator<Item = f64>) -> f64 {
    let mut best = f64::NEG_INFINITY;
    let mut nan = false;
    for v in values {
        if v.is_nan() {
            nan = true;
        } else if v > best || (v == 0.0 && best == 0.0 && best.is_sign_negative()) {
            best = v;
        }
    }
    if nan {
        f64::NAN
    } else {
        best
    }
}

/// `Math.min` of numbers: NaN if any is NaN, `-0` below `+0`, `+Infinity`
/// for none.
pub fn math_min(values: impl IntoIterator<Item = f64>) -> f64 {
    let mut best = f64::INFINITY;
    let mut nan = false;
    for v in values {
        if v.is_nan() {
            nan = true;
        } else if v < best || (v == 0.0 && best == 0.0 && v.is_sign_negative()) {
            best = v;
        }
    }
    if nan {
        f64::NAN
    } else {
        best
    }
}

/// `Number(x.toFixed(n))`, `n` at most 40: the exact value rounded at the
/// `n`th decimal, a tie away from zero (Rust's formatting takes the even one).
pub fn to_fixed(x: f64, n: usize) -> f64 {
    let size = x.abs();
    if !x.is_finite() || size >= 1e21 {
        return x;
    }
    let rounded = near_decimal(size, n).unwrap_or_else(|| written_fixed(size, n));
    if x < 0.0 {
        -rounded
    } else {
        rounded
    }
}

/// [`to_fixed`] of a size that is not near the middle between two decimals: the
/// product with the power of ten is off by less than that, and the quotient of
/// two whole numbers is the number nearest to the decimal.
fn near_decimal(size: f64, n: usize) -> Option<f64> {
    let power = *POWERS.get(n)?;
    let scaled = size * power;
    if scaled >= 1_099_511_627_776.0 || (scaled.fract() - 0.5).abs() < 1e-3 {
        return None;
    }
    Some(scaled.round() / power)
}

const POWERS: [f64; 13] = [
    1.0, 1e1, 1e2, 1e3, 1e4, 1e5, 1e6, 1e7, 1e8, 1e9, 1e10, 1e11, 1e12,
];

/// How many decimals the shortest text of a number has (`String(x)`).
pub fn decimals(x: f64) -> usize {
    let short = |n: &usize| {
        let whole = (x * POWERS[*n]).round();
        whole.abs() < 1e15 && whole / POWERS[*n] == x
    };
    if let Some(n) = (0..POWERS.len()).find(short) {
        return n;
    }
    let text = number_to_string(x);
    let behind = |s: &str| s.split_once('.').map_or(0, |(_, d)| d.len());
    match text.split_once("e-") {
        Some((mantissa, exponent)) => {
            exponent.parse::<usize>().expect("an exponent") + behind(mantissa)
        }
        None => behind(&text),
    }
}

/// [`to_fixed`] by the text.
fn written_fixed(size: f64, n: usize) -> f64 {
    // A tie has exactly `n + 1` binary decimals: `x * 2^(n + 1)` is odd.
    let scaled = size * 2f64.powi(n as i32 + 1);
    let tie = scaled < 9_007_199_254_740_992.0 && scaled % 2.0 == 1.0;
    let size = if tie { size.next_up() } else { size };
    format!("{size:.n$}").parse().expect("a number")
}

/// `Number(x.toPrecision(p))`: `p` significant digits, a tie away from zero.
pub fn to_precision(x: f64, p: usize) -> f64 {
    if !x.is_finite() || x == 0.0 {
        return x + 0.0;
    }
    let size = x.abs();
    // A tie is a 5 with nothing behind it.
    let wider = format!("{size:.p$e}");
    let digit = wider.split('e').next().and_then(|m| m.bytes().last());
    let tie = digit == Some(b'5') && {
        let exact = format!("{size:.800e}");
        let (mantissa, _) = exact.split_once('e').expect("an exponent");
        let rest = &mantissa.as_bytes()[p + 1..];
        rest[0] == b'5' && rest[1..].iter().all(|b| *b == b'0')
    };
    let size = if tie { size.next_up() } else { size };
    let rounded: f64 = format!("{size:.*e}", p - 1).parse().expect("a number");
    if x < 0.0 {
        -rounded
    } else {
        rounded
    }
}

/// `ToInt32`.
pub fn to_int32(x: f64) -> i32 {
    if !x.is_finite() {
        return 0;
    }
    let t = x.trunc() % 4294967296.0;
    let t = if t < 0.0 { t + 4294967296.0 } else { t };
    (t as u64 as u32) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn to_string_matches_javascript() {
        for (x, s) in [
            (1.0, "1"),
            (0.1 + 0.2, "0.30000000000000004"),
            (1e21, "1e+21"),
            (1e-7, "1e-7"),
            (123e-20, "1.23e-18"),
            (-0.0, "0"),
            (5e-324, "5e-324"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
            (0.000001, "0.000001"),
            (100.0, "100"),
            // Exact ties between two shortest candidates: the even one.
            (f64::from_bits(0x42ed_db23_59df_41c4), "262616225085966.12"),
        ] {
            assert_eq!(number_to_string(x), s);
        }
    }

    #[test]
    fn rounding_and_extremes() {
        assert_eq!(math_round(2.5), 3.0);
        assert_eq!(math_round(-2.5), -2.0);
        assert!(math_round(-0.4).is_sign_negative());
        assert_eq!(math_round(0.49999999999999994), 0.0);
        assert_eq!(math_round(4503599627370497.0), 4503599627370497.0);
        assert!(math_sign(-0.0).is_sign_negative());
        assert!(math_max([-0.0, 0.0]).is_sign_positive());
        assert!(math_min([0.0, -0.0]).is_sign_negative());
        assert!(math_max([1.0, f64::NAN, 2.0]).is_nan());
        assert_eq!(math_max([]), f64::NEG_INFINITY);
        assert_eq!(to_int32(4294967297.0), 1);
        assert_eq!(to_int32(-1.5), -1);
        assert_eq!(to_int32(2147483648.0), -2147483648);
        assert_eq!(shortest_digits(1.005), ("1005".to_string(), 0));
        assert_eq!(to_fixed(2.5, 0), 3.0);
        assert_eq!(to_fixed(-0.125, 2), -0.13);
        assert_eq!(to_fixed(1.005, 2), 1.0);
        assert_eq!(to_fixed(0.375, 2), 0.38);
        assert_eq!(to_fixed(1e21, 2), 1e21);
        assert!(to_fixed(-0.001, 2).is_sign_negative() && !to_fixed(-0.0, 2).is_sign_negative());
        assert_eq!(to_precision(2.5, 1), 3.0);
        assert_eq!(to_precision(1234567890.5, 10), 1234567891.0);
        assert_eq!(to_precision(12345678915.0, 10), 12345678920.0);
        assert_eq!(to_precision(0.1 + 0.2, 10), 0.3);
        assert_eq!(to_precision(-1.25, 2), -1.3);
    }

    /// The short way gives what the text gives, near a middle too.
    #[test]
    fn fixed_decimals_without_a_text() {
        let mut state = 7u64;
        let mut next = || {
            state = state
                .wrapping_mul(6_364_136_223_846_793_005)
                .wrapping_add(1_442_695_040_888_963_407);
            (state >> 11) as f64 / 9_007_199_254_740_992.0
        };
        let mut short = 0;
        for i in 0..400_000 {
            let n = i % 13;
            let whole = (next() * 10f64.powi(i as i32 % 9)).floor();
            let size = match i % 4 {
                0 => next() * 10f64.powi(i as i32 % 11 - 3),
                1 => (whole + 0.5) / POWERS[n],
                2 => whole / POWERS[n],
                _ => (whole * 0.05 * (1.0 + (next() - 0.5) * 1e-15)).abs(),
            };
            if let Some(rounded) = near_decimal(size, n) {
                assert_eq!(
                    rounded.to_bits(),
                    written_fixed(size, n).to_bits(),
                    "{size} {n}"
                );
                short += 1;
            }
        }
        assert!(short > 250_000, "{short}");
        for (x, n) in [
            (0.05, 2),
            (1.0, 0),
            (0.25, 2),
            (1e-7, 7),
            (2.5e-9, 10),
            (0.1 + 0.2, 17),
            (123.456, 3),
            (5e-324, 324),
            (1e21, 0),
            (0.0, 0),
        ] {
            assert_eq!(decimals(x), n, "{x}");
        }
    }
}
