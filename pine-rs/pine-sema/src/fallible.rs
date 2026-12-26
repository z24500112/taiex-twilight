// SPDX-License-Identifier: AGPL-3.0-only

//! What in a slice of `request.security()` can fail or be seen
//! (`pine-rs/DESIGN-M3.md` §M8.5.3).
//!
//! The JavaScript engine keeps every call of a user function that stands
//! above a request, whether or not the request needs it, and runs it on
//! every requested bar: a call may raise an error. A call that provably
//! cannot, and that leaves nothing behind for the code that stays, can go
//! without changing a value or an error text; on scripts with many helper
//! functions that is most of a request's time.
//!
//! The proof is made from the values the code can hold: an abstract run of
//! the program (its kinds of values, the few constants a number may be) to
//! a fixed point. An expression may fail unless every part of it is known
//! not to: a computed history offset outside its limit, a string that can
//! grow, a length of a `ta.*` that is not a known whole number, a
//! collection or an object, a loop (its time limit), `runtime.error`,
//! drawings, logs, alerts, random numbers. When in doubt it may.

use std::collections::HashMap;
use std::rc::Rc;

use pine_std::catalogue::Returns;
use pine_std::ta::Returns as TaReturns;
use pine_std::Ty;
use pine_vm::ir::{
    Body, CallSite, Capture, Expr, Offset, Program, Step, StmtKind, TaArg, TaSource,
};
use pine_vm::ops::{self, BinOp, UnOp};
use pine_vm::{BarData, State, Value};

use crate::irwalk;

const NUM: u8 = 1;
const BOOL: u8 = 2;
const STR: u8 = 4;
const UNDEF: u8 = 8;
const NULL: u8 = 16;
const OBJ: u8 = 32;
const TUPLE: u8 = 64;
const ANY: u8 = 127;
/// What a `+` turns into text.
const TEXT: u8 = STR | OBJ | TUPLE;

/// The numbers a value may be.
#[derive(Clone, Debug, PartialEq, Default)]
enum Numbers {
    /// One of these (bit patterns, sorted; none when it is no number).
    Few(Vec<u64>),
    #[default]
    Any,
}

/// More constants than this are any number. A helper function takes the
/// lengths of all its calls: a script with many calls has many.
const FEW: usize = 64;

/// The most combinations of constants an operation is computed for.
const COMBINATIONS: usize = 512;

/// The rounds after which a number that still changes (a counter) is any.
const PATIENCE: u32 = 8;

/// What a value may be.
#[derive(Clone, Debug, PartialEq)]
struct Abs {
    kinds: u8,
    numbers: Numbers,
    /// The slots of a tuple, when it always has this many.
    items: Option<Rc<Vec<Abs>>>,
}

impl Abs {
    /// No value yet.
    fn none() -> Abs {
        Abs {
            kinds: 0,
            numbers: Numbers::Few(Vec::new()),
            items: None,
        }
    }

    fn of(kinds: u8) -> Abs {
        Abs {
            kinds,
            numbers: if kinds & NUM != 0 {
                Numbers::Any
            } else {
                Numbers::Few(Vec::new())
            },
            items: None,
        }
    }

    fn tuple(items: Vec<Abs>) -> Abs {
        Abs {
            items: Some(Rc::new(items)),
            ..Abs::of(TUPLE)
        }
    }

    fn constant(v: &Value) -> Abs {
        match v {
            Value::Num(n) => Abs {
                kinds: NUM,
                numbers: Numbers::Few(vec![n.to_bits()]),
                items: None,
            },
            Value::Bool(_) => Abs::of(BOOL),
            Value::Str(_) => Abs::of(STR),
            Value::Undef => Abs::of(UNDEF),
            Value::Null => Abs::of(NULL),
            Value::Obj(_) => Abs::of(OBJ),
            Value::Tuple(items) => Abs::tuple(items.iter().map(Abs::constant).collect()),
        }
    }

    /// Any value of the kinds this may be: what the host gives for a default.
    fn of_its_kinds(&self) -> Abs {
        Abs {
            items: self.items.clone(),
            ..Abs::of(self.kinds)
        }
    }

    fn na() -> Abs {
        Abs::constant(&Value::NA)
    }

    /// Also what `other` may be; whether that is anything new.
    fn join(&mut self, other: &Abs) -> bool {
        let before = self.clone();
        self.items = match (self.may(TUPLE), other.may(TUPLE)) {
            (_, false) => self.items.take(),
            (false, true) => other.items.clone(),
            (true, true) => match (&self.items, &other.items) {
                (Some(a), Some(b)) if a.len() == b.len() => Some(Rc::new(
                    a.iter()
                        .zip(b.iter())
                        .map(|(a, b)| a.clone().joined(b))
                        .collect(),
                )),
                _ => None,
            },
        };
        self.kinds |= other.kinds;
        self.numbers = match (&self.numbers, &other.numbers) {
            (Numbers::Few(a), Numbers::Few(b)) => {
                let mut all = a.clone();
                all.extend(b.iter().copied());
                all.sort_unstable();
                all.dedup();
                if all.len() > FEW {
                    Numbers::Any
                } else {
                    Numbers::Few(all)
                }
            }
            _ => Numbers::Any,
        };
        *self != before
    }

    /// [`Abs::join`]; without patience a number that still changes is any
    /// number, in the slots of a tuple too.
    fn grow(&mut self, other: &Abs, patient: bool) -> bool {
        let changed = self.join(other);
        if changed && !patient {
            self.widen();
        }
        changed
    }

    fn widen(&mut self) {
        if self.may(NUM) {
            self.numbers = Numbers::Any;
        }
        if let Some(items) = &self.items {
            let items = items.iter().map(|i| {
                let mut i = i.clone();
                i.widen();
                i
            });
            self.items = Some(Rc::new(items.collect()));
        }
    }

    fn joined(mut self, other: &Abs) -> Abs {
        self.join(other);
        self
    }

    fn may(&self, kinds: u8) -> bool {
        self.kinds & kinds != 0
    }

    /// The constants the value may be, when it is always one of a few
    /// numbers.
    fn numbers(&self) -> Option<Vec<f64>> {
        match &self.numbers {
            Numbers::Few(n) if self.kinds == NUM => {
                Some(n.iter().map(|b| f64::from_bits(*b)).collect())
            }
            _ => None,
        }
    }
}

/// The values the parts of a program may hold, and which functions may
/// fail.
pub struct Facts<'p> {
    program: &'p Program,
    /// An input may be any value of its default's kind.
    any_input: bool,
    /// The bars may come to have one that is forming, where a request that is not
    /// made is met all the same ([`Expr::Skipped`]).
    forming: bool,
    slots: Vec<Abs>,
    locals: Vec<Abs>,
    temps: HashMap<u32, Abs>,
    returns: Vec<Abs>,
    /// Per function: evaluating a call of it may fail or be seen.
    functions: Vec<bool>,
    rounds: u32,
}

impl<'p> Facts<'p> {
    pub fn of(program: &'p Program, any_input: bool, forming: bool) -> Facts<'p> {
        let mut facts = Facts {
            program,
            any_input,
            forming,
            slots: vec![Abs::none(); program.slots.len()],
            locals: vec![Abs::none(); program.locals as usize],
            temps: HashMap::new(),
            returns: vec![Abs::none(); program.functions.len()],
            functions: vec![true; program.functions.len()],
            rounds: 0,
        };
        // Every round adds something to some value; what is still moving
        // after this many is left unknown.
        if !(0..64).any(|_| !facts.round()) {
            let any = Abs::of(ANY);
            facts.slots.fill(any.clone());
            facts.locals.fill(any.clone());
            facts.returns.fill(any.clone());
            facts.temps.values_mut().for_each(|t| *t = any.clone());
        }
        // From the functions that call none up (a body calls earlier ones
        // only: no recursion).
        for _ in 0..=program.functions.len() {
            let next: Vec<bool> = program
                .functions
                .iter()
                .map(|f| facts.body_fails(&f.body))
                .collect();
            if next == facts.functions {
                break;
            }
            facts.functions = next;
        }
        facts
    }

    // -----------------------------------------------------------------
    // The abstract run.

    fn round(&mut self) -> bool {
        self.rounds += 1;
        let program = self.program;
        let mut changed = self.body(&program.main, None);
        for (i, f) in program.functions.iter().enumerate() {
            for (slot, capture) in &f.captures {
                let v = match capture {
                    Capture::BarIndex => Abs::of(NUM),
                    Capture::Global(g) => self.slots[*g as usize].clone().joined(&Abs::of(UNDEF)),
                    Capture::Flag(_) => Abs::of(BOOL),
                };
                changed |= self.assign(*slot, &v);
            }
            changed |= self.body(&f.body, Some(i));
            // Falling off the end is na.
            changed |= self.returns[i].join(&Abs::na());
        }
        changed
    }

    /// The statements of a body; `function`: whose `return`s these are.
    fn body(&mut self, b: &'p Body, function: Option<usize>) -> bool {
        let mut changed = false;
        for s in &b.stmts {
            for step in &s.prelude {
                changed |= self.step(step);
            }
            for e in irwalk::own(s) {
                changed |= self.calls(e);
            }
            match &s.kind {
                StmtKind::Init { slot, value }
                | StmtKind::InitVar { slot, value }
                | StmtKind::Set { slot, value } => {
                    let v = self.value(value);
                    changed |= self.assign(*slot, &v);
                }
                StmtKind::SetField {
                    into: Some(local), ..
                } => {
                    changed |= self.locals[*local as usize].join(&Abs::of(ANY));
                }
                StmtKind::SetLocal { local, value } => {
                    let v = self.value(value);
                    changed |= self.assign_local(*local, &v);
                }
                StmtKind::Return(value) => {
                    if let Some(f) = function {
                        let mut v = self.value(value);
                        // `$.call` turns `undefined` into na.
                        if v.may(UNDEF) {
                            v.kinds &= !UNDEF;
                            v.join(&Abs::na());
                        }
                        changed |= self.returns[f].join(&v);
                    }
                }
                StmtKind::For(l) => {
                    let v = Abs::of(NUM).joined(&self.value(&l.from));
                    changed |= self.locals[l.counter as usize].join(&v);
                }
                StmtKind::ForIn(l) => {
                    for local in l.index.iter().chain([&l.value]) {
                        changed |= self.locals[*local as usize].join(&Abs::of(ANY));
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

    /// A value goes to a variable.
    fn assign(&mut self, slot: u32, v: &Abs) -> bool {
        let patient = self.rounds <= PATIENCE;
        self.slots[slot as usize].grow(v, patient)
    }

    fn assign_local(&mut self, local: u32, v: &Abs) -> bool {
        let patient = self.rounds <= PATIENCE;
        self.locals[local as usize].grow(v, patient)
    }

    fn step(&mut self, step: &'p Step) -> bool {
        match step {
            Step::Temp { id, expr } => {
                let changed = self.calls(expr);
                let v = self.value(expr);
                self.temps.entry(*id).or_insert_with(Abs::none).join(&v) | changed
            }
            Step::Record {
                temp, slot, expr, ..
            } => {
                let changed = self.calls(expr);
                let v = self.value(expr);
                let changed = self.assign(*slot, &v) | changed;
                self.temps.entry(*temp).or_insert_with(Abs::none).join(&v) | changed
            }
            Step::Capture { expr } => self.calls(expr),
            // Of a program for whichever call path is asked for.
            Step::Operand(o) => {
                let mut changed = false;
                for step in &o.steps {
                    changed |= self.step(step);
                }
                changed |= self.calls(&o.value);
                let v = self.value(&o.value);
                self.temps.entry(o.temp).or_insert_with(Abs::none).join(&v) | changed
            }
        }
    }

    /// What an expression passes on besides its value: arguments, records.
    fn calls(&mut self, e: &'p Expr) -> bool {
        let mut changed = false;
        let mut found: Vec<&'p Expr> = Vec::new();
        irwalk::expr(e, &mut |x| found.push(x));
        for x in found {
            match x {
                Expr::CallUser { func, args, .. } => {
                    let params = &self.program.functions[*func as usize].params;
                    for (slot, arg) in params.iter().zip(args) {
                        let v = self.value(arg);
                        changed |= self.assign(*slot, &v);
                    }
                }
                Expr::Record { slot, value, .. } => {
                    let v = self.value(value);
                    changed |= self.assign(*slot, &v);
                }
                Expr::Ta { args, .. } => {
                    for a in args {
                        if let TaSource::Record { slot, value } = &a.source {
                            let v = self.value(value);
                            changed |= self.assign(*slot, &v);
                        }
                    }
                }
                _ => {}
            }
        }
        changed
    }

    /// `x[n]`: a value of the store, or what stands before its first.
    fn history(&self, v: &Abs, offset: &Offset) -> Abs {
        match offset {
            Offset::Const(n) if *n == 0.0 => v.clone(),
            _ => {
                let before = if v.may(BOOL) { NUM | BOOL } else { NUM };
                match v.kinds {
                    0 => v.clone(),
                    _ if before == NUM => v.clone().joined(&Abs::na()),
                    _ => v.clone().joined(&Abs::of(before)),
                }
            }
        }
    }

    fn temp(&self, id: u32) -> Abs {
        self.temps.get(&id).cloned().unwrap_or_else(Abs::none)
    }

    /// What an expression's value may be.
    fn value(&self, e: &Expr) -> Abs {
        match e {
            Expr::Const(v) | Expr::Named { value: v, .. } => Abs::constant(v),
            Expr::Temp(id) => self.temp(*id),
            Expr::Local(id) => self.locals[*id as usize].clone(),
            Expr::Read { slot, offset } => self.history(&self.slots[*slot as usize], offset),
            Expr::Series { .. } => Abs::of(NUM),
            Expr::RecordRead { temp, offset, .. } => self.history(&self.temp(*temp), offset),
            Expr::Record { value, offset, .. } => self.history(&self.value(value), offset),
            Expr::Leftover => Abs::of(UNDEF),
            Expr::Now(_) | Expr::Back { .. } | Expr::Price { .. } | Expr::Two { .. } => {
                unreachable!("made behind every analysis")
            }
            Expr::BarState(_) | Expr::Native { .. } => Abs::of(BOOL),
            // A field the symbol does not have is `undefined`.
            Expr::Env(i) => match pine_std::environment::ty(&self.program.env[*i as usize]) {
                Some(Ty::Bool) => Abs::of(BOOL | UNDEF),
                Some(Ty::Int | Ty::Float) => Abs::of(NUM | UNDEF | NULL),
                _ => Abs::of(ANY),
            },
            Expr::Unary { op: UnOp::Not, .. } => Abs::of(BOOL),
            Expr::Unary { op, arg } => {
                self.computed(&[self.value(arg)], &|v| ops::unary(*op, &v[0]))
            }
            Expr::Binary { op, left, right } => {
                let (a, b) = (self.value(left), self.value(right));
                match op {
                    BinOp::Eq | BinOp::Ne | BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge => {
                        Abs::of(BOOL)
                    }
                    BinOp::Add if a.may(TEXT) || b.may(TEXT) => Abs::of(NUM | STR),
                    op => self.computed(&[a, b], &|v| ops::binary(*op, &v[0], &v[1])),
                }
            }
            Expr::Logical { left, right, .. } => self.value(left).joined(&self.value(right)),
            Expr::Cond {
                then, otherwise, ..
            } => self.value(then).joined(&self.value(otherwise)),
            Expr::Call { f, site, args } => {
                let site = &self.program.sites[*site as usize];
                let values: Vec<Abs> = args.iter().map(|a| self.value(a)).collect();
                self.call(site, &values, &|v| {
                    f(&mut State::new(BarData::default()), site, v).unwrap_or(Value::Undef)
                })
            }
            Expr::Data { .. } => Abs::of(NUM),
            Expr::Ta { site, args, .. } => {
                let name = &*self.program.sites[*site as usize].name;
                let bands = |n: usize| Abs::tuple(vec![Abs::of(NUM); n]).joined(&Abs::of(NUM));
                match pine_std::ta::function(name).map(|d| d.returns) {
                    Some(TaReturns::Tuple(n)) => bands(n),
                    _ if name == "ta.vwap" && args.len() == 3 => bands(3),
                    Some(TaReturns::Float | TaReturns::Int) => Abs::of(NUM),
                    Some(TaReturns::Bool) => Abs::of(BOOL),
                    Some(TaReturns::Arg(i)) => match args.get(i) {
                        Some(a) => self.argument(a).joined(&Abs::of(NUM | UNDEF)),
                        None => Abs::of(ANY),
                    },
                    _ => Abs::of(ANY),
                }
            }
            Expr::CallUser { func, .. } => self.returns[*func as usize].clone(),
            Expr::New { .. } => Abs::of(OBJ),
            Expr::CopyObject(_) => Abs::of(OBJ | UNDEF),
            Expr::First { .. } => Abs::of(ANY),
            Expr::Tuple(items) => Abs::tuple(items.iter().map(|i| self.value(i)).collect()),
            Expr::ToTuple { value, arity, .. } => self.to_tuple(&self.value(value), *arity),
            Expr::TupleGet { tuple, index } => {
                let v = self.value(tuple);
                match (&v.items, v.kinds) {
                    (Some(items), TUPLE) => items.get(*index).cloned().unwrap_or(Abs::of(UNDEF)),
                    (_, 0) => Abs::none(),
                    _ => Abs::of(ANY),
                }
            }
            Expr::Skipped { value, .. } => self.value(value),
            Expr::Field { .. } | Expr::Method { .. } | Expr::Request { .. } => Abs::of(ANY),
        }
    }

    /// The value of a built-in's call; `run` calls it.
    fn call(&self, site: &CallSite, values: &[Abs], run: &dyn Fn(&[Value]) -> Value) -> Abs {
        let name = &*site.name;
        if is_input(site) {
            let default = site.params.iter().position(|p| *p == "defval");
            return match default {
                Some(i) if name != "input.color" && name != "input.symbol" => {
                    match self.any_input {
                        true => values[i].of_its_kinds(),
                        false => values[i].clone(),
                    }
                }
                _ => Abs::of(ANY),
            };
        }
        match name {
            _ if is_drawing(name) => return Abs::of(ANY),
            "na" | "bool" => return Abs::of(BOOL),
            pine_std::core::MERGE => return merged(&site.id, &values[0]),
            // Its argument, or the replacement.
            "nz" => {
                let default = Abs::constant(&Value::Num(0.0));
                let replacement = values.get(1).unwrap_or(&default);
                return values
                    .first()
                    .map_or(Abs::of(ANY), |v| v.clone().joined(replacement));
            }
            _ if pure_number(name) => return self.computed(values, run),
            _ => {}
        }
        match pine_std::function(name).map(|d| d.returns) {
            Some(Returns::Bool) => Abs::of(BOOL),
            Some(Returns::Int | Returns::Float | Returns::Numeric | Returns::Round) => Abs::of(NUM),
            Some(Returns::Str | Returns::Color) => Abs::of(STR | NUM),
            _ => Abs::of(ANY),
        }
    }

    /// `$.toTuple(value, arity)`.
    fn to_tuple(&self, v: &Abs, arity: usize) -> Abs {
        let anything = || Abs::tuple(vec![Abs::of(ANY); arity]);
        if v.kinds == 0 {
            return Abs::none();
        }
        if !v.may(TUPLE) {
            return Abs::tuple(vec![Abs::na(); arity]);
        }
        let Some(items) = &v.items else {
            return anything();
        };
        // `[[a, b]]`, or `[a, b]`.
        let items = match &items[..] {
            [one] if one.kinds == TUPLE => match &one.items {
                Some(inner) => inner,
                None => return anything(),
            },
            [first, ..] if first.may(TUPLE) => return anything(),
            _ => items,
        };
        Abs::tuple(items.iter().map(|i| i.clone().joined(&Abs::na())).collect())
    }

    fn argument(&self, a: &TaArg) -> Abs {
        let v = match &a.source {
            TaSource::Series(_) => Abs::of(NUM),
            TaSource::Slot(slot) => self.slots[*slot as usize].clone(),
            TaSource::Record { value, .. } | TaSource::Value(value) => self.value(value),
        };
        if a.offset == 0.0 && a.dynamic.is_none() || v.kinds == 0 {
            v
        } else {
            v.joined(&Abs::na())
        }
    }

    /// An operation that gives a number: computed when its operands are few
    /// constants.
    fn computed(&self, operands: &[Abs], f: &dyn Fn(&[Value]) -> Value) -> Abs {
        if operands.iter().any(|a| a.kinds == 0) {
            return Abs::none();
        }
        let constants: Option<Vec<Vec<f64>>> = operands.iter().map(Abs::numbers).collect();
        let constants = match constants {
            Some(c) if c.iter().map(Vec::len).product::<usize>() <= COMBINATIONS => c,
            _ => return Abs::of(NUM),
        };
        let mut out = Abs::none();
        let mut index = vec![0usize; constants.len()];
        loop {
            let values: Vec<Value> = index
                .iter()
                .zip(&constants)
                .map(|(i, c)| Value::Num(c[*i]))
                .collect();
            out.join(&Abs::constant(&f(&values)));
            // The next combination.
            let mut k = 0;
            loop {
                if k == index.len() {
                    return out;
                }
                index[k] += 1;
                if index[k] < constants[k].len() {
                    break;
                }
                index[k] = 0;
                k += 1;
            }
        }
    }

    // -----------------------------------------------------------------
    // What may fail.

    fn body_fails(&self, b: &Body) -> bool {
        b.stmts.iter().any(|s| {
            // A loop has a time limit; a field is an object's.
            matches!(
                &s.kind,
                StmtKind::For(_)
                    | StmtKind::ForIn(_)
                    | StmtKind::While { .. }
                    | StmtKind::SetField { .. }
            ) || s.prelude.iter().any(|step| match step {
                Step::Temp { expr, .. } | Step::Record { expr, .. } => self.fails(expr),
                Step::Capture { .. } | Step::Operand(_) => true,
            }) || irwalk::own(s).into_iter().any(|e| self.fails(e))
                || irwalk::blocks(s).into_iter().any(|b| self.body_fails(b))
        })
    }

    fn offset_fails(&self, o: &Offset) -> bool {
        match o {
            Offset::Const(_) => false,
            Offset::Checked { value, limit, .. } => !self.value(value).numbers().is_some_and(|n| {
                n.iter()
                    .all(|n| n.is_nan() || (0.0..=f64::from(*limit)).contains(n))
            }),
        }
    }

    /// Whether evaluating an expression may raise an error, or do something
    /// that other code can see.
    pub fn fails(&self, e: &Expr) -> bool {
        let mut failing = false;
        irwalk::children(e, &mut |c| failing = failing || self.fails(c));
        if failing {
            return true;
        }
        match e {
            Expr::Read { offset, .. }
            | Expr::Series { offset, .. }
            | Expr::RecordRead { offset, .. }
            | Expr::Record { offset, .. } => self.offset_fails(offset),
            Expr::Binary {
                op: BinOp::Add,
                left,
                right,
            } => self.value(left).may(TEXT) || self.value(right).may(TEXT),
            Expr::Call { site, args, .. } => {
                let site = &self.program.sites[*site as usize];
                match &*site.name {
                    _ if is_input(site) => false,
                    // Anything but a number is an error.
                    "int" | "float" => args.len() != 1 || self.value(&args[0]).may(ANY & !NUM),
                    "na" | "nz" | "bool" | pine_std::core::MERGE | pine_std::core::UNMADE => false,
                    pine_std::core::INTRABAR => site.id.starts_with('?'),
                    // Outputs of the script's body: a slice has none, nor
                    // drawings; their getters give na.
                    name if is_output(name) || is_drawing(name) => false,
                    "ticker.new" => false,
                    name => !pure_number(name),
                }
            }
            // The built-in variables every path shares accumulate on the
            // bars any of them runs.
            Expr::Ta {
                site, args, main, ..
            } => {
                *main
                    || args
                        .iter()
                        .any(|a| a.dynamic.as_ref().is_some_and(|o| self.offset_fails(o)))
                    || !self.safe_ta(&self.program.sites[*site as usize].name, args)
            }
            Expr::CallUser { func, .. } => self.functions[*func as usize],
            // `undefined[k]` is a TypeError.
            Expr::TupleGet { tuple, .. } => self.value(tuple).kinds != TUPLE,
            // A request counts in the limit, its data may be missing.
            Expr::Method { .. } | Expr::Request { .. } | Expr::Data { .. } | Expr::Field { .. } => {
                true
            }
            Expr::Env(i) => pine_std::environment::is_forecast(&self.program.env[*i as usize]),
            // Not of a value that is no collection.
            Expr::First { entries, .. } => !entries,
            Expr::Skipped { .. } => self.forming,
            _ => false,
        }
    }

    /// Whether a stateful built-in cannot fail with these arguments.
    fn safe_ta(&self, name: &str, args: &[TaArg]) -> bool {
        let Some((_, lengths, known)) = SAFE_TA.iter().find(|(n, ..)| *n == name) else {
            return false;
        };
        let constants = |i: usize| match args.get(i) {
            None => Some(Vec::new()),
            Some(a) => self.argument(a).numbers(),
        };
        let whole = |n: &f64| n.fract() == 0.0 && (1.0..=5000.0).contains(n);
        if name == "ta.supertrend"
            && !constants(0).is_some_and(|n| !n.is_empty() && n.iter().all(|n| *n > 0.0))
        {
            return false;
        }
        lengths
            .iter()
            .all(|i| constants(*i).is_some_and(|n| n.iter().all(whole)))
            && known
                .iter()
                .all(|i| constants(*i).is_some_and(|n| n.iter().all(|n| n.is_finite())))
    }
}

/// The stateful built-ins that cannot fail when the arguments named here
/// are known: whole numbers from 1 to 5000 (lengths), then finite numbers.
const SAFE_TA: &[(&str, &[usize], &[usize])] = &[
    ("ta.sma", &[1], &[]),
    ("ta.ema", &[1], &[]),
    ("ta.rma", &[1], &[]),
    ("ta.wma", &[1], &[]),
    ("ta.vwma", &[1], &[]),
    ("ta.swma", &[], &[]),
    ("ta.change", &[1], &[]),
    ("ta.mom", &[1], &[]),
    ("ta.roc", &[1], &[]),
    ("ta.crossover", &[], &[]),
    ("ta.crossunder", &[], &[]),
    ("ta.cross", &[], &[]),
    ("ta.highest", &[1], &[]),
    ("ta.lowest", &[1], &[]),
    ("ta.highestbars", &[1], &[]),
    ("ta.lowestbars", &[1], &[]),
    ("ta.stdev", &[1], &[]),
    ("ta.variance", &[1], &[]),
    ("ta.dev", &[1], &[]),
    ("ta.barssince", &[], &[]),
    ("ta.cum", &[], &[]),
    ("ta.rsi", &[1], &[]),
    ("ta.tr", &[], &[]),
    ("ta.atr", &[0], &[]),
    ("ta.rising", &[1], &[]),
    ("ta.falling", &[1], &[]),
    ("fixnan", &[], &[]),
    ("ta.linreg", &[1], &[2]),
    ("ta.macd", &[1, 2, 3], &[]),
    ("ta.bb", &[1], &[2]),
    ("ta.bbw", &[1], &[2]),
    ("ta.kc", &[1], &[2]),
    ("ta.kcw", &[1], &[2]),
    ("ta.stoch", &[3], &[]),
    ("ta.cci", &[1], &[]),
    ("ta.mfi", &[1], &[]),
    ("ta.median", &[1], &[]),
    ("ta.range", &[1], &[]),
    ("ta.correlation", &[2], &[]),
    ("ta.wpr", &[0], &[]),
    ("math.sum", &[1], &[]),
    ("ta.max", &[], &[]),
    ("ta.min", &[], &[]),
    // Of these the ones that fail at all do so for a length that is no whole
    // number from 1 on, or one longer than any here (`pine-std/src/ta.rs`).
    ("ta.percentrank", &[1], &[]),
    ("ta.percentile_linear_interpolation", &[1], &[2]),
    ("ta.percentile_nearest_rank", &[1], &[2]),
    ("ta.mode", &[1], &[]),
    ("ta.rci", &[1], &[]),
    ("ta.cog", &[1], &[]),
    ("ta.cmo", &[1], &[]),
    ("ta.tsi", &[1, 2], &[]),
    ("ta.hma", &[1], &[]),
    ("ta.alma", &[1], &[2, 3]),
    ("ta.dmi", &[0, 1], &[]),
    ("ta.sar", &[], &[0, 1, 2]),
    ("ta.pivothigh", &[1, 2], &[]),
    ("ta.pivotlow", &[1, 2], &[]),
    ("ta.valuewhen", &[], &[2]),
    // And for a factor that is not above 0 ([`Facts::safe_ta`]).
    ("ta.supertrend", &[1], &[0]),
];

/// `input.*()`: its default, or a value of the default's kind.
fn is_input(site: &CallSite) -> bool {
    (&*site.name == "input" || site.name.starts_with("input.")) && site.id.starts_with("in_")
}

/// What a request gives in the chart's types (`core::merge_request`).
fn merged(mask: &str, value: &Abs) -> Abs {
    let slot = |kind: char, v: &Abs| match kind {
        '1' => Abs::of(BOOL),
        's' if v.kinds == 0 => Abs::none(),
        's' => v.clone().joined(&Abs::of(STR)),
        _ => v.clone(),
    };
    match mask {
        "bool" => Abs::of(BOOL),
        "string" => slot('s', value),
        mask => {
            let at = |k: usize| match &value.items {
                Some(items) if value.kinds == TUPLE => {
                    items.get(k).cloned().unwrap_or(Abs::of(UNDEF))
                }
                _ if value.kinds == 0 => Abs::none(),
                _ => Abs::of(ANY),
            };
            Abs::tuple(
                mask.chars()
                    .enumerate()
                    .map(|(k, kind)| slot(kind, &at(k)))
                    .collect(),
            )
        }
    }
}

/// `plot()` and its like: recorded, never failing.
pub(crate) fn is_output(name: &str) -> bool {
    matches!(
        name,
        "plot"
            | "plotshape"
            | "plotchar"
            | "plotarrow"
            | "plotbar"
            | "plotcandle"
            | "bgcolor"
            | "barcolor"
            | "hline"
            | "fill"
            | "alertcondition"
    )
}

/// A function of a drawing or a point that never fails: not one that checks
/// where a box is or how a line is placed.
fn is_drawing(name: &str) -> bool {
    match pine_std::catalogue::Drawing::of(name) {
        Some(_) => !crate::drawings::is_framed(name),
        None => name.starts_with("chart.point.") && name != "chart.point.copy",
    }
}

/// A built-in without state that gives a number and never fails (`int` and
/// `float` do on anything but a number).
fn pure_number(name: &str) -> bool {
    match name.strip_prefix("math.") {
        Some(m) => !matches!(m, "random" | "sum" | "round_to_mintick"),
        None => matches!(name, "int" | "float"),
    }
}
