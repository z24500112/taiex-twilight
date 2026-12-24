// SPDX-License-Identifier: AGPL-3.0-only

//! `request.seed(source, symbol, expression, …)` written as a
//! `request.security()` of a ticker of its own, in the text, before it is parsed
//! (`lowerPineSeeds` of `web/src/pine-seed.ts`): every position behind one is of
//! the new text.

use crate::js::{trim, trim_start};

/// What the ticker of a seed starts with.
pub const SEED: &str = "__PINE_SEED__~";

const NAMES: [&str; 5] = [
    "source",
    "symbol",
    "expression",
    "ignore_invalid_symbol",
    "calc_bars_count",
];

/// The end of a comment or a text that starts at `i`; `i` where none does.
fn literal_end(source: &[u8], i: usize) -> usize {
    let char = source[i];
    if source[i..].starts_with(b"//") {
        let end = source[i + 2..].iter().position(|c| *c == b'\n');
        return end.map_or(source.len(), |n| i + 2 + n);
    }
    if char != b'"' && char != b'\'' {
        return i;
    }
    let delimiter: &[u8] = match source[i..].starts_with(&[char; 3]) {
        true => &[char; 3],
        false => &[char],
    };
    let mut j = i + delimiter.len();
    while j < source.len() {
        if source[j] == b'\\' {
            j += 2;
            continue;
        }
        if source[j..].starts_with(delimiter) {
            return j + delimiter.len();
        }
        j += 1;
    }
    source.len()
}

/// The arguments from `start` on, and where the call ends.
fn arguments(source: &str, start: usize) -> Result<(Vec<&str>, usize), String> {
    let bytes = source.as_bytes();
    let (mut depth, mut from, mut i) = (0, start, start);
    let mut parts = Vec::new();
    while i < bytes.len() {
        let end = literal_end(bytes, i);
        if end != i {
            i = end;
            continue;
        }
        match bytes[i] {
            b')' if depth == 0 => {
                parts.push(&source[from..i]);
                return Ok((parts, i + 1));
            }
            b',' if depth == 0 => {
                parts.push(&source[from..i]);
                from = i + 1;
            }
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth -= 1,
            _ => {}
        }
        i += 1;
    }
    Err("request.seed() 括號不完整".into())
}

/// `/^\s*([a-zA-Z_]\w*)\s*=(?!=|>)/`: the name of an argument and its value.
fn named(raw: &str) -> Option<(&str, &str)> {
    let text = trim_start(raw);
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let end = text.find(|c| !word(c)).unwrap_or(text.len());
    if end == 0 || text.as_bytes()[0].is_ascii_digit() {
        return None;
    }
    let value = trim_start(&text[end..]).strip_prefix('=')?;
    (!value.starts_with(['=', '>'])).then_some((&text[..end], value))
}

fn call(parts: &[&str]) -> Result<String, String> {
    let mut args: [Option<String>; 5] = Default::default();
    let mut any_named = false;
    for (i, raw) in parts.iter().enumerate() {
        let name = named(raw);
        if any_named && name.is_none() {
            return Err("request.seed() 的位置參數必須在具名參數之前".into());
        }
        any_named |= name.is_some();
        let key = name.map_or(NAMES.get(i).copied(), |(n, _)| Some(n));
        let place = NAMES.iter().position(|n| Some(*n) == key);
        let Some(place) = place.filter(|p| args[*p].is_none()) else {
            return Err(format!(
                "request.seed() 參數無效：{}",
                key.unwrap_or("undefined")
            ));
        };
        let value = name.map_or(*raw, |(_, v)| v);
        args[place] = Some(lower_seeds(trim(value))?);
    }
    for (name, value) in NAMES.iter().zip(&args).take(3) {
        if value.as_ref().is_none_or(String::is_empty) {
            return Err(format!("request.seed() 缺少 {name}"));
        }
    }
    let [source, symbol, expression, ignore, count] = args;
    let ignore = ignore.unwrap_or_else(|| "false".into());
    let count = count
        .filter(|c| !c.is_empty())
        .map_or(String::new(), |c| format!(", calc_bars_count={c}"));
    let [source, symbol, expression] = [source, symbol, expression].map(Option::unwrap_or_default);
    Ok(format!(
        "request.security(\"{SEED}\" + ({source}) + \"~\" + ({symbol}) + (({ignore}) ? \"~i\" : \"~r\"), \"1D\", {expression}, gaps=barmerge.gaps_on, lookahead=barmerge.lookahead_off{count})"
    ))
}

/// `/request\s*\.\s*seed\s*\(/y`: where the arguments start.
fn seed_at(source: &str, i: usize) -> Option<usize> {
    let before = source[..i].chars().next_back();
    if before.is_some_and(|c| c.is_ascii_alphanumeric() || c == '_' || c == '.') {
        return None;
    }
    let mut rest = source[i..].strip_prefix("request")?;
    for part in [".", "seed", "("] {
        rest = trim_start(rest).strip_prefix(part)?;
    }
    Some(source.len() - rest.len())
}

/// The text without a `request.seed()`; an error of one is the script's.
pub fn lower_seeds(source: &str) -> Result<String, String> {
    if !source.contains("seed") {
        return Ok(source.to_string());
    }
    let bytes = source.as_bytes();
    let (mut from, mut i, mut out) = (0, 0, String::new());
    while i < bytes.len() {
        let end = literal_end(bytes, i);
        if end != i {
            i = end;
            continue;
        }
        if bytes[i] == b'r' {
            if let Some(start) = seed_at(source, i) {
                let (parts, end) = arguments(source, start)?;
                out.push_str(&source[from..i]);
                out.push_str(&call(&parts)?);
                (i, from) = (end, end);
                continue;
            }
        }
        i += 1;
    }
    out.push_str(&source[from..]);
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_seed_is_a_request_of_a_ticker() {
        let lowered = |s: &str| lower_seeds(s).unwrap();
        assert_eq!(
            lowered("a = request.seed(\"x\", 'y', ta.sma(close, 3)) // request.seed("),
            "a = request.security(\"__PINE_SEED__~\" + (\"x\") + \"~\" + ('y') + ((false) ? \"~i\" : \"~r\"), \"1D\", ta.sma(close, 3), gaps=barmerge.gaps_on, lookahead=barmerge.lookahead_off) // request.seed("
        );
        assert!(lowered("request . seed(symbol = \"y\", source = s, expression = [a, b], ignore_invalid_symbol = true, calc_bars_count = 5)")
            .contains("+ (s) + \"~\" + (\"y\") + ((true) ? \"~i\" : \"~r\"), \"1D\", [a, b], gaps=barmerge.gaps_on, lookahead=barmerge.lookahead_off, calc_bars_count=5)"));
        assert_eq!(
            lowered("\"request.seed(1)\" xrequest.seed(1)"),
            "\"request.seed(1)\" xrequest.seed(1)"
        );
        assert_eq!(
            lower_seeds("request.seed(\"x\")"),
            Err("request.seed() 缺少 symbol".into())
        );
        assert_eq!(
            lower_seeds("request.seed(a, b, c, d, e, f)"),
            Err("request.seed() 參數無效：undefined".into())
        );
        assert_eq!(
            lower_seeds("request.seed(a"),
            Err("request.seed() 括號不完整".into())
        );
    }
}
