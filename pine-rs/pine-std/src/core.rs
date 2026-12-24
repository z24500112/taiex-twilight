// SPDX-License-Identifier: AGPL-3.0-only

//! `na`, `nz`, `int`, `float`, `bool` as the bundle runs them (PineTS
//! `Core.ts` with the site's patches, `web/pine-execution-build.ts:146-153,
//! 185-186`; DESIGN.md §1.8.7, §4 T12).

use pine_vm::ir::CallSite;
use pine_vm::object::{ElemKind, PineArray};
use pine_vm::{RunError, State, Value};

type Result = std::result::Result<Value, RunError>;

fn first(args: &[Value]) -> Value {
    args.first().cloned().unwrap_or(Value::Undef)
}

/// `na(x)` (`na.any`): `null`/`undefined`, a non-finite number, `""` and a
/// deleted drawing are na.
pub fn na(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Bool(is_na(&first(args))))
}

pub fn is_na(v: &Value) -> bool {
    match v {
        Value::Undef | Value::Null => true,
        Value::Num(n) => !n.is_finite(),
        Value::Str(s) => s.is_empty(),
        // A deleted drawing.
        Value::Obj(o) => o.borrow().deleted() == Some(true),
        Value::Bool(_) | Value::Tuple(_) => false,
    }
}

/// `nz(x, r = 0)`: `x == null || (typeof x == "number" && !isFinite(x)) ? r : x`.
/// A written replacement reaches `nz` as a series (`$.param`), so only a
/// missing one defaults to 0; an `undefined` value stays `undefined`.
pub fn nz(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let x = first(args);
    let replacement = match args.get(1) {
        None => Value::Num(0.0),
        Some(r) => r.clone(),
    };
    Ok(match x {
        Value::Undef | Value::Null => replacement,
        Value::Num(n) if !n.is_finite() => replacement,
        other => other,
    })
}

/// `nz($.get(p1, 0), $.get(p2, 0))`: given values, as in what a function
/// returns, where an `undefined` replacement is a missing one.
pub fn nz_values(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    match args.get(1) {
        Some(Value::Undef) => nz(state, site, &args[..1]),
        _ => nz(state, site, args),
    }
}

/// `int(x)`: `Math.trunc`; a non-number throws.
pub fn int(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    match first(args) {
        Value::Num(n) => Ok(Value::Num(n.trunc())),
        other => Err(RunError::new(format!(
            "Cannot call \"int\" with argument \"x\"=\"{other}\". An argument of \"literal string\" type was used but a \"simple int\" is expected."
        ))),
    }
}

/// `float(x)`: the number itself; a non-number throws.
pub fn float(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    match first(args) {
        Value::Num(n) => Ok(Value::Num(n)),
        other => Err(RunError::new(format!(
            "Cannot call \"float\" with argument \"x\"=\"{other}\". An argument of \"literal string\" type was used but a \"const float\" is expected."
        ))),
    }
}

/// `bool(x)` in v6: na is `false`; a number is `x !== 0`; a string is
/// `!isNaN(x)` (it never equals 0 strictly).
pub fn bool(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Bool(to_bool(&first(args))))
}

fn to_bool(x: &Value) -> bool {
    match x {
        Value::Undef | Value::Null => false,
        Value::Num(n) => !n.is_nan() && *n != 0.0,
        Value::Bool(b) => *b,
        Value::Str(_) | Value::Tuple(_) | Value::Obj(_) => !x.to_number().is_nan(),
    }
}

/// The name of [`unmade_request`]'s call sites.
pub const UNMADE: &str = "request.unmade";

/// What a request gives on bars where it is not made: its operand's value,
/// but an object was taken for the named arguments, and then there is none.
pub fn unmade_request(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(match first(args) {
        Value::Obj(_) => Value::Undef,
        value => value,
    })
}

/// The name of [`intrabar`]'s call sites.
pub const INTRABAR: &str = "request.intrabar";

/// The array of the values within a bar (`intrabarArray`): of ints where the
/// compiler knows it, else by its first value; of floats without any.
pub fn intrabar_array(items: Vec<Value>, int: bool) -> Value {
    let kind = match items.first() {
        _ if int => ElemKind::Int,
        None | Some(Value::Num(_)) => ElemKind::Float,
        Some(Value::Bool(_)) => ElemKind::Bool,
        Some(Value::Str(_)) => ElemKind::Str,
        Some(_) => ElemKind::Any,
    };
    PineArray::new(items, kind).into_value()
}

/// What `request.security_lower_tf()` gives on bars where it is not made: its
/// operand's value in an array of its own, by slot (`wrapIntrabars`). The
/// site's id has a letter per slot, `1` for ints, behind `(` for a tuple and
/// `?` for one of a size the JavaScript engine does not know.
pub fn intrabar(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let value = match first(args) {
        // Taken for the named arguments.
        Value::Obj(_) => Value::Undef,
        value => value,
    };
    let one = |v: &Value, int: bool| intrabar_array(vec![v.clone()], int);
    let Some(ints) = site.id.strip_prefix(['(', '?']) else {
        return Ok(one(&value, &*site.id == "1"));
    };
    let given =
        match &value {
            Value::Tuple(items) => match items.first() {
                Some(Value::Tuple(inner)) => inner.to_vec(),
                _ => items.to_vec(),
            },
            _ if site.id.starts_with('?') => return Err(RunError::new(
                "not supported yet: request.security_lower_tf() of a tuple that is not known here",
            )),
            _ => Vec::new(),
        };
    let slot = |(k, int): (usize, char)| one(given.get(k).unwrap_or(&Value::NA), int == '1');
    Ok(Value::Tuple(ints.chars().enumerate().map(slot).collect()))
}

/// The name of [`merge_request`]'s call sites.
pub const MERGE: &str = "request.merge";

/// The value of a request in the chart's types (`_stockRequestMerge`,
/// `web/pine-execution-build.ts:240-262`), as the site's id says: `bool(x)`,
/// `math.__requestString(x)` (na is `""`), or `math.__requestTuple(x, mask)`
/// with a letter per slot (`1` a bool, `s` a text, `0` as it is).
pub fn merge_request(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let text = |v: Value| match v {
        Value::Undef | Value::Null => Value::str(""),
        Value::Num(n) if n.is_nan() => Value::str(""),
        v => v,
    };
    let value = first(args);
    Ok(match &*site.id {
        "bool" => Value::Bool(to_bool(&value)),
        "string" => text(value),
        mask => {
            let given = match &value {
                Value::Tuple(items) => &items[..],
                _ => &[],
            };
            let slot = |(k, kind): (usize, char)| {
                // A request without a value is na in every slot.
                let missing = if given.is_empty() {
                    Value::NA
                } else {
                    Value::Undef
                };
                let v = given.get(k).cloned().unwrap_or(missing);
                match kind {
                    '1' => Value::Bool(v.truthy()),
                    's' => text(v),
                    _ => v,
                }
            };
            Value::Tuple(mask.chars().enumerate().map(slot).collect())
        }
    })
}

/// A constant getter called as a function (`math.pi()`, `color.red()`):
/// the compiler passes the constant's value.
pub fn getter(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(first(args))
}

/// `line(x)`, `box(x)`, … (`line.any`): anything but the drawing is `null`.
pub fn drawing(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(match first(args) {
        object @ Value::Obj(_) => object,
        _ => Value::Null,
    })
}

/// `runtime.error(message)` (`web/pine-execution-build.ts:372-379`):
/// `stockBuiltinRuntimeError(context, "RE10142", String(message ?? ""),
/// "runtime.error", frame)`; the frames of the user calls it leaves follow
/// (§4 T87).
pub fn runtime_error(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let message = match first(args) {
        Value::Undef | Value::Null => String::new(),
        v => v.to_js_string().as_str().to_string(),
    };
    Err(RunError::builtin(
        state.idx,
        "RE10142",
        &message,
        "runtime.error",
        site.frame.as_ref(),
    ))
}
