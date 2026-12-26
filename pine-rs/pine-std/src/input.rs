// SPDX-License-Identifier: AGPL-3.0-only

//! `input.*` (`ax` and `$i` of the bundle, `web/pine-worker-build.ts:397-430`):
//! the value the host gives, else the default. A typed input keeps what its
//! first call evaluated (`_inputOptionsCache`, by the call's id), its `active`
//! too; `input()` and `input.source()` evaluate theirs every time.

use pine_vm::ir::CallSite;
use pine_vm::{BuiltinSeries, RunError, State, Value};

type Result = std::result::Result<Value, RunError>;

/// The site's id is `in_N`; its parameters name `defval` and `active`
/// (`""` for the others, evaluated for nothing).
fn read(state: &mut State, site: &CallSite, args: &[Value], kept: bool) -> Value {
    let default = default(state, site, args, kept);
    state.given.inputs.get(&site.id).cloned().unwrap_or(default)
}

fn default(state: &mut State, site: &CallSite, args: &[Value], kept: bool) -> Value {
    if kept {
        if let Some(v) = state.inputs.get(&site.id) {
            return v.clone();
        }
    }
    let of = |name: &str| {
        site.params
            .iter()
            .zip(args)
            .find(|(n, _)| **n == name)
            .map(|(_, v)| v.clone())
    };
    let value = of("defval").unwrap_or(Value::Undef);
    if let Some(Value::Bool(active)) = of("active") {
        let id = &*site.id;
        match state.input_activity.iter_mut().find(|(n, _)| n == id) {
            Some(slot) => slot.1 = active,
            None => state.input_activity.push((id.to_string(), active)),
        }
    }
    if kept {
        state.inputs.insert(site.id.clone(), value.clone());
    }
    value
}

/// `input()`, `input.source()`: the host gives a series by its name (`ku`).
pub fn current(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let default = default(state, site, args, false);
    let source = &*site.name == "input.source";
    let Some(given) = state.given.inputs.get(&site.id) else {
        return Ok(default);
    };
    Ok(match given {
        Value::Str(name) if source || matches!(default, Value::Num(_)) => {
            match price(state, name.as_str()) {
                Some(price) => Value::Num(price),
                None if source => default,
                None => given.clone(),
            }
        }
        _ => given.clone(),
    })
}

/// The bar's value of a series an input may name (`gs`).
fn price(state: &State, name: &str) -> Option<f64> {
    let series = BuiltinSeries::from_name(name).filter(|s| {
        use BuiltinSeries::*;
        matches!(
            s,
            Open | High | Low | Close | Hl2 | Hlc3 | Ohlc4 | Hlcc4 | Volume
        )
    })?;
    Some(state.bars.series(series, state.idx))
}

/// The typed inputs.
pub fn kept(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    Ok(read(state, site, args, true))
}

/// An input in a branch that never runs.
pub fn unreached(_: &mut State, site: &CallSite, _: &[Value]) -> Result {
    Err(RunError::new(format!(
        "not supported yet: {}() in this branch at {}:0",
        site.name, site.line
    )))
}

/// `input.color()`: the opacity goes through whole percents (`d0`).
pub fn color(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    Ok(whole_percent(read(state, site, args, true)))
}

fn whole_percent(v: Value) -> Value {
    let Value::Str(s) = &v else {
        return v;
    };
    let text = s.as_str();
    let hex = text
        .strip_prefix('#')
        .filter(|h| matches!(h.len(), 6 | 8) && h.bytes().all(|b| b.is_ascii_hexdigit()));
    let Some(hex) = hex else {
        return v;
    };
    let alpha = match hex.get(6..) {
        Some(a) if !a.is_empty() => u32::from_str_radix(a, 16).map_or(255.0, f64::from),
        _ => 255.0,
    };
    let percent = pine_num::js::math_round((255.0 - alpha) * 100.0 / 255.0);
    let alpha = pine_num::js::math_round((100.0 - percent) * 255.0 / 100.0);
    Value::str(&format!(
        "#{}{:02X}",
        hex[..6].to_ascii_uppercase(),
        alpha as u32
    ))
}

/// `input.symbol()`: on a chart of the delayed Taiwan feed, a listed
/// symbol is the feed's (`web/src/pine-requests.ts:638-648`).
pub fn symbol(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let v = read(state, site, args, true);
    if let (true, Value::Str(s)) = (state.syminfo.delayed_feed, &v) {
        if let Some(code) = s.as_str().strip_prefix("TWSE:").filter(|c| taiwan_code(c)) {
            return Ok(Value::str(&format!("TWSE_DLY:{code}")));
        }
    }
    Ok(v)
}

/// `/^([0-9]{4}|00[0-9]{2,4}[A-Z]?)$/i`.
fn taiwan_code(code: &str) -> bool {
    let digits = code.bytes().take_while(u8::is_ascii_digit).count();
    let rest = &code[digits..];
    let letter = rest.len() == 1 && rest.bytes().all(|b| b.is_ascii_alphabetic());
    rest.is_empty() && digits == 4
        || code.starts_with("00") && (4..=6).contains(&digits) && (rest.is_empty() || letter)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_keep_whole_percents() {
        let s = |t: &str| {
            whole_percent(Value::str(t))
                .to_js_string()
                .as_str()
                .to_string()
        };
        assert_eq!(s("#F23645AA"), "#F23645AB");
        assert_eq!(s("#f23645"), "#F23645FF");
        assert_eq!(s("#F2364500"), "#F2364500");
        assert_eq!(s("red"), "red");
    }

    #[test]
    fn taiwan_codes() {
        assert!(taiwan_code("2330") && taiwan_code("00981A") && taiwan_code("006208"));
        assert!(!taiwan_code("23301") && !taiwan_code("AAPL") && !taiwan_code("2330A"));
    }
}
