// SPDX-License-Identifier: AGPL-3.0-only

//! How requests made on the bars of other requests are compiled (M3;
//! `pine-rs/DESIGN-M3.md` §M14), and what a name leads to. What they give is
//! compared with the JavaScript engine in `pine-host/tests/m3a.rs`
//! (`m3c-cases.txt`).

use pine_sema::readable as compile;
use pine_vm::ir::{Expr, Plan, Program, Step};

fn source(body: &str) -> String {
    format!("//@version=6\nindicator(\"t\")\n{body}\n")
}

fn compiled(body: &str) -> Program {
    compile(&source(body)).unwrap_or_else(|e| panic!("{e}\n{body}"))
}

fn refusal(body: &str) -> String {
    match compile(&source(body)) {
        Ok(_) => panic!("compiled: {body}"),
        Err(e) => e.to_string(),
    }
}

/// The programs a request runs, by call path.
fn programs(site: &pine_vm::ir::RequestSite) -> Vec<&Program> {
    match &site.plan {
        Plan::Run(p) => vec![&**p],
        Plan::Paths(paths) => paths.iter().map(|(_, p)| &**p).collect(),
        _ => Vec::new(),
    }
}

/// The requests a program makes itself, by the timeframe written.
fn made(p: &Program) -> Vec<String> {
    let mut out = Vec::new();
    for body in [&p.main]
        .into_iter()
        .chain(p.functions.iter().map(|f| &f.body))
    {
        for s in &body.stmts {
            for step in &s.prelude {
                if let Step::Temp {
                    expr: Expr::Request { timeframe, .. },
                    ..
                } = step
                {
                    if let Expr::Const(v) = &**timeframe {
                        out.push(format!("{v:?}"));
                    }
                }
            }
        }
    }
    out
}

/// The site of the request the chart makes at the place given.
fn chart_request(p: &Program, i: usize) -> &pine_vm::ir::RequestSite {
    let mut sites = Vec::new();
    for s in &p.main.stmts {
        for step in &s.prelude {
            if let Step::Temp {
                expr: Expr::Request { site, .. },
                ..
            } = step
            {
                sites.push(*site);
            }
        }
    }
    &p.requests[sites[i] as usize]
}

#[test]
fn a_request_in_an_operand_is_made_on_the_requested_bars_only() {
    let p = compiled(
        "a = request.security(\"X\", \"60\", request.security(\"X\", \"D\", ta.sma(close, 3)) + 1)\nplot(a)",
    );
    assert_eq!(made(&p).len(), 1, "{}", p.dump());
    let outer = programs(chart_request(&p, 0));
    assert_eq!(made(outer[0]).len(), 1, "{}", outer[0].dump());
    // The inner one has its plan in the program that makes it.
    let inner = programs(&outer[0].requests[0]);
    assert_eq!(inner.len(), 1);
    assert_eq!(made(inner[0]).len(), 0);
    assert!(inner[0].dump().contains("ta.sma"));
}

/// Three deep, one function asked for by both the outer two: a program for
/// each way there.
#[test]
fn every_depth_has_its_programs() {
    let p = compiled(
        "f() => request.security(\"X\", \"D\", ta.cum(1))\ng() =>\n    var n = 0\n    n += 1\n    request.security(\"X\", \"240\", f() + n) + f()\nplot(request.security(\"X\", \"60\", g()))",
    );
    let outer = programs(chart_request(&p, 0));
    let requests = &outer[0].requests;
    assert_eq!(requests.len(), 2, "{}", outer[0].dump());
    let depths: Vec<usize> = requests
        .iter()
        .map(|r| programs(r).iter().map(|p| p.requests.len()).sum())
        .collect();
    // One of them asks for another, the other for none.
    assert!(
        depths.contains(&0) && depths.iter().any(|d| *d > 0),
        "{depths:?}"
    );
}

/// `_stockRequestNeeds` goes by names: a variable of another function called
/// like one of the operand's counts, and the slice makes the requests left in
/// it.
#[test]
fn a_name_leads_to_every_variable_called_so() {
    let nests = |local: &str| {
        let p = compiled(&format!(
            "g(x) =>\n    a = request.security(\"X\", \"D\", close + 1)\n    a + x\nh(x) =>\n    {local} = x + ta.cum(1)\n    {local}\nn = g(1)\nr = request.security(\"X\", \"60\", h(close))\nplot(r)\nplot(n)"
        ));
        let site = chart_request(&p, 0);
        !programs(site)[0].requests.is_empty()
    };
    assert!(!nests("b"));
    assert!(nests("a"));
}

/// The text sets a property of a function with a typed parameter, and of a
/// method: the statements it reads stay though nothing calls it.
#[test]
fn what_a_marked_function_reads_stays() {
    for (function, stays) in [
        ("f(v) => v + x", false),
        ("f(float v) => v + x", true),
        ("f(v, int n) => v + x", true),
        ("method f(float v) => v + x", true),
        // Nothing reads the variable in it.
        ("f(float v) =>\n    y = x\n    v", false),
        ("f(float x) => x + 1", false),
    ] {
        let p = compiled(&format!(
            "a = array.from(1.0)\nx = a.get(bar_index)\n{function}\nplot(close)"
        ));
        assert_eq!(
            p.dump().contains("init glb1_x"),
            stays,
            "{function}\n{}",
            p.dump()
        );
    }
    // In a slice too, where the function stands ahead of the request.
    let slice = |body: &str| {
        let p = compiled(body);
        programs(chart_request(&p, 0))[0].dump()
    };
    let (script, function) = (
        "a = array.from(1.0)\nx = a.get(bar_index)\n",
        "f(float v) => v + x\n",
    );
    let request = "r = request.security(\"X\", \"60\", ta.cum(1))\nplot(r)\nplot(x)\n";
    assert!(slice(&format!("{script}{function}{request}")).contains("init glb1_x"));
    assert!(!slice(&format!("{script}{request}{function}")).contains("init glb1_x"));
}

#[test]
fn the_text_of_a_tuple_declaration_is_a_block() {
    let runs_alone = |declaration: &str| {
        let p = compiled(&format!(
            "a = array.from(1.0)\nx = a.get(bar_index)\nf(v) => v * a.get(0)\ny = f(1)\n{declaration}\nplot(b)\nplot(x + y)"
        ));
        !programs(chart_request(&p, 0))[0].dump().contains("f[_fn")
    };
    // An operand in a block that needs nothing around it runs alone.
    assert!(runs_alone(
        "[b, c] = request.security(\"X\", \"60\", [close * 2, high * 2])"
    ));
    assert!(!runs_alone(
        "b = request.security(\"X\", \"60\", close * 2 + bar_index)"
    ));
}

#[test]
fn what_stays_refused() {
    for (body, message) in [
        (
            "x = request.security(\"X\", \"60\", close, calc_bars_count = -5)\nplot(x)",
            "第 3 行，第 58 欄：The \"request.security()\" function cannot have a negative \"calc_bars_count\" value. Use a positive value in the function call. (CE10039)",
        ),
        (
            "var t = table.new(position.top_right, 1, 1)\nf(x) =>\n    table.cell(t, 0, 0, \"a\")\n    x\nplot(request.security(\"X\", \"60\", f(close)))",
            "built-in \"table.cell\" cannot be used with any parameter of the \"security()\" function. (CE10057)",
        ),
        (
            // Evaluated on the chart, where its fields are taken for arguments.
            "type T\n    float gaps\nvar a = array.new<float>()\nf() =>\n    a.push(1)\n    T.new(1)\nx = request.security(\"X\", \"60\", f())\nplot(x.gaps)",
            "not supported yet: request.security() of an object with a field named like an argument at 9:5",
        ),
        (
            "plot(request.security_lower_tf(\"X\", \"5\", close, currency = close).size())",
            "not supported yet: a request with a float currency at 3:60",
        ),
    ] {
        assert_eq!(refusal(body), message, "{body}");
    }
}

/// `x = f()` stays in the slice of the next request (a call is an effect), and
/// f's request with it, since the operand leads to an `a` (R51): its data are
/// read, but nothing reads its value and it cannot fail, so it runs nothing.
#[test]
fn a_request_nothing_reads_runs_what_can_fail() {
    let f = |operand: &str| {
        format!(
            "f(n) =>\n    a = request.security(\"X\", \"60\", {operand})\n    a * 2\ng() =>\n    a = ta.cum(1)\n    a + close\nx = f(3)\ny = request.security(\"X\", \"60\", g())\nplot(x + y)"
        )
    };
    let inner = |operand: &str| {
        let p = compiled(&f(operand));
        let site = p.requests.iter().max_by_key(|r| r.line);
        let outer = programs(site.expect("the second request"))[0].clone();
        assert_eq!(outer.requests.len(), 1, "{}", outer.dump());
        assert!(outer.requests[0].unread, "{}", outer.dump());
        programs(&outer.requests[0])[0].clone()
    };
    assert!(inner("ta.sma(close, n)").main.stmts.is_empty());
    // A history offset that may be out of range stays.
    assert!(!inner("close[int(close)]").main.stmts.is_empty());
}
