// SPDX-License-Identifier: AGPL-3.0-only

//! `JSON.parse` and `JSON.stringify` for the tickers with settings
//! (`={"adjustment":"splits","symbol":"TWSE:2330"}`, `ticker.rs`): the order
//! of the keys is part of a ticker's text.

use std::fmt::Write as _;

use pine_vm::value::number_to_string;

#[derive(Debug, Clone, PartialEq)]
pub enum Json {
    Null,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    /// The entries in the order JavaScript lists them.
    Obj(Vec<(String, Json)>),
}

/// A key that is an array index: those come first, by their number.
fn index(key: &str) -> Option<u32> {
    let n: u32 = key.parse().ok()?;
    (n != u32::MAX && n.to_string() == key).then_some(n)
}

impl Json {
    /// An object of these entries; a key given again keeps its place and takes
    /// the later value.
    pub fn object(entries: Vec<(String, Json)>) -> Json {
        let mut out: Vec<(String, Json)> = Vec::with_capacity(entries.len());
        for (key, value) in entries {
            match out.iter_mut().find(|(k, _)| *k == key) {
                Some(known) => known.1 = value,
                None => out.push((key, value)),
            }
        }
        out.sort_by_key(|(k, _)| index(k).map_or((1, 0), |n| (0, n)));
        Json::Obj(out)
    }

    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(entries) => entries.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    pub fn text(&self) -> Option<&str> {
        match self {
            Json::Str(s) => Some(s),
            _ => None,
        }
    }

    /// `JSON.parse(text)`; `None` where it throws.
    pub fn parse(text: &str) -> Option<Json> {
        let mut p = Parser {
            rest: text,
            depth: 0,
        };
        let value = p.value()?;
        p.space();
        p.rest.is_empty().then_some(value)
    }

    /// `JSON.stringify(value)`.
    pub fn write(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            // `-0` is `0`.
            Json::Num(n) if n.is_finite() => out.push_str(&number_to_string(*n + 0.0)),
            Json::Num(_) => out.push_str("null"),
            Json::Str(s) => quote(s, out),
            Json::Arr(items) => {
                out.push('[');
                for (i, item) in items.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    item.write(out);
                }
                out.push(']');
            }
            Json::Obj(entries) => {
                out.push('{');
                for (i, (key, value)) in entries.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    quote(key, out);
                    out.push(':');
                    value.write(out);
                }
                out.push('}');
            }
        }
    }

    pub fn to_text(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }
}

/// `JSON.stringify` of a string.
pub fn quote(text: &str, out: &mut String) {
    out.push('"');
    for c in text.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if c < ' ' => {
                let _ = write!(out, "\\u{:04x}", u32::from(c));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

struct Parser<'a> {
    rest: &'a str,
    depth: u32,
}

impl Parser<'_> {
    fn space(&mut self) {
        self.rest = self.rest.trim_start_matches([' ', '\t', '\n', '\r']);
    }

    fn take(&mut self, text: &str) -> Option<()> {
        self.rest = self.rest.strip_prefix(text)?;
        Some(())
    }

    fn next(&mut self) -> Option<char> {
        let c = self.rest.chars().next()?;
        self.rest = &self.rest[c.len_utf8()..];
        Some(c)
    }

    fn value(&mut self) -> Option<Json> {
        self.space();
        Some(match self.rest.chars().next()? {
            '{' => {
                let mut entries = Vec::new();
                self.list('}', &mut |p| {
                    p.space();
                    let key = p.string()?;
                    p.space();
                    p.take(":")?;
                    entries.push((key, p.value()?));
                    Some(())
                })?;
                Json::object(entries)
            }
            '[' => {
                let mut items = Vec::new();
                self.list(']', &mut |p| {
                    items.push(p.value()?);
                    Some(())
                })?;
                Json::Arr(items)
            }
            '"' => Json::Str(self.string()?),
            't' => self.take("true").map(|()| Json::Bool(true))?,
            'f' => self.take("false").map(|()| Json::Bool(false))?,
            'n' => self.take("null").map(|()| Json::Null)?,
            _ => self.number()?,
        })
    }

    /// The items between the bracket that comes next and `close`.
    fn list(&mut self, close: char, item: &mut dyn FnMut(&mut Self) -> Option<()>) -> Option<()> {
        self.next()?;
        self.depth += 1;
        // Deeper than any ticker: refused.
        if self.depth > 100 {
            return None;
        }
        self.space();
        if self.rest.starts_with(close) {
            self.next()?;
        } else {
            loop {
                item(self)?;
                self.space();
                match self.next()? {
                    ',' => {}
                    c if c == close => break,
                    _ => return None,
                }
            }
        }
        self.depth -= 1;
        Some(())
    }

    fn string(&mut self) -> Option<String> {
        self.take("\"")?;
        let mut out = String::new();
        loop {
            match self.next()? {
                '"' => return Some(out),
                '\\' => {
                    let c = self.next()?;
                    out.push(match c {
                        '"' | '\\' | '/' => c,
                        'b' => '\u{8}',
                        'f' => '\u{c}',
                        'n' => '\n',
                        'r' => '\r',
                        't' => '\t',
                        // Half of a surrogate pair is no text here: refused.
                        'u' => char::from_u32(self.hex()?)?,
                        _ => return None,
                    });
                }
                c if c < ' ' => return None,
                c => out.push(c),
            }
        }
    }

    fn hex(&mut self) -> Option<u32> {
        let four = self.rest.get(..4)?;
        if !four.bytes().all(|b| b.is_ascii_hexdigit()) {
            return None;
        }
        self.rest = &self.rest[4..];
        u32::from_str_radix(four, 16).ok()
    }

    fn number(&mut self) -> Option<Json> {
        let bytes = self.rest.as_bytes();
        let digits = |from: usize| {
            let n = bytes[from..].iter().take_while(|b| b.is_ascii_digit());
            from + n.count()
        };
        let start = usize::from(bytes.first() == Some(&b'-'));
        let mut end = digits(start);
        // No leading zero.
        if end == start || end > start + 1 && bytes[start] == b'0' {
            return None;
        }
        if bytes.get(end) == Some(&b'.') {
            let from = end + 1;
            end = digits(from);
            if end == from {
                return None;
            }
        }
        if matches!(bytes.get(end), Some(b'e' | b'E')) {
            let sign = usize::from(matches!(bytes.get(end + 1), Some(b'+' | b'-')));
            let from = end + 1 + sign;
            end = digits(from);
            if end == from {
                return None;
            }
        }
        let value = self.rest[..end].parse().ok()?;
        self.rest = &self.rest[end..];
        Some(Json::Num(value))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn again(text: &str) -> Option<String> {
        Json::parse(text).map(|v| v.to_text())
    }

    /// Against `JSON.stringify(JSON.parse(text))`.
    #[test]
    fn as_javascript() {
        for (text, out) in [
            (
                r#"{"b":1,"a":"x","2":true,"1":null}"#,
                r#"{"1":null,"2":true,"b":1,"a":"x"}"#,
            ),
            (r#" [ 1.50 , -0, 1e21, [] , {} ] "#, "[1.5,0,1e+21,[],{}]"),
            (r#"{"a":1,"b":2,"a":3}"#, r#"{"a":3,"b":2}"#),
            (r#""\u0041\n\"\/""#, r#""A\n\"/""#),
        ] {
            assert_eq!(again(text).as_deref(), Some(out), "{text}");
        }
        for bad in [
            "", "{", "{a:1}", "01", "1.", "1e", "[1,]", "\"\t\"", "{} x", "tru",
        ] {
            assert_eq!(again(bad), None, "{bad}");
        }
    }
}
