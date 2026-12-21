// SPDX-License-Identifier: AGPL-3.0-only

//! Dead-code removal as far as it is observable in M2 phases 1 to 3
//! (`removeUnusedPineCode`, `web/src/pine-unused.ts:749-891`; DESIGN.md
//! §1.11.4, §4 T50). Every statement of the script body and of its blocks
//! is a unit; a unit is a root when its expressions have an effect
//! (`hasEffects`); a live unit makes its enclosing statement live and the
//! units defining what it reads; every unit left dead is deleted, with the
//! errors it could raise (a string over 40960 units, a loop step, a loop
//! time-out). Values are unchanged: only live units feed the outputs.
//!
//! As in the JavaScript analysis:
//! - effects here are `plot()`, `$.stockHistoryOffset` (a checked history
//!   offset) and IIFEs (calls of an arrow function);
//! - an IIFE is not looked into: it stays whole, and every slot or local it
//!   reads anywhere is read by its statement;
//! - `break`/`continue` are live when their loop is (they do not make it
//!   live), and then make their enclosing `if`s live;
//! - hoisted temporaries are units of their own (read by their statement).
//!
//! Phase 7 extends the purity table with the other built-ins and drawings.

use pine_vm::ir::{Body, Expr, Offset, Program, Step, Stmt, StmtKind};

#[derive(Default)]
struct Live {
    slots: Vec<bool>,
    locals: Vec<bool>,
    temps: Vec<bool>,
    changed: bool,
}

fn mark(set: &mut Vec<bool>, i: u32, changed: &mut bool) {
    let i = i as usize;
    if set.len() <= i {
        set.resize(i + 1, false);
    }
    if !set[i] {
        set[i] = true;
        *changed = true;
    }
}

fn is(set: &[bool], i: u32) -> bool {
    set.get(i as usize).copied().unwrap_or(false)
}

struct Analysis<'a> {
    live: Live,
    is_plot: &'a dyn Fn(u32) -> bool,
}

/// Deletes the statements no output depends on.
pub fn remove_dead_code(program: &mut Program) {
    let sites = &program.sites;
    let is_plot = |site: u32| &*sites[site as usize].name == "plot";
    let mut analysis = Analysis {
        live: Live::default(),
        is_plot: &is_plot,
    };
    loop {
        analysis.live.changed = false;
        analysis.body(&program.main, false);
        if !analysis.live.changed {
            break;
        }
    }
    let mut main = std::mem::take(&mut program.main);
    analysis.prune(&mut main, false);
    program.main = main;
}

impl Analysis<'_> {
    /// One pass over a block: marks the reads of its live statements.
    /// `in_live_loop`: the innermost enclosing loop is live.
    fn body(&mut self, body: &Body, in_live_loop: bool) {
        for stmt in &body.stmts {
            self.stmt(stmt, in_live_loop);
        }
    }

    fn stmt(&mut self, stmt: &Stmt, in_live_loop: bool) {
        let alive = self.is_live(stmt, in_live_loop);
        if alive {
            self.own_reads(stmt);
        }
        // The statement's hoisted temporaries: live when read.
        for step in &stmt.prelude {
            let (temp, expr) = match step {
                Step::Temp { id, expr } => (*id, expr),
                Step::Record { temp, expr, .. } => (*temp, expr),
            };
            if alive || is(&self.live.temps, temp) {
                self.reads(expr);
            }
        }
        match &stmt.kind {
            StmtKind::If {
                then, otherwise, ..
            } => {
                self.body(then, in_live_loop);
                if let Some(o) = otherwise {
                    self.body(o, in_live_loop);
                }
            }
            StmtKind::For(f) => self.body(&f.body, alive),
            StmtKind::While { body, .. } => self.body(body, alive),
            _ => {}
        }
    }

    /// What a statement reads itself (not its blocks).
    fn own_reads(&mut self, stmt: &Stmt) {
        match &stmt.kind {
            // `$.init($.let.x, v)`, `$.initVar($.var.x, v)` and
            // `$.stockInitializedLoop($.var.x)` read the slot itself: a live
            // one keeps every assignment of it (`$.set` does not read it).
            StmtKind::Init { slot, value }
            | StmtKind::InitVar { slot, value }
            | StmtKind::InitVarLoop { slot, value } => {
                mark(&mut self.live.slots, *slot, &mut self.live.changed);
                self.reads(value)
            }
            StmtKind::Set { value, .. }
            | StmtKind::SetLocal { value, .. }
            | StmtKind::Expr(value)
            | StmtKind::Return(value) => self.reads(value),
            StmtKind::If { test, .. } | StmtKind::While { test, .. } => self.reads(test),
            StmtKind::For(f) => {
                self.reads(&f.from);
                self.reads(&f.to);
                if let Some(s) = &f.step {
                    self.reads(s);
                }
            }
            StmtKind::Destroy { .. } | StmtKind::Break | StmtKind::Continue => {}
        }
    }

    /// Whether a statement is live with what is known to be read so far.
    fn is_live(&self, stmt: &Stmt, in_live_loop: bool) -> bool {
        let live = &self.live;
        let prelude = stmt.prelude.iter().any(|step| match step {
            Step::Temp { id, expr } => is(&live.temps, *id) || self.has_effect(expr),
            Step::Record { temp, expr, .. } => is(&live.temps, *temp) || self.has_effect(expr),
        });
        if prelude {
            return true;
        }
        match &stmt.kind {
            StmtKind::Init { slot, value }
            | StmtKind::InitVar { slot, value }
            | StmtKind::InitVarLoop { slot, value }
            | StmtKind::Set { slot, value } => is(&live.slots, *slot) || self.has_effect(value),
            StmtKind::SetLocal { local, value } => {
                is(&live.locals, *local) || self.has_effect(value)
            }
            StmtKind::Destroy { slot } => is(&live.slots, *slot),
            StmtKind::Expr(e) => self.has_effect(e),
            // Inside IIFEs only, which are kept whole.
            StmtKind::Return(_) => true,
            StmtKind::Break | StmtKind::Continue => in_live_loop,
            StmtKind::If {
                test,
                then,
                otherwise,
            } => {
                self.has_effect(test)
                    || self.any_live(then, in_live_loop)
                    || otherwise
                        .as_ref()
                        .is_some_and(|o| self.any_live(o, in_live_loop))
            }
            // A loop's own `break`s do not make it live.
            StmtKind::For(f) => {
                self.has_effect(&f.from)
                    || self.has_effect(&f.to)
                    || f.step.as_ref().is_some_and(|s| self.has_effect(s))
                    || self.any_live(&f.body, false)
            }
            StmtKind::While { test, body } => self.has_effect(test) || self.any_live(body, false),
        }
    }

    fn any_live(&self, body: &Body, in_live_loop: bool) -> bool {
        body.stmts.iter().any(|s| self.is_live(s, in_live_loop))
    }

    /// `hasEffects` for the expressions of phases 1 to 3.
    fn has_effect(&self, e: &Expr) -> bool {
        let mut found = false;
        visit(e, &mut |x| match x {
            Expr::Call { site, .. } if (self.is_plot)(*site) => found = true,
            Expr::Block(_) => found = true,
            Expr::Read { offset, .. }
            | Expr::Series { offset, .. }
            | Expr::RecordRead { offset, .. }
            | Expr::Record { offset, .. } => {
                if matches!(offset, Offset::Checked { .. }) {
                    found = true
                }
            }
            _ => {}
        });
        found
    }

    /// Marks what an expression reads, every statement of an IIFE in it
    /// included (`referenceKeys` walks the whole expression).
    fn reads(&mut self, e: &Expr) {
        let mut blocks: Vec<&Body> = Vec::new();
        {
            let Live {
                slots,
                locals,
                temps,
                changed,
            } = &mut self.live;
            visit(e, &mut |x| match x {
                Expr::Read { slot, .. }
                | Expr::Record { slot, .. }
                | Expr::SetSlot { slot, .. } => mark(slots, *slot, changed),
                Expr::RecordRead { slot, temp, .. } => {
                    mark(slots, *slot, changed);
                    mark(temps, *temp, changed);
                }
                Expr::Local(l) | Expr::AssignLocal { local: l, .. } => mark(locals, *l, changed),
                Expr::Temp(t) => mark(temps, *t, changed),
                Expr::Block(body) => blocks.push(&**body),
                _ => {}
            });
        }
        for body in blocks {
            self.all_reads(body);
        }
    }

    /// Every read of every statement of an IIFE's body.
    fn all_reads(&mut self, body: &Body) {
        for stmt in &body.stmts {
            for step in &stmt.prelude {
                match step {
                    Step::Temp { expr, .. } | Step::Record { expr, .. } => self.reads(expr),
                }
            }
            self.own_reads(stmt);
            match &stmt.kind {
                StmtKind::If {
                    then, otherwise, ..
                } => {
                    self.all_reads(then);
                    if let Some(o) = otherwise {
                        self.all_reads(o);
                    }
                }
                StmtKind::For(f) => self.all_reads(&f.body),
                StmtKind::While { body, .. } => self.all_reads(body),
                _ => {}
            }
        }
    }

    /// Deletes the dead statements (not inside IIFEs). A loop that stays is
    /// live, so its `break`s stay.
    fn prune(&self, body: &mut Body, in_live_loop: bool) {
        body.stmts.retain(|s| self.is_live(s, in_live_loop));
        for stmt in &mut body.stmts {
            match &mut stmt.kind {
                StmtKind::If {
                    then, otherwise, ..
                } => {
                    self.prune(then, in_live_loop);
                    if let Some(o) = otherwise {
                        self.prune(o, in_live_loop);
                    }
                }
                StmtKind::For(f) => self.prune(&mut f.body, true),
                StmtKind::While { body, .. } => self.prune(body, true),
                _ => {}
            }
        }
    }
}

/// Every sub-expression, offsets included, not entering IIFE bodies.
fn visit<'a>(e: &'a Expr, f: &mut dyn FnMut(&'a Expr)) {
    f(e);
    let offset = |o: &'a Offset, f: &mut dyn FnMut(&'a Expr)| {
        if let Offset::Checked { value, .. } = o {
            visit(value, f);
        }
    };
    match e {
        Expr::Read { offset: o, .. }
        | Expr::Series { offset: o, .. }
        | Expr::RecordRead { offset: o, .. } => offset(o, f),
        Expr::Record {
            value, offset: o, ..
        } => {
            visit(value, f);
            offset(o, f);
        }
        Expr::Unary { arg, .. } => visit(arg, f),
        Expr::Binary { left, right, .. }
        | Expr::Native { left, right, .. }
        | Expr::StrictEq { left, right }
        | Expr::Logical { left, right, .. } => {
            visit(left, f);
            visit(right, f);
        }
        Expr::Cond {
            test,
            then,
            otherwise,
        } => {
            visit(test, f);
            visit(then, f);
            visit(otherwise, f);
        }
        Expr::Call { args, .. } | Expr::Tuple(args) => {
            for a in args {
                visit(a, f);
            }
        }
        Expr::ToTuple { value, .. }
        | Expr::TupleGet { tuple: value, .. }
        | Expr::AssignLocal { value, .. }
        | Expr::SetSlot { value, .. } => visit(value, f),
        Expr::Const(_) | Expr::Temp(_) | Expr::Local(_) | Expr::BarState(_) | Expr::Block(_) => {}
    }
}
