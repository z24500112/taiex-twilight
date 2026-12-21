// SPDX-License-Identifier: AGPL-3.0-only

//! `plot()` as the bundle's `plot.any` records it (PineTS `Plots.ts` with the
//! site's patches; DESIGN.md §1.12.1, §4 T53).

use std::rc::Rc;

use pine_vm::ir::CallSite;
use pine_vm::plots::{PlotEntry, PlotPoint};
use pine_vm::{JsStr, RunError, State, Value};

/// The default plot colour of v6.
pub const DEFAULT_COLOR: &str = "#2962ff";

/// The parameters of `plot()` this engine supports, in TradingView's order
/// (`jQ` of the bundle).
pub const PLOT_PARAMS: &[&str] = &["series", "title", "color", "linewidth"];

/// `plot.any(series, title, ...options, {__callsiteId})`: on the first call
/// creates the `context.plots` entry under `_resolvePlotKey(title, id)`,
/// then pushes `{time, value, options: {color}}` for the bar.
pub fn plot(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let mut series = Value::Undef;
    let mut title: Option<JsStr> = None;
    let mut options: Vec<(&'static str, Value)> = Vec::new();
    for (name, value) in site.params.iter().zip(args) {
        match *name {
            // The argument binder (`sr`, `rx.series`) takes a number, a
            // string or a bool; `null` (an else-less if-expression) or an
            // array leaves the series unbound: `undefined`.
            "series" => {
                series = match value {
                    Value::Null | Value::Tuple(_) | Value::Obj(_) => Value::Undef,
                    v => v.clone(),
                }
            }
            "title" => {
                title = match value {
                    Value::Str(s) => Some(s.clone()),
                    _ => None,
                }
            }
            other => options.push((other, value.clone())),
        }
    }
    let has_color = options.iter().any(|(n, _)| *n == "color");
    let key = resolve_key(state, title.as_ref(), &site.id);
    let time = state.time();
    // `{color: "color" in a ? (typeof h == "string" ? h : undefined) : h || "#2962ff"}`
    let color = if has_color {
        match options.iter().find(|(n, _)| *n == "color").map(|(_, v)| v) {
            Some(Value::Str(s)) => Value::Str(s.clone()),
            _ => Value::Undef,
        }
    } else {
        Value::str(DEFAULT_COLOR)
    };
    let entry = match state.plots.get_mut(&key) {
        Some(entry) => entry,
        None => state.plots.insert(PlotEntry {
            key: key.clone(),
            title,
            callsite: Rc::clone(&site.id),
            options,
            data: Vec::new(),
        }),
    };
    entry.data.push(PlotPoint {
        time,
        value: series,
        color,
    });
    Ok(Value::Undef)
}

/// `_resolvePlotKey(title, callsiteId)`: the title, unless another call
/// site already holds it (then title + id); the call-site id without a
/// title.
fn resolve_key(state: &State, title: Option<&JsStr>, id: &str) -> String {
    match title {
        Some(title) if !title.is_empty() => {
            let title = title.as_str();
            match state.plots.get(title) {
                Some(existing) if &*existing.callsite != id => format!("{title}{id}"),
                _ => title.to_string(),
            }
        }
        _ => {
            if id.is_empty() {
                "plot".to_string()
            } else {
                id.to_string()
            }
        }
    }
}
