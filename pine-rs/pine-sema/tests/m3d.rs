// SPDX-License-Identifier: AGPL-3.0-only

//! How `request.security_lower_tf()`, tickers and scripts without dynamic
//! requests are compiled (M3; `pine-rs/DESIGN-M3.md` §M15). What they give is
//! compared with the JavaScript engine in `pine-host/tests/m3a.rs`
//! (`m3d-cases.txt`).

use pine_sema::readable as compile;
use pine_vm::ir::{Expr, Plan, Program, StmtKind};
use pine_vm::Value;

fn compiled(declared: &str, body: &str) -> Program {
    let source = format!("//@version=6\nindicator(\"t\"{declared})\n{body}\n");
    compile(&source).unwrap_or_else(|e| panic!("{e}\n{source}"))
}

/// The one program a request runs.
fn program(plan: &Plan) -> &Program {
    match plan {
        Plan::Run(p) => p,
        Plan::Paths(paths) => &paths[0].1,
        _ => panic!("no program"),
    }
}

/// `r` is read only as what `f` takes along for `r[3]`: the call that gives it
/// still has a value in the slice.
#[test]
fn a_global_that_a_function_takes_along_is_read() {
    let p = compiled(
        "",
        "g(x) => x * 2\nr = g(close)\nf(tf) => request.security(\"X\", tf, r[3] + ta.cum(1))\nplot(f(\"60\"))",
    );
    let slice = program(&p.requests[0].plan);
    let g = slice.functions.iter().find(|f| &*f.name == "g");
    let last = g.expect("g").body.stmts.last().expect("a value");
    assert!(
        !matches!(last.kind, StmtKind::Return(Expr::Const(Value::Undef))),
        "{}",
        slice.dump()
    );
}

/// The candles of the caller's own last bars take the script (R66), which only
/// a number of bars can ask for.
#[test]
fn candles_take_the_script_where_a_number_of_bars_is_given() {
    let body = |more: &str| {
        format!("a = request.security_lower_tf(\"X\", \"1D\", close{more})\nplot(a.size())")
    };
    let limited = |p: Program| p.requests[0].limited.is_some();
    assert!(!limited(compiled("", &body(""))));
    assert!(limited(compiled("", &body(", calc_bars_count = 3"))));
    assert!(limited(compiled(", calc_bars_count = 9", &body(""))));
}

/// Without dynamic requests the operand that reaches another request runs on
/// every bar of the chart (R68).
#[test]
fn a_nested_request_is_found_on_the_chart() {
    let body = "plot(request.security(\"X\", \"60\", request.security(\"\", \"1W\", close)))";
    let everywhere = |declared: &str| {
        let p = compiled(declared, body);
        assert_eq!(p.fixed_requests, !declared.is_empty());
        p.requests.iter().filter(|r| r.everywhere).count()
    };
    assert_eq!(everywhere(""), 0);
    assert_eq!(everywhere(", dynamic_requests = false"), 1);
}

/// What a pruned tuple declaration leaves in a function still leads to a
/// request (R56).
#[test]
fn a_tuple_declaration_nobody_reads_leaves_itself_behind() {
    let everywhere = |declaration: &str| {
        let p = compiled(
            ", dynamic_requests = false",
            &format!(
                "f(p) =>\n    {declaration} = request.security(ticker.standard(\"X\"), \"60\", {})\n    p + 1\nplot(request.security(\"X\", \"1D\", f(close)))",
                if declaration.starts_with('[') { "[close, open]" } else { "close" }
            ),
        );
        p.requests.iter().any(|r| r.everywhere)
    };
    assert!(everywhere("[a, b]"));
    assert!(!everywhere("a"));
}
