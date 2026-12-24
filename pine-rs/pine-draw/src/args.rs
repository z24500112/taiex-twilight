// SPDX-License-Identifier: AGPL-3.0-only

//! The bundle's argument binder of the drawing and plot built-ins
//! (`sr(args, signatures, types)`, PineTS `parseArgsForPineParams`; DESIGN.md
//! §4 T129): positional arguments are matched against each signature in
//! turn, every one checked against its parameter's type (`rx`); a check
//! that fails ends that signature, and the arguments after it are ignored
//! while what was already bound stays. Named arguments (the options object
//! the transformer builds) are taken as they are. `undefined` positional
//! arguments are skipped.
//!
//! The compiler passes each argument with its name, or `""` for a
//! positional one ([`pine_vm::ir::CallSite::params`]).

use pine_vm::Value;

use crate::drawing::point_of;

/// The parameter types the binder checks (`rx`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ArgType {
    /// A series, a number, a string or a boolean.
    Series,
    /// `typeof x == "string"`.
    Str,
    /// A string, `null`, NaN or a series.
    Color,
    /// `typeof x == "number"`.
    Number,
    /// A string or a number.
    Size,
    /// `typeof x == "boolean"`.
    Boolean,
    /// `typeof x == "object"`.
    Object,
    /// `chart.point`: `x instanceof li`.
    Point,
}

/// How the generated code passes the call's arguments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Passing {
    /// `ns.param(x)` = `Series.from(x).get(0)`: plain values (`label`,
    /// `hline`, `fill`, `plot`).
    Plain,
    /// `$.param(x)`: a value that is not a string, `null` or an object is a
    /// record, a `Series` (`plotshape`, `plotchar`, `plotarrow`,
    /// `bgcolor`).
    Dollar,
}

/// `z$`: the types for which a series argument is unwrapped before its
/// check.
fn unwraps(t: ArgType) -> bool {
    matches!(
        t,
        ArgType::Number | ArgType::Str | ArgType::Boolean | ArgType::Size
    )
}

/// `rx[type](x)`; `series`: the value is a `Series` object.
fn check(t: ArgType, v: &Value, series: bool) -> bool {
    match t {
        ArgType::Series => series || matches!(v, Value::Num(_) | Value::Str(_) | Value::Bool(_)),
        ArgType::Str => !series && matches!(v, Value::Str(_)),
        ArgType::Color => {
            series
                || matches!(v, Value::Str(_) | Value::Null)
                || matches!(v, Value::Num(n) if n.is_nan())
        }
        ArgType::Number => !series && matches!(v, Value::Num(_)),
        ArgType::Size => !series && matches!(v, Value::Num(_) | Value::Str(_)),
        ArgType::Boolean => !series && matches!(v, Value::Bool(_)),
        ArgType::Object => series || matches!(v, Value::Null | Value::Obj(_) | Value::Tuple(_)),
        ArgType::Point => point_of(Some(v)).is_some(),
    }
}

/// The bound arguments, `{...positional, ...named}` in that order.
#[derive(Debug, Default, Clone)]
pub struct Bound {
    pub fields: Vec<(&'static str, Value)>,
}

impl Bound {
    pub fn get(&self, name: &str) -> Option<&Value> {
        self.fields.iter().find(|(n, _)| *n == name).map(|(_, v)| v)
    }

    /// The value, `undefined` when not bound.
    pub fn value(&self, name: &str) -> Value {
        self.get(name).cloned().unwrap_or(Value::Undef)
    }

    pub fn has(&self, name: &str) -> bool {
        self.get(name).is_some()
    }

    fn set(&mut self, name: &'static str, v: Value) {
        match self.fields.iter_mut().find(|(n, _)| *n == name) {
            Some(slot) => slot.1 = v,
            None => self.fields.push((name, v)),
        }
    }

    /// The fields other than these, in order (`{series, title, ...rest}`).
    pub fn without(&self, names: &[&str]) -> Vec<(&'static str, Value)> {
        self.fields
            .iter()
            .filter(|(n, _)| !names.contains(n))
            .cloned()
            .collect()
    }
}

/// `sr(args, signatures, types)`. `params` names each value (`""` for a
/// positional one, the compiler puts the positional ones first); `types`
/// gives each parameter's type.
pub fn bind(
    signatures: &[&[&'static str]],
    types: fn(&str) -> Option<ArgType>,
    params: &[&'static str],
    values: &[Value],
    passing: Passing,
) -> Bound {
    let mut bound = Bound::default();
    let mut valid = vec![true; signatures.len()];
    let mut position = 0usize;
    let mut named: Vec<(&'static str, Value)> = Vec::new();
    for (name, h) in params.iter().zip(values) {
        if !name.is_empty() {
            named.push((name, h.clone()));
            continue;
        }
        let u = position;
        position += 1;
        if matches!(h, Value::Undef) && passing == Passing::Plain {
            continue;
        }
        // `$.param(x)` returns a string and any object that is not an
        // array (`null` included) as it is; anything else (`undefined`
        // too) is a record, a series.
        let series =
            passing == Passing::Dollar && !matches!(h, Value::Str(_) | Value::Null | Value::Obj(_));
        for (d, signature) in signatures.iter().enumerate() {
            if !valid[d] {
                continue;
            }
            let Some(&f) = signature.get(u) else {
                valid[d] = false;
                continue;
            };
            let Some(g) = types(f) else {
                valid[d] = false;
                continue;
            };
            if !series
                && matches!(h, Value::Num(n) if n.is_nan())
                && matches!(g, ArgType::Number | ArgType::Series)
            {
                bound.set(f, h.clone());
                continue;
            }
            // `o(h, g)`: a series is unwrapped for the `z$` types when it
            // fails its check as it is.
            let (x, x_series) = if !check(g, h, series) && series && unwraps(g) {
                (h.clone(), false)
            } else {
                (h.clone(), series)
            };
            if check(g, &x, x_series) {
                bound.set(f, x);
            } else {
                valid[d] = false;
            }
        }
    }
    // The options object: taken as it is.
    for (name, v) in named {
        bound.set(name, v);
    }
    bound
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIG: &[&str] = &["x", "y", "text", "color"];
    const POINT: &[&str] = &["point", "text", "color"];

    fn types(name: &str) -> Option<ArgType> {
        Some(match name {
            "x" | "y" => ArgType::Number,
            "text" => ArgType::Str,
            "color" => ArgType::Color,
            "point" => ArgType::Point,
            _ => return None,
        })
    }

    #[test]
    fn a_failed_check_drops_the_rest() {
        let b = bind(
            &[SIG, POINT],
            types,
            &["", "", "", "", "color"],
            &[
                Value::Num(1.0),
                Value::Num(2.0),
                Value::NA,
                Value::str("#fff"),
                Value::str("#000"),
            ],
            Passing::Plain,
        );
        assert_eq!(b.get("x").and_then(Value::as_num), Some(1.0));
        assert!(!b.has("text"));
        // The named colour still applies.
        assert!(matches!(b.get("color"), Some(Value::Str(s)) if s.as_str() == "#000"));
    }

    #[test]
    fn an_undefined_argument_is_skipped_and_other_signatures_live_on() {
        let b = bind(
            &[SIG, POINT],
            types,
            &["", ""],
            &[Value::Undef, Value::str("t")],
            Passing::Plain,
        );
        // `y` fails, `text` of the point signature binds.
        assert!(matches!(b.get("text"), Some(Value::Str(s)) if s.as_str() == "t"));
        assert!(!b.has("y"));
    }
}
