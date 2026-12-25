// SPDX-License-Identifier: AGPL-3.0-only

//! Arrays in the compiler (M2 phase 5; DESIGN.md §1.8.6, §1.11.5, §4 T40,
//! T51): the two passes of the JavaScript transformer that decide how array
//! code is written, method calls, and `for … in`.
//!
//! - PineTS's `TypeInferencePass` (`PJ` in the bundle) follows which names
//!   hold integers, in source order, and turns `array.from(...)` of int
//!   arguments into `array.__from_int(...)` (an int array: `join`
//!   truncates, a pushed fraction is an error). [`from_int_sites`].
//! - The static receiver types (`setVarStaticType` over every declaration,
//!   by name, `zx`/`jx`): a name declared with `array.new*`, `array.from`,
//!   `array.copy` (or a `?:` of two of them) or annotated `array<T>`/`T[]`
//!   is an array everywhere. A method call on it is
//!   `$.stockCollectionReceiver(id, "array", "get", frame).get(args)` (the
//!   receiver checked, RE10052 for na); on any other receiver it is
//!   `$.get(id, 0)?.get?.(args)` (na gives `undefined`). [`static_arrays`].
//! - A method call stays where it is written (not hoisted) and passes its
//!   arguments as values; the namespace form (`array.get(id, i)`) is
//!   hoisted with `array.param` records, like every namespace call.

use std::collections::{HashMap, HashSet};

use pine_std::catalogue::{Accepts, Drawing, FunctionDef, Returns};
use pine_std::{Elem, Ty};
use pine_syntax::ast::{
    self, BinaryOp, DeclMode, Else, ElseExpr, ExprKind, ForTarget, Pos, StmtKind as AstStmt,
    UnaryOp,
};
use pine_vm::interp::CHAINED;
use pine_vm::ir::{Body, Expr, ForInLoop, Offset, StmtKind};
use pine_vm::BuiltinFn;

use crate::control::Tails;
use crate::lower::{unsupported, Binding, Cx, Lowering, Storage};
use crate::CompileError;

// ---------------------------------------------------------------------
// TypeInferencePass (`PJ`).

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum IntNess {
    Not,
    Int,
    Const,
}

fn hx(a: IntNess, b: IntNess) -> IntNess {
    if a != IntNess::Not && b != IntNess::Not {
        IntNess::Int
    } else {
        IntNess::Not
    }
}

/// `NJ`: the built-in names that hold integers.
const INT_NAMES: &[&str] = &[
    "aggressor_side",
    "time_tradingday",
    "last_bar_time",
    "bar_index",
    "last_bar_index",
    "time",
    "time_close",
    "timenow",
    "year",
    "month",
    "weekofyear",
    "dayofmonth",
    "dayofweek",
    "hour",
    "minute",
    "second",
];

/// `RJ`: the calls that return integers.
const INT_CALLS: &[&str] = &[
    "input.int",
    "math.floor",
    "math.ceil",
    "array.size",
    "matrix.rows",
    "matrix.columns",
    "str.length",
    "timestamp",
    "ta.barssince",
    "ta.highestbars",
    "ta.lowestbars",
];

struct Pj {
    stack: Vec<HashMap<String, IntNess>>,
    assigned: HashSet<String>,
    sites: HashSet<(u32, i32)>,
    intrabars: HashMap<(u32, i32), Vec<bool>>,
    zero: HashMap<String, bool>,
}

/// The positions of the `array.from(...)` calls PineTS writes
/// `array.__from_int(...)`; and of the `request.security_lower_tf()` calls whose
/// operand, or a slot of it, is known to be an int, which of them are
/// (`_stockIntIntrabars`).
#[allow(clippy::type_complexity)]
pub(crate) fn from_int_sites(
    stmts: &[ast::Stmt],
) -> (HashSet<(u32, i32)>, HashMap<(u32, i32), Vec<bool>>) {
    let mut assigned = HashSet::new();
    crate::walk::statements(stmts, &mut |s| match &s.kind {
        AstStmt::Assign(a) => {
            if let ExprKind::Ident { name, .. } = &a.target.kind {
                assigned.insert(name.clone());
            }
        }
        AstStmt::ForRange(f) => {
            assigned.insert(f.var.text.clone());
        }
        _ => {}
    });
    // Loops used as values hold their counters too.
    crate::walk::expressions(stmts, &mut |e| {
        if let ExprKind::ForRange(f) = &e.kind {
            assigned.insert(f.var.text.clone());
        }
    });
    let mut pj = Pj {
        stack: vec![HashMap::new()],
        assigned,
        sites: HashSet::new(),
        intrabars: HashMap::new(),
        zero: HashMap::new(),
    };
    pj.stmts(stmts, false);
    (pj.sites, pj.intrabars)
}

impl Pj {
    fn get(&self, name: &str) -> Option<IntNess> {
        self.stack.iter().rev().find_map(|s| s.get(name).copied())
    }

    fn set(&mut self, name: &str, v: IntNess) {
        self.stack
            .last_mut()
            .expect("a scope")
            .insert(name.to_string(), v);
    }

    fn assign(&mut self, name: &str, v: IntNess) {
        for scope in self.stack.iter_mut().rev() {
            if let Some(old) = scope.get_mut(name) {
                *old = hx(*old, v);
                return;
            }
        }
        self.set(name, hx(v, v));
    }

    /// `tail`: the value of the last one is used (a function's, the branch
    /// of a declaration's `if`).
    fn stmts(&mut self, stmts: &[ast::Stmt], tail: bool) {
        for (i, s) in stmts.iter().enumerate() {
            self.stmt(s, tail && i + 1 == stmts.len());
        }
    }

    /// PineTS visits the arguments of a call and the object of its callee,
    /// not a function called where it is written: what is inside
    /// `(() => {…})()` is not seen at all ([`Pj::expr`]). An `if`, a `while`,
    /// a `for` and a `switch` without a discriminant are JavaScript
    /// statements where nothing reads their value.
    fn stmt(&mut self, s: &ast::Stmt, tail: bool) {
        match &s.kind {
            AstStmt::Expr(e) => match &e.pinets_node().kind {
                ExprKind::Switch(sw) if sw.discriminant.is_none() && !tail => {
                    for c in &sw.cases {
                        if let Some(t) = &c.test {
                            self.expr(t);
                        }
                        self.stmts(&c.body, false);
                    }
                }
                _ => {
                    self.expr(e);
                }
            },
            AstStmt::VarDecl(d) => {
                for x in &d.declarators {
                    // `x = NaN; if (c) {…; x = v} else {…}`.
                    if let ExprKind::If(ifx) = &x.init.pinets_node().kind {
                        if crate::lower::needs_iife(ifx) {
                            self.set(&x.name.text, IntNess::Not);
                            self.expr(&ifx.test);
                            self.stmts(&ifx.then, true);
                            match &ifx.otherwise {
                                Some(ElseExpr::If(e)) => {
                                    self.expr(e);
                                }
                                Some(ElseExpr::Block(b)) => self.stmts(b, true),
                                None => {}
                            }
                            continue;
                        }
                    }
                    let mut p = self.expr(&x.init);
                    if p == IntNess::Const
                        && (x.mode != DeclMode::Plain || self.assigned.contains(&x.name.text))
                    {
                        p = IntNess::Int;
                    }
                    self.set(&x.name.text, p);
                }
            }
            AstStmt::Assign(a) => {
                let h = self.expr(&a.value);
                match &a.target.kind {
                    ExprKind::Ident { name, .. } => self.assign(name, h),
                    _ => {
                        self.expr(&a.target);
                    }
                }
            }
            AstStmt::Tuple(t) => {
                self.expr(&t.init);
            }
            AstStmt::Function(f) => {
                self.stack.push(HashMap::new());
                for p in &f.params {
                    self.set(&p.name.text, IntNess::Not);
                }
                let body = crate::func::flatten(&f.body);
                let mut last = IntNess::Not;
                for (i, st) in body.iter().enumerate() {
                    let tail = i + 1 == body.len();
                    if tail {
                        if let AstStmt::Expr(e) = &st.kind {
                            last = self.expr(e);
                            continue;
                        }
                    }
                    self.stmt(st, tail);
                }
                self.stack.pop();
                if f.params.is_empty() {
                    let name = &f.name.text;
                    let int = !self.zero.contains_key(name)
                        && body.len() == 1
                        && matches!(body[0].kind, AstStmt::Expr(_))
                        && last != IntNess::Not;
                    self.zero.insert(name.clone(), int);
                }
            }
            AstStmt::If(i) => self.if_stmt(i, tail),
            AstStmt::ForRange(f) => self.for_range(f, tail),
            AstStmt::ForIn(f) => self.for_in(f, tail),
            AstStmt::While(w) => {
                self.expr(&w.test);
                self.stmts(&w.body, tail);
            }
            AstStmt::Once(o) => {
                if let Some(t) = &o.test {
                    self.expr(t);
                }
                self.stmts(&o.body, false);
            }
            AstStmt::Sequence(items) => self.stmts(items, tail),
            _ => {}
        }
    }

    fn if_stmt(&mut self, i: &ast::IfStmt, tail: bool) {
        self.expr(&i.test);
        self.stmts(&i.then, tail);
        match i.otherwise.as_deref() {
            Some(Else::If(inner)) => self.if_stmt(inner, tail),
            Some(Else::Block(b)) => self.stmts(b, tail),
            None => {}
        }
    }

    /// `for (let i = from; i <= to; i++)`: the counter is assigned, so a
    /// constant start makes it an int.
    fn for_range(&mut self, f: &ast::ForRange, tail: bool) {
        let mut p = self.expr(&f.from);
        if p == IntNess::Const {
            p = IntNess::Int;
        }
        self.set(&f.var.text, p);
        self.expr(&f.to);
        if let Some(s) = &f.step {
            self.expr(s);
        }
        self.stmts(&f.body, tail);
    }

    fn for_in(&mut self, f: &ast::ForIn, tail: bool) {
        if let ForTarget::Name(n) = &f.target {
            self.set(&n.text, IntNess::Not);
        }
        self.expr(&f.iterable);
        self.stmts(&f.body, tail);
    }

    fn expr(&mut self, e: &ast::Expr) -> IntNess {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::Number { value, raw } => {
                if value.is_finite() && value.fract() == 0.0 && !raw.contains(['.', 'e', 'E']) {
                    IntNess::Const
                } else {
                    IntNess::Not
                }
            }
            ExprKind::Ident { name, .. } => {
                if INT_NAMES.contains(&name.as_str()) {
                    IntNess::Int
                } else {
                    self.get(name).unwrap_or(IntNess::Not)
                }
            }
            ExprKind::Unary { op, operand } => {
                let k = self.expr(operand);
                match op {
                    UnaryOp::Neg | UnaryOp::Plus => k,
                    _ => IntNess::Not,
                }
            }
            ExprKind::Binary { op, left, right } => {
                let h = self.expr(left);
                let p = self.expr(right);
                match op {
                    BinaryOp::Add | BinaryOp::Sub | BinaryOp::Mul | BinaryOp::Mod => {
                        if h == IntNess::Const && p == IntNess::Const {
                            IntNess::Const
                        } else {
                            hx(h, p)
                        }
                    }
                    _ => IntNess::Not,
                }
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                self.expr(test);
                let a = self.expr(then);
                let b = self.expr(otherwise);
                hx(a, b)
            }
            ExprKind::Call {
                callee,
                generic,
                args,
            } => {
                if let ExprKind::Member { object, .. } = &callee.pinets_node().kind {
                    self.expr(object);
                }
                let mut kinds = Vec::new();
                let mut named = false;
                for a in args {
                    let k = self.expr(&a.value);
                    if a.name.is_some() {
                        named = true;
                    } else {
                        kinds.push(k);
                    }
                }
                // Named arguments are one object literal: not an int.
                if named {
                    kinds.push(IntNess::Not);
                }
                let name = ast::pinets_callee_name(callee, generic.as_ref()).unwrap_or_default();
                if name == "array.from"
                    && !kinds.is_empty()
                    && kinds.iter().all(|k| *k != IntNess::Not)
                {
                    self.sites.insert((e.pos.line, e.pos.column));
                }
                if name == "request.security_lower_tf" {
                    self.intrabars(e.pos, args);
                }
                if name == "int"
                    || INT_CALLS.contains(&name.as_str())
                    || (args.is_empty() && self.zero.get(&name) == Some(&true))
                {
                    IntNess::Int
                } else {
                    IntNess::Not
                }
            }
            ExprKind::Index { object, index } => {
                self.expr(object);
                self.expr(index);
                IntNess::Not
            }
            ExprKind::Member { object, .. } => {
                self.expr(object);
                IntNess::Not
            }
            ExprKind::Tuple(items) => {
                for i in items {
                    self.expr(i);
                }
                IntNess::Not
            }
            // `test ? a : b`; without an `else`, `null` or `false`.
            ExprKind::If(ifx) if !crate::lower::needs_iife(ifx) => {
                self.expr(&ifx.test);
                let a = self.branch(&ifx.then);
                let b = match &ifx.otherwise {
                    Some(ElseExpr::If(e)) => self.expr(e),
                    Some(ElseExpr::Block(b)) => self.branch(b),
                    None => IntNess::Not,
                };
                hx(a, b)
            }
            // Any other `if`, a `switch` and a loop used as a value are
            // `(() => {…})()`.
            _ => IntNess::Not,
        }
    }

    /// `_stockIntIntrabars`: the third argument's slots that are ints. The code
    /// generator has put named arguments in their places.
    fn intrabars(&mut self, pos: ast::Pos, args: &[ast::Arg]) {
        let named = |a: &&ast::Arg| a.name.as_ref().is_some_and(|n| n.text == "expression");
        let third = args.get(2).filter(|a| a.name.is_none());
        let Some(operand) = args.iter().find(named).or(third) else {
            return;
        };
        let ints = match &operand.value.pinets_node().kind {
            ExprKind::Tuple(items) => items.iter().map(|i| self.expr(i) != IntNess::Not).collect(),
            _ => vec![self.expr(&operand.value) != IntNess::Not],
        };
        if ints.contains(&true) {
            self.intrabars.insert((pos.line, pos.column), ints);
        }
    }

    /// The one expression of a branch.
    fn branch(&mut self, stmts: &[ast::Stmt]) -> IntNess {
        match crate::lower::single_value(stmts) {
            Some(e) => self.expr(e),
            None => {
                self.stmts(stmts, true);
                IntNess::Not
            }
        }
    }
}

// ---------------------------------------------------------------------
// Static receiver types (`zx`, `jx`).

/// `zx(init)`: a constructor of a collection namespace.
fn constructs_array(e: &ast::Expr) -> bool {
    let e = e.pinets_node();
    match &e.kind {
        ExprKind::Call {
            callee, generic, ..
        } => {
            let name = ast::pinets_callee_name(callee, generic.as_ref()).unwrap_or_default();
            match name.strip_prefix("array.") {
                Some(m) => m == "new" || m == "copy" || m == "from" || m.starts_with("new_"),
                None => false,
            }
        }
        ExprKind::Ternary {
            then, otherwise, ..
        } => constructs_array(then) && constructs_array(otherwise),
        _ => false,
    }
}

/// `jx(type)` is `array`: `array<T>`, `T[]`.
pub(crate) fn array_annotation(text: &str) -> Option<Elem> {
    let t = text.trim();
    let t = t
        .strip_prefix("const ")
        .or_else(|| t.strip_prefix("input "))
        .or_else(|| t.strip_prefix("simple "))
        .or_else(|| t.strip_prefix("series "))
        .unwrap_or(t)
        .trim();
    let inner = match t.strip_suffix("[]") {
        Some(inner) => inner,
        None => t.strip_prefix("array<")?.strip_suffix('>')?,
    };
    Elem::from_name(inner.trim())
}

/// The array functions an array of drawings takes: those that only move elements.
fn moves_elements(name: &str) -> bool {
    matches!(
        name.strip_prefix("array."),
        Some(
            "size"
                | "get"
                | "set"
                | "push"
                | "pop"
                | "shift"
                | "unshift"
                | "insert"
                | "remove"
                | "clear"
                | "first"
                | "last"
                | "copy"
                | "includes"
                | "indexof"
                | "lastindexof"
                | "reverse"
                | "concat"
                | "fill"
                | "slice"
        )
    )
}

/// `matrix<T>` annotations.
pub(crate) fn matrix_annotation(text: &str) -> Option<Elem> {
    let t = text.trim();
    let t = t
        .strip_prefix("const ")
        .or_else(|| t.strip_prefix("input "))
        .or_else(|| t.strip_prefix("simple "))
        .or_else(|| t.strip_prefix("series "))
        .unwrap_or(t)
        .trim();
    let inner = t.strip_prefix("matrix<")?.strip_suffix('>')?;
    Elem::from_name(inner.trim())
}

/// `map<K, V>` annotations.
pub(crate) fn map_annotation(text: &str) -> Option<(Elem, Elem)> {
    let t = text.trim();
    let t = t
        .strip_prefix("const ")
        .or_else(|| t.strip_prefix("input "))
        .or_else(|| t.strip_prefix("simple "))
        .or_else(|| t.strip_prefix("series "))
        .unwrap_or(t)
        .trim();
    let inner = t.strip_prefix("map<")?.strip_suffix('>')?;
    let (k, v) = inner.split_once(',')?;
    Some((Elem::from_name(k.trim())?, Elem::from_name(v.trim())?))
}

/// The names the transformer types `array`, `map` or `matrix`: by name, over
/// the whole script. The last declaration that gives a type wins, wherever it
/// stands: a constructor, or an annotation of any type but the script's own
/// (`var float m = 0.0` in one function takes the check from `m.put(…)` in
/// another above it).
pub(crate) fn static_arrays(stmts: &[ast::Stmt]) -> HashMap<String, &'static str> {
    let mut out = HashMap::new();
    crate::walk::statements(stmts, &mut |s| {
        if let AstStmt::VarDecl(d) = &s.kind {
            for x in &d.declarators {
                let name = &x.name.text;
                if let Some(kind) = constructs(&x.init) {
                    out.insert(name.clone(), kind);
                }
                let Some(t) = x.ty.as_deref().map(str::trim) else {
                    continue;
                };
                if t.is_empty() || t.starts_with(|c: char| c.is_ascii_uppercase()) {
                    continue;
                }
                let last = t.split('<').next().unwrap_or("");
                match last.split_whitespace().last() {
                    _ if t.ends_with("[]") => out.insert(name.clone(), "array"),
                    Some("array") => out.insert(name.clone(), "array"),
                    Some("map") => out.insert(name.clone(), "map"),
                    Some("matrix") => out.insert(name.clone(), "matrix"),
                    _ => out.remove(name),
                };
            }
        }
    });
    out
}

/// `zx(init)` for arrays and maps.
fn constructs(e: &ast::Expr) -> Option<&'static str> {
    if constructs_array(e) {
        return Some("array");
    }
    let e = e.pinets_node();
    match &e.kind {
        ExprKind::Call {
            callee, generic, ..
        } => {
            let name = ast::pinets_callee_name(callee, generic.as_ref()).unwrap_or_default();
            let constructor =
                |m: &str| m == "new" || m == "copy" || m == "from" || m.starts_with("new_");
            match (name.strip_prefix("map."), name.strip_prefix("matrix.")) {
                (Some(m), _) if constructor(m) => Some("map"),
                (_, Some(m)) if constructor(m) => Some("matrix"),
                _ => None,
            }
        }
        ExprKind::Ternary {
            then, otherwise, ..
        } => {
            let a = constructs(then)?;
            (constructs(otherwise) == Some(a)).then_some(a)
        }
        _ => None,
    }
}

/// The array methods a script may call (the namespace functions with the
/// array first).
fn is_method(m: &str) -> bool {
    !(m == "new" || m.starts_with("new_") || m == "from" || m == "__from_int")
}

/// A collection function's named arguments in the places of its parameters
/// (`Nj`, `ae` of the bundle: looked up in the call), `None` where there is
/// none; `skip`: the receiver takes the first. The original evaluates them as
/// they are written: refused where that could be told.
pub(crate) fn by_name(
    def: &FunctionDef,
    args: &[ast::Arg],
    skip: usize,
) -> Result<Option<Vec<ast::Arg>>, CompileError> {
    let Some(first) = args.iter().position(|a| a.name.is_some()) else {
        return Ok(None);
    };
    let refused = || {
        unsupported(
            format!("these named arguments of {}()", def.name),
            args[first].start,
        )
    };
    let mut places = Vec::with_capacity(args.len());
    for (i, arg) in args.iter().enumerate() {
        places.push(match &arg.name {
            None if i > first => return Err(refused()),
            None => i + skip,
            Some(n) => {
                let known = def.params.iter().skip(skip).position(|p| *p == n.text);
                known.ok_or_else(refused)? + skip
            }
        });
    }
    let moved = places.windows(2).any(|w| w[0] > w[1]);
    if moved {
        let plain = |a: &&ast::Arg| {
            let kind = &a.value.pinets_node().kind;
            matches!(
                kind,
                ExprKind::Ident { .. }
                    | ExprKind::Number { .. }
                    | ExprKind::String { .. }
                    | ExprKind::Bool(_)
            )
        };
        let calls = args.iter().any(|a| crate::lower::has_call(&a.value));
        if calls && args.iter().filter(|a| !plain(a)).count() > 1 {
            return Err(refused());
        }
    }
    let mut moved: Vec<(usize, &ast::Arg)> = places.into_iter().zip(args).collect();
    moved.sort_by_key(|(place, _)| *place);
    // One given twice, or one left out before others.
    if moved.iter().enumerate().any(|(i, (at, _))| *at != i + skip) {
        return Err(refused());
    }
    let plain = |(_, a): (usize, &ast::Arg)| ast::Arg {
        name: None,
        ..a.clone()
    };
    Ok(Some(moved.into_iter().map(plain).collect()))
}

/// Whether a receiver is reached through an optional call: `$.get(a, 0)?.get?.(0)`,
/// `$.get(T, 0)?.new?.(…)`, `$.get(o, 0)?.copy?.()`.
fn in_optional_chain(e: &Expr) -> bool {
    match e {
        Expr::Field { object, .. } => in_optional_chain(object),
        Expr::Method { optional, .. } => *optional,
        Expr::New { .. } | Expr::CopyObject(_) => true,
        _ => false,
    }
}

/// How a method of a collection in an object's field is written.
#[derive(PartialEq)]
enum FieldForm {
    /// `$.stockCollectionReceiver(o.v, "array", "size", frame).size()`: the
    /// transformer has the type of `o` by its name.
    Checked,
    /// `o.v?.size?.()`.
    Optional,
    /// `x.v.size()`, and the expression where it is a JavaScript local's.
    Plain(String),
}

/// The key an object's name is learnt under ([`Lowering::learn_object`]).
fn object_key(name: &str) -> String {
    format!("object {name}")
}

impl Lowering {
    /// `markVariableAsUdtInstance`: a name declared as an object of the script's
    /// types is one everywhere, before what else a declaration of it may say. By
    /// its annotation or its value: `T.new(…)`, `T.copy(…)`, a call of a function
    /// that gives one, a `?:` of these; not an element, a field or a request's.
    pub(crate) fn learn_object(&mut self, d: &ast::Declarator) {
        let Some(ty @ Ty::Udt(_)) = self.lookup(&d.name.text).map(|b| b.ty()) else {
            return;
        };
        let annotated =
            d.ty.as_deref()
                .is_some_and(|t| matches!(self.annotation_ty(t), Some(Ty::Udt(_))));
        if annotated || self.gives_object(&d.init) {
            self.learnt.insert(object_key(&d.name.text), ty);
        }
    }

    fn gives_object(&self, e: &ast::Expr) -> bool {
        match &e.pinets_node().kind {
            ExprKind::Call { callee, .. } => match &callee.pinets_node().kind {
                ExprKind::Ident { .. } => true,
                ExprKind::Member { object, property } => {
                    matches!(property.as_str(), "new" | "copy")
                        && matches!(&object.pinets_node().kind, ExprKind::Ident { name, .. }
                            if self.udts.by_name.contains_key(name))
                }
                _ => false,
            },
            ExprKind::Ternary {
                then, otherwise, ..
            } => self.gives_object(then) && self.gives_object(otherwise),
            _ => false,
        }
    }

    /// `id.method(args)` on a name holding an array: in place, the
    /// receiver checked first (or `?.method?.()` for a receiver the
    /// transformer does not type), the arguments as values. `bare`: the call is
    /// a statement.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn method_call(
        &mut self,
        object: &ast::Expr,
        property: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
        bare: bool,
    ) -> Result<Option<(Expr, Ty)>, CompileError> {
        if self.own_method(object, property) {
            return Ok(None);
        }
        // A method of a call's collection (`m.values().size()`): a plain
        // call (no check, no frame), a function's of the script too.
        if let ExprKind::Call { .. } = &object.pinets_node().kind {
            if !self.funcs.is_method(property) {
                return self.chained_method_call(object, property, args, cx, pos);
            }
            return Ok(None);
        }
        // `f(…)[1].delete()`: what a function of the script gave a bar ago.
        if let ExprKind::Index { object: made, .. } = &object.pinets_node().kind {
            if let ExprKind::Ident { name, .. } = &made.pinets_node().kind {
                // `values[1].size()`: the collection of a bar ago.
                return self.past_method_call(object, name, property, args, cx, pos, bare);
            }
            let ExprKind::Call { callee, .. } = &made.pinets_node().kind else {
                return Ok(None);
            };
            if !matches!(callee.pinets_node().kind, ExprKind::Ident { .. })
                || self.funcs.is_method(property)
            {
                return Ok(None);
            }
            return match self.expr(object, cx)? {
                (receiver, Ty::Drawing(drawing)) => {
                    let call =
                        self.method_of(receiver, drawing, object, property, args, cx, pos)?;
                    Ok(Some(call))
                }
                _ => Err(unsupported("a method call on this history", pos)),
            };
        }
        // `line.all.size()`: the property's array, a plain call too.
        if self.is_all_drawings(object) {
            return self.chained_method_call(object, property, args, cx, pos);
        }
        // A collection field of an object (`o.items.push(x)`).
        if let ExprKind::Member {
            object: owner,
            property: field,
        } = &object.pinets_node().kind
        {
            return self.field_method_call(object, owner, field, property, args, cx, pos);
        }
        let ExprKind::Ident { name, .. } = &object.pinets_node().kind else {
            return Ok(None);
        };
        if !self.hides(name) {
            return Ok(None);
        }
        let Some(binding) = self.lookup(name).cloned() else {
            return Ok(None);
        };
        let receiver = match &binding {
            Binding::Slot { slot, .. } => Expr::Read {
                slot: *slot,
                offset: Offset::Const(0.0),
            },
            Binding::Local { local, .. } => Expr::Local(*local),
        };
        self.held_method_call(name, receiver, binding.ty(), property, args, cx, pos, false)
    }

    /// `values[1].size()`: checked as `values.size()` is; where it is a
    /// statement, `$.get(values, 1)?.size?.()`; no check in the bounds of a
    /// `for`.
    #[allow(clippy::too_many_arguments)]
    fn past_method_call(
        &mut self,
        object: &ast::Expr,
        name: &str,
        property: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
        bare: bool,
    ) -> Result<Option<(Expr, Ty)>, CompileError> {
        let collection = |ty| matches!(ty, Ty::Array(_) | Ty::Map(..) | Ty::Matrix(_));
        if !self.lookup(name).is_some_and(|b| collection(b.ty())) {
            return Ok(None);
        }
        if cx.header {
            return Err(unsupported("a method of a history in a loop header", pos));
        }
        let (receiver, ty) = self.expr(object, cx)?;
        self.held_method_call(name, receiver, ty, property, args, cx, pos, bare)
    }

    /// A method of the collection a name holds.
    #[allow(clippy::too_many_arguments)]
    fn held_method_call(
        &mut self,
        name: &str,
        receiver: Expr,
        held: Ty,
        property: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
        bare: bool,
    ) -> Result<Option<(Expr, Ty)>, CompileError> {
        let kind = match held {
            Ty::Array(_) => "array",
            Ty::Map(..) => "map",
            Ty::Matrix(_) => "matrix",
            _ => {
                if self.static_arrays.contains_key(name) {
                    return Err(unsupported(
                        format!("a method call on \"{name}\" (typed a collection by name)"),
                        pos,
                    ));
                }
                return Ok(None);
            }
        };
        if matches!(held, Ty::Array(Elem::Udt(_)))
            && matches!(
                property,
                "sort"
                    | "sort_indices"
                    | "binary_search"
                    | "binary_search_leftmost"
                    | "binary_search_rightmost"
            )
        {
            return Err(unsupported(
                format!("{property}() of an array of objects (by a field)"),
                pos,
            ));
        }
        let def_name = format!("{kind}.{property}");
        let def: &'static FunctionDef = match pine_std::function(&def_name) {
            Some(d) if is_method(property) => d,
            _ => return Err(unsupported(format!("the {kind} method {property}()"), pos)),
        };
        self.no_lost_local(args)?;
        let named = by_name(def, args, 1)?;
        let args = named.as_deref().unwrap_or(args);
        if args.len() + 1 < def.min_args || args.len() + 1 > def.params.len() {
            return Err(unsupported(
                format!("{def_name}() with {} arguments", args.len() + 1),
                pos,
            ));
        }
        let mut values = Vec::with_capacity(args.len());
        let mut types = vec![held];
        let mut params = vec![def.params[0]];
        for (i, a) in args.iter().enumerate() {
            let (v, ty) = self.method_argument(&a.value, cx)?;
            if !accepts(def.kind(i + 1), ty)
                || (def.kind(i + 1) == Accepts::Element
                    && !element_fits(types.first().copied(), ty))
            {
                return Err(unsupported(
                    format!("{def_name}() of a {} value", ty.name()),
                    a.start,
                ));
            }
            values.push(v);
            types.push(ty);
            params.push(def.params[i + 1]);
        }
        if !matrix_ok(&def_name, &types) {
            return Err(unsupported(format!("{def_name}() of these types"), pos));
        }
        let ty = matrix_result(&def_name, &types).unwrap_or_else(|| returns(def, &types));
        let f: BuiltinFn = if kind == "array" && property == "first" {
            pine_std::array::first_method
        } else {
            def.f
        };
        let optional = bare
            || self.static_arrays.get(name) != Some(&kind)
            || self.known.contains_key(&object_key(name));
        // A user method of this name: the transformer may dispatch an
        // untyped receiver's call at run time (`$.callMethod`), and calls
        // it on an array of objects (`$M_last$overload1`, probe).
        let objects = matches!(held, Ty::Array(Elem::Udt(_)) | Ty::Map(_, Elem::Udt(_)));
        if (optional || objects)
            && (self.funcs.declared(property) || self.funcs.overloads.contains_key(property))
        {
            return Err(unsupported(
                format!("{property}() on \"{name}\" with a user method of the same name"),
                pos,
            ));
        }
        let site = self.site(&def_name, String::new(), params, pos.line);
        // `id?.set?.(...)` calls the array's own method: no source frame
        // reaches it (an `array.set` error has no line, fuzzer).
        if optional {
            self.sites[site as usize].frame = None;
        }
        Ok(Some((
            Expr::Method {
                f,
                site,
                receiver: Box::new(receiver),
                args: values,
                optional,
            },
            ty,
        )))
    }

    /// An argument of a collection method, inline: when it reads a history
    /// (`x[k]`), an IIFE's local named in it is `$.get($.let.t, 0)`,
    /// `undefined` (§4 T60; `for i … ⏎ a.indexof(i % v[1])` in a loop
    /// value, phase-5 fuzzer `seed 5`).
    fn method_argument(&mut self, e: &ast::Expr, cx: Cx) -> Result<(Expr, Ty), CompileError> {
        self.no_bare_series(e)?;
        let mut history = false;
        crate::walk::expression(e, &mut |x| {
            if matches!(x.kind, ExprKind::Index { .. }) {
                history = true;
            }
        });
        let saved = self.in_offset;
        self.in_offset = saved || history;
        let lowered = self.expr(&crate::reassoc::reassociate(e), cx);
        self.in_offset = saved;
        lowered
    }

    /// `call(...).m(args)` of a collection a call returns.
    fn chained_method_call(
        &mut self,
        object: &ast::Expr,
        property: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
    ) -> Result<Option<(Expr, Ty)>, CompileError> {
        let (receiver, ty) = self.expr(object, cx)?;
        let kind = match ty {
            Ty::Array(_) => "array",
            Ty::Map(..) => "map",
            Ty::Matrix(_) => "matrix",
            // `f().set_x1(…)`, of a function of the script.
            Ty::Drawing(drawing) => {
                let call = self.method_of(receiver, drawing, object, property, args, cx, pos)?;
                return Ok(Some(call));
            }
            _ => return Err(unsupported("a method call on this expression", pos)),
        };
        if matches!(ty, Ty::Array(Elem::Udt(_)))
            && (property.starts_with("sort") || property.starts_with("binary_search"))
        {
            return Err(unsupported(format!("{property}() of this array"), pos));
        }
        let def_name = format!("{kind}.{property}");
        let def: &'static FunctionDef = match pine_std::function(&def_name) {
            Some(d) if is_method(property) => d,
            _ => return Err(unsupported(format!("the {kind} method {property}()"), pos)),
        };
        self.no_lost_local(args)?;
        let named = by_name(def, args, 1)?;
        let args = named.as_deref().unwrap_or(args);
        if args.len() + 1 < def.min_args || args.len() + 1 > def.params.len() {
            return Err(unsupported(
                format!("{def_name}() with {} arguments", args.len() + 1),
                pos,
            ));
        }
        let mut values = Vec::with_capacity(args.len());
        let mut types = vec![ty];
        let mut params = vec![def.params[0]];
        for (i, a) in args.iter().enumerate() {
            let (v, t) = self.method_argument(&a.value, cx)?;
            if !accepts(def.kind(i + 1), t)
                || (def.kind(i + 1) == Accepts::Element && !element_fits(types.first().copied(), t))
            {
                return Err(unsupported(
                    format!("{def_name}() of a {} value", t.name()),
                    a.start,
                ));
            }
            values.push(v);
            types.push(t);
            params.push(def.params[i + 1]);
        }
        if !matrix_ok(&def_name, &types) {
            return Err(unsupported(format!("{def_name}() of these types"), pos));
        }
        let result = matrix_result(&def_name, &types).unwrap_or_else(|| returns(def, &types));
        let f: BuiltinFn = if kind == "array" && property == "first" {
            pine_std::array::first_method
        } else {
            def.f
        };
        // Marked for the dead-code analysis (`dead.rs`).
        let site = self.site(&def_name, CHAINED.to_string(), params, pos.line);
        self.sites[site as usize].frame = None;
        Ok(Some((
            Expr::Method {
                f,
                site,
                receiver: Box::new(receiver),
                args: values,
                optional: false,
            },
            result,
        )))
    }

    /// `o.f.m(args)` of a collection field `f`: checked like a variable
    /// typed by name when the transformer types `o` by name (`s.items.get(0)`
    /// is `$.stockCollectionReceiver(s.items, "array", "get", frame)`),
    /// else the optional form (`this.items?.push?.(v)` in a method, probe).
    #[allow(clippy::too_many_arguments)]
    fn field_method_call(
        &mut self,
        object: &ast::Expr,
        owner: &ast::Expr,
        field: &str,
        property: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
    ) -> Result<Option<(Expr, Ty)>, CompileError> {
        let mut made = None;
        let ty = match self.udt_of(owner) {
            Some(udt) => match self.udts.field(udt, field) {
                Some((_, ty)) => ty,
                None => return Ok(None),
            },
            // `f().items.size()`: the call tells the type.
            None if self.is_made(owner) => {
                let bare = std::mem::replace(&mut self.bare_fields, false);
                let receiver = self.expr(object, cx);
                self.bare_fields = bare;
                let (receiver, ty) = receiver?;
                if let Ty::Drawing(drawing) = ty {
                    let call =
                        self.method_of(receiver, drawing, object, property, args, cx, pos)?;
                    return Ok(Some(call));
                }
                made = Some(receiver);
                ty
            }
            None => return Ok(None),
        };
        let kind = match ty {
            Ty::Array(_) => "array",
            Ty::Map(..) => "map",
            Ty::Matrix(_) => "matrix",
            _ => return Ok(None),
        };
        let mut form = self.field_form(owner, field, cx, pos)?;
        let checked = form == FieldForm::Checked;
        if matches!(ty, Ty::Array(Elem::Udt(_)))
            && matches!(
                property,
                "sort"
                    | "sort_indices"
                    | "binary_search"
                    | "binary_search_leftmost"
                    | "binary_search_rightmost"
            )
        {
            return Err(unsupported(
                format!("{property}() of an array of objects (by a field)"),
                pos,
            ));
        }
        let def_name = format!("{kind}.{property}");
        let def: &'static FunctionDef = match pine_std::function(&def_name) {
            Some(d) if is_method(property) => d,
            _ => return Err(unsupported(format!("the {kind} method {property}()"), pos)),
        };
        if !checked
            && (self.funcs.declared(property) || self.funcs.overloads.contains_key(property))
        {
            return Err(unsupported(
                format!("{property}() on a field with a user method of the same name"),
                pos,
            ));
        }
        self.no_lost_local(args)?;
        let named = by_name(def, args, 1)?;
        let args = named.as_deref().unwrap_or(args);
        if args.len() + 1 < def.min_args || args.len() + 1 > def.params.len() {
            return Err(unsupported(
                format!("{def_name}() with {} arguments", args.len() + 1),
                pos,
            ));
        }
        // `q[1].v.size()` is one even in a `param` (`$.get(q, 1).v?.size?.()`),
        // where `q[1].v` alone is not (§4 T97).
        let receiver = match made {
            Some(receiver) => receiver,
            None => {
                let bare = std::mem::replace(&mut self.bare_fields, false);
                let receiver = self.expr(object, cx);
                self.bare_fields = bare;
                receiver?.0
            }
        };
        // `$.get(a, 0)?.get?.(0).v?.size?.()`: a chain with a `?.` goes on so.
        if form == FieldForm::Plain(String::new()) && in_optional_chain(&receiver) {
            form = FieldForm::Optional;
        }
        let optional = form == FieldForm::Optional;
        let mut values = Vec::with_capacity(args.len());
        let mut types = vec![ty];
        let mut params = vec![def.params[0]];
        for (i, a) in args.iter().enumerate() {
            let (v, t) = self.method_argument(&a.value, cx)?;
            if !accepts(def.kind(i + 1), t)
                || (def.kind(i + 1) == Accepts::Element && !element_fits(types.first().copied(), t))
            {
                return Err(unsupported(
                    format!("{def_name}() of a {} value", t.name()),
                    a.start,
                ));
            }
            values.push(v);
            types.push(t);
            params.push(def.params[i + 1]);
        }
        if !matrix_ok(&def_name, &types) {
            return Err(unsupported(format!("{def_name}() of these types"), pos));
        }
        let result = matrix_result(&def_name, &types).unwrap_or_else(|| returns(def, &types));
        let f: BuiltinFn = if kind == "array" && property == "first" {
            pine_std::array::first_method
        } else {
            def.f
        };
        let id = match form {
            FieldForm::Plain(text) => format!("{CHAINED}{text}"),
            _ => String::new(),
        };
        let site = self.site(&def_name, id, params, pos.line);
        if !checked {
            self.sites[site as usize].frame = None;
        }
        Ok(Some((
            Expr::Method {
                f,
                site,
                receiver: Box::new(receiver),
                args: values,
                optional,
            },
            result,
        )))
    }

    /// How a method of the collection in `owner.field` is written.
    fn field_form(
        &self,
        owner: &ast::Expr,
        field: &str,
        cx: Cx,
        pos: Pos,
    ) -> Result<FieldForm, CompileError> {
        let refused = || Err(unsupported("a method of a field of this expression", pos));
        let owner = owner.pinets_node();
        let mut root = owner;
        let mut path = field.to_string();
        while let ExprKind::Member { object, property } = &root.kind {
            path = format!("{property}.{path}");
            root = object.pinets_node();
        }
        let direct = std::ptr::eq(root, owner);
        match &root.kind {
            ExprKind::Ident { name, .. } => {
                let binding = self.lookup(name);
                // An annotated parameter has its type in the body, but for
                // `this`, which is `self` there.
                let annotated = matches!(binding, Some(Binding::Slot {
                    slot,
                    declared: Some(Ty::Udt(_)),
                    ..
                }) if self.is_parameter(*slot) && name != "this");
                Ok(match binding {
                    _ if direct && (annotated || self.js_objects.contains(name)) => {
                        FieldForm::Checked
                    }
                    Some(Binding::Local { .. }) => FieldForm::Plain(format!("{name}.{path}")),
                    _ => FieldForm::Optional,
                })
            }
            ExprKind::Index { object, .. } => match &object.pinets_node().kind {
                ExprKind::Ident { name, .. }
                    if matches!(self.lookup(name), Some(Binding::Slot { .. })) =>
                {
                    Ok(FieldForm::Optional)
                }
                _ => refused(),
            },
            ExprKind::Call { callee, .. } => match &callee.pinets_node().kind {
                // `const temp_1 = array.get(p1, p2)`, `$.get(temp_1, 0).v?.size?.()`.
                ExprKind::Member { object, .. }
                    if matches!(&object.pinets_node().kind,
                        ExprKind::Ident { name, .. } if self.lookup(name).is_none()) =>
                {
                    match &object.pinets_node().kind {
                        ExprKind::Ident { name, .. }
                            if !cx.lazy && matches!(name.as_str(), "array" | "map" | "matrix") =>
                        {
                            Ok(FieldForm::Optional)
                        }
                        // `T.new(…).v.size()`.
                        ExprKind::Ident { name, .. } if self.udts.by_name.contains_key(name) => {
                            Ok(FieldForm::Optional)
                        }
                        _ => refused(),
                    }
                }
                _ => Ok(FieldForm::Plain(String::new())),
            },
            _ => refused(),
        }
    }

    /// `for x in id`, `for [i, x] in id` over a name holding an array
    /// (`for (const x of $.iter(id))`, `$.entries(id)`).
    pub(crate) fn for_in_statement(&mut self, f: &ast::ForIn) -> Result<StmtKind, CompileError> {
        let storage = self.nested_storage();
        self.for_in(f, storage, &mut |me, stmts, out| {
            let mut tails = Tails::default();
            me.tail_statements(stmts, crate::control::Tail::None, &mut tails, out)
        })
    }

    /// `for … in`, its body lowered by `body`.
    pub(crate) fn for_in(
        &mut self,
        f: &ast::ForIn,
        storage: Storage,
        body: &mut crate::control::LowerBody<'_>,
    ) -> Result<StmtKind, CompileError> {
        // A collection field of a variable (`for x in o.items`: the field
        // read, guarded as any, then `$.iter`).
        if let ExprKind::Member { object, property } = &f.iterable.pinets_node().kind {
            if let ExprKind::Ident { .. } = &object.pinets_node().kind {
                let ty = self
                    .udt_of(object)
                    .and_then(|id| self.udts.field(id, property))
                    .map(|(_, t)| t);
                if let Some(ty @ (Ty::Array(_) | Ty::Map(..) | Ty::Matrix(_))) = ty {
                    let (index_ty, value_ty) = for_in_types(ty, f, f.iterable.pos)?;
                    let (iterable, _) = self.expr(&f.iterable, Cx::STATEMENT)?;
                    return self.for_in_loop(f, iterable, (index_ty, value_ty), storage, body);
                }
            }
        }
        let ExprKind::Ident { name, .. } = &f.iterable.pinets_node().kind else {
            let (iterable, ty) = self.expr(&f.iterable, Cx::STATEMENT)?;
            let (index_ty, value_ty) = for_in_types(ty, f, f.iterable.pos)?;
            return self.for_in_loop(f, iterable, (index_ty, value_ty), storage, body);
        };
        let Some(binding) = self.lookup(name).cloned() else {
            return Err(unsupported(format!("the name \"{name}\""), f.iterable.pos));
        };
        let (index_ty, value_ty) = for_in_types(binding.ty(), f, f.iterable.pos)?;
        let iterable = match &binding {
            Binding::Slot { slot, .. } => Expr::Read {
                slot: *slot,
                offset: Offset::Const(0.0),
            },
            Binding::Local { local, .. } => Expr::Local(*local),
        };
        self.for_in_loop(f, iterable, (index_ty, value_ty), storage, body)
    }

    /// The loop of `for … in` over a lowered collection.
    fn for_in_loop(
        &mut self,
        f: &ast::ForIn,
        iterable: Expr,
        (index_ty, value_ty): (Ty, Ty),
        storage: Storage,
        body: &mut crate::control::LowerBody<'_>,
    ) -> Result<StmtKind, CompileError> {
        let names: Vec<&ast::Name> = match &f.target {
            ForTarget::Name(n) => vec![n],
            ForTarget::Tuple(items) if items.len() == 2 => items.iter().collect(),
            ForTarget::Tuple(_) => {
                return Err(unsupported(
                    "for…in with other than two names",
                    f.iterable.pos,
                ))
            }
        };
        for n in &names {
            self.check_new_name(&n.text, n.pos)?;
            if self.lookup(&n.text).is_some() {
                return Err(unsupported(
                    format!("a loop variable \"{}\" shadowing a variable", n.text),
                    n.pos,
                ));
            }
        }
        let storage = match storage {
            Storage::Slot => Storage::Shared,
            other => other,
        };
        let index = (names.len() == 2).then(|| self.new_local(&names[0].text));
        let value = self.new_local(&names[names.len() - 1].text);
        let loop_body = self.nested(|me| {
            me.push_scope(storage, "for");
            let bound: Vec<(&ast::Name, u32, Ty)> = match index {
                Some(i) => vec![(names[0], i, index_ty), (names[1], value, value_ty)],
                None => vec![(names[0], value, value_ty)],
            };
            for (n, local, ty) in bound {
                let key = me.binding_key(&n.text);
                me.bind(
                    &n.text,
                    Binding::Local {
                        local,
                        ty,
                        declared: None,
                        key,
                        counter: true,
                        iife: storage == Storage::Local,
                    },
                );
            }
            let in_loop = std::mem::replace(&mut me.in_loop, true);
            let mut out = Body::default();
            let result = body(me, &f.body, &mut out);
            me.in_loop = in_loop;
            me.scopes.pop();
            result.map(|()| out)
        })?;
        Ok(StmtKind::ForIn(Box::new(ForInLoop {
            iterable,
            index,
            value,
            entries: names.len() == 2,
            body: loop_body,
        })))
    }
}

/// An array's index and element, a map's key and value, a matrix's row
/// index and rows (copies, `_matrixRows`).
fn for_in_types(ty: Ty, f: &ast::ForIn, pos: Pos) -> Result<(Ty, Ty), CompileError> {
    Ok(match ty {
        Ty::Array(elem) => (Ty::Int, elem.ty()),
        Ty::Map(k, v) if matches!(f.target, ForTarget::Tuple(_)) => (k.ty(), v.ty()),
        Ty::Matrix(elem) => (Ty::Int, Ty::Array(elem)),
        other => return Err(unsupported(format!("for…in over a {}", other.name()), pos)),
    })
}

/// Whether a value of type `ty` may be passed where `kind` is expected.
pub(crate) fn accepts(kind: Accepts, ty: Ty) -> bool {
    // An object where a number is meant ([`crate::strategy::takes_trades`]).
    if ty.is_trades() {
        return false;
    }
    match kind {
        Accepts::Numeric => ty.is_numeric(),
        Accepts::NotBool => !matches!(ty, Ty::Bool | Ty::Unknown),
        Accepts::NumericOrBool => ty.is_numeric() || ty == Ty::Bool,
        Accepts::Str => matches!(ty, Ty::Str | Ty::Na),
        Accepts::Color => matches!(ty, Ty::Color | Ty::Na),
        // A colour is CE10123 where the type checker types it.
        Accepts::Printable => {
            ty.is_numeric()
                || matches!(
                    ty,
                    Ty::Bool
                        | Ty::Str
                        | Ty::Array(
                            Elem::Int
                                | Elem::Float
                                | Elem::Bool
                                | Elem::Str
                                | Elem::Color
                                | Elem::Udt(_)
                                | Elem::Any
                        )
                        | Ty::Enum(_)
                        | Ty::Matrix(_)
                        | Ty::Udt(_)
                )
        }
        Accepts::Pattern => true,
        Accepts::Array => matches!(ty, Ty::Array(_) | Ty::Na),
        Accepts::Anything => true,
        Accepts::Label => accepts_drawing(Drawing::Label, ty),
        Accepts::Line => accepts_drawing(Drawing::Line, ty),
        Accepts::Box => accepts_drawing(Drawing::Box, ty),
        Accepts::Linefill => accepts_drawing(Drawing::Linefill, ty),
        Accepts::Table => accepts_drawing(Drawing::Table, ty),
        Accepts::Map => matches!(ty, Ty::Map(..) | Ty::Na),
        Accepts::Matrix => matches!(ty, Ty::Matrix(_) | Ty::Na),
        Accepts::MatrixOrNumeric => {
            ty.is_numeric()
                || matches!(
                    ty,
                    Ty::Matrix(Elem::Int | Elem::Float) | Ty::Array(Elem::Int | Elem::Float)
                )
        }
        Accepts::Element => !matches!(ty, Ty::Unknown | Ty::Array(_) | Ty::Map(..) | Ty::Matrix(_)),
    }
}

fn accepts_drawing(kind: Drawing, ty: Ty) -> bool {
    ty == Ty::Drawing(kind) || ty == Ty::Na
}

/// Objects in arrays: an array of objects takes objects of its type (or
/// `na`), and other arrays take no objects (the type checker's errors,
/// which the JavaScript runtime does not make: refused).
pub(crate) fn element_fits(receiver: Option<Ty>, ty: Ty) -> bool {
    match receiver {
        Some(Ty::Matrix(e)) => matrix_value_fits(e, ty),
        Some(Ty::Array(Elem::Udt(id))) => matches!(ty, Ty::Na) || ty == Ty::Udt(id),
        Some(Ty::Array(Elem::Drawing(kind))) => accepts_drawing(kind, ty),
        Some(Ty::Array(_)) => !matches!(ty, Ty::Udt(_) | Ty::Drawing(_)),
        _ => true,
    }
}

/// A value a matrix of `elem` holds without a type checker's error (the
/// bundle stores anything).
pub(crate) fn matrix_value_fits(elem: Elem, ty: Ty) -> bool {
    match elem {
        Elem::Float => ty.is_numeric(),
        Elem::Int => matches!(ty, Ty::Int | Ty::Na),
        Elem::Bool => ty == Ty::Bool,
        Elem::Str => matches!(ty, Ty::Str | Ty::Na),
        Elem::Color => matches!(ty, Ty::Color | Ty::Na),
        Elem::Udt(id) => ty == Ty::Udt(id) || ty == Ty::Na,
        Elem::Drawing(kind) => accepts_drawing(kind, ty),
        Elem::Any => false,
    }
}

/// The checks of the matrix built-ins beyond their arguments' kinds: the
/// constructors' initial value and the lines `add_row`/`add_col` insert
/// fit the element type; `sum`, `diff`, `avg`, `min`, `max` take numbers.
pub(crate) fn matrix_ok(name: &str, types: &[Ty]) -> bool {
    // A map of objects takes objects of its type (or na) as values.
    if name == "map.put" {
        if let (Some(Ty::Map(_, v)), Some(value)) = (types.first(), types.get(2)) {
            return match v {
                Elem::Udt(id) => matches!(value, Ty::Na) || *value == Ty::Udt(*id),
                Elem::Drawing(kind) => accepts_drawing(*kind, *value),
                _ => !matches!(value, Ty::Udt(_) | Ty::Drawing(_)),
            };
        }
        return true;
    }
    if matches!(types.first(), Some(Ty::Array(Elem::Drawing(_)))) && name.starts_with("array.") {
        return moves_elements(name);
    }
    let Some(m) = name.strip_prefix("matrix.") else {
        return true;
    };
    if let Some(t) = m.strip_prefix("new_") {
        let Some(elem) = Elem::from_name(t) else {
            return false;
        };
        return types.get(2).is_none_or(|ty| matrix_value_fits(elem, *ty));
    }
    if m == "new" {
        return true;
    }
    let Some(Ty::Matrix(elem)) = types.first().copied() else {
        // A na receiver: RE10053 at run time.
        return types.first() == Some(&Ty::Na);
    };
    match m {
        "add_row" | "add_col" => match types.get(2) {
            None | Some(Ty::Na) => true,
            Some(Ty::Array(e)) => *e == elem || (elem == Elem::Float && *e == Elem::Int),
            Some(_) => false,
        },
        // `sum`/`diff` add an array as a string: refused.
        "sum" | "diff" if matches!(types.get(1), Some(Ty::Array(_))) => false,
        "sum" | "diff" | "avg" | "min" | "max" | "trace" | "median" | "mode" | "det" | "rank"
        | "pow" | "inv" | "pinv" | "eigenvalues" | "eigenvectors" => {
            matches!(elem, Elem::Int | Elem::Float)
        }
        m if m.starts_with("is_") => matches!(elem, Elem::Int | Elem::Float),
        // Sorted by a number column (strings sort by `<` as arrays do).
        "sort" => matches!(elem, Elem::Int | Elem::Float | Elem::Str),
        // A numeric matrix by a numeric matrix, array or number.
        "mult" | "kron" => {
            matches!(elem, Elem::Int | Elem::Float)
                && match types.get(1) {
                    Some(Ty::Matrix(e) | Ty::Array(e)) => matches!(e, Elem::Int | Elem::Float),
                    Some(t) => m == "mult" && t.is_numeric(),
                    None => false,
                }
        }
        "concat" => match types.get(1) {
            Some(Ty::Matrix(e)) => *e == elem,
            _ => true,
        },
        _ => true,
    }
}

/// `matrix.sum`/`matrix.diff`: int only when both operands are.
pub(crate) fn matrix_result(name: &str, types: &[Ty]) -> Option<Ty> {
    // `mult` by an array is a float array.
    if name == "matrix.mult" && matches!(types.get(1), Some(Ty::Array(_))) {
        return Some(Ty::Array(Elem::Float));
    }
    // An inverse is fractional.
    if matches!(name, "matrix.inv" | "matrix.pinv") {
        return Some(Ty::Matrix(Elem::Float));
    }
    if !matches!(
        name,
        "matrix.sum" | "matrix.diff" | "matrix.mult" | "matrix.kron"
    ) {
        return None;
    }
    let int = types.first() == Some(&Ty::Matrix(Elem::Int))
        && matches!(types.get(1), Some(Ty::Int | Ty::Matrix(Elem::Int)));
    Some(Ty::Matrix(if int { Elem::Int } else { Elem::Float }))
}

/// The static type of a built-in's result.
pub(crate) fn returns(def: &FunctionDef, types: &[Ty]) -> Ty {
    let first = types.first().copied().unwrap_or(Ty::Unknown);
    match def.returns {
        Returns::Bool => Ty::Bool,
        Returns::Int => Ty::Int,
        Returns::Float => Ty::Float,
        Returns::Numeric => {
            if types.iter().all(|t| t.counted() == Ty::Int) {
                Ty::Int
            } else {
                Ty::Float
            }
        }
        Returns::First => match first {
            Ty::Na => types.get(1).copied().unwrap_or(Ty::Float),
            t => t,
        },
        Returns::Round => {
            if types.len() == 1 {
                Ty::Int
            } else {
                Ty::Float
            }
        }
        Returns::Str => Ty::Str,
        Returns::Color => Ty::Color,
        Returns::Elem => match first {
            Ty::Array(e) | Ty::Matrix(e) => e.ty(),
            _ => Ty::Unknown,
        },
        Returns::SameArray => match first {
            Ty::Array(_) | Ty::Map(..) | Ty::Matrix(_) => first,
            _ => Ty::Unknown,
        },
        Returns::MatrixOf(e) => Ty::Matrix(e),
        Returns::MatrixLine => match first {
            Ty::Matrix(e) => Ty::Array(e),
            _ => Ty::Unknown,
        },
        Returns::MapValue => match first {
            Ty::Map(_, v) => v.ty(),
            _ => Ty::Unknown,
        },
        Returns::MapKeys => match first {
            Ty::Map(k, _) => Ty::Array(k),
            _ => Ty::Unknown,
        },
        Returns::MapValues => match first {
            Ty::Map(_, v) => Ty::Array(v),
            _ => Ty::Unknown,
        },
        Returns::ArrayOf(e) => Ty::Array(e),
        Returns::Void => Ty::Unknown,
    }
}

/// `array.from(...)`'s element type from its arguments' types.
pub(crate) fn from_elem(types: &[Ty], int: bool) -> Elem {
    if int {
        return Elem::Int;
    }
    if types.iter().all(|t| t.is_numeric()) {
        Elem::Float
    } else if types.iter().all(|t| *t == Ty::Str) {
        Elem::Str
    } else if types.iter().all(|t| *t == Ty::Bool) {
        Elem::Bool
    } else if types.iter().all(|t| *t == Ty::Color) {
        Elem::Color
    } else if let Some(Ty::Drawing(kind)) = types.first() {
        match types.iter().all(|t| *t == Ty::Drawing(*kind)) {
            true => Elem::Drawing(*kind),
            false => Elem::Any,
        }
    } else if let Some(Ty::Udt(id)) = types.first() {
        if types.iter().all(|t| *t == Ty::Udt(*id)) {
            Elem::Udt(*id)
        } else {
            Elem::Any
        }
    } else {
        Elem::Any
    }
}
