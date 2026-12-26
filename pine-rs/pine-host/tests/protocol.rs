// SPDX-License-Identifier: AGPL-3.0-only

//! The host's messages, end to end through the executable.

use std::io::Write;
use std::process::{Command, Stdio};

fn converse(input: &str, args: &[&str]) -> Vec<serde_json::Value> {
    let mut child = Command::new(env!("CARGO_BIN_EXE_pine-host"))
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .expect("pine-host");
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.as_bytes())
        .unwrap();
    let output = child.wait_with_output().unwrap();
    String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|l| serde_json::from_str(l).expect("one JSON object a line"))
        .collect()
}

fn execute(source: &str) -> String {
    let bars = r#"[{"time":1767574800000,"closeTime":1767591000000,"open":100,"high":102,"low":98,"close":101,"volume":null},
        {"time":1767661200000,"closeTime":1767677400000,"open":101,"high":103,"low":{"$num":"-0"},"close":102,"volume":5}]"#
        .replace('\n', "");
    serde_json::json!({"kind": "execute", "source": source, "instanceId": "x",
        "request": {"mode": "static", "bars": serde_json::from_str::<serde_json::Value>(&bars).unwrap(), "props": {}, "inputs": {}}})
    .to_string()
        + "\n"
}

#[test]
fn a_static_run_answers_logs_model_done() {
    let messages = converse(
        &execute("//@version=6\nindicator(\"T\")\nplot(close + volume, \"S\")\n"),
        &["--raw-plots"],
    );
    let kinds: Vec<&str> = messages
        .iter()
        .map(|m| m["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["logs", "__raw", "model", "done"]);
    let model = &messages[2]["value"];
    assert_eq!(model["id"], "x");
    assert_eq!(model["anchorTime"], 1767574800000u64);
    let points = &model["series"][0]["points"];
    // NaN volume: the value is null in the model, NaN in the raw plots.
    assert!(points[0]["value"].is_null());
    assert_eq!(points[1]["value"], 107.0);
    assert_eq!(messages[1]["plots"][0]["data"][0][1]["$num"], "NaN");
}

#[test]
fn prepare_and_unsupported_scripts() {
    let prepare = serde_json::json!({"kind": "prepare", "id": 1, "source": "//@version=6\nindicator(\"P\", overlay=true)\n", "instanceId": "c"});
    let messages = converse(
        &(prepare.to_string()
            + "\n"
            + &execute("//@version=6\nindicator(\"T\")\nplot(ta.sma(request.security(\"X\", \"D\", [close, open]), 2))\n")),
        &[],
    );
    assert_eq!(messages[0]["kind"], "reply");
    assert_eq!(messages[0]["value"]["meta"]["overlay"], true);
    assert_eq!(messages[0]["value"]["props"][0]["defval"], true);
    assert_eq!(messages[1]["kind"], "error");
    assert_eq!(
        messages[1]["message"],
        "not supported yet: the tuple of a request outside a tuple declaration at 3:13"
    );
}

#[test]
fn compile_errors_have_the_engine_text() {
    let messages = converse(
        &execute("//@version=6\nindicator(\"T\")\nplot(close / 0)\n"),
        &[],
    );
    let kinds: Vec<&str> = messages
        .iter()
        .map(|m| m["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["logs", "error"]);
    assert_eq!(
        messages[1]["message"],
        "Failed to transpile Pine Script version 6: Division by zero"
    );
}

/// `execute` of a script with a library, and the answer to its `library` read.
fn execute_with_library(id: u64, library: &str) -> String {
    let answer = serde_json::json!({"kind": "data", "id": id, "value": library}).to_string();
    execute("//@version=6\nindicator(\"T\")\nimport U/Lib/1 as a\nplot(a.f(close), \"S\")\n")
        + &answer
        + "\n"
}

/// One process for stock after stock: the script is compiled once, a run starts
/// anew, and the text of a library is compared.
#[test]
fn one_process_for_many_stocks() {
    let counter = "//@version=6\nindicator(\"T\")\nvar n = 0\nvar q = array.new<float>()\nn += 1\nq.push(close)\nplot(n * 100 + q.size(), \"S\")\n";
    let library =
        |by: u32| format!("//@version=6\nlibrary(\"Lib\")\nexport f(float x) => x * {by}\n");
    let input = [
        execute(counter),
        execute(counter),
        execute_with_library(1, &library(2)),
        execute_with_library(2, &library(2)),
        execute_with_library(3, &library(3)),
        execute(counter),
    ]
    .concat();
    let messages = converse(&input, &["--timing"]);
    let of = |kind: &str| -> Vec<&serde_json::Value> {
        messages.iter().filter(|m| m["kind"] == kind).collect()
    };
    assert!(of("error").is_empty(), "{:?}", of("error"));
    let last = |m: &serde_json::Value| m["value"]["series"][0]["points"][1]["value"].clone();
    let values: Vec<_> = of("model").into_iter().map(last).collect();
    assert_eq!(values, [202.0, 202.0, 204.0, 204.0, 306.0, 202.0]);
    assert_eq!(of("read").len(), 3, "a library is asked for on every run");
    let done = of("done");
    assert_eq!(done.len(), 6);
    assert!(done.iter().all(|d| d["reusable"] == true));
}
