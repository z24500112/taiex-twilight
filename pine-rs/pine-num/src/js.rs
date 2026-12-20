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
    }
}
