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
//! - hoisted temporaries are units of their own (read by their statement);
//! - a user-function call (`$.call`) is an effect, and the bodies of the
//!   functions a live call reaches are pruned the same way, their `return`s
//!   being effects (M2 phase 4, probe: an unused `var` in a function body
//!   is removed).
//!
//! Phase 7 extends the purity table with the other built-ins and drawings.

use pine_vm::ir::{Body, Capture, Expr, Offset, Program, Step, Stmt, StmtKind, TaSource};
use pine_vm::{BuiltinSeries, Value};

#[derive(Default)]
struct Live {
    slots: Vec<bool>,
    locals: Vec<bool>,
    temps: Vec<bool>,
    /// User functions called from live code.
    functions: Vec<bool>,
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
    /// `na`, `nz`, `int`, `float`, `bool`: in a `for` header they are
    /// written `$.get(int, 0)(...)`, a call the analysis cannot see into
    /// (§4 T85).
    is_plain: &'a dyn Fn(u32) -> bool,
}

/// Deletes the statements no output depends on.
pub fn remove_dead_code(program: &mut Program) {
    let sites = &program.sites;
    // `plot` and the array methods that are not queries (M2 phase 5).
    // A method of a call's collection (`m.keys().size()`): `hasEffects`
    // does not know its namespace, so it is an effect (probe).
    let is_plot = |site: u32| {
        let s = &sites[site as usize];
        pine_std::catalogue::has_effect(&s.name)
            || crate::outputs::has_effect(&s.name)
            || &*s.id == "chained"
    };
    let is_plain = |site: u32| {
        matches!(
            &*sites[site as usize].name,
            "na" | "nz" | "int" | "float" | "bool"
        )
    };
    let mut analysis = Analysis {
        live: Live::default(),
        is_plot: &is_plot,
        is_plain: &is_plain,
    };
    loop {
        analysis.live.changed = false;
        analysis.body(&program.main, false);
        for (i, f) in program.functions.iter().enumerate() {
            if is(&analysis.live.functions, i as u32) {
                // The entry captures read their globals on every call.
                for (_, capture) in &f.captures {
                    if let Capture::Global(g) = capture {
                        mark(&mut analysis.live.slots, *g, &mut analysis.live.changed);
                    }
                }
                analysis.body(&f.body, false);
            }
        }
        if !analysis.live.changed {
            break;
        }
    }
    let mut main = std::mem::take(&mut program.main);
    analysis.prune(&mut main, false);
    program.main = main;
    for f in &mut program.functions {
        let mut body = std::mem::take(&mut f.body);
        analysis.prune(&mut body, false);
        f.body = body;
    }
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
        // The statement's hoisted temporaries: units of their own, live
        // when read or when they have an effect (`const temp_1 =
        // $.stockHistoryOffset(...)` stays when its statement goes).
        for step in &stmt.prelude {
            let (temp, expr) = step_parts(step);
            if is(&self.live.temps, temp) {
                self.reads(expr);
            } else if self.has_effect(expr) {
                // Kept for its effect alone: only the hoisted units that
                // hold the effect stay (`effect_parts`).
                let mut parts = Vec::new();
                self.effect_parts(expr, &mut parts);
                for part in &parts {
                    self.part_reads(part);
                }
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
            StmtKind::ForIn(f) => self.body(&f.body, alive),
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
            | StmtKind::InitVarThunk { slot, value }
            | StmtKind::InitVarLoop { slot, value } => {
                mark(&mut self.live.slots, *slot, &mut self.live.changed);
                self.reads(value)
            }
            StmtKind::Set { value, .. }
            | StmtKind::SetLocal { value, .. }
            | StmtKind::Expr(value)
            | StmtKind::Return(value) => self.reads(value),
            StmtKind::SetField { object, value, .. } => {
                self.reads(object);
                self.reads(value);
            }
            StmtKind::If { test, .. } | StmtKind::While { test, .. } => self.reads(test),
            StmtKind::For(f) => {
                self.reads(&f.from);
                self.reads(&f.to);
                if let Some(s) = &f.step {
                    self.reads(s);
                }
            }
            StmtKind::ForIn(f) => self.reads(&f.iterable),
            StmtKind::Destroy { .. } | StmtKind::Break | StmtKind::Continue => {}
        }
    }

    /// Whether a hoisted step is live.
    fn step_live(&self, step: &Step) -> bool {
        let (temp, expr) = step_parts(step);
        is(&self.live.temps, temp) || self.has_effect(expr)
    }

    /// Whether a statement or one of its hoisted steps stays.
    fn keeps(&self, stmt: &Stmt, in_live_loop: bool) -> bool {
        self.is_live(stmt, in_live_loop) || stmt.prelude.iter().any(|s| self.step_live(s))
    }

    /// Whether a statement itself is live with what is known to be read so
    /// far (its hoisted steps are units of their own).
    fn is_live(&self, stmt: &Stmt, in_live_loop: bool) -> bool {
        let live = &self.live;
        match &stmt.kind {
            StmtKind::Init { slot, value }
            | StmtKind::InitVar { slot, value }
            | StmtKind::InitVarLoop { slot, value }
            | StmtKind::Set { slot, value } => is(&live.slots, *slot) || self.has_effect(value),
            StmtKind::SetLocal { local, value } => {
                is(&live.locals, *local) || self.has_effect(value)
            }
            StmtKind::Destroy { slot } => is(&live.slots, *slot),
            // The thunk (`() => label.new(...)`) is a pure function
            // expression: an unused `var lb = label.new(...)` goes, and the
            // label is never made (§1.11.4, §4 T50).
            StmtKind::InitVarThunk { slot, .. } => is(&live.slots, *slot),
            // An assignment to a member is an effect (`hasEffects`).
            StmtKind::SetField { .. } => true,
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
                self.header_effect(&f.from)
                    || self.header_effect(&f.to)
                    || f.step.as_ref().is_some_and(|s| self.header_effect(s))
                    || self.any_live(&f.body, false)
            }
            StmtKind::While { test, body } => self.has_effect(test) || self.any_live(body, false),
            // `$.iter(...)` is not a known pure call (an effect); `$.entries`
            // is (`contextReads`).
            StmtKind::ForIn(f) => !f.entries || self.any_live(&f.body, false),
        }
    }

    fn any_live(&self, body: &Body, in_live_loop: bool) -> bool {
        body.stmts.iter().any(|s| self.keeps(s, in_live_loop))
    }

    /// The parts of a hoisted step that the JavaScript engine keeps when
    /// only their effect is needed: each argument of a built-in is a
    /// `$.param` record of its own, and the computed offset of an argument
    /// `x[i]` is hoisted apart (`const temp = $.stockHistoryOffset(...)`,
    /// then a pure `$.param(x, temp)`), so the history read itself goes and
    /// only the offset check stays.
    fn effect_parts<'e>(&self, e: &'e Expr, out: &mut Vec<Part<'e>>) {
        match e {
            Expr::Call { site, args, .. } if !(self.is_plot)(*site) => {
                for a in args {
                    if self.has_effect(a) {
                        self.effect_parts(a, out);
                    }
                }
            }
            Expr::Read {
                offset: o @ Offset::Checked { value, .. },
                ..
            }
            | Expr::Series {
                offset: o @ Offset::Checked { value, .. },
                ..
            }
            | Expr::RecordRead {
                offset: o @ Offset::Checked { value, .. },
                ..
            } if !self.has_effect(value) => out.push(Part::Check(o)),
            // Each `ta.param` is a record of its own, a computed offset
            // hoisted apart (§4 T79, T114).
            Expr::Ta { site, args, .. } if !(self.is_plot)(*site) => {
                for a in args {
                    if let Some(o @ Offset::Checked { value, .. }) = &a.dynamic {
                        if self.has_effect(value) {
                            self.effect_parts(value, out);
                        } else {
                            out.push(Part::Check(o));
                        }
                    }
                    if let TaSource::Record { value, .. } | TaSource::Value(value) = &a.source {
                        if self.has_effect(value) {
                            self.effect_parts(value, out);
                        }
                    }
                }
            }
            _ => out.push(Part::Whole(e)),
        }
    }

    fn part_reads(&mut self, part: &Part<'_>) {
        match part {
            Part::Whole(e) => self.reads(e),
            Part::Check(Offset::Checked { value, .. }) => self.reads(value),
            Part::Check(Offset::Const(_)) => {}
        }
    }

    /// `hasEffects` of a `for` header, where `na`/`nz`/`int`/`float`/
    /// `bool` calls are `$.get(int, 0)(...)`: unknown calls, effects.
    fn header_effect(&self, e: &Expr) -> bool {
        if self.has_effect(e) {
            return true;
        }
        let mut found = false;
        visit(e, &mut |x| {
            if let Expr::Call { site, .. } = x {
                if (self.is_plain)(*site) {
                    found = true;
                }
            }
        });
        found
    }

    /// `hasEffects` for the expressions of phases 1 to 3.
    fn has_effect(&self, e: &Expr) -> bool {
        let mut found = false;
        visit(e, &mut |x| match x {
            Expr::Call { site, .. } if (self.is_plot)(*site) => found = true,
            // `?.get?.()` is no known pure call; a receiver call is pure for
            // the queries.
            Expr::Method { site, optional, .. } if *optional || (self.is_plot)(*site) => {
                found = true
            }
            // `$.get(T, 0)?.new?.(...)`, `obj?.copy?.()`: calls on an
            // optional chain, unknown to `hasEffects` (probe: an unused
            // `x = T.new(...)` stays).
            Expr::New { .. } | Expr::CopyObject(_) => found = true,
            Expr::Block(_) | Expr::CallUser { .. } => found = true,
            // `const temp = $.stockHistoryOffset(...)` of a `ta.param`.
            Expr::Ta { site, args, .. } => {
                if (self.is_plot)(*site)
                    || args
                        .iter()
                        .any(|a| matches!(a.dynamic, Some(Offset::Checked { .. })))
                {
                    found = true
                }
            }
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
                functions,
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
                Expr::CallUser { func, .. } => mark(functions, *func, changed),
                // `ta.param($.let.x)`: the series itself.
                Expr::Ta { args, .. } => {
                    for a in args {
                        if let TaSource::Slot(slot) | TaSource::Record { slot, .. } = &a.source {
                            mark(slots, *slot, changed);
                        }
                    }
                }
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
            // `referenceKeys` sees the targets of `$.set` too: a variable
            // assigned inside a kept IIFE stays (M2 phase 4, fuzzer).
            match &stmt.kind {
                StmtKind::Set { slot, .. } | StmtKind::Destroy { slot } => {
                    mark(&mut self.live.slots, *slot, &mut self.live.changed)
                }
                StmtKind::SetLocal { local, .. } => {
                    mark(&mut self.live.locals, *local, &mut self.live.changed)
                }
                _ => {}
            }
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
                StmtKind::ForIn(f) => self.all_reads(&f.body),
                StmtKind::While { body, .. } => self.all_reads(body),
                _ => {}
            }
        }
    }

    /// Deletes the dead statements (not inside IIFEs). A loop that stays is
    /// live, so its `break`s stay.
    fn prune(&self, body: &mut Body, in_live_loop: bool) {
        body.stmts.retain(|s| self.keeps(s, in_live_loop));
        for stmt in &mut body.stmts {
            // Steps kept for their effect alone keep only the units that
            // hold it, in order (a tuple of them, its value unused).
            let prelude = std::mem::take(&mut stmt.prelude);
            for step in prelude {
                let (temp, expr) = step_parts(&step);
                if is(&self.live.temps, temp) {
                    stmt.prelude.push(step);
                } else if self.has_effect(expr) {
                    let mut parts = Vec::new();
                    self.effect_parts(expr, &mut parts);
                    if let [Part::Whole(whole)] = parts[..] {
                        if std::ptr::eq(whole, expr) {
                            // The whole step is the effect (`plot`).
                            stmt.prelude.push(step);
                            continue;
                        }
                    }
                    let parts = parts.into_iter().map(Part::into_expr).collect();
                    stmt.prelude.push(Step::Temp {
                        id: temp,
                        expr: Expr::Tuple(parts),
                    });
                }
            }
            if !self.is_live(stmt, in_live_loop) {
                stmt.kind = StmtKind::Expr(Expr::Const(Value::Undef));
                continue;
            }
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
                StmtKind::ForIn(f) => self.prune(&mut f.body, true),
                StmtKind::While { body, .. } => self.prune(body, true),
                _ => {}
            }
        }
    }
}

/// What a step kept for its effect alone keeps.
enum Part<'e> {
    Whole(&'e Expr),
    /// `$.stockHistoryOffset(...)` alone: a read of `bar_index` at the same
    /// checked offset performs the check without reading anything else.
    Check(&'e Offset),
}

impl Part<'_> {
    fn into_expr(self) -> Expr {
        match self {
            Part::Whole(e) => e.clone(),
            Part::Check(o) => Expr::Series {
                series: BuiltinSeries::BarIndex,
                offset: o.clone(),
            },
        }
    }
}

fn step_parts(step: &Step) -> (u32, &Expr) {
    match step {
        Step::Temp { id, expr } => (*id, expr),
        Step::Record { temp, expr, .. } => (*temp, expr),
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
        Expr::Call { args, .. } | Expr::Tuple(args) | Expr::CallUser { args, .. } => {
            for a in args {
                visit(a, f);
            }
        }
        Expr::Method { receiver, args, .. } => {
            visit(receiver, f);
            for a in args {
                visit(a, f);
            }
        }
        Expr::ToTuple { value, .. }
        | Expr::TupleGet { tuple: value, .. }
        | Expr::AssignLocal { value, .. }
        | Expr::SetSlot { value, .. } => visit(value, f),
        Expr::New { args, .. } => {
            for (_, a) in args {
                visit(a, f);
            }
        }
        Expr::Field { object, .. } | Expr::CopyObject(object) => visit(object, f),
        Expr::Ta { args, .. } => {
            for a in args {
                if let Some(o) = &a.dynamic {
                    offset(o, f);
                }
                if let TaSource::Record { value, .. } | TaSource::Value(value) = &a.source {
                    visit(value, f);
                }
            }
        }
        Expr::Const(_)
        | Expr::Temp(_)
        | Expr::Local(_)
        | Expr::BarState(_)
        | Expr::Env(_)
        | Expr::Block(_) => {}
    }
}
