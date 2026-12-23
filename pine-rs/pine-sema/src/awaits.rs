// SPDX-License-Identifier: AGPL-3.0-only

//! The call paths of a function that waits for a request (R47,
//! `pine-rs/DESIGN-M3.md` §M13).
//!
//! `$.call(f, "_fnN", …)` takes the call path off the engine's stack when
//! `f` returns, and a JavaScript `async` function returns at its first
//! `await`: from there on, its own calls start at the script again, whatever
//! path it runs on. Two callers then share the variables of the functions
//! it calls behind a request. [`Expr::Await`] marks where that happens.
//!
//! A function is `async` when its text has an `await`: a request, a call of
//! such a function, an IIFE with one. It waits there although the request is
//! in a branch that does not run, and it gives `undefined` where another
//! function gives na.

use std::collections::HashSet;

use pine_syntax::ast::Pos;
use pine_vm::ir::{Body, Capture, Expr, Offset, Program, Step, Stmt, StmtKind};

use crate::irwalk::{self, Renumber};
use crate::lower::unsupported;
use crate::CompileError;

/// A written call and the function it runs.
type Call = (u32, u32);

/// Marks the functions that wait and, in those where it can be seen, where.
/// Before any dead code goes: the text decides.
pub fn mark(p: &mut Program) -> Result<(), CompileError> {
    if p.requests.is_empty() {
        return Ok(());
    }
    let mut waits = vec![false; p.functions.len()];
    loop {
        let next = (0..waits.len()).find(|i| {
            let mut found = false;
            irwalk::body(&p.functions[*i].body, &mut |e| {
                found |= match e {
                    Expr::Request { .. } => true,
                    Expr::CallUser { func, .. } => waits[*func as usize],
                    _ => false,
                }
            });
            found && !waits[*i]
        });
        match next {
            Some(i) => waits[i] = true,
            None => break,
        }
    }
    struct Wrap<'a>(&'a [bool]);
    impl Renumber for Wrap<'_> {
        fn expression(&mut self, e: &mut Expr) {
            let waits = match &*e {
                Expr::Request { .. } => true,
                Expr::CallUser { func, .. } => self.0[*func as usize],
                Expr::Block(b) => {
                    let mut found = false;
                    irwalk::body(b, &mut |e| found |= matches!(e, Expr::Await(_)));
                    found
                }
                _ => false,
            };
            if waits {
                let inner = std::mem::replace(e, Expr::Const(pine_vm::Value::Undef));
                *e = Expr::Await(Box::new(inner));
            }
        }
    }
    for (f, waits_here) in p.functions.iter_mut().zip(&waits) {
        f.waits = *waits_here;
        if f.waits {
            irwalk::renumber_body(&mut f.body, &mut Wrap(&waits));
        }
    }
    relax(p);
    one_number(p)
}

/// The written calls of the functions a function has behind an `await`, or
/// may have, with what they run: their call path starts at the script.
pub fn unwound(b: &Body) -> Vec<Call> {
    #[derive(Default)]
    struct Order {
        waited: bool,
        calls: Vec<Call>,
    }
    impl Order {
        fn expression(&mut self, e: &Expr) {
            match e {
                Expr::Block(b) => self.body(b),
                e => irwalk::children(e, &mut |c| self.expression(c), &mut |_| {}),
            }
            match e {
                Expr::Await(_) => self.waited = true,
                Expr::CallUser { call, func, .. }
                    if self.waited && !self.calls.contains(&(*call, *func)) =>
                {
                    self.calls.push((*call, *func))
                }
                _ => {}
            }
        }

        fn body(&mut self, b: &Body) {
            for s in &b.stmts {
                irwalk::step_roots(&s.prelude, &mut |e| self.expression(e));
                self.statement(s);
                // A loop comes back to what stands ahead of its `await`.
                if matches!(
                    s.kind,
                    StmtKind::For(_) | StmtKind::ForIn(_) | StmtKind::While { .. }
                ) {
                    self.statement(s);
                }
            }
        }

        fn statement(&mut self, s: &Stmt) {
            for e in irwalk::own(s) {
                self.expression(e);
            }
            for b in irwalk::blocks(s) {
                self.body(b);
            }
        }
    }
    let mut order = Order::default();
    order.body(b);
    order.calls
}

/// The calls whose frame depends on an `await`, and that keep something in
/// it from one call to the next: two paths may share it, so none can go.
pub fn pinned(p: &Program) -> HashSet<u32> {
    p.functions
        .iter()
        .flat_map(|f| unwound(&f.body))
        .filter(|(_, func)| keeps(p, *func))
        .map(|(call, _)| call)
        .collect()
}

/// Whether a function (or one it calls) keeps a value between its calls.
fn keeps(p: &Program, func: u32) -> bool {
    let f = &p.functions[func as usize];
    let mut found = f
        .captures
        .iter()
        .any(|(_, c)| matches!(c, Capture::Global(_)));
    let mut called = Vec::new();
    irwalk::body(&f.body, &mut |e| {
        let past = |o: &Offset| !matches!(o, Offset::Const(k) if *k == 0.0);
        found |= match e {
            Expr::Read { offset, .. }
            | Expr::RecordRead { offset, .. }
            | Expr::Record { offset, .. } => past(offset),
            Expr::CallUser { func, .. } => {
                called.push(*func);
                false
            }
            Expr::Call { site, .. } => !stateless(&p.sites[*site as usize].name),
            Expr::Ta { .. }
            | Expr::Method { .. }
            | Expr::New { .. }
            | Expr::Request { .. }
            | Expr::Skipped { .. }
            | Expr::Await(_) => true,
            _ => false,
        };
    });

    found || keeps_in(&f.body) || called.into_iter().any(|f| keeps(p, f))
}

/// A `var`, or a request's operand, in a body.
fn keeps_in(b: &Body) -> bool {
    let mut found = b.stmts.iter().any(|s| {
        matches!(
            s.kind,
            StmtKind::InitVar { .. }
                | StmtKind::InitVarLoop { .. }
                | StmtKind::InitVarThunk { .. }
                | StmtKind::Destroy { .. }
        ) || s
            .prelude
            .iter()
            .any(|s| matches!(s, Step::Operand(_) | Step::Capture { .. }))
            || irwalk::blocks(s).into_iter().any(keeps_in)
    });
    irwalk::body(b, &mut |e| {
        if let Expr::Block(b) = e {
            found = found || keeps_in(b);
        }
    });
    found
}

/// A built-in that remembers nothing of its calls.
fn stateless(name: &str) -> bool {
    match name.split_once('.') {
        Some(("math", m)) => !matches!(m, "random" | "sum"),
        Some(("str" | "color", _)) => true,
        _ => matches!(name, "na" | "nz" | "int" | "float" | "bool" | "string"),
    }
}

/// Takes the marks out of the functions where nothing depends on them.
pub fn relax(p: &mut Program) {
    struct Plain;
    impl Renumber for Plain {
        fn expression(&mut self, e: &mut Expr) {
            if let Expr::Await(inner) = e {
                *e = std::mem::replace(&mut **inner, Expr::Const(pine_vm::Value::Undef));
            }
        }
    }
    let plain: Vec<usize> = (0..p.functions.len())
        .filter(|i| {
            let f = &p.functions[*i];
            f.waits && !unwound(&f.body).iter().any(|(_, func)| keeps(p, *func))
        })
        .collect();
    for i in plain {
        irwalk::renumber_body(&mut p.functions[i].body, &mut Plain);
    }
}

/// A function lowered for two signatures of argument types is one text with
/// one set of calls: behind an `await` the same call of both is one path, and
/// runs one function.
fn one_number(p: &mut Program) -> Result<(), CompileError> {
    /// The calls of a function: `(call, function)` as written, and as is.
    struct Numbers<'a>(&'a [(Call, Call)]);
    impl Renumber for Numbers<'_> {
        fn expression(&mut self, e: &mut Expr) {
            if let Expr::CallUser { call, func, .. } = e {
                if let Some((_, to)) = self.0.iter().find(|(from, _)| *from == (*call, *func)) {
                    (*call, *func) = *to;
                }
            }
        }
    }
    let marked: Vec<usize> = (0..p.functions.len())
        .filter(|i| !unwound(&p.functions[*i].body).is_empty())
        .collect();
    let mut groups: Vec<Vec<usize>> = Vec::new();
    for i in marked {
        let same = |g: &&mut Vec<usize>| p.functions[g[0]].written == p.functions[i].written;
        match groups.iter_mut().find(same) {
            Some(g) => g.push(i),
            None => groups.push(vec![i]),
        }
    }
    let calls = |i: usize| {
        let mut out: Vec<Call> = Vec::new();
        irwalk::body(&p.functions[i].body, &mut |e| {
            if let Expr::CallUser { call, func, .. } = e {
                out.push((*call, *func));
            }
        });
        out
    };
    let mut changes = Vec::new();
    for group in groups.iter().filter(|g| g.len() > 1) {
        let all: Vec<Vec<Call>> = group.iter().map(|i| calls(*i)).collect();
        let shared: Option<Vec<Call>> = (0..all[0].len())
            .map(|k| {
                let called: Option<Vec<u32>> =
                    all.iter().map(|c| c.get(k).map(|(_, f)| *f)).collect();
                Some((all[0][k].0, widest(p, &called?)?))
            })
            .collect();
        let Some(shared) = shared.filter(|_| all.iter().all(|c| c.len() == all[0].len())) else {
            let written = p.functions[group[0]].written;
            return Err(unsupported(
                "request.security() ahead of calls in a function called with values of different types",
                Pos {
                    line: written.0,
                    column: written.1,
                },
            ));
        };
        for (i, own) in group.iter().zip(all) {
            let to: Vec<_> = own.into_iter().zip(shared.iter().copied()).collect();
            changes.push((*i, to));
        }
    }
    if changes.is_empty() {
        return Ok(());
    }
    for (i, to) in changes {
        irwalk::renumber_body(&mut p.functions[i].body, &mut Numbers(&to));
    }
    // The versions nothing calls any more, with their requests.
    let mut called = vec![false; p.functions.len()];
    let mut work = vec![&p.main];
    while let Some(b) = work.pop() {
        irwalk::body(b, &mut |e| {
            if let Expr::CallUser { func, .. } = e {
                if !std::mem::replace(&mut called[*func as usize], true) {
                    work.push(&p.functions[*func as usize].body);
                }
            }
        });
    }
    for (f, _) in p.functions.iter_mut().zip(called).filter(|(_, c)| !c) {
        f.body = Body::default();
    }
    Ok(())
}

/// The function compiled for the arguments of all of these, which are one in
/// the text: what is compiled for a float is right for an int and for na.
fn widest(p: &Program, functions: &[u32]) -> Option<u32> {
    let signature = |f: u32| {
        let s = &p.functions[f as usize].signature;
        let (types, rest) = s.split_once(' ').unwrap_or((s, ""));
        (types.split(',').collect::<Vec<_>>(), rest)
    };
    let written = p.functions[functions[0] as usize].written;
    let takes = |a: &str, b: &str| a == b || a == "float" && matches!(b, "int" | "na");
    (0..p.functions.len() as u32)
        .filter(|f| p.functions[*f as usize].written == written)
        .find(|f| {
            let own = signature(*f);
            functions.iter().all(|g| {
                let other = signature(*g);
                p.functions[*g as usize].written == written
                    && own.1 == other.1
                    && own.0.len() == other.0.len()
                    && own.0.iter().zip(&other.0).all(|(a, b)| takes(a, b))
            })
        })
}
