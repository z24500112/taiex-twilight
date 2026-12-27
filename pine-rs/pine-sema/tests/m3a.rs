// SPDX-License-Identifier: AGPL-3.0-only

//! The slices of `request.security()` as compiled (M3, phase A;
//! `pine-rs/DESIGN-M3.md` §M1.5, §M1.6, §M8.5.3). What they give is compared
//! with the JavaScript engine in `pine-host/tests/m3a.rs`.

use pine_sema::{compile_with, Options};
use pine_vm::ir::{Plan, PriceColumn, Program, SlotInfo};

fn compiled(body: &str, drop_calls: bool) -> Program {
    let source = format!("//@version=6\nindicator(\"t\")\n{body}\n");
    let options = Options {
        drop_calls,
        short: false,
        ..Options::default()
    };
    compile_with(&source, options, &pine_sema::NoLibraries)
        .unwrap_or_else(|e| panic!("{e}\n{source}"))
}

/// The slice of the script's request `i`.
fn slice(program: &Program, i: usize) -> &Program {
    match &program.requests[i].plan {
        Plan::Run(slice) => slice,
        other => panic!("no slice: {other:?}"),
    }
}

/// The names of the variables a program has.
fn names(slots: &[SlotInfo]) -> Vec<&str> {
    let mut names: Vec<&str> = slots
        .iter()
        .map(|s| s.name.as_str())
        .filter(|n| n.starts_with("glb1_"))
        .map(|n| &n[5..])
        .collect();
    names.sort_unstable();
    names
}

/// Whether the call `u = f(...)` above a request that does not need it is
/// left out of the request's slice.
fn dropped(function: &str, call: &str) -> bool {
    let body = format!(
        "{function}\nlen = input.int(5)\nu = {call}\na = request.security(\"X\", \"60\", ta.sma(close, 3))\nplot(a)\nplot(u)"
    );
    let kept = compiled(&body, false);
    assert_eq!(slice(&kept, 0).functions.len(), 1, "{function}");
    slice(&compiled(&body, true), 0).functions.is_empty()
}

#[test]
fn a_slice_ends_at_its_request() {
    let p = compiled(
        "var n = 0\nn += 1\nx = high - low\na = request.security(\"X\", \"60\", n + 0)\ny = x * 2\nn += 1\nb = request.security(\"X\", \"60\", y + n)\nplot(a)\nplot(b)",
        true,
    );
    let first = slice(&p, 0);
    assert_eq!(names(&first.slots), ["n"]);
    assert_eq!(first.dump().matches("set glb1_n").count(), 1);
    let second = slice(&p, 1);
    assert_eq!(names(&second.slots), ["n", "x", "y"]);
    assert_eq!(second.dump().matches("set glb1_n").count(), 2);
    // The chart has lost both operands: nothing reads `y`.
    assert!(!p.dump().contains("set glb1_y"));
    assert!(p
        .main
        .stmts
        .iter()
        .all(|s| s.prelude.iter().all(|p| !matches!(
            p,
            pine_vm::ir::Step::Operand(_) | pine_vm::ir::Step::Capture { .. }
        ))));
}

/// The history of a slot is what the slice reads of it.
#[test]
fn the_history_is_analysed_again() {
    let p = compiled(
        "x = close * 2\na = request.security(\"X\", \"60\", x + 1)\nb = request.security(\"X\", \"60\", x[3] + 1)\nplot(a)\nplot(b)\nplot(x[20])",
        true,
    );
    let history = |p: &Program| -> u32 {
        let x = p.slots.iter().find(|s| s.name == "glb1_x");
        x.expect("x").history
    };
    assert_eq!(history(&p), 20);
    assert_eq!(history(slice(&p, 0)), 0);
    assert_eq!(history(slice(&p, 1)), 3);
}

#[test]
fn candles_need_no_script() {
    let p = compiled(
        "a = request.security(\"X\", \"60\", close[2])\n[b, c] = request.security(\"X\", \"60\", [time, high])\nd = request.security(\"X\", \"60\", close * 2)\nplot(a + b + c + d)",
        true,
    );
    let columns = |i: usize| match &p.requests[i].plan {
        Plan::Columns(c) => c
            .iter()
            .map(|c| match c {
                PriceColumn::Price(s, k) => format!("{}[{k}]", s.name()),
                PriceColumn::Symbol(name) => name.to_string(),
            })
            .collect(),
        _ => Vec::new(),
    };
    assert_eq!(columns(0), ["close[2]"]);
    assert_eq!(columns(1), ["time[0]", "high[0]"]);
    assert!(columns(2).is_empty());
    assert!(p.requests[2].direct.is_some());
}

#[test]
fn calls_that_cannot_fail_go() {
    for (function, call) in [
        ("f(x) => x + 1", "f(close)"),
        // Lengths that are known: a literal, an input, arithmetic of them.
        ("f(x, n) => ta.ema(x, n) - ta.sma(x, n)[1]", "f(close, len)"),
        ("f(x, n) => ta.highest(x, n * 2 + 1)", "f(close, 5)"),
        (
            "f(x) =>\n    var m = 0.0\n    m := math.max(m, x)\n    if x > x[1]\n        m := nz(m[2]) * 0.5\n    m",
            "f(close)",
        ),
        (
            "f(x) =>\n    d = switch\n        x > 1 => 1\n        => 2\n    d",
            "f(close)",
        ),
        ("f(x) =>\n    [a, b, c] = ta.macd(x, 2, 3, 4)\n    a + b", "f(close)"),
        ("f(x) => x > 1 ? na : bar_index", "f(close)"),
        // A computed offset with a known value.
        ("f(x, n) => x[n]", "f(close, 3)"),
    ] {
        assert!(dropped(function, call), "kept: {function}");
    }
}

#[test]
fn calls_that_may_fail_stay() {
    for (function, call) in [
        ("f(x, n) => x[n]", "f(close, bar_index % 3)"),
        ("f(x, n) => ta.ema(x, n)", "f(close, bar_index % 3)"),
        ("f(x, n) => ta.ema(x, n)", "f(close, 0)"),
        ("f(x, n) => ta.ema(x, n)", "f(close, 2.5)"),
        ("f(x) => str.length(x + \"a\")", "f(str.tostring(close))"),
        ("f(x) =>\n    a = array.from(x)\n    a.get(0)", "f(close)"),
        (
            "f(x) =>\n    s = 0.0\n    for i = 0 to 2\n        s += x[i]\n    s",
            "f(close)",
        ),
        (
            "f(x) =>\n    if x < 0\n        runtime.error(\"x\")\n    x",
            "f(close)",
        ),
        ("f(x) =>\n    log.info(\"x\")\n    x", "f(close)"),
        ("f(x) => x + ta.obv", "f(close)"),
        ("f(x) => math.random(0, 1, 5) + x", "f(close)"),
    ] {
        assert!(!dropped(function, call), "dropped: {function}");
    }
}

/// One call of a function may fail and another not: its lengths are those of
/// every call.
#[test]
fn a_function_is_judged_by_all_its_calls() {
    let p = compiled(
        "f(x, n) => ta.ema(x, n)\nu = f(close, 3)\nv = f(high, bar_index)\na = request.security(\"X\", \"60\", ta.sma(close, 3))\nplot(a)",
        true,
    );
    assert_eq!(slice(&p, 0).dump().matches("f[_fn").count(), 2);
}

/// What a kept statement reads stays with it.
#[test]
fn a_failing_statement_keeps_what_it_reads() {
    let p = compiled(
        "var a = array.from(1.0, 2.0)\nx = a.get(bar_index)\nf(v) => v * 2\nu = f(x)\nr = request.security(\"X\", \"60\", ta.sma(close, 3))\nplot(r)",
        true,
    );
    // The call goes, the read of the array it was the only one to need, stays:
    // it may fail.
    let s = slice(&p, 0);
    assert!(s.functions.is_empty());
    assert_eq!(names(&s.slots), ["a", "x"]);
}

/// A slice for bars to come keeps the requests it leaves out (R46), and of the rest what
/// it needs: a chart that goes on is calculated as fast as any.
#[test]
fn a_slice_that_goes_on_keeps_only_the_requests() {
    let source = "//@version=6\nindicator(\"t\")\nf(s) => request.security(s, \"W\", ta.rsi(close, 14))\nu = ta.ema(close, 50)\nk = f(close > 0 ? \"A\" : \"B\")\nv = ta.sma(k, 3) + u\na = request.security(\"X\", \"60\", ta.wma(close, 3))\nplot(a)\nplot(v)\n";
    let compiled = |goes_on: bool| {
        let options = Options {
            goes_on,
            short: false,
            ..Options::default()
        };
        compile_with(source, options, &pine_sema::NoLibraries).expect("a program")
    };
    let calls = |p: &Program| {
        let (all, names) = (p.dump(), ["ta.ema", "ta.sma", "ta.rsi", "ta.wma"]);
        names.map(|n| all.matches(n).count())
    };
    let history = compiled(false);
    assert!(!pine_sema::goes_on_alike(&history));
    let plain = slice(&history, 1);
    assert_eq!(calls(plain), [0, 0, 0, 1]);
    assert!(plain.functions.is_empty());
    let going = compiled(true);
    let kept = slice(&going, 1);
    assert!(kept.forming.is_none());
    assert_eq!(calls(kept), [0, 0, 0, 1], "{}", kept.dump());
    assert_eq!(kept.functions.len(), 1);
    assert!(
        kept.dump().contains("request 0 not made"),
        "{}",
        kept.dump()
    );
}
