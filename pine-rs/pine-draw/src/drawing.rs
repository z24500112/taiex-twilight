// SPDX-License-Identifier: AGPL-3.0-only

//! What the drawings have in common (M4, DESIGN.md §1.12.2a): the rules of
//! their constructors' and setters' values, and `chart.point`.
//!
//! The compiler binds the arguments of the setters and getters to their
//! parameters: the drawing first, `undefined` where one is missing. A method
//! (`$.drawingOrNa(x)?.set_x1?.(v)`) is the function of its name: on na the
//! engine's stand-in gives NaN (`""` for a text) where the function does. The
//! constructors that take two sets of parameters (`label.new`, `line.new`,
//! `box.new`) bind theirs at run time (`args.rs`).

use std::cell::RefCell;
use std::rc::Rc;

use pine_vm::ir::CallSite;
use pine_vm::object::{ElemKind, ObjRef, Object, PineArray, UdtObject, POINT};
use pine_vm::outputs::DrawingStore;
use pine_vm::{RunError, State, Value};

pub(crate) type Result = std::result::Result<Value, RunError>;

/// An argument; `undefined` where it is not given.
pub(crate) fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Undef)
}

/// A JavaScript default parameter: applies to `undefined` only.
pub(crate) fn or_default(v: Value, default: &str) -> Value {
    match v {
        Value::Undef => Value::str(default),
        v => v,
    }
}

/// `value || default`.
pub(crate) fn or(v: Value, default: Value) -> Value {
    if v.truthy() {
        v
    } else {
        default
    }
}

/// `value ?? default`.
pub(crate) fn or_missing(v: Value, default: Value) -> Value {
    match v {
        Value::Undef | Value::Null => default,
        v => v,
    }
}

/// `_resolveColor(e, r)`: na stays na, an empty text is the default.
pub(crate) fn color(v: Value, default: &str) -> Value {
    match v {
        Value::Undef | Value::Null | Value::Num(_) => v,
        v => or(v, Value::str(default)),
    }
}

/// `typeof x == "number" && isNaN(x)`, `null` or `undefined`.
pub(crate) fn is_na(v: &Value) -> bool {
    matches!(v, Value::Undef | Value::Null) || matches!(v, Value::Num(n) if n.is_nan())
}

pub(crate) fn object(o: Object) -> ObjRef {
    Rc::new(RefCell::new(o))
}

/// The live drawing a call is about: `e && !e._deleted`.
pub(crate) fn live(args: &[Value]) -> Option<ObjRef> {
    match args.first() {
        Some(Value::Obj(o)) if o.borrow().deleted() == Some(false) => Some(Rc::clone(o)),
        _ => None,
    }
}

/// The drawing a call is about, a deleted one too.
pub(crate) fn any(args: &[Value]) -> Option<ObjRef> {
    match args.first() {
        Some(Value::Obj(o)) if o.borrow().deleted().is_some() => Some(Rc::clone(o)),
        _ => None,
    }
}

/// `line.all` and the like: the live ones, a new array.
pub(crate) fn all(store: &DrawingStore) -> Result {
    let items = store.live().into_iter().map(Value::Obj).collect();
    Ok(PineArray::new(items, ElemKind::Any).into_value())
}

/// What a setter makes of its argument.
pub(crate) fn made(given: Option<Value>, make: impl FnOnce(Value) -> Value) -> Value {
    make(given.unwrap_or(Value::Undef))
}

/// The setters of a kind of drawing: each parameter's field and what the
/// setter makes of the value.
macro_rules! setters {
    ($kind:ident: $($name:ident { $($field:ident $value:expr),+ })*) => {
        $(pub fn $name(
            _: &mut State,
            _: &CallSite,
            args: &[Value],
        ) -> $crate::drawing::Result {
            if let Some(o) = live(args) {
                if let Object::$kind(d) = &mut *o.borrow_mut() {
                    let mut given = args[1..].iter().cloned();
                    $(d.$field = $crate::drawing::made(given.next(), $value);)+
                }
            }
            Ok(Value::Undef)
        })*
    };
}
pub(crate) use setters;

/// The site of a call written as a method.
pub const METHOD: &str = "method";

/// What a getter gives where there is no live drawing: `na`, but nothing as a
/// method of a value that is neither (`false`, what an `if` without `else`
/// leaves: `false?.get_x1?.()`).
pub(crate) fn absent(site: &CallSite, args: &[Value], na: Value) -> Value {
    let receiver = args.first().unwrap_or(&Value::Undef);
    match &*site.id == METHOD && !is_na(receiver) && !matches!(receiver, Value::Obj(_)) {
        true => Value::Undef,
        false => na,
    }
}

/// The getters of a kind of drawing: na of a na or a deleted one.
macro_rules! getters {
    ($kind:ident: $($name:ident $field:ident)*) => {
        $(pub fn $name(
            _: &mut State,
            site: &CallSite,
            args: &[Value],
        ) -> $crate::drawing::Result {
            let Some(o) = live(args) else {
                return Ok($crate::drawing::absent(site, args, Value::NA));
            };
            let value = match &*o.borrow() {
                Object::$kind(d) => d.$field.clone(),
                _ => Value::NA,
            };
            Ok(value)
        })*
    };
}
pub(crate) use getters;

/// The receiver of a method written as a plain call (`ls.get(0).set_x1(…)`,
/// `for l in ls ⏎ l.delete()`): a TypeError of the JavaScript engine on na.
pub fn receiver(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    match any(args) {
        Some(o) => Ok(Value::Obj(o)),
        None => Err(RunError::new(format!(
            "not supported yet: a method of a na drawing at {}:0",
            site.line
        ))),
    }
}

// ---------------------------------------------------------------------
// `chart.point`.

/// The fields of a point, in the order the constructor takes them.
pub const POINT_FIELDS: [&str; 3] = ["time", "index", "price"];

fn point(time: Value, index: Value, price: Value) -> Result {
    thread_local! {
        static NAMES: Rc<[Rc<str>]> = POINT_FIELDS.map(Rc::from).into();
    }
    let names = NAMES.with(Rc::clone);
    Ok(UdtObject::point(names, time, index, price).into_value())
}

/// `chart.point.new(time, index, price)`: `n(a) ?? NaN` for the price.
pub fn point_new(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let price = or_missing(arg(args, 2), Value::NA);
    point(arg(args, 0), arg(args, 1), price)
}

/// `chart.point.from_index(index, price)`.
pub fn point_from_index(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    point(Value::Undef, arg(args, 0), arg(args, 1))
}

/// `chart.point.from_time(time, price)`.
pub fn point_from_time(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    point(arg(args, 0), Value::Undef, arg(args, 1))
}

/// `chart.point.now(price)`: the bar's open time and index.
pub fn point_now(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let index = Value::Num(state.idx as f64);
    point(Value::Num(state.time()), index, arg(args, 0))
}

/// `chart.point.copy(id)`: `i.copy()`, a TypeError on na.
pub fn point_copy(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    match point_of(args.first()) {
        Some([time, index, price]) => point(time, index, price),
        None => Err(RunError::new(format!(
            "not supported yet: chart.point.copy() of na at {}:0",
            site.line
        ))),
    }
}

/// `x instanceof li`: a point's time, index and price.
pub(crate) fn point_of(v: Option<&Value>) -> Option<[Value; 3]> {
    let Some(Value::Obj(o)) = v else { return None };
    match &*o.borrow() {
        Object::Udt(p) if p.udt == POINT => Some([
            p.values[0].clone(),
            p.values[1].clone(),
            p.values[2].clone(),
        ]),
        _ => None,
    }
}

/// `Im(point, xloc)`: the coordinate of a point for a drawing's `xloc`; without
/// one the index if there is one, else the time.
pub(crate) fn resolve_point(point: &[Value; 3], xloc: &Value) -> (Value, Value) {
    let [time, index, _] = point;
    let given = |v: &Value| if is_na(v) { Value::NA } else { v.clone() };
    match xloc {
        Value::Str(s) if s.as_str() == "bt" => (given(time), xloc.clone()),
        Value::Str(s) if s.as_str() == "bi" => (given(index), xloc.clone()),
        _ if !is_na(index) => (index.clone(), Value::str("bi")),
        _ if !is_na(time) => (time.clone(), Value::str("bt")),
        _ => (Value::Num(0.0), Value::str("bi")),
    }
}
