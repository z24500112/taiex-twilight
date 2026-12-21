// SPDX-License-Identifier: AGPL-3.0-only

//! Phase 1 end to end: source → IR → bars → context.plots, on behaviour
//! probed in the JavaScript engine (`pine-rs/tools/dump-transpiled.mjs`).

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

/// The values each plot recorded, by key.
fn run(body: &str, n: usize) -> Vec<(String, Vec<Value>)> {
    let source = format!("//@version=6\nindicator(\"T\")\n{body}\n");
    let program = compile(&source).unwrap_or_else(|e| panic!("{e}"));
    let mut vm = Vm::new(&program, BarData::new(bars(n)));
    vm.run().unwrap();
    vm.into_state()
        .plots
        .ordered()
        .into_iter()
        .map(|e| {
            (
                e.key.clone(),
                e.data.iter().map(|p| p.value.clone()).collect(),
            )
        })
        .collect()
}

fn nums(values: &[Value]) -> Vec<f64> {
    values.iter().map(|v| v.as_num().expect("number")).collect()
}

#[test]
fn re_association_changes_the_sum() {
    // PineTS emits 0.1 + (0.2 + 0.3) as 0.1 + 0.2 + 0.3 (DESIGN.md §4 T1).
    let plots = run("plot(0.1 + (0.2 + 0.3))\nplot(0.1 - (0.2 - 0.3))", 1);
    assert_eq!(nums(&plots[0].1), [0.6000000000000001]);
    assert_eq!(nums(&plots[1].1), [0.1 - (0.2 - 0.3)]);
}

#[test]
fn comparisons_and_logic() {
    let plots = run(
        "plot(0.1 + 0.2 == 0.3 ? 1 : 0)\nplot(na == true ? 1 : 0)\nplot(close > open and high > 0 ? 1 : 0)\nplot(not barstate.isfirst)",
        3,
    );
    assert_eq!(nums(&plots[0].1), [1.0, 1.0, 1.0]);
    assert_eq!(nums(&plots[1].1), [0.0, 0.0, 0.0]);
    assert_eq!(nums(&plots[2].1), [0.0, 0.0, 1.0]);
    assert!(matches!(plots[3].1[0], Value::Bool(false)));
    assert!(matches!(plots[3].1[1], Value::Bool(true)));
}

#[test]
fn javascript_values_reach_the_plots() {
    let plots = run("plot(true + 1)\nplot(\"a\" + 1)\nplot(math.round(-0.4))\nplot(1e200 * 1e200)\nx = 1e200\nx *= 1e200\nplot(x)", 1);
    assert_eq!(nums(&plots[0].1), [2.0]);
    assert!(matches!(&plots[1].1[0], Value::Str(s) if s.as_str() == "a1"));
    assert!(nums(&plots[2].1)[0].is_sign_negative());
    assert!(
        nums(&plots[3].1)[0].is_nan(),
        "pine_multiply overflow is na"
    );
    assert_eq!(
        nums(&plots[4].1)[0],
        f64::INFINITY,
        "*= keeps the raw product"
    );
}

#[test]
fn plot_keys_follow_titles_and_call_sites() {
    let plots = run(
        "plot(1, \"T\")\nplot(2, \"T\")\nplot(3)\nplot(4, \"10\")",
        1,
    );
    let keys: Vec<&str> = plots.iter().map(|(k, _)| k.as_str()).collect();
    assert_eq!(keys, ["10", "T", "T#1", "#2"]);
}

#[test]
fn constant_checks() {
    let err = compile("//@version=6\nindicator(\"T\")\ny = 0\nplot(close / y)\n").unwrap_err();
    assert_eq!(
        err,
        CompileError::Error("Failed to transpile Pine Script version 6: Division by zero".into())
    );
    assert!(compile("//@version=6\nindicator(\"T\")\ny = 0\ny := 1\nplot(close / y)\n").is_ok());
    let err =
        compile("//@version=6\nindicator(\"T\")\nplot(math.round(close, 101))\n").unwrap_err();
    assert!(err
        .to_string()
        .ends_with("math.round() precision must be between 0 and 100"));
    assert!(compile("//@version=6\nindicator(\"T\")\nplot(math.round(close, 2.5))\n").is_ok());
}

#[test]
fn later_features_are_refused_with_a_position() {
    for (body, feature) in [
        (
            "m = matrix.new<float>(2, 2)\nx = m.pinv()\nplot(1)",
            "the matrix method pinv() at 4:5",
        ),
        ("if close > open\n    plot(1)", "plot() in a block at 4:5"),
        ("plot(ta.trix(close, 3))", "ta.trix() at 3:6"),
        (
            "plot(barstate.isfirst[1] ? 1 : 0)",
            "the history of a namespace value at 3:6",
        ),
        ("x = 1 and true\nplot(1)", "`and` on a int value at 3:5"),
    ] {
        let err = compile(&format!("//@version=6\nindicator(\"T\")\n{body}\n")).unwrap_err();
        assert!(err.is_unsupported(), "{body}: {err}");
        assert_eq!(
            err.to_string(),
            format!("not supported yet: {feature}"),
            "{body}"
        );
    }
    let err = compile("//@version=5\nindicator(\"T\")\nplot(1)\n").unwrap_err();
    assert!(err.is_unsupported());
}

#[test]
fn ir_dump_shows_the_schedule() {
    let program = compile("//@version=6\nindicator(\"T\")\nx = math.abs(close) + (open > 1 ? math.max(1, 2) : 0)\nplot(x)\n").unwrap();
    assert_eq!(program.hoisted_calls(), ["math.abs", "plot"]);
    assert!(program.dump().contains("math.max[]"), "{}", program.dump());
}

#[test]
fn literal_na_strings_are_empty() {
    // pine-booleans.ts:670-676 (string ?:) and PineTS's code generator
    // (string variables, codegen.ts:990-1002, 1622-1646).
    let plots = run(
        "plot(close < 1e9 ? na : \"V\")\nstring s = na\nplot(s)\nc = #ff0000\nc := na\nplot(c)\ncolor d = na\nplot(d)",
        1,
    );
    for (i, expected) in ["", "", ""].iter().enumerate() {
        assert!(
            matches!(&plots[i].1[0], Value::Str(s) if s.as_str() == *expected),
            "{i}"
        );
    }
    assert!(
        nums(&plots[3].1)[0].is_nan(),
        "a colour declared na stays NaN"
    );
}

#[test]
fn plot_budget_counts_non_constant_colours() {
    let mut body = String::from("tone = close > open ? color.lime : color.red\n");
    for i in 0..32 {
        body.push_str(&format!("plot(close + {i}, color=tone)\n"));
    }
    let source = format!("//@version=6\nindicator(\"T\")\n{body}");
    assert_eq!(compile(&source).unwrap().plot_count, 64);
    body.push_str("plot(open)\n");
    let source = format!("//@version=6\nindicator(\"T\")\n{body}");
    assert_eq!(
        compile(&source).unwrap_err().to_string(),
        "RE10140 · The script creates too many plots (65). The limit is 64."
    );
    // prepare does not count plots.
    assert!(pine_sema::prepare(&source).is_ok());
}
