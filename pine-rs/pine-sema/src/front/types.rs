// SPDX-License-Identifier: AGPL-3.0-only
//
// `infer`, `describe` and `eval_const` are PineTS 0.13.1's
// `inputs/qualifiers.ts` and `inputs/constEval.ts` (Copyright (C) 2026
// LuxAlgo, AGPL-3.0-only) with this site's build-time changes.

//! What the compile-time checks know about an expression: its qualified
//! type (`vi`, `inferQualified`) and its constant value (`es`, `evalConst`).
//! Both see only expressions built from known pieces; anything else is
//! `None` and never reported (DESIGN.md §1.11.1).

use std::borrow::Cow;
use std::collections::HashMap;
use std::rc::Rc;

use pine_std::constants::{constant, Constant};

use super::tree::{Id, Lit, Tree, K};

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Qual {
    Const,
    Input,
    Simple,
    Series,
}

impl Qual {
    pub fn name(self) -> &'static str {
        match self {
            Qual::Const => "const",
            Qual::Input => "input",
            Qual::Simple => "simple",
            Qual::Series => "series",
        }
    }

    fn parse(text: &str) -> Option<Qual> {
        Some(match text {
            "const" => Qual::Const,
            "input" => Qual::Input,
            "simple" => Qual::Simple,
            "series" => Qual::Series,
            _ => return None,
        })
    }
}

/// `{type, qual}`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Qualified {
    pub ty: Cow<'static, str>,
    pub qual: Qual,
}

pub fn q(ty: &'static str, qual: Qual) -> Qualified {
    Qualified {
        ty: Cow::Borrowed(ty),
        qual,
    }
}

impl Qualified {
    pub fn named(ty: &str, qual: Qual) -> Qualified {
        Qualified {
            ty: Cow::Owned(ty.to_string()),
            qual,
        }
    }

    pub fn is(&self, ty: &str) -> bool {
        self.ty == ty
    }

    pub fn with(&self, qual: Qual) -> Qualified {
        Qualified {
            ty: self.ty.clone(),
            qual,
        }
    }

    pub fn numeric(&self) -> bool {
        self.ty == "int" || self.ty == "float"
    }

    /// `qual type`.
    pub fn text(&self) -> String {
        format!("{} {}", self.qual.name(), self.ty)
    }
}

/// `annotation(raw)` of `pine-overloads.ts`: a declared type's qualifier and
/// type, spaces dropped, `T[]` written `array<T>`.
pub fn annotation(raw: Option<&str>) -> (Option<Cow<'static, str>>, Option<Qual>) {
    let Some(raw) = raw.map(str::trim).filter(|r| !r.is_empty()) else {
        return (None, None);
    };
    let mut rest = raw;
    let mut qual = None;
    if let Some(i) = raw.find(char::is_whitespace) {
        if let Some(found) = Qual::parse(&raw[..i]) {
            qual = Some(found);
            rest = raw[i..].trim_start();
        }
    }
    let name: String = rest.chars().filter(|c| !c.is_whitespace()).collect();
    let ty = match name.strip_suffix("[]") {
        Some(element) => format!("array<{element}>"),
        None => name,
    };
    (Some(Cow::Owned(ty)), qual)
}

/// A name's binding for [`infer`]: a user variable of a known type, one
/// whose type is unknown (it still hides a built-in), or no user variable.
pub enum Lookup {
    Known(Qualified),
    Unknown,
    Missing,
}

/// `c2`: the built-in variables PineTS types.
fn builtin_variable(name: &str) -> Option<Qualified> {
    use Qual::{Const, Series, Simple};
    Some(match name {
        "open" | "high" | "low" | "close" | "volume" | "hl2" | "hlc3" | "ohlc4" | "hlcc4"
        | "ask" | "bid" => q("float", Series),
        "aggressor.buy" | "aggressor.sell" => q("int", Const),
        "aggressor_side" | "time_tradingday" | "last_bar_time" | "bar_index" | "last_bar_index"
        | "time" | "time_close" | "timenow" | "year" | "month" | "weekofyear" | "dayofmonth"
        | "dayofweek" | "hour" | "minute" | "second" => q("int", Series),
        "barstate.isfirst"
        | "barstate.islast"
        | "barstate.ishistory"
        | "barstate.isrealtime"
        | "barstate.isnew"
        | "barstate.isconfirmed"
        | "barstate.islastconfirmedhistory" => q("bool", Series),
        "timeframe.multiplier" => q("int", Simple),
        "syminfo.mintick" | "syminfo.pointvalue" => q("float", Simple),
        "timeframe.period"
        | "syminfo.ticker"
        | "syminfo.tickerid"
        | "syminfo.timezone"
        | "syminfo.currency"
        | "syminfo.type"
        | "syminfo.prefix"
        | "syminfo.root"
        | "syminfo.description" => q("string", Simple),
        "timeframe.isintraday"
        | "timeframe.isdaily"
        | "timeframe.isweekly"
        | "timeframe.ismonthly"
        | "timeframe.isdwm"
        | "timeframe.isminutes"
        | "timeframe.isseconds" => q("bool", Simple),
        _ => return None,
    })
}

/// `wC`: `#RRGGBB` or `#RRGGBBAA`.
pub fn is_color_literal(text: &str) -> bool {
    text.strip_prefix('#')
        .is_some_and(|h| matches!(h.len(), 6 | 8) && h.bytes().all(|b| b.is_ascii_hexdigit()))
}

/// The seventeen `color.*` constants (`Qt`): red, green, blue.
pub fn color_rgb(name: &str) -> Option<[f64; 3]> {
    let hex = match name {
        "aqua" => 0x00BCD4,
        "black" => 0x363A45,
        "blue" => 0x2962FF,
        "fuchsia" => 0xE040FB,
        "gray" => 0x787B86,
        "green" => 0x4CAF50,
        "lime" => 0x00E676,
        "maroon" => 0x880E4F,
        "navy" => 0x311B92,
        "olive" => 0x808000,
        "orange" => 0xFF9800,
        "purple" => 0x9C27B0,
        "red" => 0xF23645,
        "silver" => 0xB2B5BE,
        "teal" => 0x089981,
        "white" => 0xFFFFFF,
        "yellow" => 0xFDD835,
        _ => return None,
    };
    Some([
        f64::from(hex >> 16),
        f64::from((hex >> 8) & 255),
        f64::from(hex & 255),
    ])
}

/// `ih(text)` (`resolveColorToRgba`) of what the folder meets: a constant's
/// name (`red`, `color.red`), a hex literal, an `rgb()`/`rgba()` text.
fn rgba(text: &str) -> Option<[f64; 4]> {
    let text = text.trim_matches(pine_vm::value::is_js_space);
    let bare = text.strip_prefix("color.").unwrap_or(text);
    if let Some([r, g, b]) = color_rgb(bare) {
        return Some([r, g, b, 1.0]);
    }
    let hex = text.strip_prefix('#')?;
    if !hex.is_ascii() {
        return None;
    }
    let byte = |i: usize| u32::from_str_radix(&hex[i..i + 2], 16).map_or(f64::NAN, f64::from);
    match hex.len() {
        6 => Some([byte(0), byte(2), byte(4), 1.0]),
        8 => Some([byte(0), byte(2), byte(4), byte(6) / 255.0]),
        _ => None,
    }
}

/// `J0(r, g, b, a)`: `#RRGGBBAA`.
fn hex8(r: f64, g: f64, b: f64, a: f64) -> String {
    let byte = |x: f64| {
        let x = pine_num::js::math_round(x.clamp(0.0, 255.0));
        format!("{:02X}", x as u32)
    };
    format!("#{}{}{}{}", byte(r), byte(g), byte(b), byte(a * 255.0))
}

/// `nV(text)`: a colour's name or literal as `#RRGGBBAA`.
pub fn hex_color(text: &str) -> Option<String> {
    let [r, g, b, a] = rgba(text)?;
    Some(hex8(r, g, b, a))
}

fn joined_number(types: impl IntoIterator<Item = bool>) -> &'static str {
    if types.into_iter().all(|int| int) {
        "int"
    } else {
        "float"
    }
}

fn has_float_mark(raw: &str) -> bool {
    raw.contains(['.', 'e', 'E'])
}

/// `vi` (`inferQualified`).
pub fn infer(t: &Tree, id: Id, lookup: &dyn Fn(&str) -> Lookup) -> Option<Qualified> {
    let n = &t[id];
    if n.chart_mode {
        return Some(q("string", Qual::Simple));
    }
    match n.k {
        K::Literal => match &n.lit {
            Lit::Null => None,
            Lit::Bool(_) => Some(q("bool", Qual::Const)),
            Lit::Str(s) => Some(q(
                if is_color_literal(s) {
                    "color"
                } else {
                    "string"
                },
                Qual::Const,
            )),
            Lit::Num(_) => Some(q(
                if n.raw.as_deref().is_some_and(has_float_mark) {
                    "float"
                } else {
                    "int"
                },
                Qual::Const,
            )),
        },
        K::Identifier => match lookup(&n.name) {
            Lookup::Known(known) => Some(known),
            Lookup::Unknown => None,
            Lookup::Missing => builtin_variable(&n.name),
        },
        K::MemberExpression => {
            let name = t.dotted(id)?;
            if name.strip_prefix("color.").and_then(color_rgb).is_some() {
                return Some(q("color", Qual::Const));
            }
            builtin_variable(&name)
        }
        K::UnaryExpression => unary_type(&n.name, infer(t, n.a?, lookup)?),
        K::BinaryExpression => {
            let a = infer(t, n.a?, lookup);
            let b = infer(t, n.b?, lookup);
            binary_type(&n.name, &a?, &b?)
        }
        K::ConditionalExpression => {
            let test = infer(t, n.a?, lookup);
            let a = infer(t, n.b?, lookup);
            let b = infer(t, n.c?, lookup);
            conditional_type(&test?, &a?, &b?)
        }
        K::CallExpression => infer_call(t, id, lookup),
        _ => None,
    }
}

/// The type of a unary operator's result.
pub fn unary_type(op: &str, x: Qualified) -> Option<Qualified> {
    let fits = if op == "!" { x.is("bool") } else { x.numeric() };
    fits.then_some(x)
}

/// The type of a binary operator's result.
pub fn binary_type(op: &str, a: &Qualified, b: &Qualified) -> Option<Qualified> {
    let qual = a.qual.max(b.qual);
    match op {
        "&&" | "||" | ">" | "<" | ">=" | "<=" | "==" | "!=" => Some(q("bool", qual)),
        "+" if a.is("string") && b.is("string") => Some(q("string", qual)),
        _ if a.numeric() && b.numeric() => Some(q(joined_number([a.is("int"), b.is("int")]), qual)),
        _ => None,
    }
}

/// The type of a `?:`.
pub fn conditional_type(test: &Qualified, a: &Qualified, b: &Qualified) -> Option<Qualified> {
    let qual = test.qual.max(a.qual).max(b.qual);
    if a.ty == b.ty {
        Some(a.with(qual))
    } else if a.numeric() && b.numeric() {
        Some(q("float", qual))
    } else {
        None
    }
}

/// `Mee` (`inferCall`).
fn infer_call(t: &Tree, id: Id, lookup: &dyn Fn(&str) -> Lookup) -> Option<Qualified> {
    let n = &t[id];
    let callee = t.dotted(n.a?)?;
    let args = n.list.iter().filter(|a| t[**a].k != K::ObjectExpression);
    if let Some(name) = callee.strip_prefix("ta.") {
        let ty = match name {
            "cross" | "crossover" | "crossunder" | "rising" | "falling" => "bool",
            "barssince" | "highestbars" | "lowestbars" => "int",
            _ => "float",
        };
        return Some(q(ty, Qual::Series));
    }
    let types: Vec<Option<Qualified>> = args.map(|a| infer(t, *a, lookup)).collect();
    let types: Vec<Qualified> = types.into_iter().collect::<Option<_>>()?;
    let qual = types.iter().map(|x| x.qual).max().unwrap_or(Qual::Const);
    let one_number = types.len() == 1 && types[0].numeric();
    match callee.as_str() {
        "timestamp" => {
            if types.len() == 1 && types[0].is("string") {
                return Some(q("int", qual));
            }
            return (types.len() >= 3).then(|| q("int", qual.max(Qual::Simple)));
        }
        "color.new" | "color.rgb" => return Some(q("color", qual)),
        "int" if one_number => return Some(q("int", qual)),
        "float" if one_number => return Some(q("float", qual)),
        "str.tostring" | "str.format" => return Some(q("string", qual.max(Qual::Simple))),
        _ => {}
    }
    let name = callee.strip_prefix("math.")?;
    if types.is_empty() || !types.iter().all(Qualified::numeric) {
        return None;
    }
    Some(match name {
        "round" => q(if types.len() == 1 { "int" } else { "float" }, qual),
        "floor" | "ceil" => q("int", qual),
        "abs" | "max" | "min" => q(joined_number(types.iter().map(|x| x.is("int"))), qual),
        _ => q("float", qual),
    })
}

/// `$m` (`describeArgument`): how an argument is named in an error.
pub fn describe(t: &Tree, id: Id, ty: &Qualified) -> String {
    let n = &t[id];
    let suffix = format!("({})", ty.text());
    match n.k {
        K::Identifier | K::MemberExpression => t.dotted(id).unwrap_or_default(),
        K::CallExpression => {
            let callee = n.a.and_then(|c| t.dotted(c));
            format!(
                "call \"{}\" {suffix}",
                callee.unwrap_or_else(|| "null".into())
            )
        }
        K::ConditionalExpression => format!("call \"operator ?:\" {suffix}"),
        K::BinaryExpression | K::UnaryExpression => {
            let op = match &*n.name {
                "&&" => "and",
                "||" => "or",
                "!" => "not",
                other => other,
            };
            format!("call \"operator {op}\" {suffix}")
        }
        _ => String::new(),
    }
}

// ---------------------------------------------------------------------
// Constant values.

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ConstType {
    Int,
    Float,
    Bool,
    Str,
    Color,
    Source,
    Enum,
    Other,
}

/// A folded value; `exact` when it is what the run would compute.
#[derive(Debug, Clone, PartialEq)]
pub struct Folded {
    pub value: Lit,
    pub ty: ConstType,
    pub exact: bool,
}

impl Folded {
    pub fn number(&self) -> Option<f64> {
        match (&self.value, self.ty) {
            (Lit::Num(n), ConstType::Int | ConstType::Float) => Some(*n),
            _ => None,
        }
    }

    pub fn int(&self) -> Option<f64> {
        (self.ty == ConstType::Int).then(|| self.number()).flatten()
    }

    pub fn boolean(&self) -> Option<bool> {
        match (&self.value, self.ty) {
            (Lit::Bool(b), ConstType::Bool) => Some(*b),
            _ => None,
        }
    }

    /// `jm` (`finalizeConst`): an int's division is truncated at the end.
    pub fn finalized(&self) -> Lit {
        match (&self.value, self.ty) {
            (Lit::Num(n), ConstType::Int) => Lit::Num(n.trunc()),
            (value, _) => value.clone(),
        }
    }
}

/// `bi`: a finite number, else nothing.
fn num(value: f64, ty: ConstType, exact: bool) -> Option<Folded> {
    value.is_finite().then_some(Folded {
        value: Lit::Num(value),
        ty,
        exact,
    })
}

fn boolean(value: bool, exact: bool) -> Option<Folded> {
    Some(Folded {
        value: Lit::Bool(value),
        ty: ConstType::Bool,
        exact,
    })
}

/// What names mean to the folder.
pub struct ConstEnv<'a> {
    pub lookup: &'a dyn Fn(&str) -> Option<Folded>,
    /// `"E.member"` → its title.
    pub enums: &'a HashMap<String, Rc<str>>,
}

/// `Zm` (`SOURCE_BUILTINS`).
pub fn is_source(name: &str) -> bool {
    matches!(
        name,
        "open" | "high" | "low" | "close" | "hl2" | "hlc3" | "ohlc4" | "hlcc4" | "volume"
    )
}

/// `es` (`evalConst`) for v6 (`truncatingIntDivision` off).
pub fn eval_const(t: &Tree, id: Id, env: &ConstEnv) -> Option<Folded> {
    let n = &t[id];
    match n.k {
        K::Literal => match &n.lit {
            Lit::Null => None,
            Lit::Bool(b) => boolean(*b, true),
            Lit::Str(s) => {
                let color = is_color_literal(s);
                Some(Folded {
                    value: n.lit.clone(),
                    ty: if color {
                        ConstType::Color
                    } else {
                        ConstType::Str
                    },
                    exact: !color,
                })
            }
            Lit::Num(v) => {
                let float = match n.raw.as_deref() {
                    Some(raw) => has_float_mark(raw),
                    None => v.fract() != 0.0,
                };
                num(
                    *v,
                    if float {
                        ConstType::Float
                    } else {
                        ConstType::Int
                    },
                    true,
                )
            }
        },
        K::Identifier => {
            if &*n.name == "na" {
                return None;
            }
            if is_source(&n.name) {
                return Some(Folded {
                    value: Lit::Str(n.name.clone()),
                    ty: ConstType::Source,
                    exact: false,
                });
            }
            (env.lookup)(&n.name)
        }
        K::MemberExpression => eval_member(t, id, env),
        K::UnaryExpression => {
            let x = eval_const(t, n.a?, env)?;
            if &*n.name == "!" {
                return boolean(!x.boolean()?, x.exact);
            }
            let v = x.number()?;
            if &*n.name == "-" {
                num(-v, x.ty, x.exact)
            } else {
                Some(x)
            }
        }
        K::BinaryExpression => eval_binary(t, id, env),
        K::ConditionalExpression => {
            let test = eval_const(t, n.a?, env)?.boolean()?;
            eval_const(t, if test { n.b? } else { n.c? }, env)
        }
        K::CallExpression => eval_call(t, id, env),
        _ => None,
    }
}

fn eval_member(t: &Tree, id: Id, env: &ConstEnv) -> Option<Folded> {
    let name = t.dotted(id)?;
    let folded = |value: Lit, ty: ConstType| {
        Some(Folded {
            value,
            ty,
            exact: false,
        })
    };
    if let Some(title) = env.enums.get(&name) {
        return folded(Lit::Str(title.clone()), ConstType::Enum);
    }
    let mut parts = name.split('.');
    let ns = parts.next().unwrap_or("");
    let member = parts.next().unwrap_or("");
    if ns == "math" {
        let value = match member {
            "pi" => Some(std::f64::consts::PI),
            "e" => Some(std::f64::consts::E),
            "phi" => Some(1.618033988749895),
            "rphi" => Some(0.618033988749895),
            _ => None,
        };
        if let Some(value) = value {
            return num(value, ConstType::Float, true);
        }
    }
    if ns == "color" && rgba(&name).is_some() {
        return folded(Lit::Str(Rc::from(name)), ConstType::Color);
    }
    if ns != "display" {
        match constant(ns, member) {
            Some(Constant::Str(s)) => return folded(Lit::Str(Rc::from(*s)), ConstType::Str),
            Some(Constant::Num(v)) => {
                let ty = if v.fract() == 0.0 {
                    ConstType::Int
                } else {
                    ConstType::Float
                };
                return folded(Lit::Num(*v), ty);
            }
            None => {}
        }
    }
    folded(Lit::Str(Rc::from(name)), ConstType::Other)
}

fn eval_binary(t: &Tree, id: Id, env: &ConstEnv) -> Option<Folded> {
    let n = &t[id];
    let op = &*n.name;
    let (l, r) = (n.a?, n.b?);
    if op == "&&" || op == "||" {
        let left = eval_const(t, l, env)?;
        let value = left.boolean()?;
        // Short circuit, also when the right side is not constant.
        if value == (op == "||") {
            return Some(left);
        }
        let right = eval_const(t, r, env)?;
        return boolean(right.boolean()?, left.exact && right.exact);
    }
    let a = eval_const(t, l, env);
    let b = eval_const(t, r, env);
    let (a, b) = (a?, b?);
    let exact = a.exact && b.exact;
    if op == "+" && a.ty == ConstType::Str && b.ty == ConstType::Str {
        let text = format!(
            "{}{}",
            super::tree::lit_text(&a.value),
            super::tree::lit_text(&b.value)
        );
        return Some(Folded {
            value: Lit::Str(Rc::from(text)),
            ty: ConstType::Str,
            exact,
        });
    }
    let numbers = a.number().zip(b.number());
    if op == "==" || op == "!=" {
        let equal = match numbers {
            Some((x, y)) => (x - y).abs() < 1e-10,
            None if a.ty == b.ty && matches!(a.ty, ConstType::Str | ConstType::Bool) => {
                a.value == b.value
            }
            None => return None,
        };
        return boolean(equal == (op == "=="), exact);
    }
    let (x, y) = numbers?;
    let ty = if a.ty == ConstType::Int && b.ty == ConstType::Int {
        ConstType::Int
    } else {
        ConstType::Float
    };
    match op {
        "+" => num(x + y, ty, exact),
        "-" => num(x - y, ty, exact),
        "*" => num(x * y, ty, exact),
        "/" if y != 0.0 => num(x / y, ty, exact),
        "%" if y != 0.0 => num(x % y, ty, exact),
        ">" => boolean(x > y, exact),
        "<" => boolean(x < y, exact),
        ">=" => boolean(x >= y, exact),
        "<=" => boolean(x <= y, exact),
        _ => None,
    }
}

fn eval_call(t: &Tree, id: Id, env: &ConstEnv) -> Option<Folded> {
    let n = &t[id];
    let callee = t.dotted(n.a?)?;
    if n.list.iter().any(|a| t[*a].k == K::ObjectExpression) {
        return None;
    }
    let args: Vec<Option<Folded>> = n.list.iter().map(|a| eval_const(t, *a, env)).collect();
    let args: Vec<Folded> = args.into_iter().collect::<Option<_>>()?;
    let exact = args.iter().all(|a| a.exact);
    let numbers: Option<Vec<f64>> = args.iter().map(Folded::number).collect();
    match (callee.as_str(), args.as_slice()) {
        ("int", [x]) if x.number().is_some() => {
            return num(x.number()?.trunc(), ConstType::Int, x.exact)
        }
        ("float", [x]) if x.number().is_some() => {
            let v = if x.ty == ConstType::Int {
                x.number()?.trunc()
            } else {
                x.number()?
            };
            return num(v, ConstType::Float, x.exact);
        }
        ("str.upper" | "str.lower" | "str.length", [x]) => {
            let (Lit::Str(s), ConstType::Str) = (&x.value, x.ty) else {
                return None;
            };
            if callee == "str.length" {
                return num(s.encode_utf16().count() as f64, ConstType::Int, x.exact);
            }
            let text = if callee == "str.upper" {
                s.to_uppercase()
            } else {
                s.to_lowercase()
            };
            return Some(Folded {
                value: Lit::Str(Rc::from(text)),
                ty: ConstType::Str,
                exact: x.exact,
            });
        }
        ("color.new" | "color.rgb", _) => return eval_color(&callee, &args),
        ("timestamp", [x]) if x.ty == ConstType::Str => {
            let Lit::Str(s) = &x.value else { return None };
            return match pine_std::timestamp::parse_string(s, None) {
                pine_std::timestamp::Parsed::Time(time) => num(time, ConstType::Int, true),
                pine_std::timestamp::Parsed::Local => None,
            };
        }
        _ => {}
    }
    let name = callee.strip_prefix("math.")?;
    let xs = numbers?;
    let same = if args.iter().all(|a| a.ty == ConstType::Int) {
        ConstType::Int
    } else {
        ConstType::Float
    };
    if name == "round" {
        return match xs.as_slice() {
            [x] => num(pine_num::js::math_round(*x), ConstType::Int, exact),
            [x, p] => {
                let scale = pine_num::pow(10.0, *p);
                num(
                    pine_num::js::math_round(x * scale) / scale,
                    ConstType::Float,
                    exact,
                )
            }
            _ => None,
        };
    }
    let one = |f: fn(f64) -> f64, ty: ConstType| match xs.as_slice() {
        [x] => num(f(*x), ty, exact),
        _ => None,
    };
    use pine_num::js;
    use ConstType::{Float, Int};
    match name {
        "abs" => one(f64::abs, same),
        "max" if xs.len() >= 2 => num(js::math_max(xs.iter().copied()), same, exact),
        "min" if xs.len() >= 2 => num(js::math_min(xs.iter().copied()), same, exact),
        "avg" if xs.len() >= 2 => num(
            xs.iter().fold(0.0, |s, x| s + x) / xs.len() as f64,
            Float,
            exact,
        ),
        "floor" => one(f64::floor, Int),
        "ceil" => one(f64::ceil, Int),
        "sqrt" => one(f64::sqrt, Float),
        "pow" => match xs.as_slice() {
            [x, y] => num(pine_num::pow(*x, *y), Float, exact),
            _ => None,
        },
        "exp" => one(pine_num::exp, Float),
        "log" => one(pine_num::log, Float),
        "log10" => one(pine_num::log10, Float),
        "sign" => one(js::math_sign, Float),
        "sin" => one(pine_num::sin, Float),
        "cos" => one(pine_num::cos, Float),
        "tan" => one(pine_num::tan, Float),
        "asin" => one(pine_num::asin, Float),
        "acos" => one(pine_num::acos, Float),
        "atan" => one(pine_num::atan, Float),
        "todegrees" => one(|x| x * 180.0 / std::f64::consts::PI, Float),
        "toradians" => one(|x| x * std::f64::consts::PI / 180.0, Float),
        _ => None,
    }
}

/// `Eee`: `color.new(shade, transp)`, `color.rgb(r, g, b[, transp])`.
fn eval_color(callee: &str, args: &[Folded]) -> Option<Folded> {
    let raw = |i: usize| match args.get(i).map(|a| &a.value) {
        Some(Lit::Num(n)) => Some(*n),
        _ => None,
    };
    let alpha = |transp: f64| ((100.0 - transp) / 100.0).clamp(0.0, 1.0);
    let text = if callee == "color.rgb" {
        hex8(raw(0)?, raw(1)?, raw(2)?, alpha(raw(3).unwrap_or(0.0)))
    } else {
        let Some(Lit::Str(shade)) = args.first().map(|a| &a.value) else {
            return None;
        };
        let [r, g, b, _] = rgba(shade)?;
        hex8(r, g, b, alpha(raw(1)?))
    };
    Some(Folded {
        value: Lit::Str(Rc::from(text)),
        ty: ConstType::Color,
        exact: false,
    })
}
