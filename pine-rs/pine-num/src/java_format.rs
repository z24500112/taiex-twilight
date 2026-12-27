// SPDX-License-Identifier: AGPL-3.0-only

//! The patterns a script writes in `str.tostring(x, format)` and
//! `str.format("{0,number,…}")`: TradingView reads them as Java's
//! `DecimalFormat` does, down to what it refuses. Measured on 2026-12-28
//! with 115 patterns and ten values each in both functions
//! (testdata/pine-tv-number-formats-20261228.json).

use std::cmp::Ordering;

use crate::format::{compare_exact, round_digits, split_digits, Rounding};
use crate::js::number_to_string;

/// A pattern, as `DecimalFormat.applyPattern` keeps it.
#[derive(Clone, Debug, PartialEq)]
pub struct DecimalPattern {
    positive: [String; 2],
    negative: [String; 2],
    multiplier: f64,
    min_int: usize,
    max_int: usize,
    min_frac: usize,
    max_frac: usize,
    grouping: usize,
    /// The digits of the exponent at least, of a pattern with `E0`.
    exponent: Option<usize>,
    /// The decimal point is written with no digit after it.
    point_always: bool,
}

/// What the digits of one of the two subpatterns say.
#[derive(Default)]
struct Digits {
    left: usize,
    zero: usize,
    right: usize,
    point: Option<usize>,
    grouping: Option<usize>,
    multiplier: Option<f64>,
}

impl DecimalPattern {
    /// `applyPattern`. `currency` is what `¤` and `¤¤` stand for. The error
    /// is Java's message.
    pub fn parse(pattern: &str, currency: [&str; 2]) -> Result<Self, String> {
        let chars: Vec<char> = pattern.chars().collect();
        let mut out = Self {
            positive: Default::default(),
            negative: Default::default(),
            multiplier: 1.0,
            min_int: 0,
            max_int: usize::MAX,
            min_frac: 0,
            max_frac: usize::MAX,
            grouping: 3,
            exponent: None,
            point_always: false,
        };
        let mut own_negative = false;
        let mut start = 0;
        for second in [false, true] {
            if start >= chars.len() {
                break;
            }
            let mut affixes = [String::new(), String::new()];
            let mut d = Digits::default();
            let mut quoted = false;
            // 0 before the digits, 1 in them, 2 behind.
            let mut phase = 0;
            let mut side = 0;
            let mut i = start;
            while i < chars.len() {
                let c = chars[i];
                if phase == 1 {
                    if second {
                        // The digits of the negative subpattern say nothing.
                        if matches!(c, '#' | '0' | ',' | '.' | 'E') {
                            i += 1;
                        } else {
                            phase = 2;
                            side = 1;
                        }
                        continue;
                    }
                    match c {
                        '#' => {
                            if d.zero > 0 {
                                d.right += 1;
                            } else {
                                d.left += 1;
                            }
                            d.count_group();
                        }
                        '0' => {
                            if d.right > 0 {
                                return Err(format!("Unexpected '0' in pattern \"{pattern}\""));
                            }
                            d.zero += 1;
                            d.count_group();
                        }
                        ',' => d.grouping = Some(0),
                        '.' => {
                            if d.point.is_some() {
                                return Err(format!(
                                    "Multiple decimal separators in pattern \"{pattern}\""
                                ));
                            }
                            d.point = Some(d.left + d.zero + d.right);
                        }
                        'E' => {
                            if out.exponent.is_some() {
                                return Err(format!(
                                    "Multiple exponential symbols in pattern \"{pattern}\""
                                ));
                            }
                            let zeros = chars[i + 1..].iter().take_while(|c| **c == '0').count();
                            if d.left + d.zero < 1 || zeros < 1 {
                                return Err(format!("Malformed exponential pattern \"{pattern}\""));
                            }
                            out.exponent = Some(zeros);
                            i += zeros;
                            phase = 2;
                            side = 1;
                        }
                        _ => {
                            phase = 2;
                            side = 1;
                            continue;
                        }
                    }
                    i += 1;
                    continue;
                }
                let next = chars.get(i + 1).copied();
                if c == '\'' {
                    if next == Some('\'') {
                        affixes[side].push('\'');
                        i += 1;
                    } else {
                        quoted = !quoted;
                    }
                    i += 1;
                    continue;
                }
                if !quoted {
                    match c {
                        '#' | '0' | ',' | '.' => {
                            phase = 1;
                            continue;
                        }
                        '¤' => {
                            let twice = next == Some('¤');
                            affixes[side].push_str(currency[usize::from(twice)]);
                            i += 1 + usize::from(twice);
                            continue;
                        }
                        ';' => {
                            if phase == 0 || second {
                                return Err(format!(
                                    "Unquoted special character ';' in pattern \"{pattern}\""
                                ));
                            }
                            break;
                        }
                        '%' | '‰' => {
                            if d.multiplier.is_some() {
                                return Err(format!("Too many percent/per mille characters in pattern \"{pattern}\""));
                            }
                            d.multiplier = Some(if c == '%' { 100.0 } else { 1000.0 });
                        }
                        _ => {}
                    }
                }
                affixes[side].push(c);
                i += 1;
            }
            start = i + 1;
            if d.zero == 0 && d.left > 0 {
                if let Some(point) = d.point {
                    // "###.###", "###." and ".###" have a zero of their own.
                    let n = point.max(1);
                    d.right = d.left - n;
                    d.left = n - 1;
                    d.zero = 1;
                }
            }
            let bad = match d.point {
                None => d.right > 0,
                Some(p) => p < d.left || p > d.left + d.zero,
            };
            if bad || d.grouping == Some(0) || quoted {
                return Err(format!("Malformed pattern \"{pattern}\""));
            }
            if second {
                own_negative = affixes != out.positive;
                out.negative = affixes;
                continue;
            }
            let total = d.left + d.zero + d.right;
            out.min_int = d.point.unwrap_or(total) - d.left;
            out.max_int = if out.exponent.is_some() {
                d.left + out.min_int
            } else {
                usize::MAX
            };
            out.max_frac = d.point.map_or(0, |p| total - p);
            out.min_frac = d.point.map_or(0, |p| d.left + d.zero - p);
            out.grouping = d.grouping.unwrap_or(0);
            out.multiplier = d.multiplier.unwrap_or(1.0);
            out.point_always = d.point.is_some_and(|p| p == 0 || p == total);
            out.positive = affixes;
        }
        if !own_negative {
            out.negative = out.positive.clone();
            out.negative[0].insert(0, '-');
        }
        Ok(out)
    }

    /// `DecimalFormat.format(x)` of a finite number: a tie in the shortest
    /// digits is decided by the exact value, and one there by `mode`.
    pub fn format(&self, x: f64, mode: Rounding) -> String {
        let [prefix, suffix] = if x.is_sign_negative() {
            &self.negative
        } else {
            &self.positive
        };
        let value = x.abs() * self.multiplier;
        let (int, frac) = split_digits(value, 0);
        let mut out = prefix.clone();
        match self.exponent {
            Some(digits) => self.scientific(&mut out, value, &int, &frac, digits, mode),
            None => self.plain(&mut out, value, &int, &frac, mode),
        }
        out.push_str(suffix);
        out
    }

    fn plain(&self, out: &mut String, value: f64, int: &str, frac: &str, mode: Rounding) {
        let (int, frac) = round_exact(value, int, frac, self.max_frac.min(frac.len()), mode);
        let int = int.trim_start_matches('0');
        let frac = frac.trim_end_matches('0');
        let has_frac = self.min_frac > 0 || !frac.is_empty();
        let mut whole = "0".repeat(self.min_int.saturating_sub(int.len()));
        whole.push_str(int);
        if whole.is_empty() && !has_frac {
            whole.push('0');
        }
        for (i, c) in whole.char_indices() {
            if self.grouping > 0 && i > 0 && (whole.len() - i).is_multiple_of(self.grouping) {
                out.push(',');
            }
            out.push(c);
        }
        if has_frac || self.point_always {
            out.push('.');
        }
        out.push_str(frac);
        out.push_str(&"0".repeat(self.min_frac.saturating_sub(frac.len())));
    }

    fn scientific(
        &self,
        out: &mut String,
        value: f64,
        int: &str,
        frac: &str,
        exponent_digits: usize,
        mode: Rounding,
    ) {
        // The significant digits: 0.d₁d₂… × 10^at.
        let kept = self.max_int + self.max_frac;
        let whole = int.trim_start_matches('0');
        let lead = frac.len() - frac.trim_start_matches('0').len();
        let mut at = if whole.is_empty() {
            -(lead as i64)
        } else {
            whole.len() as i64
        };
        let places = kept as i64 - at;
        let (a, b) = if places >= 0 {
            round_exact(value, int, frac, (places as usize).min(frac.len()), mode)
        } else {
            // Digits before the point go: round them as a fraction.
            let cut = int.len() - (-places) as usize;
            round_exact(
                value / 10f64.powi((-places) as i32),
                &int[..cut],
                &format!("{}{frac}", &int[cut..]),
                0,
                mode,
            )
        };
        let mut digits = format!("{a}{b}").trim_start_matches('0').to_string();
        if places >= 0 {
            let grown = a.trim_start_matches('0').len();
            if grown > 0 {
                at = grown as i64;
            } else if !digits.is_empty() {
                at = digits.len() as i64 - b.len() as i64;
            }
        } else {
            at = digits.len() as i64 - places;
        }
        digits.truncate(digits.trim_end_matches('0').len());
        let zero = digits.is_empty();
        let (repeat, mut min_int) = (self.max_int as i64, self.min_int as i64);
        let mut exponent = at;
        if repeat > 1 && repeat > min_int {
            exponent = if exponent >= 1 {
                (exponent - 1) / repeat * repeat
            } else {
                (exponent - repeat) / repeat * repeat
            };
            min_int = 1;
        } else {
            exponent -= min_int;
        }
        let int_digits = if zero { min_int } else { at - exponent };
        let total = (digits.len() as i64)
            .max((self.min_int + self.min_frac) as i64)
            .max(int_digits);
        let mut pointed = false;
        for i in 0..total {
            if i == int_digits {
                out.push('.');
                pointed = true;
            }
            out.push(
                digits
                    .as_bytes()
                    .get(i as usize)
                    .map_or('0', |b| *b as char),
            );
        }
        if self.point_always && total == int_digits && !pointed {
            out.push('.');
        }
        if zero {
            exponent = 0;
        }
        out.push('E');
        if exponent < 0 {
            out.push('-');
        }
        out.push_str(&format!("{:0>exponent_digits$}", exponent.abs()));
    }
}

impl Digits {
    fn count_group(&mut self) {
        if let (Some(n), None) = (self.grouping.as_mut(), self.point) {
            *n += 1;
        }
    }
}

/// `int.frac`, the shortest digits of `x`, to `n` of its fraction digits: a
/// single 5 left over goes by the exact value of `x`, and by `mode` when that
/// is the tie.
fn round_exact(x: f64, int: &str, frac: &str, n: usize, mode: Rounding) -> (String, String) {
    if frac.len() == n + 1 && frac.ends_with('5') {
        let up = match compare_exact(x, int, frac) {
            Ordering::Greater => true,
            Ordering::Less => false,
            Ordering::Equal => {
                let last = frac[..n].bytes().last().or(int.bytes().last());
                mode == Rounding::HalfUp || last.is_some_and(|b| (b - b'0') % 2 == 1)
            }
        };
        if !up {
            return (int.to_string(), frac[..n].to_string());
        }
    }
    round_digits(x, int, frac, n, Rounding::HalfUp)
}

/// `str.tostring(x, format)` of a number. A pattern with a decimal point and
/// no `%` gets the number rounded half up to its places first, as it is
/// written in decimal: 0.15 is 0.2 in `0.0`, and nothing is left of the sign of
/// −0.004 in `0.00`.
pub fn tostring_pattern(x: f64, pattern: &str) -> Result<String, String> {
    if !x.is_finite() {
        return Ok(number_to_string(x));
    }
    let p = DecimalPattern::parse(pattern, ["¤", "XXX"])?;
    let mut value = x;
    if pattern.contains('.') && !pattern.contains('%') {
        let (int, frac) = split_digits(x.abs(), 0);
        let (int, frac) = round_digits(
            x.abs(),
            &int,
            &frac,
            p.max_frac.min(frac.len()),
            Rounding::HalfUp,
        );
        value = format!("{int}.{frac}0").parse().unwrap_or(f64::NAN);
        if x < 0.0 && value != 0.0 {
            value = -value;
        }
    }
    let text = p.format(value, Rounding::HalfUp);
    // What reads as zero without a point in the pattern has no sign either.
    let zero = |s: &str| !s.is_empty() && s.bytes().all(|b| b == b'0');
    match text.strip_prefix('-') {
        Some(rest) if x < 0.0 && !pattern.contains('.') && zero(rest) => Ok(rest.to_string()),
        _ => Ok(text),
    }
}

/// The number of a `{0,number,pattern}` placeholder of `str.format`.
pub fn message_pattern(x: f64, pattern: &str) -> Result<String, String> {
    if !x.is_finite() {
        return Ok(number_to_string(x));
    }
    Ok(DecimalPattern::parse(pattern, ["$", "USD"])?.format(x, Rounding::HalfEven))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn as_tradingview_prints_them() {
        let path = concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../testdata/pine-tv-number-formats-20261228.json"
        );
        let spec: serde_json::Value =
            serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        let values: Vec<f64> = spec["values"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_f64().unwrap_or(f64::NAN))
            .collect();
        let mut compared = 0;
        let mut bad = vec![];
        for (name, f) in [
            (
                "tostring",
                tostring_pattern as fn(f64, &str) -> Result<String, String>,
            ),
            ("format", message_pattern),
        ] {
            for case in spec[name].as_array().unwrap() {
                let pattern = case["pattern"].as_str().unwrap();
                // The named formats are not patterns there.
                let named = if name == "tostring" {
                    ["mintick", "percent", "volume"].contains(&pattern)
                } else {
                    pattern.is_empty()
                        || pattern == "percent"
                        || pattern.matches('\'').count() % 2 == 1
                };
                if named {
                    continue;
                }
                if let Some(error) = case["error"].as_str() {
                    compared += 1;
                    let got = f(1.0, pattern);
                    if got.is_ok() || name == "format" && got != Err(error.to_string()) {
                        bad.push(format!("{name} {pattern:?}: {got:?}, not {error}"));
                    }
                    continue;
                }
                for (x, want) in values.iter().zip(case["text"].as_array().unwrap()) {
                    compared += 1;
                    let got = f(*x, pattern);
                    if got.as_deref() != Ok(want.as_str().unwrap()) {
                        bad.push(format!("{name} {pattern:?} {x}: {got:?}, not {want}"));
                    }
                }
            }
        }
        assert!(
            bad.is_empty(),
            "{} of {compared}\n{}",
            bad.len(),
            bad.join("\n")
        );
        assert!(compared > 1500, "{compared}");
    }
}
