// SPDX-License-Identifier: AGPL-3.0-only

//! The calls of user functions in a slice that do on every bar what another
//! call did just before (DESIGN.md §2.12.3): scripts ask for the same average or
//! the same state in several places, and a request's slice runs them all, bar
//! by bar. The later call takes the value of the earlier one.
//!
//! A call path is a state of its own (`$.call`, §1.6): its variables, its
//! records, its `ta.*`. Two paths of one function give the same values when
//! both are called once on every bar from the first and get the same
//! arguments and the same outer variables each time: what a function does
//! follows from these, its state and the bar. That is proved by numbering the
//! values: the walk below follows the script as it runs on a bar, into every
//! function called on each, and gives equal numbers only to expressions that
//! are equal on every bar.
//!
//! What is not proved is called as before:
//!
//! - a call in a branch, a loop, a lazy operand, the start of a `var`, or
//!   behind a `return` that a condition decides;
//! - an argument, an outer variable or a result that may be an object (its
//!   content may change between two calls, and a result would be shared);
//! - a function that makes a request, asks for data, logs, reads the inputs or
//!   the strategy, draws random numbers or reads what every path shares.
//!
//! An earlier call that fails ends the run before the later one is reached, so
//! the errors are the same too.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_std::catalogue::Returns;
use pine_std::ta::Returns as TaReturns;
use pine_vm::ir::{
    Body, Capture, Expr, FieldKind, Offset, Program, RequestSite, SameCall, SlotId, Step, Stmt,
    StmtKind, TaArg, TaSource,
};
use pine_vm::ops::BinOp;
use pine_vm::Value;

use crate::drawings::draws;
use crate::fallible::is_output;
use crate::irwalk;

/// The number of a value: equal numbers are equal values on every bar.
type Id = u32;

/// The most call paths looked into; what is behind them is called as before.
const PATHS: usize = 4000;

/// The calls that take the value of an earlier one, by their paths.
/// `requests`: the table the program's request sites are numbered by.
pub fn calls<'p>(p: &'p Program, requests: &'p [RequestSite]) -> Vec<SameCall> {
    if p.functions.is_empty() {
        return Vec::new();
    }
    let mut written: HashMap<SlotId, u32> = HashMap::new();
    for body in std::iter::once(&p.main).chain(p.functions.iter().map(|f| &f.body)) {
        writes(body, &mut |w| {
            if let Write::Slot(slot) = w {
                *written.entry(slot).or_default() += 1;
            }
        });
    }
    let mut walk = Walk {
        p,
        objects: Objects::of(p, requests),
        outer: outer(p),
        written,
        ids: HashMap::new(),
        names: HashMap::new(),
        next: 0,
        now: HashMap::new(),
        last: HashMap::new(),
        temps: HashMap::new(),
        locals: HashMap::new(),
        records: HashMap::new(),
        first: HashMap::new(),
        path: Vec::new(),
        paths: 0,
        out: Vec::new(),
    };
    walk.body(&p.main);
    walk.out
}

// ---------------------------------------------------------------------
// What may be an object.

/// Whether a value may be an object or hold one; of a tuple that always has as
/// many items, each of them.
#[derive(Debug, Clone, PartialEq)]
struct May {
    object: bool,
    items: Option<Rc<Vec<May>>>,
}

impl May {
    const NEVER: May = May {
        object: false,
        items: None,
    };
    const PERHAPS: May = May {
        object: true,
        items: None,
    };

    fn any(&self) -> bool {
        self.object || self.items.iter().any(|i| i.iter().any(May::any))
    }

    fn join(&mut self, other: &May) -> bool {
        let before = self.clone();
        self.object |= other.object;
        self.items = match (self.items.take(), &other.items) {
            (Some(a), Some(b)) if a.len() == b.len() => {
                let mut items = a.to_vec();
                for (a, b) in items.iter_mut().zip(b.iter()) {
                    a.join(b);
                }
                Some(Rc::new(items))
            }
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(Rc::clone(b)),
            (None, None) => None,
            // Of two lengths: neither tells of an item.
            (Some(a), Some(b)) => {
                self.object |= a.iter().chain(b.iter()).any(May::any);
                None
            }
        };
        *self != before
    }

    fn joined(mut self, other: &May) -> May {
        self.join(other);
        self
    }
}

struct Objects<'p> {
    p: &'p Program,
    requests: &'p [RequestSite],
    slots: Vec<May>,
    locals: Vec<May>,
    temps: HashMap<u32, May>,
    returns: Vec<May>,
}

impl<'p> Objects<'p> {
    fn of(p: &'p Program, requests: &'p [RequestSite]) -> Objects<'p> {
        let mut o = Objects {
            p,
            requests,
            slots: vec![May::NEVER; p.slots.len()],
            locals: vec![May::NEVER; p.locals as usize],
            temps: HashMap::new(),
            returns: vec![May::NEVER; p.functions.len()],
        };
        // Every round adds something, but for the last.
        while o.round() {}
        o
    }

    fn round(&mut self) -> bool {
        let p = self.p;
        let mut changed = self.body(&p.main, None);
        for (i, f) in p.functions.iter().enumerate() {
            for (slot, capture) in &f.captures {
                if let Capture::Global(g) = capture {
                    let v = self.slots[*g as usize].clone();
                    changed |= self.slots[*slot as usize].join(&v);
                }
            }
            changed |= self.body(&f.body, Some(i));
        }
        changed
    }

    fn body(&mut self, b: &'p Body, function: Option<usize>) -> bool {
        let mut changed = false;
        for s in &b.stmts {
            for step in &s.prelude {
                match step {
                    Step::Temp { id, expr } => {
                        let v = self.value(expr);
                        changed |= self.passed(expr);
                        changed |= self.temps.entry(*id).or_insert(May::NEVER).join(&v);
                    }
                    Step::Record {
                        temp, slot, expr, ..
                    } => {
                        let v = self.value(expr);
                        changed |= self.passed(expr);
                        changed |= self.temps.entry(*temp).or_insert(May::NEVER).join(&v);
                        changed |= self.slots[*slot as usize].join(&v);
                    }
                    Step::Capture { expr } => changed |= self.passed(expr),
                    Step::Operand(_) => {}
                }
            }
            for e in irwalk::own(s) {
                changed |= self.passed(e);
            }
            match &s.kind {
                StmtKind::Init { slot, value }
                | StmtKind::InitVar { slot, value }
                | StmtKind::Set { slot, value } => {
                    let v = self.value(value);
                    changed |= self.slots[*slot as usize].join(&v);
                }
                StmtKind::SetLocal { local, value } => {
                    let v = self.value(value);
                    changed |= self.locals[*local as usize].join(&v);
                }
                StmtKind::SetField {
                    into: Some(local), ..
                } => changed |= self.locals[*local as usize].join(&May::PERHAPS),
                StmtKind::ForIn(l) => {
                    for local in l.index.iter().chain([&l.value]) {
                        changed |= self.locals[*local as usize].join(&May::PERHAPS);
                    }
                }
                StmtKind::Return(value) => {
                    if let Some(f) = function {
                        let v = self.value(value);
                        changed |= self.returns[f].join(&v);
                    }
                }
                _ => {}
            }
            for b in irwalk::blocks(s) {
                changed |= self.body(b, function);
            }
        }
        changed
    }

    /// The arguments an expression hands on, and its records.
    fn passed(&mut self, e: &'p Expr) -> bool {
        let mut found: Vec<(SlotId, &'p Expr)> = Vec::new();
        irwalk::expr(e, &mut |x| match x {
            Expr::CallUser { func, args, .. } => {
                let params = &self.p.functions[*func as usize].params;
                found.extend(params.iter().copied().zip(args));
            }
            Expr::Record { slot, value, .. } => found.push((*slot, value)),
            Expr::Ta { args, .. } => {
                for a in args {
                    if let TaSource::Record { slot, value } = &a.source {
                        found.push((*slot, value));
                    }
                }
            }
            _ => {}
        });
        let mut changed = false;
        for (slot, value) in found {
            let v = self.value(value);
            changed |= self.slots[slot as usize].join(&v);
        }
        changed
    }

    fn value(&self, e: &Expr) -> May {
        match e {
            Expr::Const(v) | Expr::Named { value: v, .. } => May {
                object: matches!(v, Value::Obj(_) | Value::Tuple(_)),
                items: None,
            },
            Expr::Temp(id) => self.temps.get(id).cloned().unwrap_or(May::NEVER),
            Expr::RecordRead { slot, temp, .. } => self
                .temps
                .get(temp)
                .cloned()
                .unwrap_or(May::NEVER)
                .joined(&self.slots[*slot as usize]),
            Expr::Local(id) => self.locals[*id as usize].clone(),
            Expr::Read { slot, .. } => self.slots[*slot as usize].clone(),
            Expr::Record { value, .. } | Expr::Skipped { value, .. } => self.value(value),
            Expr::Logical { left, right, .. } => self.value(left).joined(&self.value(right)),
            Expr::Cond {
                then, otherwise, ..
            } => self.value(then).joined(&self.value(otherwise)),
            Expr::Series { .. }
            | Expr::BarState(_)
            | Expr::Leftover
            | Expr::Env(_)
            | Expr::Unary { .. }
            | Expr::Binary { .. }
            | Expr::Native { .. } => May::NEVER,
            Expr::Data { kind, .. } => match kind {
                pine_vm::ir::DataKind::Footprint => May::PERHAPS,
                _ => May::NEVER,
            },
            Expr::Request { site, .. } => May {
                object: self.requests.get(*site as usize).is_none_or(|r| {
                    r.object.is_some() || r.objects.is_some() || r.intrabars.is_some()
                }),
                items: None,
            },
            Expr::Call { site, args, .. } => {
                let of = |i: usize| args.get(i).map_or(May::NEVER, |a| self.value(a));
                match &*self.p.sites[*site as usize].name {
                    "nz" => of(0).joined(&of(1)),
                    name if gives_no_object(name) => May::NEVER,
                    // An input gives its default; a request's value passes through.
                    name if name == "input"
                        || name.starts_with("input.")
                        || name == pine_std::core::MERGE =>
                    {
                        May {
                            object: args.iter().any(|a| self.value(a).any()),
                            items: None,
                        }
                    }
                    _ => May::PERHAPS,
                }
            }
            Expr::Method { site, .. } => {
                match gives_no_object(&self.p.sites[*site as usize].name) {
                    true => May::NEVER,
                    false => May::PERHAPS,
                }
            }
            Expr::Field { udt, field, .. } => May {
                object: self.p.types[*udt as usize].fields[*field as usize].kind
                    == FieldKind::Other,
                items: None,
            },
            Expr::New { .. } | Expr::CopyObject(_) | Expr::First { .. } => May::PERHAPS,
            Expr::Tuple(items) => May {
                object: false,
                items: Some(Rc::new(items.iter().map(|i| self.value(i)).collect())),
            },
            Expr::ToTuple { value, arity, .. } => {
                let v = self.value(value);
                match &v.items {
                    Some(items) if items.len() == *arity && *arity != 1 && !v.object => v,
                    _ => May {
                        object: v.any(),
                        items: None,
                    },
                }
            }
            Expr::TupleGet { tuple, index } => {
                let v = self.value(tuple);
                match &v.items {
                    Some(items) if !v.object => items.get(*index).cloned().unwrap_or(May::NEVER),
                    _ => May {
                        object: v.any(),
                        items: None,
                    },
                }
            }
            Expr::Ta { site, args, .. } => {
                let name = &*self.p.sites[*site as usize].name;
                match pine_std::ta::function(name).map(|d| d.returns) {
                    Some(
                        TaReturns::Float | TaReturns::Int | TaReturns::Bool | TaReturns::Tuple(_),
                    ) => May::NEVER,
                    Some(TaReturns::Arg(i)) => match args.get(i).map(|a| &a.source) {
                        Some(TaSource::Series(_)) => May::NEVER,
                        Some(TaSource::Slot(s)) => self.slots[*s as usize].clone(),
                        Some(TaSource::Record { value, .. } | TaSource::Value(value)) => {
                            self.value(value)
                        }
                        None => May::PERHAPS,
                    },
                    _ => May::PERHAPS,
                }
            }
            Expr::CallUser { func, .. } => self.returns[*func as usize].clone(),
            Expr::Now(_) | Expr::Back { .. } | Expr::Price { .. } | Expr::Two { .. } => {
                unreachable!("made behind every analysis")
            }
        }
    }
}

/// A built-in whose value is a number, a flag, a text or a colour.
fn gives_no_object(name: &str) -> bool {
    pine_std::function(name).is_some_and(|d| {
        matches!(
            d.returns,
            Returns::Bool
                | Returns::Int
                | Returns::Float
                | Returns::Numeric
                | Returns::Round
                | Returns::Str
                | Returns::Color
                | Returns::Void
        )
    })
}

// ---------------------------------------------------------------------
// Which functions follow from their arguments and the bar alone.

/// A built-in that follows from its arguments and the bar, or changes only the
/// collections it is given (in a slice drawings and plots do nothing).
fn follows(name: &str) -> bool {
    let excepted = matches!(name, "alert" | "max_bars_back")
        || name.starts_with("log.")
        || name.starts_with("request.") && name != pine_std::core::MERGE;
    !excepted && (pine_std::function(name).is_some() || is_output(name) || draws(name))
}

/// Per function the variables of the script it reads, itself or in what it
/// calls; `None`: it does or reads something else as well.
fn outer(p: &Program) -> Vec<Option<Vec<SlotId>>> {
    let global = |slot: &SlotId| p.slots[*slot as usize].func.is_none();
    // A body calls earlier functions only, but nothing here relies on it.
    let mut out: Vec<Option<HashSet<SlotId>>> = p
        .functions
        .iter()
        .map(|f| {
            let mut reads: HashSet<SlotId> = HashSet::new();
            let mut fine = true;
            for (_, c) in &f.captures {
                if let Capture::Global(g) = c {
                    reads.insert(*g);
                }
            }
            let mut own = HashSet::new();
            writes(&f.body, &mut |w| match w {
                Write::Local(l) => drop(own.insert(l)),
                // A function changes no variable of the script.
                Write::Slot(slot) => fine &= !global(&slot),
            });
            irwalk::body(&f.body, &mut |e| match e {
                Expr::Read { slot, .. } | Expr::RecordRead { slot, .. } if global(slot) => {
                    reads.insert(*slot);
                }
                Expr::Local(l) => fine &= own.contains(l),
                Expr::Call { site, .. } | Expr::Method { site, .. } => {
                    fine &= follows(&p.sites[*site as usize].name)
                }
                Expr::Ta {
                    site, main, args, ..
                } => {
                    fine &= !main && &*p.sites[*site as usize].name != "math.random";
                    for a in args {
                        if let TaSource::Slot(s) = &a.source {
                            if global(s) {
                                reads.insert(*s);
                            }
                        }
                    }
                }
                Expr::Env(i) => {
                    fine &= !pine_std::environment::is_forecast(&p.env[*i as usize]);
                }
                Expr::Request { .. }
                | Expr::Data { .. }
                | Expr::Skipped { .. }
                | Expr::Leftover => fine = false,
                _ => {}
            });
            let mut captures = false;
            steps(&f.body, &mut |s| {
                captures |= matches!(s, Step::Capture { .. } | Step::Operand(_))
            });
            (fine && !captures).then_some(reads)
        })
        .collect();
    loop {
        let mut changed = false;
        for (i, f) in p.functions.iter().enumerate() {
            let mut callees: Vec<u32> = Vec::new();
            irwalk::body(&f.body, &mut |e| {
                if let Expr::CallUser { func, .. } = e {
                    callees.push(*func);
                }
            });
            for c in callees {
                let of = out[c as usize].clone();
                changed |= match (&mut out[i], of) {
                    (None, _) => false,
                    (own, None) => {
                        *own = None;
                        true
                    }
                    (Some(own), Some(of)) => {
                        let before = own.len();
                        own.extend(of);
                        own.len() > before
                    }
                };
            }
        }
        if !changed {
            break;
        }
    }
    let sorted = |s: HashSet<SlotId>| {
        let mut s: Vec<SlotId> = s.into_iter().collect();
        s.sort_unstable();
        s
    };
    out.into_iter().map(|f| f.map(sorted)).collect()
}

fn steps<'a>(b: &'a Body, f: &mut dyn FnMut(&'a Step)) {
    for s in &b.stmts {
        s.prelude.iter().for_each(&mut *f);
        for b in irwalk::blocks(s) {
            steps(b, f);
        }
    }
}

enum Write {
    Slot(SlotId),
    Local(u32),
}

/// The variables that a body's statements write, nested blocks included (not
/// records, which only their own expression reads).
fn writes(b: &Body, f: &mut dyn FnMut(Write)) {
    for s in &b.stmts {
        match &s.kind {
            StmtKind::Init { slot, .. }
            | StmtKind::InitVar { slot, .. }
            | StmtKind::Set { slot, .. } => f(Write::Slot(*slot)),
            StmtKind::SetLocal { local, .. } => f(Write::Local(*local)),
            StmtKind::SetField {
                into: Some(local), ..
            } => f(Write::Local(*local)),
            StmtKind::For(l) => f(Write::Local(l.counter)),
            StmtKind::ForIn(l) => {
                l.index.iter().for_each(|i| f(Write::Local(*i)));
                f(Write::Local(l.value));
            }
            _ => {}
        }
        for b in irwalk::blocks(s) {
            writes(b, f);
        }
    }
}

/// Whether a condition decides if the rest of the body runs.
fn may_end(s: &Stmt) -> bool {
    irwalk::blocks(s).into_iter().any(|b| {
        b.stmts
            .iter()
            .any(|s| matches!(s.kind, StmtKind::Return(_)) || may_end(s))
    })
}

// ---------------------------------------------------------------------
// The walk.

/// What an operation is; the first word of what is numbered.
#[derive(Clone, Copy)]
enum Op {
    Number,
    Bool,
    Text,
    Undef,
    Null,
    Series,
    Read,
    Recorded,
    Record,
    BarState,
    Env,
    Unary,
    Binary,
    Native,
    Logical,
    Cond,
    Call,
    Tuple,
    ToTuple,
    TupleGet,
    Ta,
    User,
    Captured,
}

struct Walk<'p> {
    p: &'p Program,
    objects: Objects<'p>,
    outer: Vec<Option<Vec<SlotId>>>,
    /// How many statements write a variable.
    written: HashMap<SlotId, u32>,
    /// What has a number, as words, and the names in them.
    ids: HashMap<Vec<u64>, Id>,
    names: HashMap<String, u64>,
    next: Id,
    // Of the script and of the functions being walked: a function's slots are
    // its own, and it is not among its callers.
    /// The value of a variable here (`None`: not known to be no object), of
    /// those whose declaration ran.
    now: HashMap<SlotId, Option<Id>>,
    /// What the past of a variable is the past of: its value at the end of
    /// every bar.
    last: HashMap<SlotId, Id>,
    temps: HashMap<u32, Option<Id>>,
    locals: HashMap<u32, Option<Id>>,
    /// The records written ahead of their statement ([`Step::Record`]).
    records: HashMap<SlotId, Option<Id>>,
    /// The first call that gave a value.
    first: HashMap<Id, Rc<[u32]>>,
    path: Vec<u32>,
    paths: usize,
    out: Vec<SameCall>,
}

impl<'p> Walk<'p> {
    fn fresh(&mut self) -> Id {
        self.next += 1;
        self.next
    }

    fn number(&mut self, op: Op, words: &[u64]) -> Id {
        let mut key = Vec::with_capacity(words.len() + 1);
        key.push(op as u64);
        key.extend(words);
        if let Some(id) = self.ids.get(&key) {
            return *id;
        }
        let id = self.fresh();
        self.ids.insert(key, id);
        id
    }

    fn name(&mut self, name: &str) -> u64 {
        if let Some(n) = self.names.get(name) {
            return *n;
        }
        let n = self.names.len() as u64;
        self.names.insert(name.to_string(), n);
        n
    }

    /// The number of a value a variable gets: its own where it has one, a new
    /// one of what is no object.
    fn given(&mut self, slot: SlotId, id: Option<Id>) -> Option<Id> {
        match self.objects.slots[slot as usize].any() {
            true => None,
            false => Some(id.unwrap_or_else(|| self.fresh())),
        }
    }

    /// The statements of the script's body, or of a function called on every
    /// bar.
    fn body(&mut self, b: &'p Body) {
        for s in &b.stmts {
            self.stmt(s);
            if may_end(s) || matches!(s.kind, StmtKind::Return(_)) {
                return;
            }
        }
    }

    fn stmt(&mut self, s: &'p Stmt) {
        for step in &s.prelude {
            match step {
                Step::Temp { id, expr } => {
                    let v = self.id(expr, true);
                    self.temps.insert(*id, v);
                }
                Step::Record {
                    slot,
                    temp,
                    expr,
                    any,
                } => {
                    let v = self.id(expr, true);
                    self.temps.insert(*temp, v);
                    let record = v.map(|v| self.number(Op::Recorded, &[u64::from(*any), v.into()]));
                    self.records.insert(*slot, record);
                }
                Step::Capture { expr } => drop(self.id(expr, true)),
                Step::Operand(_) => {}
            }
        }
        match &s.kind {
            StmtKind::Init { slot, value } => {
                let v = self.id(value, true);
                let v = self.given(*slot, v);
                self.now.insert(*slot, v);
                // Nothing else writes it: its past is that of this value.
                if let (1, Some(v)) = (self.written[slot], v) {
                    self.last.insert(*slot, v);
                }
            }
            StmtKind::InitVar { slot, value } => {
                // Evaluated on the first bar only.
                self.id(value, false);
                let v = self.given(*slot, None);
                self.now.insert(*slot, v);
            }
            StmtKind::Set { slot, value } => {
                let v = self.id(value, true);
                // Without a declaration before it nothing is set.
                if self.now.contains_key(slot) {
                    let v = self.given(*slot, v);
                    self.now.insert(*slot, v);
                }
            }
            StmtKind::SetLocal { local, value } => {
                let v = self.id(value, true);
                self.locals.insert(*local, v);
            }
            StmtKind::SetField {
                object,
                value,
                into,
                ..
            } => {
                self.id(object, true);
                self.id(value, true);
                if let Some(local) = into {
                    self.locals.remove(local);
                }
            }
            StmtKind::Expr(e) | StmtKind::Return(e) => drop(self.id(e, true)),
            StmtKind::If { test, .. } => drop(self.id(test, true)),
            StmtKind::For(l) => drop(self.id(&l.from, true)),
            StmtKind::ForIn(l) => drop(self.id(&l.iterable, true)),
            StmtKind::While { .. } | StmtKind::Break | StmtKind::Continue => {}
        }
        // What a block may have written is something else behind it.
        let mut slots = Vec::new();
        let mut locals = Vec::new();
        for b in irwalk::blocks(s) {
            writes(b, &mut |w| match w {
                Write::Slot(slot) => slots.push(slot),
                Write::Local(local) => locals.push(local),
            });
        }
        if let StmtKind::For(l) = &s.kind {
            locals.push(l.counter);
        }
        if let StmtKind::ForIn(l) = &s.kind {
            locals.extend(l.index);
            locals.push(l.value);
        }
        for slot in slots {
            if self.now.contains_key(&slot) {
                let v = self.given(slot, None);
                self.now.insert(slot, v);
            }
        }
        for local in locals {
            self.locals.remove(&local);
        }
    }

    /// What the past of a variable is the past of.
    fn past(&mut self, slot: SlotId) -> Option<Id> {
        self.now.get(&slot).copied().flatten()?;
        if let Some(id) = self.last.get(&slot) {
            return Some(*id);
        }
        let id = self.fresh();
        self.last.insert(slot, id);
        Some(id)
    }

    fn offset(&mut self, o: &'p Offset, always: bool) -> Option<Id> {
        match o {
            Offset::Const(n) => Some(self.number(Op::Number, &[n.to_bits()])),
            Offset::Checked { value, limit, .. } => {
                let v = self.id(value, always)?;
                // Told apart from a literal: it may fail.
                Some(self.number(Op::Unary, &[u64::MAX, u64::from(*limit), v.into()]))
            }
        }
    }

    fn constant(&mut self, v: &Value) -> Option<Id> {
        Some(match v {
            Value::Num(n) => self.number(Op::Number, &[n.to_bits()]),
            Value::Bool(b) => self.number(Op::Bool, &[u64::from(*b)]),
            Value::Str(s) => {
                let text = self.name(s.as_str());
                self.number(Op::Text, &[text])
            }
            Value::Undef => self.number(Op::Undef, &[]),
            Value::Null => self.number(Op::Null, &[]),
            Value::Tuple(_) | Value::Obj(_) => return None,
        })
    }

    /// The numbers of a call's arguments, all of them visited.
    fn all(&mut self, args: &'p [Expr], always: bool) -> Option<Vec<u64>> {
        let ids: Vec<Option<Id>> = args.iter().map(|a| self.id(a, always)).collect();
        ids.into_iter().map(|id| id.map(u64::from)).collect()
    }

    /// The number of an expression's value here; its calls are looked at in the
    /// order they run. `always`: it is evaluated once on every bar.
    fn id(&mut self, e: &'p Expr, always: bool) -> Option<Id> {
        match e {
            Expr::Const(v) | Expr::Named { value: v, .. } => self.constant(v),
            Expr::Temp(t) => self.temps.get(t).copied().flatten(),
            Expr::Local(l) => self.locals.get(l).copied().flatten(),
            Expr::Read { slot, offset } => {
                let o = self.offset(offset, always);
                let now = self.now.get(slot).copied().flatten()?;
                if matches!(offset, Offset::Const(n) if *n == 0.0) {
                    return Some(now);
                }
                let (o, last) = (o?, self.past(*slot)?);
                // An offset of 0 reads the value of now.
                let now = match offset {
                    Offset::Const(_) => 0,
                    Offset::Checked { .. } => now,
                };
                Some(self.number(Op::Read, &[last.into(), o.into(), now.into()]))
            }
            Expr::Series { series, offset } => {
                let o = self.offset(offset, always)?;
                let name = self.name(series.name());
                Some(self.number(Op::Series, &[name, o.into()]))
            }
            Expr::RecordRead { slot, temp, offset } => {
                let o = self.offset(offset, always);
                let now = self.temps.get(temp).copied().flatten()?;
                let record = self.records.get(slot).copied().flatten()?;
                let words = [record.into(), now.into(), o?.into()];
                Some(self.number(Op::Record, &words))
            }
            Expr::Record {
                value,
                offset,
                typed,
                ..
            } => {
                let v = self.id(value, always);
                let o = self.offset(offset, always);
                if matches!(offset, Offset::Const(n) if *n == 0.0) {
                    return v;
                }
                if !always {
                    return None;
                }
                let words = [u64::MAX, u64::from(*typed), v?.into(), o?.into()];
                Some(self.number(Op::Record, &words))
            }
            Expr::BarState(b) => {
                let name = self.name(&format!("{b:?}"));
                Some(self.number(Op::BarState, &[name]))
            }
            Expr::Env(i) => match pine_std::environment::is_forecast(&self.p.env[*i as usize]) {
                true => None,
                false => Some(self.number(Op::Env, &[u64::from(*i)])),
            },
            Expr::Leftover => None,
            Expr::Now(_) | Expr::Back { .. } | Expr::Price { .. } | Expr::Two { .. } => {
                unreachable!("made behind every analysis")
            }
            Expr::Unary { op, arg } => {
                let a = self.id(arg, always)?;
                let op = self.name(op.name());
                Some(self.number(Op::Unary, &[op, a.into()]))
            }
            Expr::Binary { op, left, right } => self.two(Op::Binary, *op, left, right, always),
            Expr::Native { op, left, right } => self.two(Op::Native, *op, left, right, always),
            Expr::Logical { and, left, right } => {
                let a = self.id(left, always);
                let b = self.id(right, false);
                Some(self.number(Op::Logical, &[u64::from(*and), a?.into(), b?.into()]))
            }
            Expr::Cond {
                test,
                then,
                otherwise,
            } => {
                let t = self.id(test, always);
                let a = self.id(then, false);
                let b = self.id(otherwise, false);
                Some(self.number(Op::Cond, &[t?.into(), a?.into(), b?.into()]))
            }
            Expr::Call { site, args, .. } => {
                let args = self.all(args, always);
                let site = &self.p.sites[*site as usize];
                let plain = gives_no_object(&site.name) || &*site.name == "nz";
                if !plain || !follows(&site.name) || draws(&site.name) {
                    return None;
                }
                let mut words = vec![self.name(&site.name)];
                for p in &site.params {
                    words.push(self.name(p));
                }
                words.push(u64::MAX);
                words.extend(args?);
                Some(self.number(Op::Call, &words))
            }
            Expr::New { args, .. } => {
                for (_, a) in args {
                    self.id(a, always);
                }
                None
            }
            Expr::Field { object, .. } | Expr::CopyObject(object) => {
                self.id(object, always);
                None
            }
            Expr::First { iterable, .. } => {
                self.id(iterable, always);
                None
            }
            Expr::Method {
                receiver,
                args,
                optional,
                ..
            } => {
                self.id(receiver, always);
                // An optional chain may not reach them.
                self.all(args, always && !optional);
                None
            }
            Expr::Tuple(items) => {
                let items = self.all(items, always)?;
                Some(self.number(Op::Tuple, &items))
            }
            Expr::ToTuple { value, arity, .. } => {
                let v = self.id(value, always)?;
                Some(self.number(Op::ToTuple, &[*arity as u64, v.into()]))
            }
            Expr::TupleGet { tuple, index } => {
                let v = self.id(tuple, always)?;
                Some(self.number(Op::TupleGet, &[*index as u64, v.into()]))
            }
            Expr::Ta {
                site, main, args, ..
            } => self.ta(*site, *main, args, always),
            Expr::CallUser {
                func, call, args, ..
            } => {
                let args: Vec<Option<Id>> = args.iter().map(|a| self.id(a, always)).collect();
                match always {
                    true => self.call(*func, *call, args),
                    false => None,
                }
            }
            Expr::Data { args, .. } => {
                self.all(args, always);
                None
            }
            Expr::Request {
                symbol,
                timeframe,
                options,
                ..
            } => {
                self.id(symbol, always);
                self.id(timeframe, always);
                for (_, e) in options {
                    self.id(e, always);
                }
                None
            }
            Expr::Skipped {
                symbol,
                timeframe,
                value,
                ..
            } => {
                self.id(symbol, always);
                self.id(timeframe, always);
                self.id(value, always)
            }
        }
    }

    fn two(
        &mut self,
        kind: Op,
        op: BinOp,
        left: &'p Expr,
        right: &'p Expr,
        always: bool,
    ) -> Option<Id> {
        let a = self.id(left, always);
        let b = self.id(right, always);
        let op = self.name(op.name());
        Some(self.number(kind, &[op, a?.into(), b?.into()]))
    }

    /// A stateful built-in: its state follows from its arguments on every bar.
    fn ta(&mut self, site: u32, main: bool, args: &'p [TaArg], always: bool) -> Option<Id> {
        let mut words = Vec::with_capacity(args.len() * 4 + 4);
        let mut known = true;
        for a in args {
            words.push(a.offset.to_bits());
            words.push(match &a.dynamic {
                Some(o) => self.offset(o, always).map(u64::from).unwrap_or_else(|| {
                    known = false;
                    0
                }),
                None => u64::MAX,
            });
            let source = match &a.source {
                TaSource::Series(s) => Some((0, self.name(s.name()), 0)),
                TaSource::Slot(slot) => {
                    let now = self.now.get(slot).copied().flatten();
                    let last = self.past(*slot);
                    now.zip(last).map(|(n, l)| (1, n.into(), l.into()))
                }
                TaSource::Record { value, .. } => {
                    self.id(value, always).map(|v| (2, u64::from(v), 0))
                }
                TaSource::Value(value) => self.id(value, always).map(|v| (3, u64::from(v), 0)),
            };
            match source {
                Some((kind, a, b)) => words.extend([kind, a, b]),
                None => known = false,
            }
        }
        let site = &self.p.sites[site as usize];
        let returns = pine_std::ta::function(&site.name).map(|d| d.returns);
        if !always
            || !known
            || main
            || &*site.name == "math.random"
            || matches!(returns, None | Some(TaReturns::Levels))
        {
            return None;
        }
        words.push(self.name(&site.name));
        for p in &site.params {
            words.push(self.name(p));
        }
        Some(self.number(Op::Ta, &words))
    }

    /// A call made once on every bar.
    fn call(&mut self, func: u32, call: u32, args: Vec<Option<Id>>) -> Option<Id> {
        let f = &self.p.functions[func as usize];
        // What it follows from: the arguments, the outer variables.
        let id = (|| {
            if self.objects.returns[func as usize].any() || args.len() != f.params.len() {
                return None;
            }
            let outer = self.outer[func as usize].clone()?;
            let mut words = vec![u64::from(func)];
            for a in &args {
                words.push(u64::from((*a)?));
            }
            for slot in outer {
                let now = self.now.get(&slot).copied().flatten()?;
                words.push(now.into());
                words.push(self.past(slot)?.into());
            }
            Some(self.number(Op::User, &words))
        })();
        self.path.push(call);
        if let Some(id) = id {
            if let Some(first) = self.first.get(&id) {
                self.out.push(SameCall {
                    path: self.path.clone().into(),
                    first: Rc::clone(first),
                });
                self.path.pop();
                return Some(id);
            }
            self.first.insert(id, self.path.clone().into());
        }
        self.paths += 1;
        if self.paths <= PATHS {
            self.enter(func, &args);
            self.body(&f.body);
        }
        self.path.pop();
        id
    }

    /// The variables of a function as a call finds them.
    fn enter(&mut self, func: u32, args: &[Option<Id>]) {
        let f = &self.p.functions[func as usize];
        for slot in &f.slots {
            self.now.remove(slot);
            self.last.remove(slot);
            self.records.remove(slot);
        }
        for (slot, capture) in &f.captures {
            // The past of a captured variable is that of the values it had at
            // the calls; before them stands what stands before the variable's.
            let (now, last) = match capture {
                Capture::BarIndex => {
                    let zero = self.number(Op::Number, &[0f64.to_bits()]);
                    let name = self.name("bar_index");
                    let id = self.number(Op::Series, &[name, zero.into()]);
                    (Some(id), id)
                }
                Capture::Flag(i) => {
                    let id = self.number(Op::Env, &[u64::from(*i)]);
                    (Some(id), id)
                }
                Capture::Global(g) => {
                    let now = self.now.get(g).copied().flatten();
                    let words = [u64::from(*g), now.map_or(u64::MAX, u64::from)];
                    (now, self.number(Op::Captured, &words))
                }
            };
            let now = self.given(*slot, now);
            self.now.insert(*slot, now);
            self.last.insert(*slot, last);
        }
        for (i, slot) in f.params.iter().enumerate() {
            let v = self.given(*slot, args.get(i).copied().flatten());
            self.now.insert(*slot, v);
            if let (Some(v), None) = (v, self.written.get(slot)) {
                self.last.insert(*slot, v);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use pine_vm::ir::Plan;

    /// How many calls of the first request's slice take the value of another.
    fn taken(script: &str) -> usize {
        let source = format!("//@version=6\nindicator(\"t\")\n{script}\n");
        let program = crate::compile(&source).expect("a script");
        let site = program.requests.first().expect("a request");
        match &site.plan {
            Plan::Run(p) => p.same.len(),
            Plan::Paths(paths) => paths.iter().map(|(_, p)| p.same.len()).sum(),
            _ => 0,
        }
    }

    /// Two calls in a function that a request runs.
    fn two(function: &str, a: &str, b: &str) -> usize {
        taken(&format!(
            "count = ta.cum(1)\nvar int turns = 0\nturns += 1\nvar items = array.new<float>()\n{function}\n\
             g() =>\n    a = 0.0\n    b = 0.0\n    {a}\n    {b}\n    a + b\n\
             plot(request.security(syminfo.tickerid, \"60\", g()))"
        ))
    }

    const COUNTER: &str = "f(float x) =>\n    var int n = 0\n    n += 1\n    n + x";

    #[test]
    fn calls_that_do_the_same() {
        let same = |a: &str, b: &str| assert_eq!(two(COUNTER, a, b), 1, "{a} {b}");
        same("a := f(close)", "b := f(close)");
        same("a := f(bar_index)", "b := 1 + f(bar_index)");
        same("a := f(close * 2)", "b := f(close * 2)");
        same("a := f(close[1])", "b := f(close[1])");
        same("a := f(ta.sma(close, 3))", "b := f(ta.sma(close, 3))");
        same("a := f(count)", "b := f(count)");
        same("a := f(turns)", "b := f(turns)");
        // Both stand in the test of an `if`, not in its blocks.
        same("if f(close) > 1\n        a := 1", "b := f(close)");
        for function in [
            "f(float x) => ta.ema(x, 5) + (barstate.islast ? 1 : 0)",
            "f(float x) => nz(count[1]) + x",
            "f(float x) =>\n    var q = array.new<float>()\n    q.push(x)\n    q.size()",
            // An error stops the run at the first.
            "f(float x) =>\n    if x > 1000\n        runtime.error(\"e\")\n    x",
        ] {
            let n = two(function, "a := f(close)", "b := f(close)");
            assert_eq!(n, 1, "{function}");
        }
    }

    #[test]
    fn calls_of_calls() {
        let head = "a(float x) => ta.sma(x, 5)\nb(float x) => a(x) + ta.ema(x, 3)\n";
        let of = |operand: &str| {
            taken(&format!(
                "{head}plot(request.security(syminfo.tickerid, \"60\", {operand}))"
            ))
        };
        // Of what the first does within, and of a call within the later.
        assert_eq!(of("b(close) + a(close)"), 1);
        assert_eq!(of("a(close) + b(close)"), 1);
        assert_eq!(of("b(close) + b(close) + b(open)"), 1);
        assert_eq!(of("b(close) + b(open)"), 0);
    }

    #[test]
    fn calls_that_may_differ() {
        let other = |a: &str, b: &str| assert_eq!(two(COUNTER, a, b), 0, "{a} {b}");
        other("a := f(close)", "b := f(open)");
        other("a := f(close)", "b := f(close[1])");
        other("a := f(5)", "b := f(6)");
        // In a branch, a loop, a lazy operand, the start of a `var`.
        other("a := f(close)", "if close > open\n        b := f(close)");
        other("if close > open\n        a := f(close)", "b := f(close)");
        other("for i = 0 to 1\n        a := f(close)", "b := f(close)");
        other("a := f(close)", "b := close > open ? f(close) : 0.0");
        other(
            "a := close > open and f(close) > 1 ? 1 : 0",
            "b := f(close)",
        );
        other("var float c = f(close)", "b := f(close) + c");
        // The argument is another by then.
        other("a := f(b)", "b := close\n    b := f(b)");
        for function in [
            // What a path is not alone with.
            "f(float x) => math.random(0, 1) + x",
            "f(float x) => ta.obv + x",
            // Seen elsewhere.
            "f(float x) =>\n    log.info(\"x\")\n    x",
            // A collection of the script, which the call or something between
            // changes.
            "f(float x) => items.size() + x",
            "f(float x) =>\n    items.push(x)\n    items.size()",
            "f(float x) => request.security(syminfo.tickerid, \"D\", close) + x",
        ] {
            let n = two(function, "a := f(close)", "b := f(close)");
            assert_eq!(n, 0, "{function}");
        }
        // A result that is an object would be one for both.
        let shared =
            "type P\n    float v\nf(float x) =>\n    var p = P.new(0)\n    p.v += x\n    p";
        assert_eq!(two(shared, "a := f(close).v", "b := f(close).v"), 0);
    }

    /// Every call kept: none is let off.
    #[test]
    fn none_when_all_are_kept() {
        let source = "//@version=6\nindicator(\"t\")\nf(x) => ta.sma(x, 5)\n\
                      plot(request.security(syminfo.tickerid, \"60\", f(close) + f(close)))\n";
        let options = crate::Options {
            drop_calls: false,
            ..Default::default()
        };
        let program = crate::compile_with(source, options, &crate::NoLibraries).expect("a script");
        let Plan::Run(p) = &program.requests[0].plan else {
            panic!("a program");
        };
        assert!(p.same.is_empty());
    }
}
