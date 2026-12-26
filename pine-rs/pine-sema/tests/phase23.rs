// SPDX-License-Identifier: AGPL-3.0-only

//! Phases 2 and 3 end to end: history, persistence and control flow, on
//! values the JavaScript engine gave for the same scripts and bars
//! (`pine-rs/tools/dump-transpiled.mjs <script> 6 --raw`, the bars of
//! DESIGN.md §0.3).

use pine_sema::compile;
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

/// The values each plot recorded, in plot order.
fn run(body: &str, n: usize) -> Vec<Vec<Value>> {
    let source = format!("//@version=6\nindicator(\"T\")\n{body}\n");
    let program = compile(&source).unwrap_or_else(|e| panic!("{e}"));
    let mut vm = Vm::new(&program, BarData::new(bars(n)));
    vm.run().unwrap_or_else(|e| panic!("{e}"));
    vm.into_state()
        .plots
        .ordered()
        .into_iter()
        .map(|e| e.data.iter().map(|p| p.value.clone()).collect())
        .collect()
}

fn error(body: &str, n: usize) -> String {
    let source = format!("//@version=6\nindicator(\"T\")\n{body}\n");
    let program = compile(&source).unwrap_or_else(|e| panic!("{e}"));
    let mut vm = Vm::new(&program, BarData::new(bars(n)));
    vm.run().unwrap_err().message.clone()
}

/// Numbers, NaN as `f64::NAN` (compared by `same`).
fn nums(values: &[Value]) -> Vec<f64> {
    values
        .iter()
        .map(|v| match v {
            Value::Num(n) => *n,
            Value::Bool(b) => f64::from(u8::from(*b)),
            other => panic!("not a number: {other:?}"),
        })
        .collect()
}

fn same(a: &[f64], b: &[f64]) -> bool {
    a.len() == b.len()
        && a.iter()
            .zip(b)
            .all(|(x, y)| (x.is_nan() && y.is_nan()) || x.to_bits() == y.to_bits())
}

#[track_caller]
fn check(values: &[Value], expected: &[f64]) {
    let got = nums(values);
    assert!(same(&got, expected), "got {got:?}, expected {expected:?}");
}

const NAN: f64 = f64::NAN;

#[test]
fn history_of_variables_builtins_and_records() {
    let plots = run(
        "a = close * 2\nb = a[1] + close[2]\nc = (a + 1)[1]\nd = nz(a[1])\ne = a[bar_index % 3]\nvar v = 0\nv := v + 1\nf = (close > open)[1]\nk = 3\ng = a[k]\nh = a[-1 + 1]\nplot(b)\nplot(c)\nplot(d)\nplot(e)\nplot(v)\nplot(f ? 1 : 0)\nplot(g)\nplot(h)",
        6,
    );
    check(&plots[0], &[NAN, NAN, 300.0, 309.0, 308.0, 312.0]);
    check(&plots[1], &[NAN, 197.0, 203.0, 209.0, 205.0, 211.0]);
    check(&plots[2], &[0.0, 196.0, 202.0, 208.0, 204.0, 210.0]);
    check(&plots[3], &[196.0, 196.0, 196.0, 204.0, 204.0, 204.0]);
    check(&plots[4], &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0]);
    check(&plots[5], &[0.0, 0.0, 0.0, 1.0, 0.0, 1.0]);
    check(&plots[6], &[NAN, NAN, NAN, 196.0, 202.0, 208.0]);
    check(&plots[7], &[196.0, 202.0, 208.0, 204.0, 210.0, 206.0]);
}

#[test]
fn a_block_slot_is_carried_through_bars_it_does_not_run() {
    // DESIGN.md §1.4: `[na, -, 0, -, 20, -, 40, …]`.
    let plots = run(
        "a = 0.0\nif bar_index % 2 == 0\n    t = bar_index * 10\n    a := t[1]\nplot(a)",
        6,
    );
    check(&plots[0], &[NAN, 0.0, 0.0, 0.0, 20.0, 0.0]);
}

#[test]
fn loops_break_continue_and_values() {
    let plots = run(
        "s = 0.0\nfor i = 0 to 3\n    if i == 2\n        continue\n    s += i * close\n    if s > 1000\n        break\nn = 10\nfor j = n to 0 by 2\n    s -= j\nw = 0\nwhile w < 5\n    w += 1\nlv = for i = 1 to 3\n    i * 2\nvar acc = 0.0\nacc += 1\n[a, b] = if close > open\n    [1, 2]\nelse\n    [3, 4]\nplot(s)\nplot(w)\nplot(lv)\nplot(a + b)\nplot(acc)",
        6,
    );
    check(&plots[0], &[362.0, 374.0, 386.0, 378.0, 390.0, 382.0]);
    check(&plots[1], &[5.0; 6]);
    check(&plots[2], &[6.0; 6]);
    check(&plots[3], &[7.0, 7.0, 3.0, 7.0, 3.0, 7.0]);
    check(&plots[4], &[1.0, 2.0, 3.0, 4.0, 5.0, 6.0]);
}

#[test]
fn switches_carry_if_and_once() {
    let plots = run(
        "g = close * 2\nb = 0.0\nswitch g\n    196 => b := 1\n    => b := 2\nx = if close > open\n    close\ns = 0\nonce\n    s := 5\nplot(b)\nplot(x)\nplot(x[1])\nplot(s)",
        4,
    );
    check(&plots[0], &[1.0, 2.0, 2.0, 2.0]);
    // Carry-if: `x[1]` turns `x = if c ⏎ v` into `var x = na; if c ⏎ x := v`.
    check(&plots[1], &[NAN, NAN, 104.0, 104.0]);
    check(&plots[2], &[NAN, NAN, NAN, 104.0]);
    check(&plots[3], &[5.0, 0.0, 0.0, 0.0]);
}

/// Without an `else` it is na where the condition is false, `false` for a bool:
/// a declaration, an assignment, one expression.
#[test]
fn if_expression_defaults() {
    let plots = run(
        "x = if close > open\n    y = close * 3\n    y + 1\nb = 0.0\nb := if close > open\n    t = 1\n    t\nz = if close > open\n    1\nc = if close > open\n    t = 1\n    t > 0\nplot(x + 1)\nplot(b + 1)\nplot(z + 1)\nplot(c ? 1 : 0)",
        4,
    );
    check(&plots[0], &[NAN, NAN, 314.0, NAN]);
    check(&plots[1], &[NAN, NAN, 2.0, NAN]);
    check(&plots[2], &[NAN, NAN, 2.0, NAN]);
    check(&plots[3], &[0.0, 0.0, 1.0, 0.0]);
}

#[test]
fn var_loop_initialisers_wait_for_a_value() {
    let plots = run(
        "var x = for i = 0 to bar_index - 2\n    i * 10\ns = 0.0\nfor i = 0 to 3\n    var c = 0\n    c += 1\n    s += c\nplot(x)\nplot(s)",
        4,
    );
    check(&plots[0], &[0.0; 4]);
    check(&plots[1], &[10.0, 26.0, 42.0, 58.0]);
}

#[test]
fn history_offsets_out_of_range_are_runtime_errors() {
    assert_eq!(
        error("x = close * 2\ny = x[bar_index - 2]\nplot(y)", 4),
        "RE10008 · Error on bar 0: The script attempts to reference historical data that is too far from the current bar (-2 bars back). The history-referencing length for the expression must be a value between 0 and 5000.（第 4 行）"
    );
    assert_eq!(
        error("y = close[10001]\nplot(y)", 2),
        "RE10007 · Error on bar 0: Invalid number of bars back specified in the history-referencing operator. It accepts a value between 0 and 10000.（第 3 行）"
    );
    assert_eq!(
        error(
            "s = 0\nfor i = 0 to 3 by bar_index - 1\n    s += i\nplot(s)",
            3
        ),
        "Error on bar 0: 'step' in loop must be greater than zero."
    );
}

/// An assignment at the end of a block is its value.
#[test]
fn assignments_used_as_values() {
    let plots = run(
        "s = 0.0\nlv = for i = 0 to 3\n    s += i\nv = 0\nx = if close > open\n    v := 1\nelse\n    v := 2\ny = switch bar_index % 2\n    0 => v += 10\n    => 5\nplot(lv)\nplot(x)\nplot(y)\nplot(v)",
        4,
    );
    check(&plots[0], &[6.0; 4]);
    check(&plots[1], &[2.0, 2.0, 1.0, 2.0]);
    check(&plots[2], &[12.0, 5.0, 11.0, 5.0]);
    check(&plots[3], &[12.0, 2.0, 11.0, 2.0]);
}

#[test]
fn stores_are_sized_by_the_history_reads() {
    let program = compile(
        "//@version=6\nindicator(\"T\")\na = close\nb = a[3] + a[1]\nc = close\nd = c[bar_index % 4]\ne = 1\nplot(b + d + e)\n",
    )
    .unwrap();
    let history = |name: &str| {
        program
            .slots
            .iter()
            .find(|s| s.name == name)
            .unwrap()
            .history
    };
    assert_eq!(history("glb1_a"), 3);
    assert_eq!(history("glb1_c"), 5000);
    assert_eq!(history("glb1_e"), 0);
}

#[test]
fn carry_if_needs_a_type_the_checker_knows() {
    // `v0` is untyped for the JavaScript type checker (`na * low`), so `x`
    // stays an else-less if-expression (na when false) while `y` gets
    // the carry-if rewrite (DESIGN.md §4 T71).
    let plots = run(
        "v0 = na * low\nx = if close > open\n    v0 + 1\ny = if close > open\n    close + 1\nplot(x)\nplot(x[1])\nplot(y)\nplot(y[1])",
        4,
    );
    check(&plots[0], &[NAN; 4]);
    check(&plots[1], &[NAN; 4]);
    check(&plots[2], &[NAN, NAN, 105.0, 105.0]);
    check(&plots[3], &[NAN, NAN, NAN, 105.0]);
}

#[test]
fn dead_code_raises_no_errors() {
    // pine-unused.ts: a dead string concatenation and a dead loop with a bad
    // step are deleted; a dead checked history offset is kept.
    let plots = run(
        "var s = \"abcdefghij\"\ns := s + s\nx = s + s\nfor i = 0 to 3 by bar_index - 1\n    t = i\nplot(close)",
        14,
    );
    assert_eq!(plots[0].len(), 14);
    assert!(error("s = close\ny = s[-1]\nplot(close)", 2).starts_with("RE10008 · Error on bar 0"));
}

/// The values of a block nobody reads go, as any other; what else its branches do
/// stays.
#[test]
fn an_unused_block_leaves_what_it_does() {
    let plots = run(
        "var s = \"abcdefghij\"\ns := s + s\nn = 0\nx = switch bar_index % 2\n    0 => s + s\n    =>\n        n := 5\n        s + \"a\"\nplot(n)",
        13,
    );
    assert_eq!(plots[0].len(), 13);
    check(&plots[0][..4], &[0.0, 5.0, 0.0, 5.0]);
}

#[test]
fn an_else_if_record_takes_its_hoisted_steps_along() {
    // The record of an `else if` condition is taken ahead of the whole `if`
    // (§1.5 rule 5), with the `$.param` of `nz`'s argument it reads.
    let plots = run(
        "v0 = close\nv2 = false\nv3 = 0.0\nfor i = 0 to 1\n    if v2\n        v2 := true\n    else if (nz(v0[1]) > 100)[0]\n        w = 0\n    else\n        v3 += 1\nplot(v3)",
        6,
    );
    check(&plots[0], &[2.0, 2.0, 0.0, 0.0, 0.0, 0.0]);
}

#[test]
fn time_with_a_computed_offset_in_an_argument() {
    let plots = run(
        "k = bar_index\nx = math.max(time[k % 2], 1)\ny = nz(-time_close[k % 2])\nz = (2 * time[k % 2])[1]\nplot(x == time[k % 2] ? 1 : 0)\nplot(y == -time_close[k % 2] ? 1 : 0)\nw = 2 * time[k % 2]\nplot(z == w[1] ? 1 : 0)",
        5,
    );
    check(&plots[0], &[1.0; 5]);
    check(&plots[1], &[1.0; 5]);
    check(&plots[2], &[0.0, 1.0, 1.0, 1.0, 1.0]);
}

#[test]
fn a_counter_in_the_offset_of_a_history() {
    let plots = run(
        "v4 = close * 1.0\ns = 0.0\nfor i = 0 to 2\n    s += (v4[i] * 2)[1]\nlv = for j = 0 to 2\n    (v4[j] * 2)[1]\nlw = for j = 0 to 2\n    v4[j] * 2\nplot(s)\nplot(lv)\nplot(lw)",
        6,
    );
    check(&plots[0], &[NAN, NAN, NAN, 588.0, 606.0, 624.0]);
    check(&plots[1], &[NAN, NAN, NAN, 196.0, 202.0, 208.0]);
    check(&plots[2], &[NAN, NAN, 196.0, 202.0, 208.0, 204.0]);
}

#[test]
fn the_plot_budget_follows_the_checker_s_colour_qualifiers() {
    // `pine-booleans.ts`: `var` keeps a const colour const; an assigned
    // colour turns series only for the plots after the assignment
    // (testdata plot-budget v6 persistent-constant-color, later-reassignment).
    let plots = |color: &str, tail: &str| {
        let mut s = format!("//@version=6\nindicator(\"T\")\n{color}\n");
        for i in 0..64 {
            s.push_str(&format!("plot(close + {i}, color=tone)\n"));
        }
        s + tail
    };
    assert!(compile(&plots("var color tone = color.lime", "")).is_ok());
    assert!(compile(&plots(
        "color tone = color.red",
        "if close > open\n    tone := color.lime\n"
    ))
    .is_ok());
    assert!(compile(&plots(
        "color tone = color.red\nif close > open\n    tone := color.lime",
        ""
    ))
    .is_err());
}

/// Blocks with a value (`blocks.rs`): what TradingView gives.
#[test]
fn blocks_with_a_value() {
    let plots = run(
        "a = for i = 0 to 5\n    t = i * 2\n    if t > 6\n        break\n    t\nb = for i = 0 to 5\n    if i % 2 == 1\n        continue\n    i\nc = for i = 0 to 3\n    if i < 2\n        i\nd = for i = 0 to 2\n    for j = 0 to 3\n        if j > i\n            break\n        i * 10 + j\nvar e = for i = 3 to 9\n    i\nvar n = 0\nvar f = for i = 0 to 4\n    n += 1\n    if i > 1\n        i\ng = switch\n    bar_index > 1 =>\n        var k = 0\n        k += 1\n        k\nplot(a)\nplot(b)\nplot(c)\nplot(d)\nplot(e)\nplot(f)\nplot(n)\nplot(g)",
        4,
    );
    check(&plots[0], &[6.0; 4]);
    check(&plots[1], &[4.0; 4]);
    check(&plots[2], &[NAN; 4]);
    check(&plots[3], &[22.0; 4]);
    check(&plots[4], &[3.0; 4]);
    check(&plots[5], &[NAN; 4]);
    check(&plots[6], &[1.0; 4]);
    check(&plots[7], &[NAN, NAN, 1.0, 2.0]);
}

/// The conditions of a `switch` one after the other, its discriminant once; the
/// past of an `if` without an `else` that is read keeps the last value.
#[test]
fn conditions_and_carried_values() {
    let plots = run(
        "f(x) =>\n    var n = 0\n    n += 1\n    n * x\na = switch\n    bar_index % 2 == 0 => 0\n    f(1) > 0 => f(1)\n    => -1\nb = switch f(10)\n    10 => 1\n    20 => 2\n    => 3\nc = if bar_index % 2 == 1\n    q = bar_index\n    q * 2\nd = nz(c[1], -1)\nplot(a)\nplot(b)\nplot(c)\nplot(d)",
        5,
    );
    check(&plots[0], &[0.0, 1.0, 0.0, 2.0, 0.0]);
    check(&plots[1], &[1.0, 2.0, 3.0, 3.0, 3.0]);
    check(&plots[2], &[NAN, 2.0, 2.0, 6.0, 6.0]);
    check(&plots[3], &[-1.0, -1.0, 2.0, 2.0, 6.0]);
}
