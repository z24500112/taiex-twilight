// SPDX-License-Identifier: AGPL-3.0-only

//! Phase 8 end to end: the snippets of `phase8-cases.txt` give what the
//! JavaScript engine gave for them (`phase8-cases.json`, written by
//! `tools/pin-cases.mjs`): the error text, or every value and colour the
//! plots recorded, the Pine Logs and the labels' texts.

use std::collections::BTreeSet;
use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::Value;

fn text(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => pine_num::js::number_to_string(n.as_f64().expect("a number")),
        Value::String(_) => v.to_string(),
        Value::Object(o) if o.contains_key("$undef") => "undefined".into(),
        Value::Object(o) => o["$num"].as_str().expect("a number").to_string(),
        Value::Array(_) => "<object>".into(),
    }
}

#[test]
fn the_snippets_give_what_the_javascript_engine_gives() {
    let pinned: Value = serde_json::from_str(include_str!("phase8-cases.json")).expect("cases");
    let cases = pinned["cases"].as_array().expect("cases");
    let mut input = String::new();
    for case in cases {
        let message = serde_json::json!({"kind": "execute", "source": case["source"], "instanceId": "screener",
            "request": {"mode": "static", "bars": pinned["bars"], "market": pinned["market"], "props": {}, "inputs": {}}});
        input.push_str(&message.to_string());
        input.push('\n');
    }
    let mut child = Command::new(env!("CARGO_BIN_EXE_pine-host"))
        .arg("--raw-plots")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("pine-host");
    let mut stdin = child.stdin.take().expect("stdin");
    let writer = std::thread::spawn(move || stdin.write_all(input.as_bytes()));
    let output = child.wait_with_output().expect("output");
    writer.join().expect("writer").expect("written");
    let mut messages = std::str::from_utf8(&output.stdout)
        .expect("text")
        .lines()
        .map(|l| serde_json::from_str::<Value>(l).expect("a message"));
    let mut failures = Vec::new();
    for case in cases {
        let (mut error, mut plots, mut logs, mut labels) = (None, Vec::new(), Vec::new(), None);
        for m in messages.by_ref() {
            match m["kind"].as_str().expect("a kind") {
                "logs" => {
                    logs = m["value"]
                        .as_array()
                        .expect("logs")
                        .iter()
                        .map(|l| {
                            format!(
                                "{} {}",
                                l["level"].as_str().unwrap(),
                                l["text"].as_str().unwrap()
                            )
                        })
                        .collect();
                }
                "__raw" => {
                    plots = m["plots"]
                        .as_array()
                        .expect("plots")
                        .iter()
                        .map(|p| {
                            let point = |d: &Value| match text(&d[2]).as_str() {
                                "undefined" => text(&d[1]),
                                color => format!("{} {color}", text(&d[1])),
                            };
                            let data = p["data"].as_array().expect("data");
                            let data: Vec<String> = data.iter().map(point).collect();
                            serde_json::json!([p["key"], data.join("|")])
                        })
                        .collect();
                }
                "model" => labels = m["value"]["labels"].as_array().cloned(),
                "error" => {
                    error = m["message"].as_str().map(str::to_string);
                    break;
                }
                "done" => break,
                _ => {}
            }
        }
        let same = match case["error"].as_str() {
            Some(expected) => error.as_deref() == Some(expected),
            None => {
                let texts = |list: &Option<Vec<Value>>| -> BTreeSet<String> {
                    let label = |l: &Value| l["text"].as_str().unwrap_or("").to_string();
                    list.iter().flatten().map(label).collect()
                };
                let shown = texts(&labels);
                let expected = case["texts"].as_array();
                error.is_none()
                    && Value::Array(plots.clone()) == case["plots"]
                    && labels.as_ref().map(Vec::len).unwrap_or(0) as u64
                        == case["labels"].as_u64().unwrap_or(0)
                    && expected
                        .into_iter()
                        .flatten()
                        .all(|t| shown.contains(t.as_str().unwrap()))
            }
        };
        let logged: Vec<&str> = case["logs"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|l| l.as_str().unwrap())
            .collect();
        if !same || logs != logged {
            failures.push(format!(
                "{}\n{}\n  expected {} {}\n  got {error:?} {plots:?} {logs:?}",
                case["name"], case["source"], case["error"], case["plots"]
            ));
        }
    }
    assert!(
        failures.is_empty(),
        "{} of {}:\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n\n")
    );
}

/// What stays refused, with where it is written.
#[test]
fn refused_with_a_position() {
    let refused = |body: &str| -> String {
        let source = format!("//@version=6\nindicator(\"t\")\n{body}\n");
        match pine_sema::compile(&source) {
            Ok(_) => panic!("compiled: {body}"),
            Err(e) => e.to_string(),
        }
    };
    for (body, message) in [
        (
            "fp = request.footprint(100, 70)\ng = fp.copy()\nplot(g.delta())",
            "the method copy() of an object at 4:5",
        ),
        (
            "plot(dividends.future_amount[bar_index])",
            "a computed history offset on a literal at 3:6",
        ),
        ("import a/b/1\nplot(close)", "libraries at 1:1"),
        (
            "x = close[1]\nclose = 5\nplot(x)",
            "\"close\" with another meaning beside it at 3:5",
        ),
        (
            "plot(request.earnings(syminfo.tickerid, close))",
            "request.earnings() with a float field at 3:41",
        ),
    ] {
        assert_eq!(refused(body), format!("not supported yet: {message}"));
    }
}
