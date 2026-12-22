// SPDX-License-Identifier: AGPL-3.0-only

//! Reading the host's messages: numbers JSON cannot hold arrive as
//! `{"$num":"NaN"|"Infinity"|"-Infinity"|"-0"}`, a missing bar value as
//! `null` (the server turns it into NaN, `pine-screen-host.ts`).

use pine_draw::Json;
use pine_vm::Bar;
use serde_json::Value;

/// A number in the wire format (`null` and anything else: `None`).
pub fn number(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::Object(o) if o.len() == 1 => match o.get("$num")?.as_str()? {
            "NaN" => Some(f64::NAN),
            "Infinity" => Some(f64::INFINITY),
            "-Infinity" => Some(f64::NEG_INFINITY),
            "-0" => Some(-0.0),
            _ => None,
        },
        _ => None,
    }
}

/// A plain value of the message as the script sees it.
pub fn value(v: &Value) -> Option<pine_vm::Value> {
    Some(match v {
        Value::Null => pine_vm::Value::Null,
        Value::Bool(b) => pine_vm::Value::Bool(*b),
        Value::String(s) => pine_vm::Value::str(s),
        v => pine_vm::Value::Num(number(Some(v))?),
    })
}

/// The message id echoed in a reply.
pub fn id(v: &Option<Value>) -> Json {
    match v {
        Some(Value::Number(n)) => Json::Num(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => Json::Str(s.clone()),
        _ => Json::Null,
    }
}

/// `request.bars`: `{time, open, high, low, close, volume, closeTime?,
/// forming?}`. A bar still forming and a bar without its close time (which
/// the JavaScript engine derives from the session) are not supported yet.
pub fn bars(v: Option<&Value>) -> Result<Vec<Bar>, String> {
    let Some(Value::Array(items)) = v else {
        return Err("a request without bars".into());
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let get = |key: &str| number(item.get(key)).unwrap_or(f64::NAN);
        if item.get("forming").and_then(Value::as_bool) == Some(true) {
            return Err("forming bars".into());
        }
        let Some(time) = number(item.get("time")) else {
            return Err("a bar without its time".into());
        };
        let Some(close_time) = number(item.get("closeTime")) else {
            return Err("bars without closeTime".into());
        };
        out.push(Bar {
            time,
            close_time,
            open: get("open"),
            high: get("high"),
            low: get("low"),
            close: get("close"),
            volume: get("volume"),
        });
    }
    Ok(out)
}
