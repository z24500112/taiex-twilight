// SPDX-License-Identifier: AGPL-3.0-only

//! The outputs recorded in `context.plots` (PineTS `Plots.ts` with the
//! site's patches; DESIGN.md §1.12.1, §4 T53): `plot()` as the bundle's
//! `plot.any` records it and, from M2 phase 7, `plotshape`, `plotchar`,
//! `plotarrow`, `bgcolor`, `hline` and `fill` (the `da`, `Sm` and `Tm`
//! classes of the bundle), and `alertcondition` (`stockAlertCondition`).

use std::cell::RefCell;
use std::rc::Rc;

use pine_vm::ir::CallSite;
use pine_vm::object::{Object, PlotHandle};
use pine_vm::plots::{PlotEntry, PlotKind, PlotPoint, PointOptions};
use pine_vm::{JsStr, RunError, State, Value};

use crate::args::{bind, ArgType, Bound, Passing};

/// The default plot colour of v6.
pub const DEFAULT_COLOR: &str = "#2962ff";

/// `jQ`: the parameters of `plot()`.
pub const PLOT_PARAMS: &[&str] = &[
    "series",
    "title",
    "color",
    "linewidth",
    "style",
    "trackprice",
    "histbase",
    "offset",
    "join",
    "editable",
    "show_last",
    "display",
    "format",
    "precision",
    "force_overlay",
    "linestyle",
];

/// `HQ`.
pub const SHAPE_PARAMS: &[&str] = &[
    "series",
    "title",
    "style",
    "location",
    "color",
    "offset",
    "text",
    "textcolor",
    "editable",
    "size",
    "show_last",
    "display",
    "format",
    "precision",
    "force_overlay",
];

/// `$Q`.
pub const CHAR_PARAMS: &[&str] = &[
    "series",
    "title",
    "char",
    "location",
    "color",
    "offset",
    "text",
    "textcolor",
    "editable",
    "size",
    "show_last",
    "display",
    "format",
    "precision",
    "force_overlay",
];

/// `WQ`.
pub const ARROW_PARAMS: &[&str] = &[
    "series",
    "title",
    "colorup",
    "colordown",
    "offset",
    "minheight",
    "maxheight",
    "editable",
    "show_last",
    "display",
    "format",
    "precision",
    "force_overlay",
];

/// `fX`.
pub const BAR_PARAMS: &[&str] = &[
    "open",
    "high",
    "low",
    "close",
    "title",
    "color",
    "editable",
    "show_last",
    "display",
    "format",
    "precision",
    "force_overlay",
];

/// `mX`.
pub const CANDLE_PARAMS: &[&str] = &[
    "open",
    "high",
    "low",
    "close",
    "title",
    "color",
    "wickcolor",
    "editable",
    "show_last",
    "bordercolor",
    "display",
    "format",
    "precision",
    "force_overlay",
];

/// `uE`.
pub const BGCOLOR_PARAMS: &[&str] = &[
    "color",
    "offset",
    "editable",
    "show_last",
    "title",
    "display",
    "force_overlay",
];

/// `KQ`.
pub const HLINE_PARAMS: &[&str] = &[
    "price",
    "title",
    "color",
    "linestyle",
    "linewidth",
    "editable",
    "display",
];

/// `QQ`, and `XQ` (no `show_last`) when the first plot is an `hline`.
pub const FILL_PARAMS: &[&str] = &[
    "plot1",
    "plot2",
    "color",
    "title",
    "editable",
    "show_last",
    "fillgaps",
    "display",
];
const HLINE_FILL_PARAMS: &[&str] = &[
    "plot1", "plot2", "color", "title", "editable", "fillgaps", "display",
];

/// `bz`.
pub const ALERT_PARAMS: &[&str] = &["condition", "title", "message"];

/// The types of `tX`, `rX`, `zQ`, `nX`, `hE`, `aX` and `oX` (one table: the
/// parameters they share have the same type).
fn output_type(name: &str) -> Option<ArgType> {
    Some(match name {
        "series" | "price" | "open" | "high" | "low" | "close" => ArgType::Series,
        "title" | "style" | "location" | "text" | "size" | "display" | "format" | "char"
        | "linestyle" => ArgType::Str,
        "color" | "textcolor" | "colorup" | "colordown" | "wickcolor" | "bordercolor" => {
            ArgType::Color
        }
        "offset" | "show_last" | "precision" | "minheight" | "maxheight" | "linewidth"
        | "histbase" => ArgType::Number,
        "editable" | "force_overlay" | "fillgaps" | "trackprice" | "join" => ArgType::Boolean,
        "plot1" | "plot2" => ArgType::Object,
        _ => return None,
    })
}

/// A plot handle (what `plot()` and `hline()` return).
fn handle(key: &str, hline: bool) -> Value {
    Value::Obj(Rc::new(RefCell::new(Object::Plot(PlotHandle {
        key: Rc::from(key),
        hline,
    }))))
}

/// `_resolvePlotKey(title, callsiteId)`: the title, unless another call
/// site already holds it (then title + id); the call-site id without a
/// title.
fn resolve_key(state: &State, title: &Value, id: &str) -> String {
    match title {
        // `if (e)`: a non-empty string.
        Value::Str(title) if !title.is_empty() => {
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

/// Pushes a point, creating the entry on the first call.
fn record(
    state: &mut State,
    key: String,
    title: Value,
    site: &CallSite,
    make: impl FnOnce() -> (PlotKind, Vec<(&'static str, Value)>),
    point: PlotPoint,
) {
    let entry = match state.plots.get_mut(&key) {
        Some(entry) => entry,
        None => {
            let (kind, options) = make();
            state.plots.insert(PlotEntry {
                key: key.clone(),
                title,
                callsite: Rc::clone(&site.id),
                kind,
                options,
                data: Vec::new(),
                plot1: None,
                plot2: None,
            })
        }
    };
    entry.data.push(point);
}

/// `plot.any(series, title, ...options, {__callsiteId})`: on the first call
/// creates the `context.plots` entry under `_resolvePlotKey(title, id)`
/// with that call's options, then pushes `{time, value, options: {color[,
/// offset]}}` for the bar; returns the entry.
pub fn plot(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let b = bind(
        &[PLOT_PARAMS],
        output_type,
        &site.params,
        args,
        Passing::Plain,
    );
    let title = bound_title(&b);
    let series = b.value("series");
    let key = resolve_key(state, &title, &site.id);
    let time = state.time();
    // `{color: "color" in a ? (typeof h == "string" ? h : undefined) : h || "#2962ff"}`
    let color = match b.get("color") {
        Some(Value::Str(s)) => Value::Str(s.clone()),
        Some(_) => Value::Undef,
        None => Value::str(DEFAULT_COLOR),
    };
    let options = match b.get("offset") {
        Some(offset) => PointOptions::ColorOffset(color, offset.clone()),
        None => PointOptions::Color(color),
    };
    record(
        state,
        key.clone(),
        title.clone(),
        site,
        || (PlotKind::Line, b.without(&["series", "title"])),
        PlotPoint {
            time,
            value: series,
            options,
        },
    );
    Ok(handle(&key, false))
}

fn bound_title(b: &Bound) -> Value {
    b.value("title")
}

/// `plotshape(...)` (`da.plotshape`): the plot's options are its first
/// call's; a point's are `{text, textcolor, color, offset, shape,
/// location, size}` when the value is truthy (or `location` is the string
/// `"absolute"`, which the constants never are: `location.absolute` is
/// `"Absolute"`), else `undefined`.
pub fn plotshape(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let b = bind(
        &[SHAPE_PARAMS],
        output_type,
        &site.params,
        args,
        Passing::Dollar,
    );
    let title = bound_title(&b);
    let others = b.without(&["series", "title"]);
    let o = |name: &str| {
        others
            .iter()
            .find(|(n, _)| *n == name)
            .map_or(Value::Undef, |(_, v)| v.clone())
    };
    let key = resolve_key(state, &title, &site.id);
    let value = b.value("series");
    let absolute = matches!(o("location"), Value::Str(s) if s.as_str() == "absolute");
    let options = if absolute || value.truthy() {
        PointOptions::Fields(Box::new([
            ("text", o("text")),
            ("textcolor", o("textcolor")),
            ("color", o("color")),
            ("offset", o("offset")),
            ("shape", o("style")),
            ("location", o("location")),
            ("size", o("size")),
        ]))
    } else {
        PointOptions::Undefined
    };
    let time = state.time();
    let shape = o("style");
    record(
        state,
        key,
        title.clone(),
        site,
        || {
            let mut options: Vec<(&'static str, Value)> =
                others.into_iter().filter(|(n, _)| *n != "style").collect();
            options.push(("shape", shape));
            (PlotKind::Shape, options)
        },
        PlotPoint {
            time,
            value,
            options,
        },
    );
    Ok(Value::Undef)
}

/// `plotchar(...)`: every point's options are `{char, color, textcolor,
/// location, size, offset}` (no `text`: the plot's first call fixes it).
pub fn plotchar(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let b = bind(
        &[CHAR_PARAMS],
        output_type,
        &site.params,
        args,
        Passing::Dollar,
    );
    let title = bound_title(&b);
    let others = b.without(&["series", "title"]);
    let o = |name: &str| {
        others
            .iter()
            .find(|(n, _)| *n == name)
            .map_or(Value::Undef, |(_, v)| v.clone())
    };
    let key = resolve_key(state, &title, &site.id);
    let options = PointOptions::Fields(Box::new([
        ("char", o("char")),
        ("color", o("color")),
        ("textcolor", o("textcolor")),
        ("location", o("location")),
        ("size", o("size")),
        ("offset", o("offset")),
    ]));
    let time = state.time();
    record(
        state,
        key,
        title.clone(),
        site,
        || (PlotKind::Char, others),
        PlotPoint {
            time,
            value: b.value("series"),
            options,
        },
    );
    Ok(Value::Undef)
}

/// `plotarrow(...)`: a point of a number that is not NaN or 0 has
/// `{text, textcolor, color, offset, shape, location, height}` by its sign.
pub fn plotarrow(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let b = bind(
        &[ARROW_PARAMS],
        output_type,
        &site.params,
        args,
        Passing::Dollar,
    );
    let title = bound_title(&b);
    let value = b.value("series");
    let others = b.without(&["series", "title"]);
    let o = |name: &str| {
        others
            .iter()
            .find(|(n, _)| *n == name)
            .map_or(Value::Undef, |(_, v)| v.clone())
    };
    let key = resolve_key(state, &title, &site.id);
    let options = match value {
        Value::Num(n) if !n.is_nan() && n != 0.0 => {
            let up = n > 0.0;
            PointOptions::Fields(Box::new([
                ("text", Value::Undef),
                ("textcolor", Value::Undef),
                ("color", o(if up { "colorup" } else { "colordown" })),
                ("offset", o("offset")),
                (
                    "shape",
                    Value::str(if up {
                        "shape_arrow_up"
                    } else {
                        "shape_arrow_down"
                    }),
                ),
                (
                    "location",
                    Value::str(if up { "BelowBar" } else { "AboveBar" }),
                ),
                ("height", o("maxheight")),
            ]))
        }
        _ => PointOptions::Undefined,
    };
    let time = state.time();
    record(
        state,
        key,
        title.clone(),
        site,
        || (PlotKind::Arrow, others),
        PlotPoint {
            time,
            value,
            options,
        },
    );
    Ok(Value::Undef)
}

/// `plotbar(...)`: the point's value is `[open, high, low, close]` (na for one
/// that did not bind), its options the colour.
pub fn plotbar(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    candles(state, site, args, PlotKind::Bars, BAR_PARAMS, &["color"])
}

/// `plotcandle(...)`: the same with the colours of the wick and the border.
pub fn plotcandle(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let colors = &["color", "wickcolor", "bordercolor"];
    candles(state, site, args, PlotKind::Candles, CANDLE_PARAMS, colors)
}

fn candles(
    state: &mut State,
    site: &CallSite,
    args: &[Value],
    kind: PlotKind,
    params: &'static [&'static str],
    colors: &[&'static str],
) -> Result<Value, RunError> {
    let b = bind(&[params], output_type, &site.params, args, Passing::Dollar);
    let title = bound_title(&b);
    let prices = ["open", "high", "low", "close"];
    let candle = prices.map(|n| b.get(n).cloned().unwrap_or(Value::NA));
    let options = colors.iter().map(|n| (*n, b.value(n))).collect();
    let key = resolve_key(state, &title, &site.id);
    let time = state.time();
    record(
        state,
        key,
        title,
        site,
        || {
            let others = b.without(&["open", "high", "low", "close", "title"]);
            (kind, others)
        },
        PlotPoint {
            time,
            value: Value::tuple(candle.to_vec()),
            options: PointOptions::Fields(options),
        },
    );
    Ok(Value::Undef)
}

/// `bgcolor(...)`: the point's value is `color && color !== "na" &&
/// color.toString() !== "NaN"`, its options `{color}`.
pub fn bgcolor(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    colored(state, site, args, PlotKind::Background)
}

/// `barcolor(...)`: the same record, of another style.
pub fn barcolor(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    colored(state, site, args, PlotKind::Bar)
}

fn colored(
    state: &mut State,
    site: &CallSite,
    args: &[Value],
    kind: PlotKind,
) -> Result<Value, RunError> {
    let b = bind(
        &[BGCOLOR_PARAMS],
        output_type,
        &site.params,
        args,
        Passing::Dollar,
    );
    let title = bound_title(&b);
    let others = b.without(&["title"]);
    let color = others
        .iter()
        .find(|(n, _)| *n == "color")
        .map_or(Value::Undef, |(_, v)| v.clone());
    let value = if !color.truthy() {
        color.clone()
    } else if matches!(&color, Value::Str(s) if s.as_str() == "na") {
        Value::Bool(false)
    } else {
        Value::Bool(color.to_js_string().as_str() != "NaN")
    };
    let key = resolve_key(state, &title, &site.id);
    let time = state.time();
    record(
        state,
        key,
        title.clone(),
        site,
        || (kind, others),
        PlotPoint {
            time,
            value,
            options: PointOptions::Color(color),
        },
    );
    Ok(Value::Undef)
}

/// `hline(...)` (`Sm.any`): `plot.any(price, {title, color, linestyle,
/// linewidth, editable, display, style: "hline"})`, every option present;
/// returns the plot.
pub fn hline(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let b = bind(
        &[HLINE_PARAMS],
        output_type,
        &site.params,
        args,
        Passing::Plain,
    );
    let title = bound_title(&b);
    let price = b.value("price");
    // `plot.any`'s binder: the price is its series.
    let series = match &price {
        Value::Null | Value::Tuple(_) | Value::Obj(_) | Value::Undef => Value::Undef,
        v => v.clone(),
    };
    let options: Vec<(&'static str, Value)> =
        ["color", "linestyle", "linewidth", "editable", "display"]
            .into_iter()
            .map(|n| (n, b.value(n)))
            .collect();
    let color = match b.value("color") {
        Value::Str(s) => Value::Str(s),
        _ => Value::Undef,
    };
    let key = resolve_key(state, &title, &site.id);
    let time = state.time();
    record(
        state,
        key.clone(),
        title.clone(),
        site,
        || (PlotKind::Hline, options),
        PlotPoint {
            time,
            value: series,
            options: PointOptions::Color(color),
        },
    );
    Ok(handle(&key, true))
}

fn handle_of(v: &Value) -> Option<PlotHandle> {
    match v {
        Value::Obj(o) => match &*o.borrow() {
            Object::Plot(h) => Some(h.clone()),
            _ => None,
        },
        _ => None,
    }
}

/// `fill(plot1, plot2, ...)` without gradient (`Tm.any`): the key is the
/// title or `"fill"`, or the call-site id when another site holds it; the
/// entry keeps the two plots' keys; each point is `{value: null, options:
/// {color}}`.
pub fn fill(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let first = site
        .params
        .iter()
        .zip(args)
        .find(|(n, _)| **n == "plot1")
        .or_else(|| site.params.iter().zip(args).find(|(n, _)| n.is_empty()))
        .map(|(_, v)| v.clone())
        .unwrap_or(Value::Undef);
    let signature = if handle_of(&first).is_some_and(|h| h.hline) {
        HLINE_FILL_PARAMS
    } else {
        FILL_PARAMS
    };
    let b = bind(
        &[signature],
        output_type,
        &site.params,
        args,
        Passing::Plain,
    );
    let title = b.value("title");
    let mut key = match &title {
        Value::Str(s) if !s.is_empty() => s.as_str().to_string(),
        _ => "fill".to_string(),
    };
    if let Some(existing) = state.plots.get(&key) {
        if !site.id.is_empty() && existing.callsite != site.id {
            key = site.id.to_string();
        }
    }
    let color = b.value("color");
    let time = state.time();
    if state.plots.get(&key).is_none() {
        let p1: Option<Rc<str>> = handle_of(&b.value("plot1")).map(|h| h.key);
        let p2: Option<Rc<str>> = handle_of(&b.value("plot2")).map(|h| h.key);
        let options = vec![
            ("color", color.clone()),
            ("editable", b.value("editable")),
            ("show_last", b.value("show_last")),
            ("fillgaps", b.value("fillgaps")),
            ("display", b.value("display")),
        ];
        // `title: u || "Fill"`.
        let shown = match &title {
            Value::Str(s) if !s.is_empty() => s.clone(),
            _ => JsStr::from("Fill"),
        };
        state.plots.insert(PlotEntry {
            key: key.clone(),
            title: Value::Str(shown),
            callsite: Rc::clone(&site.id),
            kind: PlotKind::Fill,
            options,
            data: Vec::new(),
            plot1: p1,
            plot2: p2,
        });
    }
    if let Some(entry) = state.plots.get_mut(&key) {
        entry.data.push(PlotPoint {
            time,
            value: Value::Null,
            options: PointOptions::Color(color),
        });
    }
    Ok(Value::Undef)
}

/// `ZQ`.
pub const GRADIENT_PARAMS: &[&str] = &[
    "plot1",
    "plot2",
    "top_value",
    "bottom_value",
    "top_color",
    "bottom_color",
    "title",
    "display",
    "fillgaps",
    "editable",
];

/// `JQ`.
fn gradient_type(name: &str) -> Option<ArgType> {
    Some(match name {
        "top_value" | "bottom_value" => ArgType::Number,
        "top_color" | "bottom_color" => ArgType::Color,
        _ => return output_type(name),
    })
}

/// `fill(plot1, plot2, top_value, bottom_value, top_color, bottom_color,
/// ...)`: each point keeps the two values and colours.
pub fn fill_gradient(
    state: &mut State,
    site: &CallSite,
    args: &[Value],
) -> Result<Value, RunError> {
    let b = bind(
        &[GRADIENT_PARAMS],
        gradient_type,
        &site.params,
        args,
        Passing::Plain,
    );
    let title = match b.value("title") {
        Value::Str(s) if !s.is_empty() => Some(s),
        _ => None,
    };
    let mut key = title.as_ref().map_or("fill", |t| t.as_str()).to_string();
    if let Some(existing) = state.plots.get(&key) {
        if !site.id.is_empty() && existing.callsite != site.id {
            key = site.id.to_string();
        }
    }
    let time = state.time();
    if state.plots.get(&key).is_none() {
        state.plots.insert(PlotEntry {
            key: key.clone(),
            title: Value::Str(title.unwrap_or_else(|| JsStr::from("Fill"))),
            callsite: Rc::clone(&site.id),
            kind: PlotKind::Fill,
            options: vec![
                ("editable", b.value("editable")),
                ("fillgaps", b.value("fillgaps")),
                ("display", b.value("display")),
                ("gradient", Value::Bool(true)),
            ],
            data: Vec::new(),
            plot1: handle_of(&b.value("plot1")).map(|h| h.key),
            plot2: handle_of(&b.value("plot2")).map(|h| h.key),
        });
    }
    if let Some(entry) = state.plots.get_mut(&key) {
        let part = |name: &'static str| (name, b.value(name));
        entry.data.push(PlotPoint {
            time,
            value: Value::Null,
            options: PointOptions::Fields(Box::new([
                part("top_value"),
                part("bottom_value"),
                part("top_color"),
                part("bottom_color"),
            ])),
        });
    }
    Ok(Value::Undef)
}

/// `alertcondition(condition, title, message)`: `stockAlertCondition(
/// "alertcondition_k", title || "", condition, bar)`, `k` counting the
/// calls of the bar; it tells of one that holds on a bar still forming.
pub fn alertcondition(
    state: &mut State,
    site: &CallSite,
    args: &[Value],
) -> Result<Value, RunError> {
    // `ae(args, bz)`: the positional arguments, then the named ones by
    // their index.
    let mut a = [Value::Undef, Value::Undef, Value::Undef];
    let mut position = 0;
    for (name, v) in site.params.iter().zip(args) {
        if name.is_empty() {
            if position < 3 {
                a[position] = v.clone();
            }
            position += 1;
        } else if let Some(i) = ALERT_PARAMS.iter().position(|p| p == name) {
            a[i] = v.clone();
        }
    }
    let title = if a[1].truthy() {
        a[1].clone()
    } else {
        Value::str("")
    };
    let id = format!("alertcondition_{}", state.alerts.counter);
    state.alerts.counter += 1;
    let bar = state.idx;
    let text = |v: &Value| match v.truthy() {
        true => v.to_js_string().as_str().to_string(),
        false => String::new(),
    };
    let told = a[0].truthy()
        && state.bars.forming(bar)
        && !state
            .alerts
            .fired
            .iter()
            .any(|f| f.id == id && f.bar == bar);
    if told {
        state.fire(id.clone(), text(&a[2]), Some(title.clone()), None);
    }
    state.alerts.record(id, title, &a[0], bar);
    Ok(Value::Undef)
}
