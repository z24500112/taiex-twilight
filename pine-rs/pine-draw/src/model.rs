// SPDX-License-Identifier: AGPL-3.0-only

//! The chart model the host reads (DESIGN.md §1.12): vela-pinets'
//! `pineCtxToModel`/`toScene`/`toSeries` as patched by
//! `web/pine-worker-build.ts` (`bv`, `G8`, `zoe`, `cv`, `Qoe`, `rle`,
//! `Doe`, `ele`, `tle`, `Joe` of the bundle), for the outputs this engine
//! produces: `plot` lines, `plotshape`/`plotchar`/`plotarrow` markers and
//! their value series, `bgcolor` backgrounds, `hline` price lines, `fill`s
//! and `label.new` labels (M2 phase 7).

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_vm::ir::{Declaration, InputMeta, Setting};
use pine_vm::object::{Cell, Label, ObjRef, Object, Table};
use pine_vm::outputs::Drawings;
use pine_vm::plots::{PlotEntry, PlotKind, PlotPoint, PlotStore};
use pine_vm::value::{is_js_space, js_trim};
use pine_vm::Value;

use crate::json::{Json, Point};
use crate::plot::DEFAULT_COLOR;

/// A title as the host shows it: `Indicator` without one, `Study` for a
/// blank one.
fn shown_title(title: Option<&str>) -> String {
    match title {
        None => "Indicator".to_string(),
        Some(t) if js_trim(t).is_empty() => "Study".to_string(),
        Some(t) => t.to_string(),
    }
}

/// `uv(value ?? defval, type)`.
fn setting(decl: &Declaration, key: &str, kind: &str, defval: Json) -> Json {
    let given = match decl.setting(key) {
        None | Some(Setting::Undef | Setting::Null) => return defval,
        Some(given) => given,
    };
    match kind {
        "bool" => Json::Bool(match given {
            Setting::Bool(b) => *b,
            Setting::Num(n) => *n != 0.0 && !n.is_nan(),
            Setting::Str(s) => !s.is_empty(),
            _ => true,
        }),
        "int" | "float" => Json::Num(match given {
            Setting::Num(n) => *n,
            Setting::Bool(b) => f64::from(u8::from(*b)),
            Setting::Str(s) => {
                let n = pine_vm::value::string_to_number(s);
                if n.is_nan() {
                    0.0
                } else {
                    n
                }
            }
            _ => 0.0,
        }),
        _ => Json::Str(setting_text(given)),
    }
}

/// `String(value)`.
fn setting_text(value: &Setting) -> String {
    match value {
        Setting::Undef => "undefined".into(),
        Setting::Null => "null".into(),
        Setting::Bool(b) => b.to_string(),
        Setting::Num(n) => pine_vm::value::number_to_string(*n),
        Setting::Str(s) => s.clone(),
        Setting::List(items) => items
            .iter()
            .map(|i| match i {
                Setting::Undef | Setting::Null => String::new(),
                other => setting_text(other),
            })
            .collect::<Vec<_>>()
            .join(","),
    }
}

/// The values of the settings dialog as the host gave them, by key.
#[derive(Debug, Default, Clone)]
pub struct Dialog {
    pub inputs: Vec<(String, Value)>,
    pub props: Vec<(String, Value)>,
}

impl Dialog {
    fn prop(&self, key: &str) -> Option<&Value> {
        let found = self.props.iter().find(|(k, _)| k == key);
        found.map(|(_, v)| v)
    }

    /// What the settings are in the place of the declaration's (`ind.prop[name] =
    /// value`): one the dialog does not list, or of a value it refuses, is as it was
    /// declared.
    pub fn settings(&self, decl: &Declaration) -> Vec<(String, Value)> {
        let listed = props(decl);
        let taken =
            |(key, value): &&(String, Value)| listed.iter().any(|p| p.key == key && p.takes(value));
        self.props.iter().filter(taken).cloned().collect()
    }
}

/// `{...defaults, ...given}`.
fn with_given(mut values: Json, given: &[(String, Value)]) -> Json {
    for (key, value) in given {
        values.set(key, Json::from(value));
    }
    values
}

/// The settings the dialog lists (`propsFor` with the site's Chinese
/// titles), with the declaration's values as defaults.
pub fn props(decl: &Declaration) -> Vec<Prop> {
    let int = |key, title, defval: f64, min: f64, max: f64| Prop {
        key,
        title,
        kind: "int",
        defval: setting(decl, key, "int", Json::Num(defval)),
        min: Some(min),
        max: Some(max),
        options: None,
    };
    let boolean = |key, title, defval: bool| Prop {
        key,
        title,
        kind: "bool",
        defval: setting(decl, key, "bool", Json::Bool(defval)),
        min: None,
        max: None,
        options: None,
    };
    let string = |key, title, defval: &str, options: &'static [&'static str]| Prop {
        key,
        title,
        kind: "string",
        defval: setting(decl, key, "string", Json::Str(defval.to_string())),
        min: None,
        max: None,
        options: Some(options),
    };
    let mut props = vec![
        boolean("overlay", "疊加於主圖", false),
        string(
            "format",
            "格式",
            "inherit",
            &["inherit", "price", "volume", "percent", "mintick"],
        ),
        int("precision", "精確度", 10.0, 0.0, 16.0),
        string("scale", "價格座標", "right", &["right", "left", "none"]),
        int("max_bars_back", "最大回溯 K 棒數", 0.0, 0.0, 5000.0),
        boolean("explicit_plot_zorder", "依程式順序繪圖", false),
        int("max_lines_count", "線條上限", 50.0, 1.0, 500.0),
        int("max_labels_count", "標籤上限", 50.0, 1.0, 500.0),
        int("max_boxes_count", "方框上限", 50.0, 1.0, 500.0),
        int("max_polylines_count", "多段線上限", 50.0, 1.0, 100.0),
        boolean("dynamic_requests", "動態資料請求", true),
        boolean("behind_chart", "繪於主圖之後", true),
    ];
    if !decl.strategy {
        return props;
    }
    let from_zero = |key, title, defval| Prop {
        max: None,
        ..int(key, title, defval, 0.0, 0.0)
    };
    let float = |key, title, defval: f64, min: Option<f64>, max: Option<f64>| Prop {
        key,
        title,
        kind: "float",
        defval: setting(decl, key, "float", Json::Num(defval)),
        min,
        max,
        options: None,
    };
    let zero = Some(0.0);
    let sizes = &["fixed", "cash_per_order", "percent_of_equity"];
    let fees = &["percent", "cash_per_contract", "cash_per_order"];
    props.extend([
        from_zero("pyramiding", "金字塔加碼次數", 0.0),
        boolean("calc_on_order_fills", "成交後重新計算", false),
        boolean("calc_on_every_tick", "每次價格變動重新計算", false),
        from_zero("backtest_fill_limits_assumption", "限價單驗證跳動點", 0.0),
        string("default_qty_type", "訂單大小類型", "fixed", sizes),
        float("default_qty_value", "訂單大小", 1.0, zero, None),
        float("initial_capital", "初始資金", 1e6, zero, None),
        string("currency", "基準貨幣", "USD", CURRENCIES),
        from_zero("slippage", "滑價", 0.0),
        string("commission_type", "手續費類型", "percent", fees),
        float("commission_value", "手續費", 0.0, zero, None),
        boolean("process_orders_on_close", "於 K 棒收盤時成交", false),
        string("close_entries_rule", "平倉規則", "FIFO", &["FIFO", "ANY"]),
        float("margin_long", "多單保證金", 100.0, zero, Some(100.0)),
        float("margin_short", "空單保證金", 100.0, zero, Some(100.0)),
        float("risk_free_rate", "無風險利率", 2.0, None, None),
        boolean("use_bar_magnifier", "使用 K 棒放大鏡", false),
        boolean("fill_orders_on_standard_ohlc", "以標準 OHLC 成交", false),
    ]);
    props
}

/// The account's currencies a strategy may choose.
const CURRENCIES: &[&str] = &[
    "AED", "ARS", "AUD", "BDT", "BHD", "BRL", "BTC", "CAD", "CHF", "CLP", "CNY", "COP", "CZK",
    "DKK", "EGP", "ETH", "EUR", "GBP", "HKD", "HUF", "IDR", "ILS", "INR", "ISK", "JPY", "KES",
    "KRW", "KWD", "LKR", "MAD", "MXN", "MYR", "NGN", "NOK", "NONE", "NZD", "PEN", "PHP", "PKR",
    "PLN", "QAR", "RON", "RSD", "RUB", "SAR", "SEK", "SGD", "THB", "TND", "TRY", "TWD", "USD",
    "USDT", "VES", "VND", "ZAR",
];

pub struct Prop {
    pub key: &'static str,
    pub title: &'static str,
    pub kind: &'static str,
    pub defval: Json,
    pub min: Option<f64>,
    pub max: Option<f64>,
    pub options: Option<&'static [&'static str]>,
}

impl Prop {
    /// `lT` of the bundle.
    fn takes(&self, value: &Value) -> bool {
        match (self.kind, value) {
            ("bool", Value::Bool(_)) => true,
            ("int" | "float", Value::Num(n)) => {
                n.is_finite()
                    && (self.kind == "float" || n.fract() == 0.0)
                    && self.min.is_none_or(|min| *n >= min)
                    && self.max.is_none_or(|max| *n <= max)
            }
            ("string", Value::Str(s)) => self.options.is_none_or(|list| list.contains(&s.as_str())),
            _ => false,
        }
    }

    fn json(&self) -> Json {
        let mut j = Json::obj()
            .with("key", self.key)
            .with("title", self.title)
            .with("type", self.kind)
            .with("defval", self.defval.clone());
        if let Some(min) = self.min {
            j.push("min", min);
        }
        if let Some(max) = self.max {
            j.push("max", max);
        }
        if let Some(options) = self.options {
            j.push(
                "options",
                options.iter().map(|o| Json::from(*o)).collect::<Vec<_>>(),
            );
        }
        j
    }
}

fn props_json(decl: &Declaration) -> (Json, Json) {
    let props = props(decl);
    let list = Json::Arr(props.iter().map(Prop::json).collect());
    let mut values = Json::obj();
    for p in &props {
        values.push(p.key, p.defval.clone());
    }
    (list, values)
}

fn setting_json(value: &Setting) -> Json {
    match value {
        Setting::Undef => Json::Undef,
        Setting::Null => Json::Null,
        Setting::Bool(b) => Json::Bool(*b),
        Setting::Num(n) => Json::Num(*n),
        Setting::Str(s) => Json::Str(s.clone()),
        Setting::List(items) => Json::Arr(items.iter().map(setting_json).collect()),
    }
}

/// The dialog's inputs, and their values by key (`z8`).
/// The inputs' metadata and values; `activity`: the `active` the run gave
/// some of them.
fn inputs_json(inputs: &[InputMeta], activity: &[(String, bool)]) -> (Json, Json) {
    let mut values = Json::obj();
    let list = inputs
        .iter()
        .map(|i| {
            values.push(&i.key, setting_json(&i.defval));
            let mut j = Json::obj()
                .with("key", i.key.as_str())
                .with("title", i.title.as_str())
                .with("type", i.kind)
                .with("defval", setting_json(&i.defval));
            if let Some((id, active)) = &i.active {
                j.push("pineActiveId", id.as_str());
                let ran = activity.iter().find(|(n, _)| n == id).map(|(_, a)| *a);
                j.push("pineActive", ran.unwrap_or(*active));
            }
            if let Some(display) = i.display {
                j.push("pineDisplay", display);
            }
            for (key, v) in [("min", i.min), ("max", i.max), ("step", i.step)] {
                if let Some(v) = v {
                    j.push(key, v);
                }
            }
            if let Some(options) = &i.options {
                j.push(
                    "options",
                    options
                        .iter()
                        .map(|o| Json::from(o.as_str()))
                        .collect::<Vec<_>>(),
                );
            }
            for (key, v) in [
                ("group", &i.group),
                ("inline", &i.inline),
                ("tooltip", &i.tooltip),
            ] {
                if let Some(v) = v {
                    j.push(key, v.as_str());
                }
            }
            j
        })
        .collect();
    (Json::Arr(list), values)
}

/// `declaredOverlay`: a boolean setting (the default is one).
fn declared_overlay(decl: &Declaration) -> Option<bool> {
    match decl.setting("overlay") {
        None => Some(false),
        Some(Setting::Bool(b)) => Some(*b),
        Some(_) => None,
    }
}

/// The worker's answer to `prepare`: `{language, inputs, props, meta,
/// reactsToViewport, token: null}`.
pub fn prepare_reply(decl: &Declaration) -> Json {
    let (props, _) = props_json(decl);
    let (inputs, _) = inputs_json(&decl.inputs, &[]);
    let meta = Json::obj()
        .with("title", shown_title(decl.written_title.as_deref()))
        .with(
            "overlay",
            declared_overlay(decl).unwrap_or(decl.written_overlay),
        );
    Json::obj()
        .with("language", "pine")
        .with("inputs", inputs)
        .with("props", props)
        .with("meta", meta)
        .with("reactsToViewport", decl.visible_range)
        .with("token", Json::Null)
}

/// A plot as `normalizeContext` (`G8`) hands it to the scene: its data
/// de-duplicated by time (`dedupeByTime`, the last point of a time kept),
/// its options with the last point's `offset` when that one has one.
struct Plot<'a> {
    entry: &'a PlotEntry,
    data: Vec<&'a PlotPoint>,
    tail_offset: Option<&'a Value>,
}

impl<'a> Plot<'a> {
    fn new(entry: &'a PlotEntry) -> Plot<'a> {
        let tail_offset = entry
            .data
            .last()
            .and_then(|p| p.options.get("offset"))
            .filter(|v| !matches!(v, Value::Undef));
        Plot {
            entry,
            data: dedupe_by_time(entry),
            tail_offset,
        }
    }

    /// `plot.options[name]`.
    fn option(&self, name: &str) -> Option<&'a Value> {
        if name == "offset" {
            if let Some(v) = self.tail_offset {
                return Some(v);
            }
        }
        self.entry.option(name)
    }

    fn style(&self) -> Option<&'a str> {
        self.entry.style()
    }

    fn key(&self) -> &'a str {
        &self.entry.key
    }

    /// `plot.title ?? plot.key`.
    fn title(&self) -> String {
        match &self.entry.title {
            Value::Str(t) => t.as_str().to_string(),
            _ => self.entry.key.clone(),
        }
    }

    /// `"char" in`-like test of `plot.options.char !== undefined`.
    fn has_char(&self) -> bool {
        self.option("char")
            .is_some_and(|v| !matches!(v, Value::Undef))
    }
}

/// A point's options, or the plot's when it has none (`p.options ??
/// t.options` of `rle`).
enum Opts<'a, 'b> {
    Point(&'a pine_vm::plots::PointOptions),
    Plot(&'b Plot<'a>),
}

impl<'a> Opts<'a, '_> {
    fn get(&self, name: &str) -> Option<&Value> {
        match self {
            Opts::Point(o) => o.get(name),
            Opts::Plot(p) => p.option(name),
        }
    }
}

/// `tt(v)`: a string, else nothing.
fn tt(v: Option<&Value>) -> Option<&str> {
    match v {
        Some(Value::Str(s)) => Some(s.as_str()),
        _ => None,
    }
}

/// `Er(v)`: a finite number, else nothing.
fn er(v: Option<&Value>) -> Option<f64> {
    match v {
        Some(Value::Num(n)) if n.is_finite() => Some(*n),
        _ => None,
    }
}

/// `or(c)` of any value: a visible colour string, trimmed.
pub(crate) fn or(v: Option<&Value>) -> Option<String> {
    match v {
        Some(Value::Str(s)) if visible_color(s.as_str()) => Some(js_trim(s.as_str()).to_string()),
        _ => None,
    }
}

/// `mv(c)` of any value.
fn mv(v: Option<&Value>) -> bool {
    matches!(v, Some(Value::Str(s)) if visible_color(s.as_str()))
}

/// The surfaces of a plot's `display` (`rR`, with the site's
/// `pine_screener` and `~` tokens).
#[derive(Clone, Copy)]
struct Display {
    pane: bool,
    price_scale: bool,
    legend: bool,
    data_window: bool,
}

const DISPLAY_ALL: Display = Display {
    pane: true,
    price_scale: true,
    legend: true,
    data_window: true,
};

fn parse_display(v: Option<&Value>) -> Display {
    let Some(Value::Str(s)) = v else {
        return DISPLAY_ALL;
    };
    let bytes = s.as_str().as_bytes();
    let mut out = Display {
        pane: false,
        price_scale: false,
        legend: false,
        data_window: false,
    };
    const TOKENS: &[&str] = &[
        "all",
        "none",
        "pane",
        "data_window",
        "status_line",
        "price_scale",
        "pine_screener",
        "~",
    ];
    let mut r = 0;
    while r < bytes.len() {
        let Some(token) = TOKENS.iter().find(|t| bytes[r..].starts_with(t.as_bytes())) else {
            return DISPLAY_ALL;
        };
        match *token {
            "all" => return DISPLAY_ALL,
            "pane" => out.pane = true,
            "data_window" => out.data_window = true,
            "status_line" => out.legend = true,
            "price_scale" => out.price_scale = true,
            _ => {}
        }
        r += token.len();
    }
    out
}

impl Display {
    fn json(self) -> Json {
        Json::obj()
            .with("pane", self.pane)
            .with("priceScale", self.price_scale)
            .with("legend", self.legend)
            .with("dataWindow", self.data_window)
    }
}

/// `Id(length, show_last)`: the first index `show_last` keeps.
fn show_last_start(len: usize, show_last: Option<f64>) -> usize {
    match show_last {
        Some(n) if n > 0.0 => {
            let start = len as f64 - n.floor();
            if start > 0.0 {
                start as usize
            } else {
                0
            }
        }
        _ => 0,
    }
}

/// `nR` (`inferIntervalMs`): the upper median of the positive gaps.
fn infer_interval(times: &[f64]) -> f64 {
    let mut diffs: Vec<f64> = times
        .windows(2)
        .map(|w| w[1] - w[0])
        .filter(|d| *d > 0.0)
        .collect();
    if diffs.is_empty() {
        return 0.0;
    }
    diffs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    diffs[diffs.len() >> 1]
}

/// `iR` (`slotTime`).
fn slot_time(times: &[f64], i: i64, interval: f64) -> f64 {
    if i < 0 {
        return times[0] + i as f64 * interval;
    }
    let last = times.len() - 1;
    let i = i as usize;
    if i <= last {
        times[i]
    } else {
        times[last] + (i - last) as f64 * interval
    }
}

/// `stockPinePlotNumber`: a number below 1e100 in magnitude, else null.
fn plot_number(v: &Value) -> Option<f64> {
    match v {
        Value::Num(n) if n.abs() < 1e100 => Some(*n),
        _ => None,
    }
}

/// `Qoe` (`toPoints` as patched): booleans of a shape or char plot are
/// 0/1; a point without a visible colour of a plot that has one is
/// `#00000000`.
fn to_points(plot: &Plot) -> Vec<Point> {
    let markers = matches!(plot.style(), Some("shape" | "char")) || plot.has_char();
    let any_visible = plot.data.iter().any(|p| mv(p.options.get("color")));
    let invisible: Option<Rc<str>> = any_visible.then(|| Rc::from(INVISIBLE_COLOR));
    // Most points have the colour of the one before.
    let mut last: Option<(&Value, Option<Rc<str>>)> = None;
    plot.data
        .iter()
        .map(|p| {
            let value = match (&p.value, markers) {
                (Value::Bool(b), true) => Some(if *b { 1.0 } else { 0.0 }),
                (v, _) => plot_number(v),
            };
            let color = match (p.options.get("color"), &last) {
                (Some(Value::Str(own)), Some((Value::Str(before), color)))
                    if own.as_str() == before.as_str() =>
                {
                    color.clone()
                }
                (own, _) => {
                    let color = or(own).map(Rc::from).or_else(|| invisible.clone());
                    last = own.map(|own| (own, color.clone()));
                    color
                }
            };
            Point {
                time: p.time,
                value,
                color,
            }
        })
        .collect()
}

const INVISIBLE_COLOR: &str = "#00000000";

/// `Goe` (`applyShowLast`).
fn apply_show_last(points: Vec<Point>, show_last: Option<f64>, connected: bool) -> Vec<Point> {
    let mut first = show_last_start(points.len(), show_last) as i64;
    if connected {
        first -= 1;
    }
    if first <= 0 {
        return points;
    }
    points
        .into_iter()
        .enumerate()
        .map(|(i, mut p)| {
            if (i as i64) < first {
                p.value = None;
            }
            p
        })
        .collect()
}

/// `Xoe` (`applyOffset`), the points past the last bar where `future` has the
/// first, second, … candle after it (`placeFuturePlots`).
fn apply_offset(
    points: Vec<Point>,
    offset: Option<f64>,
    future: &dyn Fn(usize) -> f64,
) -> Vec<Point> {
    let r = offset.map_or(0.0, f64::trunc);
    if r == 0.0 || r.is_nan() || points.is_empty() {
        return points;
    }
    let r = r as i64;
    let times: Vec<f64> = points.iter().map(|p| p.time).collect();
    let interval = infer_interval(&times);
    let len = points.len() as i64 + r.max(0);
    (0..len)
        .map(|slot| {
            let time = match slot - points.len() as i64 {
                past if past >= 0 => future(past as usize + 1),
                _ => slot_time(&times, slot, interval),
            };
            let src = slot - r;
            match (src >= 0).then(|| points.get(src as usize)).flatten() {
                Some(p) => Point { time, ..p.clone() },
                None => Point {
                    time,
                    value: None,
                    color: None,
                },
            }
        })
        .collect()
}

/// `sR` (`representativeColor`): the first point's non-empty string
/// colour, else the plot's `color` option.
fn representative_color(plot: &Plot) -> Option<String> {
    for p in &plot.data {
        if let Some(Value::Str(s)) = p.options.get("color") {
            if !s.is_empty() {
                return Some(s.as_str().to_string());
            }
        }
    }
    tt(plot.option("color")).map(str::to_string)
}

/// `aR` (`asLineStyle`).
fn line_style(v: Option<&Value>) -> Option<&'static str> {
    let s = tt(v)?;
    let s = ["hline.style_", "plot.linestyle_", "linestyle_", "style_"]
        .iter()
        .find_map(|p| s.strip_prefix(p))
        .unwrap_or(s);
    match s {
        "solid" => Some("solid"),
        "dashed" => Some("dashed"),
        "dotted" => Some("dotted"),
        _ => None,
    }
}

/// The plots `cv` registers with `stockScreenerPlot(id, title, display)`.
pub struct ScreenerPlot {
    pub id: String,
    pub title: String,
    pub display: Value,
}

/// `Soe(style)`: the kind of a `plot()`'s series.
fn series_kind(style: Option<&str>) -> &'static str {
    match style.unwrap_or("") {
        "style_area" | "style_areabr" => "area",
        "style_stepline" | "style_steplinebr" | "style_stepline_diamond" => "step",
        "style_histogram" => "histogram",
        "style_columns" => "columns",
        "style_circles" => "circles",
        "style_cross" => "cross",
        _ => "line",
    }
}

/// `Yoe` (`trackprice`): a dotted line at the last finite value.
fn tracked_price(plot: &Plot, title: &str, instance_id: &str, ids: &mut Ids) -> Option<Json> {
    if !matches!(plot.option("trackprice"), Some(Value::Bool(true))) {
        return None;
    }
    let (price, point) = plot.data.iter().rev().find_map(|p| match p.value {
        Value::Num(n) if n.is_finite() => Some((n, p)),
        _ => None,
    })?;
    let mut j = Json::obj()
        .with("id", ids.next(instance_id, "hline", title))
        .with("paneId", "unrouted")
        .with("price", price);
    let color = or(point.options.get("color"))
        .or_else(|| representative_color(plot).and_then(|c| or(Some(&Value::str(&c)))));
    if let Some(c) = color {
        j.push("color", c);
    }
    j.push("lineStyle", "dotted");
    if let Some(w) = er(plot.option("linewidth")) {
        j.push("width", w);
    }
    j.push("title", title);
    Some(j)
}

/// `cv(kind, plot, id, title)` (`toSeries`).
fn series(
    plot: &Plot,
    kind: &str,
    id: String,
    title: &str,
    screener: &mut Vec<ScreenerPlot>,
    future: &dyn Fn(usize) -> f64,
) -> (Json, Display) {
    let show_last = er(plot.option("show_last"));
    let declared = parse_display(plot.option("display"));
    screener.push(ScreenerPlot {
        id: id.clone(),
        title: title.to_string(),
        display: plot.option("display").cloned().unwrap_or(Value::Undef),
    });
    let rep = representative_color(plot).and_then(|c| or(Some(&Value::str(&c))));
    let display = Display {
        pane: declared.pane && rep.is_some(),
        ..declared
    };
    let width = er(plot.option("linewidth")).unwrap_or(1.0);
    let points = apply_offset(
        apply_show_last(
            to_points(plot),
            show_last,
            matches!(kind, "line" | "step" | "area"),
        ),
        er(plot.option("offset")),
        future,
    );
    let mut style = Json::obj()
        .with(
            "color",
            rep.clone().unwrap_or_else(|| DEFAULT_COLOR.to_string()),
        )
        .with("width", width)
        .with(
            "lineStyle",
            line_style(plot.option("linestyle")).unwrap_or("solid"),
        );
    let written = plot.style().filter(|s| !s.is_empty()).unwrap_or("line");
    if written == "line" || written.starts_with("style_") {
        style.push(
            "pinePlotStyle",
            written.strip_prefix("style_").unwrap_or(written),
        );
        if matches!(plot.option("join"), Some(Value::Bool(true))) {
            style.push("pineJoin", true);
        }
    }
    if let (Some(base), "histogram" | "columns" | "area") = (er(plot.option("histbase")), kind) {
        style.push("base", base);
    }
    let mut j = Json::obj()
        .with("id", id)
        .with("title", title)
        .with("paneId", "unrouted")
        .with("kind", kind)
        .with("points", Json::Points(points))
        .with("style", style)
        .with("visible", display.pane)
        .with("display", display.json());
    add_format(plot, &mut j);
    (j, display)
}

/// The series of `plotbar()` and `plotcandle()`: its candles (`yle`; those
/// ahead of `show_last` are holes), and the colours of each where any has one
/// (`fle`).
fn candle_series(
    plot: &Plot,
    kind: &str,
    id: String,
    title: &str,
    screener: &mut Vec<ScreenerPlot>,
) -> Json {
    let display = parse_display(plot.option("display"));
    screener.push(ScreenerPlot {
        id: id.clone(),
        title: title.to_string(),
        display: plot.option("display").cloned().unwrap_or(Value::Undef),
    });
    let first = show_last_start(plot.data.len(), er(plot.option("show_last")));
    let candle = |p: &&PlotPoint| {
        let Value::Tuple(prices) = &p.value else {
            return Json::Undef;
        };
        let names = ["open", "high", "low", "close"];
        let start = Json::obj().with("time", p.time);
        names.iter().zip(prices.iter()).fold(start, |j, (name, v)| {
            // `s[0] ?? 0`.
            let v = match v {
                Value::Undef | Value::Null => Json::Num(0.0),
                v => Json::from(v),
            };
            j.with(name, v)
        })
    };
    let holes = std::iter::repeat_with(|| Json::Undef).take(first);
    // A point without prices (`indicator(timeframe=)` on a bar of the chart
    // that shows none) is left out, or with `show_last` a hole.
    let shown = plot.data[first..].iter();
    let shown = shown.filter(|p| first > 0 || matches!(p.value, Value::Tuple(_)));
    let bars = holes.chain(shown.map(candle)).collect();
    let mut j = Json::obj()
        .with("id", id)
        .with("title", title)
        .with("paneId", "unrouted")
        .with("kind", kind)
        .with("bars", Json::Arr(bars))
        .with("visible", display.pane)
        .with("display", display.json());
    add_format(plot, &mut j);
    let mut colored = false;
    let colors = plot.data.iter().map(|p| {
        let [body, wick, border] =
            ["color", "wickcolor", "bordercolor"].map(|n| or(p.options.get(n)));
        if body.is_none() && wick.is_none() && border.is_none() {
            return Json::Null;
        }
        colored = true;
        let mut j = Json::obj();
        for (key, color) in [
            ("color", body),
            ("wickColor", wick),
            ("borderColor", border),
        ] {
            if let Some(c) = color {
                j.push(key, c);
            }
        }
        j
    });
    let colors: Vec<Json> = colors.collect();
    if colored {
        j.push("barColors", Json::Arr(colors));
    }
    j
}

/// `force_overlay`, `precision` and `format` of a series.
fn add_format(plot: &Plot, j: &mut Json) {
    if matches!(plot.option("force_overlay"), Some(Value::Bool(true))) {
        j.push("overlay", true);
    }
    if let Some(Value::Num(p)) = plot.option("precision") {
        if p.is_finite() && p.fract() == 0.0 {
            j.push("precision", *p);
        }
    }
    if let Some(Value::Str(f)) = plot.option("format") {
        j.push("format", f.as_str());
    }
}

/// Replaces a series object's `visible` and `display`.
fn with_display(series: Json, display: Display, extra: Option<(&str, Json)>) -> Json {
    let Json::Obj(fields) = series else {
        return series;
    };
    let mut fields: Vec<(String, Json)> = fields
        .into_iter()
        .map(|(k, v)| match k.as_str() {
            "visible" => (k, Json::Bool(false)),
            "display" => (k, display.json()),
            _ => (k, v),
        })
        .collect();
    if let Some((k, v)) = extra {
        fields.push((k.to_string(), v));
    }
    Json::Obj(fields)
}

/// `P1` (`markerYLoc`).
fn marker_yloc(location: Option<&str>) -> &'static str {
    let s = location.unwrap_or("").to_lowercase();
    match s.as_str() {
        "absolute" => "price",
        "top" => "top",
        "bottom" => "bottom",
        _ if s.contains("below") => "belowbar",
        _ => "abovebar",
    }
}

/// `D8` (`markerShape`).
fn marker_shape(shape: Option<&str>) -> &'static str {
    let lower = shape.unwrap_or("").to_lowercase();
    let s = lower
        .strip_prefix("shape_")
        .unwrap_or(&lower)
        .replace('_', "");
    match s.as_str() {
        "diamond" => "diamond",
        "triangleup" => "triangleup",
        "triangledown" => "triangledown",
        "labelup" => "label_up",
        "labeldown" => "label_down",
        "arrowup" => "arrowup",
        "arrowdown" => "arrowdown",
        "square" => "square",
        "cross" => "cross",
        "xcross" => "xcross",
        "flag" => "flag",
        _ => "circle",
    }
}

/// `sle` (`markerSize`).
fn marker_size(size: Option<&str>) -> &'static str {
    match size.unwrap_or("").to_lowercase().as_str() {
        "tiny" => "tiny",
        "small" => "small",
        "large" => "large",
        "huge" => "huge",
        "normal" => "normal",
        _ => "small",
    }
}

/// The bundle's arrow colours (`jn`, `Hi`).
const BULLISH: &str = "#089981";
const BEARISH: &str = "#f23645";

/// `rle` (`markersToLabels` as patched): a label per drawn point of a
/// `plotshape`/`plotchar`/`plotarrow`.
fn markers_to_labels(plot: &Plot, instance_id: &str, ids: &mut Ids) -> Vec<Json> {
    let offset = er(plot.option("offset")).map_or(0.0, f64::trunc) as i64;
    let times: Vec<f64> = plot.data.iter().map(|p| p.time).collect();
    let interval = if offset != 0 {
        infer_interval(&times)
    } else {
        0.0
    };
    let is_char = plot.style() == Some("char") || plot.has_char();
    let is_arrow = !is_char
        && plot.option("shape").is_none()
        && plot.data.iter().any(|p| p.options.has("height"));
    let arrow_scale = is_arrow.then(|| {
        let max_abs = plot
            .data
            .iter()
            .filter_map(|p| match p.value {
                Value::Num(n) if n.is_finite() => Some(n.abs()),
                _ => None,
            })
            .fold(0.0f64, |m, v| if v > m { v } else { m });
        (
            max_abs,
            er(plot.option("minheight")).unwrap_or(5.0),
            er(plot.option("maxheight")).unwrap_or(100.0),
        )
    });
    let shape_style = plot.style() == Some("shape");
    let absolute = marker_yloc(tt(plot.option("location"))) == "price";
    let len = plot.data.len();
    let mut out: Vec<Json> = Vec::new();
    let first = show_last_start(len, er(plot.option("show_last")));
    for h in first..len {
        let p = plot.data[h];
        let f = match (&p.value, shape_style && absolute) {
            (Value::Bool(b), true) => Value::Num(if *b { 1.0 } else { 0.0 }),
            (v, _) => v.clone(),
        };
        let g = matches!(f, Value::Num(n) if n.is_finite());
        let zero = matches!(f, Value::Num(n) if n == 0.0);
        if !matches!(f, Value::Bool(true)) && !g {
            continue;
        }
        if is_arrow && (!g || zero) {
            continue;
        }
        if shape_style && zero && !absolute {
            continue;
        }
        let o = if p.options.is_undefined() {
            Opts::Plot(plot)
        } else {
            Opts::Point(&p.options)
        };
        let raw_color = match o.get("color") {
            Some(Value::Undef) | None => plot.option("color"),
            v => v,
        };
        if raw_color.is_some_and(|c| !matches!(c, Value::Undef)) && !mv(raw_color) {
            continue;
        }
        let text = tt(o.get("text")).or_else(|| tt(plot.option("text")));
        let trimmed = text.filter(|t| !js_trim(t).is_empty());
        let fv = match f {
            Value::Num(n) => n,
            _ => 0.0,
        };
        let arrow_default = is_arrow.then_some(if g && fv > 0.0 { BULLISH } else { BEARISH });
        let color = or(o.get("color"))
            .or_else(|| or(plot.option("color")))
            .or_else(|| arrow_default.map(str::to_string))
            .unwrap_or_else(|| DEFAULT_COLOR.to_string());
        let ch: Option<String> = is_char.then(|| {
            tt(o.get("char"))
                .or_else(|| tt(plot.option("char")))
                .unwrap_or("\u{2605}")
                .to_string()
        });
        let mut label = Json::obj()
            .with(
                "id",
                ids.next(
                    instance_id,
                    "label",
                    &format!("{}#{}", plot.key(), out.len()),
                ),
            )
            .with("paneId", "unrouted");
        let slot = h as i64 + offset;
        if slot >= len as i64 {
            label.push("xloc", "bar_index");
            label.push("x", slot as f64);
        } else {
            label.push("xloc", "bar_time");
            label.push(
                "x",
                if offset != 0 {
                    slot_time(&times, slot, interval)
                } else {
                    p.time
                },
            );
        }
        label.push("y", if g { fv } else { 0.0 });
        label.push(
            "yloc",
            marker_yloc(tt(o.get("location")).or_else(|| tt(plot.option("location")))),
        );
        let text = match (&ch, trimmed) {
            (Some(c), Some(t)) => Some(format!("{c}\n{t}")),
            (Some(c), None) => Some(c.clone()),
            (None, t) => t.map(str::to_string),
        };
        if let Some(t) = text {
            label.push("text", t);
        }
        let shape = marker_shape(tt(o.get("shape")).or_else(|| tt(plot.option("shape"))));
        label.push("style", if ch.is_some() { "none" } else { shape });
        label.push("color", color.as_str());
        let text_color = or(o.get("textcolor"))
            .or_else(|| or(plot.option("textcolor")))
            .or_else(|| ch.as_ref().map(|_| color.clone()));
        if let Some(c) = text_color {
            label.push("textColor", c);
        }
        let size = match arrow_scale {
            Some((max_abs, min_h, max_h)) if g => {
                let t = if max_abs > 0.0 {
                    fv.abs() / max_abs
                } else {
                    1.0
                };
                let px = min_h + t * (max_h - min_h);
                if px <= 12.0 {
                    "tiny"
                } else if px <= 24.0 {
                    "small"
                } else if px <= 44.0 {
                    "normal"
                } else if px <= 72.0 {
                    "large"
                } else {
                    "huge"
                }
            }
            _ => marker_size(tt(o.get("size")).or_else(|| tt(plot.option("size")))),
        };
        label.push("size", size);
        if shape_style && matches!(shape, "arrowup" | "arrowdown") {
            label.push(
                "pineShapeArrowSize",
                tt(o.get("size"))
                    .or_else(|| tt(plot.option("size")))
                    .unwrap_or("auto"),
            );
        }
        label.push("textAlign", "center");
        label.push("fontFamily", "default");
        if matches!(plot.option("force_overlay"), Some(Value::Bool(true))) {
            label.push("overlay", true);
        }
        out.push(label);
    }
    out
}

/// `tle` (`toBackgrounds`): runs of `true` points of one visible colour.
fn backgrounds(plot: &Plot, title: &str, instance_id: &str, ids: &mut Ids) -> Vec<Json> {
    let data = &plot.data;
    let interval = if data.len() > 1 {
        data[1].time - data[0].time
    } else {
        0.0
    };
    let mut out = Vec::new();
    let mut l = show_last_start(data.len(), er(plot.option("show_last")));
    while l < data.len() {
        let c = data[l];
        let u = or(c.options.get("color"));
        match (&c.value, u) {
            (Value::Bool(true), Some(u)) => {
                let start = c.time;
                let mut last = c.time;
                let mut d = l;
                while d + 1 < data.len() {
                    let next = data[d + 1];
                    if matches!(next.value, Value::Bool(true))
                        && or(next.options.get("color")).as_deref() == Some(u.as_str())
                    {
                        last = next.time;
                        d += 1;
                    } else {
                        break;
                    }
                }
                let mut j = Json::obj()
                    .with("id", ids.next(instance_id, "background", title))
                    .with("paneId", "unrouted")
                    .with("from", start)
                    .with("to", last + interval)
                    .with("color", u);
                if matches!(plot.option("force_overlay"), Some(Value::Bool(true))) {
                    j.push("overlay", true);
                }
                out.push(j);
                l = d + 1;
            }
            _ => l += 1,
        }
    }
    out
}

/// `ele` (`toPriceLine`): an `hline`'s first finite value.
fn price_line(plot: &Plot, title: &str, instance_id: &str, ids: &mut Ids) -> Option<Json> {
    if !parse_display(plot.option("display")).pane {
        return None;
    }
    let price = plot.data.iter().find_map(|p| match p.value {
        Value::Num(n) if n.is_finite() => Some(n),
        _ => None,
    })?;
    let mut j = Json::obj()
        .with("id", ids.next(instance_id, "hline", title))
        .with("paneId", "unrouted")
        .with("price", price);
    if let Some(c) = or(plot.option("color")) {
        j.push("color", c);
    }
    j.push(
        "lineStyle",
        line_style(plot.option("linestyle")).unwrap_or("dashed"),
    );
    j.push("title", title);
    if let Some(w) = er(plot.option("linewidth")) {
        j.push("width", w);
    }
    Some(j)
}

/// `Joe` (`extractFillStyle`).
fn fill_style(plot: &Plot, j: &mut Json) {
    let gradient = matches!(plot.option("gradient"), Some(Value::Bool(true)))
        || plot.data.iter().any(|p| {
            tt(p.options.get("top_color")).is_some() || tt(p.options.get("bottom_color")).is_some()
        });
    if gradient {
        let point = |p: &&PlotPoint| {
            let top = er(p.options.get("top_value"));
            let bottom = er(p.options.get("bottom_value"));
            let from = tt(p.options.get("top_color"));
            let to = tt(p.options.get("bottom_color"));
            match (top, bottom) {
                (Some(top), Some(bottom)) if from.is_some() || to.is_some() => Json::obj()
                    .with("topValue", top)
                    .with("bottomValue", bottom)
                    .with("topColor", from.unwrap_or("rgba(0,0,0,0)"))
                    .with("bottomColor", to.unwrap_or("rgba(0,0,0,0)")),
                _ => Json::Null,
            }
        };
        j.push("gradient", Json::Arr(plot.data.iter().map(point).collect()));
        return;
    }
    let per_bar: Vec<Option<String>> = plot
        .data
        .iter()
        .map(|p| or(p.options.get("color")))
        .collect();
    let mut distinct: Vec<&String> = Vec::new();
    for c in per_bar.iter().flatten() {
        if !distinct.contains(&c) {
            distinct.push(c);
        }
    }
    let has_null = per_bar.iter().any(Option::is_none);
    if distinct.is_empty() {
        if let Some(c) = or(plot.option("color")) {
            j.push("color", c);
        }
    } else if distinct.len() == 1 && !has_null {
        j.push("color", distinct[0].as_str());
    } else {
        j.push(
            "colors",
            Json::Arr(
                per_bar
                    .iter()
                    .map(|c| match c {
                        Some(c) => Json::Str(c.clone()),
                        None => Json::Null,
                    })
                    .collect(),
            ),
        );
    }
}

/// `Pr` of a coordinate: a finite number.
pub(crate) fn coordinate(v: &Value) -> Option<f64> {
    match v {
        Value::Num(n) if n.is_finite() => Some(*n),
        _ => None,
    }
}

pub(crate) fn lower_str(v: &Value) -> String {
    match v {
        Value::Str(s) => s.as_str().to_lowercase(),
        _ => String::new(),
    }
}

/// The label styles the chart knows (`Loe`), and the site's codes
/// (`xoe.label`).
const LABEL_STYLES: &[&str] = &[
    "label_up",
    "label_down",
    "label_left",
    "label_right",
    "label_center",
    "label_lower_left",
    "label_lower_right",
    "label_upper_left",
    "label_upper_right",
    "circle",
    "square",
    "diamond",
    "flag",
    "arrowup",
    "arrowdown",
    "triangleup",
    "triangledown",
    "cross",
    "xcross",
    "text_outline",
    "none",
];

fn label_style(v: &Value) -> String {
    let lower = lower_str(v);
    let s = lower.strip_prefix("style_").unwrap_or(&lower);
    let named = match s {
        "adn" => "arrowdown",
        "aup" => "arrowup",
        "cir" => "circle",
        "cr" => "cross",
        "dia" => "diamond",
        "flg" => "flag",
        "lcn" => "label_center",
        "ldn" => "label_down",
        "llf" => "label_left",
        "llwlf" => "label_lower_left",
        "llwrg" => "label_lower_right",
        "lrg" => "label_right",
        "lup" => "label_up",
        "luplf" => "label_upper_left",
        "luprg" => "label_upper_right",
        "n" => "none",
        "sq" => "square",
        "tdn" => "triangledown",
        "tup" => "triangleup",
        "xcr" => "xcross",
        "to" => "text_outline",
        other => other,
    };
    if LABEL_STYLES.contains(&named) {
        named.to_string()
    } else {
        "label_down".to_string()
    }
}

/// `Z8`: a size in pixels.
pub(crate) fn named_size(px: f64) -> &'static str {
    if px <= 0.0 {
        "auto"
    } else if px <= 9.0 {
        "tiny"
    } else if px <= 12.0 {
        "small"
    } else if px <= 17.0 {
        "normal"
    } else if px <= 28.0 {
        "large"
    } else {
        "huge"
    }
}

/// `Doe` (`toLabels`): the live labels; one whose `x` is not finite, or
/// whose `yloc` is price and `y` is not finite, is left out.
fn drawn_labels(labels: &[ObjRef], instance_id: &str, ids: &mut Ids) -> Vec<Json> {
    let mut out = Vec::new();
    for o in labels {
        let Object::Label(l) = &*o.borrow() else {
            continue;
        };
        if l.deleted {
            continue;
        }
        if let Some(j) = drawn_label(l, instance_id, ids) {
            out.push(j);
        }
    }
    out
}

fn drawn_label(l: &Label, instance_id: &str, ids: &mut Ids) -> Option<Json> {
    let x = coordinate(&l.x)?;
    let yl = lower_str(&l.yloc);
    let yloc = if yl == "ab" || yl.contains("above") {
        "abovebar"
    } else if yl == "bl" || yl.contains("below") {
        "belowbar"
    } else {
        "price"
    };
    let y = coordinate(&l.y);
    if yloc == "price" && y.is_none() {
        return None;
    }
    let xl = lower_str(&l.xloc);
    let xloc = if xl == "bt" || xl.contains("time") {
        "bar_time"
    } else {
        "bar_index"
    };
    let mut j = Json::obj()
        .with(
            "id",
            ids.next(
                instance_id,
                "label",
                &pine_vm::value::number_to_string(f64::from(l.id)),
            ),
        )
        .with("paneId", "unrouted")
        .with("xloc", xloc)
        .with("x", x)
        .with("y", y.unwrap_or(0.0))
        .with("yloc", yloc);
    if let Value::Str(t) = &l.text {
        if !t.is_empty() {
            j.push("text", t.as_str());
        }
    }
    j.push("style", label_style(&l.style));
    let (color, invisible) = crate::scene::stroke(&l.color);
    if let Some(c) = color {
        j.push("color", c);
    }
    j.push("noFill", invisible);
    if let Some(c) = or(Some(&l.textcolor)) {
        j.push("textColor", c);
    }
    j.push("size", label_size(&l.size));
    j.push(
        "textAlign",
        match lower_str(&l.textalign).as_str() {
            "left" => "left",
            "right" => "right",
            _ => "center",
        },
    );
    if let Value::Str(t) = &l.tooltip {
        if !t.is_empty() {
            j.push("tooltip", t.as_str());
        }
    }
    j.push("fontFamily", font_family(&l.text_font_family));
    let formatting = lower_str(&l.text_formatting);
    j.push("bold", formatting.contains("bold"));
    j.push("italic", formatting.contains("italic"));
    j.push("overlay", matches!(l.force_overlay, Value::Bool(true)));
    Some(j)
}

/// `Woe` (`toTables`): a table with its cells by row and column.
fn drawn_table(t: &Table, instance_id: &str, ids: &mut Ids) -> Json {
    const PLACES: &[&str] = &[
        "top_left",
        "top_center",
        "top_right",
        "middle_left",
        "middle_center",
        "middle_right",
        "bottom_left",
        "bottom_center",
        "bottom_right",
    ];
    let place = lower_str(&t.position);
    let place = match PLACES.contains(&place.as_str()) {
        true => place,
        false => "top_right".to_string(),
    };
    // `Hoe`: the merged areas, each once.
    let mut merges: Vec<[f64; 4]> = Vec::new();
    for [c, r, c2, r2] in t.merges.iter().copied() {
        let area = [c.min(c2), r.min(r2), c.max(c2), r.max(r2)];
        if !merges.contains(&area) {
            merges.push(area);
        }
    }
    let heads = |row: usize, column: usize| {
        merges
            .iter()
            .any(|m| m[0] == column as f64 && m[1] == row as f64)
    };
    let cells = t.cells.iter().enumerate().map(|(row, cells)| {
        let cells = cells.iter().enumerate().map(|(column, cell)| match cell {
            Some(cell) => drawn_cell(cell, cell.merged && !heads(row, column)),
            None => Json::Null,
        });
        Json::Arr(cells.collect())
    });
    let cells = Json::Arr(cells.collect());
    let width = |v: &Value| coordinate(v).unwrap_or(0.0).max(0.0);
    let id = pine_vm::value::number_to_string(f64::from(t.id));
    let mut j = Json::obj()
        .with("id", ids.next(instance_id, "table", &id))
        .with("paneId", "unrouted")
        .with("position", place)
        .with("columns", f64::max(0.0, finite(t.columns)))
        .with("rows", f64::max(0.0, finite(t.rows)))
        .with("frameWidth", width(&t.frame_width))
        .with("borderWidth", width(&t.border_width))
        .with("cells", cells);
    for (key, color) in [
        ("bgColor", &t.bgcolor),
        ("frameColor", &t.frame_color),
        ("borderColor", &t.border_color),
    ] {
        if let Some(c) = or(Some(color)) {
            j.push(key, c);
        }
    }
    let area = |m: [f64; 4]| {
        Json::obj()
            .with("startCol", m[0])
            .with("startRow", m[1])
            .with("endCol", m[2])
            .with("endRow", m[3])
    };
    j.push("merges", Json::Arr(merges.into_iter().map(area).collect()));
    j.push("overlay", matches!(t.force_overlay, Value::Bool(true)));
    j
}

fn finite(n: f64) -> f64 {
    if n.is_finite() {
        n
    } else {
        0.0
    }
}

/// `zoe`.
fn drawn_cell(c: &Cell, merged: bool) -> Json {
    let mut j = Json::obj();
    for (key, text) in [("text", &c.text), ("tooltip", &c.tooltip)] {
        if let Value::Str(t) = text {
            if !t.is_empty() {
                j.push(key, t.as_str());
            }
        }
    }
    for (key, color) in [("textColor", &c.text_color), ("bgColor", &c.bgcolor)] {
        if let Some(c) = or(Some(color)) {
            j.push(key, c);
        }
    }
    let one_of = |v: &Value, sides: [&'static str; 2]| {
        let v = lower_str(v);
        sides.into_iter().find(|s| *s == v).unwrap_or("center")
    };
    j.push("hAlign", one_of(&c.text_halign, ["left", "right"]));
    j.push("vAlign", one_of(&c.text_valign, ["top", "bottom"]));
    match &c.text_size {
        Value::Num(n) if n.is_finite() && *n > 0.0 => j.push("textSize", *n),
        v => j.push("textSize", label_size(v)),
    }
    j.push("fontFamily", font_family(&c.text_font_family));
    let formatting = lower_str(&c.text_formatting);
    j.push("bold", formatting.contains("bold"));
    j.push("italic", formatting.contains("italic"));
    for (key, size) in [("width", &c.width), ("height", &c.height)] {
        if let Some(n) = coordinate(size).filter(|n| *n > 0.0) {
            j.push(key, n);
        }
    }
    j.push("merged", merged);
    j
}

/// `nR`: a size by its name.
fn label_size(v: &Value) -> String {
    match v {
        Value::Num(n) if n.is_finite() => named_size(*n).to_string(),
        v => match lower_str(v).as_str() {
            s @ ("auto" | "tiny" | "small" | "large" | "huge") => s.to_string(),
            _ => "normal".to_string(),
        },
    }
}

/// `xv`.
pub(crate) fn font_family(v: &Value) -> &'static str {
    if lower_str(v).contains("mono") {
        "monospace"
    } else {
        "default"
    }
}

/// What a static run produces for the host: the model, the plots `cv`
/// registered for the screener view, and the plots of `context`.
pub struct ModelOutput {
    pub model: Json,
    pub screener_plots: Vec<ScreenerPlot>,
}

/// The model of a static run (`bv` of the bundle). `anchor_time` is the
/// first bar's time; `drawings` are those left after the last bar; `future`
/// gives the open time of the first, second, … candle after the last one.
pub fn build_model(
    instance_id: &str,
    decl: &Declaration,
    plots: &PlotStore,
    drawings: &Drawings,
    future: &dyn Fn(usize) -> f64,
    anchor_time: Option<f64>,
    (dialog, activity): (&Dialog, &[(String, bool)]),
) -> ModelOutput {
    let given = |key: &str| dialog.prop(key);
    let overlay = match given("overlay") {
        Some(Value::Bool(overlay)) => *overlay,
        _ => declared_overlay(decl).or(decl.overlay).unwrap_or(false),
    };
    let mut ids = Ids::default();
    let mut screener: Vec<ScreenerPlot> = Vec::new();
    let mut series_out: Vec<Json> = Vec::new();
    let mut backgrounds_out: Vec<Json> = Vec::new();
    let mut price_lines: Vec<Json> = Vec::new();
    let mut bar_colors: Vec<Json> = Vec::new();
    let mut labels_out: Vec<Json> = Vec::new();
    let mut key_to_series: HashMap<String, String> = HashMap::new();
    let ordered: Vec<Plot> = plots.ordered().into_iter().map(Plot::new).collect();
    let mut hlines: HashMap<&str, (&Plot, String)> = HashMap::new();
    let mut pending_fills: Vec<&Plot> = Vec::new();
    // The plots with `force_overlay` (`_`).
    let mut overlaid: std::collections::HashSet<&str> = Default::default();
    for plot in &ordered {
        let title = plot.title();
        match plot.entry.kind {
            PlotKind::Fill => {
                if parse_display(plot.option("display")).pane {
                    pending_fills.push(plot);
                }
            }
            PlotKind::Hline => {
                hlines.insert(plot.key(), (plot, title.clone()));
                if let Some(line) = price_line(plot, &title, instance_id, &mut ids) {
                    price_lines.push(line);
                }
            }
            PlotKind::Background => {
                if parse_display(plot.option("display")).pane {
                    backgrounds_out.extend(backgrounds(plot, &title, instance_id, &mut ids));
                }
            }
            PlotKind::Bar => {
                if parse_display(plot.option("display")).pane {
                    let first = show_last_start(plot.data.len(), er(plot.option("show_last")));
                    for p in &plot.data[first..] {
                        if let Some(color) = or(p.options.get("color")) {
                            bar_colors.push(Json::obj().with("time", p.time).with("color", color));
                        }
                    }
                }
            }
            PlotKind::Bars | PlotKind::Candles => {
                let kind = plot.style().unwrap_or("candle");
                let id = ids.next(instance_id, kind, &title);
                key_to_series.insert(plot.key().to_string(), id.clone());
                if matches!(plot.option("force_overlay"), Some(Value::Bool(true))) {
                    overlaid.insert(plot.key());
                }
                series_out.push(candle_series(plot, kind, id, &title, &mut screener));
            }
            PlotKind::Shape | PlotKind::Char | PlotKind::Arrow => {
                if parse_display(plot.option("display")).pane {
                    labels_out.extend(markers_to_labels(plot, instance_id, &mut ids));
                }
                // The value series a marker reports in the Data Window.
                let id = ids.next(instance_id, "marker-value", &title);
                let (s, display) = series(plot, "line", id, &title, &mut screener, future);
                let display = Display {
                    pane: false,
                    price_scale: false,
                    ..display
                };
                series_out.push(with_display(s, display, None));
            }
            PlotKind::Line => {
                let kind = series_kind(plot.style());
                let id = ids.next(instance_id, kind, &title);
                key_to_series.insert(plot.key().to_string(), id.clone());
                if matches!(plot.option("force_overlay"), Some(Value::Bool(true))) {
                    overlaid.insert(plot.key());
                }
                series_out.push(series(plot, kind, id, &title, &mut screener, future).0);
                price_lines.extend(tracked_price(plot, &title, instance_id, &mut ids));
            }
        }
    }
    // `__labels__`, written after the first bar's plots.
    // `__labels_overlay__` follows: the labels with `force_overlay`.
    let forced = |l: &ObjRef| match &*l.borrow() {
        Object::Label(l) => matches!(l.force_overlay, Value::Bool(true)),
        _ => false,
    };
    let (over, own): (Vec<ObjRef>, Vec<ObjRef>) =
        drawings.labels.list.iter().cloned().partition(forced);
    labels_out.extend(drawn_labels(&own, instance_id, &mut ids));
    labels_out.extend(drawn_labels(&over, instance_id, &mut ids));
    // An hline a fill names gets a hidden series of its price.
    for fill in &pending_fills {
        for key in [&fill.entry.plot1, &fill.entry.plot2].into_iter().flatten() {
            if key_to_series.contains_key(&**key) {
                continue;
            }
            let Some((hplot, htitle)) = hlines.get(&**key) else {
                continue;
            };
            let id = ids.next(instance_id, "hline-fill", htitle);
            let (s, _) = series(hplot, "line", id.clone(), htitle, &mut screener, future);
            let hidden = Display {
                pane: false,
                price_scale: false,
                legend: false,
                data_window: false,
            };
            series_out.push(with_display(
                s,
                hidden,
                Some(("pineFillEndpoint", Json::Bool(true))),
            ));
            key_to_series.insert(key.to_string(), id);
        }
    }
    let mut fills_out: Vec<Json> = Vec::new();
    for fill in &pending_fills {
        let from = fill
            .entry
            .plot1
            .as_ref()
            .and_then(|k| key_to_series.get(&**k));
        let to = fill
            .entry
            .plot2
            .as_ref()
            .and_then(|k| key_to_series.get(&**k));
        let (Some(from), Some(to)) = (from, to) else {
            continue;
        };
        let mut j = Json::obj()
            .with("id", ids.next(instance_id, "fill", &fill.title()))
            .with("paneId", "unrouted")
            .with("fromSeriesId", from.as_str())
            .with("toSeriesId", to.as_str());
        fill_style(fill, &mut j);
        let forced =
            |k: &Option<std::rc::Rc<str>>| k.as_ref().is_some_and(|k| overlaid.contains(&**k));
        if forced(&fill.entry.plot1) && forced(&fill.entry.plot2) {
            j.push("overlay", true);
        }
        fills_out.push(j);
    }
    let mut model = Json::obj().with("id", instance_id).with(
        "title",
        shown_title(Some(decl.title.as_deref().unwrap_or(""))),
    );
    if let Some(short) = &decl.shorttitle {
        if !js_trim(short).is_empty() {
            model.push("shorttitle", short.as_str());
        }
    }
    model.push("overlay", overlay);
    model.push("paneHint", if overlay { "price" } else { "new" });
    model.push("series", Json::Arr(series_out));
    model.push("fills", Json::Arr(fills_out));
    model.push("backgrounds", Json::Arr(backgrounds_out));
    model.push("priceLines", Json::Arr(price_lines));
    let scene = crate::scene::scene(drawings, instance_id, &mut ids);
    model.push("lines", scene.lines);
    model.push("boxes", scene.boxes);
    model.push("labels", Json::Arr(labels_out));
    model.push("polylines", scene.polylines);
    model.push("linefills", scene.linefills);
    let tables = drawings
        .tables
        .list
        .iter()
        .filter_map(|t| match &*t.borrow() {
            Object::Table(t) if !t.deleted => Some(drawn_table(t, instance_id, &mut ids)),
            _ => None,
        });
    model.push("tables", Json::Arr(tables.collect()));
    if !bar_colors.is_empty() {
        model.push("barColors", Json::Arr(bar_colors));
    }
    let (inputs, input_values) = inputs_json(&decl.inputs, activity);
    model.push("inputs", inputs);
    model.push("inputValues", with_given(input_values, &dialog.inputs));
    let precision = match (given("precision"), decl.setting("precision")) {
        (Some(Value::Num(p)), _) => Some(*p),
        (None | Some(Value::Null | Value::Undef), Some(Setting::Num(p))) => Some(*p),
        _ => None,
    };
    if let Some(p) = precision.filter(|p| p.fract() == 0.0 && p.is_finite()) {
        model.push("precision", p);
    }
    let format = props(decl)
        .into_iter()
        .find(|p| p.key == "format")
        .and_then(|p| match given("format") {
            Some(value @ Value::Str(format)) if p.takes(value) => Some(format.as_str()),
            _ => None,
        });
    let format = format.or(decl.format.as_deref());
    model.push("format", format.unwrap_or("inherit"));
    // `scale` of the dialog where it is another than the declaration's.
    let declared_scale = match decl.setting("scale") {
        Some(Setting::Str(scale)) => Some(scale.as_str()),
        _ => None,
    };
    let scale = match given("scale") {
        Some(Value::Str(scale)) if scale.as_str() != declared_scale.unwrap_or("right") => {
            Some(scale.as_str())
        }
        _ => declared_scale,
    };
    if let (true, Some(scale @ ("left" | "right" | "none"))) = (overlay, scale) {
        model.push("ownScale", true);
        model.push("pineScale", scale);
    }
    let (props, values) = props_json(decl);
    model.push("props", props);
    model.push("propValues", with_given(values, &dialog.props));
    if let Some(t) = anchor_time {
        model.push("anchorTime", t);
    }
    ModelOutput {
        model,
        screener_plots: screener,
    }
}

/// A value `context.plots` holds: `[open, high, low, close]` of a candle.
fn recorded(v: &Value) -> Json {
    match v {
        Value::Tuple(prices) => Json::Arr(prices.iter().map(Json::from).collect()),
        v => Json::from(v),
    }
}

/// The plots of the `context` reply (`snapshotFromCtx`, `select:
/// ['plots']`): for each `context.plots` key not starting with `__`, its
/// de-duplicated points `{time, value}` (`structuredClone(value) ??
/// null`).
pub fn context_plots(plots: &PlotStore) -> Json {
    let mut out = Json::obj();
    for entry in plots.ordered() {
        if entry.key.starts_with("__") {
            continue;
        }
        let points: Vec<Json> = dedupe_by_time(entry)
            .iter()
            .map(|p| {
                let value = match &p.value {
                    Value::Undef | Value::Null => Json::Null,
                    v => recorded(v),
                };
                Json::obj().with("time", p.time).with("value", value)
            })
            .collect();
        out.push(&entry.key, Json::Arr(points));
    }
    out
}

/// The screener view (`screenerView()` of `web/src/pine-worker.ts`):
/// `{plots: [{id, title, screener}], alerts: [{id, title, bar, value,
/// previous?}]}`.
pub fn screener_view(plots: &[ScreenerPlot], alerts: &pine_vm::outputs::AlertStore) -> Json {
    // `inScreener(display)`: not a string, `all`, or naming `pine_screener`.
    let shown = |d: &Value| match d {
        Value::Str(s) => s.as_str() == "all" || s.as_str().contains("pine_screener"),
        _ => true,
    };
    let mut seen: Vec<&str> = Vec::new();
    let mut list: Vec<Json> = Vec::new();
    // A `Map` by id: a repeated id keeps its first place and its last value.
    for p in plots {
        let item = Json::obj()
            .with("id", p.id.as_str())
            .with("title", p.title.as_str())
            .with("screener", shown(&p.display));
        match seen.iter().position(|id| *id == p.id) {
            Some(i) => list[i] = item,
            None => {
                seen.push(&p.id);
                list.push(item);
            }
        }
    }
    let alerts: Vec<Json> = alerts
        .alerts
        .iter()
        .map(|a| {
            let mut j = Json::obj()
                .with("id", a.id.as_str())
                .with("title", Json::from(&a.title))
                .with("bar", a.bar as f64)
                .with("value", a.value);
            if let Some(p) = a.previous {
                j.push("previous", p);
            }
            j
        })
        .collect();
    Json::obj()
        .with("plots", Json::Arr(list))
        .with("alerts", Json::Arr(alerts))
}

/// `ids.next(instanceId, kind, title)`: `id:kind:slug#ordinal`, the ordinal
/// counted per kind and lower-cased trimmed title.
#[derive(Default)]
pub(crate) struct Ids {
    ordinals: HashMap<String, u32>,
}

impl Ids {
    pub fn next(&mut self, instance_id: &str, kind: &str, title: &str) -> String {
        let lower = js_trim(title).to_lowercase();
        let ordinal = self.ordinals.entry(format!("{kind}:{lower}")).or_insert(0);
        let n = *ordinal;
        *ordinal += 1;
        format!("{instance_id}:{kind}:{}#{n}", slug(&lower))
    }
}

/// `.replace(/\s+/g, "-")`.
fn slug(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut in_space = false;
    for c in text.chars() {
        if is_js_space(c) {
            if !in_space {
                out.push('-');
            }
            in_space = true;
        } else {
            out.push(c);
            in_space = false;
        }
    }
    out
}

/// `mv`: a colour that draws something (not na, not fully transparent).
fn visible_color(color: &str) -> bool {
    let c = js_trim(color);
    if c.is_empty() {
        return false;
    }
    let lower = c.to_lowercase();
    if lower == "na" || lower == "nan" {
        return false;
    }
    let b = c.as_bytes();
    if b.len() == 9 && b[0] == b'#' && b[1..].iter().all(u8::is_ascii_hexdigit) && &c[7..9] == "00"
    {
        return false;
    }
    !transparent_rgba(c)
}

/// `/^rgba\([^)]*,\s*0(?:\.0+)?\s*\)$/i`
fn transparent_rgba(c: &str) -> bool {
    let lower = c.to_ascii_lowercase();
    let Some(inner) = lower
        .strip_prefix("rgba(")
        .and_then(|s| s.strip_suffix(')'))
    else {
        return false;
    };
    if inner.contains(')') {
        return false;
    }
    let Some((_, last)) = inner.rsplit_once(',') else {
        return false;
    };
    let last = last
        .trim_start_matches(is_js_space)
        .trim_end_matches(is_js_space);
    let Some(rest) = last.strip_prefix('0') else {
        return false;
    };
    rest.is_empty()
        || (rest.len() > 1 && rest.starts_with('.') && rest[1..].bytes().all(|b| b == b'0'))
}

/// `dedupeByTime`: points sharing a time keep the last one.
fn dedupe_by_time(entry: &PlotEntry) -> Vec<&PlotPoint> {
    let mut last: HashMap<u64, usize> = HashMap::new();
    for (i, p) in entry.data.iter().enumerate() {
        last.insert(p.time.to_bits(), i);
    }
    if last.len() == entry.data.len() {
        return entry.data.iter().collect();
    }
    let keep: HashSet<usize> = last.into_values().collect();
    entry
        .data
        .iter()
        .enumerate()
        .filter(|(i, _)| keep.contains(i))
        .map(|(_, p)| p)
        .collect()
}

/// The raw plots (`context.plots` before the model) for the comparison
/// harness: `[{key, title, data: [[time, value, color], ...]}]`.
pub fn raw_plots(plots: &PlotStore) -> Json {
    Json::Arr(
        plots
            .ordered()
            .into_iter()
            .map(|e| {
                let mut j = Json::obj().with("key", e.key.as_str());
                if !matches!(e.title, Value::Undef) {
                    j.push("title", Json::from(&e.title));
                }
                j.with(
                    "data",
                    Json::Arr(
                        e.data
                            .iter()
                            .map(|p| {
                                Json::Arr(vec![
                                    Json::Num(p.time),
                                    recorded(&p.value),
                                    Json::from(&p.color()),
                                ])
                            })
                            .collect(),
                    ),
                )
            })
            .collect(),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn colours_and_slugs() {
        assert!(visible_color("#F23645FF"));
        assert!(visible_color("#2962ff"));
        assert!(!visible_color("#F2364500"));
        assert!(!visible_color("rgba(1,2,3, 0.00)"));
        assert!(visible_color("rgba(1,2,3,0.5)"));
        assert!(!visible_color(" na "));
        assert_eq!(slug("a  b\tc"), "a-b-c");
        let mut ids = Ids::default();
        assert_eq!(ids.next("x", "line", " T "), "x:line:t#0");
        assert_eq!(ids.next("x", "line", "t"), "x:line:t#1");
    }
}
