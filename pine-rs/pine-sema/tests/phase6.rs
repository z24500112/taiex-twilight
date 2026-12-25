// SPDX-License-Identifier: AGPL-3.0-only

//! Phase 6 end to end: the stateful built-ins (`ta.*`, `fixnan`,
//! `math.sum`), on values the JavaScript engine gave for the same scripts
//! and bars (`pine-rs/tools/dump-transpiled.mjs <script> 6 --raw`, the bars
//! of DESIGN.md §0.3). Each test names the trap of DESIGN.md §4 it pins.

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

/// Each plot's values as JavaScript's `String` prints them.
fn run(body: &str, n: usize) -> Vec<Vec<String>> {
    let program = compile(&source(body)).unwrap_or_else(|e| panic!("{e}"));
    let mut vm = Vm::new(&program, BarData::new(bars(n)));
    vm.run().unwrap_or_else(|e| panic!("{e}"));
    vm.into_state()
        .plots
        .ordered()
        .into_iter()
        .map(|e| e.data.iter().map(|p| text(&p.value)).collect())
        .collect()
}

fn text(v: &Value) -> String {
    match v {
        Value::Undef => "<undefined>".into(),
        other => other.to_js_string().as_str().to_string(),
    }
}

fn run_error(body: &str, n: usize) -> String {
    let program = compile(&source(body)).unwrap_or_else(|e| panic!("{e}"));
    let mut vm = Vm::new(&program, BarData::new(bars(n)));
    vm.run().expect_err("an error").message
}

fn refused(body: &str) -> String {
    match compile(&source(body)) {
        Err(e @ CompileError::Unsupported { .. }) => e.to_string(),
        Err(e) => panic!("not a refusal: {e}"),
        Ok(_) => panic!("compiled"),
    }
}

/// The first set: windows (double-double sums, the compensated variance),
/// the EMA seed, RSI, a WMA, a site evaluated three times a bar in a loop
/// (the last call wins, §4 T31), `ta.change(bool)` as a number (T37), a view
/// `close[1]` (T114), `fixnan` (T12).
#[test]
fn first_set_on_the_reference_bars() {
    let p = run(
        "plot(ta.sma(close[1], 2), \"a\")\nplot(ta.ema(close, 3), \"b\")\nplot(ta.rsi(close, 3), \"c\")\nplot(ta.wma(close, 3), \"d\")\nplot(ta.stdev(close, 3), \"e\")\nv = 0.0\nfor i = 0 to 2\n    v += ta.sma(close, 2)\nplot(v, \"f\")\nplot(ta.crossover(close, open) ? 1 : 0, \"g\")\nplot(ta.change(close > open), \"h\")\nplot(fixnan(bar_index % 2 == 0 ? na : close), \"i\")",
        6,
    );
    assert_eq!(p[0], ["NaN", "NaN", "99.5", "102.5", "103", "103.5"]);
    assert_eq!(p[1], ["NaN", "NaN", "101", "101.5", "103.25", "103.125"]);
    assert_eq!(p[2], ["NaN", "NaN", "NaN", "75", "84", "61.76470588235294"]);
    assert_eq!(
        p[3],
        ["NaN", "NaN", "102", "102.5", "103.83333333333333", "103.5"]
    );
    assert_eq!(
        p[4],
        [
            "NaN",
            "NaN",
            "2.449489742783178",
            "1.2472191289250523",
            "1.247219128924323",
            "1.2472191289250523"
        ]
    );
    assert_eq!(p[5], ["NaN", "298.5", "307.5", "309", "310.5", "312"]);
    assert_eq!(p[6], ["0", "0", "1", "0", "1", "0"]);
    assert_eq!(p[7], ["NaN", "0", "1", "-1", "1", "-1"]);
    assert_eq!(p[8], ["NaN", "101", "101", "102", "102", "103"]);
}

/// One state per call path and site (§1.7): a function called from two
/// places; a site in an untaken `?:` branch does not see the bar (T30);
/// `ta.macd`'s tuple; a built-in variable as an argument has a state of its
/// own (T113); `highestbars` is `-0` on the current bar (T35).
#[test]
fn paths_laziness_tuples_and_getters() {
    let p = run(
        "f(x) => ta.sma(x, 2) + ta.cum(1)\nplot(f(close), \"a\")\nplot(bar_index % 2 == 0 ? f(open) : 0, \"b\")\nplot(bar_index % 2 == 0 ? ta.cum(1) : -1, \"c\")\n[m, s, h] = ta.macd(close, 2, 3, 2)\nplot(m, \"m\")\nplot(h, \"h\")\nplot(ta.sma(ta.accdist, 2), \"d\")\nplot(ta.accdist, \"e\")\nplot(1 / ta.highestbars(3), \"hb\")",
        6,
    );
    assert_eq!(p[0], ["NaN", "101.5", "105.5", "107", "108.5", "110"]);
    assert_eq!(p[1], ["NaN", "0", "103", "0", "106", "0"]);
    assert_eq!(p[2], ["1", "-1", "2", "-1", "3", "-1"]);
    assert_eq!(
        p[3],
        [
            "NaN",
            "NaN",
            "1.5",
            "0.6666666666666714",
            "0.8055555555555571",
            "0.22685185185184764"
        ]
    );
    assert_eq!(
        p[4],
        [
            "NaN",
            "NaN",
            "NaN",
            "-0.4166666666666643",
            "-0.09259259259259289",
            "-0.22376543209876748"
        ]
    );
    assert_eq!(p[5], ["NaN", "-1000", "-830", "-763", "-762", "-1033"]);
    assert_eq!(p[6], ["-1000", "-1000", "-660", "-866", "-658", "-1408"]);
    assert_eq!(
        p[7],
        ["NaN", "NaN", "-Infinity", "-1", "-Infinity", "-Infinity"]
    );
}

/// §4 T122: the momentum length checks (`G_`), with the `#main()` frame.
#[test]
fn momentum_length_errors() {
    assert_eq!(
        run_error("plot(ta.change(close, bar_index > 3 ? 0 : 1))", 6),
        "RE10001 · Error on bar 4: Invalid value of the 'length' argument (0) in the ''change'' function. It must be > 0.（第 3 行） at #main():3"
    );
    assert_eq!(
        run_error("plot(ta.roc(close, 5001))", 2),
        "RE10004 · Error on bar 0: The roc function references too many historical candles (5001), the limit is 5000.（第 3 行） at #main():3"
    );
    assert_eq!(
        run_error("plot(ta.roc(close * 1, 5001))", 2),
        "RE10004 · Error on bar 0: The 'roc'->'offset' function references too many historical candles (5001), the limit is 5000.（第 3 行） at #main():3"
    );
    assert_eq!(
        run_error("n = bar_index > 3 ? na : 1\nplot(ta.change(close, n))", 6),
        "RE10003 · Error on bar 4: Invalid value of the 'length' argument in the ''change'' function. It must not be na（第 4 行） at #main():4"
    );
    // §4 T120: an array of a fractional length.
    assert_eq!(
        run_error("plot(ta.stdev(close, 2.5))", 6),
        "Invalid array length"
    );
}

/// §4 T113, T115: refusals.
#[test]
fn refused_forms() {
    // As an argument inside a function it is hoisted since phase 7
    // (`phase7.rs`), inside an argument's expression since M4 (T188).
    assert!(compile(&source("plot(ta.sma(ta.wad * 2, 3))")).is_ok());
    assert_eq!(
        refused("f() => strategy.equity\nplot(f())"),
        "not supported yet: a function returning a constant getter (the getter function itself) at 3:8"
    );
}

/// §4 T116: `c := color.new(c, t)` still sees `c` constant and folds its
/// transparency (99.9 → 99: alpha 3).
#[test]
fn assigned_colour_folds_in_its_own_value() {
    let program = compile(&source(
        "v4 = #ABCDEF80\nif true\n    v4 := color.new(v4, 99.9)\nplot(v4)",
    ))
    .unwrap();
    let mut vm = Vm::new(&program, BarData::new(bars(1)));
    vm.run().unwrap();
    let plots = vm.into_state().plots;
    let p = plots.ordered();
    assert_eq!(text(&p[0].data[0].value), "#ABCDEF03");
}

/// §4 T118: the constant checks walk `for … in` bodies.
#[test]
fn constant_checks_in_for_in_bodies() {
    match compile(&source(
        "a = array.from(1.0)\nfor x in a\n    y = x / -0.0\nplot(close)",
    )) {
        Err(CompileError::Error(m)) => assert_eq!(
            m,
            "Failed to transpile Pine Script version 6: Division by zero"
        ),
        other => panic!("{other:?}"),
    }
}

/// §4 T119: a global passed as is to a user call in the inline record of
/// a lazy call, in a function's own `return`, is captured at entry.
#[test]
fn capture_in_a_lazy_inline_record() {
    let program = compile(&source(
        "var arr = array.new<float>(0)\nf(p) => p.size()\ng(x) => (barstate.isconfirmed ? color.rgb(300, f(arr), 0, 0) : color.black)\nc = g(1)\nplot(close, color = c)",
    ))
    .unwrap();
    let g = program.functions.iter().find(|f| f.name == "g").expect("g");
    assert!(
        g.captures
            .iter()
            .any(|(_, c)| matches!(c, pine_vm::ir::Capture::Global(_))),
        "{:?}",
        g.captures
    );
}

/// `math.sum`: a whole length uses the window of the site's values, a
/// fractional one walks the source's history.
#[test]
fn math_sum_windows_and_walks() {
    let p = run(
        "plot(math.sum(close, 2), \"a\")\nplot(math.sum(close, 1.5), \"b\")",
        4,
    );
    assert_eq!(p[0], ["NaN", "199", "205", "206"]);
    assert_eq!(p[1], ["NaN", "199", "205", "206"]);
}

/// §4 T126: the arms of a switch statement with a discriminant directly in
/// a function's body (or directly in an arm of one) return their values
/// through a twice-walked `return`: a global passed as is in a lazy operand
/// there is captured at entry; not in an `if` block, a loop or a switch
/// value (probes; phase-6 fuzzer `seed 63` script 154).
#[test]
fn switch_statement_arms_are_walked_twice() {
    let program = compile(&source(
        "v0 = close * 2\nv1 = close * 3\nv2 = close * 4\nf(p) =>\n    switch bar_index % 3\n        1 =>\n            (p > 1 ? 1 : nz(v0))\n    p\ng(p) =>\n    switch bar_index % 2\n        1 =>\n            switch bar_index % 3\n                1 =>\n                    (p > 1 ? 1 : nz(v1))\n            2\n    p\nh(p) =>\n    if p > 0\n        switch bar_index % 3\n            1 =>\n                (p > 1 ? 1 : nz(v2))\n    p\nk(p) =>\n    x = switch bar_index % 3\n        1 => (p > 1 ? 1 : nz(v0))\n        => 0\n    p\nplot(f(close) + g(close) + h(close) + k(close))",
    ))
    .unwrap();
    let captured = |name: &str| {
        program
            .functions
            .iter()
            .find(|f| f.name == name)
            .expect("function")
            .captures
            .len()
    };
    assert_eq!(captured("f"), 1);
    assert_eq!(captured("g"), 1);
    assert_eq!(captured("h"), 0);
    assert_eq!(captured("k"), 0);
}

/// §4 T114: a computed offset is `$.stockHistoryOffset(...)` hoisted apart
/// and passed as is (na: the series itself); the history of a literal is a
/// record of it (`ta.param(1.5, 1)`).
#[test]
fn computed_offsets_and_literal_history() {
    let p = run(
        "x = close * 2\nplot(ta.sma(x[bar_index % 3], 2), \"a\")\nplot(ta.sma((1.5)[1], 2), \"b\")\nplot(ta.sma(x[bar_index % 2 == 0 ? na : 1], 2), \"c\")",
        6,
    );
    assert_eq!(p[0], ["NaN", "196", "196", "200", "204", "204"]);
    assert_eq!(p[1], ["NaN", "NaN", "1.5", "1.5", "1.5", "1.5"]);
    assert_eq!(p[2], ["NaN", "196", "202", "208", "209", "210"]);
}

/// A tuple built-in's arguments are re-associated (§4 T1; phase-6 fuzzer
/// `seed 6` script 313); `time[k]` among the arguments of a function's
/// returned `T.new(...)` is `$.get(time.__value, k)`, its real history
/// (§4 T84, `seed 6` script 801); a function returning a built-in variable
/// of `ta` returns the getter itself: refused (T86, `seed 6` script 639).
#[test]
fn tuples_reassociate_and_returned_getters() {
    let p = run(
        "x = close * 0 + 0.1\n[m, s, h] = ta.bb(x + (0.2 + 0.3), 1, 0)\nplot(m, \"m\")\ntype T\n    float f\nmk(x) => T.new(time[1])\no = mk(1)\nplot(o.f, \"t\")",
        3,
    );
    assert_eq!(
        p[0],
        [
            "0.6000000000000001",
            "0.6000000000000001",
            "0.6000000000000001"
        ]
    );
    assert_eq!(p[1], ["NaN", "1767574800000", "1767661200000"]);
    assert_eq!(
        refused("f(x) => ta.vwap\nplot(f(1))"),
        "not supported yet: a function returning a constant getter (the getter function itself) at 3:9"
    );
}

/// A built-in value itself is a function where some histories take their offset
/// (§4 T230).
#[test]
fn a_getter_is_no_offset() {
    for source in [
        "plot(ta.obv[ta.tr])",
        "plot((close > open)[math.pi] ? 1 : 0)",
        "f() => close[ta.tr]\nplot(f())",
        "plot(close[(ta.obv)])",
    ] {
        let e = refused(source);
        assert!(
            e.starts_with("not supported yet: a built-in value itself as a history offset"),
            "{source}: {e}"
        );
    }
}

/// `ta.rci` (`jG`): Spearman's rank correlation over the window of the
/// calls; its length must be a simple int (CE10123, §4 T122).
#[test]
fn rank_correlation_index() {
    let p = run("plot(ta.rci(close, 3), \"a\")", 6);
    assert_eq!(
        p[0],
        [
            "NaN",
            "NaN",
            "NaN",
            "49.99999999999999",
            "49.99999999999999",
            "49.99999999999999"
        ]
    );
    assert_eq!(
        compile(&source("plot(ta.rci(close, bar_index % 3 + 2))")).unwrap_err().to_string(),
        "第 3 行，第 20 欄：Cannot call \"ta.rci\" with argument \"length\"=\"call \"operator +\" (series int)\". An argument of \"series int\" type was used but a \"simple int\" is expected. (CE10123)"
    );
}
