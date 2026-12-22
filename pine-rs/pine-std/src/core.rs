// SPDX-License-Identifier: AGPL-3.0-only

//! `na`, `nz`, `int`, `float`, `bool` as the bundle runs them (PineTS
//! `Core.ts` with the site's patches, `web/pine-execution-build.ts:146-153,
//! 185-186`; DESIGN.md §1.8.7, §4 T12).

use pine_vm::ir::CallSite;
use pine_vm::{RunError, State, Value};

type Result = std::result::Result<Value, RunError>;

fn first(args: &[Value]) -> Value {
    args.first().cloned().unwrap_or(Value::Undef)
}

/// `na(x)` (`na.any`): `null`/`undefined`, a non-finite number, `""` and a
/// deleted label are na.
pub fn na(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Bool(is_na(&first(args))))
}

pub fn is_na(v: &Value) -> bool {
    match v {
        Value::Undef | Value::Null => true,
        Value::Num(n) => !n.is_finite(),
        Value::Str(s) => s.is_empty(),
        // A deleted drawing.
        Value::Obj(o) => {
            matches!(&*o.borrow(), pine_vm::object::Object::Label(l) if l.deleted)
        }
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
    let x = first(args);
    Ok(Value::Bool(match &x {
        Value::Undef | Value::Null => false,
        Value::Num(n) => !n.is_nan() && *n != 0.0,
        Value::Bool(b) => *b,
        Value::Str(_) | Value::Tuple(_) | Value::Obj(_) => !x.to_number().is_nan(),
    }))
}

/// A constant getter called as a function (`math.pi()`, `color.red()`):
/// the compiler passes the constant's value.
pub fn getter(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(first(args))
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
