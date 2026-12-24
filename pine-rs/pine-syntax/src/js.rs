// SPDX-License-Identifier: AGPL-3.0-only
//
// JavaScript string and number behavior the PineTS lexer and parser rely on:
// UTF-16 lengths, `String(number)`, `String.prototype.trim`.

/// Length of `text` in UTF-16 code units (JavaScript's `length`).
pub fn utf16_len(text: &str) -> usize {
    text.chars().map(char::len_utf16).sum()
}

/// JavaScript's `Number.prototype.toString()` for a finite or infinite
/// double: the shortest round-trip digits, in plain notation for decimal
/// exponents in [-7, 21), otherwise as `d.ddde+n`.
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
    // `{:e}` prints the shortest round-trip digits: `1.2345e6`, `5e-7`.
    let sci = format!("{:e}", value.abs());
    let (mantissa, exponent) = sci.split_once('e').expect("exponent");
    let exponent: i32 = exponent.parse().expect("exponent digits");
    let digits: String = mantissa.chars().filter(|c| *c != '.').collect();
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

/// `String(parseFloat(raw))` for a number literal's spelling `raw`. A plain
/// decimal of at most 15 significant digits without redundant zeros prints
/// as written (15 digits always survive a round trip, so no shorter
/// spelling exists), which saves formatting most literals.
pub fn number_text(raw: &str, value: f64) -> String {
    if prints_as_written(raw) {
        raw.to_string()
    } else {
        number_to_string(value)
    }
}

fn prints_as_written(raw: &str) -> bool {
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let (int, frac) = match raw.split_once('.') {
        Some((int, frac)) => (int, Some(frac)),
        None => (raw, None),
    };
    if !digits(int) || (int.len() > 1 && int.starts_with('0')) {
        return false;
    }
    let significant = match frac {
        None => int.len(),
        Some(frac) => {
            if !digits(frac) || frac.ends_with('0') {
                return false;
            }
            if int == "0" {
                // 0.000000x prints in exponent form.
                let zeros = frac.len() - frac.trim_start_matches('0').len();
                if zeros >= 6 {
                    return false;
                }
                frac.len() - zeros
            } else {
                int.len() + frac.len()
            }
        }
    };
    significant <= 15
}

/// JavaScript's WhiteSpace and LineTerminator characters (`String.prototype.trim`).
fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\t' | '\n' | '\u{0B}' | '\u{0C}' | '\r' | ' ' | '\u{A0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200A}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202F}'
                | '\u{205F}'
                | '\u{3000}'
                | '\u{FEFF}'
    )
}

/// JavaScript's `String.prototype.trim`.
pub fn trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// `String.prototype.trimStart`.
pub fn trim_start(text: &str) -> &str {
    text.trim_start_matches(is_js_space)
}

/// `/^[ \t]*\/\/@version[ \t]*=[ \t]*6\b/m.test(source)`: the test the site's
/// engine uses to apply its Pine v6 lexer rules.
pub fn declares_version_6(source: &[u16]) -> bool {
    let n = source.len();
    let mut line_start = 0usize;
    loop {
        if matches_v6_at(source, line_start) {
            return true;
        }
        // Next line start: after \n, \r, U+2028 or U+2029 (multiline `^`).
        let mut i = line_start;
        while i < n && !matches!(source[i], 0x0A | 0x0D | 0x2028 | 0x2029) {
            i += 1;
        }
        if i >= n {
            return false;
        }
        line_start = i + 1;
    }
}

fn matches_v6_at(s: &[u16], mut i: usize) -> bool {
    let at = |i: usize| s.get(i).copied();
    while matches!(at(i), Some(0x20) | Some(0x09)) {
        i += 1;
    }
    for &c in b"//@version" {
        if at(i) != Some(c as u16) {
            return false;
        }
        i += 1;
    }
    while matches!(at(i), Some(0x20) | Some(0x09)) {
        i += 1;
    }
    if at(i) != Some(b'=' as u16) {
        return false;
    }
    i += 1;
    while matches!(at(i), Some(0x20) | Some(0x09)) {
        i += 1;
    }
    if at(i) != Some(b'6' as u16) {
        return false;
    }
    i += 1;
    // `\b`: the next character must not be a word character.
    !matches!(at(i), Some(c) if c < 128 && ((c as u8).is_ascii_alphanumeric() || c == b'_' as u16))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_print_as_javascript_does() {
        let cases: &[(f64, &str)] = &[
            (1.0, "1"),
            (0.5, "0.5"),
            (1e21, "1e+21"),
            (1e20, "100000000000000000000"),
            (123456.0, "123456"),
            (1.5e-7, "1.5e-7"),
            (0.000001, "0.000001"),
            (1e-7, "1e-7"),
            (12.34, "12.34"),
            (f64::INFINITY, "Infinity"),
            (5e-324, "5e-324"),
            (1.7976931348623157e308, "1.7976931348623157e+308"),
            (0.1 + 0.2, "0.30000000000000004"),
        ];
        for (value, text) in cases {
            assert_eq!(number_to_string(*value), *text);
        }
    }

    #[test]
    fn number_text_fast_path_agrees() {
        // Every spelling the fast path keeps must print the same way.
        let mut seed: u64 = 7;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed
        };
        let mut checked = 0;
        for _ in 0..200_000 {
            let int_len = (next() % 17) as usize;
            let frac_len = (next() % 12) as usize;
            let mut raw = String::new();
            for i in 0..int_len.max(1) {
                let d = next() % 10;
                raw.push(if i == 0 && int_len > 1 && next() % 3 == 0 {
                    '0'
                } else {
                    (b'0' + d as u8) as char
                });
            }
            if next() % 2 == 0 {
                raw.push('.');
                for _ in 0..frac_len {
                    raw.push(if next() % 4 == 0 {
                        '0'
                    } else {
                        (b'0' + (next() % 10) as u8) as char
                    });
                }
            }
            let value: f64 = raw.parse().unwrap();
            assert_eq!(number_text(&raw, value), number_to_string(value), "{raw}");
            checked += 1;
        }
        for raw in [
            "0",
            "0.5",
            "1.",
            "1.50",
            "0.000001",
            "0.0000001",
            "123456789012345",
            "1234567890123456",
            "007",
        ] {
            let value: f64 = raw.parse().unwrap();
            assert_eq!(number_text(raw, value), number_to_string(value), "{raw}");
        }
        assert!(checked > 0);
    }

    #[test]
    fn version_6_test() {
        let v = |s: &str| declares_version_6(&s.encode_utf16().collect::<Vec<_>>());
        assert!(v("//@version=6\n"));
        assert!(v("// x\n  //@version = 6"));
        assert!(!v("//@version=60"));
        assert!(!v("// @version=6"));
        assert!(v("x\r//@version=6."));
    }
}
