// SPDX-License-Identifier: AGPL-3.0-only

//! An ordered JSON value for the messages the host writes, in the wire
//! format of `pine-rs/tools/README.md`: numbers JSON cannot hold (NaN,
//! ±Infinity, -0) are `{"$num":"…"}`, an undefined array element is
//! `{"$undef":true}`, an undefined field is left out (build objects without
//! it).

use std::rc::Rc;

use pine_vm::value::number_to_string;
use pine_vm::Value;

#[derive(Debug, Clone, PartialEq)]
pub enum Json {
    Null,
    /// An array element that is `undefined`.
    Undef,
    Bool(bool),
    Num(f64),
    Str(String),
    Arr(Vec<Json>),
    Obj(Vec<(String, Json)>),
    /// The points of a series: a chart of minutes has tens of thousands in each.
    Points(Vec<Point>),
}

/// `{time, value, color}`: a value that is not a number is null, no colour is left out.
#[derive(Debug, Clone, PartialEq)]
pub struct Point {
    pub time: f64,
    pub value: Option<f64>,
    pub color: Option<Rc<str>>,
}

impl Point {
    fn write(&self, out: &mut String) {
        out.push_str("{\"time\":");
        write_number(self.time, out);
        out.push_str(",\"value\":");
        match self.value {
            Some(n) => write_number(n, out),
            None => out.push_str("null"),
        }
        if let Some(color) = &self.color {
            out.push_str(",\"color\":");
            write_string(color, out);
        }
        out.push('}');
    }
}

impl Json {
    pub fn obj() -> Json {
        Json::Obj(Vec::new())
    }

    /// Adds a field (builder style).
    pub fn with(mut self, key: &str, value: impl Into<Json>) -> Json {
        if let Json::Obj(fields) = &mut self {
            fields.push((key.to_string(), value.into()));
        }
        self
    }

    pub fn push(&mut self, key: &str, value: impl Into<Json>) {
        if let Json::Obj(fields) = self {
            fields.push((key.to_string(), value.into()));
        }
    }

    /// `object[key]`.
    pub fn get(&self, key: &str) -> Option<&Json> {
        match self {
            Json::Obj(fields) => fields.iter().find(|(k, _)| k == key).map(|(_, v)| v),
            _ => None,
        }
    }

    /// `object[key] = value`.
    pub fn set(&mut self, key: &str, value: Json) {
        if let Json::Obj(fields) = self {
            match fields.iter_mut().find(|(k, _)| k == key) {
                Some((_, old)) => *old = value,
                None => fields.push((key.to_string(), value)),
            }
        }
    }

    /// The JSON text, on one line.
    pub fn to_line(&self) -> String {
        let mut out = String::new();
        self.write(&mut out);
        out
    }

    pub fn write(&self, out: &mut String) {
        match self {
            Json::Null => out.push_str("null"),
            Json::Undef => out.push_str("{\"$undef\":true}"),
            Json::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
            Json::Num(n) => write_number(*n, out),
            Json::Str(s) => write_string(s, out),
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
            Json::Points(points) => {
                out.push('[');
                for (i, point) in points.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    point.write(out);
                }
                out.push(']');
            }
            Json::Obj(fields) => {
                out.push('{');
                for (i, (key, value)) in fields.iter().enumerate() {
                    if i > 0 {
                        out.push(',');
                    }
                    write_string(key, out);
                    out.push(':');
                    value.write(out);
                }
                out.push('}');
            }
        }
    }
}

fn write_number(n: f64, out: &mut String) {
    if n.is_nan() {
        out.push_str("{\"$num\":\"NaN\"}");
    } else if n.is_infinite() {
        out.push_str(if n > 0.0 {
            "{\"$num\":\"Infinity\"}"
        } else {
            "{\"$num\":\"-Infinity\"}"
        });
    } else if n == 0.0 && n.is_sign_negative() {
        out.push_str("{\"$num\":\"-0\"}");
    } else {
        // JSON.stringify writes numbers as String(n).
        out.push_str(&number_to_string(n));
    }
}

/// `JSON.stringify` of a string.
pub fn write_string(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => {
                out.push_str(&format!("\\u{:04x}", c as u32));
            }
            c => out.push(c),
        }
    }
    out.push('"');
}

impl From<bool> for Json {
    fn from(b: bool) -> Self {
        Json::Bool(b)
    }
}

impl From<f64> for Json {
    fn from(n: f64) -> Self {
        Json::Num(n)
    }
}

impl From<&str> for Json {
    fn from(s: &str) -> Self {
        Json::Str(s.to_string())
    }
}

impl From<String> for Json {
    fn from(s: String) -> Self {
        Json::Str(s)
    }
}

impl From<Vec<Json>> for Json {
    fn from(items: Vec<Json>) -> Self {
        Json::Arr(items)
    }
}

impl From<&Value> for Json {
    /// A JavaScript value as an array element (`undefined` is marked).
    fn from(v: &Value) -> Self {
        match v {
            Value::Num(n) => Json::Num(*n),
            Value::Bool(b) => Json::Bool(*b),
            Value::Str(s) => Json::Str(s.as_str().to_string()),
            Value::Undef => Json::Undef,
            Value::Null => Json::Null,
            // The comparison harness prints objects as `<typeof>`.
            Value::Tuple(_) | Value::Obj(_) => Json::Str("<object>".into()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn wire_format() {
        let j = Json::obj().with("a", f64::NAN).with("b", -0.0).with(
            "c",
            vec![Json::Undef, Json::Num(1e21), Json::Str("x\"\n\u{1}".into())],
        );
        assert_eq!(
            j.to_line(),
            r#"{"a":{"$num":"NaN"},"b":{"$num":"-0"},"c":[{"$undef":true},1e+21,"x\"\n\u0001"]}"#
        );
    }
}
