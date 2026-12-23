// SPDX-License-Identifier: AGPL-3.0-only

//! How the requests in functions, blocks and IIFEs are compiled (M3, phase
//! B; `pine-rs/DESIGN-M3.md` §M13). What they give is compared with the
//! JavaScript engine in `pine-host/tests/m3a.rs` (`m3b-cases.txt`).

use pine_sema::{compile, compile_with, Options};
use pine_vm::ir::{Plan, Program, SliceKind};

fn source(body: &str) -> String {
    format!("//@version=6\nindicator(\"t\")\n{body}\n")
}

fn compiled(body: &str) -> Program {
    compile(&source(body)).unwrap_or_else(|e| panic!("{e}\n{body}"))
}

/// The one program of the script's request `i`.
fn slice(program: &Program, i: usize) -> &Program {
    match &program.requests[i].plan {
        Plan::Run(slice) => slice,
        other => panic!("not one program: {other:?}"),
    }
}

/// What the JavaScript engine compiles for the request `i`.
fn kinds(body: &str, i: usize) -> Vec<SliceKind> {
    let options = Options {
        keep_slices: true,
        ..Options::default()
    };
    let program = compile_with(&source(body), options).unwrap_or_else(|e| panic!("{e}\n{body}"));
    program.requests[i].slices.iter().map(|(k, _)| *k).collect()
}

fn count(program: &Program, text: &str) -> usize {
    program.dump().matches(text).count()
}

#[test]
fn a_block_cuts_the_script_at_every_level() {
    let p = compiled(
        "var n = 0\nn += 1\nx = 0.0\nif close > open\n    n += 2\n    x := request.security(\"X\", \"60\", n + 0)\n    n += 4\nelse\n    n += 8\nn += 16\nplot(x)\nplot(n)",
    );
    let s = slice(&p, 0);
    // What stands ahead of it, in the block and around it, and nothing else.
    assert_eq!(count(s, "set glb1_n"), 2, "{}", s.dump());
    assert_eq!(count(s, "if ("), 1);
    assert_eq!(count(s, "else"), 0);
    assert_eq!(count(s, "capture "), 1);
}

#[test]
fn an_operand_that_needs_nothing_around_it_runs_alone() {
    for (operand, kind) in [
        ("close * 2 + bar_index", SliceKind::Projected),
        ("nz(close[1]) - ta.sma(close, 3)", SliceKind::Slice),
        // The tree still has the parts of what the transformer rewrote (R42).
        ("math.pi * close", SliceKind::Slice),
        ("ta.tr * 2", SliceKind::Slice),
        ("n * 2", SliceKind::Slice),
        ("close[bar_index % 3]", SliceKind::Slice),
        ("close[bar_index % 3] + 1", SliceKind::Projected),
        ("one()", SliceKind::Projected),
        ("two()", SliceKind::Slice),
        // `var v` goes, `v := one()` stays for its call.
        ("three()", SliceKind::Slice),
    ] {
        let body = format!(
            "one() => close * 3\ntwo() =>\n    v = close * 3\n    v\nthree() =>\n    var v = 0.0\n    if close > open\n        v := one()\n    nz(close[1]) * 3\nn = close + 1\nx = 0.0\nif close > open\n    x := request.security(\"X\", \"60\", {operand})\nplot(x)"
        );
        assert_eq!(kinds(&body, 0), [kind], "{operand}");
    }
    // At the script's level nothing is lifted.
    assert_eq!(
        kinds(
            "x = request.security(\"X\", \"60\", close * 2 + bar_index)\nplot(x)",
            0
        ),
        [SliceKind::Slice]
    );
}

#[test]
fn a_time_tuple_runs_its_function_alone() {
    let body = "g() => [close * 2, open]\nn = close\nf() =>\n    v = n\n    [a, b] = g()\n    [c, d] = request.security(\"X\", \"60\", [a, b])\n    c + d + v\nplot(f())";
    assert_eq!(kinds(body, 0), [SliceKind::Time, SliceKind::Slice]);
    assert_eq!(count(slice(&compiled(body), 0), "glb1_n"), 0);
    // `time` is itself where it is an element of its own only; constants of
    // other namespaces and random numbers are no part of one.
    for (element, own) in [
        ("time", true),
        ("time_close", true),
        ("dayofweek", true),
        ("time + 1", false),
        ("close > open ? time : na", false),
        ("math.pi", true),
        ("dayofweek.monday", false),
        ("order.ascending", false),
        ("math.random(0, 1, 5)", false),
        ("math.sum(close, 3)", true),
        ("barstate.isfirst ? 1 : 2", false),
        ("str.length(syminfo.ticker)", false),
    ] {
        let with = body.replace("[close * 2, open]", &format!("[{element}, open]"));
        let expected: &[SliceKind] = match own {
            true => &[SliceKind::Time, SliceKind::Slice],
            false => &[SliceKind::Slice],
        };
        assert_eq!(kinds(&with, 0), expected, "{element}");
    }
    // Read once more, the variables are the slice's.
    let twice = body.replace("c + d + v", "c + d + v + a");
    assert_eq!(kinds(&twice, 0), [SliceKind::Slice]);
}

#[test]
fn an_iife_runs_the_whole_script() {
    let body = "n = close + 1\nx = switch bar_index % 2\n    0 => request.security(\"X\", \"60\", n * 2)\n    => 1.0\ny = n * 3\nf(v) => v[bar_index % 3]\nz = f(y)\nplot(x)\nplot(z)";
    assert_eq!(kinds(body, 0), [SliceKind::Whole]);
    // What stands below the request may fail, so it runs there too.
    assert_eq!(count(slice(&compiled(body), 0), "f[_fn"), 1);
}

/// A program for each chain of calls that leads to the request; only that
/// chain evaluates the operand.
#[test]
fn each_call_path_has_its_program() {
    let p = compiled(
        "g(v) =>\n    var n = 0\n    n += 1\n    v + n\nf(v) => request.security(\"X\", \"60\", g(v))\nh(v) =>\n    if v > 1\n        f(v)\n    else\n        2.0\nplot(f(1))\nplot(h(2))\nplot(h(3))",
    );
    let Plan::Paths(paths) = &p.requests[0].plan else {
        panic!("{:?}", p.requests[0].plan)
    };
    let lengths: Vec<usize> = paths.iter().map(|(path, _)| path.len()).collect();
    assert_eq!(lengths, [1, 2, 2]);
    for (path, program) in paths {
        assert_eq!(count(program, "capture "), 1, "{path:?}");
        assert_eq!(count(program, "g[_fn"), 1, "{path:?}\n{}", program.dump());
    }
}

/// Behind an `await` a call path starts at the script (R47): the program
/// then looks at the path as it runs.
#[test]
fn a_path_starts_anew_behind_a_request() {
    let p = compiled(
        "var n = 1\nf(tf) => request.security(\"X\", tf, close + bar_index * n)\nplot(f(\"60\"))",
    );
    assert!(matches!(p.requests[0].plan, Plan::Paths(_)));
    let p = compiled(
        "var n = 1\nf(tf) => request.security(\"X\", tf, close + bar_index * n)\nh(v) =>\n    a = f(\"60\")\n    b = f(\"30\")\n    a + b + v\nplot(h(1))\nplot(h(2))",
    );
    let Plan::Asked(program) = &p.requests[0].plan else {
        panic!("{:?}", p.requests[0].plan)
    };
    assert_eq!(count(program, "operand of request"), 1);
    assert!(p.functions.iter().all(|f| f.waits));
    let dump = p.dump();
    let chart = dump.split("\nrequest 0 ").next().expect("the chart");
    assert_eq!(chart.matches("await f[_fn").count(), 2);
}

/// The marks stand only where a call behind them keeps something.
#[test]
fn an_await_nothing_depends_on_is_not_marked() {
    for (callee, marked) in [
        ("g(v) => v * 2", false),
        ("g(v) => nz(v[1])", true),
        ("g(v) => ta.ema(v, 3)", true),
        ("g(v) =>\n    var n = 0\n    n += 1\n    n", true),
        ("g(v) => math.max(v, close[1])", false),
    ] {
        let p = compiled(&format!(
            "{callee}\nf(v) =>\n    a = request.security(\"X\", \"60\", close * 2)\n    g(v) + a\nplot(f(1))\nplot(f(2))"
        ));
        assert_eq!(count(&p, "await ") > 0, marked, "{callee}");
    }
}

/// Two versions of a function are one text: behind an `await` the same call
/// is one path and runs one function, the one compiled for floats.
#[test]
fn an_int_and_a_float_share_a_path() {
    let p = compiled(
        "g(v) =>\n    var n = 0\n    n += 1\n    v + n\nf(v) =>\n    a = request.security(\"X\", \"60\", close * 2)\n    g(v) + a\nplot(f(1))\nplot(f(close))",
    );
    let dump = p.dump();
    let calls: Vec<&str> = dump
        .match_indices("g[_fn")
        .map(|(i, _)| &dump[i..dump[i..].find(']').expect("a call") + i])
        .collect();
    assert_eq!(calls.len(), 2, "{dump}");
    assert_eq!(calls[0], calls[1]);
}

/// The same request written twice in a block is one (R41).
#[test]
fn identical_requests_are_one() {
    let sites = |between: &str, second: &str| {
        let p = compiled(&format!(
            "a = request.security(\"X\", \"60\", ta.sma(close, 3))\n{between}\nb = request.security({second})\nplot(a + b)"
        ));
        let dump = p.dump();
        let chart = dump.split("\nrequest 0 ").next().expect("the chart");
        chart.matches("request.security[").count()
    };
    let same = "\"X\", \"60\", ta.sma(close, 3)";
    assert_eq!(sites("", same), 1);
    assert_eq!(sites("", "\"X\", \"60\", ta.sma(close, 4)"), 2);
    // Named arguments are put in their places first; a place left empty is
    // not a default written out; a block between them.
    assert_eq!(sites("", "\"X\", \"60\", expression = ta.sma(close, 3)"), 1);
    assert_eq!(
        sites("", "\"X\", \"60\", ta.sma(length = 3, source = close)"),
        1
    );
    assert_eq!(
        sites("", "\"X\", \"60\", ta.sma(close, 3), barmerge.gaps_off"),
        2
    );
    assert_eq!(sites("var n = 0\nif close > 1\n    n += 1", same), 2);
}

/// In a function a `ta.*` has a state of its call path: never the same.
#[test]
fn identical_requests_of_a_function_with_a_state_are_two() {
    for (operand, count) in [("ta.sma(close, 3)", 2), ("close - open", 1)] {
        let p = compiled(&format!(
            "f(v) =>\n    a = request.security(\"X\", \"60\", {operand})\n    b = request.security(\"X\", \"60\", {operand})\n    a + b + v\nplot(f(1))"
        ));
        let dump = p.dump();
        let chart = dump.split("\nrequest 0 ").next().expect("the chart");
        assert_eq!(
            chart.matches("request.security[").count(),
            count,
            "{operand}"
        );
    }
}

/// A bool's or a text's na, where the type checker knows the type.
#[test]
fn bools_and_texts_are_merged() {
    for (operand, mask) in [
        ("close > open", Some("bool")),
        ("syminfo.ticker + \"!\"", Some("string")),
        ("close * 2", None),
        ("close > open ? #ff0000 : #00ff00", None),
    ] {
        let p = compiled(&format!(
            "x = request.security(\"X\", \"60\", {operand})\nv = array.from(x)\nplot(v.size())"
        ));
        let found = p
            .sites
            .iter()
            .find(|s| &*s.name == "request.merge")
            .map(|s| &*s.id);
        assert_eq!(found, mask, "{operand}");
    }
    let p = compiled(
        "[a, b, c] = request.security(\"X\", \"60\", [close > open, close, syminfo.ticker])\nplot(a ? b : str.length(c))",
    );
    let site = p.sites.iter().find(|s| &*s.name == "request.merge");
    assert_eq!(&*site.expect("a merge").id, "10s");
}

/// The JavaScript engine's own refusal: a loop's variable in the operand of
/// a request in that loop, or what is computed from it (the message names the
/// loop's).
#[test]
fn no_loop_variable_in_the_operand() {
    for (body, name) in [
        (
            "s = 0.0\nfor i = 0 to 2\n    s += request.security(\"X\", \"60\", close[i])\nplot(s)",
            "i",
        ),
        (
            "s = 0.0\nfor i = 0 to 2\n    k = i * 2\n    s += request.security(\"X\", \"60\", close * k)\nplot(s)",
            "i",
        ),
    ] {
        let error = compile(&source(body)).expect_err("a refusal").to_string();
        assert_eq!(
            error,
            format!("Failed to transpile Pine Script version 6: request.security() 的 expression 不能依賴迴圈變數 {name}"),
        );
    }
}

/// A slice of a `while` that has lost what ends it: the JavaScript engine
/// runs into its half second, here the error comes at once (R4).
#[test]
fn a_loop_that_cannot_end_is_not_run() {
    let p = compiled(
        "i = 0\ns = 0.0\nm = close + 1\nwhile i < 3\n    s += request.security(\"X\", \"60\", close * m)\n    i += 1\nplot(s)",
    );
    let s = slice(&p, 0);
    assert_eq!(count(s, "while "), 0, "{}", s.dump());
}
