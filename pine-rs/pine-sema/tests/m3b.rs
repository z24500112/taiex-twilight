// SPDX-License-Identifier: AGPL-3.0-only

//! How the requests in functions, blocks and IIFEs are compiled (M3, phase
//! B; `pine-rs/DESIGN-M3.md` §M13). What they give is compared with the
//! JavaScript engine in `pine-host/tests/m3a.rs` (`m3b-cases.txt`).

use pine_sema::{compile_with, readable as compile, Options};
use pine_vm::ir::{Expr, Plan, Program, SliceKind, Step};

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
    let program = compile_with(&source(body), options, &pine_sema::NoLibraries)
        .unwrap_or_else(|e| panic!("{e}\n{body}"));
    program.requests[i].slices.iter().map(|(k, _)| *k).collect()
}

fn count(program: &Program, text: &str) -> usize {
    program.dump().matches(text).count()
}

/// The conditions around a request count for the chart only: its slice enters
/// the block that holds it on every bar, and no other branch.
#[test]
fn a_slice_goes_straight_to_its_request() {
    let p = compiled(
        "var n = 0\nn += 1\nx = 0.0\nif close > open\n    n += 2\n    if n % 3 == 0\n        n += 4\n    x := request.security(\"X\", \"60\", n + 0)\n    n += 8\nelse\n    n += 16\nn += 32\nplot(x)\nplot(n)",
    );
    let s = slice(&p, 0);
    // What stands ahead of it, in the block and around it, and nothing else;
    // the `if` ahead of it keeps its condition.
    assert_eq!(count(s, "set glb1_n"), 3, "{}", s.dump());
    assert_eq!(count(s, "if ("), 1);
    assert_eq!(count(s, "open"), 0);
    assert_eq!(count(s, "capture "), 1);
}

/// The branch behind an `else if`, a `switch` and a loop are entered too: no
/// test runs, a loop's body once and without what leaves it.
#[test]
fn every_kind_of_block_is_entered() {
    for (around, sets) in [
        (
            "if close > 1\n    n += 2\nelse if close > 2\n    n += 4\n    x := @",
            2,
        ),
        (
            "switch\n    close > 1 => n += 2\n    close > 2 =>\n        n += 4\n        x := @",
            2,
        ),
        (
            "switch bar_index\n    1 => n += 2\n    2 =>\n        n += 4\n        x := @",
            2,
        ),
        (
            "for i = 0 to 9\n    if i > 4\n        continue\n    x := @\n    break",
            1,
        ),
        (
            "while x < 9\n    log.info(\"a\")\n    x := @\n    log.info(\"b\")",
            1,
        ),
        ("for v in array.from(1, 2)\n    x := @", 1),
    ] {
        let around = around.replace('@', "request.security(\"X\", \"60\", n + 0)");
        let p = compiled(&format!(
            "var n = 0\nn += 1\nx = 0.0\n{around}\nplot(x)\nplot(n)"
        ));
        let dump = slice(&p, 0).dump();
        assert_eq!(dump.matches("set glb1_n").count(), sets, "{around}\n{dump}");
        assert_eq!(
            dump.matches("log.info").count(),
            usize::from(dump.contains("log."))
        );
        for gone in ["for ", "while ", "break", "continue", "bar_index"] {
            assert!(!dump.contains(gone), "{gone}: {around}\n{dump}");
        }
    }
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

/// The statements of a value that is a `switch`, an `if` or a loop are entered
/// like those of a block.
#[test]
fn an_iife_is_entered() {
    let body = "n = close + 1\nx = switch bar_index % 2\n    0 => request.security(\"X\", \"60\", n * 2)\n    => 1.0\ny = n * 3\nf(v) => v[bar_index % 3]\nz = f(y)\nplot(x)\nplot(z)";
    assert_eq!(kinds(body, 0), [SliceKind::Slice]);
    let p = compiled(body);
    // What stands behind the request does not run there.
    assert_eq!(count(slice(&p, 0), "f[_fn"), 0);
    assert_eq!(count(slice(&p, 0), "bar_index"), 0);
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
    // As the script writes the calls: those in `h`, declared ahead, come first.
    assert_eq!(lengths, [2, 2, 1]);
    for (path, program) in paths.iter() {
        assert_eq!(count(program, "capture "), 1, "{path:?}");
        assert_eq!(count(program, "g[_fn"), 1, "{path:?}\n{}", program.dump());
    }
}

/// The functions on the way to a request are copies of their own, which lead
/// there; another call of the same function runs all of it.
#[test]
fn a_call_that_leads_elsewhere_runs_its_whole_function() {
    let p = compiled(
        "var n = array.from(0.0)\nf(v) =>\n    n.push(v)\n    a = request.security(\"X\", \"60\", n.size() + v)\n    n.push(a)\n    a\nu = f(1)\nplot(u)\nplot(f(2))",
    );
    let Plan::Paths(paths) = &p.requests[0].plan else {
        panic!("{:?}", p.requests[0].plan)
    };
    let pushes = |i: usize| count(&paths[i].1, "array.push");
    // The first call is cut at the request; ahead of the second one the first
    // runs to its end.
    assert_eq!(pushes(0), 1, "{}", paths[0].1.dump());
    assert_eq!(pushes(1), 3, "{}", paths[1].1.dump());
}

/// A function that waits for a request stays on the call path until it is
/// done: what it calls behind it has a path of its own for each caller.
#[test]
fn a_path_goes_on_behind_a_request() {
    let p = compiled(
        "var n = 1\nf(tf) => request.security(\"X\", tf, close + bar_index * n)\nh(v) =>\n    a = f(\"60\")\n    b = f(\"30\")\n    a + b + v\nplot(h(1))\nplot(h(2))",
    );
    let Plan::Paths(paths) = &p.requests[0].plan else {
        panic!("{:?}", p.requests[0].plan)
    };
    let lengths: Vec<usize> = paths.iter().map(|(path, _)| path.len()).collect();
    assert_eq!(lengths, [2, 2, 2, 2]);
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

/// The bounds of a loop and the arguments of a call that is evaluated lazily
/// are hoisted ahead of the statement: the request is made on every bar.
#[test]
fn a_request_is_made_on_every_bar() {
    for body in [
        "x = 0\nfor i = 0 to int(request.security(\"X\", \"60\", close * 2))\n    x += i\nplot(x)",
        "plot(close > open ? nz(request.security(\"X\", \"60\", close * 2)) : 1)",
        "plot(close > open and request.security(\"X\", \"60\", close > 2) ? 1 : 0)",
    ] {
        let p = compiled(body);
        let hoisted = p.main.stmts.iter().any(|s| {
            s.prelude.iter().any(|p| match p {
                Step::Temp { expr, .. } => matches!(expr, Expr::Request { .. }),
                _ => false,
            })
        });
        assert!(hoisted, "{}", p.dump());
    }
}
