// SPDX-License-Identifier: AGPL-3.0-only

//! What TradingView was seen to do with blocks that give a value, with the first
//! value of a `var` and with the past in functions and branches
//! (`testdata/pine-tv-taiwan-value-blocks-20261226.json`): two plots that are the
//! same on every bar, the values of the last bar where these do not depend on
//! prices, and the errors of its compiler with their places
//! (`tools/value-blocks.mjs` does the same with either engine).

use std::io::Write;
use std::process::{Command, Stdio};

use serde_json::Value;

const SEEN: &str = include_str!("../../../testdata/pine-tv-taiwan-value-blocks-20261226.json");

/// The error of each script, if any, and the values of its plots.
fn run(sources: &[&str]) -> Vec<(Option<String>, Vec<Vec<Value>>)> {
    let mut pinned: Value = serde_json::from_str(include_str!("phase8-cases.json")).expect("bars");
    // Forty of them, a day apart.
    let few = pinned["bars"].as_array().expect("bars").clone();
    let day = 86_400_000;
    let bars = (0..40).map(|i| {
        let mut bar = few[i % few.len()].clone();
        let start = few[0]["time"].as_i64().expect("a time") + i as i64 * day;
        let length = bar["closeTime"].as_i64().unwrap() - bar["time"].as_i64().unwrap();
        bar["time"] = start.into();
        bar["closeTime"] = (start + length).into();
        bar
    });
    pinned["bars"] = bars.collect();
    let mut input = String::new();
    for source in sources {
        let message = serde_json::json!({"kind": "execute", "source": source, "instanceId": "screener",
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
    let mut out = Vec::new();
    let mut plots = Vec::new();
    for line in std::str::from_utf8(&output.stdout).expect("text").lines() {
        let m: Value = serde_json::from_str(line).expect("a message");
        match m["kind"].as_str().expect("a kind") {
            "__raw" => {
                let list = m["plots"].as_array().expect("plots").iter();
                plots = list
                    .filter(|p| !p["key"].as_str().expect("a key").starts_with("__"))
                    .map(|p| {
                        let data = p["data"].as_array().expect("data");
                        data.iter().map(|d| d[1].clone()).collect()
                    })
                    .collect();
            }
            kind @ ("done" | "error") => {
                let error = (kind == "error").then(|| m["message"].to_string());
                out.push((error, std::mem::take(&mut plots)));
            }
            _ => {}
        }
    }
    assert_eq!(out.len(), sources.len());
    out
}

fn same(a: &Value, b: &Value) -> bool {
    match (a.as_f64(), b.as_f64()) {
        (Some(a), Some(b)) => (a - b).abs() < 1e-6,
        (None, None) => true,
        _ => false,
    }
}

#[test]
fn pairs_are_the_same_on_every_bar() {
    let seen: Value = serde_json::from_str(SEEN).expect("cases");
    let pairs = seen["pairs"].as_array().expect("pairs");
    let source = |c: &'static str| move |p: &Value| p[c].as_str().expect("a text").to_string();
    let sources: Vec<String> = pairs.iter().map(source("source")).collect();
    let sources: Vec<&str> = sources.iter().map(String::as_str).collect();
    let mut failures = Vec::new();
    for (pair, (error, plots)) in pairs.iter().zip(run(&sources)) {
        let name = source("name")(pair);
        match (error, plots.as_slice()) {
            (Some(e), _) => failures.push(format!("{name}: {e}")),
            (None, [a, b]) => {
                assert!(!a.is_empty(), "{name}");
                if let Some(bar) = a.iter().zip(b).position(|(a, b)| !same(a, b)) {
                    failures.push(format!("{name}: bar {bar}: {} and {}", a[bar], b[bar]));
                }
            }
            (None, other) => failures.push(format!("{name}: {} plots", other.len())),
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn last_values() {
    let seen: Value = serde_json::from_str(SEEN).expect("cases");
    // This engine takes version 6 alone.
    let six = |c: &&Value| c["source"].as_str().unwrap().starts_with("//@version=6");
    let values: Vec<&Value> = seen["values"]
        .as_array()
        .expect("values")
        .iter()
        .filter(six)
        .collect();
    let sources: Vec<&str> = values
        .iter()
        .map(|c| c["source"].as_str().unwrap())
        .collect();
    let mut failures = Vec::new();
    for (case, (error, plots)) in values.iter().zip(run(&sources)) {
        let name = &case["name"];
        if let Some(error) = error {
            failures.push(format!("{name}: {error}"));
            continue;
        }
        let last = case["last"].as_array().expect("the last values");
        let given: Vec<&Value> = plots.iter().filter_map(|p| p.last()).collect();
        if given.len() != last.len() || !given.iter().zip(last).all(|(a, b)| same(a, b)) {
            failures.push(format!("{name}: {given:?}, on TradingView {last:?}"));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

#[test]
fn the_compiler_s_errors_and_their_places() {
    let seen: Value = serde_json::from_str(SEEN).expect("cases");
    let cases = seen["cases"].as_array().expect("cases");
    let sources: Vec<&str> = cases
        .iter()
        .map(|c| c["source"].as_str().unwrap())
        .collect();
    let mut failures = Vec::new();
    for (case, (error, _)) in cases.iter().zip(run(&sources)) {
        let name = &case["name"];
        let (code, at) = (&case["tradingview"]["error"], &case["tradingview"]["at"]);
        let given = error.unwrap_or_default();
        let Some(code) = code.as_str() else {
            if !given.is_empty() {
                failures.push(format!("{name}: {given}"));
            }
            continue;
        };
        if !given.contains(code) {
            failures.push(format!("{name}: {code} expected: {given}"));
        }
        if let Some((line, column)) = at.as_str().and_then(|a| a.split_once(':')) {
            if !given.contains(&format!("第 {line} 行，第 {column} 欄")) {
                failures.push(format!("{name}: at {line}:{column}: {given}"));
            }
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}

/// Each `for … in` has variables of its own, whatever they are called (T261: the
/// JavaScript engine shares those of one name, so no case of its is kept).
#[test]
fn loops_have_their_own_variables() {
    let pairs = [
        (
            "for in over a call",
            "s = 0.0\nfor x in array.from(1, 2)\n    w = close * x + bar_index\n    s += nz(w[1])\nfor y in array.from(3, 4)\n    w = open * y\n    s += nz(w[1])\nplot(s)",
            "s = 0.0\nfor x in array.from(1, 2)\n    w1 = close * x + bar_index\n    s += nz(w1[1])\nfor y in array.from(3, 4)\n    w2 = open * y\n    s += nz(w2[1])\nplot(s)",
        ),
        (
            "for in over a variable",
            "s = 0.0\na = array.from(1, 2)\nfor x in a\n    w = close * x + bar_index\n    s += nz(w[1])\nfor y in a\n    w = open * y\n    s += nz(w[1])\nplot(s)",
            "s = 0.0\na = array.from(1, 2)\nfor x in a\n    w1 = close * x + bar_index\n    s += nz(w1[1])\nfor y in a\n    w2 = open * y\n    s += nz(w2[1])\nplot(s)",
        ),
        (
            "for in then a declaration of the name after it",
            "s = 0.0\nfor x in array.from(1, 2)\n    w = close * x + bar_index\n    s += nz(w[1])\nw = open * 3\nplot(s)\nplot(w)\nplot(w[1])",
            "s = 0.0\nfor x in array.from(1, 2)\n    w1 = close * x + bar_index\n    s += nz(w1[1])\nw = open * 3\nplot(s)\nplot(w)\nplot(w[1])",
        ),
        (
            "var in for in bodies",
            "s = 0.0\nfor x in array.from(1, 2)\n    var w = 0\n    w += 1\n    s += w\nfor y in array.from(3, 4)\n    var w = 100\n    w += 1\n    s += w\nplot(s)",
            "s = 0.0\nfor x in array.from(1, 2)\n    var w1 = 0\n    w1 += 1\n    s += w1\nfor y in array.from(3, 4)\n    var w2 = 100\n    w2 += 1\n    s += w2\nplot(s)",
        ),
        (
            "in a function and a block, with a switch",
            "f(a) =>\n    s = 0.0\n    for x in array.from(1, 2)\n        w = close * x + a\n        if x > 1\n            z = w[1]\n            s += nz(z)\n        switch x\n            1 =>\n                k = w\n                s += nz(k[1])\n    for y in array.from(1, 2)\n        w = open * y\n        s += nz(w[1])\n    s\nplot(f(1))\nif close > open\n    t = 0.0\n    for [i, x] in array.from(5, 6)\n        w = i + x + bar_index\n        t += nz(w[1])\n    for x in array.from(7)\n        w = x\n        t += nz(w[1])\n    label.new(bar_index, t, str.tostring(t))\nplot(f(2))",
            "f(a) =>\n    s = 0.0\n    for x in array.from(1, 2)\n        w1 = close * x + a\n        if x > 1\n            z = w1[1]\n            s += nz(z)\n        switch x\n            1 =>\n                k = w1\n                s += nz(k[1])\n    for y in array.from(1, 2)\n        w2 = open * y\n        s += nz(w2[1])\n    s\nplot(f(1))\nif close > open\n    t = 0.0\n    for [i, x] in array.from(5, 6)\n        w3 = i + x + bar_index\n        t += nz(w3[1])\n    for x in array.from(7)\n        w4 = x\n        t += nz(w4[1])\n    label.new(bar_index, t, str.tostring(t))\nplot(f(2))",
        ),
        (
            "a var and a plain variable of one name",
            "s = 0.0\nfor x in array.from(1, 2)\n    var w = 0.0\n    w += x\n    s += nz(w[1])\nfor y in array.from(3, 4)\n    w = open * y\n    s += nz(w[1])\nfor [i, y] in array.from(3, 4)\n    var w = 9.0\n    w += 1\n    s += w\nplot(s)",
            "s = 0.0\nfor x in array.from(1, 2)\n    var w1 = 0.0\n    w1 += x\n    s += nz(w1[1])\nfor y in array.from(3, 4)\n    w2 = open * y\n    s += nz(w2[1])\nfor [i, y] in array.from(3, 4)\n    var w3 = 9.0\n    w3 += 1\n    s += w3\nplot(s)",
        ),
    ];
    let script = |body: &str| format!("//@version=6\nindicator(\"t\")\n{body}\n");
    for (name, one, own) in pairs {
        let (one, own) = (script(one), script(own));
        let given = run(&[&one, &own]);
        assert_eq!(given[0].0, None, "{name}");
        assert_eq!(given[0], given[1], "{name}");
        assert!(!given[0].1.is_empty(), "{name}");
    }
}
