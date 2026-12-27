// SPDX-License-Identifier: AGPL-3.0-only

//! `array.*` as the bundle runs them in v6 (PineTS's `PineArrayObject`, `at`
//! and the `Z_` namespace of `web/dist/pine-runtime.js`, with
//! `web/pine-collections-build.ts`; DESIGN.md §1.8.6, §4 T40). Arrays are
//! shared objects (`Value::Obj`). Every function takes the array first: the
//! namespace form (`array.get(id, i)`, hoisted, its arguments `array.param`
//! records) checks it (`Ne`: RE10052 for na); the method form
//! (`$.stockCollectionReceiver(id, "array", "get", frame).get(i)`) is
//! checked by the interpreter before its arguments run
//! ([`pine_vm::interp`]), so the same check here passes.
//!
//! Errors: `vt` errors (`Index 5 is out of bounds, array size is 2.`, the
//! size limit, empty arrays) are reported as their bare message; RE10045
//! (`array.set`), RE10108 (`array.first`) and RE10052 carry the code, the
//! bar and the source line.

use std::rc::Rc;

use pine_num::format::java_double;
use pine_vm::ir::CallSite;
use pine_vm::object::{ElemKind, Object, PineArray};
use pine_vm::{RunError, State, Value};

use crate::string::{text, SIZE_LIMIT};

type Result = std::result::Result<Value, RunError>;

fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Undef)
}

/// The method's name (`array.get` → `get`).
fn method(site: &CallSite) -> &str {
    site.name.rsplit('.').next().unwrap_or("")
}

/// `Ne(id, kind, method, context, frame)` / `stockCollectionReceiver`: a
/// na collection is RE10052 (array), RE10053 (matrix), RE10037 (map).
pub fn receiver(state: &State, site: &CallSite, id: &Value) -> std::result::Result<(), RunError> {
    if id.is_missing() {
        return Err(pine_vm::interp::collection_na(state.idx, site));
    }
    Ok(())
}

/// The array of a checked receiver, a slice's elements as an array of their
/// own that goes back to where they are.
fn with_array<T>(
    state: &State,
    site: &CallSite,
    id: &Value,
    f: impl FnOnce(&mut PineArray) -> std::result::Result<T, RunError>,
) -> std::result::Result<T, RunError> {
    with_view(state, site, id, |a| {
        if !a.is_view() {
            return f(a);
        }
        let mut held = PineArray::new(a.elements().into_owned(), a.kind);
        let old = held.items.len();
        let result = f(&mut held)?;
        if held.items.len() > old {
            // `_1`: the limit holds for the arrays above too.
            size_check((a.longest() + held.items.len() - old) as f64)?;
        }
        a.splice(0, old, held.items);
        Ok(result)
    })
}

/// The array of a checked receiver itself, by `len()` and `at()`.
fn with_view<T>(
    state: &State,
    site: &CallSite,
    id: &Value,
    f: impl FnOnce(&mut PineArray) -> std::result::Result<T, RunError>,
) -> std::result::Result<T, RunError> {
    receiver(state, site, id)?;
    match id {
        Value::Obj(o) => match &mut *o.borrow_mut() {
            Object::Array(a) => {
                a.whole()?;
                f(a)
            }
            _ => Err(RunError::new(format!(
                "{}.{} is not a function",
                v_text(id),
                method(site)
            ))),
        },
        // A value of another type: JavaScript's TypeError on `.get` of a
        // primitive; the compiler only lets arrays reach here.
        other => Err(RunError::new(format!(
            "{}.{} is not a function",
            other.to_js_string(),
            method(site)
        ))),
    }
}

/// `vt` errors are reported as their message alone.
fn plain(message: String) -> RunError {
    RunError::new(message)
}

fn js(n: &Value) -> String {
    n.to_js_string().as_str().to_string()
}

/// `Pn(size, operation)`: the 100000 element limit.
fn size_check(size: f64) -> std::result::Result<(), RunError> {
    if !size.is_finite() || size > SIZE_LIMIT {
        return Err(plain(format!(
            "The requested size exceeds the {SIZE_LIMIT} element limit."
        )));
    }
    Ok(())
}

/// `gd(value, type)`: whether a value may enter an array of `kind`, else
/// the error the bundle throws (`Cannot call 'array.push' with argument
/// 'value'='1.5'. ...`).
fn type_check(name: &str, value: &Value, kind: ElemKind) -> std::result::Result<(), RunError> {
    let ok = match value {
        Value::Undef => true,
        Value::Num(n) if n.is_nan() => true,
        _ => match kind {
            ElemKind::Any => true,
            ElemKind::Int => matches!(value, Value::Num(n) if n.fract() == 0.0 && n.is_finite()),
            ElemKind::Float => matches!(value, Value::Num(_)),
            ElemKind::Str => matches!(value, Value::Str(_)),
            ElemKind::Bool => matches!(value, Value::Bool(_)),
            ElemKind::Color => matches!(
                value,
                Value::Null | Value::Obj(_) | Value::Str(_) | Value::Tuple(_)
            ),
        },
    };
    if ok {
        return Ok(());
    }
    // `isNaN("a")`: an array of ints takes any text that is no number, and is
    // one no more.
    let text = matches!(value, Value::Str(_) | Value::Obj(_)) && value.to_number().is_nan();
    if kind == ElemKind::Int && text {
        return Err(RunError::new(format!(
            "not supported yet: {name}() of a text in an array of ints"
        )));
    }
    Err(RunError::new(format!(
        "Cannot call '{name}' with argument 'value'='{}'. An argument of 'literal {}' type was used but a '{}' is expected.",
        js(value),
        value.type_name(),
        kind.name()
    )))
}

/// A v6 index: negative counts from the end.
fn index(i: &Value, len: usize) -> f64 {
    let r = i.to_number();
    if r < 0.0 {
        len as f64 + r
    } else {
        r
    }
}

fn out_of_bounds(i: &Value, len: usize) -> RunError {
    plain(format!(
        "Index {} is out of bounds, array size is {len}.",
        js(i)
    ))
}

/// Whether an index names a property of the JavaScript array, not an
/// element: `e.array[true]`, `e.array[null]` (§4 T165). Only a negative
/// index goes through arithmetic.
fn property(i: &Value) -> bool {
    matches!(i, Value::Bool(_) | Value::Null)
}

/// `e.array[n]`: `undefined` for a fractional or NaN position.
fn element(a: &PineArray, n: f64) -> Value {
    if n.fract() == 0.0 && n >= 0.0 {
        a.at(n as usize).unwrap_or(Value::Undef)
    } else {
        Value::Undef
    }
}

// ---------------------------------------------------------------------
// Constructors.

/// `_a(size)`: a negative size is an error, a non-number or non-positive
/// one 0, else its floor.
fn new_size(size: &Value) -> std::result::Result<usize, RunError> {
    if let Value::Num(n) = size {
        if *n < 0.0 {
            return Err(plain("Array size cannot be negative.".into()));
        }
        if *n > 0.0 {
            let n = n.floor();
            size_check(n)?;
            return Ok(n as usize);
        }
    }
    Ok(0)
}

fn filled(args: &[Value], default: Value, kind: ElemKind) -> Result {
    let n = match args.first() {
        None | Some(Value::Undef) => 0,
        Some(size) => new_size(size)?,
    };
    let initial = match args.get(1) {
        None | Some(Value::Undef) => default,
        Some(v) => v.clone(),
    };
    Ok(PineArray::new(vec![initial; n], kind).into_value())
}

pub fn new_float(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    filled(args, Value::NA, ElemKind::Float)
}

pub fn new_int(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    filled(args, Value::NA, ElemKind::Int)
}

/// v6: a bool array's default element is `false`.
pub fn new_bool(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    filled(args, Value::Bool(false), ElemKind::Bool)
}

pub fn new_string(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    filled(args, Value::str(""), ElemKind::Str)
}

/// A colour array's default element is `null`.
pub fn new_color(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    filled(args, Value::Null, ElemKind::Color)
}

/// `array.new_label`: only labels and na get in (the compiler checks). The
/// default element is `null` (`_j`).
pub fn new_label(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    filled(args, Value::Null, ElemKind::Any)
}

/// `array.new(size, initial)` (`pj`, `array.new<T>` of a user-defined
/// type): without a value the elements are NaN of no type, else the value
/// (one object shared by every element) typed by `Ic`.
pub fn new_any(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let n = match args.first() {
        None | Some(Value::Undef) => 0,
        Some(size) => new_size(size)?,
    };
    match args.get(1) {
        None | Some(Value::Undef) => {
            Ok(PineArray::new(vec![Value::NA; n], ElemKind::Any).into_value())
        }
        Some(v) => {
            // `r || 0`.
            let v = if v.truthy() {
                v.clone()
            } else {
                Value::Num(0.0)
            };
            let kind = match &v {
                Value::Num(x) if x.fract() == 0.0 => ElemKind::Int,
                Value::Num(_) => ElemKind::Float,
                Value::Str(_) => ElemKind::Str,
                Value::Bool(_) => ElemKind::Bool,
                _ => ElemKind::Any,
            };
            Ok(PineArray::new(vec![v; n], kind).into_value())
        }
    }
}

/// `array.from(...)` (`hj`): the element type from the values (all numbers:
/// float; strings; bools; otherwise any).
pub fn from(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let kind = if args.iter().all(|v| matches!(v, Value::Num(_))) {
        ElemKind::Float
    } else if args.iter().all(|v| matches!(v, Value::Str(_))) {
        ElemKind::Str
    } else if args.iter().all(|v| matches!(v, Value::Bool(_))) {
        ElemKind::Bool
    } else {
        ElemKind::Any
    };
    Ok(PineArray::new(args.to_vec(), kind).into_value())
}

/// `array.__from_int(...)`: `array.from` of int arguments (PineTS's
/// `TypeInferencePass`): an int array.
pub fn from_int(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(PineArray::new(args.to_vec(), ElemKind::Int).into_value())
}

/// `str.split(string, separator)`: a string array.
pub fn split(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let s = text(&arg(args, 0));
    let sep = text(&arg(args, 1));
    let items: Vec<Value> = if sep.is_empty() {
        // `split("")`: one UTF-16 unit each.
        let units: Vec<u16> = s.as_str().encode_utf16().collect();
        units
            .iter()
            .map(|u| crate::string::from_utf16(site, std::slice::from_ref(u)))
            .collect::<std::result::Result<_, _>>()?
    } else {
        s.as_str().split(sep.as_str()).map(Value::str).collect()
    };
    Ok(PineArray::new(items, ElemKind::Str).into_value())
}

// ---------------------------------------------------------------------
// Queries.

pub fn size(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_view(state, site, &arg(args, 0), |a| {
        Ok(Value::Num(a.len() as f64))
    })
}

/// `get(i)`: v6 negative indices; out of range is an error; a fractional
/// index reads `undefined`.
pub fn get(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let i = arg(args, 1);
    with_view(state, site, &arg(args, 0), |a| {
        let n = index(&i, a.len());
        if n < 0.0 || n >= a.len() as f64 {
            return Err(out_of_bounds(&i, a.len()));
        }
        if property(&i) {
            return Ok(Value::Undef);
        }
        Ok(element(a, n))
    })
}

/// `array.first(id)`: RE10108 on an empty array, with the source line in
/// the namespace form (`{$stockBuiltinFrame}`).
pub fn first(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    first_with(state, site, args, site.frame.as_ref())
}

/// `id.first()`: the method form passes no frame to `first()`.
pub fn first_method(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    first_with(state, site, args, None)
}

fn first_with(
    state: &mut State,
    site: &CallSite,
    args: &[Value],
    frame: Option<&Rc<str>>,
) -> Result {
    let bar = state.idx;
    with_array(state, site, &arg(args, 0), |a| {
        a.items.first().cloned().ok_or_else(|| {
            RunError::builtin(
                bar,
                "RE10108",
                "Cannot call `first()` if array is empty.",
                "array.first",
                frame,
            )
        })
    })
}

fn empty(name: &str) -> RunError {
    plain(format!("Cannot call `{name}()` if array is empty."))
}

pub fn last(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        a.items.last().cloned().ok_or_else(|| empty("last"))
    })
}

/// `v6(a, b)` of `ib`: numbers within 1e-10, `===`, or two strings naming
/// the same colour.
fn loose_equal(a: &Value, b: &Value) -> bool {
    if let (Value::Num(x), Value::Num(y)) = (a, b) {
        return (x - y).abs() <= 1e-10;
    }
    if a.strict_eq(b) {
        return true;
    }
    if let (Value::Str(x), Value::Str(y)) = (a, b) {
        if let (Some(p), Some(q)) = (colour_key(x.as_str()), colour_key(y.as_str())) {
            return p == q;
        }
    }
    false
}

/// `rm(s)`: a `#RRGGBB[AA]` string normalised to `#RRGGBBAA` upper case.
fn colour_key(s: &str) -> Option<String> {
    let hex = s.strip_prefix('#')?;
    if !(hex.len() == 6 || hex.len() == 8) || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    // `J0`: the alpha byte read back unchanged, `FF` for six digits.
    let mut out = format!("#{}", hex.to_ascii_uppercase());
    if hex.len() == 6 {
        out.push_str("FF");
    }
    Some(out)
}

/// `ib(array, value)`: the element matcher of `includes`/`indexof`.
fn matcher(a: &PineArray, value: &Value) -> Box<dyn Fn(&Value) -> bool> {
    if a.kind == ElemKind::Str {
        let target = if value.is_missing() {
            Value::str("")
        } else {
            value.clone()
        };
        return Box::new(move |x: &Value| {
            let x = if x.is_missing() {
                Value::str("")
            } else {
                x.clone()
            };
            loose_equal(&x, &target)
        });
    }
    if value.is_missing() {
        return Box::new(|_| false);
    }
    let target = value.clone();
    Box::new(move |x: &Value| !x.is_missing() && loose_equal(x, &target))
}

pub fn includes(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let v = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let m = matcher(a, &v);
        Ok(Value::Bool(a.items.iter().any(&m)))
    })
}

pub fn indexof(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let v = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let m = matcher(a, &v);
        Ok(Value::Num(
            a.items.iter().position(&m).map_or(-1.0, |i| i as f64),
        ))
    })
}

pub fn lastindexof(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let v = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let m = matcher(a, &v);
        Ok(Value::Num(
            a.items.iter().rposition(&m).map_or(-1.0, |i| i as f64),
        ))
    })
}

/// `array.sum`: `Number(x)` of every element, NaN ones skipped, NaN when
/// none is left; a plain running sum.
pub fn sum(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        let (mut total, mut n) = (0.0, 0);
        for x in &a.items {
            let v = x.to_number();
            if !v.is_nan() {
                total += v;
                n += 1;
            }
        }
        Ok(Value::Num(if n == 0 { f64::NAN } else { total }))
    })
}

pub fn avg(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        let (mut total, mut n) = (0.0, 0.0);
        for x in &a.items {
            let v = x.to_number();
            if !v.is_nan() {
                n += 1.0;
                total += v;
            }
        }
        Ok(Value::Num(if n == 0.0 { f64::NAN } else { total / n }))
    })
}

/// `array.max(id, nth = 0)` / `array.min`: the extreme of the elements
/// that are not na (`!(x <= best)` / `!(x >= best)`, JavaScript
/// comparisons), or, for `nth > 0`, the element at `nth` (`undefined` for
/// a fraction) after a stable sort by numeric difference.
fn extreme(state: &mut State, site: &CallSite, args: &[Value], max: bool) -> Result {
    use pine_vm::value::js_less_than;
    let nth = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let len = a.items.len();
        if len == 0 {
            return Ok(Value::NA);
        }
        let r = if matches!(nth, Value::Undef) || nth.is_missing() {
            Value::Num(0.0)
        } else {
            nth.clone()
        };
        let rn = r.to_number();
        if rn < 0.0 || rn >= len as f64 {
            return Err(out_of_bounds(&r, len));
        }
        if rn == 0.0 {
            let mut best = Value::NA;
            for x in &a.items {
                if x.is_missing() {
                    continue;
                }
                let keep = if max {
                    js_less_than(&best, x) != Some(false)
                } else {
                    js_less_than(x, &best) != Some(false)
                };
                if keep {
                    best = x.clone();
                }
            }
            return Ok(best);
        }
        let mut values: Vec<Value> = a
            .items
            .iter()
            .filter(|x| !x.is_missing())
            .cloned()
            .collect();
        values.sort_by(|p, q| {
            let d = if max {
                q.to_number() - p.to_number()
            } else {
                p.to_number() - q.to_number()
            };
            d.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
        });
        if values.is_empty() {
            return Ok(Value::NA);
        }
        let k = rn.min((values.len() - 1) as f64);
        Ok(if k.fract() == 0.0 {
            values[k as usize].clone()
        } else {
            Value::Undef
        })
    })
}

pub fn max(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    extreme(state, site, args, true)
}

pub fn min(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    extreme(state, site, args, false)
}

/// `bS(array)`: the elements as `join` prints a float array (Java
/// `Double.toString` when the array is float or holds a fraction).
fn v_text(v: &Value) -> String {
    v.to_js_string().as_str().to_string()
}

fn java_elements(a: &PineArray) -> Vec<String> {
    let float = a.kind == ElemKind::Float
        || (a.kind != ElemKind::Int
            && a.items
                .iter()
                .any(|x| matches!(x, Value::Num(n) if n.fract() != 0.0 && !n.is_nan())));
    a.items
        .iter()
        .map(|x| {
            a.element_text(x, |n| {
                if n.is_nan() {
                    "NaN".into()
                } else if float {
                    java_double(n)
                } else {
                    pine_vm::value::number_to_string(n)
                }
            })
        })
        .collect()
}

/// `"[" + bS(array).join(", ") + "]"` (`str.format`'s `{n}` of an array).
pub fn java_text(v: &Value) -> String {
    match v {
        Value::Obj(o) => match &*o.borrow() {
            Object::Array(a) => {
                let a = PineArray::new(a.elements().into_owned(), a.kind);
                format!("[{}]", java_elements(&a).join(", "))
            }
            Object::Udt(u) => u.to_text(),
            Object::Map(m) => format!("PineMapObject({})", m.len()),
            Object::Matrix(m) => m.to_text(),
            _ => "[object Object]".to_string(),
        },
        other => other.to_js_string().as_str().to_string(),
    }
}

/// `array.join(id, separator = "")`: an int array's numbers truncated,
/// a float one (or one holding a fraction) by Java `Double.toString`.
pub fn join(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let sep = match args.get(1) {
        None | Some(Value::Undef) => String::new(),
        Some(v) => v.to_js_string().as_str().to_string(),
    };
    with_array(state, site, &arg(args, 0), |a| {
        let sep_len = sep.encode_utf16().count();
        if crate::string::array_text_length(&a.items, sep_len) > crate::string::MAX_STRING {
            return Err(RunError::new("Invalid string length"));
        }
        let parts: Vec<String> = if a.kind == ElemKind::Int {
            a.items
                .iter()
                .map(|x| a.element_text(x, |n| pine_vm::value::number_to_string(n.trunc())))
                .collect()
        } else {
            java_elements(a)
        };
        crate::string::limited(Value::str(&parts.join(&sep)))
    })
}

/// `array.copy`: a new array of the same type.
pub fn copy(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        Ok(PineArray::new(a.items.clone(), a.kind).into_value())
    })
}

/// `array.slice(id, index_from = 0, index_to = size)`: the elements where they
/// are, not a copy ([`PineArray::slice`]).
pub fn slice(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let id = arg(args, 0);
    let (from, to) = (arg(args, 1), arg(args, 2));
    let (kind, len) = with_view(state, site, &id, |a| Ok((a.kind, a.len())))?;
    let place = |v: &Value, default: usize| match v.is_missing() {
        true => default as f64,
        false => v.to_number(),
    };
    let size = len as f64;
    let (start, end) = (place(&from, 0), place(&to, len));
    if start < 0.0 || start >= size {
        return Err(out_of_bounds(&Value::Num(start), len));
    }
    if end < 0.0 || end > size {
        return Err(out_of_bounds(&Value::Num(end), len));
    }
    if start > end {
        return Err(plain(
            "Index 'from' should be less than index 'to'.".to_string(),
        ));
    }
    if start.fract() != 0.0 || end.fract() != 0.0 {
        // The proxy of the original reads properties no element has.
        return Err(RunError::new(format!(
            "not supported yet: array.slice() at a fraction at {}:0",
            site.line
        )));
    }
    let Value::Obj(parent) = &id else {
        unreachable!("an array")
    };
    let slice = PineArray::slice(parent, kind, start as usize, (end - start) as usize);
    Ok(slice.into_value())
}

/// `array.abs`: a new array of the absolute values (`Math.abs`).
pub fn abs(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        let items = a
            .items
            .iter()
            .map(|x| Value::Num(x.to_number().abs()))
            .collect();
        Ok(PineArray::new(items, a.kind).into_value())
    })
}

// ---------------------------------------------------------------------
// Mutations (effects for dead-code removal).

pub fn push(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let v = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        type_check("array.push", &v, a.kind)?;
        size_check(a.items.len() as f64 + 1.0)?;
        a.items.push(v);
        Ok(Value::Undef)
    })
}

pub fn unshift(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let v = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        type_check("array.unshift", &v, a.kind)?;
        size_check(a.items.len() as f64 + 1.0)?;
        a.items.insert(0, v);
        Ok(Value::Undef)
    })
}

pub fn pop(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        a.items.pop().ok_or_else(|| empty("pop"))
    })
}

pub fn shift(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        if a.items.is_empty() {
            return Err(empty("shift"));
        }
        Ok(a.items.remove(0))
    })
}

/// `array.set(id, i, value)`: the type check, then v6 negative indices;
/// out of range is RE10045 with the line, named ` at #main():L` at once.
pub fn set(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let i = arg(args, 1);
    let v = arg(args, 2);
    let bar = state.idx;
    with_array(state, site, &arg(args, 0), |a| {
        type_check("array.set", &v, a.kind)?;
        let n = index(&i, a.items.len());
        if n < 0.0 || n >= a.items.len() as f64 {
            let message = format!(
                "In 'array.set()' function. Index {} is out of bounds, array size is {}.",
                js(&i),
                a.items.len()
            );
            return Err(RunError::builtin(
                bar,
                "RE10045",
                &message,
                "array.set",
                site.frame.as_ref(),
            ));
        }
        // A fractional index sets a JavaScript property, not an element.
        if n.fract() == 0.0 && !property(&i) {
            a.items[n as usize] = v;
        }
        Ok(Value::Undef)
    })
}

pub fn insert(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let i = arg(args, 1);
    let v = arg(args, 2);
    with_array(state, site, &arg(args, 0), |a| {
        type_check("array.insert", &v, a.kind)?;
        let n = index(&i, a.items.len());
        if n < 0.0 || n > a.items.len() as f64 || n.is_nan() {
            if n.is_nan() {
                // `splice(NaN, 0, v)` inserts at 0.
                size_check(a.items.len() as f64 + 1.0)?;
                a.items.insert(0, v);
                return Ok(Value::Undef);
            }
            return Err(out_of_bounds(&i, a.items.len()));
        }
        size_check(a.items.len() as f64 + 1.0)?;
        a.items.insert(n.trunc() as usize, v);
        Ok(Value::Undef)
    })
}

pub fn remove(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let i = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let n = index(&i, a.items.len());
        if n < 0.0 || n >= a.items.len() as f64 {
            return Err(out_of_bounds(&i, a.items.len()));
        }
        if n.is_nan() {
            // `splice(NaN, 1)` removes the first element.
            return Ok(a.items.remove(0));
        }
        Ok(a.items.remove(n.trunc() as usize))
    })
}

pub fn clear(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        a.items.clear();
        Ok(Value::Undef)
    })
}

pub fn reverse(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        a.items.reverse();
        Ok(Value::Undef)
    })
}

/// `array.concat(id1, id2)`: id2's elements appended to id1, which is
/// returned; a na id2 is `vt`'s `array.concat() cannot use a array ID that
/// is 'na'.`.
pub fn concat(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let first = arg(args, 0);
    let second = arg(args, 1);
    receiver(state, site, &first)?;
    if second.is_missing() {
        return Err(plain(
            "array.concat() cannot use a array ID that is 'na'.".into(),
        ));
    }
    let (Value::Obj(a), Value::Obj(b)) = (&first, &second) else {
        return Err(RunError::new(
            "array.concat of a value that is not an array",
        ));
    };
    if let Object::Array(a) = &*a.borrow() {
        a.whole()?;
    }
    let items = match &*b.borrow() {
        Object::Array(b) => {
            b.whole()?;
            b.elements().into_owned()
        }
        _ => return Err(RunError::new("e.array is not iterable")),
    };
    if let Object::Array(a) = &mut *a.borrow_mut() {
        size_check((a.longest() + items.len()) as f64)?;
        a.splice(a.len(), 0, items);
    }
    Ok(first)
}

/// `array.fill(id, value, from = 0, to = size)`: range errors, then the
/// type check.
pub fn fill(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let v = arg(args, 1);
    let from = arg(args, 2);
    let to = arg(args, 3);
    with_array(state, site, &arg(args, 0), |a| {
        let len = a.items.len();
        let s = if matches!(from, Value::Undef) || from.is_missing() {
            Value::Num(0.0)
        } else {
            from.clone()
        };
        let e = if matches!(to, Value::Undef) || to.is_missing() {
            Value::Num(len as f64)
        } else {
            to.clone()
        };
        let (sn, en) = (s.to_number(), e.to_number());
        if sn < 0.0 || sn >= len as f64 {
            return Err(out_of_bounds(&s, len));
        }
        if en < 0.0 || en > len as f64 {
            return Err(out_of_bounds(&e, len));
        }
        type_check("array.fill", &v, a.kind)?;
        let mut c = sn;
        // `array[true] = v`, then `true++` is 2.
        let mut named = property(&s);
        while c < en {
            let element = !std::mem::take(&mut named);
            if element && c.fract() == 0.0 && (c as usize) < len {
                a.items[c as usize] = v.clone();
            }
            c += 1.0;
        }
        Ok(Value::Undef)
    })
}

/// `yS(a, b, strings)`: na last (first in a string array, as the bundle's
/// sign flips), strings by `<`, numbers by difference.
pub(crate) fn compare(a: &Value, b: &Value, strings: bool) -> std::cmp::Ordering {
    use std::cmp::Ordering;
    let (na_a, na_b) = (a.is_missing(), b.is_missing());
    if na_a || na_b {
        if na_a && na_b {
            return Ordering::Equal;
        }
        let sign = if na_a { 1.0 } else { -1.0 } * if strings { -1.0 } else { 1.0 };
        return if sign > 0.0 {
            Ordering::Greater
        } else {
            Ordering::Less
        };
    }
    if strings {
        if pine_vm::value::js_less_than(a, b) == Some(true) {
            Ordering::Less
        } else if pine_vm::value::js_less_than(b, a) == Some(true) {
            Ordering::Greater
        } else {
            Ordering::Equal
        }
    } else {
        let d = a.to_number() - b.to_number();
        d.partial_cmp(&0.0).unwrap_or(Ordering::Equal)
    }
}

/// `array.sort(id, order = order.ascending)`: a stable sort of a copy,
/// reversed for descending, written back.
pub fn sort(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let order = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let strings = a.items.iter().any(|x| matches!(x, Value::Str(_)));
        let mut items = a.items.clone();
        items.sort_by(|x, y| compare(x, y, strings));
        // `order.ascending` is 1; anything else reverses.
        let ascending = matches!(order, Value::Undef) || matches!(order, Value::Num(n) if n == 1.0);
        if !ascending {
            items.reverse();
        }
        a.items = items;
        Ok(Value::Undef)
    })
}

/// `str.tostring(array, format)`: every element by `str.tostring` with the
/// format, `[a, b]`; the error is a format it refuses.
pub fn to_string_with(v: &Value, format: &Value) -> std::result::Result<Option<String>, String> {
    let Value::Obj(o) = v else {
        return Ok(None);
    };
    let Object::Array(a) = &*o.borrow() else {
        return Ok(None);
    };
    if !format.truthy() {
        return Ok(Some(a.to_text()));
    }
    let parts = a
        .elements()
        .iter()
        .map(|x| match x {
            Value::Obj(_) => Ok(to_string_with(x, format)?.unwrap_or_default()),
            other => crate::string::to_string_with(other, format),
        })
        .collect::<std::result::Result<Vec<String>, String>>()?;
    Ok(Some(format!("[{}]", parts.join(", "))))
}

// ---------------------------------------------------------------------
// Statistics (`nj`, `aj`, `HV`, `DV`, `BV`, `jV`, `VV`, `UV`, `_V`, `rj`,
// `tj`, `pV`, `dV`, `fV`, `JV`, `xV` of the bundle).

/// `Number(x)` of the elements that are not NaN (a `null` element is 0).
fn numbers(a: &PineArray) -> Vec<f64> {
    a.items
        .iter()
        .map(|x| x.to_number())
        .filter(|n| !n.is_nan())
        .collect()
}

fn biased(args: &[Value], i: usize) -> bool {
    match args.get(i) {
        None | Some(Value::Undef) => true,
        Some(v) => v.truthy(),
    }
}

/// `array.stdev(id, biased = true)`: plain sums; NaN when the biased
/// variance is negative.
pub fn stdev(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let biased = biased(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        if a.items.is_empty() {
            return Ok(Value::NA);
        }
        let (mut s, mut q, mut o) = (0.0, 0.0, 0.0);
        for h in numbers(a) {
            s += h;
            q += h * h;
            o += 1.0;
        }
        if o == 0.0 {
            return Ok(Value::NA);
        }
        let l = s / o;
        let mut c = q / o - l * l;
        if c < 0.0 {
            return Ok(Value::NA);
        }
        if !biased && o > 1.0 {
            c = q / (o - 1.0) - s / (o - 1.0) * l;
        }
        if !biased && o == 1.0 {
            return Ok(Value::NA);
        }
        Ok(Value::Num(c.sqrt()))
    })
}

/// `array.variance(id, biased = true)`.
pub fn variance(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let biased = biased(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let values = numbers(a);
        let n: f64 = values.iter().fold(0.0, |acc, x| acc + x);
        let i = values.len() as f64;
        if i == 0.0 {
            return Ok(Value::NA);
        }
        let s = n / i;
        let q = values.iter().fold(0.0, |acc, x| acc + x * x);
        let d = if biased { i } else { i - 1.0 };
        if d <= 0.0 {
            return Ok(Value::NA);
        }
        Ok(Value::Num(if biased {
            q / i - s * s
        } else {
            q / (i - 1.0) - n / (i - 1.0) * s
        }))
    })
}

/// `array.range`: `array.max(id) - array.min(id)`.
pub fn range(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let id = arg(args, 0);
    let hi = extreme(state, site, std::slice::from_ref(&id), true)?;
    let lo = extreme(state, site, std::slice::from_ref(&id), false)?;
    Ok(Value::Num(hi.to_number() - lo.to_number()))
}

/// `array.median`: the middle of the sorted elements that are not na.
pub fn median(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        let mut r: Vec<Value> = a
            .items
            .iter()
            .filter(|x| !x.is_missing())
            .cloned()
            .collect();
        if r.is_empty() {
            return Ok(Value::NA);
        }
        r.sort_by(|p, q| {
            (p.to_number() - q.to_number())
                .partial_cmp(&0.0)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let n = r.len() / 2;
        Ok(if !r.len().is_multiple_of(2) {
            r[n].clone()
        } else {
            pine_vm::ops::binary(
                pine_vm::ops::BinOp::Div,
                &pine_vm::ops::js_add(&r[n - 1], &r[n]),
                &Value::Num(2.0),
            )
        })
    })
}

/// `array.mode`: the most frequent element that is not na, the smallest of
/// equals (numbers by value, strings by `<`); NaN when none.
pub fn mode(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        let mut counts: Vec<(Value, usize)> = Vec::new();
        let mut best = 0;
        for x in a.items.iter().filter(|x| !x.is_missing()) {
            let same = |k: &Value| match (k, x) {
                (Value::Num(p), Value::Num(q)) => p == q,
                _ => k.strict_eq(x),
            };
            let n = match counts.iter_mut().find(|(k, _)| same(k)) {
                Some((_, c)) => {
                    *c += 1;
                    *c
                }
                None => {
                    // A `Map` key of `-0` is `+0` (`Map.prototype.set`):
                    // the mode of `[-0, 0]` is `0` (phase-5 fuzzer `seed
                    // 302` script 69, §4 T105).
                    let key = match x {
                        Value::Num(n) if *n == 0.0 => Value::Num(0.0),
                        other => other.clone(),
                    };
                    counts.push((key, 1));
                    1
                }
            };
            best = best.max(n);
        }
        let mut top: Vec<Value> = counts
            .into_iter()
            .filter(|(_, c)| *c == best)
            .map(|(k, _)| k)
            .collect();
        top.sort_by(|p, q| match (p, q) {
            (Value::Num(x), Value::Num(y)) => (x - y)
                .partial_cmp(&0.0)
                .unwrap_or(std::cmp::Ordering::Equal),
            (Value::Str(x), Value::Str(y)) => x.cmp_utf16(y),
            _ => std::cmp::Ordering::Equal,
        });
        Ok(top.into_iter().next().unwrap_or(Value::NA))
    })
}

/// `array.percentrank(id, index)`.
pub fn percentrank(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let r = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let n = a.items.len();
        if n == 0 {
            return Ok(Value::NA);
        }
        let rn = r.to_number();
        if rn < 0.0 || rn >= n as f64 {
            return Err(out_of_bounds(&r, n));
        }
        let i = element(a, rn.floor());
        if i.is_missing() {
            return Ok(Value::NA);
        }
        let s = a
            .items
            .iter()
            .filter(|o| !o.is_missing() && pine_vm::value::js_less_than(&i, o) == Some(false))
            .count() as f64;
        let d = (n - 1) as f64;
        Ok(Value::Num(if d <= 0.0 {
            f64::NAN
        } else {
            100.0 * (s - 1.0) / d
        }))
    })
}

/// `_S(p, name)`: a percentage outside 0..100 is an error.
// NaN passes, as JavaScript's comparisons do.
#[allow(clippy::manual_range_contains)]
fn percentage(p: f64, name: &str) -> std::result::Result<(), RunError> {
    if p < 0.0 || p > 100.0 {
        return Err(plain(format!(
            "Invalid value of the 'percentage' argument ({}) in the '{name}' function. It must be in the range [0..100].",
            pine_vm::value::number_to_string(p)
        )));
    }
    Ok(())
}

pub fn percentile_nearest_rank(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let r = arg(args, 1);
    if r.is_missing() {
        // `Dr(r)` before the receiver is used (the namespace checks it).
        receiver(state, site, &arg(args, 0))?;
        return Ok(Value::NA);
    }
    let p = r.to_number();
    percentage(p, "array.percentile_nearest_rank")?;
    with_array(state, site, &arg(args, 0), |a| {
        let i = a.items.len();
        if i == 0 {
            return Ok(Value::NA);
        }
        let mut s = numbers(a);
        if s.is_empty() {
            return Ok(Value::NA);
        }
        s.sort_by(|x, y| {
            (x - y)
                .partial_cmp(&0.0)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        let k = (p / 100.0 * i as f64).ceil();
        Ok(Value::Num(if k <= 0.0 {
            s[0]
        } else if k > s.len() as f64 {
            f64::NAN
        } else {
            s[k as usize - 1]
        }))
    })
}

pub fn percentile_linear_interpolation(
    state: &mut State,
    site: &CallSite,
    args: &[Value],
) -> Result {
    let r = arg(args, 1);
    if r.is_missing() {
        receiver(state, site, &arg(args, 0))?;
        return Ok(Value::NA);
    }
    let p = r.to_number();
    percentage(p, "array.percentile_linear_interpolation")?;
    with_array(state, site, &arg(args, 0), |a| {
        let i = a.items.len();
        if i == 0 {
            return Ok(Value::NA);
        }
        let mut s: Vec<f64> = a
            .items
            .iter()
            .filter(|x| !x.is_missing())
            .map(|x| x.to_number())
            .collect();
        let has_na = s.len() < i;
        s.sort_by(|x, y| {
            (x - y)
                .partial_cmp(&0.0)
                .unwrap_or(std::cmp::Ordering::Equal)
        });
        while s.len() < i {
            s.push(f64::NAN);
        }
        let o = p * i as f64 / 100.0 - 0.5;
        if o <= 0.0 {
            return Ok(Value::Num(s[0]));
        }
        if o >= (i - 1) as f64 {
            return Ok(Value::Num(s[i - 1]));
        }
        let l = o.floor();
        let c = o - l;
        let l = l as usize;
        Ok(Value::Num(if c == 0.0 {
            s[l]
        } else if has_na {
            f64::NAN
        } else {
            s[l] * (1.0 - c) + s[l + 1] * c
        }))
    })
}

/// `array.covariance(id1, id2, biased = true)`.
pub fn covariance(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let other = arg(args, 1);
    let biased = biased(args, 2);
    let second: Vec<Value> = match &other {
        Value::Obj(o) => match &*o.borrow() {
            Object::Array(b) => b.elements().into_owned(),
            _ => Vec::new(),
        },
        _ => {
            return Err(RunError::new(
                "Cannot read properties of undefined (reading 'array')",
            ))
        }
    };
    with_array(state, site, &arg(args, 0), |a| {
        if a.items.len() != second.len() {
            return Ok(Value::NA);
        }
        let (mut sx, mut sy, mut l) = (0.0, 0.0, 0.0);
        let mut used = Vec::new();
        for (k, (x, y)) in a.items.iter().zip(&second).enumerate() {
            let (g, h) = (x.to_number(), y.to_number());
            if !g.is_nan() && !h.is_nan() {
                sx += g;
                sy += h;
                l += 1.0;
                used.push(k);
            }
        }
        if l == 0.0 {
            return Ok(Value::NA);
        }
        let (u, h) = (sx / l, sy / l);
        let mut p = 0.0;
        for k in used {
            p += (a.items[k].to_number() - u) * (second[k].to_number() - h);
        }
        let d = if biased { l } else { l - 1.0 };
        Ok(Value::Num(if d <= 0.0 { f64::NAN } else { p / d }))
    })
}

/// `array.standardize`: `(x - avg) / stdev`, ones for a zero deviation,
/// NaN for a NaN one; a new float array.
pub fn standardize(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let id = arg(args, 0);
    let avg_v = avg(state, site, std::slice::from_ref(&id))?.to_number();
    let sd = stdev(state, site, std::slice::from_ref(&id))?.to_number();
    with_array(state, site, &id, |a| {
        let items = a
            .items
            .iter()
            .map(|x| {
                Value::Num(if sd.is_nan() {
                    f64::NAN
                } else if sd == 0.0 {
                    1.0
                } else {
                    (x.to_number() - avg_v) / sd
                })
            })
            .collect();
        Ok(PineArray::new(items, ElemKind::Float).into_value())
    })
}

/// `array.sort_indices(id, order)`: the indices of a stable sort (ties by
/// index), reversed for descending; an int array.
pub fn sort_indices(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let order = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let strings = a.items.iter().any(|x| matches!(x, Value::Str(_)));
        let mut idx: Vec<usize> = (0..a.items.len()).collect();
        idx.sort_by(|&p, &q| compare(&a.items[p], &a.items[q], strings).then(p.cmp(&q)));
        let ascending = matches!(order, Value::Undef) || matches!(order, Value::Num(n) if n == 1.0);
        if !ascending {
            idx.reverse();
        }
        Ok(PineArray::new(
            idx.into_iter().map(|i| Value::Num(i as f64)).collect(),
            ElemKind::Int,
        )
        .into_value())
    })
}

/// `JC(a, b)`: `===`, or both NaN.
fn same_or_nan(a: &Value, b: &Value) -> bool {
    a.strict_eq(b)
        || (matches!(a, Value::Num(x) if x.is_nan()) && matches!(b, Value::Num(y) if y.is_nan()))
}

/// `eN(a, b)`: `a < b`, NaN ordered last.
fn before(a: &Value, b: &Value) -> bool {
    let nan = |v: &Value| matches!(v, Value::Num(x) if x.is_nan());
    if nan(b) {
        return !nan(a);
    }
    pine_vm::value::js_less_than(a, b) == Some(true)
}

pub fn binary_search(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let r = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let (mut lo, mut hi) = (0i64, a.items.len() as i64 - 1);
        while lo <= hi {
            let l = (lo + hi).div_euclid(2);
            let c = &a.items[l as usize];
            if same_or_nan(c, &r) {
                return Ok(Value::Num(l as f64));
            }
            if before(c, &r) {
                lo = l + 1;
            } else {
                hi = l - 1;
            }
        }
        Ok(Value::Num(-1.0))
    })
}

pub fn binary_search_leftmost(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let r = arg(args, 1);
    with_array(state, site, &arg(args, 0), |a| {
        let (mut lo, mut hi) = (0usize, a.items.len());
        while lo < hi {
            let l = (lo + hi) / 2;
            if before(&a.items[l], &r) {
                lo = l + 1;
            } else {
                hi = l;
            }
        }
        Ok(Value::Num(
            if lo < a.items.len() && same_or_nan(&a.items[lo], &r) {
                lo as f64
            } else {
                (lo as f64 - 1.0).max(0.0)
            },
        ))
    })
}

pub fn binary_search_rightmost(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let r = arg(args, 1);
    let r_nan = matches!(r, Value::Num(x) if x.is_nan());
    with_array(state, site, &arg(args, 0), |a| {
        let (mut lo, mut hi) = (0usize, a.items.len());
        while lo < hi {
            let l = (lo + hi) / 2;
            let c = &a.items[l];
            let c_nan = matches!(c, Value::Num(x) if x.is_nan());
            let go = if r_nan {
                !c_nan
            } else {
                pine_vm::value::js_less_than(&r, c) == Some(false)
            };
            if go {
                lo = l + 1;
            } else {
                hi = l;
            }
        }
        let at_nan =
            r_nan && lo < a.items.len() && matches!(a.items[lo], Value::Num(x) if x.is_nan());
        let prev = lo > 0 && a.items[lo - 1].strict_eq(&r);
        Ok(Value::Num(if at_nan || prev {
            lo as f64 - 1.0
        } else {
            lo as f64
        }))
    })
}

/// `!isNaN(x) && x`: truthy and a number-like.
fn truthy_number(x: &Value) -> bool {
    !x.to_number().is_nan() && x.truthy()
}

pub fn some(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        Ok(Value::Bool(a.items.iter().any(truthy_number)))
    })
}

pub fn every(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_array(state, site, &arg(args, 0), |a| {
        Ok(Value::Bool(
            !a.items.is_empty() && a.items.iter().all(truthy_number),
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `array.new_label(1)` holds `null`, `array.new_label(1, na)` the NaN of
    /// `na` (phase-8 fuzzer `seed 8` script 2).
    #[test]
    fn label_arrays_start_with_null() {
        let site = CallSite {
            name: "array.new_label".into(),
            id: "".into(),
            params: Vec::new(),
            line: 1,
            frame: None,
        };
        let mut state = State::new(pine_vm::BarData::new(Vec::new()));
        let mut first = |args: &[Value]| {
            let Ok(Value::Obj(o)) = new_label(&mut state, &site, args) else {
                panic!("no array");
            };
            let object = o.borrow();
            let Object::Array(a) = &*object else {
                panic!("no array");
            };
            a.items[0].clone()
        };
        assert!(matches!(first(&[Value::Num(1.0)]), Value::Null));
        let given = first(&[Value::Num(1.0), Value::NA]);
        assert!(matches!(given, Value::Num(n) if n.is_nan()));
    }

    /// §4 T165: `array[true]` is a property, not an element.
    #[test]
    fn a_bool_index_names_no_element() {
        let site = CallSite {
            name: "array.get".into(),
            id: "".into(),
            params: Vec::new(),
            line: 1,
            frame: None,
        };
        let mut state = State::new(pine_vm::BarData::new(Vec::new()));
        let items = [11.0, 12.0, 13.0].map(Value::Num).to_vec();
        let array = PineArray::new(items, ElemKind::Float).into_value();
        let yes = Value::Bool(true);
        let mut at = |i: Value| get(&mut state, &site, &[array.clone(), i]);
        assert!(matches!(at(yes.clone()), Ok(Value::Undef)));
        assert!(matches!(at(Value::Num(1.0)), Ok(Value::Num(n)) if n == 12.0));
        for write in [
            set(
                &mut state,
                &site,
                &[array.clone(), yes.clone(), Value::Num(5.0)],
            ),
            // From `true` up to 3: the property, then element 2.
            fill(&mut state, &site, &[array.clone(), Value::Num(7.0), yes]),
        ] {
            assert!(write.is_ok());
        }
        let total = sum(&mut state, &site, &[array]);
        assert!(matches!(total, Ok(Value::Num(n)) if n == 11.0 + 12.0 + 7.0));
    }
}
