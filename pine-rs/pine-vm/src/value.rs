// SPDX-License-Identifier: AGPL-3.0-only

//! Values as the JavaScript engine holds them (DESIGN.md §2.3), and the
//! JavaScript abstract operations the engine's operators apply to them:
//! ToNumber, ToString, truthiness, strict equality, the relational
//! comparison.

use std::cmp::Ordering;
use std::fmt;
use std::rc::Rc;

use crate::object::{ObjRef, Object};

/// A JavaScript value. Every Pine type maps onto these (DESIGN.md §2.3):
/// `int` and `float` are `Num`, `na` is `Num(NaN)`, colours are `Str`.
///
/// `Obj` holds the objects of M2 phase 5 (arrays).
#[derive(Clone, Debug)]
pub enum Value {
    Num(f64),
    Bool(bool),
    Str(JsStr),
    /// JavaScript `undefined` (DESIGN.md §4 T7).
    Undef,
    /// JavaScript `null` (else-less if-expressions, §4 T4).
    Null,
    /// A JavaScript array: a tuple (`[a, b]` of an if/switch value, the
    /// slot of a tuple declaration), compared by reference.
    Tuple(Tuple),
    /// An object with reference semantics (`object.rs`).
    Obj(ObjRef),
}

impl Value {
    pub const NA: Value = Value::Num(f64::NAN);

    pub fn str(text: &str) -> Value {
        Value::Str(JsStr::from(text))
    }

    pub fn tuple(items: Vec<Value>) -> Value {
        Value::Tuple(Tuple::from(items))
    }

    /// `typeof value` of the cases the engine distinguishes.
    pub fn type_name(&self) -> &'static str {
        match self {
            Value::Num(_) => "number",
            Value::Bool(_) => "boolean",
            Value::Str(_) => "string",
            Value::Undef => "undefined",
            Value::Null | Value::Tuple(_) | Value::Obj(_) => "object",
        }
    }

    pub fn as_num(&self) -> Option<f64> {
        match self {
            Value::Num(n) => Some(*n),
            _ => None,
        }
    }

    /// `value == null || Number.isNaN(value)`: the "missing" operand of the
    /// engine's v6 comparisons.
    pub fn is_missing(&self) -> bool {
        match self {
            Value::Num(n) => n.is_nan(),
            Value::Undef | Value::Null => true,
            _ => false,
        }
    }

    /// JavaScript truthiness: `false`, `0`, `-0`, `NaN`, `""`, `null` and
    /// `undefined` are false.
    pub fn truthy(&self) -> bool {
        match self {
            Value::Num(n) => !(*n == 0.0 || n.is_nan()),
            Value::Bool(b) => *b,
            Value::Str(s) => !s.is_empty(),
            Value::Undef | Value::Null => false,
            Value::Tuple(_) | Value::Obj(_) => true,
        }
    }

    /// ToNumber.
    pub fn to_number(&self) -> f64 {
        match self {
            Value::Num(n) => *n,
            Value::Bool(b) => f64::from(u8::from(*b)),
            Value::Str(s) => string_to_number(s.as_str()),
            Value::Undef => f64::NAN,
            Value::Null => 0.0,
            // ToPrimitive of an array is its `join()`, of an object its
            // `toString()`.
            Value::Tuple(_) | Value::Obj(_) => string_to_number(&self.to_string_lossless()),
        }
    }

    /// ToString.
    pub fn to_js_string(&self) -> JsStr {
        match self {
            Value::Str(s) => s.clone(),
            other => JsStr::from(other.to_string_lossless().as_str()),
        }
    }

    fn to_string_lossless(&self) -> String {
        match self {
            Value::Num(n) => number_to_string(*n),
            Value::Bool(b) => b.to_string(),
            Value::Str(s) => s.as_str().to_string(),
            Value::Undef => "undefined".to_string(),
            Value::Null => "null".to_string(),
            // `Array.prototype.join`: null and undefined elements are empty.
            Value::Tuple(items) => items
                .iter()
                .map(|v| match v {
                    Value::Undef | Value::Null => String::new(),
                    other => other.to_string_lossless(),
                })
                .collect::<Vec<_>>()
                .join(","),
            Value::Obj(o) => match &*o.borrow() {
                Object::Array(a) => a.to_text(),
                Object::Udt(u) => u.to_text(),
                Object::Map(m) => format!("PineMapObject({})", m.len()),
                Object::Matrix(m) => m.to_text(),
                // Plain JavaScript objects.
                _ => "[object Object]".to_string(),
            },
        }
    }

    /// `===`.
    pub fn strict_eq(&self, other: &Value) -> bool {
        match (self, other) {
            (Value::Num(a), Value::Num(b)) => a == b,
            (Value::Bool(a), Value::Bool(b)) => a == b,
            (Value::Str(a), Value::Str(b)) => a == b,
            (Value::Undef, Value::Undef) | (Value::Null, Value::Null) => true,
            (Value::Tuple(a), Value::Tuple(b)) => a.same(b),
            (Value::Obj(a), Value::Obj(b)) => Rc::ptr_eq(a, b),
            _ => false,
        }
    }

    /// `Object.is`: NaN equals NaN, `+0` differs from `-0`.
    pub fn same_value(&self, other: &Value) -> bool {
        match (self, other) {
            (Value::Num(a), Value::Num(b)) => {
                (a.is_nan() && b.is_nan()) || a.to_bits() == b.to_bits()
            }
            _ => self.strict_eq(other),
        }
    }
}

impl From<f64> for Value {
    fn from(n: f64) -> Self {
        Value::Num(n)
    }
}

impl From<bool> for Value {
    fn from(b: bool) -> Self {
        Value::Bool(b)
    }
}

impl fmt::Display for Value {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.to_string_lossless())
    }
}

/// The abstract relational comparison `left < right` of two primitives:
/// `None` when it is `undefined` (a NaN operand).
pub fn js_less_than(left: &Value, right: &Value) -> Option<bool> {
    if let (Value::Str(a), Value::Str(b)) = (left, right) {
        return Some(a.cmp_utf16(b) == Ordering::Less);
    }
    let (a, b) = (left.to_number(), right.to_number());
    if a.is_nan() || b.is_nan() {
        None
    } else {
        Some(a < b)
    }
}

/// An immutable JavaScript string. Lengths, comparisons and limits follow
/// UTF-16 code units, as in JavaScript; the text is kept as UTF-8 (scripts
/// and the host exchange UTF-8, and Pine string literals cannot spell a lone
/// surrogate). The UTF-16 length is kept beside the text: `+` checks it
/// on every concatenation (the 40960 limit), which would otherwise rescan
/// the whole string each time a loop appends to it.
///
/// One pointer, so that a [`Value`] is two words.
#[derive(Clone)]
pub struct JsStr(Rc<Text>);

struct Text {
    text: String,
    utf16: usize,
}

/// The items of a JavaScript array that nothing changes, in one pointer.
#[derive(Clone, Debug, Default)]
pub struct Tuple(Rc<Vec<Value>>);

impl Tuple {
    /// The same array, as `===` has it.
    pub fn same(&self, other: &Tuple) -> bool {
        Rc::ptr_eq(&self.0, &other.0)
    }

    /// Adds an item to a tuple that is being made.
    pub(crate) fn push(&mut self, item: Value) {
        let items = Rc::get_mut(&mut self.0).expect("a tuple being made");
        items.push(item);
    }

    /// Without its items, to make another of; `None` where something holds it yet.
    pub(crate) fn emptied(mut self) -> Option<Tuple> {
        Rc::get_mut(&mut self.0)?.clear();
        Some(self)
    }
}

impl std::ops::Deref for Tuple {
    type Target = [Value];

    fn deref(&self) -> &[Value] {
        &self.0
    }
}

impl From<Vec<Value>> for Tuple {
    fn from(items: Vec<Value>) -> Tuple {
        Tuple(Rc::new(items))
    }
}

impl FromIterator<Value> for Tuple {
    fn from_iter<I: IntoIterator<Item = Value>>(items: I) -> Tuple {
        Tuple::from(items.into_iter().collect::<Vec<_>>())
    }
}

impl PartialEq for JsStr {
    fn eq(&self, other: &Self) -> bool {
        self.0.text == other.0.text
    }
}

impl Eq for JsStr {}

impl std::hash::Hash for JsStr {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.0.text.hash(state)
    }
}

impl JsStr {
    pub fn as_str(&self) -> &str {
        &self.0.text
    }

    pub fn is_empty(&self) -> bool {
        self.0.text.is_empty()
    }

    /// The same text in the same place (quicker than comparing it).
    pub fn same(&self, other: &JsStr) -> bool {
        Rc::ptr_eq(&self.0, &other.0)
    }

    /// `length`: UTF-16 code units.
    pub fn utf16_len(&self) -> usize {
        self.0.utf16
    }

    /// The order of JavaScript's `<` on strings: by UTF-16 code units.
    pub fn cmp_utf16(&self, other: &JsStr) -> Ordering {
        self.0.text.encode_utf16().cmp(other.0.text.encode_utf16())
    }

    pub fn concat(&self, other: &JsStr) -> JsStr {
        let mut text = String::with_capacity(self.0.text.len() + other.0.text.len());
        text.push_str(&self.0.text);
        text.push_str(&other.0.text);
        JsStr(Rc::new(Text {
            text,
            utf16: self.0.utf16 + other.0.utf16,
        }))
    }
}

fn utf16_len(text: &str) -> usize {
    if text.is_ascii() {
        text.len()
    } else {
        text.chars().map(char::len_utf16).sum()
    }
}

impl From<&str> for JsStr {
    fn from(text: &str) -> Self {
        JsStr::from(text.to_string())
    }
}

impl From<String> for JsStr {
    fn from(text: String) -> Self {
        JsStr(Rc::new(Text {
            utf16: utf16_len(&text),
            text,
        }))
    }
}

impl fmt::Debug for JsStr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        fmt::Debug::fmt(self.as_str(), f)
    }
}

impl fmt::Display for JsStr {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// `Number.prototype.toString()` (shortest round-trip digits).
pub fn number_to_string(value: f64) -> String {
    pine_num::js::number_to_string(value)
}

/// JavaScript's WhiteSpace and LineTerminator code points (what `trim`,
/// `\s` and StringToNumber skip).
pub fn is_js_space(c: char) -> bool {
    matches!(
        c,
        '\u{9}' | '\u{a}' | '\u{b}' | '\u{c}' | '\u{d}' | ' ' | '\u{a0}' | '\u{1680}' | '\u{2000}'
            ..='\u{200a}'
                | '\u{2028}'
                | '\u{2029}'
                | '\u{202f}'
                | '\u{205f}'
                | '\u{3000}'
                | '\u{feff}'
    )
}

/// `String.prototype.trim`.
pub fn js_trim(text: &str) -> &str {
    text.trim_matches(is_js_space)
}

/// StringToNumber (ECMAScript 7.1.4.1.1): `Number("…")`.
pub fn string_to_number(text: &str) -> f64 {
    let s = js_trim(text);
    if s.is_empty() {
        return 0.0;
    }
    let bytes = s.as_bytes();
    if bytes.len() > 2 && bytes[0] == b'0' {
        let radix = match bytes[1] {
            b'x' | b'X' => 16,
            b'o' | b'O' => 8,
            b'b' | b'B' => 2,
            _ => 0,
        };
        if radix != 0 {
            return non_decimal(&s[2..], radix);
        }
    }
    let (sign, body) = match bytes[0] {
        b'+' => (1.0, &s[1..]),
        b'-' => (-1.0, &s[1..]),
        _ => (1.0, s),
    };
    if body == "Infinity" {
        return sign * f64::INFINITY;
    }
    if !is_decimal_literal(body) {
        return f64::NAN;
    }
    // Rust's parser is correctly rounded, as JavaScript's is.
    match body.parse::<f64>() {
        Ok(v) => sign * v,
        Err(_) => f64::NAN,
    }
}

/// StrUnsignedDecimalLiteral without `Infinity`: digits with an optional
/// `.`, at least one digit, then an optional exponent.
fn is_decimal_literal(s: &str) -> bool {
    let b = s.as_bytes();
    let mut i = 0;
    let mut digits = 0;
    while i < b.len() && b[i].is_ascii_digit() {
        i += 1;
        digits += 1;
    }
    if i < b.len() && b[i] == b'.' {
        i += 1;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
            digits += 1;
        }
    }
    if digits == 0 {
        return false;
    }
    if i < b.len() && (b[i] == b'e' || b[i] == b'E') {
        i += 1;
        if i < b.len() && (b[i] == b'+' || b[i] == b'-') {
            i += 1;
        }
        let start = i;
        while i < b.len() && b[i].is_ascii_digit() {
            i += 1;
        }
        if i == start {
            return false;
        }
    }
    i == b.len()
}

/// `0x…`, `0o…`, `0b…`: the exact value rounded to the nearest double
/// (ties to even).
fn non_decimal(digits: &str, radix: u32) -> f64 {
    if digits.is_empty() {
        return f64::NAN;
    }
    let width = match radix {
        16 => 4,
        8 => 3,
        _ => 1,
    };
    let mut bits: Vec<bool> = Vec::with_capacity(digits.len() * width);
    for c in digits.chars() {
        let Some(d) = c.to_digit(radix) else {
            return f64::NAN;
        };
        for k in (0..width).rev() {
            bits.push((d >> k) & 1 == 1);
        }
    }
    let first = match bits.iter().position(|&b| b) {
        Some(p) => p,
        None => return 0.0,
    };
    let bits = &bits[first..];
    if bits.len() <= 53 {
        return bits
            .iter()
            .fold(0.0, |acc, &b| acc * 2.0 + f64::from(u8::from(b)));
    }
    let mut mantissa: u64 = bits[..53]
        .iter()
        .fold(0, |acc, &b| (acc << 1) | u64::from(b));
    let half = bits[53];
    let sticky = bits[54..].iter().any(|&b| b);
    if half && (sticky || mantissa & 1 == 1) {
        mantissa += 1;
    }
    let exponent = (bits.len() - 53) as i32;
    if exponent > 1000 {
        return f64::INFINITY;
    }
    // mantissa ≤ 2^53: exact, then an exact power of two.
    mantissa as f64 * 2f64.powi(exponent)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn to_number_of_strings() {
        assert_eq!(string_to_number(""), 0.0);
        assert_eq!(string_to_number("  12.5 "), 12.5);
        assert_eq!(string_to_number("-1e3"), -1000.0);
        assert_eq!(string_to_number(".5"), 0.5);
        assert_eq!(string_to_number("5."), 5.0);
        assert!(string_to_number("1e").is_nan());
        assert!(string_to_number("abc").is_nan());
        assert!(string_to_number("inf").is_nan());
        assert_eq!(string_to_number("-Infinity"), f64::NEG_INFINITY);
        assert_eq!(string_to_number("0x1F"), 31.0);
        assert!(string_to_number("-0x1F").is_nan());
        assert_eq!(string_to_number("0b101"), 5.0);
        assert_eq!(
            string_to_number("0x20000000000001"),
            9007199254740992.0,
            "ties to even"
        );
        assert_eq!(string_to_number("0x20000000000003"), 9007199254740996.0);
        assert!(string_to_number("1_0").is_nan());
        assert_eq!(string_to_number("\u{feff}7\u{2028}"), 7.0);
        assert!(string_to_number("\u{85}7").is_nan());
    }

    #[test]
    fn javascript_values() {
        assert!(!Value::Num(-0.0).truthy());
        assert!(Value::str("0").truthy());
        assert_eq!(Value::Null.to_number(), 0.0);
        assert!(Value::Undef.to_number().is_nan());
        assert_eq!(Value::Num(1e21).to_js_string().as_str(), "1e+21");
        assert_eq!(Value::Num(-0.0).to_js_string().as_str(), "0");
        assert!(Value::NA.is_missing() && Value::Null.is_missing());
        assert!(!Value::NA.strict_eq(&Value::NA));
        assert!(Value::NA.same_value(&Value::NA));
        assert!(!Value::Num(0.0).same_value(&Value::Num(-0.0)));
        assert_eq!(js_less_than(&Value::str("a"), &Value::str("b")), Some(true));
        // U+FF5E sorts after U+1F600's high surrogate in UTF-16.
        assert_eq!(
            js_less_than(&Value::str("\u{1F600}"), &Value::str("\u{FF5E}")),
            Some(true)
        );
        assert_eq!(js_less_than(&Value::Num(1.0), &Value::NA), None);
        assert_eq!(
            js_less_than(&Value::Bool(false), &Value::Num(0.5)),
            Some(true)
        );
    }
}
