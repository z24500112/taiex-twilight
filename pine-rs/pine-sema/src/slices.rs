// SPDX-License-Identifier: AGPL-3.0-only

//! What runs on the bars of a `request.security()` (M3,
//! `pine-rs/DESIGN-M3.md` §M1.4–§M1.6, §M8.1): a copy of the script cut at
//! the request, without what the operand does not need.
//!
//! The JavaScript engine builds it from the program its first dead-code
//! pass left (`buildLtfSlices`, `removeUnusedPineCode(slice, site)`):
//!
//! - every statement that leads to the request, whatever the conditions around
//!   it, and nothing behind it (`cut.rs`): a program for each chain of calls that
//!   leads there;
//! - of those, what the operand needs, and every *effect* with what it
//!   needs: any call of a user function, a computed history offset, a write
//!   to a collection, a drawing ([`dead::Mode::Slice`]);
//! - the operands of the *other* requests stay in the text (with what they
//!   read) but do not run: such a request gives na, or the value of its
//!   operand when that is candles and literals only (`statelessOnChart`),
//!   or when it writes a collection (it then runs everywhere, the chart
//!   included, §M1.1).
//!
//! Two requests do not run their slice (§M1.4):
//!
//! - an operand in a block or a function that needs nothing of what stands
//!   around it runs alone ([`Compiler::projected`]);
//! - so does the function whose tuple an operand takes apart
//!   ([`Compiler::time_tuple`]).
//!
//! In the program of a call path the functions along it are copies of their
//! own. Calls that lead elsewhere can then go when they cannot fail
//! ([`crate::fallible`]). A request left in one of them that nothing reads
//! still reads its data, but runs only what can fail (`RequestSite::unread`).
//!
//! The chart's program loses the operands. A slice is a program of its own:
//! its slots are numbered again and their history is analysed again.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::{self, ExprKind, Pos};
use pine_vm::ir::{
    Body, Capture, DataKind, Expr, Function, Offset, Operand, Plan, Program, RequestOption,
    RequestPlace, RequestSite, Setting, SliceKind, SlotId, Step, Stmt, StmtKind, TaSource,
    DYNAMIC_HISTORY,
};
use pine_vm::object::POINT;
use pine_vm::{BuiltinSeries, Value};

use crate::cut;
use crate::dead::{self, Mode};
use crate::drawings::draws;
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

/// A marked function that nothing calls and that is not compiled reads
/// variables whose statements stay for it (DESIGN.md §4 T174): refused where
/// one may fail.
pub fn unseen(program: &Program) -> Result<(), CompileError> {
    if program.unseen.is_empty() {
        return Ok(());
    }
    let read = |slot: &SlotId| Expr::Read {
        slot: *slot,
        offset: Offset::Const(0.0),
    };
    let reads: Vec<Expr> = program.unseen.iter().map(read).collect();
    let facts = Facts::of(program);
    let reach = Reach::of(program, None);
    match reach.any(&reads.iter().collect::<Vec<_>>(), Scope::Controls, &|e| {
        facts.fails(e)
    }) {
        true => Err(unsupported(
            "a function nothing calls that reads what may fail",
            Pos::new(1, 1),
        )),
        false => Ok(()),
    }
}

/// Of what requests give, the objects no statement of the script writes into are
/// the same however often it runs (R53).
pub fn settle_objects(program: &mut Program) {
    let (mut types, mut collections) = (HashSet::new(), false);
    for b in std::iter::once(&program.main).chain(program.functions.iter().map(|f| &f.body)) {
        statements(b, &mut |s| {
            if let StmtKind::SetField { udt, .. } = &s.kind {
                types.insert(*udt);
            }
        });
    }
    expressions(program, &mut |e| {
        if let Expr::Call { site, .. } | Expr::Method { site, .. } = e {
            collections |= is_collection_write(&program.sites[*site as usize].name);
        }
    });
    for r in &mut program.requests {
        let written = |held: &pine_vm::ir::Held| {
            held.collections && collections || held.types.iter().any(|t| types.contains(t))
        };
        r.objects = r.objects.take().filter(written);
    }
}

/// [`Program::data`], but for `request.seed()`.
pub fn asks_for_data(program: &Program) -> bool {
    let mut found = false;
    expressions(program, &mut |e| {
        found |= match e {
            Expr::Data { kind, .. } => *kind != DataKind::Footprint,
            // An account in another currency asks for rates.
            Expr::Call { site, args, .. } => {
                let site = &program.sites[*site as usize];
                let currency = site
                    .params
                    .iter()
                    .zip(args)
                    .find(|(p, _)| **p == "currency");
                let none = |e: &Expr| {
                    matches!(e, Expr::Const(Value::Str(s)) | Expr::Named { value: Value::Str(s), .. }
                        if s.as_str() == "NONE")
                };
                &*site.name == "strategy" && currency.is_some_and(|(_, e)| !none(e))
            }
            Expr::Env(i) => pine_std::environment::is_forecast(&program.env[*i as usize]),
            Expr::Request { options, .. } => {
                let currency = |(o, _): &(RequestOption, _)| *o == RequestOption::Currency;
                options.iter().any(currency)
            }
            _ => false,
        };
    });
    found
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
        Pos::new(
            program.requests[site as usize].line,
            program.requests[site as usize].column,
        ),
    )
}

/// An operand and where it stands.
struct Found<'a> {
    /// The function; `None`: the script's body.
    function: Option<usize>,
    /// The statement of that body it is in.
    top: usize,
    /// The conditions and the loops around it, in its function.
    around: Vec<&'a Expr>,
    /// The requests in whose operand it is written.
    within: Vec<u32>,
    operand: &'a Operand,
}

impl<'a> Found<'a> {
    /// The expressions the operand is made of.
    fn roots(&self) -> Vec<&'a Expr> {
        let mut roots = vec![&self.operand.value];
        irwalk::steps(&self.operand.steps, &mut |e| roots.push(e));
        roots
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

/// What decides whether the blocks of a statement run (`control`): of a loop
/// its header, which reads the counter.
fn conditions(s: &Stmt) -> Vec<&Expr> {
    let mut out = irwalk::own(s);
    if let StmtKind::For(l) = &s.kind {
        out.push(&l.read);
    }
    out
}

/// An arm of a `switch` over a value: the local that holds that value, and
/// the statement for what is another one.
fn compared(s: &Stmt) -> Option<(u32, Option<&Stmt>)> {
    let StmtKind::If {
        test: Expr::StrictEq { left, .. },
        otherwise,
        ..
    } = &s.kind
    else {
        return None;
    };
    let Expr::Local(d) = **left else { return None };
    Some((d, otherwise.as_ref().and_then(|o| o.stmts.first())))
}

fn operands(program: &Program) -> Vec<Found<'_>> {
    struct Search<'a> {
        function: Option<usize>,
        around: Vec<&'a Expr>,
        out: Vec<Found<'a>>,
    }
    impl<'a> Search<'a> {
        fn steps(&mut self, steps: &'a [Step], top: usize, within: &[u32]) {
            for p in steps {
                let Step::Operand(operand) = p else { continue };
                let inside = [within, &[operand.site]].concat();
                self.steps(&operand.steps, top, &inside);
                self.out.push(Found {
                    function: self.function,
                    top,
                    around: self.around.clone(),
                    within: within.to_vec(),
                    operand,
                });
            }
        }

        fn body(&mut self, b: &'a Body, top: Option<usize>, iife: bool) {
            for (statement, s) in b.stmts.iter().enumerate() {
                let top = top.unwrap_or(statement);
                self.steps(&s.prelude, top, &[]);
                for b in iifes(s) {
                    self.body(b, Some(top), true);
                }
                let around = self.around.len();
                self.around.extend(conditions(s));
                // Every arm of a `switch` over a value counts for each
                // (`control`); an `if` for its own branches only.
                let mut rest = Some(s);
                while let Some((d, o)) = rest.filter(|_| iife).and_then(compared) {
                    rest = o.filter(|s| compared(s).is_some_and(|(e, _)| e == d));
                    self.around.extend(rest.into_iter().flat_map(irwalk::own));
                }
                for b in irwalk::blocks(s) {
                    self.body(b, Some(top), iife);
                }
                self.around.truncate(around);
            }
        }
    }
    let mut search = Search {
        function: None,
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
    number(program);
    let everywhere = everywhere(program, words)?;
    if let Some(site) = everywhere
        .iter()
        .find(|s| program.requests[**s as usize].tested)
    {
        return Err(refused(
            program,
            *site,
            "in the condition of a loop, evaluated on the chart",
        ));
    }
    // The chart: the operands go, except those that write a collection.
    let mut chart = program.clone();
    let runs = |site: u32| everywhere.contains(&site);
    let mut settle = Settle {
        scope: &|_| false,
        runs: &runs,
        slice: None,
    };
    bodies(&mut chart, &mut |b| irwalk::renumber_body(b, &mut settle));
    let marked = dead::marked(&chart, u32::MAX);
    dead::remove_dead_code(&mut chart, Mode::Chart, &[], &[], &marked);
    let mut limited = Vec::new();
    let (compiled, places) = {
        let found = operands(program);
        let compiler = Compiler {
            program,
            found: &found,
            everywhere: &everywhere,
            options,
            reach: Reach::of(program, Some(words)),
            cuts: RefCell::default(),
            ways: RefCell::default(),
            plans: RefCell::default(),
            directs: RefCell::default(),
            programs: Cell::new(0),
        };
        // The requests the chart makes; others are made on requested bars only.
        let (made, written) = (made(&chart), made(program));
        let mut compiled = Vec::new();
        let mut places = Vec::new();
        for f in &found {
            let site = f.operand.site;
            if !written.contains(&site) {
                continue;
            }
            if options.keep_slices {
                places.push((site, compiler.place(f)?));
            }
            compiler.passed(site)?;
            if compiler.columns(site) {
                limited.push((site, compiler.limited(site, &[], false)?));
                continue;
            }
            let plan = match made.contains(&site) {
                true => compiler.plan(site, &[], false)?,
                false => Plan::Pending,
            };
            let slices = match options.keep_slices {
                true => compiler.kept(f)?,
                false => Vec::new(),
            };
            compiled.push((site, plan, slices, compiler.direct(site)));
        }
        (compiled, places)
    };
    chart.requests = std::mem::take(&mut program.requests);
    for (site, place) in places {
        chart.requests[site as usize].place = place;
    }
    for (site, plan) in limited {
        chart.requests[site as usize].limited = plan;
    }
    for (site, plan, slices, direct) in compiled {
        let request = &mut chart.requests[site as usize];
        request.plan = plan;
        request.slices = slices;
        request.direct = direct;
        request.everywhere = everywhere.contains(&site);
    }
    *program = chart;
    Ok(())
}

/// The sites of one written call have one number (`RequestSite::id`): a
/// function is lowered once per signature of argument types, the JavaScript
/// engine compiles it once.
fn number(program: &mut Program) {
    let key = |r: &RequestSite| (r.file, r.line, r.column, r.instance);
    let keys: Vec<_> = program.requests.iter().map(key).collect();
    for (r, k) in program.requests.iter_mut().zip(&keys) {
        r.id = keys.iter().position(|o| o == k).expect("its own") as u32;
    }
}

/// The requests that the script's body makes, itself or through functions.
fn made(program: &Program) -> HashSet<u32> {
    let mut sites = HashSet::new();
    let mut called = vec![false; program.functions.len()];
    let mut work = vec![&program.main];
    while let Some(b) = work.pop() {
        irwalk::body(b, &mut |e| match e {
            Expr::Request { site, .. } => {
                sites.insert(*site);
            }
            Expr::CallUser { func, .. } => {
                if !std::mem::replace(&mut called[*func as usize], true) {
                    work.push(&program.functions[*func as usize].body);
                }
            }
            _ => {}
        });
    }
    sites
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
        "security",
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
    for s in body {
        if let ast::StmtKind::Enum(e) = &s.kind {
            out.extend(e.members.iter().map(|m| m.name.text.clone()));
        }
    }
    let mut called = HashSet::new();
    walk::expressions(body, &mut |e| match &e.kind {
        // A constant or a value of a namespace; the fields of objects and the
        // functions that are called are found where they stand.
        ExprKind::Member { object, property } if !called.contains(&(e as *const ast::Expr)) => {
            if let ExprKind::Ident { name, .. } = &object.pinets_node().kind {
                if NAMESPACES.contains(&name.as_str()) {
                    out.insert(property.clone());
                }
            }
        }
        ExprKind::Call { callee, args, .. } => {
            let node = callee.pinets_node();
            called.insert(node as *const ast::Expr);
            let own = |name: &str| match body.iter().any(|s| declares(s, name)) {
                true => None,
                false => Some(name.to_string()),
            };
            let of_namespace = match &node.kind {
                ExprKind::Ident { name, .. } => {
                    out.extend(own(name));
                    own(name).is_some()
                }
                // The names of a drawing's method are written too
                // (`l.set_x1({x: 5})`), not those of a method of the script.
                ExprKind::Member { object, property } => match &object.pinets_node().kind {
                    ExprKind::Ident { name, .. } if NAMESPACES.contains(&name.as_str()) => true,
                    _ => property != "new" && own(property).is_some(),
                },
                _ => false,
            };
            if of_namespace {
                let names = args.iter().filter_map(|a| a.name.as_ref());
                out.extend(names.map(|n| n.text.clone()));
            }
        }
        _ => {}
    });
    out
}

/// A function or a method of the script.
fn declares(s: &ast::Stmt, name: &str) -> bool {
    matches!(&s.kind, ast::StmtKind::Function(f) if f.name.text == name)
}

const NAMESPACES: &[&str] = &[
    "adjustment",
    "alert",
    "array",
    "backadjustment",
    "barmerge",
    "barstate",
    "box",
    "chart",
    "color",
    "currency",
    "dayofweek",
    "display",
    "dividends",
    "earnings",
    "extend",
    "font",
    "format",
    "hline",
    "input",
    "label",
    "line",
    "linefill",
    "location",
    "log",
    "map",
    "math",
    "matrix",
    "order",
    "plot",
    "polyline",
    "position",
    "request",
    "scale",
    "session",
    "settlement_as_close",
    "shape",
    "size",
    "splits",
    "str",
    "strategy",
    "syminfo",
    "ta",
    "table",
    "text",
    "ticker",
    "timeframe",
    "xloc",
    "yloc",
];

/// The operands the JavaScript engine evaluates in every context: those that
/// reach a write to a collection (`reaches(writesCollection)`, R40), and with
/// `dynamic_requests = false` those that reach another request, whose symbol
/// and timeframe are found on the chart (`accessesDataset`, §M15).
fn everywhere(program: &Program, words: &HashSet<String>) -> Result<HashSet<u32>, CompileError> {
    let reach = Reach::of(program, Some(words));
    let writes = |e: &Expr| match e {
        Expr::Call { site, .. }
        | Expr::Method {
            site,
            optional: false,
            ..
        } => {
            // `x.v.push(1)`, `a.copy().push(1)`: a receiver that is neither
            // checked nor named is none for `writesCollection`.
            let site = &program.sites[*site as usize];
            !site.id.starts_with(pine_vm::interp::CHAINED) && is_collection_write(&site.name)
        }
        Expr::Request { .. } | Expr::Leftover => program.fixed_requests,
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

/// The written calls that lead from the script's body to a request.
type Path = Vec<u32>;

/// The most programs a script's requests are compiled to: a request nested in
/// others is one more for each way of getting there that it can tell apart.
const PROGRAMS: usize = 4000;

/// Compiles what runs for the requests of a program.
struct Compiler<'a> {
    program: &'a Program,
    found: &'a [Found<'a>],
    everywhere: &'a HashSet<u32>,
    options: Options,
    reach: Reach<'a>,
    /// By site: the chains of calls that lead to it.
    ways: RefCell<HashMap<u32, Rc<Vec<Path>>>>,
    /// By site and call path: what is left of the script for it.
    cuts: RefCell<HashMap<(u32, Path), Rc<Cut>>>,
    /// By site, call path and the requests around it that its program can see.
    /// The last: nothing reads what the request gives.
    plans: RefCell<HashMap<(Target, Around, bool), Rc<Program>>>,
    directs: RefCell<HashMap<u32, Rc<Program>>>,
    programs: Cell<usize>,
}

/// What a request runs, wherever it is asked for from.
enum Cut {
    /// A program of its own, which makes no request: an operand that needs
    /// nothing of what stands around it.
    Alone(Rc<Program>),
    Script {
        /// The script cut at the request, the operands still in it.
        program: Box<Program>,
        /// It makes the other requests left in it (`_stockRequestNeeds` is
        /// null: the operand, or a condition around the request, leads to any
        /// request, its own included; R45).
        nests: bool,
    },
}

/// A request on the way from the chart to the one a program is for, that one
/// included: the written call and the call path it stands on (`_fn3|p5`,
/// `RequestScope.ancestors`).
#[derive(Debug, Clone, PartialEq, Eq, Hash, PartialOrd, Ord)]
struct Target {
    id: u32,
    path: Path,
}

/// Requests around one, sorted.
type Around = Vec<Target>;

/// What the JavaScript engine compiles for a request, by the kind of plan.
type Compiled = Vec<(SliceKind, Program)>;

impl Compiler<'_> {
    /// The program, without its table of requests.
    fn copy(&self) -> Program {
        Program {
            requests: Vec::new(),
            ..self.program.clone()
        }
    }

    fn id(&self, site: u32) -> u32 {
        self.program.requests[site as usize].id
    }

    /// The sites of the same written call.
    fn twins(&self, site: u32) -> Vec<u32> {
        (0..self.program.requests.len() as u32)
            .filter(|s| self.id(*s) == self.id(site))
            .collect()
    }

    fn found(&self, site: u32) -> Option<&Found<'_>> {
        self.found.iter().find(|f| f.operand.site == site)
    }

    /// Candles: no script runs for the request, and none can see its operand.
    fn columns(&self, site: u32) -> bool {
        matches!(self.program.requests[site as usize].plan, Plan::Columns(_))
    }

    /// The operand is evaluated in every context: it writes a collection, or
    /// is of candles and literals only.
    fn runs(&self, site: u32) -> bool {
        self.everywhere.contains(&site) || self.found(site).is_some_and(|f| f.operand.stateless)
    }

    /// The chains of calls that lead to a request.
    fn ways(&self, site: u32) -> Result<Rc<Vec<Path>>, CompileError> {
        if let Some(known) = self.ways.borrow().get(&site) {
            return Ok(Rc::clone(known));
        }
        let ways = match self.found(site).and_then(|f| f.function) {
            None => vec![Vec::new()],
            Some(function) => {
                let mut ways = paths(self.program, function).ok_or_else(|| {
                    refused(self.program, site, "in a function called along many paths")
                })?;
                // `climb`: from the request outwards, the calls as written.
                let order = call_order(self.program);
                ways.sort_by_cached_key(|w| climb(w, &order));
                ways
            }
        };
        let ways = Rc::new(ways);
        self.ways.borrow_mut().insert(site, Rc::clone(&ways));
        Ok(ways)
    }

    fn cut(&self, site: u32, path: &[u32]) -> Result<Rc<Cut>, CompileError> {
        let key = (site, path.to_vec());
        if let Some(known) = self.cuts.borrow().get(&key) {
            return Ok(Rc::clone(known));
        }
        let found = self.found(site).expect("an operand");
        let cut = match self.time_tuple(found)? {
            Some(time) => Cut::Alone(self.alone(time)),
            None => {
                let (out, moved) = self.sliced(site, path)?;
                self.tested(&out, site)?;
                let tested = self.program.requests[site as usize].tested;
                let projected = match tested {
                    true => None,
                    false => self.projected(&out, found, moved)?,
                };
                match projected {
                    Some(projected) => Cut::Alone(self.alone(projected)),
                    None => Cut::Script {
                        nests: self.nests(&out, found)?,
                        program: Box::new(out),
                    },
                }
            }
        };
        let cut = Rc::new(cut);
        self.cuts.borrow_mut().insert(key, Rc::clone(&cut));
        Ok(cut)
    }

    /// The operand of a request in the condition of a `while` stands ahead of
    /// the loop: refused where its slice keeps that loop.
    fn tested(&self, slice: &Program, site: u32) -> Result<(), CompileError> {
        if !self.program.requests[site as usize].tested {
            return Ok(());
        }
        let mut kept = false;
        let mut within = |s: &Stmt| {
            if let StmtKind::While { test, .. } = &s.kind {
                irwalk::expr(test, &mut |e| {
                    kept |=
                        matches!(e, Expr::Request { site: s, .. } if self.id(*s) == self.id(site));
                });
            }
        };
        // Of the functions those that something calls.
        let (mut called, mut next) = (HashSet::new(), vec![&slice.main]);
        while let Some(body) = next.pop() {
            statements(body, &mut within);
            irwalk::body(body, &mut |e| {
                if let Expr::CallUser { func, .. } = e {
                    if called.insert(*func) {
                        next.push(&slice.functions[*func as usize].body);
                    }
                }
            });
        }
        match kept {
            true => Err(refused(
                self.program,
                site,
                "in the condition of a loop that it needs",
            )),
            false => Ok(()),
        }
    }

    fn alone(&self, mut program: Program) -> Rc<Program> {
        self.finish(&mut program);
        Rc::new(program)
    }

    /// The statements of the script that lead to a request along a path,
    /// without what the operand does not need; and whether they are more than
    /// the beginning of the script's body.
    fn sliced(&self, site: u32, path: &[u32]) -> Result<(Program, bool), CompileError> {
        let mut out = self.copy();
        let straight = cut::straighten(&mut out, site, path)?;
        let written: Vec<u32> = straight.copies.iter().map(|(f, _)| *f).collect();
        // An operand that no temporary holds is not found by what clears the
        // slices (§4 T234): all that is ahead of the loop runs.
        if !self.program.requests[site as usize].tested {
            let marked = dead::marked(&out, straight.line);
            dead::remove_dead_code(&mut out, Mode::Slice, &self.twins(site), &written, &marked);
        }
        cut::separate(&mut out, &straight.copies);
        // Nor is an operand taken out that is there twice (§4 T260).
        Ok((out, straight.moved && !straight.twice))
    }

    /// Whether the slice of a request makes the other requests in it.
    fn nests(&self, slice: &Program, found: &Found<'_>) -> Result<bool, CompileError> {
        let site = found.operand.site;
        let mut others = false;
        expressions(
            slice,
            &mut |e| {
                others |= matches!(e, Expr::Request { site: s, .. } if self.id(*s) != self.id(site))
            },
        );
        if !others {
            return Ok(false);
        }
        let mut roots = found.roots();
        roots.extend(&found.around);
        let request = |e: &Expr| matches!(e, Expr::Request { .. } | Expr::Leftover);
        // The JavaScript engine follows names (R40).
        let nests = self.reach.any(&roots, Scope::Controls, &request);
        if nests != self.reach.any(&roots, Scope::Wide, &request) {
            return Err(refused(
                self.program,
                site,
                "of an expression whose locals share their names, beside another request",
            ));
        }
        Ok(nests)
    }

    /// What runs for a request asked for on the bars of `around`, the requests
    /// from the chart's to the innermost. `unread`: nothing reads its value.
    fn plan(&self, site: u32, around: &[Target], unread: bool) -> Result<Plan, CompileError> {
        if self.columns(site) {
            return Ok(self.program.requests[site as usize].plan.clone());
        }
        self.script(site, around, unread)
    }

    /// An object that is evaluated where the request stands is taken for the
    /// named arguments (R49): refused where a field is one's name.
    fn passed(&self, site: u32) -> Result<(), CompileError> {
        let named = self.program.requests[site as usize].named_field;
        match named && self.everywhere.contains(&site) {
            true => Err(self.refused_field(site)),
            false => Ok(()),
        }
    }

    fn refused_field(&self, site: u32) -> CompileError {
        refused(
            self.program,
            site,
            "of an object with a field named like an argument",
        )
    }

    /// [`RequestSite::limited`], where the script has a `calc_bars_count`.
    fn limited(
        &self,
        site: u32,
        around: &[Target],
        unread: bool,
    ) -> Result<Option<Plan>, CompileError> {
        let request = &self.program.requests[site as usize];
        let mut counted = matches!(
            self.program.decl.setting("calc_bars_count"),
            Some(Setting::Num(n)) if *n > 0.0
        );
        expressions(self.program, &mut |e| {
            if let Expr::Request {
                site: s, options, ..
            } = e
            {
                counted |= *s == site && options.iter().any(|(o, _)| *o == RequestOption::Count);
            }
        });
        match request.intrabars.is_some() && counted {
            true => self.script(site, around, unread).map(Some),
            false => Ok(None),
        }
    }

    /// The programs of the script for a request, whatever its operand is.
    fn script(&self, site: u32, around: &[Target], unread: bool) -> Result<Plan, CompileError> {
        let ways = self.ways(site)?;
        let mut programs = Vec::with_capacity(ways.len());
        for path in ways.iter() {
            let cut = self.cut(site, path)?;
            match &*cut {
                // The same whatever leads there.
                Cut::Alone(program) if unread => return Ok(Plan::Run(self.unread(program))),
                Cut::Alone(program) => return Ok(Plan::Run(Rc::clone(program))),
                Cut::Script { program, nests } => {
                    let own = Target {
                        id: self.id(site),
                        path: path.clone(),
                    };
                    let program = self.program(site, own, program, *nests, around, unread)?;
                    programs.push((path.clone().into_boxed_slice(), program));
                }
            }
        }
        let in_function = self.found(site).is_some_and(|f| f.function.is_some());
        Ok(match programs.pop() {
            Some((_, only)) if !in_function => Plan::Run(only),
            last => {
                programs.extend(last);
                Plan::Paths(Rc::new(programs))
            }
        })
    }

    /// The written requests left in what a request runs along a path, and in
    /// what those run that it makes.
    fn meets(
        &self,
        site: u32,
        path: &[u32],
        seen: &mut HashSet<u32>,
        visited: &mut HashSet<(u32, Path)>,
    ) -> Result<(), CompileError> {
        // Candles take no script, but where they do (`limited`).
        let first = visited.is_empty();
        if self.columns(site) && !first || !visited.insert((site, path.to_vec())) {
            return Ok(());
        }
        let cut = self.cut(site, path)?;
        let Cut::Script { program, nests } = &*cut else {
            return Ok(());
        };
        for f in operands(program) {
            seen.insert(self.id(f.operand.site));
        }
        let mut sites = Vec::new();
        expressions(program, &mut |e| match e {
            Expr::Request { site, .. } if !sites.contains(site) => sites.push(*site),
            _ => {}
        });
        for s in sites {
            seen.insert(self.id(s));
            if *nests {
                for path in self.ways(s)?.iter() {
                    self.meets(s, path, seen, visited)?;
                }
            }
        }
        Ok(())
    }

    /// The program of a slice for a request on the bars of those `around` it.
    fn program(
        &self,
        site: u32,
        own: Target,
        slice: &Program,
        nests: bool,
        around: &[Target],
        unread: bool,
    ) -> Result<Rc<Program>, CompileError> {
        // The requests around it that it never meets make no difference.
        let mut seen = HashSet::new();
        self.meets(site, &own.path, &mut seen, &mut HashSet::new())?;
        let mut around: Vec<Target> = around.to_vec();
        around.retain(|a| seen.contains(&a.id));
        let field = |s: &u32| {
            let r = &self.program.requests[*s as usize];
            r.named_field && around.iter().any(|a| a.id == r.id)
        };
        if let Some(s) = (0..self.program.requests.len() as u32).find(field) {
            return Err(self.refused_field(s));
        }
        around.sort_unstable();
        let key = (own.clone(), around.clone(), unread);
        if let Some(known) = self.plans.borrow().get(&key) {
            return Ok(Rc::clone(known));
        }
        self.programs.set(self.programs.get() + 1);
        if self.programs.get() > PROGRAMS {
            return Err(refused(self.program, site, "nested in too many ways"));
        }
        let scope = |s: u32| self.id(s) == own.id || around.iter().any(|a| a.id == self.id(s));
        let runs = |s: u32| self.runs(s);
        let mut out = slice.clone();
        let mut settle = Settle {
            scope: &scope,
            runs: &runs,
            slice: Some((self.program, nests)),
        };
        bodies(&mut out, &mut |b| irwalk::renumber_body(b, &mut settle));
        let mut one = self.specialised(&out, &own, &around);
        if unread {
            uncapture(&mut one);
        }
        self.finish(&mut one);
        around.push(own);
        self.requests_of(&mut one, &around)?;
        let one = Rc::new(one);
        self.plans.borrow_mut().insert(key, Rc::clone(&one));
        Ok(one)
    }

    /// The requests a program makes on its bars, with what they run there.
    fn requests_of(&self, p: &mut Program, around: &[Target]) -> Result<(), CompileError> {
        let mut sites: Vec<u32> = Vec::new();
        let mut find = |p: &Program| {
            expressions(p, &mut |e| match e {
                Expr::Request { site, .. } if !sites.contains(site) => sites.push(*site),
                _ => {}
            })
        };
        find(p);
        if let Some(whole) = &p.forming {
            find(whole);
        }
        if sites.is_empty() {
            return Ok(());
        }
        let row = |site: &u32, unread: bool| -> Result<RequestSite, CompileError> {
            let r = &self.program.requests[*site as usize];
            let direct = self.direct(*site);
            Ok(RequestSite {
                plan: self.plan(*site, around, unread)?,
                slices: Vec::new(),
                place: Default::default(),
                direct: match unread {
                    true => direct.map(|p| self.unread(&p)),
                    false => direct,
                },
                limited: self.limited(*site, around, unread)?,
                everywhere: self.everywhere.contains(site),
                quota: r.quota.clone(),
                intrabars: r.intrabars.clone(),
                unread,
                objects: r.objects.clone(),
                ..*r
            })
        };
        let unread = match self.options.drop_calls {
            true => unread(p),
            false => HashSet::new(),
        };
        let table: Result<Vec<_>, _> = sites.iter().map(|s| row(s, unread.contains(s))).collect();
        let table = table?;
        struct Sites<'a>(&'a [u32]);
        impl Renumber for Sites<'_> {
            fn expression(&mut self, e: &mut Expr) {
                if let Expr::Request { site, .. } = e {
                    let at = self.0.iter().position(|s| s == site);
                    *site = at.expect("a site of the table") as u32;
                }
            }
        }
        let mut sites = Sites(&sites);
        if let Some(whole) = &mut p.forming {
            whole.requests = sites
                .0
                .iter()
                .map(|s| row(s, false))
                .collect::<Result<_, _>>()?;
            bodies(whole, &mut |b| irwalk::renumber_body(b, &mut sites));
        }
        bodies(p, &mut |b| irwalk::renumber_body(b, &mut sites));
        p.requests = table;
        Ok(())
    }

    /// What the JavaScript engine compiles first for a request: along the first
    /// of the paths, before the calls that cannot fail are left out. An operand
    /// it is written in counts as evaluated.
    fn kept(&self, found: &Found<'_>) -> Result<Compiled, CompileError> {
        let site = found.operand.site;
        let mut slices = Vec::new();
        if let Some(time) = self.time_tuple(found)? {
            slices.push((SliceKind::Time, time));
        }
        let ways = self.ways(site)?;
        let Some(path) = ways.first() else {
            return Ok(slices);
        };
        let (mut out, moved) = self.sliced(site, path)?;
        if let Some(projected) = self.projected(&out, found, moved)? {
            slices.push((SliceKind::Projected, projected));
            return Ok(slices);
        }
        let own = Target {
            id: self.id(site),
            path: path.clone(),
        };
        let mut ids: Vec<u32> = found.within.iter().map(|s| self.id(*s)).collect();
        ids.extend(self.through(path));
        let scope = |s: u32| self.id(s) == own.id || ids.contains(&self.id(s));
        let runs = |s: u32| self.runs(s);
        let mut settle = Settle {
            scope: &scope,
            runs: &runs,
            slice: Some((self.program, false)),
        };
        bodies(&mut out, &mut |b| irwalk::renumber_body(b, &mut settle));
        let mut active = ids.clone();
        active.push(own.id);
        let mut pass = Own {
            compiler: self,
            scope: &scope,
            active: &active,
            captured: Some(own.id),
        };
        bodies(&mut out, &mut |b| irwalk::renumber_body(b, &mut pass));
        compact(&mut out);
        slices.push((SliceKind::Slice, out));
        Ok(slices)
    }

    fn place(&self, found: &Found<'_>) -> Result<RequestPlace, CompileError> {
        let ways = self.ways(found.operand.site)?;
        let first = ways.first().map_or(&[][..], |w| w);
        Ok(RequestPlace {
            within: found.within.clone(),
            through: self.through(first),
            way: climb(first, &call_order(self.program)),
        })
    }

    /// The requests whose operand makes a call of a path.
    fn through(&self, path: &[u32]) -> Vec<u32> {
        let makes = |f: &&Found<'_>| {
            let calls = |e: &Expr| matches!(e, Expr::CallUser { call, .. } if path.contains(call));
            f.roots().iter().any(|r| {
                let mut found = false;
                irwalk::expr(r, &mut |e| found |= calls(e));
                found
            })
        };
        let written = made(self.program);
        let sites = self.found.iter().filter(makes).map(|f| f.operand.site);
        let sites = sites.filter(|s| written.contains(s));
        sites.map(|s| self.id(s)).collect()
    }

    /// What is left of a program that makes no request where nothing reads what
    /// it captures.
    fn unread(&self, program: &Program) -> Rc<Program> {
        let mut p = program.clone();
        uncapture(&mut p);
        self.finish(&mut p);
        Rc::new(p)
    }

    /// The operand without the script (a stateless one).
    fn direct(&self, site: u32) -> Option<Rc<Program>> {
        let o = self.found(site)?.operand;
        if !o.stateless || self.columns(site) {
            return None;
        }
        let mut directs = self.directs.borrow_mut();
        let direct = directs
            .entry(site)
            .or_insert_with(|| Rc::new(self.only(self.copy(), &o.steps, &o.value)));
        Some(Rc::clone(direct))
    }

    /// Leaves out what cannot fail and nothing needs, and numbers the rest.
    fn finish(&self, out: &mut Program) {
        /// What a run on requested bars plots goes nowhere, and the functions
        /// that make or change a drawing give `null` there (§M2.6; the `Me`
        /// decorator of the bundle).
        struct Mute<'a>(&'a [pine_vm::ir::CallSite]);
        impl Renumber for Mute<'_> {
            fn expression(&mut self, e: &mut Expr) {
                if let Expr::Call { f, site, .. } = e {
                    let name = &self.0[*site as usize].name;
                    if is_output(name) {
                        *f = |_, _, _| Ok(Value::Undef);
                    } else if draws(name) {
                        *f = |_, _, _| Ok(Value::Null);
                    }
                }
            }
        }
        let sites = std::mem::take(&mut out.sites);
        let mut mute = Mute(&sites);
        bodies(out, &mut |b| irwalk::renumber_body(b, &mut mute));
        out.sites = sites;
        let mut skips = false;
        expressions(out, &mut |e| skips |= matches!(e, Expr::Skipped { .. }));
        if skips && self.options.drop_calls {
            let mut whole = out.clone();
            compact(&mut whole);
            out.forming = Some(Box::new(whole));
        }
        if self.options.drop_calls {
            // Dropping a call can leave a value without a reader that only it
            // had, and with it another call; so can a result nobody reads.
            loop {
                let before = out.clone();
                let facts = Facts::of(&before);
                dead::drop_infallible(out, &|e| facts.fails(e) || writes(e));
                if !discard_results(out) {
                    break;
                }
            }
        }
        compact(out);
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
    ///
    /// `moved`: the slice is more than the beginning of the script's body, and
    /// has the operand once.
    fn projected(
        &self,
        slice: &Program,
        found: &Found<'_>,
        moved: bool,
    ) -> Result<Option<Program>, CompileError> {
        if !moved {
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
        let Some(tuple @ Expr::ToTuple { value, arity, .. }) = definition(source) else {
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
                Expr::New { .. } | Expr::Request { .. } | Expr::Data { .. } => false,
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
        || crate::strategy::is_getter(name)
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
                    name.starts_with("syminfo.")
                        || name.starts_with("timeframe.")
                        || name == pine_std::environment::NOW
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
                | Expr::Data { .. }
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
/// The calls of a path by where they are written, from the last to the first.
fn climb(path: &[u32], order: &HashMap<u32, usize>) -> Vec<usize> {
    path.iter().rev().map(|c| order[c]).collect()
}

/// The place of each user call in the order the script writes them: a
/// function's stand where it is declared.
fn call_order(p: &Program) -> HashMap<u32, usize> {
    let mut places: Vec<(u32, Vec<u32>)> = Vec::new();
    for s in &p.main.stmts {
        let mut calls = Vec::new();
        irwalk::stmt(s, &mut |e| {
            if let Expr::CallUser { call, .. } = e {
                calls.push(*call);
            }
        });
        places.push((s.line, calls));
    }
    for f in &p.functions {
        let calls = written_calls(&f.body).into_iter().map(|(c, _)| c);
        places.push((f.written.0, calls.collect()));
    }
    places.sort_by_key(|(line, _)| *line);
    let calls = places.into_iter().flat_map(|(_, calls)| calls);
    calls.zip(0..).collect()
}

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

impl Compiler<'_> {
    /// The program of a slice for one way to its request: the operand is
    /// captured on the call path of `own`, those of the requests around it are
    /// evaluated on theirs. The functions along a path are copies of their own,
    /// with slots of their own: what is known of the arguments, and what of the
    /// body is needed, is that path's.
    fn specialised(&self, full: &Program, own: &Target, around: &[Target]) -> Program {
        let mut targets: Vec<&Target> = around.iter().collect();
        targets.push(own);
        let scope = |s: u32| targets.iter().any(|t| t.id == self.id(s));
        // The operands in the code that runs on a path; `None`: on no path.
        let settled = |body: &mut Body, path: Option<&[u32]>| {
            let here = |t: &&&Target| path.is_some_and(|p| t.path == p);
            let active: Vec<u32> = targets.iter().filter(here).map(|t| t.id).collect();
            let mut pass = Own {
                compiler: self,
                scope: &scope,
                active: &active,
                captured: active.contains(&own.id).then_some(own.id),
            };
            irwalk::renumber_body(body, &mut pass);
        };
        let mut p = full.clone();
        settled(&mut p.main, Some(&[]));
        for f in &mut p.functions {
            settled(&mut f.body, None);
        }
        let paths: Vec<&[u32]> = targets.iter().map(|t| &t.path[..]).collect();
        along(&mut p, full, &paths, 0, None, &|body, path| {
            settled(body, Some(path))
        });
        p
    }
}

/// Makes the calls of some paths run copies of their functions: `settled` gets
/// the body of each with the path to it. `caller`: the function the paths have
/// come to after `depth` calls and its copy; `None`: the script's body.
fn along(
    p: &mut Program,
    full: &Program,
    paths: &[&[u32]],
    depth: usize,
    caller: Option<(usize, usize)>,
    settled: &dyn Fn(&mut Body, &[u32]),
) {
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
    let calls = written_calls(caller.map_or(&full.main, |(f, _)| &full.functions[f].body));
    let mut next: Vec<u32> = Vec::new();
    for path in paths {
        match path.get(depth) {
            Some(call) if !next.contains(call) => next.push(*call),
            _ => {}
        }
    }
    for call in next {
        let on = |p: &&&[u32]| p.get(depth) == Some(&call);
        let rest: Vec<&[u32]> = paths.iter().filter(on).copied().collect();
        // The slice may have lost the way to a request around it.
        let Some((_, original)) = calls.iter().find(|(c, _)| *c == call) else {
            continue;
        };
        let (original, copy) = (*original as usize, p.functions.len());
        let body = match caller {
            None => &mut p.main,
            Some((_, copy)) => &mut p.functions[copy].body,
        };
        irwalk::renumber_body(body, &mut Turn(call, copy as u32));
        let mut f: Function = full.functions[original].clone();
        settled(&mut f.body, &rest[0][..=depth]);
        let mut slots = HashMap::new();
        for s in &f.slots {
            let mut info = full.slots[*s as usize].clone();
            info.func = Some(copy as u32);
            slots.insert(*s, p.slots.len() as SlotId);
            p.slots.push(info);
        }
        irwalk::renumber_function(&mut f, &mut Slots(slots));
        p.functions.push(f);
        along(p, full, &rest, depth + 1, Some((original, copy)), settled);
    }
}

/// Replaces the operands and the requests that are not of the `scope` (the
/// request a slice is for and those around it): an operand that runs
/// everywhere becomes ordinary steps, any other goes. On the chart that is
/// all; in a slice (its program, and whether it nests) a request is made, or
/// becomes the value of its operand, or na.
struct Settle<'a> {
    scope: &'a dyn Fn(u32) -> bool,
    runs: &'a dyn Fn(u32) -> bool,
    slice: Option<(&'a Program, bool)>,
}

/// The value of its operand as what a request gives.
fn operand_of(request: &RequestSite, temp: u32) -> Expr {
    match (request.object, &request.intrabars) {
        (None, _) => Expr::Temp(temp),
        (Some(site), None) => Expr::Call {
            f: pine_std::core::unmade_request,
            site,
            args: vec![Expr::Temp(temp)],
        },
        (Some(site), Some(_)) => intrabar(site, Expr::Temp(temp)),
    }
}

/// The value of an operand in the arrays of `request.security_lower_tf()`.
fn intrabar(site: u32, value: Expr) -> Expr {
    Expr::Call {
        f: pine_std::core::intrabar,
        site,
        args: vec![value],
    }
}

/// What a request gives that is not made, nor its operand evaluated.
fn nothing(request: &RequestSite) -> Expr {
    match (request.object, &request.intrabars, request.width) {
        (Some(site), Some(_), _) => intrabar(site, Expr::Const(Value::NA)),
        (_, _, Some(n)) => Expr::Tuple(vec![Expr::Const(Value::NA); n]),
        (_, _, None) => Expr::Const(Value::NA),
    }
}

impl Settle<'_> {
    fn steps(&self, steps: Vec<Step>, out: &mut Vec<Step>) {
        for step in steps {
            match step {
                Step::Operand(mut o) if (self.scope)(o.site) => {
                    let mut inside = Vec::with_capacity(o.steps.len());
                    self.steps(std::mem::take(&mut o.steps), &mut inside);
                    o.steps = inside;
                    out.push(Step::Operand(o));
                }
                Step::Operand(o) => {
                    if (self.runs)(o.site) {
                        self.steps(o.steps, out);
                        out.push(Step::Temp {
                            id: o.temp,
                            expr: o.value,
                        });
                    }
                }
                step => out.push(step),
            }
        }
    }
}

impl Renumber for Settle<'_> {
    fn block(&mut self, b: &mut Body) {
        for s in &mut b.stmts {
            let steps = std::mem::take(&mut s.prelude);
            self.steps(steps, &mut s.prelude);
        }
    }

    fn expression(&mut self, e: &mut Expr) {
        let Some((program, false)) = self.slice else {
            return;
        };
        match std::mem::replace(e, Expr::Const(Value::Undef)) {
            Expr::Request {
                site,
                symbol,
                timeframe,
                operand,
                ..
            } if !(self.scope)(site) => {
                let request = &program.requests[site as usize];
                let value = match (self.runs)(site) {
                    true => operand_of(request, operand),
                    false => nothing(request),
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

/// Replaces the operands of the `scope`: `captured` is captured, the others of
/// `active` are evaluated; the rest only when they run everywhere. The requests
/// themselves give their operand's value.
struct Own<'a> {
    compiler: &'a Compiler<'a>,
    scope: &'a dyn Fn(u32) -> bool,
    active: &'a [u32],
    captured: Option<u32>,
}

impl Own<'_> {
    fn evaluated(&self, site: u32) -> bool {
        let id = self.compiler.id(site);
        self.captured == Some(id) || self.compiler.runs(site) || self.active.contains(&id)
    }

    fn steps(&self, steps: Vec<Step>, out: &mut Vec<Step>) {
        for step in steps {
            let mut o = match step {
                Step::Operand(o) if (self.scope)(o.site) => o,
                step => {
                    out.push(step);
                    continue;
                }
            };
            if !self.evaluated(o.site) {
                continue;
            }
            self.steps(std::mem::take(&mut o.steps), out);
            let captured = self.captured == Some(self.compiler.id(o.site));
            out.push(Step::Temp {
                id: o.temp,
                expr: o.value,
            });
            if captured {
                out.push(Step::Capture {
                    expr: Expr::Temp(o.temp),
                });
            }
        }
    }
}

impl Renumber for Own<'_> {
    fn block(&mut self, b: &mut Body) {
        for s in &mut b.stmts {
            let steps = std::mem::take(&mut s.prelude);
            self.steps(steps, &mut s.prelude);
        }
    }

    fn expression(&mut self, e: &mut Expr) {
        let Expr::Request { site, operand, .. } = &*e else {
            return;
        };
        if (self.scope)(*site) {
            let request = &self.compiler.program.requests[*site as usize];
            *e = match self.evaluated(*site) {
                true => operand_of(request, *operand),
                false => nothing(request),
            };
        }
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
///
/// The JavaScript engine follows names (R40, R51). A name stands for every
/// declaration of a variable called so, whatever block or function it is in:
/// the transformer leaves the declarations as they were written in the tree.
/// And any identifier is such a name: a parameter, a variable a function
/// declares, a field of a type, the `sma` of `ta.sma`.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Scope {
    /// Through the values of the variables and the bodies of the functions
    /// (`reachesCall` over `definitions`).
    Values,
    /// The same, with all names the generated text may have, a value captured
    /// for its history for every one (they are called `$stock_history_0`, `_1`,
    /// … in each function), and the bounds of a loop for those of every loop.
    /// At least everything `reachesCall` follows.
    Names,
    /// Through the values, and the conditions under which a variable is
    /// assigned (`controlled`).
    Controls,
    /// Both: at least everything the JavaScript engine follows.
    Wide,
}

impl Scope {
    fn wide(self) -> bool {
        matches!(self, Scope::Names | Scope::Wide)
    }

    fn controls(self) -> bool {
        matches!(self, Scope::Controls | Scope::Wide)
    }
}

/// What is assigned where a variable is declared, by its Pine name.
#[derive(Default)]
struct Named<'a> {
    values: Vec<&'a Expr>,
    controls: Vec<&'a Expr>,
}

/// What a program assigns, by variable.
struct Reach<'a> {
    program: &'a Program,
    slots: Vec<Vec<&'a Expr>>,
    /// The conditions around those assignments; for the rules of requests
    /// also what is written into the object or the collection it holds.
    controls: Vec<Vec<&'a Expr>>,
    locals: Vec<Vec<&'a Expr>>,
    temps: HashMap<u32, Vec<&'a Expr>>,
    named: HashMap<&'a str, Named<'a>>,
    /// The names the generated text has besides those of variables ([`words`]).
    words: HashSet<&'a str>,
    /// The declarations of variables go by their names.
    declared: bool,
    /// The globals the functions capture for their history, and the slot each
    /// has there. The values are called `$stock_history_0`, `_1`, … in every
    /// function, but for `bar_index` (`$stock_bar_index`; R40).
    captured: Vec<SlotId>,
    entry: HashMap<SlotId, SlotId>,
    /// Those that are the only one of a function: `$stock_history_0` of each.
    alone: HashSet<SlotId>,
    /// The bounds of the `for` loops: `__for_read` and `__for_step` in every
    /// one of them.
    bounds: Vec<&'a Expr>,
}

impl<'a> Reach<'a> {
    /// `words`: what the generated text is called by ([`words`]); `None`: only
    /// JavaScript locals and parameters go by their names.
    fn of(program: &'a Program, words: Option<&'a HashSet<String>>) -> Reach<'a> {
        let mut r = Reach {
            program,
            slots: vec![Vec::new(); program.slots.len()],
            controls: vec![Vec::new(); program.slots.len()],
            locals: vec![Vec::new(); program.locals as usize],
            temps: HashMap::new(),
            alone: program
                .functions
                .iter()
                .filter(|f| f.captures.len() == 1)
                .filter_map(|f| match f.captures[0] {
                    (_, Capture::Global(g)) => Some(g),
                    _ => None,
                })
                .collect(),
            named: HashMap::new(),
            words: words.into_iter().flatten().map(String::as_str).collect(),
            declared: words.is_some(),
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
            bounds: Vec::new(),
        };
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

    /// A declaration, or an assignment to a JavaScript local.
    fn name(&mut self, name: &'a str, values: &[&'a Expr], controls: &[&'a Expr]) {
        if !name.is_empty() {
            let named = self.named.entry(name).or_default();
            named.values.extend(values);
            named.controls.extend(controls);
        }
    }

    fn local(&mut self, local: u32, values: &[&'a Expr], controls: &[&'a Expr]) {
        self.locals[local as usize].extend(values);
        let program = self.program;
        self.name(&program.local_names[local as usize], values, controls);
    }

    fn body(&mut self, b: &'a Body, around: &mut Vec<&'a Expr>) {
        let program = self.program;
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
                | StmtKind::InitVarThunk { slot, value } => {
                    self.slot(*slot, Some(value), around);
                    if self.declared {
                        self.name(plain(&program.slots[*slot as usize].name), &[value], around);
                    }
                }
                StmtKind::Set { slot, value } => self.slot(*slot, Some(value), around),
                StmtKind::Destroy { slot } => self.slot(*slot, None, around),
                StmtKind::SetLocal { local, value } => self.local(*local, &[value], around),
                StmtKind::For(l) => {
                    let bounds: Vec<&Expr> = [&l.to].into_iter().chain(&l.step).collect();
                    let controls = [&bounds[..], around].concat();
                    self.local(l.counter, &[&l.from], &controls);
                    self.bounds.extend(bounds);
                }
                // Their declaration has no value (`for (const x of a)`), so
                // only `controlled` leads to what they are taken from.
                // Not even that for `for (const [i, x] of $.entries(a))`: a
                // pattern has no name.
                StmtKind::ForIn(l) if l.index.is_some() => {}
                StmtKind::ForIn(l) => {
                    let controls = [&[&l.iterable][..], around].concat();
                    self.local(l.value, &[], &controls);
                }
                StmtKind::SetField {
                    object,
                    value,
                    into,
                    ..
                } => {
                    self.inside(object, value, around);
                    if let Some(local) = into {
                        self.local(*local, &[object, value], around);
                    }
                }
                _ => {}
            }
            let depth = around.len();
            around.extend(conditions(s));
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
    /// `pine-request-rules.ts`), where it counts with its conditions (R37); for
    /// what an operand needs it is none.
    fn inside(&mut self, target: &'a Expr, value: &'a Expr, around: &[&'a Expr]) {
        if self.declared {
            return;
        }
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
                Expr::AssignLocal { local, value } => self.local(*local, &[value], around),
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
        let program = self.program;
        let mut work: Vec<&'a Expr> = roots.to_vec();
        let mut slots = vec![false; self.slots.len()];
        let mut locals = vec![false; self.locals.len()];
        let mut temps = HashSet::new();
        let mut functions = vec![false; program.functions.len()];
        let mut bounded = !scope.wide();
        let mut seen: HashSet<&str> = HashSet::new();
        let mut names: Vec<&'a str> = Vec::new();
        if scope.wide() {
            names.extend(self.words.iter().copied());
        }
        while let Some(root) = work.pop() {
            // A function or an IIFE may hold a loop.
            let mut loops = false;
            let mut found = false;
            let mut read: Vec<SlotId> = Vec::new();
            let mut used: Vec<u32> = Vec::new();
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
                    Expr::Local(l) | Expr::AssignLocal { local: l, .. } => used.push(*l),
                    Expr::Ta { site, args, .. } => {
                        names.push(member(&program.sites[*site as usize].name));
                        for a in args {
                            if let TaSource::Slot(slot) | TaSource::Record { slot, .. } = &a.source
                            {
                                read.push(*slot);
                            }
                        }
                    }
                    Expr::Call { site, .. }
                    | Expr::Data { site, .. }
                    | Expr::Method { site, .. } => {
                        names.push(member(&program.sites[*site as usize].name));
                    }
                    // No type is written for a point: the one field.
                    Expr::Field { udt, field, .. } if *udt == POINT => {
                        names.push(&program.types[*udt as usize].names[*field as usize]);
                    }
                    Expr::New { udt, .. } | Expr::Field { udt, .. } => {
                        names.extend(program.types[*udt as usize].names.iter().map(|n| &**n));
                    }
                    Expr::Block(b) => {
                        loops = true;
                        targets(b, &mut read, &mut used, &mut names);
                    }
                    Expr::CallUser { func, .. } => {
                        loops = true;
                        if !std::mem::replace(&mut functions[*func as usize], true) {
                            let f = &program.functions[*func as usize];
                            read.extend(f.captures.iter().map(|(slot, _)| *slot));
                            // Its parameters and the variables it assigns.
                            let mut assigned = Vec::new();
                            targets(&f.body, &mut assigned, &mut used, &mut names);
                            names.extend(
                                assigned
                                    .iter()
                                    .map(|s| plain(&program.slots[*s as usize].name)),
                            );
                            read.extend(assigned);
                            let given = f.params.iter().filter_map(|p| {
                                program.parameter_names.iter().find(|(slot, _)| slot == p)
                            });
                            names.extend(given.map(|(_, name)| &**name));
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
            for i in 0..read.len() {
                let of = self.program.slots[read[i] as usize].func;
                let captures = of.map_or(&[][..], |f| &self.program.functions[f as usize].captures);
                let own = captures.iter().find(|(slot, _)| *slot == read[i]);
                // `$stock_bar_index` leads nowhere.
                if own.is_none_or(|(_, c)| matches!(c, Capture::BarIndex)) {
                    continue;
                }
                read.extend(self.entry.get(&read[i]));
                // The names of the text: surely those of the other functions
                // with one such value, maybe any.
                if scope.wide() {
                    read.extend(&self.captured);
                } else if self.declared && captures.len() == 1 {
                    read.extend(&self.alone);
                }
            }
            for slot in read {
                if std::mem::replace(&mut slots[slot as usize], true) {
                    continue;
                }
                work.extend(&self.slots[slot as usize]);
                if scope.controls() {
                    work.extend(&self.controls[slot as usize]);
                }
                // A parameter stands in the text by its name (`request.param(x,
                // …)` in `f(x)`).
                let parameters = program.parameter_names.iter();
                names.extend(
                    parameters
                        .filter(|(s, _)| *s == slot)
                        .map(|(_, name)| &**name),
                );
            }
            for l in used {
                if !std::mem::replace(&mut locals[l as usize], true) {
                    work.extend(&self.locals[l as usize]);
                    names.push(&program.local_names[l as usize]);
                }
            }
            for name in names.drain(..) {
                // One name for the engine's own namespaces and a variable: the
                // variable is called otherwise in the text.
                if !scope.wide() && self.words.contains(name) || !seen.insert(name) {
                    continue;
                }
                if let Some(named) = self.named.get(name) {
                    work.extend(&named.values);
                    if scope.controls() {
                        work.extend(&named.controls);
                    }
                }
            }
        }
        false
    }
}

/// The Pine name of a variable (`glb1_x`, `if2_x`).
fn plain(slot: &str) -> &str {
    let prefix = slot.find('_').unwrap_or(0);
    let (scope, name) = slot.split_at(prefix);
    let digits = scope.trim_end_matches(|c: char| c.is_ascii_digit());
    match digits.len() < scope.len() && digits.bytes().all(|b| b.is_ascii_lowercase()) {
        true => &name[1..],
        false => "",
    }
}

/// `sma` of `ta.sma`.
fn member(name: &str) -> &str {
    name.rsplit_once('.').map_or("", |(_, m)| m)
}

/// The variables the statements of a block write, nested ones included: the
/// text names them (`$.set($.let.glb1_x, …)` in an IIFE). `tuples`: the names
/// tuple declarations write.
fn targets<'a>(
    b: &'a Body,
    slots: &mut Vec<SlotId>,
    locals: &mut Vec<u32>,
    tuples: &mut Vec<&'a str>,
) {
    for s in &b.stmts {
        match &s.kind {
            StmtKind::Init { slot, value } => {
                slots.push(*slot);
                if let Expr::ToTuple { names, .. } = value {
                    tuples.extend(names.iter().map(|n| &**n));
                }
            }
            StmtKind::InitVar { slot, .. }
            | StmtKind::InitVarLoop { slot, .. }
            | StmtKind::InitVarThunk { slot, .. }
            | StmtKind::Set { slot, .. }
            | StmtKind::Destroy { slot } => slots.push(*slot),
            StmtKind::SetLocal { local, .. }
            | StmtKind::SetField {
                into: Some(local), ..
            } => locals.push(*local),
            StmtKind::For(l) => locals.push(l.counter),
            StmtKind::ForIn(l) => locals.extend(l.index.iter().chain([&l.value])),
            _ => {}
        }
        for b in irwalk::blocks(s) {
            targets(b, slots, locals, tuples);
        }
    }
}

// ---------------------------------------------------------------------
// The slice's own numbering.

/// The temporaries that something reads.
fn temps_read(p: &Program) -> HashSet<u32> {
    let mut read = HashSet::new();
    expressions(p, &mut |e| {
        if let Expr::Temp(t) = e {
            read.insert(*t);
        }
    });
    read
}

/// How often an expression of a kind (`of`: which one) stands where nothing
/// reads its value: a temporary, a statement, a variable nobody reads.
/// Subtracted from how often it stands anywhere: nothing left, never read.
fn unread_ones(p: &Program, of: &dyn Fn(&Expr) -> Option<u32>) -> HashSet<u32> {
    let mut left: HashMap<u32, i64> = HashMap::new();
    expressions(p, &mut |e| {
        if let Some(k) = of(e) {
            *left.entry(k).or_default() += 1;
        }
    });
    if left.is_empty() {
        return HashSet::new();
    }
    let (temps, slots) = (temps_read(p), history(p));
    let mut seen = |s: &Stmt| {
        let steps = s.prelude.iter().filter_map(|step| match step {
            Step::Temp { id, expr } if !temps.contains(id) => Some(expr),
            _ => None,
        });
        let own = match &s.kind {
            StmtKind::Expr(e) => Some(e),
            StmtKind::Init { slot, value }
            | StmtKind::InitVar { slot, value }
            | StmtKind::Set { slot, value }
                if !slots.contains_key(slot) =>
            {
                Some(value)
            }
            _ => None,
        };
        for k in steps.chain(own).filter_map(of) {
            *left.entry(k).or_default() -= 1;
        }
    };
    statements(&p.main, &mut seen);
    for f in &p.functions {
        statements(&f.body, &mut seen);
    }
    let none = left.into_iter().filter(|(_, n)| *n == 0);
    none.map(|(k, _)| k).collect()
}

/// The requests whose value nothing reads.
fn unread(p: &Program) -> HashSet<u32> {
    unread_ones(p, &|e| match e {
        Expr::Request { site, .. } => Some(*site),
        _ => None,
    })
}

/// Lets the functions whose results nothing reads return none: what they
/// would have is evaluated for its errors alone. Whether there were any.
fn discard_results(p: &mut Program) -> bool {
    fn body(b: &mut Body) -> bool {
        let mut changed = false;
        for mut s in std::mem::take(&mut b.stmts) {
            match &mut s.kind {
                StmtKind::Return(Expr::Const(Value::Undef)) => {}
                StmtKind::Return(value) => {
                    let value = std::mem::replace(value, Expr::Const(Value::Undef));
                    b.stmts.push(Stmt {
                        prelude: std::mem::take(&mut s.prelude),
                        kind: StmtKind::Expr(value),
                        line: s.line,
                    });
                    changed = true;
                }
                StmtKind::If {
                    then, otherwise, ..
                } => {
                    changed |= body(then);
                    changed |= otherwise.as_mut().is_some_and(body);
                }
                StmtKind::For(l) => changed |= body(&mut l.body),
                StmtKind::ForIn(l) => changed |= body(&mut l.body),
                StmtKind::While { body: b, .. } => changed |= body(b),
                _ => {}
            }
            b.stmts.push(s);
        }
        changed
    }
    /// `[a, b] = f()` that nothing reads: the call alone.
    fn untuple(b: &mut Body, read: &HashMap<SlotId, u32>) {
        for s in &mut b.stmts {
            match &mut s.kind {
                StmtKind::Init { slot, value } if !read.contains_key(slot) => {
                    if let Expr::ToTuple { value: tuple, .. } = value {
                        if matches!(**tuple, Expr::CallUser { .. }) {
                            *value = std::mem::replace(&mut **tuple, Expr::Const(Value::Undef));
                        }
                    }
                }
                StmtKind::If {
                    then, otherwise, ..
                } => {
                    untuple(then, read);
                    if let Some(o) = otherwise {
                        untuple(o, read);
                    }
                }
                StmtKind::For(l) => untuple(&mut l.body, read),
                StmtKind::ForIn(l) => untuple(&mut l.body, read),
                StmtKind::While { body, .. } => untuple(body, read),
                _ => {}
            }
        }
    }
    let read = history(p);
    bodies(p, &mut |b| untuple(b, &read));
    let unread = unread_ones(p, &|e| match e {
        Expr::CallUser { func, .. } => Some(*func),
        _ => None,
    });
    let mut changed = false;
    for f in unread {
        changed |= body(&mut p.functions[f as usize].body);
    }
    changed
}

/// The value a program captures is evaluated for its errors alone.
fn uncapture(p: &mut Program) {
    fn body(b: &mut Body, temps: &mut u32) {
        for s in &mut b.stmts {
            for step in &mut s.prelude {
                if let Step::Capture { expr } = step {
                    let expr = std::mem::replace(expr, Expr::Const(Value::Undef));
                    *step = Step::Temp { id: *temps, expr };
                    *temps += 1;
                }
            }
            match &mut s.kind {
                StmtKind::If {
                    then, otherwise, ..
                } => {
                    body(then, temps);
                    if let Some(o) = otherwise {
                        body(o, temps);
                    }
                }
                StmtKind::For(l) => body(&mut l.body, temps),
                StmtKind::ForIn(l) => body(&mut l.body, temps),
                StmtKind::While { body: b, .. } => body(b, temps),
                _ => {}
            }
        }
    }
    let mut temps = p.temps;
    bodies(p, &mut |b| body(b, &mut temps));
    p.temps = temps;
}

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
    // The value a call hands to a function that reads its history: the global is
    // read though no expression names it.
    for (_, capture) in p.functions.iter().flat_map(|f| &f.captures) {
        if let Capture::Global(slot) = capture {
            out.entry(*slot).or_insert(0);
        }
    }
    out
}
