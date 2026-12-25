// SPDX-License-Identifier: AGPL-3.0-only

//! `request.security()` end to end (M3): the snippets of `m3a-cases.txt`
//! (phase A), `m3b-cases.txt` (every position; bools, texts, colours),
//! `m3c-cases.txt` (requests in requests, objects, `calc_bars_count`, the
//! clock, tables; §M14), `m3d-cases.txt` (tickers, gaps, the bars within a
//! bar, no dynamic requests; §M15), `m3-review-cases.txt` and `m3d-review-cases.txt` (of the reviews of phases B and D), `m4a-cases.txt` (drawings, outputs and the rest of the core),
//! `m5-cases.txt`, `m5-forms-cases.txt` and `m5-forms-review-cases.txt` (strategies),
//! `m6-cases.txt` (libraries, `indicator(timeframe=)`, footprints) and
//! `m3-tv-cases.txt` (checked on TradingView) give what the JavaScript engine
//! gave for them (`*.json`, written by `tools/pin-m3.mjs`), with the same
//! reads, each made once, over the host's protocol; and again with every call
//! kept in the slices (`--keep-calls`).

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, ChildStdout, Command, Stdio};

use serde_json::{json, Value};

struct Host {
    child: Child,
    input: ChildStdin,
    output: BufReader<ChildStdout>,
}

/// What a run gave: the error, the plots' values, the logs, the reads of
/// bars.
#[derive(Debug, Default)]
struct Run {
    error: Option<String>,
    plots: Vec<Value>,
    logs: Vec<String>,
    reads: Vec<String>,
    /// The `events` and `seed` reads, as they came.
    data: Vec<String>,
    /// The model's tables, without their numbers.
    tables: Vec<Value>,
    /// Every drawing of the model as `tools/pin-m3.mjs` writes it.
    drawings: Vec<String>,
    /// The marks of the trades, and the broker's state after every bar.
    trades: Vec<String>,
    broker: Vec<String>,
}

/// A drawing: its keys in order, without the numbers the engines give.
fn drawn(v: &Value) -> String {
    match v {
        Value::Object(o) if o.contains_key("$num") || o.contains_key("$undef") => text(v),
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            let known = |k: &&&String| {
                let number = k.ends_with("id") || k.ends_with("Id");
                let line = ["line1", "line2"].contains(&k.as_str());
                !(number || line) && o[**k].get("$undef").is_none()
            };
            let parts = keys.iter().filter(known);
            let parts: Vec<String> = parts.map(|k| format!("{k}:{}", drawn(&o[*k]))).collect();
            format!("{{{}}}", parts.join(","))
        }
        Value::Array(items) => {
            let items: Vec<String> = items.iter().map(drawn).collect();
            format!("[{}]", items.join(","))
        }
        v => text(v),
    }
}

impl Host {
    fn start(args: &[&str]) -> Host {
        let mut child = Command::new(env!("CARGO_BIN_EXE_pine-host"))
            .arg("--raw-plots")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("pine-host");
        let input = child.stdin.take().expect("stdin");
        let output = BufReader::new(child.stdout.take().expect("stdout"));
        Host {
            child,
            input,
            output,
        }
    }

    fn send(&mut self, message: &Value) {
        writeln!(self.input, "{message}").expect("written");
    }

    fn receive(&mut self) -> Value {
        let mut line = String::new();
        // A process that stops for its memory writes on a line of its own.
        while line.trim().is_empty() {
            line.clear();
            let read = self.output.read_line(&mut line).expect("a line");
            assert!(read > 0, "the host ended");
        }
        serde_json::from_str(&line).unwrap_or_else(|_| panic!("no message: {line:?}"))
    }

    fn run(&mut self, pinned: &Value, case: &Value) -> Run {
        let source = case["source"].as_str().expect("a source");
        self.send(
            &json!({"kind": "execute", "source": source, "instanceId": "screener",
            "request": {"mode": "static", "bars": pinned["bars"], "market": pinned["market"], "now": pinned["now"],
                "props": {}, "inputs": {}}}),
        );
        let (mut run, mut questions) = (Run::default(), 0);
        loop {
            let m = self.receive();
            match m["kind"].as_str().expect("a kind") {
                "read" => {
                    let args = m["args"].as_array().expect("arguments");
                    if m["resource"] == "library" {
                        let path = args.iter().map(word).collect::<Vec<_>>().join("/");
                        let answer = match case["libraries"][&path].as_str() {
                            Some("//=== null\n") => json!({"value": null}),
                            Some(source) => json!({"value": source}),
                            None => json!({"error": "找不到腳本或指定的函式庫版本", "status": 404}),
                        };
                        self.send(
                            &json!({"kind": "data", "id": m["id"], "value": answer["value"],
                            "error": answer["error"], "status": answer["status"]}),
                        );
                        continue;
                    }
                    let words = args.iter().filter(|a| !a.is_object()).map(word);
                    let resource = m["resource"].as_str().expect("a resource");
                    // A window has bars of its own; with `ranges` every range.
                    let window = args.get(2).filter(|r| r.is_object()).and_then(|r| {
                        let from = r.get("from").map_or(String::new(), word);
                        match r["limit"].is_number() {
                            true if resource == "footprints" => Some(vec![
                                word(&r["limit"]),
                                word(&r["to"]),
                                word(&r["ticksPerRow"]),
                            ]),
                            true => Some(vec![word(&r["limit"]), word(&r["to"])]),
                            false if pinned["ranges"] == true => Some(vec![from, word(&r["to"])]),
                            false => None,
                        }
                    });
                    let key: Vec<String> = [resource.to_string()]
                        .into_iter()
                        .chain(words)
                        .chain(window.into_iter().flatten())
                        .collect();
                    if resource == "bars" {
                        run.reads
                            .push(json!([resource, args[0], args[1], args[2]]).to_string());
                    }
                    if ["events", "seed"].contains(&resource) {
                        run.data.push(key.join(" "));
                    }
                    let answer = &pinned["answers"][key.join(" ")];
                    // A message of another kind may come first.
                    self.send(&json!({"kind": "context", "id": 7, "select": ["plots"]}));
                    questions += 1;
                    self.send(
                        &json!({"kind": "data", "id": m["id"], "value": answer["value"],
                        "error": answer["error"], "status": answer["status"]}),
                    );
                }
                "logs" => {
                    let entry = |l: &Value| {
                        let field = |k: &str| l[k].as_str().expect("text").to_string();
                        field("level") + " " + &field("text")
                    };
                    run.logs = m["value"]
                        .as_array()
                        .expect("logs")
                        .iter()
                        .map(entry)
                        .collect();
                }
                "__raw" => {
                    for p in m["plots"].as_array().expect("plots") {
                        let data = p["data"].as_array().expect("data");
                        let values: Vec<String> = data.iter().map(|d| text(&d[1])).collect();
                        run.plots.push(json!([p["key"], values.join("|")]));
                    }
                }
                "__strategy" => {
                    let bars = m["bars"].as_array().into_iter().flatten();
                    run.broker = bars.map(drawn).collect();
                }
                "model" => {
                    let trades = m["value"]["trades"].as_array().into_iter().flatten();
                    run.trades = trades.map(drawn).collect();
                    for kind in [
                        "labels",
                        "lines",
                        "boxes",
                        "linefills",
                        "polylines",
                        "tables",
                    ] {
                        let all = m["value"][kind].as_array().into_iter().flatten();
                        run.drawings
                            .extend(all.map(|d| format!("{kind} {}", drawn(d))));
                    }
                    let tables = m["value"]["tables"].as_array().into_iter().flatten();
                    run.tables = tables.cloned().collect();
                    for t in &mut run.tables {
                        t.as_object_mut().expect("a table").remove("id");
                    }
                }
                "error" => {
                    run.error = m["message"].as_str().map(str::to_string);
                    break;
                }
                "done" => break,
                _ => {}
            }
        }
        // The questions asked while the run waited are answered after it.
        for _ in 0..questions {
            while self.receive()["kind"] != "reply" {}
        }
        run
    }
}

fn word(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        v => text(v),
    }
}

fn text(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Number(n) => pine_num::js::number_to_string(n.as_f64().expect("a number")),
        Value::Object(o) if o.contains_key("$undef") => "undefined".into(),
        Value::Object(o) => o["$num"].as_str().expect("a number").to_string(),
        // The four prices of a candle, as `Array.prototype.join`.
        Value::Array(items) => items.iter().map(text).collect::<Vec<_>>().join(","),
        other => other.to_string(),
    }
}

const PHASE_A: &str = include_str!("m3a-cases.json");
const PHASE_B: &str = include_str!("m3b-cases.json");
const PHASE_C: &str = include_str!("m3c-cases.json");
const PHASE_D: &str = include_str!("m3d-cases.json");
const REVIEW: &str = include_str!("m3-review-cases.json");
const REVIEW_D: &str = include_str!("m3d-review-cases.json");
const DRAWINGS: &str = include_str!("m4a-cases.json");
const REVIEW_DRAWINGS: &str = include_str!("m4a-review-cases.json");
const DATA: &str = include_str!("m4b-cases.json");
const REVIEW_DATA: &str = include_str!("m4b-review-cases.json");
const STRATEGIES: &str = include_str!("m5-cases.json");
const FORMS: &str = include_str!("m5-forms-cases.json");
/// Of the review of M5.
const REVIEW_STRATEGIES: &str = include_str!("m5-forms-review-cases.json");
/// Libraries, `indicator(timeframe=)`, footprints and the odds and ends (M6).
const LIBRARIES: &str = include_str!("m6-cases.json");
const TRADINGVIEW: &str = include_str!("m3-tv-cases.json");

fn replay(cases: &str, args: &[&str]) {
    let pinned: Value = serde_json::from_str(cases).expect("cases");
    let cases = pinned["cases"].as_array().expect("cases");
    let mut host = Host::start(args);
    let mut failures = Vec::new();
    for case in cases {
        let run = host.run(&pinned, case);
        let mut reads = run.reads.clone();
        reads.sort();
        let once = reads.windows(2).all(|w| w[0] != w[1]);
        let mut expected: Vec<String> = case["reads"]
            .as_array()
            .expect("reads")
            .iter()
            .map(|r| {
                let r: Value = serde_json::from_str(r.as_str().expect("a read")).expect("a read");
                r.to_string()
            })
            .collect();
        expected.sort();
        let logs: Vec<&str> = case["logs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let data = case["data"].as_array().cloned().unwrap_or_default();
        let data = data == run.data || case["data"].is_null();
        let same = match case["error"].as_str() {
            Some(e) => run.error.as_deref() == Some(e),
            None => {
                let tables = case["tables"].as_array().cloned().unwrap_or_default();
                let model = match case["drawings"].as_array() {
                    Some(drawings) => run.drawings == *drawings,
                    None => run.tables == tables,
                };
                let traded = case["trades"].is_null()
                    || case["trades"] == json!(run.trades)
                        && (case["broker"].is_null() || case["broker"] == json!(run.broker));
                let plots = Value::Array(run.plots.clone()) == case["plots"];
                run.error.is_none() && plots && model && traded
            }
        };
        if !same || !data || !once || reads != expected || run.logs != logs {
            failures.push(format!(
                "{}\n{}\n  expected {} {} {expected:?} {logs:?} {} {}\n  got {run:?}",
                case["name"],
                case["source"],
                case["error"],
                case["plots"],
                case["drawings"],
                case["data"]
            ));
        }
    }
    drop(host.input);
    host.child.wait().expect("an end");
    assert!(
        failures.is_empty(),
        "{} of {}:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n\n")
    );
}

#[test]
fn the_requests_give_what_the_javascript_engine_gives() {
    replay(PHASE_A, &[]);
}

#[test]
fn and_in_every_position() {
    replay(PHASE_B, &[]);
}

#[test]
fn and_on_the_bars_of_other_requests() {
    replay(PHASE_C, &[]);
}

#[test]
fn and_on_other_bars_and_within_a_bar() {
    replay(PHASE_D, &[]);
}

/// M4: the drawings, the outputs and the rest of the core; what they leave in
/// the model too.
#[test]
fn and_with_drawings() {
    replay(DRAWINGS, &[]);
}

/// M4: the requests of data, the datasets they read in their order.
#[test]
fn and_of_data() {
    replay(DATA, &[]);
}

/// M5: strategies, the broker's state after every bar too.
#[test]
fn and_of_strategies() {
    replay(STRATEGIES, &["--strategy"]);
    replay(STRATEGIES, &["--strategy", "--keep-calls"]);
    replay(FORMS, &[]);
}

/// M6: libraries, `indicator(timeframe=)`, footprints, and the rest.
#[test]
fn and_with_libraries() {
    replay(LIBRARIES, &[]);
}

#[test]
fn and_what_the_reviews_asked() {
    replay(REVIEW, &[]);
    replay(REVIEW_D, &[]);
    replay(REVIEW_DRAWINGS, &[]);
    replay(REVIEW_DATA, &[]);
    replay(REVIEW_STRATEGIES, &[]);
}

/// Each of these plots a value next to one that TradingView gives the same,
/// titled `… stored`.
#[test]
fn and_what_tradingview_was_asked() {
    replay(TRADINGVIEW, &[]);
    let pinned: Value = serde_json::from_str(TRADINGVIEW).expect("cases");
    let mut pairs = 0;
    for case in pinned["cases"].as_array().expect("cases") {
        let plots = case["plots"].as_array().expect("plots");
        let source = case["source"].as_str().expect("a source");
        let titles: Vec<&str> = source
            .lines()
            .filter(|l| l.starts_with("plot("))
            .map(|l| l.rsplit('"').nth(1).unwrap_or(""))
            .collect();
        for (k, title) in titles.iter().enumerate() {
            let stored = format!("{title} stored");
            if let Some(other) = titles.iter().position(|t| *t == stored) {
                assert_eq!(plots[k][1], plots[other][1], "{title}: {source}");
                pairs += 1;
            }
        }
    }
    assert!(pairs > 40, "{pairs}");
}

#[test]
fn and_with_every_call_kept_in_the_slices() {
    for cases in [
        PHASE_A,
        PHASE_B,
        PHASE_C,
        PHASE_D,
        REVIEW,
        REVIEW_D,
        REVIEW_DRAWINGS,
        TRADINGVIEW,
        DRAWINGS,
        DATA,
        REVIEW_DATA,
        LIBRARIES,
    ] {
        replay(cases, &["--keep-calls"]);
    }
}

/// A script that takes more memory than the process may have ends it with an
/// answer.
#[test]
fn too_much_memory_ends_the_process() {
    let pinned: Value = serde_json::from_str(PHASE_A).expect("cases");
    let mut host = Host::start(&["--memory-limit", "32"]);
    let source = "//@version=6\nindicator(\"t\")\nvar a = array.new<string>()\nfor i = 0 to 100\n    a.push(str.repeat(\"abcdefgh\", 5000) + str.tostring(i + bar_index * 1000))\nplot(a.size())\n";
    let run = host.run(&pinned, &json!({"source": source}));
    assert_eq!(
        run.error.as_deref(),
        Some("not supported yet: a script that needs this much memory")
    );
    drop(host.input);
    assert_eq!(host.child.wait().expect("an end").code(), Some(3));
}

/// What a run of a strategy leaves to the JavaScript engine: only the values
/// tell.
#[test]
fn refused_on_the_way() {
    let pinned: Value = serde_json::from_str(STRATEGIES).expect("cases");
    let mut host = Host::start(&[]);
    for (body, message) in [
        (
            "var a = array.new<float>(4, 1)\nvar b = a.slice(0, 2)\nplot(b.sum())",
            "a slice in a var with calc_on_order_fills = true",
        ),
        (
            "type T\n    int a = 0\nvarip t = T.new()\nplot(t.a)",
            "a varip object with calc_on_order_fills = true",
        ),
        (
            "polyline.new(array.from(chart.point.from_index(0, 1), chart.point.from_index(1, 2)))",
            "a polyline with calc_on_order_fills = true",
        ),
    ] {
        let source = format!(
            "//@version=6\nstrategy(\"t\", calc_on_order_fills = true)\nstrategy.entry(\"R\", bar_index % 2 == 0 ? strategy.long : strategy.short)\n{body}\n"
        );
        let run = host.run(&pinned, &json!({"source": source}));
        let message = format!("not supported yet: {message}");
        assert_eq!(run.error, Some(message), "{body}");
    }
    drop(host.input);
    host.child.wait().expect("an end");
}

/// What is left to the JavaScript engine.
#[test]
fn refused_so_far() {
    for (body, message) in [
        // Made anew at every test, with another operand (T234).
        (
            "i = 0\nwhile i < request.security(\"X\", \"D\", close + i)\n    i += 1\nplot(i)",
            "request.security() in the condition of a loop that changes it at 4:11",
        ),
        // The history of a field has no methods in JavaScript (T236).
        (
            "type T\n    volume_row r\nfp = request.footprint(5)\nvar t = T.new()\nplot(na(t.r[1]) ? na : t.r[1].up_price())",
            "this call at 7:24",
        ),
        // The function that reads the value, not the value (T86).
        (
            "f() => strategy.position_size\nplot(f())",
            "a function returning a constant getter (the getter function itself) at 3:8",
        ),
        // A field of what a method gives (T233).
        (
            "type P\n    float x = 1\nmethod m(P this) => this\nf(P p) => p.m().x\nplot(f(P.new()))",
            "a field of what a method gives as a function's result at 6:11",
        ),
        // A footprint is no number, na or not.
        (
            "c() => ta.cum(1)\nf(string id) =>\n    a = request.security(syminfo.tickerid, \"60\", c())\n    b = request.footprint(100, 70)\n    nz(a) + nz(b)\nv = 0.0\nfor id in array.from(\"TOTAL_REVENUE\", \"NET_INCOME\")\n    v += f(id) + f(id)\nplot(v)",
            "an operator on a object value at 7:5",
        ),
        // In a loop's header next to a request the calls are hoisted.
        (
            "for i = 0 to int(ta.cum(1))\n    x = i",
            "ta.cum() in a loop header at 3:18",
        ),
        // A variable named like a namespace has no fields, and out of its
        // scope the name alone is nobody's (T148).
        (
            "type P\n    float x = 1\nposition = P.new(3)\nplot(position.x)",
            "\"position.x\" at 6:6",
        ),
        (
            "f(v) =>\n    dayofweek = v * 2\n    dayofweek\nplot(f(1))\nplot(dayofweek)",
            "\"dayofweek\" with another meaning beside it at 7:6",
        ),
        // Only a declaration takes it apart.
        (
            "x = request.security(\"X\", \"D\", [close, open])\nplot(close)",
            "the tuple of a request outside a tuple declaration at 3:5",
        ),
        // The arguments of a `ta.*` keep no place of their own (R36).
        (
            "plot(ta.sma(close[bar_index - 3], int(request.financial(\"X\", \"A\", \"FQ\"))))",
            "request.financial() after an argument that may fail at 3:39",
        ),
        (
            "plot(request.splits(syminfo.tickerid, close))",
            "request.splits() with a float field at 3:39",
        ),
        (
            "x = request.security(\"X\", \"D\", ta.tr)\nplot(x)",
            "request.security() of ta.tr itself at 3:32",
        ),
        // Its text names what it reads, though nothing calls it: those
        // statements run (T174). One that is not compiled may read anything.
        (
            "a = array.from(1.0)\nx = a.get(bar_index)\nf(float v) => ta.sma(x) + v\nplot(close)",
            "a function nothing calls that reads what may fail at 1:1",
        ),
        // The counts of trades are objects (T216).
        (
            "var last = 0\nif bar_index == 3\n    last := strategy.closedtrades\nlog.info(str.tostring(last, \"0.0\"))",
            "str.tostring() of a unknown value at 6:23",
        ),
        (
            "x = switch strategy.closedtrades\n    0 => 1\n    => 2\nplot(x)",
            "a switch over a count of trades at 3:12",
        ),
        (
            "x = strategy.closedtrades\nplot(ta.sma(x, 3))",
            "ta.sma() of a trades value at 4:13",
        ),
        (
            "a = array.new<int>()\na.push(strategy.closedtrades)\nplot(a.size())",
            "array.push() of a trades value at 4:8",
        ),
        // The request does not find the getter (T226).
        (
            "plot(request.security(syminfo.tickerid, \"D\", strategy.equity))",
            "request.security() of strategy.equity itself at 3:46",
        ),
        // Found on the way, of the language core (R34, R31).
        (
            "if close > 1\n    var v = 1\nv = 2\nplot(v)",
            "a var named like \"v\" of the block around it at 4:9",
        ),
        (
            "f(x) => (x[1])[2]\nplot(close)",
            "the history of a history at 3:10",
        ),
    ] {
        let source = format!("//@version=6\nindicator(\"t\")\n{body}\n");
        match pine_sema::compile(&source) {
            Ok(_) => panic!("compiled: {body}"),
            Err(e) => assert_eq!(e.to_string(), format!("not supported yet: {message}")),
        }
    }
}

/// A drawing on the way to what a request is asked for: an error, also within
/// what a collection holds (R37).
#[test]
fn what_draws_is_no_operand() {
    for body in [
        "f(x) =>\n    label.new(bar_index, x)\n    x\nplot(request.security(\"X\", \"D\", f(close)))",
        "d(x) =>\n    label.new(bar_index, x)\n    x\nvar q = array.new_float(0)\nq.push(d(close))\nplot(request.security(\"\", \"60\", q.size() > 0 ? 1.0 : 2.0))",
    ] {
        let source = format!("//@version=6\nindicator(\"t\")\n{body}\n");
        let error = pine_sema::compile(&source).map(|_| ()).expect_err(body);
        assert_eq!(
            error.to_string(),
            "built-in \"label.new\" cannot be used with any parameter of the \"security()\" function. (CE10057)"
        );
    }
}
