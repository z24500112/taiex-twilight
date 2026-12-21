// SPDX-License-Identifier: AGPL-3.0-only

//! `map.*` as the bundle runs them in v6 (`PineMapObject`, `So` and the
//! `J_` namespace of `web/dist/pine-runtime.js`, with
//! `web/pine-collections-build.ts`; DESIGN.md §1.8.6, §4 T102). A map is a
//! JavaScript `Map`: SameValueZero keys, insertion order; a key naming the
//! same colour as a present one (`#ff0000` and `#FF0000FF`) finds it
//! (`yd`). `map.size(na)` is 0, any other method on na is RE10037 (in the
//! method form the interpreter checks first).

use pine_vm::ir::CallSite;
use pine_vm::object::{ElemKind, Object, PineArray, PineMap};
use pine_vm::{RunError, State, Value};

type Result = std::result::Result<Value, RunError>;

fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Undef)
}

fn with_map<T>(
    state: &State,
    site: &CallSite,
    id: &Value,
    f: impl FnOnce(&mut PineMap) -> std::result::Result<T, RunError>,
) -> std::result::Result<T, RunError> {
    if id.is_missing() {
        return Err(pine_vm::interp::collection_na(state.idx, site));
    }
    match id {
        Value::Obj(o) => match &mut *o.borrow_mut() {
            Object::Map(m) => f(m),
            _ => Err(RunError::new("e.map is undefined")),
        },
        _ => Err(RunError::new("e.map is undefined")),
    }
}

/// `rm(x)` of a colour string.
fn colour_key(v: &Value) -> Option<String> {
    let Value::Str(s) = v else {
        return None;
    };
    let hex = s.as_str().strip_prefix('#')?;
    if !(hex.len() == 6 || hex.len() == 8) || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut out = format!("#{}", hex.to_ascii_uppercase());
    if hex.len() == 6 {
        out.push_str("FF");
    }
    Some(out)
}

/// `yd(map, key)`: the present key equal to `key`, or a present key naming
/// the same colour, else `key`.
fn resolve(m: &PineMap, key: &Value) -> Value {
    if m.find(key).is_some() {
        return key.clone();
    }
    let Some(c) = colour_key(key) else {
        return key.clone();
    };
    for (k, _) in m.entries.iter().flatten() {
        if colour_key(k).as_deref() == Some(c.as_str()) {
            return k.clone();
        }
    }
    key.clone()
}

/// `map.new<K, V>()`, written `map.new('V', 'K')`.
pub fn new(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let name = |v: Value| match v {
        Value::Str(s) => std::rc::Rc::from(s.as_str()),
        _ => std::rc::Rc::from(""),
    };
    Ok(PineMap {
        entries: Vec::new(),
        value_type: name(arg(args, 0)),
        key_type: name(arg(args, 1)),
    }
    .into_value())
}

/// `map.size`: 0 for na.
pub fn size(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let id = arg(args, 0);
    if id.is_missing() {
        return Ok(Value::Num(0.0));
    }
    with_map(state, site, &id, |m| Ok(Value::Num(m.len() as f64)))
}

/// `map.get`: a missing key is `""` in a string map, else NaN.
pub fn get(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let key = arg(args, 1);
    with_map(state, site, &arg(args, 0), |m| {
        let k = resolve(m, &key);
        Ok(match m.find(&k) {
            Some(i) => m.entries[i].as_ref().expect("live").1.clone(),
            None if &*m.value_type == "string" => Value::str(""),
            None => Value::NA,
        })
    })
}

pub fn contains(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let key = arg(args, 1);
    with_map(state, site, &arg(args, 0), |m| {
        let k = resolve(m, &key);
        Ok(Value::Bool(m.find(&k).is_some()))
    })
}

/// `map.put(id, key, value)`: the previous value, NaN without one.
pub fn put(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let key = arg(args, 1);
    let value = arg(args, 2);
    with_map(state, site, &arg(args, 0), |m| {
        let k = resolve(m, &key);
        let old = m
            .find(&k)
            .map(|i| m.entries[i].as_ref().expect("live").1.clone());
        m.set(k, value);
        Ok(match old {
            Some(Value::Undef) | None => Value::NA,
            Some(v) => v,
        })
    })
}

/// `map.remove(id, key)`: the removed value, NaN when there was none.
pub fn remove(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let key = arg(args, 1);
    with_map(state, site, &arg(args, 0), |m| {
        let k = resolve(m, &key);
        Ok(match m.find(&k) {
            Some(i) => m.entries[i].take().expect("live").1,
            None => Value::NA,
        })
    })
}

pub fn clear(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_map(state, site, &arg(args, 0), |m| {
        for e in &mut m.entries {
            *e = None;
        }
        Ok(Value::Undef)
    })
}

pub fn copy(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_map(state, site, &arg(args, 0), |m| {
        Ok(PineMap {
            entries: m.entries.iter().flatten().cloned().map(Some).collect(),
            key_type: m.key_type.clone(),
            value_type: m.value_type.clone(),
        }
        .into_value())
    })
}

/// `map.put_all(id, id2)`: every entry of id2 put into id.
pub fn put_all(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let other: Vec<(Value, Value)> = match arg(args, 1) {
        Value::Obj(o) => match &*o.borrow() {
            Object::Map(m) => m.entries.iter().flatten().cloned().collect(),
            _ => return Err(RunError::new("r.map is not iterable")),
        },
        _ => {
            return Err(RunError::new(
                "Cannot read properties of undefined (reading 'map')",
            ))
        }
    };
    with_map(state, site, &arg(args, 0), |m| {
        for (k, v) in other {
            let k = resolve(m, &k);
            m.set(k, v);
        }
        Ok(Value::Undef)
    })
}

/// `ZC(type, first)`: the array type of `keys()`/`values()`: the map's
/// declared type when it is a primitive, else the first element's.
fn array_kind(name: &str, first: Option<&Value>) -> ElemKind {
    match name {
        "int" => ElemKind::Int,
        "float" => ElemKind::Float,
        "bool" => ElemKind::Bool,
        "string" => ElemKind::Str,
        "color" => ElemKind::Color,
        _ => match first {
            Some(Value::Num(n)) if n.fract() == 0.0 => ElemKind::Int,
            Some(Value::Num(_)) => ElemKind::Float,
            Some(Value::Str(_)) => ElemKind::Str,
            Some(Value::Bool(_)) => ElemKind::Bool,
            _ => ElemKind::Any,
        },
    }
}

pub fn keys(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_map(state, site, &arg(args, 0), |m| {
        let items: Vec<Value> = m.entries.iter().flatten().map(|(k, _)| k.clone()).collect();
        let kind = array_kind(&m.key_type, items.first());
        Ok(PineArray::new(items, kind).into_value())
    })
}

pub fn values(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_map(state, site, &arg(args, 0), |m| {
        let items: Vec<Value> = m.entries.iter().flatten().map(|(_, v)| v.clone()).collect();
        let kind = array_kind(&m.value_type, items.first());
        Ok(PineArray::new(items, kind).into_value())
    })
}
