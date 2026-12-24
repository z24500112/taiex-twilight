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
//!
//! M3 (`pine-rs/DESIGN-M3.md` §M1.6) uses the same analysis on the slices of
//! `request.security()` ([`Mode::Slice`]): the capture is a root, the
//! chart's plots are pure everywhere and `runtime.error` at the script's top
//! level; and once more, on what a slice keeps, to leave out what can
//! neither fail nor be seen ([`drop_infallible`]).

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

/// An operand that is `x[<computed>]` itself: the offset's check is a
/// statement of its own (`const temp_N = $.stockHistoryOffset(...)`), an
/// effect, and `request.param(x, temp_N)` is none, so nothing keeps `x` for a
/// request that does not run (R38). Deeper in the operand the check is a part
/// of the value.
fn offset_apart(v: &Expr) -> Option<&Offset> {
    match v {
        Expr::Read { offset, .. }
        | Expr::Series { offset, .. }
        | Expr::RecordRead { offset, .. }
            if matches!(offset, Offset::Checked { .. }) =>
        {
            Some(offset)
        }
        _ => None,
    }
}

fn is(set: &[bool], i: u32) -> bool {
    set.get(i as usize).copied().unwrap_or(false)
}

/// What the code runs for (`Evaluation`, `web/src/pine-unused.ts`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Mode {
    /// The chart's program.
    Chart,
    /// The slice of a request.
    Slice,
}

/// A test of an expression.
type Test<'a> = &'a dyn Fn(&Expr) -> bool;

struct Analysis<'a> {
    live: Live,
    mode: Mode,
    /// The sites whose operand a slice captures.
    own: &'a [u32],
    /// The code analysed is the script body's, not a function's.
    main: bool,
    /// Only what may fail counts as an effect ([`drop_infallible`]).
    fails: Option<Test<'a>>,
    is_plot: &'a dyn Fn(u32) -> bool,
    /// `plot`, `bgcolor`, ... and `runtime.error`.
    chart_output: &'a dyn Fn(u32) -> bool,
    is_error: &'a dyn Fn(u32) -> bool,
    /// `na`, `nz`, `int`, `float`, `bool`: in a `for` header they are
    /// written `$.get(int, 0)(...)`, a call the analysis cannot see into
    /// (§4 T85).
    is_plain: &'a dyn Fn(u32) -> bool,
}

/// Deletes the statements no output (or the operands of the sites `own`)
/// depends on.
///
/// `copied`: functions a slice has a copy of, with the same variables. The
/// JavaScript engine follows their names: where one is read, or declared by a
/// statement that stays (`$.init($.let.x, …)` reads it), the function that is
/// copied is needed for its assignments, and with it all it does
/// (`if(unit.parent)work.push(unit.parent)`). A function compiled for several
/// types is one there, its variables too.
///
/// `marked`: the functions whose text is looked at though nothing calls them
/// ([`Function::marked`](pine_vm::ir::Function)).
pub fn remove_dead_code(
    program: &mut Program,
    mode: Mode,
    own: &[u32],
    copied: &[u32],
    marked: &[u32],
) {
    clean(program, mode, own, copied, marked, None);
}

/// The functions of a program with a property set in the statements ahead of
/// `line`.
pub fn marked(program: &Program, line: u32) -> Vec<u32> {
    let functions = program.functions.iter().zip(0..);
    let marked = functions.filter(|(f, _)| f.marked && f.written.0 < line);
    marked.map(|(_, i)| i).collect()
}

/// Deletes from a slice, where only the errors of the effects left can be
/// seen, the statements that cannot raise one and that nothing needs
/// (§M8.5.3): `fails` says whether evaluating an expression may.
pub fn drop_infallible(program: &mut Program, fails: Test<'_>) {
    clean(program, Mode::Slice, &[], &[], &[], Some(fails));
}

fn clean(
    program: &mut Program,
    mode: Mode,
    own: &[u32],
    copied: &[u32],
    marked: &[u32],
    fails: Option<Test<'_>>,
) {
    let sites = &program.sites;
    // `plot` and the array methods that are not queries (M2 phase 5).
    // A method of a call's collection (`m.keys().size()`): `hasEffects`
    // does not know its namespace, so it is an effect (probe).
    let is_plot = |site: u32| {
        let s = &sites[site as usize];
        pine_std::catalogue::has_effect(&s.name)
            || crate::outputs::has_effect(&s.name)
            || s.id.starts_with(pine_vm::interp::CHAINED)
    };
    // `chartOutputs`.
    let chart_output = |site: u32| {
        matches!(
            &*sites[site as usize].name,
            "plot"
                | "plotshape"
                | "plotchar"
                | "plotarrow"
                | "plotbar"
                | "plotcandle"
                | "fill"
                | "hline"
                | "bgcolor"
                | "barcolor"
        )
    };
    let is_error = |site: u32| &*sites[site as usize].name == "runtime.error";
    let is_plain = |site: u32| {
        matches!(
            &*sites[site as usize].name,
            "na" | "nz" | "int" | "float" | "bool"
        )
    };
    let mut analysis = Analysis {
        live: Live::default(),
        mode,
        own,
        main: true,
        fails,
        is_plot: &is_plot,
        chart_output: &chart_output,
        is_error: &is_error,
        is_plain: &is_plain,
    };
    let shared = shared(program, copied);
    for f in marked {
        mark(&mut analysis.live.functions, *f, &mut analysis.live.changed);
    }
    loop {
        analysis.live.changed = false;
        analysis.main = true;
        analysis.body(&program.main, false);
        analysis.main = false;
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
        for names in &shared {
            if names.iter().any(|s| is(&analysis.live.slots, *s)) {
                for s in names {
                    mark(&mut analysis.live.slots, *s, &mut analysis.live.changed);
                }
            }
        }
        for f in copied {
            if assigns(&program.functions[*f as usize].body, &analysis.live.slots) {
                mark(&mut analysis.live.functions, *f, &mut analysis.live.changed);
            }
        }
        if !analysis.live.changed {
            break;
        }
    }
    let mut main = std::mem::take(&mut program.main);
    analysis.main = true;
    analysis.prune(&mut main, false);
    analysis.main = false;
    program.main = main;
    for f in &mut program.functions {
        let mut body = std::mem::take(&mut f.body);
        analysis.prune(&mut body, false);
        f.body = body;
    }
}

/// The variables of one name in the versions of a function that a slice has a
/// copy of.
fn shared(program: &Program, copied: &[u32]) -> Vec<Vec<u32>> {
    let mut out = Vec::new();
    for f in copied {
        let of = &program.functions[*f as usize];
        let versions = program.functions.iter().filter(|g| {
            g.written == of.written && g.slots.len() == of.slots.len() && g.slots != of.slots
        });
        let versions: Vec<_> = versions.collect();
        if !versions.is_empty() {
            let one = |k: usize| {
                let own = std::iter::once(of).chain(versions.iter().copied());
                own.map(|g| g.slots[k]).collect()
            };
            out.extend((0..of.slots.len()).map(one));
        }
    }
    out
}

/// Whether a statement of a body assigns one of the variables.
fn assigns(b: &Body, slots: &[bool]) -> bool {
    b.stmts.iter().any(|s| match &s.kind {
        StmtKind::Init { slot, .. }
        | StmtKind::InitVar { slot, .. }
        | StmtKind::InitVarLoop { slot, .. }
        | StmtKind::InitVarThunk { slot, .. }
        | StmtKind::Set { slot, .. }
        | StmtKind::Destroy { slot } => is(slots, *slot),
        _ => crate::irwalk::blocks(s)
            .into_iter()
            .any(|b| assigns(b, slots)),
    })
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
            self.step(step);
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

    /// What a hoisted step reads when it is live.
    fn step(&mut self, step: &Step) {
        match step {
            Step::Temp { id: temp, expr } | Step::Record { temp, expr, .. } => {
                if is(&self.live.temps, *temp) {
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
            // A request's operand: the statements hoisted out of it, and
            // `const pN = <guard> ? request.param(value) : [NaN, 'pN']`,
            // whose effects keep it although the guard is false.
            Step::Operand(o) => {
                for step in &o.steps {
                    self.step(step);
                }
                if is(&self.live.temps, o.temp) || self.own.contains(&o.site) {
                    self.reads(&o.value);
                } else if let Some(Offset::Checked { value, .. }) = offset_apart(&o.value) {
                    self.reads(value);
                } else if self.has_effect(&o.value) {
                    self.reads(&o.value);
                }
            }
            Step::Capture { expr } => self.reads(expr),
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
        match step {
            Step::Temp { id: temp, expr } | Step::Record { temp, expr, .. } => {
                is(&self.live.temps, *temp) || self.has_effect(expr)
            }
            Step::Operand(o) => {
                is(&self.live.temps, o.temp)
                    || self.own.contains(&o.site)
                    || self.has_effect(&o.value)
                    || o.steps.iter().any(|s| self.step_live(s))
            }
            Step::Capture { .. } => true,
        }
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
            // `T.new(() => label.new(...))` is a call all the same.
            StmtKind::InitVarThunk { slot, value } => {
                is(&live.slots, *slot) || matches!(value, Expr::New { .. })
            }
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
            // A loop may run out of time.
            StmtKind::For(_) | StmtKind::While { .. } | StmtKind::ForIn(_)
                if self.fails.is_some() =>
            {
                true
            }
            // A loop's own `break`s do not make it live.
            StmtKind::For(f) => {
                let bounds = [Some(&f.from), Some(&f.to), f.step.as_ref()];
                let bounds = bounds.into_iter().zip(f.ordinary);
                let effect = |(e, ordinary): (Option<&Expr>, bool)| match e {
                    Some(e) if ordinary => self.has_effect(e),
                    Some(e) => self.header_effect(e),
                    None => false,
                };
                bounds.into_iter().any(effect) || self.any_live(&f.body, false)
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
            _ if self.fails.is_some() => out.push(Part::Whole(e)),
            Expr::Call { site, args, .. } if !self.site_effect(*site) => {
                for a in args {
                    if self.has_effect(a) {
                        self.effect_parts(a, out);
                    }
                }
            }
            Expr::Data { args, .. } => {
                for a in args.iter().filter(|a| self.has_effect(a)) {
                    self.effect_parts(a, out);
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
            Expr::Ta { site, args, .. } if !self.site_effect(*site) => {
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

    /// Whether a built-in's call is an effect here.
    fn site_effect(&self, site: u32) -> bool {
        let pure = self.mode == Mode::Slice
            && ((self.chart_output)(site) || self.main && (self.is_error)(site));
        !pure && (self.is_plot)(site)
    }

    /// `hasEffects` for the expressions of phases 1 to 3.
    fn has_effect(&self, e: &Expr) -> bool {
        if let Some(fails) = self.fails {
            return fails(e);
        }
        let mut found = false;
        visit(e, &mut |x| match x {
            Expr::Call { site, .. } if self.site_effect(*site) => found = true,
            // `?.get?.()` is no known pure call; a receiver call is pure for
            // the queries.
            Expr::Method { site, optional, .. } if *optional || self.site_effect(*site) => {
                found = true
            }
            // `$.get(T, 0)?.new?.(...)`, `obj?.copy?.()`: calls on an
            // optional chain, unknown to `hasEffects` (probe: an unused
            // `x = T.new(...)` stays).
            Expr::New { .. } | Expr::CopyObject(_) => found = true,
            // `[...$.iter(a)][0]`, `[...$.entries(a)][0] ?? []`: a spread is no
            // expression `hasEffects` knows.
            Expr::First { .. } => found = true,
            Expr::Block(_) | Expr::CallUser { .. } => found = true,
            // `const temp = $.stockHistoryOffset(...)` of a `ta.param`.
            Expr::Ta { site, args, .. } => {
                if self.site_effect(*site)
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
                // The request reads its operand's record.
                Expr::Request { operand, .. } => mark(temps, *operand, changed),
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
            // The operand of a request too: its guard does not hide it.
            let mut hoisted = Vec::new();
            crate::irwalk::step_roots(&stmt.prelude, &mut |e| hoisted.push(e));
            for e in hoisted {
                self.reads(e);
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

    /// The steps that stay.
    fn prune_steps(&self, steps: Vec<Step>) -> Vec<Step> {
        let mut out = Vec::with_capacity(steps.len());
        for step in steps {
            let (temp, expr) = match step {
                Step::Capture { .. } => {
                    out.push(step);
                    continue;
                }
                Step::Operand(mut o) => {
                    o.steps = self.prune_steps(std::mem::take(&mut o.steps));
                    if self.own.contains(&o.site) {
                        out.push(Step::Operand(o));
                        continue;
                    }
                    let stays = is(&self.live.temps, o.temp) || self.has_effect(&o.value);
                    if !stays {
                        o.value = Expr::Const(Value::Undef);
                    } else if !is(&self.live.temps, o.temp) {
                        // Its series may go; a price stands for it.
                        if let Some(offset) = offset_apart(&o.value) {
                            o.value = Expr::Series {
                                series: BuiltinSeries::Close,
                                offset: offset.clone(),
                            };
                        }
                    }
                    if stays || !o.steps.is_empty() {
                        out.push(Step::Operand(o));
                    }
                    continue;
                }
                Step::Temp { id, ref expr } => (id, expr),
                Step::Record { temp, ref expr, .. } => (temp, expr),
            };
            if is(&self.live.temps, temp) {
                out.push(step);
            } else if self.has_effect(expr) {
                let mut parts = Vec::new();
                self.effect_parts(expr, &mut parts);
                if let [Part::Whole(whole)] = parts[..] {
                    if std::ptr::eq(whole, expr) {
                        // The whole step is the effect (`plot`).
                        out.push(step);
                        continue;
                    }
                }
                let parts = parts.into_iter().map(Part::into_expr).collect();
                out.push(Step::Temp {
                    id: temp,
                    expr: Expr::Tuple(parts),
                });
            }
        }
        out
    }

    /// Deletes the dead statements (not inside IIFEs). A loop that stays is
    /// live, so its `break`s stay.
    fn prune(&self, body: &mut Body, in_live_loop: bool) {
        body.stmts.retain(|s| self.keeps(s, in_live_loop));
        for stmt in &mut body.stmts {
            // Steps kept for their effect alone keep only the units that
            // hold it, in order (a tuple of them, its value unused).
            let left = leaves_request(stmt);
            stmt.prelude = self.prune_steps(std::mem::take(&mut stmt.prelude));
            if !self.is_live(stmt, in_live_loop) {
                stmt.kind = StmtKind::Expr(match left {
                    true => Expr::Leftover,
                    false => Expr::Const(Value::Undef),
                });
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

/// A tuple declaration with a request in it: `[a, b] = request.security(…)`,
/// `[a, b] = f(request.security(…))` ([`Expr::Leftover`]).
fn leaves_request(s: &Stmt) -> bool {
    let tuple = matches!(
        &s.kind,
        StmtKind::Init {
            value: Expr::ToTuple { .. },
            ..
        }
    );
    let mut request = matches!(s.kind, StmtKind::Expr(Expr::Leftover));
    if tuple {
        crate::irwalk::stmt(s, &mut |e| request |= matches!(e, Expr::Request { .. }));
    }
    request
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
        Expr::Call { args, .. }
        | Expr::Data { args, .. }
        | Expr::Tuple(args)
        | Expr::CallUser { args, .. } => {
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
        Expr::Field { object, .. }
        | Expr::CopyObject(object)
        | Expr::First {
            iterable: object, ..
        } => visit(object, f),
        Expr::Request {
            symbol,
            timeframe,
            options,
            ..
        } => {
            visit(symbol, f);
            visit(timeframe, f);
            for (_, e) in options {
                visit(e, f);
            }
        }
        Expr::Skipped {
            symbol,
            timeframe,
            value,
            ..
        } => {
            visit(symbol, f);
            visit(timeframe, f);
            visit(value, f);
        }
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
        | Expr::Named { .. }
        | Expr::Temp(_)
        | Expr::Local(_)
        | Expr::BarState(_)
        | Expr::Leftover
        | Expr::Env(_)
        | Expr::Block(_) => {}
    }
}
