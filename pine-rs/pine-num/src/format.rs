// SPDX-License-Identifier: AGPL-3.0-only

//! Number formatting as the bundle does it (DESIGN.md §1.8.4, §4 T42, T43):
//! `str.tostring` without a format (`xS`, PineTS `formatFloat`), Java
//! `DecimalFormat` patterns (`ju`, with the pattern parser `TV`), the volume
//! format (`RV`), Java `Double.toString` (`CV`, `array.join`). They all work
//! on the decimal digits of JavaScript's `String(x)` (`nm`), rounding them
//! either half up or half even, the even rule deciding a tie in the
//! shortest digits by the exact binary value (`im`, `SV`).

use std::cmp::Ordering;

use crate::js::{number_to_string, shortest_digits};

/// How a formatter rounds a tie in the shortest digits.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Rounding {
    /// `"halfUp"`: a 5 followed by nothing rounds away from zero.
    HalfUp,
    /// `"halfEven"`: decided by the exact binary value, an exact tie to
    /// the even digit.
    HalfEven,
}

/// `nm(x, shift)`: the digits of `String(x)` (`x` finite, `>= 0`) as integer
/// and fraction digits, the decimal point moved `shift` places right.
pub fn split_digits(x: f64, shift: i32) -> (String, String) {
    let text = number_to_string(x);
    // ^(\d+)(?:\.(\d+))?(?:e([+-]\d+))?$
    let (mantissa, exponent) = match text.split_once('e') {
        Some((m, e)) => (m, e.parse::<i32>().unwrap_or(0)),
        None => (text.as_str(), 0),
    };
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    if int.is_empty() || !int.bytes().all(|b| b.is_ascii_digit()) {
        return (text.clone(), String::new());
    }
    let mut digits = format!("{int}{frac}");
    let mut point = int.len() as i64 + i64::from(exponent) + i64::from(shift);
    if point <= 0 {
        digits = format!("{}{digits}", "0".repeat((1 - point) as usize));
        point = 1;
    }
    let point = point as usize;
    if point > digits.len() {
        digits.push_str(&"0".repeat(point - digits.len()));
    }
    let frac = digits.split_off(point);
    (digits, frac)
}

/// `SV(x, int, frac)`: the exact binary value of `x` (finite, `>= 0`)
/// against the decimal `int.frac`.
pub fn compare_exact(x: f64, int: &str, frac: &str) -> Ordering {
    // Every double has at most 1074 fraction digits; Rust prints the exact
    // expansion at a fixed precision.
    let exact = format!("{x:.1100}");
    let (xi, xf) = exact.split_once('.').unwrap_or((&exact, ""));
    let xi = xi.trim_start_matches('0');
    let di = int.trim_start_matches('0');
    match xi.len().cmp(&di.len()).then_with(|| xi.cmp(di)) {
        Ordering::Equal => {}
        other => return other,
    }
    let width = xf.len().max(frac.len());
    let a = xf.bytes().chain(std::iter::repeat(b'0')).take(width);
    let b = frac.bytes().chain(std::iter::repeat(b'0')).take(width);
    a.cmp(b)
}

/// `im(x, int, frac, n, mode)`: the digits rounded to `n` fraction digits.
pub fn round_digits(x: f64, int: &str, frac: &str, n: usize, mode: Rounding) -> (String, String) {
    if frac.len() <= n {
        return (int.to_string(), frac.to_string());
    }
    let mut kept = format!("{int}{}", &frac[..n]);
    let next = frac.as_bytes()[n] - b'0';
    let rest = &frac[n + 1..];
    let nonzero = |s: &str| s.bytes().any(|b| (b'1'..=b'9').contains(&b));
    let up = if next != 5 || nonzero(rest) {
        next >= 5
    } else if mode == Rounding::HalfUp {
        true
    } else if !nonzero(&kept) {
        false
    } else {
        match compare_exact(x, int, frac) {
            Ordering::Greater => true,
            Ordering::Equal => (kept.as_bytes()[kept.len() - 1] - b'0') % 2 == 1,
            Ordering::Less => false,
        }
    };
    if up {
        kept = increment(&kept);
    }
    let split = kept.len() - n;
    let frac = kept.split_off(split);
    (kept, frac)
}

/// A decimal digit string plus one in its last place.
fn increment(digits: &str) -> String {
    let mut bytes = digits.as_bytes().to_vec();
    let mut i = bytes.len();
    while i > 0 && bytes[i - 1] == b'9' {
        bytes[i - 1] = b'0';
        i -= 1;
    }
    if i > 0 {
        bytes[i - 1] += 1;
    } else {
        bytes.insert(0, b'1');
    }
    String::from_utf8(bytes).expect("digits")
}

/// `TV(pattern)`: prefix, number part (`#0,.`), suffix, and whether a `%`
/// outside quotes appears in the prefix or the suffix. `''` is a quote,
/// `'…'` quotes.
struct Pattern {
    prefix: String,
    number: String,
    suffix: String,
    percent: bool,
}

fn parse_pattern(pattern: &str) -> Pattern {
    let chars: Vec<char> = pattern.chars().collect();
    let mut i = 0;
    let mut percent = false;
    let is_number = |c: char| matches!(c, '#' | '0' | ',' | '.');
    let mut affix = |i: &mut usize, stop: &dyn Fn(char) -> bool| {
        let mut out = String::new();
        let mut quoted = false;
        while *i < chars.len() {
            let c = chars[*i];
            if c == '\'' {
                if chars.get(*i + 1) == Some(&'\'') {
                    out.push('\'');
                    *i += 2;
                    continue;
                }
                quoted = !quoted;
                *i += 1;
                continue;
            }
            if !quoted && stop(c) {
                break;
            }
            if !quoted && c == '%' {
                percent = true;
            }
            out.push(c);
            *i += 1;
        }
        out
    };
    let prefix = affix(&mut i, &is_number);
    let mut number = String::new();
    while i < chars.len() && is_number(chars[i]) {
        number.push(chars[i]);
        i += 1;
    }
    let suffix = affix(&mut i, &|_| false);
    Pattern {
        prefix,
        number,
        suffix,
        percent,
    }
}

/// `ju(x, pattern, mode)`: Java `DecimalFormat` as the bundle emulates it.
pub fn decimal_format(x: f64, pattern: &str, mode: Rounding) -> String {
    if !x.is_finite() {
        return number_to_string(x);
    }
    let p = parse_pattern(pattern);
    let mut parts = p.number.split('.');
    let int_pattern = parts.next().unwrap_or("");
    let frac_pattern = parts.next().unwrap_or("");
    let sign = if x < 0.0 { "-" } else { "" };
    if !p.number.contains(['#', '0']) {
        let (int, frac) = split_digits(x.abs(), 0);
        let (digits, _) = round_digits(x.abs(), &int, &frac, 0, mode);
        let digits = strip_leading_zeros_keep_one(&digits);
        let digits = if digits.is_empty() { "0" } else { digits };
        return format!("{sign}{}{}{digits}", p.prefix, p.suffix);
    }
    let scale = if p.percent { 100.0 } else { 1.0 };
    let min_int = int_pattern.matches('0').count();
    let group = match int_pattern.rfind(',') {
        Some(h) => int_pattern.len() - h - 1,
        None => 0,
    };
    let min_frac = frac_pattern.matches('0').count();
    let max_frac = frac_pattern.chars().count();
    let g = x.abs();
    let (int, frac) = split_digits(g, if p.percent { 2 } else { 0 });
    let (ri, rf) = round_digits(g * scale, &int, &frac, max_frac, mode);
    let zero = !format!("{ri}{rf}")
        .bytes()
        .any(|b| (b'1'..=b'9').contains(&b));
    let mut v = ri.trim_start_matches('0').to_string();
    let mut k = rf.clone();
    while k.chars().count() < max_frac {
        k.push('0');
    }
    while k.len() > min_frac && k.ends_with('0') {
        k.pop();
    }
    if v.len() < min_int {
        v = format!("{}{v}", "0".repeat(min_int - v.len()));
    }
    if v.is_empty() && min_frac == 0 {
        v = "0".to_string();
    }
    if group > 0 {
        v = group_digits(&v, group);
    }
    let sign = if x < 0.0 && (mode == Rounding::HalfEven || !zero) {
        "-"
    } else {
        ""
    };
    let fraction = if k.is_empty() {
        String::new()
    } else {
        format!(".{k}")
    };
    format!("{sign}{}{v}{fraction}{}", p.prefix, p.suffix)
}

/// `/^0+(?=\d)/` removed: leading zeros, keeping the last digit.
fn strip_leading_zeros_keep_one(digits: &str) -> &str {
    let trimmed = digits.trim_start_matches('0');
    if trimmed.is_empty() && !digits.is_empty() {
        &digits[digits.len() - 1..]
    } else {
        trimmed
    }
}

/// `v.replace(/\B(?=(\d{n})+(?!\d))/g, ",")`: a comma before every group
/// of `n` digits counted from the right, not at the start.
fn group_digits(v: &str, n: usize) -> String {
    // `v` is ASCII digits here.
    let bytes = v.as_bytes();
    let mut out = String::with_capacity(v.len() + v.len() / n);
    for (i, b) in bytes.iter().enumerate() {
        let left = bytes.len() - i;
        if i > 0 && left.is_multiple_of(n) {
            out.push(',');
        }
        out.push(*b as char);
    }
    out
}

/// `xS(x)` (`formatFloat`): `str.tostring(x)` of a number.
pub fn format_float(x: f64) -> String {
    if !x.is_finite() {
        return number_to_string(x);
    }
    let e = x.abs();
    let sign = if x < 0.0 { "-" } else { "" };
    if e >= 1e21 {
        // `e.toExponential()`: the shortest digits.
        let (digits, exponent) = shortest_digits(e);
        let (first, rest) = digits.split_at(1);
        let (mut c, mut u) = round_digits(e, first, rest, 10, Rounding::HalfUp);
        let mut h = exponent;
        if c.len() > 1 {
            u = format!("{}{u}", &c[1..]);
            c.truncate(1);
            h += 1;
        }
        let u = u.trim_end_matches('0');
        let fraction = if u.is_empty() {
            String::new()
        } else {
            format!(".{u}")
        };
        return format!("{sign}{c}{fraction}E{h}");
    }
    let (int, frac) = split_digits(e, 0);
    let (n, i) = round_digits(e, &int, &frac, 10, Rounding::HalfEven);
    let s = i.trim_end_matches('0');
    let a = strip_leading_zeros_keep_one(&n);
    if format!("{a}{s}")
        .bytes()
        .any(|b| (b'1'..=b'9').contains(&b))
    {
        if s.is_empty() {
            format!("{sign}{a}")
        } else {
            format!("{sign}{a}.{s}")
        }
    } else {
        "0".to_string()
    }
}

/// `CV(x)`: Java `Double.toString` as `array.join` prints floats.
pub fn java_double(x: f64) -> String {
    if x.is_nan() {
        return "NaN".into();
    }
    if x.is_infinite() {
        return if x > 0.0 { "Infinity" } else { "-Infinity" }.into();
    }
    if x == 0.0 {
        return "0.0".into();
    }
    let e = x.abs();
    let sign = if x < 0.0 { "-" } else { "" };
    if (0.001..1e7).contains(&e) {
        let (int, frac) = split_digits(e, 0);
        let frac = if frac.is_empty() {
            "0".to_string()
        } else {
            frac
        };
        return format!("{sign}{int}.{frac}");
    }
    let (digits, exponent) = shortest_digits(e);
    let (first, rest) = digits.split_at(1);
    let rest = if rest.is_empty() { "0" } else { rest };
    format!("{sign}{first}.{rest}E{exponent}")
}

/// `RV(x)`: `format.volume` (K, M, B, T).
pub fn format_volume(x: f64) -> String {
    if !x.is_finite() {
        return number_to_string(x);
    }
    let e = x.abs();
    let unit = [(1e12, "T"), (1e9, "B"), (1e6, "M"), (1e3, "K")]
        .into_iter()
        .find(|(t, _)| e >= *t);
    let (n, suffix, pattern) = match unit {
        Some((t, s)) => (e / t, s, "#.###"),
        None => (e, "", "#"),
    };
    let digits = decimal_format(n, pattern, Rounding::HalfUp);
    let sign = if x < 0.0 && digits != "0" { "-" } else { "" };
    format!("{sign}{digits}{suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tostring_probes() {
        // DESIGN.md §1.8.4 probes.
        for (x, s) in [
            (0.1 + 0.2, "0.3"),
            (1e-7, "0.0000001"),
            // 123456789.123456789 as written in the probe.
            (123_456_789.123_456_79, "123456789.12345679"),
            (2.0 / 3.0, "0.6666666667"),
            (5e-11, "0"),
            (-0.0, "0"),
            (1e20, "100000000000000000000"),
            (1e21, "1E21"),
            (-1.5, "-1.5"),
            (f64::NAN, "NaN"),
            (f64::NEG_INFINITY, "-Infinity"),
            (32.666666666666664, "32.6666666667"),
            (1.23456789012345e25, "1.2345678901E25"),
            (9.99999999999e21, "1E22"),
            (-0.00000000001, "0"),
        ] {
            assert_eq!(format_float(x), s, "{x}");
        }
    }

    #[test]
    fn decimal_patterns() {
        assert_eq!(decimal_format(0.5, "#", Rounding::HalfUp), "1");
        assert_eq!(decimal_format(1.5, "#", Rounding::HalfUp), "2");
        assert_eq!(decimal_format(2.5, "#", Rounding::HalfUp), "3");
        assert_eq!(decimal_format(2.5, "price", Rounding::HalfUp), "price3");
        assert_eq!(
            decimal_format(14.428571428571429, "#.##", Rounding::HalfEven),
            "14.43"
        );
        assert_eq!(decimal_format(98.0, "#,##0.###", Rounding::HalfEven), "98");
        assert_eq!(
            decimal_format(1234567.891, "#,##0.###", Rounding::HalfEven),
            "1,234,567.891"
        );
        assert_eq!(decimal_format(2.25, "#.#", Rounding::HalfEven), "2.2");
        assert_eq!(decimal_format(2.35, "#.#", Rounding::HalfEven), "2.4");
        assert_eq!(decimal_format(0.125, "0.00", Rounding::HalfEven), "0.12");
        assert_eq!(decimal_format(0.5, "0.00%", Rounding::HalfUp), "50.00%");
        assert_eq!(decimal_format(-0.001, "0.00", Rounding::HalfUp), "0.00");
        assert_eq!(decimal_format(-0.001, "0.00", Rounding::HalfEven), "-0.00");
        assert_eq!(decimal_format(1.0, "'#'#", Rounding::HalfUp), "#1");
        assert_eq!(decimal_format(5.0, "000", Rounding::HalfUp), "005");
        assert_eq!(decimal_format(0.5, ".##", Rounding::HalfUp), "0.5");
        assert_eq!(decimal_format(0.0, ".##", Rounding::HalfUp), "0");
    }

    #[test]
    fn volumes_and_java() {
        assert_eq!(format_volume(1234.0), "1.234K");
        assert_eq!(format_volume(-999.4), "-999");
        assert_eq!(format_volume(-0.4), "0");
        assert_eq!(format_volume(2.5e9), "2.5B");
        assert_eq!(java_double(5.0), "5.0");
        assert_eq!(java_double(1e7), "1.0E7");
        assert_eq!(java_double(0.0001), "1.0E-4");
        assert_eq!(java_double(-1.25), "-1.25");
    }

    #[test]
    fn exact_comparison() {
        assert_eq!(compare_exact(0.125, "0", "125"), Ordering::Equal);
        // 2.675 is 2.67499999999999982236431605997495353221893310546875.
        assert_eq!(compare_exact(2.675, "2", "675"), Ordering::Less);
        assert_eq!(compare_exact(10.0, "9", "99"), Ordering::Greater);
        assert_eq!(split_digits(1e-7, 0), ("0".into(), "0000001".into()));
        assert_eq!(split_digits(1.5, 2), ("150".into(), "".into()));
        assert_eq!(split_digits(1e21, 0).0.len(), 22);
    }
}
