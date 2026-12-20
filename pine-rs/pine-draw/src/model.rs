// SPDX-License-Identifier: AGPL-3.0-only

//! The chart model the host reads (DESIGN.md §1.12): vela-pinets'
//! `pineCtxToModel`/`toScene`/`toSeries` as patched by
//! `web/pine-worker-build.ts` (`bv`, `zoe`, `cv`, `Qoe` of the bundle), for
//! the outputs this engine produces so far (`plot` lines).

use std::collections::{HashMap, HashSet};

use pine_vm::ir::Declaration;
use pine_vm::plots::{PlotEntry, PlotStore};
use pine_vm::value::{is_js_space, js_trim};
use pine_vm::Value;

use crate::json::Json;
use crate::plot::DEFAULT_COLOR;

/// `UNTITLED_TITLE`/the indicator title rule of `normalizeContext`.
fn model_title(decl: &Declaration) -> String {
    match &decl.title {
        None => "Indicator".to_string(),
        Some(t) if js_trim(t).is_empty() => "Study".to_string(),
        Some(t) => t.clone(),
    }
}

/// The settings the dialog lists (`propsFor` with the site's Chinese
/// titles), with the declaration's values as defaults.
pub fn props(decl: &Declaration) -> Vec<Prop> {
    let int = |key, title, defval: f64, min: f64, max: f64| Prop {
        key,
        title,
        kind: "int",
        defval: Json::Num(defval),
        min: Some(min),
        max: Some(max),
        options: None,
    };
    let boolean = |key, title, defval: bool| Prop {
        key,
        title,
        kind: "bool",
        defval: Json::Bool(defval),
        min: None,
        max: None,
        options: None,
    };
    let string = |key, title, defval: &str, options: &'static [&'static str]| Prop {
        key,
        title,
        kind: "string",
        defval: Json::Str(defval.to_string()),
        min: None,
        max: None,
        options: Some(options),
    };
    vec![
        boolean("overlay", "疊加於主圖", decl.overlay.unwrap_or(false)),
        string(
            "format",
            "格式",
            decl.format.as_deref().unwrap_or("inherit"),
            &["inherit", "price", "volume", "percent", "mintick"],
        ),
        int(
            "precision",
            "精確度",
            decl.precision.unwrap_or(10.0),
            0.0,
            16.0,
        ),
        string("scale", "價格座標", "right", &["right", "left", "none"]),
        int("max_bars_back", "最大回溯 K 棒數", 0.0, 0.0, 5000.0),
        boolean("explicit_plot_zorder", "依程式順序繪圖", false),
        int("max_lines_count", "線條上限", 50.0, 1.0, 500.0),
        int("max_labels_count", "標籤上限", 50.0, 1.0, 500.0),
        int("max_boxes_count", "方框上限", 50.0, 1.0, 500.0),
        int("max_polylines_count", "多段線上限", 50.0, 1.0, 100.0),
        boolean("dynamic_requests", "動態資料請求", true),
        boolean("behind_chart", "繪於主圖之後", true),
    ]
}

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

/// The worker's answer to `prepare`: `{language, inputs, props, meta,
/// reactsToViewport, token: null}`.
pub fn prepare_reply(decl: &Declaration) -> Json {
    let (props, _) = props_json(decl);
    let meta = Json::obj()
        .with("title", model_title(decl))
        .with("overlay", decl.overlay.unwrap_or(false));
    Json::obj()
        .with("language", "pine")
        .with("inputs", Json::Arr(Vec::new()))
        .with("props", props)
        .with("meta", meta)
        .with("reactsToViewport", false)
        .with("token", Json::Null)
}

/// The model of a static run (`bv` of the bundle). `anchor_time` is the
/// first bar's time.
pub fn build_model(
    instance_id: &str,
    decl: &Declaration,
    plots: &PlotStore,
    anchor_time: Option<f64>,
) -> Json {
    let overlay = decl.overlay.unwrap_or(false);
    let mut model = Json::obj()
        .with("id", instance_id)
        .with("title", model_title(decl));
    if let Some(short) = &decl.shorttitle {
        if !js_trim(short).is_empty() {
            model.push("shorttitle", short.as_str());
        }
    }
    let empty = || Json::Arr(Vec::new());
    model.push("overlay", overlay);
    model.push("paneHint", if overlay { "price" } else { "new" });
    model.push("series", Json::Arr(series(instance_id, plots)));
    for key in [
        "fills",
        "backgrounds",
        "priceLines",
        "lines",
        "boxes",
        "labels",
        "polylines",
        "linefills",
        "tables",
        "inputs",
    ] {
        model.push(key, empty());
    }
    model.push("inputValues", Json::obj());
    if let Some(p) = decl.precision {
        if p.fract() == 0.0 && p.is_finite() {
            model.push("precision", p);
        }
    }
    model.push("format", decl.format.as_deref().unwrap_or("inherit"));
    let (props, values) = props_json(decl);
    model.push("props", props);
    model.push("propValues", values);
    if let Some(t) = anchor_time {
        model.push("anchorTime", t);
    }
    model
}

/// `ids.next(instanceId, kind, title)`: `id:kind:slug#ordinal`, the ordinal
/// counted per kind and lower-cased trimmed title.
#[derive(Default)]
struct Ids {
    ordinals: HashMap<String, u32>,
}

impl Ids {
    fn next(&mut self, instance_id: &str, kind: &str, title: &str) -> String {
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

fn series(instance_id: &str, plots: &PlotStore) -> Vec<Json> {
    let mut ids = Ids::default();
    let mut out = Vec::new();
    for entry in plots.ordered() {
        let title = match &entry.title {
            Some(t) => t.as_str().to_string(),
            None => entry.key.clone(),
        };
        let id = ids.next(instance_id, "line", &title);
        out.push(line_series(entry, id, title));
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

/// `or(c)`: the trimmed colour if visible.
fn norm_color(color: &Value) -> Option<String> {
    match color {
        Value::Str(s) if visible_color(s.as_str()) => Some(js_trim(s.as_str()).to_string()),
        _ => None,
    }
}

/// `stockPinePlotNumber`: a number below 1e100 in magnitude, else null.
fn plot_number(v: &Value) -> Json {
    match v {
        Value::Num(n) if n.abs() < 1e100 => Json::Num(*n),
        _ => Json::Null,
    }
}

/// `cv("line", plot, id, title)` for a plot without style, offset,
/// show_last or display options.
fn line_series(entry: &PlotEntry, id: String, title: String) -> Json {
    let data = dedupe_by_time(entry);
    // Representative colour (`sR`): the first point's non-empty string
    // colour, else the first call's `color` option.
    let representative = data
        .iter()
        .find_map(|p| match &p.color {
            Value::Str(s) if !s.is_empty() => Some(Value::Str(s.clone())),
            _ => None,
        })
        .or_else(|| match entry.option("color") {
            Some(Value::Str(s)) => Some(Value::Str(s.clone())),
            _ => None,
        });
    let color = representative.as_ref().and_then(norm_color);
    let pane = color.is_some();
    let width = match entry.option("linewidth") {
        Some(Value::Num(w)) if w.is_finite() => *w,
        _ => 1.0,
    };
    let any_visible = data.iter().any(|p| norm_color(&p.color).is_some());
    let points: Vec<Json> = data
        .iter()
        .map(|p| {
            let point = Json::obj()
                .with("time", p.time)
                .with("value", plot_number(&p.value));
            match norm_color(&p.color) {
                Some(c) => point.with("color", c),
                None if any_visible => point.with("color", "#00000000"),
                None => point,
            }
        })
        .collect();
    let style = Json::obj()
        .with(
            "color",
            color.clone().unwrap_or_else(|| DEFAULT_COLOR.to_string()),
        )
        .with("width", width)
        .with("lineStyle", "solid")
        .with("pinePlotStyle", "line");
    let display = Json::obj()
        .with("pane", pane)
        .with("priceScale", true)
        .with("legend", true)
        .with("dataWindow", true);
    Json::obj()
        .with("id", id)
        .with("title", title)
        .with("paneId", "unrouted")
        .with("kind", "line")
        .with("points", Json::Arr(points))
        .with("style", style)
        .with("visible", pane)
        .with("display", display)
}

/// `dedupeByTime`: points sharing a time keep the last one.
fn dedupe_by_time(entry: &PlotEntry) -> Vec<&pine_vm::plots::PlotPoint> {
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
                if let Some(t) = &e.title {
                    j.push("title", t.as_str());
                }
                j.with(
                    "data",
                    Json::Arr(
                        e.data
                            .iter()
                            .map(|p| {
                                Json::Arr(vec![
                                    Json::Num(p.time),
                                    Json::from(&p.value),
                                    Json::from(&p.color),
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
