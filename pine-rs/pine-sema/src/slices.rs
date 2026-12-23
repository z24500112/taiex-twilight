// SPDX-License-Identifier: AGPL-3.0-only

//! What runs on the bars of a `request.security()` (M3,
//! `pine-rs/DESIGN-M3.md` §M1.4–§M1.6, §M8.1): a copy of the script cut at
//! the request, without what the operand does not need.
//!
//! The JavaScript engine builds it from the program its first dead-code
//! pass left (`buildLtfSlices`, `removeUnusedPineCode(slice, site)`):
//!
//! - every statement up to the one that evaluates the operand, and that
//!   one; nothing below it runs, at every level: the other branches of an
//!   `if`, the rest of a loop's body ([`cut`]). A request in a function cuts
//!   the function so, and the script's body behind the last statement that
//!   calls it;
//! - of those, what the operand needs, and every *effect* with what it
//!   needs: any call of a user function, a computed history offset, a write
//!   to a collection, a drawing ([`dead::Mode::Slice`]);
//! - the operands of the *other* requests stay in the text (with what they
//!   read) but do not run: such a request gives na, or the value of its
//!   operand when that is candles and literals only (`statelessOnChart`),
//!   or when it writes a collection (it then runs everywhere, the chart
//!   included, §M1.1).
//!
//! Three requests do not run their slice (§M1.4):
//!
//! - an operand in a block or a function that needs nothing of what stands
//!   around it runs alone, on every requested bar ([`Compiler::projected`]);
//! - so does the function whose tuple an operand takes apart
//!   ([`Compiler::time_tuple`]);
//! - a request in an IIFE (a `switch`'s arm, a loop used as a value) has no
//!   slice: the whole script runs, with what stands below the request.
//!
//! The operand of a request in a function runs on the call path it is asked
//! for, on no other: a program is made for each path ([`paths`]), in which
//! the functions along it are copies of their own ([`along`]). Calls that
//! lead elsewhere can then go when they cannot fail ([`crate::fallible`]).
//!
//! The chart's program loses the operands. A slice is a program of its own:
//! its slots are numbered again and their history is analysed again.

use std::collections::{HashMap, HashSet};

use pine_syntax::ast::{self, ExprKind, Pos};
use pine_vm::ir::{
    Body, Capture, Expr, Function, Offset, Operand, Plan, Program, SliceKind, SlotId, Step, Stmt,
    StmtKind, TaSource, DYNAMIC_HISTORY,
};
use pine_vm::{BuiltinSeries, RunError, Value};

use crate::awaits;
use crate::dead::{self, Mode};
use crate::fallible::{is_output, Facts};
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
    /// Keep what the JavaScript engine compiles for each request too, to
    /// compare it with that (`RequestSite::slices`).
    pub keep_slices: bool,
}

impl Default for Options {
    fn default() -> Options {
        Options {
            drop_calls: true,
            keep_slices: false,
        }
    }
}

/// The most call paths of one request a program is made for.
const PATHS: usize = 400;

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
    let mut texts: HashMap<u32, Vec<&Expr>> = HashMap::new();
    expressions(program, &mut |e| {
        if let Expr::Request {
            site,
            symbol,
            timeframe,
            ..
        } = e
        {
            let texts = texts.entry(*site).or_default();
            texts.extend([&**symbol, &**timeframe]);
        }
    });
    for o in operands(program) {
        let mut roots = o.roots();
        roots.extend(texts.get(&o.operand.site).into_iter().flatten());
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

/// Every expression of a program.
fn expressions<'a>(program: &'a Program, f: &mut dyn FnMut(&'a Expr)) {
    irwalk::body(&program.main, f);
    for g in &program.functions {
        irwalk::body(&g.body, f);
    }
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

/// The script the JavaScript engine fails on ([`dead::lost_frame`]).
pub(crate) fn lost(f: &Function) -> CompileError {
    let (line, column, _) = f.written;
    unsupported(
        "a function that assigns a variable nothing reads and names no other",
        Pos { line, column },
    )
}

/// A step on the way from a body to an operand.
#[derive(Debug, Clone, Copy)]
enum Stop {
    /// Into a block of a statement (`irwalk::blocks`).
    Into { statement: usize, block: usize },
    /// The step of a statement's prelude that is the operand.
    At { statement: usize, step: usize },
}

/// An operand and where it stands.
struct Found<'a> {
    /// The function; `None`: the script's body.
    function: Option<usize>,
    /// The way to it (within an IIFE it means nothing).
    stops: Vec<Stop>,
    /// The statement of that body it is in.
    top: usize,
    iife: bool,
    /// The conditions and the loops around it, in its function.
    around: Vec<&'a Expr>,
    operand: &'a Operand,
}

impl<'a> Found<'a> {
    /// The expressions the operand is made of.
    fn roots(&self) -> Vec<&'a Expr> {
        let mut roots = vec![&self.operand.value];
        irwalk::steps(&self.operand.steps, &mut |e| roots.push(e));
        roots
    }

    /// The request stands in a function or a block.
    fn guarded(&self) -> bool {
        self.function.is_some() || self.stops.len() > 1
    }
}

/// The IIFEs in a statement's own expressions, not those within them.
fn iifes(s: &Stmt) -> Vec<&Body> {
    let mut out = Vec::new();
    let mut find = |e| irwalk::expr_parts(e, &mut |_| {}, &mut |b| out.push(b));
    irwalk::step_roots(&s.prelude, &mut find);
    irwalk::own(s).into_iter().for_each(&mut find);
    out
}

fn operands(program: &Program) -> Vec<Found<'_>> {
    struct Search<'a> {
        function: Option<usize>,
        way: Vec<Stop>,
        around: Vec<&'a Expr>,
        out: Vec<Found<'a>>,
    }
    impl<'a> Search<'a> {
        fn body(&mut self, b: &'a Body, top: Option<usize>, iife: bool) {
            for (statement, s) in b.stmts.iter().enumerate() {
                let top = top.unwrap_or(statement);
                for (step, p) in s.prelude.iter().enumerate() {
                    if let Step::Operand(operand) = p {
                        let mut stops = self.way.clone();
                        stops.push(Stop::At { statement, step });
                        self.out.push(Found {
                            function: self.function,
                            stops,
                            top,
                            iife,
                            around: self.around.clone(),
                            operand,
                        });
                    }
                }
                for b in iifes(s) {
                    self.body(b, Some(top), true);
                }
                let around = self.around.len();
                self.around.extend(irwalk::own(s));
                // Every arm of a `switch` counts for each (`control`).
                let mut rest = s;
                while let (
                    true,
                    StmtKind::If {
                        otherwise: Some(o), ..
                    },
                ) = (iife, &rest.kind)
                {
                    let Some(next) = o.stmts.first() else { break };
                    self.around.extend(irwalk::own(next));
                    rest = next;
                }
                for (block, b) in irwalk::blocks(s).into_iter().enumerate() {
                    self.way.push(Stop::Into { statement, block });
                    self.body(b, Some(top), iife);
                    self.way.pop();
                }
                self.around.truncate(around);
            }
        }
    }
    let mut search = Search {
        function: None,
        way: Vec::new(),
        around: Vec::new(),
        out: Vec::new(),
    };
    search.body(&program.main, None, false);
    for (i, f) in program.functions.iter().enumerate() {
        search.function = Some(i);
        search.body(&f.body, None, false);
    }
    search.out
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
    expressions(program, &mut |e| {
        if let Expr::Request { site, .. } = e {
            called.insert(*site);
        }
    });
    let everywhere = everywhere(program, words)?;
    let mut compiled = Vec::new();
    let found = operands(program);
    let compiler = Compiler {
        program,
        found: &found,
        everywhere: &everywhere,
        options,
    };
    for f in &found {
        let site = f.operand.site;
        let pending = matches!(program.requests[site as usize].plan, Plan::Pending);
        if called.contains(&site) && pending {
            let direct = f.operand.stateless.then(|| compiler.alone(f));
            let (plan, slices) = compiler.compile(f)?;
            compiled.push((site, plan, slices, direct));
        }
    }
    for (site, plan, slices, direct) in compiled {
        let request = &mut program.requests[site as usize];
        request.plan = plan;
        request.slices = slices;
        request.direct = direct.map(Box::new);
        request.everywhere = everywhere.contains(&site);
    }
    // The chart: the operands go, except those that write a collection.
    let runs = |site: u32| everywhere.contains(&site);
    let mut settle = Settle {
        own: &[],
        runs: &runs,
        widths: None,
    };
    bodies(program, &mut |b| irwalk::renumber_body(b, &mut settle));
    dead::remove_dead_code(program, Mode::Chart, &[]);
    dead::lost_frame(program).map_or(Ok(()), |f| Err(lost(f)))
}

/// The bodies of a program: the script's, the functions'.
fn bodies(program: &mut Program, f: &mut dyn FnMut(&mut Body)) {
    f(&mut program.main);
    for g in &mut program.functions {
        f(&mut g.body);
    }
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
        let roots = o.roots();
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

/// Compiles what runs for the requests of a program.
struct Compiler<'a> {
    program: &'a Program,
    found: &'a [Found<'a>],
    everywhere: &'a HashSet<u32>,
    options: Options,
}

/// The plan of a request, and what the JavaScript engine compiles for it.
type Compiled = (Plan, Vec<(SliceKind, Program)>);

impl Compiler<'_> {
    /// The program, without its table of requests.
    fn copy(&self) -> Program {
        Program {
            requests: Vec::new(),
            ..self.program.clone()
        }
    }

    /// The sites of the same written call: a function is lowered once per
    /// signature of argument types, the JavaScript engine compiles it once.
    fn twins(&self, site: u32) -> Vec<u32> {
        let key = |i: usize| {
            let r = &self.program.requests[i];
            (r.line, r.column, r.instance)
        };
        let own = key(site as usize);
        (0..self.program.requests.len())
            .filter(|i| key(*i) == own)
            .map(|i| i as u32)
            .collect()
    }

    fn compile(&self, found: &Found<'_>) -> Result<Compiled, CompileError> {
        let site = found.operand.site;
        let twins = self.twins(site);
        let mut slices = Vec::new();
        let mut plan = None;
        if let Some(mut time) = self.time_tuple(found)? {
            if self.options.keep_slices {
                slices.push((SliceKind::Time, time.clone()));
            }
            self.finish(&mut time, &[]);
            plan = Some(Plan::Run(Box::new(time)));
        }
        // The JavaScript engine compiles its slice all the same, and never
        // runs it.
        match plan {
            Some(plan) if !self.options.keep_slices => return Ok((plan, slices)),
            _ => {}
        }
        let mut out = self.copy();
        if !found.iife {
            let own: Vec<&Found<'_>> = self
                .found
                .iter()
                .filter(|f| twins.contains(&f.operand.site))
                .collect();
            cut(&mut out, &own);
            dead::remove_dead_code(&mut out, Mode::Slice, &twins);
            if let Some(f) = dead::lost_frame(&out) {
                return Err(lost(f));
            }
            if let Some(mut projected) = self.projected(&out, found)? {
                if self.options.keep_slices {
                    slices.push((SliceKind::Projected, projected.clone()));
                }
                let plan = plan.unwrap_or_else(|| {
                    self.finish(&mut projected, &[]);
                    Plan::Run(Box::new(projected))
                });
                return Ok((plan, slices));
            }
        }
        // Another request that stays is made there, all of them are, when the
        // operand or a condition around it leads to any request, its own
        // included (`_stockRequestNeeds` is null, R45).
        let mut others = false;
        expressions(&out, &mut |e| {
            others |= matches!(e, Expr::Request { site, .. } if !twins.contains(site))
        });
        let mut roots = found.roots();
        roots.extend(&found.around);
        let request = |e: &Expr| matches!(e, Expr::Request { .. });
        if others && plan.is_none() && Reach::of(self.program).any(&roots, Scope::Wide, &request) {
            return Err(refused(
                self.program,
                site,
                "of an expression that needs another request",
            ));
        }
        let widths: Vec<Option<usize>> = self.program.requests.iter().map(|r| r.width).collect();
        let runs = |s: u32| {
            let stateless = |f: &Found<'_>| f.operand.site == s && f.operand.stateless;
            self.everywhere.contains(&s) || self.found.iter().any(stateless)
        };
        let mut settle = Settle {
            own: &twins,
            runs: &runs,
            widths: Some(&widths),
        };
        bodies(&mut out, &mut |b| irwalk::renumber_body(b, &mut settle));
        let own = |target: Option<u32>| Own {
            target,
            runs: self.everywhere.contains(&site),
            whole: found.iife,
            asked: false,
            width: widths[site as usize],
        };
        if self.options.keep_slices {
            let mut all = out.clone();
            let mut own = own(Some(site));
            bodies(&mut all, &mut |b| irwalk::renumber_body(b, &mut own));
            compact(&mut all);
            let kind = if found.iife {
                SliceKind::Whole
            } else {
                SliceKind::Slice
            };
            slices.push((kind, all));
        }
        if let Some(plan) = plan {
            return Ok((plan, slices));
        }
        let Some(function) = found.function else {
            let mut own = own(Some(site));
            bodies(&mut out, &mut |b| irwalk::renumber_body(b, &mut own));
            self.finish(&mut out, &[]);
            return Ok((Plan::Run(Box::new(out)), slices));
        };
        if starts_anew(&out, function) {
            let mut own = Own {
                asked: true,
                ..own(Some(site))
            };
            bodies(&mut out, &mut |b| irwalk::renumber_body(b, &mut own));
            self.finish(&mut out, &twins);
            return Ok((Plan::Asked(Box::new(out)), slices));
        }
        // The operand on no path; then on one at a time.
        let paths = paths(&out, function)
            .ok_or_else(|| refused(self.program, site, "in a function called along many paths"))?;
        let mut others = out.clone();
        let mut elsewhere = own(None);
        bodies(&mut others, &mut |b| {
            irwalk::renumber_body(b, &mut elsewhere)
        });
        let mut programs = Vec::with_capacity(paths.len());
        for path in paths {
            let mut one = others.clone();
            along(&mut one, &out, &path, &mut own(Some(site)));
            self.finish(&mut one, &[]);
            programs.push((path.into_boxed_slice(), one));
        }
        Ok((Plan::Paths(programs), slices))
    }

    /// Leaves out what cannot fail and nothing needs, and numbers the rest.
    ///
    /// `own`: the sites whose operand is left as a step.
    fn finish(&self, out: &mut Program, own: &[u32]) {
        /// What a run on requested bars plots goes nowhere (§M2.6).
        struct Mute<'a>(&'a [pine_vm::ir::CallSite]);
        impl Renumber for Mute<'_> {
            fn expression(&mut self, e: &mut Expr) {
                if let Expr::Call { f, site, .. } = e {
                    if is_output(&self.0[*site as usize].name) {
                        *f = |_, _, _| Ok(Value::Undef);
                    }
                }
            }
        }
        let sites = std::mem::take(&mut out.sites);
        let mut mute = Mute(&sites);
        bodies(out, &mut |b| irwalk::renumber_body(b, &mut mute));
        out.sites = sites;
        awaits::relax(out);
        let mut skips = false;
        expressions(out, &mut |e| skips |= matches!(e, Expr::Skipped { .. }));
        if skips && self.options.drop_calls {
            let mut whole = out.clone();
            compact(&mut whole);
            out.forming = Some(Box::new(whole));
        }
        if self.options.drop_calls {
            // Dropping a call can leave a value without a reader that only it
            // had, and with it another call.
            let before = out.clone();
            let facts = Facts::of(&before);
            dead::drop_infallible(out, own, &|e| facts.fails(e) || writes(e));
            bodies(out, &mut |b| endless(b, &facts));
        }
        compact(out);
    }

    /// The operand without the script (a stateless one).
    fn alone(&self, found: &Found<'_>) -> Program {
        self.only(self.copy(), &found.operand.steps, &found.operand.value)
    }

    /// A program that captures a value, with the functions it calls.
    fn only(&self, mut program: Program, steps: &[Step], value: &Expr) -> Program {
        let mut prelude = steps.to_vec();
        prelude.push(Step::Capture {
            expr: value.clone(),
        });
        program.main = Body {
            stmts: vec![Stmt {
                prelude,
                kind: StmtKind::Expr(Expr::Const(Value::Undef)),
                line: 0,
            }],
        };
        compact(&mut program);
        program
    }

    /// `projectPineRequestCapture`: an operand in a block or a function
    /// whose value and whose functions use only their own variables, the
    /// built-ins and the candles.
    fn projected(
        &self,
        slice: &Program,
        found: &Found<'_>,
    ) -> Result<Option<Program>, CompileError> {
        if !found.guarded() {
            return Ok(None);
        }
        let o = found.operand;
        let closed = o.closed.ok_or_else(|| {
            refused(
                self.program,
                o.site,
                "of this expression in a block or a function",
            )
        })?;
        Ok((closed && calls_closed(slice, &o.value, true))
            .then(|| self.only(slice.clone(), &o.steps, &o.value)))
    }

    /// `projectTimeTupleRequest`: the operand of a request in a function is
    /// the tuple of variables that `[a, b] = g()` declared there, which
    /// nothing else reads, and `g` computes numbers from the candles alone.
    fn time_tuple(&self, found: &Found<'_>) -> Result<Option<Program>, CompileError> {
        let Some(function) = found.function else {
            return Ok(None);
        };
        let (Expr::Tuple(items), true) = (&found.operand.value, found.operand.steps.is_empty())
        else {
            return Ok(None);
        };
        let f = &self.program.functions[function];
        // `$.get($$.let.fn1_a, 0)`: a variable of the function.
        let own = |e: &Expr| match e {
            Expr::Read {
                slot,
                offset: Offset::Const(k),
            } if *k == 0.0
                && !f.params.contains(slot)
                && !f.captures.iter().any(|(s, _)| s == slot)
                && self.program.slots[*slot as usize].func == Some(function as u32) =>
            {
                Some(*slot)
            }
            _ => None,
        };
        // The one write of a variable, ahead of the request, unconditional.
        let definition = |slot: SlotId| {
            let mut writes = 0;
            statements(&f.body, &mut |s| {
                writes += usize::from(written(s) == Some(slot));
            });
            let init = f.body.stmts[..found.top]
                .iter()
                .find_map(|s| match &s.kind {
                    StmtKind::Init { slot: s, value } if *s == slot => Some(value),
                    _ => None,
                });
            init.filter(|_| writes == 1)
        };
        let mut watched = Vec::new();
        let mut source = None;
        for (k, item) in items.iter().enumerate() {
            let Some(slot) = own(item) else {
                return Ok(None);
            };
            let Some(Expr::TupleGet { tuple, index }) = definition(slot) else {
                return Ok(None);
            };
            let from = own(tuple);
            if *index != k || from.is_none() || k > 0 && from != source {
                return Ok(None);
            }
            source = from;
            watched.push(slot);
        }
        let Some(source) = source else {
            return Ok(None);
        };
        // Read there and nowhere else.
        let mut reads: HashMap<SlotId, usize> = HashMap::new();
        irwalk::body(&f.body, &mut |e| {
            slots_of(e, &mut |s| *reads.entry(s).or_insert(0) += 1)
        });
        if watched.iter().any(|s| reads.get(s) != Some(&1))
            || reads.get(&source) != Some(&items.len())
        {
            return Ok(None);
        }
        let Some(tuple @ Expr::ToTuple { value, arity }) = definition(source) else {
            return Ok(None);
        };
        let Expr::CallUser { args, .. } = &**value else {
            return Ok(None);
        };
        if *arity != items.len() || args.iter().any(|a| !matches!(a, Expr::Const(_))) {
            return Ok(None);
        }
        let mut program = self.copy();
        let ticks = program.env.iter().position(|n| &**n == "timeframe.isticks");
        if let Some(ticks) = ticks {
            for g in &mut program.functions {
                without_ticks(&mut g.body, ticks as u32);
            }
        }
        if !calls_closed(&program, tuple, false) || !calls_numeric(&program, tuple) {
            return Ok(None);
        }
        if !args.is_empty() {
            // `g()` with the defaults of its parameters is one, `g(3)` is not.
            return Err(refused(
                self.program,
                found.operand.site,
                "of the tuple of a function called with constants",
            ));
        }
        Ok(Some(self.only(program, &[], tuple)))
    }
}

/// The statements of a body, nested ones and those of IIFEs included.
fn statements<'a>(b: &'a Body, f: &mut dyn FnMut(&'a Stmt)) {
    for s in &b.stmts {
        f(s);
        for b in irwalk::blocks(s).into_iter().chain(iifes(s)) {
            statements(b, f);
        }
    }
}

/// The variable a statement writes.
fn written(s: &Stmt) -> Option<SlotId> {
    match &s.kind {
        StmtKind::Init { slot, .. }
        | StmtKind::InitVar { slot, .. }
        | StmtKind::InitVarLoop { slot, .. }
        | StmtKind::InitVarThunk { slot, .. }
        | StmtKind::Set { slot, .. }
        | StmtKind::Destroy { slot } => Some(*slot),
        _ => None,
    }
}

/// The slots an expression itself (not its parts) names.
fn slots_of(e: &Expr, f: &mut dyn FnMut(SlotId)) {
    match e {
        Expr::Read { slot, .. }
        | Expr::RecordRead { slot, .. }
        | Expr::Record { slot, .. }
        | Expr::SetSlot { slot, .. } => f(*slot),
        Expr::Ta { args, .. } => {
            for a in args {
                if let TaSource::Slot(slot) | TaSource::Record { slot, .. } = &a.source {
                    f(*slot);
                }
            }
        }
        _ => {}
    }
}

/// `if timeframe.isticks … else …`: no request is of ticks.
fn without_ticks(b: &mut Body, ticks: u32) {
    for s in std::mem::take(&mut b.stmts) {
        match s.kind {
            StmtKind::If {
                test: Expr::Env(i),
                otherwise,
                ..
            } if i == ticks => {
                let mut rest = otherwise.unwrap_or_default();
                without_ticks(&mut rest, ticks);
                b.stmts.extend(rest.stmts);
            }
            _ => b.stmts.push(s),
        }
    }
}

/// The functions an expression calls, and those they call.
fn called_functions(p: &Program, e: &Expr) -> Vec<u32> {
    let mut out: Vec<u32> = Vec::new();
    let find = |e: &Expr, out: &mut Vec<u32>| match e {
        Expr::CallUser { func, .. } if !out.contains(func) => out.push(*func),
        _ => {}
    };
    irwalk::expr(e, &mut |e| find(e, &mut out));
    let mut next = 0;
    while let Some(f) = out.get(next).copied() {
        irwalk::body(&p.functions[f as usize].body, &mut |e| find(e, &mut out));
        next += 1;
    }
    out
}

/// Whether the functions an expression calls (and those they call) use
/// nothing of the script's: `independent` of `projectPineRequestCapture`.
///
/// Where it reads the tree the transformer left (`tree`), the tree still has
/// the parts of what it rewrote, names no scope knows: so a function that
/// declares or assigns a variable of its own counts as one that uses the
/// script's (an assignment kept for the call in it, too, whose declaration the
/// slice has lost), and so does a built-in variable that is called, `ta.tr()`, `math.pi()`,
/// `color.red()` (R42). A time tuple's program was written out and read again.
fn calls_closed(p: &Program, e: &Expr, tree: bool) -> bool {
    called_functions(p, e).into_iter().all(|f| {
        let f = &p.functions[f as usize];
        // The temporaries hoisted out of the function are the script's.
        let mut own = HashSet::new();
        let mut closed = !f
            .captures
            .iter()
            .any(|(_, c)| matches!(c, Capture::Global(_)));
        statements(&f.body, &mut |s| {
            closed &= !tree
                || !matches!(
                    s.kind,
                    StmtKind::Init { .. }
                        | StmtKind::InitVar { .. }
                        | StmtKind::InitVarLoop { .. }
                        | StmtKind::InitVarThunk { .. }
                        | StmtKind::Set { .. }
                        | StmtKind::Destroy { .. }
                );
            for step in &s.prelude {
                match step {
                    Step::Temp { id, .. } | Step::Record { temp: id, .. } => {
                        own.insert(*id);
                    }
                    Step::Operand(_) => closed = false,
                    Step::Capture { .. } => {}
                }
            }
        });
        irwalk::body(&f.body, &mut |e| {
            slots_of(e, &mut |s| closed &= p.slots[s as usize].func.is_some());
            closed &= match e {
                Expr::Temp(id) => own.contains(id),
                Expr::Named { called, .. } => !(tree && *called),
                Expr::New { .. } | Expr::Request { .. } => false,
                Expr::Call { site, .. } => !(tree && is_getter(&p.sites[*site as usize].name)),
                Expr::Ta { site, args, .. } => {
                    !(tree && args.is_empty() && is_getter(&p.sites[*site as usize].name))
                }
                _ => true,
            };
        });
        closed
    })
}

/// A built-in variable the generated text calls: `math.pi`, `color.red`,
/// `ta.tr`.
pub(crate) fn is_getter(name: &str) -> bool {
    pine_std::math_constant(name).is_some()
        || pine_std::color_constant(name).is_some()
        || pine_std::ta::function(name).is_some_and(|d| d.getter.is_some())
}

/// `numeric` of `projectTimeTupleRequest`: only arithmetic, `math.*`,
/// `ta.*`, `syminfo.*`, `timeframe.*`, `na` and `nz`; no loop, no checked
/// offset, no other built-in.
fn calls_numeric(p: &Program, e: &Expr) -> bool {
    called_functions(p, e).into_iter().all(|f| {
        let body = &p.functions[f as usize].body;
        let mut numeric = true;
        statements(body, &mut |s| {
            numeric &= !matches!(
                s.kind,
                StmtKind::For(_)
                    | StmtKind::ForIn(_)
                    | StmtKind::While { .. }
                    | StmtKind::SetField { .. }
            );
        });
        let checked = |o: &Offset| matches!(o, Offset::Checked { .. });
        let mut plain = HashSet::new();
        returned_helpers(body, &mut plain);
        irwalk::body(body, &mut |e| {
            numeric &= match e {
                Expr::Read { offset, .. }
                | Expr::RecordRead { offset, .. }
                | Expr::Record { offset, .. } => !checked(offset),
                // `time` is `time.__value`, but for an element of its own.
                Expr::Series { series, offset } => {
                    !checked(offset) && (!series.is_helper() || plain.contains(&(e as *const Expr)))
                }
                Expr::Env(i) => {
                    let name = &*p.env[*i as usize];
                    name.starts_with("syminfo.") || name.starts_with("timeframe.")
                }
                Expr::Call { site, .. } => match &*p.sites[*site as usize].name {
                    "na" | "nz" => true,
                    name => {
                        name.starts_with("math.") && name != "math.random"
                            || name.starts_with("timeframe.")
                    }
                },
                Expr::Ta { site, args, .. } => {
                    !matches!(&*p.sites[*site as usize].name, "fixnan" | "math.random")
                        && !args.iter().any(|a| a.dynamic.is_some())
                }
                // `math.pi`; `dayofweek.monday` is of a namespace that is not
                // one of those.
                Expr::Named { value, called } => *called && matches!(value, Value::Num(_)),
                Expr::BarState(_)
                | Expr::New { .. }
                | Expr::Field { .. }
                | Expr::CopyObject(_)
                | Expr::Method { .. }
                | Expr::Request { .. } => false,
                _ => true,
            };
        });
        numeric
    })
}

/// `time` and its like where they are the whole element of a tuple a function
/// returns, `[$.get(time, 0), …]`: the only place that names the object itself
/// (T149). In an IIFE's tuple it is `time.__value` as elsewhere.
fn returned_helpers(b: &Body, out: &mut HashSet<*const Expr>) {
    for s in &b.stmts {
        if let StmtKind::Return(Expr::Tuple(items)) = &s.kind {
            // Written `[[a, b]]`.
            let items = match &items[..] {
                [Expr::Tuple(inner)] => inner,
                _ => items,
            };
            for i in items {
                if matches!(i, Expr::Series { series, offset: Offset::Const(k) } if *k == 0.0 && series.is_helper())
                {
                    out.insert(i);
                }
            }
        }
        for b in irwalk::blocks(s) {
            returned_helpers(b, out);
        }
    }
}

/// Cuts a program at an operand (and at the same written one in the other
/// copies of its function): `sliceAlongPath`, `buildPhase3SliceStmts`.
fn cut(program: &mut Program, own: &[&Found<'_>]) {
    fn body(b: &mut Body, stops: &[Stop]) {
        let (Stop::Into { statement, .. } | Stop::At { statement, .. }) = stops[0];
        b.stmts.truncate(statement + 1);
        let s = &mut b.stmts[statement];
        match stops[0] {
            Stop::At { step, .. } => behind(s, step),
            Stop::Into { block, .. } => match &mut s.kind {
                StmtKind::If {
                    then, otherwise, ..
                } => match otherwise {
                    Some(other) if block == 1 => body(other, &stops[1..]),
                    _ => {
                        *otherwise = None;
                        body(then, &stops[1..]);
                    }
                },
                StmtKind::For(l) => body(&mut l.body, &stops[1..]),
                StmtKind::ForIn(l) => body(&mut l.body, &stops[1..]),
                StmtKind::While { body: b, .. } => body(b, &stops[1..]),
                _ => unreachable!("a statement with blocks"),
            },
        }
    }
    let mut targets: HashSet<u32> = HashSet::new();
    for f in own {
        match f.function {
            None => body(&mut program.main, &f.stops),
            Some(g) => {
                body(&mut program.functions[g].body, &f.stops);
                targets.insert(g as u32);
            }
        }
    }
    if targets.is_empty() {
        return;
    }
    // The functions that call it, themselves or through others.
    let calls = |b: &Body, of: &HashSet<u32>| {
        let mut found = false;
        irwalk::body(b, &mut |e| found |= calls_one(e, of));
        found
    };
    loop {
        let more: Vec<u32> = (0..program.functions.len() as u32)
            .filter(|i| {
                !targets.contains(i) && calls(&program.functions[*i as usize].body, &targets)
            })
            .collect();
        if more.is_empty() {
            break;
        }
        targets.extend(more);
    }
    // The script's body up to the last statement that does.
    let any = |e: &Expr| {
        let mut found = false;
        irwalk::expr(e, &mut |e| found |= calls_one(e, &targets));
        found
    };
    let stmts = &mut program.main.stmts;
    while let Some(s) = stmts.last_mut() {
        if irwalk::own(s).into_iter().any(any)
            || irwalk::blocks(s).into_iter().any(|b| calls(b, &targets))
        {
            return;
        }
        let in_step = |s: &Step| {
            let mut found = false;
            irwalk::step(s, &mut |e| found |= calls_one(e, &targets));
            found
        };
        if let Some(step) = s.prelude.iter().rposition(in_step) {
            return behind(s, step);
        }
        stmts.pop();
    }
}

/// Leaves out of a statement what follows a step of its prelude.
fn behind(s: &mut Stmt, step: usize) {
    s.prelude.truncate(step + 1);
    s.kind = StmtKind::Expr(Expr::Const(Value::Undef));
}

fn calls_one(e: &Expr, of: &HashSet<u32>) -> bool {
    matches!(e, Expr::CallUser { func, .. } if of.contains(func))
}

/// The user calls a body writes, with the functions they run.
fn written_calls(b: &Body) -> Vec<(u32, u32)> {
    let mut out: Vec<(u32, u32)> = Vec::new();
    irwalk::body(b, &mut |e| match e {
        Expr::CallUser { func, call, .. } if !out.contains(&(*call, *func)) => {
            out.push((*call, *func))
        }
        _ => {}
    });
    out
}

/// The chains of written calls from the script's body to a function; `None`
/// when there are too many.
fn paths(p: &Program, function: usize) -> Option<Vec<Vec<u32>>> {
    let of: Vec<Vec<(u32, u32)>> = p.functions.iter().map(|f| written_calls(&f.body)).collect();
    // The functions that lead there.
    let mut leads = vec![false; of.len()];
    leads[function] = true;
    let more = |leads: &[bool]| {
        (0..of.len()).find(|i| !leads[*i] && of[*i].iter().any(|(_, f)| leads[*f as usize]))
    };
    while let Some(i) = more(&leads) {
        leads[i] = true;
    }
    let mut out = Vec::new();
    let mut work: Vec<(Vec<u32>, u32)> = Vec::new();
    let next = |path: &[u32], calls: &[(u32, u32)], work: &mut Vec<(Vec<u32>, u32)>| {
        for (call, func) in calls.iter().rev().filter(|(_, f)| leads[*f as usize]) {
            let mut path = path.to_vec();
            path.push(*call);
            work.push((path, *func));
        }
    };
    next(&[], &written_calls(&p.main), &mut work);
    while let Some((path, f)) = work.pop() {
        if f as usize == function {
            out.push(path);
            if out.len() > PATHS {
                return None;
            }
        } else {
            next(&path, &of[f as usize], &mut work);
        }
    }
    Some(out)
}

/// Whether a call on the way to a function may stand behind an `await`: the
/// path the function runs on then begins there (R47).
fn starts_anew(p: &Program, function: usize) -> bool {
    let calls: Vec<Vec<(u32, u32)>> = p.functions.iter().map(|f| written_calls(&f.body)).collect();
    let mut leads = HashSet::from([function as u32]);
    let more = |leads: &HashSet<u32>| {
        (0..calls.len() as u32).find(|i| {
            !leads.contains(i) && calls[*i as usize].iter().any(|(_, f)| leads.contains(f))
        })
    };
    while let Some(i) = more(&leads) {
        leads.insert(i);
    }
    p.functions.iter().any(|f| {
        awaits::unwound(&f.body)
            .iter()
            .any(|(_, f)| leads.contains(f))
    })
}

/// Makes the calls of a path run copies of their functions, the last of
/// which captures the operand (`own`). `full`: the program with the operand
/// still in it.
fn along(p: &mut Program, full: &Program, path: &[u32], own: &mut Own) {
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
    struct Slots(HashMap<SlotId, SlotId>);
    impl Renumber for Slots {
        fn slot(&mut self, s: &mut SlotId) {
            *s = self.0.get(s).copied().unwrap_or(*s);
        }
    }
    let mut caller: Option<usize> = None;
    for call in path {
        let body = caller.map_or(&full.main, |f| &full.functions[f].body);
        let calls = written_calls(body);
        let (_, original) = calls.iter().find(|(c, _)| c == call).expect("a call");
        let original = *original as usize;
        let copy = p.functions.len() as u32;
        let mut turn = Turn(*call, copy);
        match caller {
            None => irwalk::renumber_body(&mut p.main, &mut turn),
            Some(_) => {
                let last = p.functions.last_mut().expect("the caller's copy");
                irwalk::renumber_body(&mut last.body, &mut turn)
            }
        }
        // Slots of its own: what is known of the arguments, and what of the
        // body is needed, is this path's.
        let mut f: Function = full.functions[original].clone();
        irwalk::renumber_body(&mut f.body, own);
        let mut slots = HashMap::new();
        for s in &f.slots {
            let mut info = full.slots[*s as usize].clone();
            info.func = Some(copy);
            slots.insert(*s, p.slots.len() as SlotId);
            p.slots.push(info);
        }
        irwalk::renumber_function(&mut f, &mut Slots(slots));
        p.functions.push(f);
        caller = Some(original);
    }
}

/// Replaces the operands left in a program: those that run become ordinary
/// steps, the others go, but for the sites `own`. In a slice (`widths`: the
/// tuple sizes of the sites) a request becomes the value of its operand, or
/// na.
struct Settle<'a> {
    own: &'a [u32],
    runs: &'a dyn Fn(u32) -> bool,
    widths: Option<&'a [Option<usize>]>,
}

/// What a request gives that is not made.
fn nothing(width: Option<usize>) -> Expr {
    match width {
        Some(n) => Expr::Tuple(vec![Expr::Const(Value::NA); n]),
        None => Expr::Const(Value::NA),
    }
}

impl Renumber for Settle<'_> {
    fn block(&mut self, b: &mut Body) {
        for s in &mut b.stmts {
            for step in std::mem::take(&mut s.prelude) {
                match step {
                    Step::Operand(o) if !self.own.contains(&o.site) => {
                        if (self.runs)(o.site) {
                            s.prelude.extend(o.steps);
                            s.prelude.push(Step::Temp {
                                id: o.temp,
                                expr: o.value,
                            });
                        }
                    }
                    step => s.prelude.push(step),
                }
            }
        }
    }

    fn expression(&mut self, e: &mut Expr) {
        let Some(widths) = self.widths else {
            return;
        };
        match std::mem::replace(e, Expr::Const(Value::Undef)) {
            Expr::Request {
                site,
                symbol,
                timeframe,
                operand,
            } if !self.own.contains(&site) => {
                let value = if (self.runs)(site) {
                    Expr::Temp(operand)
                } else {
                    nothing(widths[site as usize])
                };
                *e = Expr::Skipped {
                    site,
                    symbol,
                    timeframe,
                    value: Box::new(value),
                };
            }
            other => *e = other,
        }
    }
}

/// Replaces the operand a slice is made for: captured at the site `target`;
/// on another call path evaluated only when it runs everywhere. The request
/// itself, which only a whole script still has, gives the operand's value.
///
/// `asked`: the program is for every call path, and the operand stays a step
/// that only the one asked for runs.
struct Own {
    target: Option<u32>,
    runs: bool,
    whole: bool,
    asked: bool,
    width: Option<usize>,
}

impl Renumber for Own {
    fn block(&mut self, b: &mut Body) {
        for s in &mut b.stmts {
            for step in std::mem::take(&mut s.prelude) {
                let Step::Operand(o) = step else {
                    s.prelude.push(step);
                    continue;
                };
                let captured = self.target == Some(o.site);
                if !captured && !self.runs {
                    continue;
                }
                if captured && self.asked {
                    let mut o = o;
                    if self.runs {
                        s.prelude.append(&mut o.steps);
                        s.prelude.push(Step::Temp {
                            id: o.temp,
                            expr: std::mem::replace(&mut o.value, Expr::Temp(o.temp)),
                        });
                    } else if self.whole {
                        s.prelude.push(Step::Temp {
                            id: o.temp,
                            expr: nothing(self.width),
                        });
                    }
                    s.prelude.push(Step::Operand(o));
                    continue;
                }
                s.prelude.extend(o.steps);
                if captured && !self.whole {
                    s.prelude.push(Step::Capture { expr: o.value });
                    continue;
                }
                s.prelude.push(Step::Temp {
                    id: o.temp,
                    expr: o.value,
                });
                if captured {
                    s.prelude.push(Step::Capture {
                        expr: Expr::Temp(o.temp),
                    });
                }
            }
        }
    }

    fn expression(&mut self, e: &mut Expr) {
        if let Expr::Request { site, operand, .. } = &*e {
            *e = if self.target == Some(*site) || self.runs {
                Expr::Temp(*operand)
            } else {
                nothing(self.width)
            };
        }
    }
}

/// A `while` whose condition reads nothing its body writes never ends: the
/// JavaScript engine stops it after half a second (R4). Where nothing in it
/// can fail first, the error is raised as soon as the condition holds.
fn endless(b: &mut Body, facts: &Facts<'_>) {
    for s in &mut b.stmts {
        match &mut s.kind {
            StmtKind::While { test, body } if never_ends(test, body, facts) => {
                let error = Expr::Call {
                    f: |_, _, _| Err(RunError::new(pine_vm::interp::LOOP_TOO_LONG)),
                    site: 0,
                    args: Vec::new(),
                };
                let raise = Stmt {
                    prelude: Vec::new(),
                    kind: StmtKind::Expr(error),
                    line: s.line,
                };
                s.kind = StmtKind::If {
                    test: test.clone(),
                    then: Body { stmts: vec![raise] },
                    otherwise: None,
                };
            }
            StmtKind::While { body, .. } => endless(body, facts),
            StmtKind::If {
                then, otherwise, ..
            } => {
                endless(then, facts);
                if let Some(o) = otherwise {
                    endless(o, facts);
                }
            }
            StmtKind::For(l) => endless(&mut l.body, facts),
            StmtKind::ForIn(l) => endless(&mut l.body, facts),
            _ => {}
        }
    }
}

fn never_ends(test: &Expr, body: &Body, facts: &Facts<'_>) -> bool {
    if facts.fails(test) {
        return false;
    }
    let (mut slots, mut locals, mut plain) = (Vec::new(), Vec::new(), true);
    irwalk::expr(test, &mut |e| match e {
        Expr::Local(l) => locals.push(*l),
        Expr::Read { slot, .. } => slots.push(*slot),
        Expr::Const(_)
        | Expr::Named { .. }
        | Expr::Env(_)
        | Expr::BarState(_)
        | Expr::Series { .. }
        | Expr::Unary { .. }
        | Expr::Binary { .. }
        | Expr::Native { .. }
        | Expr::StrictEq { .. }
        | Expr::Logical { .. }
        | Expr::Cond { .. } => {}
        _ => plain = false,
    });
    let (mut written_slots, mut written_locals) = (Vec::new(), Vec::new());
    targets(body, &mut written_slots, &mut written_locals);
    irwalk::body(body, &mut |e| match e {
        Expr::SetSlot { slot, .. } => written_slots.push(*slot),
        Expr::AssignLocal { local, .. } => written_locals.push(*local),
        Expr::Block(_) => plain = false,
        _ => {}
    });
    // Nothing leaves the loop, and nothing in it fails.
    statements(body, &mut |s| {
        plain &= !matches!(
            s.kind,
            StmtKind::Break
                | StmtKind::Return(_)
                | StmtKind::SetField { .. }
                | StmtKind::InitVarLoop { .. }
                | StmtKind::InitVarThunk { .. }
        );
        irwalk::step_roots(&s.prelude, &mut |e| plain &= !facts.fails(e));
        plain &= !irwalk::own(s).into_iter().any(|e| facts.fails(e));
    });
    plain
        && !slots.iter().any(|s| written_slots.contains(s))
        && !locals.iter().any(|l| written_locals.contains(l))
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
    /// The globals the functions capture, and the slot each has there.
    captured: Vec<SlotId>,
    entry: HashMap<SlotId, SlotId>,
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
            entry: program
                .functions
                .iter()
                .flat_map(|f| &f.captures)
                .filter_map(|(slot, c)| match c {
                    Capture::Global(g) => Some((*slot, *g)),
                    _ => None,
                })
                .collect(),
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
            Step::Record {
                slot, temp, expr, ..
            } => {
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
            let entered: Vec<SlotId> = read
                .iter()
                .filter_map(|s| self.entry.get(s))
                .copied()
                .collect();
            read.extend(entered);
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
