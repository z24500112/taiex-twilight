// SPDX-License-Identifier: AGPL-3.0-only

//! Phase 4 end to end: user functions, call paths and frames, on values the
//! JavaScript engine gave for the same scripts and bars
//! (`pine-rs/tools/dump-transpiled.mjs <script> 6 --raw`, the bars of
//! DESIGN.md §0.3). Each test names the trap of DESIGN.md §4 it pins.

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

/// The values each plot recorded, in plot order.
fn run(body: &str, n: usize) -> Vec<Vec<f64>> {
    let program = compile(&source(body)).unwrap_or_else(|e| panic!("{e}"));
    let mut vm = Vm::new(&program, BarData::new(bars(n)));
    vm.run().unwrap_or_else(|e| panic!("{e}"));
    vm.into_state()
        .plots
        .ordered()
        .into_iter()
        .map(|e| {
            e.data
                .iter()
                .map(|p| match &p.value {
                    Value::Num(n) => *n,
                    Value::Bool(b) => f64::from(u8::from(*b)),
                    other => panic!("not a number: {other:?}"),
                })
                .collect()
        })
        .collect()
}

fn refused(body: &str) -> String {
    match compile(&source(body)) {
        Err(e @ CompileError::Unsupported { .. }) => e.to_string(),
        Err(e) => panic!("not a refusal: {e}"),
        Ok(_) => panic!("compiled"),
    }
}

fn compile_error(body: &str) -> String {
    match compile(&source(body)) {
        Err(e) if !e.is_unsupported() => e.to_string(),
        Err(e) => panic!("refused: {e}"),
        Ok(_) => panic!("compiled"),
    }
}

#[track_caller]
fn check(got: &[f64], expected: &[f64]) {
    let same = got.len() == expected.len()
        && got
            .iter()
            .zip(expected)
            .all(|(x, y)| (x.is_nan() && y.is_nan()) || x.to_bits() == y.to_bits());
    assert!(same, "got {got:?}, expected {expected:?}");
}

const NAN: f64 = f64::NAN;

/// §4 T24–T26: a frame per call path (two sites, a wrapper, a loop sharing
/// one path), `var`s and argument history per path, `bar_index[1]` and
/// `g[2]` captured at entry, named and default arguments.
#[test]
fn frames_per_call_path() {
    let plots = run(
        "g = close * 2\n\
         f(x, y = 2) =>\n    var n = 0\n    n += 1\n    t = x[1] + bar_index[1] + g[2] + y\n    nz(t) + n * 1000\n\
         h(z) => f(z, 3) * 2\n\
         a = f(close)\n\
         b = bar_index % 2 == 0 ? f(open) : h(high)\n\
         c = 0.0\n\
         for i = 0 to 2\n    c += f(i, y = 1)\n\
         plot(a)\nplot(b)\nplot(c)",
        6,
    );
    check(&plots[0], &[1000.0, 2000.0, 3300.0, 4310.0, 5315.0, 6315.0]);
    check(&plots[1], &[1000.0, 2000.0, 2298.0, 4620.0, 3314.0, 6630.0]);
    check(
        &plots[2],
        &[6000.0, 15000.0, 24600.0, 33621.0, 42642.0, 51633.0],
    );
}

/// §4 T74: `x[k]` returned. As the function's own last statement, the
/// history of a variable is a record of its value per path (`k(p) =>
/// v1[2]`); as a branch's value it stays a JavaScript member of the value
/// (`undefined`, NaN once returned). §4 T76: a loop ending a function
/// returns its last iteration's value, NaN after a `break` before the end.
#[test]
fn returned_history_and_loops() {
    let plots = run(
        "v1 = bar_index * 10\n\
         f(p) =>\n    t = close * 2\n    t[1]\n\
         k(p) => v1[2]\n\
         m(p) =>\n    var n = 0\n    n += 1\n    if p % 2 == 0\n        n[1]\n    else\n        p\n\
         w(p) =>\n    s = 0.0\n    for i = 0 to p\n        if i > 1\n            break\n        s += i\n\
         plot(f(1))\nplot(k(1))\nplot(m(bar_index))\nplot(w(bar_index % 3))",
        6,
    );
    check(&plots[0], &[NAN, 196.0, 202.0, 208.0, 204.0, 210.0]);
    check(&plots[1], &[NAN, NAN, 0.0, 10.0, 20.0, 30.0]);
    check(&plots[2], &[NAN, 1.0, NAN, 3.0, NAN, 5.0]);
    check(&plots[3], &[0.0, 1.0, NAN, 0.0, 1.0, NAN]);
    // A computed offset there is a member the sandbox refuses.
    assert_eq!(
        compile_error("f(p) =>\n    if p > 1\n        p[bar_index % 4]\n    else\n        1\nplot(f(bar_index))"),
        "dynamic computed member access is not allowed"
    );
}

/// §4 T75: in an argument whose root is `and`/`or`, a history reference
/// operand stays a member of the series object (`undefined`); below
/// another operator it is read. Named arguments bind in parameter order.
#[test]
fn logical_arguments_and_named_arguments() {
    let plots = run(
        "b = close > open\n\
         f(p) => p\n\
         g(x, y = 1.5, z = 2) => x * 100 + y * 10 + z\n\
         plot(f(b[1] and true) ? 1 : 0)\n\
         plot(f(b[1] == true) ? 1 : 0)\n\
         plot(g(1, z = 5))\n\
         plot(g(z = 3, x = 2))",
        6,
    );
    check(&plots[0], &[0.0; 6]);
    check(&plots[1], &[0.0, 0.0, 0.0, 1.0, 0.0, 1.0]);
    check(&plots[2], &[120.0; 6]);
    check(&plots[3], &[218.0; 6]);
}

#[test]
fn tuples_returned_from_branches() {
    let plots = run(
        "t(x) =>\n    if x % 2 == 0\n        [x, x * 2]\n    else\n        [x + 1, -x]\n\
         [q, r] = t(bar_index)\nplot(q)\nplot(r)",
        6,
    );
    check(&plots[0], &[0.0, 2.0, 2.0, 4.0, 4.0, 6.0]);
    check(&plots[1], &[0.0, -1.0, 4.0, -3.0, 8.0, -5.0]);
}

/// §1.11.4 in function bodies: an unused `var` is removed; a statement
/// whose only effect is a hoisted history-offset check keeps that check
/// alone (the variable it assigns is removed).
#[test]
fn dead_code_in_function_bodies() {
    let program = compile(&source(
        "f(x) =>\n    var n = 0\n    n += 1\n    d = x * 2\n    x + 1\n\
         g(x) =>\n    var m = 1\n    m += math.min(m[5], 10 - bar_index[bar_index % 4])\n    x\n\
         plot(f(close) + g(open))",
    ))
    .unwrap();
    let dump = program.dump();
    assert!(!dump.contains("initvar fn"), "{dump}");
    assert!(!dump.contains("init fn"), "{dump}");
    assert!(dump.contains("checked((bar_index % 4)"), "{dump}");
}

/// `pine-request-rules.ts` folds divisions inside function bodies too.
#[test]
fn constant_checks_inside_functions() {
    assert_eq!(
        compile_error("f(p) =>\n    q = p / 0.0\n    q\nplot(f(1))"),
        "Failed to transpile Pine Script version 6: Division by zero"
    );
}

#[test]
fn refusals() {
    for (body, what) in [
        ("f(x) => f(x - 1)\nplot(f(1))", "recursion"),
        // Methods came with phase 5; one named like a built-in method is
        // dispatched at run time.
        (
            "method push(float x) => x\nplot(close.push())",
            "built-in method",
        ),
        ("f(x) => x\nf(x, y) => x\nplot(f(1))", "overloads"),
        (
            "g = 0.0\nf(x) =>\n    g := x\n    x\nplot(f(1))",
            "assigning a global",
        ),
        (
            "f(x) => [na, x]\n[a, b] = f(1)\nplot(a)",
            "na as an element",
        ),
        (
            "f(x) =>\n    if x > 1\n        close + 1\n    else\n        2\nplot(f(1))",
            "built-in series inside an operator",
        ),
        ("f(x) => x\nplot(f(1, 2))", "with 2 arguments"),
        ("f(x, y) => x\nplot(f(1))", "without its argument"),
    ] {
        let message = refused(body);
        assert!(message.contains(what), "{body}: {message}");
    }
}

/// §4 T79: a dead statement whose argument `x[i]` has a computed offset
/// keeps the offset check (fuzzer: RE10008 on bar 73 although the variable
/// it assigns is never read).
#[test]
fn a_dead_statement_keeps_its_offset_check() {
    let source = source(
        "v1 = bar_index\nif close > 0\n    b = 1.0\n    b += nz(v1[bar_index % 3 - 1])\nplot(close)",
    );
    let program = compile(&source).unwrap();
    let mut vm = Vm::new(&program, BarData::new(bars(6)));
    let err = vm.run().unwrap_err().message;
    assert!(err.starts_with("RE10008 · Error on bar 0: "), "{err}");
}

/// §4 T83: a switch statement's arm returning a history record keeps the
/// record's names bare, except directly in a function's body; in a
/// function an arm returning `x[k]` does not capture `x` (T74).
#[test]
fn switch_statement_arms_returning_records() {
    assert_eq!(
        compile_error(
            "v0 = open[1]\nswitch bar_index % 4\n    0 => (v0 - 1)[1]\n    => 1\nplot(v0)"
        ),
        "Undeclared identifier \"v0\""
    );
    assert_eq!(
        compile_error("v0 = open[1]\nf(p) =>\n    if p > 1\n        switch bar_index % 4\n            0 =>\n                (v0 - p)[0]\n            => 1\n    p\nplot(f(2))"),
        "Undeclared identifier \"v0\""
    );
    let program = compile(&source(
        "v0 = open[1]\nf(p) =>\n    switch bar_index % 4\n        0 => v0[1]\n        => (v0 - 1)[1]\n    p\nplot(f(2))",
    ))
    .unwrap();
    assert!(program.functions[0].captures.is_empty());
}

/// A function body lowered from inside an argument's expression keeps its
/// own rules: `v[j]` of a loop value's counter is still offset 0 (T60).
#[test]
fn a_body_first_lowered_inside_an_argument() {
    let plots = run(
        "v = close * 2\nf(p) =>\n    lv = for j = 0 to 2\n        v[j] + p\n    lv\nplot(math.max(f(1) + 1, 0))\nplot(f(2))",
        6,
    );
    check(&plots[0], &[198.0, 204.0, 210.0, 206.0, 212.0, 208.0]);
    check(&plots[1], &[198.0, 204.0, 210.0, 206.0, 212.0, 208.0]);
}

/// §4 T84: a function's own `return` is transformed twice: a lazy
/// argument `close[2]` or `p[1]` there is a record of the current value,
/// taken only when the operand runs.
#[test]
fn lazy_arguments_in_a_function_s_return_are_records() {
    let plots = run(
        "f(p) => p > 0 ? nz(close[2]) : 0\ng(p) => p > 0 ? nz(p[1]) : -1\nplot(f(bar_index % 3))\nplot(g(bar_index % 2))",
        8,
    );
    check(&plots[0], &[0.0, 0.0, 0.0, 0.0, 104.0, 104.0, 0.0, 103.0]);
    check(&plots[1], &[-1.0, 0.0, -1.0, 1.0, -1.0, 1.0, -1.0, 1.0]);
}

/// §4 T85: `int(...)` in a `for` header is `$.get(int, 0)(...)`, an
/// unknown call: the unused loop stays; `na(...)` there would throw.
#[test]
fn plain_calls_in_for_headers() {
    let program = compile(&source(
        "x = close * 1.0\nfor i = 0 to int(x) % 2\n    t = 1\nfor i = 0 to math.abs(x) % 2\n    t = 1\nplot(close)",
    ))
    .unwrap();
    assert_eq!(
        program.dump().matches(": for ").count(),
        1,
        "{}",
        program.dump()
    );
    assert!(
        refused("x = close\nfor i = 0 to (na(x) ? 1 : 2)\n    t = 1\nplot(close)")
            .contains("na() in a for loop header")
    );
}

/// §4 T83: in the same arms, `x[i]` with a tagged offset is a computed
/// member.
#[test]
fn switch_statement_arms_returning_computed_members() {
    assert_eq!(
        compile_error("switch bar_index % 4\n    0 => close[bar_index % 2]\n    => 1\nplot(close)"),
        "dynamic computed member access is not allowed"
    );
    assert!(compile(&source(
        "f(p) =>\n    switch bar_index % 4\n        0 => p[na]\n        => 1\n    p\nplot(f(1))"
    ))
    .is_ok());
}
