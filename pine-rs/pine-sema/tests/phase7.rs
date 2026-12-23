// SPDX-License-Identifier: AGPL-3.0-only

//! Phase 7 end to end: labels, markers, backgrounds, price lines, fills,
//! alerts and the model the host reads, on values the JavaScript engine
//! gave for the same scripts and bars (`pine-rs/tools/dump-transpiled.mjs
//! <script> 6 --model`, the bars of DESIGN.md §0.3). Each test names the
//! trap of DESIGN.md §4 it pins.

use pine_draw::model::{build_model, screener_view};
use pine_draw::Json;
use pine_sema::{compile, CompileError};
use pine_vm::{Bar, BarData, Value, Vm};

fn bars(n: usize) -> Vec<Bar> {
    let t0 = 1_767_574_800_000.0;
    (0..n)
        .map(|i| {
            let f = i as f64;
            Bar {
                time: t0 + f * 86_400_000.0,
                close_time: t0 + f * 86_400_000.0 + 16_200_000.0,
                open: 100.0 + f,
                high: 102.0 + f + (i % 3) as f64,
                low: 98.0 + f - (i % 2) as f64,
                close: 98.0 + f + ((i * 7) % 5) as f64,
                volume: 1000.0 + 10.0 * f,
            }
        })
        .collect()
}

fn source(body: &str) -> String {
    format!("//@version=6\nindicator(\"T\")\n{body}\n")
}

struct Run {
    model: Json,
    screener: Json,
    plots: Vec<Vec<String>>,
}

fn run_source(source: &str, n: usize) -> Run {
    let program = compile(source).unwrap_or_else(|e| panic!("{e}"));
    let bars = bars(n);
    let anchor = bars.first().map(|b| b.time);
    let mut vm = Vm::new(&program, BarData::new(bars));
    vm.run().unwrap_or_else(|e| panic!("{e}"));
    let state = vm.into_state();
    let live = state.labels.live();
    let built = build_model(
        "screener",
        &program.decl,
        &state.plots,
        &live,
        &[],
        anchor,
        &[],
    );
    Run {
        screener: screener_view(&built.screener_plots, &state.alerts),
        model: built.model,
        plots: state
            .plots
            .ordered()
            .into_iter()
            .map(|e| e.data.iter().map(|p| text(&p.value)).collect())
            .collect(),
    }
}

fn run(body: &str, n: usize) -> Run {
    run_source(&source(body), n)
}

fn text(v: &Value) -> String {
    match v {
        Value::Undef => "<undefined>".into(),
        other => other.to_js_string().as_str().to_string(),
    }
}

fn get<'a>(j: &'a Json, key: &str) -> Option<&'a Json> {
    match j {
        Json::Obj(fields) => fields.iter().find(|(k, _)| k == key).map(|(_, v)| v),
        _ => None,
    }
}

fn items(j: Option<&Json>) -> &[Json] {
    match j {
        Some(Json::Arr(a)) => a,
        _ => &[],
    }
}

fn s(j: Option<&Json>) -> String {
    match j {
        None => "-".into(),
        Some(j) => {
            let line = j.to_line();
            line.trim_matches('"').to_string()
        }
    }
}

/// A label as `id|xloc|x|y|yloc|text|style|color|noFill|textColor|size|tooltip`.
fn labels(model: &Json) -> Vec<String> {
    items(get(model, "labels"))
        .iter()
        .map(|l| {
            [
                "id",
                "xloc",
                "x",
                "y",
                "yloc",
                "text",
                "style",
                "color",
                "noFill",
                "textColor",
                "size",
                "tooltip",
            ]
            .iter()
            .map(|k| s(get(l, k)))
            .collect::<Vec<_>>()
            .join("|")
        })
        .collect()
}

fn refused(body: &str) -> String {
    match compile(&source(body)) {
        Err(e @ CompileError::Unsupported { .. }) => e.to_string(),
        Err(e) => panic!("not a refusal: {e}"),
        Ok(_) => panic!("compiled"),
    }
}

/// §4 T129: the binder (`sr`) checks positional arguments against the
/// parameters' types: `text = na` ends the signature, so the `xloc` after
/// it is ignored while the named colour applies; a na colour is `null`
/// (`noFill`); a label with na `x`, or na `y` at `yloc.price`, is left out
/// of the model but counts its id; setters store raw values
/// (`set_text(na)` drops the text, a transparent text colour none, a
/// numeric size is named by its pixels).
#[test]
fn the_binder_and_the_model_of_labels() {
    let r = run(
        "a = label.new(bar_index, close, na, xloc.bar_time, color = color.red)\nb = label.new(bar_index, close, \"t\", xloc.bar_index, yloc.abovebar, na, label.style_label_up)\nc = label.new(x = bar_index, y = na, text = \"c\", yloc = yloc.belowbar)\nd = label.new(na, close, \"d\")\ne = label.new(bar_index, na, \"e\")\nvar l1 = label.new(bar_index, close, \"v\")\nlabel.set_text(l1, na)\nvar l2 = label.new(bar_index, close, \"w\", tooltip = \"t\")\nl2.set_tooltip(\"\")\nl2.set_size(12)\nl2.set_style(label.style_none)\nl2.set_textcolor(color.new(color.red, 100))\nplot(close)",
        6,
    );
    let l = labels(&r.model);
    assert_eq!(l.len(), 20);
    assert_eq!(
        &l[..5],
        [
            "screener:label:0#0|bar_index|0|98|price|-|label_down|#F23645FF|false|#ffffff|normal|-",
            "screener:label:1#0|bar_index|0|98|abovebar|t|label_up|-|true|#ffffff|normal|-",
            "screener:label:2#0|bar_index|0|0|belowbar|c|label_down|#2962ff|false|#ffffff|normal|-",
            "screener:label:5#0|bar_index|0|98|price|-|label_down|#2962ff|false|#ffffff|normal|-",
            "screener:label:6#0|bar_index|0|98|price|w|none|#2962ff|false|-|small|-",
        ]
    );
    assert_eq!(
        l[19],
        "screener:label:29#0|bar_index|5|0|belowbar|c|label_down|#2962ff|false|#ffffff|normal|-"
    );
}

/// §4 T130: above `max_labels_count + 5` live labels the oldest are deleted
/// down to `max_labels_count`; `label.all` counts the live ones; a copy of
/// a na label is `undefined` (no label); a `var` label is made once.
#[test]
fn labels_are_collected_above_the_limit_plus_five() {
    let r = run_source(
        "//@version=6\nindicator(\"L2\", overlay=true, max_labels_count=3)\nvar lb = label.new(bar_index, high, \"v\")\nlb.set_x(bar_index)\nvar label keep = na\nif bar_index == 2\n    keep := label.new(bar_index, low, \"k\", xloc=xloc.bar_index, yloc=yloc.belowbar)\nc = label.copy(keep)\nn = array.size(label.all)\nf(x) =>\n    l = label.new(bar_index, x, text = \"f\" + str.tostring(x))\n    l.get_y()\nz = f(close)\nplot(n, \"n\")\nplot(z, \"z\")\nq = lb.get_x()\n",
        6,
    );
    assert_eq!(r.plots[0], ["1", "2", "5", "7", "3", "5"]);
    assert_eq!(r.plots[1], ["98", "101", "104", "102", "105", "103"]);
    let ids: Vec<String> = labels(&r.model)
        .iter()
        .map(|l| l.split('|').take(3).collect::<Vec<_>>().join("|"))
        .collect();
    assert_eq!(
        ids,
        [
            "screener:label:6#0|bar_index|2",
            "screener:label:7#0|bar_index|3",
            "screener:label:8#0|bar_index|2",
            "screener:label:9#0|bar_index|4",
            "screener:label:10#0|bar_index|2",
            "screener:label:11#0|bar_index|5",
        ]
    );
    // The declaration's limit is the setting's default.
    let props = items(get(&r.model, "props"));
    let max = props
        .iter()
        .find(|p| s(get(p, "key")) == "max_labels_count")
        .unwrap();
    assert_eq!(s(get(max, "defval")), "3");
}

/// §4 T131: an unused `var lb = label.new(...)` is removed with its thunk
/// (the label never exists), a non-`var` one stays (the call is an
/// effect); a factory call nested in a `var` initialiser would be a thunk
/// where it is written: refused.
#[test]
fn unused_var_labels_are_never_made() {
    let r = run(
        "var u = label.new(bar_index, close, \"u\")\na = label.new(bar_index, close, \"a\")\nplot(close)",
        6,
    );
    let l = labels(&r.model);
    assert_eq!(l.len(), 6);
    assert!(l.iter().all(|x| x.split('|').nth(5) == Some("a")));
    assert!(l[0].starts_with("screener:label:0#0|"));
    assert!(
        refused("var t = label.get_x(label.new(bar_index, close, \"n\"))\nplot(t)")
            .contains("inside a var initialiser")
    );
}

/// §4 T132: method calls on a label variable: `$.drawingOrNa(lb)?.get_x?.()`
/// is NaN for na (`""` for the text), `$.get(lb, 0)?.copy?.()` copies a
/// label (a new live one) and is `undefined` for na, `?.delete?.()`.
#[test]
fn methods_of_na_and_live_labels() {
    let r = run(
        "label lb = na\nif bar_index > 2\n    lb := label.new(bar_index, close, \"x\")\na = lb.get_x()\nb = lb.get_text()\nc = label.get_text(lb)\nd = label.get_y(lb)\nlb.set_y(close + 1)\ne = lb.copy()\nplot(a, \"a\")\nplot(str.length(b), \"b\")\nplot(str.length(c), \"c\")\nplot(d, \"d\")\nlb.delete()",
        6,
    );
    assert_eq!(r.plots[0], ["NaN", "NaN", "NaN", "3", "4", "5"]);
    assert_eq!(r.plots[1], ["0", "0", "0", "1", "1", "1"]);
    assert_eq!(r.plots[2], ["0", "0", "0", "1", "1", "1"]);
    assert_eq!(r.plots[3], ["NaN", "NaN", "NaN", "102", "105", "103"]);
    let l: Vec<String> = labels(&r.model)
        .iter()
        .map(|l| l.split('|').take(4).collect::<Vec<_>>().join("|"))
        .collect();
    assert_eq!(
        l,
        [
            "screener:label:1#0|bar_index|3|103",
            "screener:label:3#0|bar_index|4|106",
            "screener:label:5#0|bar_index|5|104",
        ]
    );
}

/// §4 T133: markers. `location.absolute` is `"Absolute"`, so a false
/// `plotshape` there has no point options yet is drawn (its value 0);
/// `plotchar` keeps its first call's text and draws 0; `plotarrow` of a
/// bool is not an arrow (circles at `true`); arrows are sized by the
/// largest value and coloured by sign; a shape of 0 is not drawn; two
/// plots titled alike get `title + callsite` keys; marker labels come in
/// the plots' order.
#[test]
fn markers_become_labels() {
    let r = run(
        "plotshape(close > open, \"S\", shape.triangleup, location.absolute, color.green, text = \"up\")\nplotchar(close - open, \"C\", \"x\", location.top, text = \"a\")\nplotarrow(close > open)\nplotarrow(close - open, colorup = color.blue)\nplotshape(0, \"Z\", size = size.large)\nplotchar(0, \"Z\")",
        6,
    );
    let l = labels(&r.model);
    assert_eq!(l.len(), 6 + 6 + 2 + 5 + 6);
    assert_eq!(
        l[2],
        "screener:label:s#2#0|bar_time|1767747600000|1|price|up|triangleup|#4CAF50FF|-|-|small|-"
    );
    assert_eq!(
        l[6],
        "screener:label:c#0#0|bar_time|1767574800000|-2|top|x\\na|none|#2962ff|-|#2962ff|small|-"
    );
    assert_eq!(
        l[12],
        "screener:label:plotarrow#0#0#0|bar_time|1767747600000|0|abovebar|-|circle|#2962ff|-|-|small|-"
    );
    assert_eq!(
        l[14],
        "screener:label:plotarrow#1#0#0|bar_time|1767574800000|-2|abovebar|-|arrowdown|#f23645|-|-|huge|-"
    );
    assert_eq!(
        l[15],
        "screener:label:plotarrow#1#1#0|bar_time|1767747600000|2|belowbar|-|arrowup|#2962FFFF|-|-|huge|-"
    );
    assert_eq!(
        l[19],
        "screener:label:zplotchar#1#0#0|bar_time|1767574800000|0|abovebar|★|none|#2962ff|-|#2962ff|small|-"
    );
    // The value series: hidden from the pane, shown in the Data Window.
    let series = items(get(&r.model, "series"));
    assert_eq!(s(get(&series[0], "id")), "screener:marker-value:s#0");
    assert_eq!(
        get(&series[0], "display").unwrap().to_line(),
        r#"{"pane":false,"priceScale":false,"legend":true,"dataWindow":true}"#
    );
    assert_eq!(s(get(&series[5], "id")), "screener:marker-value:z#1");
}

/// §4 T134: `bgcolor` keeps runs of one visible colour; an `hline` a fill
/// names gets a hidden series; an untitled fill's key is `"fill"`, then
/// the call-site id; a fill's colour per bar is `colors` when it varies.
#[test]
fn backgrounds_price_lines_and_fills() {
    let r = run(
        "bgcolor(close > open ? color.new(color.red, 50) : na)\nh1 = hline(10, \"h\")\nh2 = hline(20)\nfill(h1, h2, color.red)\np1 = plot(close, \"p\")\np2 = plot(open)\nfill(p1, p2)\nfill(p1, p2, color = close > open ? color.red : color.blue)",
        6,
    );
    assert_eq!(
        get(&r.model, "backgrounds").unwrap().to_line(),
        r##"[{"id":"screener:background:bgcolor#0#0","paneId":"unrouted","from":1767747600000,"to":1767834000000,"color":"#F2364580"},{"id":"screener:background:bgcolor#0#1","paneId":"unrouted","from":1767920400000,"to":1768006800000,"color":"#F2364580"}]"##
    );
    assert_eq!(
        get(&r.model, "fills").unwrap().to_line(),
        r##"[{"id":"screener:fill:fill#0","paneId":"unrouted","fromSeriesId":"screener:hline-fill:h#0","toSeriesId":"screener:hline-fill:#1#0","color":"#F23645FF"},{"id":"screener:fill:fill#1","paneId":"unrouted","fromSeriesId":"screener:line:p#0","toSeriesId":"screener:line:#4#0"},{"id":"screener:fill:fill#2","paneId":"unrouted","fromSeriesId":"screener:line:p#0","toSeriesId":"screener:line:#4#0","colors":["#2962FFFF","#2962FFFF","#F23645FF","#2962FFFF","#F23645FF","#2962FFFF"]}]"##
    );
    assert_eq!(
        get(&r.model, "priceLines").unwrap().to_line(),
        r##"[{"id":"screener:hline:h#0","paneId":"unrouted","price":10,"lineStyle":"dashed","title":"h"},{"id":"screener:hline:#1#0","paneId":"unrouted","price":20,"lineStyle":"dashed","title":"#1"}]"##
    );
}

/// §4 T135: `alertcondition` ids count the calls of each bar, a falsy title
/// is `""`, the screener view keeps the last bar's value and the one
/// before it.
#[test]
fn alertconditions_in_the_screener_view() {
    let r = run(
        "alertcondition(close > open, \"\")\nalertcondition(close < open, title = \"b\")\nplot(close)",
        6,
    );
    assert_eq!(
        get(&r.screener, "alerts").unwrap().to_line(),
        r#"[{"id":"alertcondition_0","title":"","bar":5,"value":false,"previous":true},{"id":"alertcondition_1","title":"b","bar":5,"value":true,"previous":false}]"#
    );
}

/// §4 T136: a script without `indicator()` runs (its errors are reported)
/// but makes no model: the host's '腳本沒有輸出'.
#[test]
fn a_script_without_indicator_has_no_model() {
    let program = compile("//@version=6\nx = close + 1\nlabel.new(bar_index, x, \"a\")\n").unwrap();
    assert!(!program.declared);
    let mut vm = Vm::new(&program, BarData::new(bars(3)));
    vm.run().unwrap();
    assert_eq!(vm.into_state().labels.live().len(), 3);
}

/// §4 T137: `runtime.error` (RE10142) names its frame and each user call
/// it leaves (§4 T87).
#[test]
fn runtime_errors_carry_their_frames() {
    let program = compile(&source(
        "g(x) =>\n    if x > 3\n        runtime.error(\"too big \" + str.tostring(x))\n    x * 2\nf(y) =>\n    z = g(y + 1)\n    z\nv = f(bar_index)\nplot(v)",
    ))
    .unwrap();
    let mut vm = Vm::new(&program, BarData::new(bars(6)));
    assert_eq!(
        vm.run().unwrap_err().message,
        "RE10142 · Error on bar 3: too big 4（第 5 行） at g():5 at f():8 at #main():10"
    );
}

/// §4 T113 (implemented in phase 7): a stateful built-in variable written
/// as an argument inside a function body is hoisted ahead of the
/// function's declaration, inside a block ahead of the enclosing statement:
/// it runs on every bar (`ta.pvt` here, while its `ta.sma` runs on even
/// bars only).
#[test]
fn ta_variables_are_hoisted_out_of_blocks_and_functions() {
    let r = run(
        "f(x) => ta.sma(ta.accdist, 2) + x\nplot(f(1), \"a\")\nv = 0.0\nif bar_index % 2 == 0\n    v := ta.sma(ta.pvt, 2)\nplot(v, \"b\")",
        6,
    );
    assert_eq!(r.plots[0], ["NaN", "-999", "-829", "-762", "-761", "-1032"]);
    assert_eq!(
        r.plots[1],
        ["NaN", "0", "NaN", "0", "66.60566854312174", "0"]
    );
}
