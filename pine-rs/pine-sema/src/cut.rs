// SPDX-License-Identifier: AGPL-3.0-only

//! The statements that lead to a request on every bar
//! (`web/src/pine-request-slices.ts`, `pine-rs/DESIGN-M3.md` §M1.5).
//!
//! TradingView, 2026-12-23: the expression of a request is calculated on every
//! bar of the requested context. The conditions around the request, those
//! around the calls that lead to it too, decide only whether the chart takes
//! the value. So a slice goes straight to its request: the block that holds it
//! is entered whatever its condition, the other branches do not run, the body
//! of a loop around it runs once, and nothing behind it runs.
//!
//! What stands ahead of it in each of those blocks runs as written.

use std::cell::Cell;
use std::collections::HashMap;
use std::rc::Rc;

use pine_syntax::ast::Pos;
use pine_vm::ir::{Body, Expr, Function, Program, SlotId, Step, Stmt, StmtKind};
use pine_vm::Value;

use crate::irwalk::{self, Renumber};
use crate::lower::unsupported;
use crate::CompileError;

/// What the statements lead to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Goal {
    /// The request made at this site (`await request.security(…)`).
    Request(u32),
    /// A written call of a user function (`$.call(f, "_fnN", …)`).
    Call(u32),
}

impl Goal {
    fn is(self, e: &Expr) -> bool {
        match (self, e) {
            (Goal::Request(site), Expr::Request { site: s, .. }) => *s == site,
            (Goal::Call(call), Expr::CallUser { call: c, .. }) => *c == call,
            _ => false,
        }
    }

    fn within(self, e: &Expr) -> bool {
        let mut found = false;
        irwalk::expr(e, &mut |e| found |= self.is(e));
        found
    }

    fn within_step(self, s: &Step) -> bool {
        let mut found = false;
        irwalk::step(s, &mut |e| found |= self.is(e));
        found
    }

    fn within_stmt(self, s: &Stmt) -> bool {
        let mut found = false;
        irwalk::stmt(s, &mut |e| found |= self.is(e));
        found
    }
}

/// How an expression that holds the goal is left.
enum Left {
    /// As it is.
    Whole,
    /// Only the call: the expression evaluates it lazily.
    Only(Expr),
    /// The statements of an IIFE that lead there.
    Inside(Vec<Stmt>),
}

/// What [`straighten`] made of a program.
pub struct Straight {
    /// Anything but the end of the script's body was left out.
    pub moved: bool,
    /// The request stands in a value that is a block, of a tuple declaration
    /// (`[a, b] = for …`): the generated program holds that twice.
    pub twice: bool,
    /// The functions on the way: as written, and the copy that leads on.
    pub copies: Vec<(u32, u32)>,
    /// The line of the last statement left of the script's body.
    pub line: u32,
}

/// Goes from the script's body along the calls of `path` to a request. The
/// functions on the way get copies that lead to the next one, and the calls on
/// the way run the copies.
///
/// The variables of a copy (`$$.let.fn1_x`) are still those of the function: the JavaScript
/// engine's dead-code pass takes the two for one (`dead::remove_dead_code`).
/// [`separate`] gives the copies their own.
pub fn straighten(
    program: &mut Program,
    site: u32,
    path: &[u32],
) -> Result<Straight, CompileError> {
    // The function each call of the path runs.
    let mut functions = Vec::with_capacity(path.len());
    let mut body = &program.main;
    for call in path {
        let mut found = None;
        irwalk::body(body, &mut |e| match e {
            Expr::CallUser { func, call: c, .. } if c == call => {
                found = found.or(Some(*func as usize));
            }
            _ => {}
        });
        let f = found.expect("a call of the path");
        functions.push(f);
        body = &program.functions[f].body;
    }
    let mut goal = Goal::Request(site);
    let mut next: Option<Turn> = None;
    let mut copies = Vec::with_capacity(path.len());
    let twice = Cell::new(false);
    for (k, f) in functions.iter().enumerate().rev() {
        let mut copy: Function = program.functions[*f].clone();
        let lead = Lead {
            goal,
            names: &program.local_names,
            twice: &twice,
        };
        lead.body(&mut copy.body)?;
        if let Some(turn) = &mut next {
            irwalk::renumber_body(&mut copy.body, turn);
        }
        let mut fresh = Fresh {
            temps: HashMap::new(),
            next: program.temps,
            locals: HashMap::new(),
            names: &mut program.local_names,
        };
        irwalk::renumber_body(&mut copy.body, &mut fresh);
        program.temps = fresh.next;
        program.locals = program.local_names.len() as u32;
        let index = program.functions.len() as u32;
        program.functions.push(copy);
        copies.push((*f as u32, index));
        goal = Goal::Call(path[k]);
        next = Some(Turn(path[k], index));
    }
    let mut main = std::mem::take(&mut program.main);
    let lead = Lead {
        goal,
        names: &program.local_names,
        twice: &twice,
    };
    let holds = |s: &&Stmt| lead.goal.within_stmt(s);
    let line = main.stmts.iter().find(holds).map_or(0, |s| s.line);
    let moved = lead.body(&mut main)?;
    if let Some(turn) = &mut next {
        irwalk::renumber_body(&mut main, turn);
    }
    program.main = main;
    Ok(Straight {
        moved: moved || !path.is_empty(),
        twice: twice.get(),
        copies,
        line,
    })
}

/// Gives the copies variables of their own, and empties the functions nothing
/// calls.
pub fn separate(program: &mut Program, copies: &[(u32, u32)]) {
    for (_, copy) in copies {
        let mut f = std::mem::take(&mut program.functions[*copy as usize]);
        let mut slots = Slots(Vec::with_capacity(f.slots.len()));
        for s in &f.slots {
            let mut info = program.slots[*s as usize].clone();
            info.func = Some(*copy);
            slots.0.push((*s, program.slots.len() as SlotId));
            program.slots.push(info);
        }
        irwalk::renumber_function(&mut f, &mut slots);
        program.functions[*copy as usize] = f;
    }
    let mut called = vec![false; program.functions.len()];
    let mut work = vec![&program.main];
    while let Some(b) = work.pop() {
        irwalk::body(b, &mut |e| {
            if let Expr::CallUser { func, .. } = e {
                if !std::mem::replace(&mut called[*func as usize], true) {
                    work.push(&program.functions[*func as usize].body);
                }
            }
        });
    }
    for (f, called) in program.functions.iter_mut().zip(called) {
        if !called {
            f.body = Body::default();
        }
    }
}

/// The call that runs another function from now on.
struct Turn(u32, u32);

impl Renumber for Turn {
    fn expression(&mut self, e: &mut Expr) {
        match e {
            Expr::CallUser { func, call, .. } if *call == self.0 => *func = self.1,
            _ => {}
        }
    }
}

/// Gives a copy temporaries and locals of its own: each JavaScript function
/// has its own `const temp_1` and `let i`.
struct Fresh<'a> {
    temps: HashMap<u32, u32>,
    next: u32,
    locals: HashMap<u32, u32>,
    names: &'a mut Vec<Rc<str>>,
}

impl Fresh<'_> {
    fn temp(&mut self, temp: &mut u32) {
        *temp = *self.temps.entry(*temp).or_insert_with(|| {
            self.next += 1;
            self.next - 1
        });
    }

    fn local(&mut self, local: &mut u32) {
        let names = &mut self.names;
        *local = *self.locals.entry(*local).or_insert_with(|| {
            let name = Rc::clone(&names[*local as usize]);
            names.push(name);
            names.len() as u32 - 1
        });
    }

    fn step(&mut self, step: &mut Step) {
        match step {
            Step::Temp { id, .. } => self.temp(id),
            Step::Record { temp, .. } => self.temp(temp),
            Step::Operand(o) => {
                self.temp(&mut o.temp);
                o.steps.iter_mut().for_each(|s| self.step(s));
            }
            Step::Capture { .. } => {}
        }
    }
}

impl Renumber for Fresh<'_> {
    fn block(&mut self, b: &mut Body) {
        for s in &mut b.stmts {
            s.prelude.iter_mut().for_each(|s| self.step(s));
            match &mut s.kind {
                StmtKind::SetLocal { local, .. }
                | StmtKind::SetField {
                    into: Some(local), ..
                } => self.local(local),
                StmtKind::For(l) => self.local(&mut l.counter),
                StmtKind::ForIn(l) => {
                    self.local(&mut l.value);
                    l.index.iter_mut().for_each(|i| self.local(i));
                }
                _ => {}
            }
        }
    }

    fn expression(&mut self, e: &mut Expr) {
        match e {
            Expr::Temp(temp)
            | Expr::RecordRead { temp, .. }
            | Expr::Request { operand: temp, .. } => self.temp(temp),
            Expr::Local(local) | Expr::AssignLocal { local, .. } => self.local(local),
            _ => {}
        }
    }
}

struct Slots(Vec<(SlotId, SlotId)>);

impl Renumber for Slots {
    fn slot(&mut self, s: &mut SlotId) {
        if let Some((_, to)) = self.0.iter().find(|(from, _)| from == s) {
            *s = *to;
        }
    }
}

struct Lead<'a> {
    goal: Goal,
    names: &'a [Rc<str>],
    /// See [`Straight::twice`].
    twice: &'a Cell<bool>,
}

fn nothing(prelude: Vec<Step>, line: u32) -> Stmt {
    Stmt {
        prelude,
        kind: StmtKind::Expr(Expr::Const(Value::Undef)),
        line,
    }
}

impl Lead<'_> {
    /// `tuple`: the block that leads to the goal is a tuple declaration's value.
    fn held_twice(&self, tuple: bool) {
        if tuple && matches!(self.goal, Goal::Request(_)) {
            self.twice.set(true);
        }
    }

    /// Cuts a body behind the goal. Gives whether more than its end went.
    fn body(&self, b: &mut Body) -> Result<bool, CompileError> {
        let (stmts, moved) = self.list(std::mem::take(&mut b.stmts), false)?;
        b.stmts = stmts;
        Ok(moved)
    }

    /// `straight`: the statements ahead of the one that holds the goal, and
    /// what is left of that. In an IIFE those that return belong to another
    /// branch.
    fn list(&self, stmts: Vec<Stmt>, iife: bool) -> Result<(Vec<Stmt>, bool), CompileError> {
        let mut out: Vec<Stmt> = Vec::with_capacity(stmts.len());
        for s in stmts {
            if self.goal.within_stmt(&s) {
                let moved = self.statement(s, &mut out)?;
                return Ok((out, moved));
            }
            match iife && returns(&s) {
                true => out.push(nothing(s.prelude, s.line)),
                false => out.push(s),
            }
        }
        unreachable!("a list without the goal")
    }

    /// `lead`.
    fn statement(&self, s: Stmt, out: &mut Vec<Stmt>) -> Result<bool, CompileError> {
        // A tuple declaration is a block of its own.
        let tuple = irwalk::own(&s)
            .into_iter()
            .any(|e| matches!(e, Expr::ToTuple { .. }));
        let Stmt {
            mut prelude,
            kind,
            line,
        } = s;
        // A hoisted step is a statement of its own.
        if let Some(k) = prelude.iter().position(|s| self.goal.within_step(s)) {
            prelude.truncate(k + 1);
            let step = prelude.pop().expect("the step");
            let inside = self.step(step, &mut prelude)?;
            out.push(nothing(prelude, line));
            return Ok(match inside {
                Left::Whole => tuple,
                Left::Only(_) => true,
                Left::Inside(stmts) => {
                    self.held_twice(tuple);
                    out.extend(stmts);
                    true
                }
            });
        }
        let only = |e: &Expr| {
            let mut call = None;
            irwalk::expr(e, &mut |e| {
                if self.goal.is(e) {
                    call = call.take().or(Some(e.clone()));
                }
            });
            StmtKind::Expr(call.expect("the call"))
        };
        let holds = |e: &Expr| self.goal.within(e);
        let (names, inner, looped): (Vec<(u32, Expr)>, Body, bool) = match kind {
            StmtKind::If { ref test, .. } | StmtKind::While { ref test, .. } if holds(test) => {
                let kind = only(test);
                out.push(Stmt {
                    prelude,
                    kind,
                    line,
                });
                return Ok(true);
            }
            StmtKind::If {
                test,
                then,
                otherwise,
            } => {
                // The discriminant of a `switch`: nothing compares with it.
                if let Expr::StrictEq { left, .. } = &test {
                    if let (Expr::Local(d), Some(last)) = (&**left, out.last_mut()) {
                        let set = |k: &StmtKind| matches!(k, StmtKind::SetLocal { local, .. } if local == d);
                        if self.names[*d as usize].is_empty() && set(&last.kind) {
                            *last = nothing(std::mem::take(&mut last.prelude), last.line);
                        }
                    }
                }
                let mut in_then = false;
                irwalk::body(&then, &mut |e| in_then |= self.goal.is(e));
                match (in_then, otherwise) {
                    (true, _) => (Vec::new(), then, false),
                    (false, Some(o)) => (Vec::new(), o, false),
                    (false, None) => unreachable!("a branch with the goal"),
                }
            }
            StmtKind::For(l) => {
                let bounds = [Some(&l.from), Some(&l.to), l.step.as_ref()];
                if let Some(e) = bounds.into_iter().flatten().find(|e| holds(e)) {
                    let kind = only(e);
                    out.push(Stmt {
                        prelude,
                        kind,
                        line,
                    });
                    return Ok(true);
                }
                (vec![(l.counter, l.from)], l.body, true)
            }
            StmtKind::ForIn(l) => {
                if holds(&l.iterable) {
                    let kind = only(&l.iterable);
                    out.push(Stmt {
                        prelude,
                        kind,
                        line,
                    });
                    return Ok(true);
                }
                // `let x = [...$.iter(a)][0]`; `let [i, x] = […][0] ?? []`.
                let first = Expr::First {
                    iterable: Box::new(l.iterable),
                    entries: l.entries,
                };
                let mut names = vec![(l.value, first)];
                if l.entries {
                    let part = |index| Expr::TupleGet {
                        tuple: Box::new(Expr::Local(l.value)),
                        index,
                    };
                    names.extend(l.index.map(|i| (i, part(0))));
                    names.push((l.value, part(1)));
                }
                (names, l.body, true)
            }
            StmtKind::While { body, .. } => (Vec::new(), body, true),
            StmtKind::Return(ref e) => {
                // `return (() => { switch … })()`: what leads there inside.
                if let Left::Inside(stmts) = self.value(e)? {
                    out.push(nothing(prelude, line));
                    out.extend(stmts);
                    return Ok(true);
                }
                let kind = only(e);
                out.push(Stmt {
                    prelude,
                    kind,
                    line,
                });
                return Ok(true);
            }
            kind => {
                let whole = Stmt {
                    prelude,
                    kind,
                    line,
                };
                let own = irwalk::own(&whole).into_iter().find(|e| holds(e));
                return match self.value(own.expect("an expression with the goal"))? {
                    Left::Whole => {
                        out.push(whole);
                        Ok(tuple)
                    }
                    Left::Only(call) => {
                        out.push(Stmt {
                            kind: StmtKind::Expr(call),
                            ..whole
                        });
                        Ok(true)
                    }
                    Left::Inside(stmts) => {
                        self.held_twice(tuple);
                        out.push(nothing(whole.prelude, line));
                        out.extend(stmts);
                        Ok(true)
                    }
                };
            }
        };
        out.push(nothing(prelude, line));
        for (local, value) in names {
            out.push(Stmt {
                prelude: Vec::new(),
                kind: StmtKind::SetLocal { local, value },
                line,
            });
        }
        let (mut inner, _) = self.list(inner.stmts, false)?;
        if looped {
            without_jumps(&mut inner);
        }
        out.extend(inner);
        Ok(true)
    }

    /// A hoisted step that holds the goal; it goes to `out` as far as it is
    /// left.
    fn step(&self, step: Step, out: &mut Vec<Step>) -> Result<Left, CompileError> {
        match step {
            Step::Operand(mut o) => {
                if let Some(k) = o.steps.iter().position(|s| self.goal.within_step(s)) {
                    o.steps.truncate(k + 1);
                    let inner = o.steps.pop().expect("the step");
                    let left = self.step(inner, &mut o.steps)?;
                    o.value = Expr::Const(Value::Undef);
                    out.push(Step::Operand(o));
                    return Ok(left);
                }
                let left = self.value(&o.value)?;
                if matches!(left, Left::Whole) {
                    out.push(Step::Operand(o));
                    return Ok(left);
                }
                let temp = o.temp;
                o.value = Expr::Const(Value::Undef);
                out.push(Step::Operand(o));
                if let Left::Only(call) = &left {
                    out.push(Step::Temp {
                        id: temp,
                        expr: call.clone(),
                    });
                }
                Ok(left)
            }
            Step::Temp { ref expr, .. } | Step::Record { ref expr, .. } => {
                let left = self.value(expr)?;
                match (&left, step) {
                    (Left::Whole, step) => out.push(step),
                    (Left::Only(call), Step::Temp { id, .. })
                    | (Left::Only(call), Step::Record { temp: id, .. }) => out.push(Step::Temp {
                        id,
                        expr: call.clone(),
                    }),
                    _ => {}
                }
                Ok(left)
            }
            Step::Capture { .. } => Err(unsupported(
                "a request made for another one here",
                Pos::new(0, 0),
            )),
        }
    }

    /// What is left of an expression that holds the goal.
    fn value(&self, e: &Expr) -> Result<Left, CompileError> {
        let mut lazy = false;
        let mut at = e;
        loop {
            if self.goal.is(at) {
                return Ok(match lazy {
                    true => Left::Only(at.clone()),
                    false => Left::Whole,
                });
            }
            let next = match at {
                Expr::Block(b) => {
                    let (stmts, _) = self.list(b.stmts.clone(), true)?;
                    return Ok(Left::Inside(stmts));
                }
                Expr::Cond {
                    test,
                    then,
                    otherwise,
                } => {
                    let part = [&**test, &**then, &**otherwise]
                        .into_iter()
                        .find(|e| self.goal.within(e))
                        .expect("a part with the goal");
                    lazy |= !std::ptr::eq(part, &**test);
                    part
                }
                Expr::Logical { left, right, .. } => match self.goal.within(left) {
                    true => &**left,
                    false => {
                        lazy = true;
                        &**right
                    }
                },
                at => {
                    let mut part = None;
                    irwalk::children(
                        at,
                        &mut |c| {
                            if part.is_none() && self.goal.within(c) {
                                part = Some(c);
                            }
                        },
                        &mut |_| {},
                    );
                    part.expect("a part with the goal")
                }
            };
            at = next;
        }
    }
}

/// Whether a statement returns from the IIFE it stands in.
fn returns(s: &Stmt) -> bool {
    matches!(s.kind, StmtKind::Return(_))
        || irwalk::blocks(s)
            .into_iter()
            .any(|b| b.stmts.iter().any(returns))
}

/// `withoutJumps`: the `break`s and `continue`s of a loop whose body runs once.
fn without_jumps(stmts: &mut Vec<Stmt>) {
    for s in stmts {
        match &mut s.kind {
            StmtKind::Break | StmtKind::Continue => {
                *s = nothing(std::mem::take(&mut s.prelude), s.line);
            }
            StmtKind::If {
                then, otherwise, ..
            } => {
                without_jumps(&mut then.stmts);
                if let Some(o) = otherwise {
                    without_jumps(&mut o.stmts);
                }
            }
            _ => {}
        }
    }
}
