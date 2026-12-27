// SPDX-License-Identifier: AGPL-3.0-only

//! `str.*` as the bundle runs them (PineTS `Str.ts` with the site's patches,
//! `web/pine-strings-build.ts`; the `sd` class of `web/dist/pine-runtime.js`;
//! DESIGN.md §1.8.4, §4 T42–T44). Every string argument goes through `rr`:
//! na (NaN, `null`, `undefined`) is `""`, anything else `String(x)`.
//! Positions and lengths are UTF-16 code units.

use pine_vm::ir::CallSite;
use pine_vm::value::{number_to_string, string_to_number};
use pine_vm::{JsStr, RunError, State, Value};

use crate::format::{decimal_format, format_float, format_volume, Rounding};
use pine_num::java_format::{message_pattern, tostring_pattern};

type Result = std::result::Result<Value, RunError>;

/// The longest collection or string a built-in may build (`k6`).
pub const SIZE_LIMIT: f64 = 100000.0;

/// `rr(x)`: na is `""`, anything else `String(x)`.
pub fn text(v: &Value) -> JsStr {
    match v {
        Value::Undef | Value::Null => JsStr::from(""),
        Value::Num(n) if n.is_nan() => JsStr::from(""),
        other => other.to_js_string(),
    }
}

fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Undef)
}

fn utf16(s: &str) -> Vec<u16> {
    s.encode_utf16().collect()
}

/// Back from UTF-16 units. A cut through a surrogate pair cannot be held by a
/// `JsStr` (UTF-8): refused (DESIGN.md §4 T88).
pub(crate) fn from_utf16(site: &CallSite, units: &[u16]) -> Result {
    match String::from_utf16(units) {
        Ok(text) => Ok(Value::Str(JsStr::from(text))),
        Err(_) => Err(RunError::new(format!(
            "not supported yet: {}() of half a character at {}:0",
            site.name, site.line
        ))),
    }
}

/// `indexOf` in UTF-16 units, from `from`.
fn index_of(hay: &[u16], needle: &[u16], from: usize) -> Option<usize> {
    if needle.is_empty() {
        return Some(from.min(hay.len()));
    }
    if needle.len() > hay.len() {
        return None;
    }
    (from..=hay.len() - needle.len()).find(|&i| &hay[i..i + needle.len()] == needle)
}

/// `str.tostring(value, format)` (`sd.tostring`): a non-number is itself (a
/// string) or `String(x)`; a number is `formatFloat`, or formatted by the
/// pattern (`format.percent`, `format.volume`, or a `DecimalFormat`
/// pattern, `pine_num::java_format`; `format.price`/`format.inherit` are
/// patterns without digits, §4 T42).
/// V8's longest string (`String::kMaxLength`, 2^29 - 24 UTF-16 code units).
pub const MAX_STRING: usize = (1 << 29) - 24;

/// A built's string result: beyond V8's longest string JavaScript throws
/// `RangeError: Invalid string length` (an array printing its own text,
/// phase-5 large comparison `seed 5` script 578).
pub fn limited(v: Value) -> Result {
    limited_at(v, MAX_STRING)
}

fn limited_at(v: Value, max: usize) -> Result {
    if let Value::Str(s) = &v {
        // UTF-8 bytes are never fewer than UTF-16 units.
        if s.as_str().len() > max && s.utf16_len() > max {
            return Err(RunError::new("Invalid string length"));
        }
    }
    Ok(v)
}

pub fn tostring(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    // An array of long strings: the length is known before the text is
    // built (no allocation of a string JavaScript could not hold).
    if let Value::Obj(o) = &arg(args, 0) {
        if let pine_vm::object::Object::Array(a) = &*o.borrow() {
            if array_text_length(&a.elements(), 2) > MAX_STRING {
                return Err(RunError::new("Invalid string length"));
            }
        }
    }
    limited(tostring_value(state, site, args)?)
}

/// A lower bound of the UTF-16 length of an array's text: its strings, a
/// separator of `sep` between elements, the brackets.
pub fn array_text_length(items: &[Value], sep: usize) -> usize {
    let mut n = 2 + sep * items.len().saturating_sub(1);
    for v in items {
        if let Value::Str(s) = v {
            n = n.saturating_add(s.utf16_len());
        }
    }
    n
}

fn tostring_value(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let value = arg(args, 0);
    let format = arg(args, 1);
    if let (Value::Num(x), Value::Str(f)) = (&value, &format) {
        if f.as_str() == "mintick" {
            return Ok(Value::Str(JsStr::from(format_mintick(*x, &state.syminfo))));
        }
    }
    match to_string_with(&value, &format) {
        Ok(text) => Ok(Value::Str(JsStr::from(text))),
        Err(_) => Err(RunError::builtin(
            state.idx,
            "RE10050",
            &format!(
                "Incorrect `format` used in `str.tostring()`: \"{}\".",
                format.to_js_string().as_str()
            ),
            "str.tostring",
            None,
        )),
    }
}

/// `format.mintick` (`yre`): digits of the tick (`mintick || 0.01`), or of
/// the price scale when `minmove / pricescale` is the tick, a fraction
/// first snapped to the tick grid (`Math.round`); half up.
pub fn format_mintick(value: f64, info: &pine_vm::SymInfo) -> String {
    let tick = match info.mintick {
        Some(t) if t != 0.0 && !t.is_nan() => t,
        _ => 0.01,
    };
    let mut digits = (-pine_num::log10(tick).floor()).max(0.0);
    let mut x = value;
    if let (Some(n), Some(i)) = (info.minmove, info.pricescale) {
        if n > 0.0 && i >= 1.0 && n / i == tick {
            digits = pine_num::log10(i).ceil();
            if x.is_finite() && x.fract() != 0.0 {
                let units = pine_num::js::math_round(x.abs() / (1.0 / i) / n);
                x = pine_num::js::math_sign(x) * (units * n / i);
            }
        }
    }
    let pattern = if digits > 0.0 {
        format!("0.{}", "0".repeat(digits as usize))
    } else {
        "0".to_string()
    };
    decimal_format(x, &pattern, Rounding::HalfUp)
}

/// The error is a format TradingView refuses, for `RE10050`.
pub fn to_string_with(value: &Value, format: &Value) -> std::result::Result<String, String> {
    // An array with a format: each element formatted (`[a, b]`).
    if let Some(text) = crate::array::to_string_with(value, format)? {
        return Ok(text);
    }
    // A matrix with a format: each row's elements formatted, rows on lines.
    if format.truthy() {
        if let Value::Obj(o) = value {
            if let pine_vm::object::Object::Matrix(m) = &*o.borrow() {
                let rows = m
                    .rows
                    .iter()
                    .map(|r| {
                        let items = r
                            .iter()
                            .map(|x| to_string_with(x, format))
                            .collect::<std::result::Result<Vec<String>, String>>()?;
                        Ok(format!("[{}]", items.join(", ")))
                    })
                    .collect::<std::result::Result<Vec<String>, String>>()?;
                return Ok(rows.join("\n"));
            }
        }
    }
    let x = match value {
        Value::Num(x) => *x,
        Value::Str(s) => return Ok(s.as_str().to_string()),
        other => return Ok(other.to_js_string().as_str().to_string()),
    };
    // An empty format is a pattern of its own, not a missing one.
    if !format.truthy() && !matches!(format, Value::Str(_)) {
        return Ok(format_float(x));
    }
    // `wr` walks the pattern's characters: a number has none.
    if let Value::Num(_) | Value::Bool(_) = format {
        return Ok(decimal_format(x, "", Rounding::HalfUp));
    }
    let pattern = format.to_js_string();
    match pattern.as_str() {
        "percent" => Ok(format!("{}%", decimal_format(x, "0.00", Rounding::HalfUp))),
        "volume" => Ok(format_volume(x)),
        // `format.mintick` reads the symbol (`tostring`).
        p => tostring_pattern(x, p),
    }
}

/// `str.tonumber(s)`: the trimmed text (U+0000–U+0020) if it is
/// `[+-]digits[.digits]` or `[+-].digits`, else NaN.
pub fn tonumber(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let s = text(&arg(args, 0));
    let t = s
        .as_str()
        .trim_matches(|c: char| (c as u32) <= 0x20)
        .to_string();
    let body = t.strip_prefix(['+', '-']).unwrap_or(&t);
    let valid = match body.split_once('.') {
        None => !body.is_empty() && body.bytes().all(|b| b.is_ascii_digit()),
        Some((a, b)) => {
            a.bytes().all(|c| c.is_ascii_digit())
                && b.bytes().all(|c| c.is_ascii_digit())
                && (!a.is_empty() || !b.is_empty())
        }
    };
    Ok(Value::Num(if valid {
        string_to_number(&t)
    } else {
        f64::NAN
    }))
}

pub fn lower(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Str(JsStr::from(
        text(&arg(args, 0)).as_str().to_lowercase(),
    )))
}

pub fn upper(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Str(JsStr::from(
        text(&arg(args, 0)).as_str().to_uppercase(),
    )))
}

/// `str.trim`: only U+0000–U+0020 (`pine-strings-build.ts`, §4 T44).
pub fn trim(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let s = text(&arg(args, 0));
    Ok(Value::str(
        s.as_str().trim_matches(|c: char| (c as u32) <= 0x20),
    ))
}

/// `str.repeat(source, repeat, separator = "")`: RE10126 for a negative
/// count, the size limit on `floor(count) × (len(source) + len(sep))`,
/// then `Array(count).fill(source).join(sep)` (a count that is not an
/// array length is JavaScript's `Invalid array length`).
pub fn repeat(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let source = text(&arg(args, 0));
    let count = arg(args, 1);
    let separator = match args.get(2) {
        None | Some(Value::Undef) => JsStr::from(""),
        Some(v) => text(v),
    };
    if let Value::Num(n) = count {
        if n < 0.0 {
            return Err(RunError::builtin(
                state.idx,
                "RE10126",
                &format!(
                    "Invalid value of the 'repeat' parameter '{}' in the 'str.repeat' function. It must be >= 0.",
                    number_to_string(n)
                ),
                "str.repeat",
                site.frame.as_ref(),
            ));
        }
    }
    let a = match count {
        Value::Num(n) if n > 0.0 => n.floor(),
        _ => 0.0,
    };
    let size = a * (source.utf16_len() + separator.utf16_len()) as f64;
    if !size.is_finite() || size > SIZE_LIMIT {
        return Err(RunError::new(format!(
            "The requested size exceeds the {} element limit.",
            SIZE_LIMIT
        )));
    }
    let n = match count {
        Value::Num(n) if n >= 0.0 && n.fract() == 0.0 && n < 4294967296.0 => n as usize,
        Value::Num(_) => return Err(RunError::new("Invalid array length")),
        // `Array(true)` is `[true]`.
        _ => 1,
    };
    let mut out = String::new();
    for i in 0..n {
        if i > 0 {
            out.push_str(separator.as_str());
        }
        out.push_str(source.as_str());
    }
    Ok(Value::Str(JsStr::from(out)))
}

/// `str.replace_all(source, target, replacement)`: literal (a replacement
/// function, so no `$` patterns); an empty target inserts the replacement
/// at every UTF-16 position.
pub fn replace_all(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    limited(replace_all_value(state, site, args)?)
}

fn replace_all_value(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let source = text(&arg(args, 0));
    let target = text(&arg(args, 1));
    let replacement = text(&arg(args, 2));
    if target.is_empty() {
        let s = utf16(source.as_str());
        let r = utf16(replacement.as_str());
        let mut out = Vec::with_capacity(s.len() + r.len() * (s.len() + 1));
        for unit in &s {
            out.extend_from_slice(&r);
            out.push(*unit);
        }
        out.extend_from_slice(&r);
        return from_utf16(site, &out);
    }
    Ok(Value::Str(JsStr::from(
        source
            .as_str()
            .replace(target.as_str(), replacement.as_str()),
    )))
}

/// `str.replace(source, target, replacement, occurrence = 0)`: the
/// occurrence-th match (`Math.floor(Number(n)) || 0`); an empty target
/// inserts at that position.
pub fn replace(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    limited(replace_value(state, site, args)?)
}

fn replace_value(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let s = utf16(text(&arg(args, 0)).as_str());
    let a = utf16(text(&arg(args, 1)).as_str());
    let o = utf16(text(&arg(args, 2)).as_str());
    let l = match args.get(3) {
        None | Some(Value::Undef) => 0.0,
        Some(v) => {
            let n = v.to_number().floor();
            if n.is_nan() {
                0.0
            } else {
                n
            }
        }
    };
    if a.is_empty() {
        let h = l.min(s.len() as f64);
        if h < 0.0 {
            return from_utf16(site, &s);
        }
        let h = h as usize;
        let mut out = s[..h].to_vec();
        out.extend_from_slice(&o);
        out.extend_from_slice(&s[h..]);
        return from_utf16(site, &out);
    }
    let mut c = 0;
    let mut u = 0.0;
    loop {
        let Some(h) = index_of(&s, &a, c) else {
            return from_utf16(site, &s);
        };
        if u == l {
            let mut out = s[..h].to_vec();
            out.extend_from_slice(&o);
            out.extend_from_slice(&s[h + a.len()..]);
            return from_utf16(site, &out);
        }
        u += 1.0;
        c = h + a.len();
    }
}

pub fn contains(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let s = text(&arg(args, 0));
    let t = text(&arg(args, 1));
    Ok(Value::Bool(s.as_str().contains(t.as_str())))
}

pub fn endswith(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let s = text(&arg(args, 0));
    let t = text(&arg(args, 1));
    Ok(Value::Bool(s.as_str().ends_with(t.as_str())))
}

pub fn startswith(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let s = text(&arg(args, 0));
    let t = text(&arg(args, 1));
    Ok(Value::Bool(s.as_str().starts_with(t.as_str())))
}

/// `str.pos(source, str)`: the UTF-16 index of the first match, NaN when
/// there is none.
pub fn pos(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let s = utf16(text(&arg(args, 0)).as_str());
    let t = utf16(text(&arg(args, 1)).as_str());
    Ok(Value::Num(match index_of(&s, &t, 0) {
        Some(i) => i as f64,
        None => f64::NAN,
    }))
}

/// `str.match(source, regex)`: the first match, `""` without one.
pub fn match_first(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let s = utf16(text(&arg(args, 0)).as_str());
    let pattern = utf16(text(&arg(args, 1)).as_str());
    match crate::regex::first_match(&s, &pattern) {
        Some(found) => {
            let (from, to) = found.unwrap_or((0, 0));
            from_utf16(site, &s[from..to])
        }
        None => Err(RunError::new(format!(
            "not supported yet: str.match() of this pattern at {}:0",
            site.line
        ))),
    }
}

/// `str.length`: UTF-16 code units.
pub fn length(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Num(text(&arg(args, 0)).utf16_len() as f64))
}

/// `str.substring(source, begin, end)`: `Number(begin) || 0`, the end
/// clamped to the length; RE10124 when the begin is negative or past the
/// end; positions truncated by `slice`.
pub fn substring(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let a = utf16(text(&arg(args, 0)).as_str());
    let zero_if_nan = |x: f64| if x.is_nan() { 0.0 } else { x };
    // `Number(x) || 0`: -0 is falsy too.
    let o = zero_if_nan(arg(args, 1).to_number()) + 0.0;
    let len = a.len() as f64;
    let l = match args.get(2) {
        None | Some(Value::Undef) => len,
        Some(v) => len.min(zero_if_nan(v.to_number()) + 0.0),
    };
    if o < 0.0 || o > l {
        return Err(RunError::builtin(
            state.idx,
            "RE10124",
            &format!(
                "Invalid value '{}' for 'begin_pos' parameter of the 'str.substring' function. It must be >= 0 or lower than the 'end_pos': ({})..",
                number_to_string(o),
                number_to_string(l)
            ),
            "str.substring",
            site.frame.as_ref(),
        ));
    }
    let start = o.trunc().min(len) as usize;
    let stop = l.trunc().max(0.0) as usize;
    if start >= stop {
        return Ok(Value::str(""));
    }
    from_utf16(site, &a[start..stop])
}

/// `str.format(pattern, ...args)` (`sd.format`): `MessageFormat` as the
/// bundle emulates it. `'` quotes (`''` is a quote); `{n}` is argument n
/// (`#,##0.###` half even for a number, `{n}` itself when there is no such
/// argument), `{n,number}`, `{n,number,integer|percent|currency|<pattern>}`;
/// `date`, `time` and `choice` keep the placeholder (the compiler refuses
/// a date or time with a pattern).
pub fn format(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let pattern = text(&arg(args, 0));
    let rest = if args.is_empty() { &[][..] } else { &args[1..] };
    limited(message_format(pattern.as_str(), rest).map(|s| Value::Str(JsStr::from(s)))?)
}

pub fn message_format(pattern: &str, args: &[Value]) -> std::result::Result<String, RunError> {
    let mut out = String::new();
    walk_pattern(pattern, &mut |piece| {
        match piece {
            Piece::Text(c) => out.push(c),
            Piece::Placeholder(parts, raw) => out.push_str(&format_argument(parts, raw, args)?),
        }
        Ok(())
    })?;
    Ok(out)
}

/// A piece of a `str.format` pattern.
enum Piece<'a> {
    Text(char),
    /// `{index,kind,style}` and its raw text.
    Placeholder(&'a [String; 3], &'a str),
}

/// The pattern parser of `sd.format`.
fn walk_pattern(
    pattern: &str,
    visit: &mut dyn FnMut(Piece<'_>) -> std::result::Result<(), RunError>,
) -> std::result::Result<(), RunError> {
    let n: Vec<char> = pattern.chars().collect();
    let mut quoted = false;
    let mut a = 0;
    while a < n.len() {
        let o = n[a];
        if o == '\'' {
            if n.get(a + 1) == Some(&'\'') {
                visit(Piece::Text('\''))?;
                a += 2;
            } else {
                quoted = !quoted;
                a += 1;
            }
            continue;
        }
        if o != '{' || quoted {
            visit(Piece::Text(o))?;
            a += 1;
            continue;
        }
        let mut parts = [String::new(), String::new(), String::new()];
        let mut c = 0;
        let mut depth = 0;
        let mut in_quote = false;
        let mut p = a + 1;
        while p < n.len() {
            let d = n[p];
            if in_quote {
                parts[c].push(d);
                if d == '\'' {
                    in_quote = false;
                }
            } else if d == ',' && c < 2 {
                c += 1;
            } else if d == '{' {
                depth += 1;
                parts[c].push(d);
            } else if d == '}' {
                if depth == 0 {
                    break;
                }
                depth -= 1;
                parts[c].push(d);
            } else if d == ' ' {
                if c != 1 || !parts[1].is_empty() {
                    parts[c].push(d);
                }
            } else {
                if d == '\'' {
                    in_quote = true;
                }
                parts[c].push(d);
            }
            p += 1;
        }
        if p >= n.len() {
            return Err(RunError::new("Unmatched braces in the pattern."));
        }
        let raw: String = n[a..=p].iter().collect();
        visit(Piece::Placeholder(&parts, &raw))?;
        a = p + 1;
    }
    Ok(())
}

/// Whether a literal `str.format` pattern has a placeholder whose format
/// type the engine rejects, or does not parse: the compiler refuses those.
/// (`{n,date,pattern}`, `{n,time,pattern}` format a time, `R_` in UTC.)
pub fn pattern_needs_dates(pattern: &str) -> bool {
    let mut found = false;
    let result = walk_pattern(pattern, &mut |piece| {
        if let Piece::Placeholder([_, kind, _], _) = piece {
            let k = kind.trim().to_lowercase();
            found |= !k.is_empty() && !matches!(k.as_str(), "number" | "date" | "time" | "choice");
        }
        Ok(())
    });
    found || result.is_err()
}

/// `fT`: the named number styles.
fn number_style(name: &str) -> Option<&'static str> {
    Some(match name {
        "" => "#,##0.###",
        "integer" => "#,##0",
        "percent" => "#,##0%",
        "currency" => "$#,##0.00",
        _ => return None,
    })
}

/// `DQ(x)`: a plain `{n}`; an array prints its elements as `join` does
/// (`[1.0, 2.5]`).
fn plain_argument(v: &Value) -> String {
    match v {
        Value::Num(x) if x.is_nan() => "NaN".into(),
        Value::Num(x) => message_pattern(*x, "#,##0.###").unwrap_or_default(),
        Value::Obj(_) => crate::array::java_text(v),
        other => other.to_js_string().as_str().to_string(),
    }
}

fn format_argument(
    [index, kind, style]: &[String; 3],
    raw: &str,
    args: &[Value],
) -> std::result::Result<String, RunError> {
    let digits = index.strip_prefix(['+', '-']).unwrap_or(index);
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Err(RunError::new(format!(
            "can't parse argument number: {index}"
        )));
    }
    let a = string_to_number(index);
    if a < 0.0 {
        return Err(RunError::new(format!("negative argument number: {index}")));
    }
    let o = kind.trim().to_lowercase();
    if !o.is_empty() && o != "number" {
        // `date`/`time` with a pattern format a finite number as a time in
        // UTC (`R_`, §4 T109); else the placeholder stays as written.
        if o == "date" || o == "time" {
            if !style.trim().is_empty() && a < args.len() as f64 {
                if let Value::Num(x) = &args[a as usize] {
                    if x.is_finite() {
                        return crate::datetime::format_utc(*x, style).map_err(RunError::new);
                    }
                }
            }
            return Ok(raw.to_string());
        }
        if o == "choice" {
            return Ok(raw.to_string());
        }
        return Err(RunError::new(format!("unknown format type: {kind}")));
    }
    let value = if a < args.len() as f64 {
        args[a as usize].clone()
    } else {
        Value::Undef
    };
    if matches!(value, Value::Undef) {
        return Ok(format!("{{{}}}", number_to_string(a)));
    }
    Ok(match value {
        Value::Num(x) if !o.is_empty() => {
            if x.is_nan() {
                "NaN".into()
            } else {
                let key = style.trim().to_lowercase();
                let pattern = number_style(&key).map_or(style.as_str(), |p| p);
                message_pattern(x, pattern).map_err(RunError::new)?
            }
        }
        other => plain_argument(&other),
    })
}

#[cfg(test)]
mod tests {

    #[test]
    fn longest_string() {
        assert!(limited_at(Value::str("abcd"), 4).is_ok());
        let e = limited_at(Value::str("abcde"), 4).unwrap_err();
        assert_eq!(e.message, "Invalid string length");
        // Four UTF-8 bytes, two UTF-16 units.
        assert!(limited_at(Value::str("\u{1F600}"), 2).is_ok());
    }

    use super::*;

    #[test]
    fn message_format_probes() {
        let args = [Value::Num(98.0), Value::Num(98.0 / 7.0)];
        assert_eq!(
            message_format("{0} and {1,number,#.##}", &args).unwrap(),
            "98 and 14"
        );
        assert_eq!(
            message_format("'{0}' {0} '' {2}", &args).unwrap(),
            "{0} 98 ' {2}"
        );
        assert_eq!(
            message_format("{1,number,percent}", &args).unwrap(),
            "1,400%"
        );
        assert_eq!(
            message_format("{0,number,integer}", &[Value::Num(1234.5)]).unwrap(),
            "1,234"
        );
        assert_eq!(message_format("{0}", &[Value::Bool(true)]).unwrap(), "true");
        assert_eq!(message_format("{0}", &[Value::NA]).unwrap(), "NaN");
        assert!(message_format("{0", &args).is_err());
        assert_eq!(
            message_format("{x}", &args).unwrap_err().message,
            "can't parse argument number: x"
        );
    }

    #[test]
    fn tostring_forms() {
        let s = |v: Value, f: Value| to_string_with(&v, &f).unwrap();
        assert_eq!(s(Value::Num(2.5), Value::str("price")), "price3");
        assert_eq!(s(Value::Num(0.1234), Value::str("percent")), "0.12%");
        assert_eq!(s(Value::Num(1234567.0), Value::str("volume")), "1.235M");
        assert_eq!(s(Value::Bool(true), Value::Undef), "true");
        assert_eq!(s(Value::str("x"), Value::str("#.#")), "x");
        assert_eq!(s(Value::NA, Value::Undef), "NaN");
        assert_eq!(s(Value::Num(1.0), Value::str("")), "1");
        assert_eq!(s(Value::Num(1234.5), Value::str("")), "1,234.5");
        assert_eq!(s(Value::Num(-1.5), Value::str("0.0;(0.0)")), "(1.5)");
        assert_eq!(s(Value::NA, Value::str("0.0.0")), "NaN");
        assert!(to_string_with(&Value::Num(1.0), &Value::str("0.0.0")).is_err());
        assert_eq!(
            message_format("{0,number,0#}", &[Value::Num(1.0)])
                .unwrap_err()
                .message,
            "Malformed pattern \"0#\""
        );
    }
}
