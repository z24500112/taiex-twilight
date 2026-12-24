// SPDX-License-Identifier: AGPL-3.0-only

//! Walks over the IR (`pine_vm::ir`): every expression of a body, IIFE
//! bodies included; and the renumbering of what a program's code refers to
//! (slots, functions, built-in states, environment values).

use pine_vm::ir::{
    Body, Capture, Expr, Function, Offset, Operand, Program, SlotId, Step, Stmt, StmtKind, TaSource,
};

/// Every expression of a body in the order it is written, parents first;
/// those of nested blocks and IIFEs included.
pub fn body<'a>(b: &'a Body, f: &mut dyn FnMut(&'a Expr)) {
    for s in &b.stmts {
        stmt(s, f);
    }
}

pub fn stmt<'a>(s: &'a Stmt, f: &mut dyn FnMut(&'a Expr)) {
    for step in &s.prelude {
        self::step(step, f);
    }
    for e in own(s) {
        expr(e, f);
    }
    for b in blocks(s) {
        body(b, f);
    }
}

pub fn step<'a>(s: &'a Step, f: &mut dyn FnMut(&'a Expr)) {
    match s {
        Step::Temp { expr: e, .. } | Step::Record { expr: e, .. } | Step::Capture { expr: e } => {
            expr(e, f)
        }
        Step::Operand(o) => {
            for step in &o.steps {
                self::step(step, f);
            }
            expr(&o.value, f);
        }
    }
}

/// The expressions of a list of steps, as [`body`].
pub fn steps<'a>(steps: &'a [Step], f: &mut dyn FnMut(&'a Expr)) {
    for s in steps {
        step(s, f);
    }
}

/// The whole expressions of steps, those of a request's operand included.
pub fn step_roots<'a>(steps: &'a [Step], f: &mut dyn FnMut(&'a Expr)) {
    for s in steps {
        match s {
            Step::Temp { expr, .. } | Step::Record { expr, .. } | Step::Capture { expr } => f(expr),
            Step::Operand(o) => {
                step_roots(&o.steps, f);
                f(&o.value);
            }
        }
    }
}

/// The whole expressions of a body's steps and statements, nested blocks
/// included, not their parts.
pub fn roots<'a>(b: &'a Body, f: &mut dyn FnMut(&'a Expr)) {
    for s in &b.stmts {
        step_roots(&s.prelude, f);
        own(s).into_iter().for_each(&mut *f);
        for b in blocks(s) {
            roots(b, f);
        }
    }
}

/// The expressions a statement holds itself (not its blocks').
pub fn own(s: &Stmt) -> Vec<&Expr> {
    match &s.kind {
        StmtKind::Init { value, .. }
        | StmtKind::InitVar { value, .. }
        | StmtKind::InitVarLoop { value, .. }
        | StmtKind::InitVarThunk { value, .. }
        | StmtKind::Set { value, .. }
        | StmtKind::SetLocal { value, .. }
        | StmtKind::Expr(value)
        | StmtKind::Return(value) => vec![value],
        StmtKind::SetField { object, value, .. } => vec![object, value],
        StmtKind::If { test, .. } | StmtKind::While { test, .. } => vec![test],
        StmtKind::For(l) => {
            let mut out = vec![&l.from, &l.to];
            out.extend(l.step.iter());
            out
        }
        StmtKind::ForIn(l) => vec![&l.iterable],
        StmtKind::Destroy { .. } | StmtKind::Break | StmtKind::Continue => Vec::new(),
    }
}

/// The blocks of a statement.
pub fn blocks(s: &Stmt) -> Vec<&Body> {
    match &s.kind {
        StmtKind::If {
            then, otherwise, ..
        } => {
            let mut out = vec![then];
            out.extend(otherwise.iter());
            out
        }
        StmtKind::For(l) => vec![&l.body],
        StmtKind::ForIn(l) => vec![&l.body],
        StmtKind::While { body, .. } => vec![body],
        _ => Vec::new(),
    }
}

/// An expression and its sub-expressions, offsets and IIFE bodies included.
pub fn expr<'a>(e: &'a Expr, f: &mut dyn FnMut(&'a Expr)) {
    f(e);
    children(e, &mut |c| expr(c, f), &mut |_| {});
    if let Expr::Block(b) = e {
        body(b, f);
    }
}

/// The direct sub-expressions, and the IIFE body of a block.
pub fn children<'a>(e: &'a Expr, f: &mut dyn FnMut(&'a Expr), block: &mut dyn FnMut(&'a Body)) {
    fn offset<'a>(o: &'a Offset, f: &mut dyn FnMut(&'a Expr)) {
        if let Offset::Checked { value, .. } = o {
            f(value);
        }
    }
    match e {
        Expr::Const(_)
        | Expr::Named { .. }
        | Expr::Temp(_)
        | Expr::Local(_)
        | Expr::BarState(_)
        | Expr::Leftover
        | Expr::Env(_) => {}
        Expr::Read { offset: o, .. }
        | Expr::Series { offset: o, .. }
        | Expr::RecordRead { offset: o, .. } => offset(o, f),
        Expr::Record {
            value, offset: o, ..
        } => {
            f(value);
            offset(o, f);
        }
        Expr::Unary { arg, .. } => f(arg),
        Expr::Binary { left, right, .. }
        | Expr::Native { left, right, .. }
        | Expr::StrictEq { left, right }
        | Expr::Logical { left, right, .. } => {
            f(left);
            f(right);
        }
        Expr::Cond {
            test,
            then,
            otherwise,
        } => {
            f(test);
            f(then);
            f(otherwise);
        }
        Expr::Call { args, .. }
        | Expr::Data { args, .. }
        | Expr::Tuple(args)
        | Expr::CallUser { args, .. } => args.iter().for_each(f),
        Expr::Method { receiver, args, .. } => {
            f(receiver);
            args.iter().for_each(f);
        }
        Expr::Block(b) => block(b),
        Expr::New { args, .. } => args.iter().for_each(|(_, a)| f(a)),
        Expr::Field { object, .. }
        | Expr::CopyObject(object)
        | Expr::First {
            iterable: object, ..
        } => f(object),
        Expr::ToTuple { value, .. }
        | Expr::TupleGet { tuple: value, .. }
        | Expr::AssignLocal { value, .. }
        | Expr::SetSlot { value, .. } => f(value),
        Expr::Ta { args, .. } => {
            for a in args {
                if let Some(o) = &a.dynamic {
                    offset(o, f);
                }
                if let TaSource::Record { value, .. } | TaSource::Value(value) = &a.source {
                    f(value);
                }
            }
        }
        Expr::Request {
            symbol,
            timeframe,
            options,
            ..
        } => {
            f(symbol);
            f(timeframe);
            options.iter().for_each(|(_, e)| f(e));
        }
        Expr::Skipped {
            symbol,
            timeframe,
            value,
            ..
        } => {
            f(symbol);
            f(timeframe);
            f(value);
        }
    }
}

/// What a renumbering changes in place. Every reference is visited once.
pub trait Renumber {
    /// The code of a function (`None`: the script's) follows.
    fn begin(&mut self, _function: Option<usize>) {}
    fn slot(&mut self, _: &mut SlotId) {}
    fn function(&mut self, _: &mut u32) {}
    /// A built-in's state, of the running frame or of the script (`main`).
    fn state(&mut self, _: &mut u32, _main: bool) {}
    fn environment(&mut self, _: &mut u32) {}
    /// The statements of a body, a nested block or an IIFE, before they are
    /// visited.
    fn block(&mut self, _: &mut Body) {}
    /// An expression, after its parts.
    fn expression(&mut self, _: &mut Expr) {}
}

/// The code of a whole program.
pub fn renumber(p: &mut Program, r: &mut impl Renumber) {
    r.begin(None);
    renumber_body(&mut p.main, r);
    for (i, f) in p.functions.iter_mut().enumerate() {
        r.begin(Some(i));
        renumber_function(f, r);
    }
}

pub fn renumber_function(f: &mut Function, r: &mut impl Renumber) {
    f.slots.iter_mut().for_each(|s| r.slot(s));
    f.params.iter_mut().for_each(|s| r.slot(s));
    for (slot, capture) in &mut f.captures {
        r.slot(slot);
        match capture {
            Capture::Global(g) => r.slot(g),
            Capture::Flag(i) => r.environment(i),
            Capture::BarIndex => {}
        }
    }
    renumber_body(&mut f.body, r);
}

pub fn renumber_body(b: &mut Body, r: &mut impl Renumber) {
    r.block(b);
    for s in &mut b.stmts {
        for step in &mut s.prelude {
            renumber_step(step, r);
        }
        match &mut s.kind {
            StmtKind::Init { slot, value }
            | StmtKind::InitVar { slot, value }
            | StmtKind::InitVarLoop { slot, value }
            | StmtKind::InitVarThunk { slot, value }
            | StmtKind::Set { slot, value } => {
                r.slot(slot);
                renumber_expr(value, r);
            }
            StmtKind::SetField { object, value, .. } => {
                renumber_expr(object, r);
                renumber_expr(value, r);
            }
            StmtKind::SetLocal { value, .. } | StmtKind::Expr(value) | StmtKind::Return(value) => {
                renumber_expr(value, r)
            }
            StmtKind::Destroy { slot } => r.slot(slot),
            StmtKind::If {
                test,
                then,
                otherwise,
            } => {
                renumber_expr(test, r);
                renumber_body(then, r);
                if let Some(o) = otherwise {
                    renumber_body(o, r);
                }
            }
            StmtKind::For(l) => {
                renumber_expr(&mut l.from, r);
                renumber_expr(&mut l.to, r);
                if let Some(s) = &mut l.step {
                    renumber_expr(s, r);
                }
                renumber_body(&mut l.body, r);
            }
            StmtKind::ForIn(l) => {
                renumber_expr(&mut l.iterable, r);
                renumber_body(&mut l.body, r);
            }
            StmtKind::While { test, body } => {
                renumber_expr(test, r);
                renumber_body(body, r);
            }
            StmtKind::Break | StmtKind::Continue => {}
        }
    }
}

fn renumber_step(step: &mut Step, r: &mut impl Renumber) {
    match step {
        Step::Temp { expr, .. } | Step::Capture { expr } => renumber_expr(expr, r),
        Step::Record { slot, expr, .. } => {
            r.slot(slot);
            renumber_expr(expr, r);
        }
        Step::Operand(o) => {
            let Operand { steps, value, .. } = &mut **o;
            steps.iter_mut().for_each(|s| renumber_step(s, r));
            renumber_expr(value, r);
        }
    }
}

fn renumber_offset(o: &mut Offset, r: &mut impl Renumber) {
    if let Offset::Checked { value, .. } = o {
        renumber_expr(value, r);
    }
}

pub fn renumber_expr(e: &mut Expr, r: &mut impl Renumber) {
    match e {
        Expr::Const(_)
        | Expr::Named { .. }
        | Expr::Temp(_)
        | Expr::Local(_)
        | Expr::BarState(_)
        | Expr::Leftover => {}
        Expr::Env(i) => r.environment(i),
        Expr::Read { slot, offset } => {
            r.slot(slot);
            renumber_offset(offset, r);
        }
        Expr::Series { offset, .. } => renumber_offset(offset, r),
        Expr::RecordRead { slot, offset, .. } => {
            r.slot(slot);
            renumber_offset(offset, r);
        }
        Expr::Record {
            slot,
            value,
            offset,
            ..
        } => {
            r.slot(slot);
            renumber_expr(value, r);
            renumber_offset(offset, r);
        }
        Expr::Unary { arg, .. } => renumber_expr(arg, r),
        Expr::Binary { left, right, .. }
        | Expr::Native { left, right, .. }
        | Expr::StrictEq { left, right }
        | Expr::Logical { left, right, .. } => {
            renumber_expr(left, r);
            renumber_expr(right, r);
        }
        Expr::Cond {
            test,
            then,
            otherwise,
        } => {
            renumber_expr(test, r);
            renumber_expr(then, r);
            renumber_expr(otherwise, r);
        }
        Expr::Call { args, .. } | Expr::Data { args, .. } | Expr::Tuple(args) => {
            args.iter_mut().for_each(|a| renumber_expr(a, r))
        }
        Expr::CallUser { func, args, .. } => {
            r.function(func);
            args.iter_mut().for_each(|a| renumber_expr(a, r));
        }
        Expr::Method { receiver, args, .. } => {
            renumber_expr(receiver, r);
            args.iter_mut().for_each(|a| renumber_expr(a, r));
        }
        Expr::Block(b) => renumber_body(b, r),
        Expr::New { args, .. } => args.iter_mut().for_each(|(_, a)| renumber_expr(a, r)),
        Expr::Field { object, .. }
        | Expr::CopyObject(object)
        | Expr::First {
            iterable: object, ..
        } => renumber_expr(object, r),
        Expr::ToTuple { value, .. }
        | Expr::TupleGet { tuple: value, .. }
        | Expr::AssignLocal { value, .. } => renumber_expr(value, r),
        Expr::SetSlot { slot, value } => {
            r.slot(slot);
            renumber_expr(value, r);
        }
        Expr::Ta {
            state, main, args, ..
        } => {
            r.state(state, *main);
            for a in args {
                if let Some(o) = &mut a.dynamic {
                    renumber_offset(o, r);
                }
                match &mut a.source {
                    TaSource::Slot(slot) => r.slot(slot),
                    TaSource::Record { slot, value } => {
                        r.slot(slot);
                        renumber_expr(value, r);
                    }
                    TaSource::Value(value) => renumber_expr(value, r),
                    TaSource::Series(_) => {}
                }
            }
        }
        Expr::Request {
            symbol,
            timeframe,
            options,
            ..
        } => {
            renumber_expr(symbol, r);
            renumber_expr(timeframe, r);
            options.iter_mut().for_each(|(_, e)| renumber_expr(e, r));
        }
        Expr::Skipped {
            symbol,
            timeframe,
            value,
            ..
        } => {
            renumber_expr(symbol, r);
            renumber_expr(timeframe, r);
            renumber_expr(value, r);
        }
    }
    r.expression(e);
}

/// An expression and its sub-expressions, not entering the IIFEs, whose
/// bodies `block` gets.
pub fn expr_parts<'a>(e: &'a Expr, f: &mut dyn FnMut(&'a Expr), block: &mut dyn FnMut(&'a Body)) {
    f(e);
    let mut inner: Vec<&'a Expr> = Vec::new();
    children(e, &mut |c| inner.push(c), block);
    for c in inner {
        expr_parts(c, f, block);
    }
}
