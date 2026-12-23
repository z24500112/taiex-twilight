// SPDX-License-Identifier: AGPL-3.0-only

//! `request.security()` end to end (M3): the snippets of `m3a-cases.txt`
//! (phase A) and `m3b-cases.txt` (every position; bools, texts, colours) give
//! what the JavaScript engine gave for them (`*.json`, written by
//! `tools/pin-m3.mjs`), with the same reads, each made once, over the host's
//! protocol; and again with every call kept in the slices (`--keep-calls`).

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

    fn run(&mut self, pinned: &Value, source: &str) -> Run {
        self.send(
            &json!({"kind": "execute", "source": source, "instanceId": "screener",
            "request": {"mode": "static", "bars": pinned["bars"], "market": pinned["market"], "props": {}, "inputs": {}}}),
        );
        let mut run = Run::default();
        loop {
            let m = self.receive();
            match m["kind"].as_str().expect("a kind") {
                "read" => {
                    let args = m["args"].as_array().expect("arguments");
                    let words = args.iter().filter_map(Value::as_str);
                    let resource = m["resource"].as_str().expect("a resource");
                    let key: Vec<&str> = [resource].into_iter().chain(words).collect();
                    if resource == "bars" {
                        run.reads
                            .push(json!([resource, args[0], args[1], args[2]]).to_string());
                    }
                    let answer = &pinned["answers"][key.join(" ")];
                    // A message of another kind may come first.
                    self.send(&json!({"kind": "context", "id": 7, "select": ["plots"]}));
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
                "error" => {
                    run.error = m["message"].as_str().map(str::to_string);
                    break;
                }
                "done" => break,
                _ => {}
            }
        }
        // The questions asked while the run waited are answered after it.
        for _ in 0..run.reads.len() {
            while self.receive()["kind"] != "reply" {}
        }
        run
    }
}

fn text(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Number(n) => pine_num::js::number_to_string(n.as_f64().expect("a number")),
        Value::Object(o) if o.contains_key("$undef") => "undefined".into(),
        Value::Object(o) => o["$num"].as_str().expect("a number").to_string(),
        other => other.to_string(),
    }
}

const PHASE_A: &str = include_str!("m3a-cases.json");
const PHASE_B: &str = include_str!("m3b-cases.json");

fn replay(cases: &str, args: &[&str]) {
    let pinned: Value = serde_json::from_str(cases).expect("cases");
    let cases = pinned["cases"].as_array().expect("cases");
    let mut host = Host::start(args);
    let mut failures = Vec::new();
    for case in cases {
        let run = host.run(&pinned, case["source"].as_str().expect("a source"));
        let mut reads = run.reads.clone();
        reads.sort();
        let once = reads.windows(2).all(|w| w[0] != w[1]);
        let expected: Vec<String> = case["reads"]
            .as_array()
            .expect("reads")
            .iter()
            .map(|r| {
                let r: Value = serde_json::from_str(r.as_str().expect("a read")).expect("a read");
                r.to_string()
            })
            .collect();
        let logs: Vec<&str> = case["logs"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let same = match case["error"].as_str() {
            Some(e) => run.error.as_deref() == Some(e),
            None => run.error.is_none() && Value::Array(run.plots.clone()) == case["plots"],
        };
        if !same || !once || reads != expected || run.logs != logs {
            failures.push(format!(
                "{}\n{}\n  expected {} {} {expected:?} {logs:?}\n  got {run:?}",
                case["name"], case["source"], case["error"], case["plots"]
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
fn and_with_every_call_kept_in_the_slices() {
    replay(PHASE_A, &["--keep-calls"]);
    replay(PHASE_B, &["--keep-calls"]);
}

/// A script that takes more memory than the process may have ends it with an
/// answer.
#[test]
fn too_much_memory_ends_the_process() {
    let pinned: Value = serde_json::from_str(PHASE_A).expect("cases");
    let mut host = Host::start(&["--memory-limit", "64"]);
    let source = "//@version=6\nindicator(\"t\")\nvar a = array.new<string>()\nfor i = 0 to 400\n    a.push(str.repeat(\"abcdefgh\", 5000) + str.tostring(i + bar_index * 1000))\nplot(a.size())\n";
    let run = host.run(&pinned, source);
    assert_eq!(
        run.error.as_deref(),
        Some("not supported yet: a script that needs this much memory")
    );
    drop(host.input);
    assert_eq!(host.child.wait().expect("an end").code(), Some(3));
}

/// What is left to the JavaScript engine.
#[test]
fn refused_so_far() {
    for (body, message) in [
        // The bounds and the conditions of loops: a promise there (R43).
        (
            "for i = 0 to int(request.security(\"X\", \"D\", close))\n    x = i",
            "request.security() in the bounds or the condition of a loop at 3:18",
        ),
        // A bool or a text in an operand evaluated lazily overflows the
        // JavaScript engine's stack (R43).
        (
            "x = close > 1 ? request.security(\"X\", \"D\", syminfo.ticker) : \"\"\nplot(str.length(x))",
            "request.security() of a bool or a text in an operand evaluated lazily at 3:17",
        ),
        (
            "x = close > 1 and request.security(\"X\", \"D\", close > open)\nplot(x ? 1 : 0)",
            "request.security() of a bool or a text in an operand evaluated lazily at 3:19",
        ),
        // Evaluated in place, only where the condition holds (R44).
        (
            "x = close > 1 ? nz(request.security(\"X\", \"D\", close * 2)) : 1\nplot(x)",
            "request.security() in an argument evaluated lazily at 3:20",
        ),
        // The condition around it leads to another request, which the engine
        // then makes from the requested bars (R45).
        (
            "a = request.security(\"Y\", \"D\", close * 2)\nn = close + 1\nx = 0.0\nif a > 1\n    x := request.security(\"X\", \"D\", n * 2)\nplot(x)",
            "request.security() of an expression that needs another request at 7:10",
        ),
        // Through a global whose history the function captures.
        (
            "a = request.security(\"Y\", \"D\", close * 3)\nf(v) =>\n    b = a[1]\n    request.security(\"X\", \"D\", b + v)\nplot(f(2))",
            "request.security() of an expression that needs another request at 6:5",
        ),
        // A function in the bounds of a loop runs in its caller's frame (T173).
        (
            "f(v) => request.security(\"X\", \"D\", close * v)\ns = 0\nfor i = 0 to int(f(1))\n    s += 1\nplot(s)",
            "request.security() in a function called in the bounds of a loop at 5:18",
        ),
        (
            "half(v) => v / 2\nf(v) =>\n    s = 0\n    for i = 0 to int(half(6))\n        s += 1\n    s + v\nplot(f(10))",
            "a function that writes over another's arguments from the bounds of a loop at 6:22",
        ),
        // The JavaScript text loses the frame of `f` (T172): on the chart, in a
        // slice.
        (
            "g() => close * 2\nf() =>\n    v = 0.0\n    v := g()\n    bar_index\nplot(f())",
            "a function that assigns a variable nothing reads and names no other at 4:1",
        ),
        (
            "g() => close * 2\nf() =>\n    v = 0.0\n    v := g()\n    bar_index\nn = 1\nn += 1\nplot(request.security(\"X\", \"D\", f() + n))",
            "a function that assigns a variable nothing reads and names no other at 4:1",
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
        // One path behind an `await`, two compiled functions (R47).
        (
            "g(x) =>\n    var n = 0\n    n += 1\nh(x) =>\n    a = request.security(\"X\", \"D\", close * 2)\n    g(x) + a\nplot(h(1))\nplot(h(\"a\"))",
            "request.security() ahead of calls in a function called with values of different types at 6:1",
        ),
        (
            "x = request.security(\"X\", \"D\", array.from(close))\nplot(close)",
            "request.security() of a array<float> value at 3:32",
        ),
        (
            "x = request.security(\"X\", \"D\", close, barmerge.gaps_on)\nplot(x)",
            "request.security() with barmerge.gaps_on at 3:39",
        ),
        (
            "x = request.security(\"X\", \"D\", close, currency = \"USD\")\nplot(x)",
            "request.security(currency=) at 3:52",
        ),
        (
            "x = request.security(\"X\", \"D\", close, calc_bars_count = 5)\nplot(x)",
            "request.security(calc_bars_count=) at 3:57",
        ),
        (
            "x = request.security(\"X\", \"D\", request.security(\"Y\", \"D\", close))\nplot(x)",
            "request.security() inside another request at 3:32",
        ),
        (
            "y = request.security(\"Y\", \"D\", close)\nx = request.security(\"X\", \"D\", ta.sma(y, 2))\nplot(x)",
            "request.security() of an expression that needs another request at 4:5",
        ),
        (
            "x = request.security(\"X\", \"D\", ta.tr)\nplot(x)",
            "request.security() of ta.tr itself at 3:32",
        ),
        (
            "x = request.security_lower_tf(\"X\", \"1\", close)\nplot(x.size())",
            "request.security_lower_tf() at 3:5",
        ),
        (
            "f(x) =>\n    label.new(bar_index, x)\n    x\nplot(request.security(\"X\", \"D\", f(close)))",
            "request.security() of a value a drawing makes at 6:6",
        ),
        // A label within what a collection holds, and beside another error
        // (R37).
        (
            "d(x) =>\n    label.new(bar_index, x)\n    x\nvar q = array.new_float(0)\nq.push(d(close))\nplot(request.security(\"\", \"60\", q.size() > 0 ? 1.0 : 2.0))",
            "request.security() of a value a drawing makes at 8:6",
        ),
        (
            "f() => nothing\nlabel.new(bar_index, 1)\nplot(request.security(\"\", \"60\", close))",
            "request.security() in a script with drawings and another error at 5:6",
        ),
        // Names of the generated text that several functions share, or a
        // local shares with a built-in function, decide where the operand
        // runs (R40).
        (
            "sz(x) =>\n    q = array.new_float(0)\n    q.push(x)\n    q.size()\nw = sz(close) + 0.0\nc = close\nk(x) => w[1] + x\nm(x) => c[1] + x\nplot(k(1))\nplot(request.security(\"\", \"60\", m(close)))",
            "request.security() of an expression whose locals share their names at 12:6",
        ),
        (
            "sz(x) =>\n    q = array.new_float(0)\n    q.push(x)\n    q.size()\ny = for i = 0 to 1\n    sum = sz(i)\n    sum + 1\nplot(y)\nplot(request.security(\"\", \"60\", math.sum(close, 2)))",
            "request.security() of an expression whose locals share their names at 11:6",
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
