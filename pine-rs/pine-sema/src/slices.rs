// SPDX-License-Identifier: AGPL-3.0-only

//! What runs on the bars of a `request.security()` (M3,
//! `pine-rs/DESIGN-M3.md` §M1.4–§M1.6, §M8.1): a copy of the script cut at
//! the request, without what the operand does not need.
//!
//! The JavaScript engine builds it from the program its first dead-code
//! pass left (`buildLtfSlices`, `removeUnusedPineCode(slice, site)`):
//!
//! - every statement up to the one that evaluates the operand, and that
//!   one; nothing below it runs;
//! - of those, what the operand needs, and every *effect* with what it
//!   needs: any call of a user function, a computed history offset, a write
//!   to a collection, a drawing ([`dead::Mode::Slice`]);
//! - the operands of the *other* requests stay in the text (with what they
//!   read) but do not run: such a request gives na, or the value of its
//!   operand when that is candles and literals only (`statelessOnChart`),
//!   or when it writes a collection (it then runs everywhere, the chart
//!   included, §M1.1).
//!
//! The chart's program loses the operands. A slice is a program of its own:
//! its slots are numbered again and their history is analysed again.
//!
//! Only sites in the script body's own statements exist so far. A site
//! inside a function or a block (phase B) needs another cut ([`cut`]: the
//! function's body, the main body up to the last statement that reaches it)
//! and a projected or whole-script plan; the pruning, the renumbering and
//! the captures are the same.

use std::collections::{HashMap, HashSet};

use pine_syntax::ast::{self, ExprKind, Pos};
use pine_vm::ir::{
    Body, Capture, Expr, Offset, Plan, Program, SlotId, Step, Stmt, StmtKind, TaSource,
    DYNAMIC_HISTORY,
};
use pine_vm::{BuiltinSeries, Value};

use crate::dead::{self, Mode};
use crate::fallible::Facts;
use crate::irwalk::{self, Renumber};
use crate::lower::unsupported;
use crate::walk;
use crate::CompileError;

/// How requests are compiled.
#[derive(Debug, Clone, Copy)]
pub struct Options {
    /// Leave out of a slice the calls that can neither fail nor be seen
    /// (§M8.5.3); off to compare.
    pub drop_calls: bool,
}

impl Default for Options {
    fn default() -> Options {
        Options { drop_calls: true }
    }
}

/// Refuses what the JavaScript engine refuses with a message of its own:
/// a drawing in the arguments of a request (`drawingCall`, CE10057), looked
/// for in the whole script, dead code included.
pub fn check(program: &Program) -> Result<(), CompileError> {
    if program.requests.is_empty() {
        return Ok(());
    }
    let reach = Reach::of(program);
    let draws = |e: &Expr| match e {
        Expr::Call { site, .. } | Expr::Method { site, .. } => {
            program.sites[*site as usize].name.starts_with("label")
        }
        _ => false,
    };
    for o in operands(program) {
        let mut roots = vec![&o.operand.value];
        irwalk::steps(&o.operand.steps, &mut |e| roots.push(e));
        irwalk::body(&program.main, &mut |e| {
            if let Expr::Request {
                site,
                symbol,
                timeframe,
                ..
            } = e
            {
                if *site == o.operand.site {
                    roots.extend([&**symbol, &**timeframe]);
                }
            }
        });
        if reach.any(&roots, Scope::Wide, &draws) {
            return Err(refused(
                program,
                o.operand.site,
                "of a value a drawing makes",
            ));
        }
    }
    Ok(())
}

fn refused(program: &Program, site: u32, what: &str) -> CompileError {
    unsupported(
        format!("request.security() {what}"),
        Pos {
            line: program.requests[site as usize].line,
            column: program.requests[site as usize].column,
        },
    )
}

/// An operand and where it stands: the statement of the script body and the
/// step ahead of it.
struct Found<'a> {
    statement: usize,
    step: usize,
    operand: &'a pine_vm::ir::Operand,
}

fn operands(program: &Program) -> Vec<Found<'_>> {
    let mut out = Vec::new();
    for (statement, s) in program.main.stmts.iter().enumerate() {
        for (step, p) in s.prelude.iter().enumerate() {
            if let Step::Operand(operand) = p {
                out.push(Found {
                    statement,
                    step,
                    operand,
                });
            }
        }
    }
    out
}

/// Makes the plan of every request the pruned program still has, and takes
/// the operands out of the chart's program.
///
/// `words`: the names the generated text has besides those of variables
/// ([`words`]).
pub fn build(
    program: &mut Program,
    options: Options,
    words: &HashSet<String>,
) -> Result<(), CompileError> {
    if program.requests.is_empty() {
        return Ok(());
    }
    let mut called = HashSet::new();
    irwalk::body(&program.main, &mut |e| {
        if let Expr::Request { site, .. } = e {
            called.insert(*site);
        }
    });
    let everywhere = everywhere(program, words)?;
    let mut plans = Vec::new();
    for found in operands(program) {
        let site = found.operand.site;
        let pending = matches!(program.requests[site as usize].plan, Plan::Pending);
        if called.contains(&site) && pending {
            let direct = found.operand.stateless.then(|| alone(program, &found));
            plans.push((site, slice(program, &found, &everywhere, options)?, direct));
        }
    }
    for (site, plan, direct) in plans {
        let request = &mut program.requests[site as usize];
        request.plan = Plan::Run(Box::new(plan));
        request.direct = direct.map(Box::new);
        request.everywhere = everywhere.contains(&site);
    }
    // The chart: the operands go, except those that write a collection.
    let program_requests = std::mem::take(&mut program.requests);
    let runs = |site: u32| everywhere.contains(&site);
    settle(&mut program.main, &runs, None);
    program.requests = program_requests;
    dead::remove_dead_code(program, Mode::Chart);
    Ok(())
}

/// The names the generated JavaScript has besides those of variables: the
/// members, the functions and the named arguments the script writes, and what
/// the transformer adds. `reachesCall` takes any identifier for a variable of
/// its name.
pub fn words(body: &[ast::Stmt]) -> HashSet<String> {
    const GENERATED: &[&str] = &[
        "any",
        "array",
        "call",
        "color",
        "columns",
        "const",
        "data",
        "entries",
        "fill",
        "format",
        "from",
        "get",
        "id",
        "indexof",
        "init",
        "initVar",
        "insert",
        "iter",
        "join",
        "let",
        "map",
        "math",
        "matrix",
        "new",
        "overlay",
        "param",
        "peekCtx",
        "pine",
        "price",
        "put",
        "remove",
        "remove_row",
        "request",
        "rows",
        "self",
        "set",
        "shift",
        "size",
        "str",
        "ta",
        "title",
        "toTuple",
        "undefined",
        "unshift",
        "value",
        "var",
        "NaN",
        "Type",
    ];
    let mut out: HashSet<String> = GENERATED.iter().map(|w| w.to_string()).collect();
    walk::expressions(body, &mut |e| match &e.kind {
        ExprKind::Member { property, .. } => {
            out.insert(property.clone());
        }
        ExprKind::Call { callee, args, .. } => {
            if let ExprKind::Ident { name, .. } = &callee.pinets_node().kind {
                out.insert(name.clone());
            }
            out.extend(
                args.iter()
                    .filter_map(|a| Some(a.name.as_ref()?.text.clone())),
            );
        }
        _ => {}
    });
    out
}

/// The operands that reach a write to a collection
/// (`reaches(writesCollection)`): the JavaScript engine evaluates them in
/// every context (R40).
fn everywhere(program: &Program, words: &HashSet<String>) -> Result<HashSet<u32>, CompileError> {
    let mut reach = Reach::of(program);
    let fields = program.types.iter().flat_map(|t| t.names.iter());
    let taken: HashSet<&str> = words
        .iter()
        .map(String::as_str)
        .chain(fields.map(|f| &**f))
        .collect();
    reach.mentioned = (0..program.locals)
        .filter(|l| {
            let name = &*program.local_names[*l as usize];
            taken.contains(name)
        })
        .collect();
    let writes = |e: &Expr| match e {
        Expr::Call { site, .. }
        | Expr::Method {
            site,
            optional: false,
            ..
        } => is_collection_write(&program.sites[*site as usize].name),
        _ => false,
    };
    let mut out = HashSet::new();
    for o in operands(program) {
        if o.operand.stateless {
            continue;
        }
        let mut roots = vec![&o.operand.value];
        irwalk::steps(&o.operand.steps, &mut |e| roots.push(e));
        let exact = reach.any(&roots, Scope::Values, &writes);
        // The JavaScript engine follows names, and two locals may share one:
        // only an answer that does not depend on it is taken.
        if exact != reach.any(&roots, Scope::Names, &writes) {
            return Err(refused(
                program,
                o.operand.site,
                "of an expression whose locals share their names",
            ));
        }
        if exact {
            out.insert(o.operand.site);
        }
    }
    Ok(out)
}

/// `pineCollectionMutators` on `array`, `matrix` and `map`.
fn is_collection_write(name: &str) -> bool {
    let Some((space, method)) = name.split_once('.') else {
        return false;
    };
    matches!(space, "array" | "matrix" | "map")
        && matches!(
            method,
            "push"
                | "pop"
                | "shift"
                | "unshift"
                | "insert"
                | "remove"
                | "set"
                | "swap"
                | "clear"
                | "fill"
                | "sort"
                | "reverse"
                | "concat"
                | "put"
                | "put_all"
                | "add_row"
                | "add_col"
                | "remove_row"
                | "remove_col"
                | "replace_row"
                | "replace_col"
                | "reshape"
        )
}

/// The program that runs on the requested bars of a site.
fn slice(
    program: &Program,
    found: &Found<'_>,
    everywhere: &HashSet<u32>,
    options: Options,
) -> Result<Program, CompileError> {
    let mut out = Program {
        main: cut(program, found),
        requests: Vec::new(),
        ..program.clone()
    };
    dead::remove_dead_code(&mut out, Mode::Slice);
    // Another request that stays runs only when the operand needs it.
    let mut others = Vec::new();
    irwalk::body(&out.main, &mut |e| {
        if let Expr::Request { site, .. } = e {
            others.push(*site);
        }
    });
    if !others.is_empty() {
        let reach = Reach::of(program);
        let mut roots = vec![&found.operand.value];
        irwalk::steps(&found.operand.steps, &mut |e| roots.push(e));
        if reach.any(&roots, Scope::Wide, &|e| matches!(e, Expr::Request { .. })) {
            return Err(refused(
                program,
                found.operand.site,
                "of an expression that needs another request",
            ));
        }
    }
    let runs = |site: u32| {
        everywhere.contains(&site)
            || operands(program)
                .iter()
                .any(|o| o.operand.site == site && o.operand.stateless)
    };
    let widths: Vec<Option<usize>> = program.requests.iter().map(|r| r.width).collect();
    settle(&mut out.main, &runs, Some(&widths));
    if options.drop_calls {
        // Dropping a call can leave a value without a reader that only it
        // had, and with it another call.
        let before = out.clone();
        let facts = Facts::of(&before);
        dead::drop_infallible(&mut out, &|e| facts.fails(e) || writes(e));
    }
    compact(&mut out);
    Ok(out)
}

/// The operand without the script (a stateless one).
fn alone(program: &Program, found: &Found<'_>) -> Program {
    let mut main = cut(program, found);
    let mut last = main.stmts.pop().expect("the operand's statement");
    last.prelude.drain(..found.step);
    let mut out = Program {
        main: Body { stmts: vec![last] },
        requests: Vec::new(),
        ..program.clone()
    };
    compact(&mut out);
    out
}

/// The statements up to the operand, which the capture replaces.
fn cut(program: &Program, found: &Found<'_>) -> Body {
    let last = &program.main.stmts[found.statement];
    let mut stmts = program.main.stmts[..found.statement].to_vec();
    let mut prelude = last.prelude[..found.step].to_vec();
    prelude.extend(found.operand.steps.iter().cloned());
    prelude.push(Step::Capture {
        expr: found.operand.value.clone(),
    });
    stmts.push(Stmt {
        prelude,
        kind: StmtKind::Expr(Expr::Const(Value::Undef)),
        line: last.line,
    });
    Body { stmts }
}

/// Replaces the operands left in a program's body: those that run become
/// ordinary steps, the others go. In a slice (`widths`: the tuple sizes of
/// the sites) a request becomes the value of its operand, or na.
fn settle(body: &mut Body, runs: &dyn Fn(u32) -> bool, widths: Option<&[Option<usize>]>) {
    for s in &mut body.stmts {
        for step in std::mem::take(&mut s.prelude) {
            let Step::Operand(o) = step else {
                s.prelude.push(step);
                continue;
            };
            if runs(o.site) {
                s.prelude.extend(o.steps);
                s.prelude.push(Step::Temp {
                    id: o.temp,
                    expr: o.value,
                });
            }
        }
    }
    if let Some(widths) = widths {
        struct Requests<'a>(&'a dyn Fn(u32) -> bool, &'a [Option<usize>]);
        impl Renumber for Requests<'_> {
            fn expression(&mut self, e: &mut Expr) {
                if let Expr::Request { site, operand, .. } = e {
                    *e = if (self.0)(*site) {
                        Expr::Temp(*operand)
                    } else {
                        match self.1[*site as usize] {
                            Some(n) => Expr::Tuple(vec![Expr::Const(Value::NA); n]),
                            None => Expr::Const(Value::NA),
                        }
                    };
                }
            }
        }
        irwalk::renumber_body(body, &mut Requests(runs, widths));
    }
}

/// Whether a part of an expression writes a variable: an IIFE's statements,
/// a switch arm's returned assignment.
fn writes(e: &Expr) -> bool {
    fn body(b: &Body) -> bool {
        b.stmts.iter().any(|s| {
            matches!(
                s.kind,
                StmtKind::Init { .. }
                    | StmtKind::InitVar { .. }
                    | StmtKind::InitVarThunk { .. }
                    | StmtKind::InitVarLoop { .. }
                    | StmtKind::Set { .. }
                    | StmtKind::Destroy { .. }
            ) || s.prelude.iter().any(|p| match p {
                Step::Temp { expr, .. } | Step::Record { expr, .. } | Step::Capture { expr } => {
                    writes(expr)
                }
                Step::Operand(_) => true,
            }) || irwalk::own(s).into_iter().any(writes)
                || irwalk::blocks(s).into_iter().any(body)
        })
    }
    let mut found = false;
    irwalk::expr_parts(
        e,
        &mut |x| found = found || matches!(x, Expr::SetSlot { .. }),
        &mut |_| {},
    );
    let mut blocks = Vec::new();
    irwalk::expr_parts(e, &mut |_| {}, &mut |b| blocks.push(b));
    found || blocks.into_iter().any(body)
}

// ---------------------------------------------------------------------
// What an expression reaches.

/// How far [`Reach`] goes.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    /// Through the values of the variables and the bodies of the functions
    /// (`reachesCall` over `definitions`).
    Values,
    /// The same, a JavaScript local or a parameter standing for every local
    /// of its name (the JavaScript engine tells them apart by name only), and
    /// a value captured for its history for every one: they are called
    /// `$stock_history_0`, `_1`, … in each function. At least everything
    /// `reachesCall` follows.
    Names,
    /// And through the conditions under which a variable is assigned
    /// (`controlled`): at least everything the JavaScript engine follows.
    Wide,
}

/// What a program assigns, by variable.
struct Reach<'a> {
    program: &'a Program,
    slots: Vec<Vec<&'a Expr>>,
    /// The conditions around those assignments, and what is written into the
    /// object or the collection the variable holds.
    controls: Vec<Vec<&'a Expr>>,
    locals: Vec<Vec<&'a Expr>>,
    /// What a `for … in` takes its variables from: their declaration has no
    /// value (`for (const x of a)`), so only `controlled` leads there.
    iterated: Vec<Vec<&'a Expr>>,
    temps: HashMap<u32, Vec<&'a Expr>>,
    /// The locals named like something else of the generated text
    /// ([`words`]).
    mentioned: Vec<u32>,
    /// The globals the functions capture.
    captured: Vec<SlotId>,
    /// The locals of each name, and the parameters' names.
    named: HashMap<&'a str, Vec<u32>>,
    parameters: HashMap<SlotId, &'a str>,
    /// The bounds of the `for` loops: `__for_read` and `__for_step` in every
    /// one of them.
    bounds: Vec<&'a Expr>,
}

impl<'a> Reach<'a> {
    fn of(program: &'a Program) -> Reach<'a> {
        let mut r = Reach {
            program,
            slots: vec![Vec::new(); program.slots.len()],
            controls: vec![Vec::new(); program.slots.len()],
            locals: vec![Vec::new(); program.locals as usize],
            iterated: vec![Vec::new(); program.locals as usize],
            temps: HashMap::new(),
            mentioned: Vec::new(),
            captured: program
                .functions
                .iter()
                .flat_map(|f| &f.captures)
                .filter_map(|(_, c)| match c {
                    Capture::Global(g) => Some(*g),
                    _ => None,
                })
                .collect(),
            named: HashMap::new(),
            parameters: program
                .parameter_names
                .iter()
                .map(|(slot, name)| (*slot, &**name))
                .collect(),
            bounds: Vec::new(),
        };
        for (local, name) in program.local_names.iter().enumerate() {
            if !name.is_empty() {
                r.named.entry(name).or_default().push(local as u32);
            }
        }
        r.body(&program.main, &mut Vec::new());
        for f in &program.functions {
            r.body(&f.body, &mut Vec::new());
        }
        r
    }

    fn slot(&mut self, slot: SlotId, value: Option<&'a Expr>, around: &[&'a Expr]) {
        self.slots[slot as usize].extend(value);
        self.controls[slot as usize].extend(around);
    }

    fn body(&mut self, b: &'a Body, around: &mut Vec<&'a Expr>) {
        for s in &b.stmts {
            for step in &s.prelude {
                self.step(step, around);
            }
            for e in irwalk::own(s) {
                self.expr(e, around);
            }
            match &s.kind {
                StmtKind::Init { slot, value }
                | StmtKind::InitVar { slot, value }
                | StmtKind::InitVarLoop { slot, value }
                | StmtKind::InitVarThunk { slot, value }
                | StmtKind::Set { slot, value } => self.slot(*slot, Some(value), around),
                StmtKind::Destroy { slot } => self.slot(*slot, None, around),
                StmtKind::SetLocal { local, value } => {
                    self.locals[*local as usize].push(value);
                }
                StmtKind::For(l) => {
                    self.locals[l.counter as usize].push(&l.from);
                    self.bounds.push(&l.to);
                    self.bounds.extend(&l.step);
                }
                StmtKind::ForIn(l) => {
                    for local in l.index.iter().chain([&l.value]) {
                        self.iterated[*local as usize].push(&l.iterable);
                    }
                }
                StmtKind::SetField { object, value, .. } => self.inside(object, value, around),
                _ => {}
            }
            let depth = around.len();
            around.extend(irwalk::own(s));
            for b in irwalk::blocks(s) {
                self.body(b, around);
            }
            around.truncate(depth);
        }
    }

    fn step(&mut self, step: &'a Step, around: &mut Vec<&'a Expr>) {
        match step {
            Step::Temp { id, expr } => {
                self.expr(expr, around);
                self.temps.entry(*id).or_default().push(expr);
            }
            Step::Record { slot, temp, expr } => {
                self.expr(expr, around);
                self.temps.entry(*temp).or_default().push(expr);
                self.slot(*slot, Some(expr), around);
            }
            Step::Operand(o) => {
                for step in &o.steps {
                    self.step(step, around);
                }
                self.expr(&o.value, around);
                self.temps.entry(o.temp).or_default().push(&o.value);
            }
            Step::Capture { expr } => self.expr(expr, around),
        }
    }

    fn writes(&self, site: u32) -> bool {
        is_collection_write(&self.program.sites[site as usize].name)
    }

    /// A write into the object or the collection a variable holds: a write of
    /// the variable for the rules of requests (`write` of
    /// `pine-request-rules.ts`), where it counts with its conditions (R37).
    fn inside(&mut self, target: &'a Expr, value: &'a Expr, around: &[&'a Expr]) {
        let (mut slots, mut work, mut temps) = (Vec::new(), vec![target], HashSet::new());
        while let Some(root) = work.pop() {
            irwalk::expr(root, &mut |e| match e {
                Expr::Read { slot, .. }
                | Expr::Record { slot, .. }
                | Expr::RecordRead { slot, .. } => slots.push(*slot),
                Expr::Temp(temp) if temps.insert(*temp) => {
                    work.extend(self.temps.get(temp).into_iter().flatten());
                }
                _ => {}
            });
        }
        for slot in slots {
            self.controls[slot as usize].push(value);
            self.controls[slot as usize].extend(around);
        }
    }

    /// The assignments within an expression.
    fn expr(&mut self, e: &'a Expr, around: &mut Vec<&'a Expr>) {
        let mut parts: Vec<&'a Expr> = Vec::new();
        let mut blocks: Vec<&'a Body> = Vec::new();
        irwalk::expr_parts(e, &mut |x| parts.push(x), &mut |b| blocks.push(b));
        for x in parts {
            match x {
                Expr::Record { slot, value, .. } | Expr::SetSlot { slot, value } => {
                    self.slot(*slot, Some(value), around)
                }
                Expr::AssignLocal { local, value } => self.locals[*local as usize].push(value),
                Expr::Call { site, args, .. } if self.writes(*site) => {
                    if let Some(receiver) = args.first() {
                        self.inside(receiver, e, around);
                    }
                }
                Expr::Method { site, receiver, .. } if self.writes(*site) => {
                    self.inside(receiver, e, around);
                }
                Expr::Ta { args, .. } => {
                    for a in args {
                        if let TaSource::Record { slot, value } = &a.source {
                            self.slot(*slot, Some(value), around);
                        }
                    }
                }
                _ => {}
            }
        }
        for b in blocks {
            self.body(b, around);
        }
    }

    /// Whether something the expressions reach satisfies `test`.
    fn any(&self, roots: &[&'a Expr], scope: Scope, test: &dyn Fn(&Expr) -> bool) -> bool {
        let mut work: Vec<&'a Expr> = roots.to_vec();
        let mut slots = vec![false; self.slots.len()];
        let mut locals = vec![false; self.locals.len()];
        let mut temps = HashSet::new();
        let mut functions = vec![false; self.program.functions.len()];
        let mut bounded = scope == Scope::Values;
        let mut captures = scope == Scope::Values;
        if scope != Scope::Values {
            for l in &self.mentioned {
                locals[*l as usize] = true;
                work.extend(&self.locals[*l as usize]);
            }
        }
        while let Some(root) = work.pop() {
            // A function or an IIFE may hold a loop.
            let mut loops = false;
            let mut found = false;
            let mut read: Vec<SlotId> = Vec::new();
            let mut names: Vec<u32> = Vec::new();
            let mut history = false;
            irwalk::expr(root, &mut |e| {
                found = found || test(e);
                match e {
                    Expr::Read { slot, .. }
                    | Expr::Record { slot, .. }
                    | Expr::SetSlot { slot, .. } => read.push(*slot),
                    Expr::RecordRead { slot, temp, .. } => {
                        read.push(*slot);
                        if temps.insert(*temp) {
                            work.extend(self.temps.get(temp).into_iter().flatten());
                        }
                    }
                    Expr::Temp(temp) | Expr::Request { operand: temp, .. } => {
                        if temps.insert(*temp) {
                            work.extend(self.temps.get(temp).into_iter().flatten());
                        }
                    }
                    Expr::Local(l) | Expr::AssignLocal { local: l, .. } => names.push(*l),
                    Expr::Ta { args, .. } => {
                        for a in args {
                            if let TaSource::Slot(slot) | TaSource::Record { slot, .. } = &a.source
                            {
                                read.push(*slot);
                            }
                        }
                    }
                    Expr::Block(b) => {
                        loops = true;
                        targets(b, &mut read, &mut names);
                    }
                    Expr::CallUser { func, .. } => {
                        loops = true;
                        if !std::mem::replace(&mut functions[*func as usize], true) {
                            let f = &self.program.functions[*func as usize];
                            for (_, capture) in &f.captures {
                                history = true;
                                if let Capture::Global(g) = capture {
                                    read.push(*g);
                                }
                            }
                            targets(&f.body, &mut read, &mut names);
                            irwalk::roots(&f.body, &mut |e| work.push(e));
                        }
                    }
                    _ => {}
                }
            });
            if found {
                return true;
            }
            if loops && !std::mem::replace(&mut bounded, true) {
                work.extend(&self.bounds);
            }
            if history && !std::mem::replace(&mut captures, true) {
                read.extend(&self.captured);
            }
            let same_name = |name: &str| self.named.get(name).into_iter().flatten().copied();
            for slot in read {
                if std::mem::replace(&mut slots[slot as usize], true) {
                    continue;
                }
                work.extend(&self.slots[slot as usize]);
                if scope == Scope::Wide {
                    work.extend(&self.controls[slot as usize]);
                }
                if let (true, Some(name)) = (scope != Scope::Values, self.parameters.get(&slot)) {
                    names.extend(same_name(name));
                }
            }
            if scope != Scope::Values {
                for i in 0..names.len() {
                    names.extend(same_name(&self.program.local_names[names[i] as usize]));
                }
            }
            for l in names {
                if !std::mem::replace(&mut locals[l as usize], true) {
                    work.extend(&self.locals[l as usize]);
                    if scope == Scope::Wide {
                        work.extend(&self.iterated[l as usize]);
                    }
                }
            }
        }
        false
    }
}

/// The variables the statements of a block write, nested ones included: the
/// text names them (`$.set($.let.glb1_x, …)` in an IIFE).
fn targets(b: &Body, slots: &mut Vec<SlotId>, locals: &mut Vec<u32>) {
    for s in &b.stmts {
        match &s.kind {
            StmtKind::Init { slot, .. }
            | StmtKind::InitVar { slot, .. }
            | StmtKind::InitVarLoop { slot, .. }
            | StmtKind::InitVarThunk { slot, .. }
            | StmtKind::Set { slot, .. }
            | StmtKind::Destroy { slot } => slots.push(*slot),
            StmtKind::SetLocal { local, .. } => locals.push(*local),
            StmtKind::For(l) => locals.push(l.counter),
            StmtKind::ForIn(l) => locals.extend(l.index.iter().chain([&l.value])),
            _ => {}
        }
        for b in irwalk::blocks(s) {
            targets(b, slots, locals);
        }
    }
}

// ---------------------------------------------------------------------
// The slice's own numbering.

/// Numbers the slots, functions, built-in states and market values that are
/// left from 0, and sizes the history of the slots by the reads that are
/// left (DESIGN.md §2.6): every bar carries every slot there is.
fn compact(p: &mut Program) {
    /// The functions called, from the script's body.
    #[derive(Default)]
    struct Called(Vec<u32>);
    impl Renumber for Called {
        fn function(&mut self, f: &mut u32) {
            self.0.push(*f);
        }
    }
    let mut called = Called::default();
    irwalk::renumber_body(&mut p.main, &mut called);
    let mut order: Vec<u32> = Vec::new();
    while let Some(f) = called.0.pop() {
        if !order.contains(&f) {
            order.push(f);
            irwalk::renumber_body(&mut p.functions[f as usize].body, &mut called);
        }
    }
    order.sort_unstable();
    let mut functions = std::mem::take(&mut p.functions);
    let mut kept: Vec<Option<pine_vm::ir::Function>> = functions.drain(..).map(Some).collect();
    p.functions = order
        .iter()
        .map(|f| kept[*f as usize].take().expect("a function once"))
        .collect();

    // The slots any read uses, by how much history; writes alone keep a
    // slot too (they run).
    let used = history(p);
    for f in &mut p.functions {
        // A captured outer value nobody reads back.
        f.captures
            .retain(|(slot, _)| used.contains_key(slot) || f.params.contains(slot));
    }
    let mut slots: HashMap<SlotId, u32> = HashMap::new();
    let mut infos = Vec::new();
    {
        struct Slots<'a> {
            map: &'a mut HashMap<SlotId, u32>,
            order: Vec<SlotId>,
        }
        impl Renumber for Slots<'_> {
            fn slot(&mut self, s: &mut SlotId) {
                let next = self.map.len() as u32;
                if let std::collections::hash_map::Entry::Vacant(v) = self.map.entry(*s) {
                    v.insert(next);
                    self.order.push(*s);
                }
            }
        }
        let mut r = Slots {
            map: &mut slots,
            order: Vec::new(),
        };
        irwalk::renumber_body(&mut p.main, &mut r);
        for f in &mut p.functions {
            f.params.iter_mut().for_each(|s| r.slot(s));
            for (slot, capture) in &mut f.captures {
                r.slot(slot);
                if let Capture::Global(g) = capture {
                    r.slot(g);
                }
            }
            irwalk::renumber_body(&mut f.body, &mut r);
        }
        for s in r.order {
            let mut info = p.slots[s as usize].clone();
            info.history = used.get(&s).copied().unwrap_or(0);
            infos.push(info);
        }
    }
    p.slots = infos;
    for f in &mut p.functions {
        f.slots.retain(|s| slots.contains_key(s));
    }
    // States: per function, those of its sites; the script's.
    struct Renumbered<'a> {
        slots: &'a HashMap<SlotId, u32>,
        functions: HashMap<u32, u32>,
        environment: Vec<u32>,
        /// The states of the script (first) and of each function.
        states: Vec<HashMap<u32, u32>>,
        current: usize,
        calendar: bool,
    }
    impl Renumber for Renumbered<'_> {
        fn begin(&mut self, function: Option<usize>) {
            self.current = function.map_or(0, |f| f + 1);
        }
        fn slot(&mut self, s: &mut SlotId) {
            *s = self.slots[s];
        }
        fn function(&mut self, f: &mut u32) {
            *f = self.functions[f];
        }
        fn state(&mut self, state: &mut u32, main: bool) {
            let states = &mut self.states[if main { 0 } else { self.current }];
            let next = states.len() as u32;
            *state = *states.entry(*state).or_insert(next);
        }
        fn environment(&mut self, i: &mut u32) {
            *i = match self.environment.iter().position(|e| e == i) {
                Some(k) => k as u32,
                None => {
                    self.environment.push(*i);
                    self.environment.len() as u32 - 1
                }
            };
        }
        fn expression(&mut self, e: &mut Expr) {
            let of = |s: &BuiltinSeries| s.needs_calendar();
            self.calendar |= match e {
                Expr::Series { series, .. } => of(series),
                Expr::Ta { args, .. } => args
                    .iter()
                    .any(|a| matches!(&a.source, TaSource::Series(s) if of(s))),
                _ => false,
            };
        }
    }
    let mut r = Renumbered {
        slots: &slots,
        functions: order
            .iter()
            .enumerate()
            .map(|(i, f)| (*f, i as u32))
            .collect(),
        environment: Vec::new(),
        states: vec![HashMap::new(); p.functions.len() + 1],
        current: 0,
        calendar: false,
    };
    irwalk::renumber(p, &mut r);
    p.calendar = r.calendar;
    p.ta_states = r.states[0].len() as u32;
    for (f, states) in p.functions.iter_mut().zip(&r.states[1..]) {
        f.ta_states = states.len() as u32;
    }
    p.env = r
        .environment
        .iter()
        .map(|i| p.env[*i as usize].clone())
        .collect();
    p.calendar |= p
        .env
        .iter()
        .any(|n| pine_std::environment::needs_calendar(n));
    // Where each slot lives.
    let owners: HashMap<u32, u32> = order
        .iter()
        .enumerate()
        .map(|(i, f)| (*f, i as u32))
        .collect();
    for info in &mut p.slots {
        info.func = info.func.map(|f| owners[&f]);
    }
    for f in &p.functions {
        for (index, slot) in f.slots.iter().enumerate() {
            p.slots[*slot as usize].index = index as u32;
        }
    }
}

/// The slots whose history the reads of the whole program size otherwise
/// than the lowering did (a slice is sized by its reads alone).
#[cfg(debug_assertions)]
pub(crate) fn history_differs(p: &Program) -> Vec<String> {
    let read = history(p);
    let of = |s: usize| read.get(&(s as u32)).copied().unwrap_or(0);
    p.slots
        .iter()
        .enumerate()
        .filter(|(i, s)| s.history != of(*i))
        .map(|(i, s)| format!("{}: {} against {}", s.name, s.history, of(i)))
        .collect()
}

/// The largest offset any read uses of each slot that is read.
pub(crate) fn history(p: &Program) -> HashMap<SlotId, u32> {
    let mut out: HashMap<SlotId, u32> = HashMap::new();
    let mut need = |slot: SlotId, k: u32| {
        let n = out.entry(slot).or_insert(0);
        *n = (*n).max(k);
    };
    let of = |o: &Offset| match o {
        Offset::Const(k) => *k as u32,
        Offset::Checked { limit, .. } => DYNAMIC_HISTORY.min(*limit),
    };
    let mut visit = |e: &Expr| match e {
        Expr::Read { slot, offset }
        | Expr::RecordRead { slot, offset, .. }
        | Expr::Record { slot, offset, .. } => need(*slot, of(offset)),
        Expr::Ta { args, .. } => {
            for a in args {
                if let TaSource::Slot(slot) | TaSource::Record { slot, .. } = &a.source {
                    need(*slot, a.need);
                }
            }
        }
        _ => {}
    };
    irwalk::body(&p.main, &mut visit);
    for f in &p.functions {
        irwalk::body(&f.body, &mut visit);
    }
    out
}
