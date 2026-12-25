// SPDX-License-Identifier: AGPL-3.0-only

//! Blocks with a value written out as statements (`lowerPineValueBlocks`,
//! `web/src/pine-value-blocks.ts`): an `if`, a `switch` or a loop that a variable
//! takes, that is assigned, taken apart or returned becomes the statements that
//! give its value to a variable. What a branch declares, its `var`s and its past are
//! then those of any block.
//!
//! ```text
//! x = switch                     x = na
//!     a => 1                     if a
//!     b =>                           x := 1
//!         var n = 0              else if b
//!         n += 1                     var n = 0
//!         n                          n += 1
//!                                    x := n
//! ```
//!
//! The rules are TradingView's: na, `false` for a bool, `""` for a text where no branch runs; the
//! conditions of a `switch` one after the other; a turn of a loop that `break` or
//! `continue` leaves keeps the value of the one before; a `var` is computed once,
//! and of a loop takes the value of the first whole turn.

use std::collections::{HashMap, HashSet};

use pine_syntax::ast::{
    Assign, AssignOp, BinaryOp, DeclMode, Declarator, Else, ElseExpr, Expr, ExprKind, ForTarget,
    IfStmt, Name, Pos, Stmt, StmtKind, TupleDecl, VarDecl,
};

use crate::front::Front;
use crate::trailing;

/// What reads a collection that another bar may change.
const READS: &[&str] = &[
    "get", "first", "last", "pop", "shift", "remove", "size", "sum", "avg", "max", "min", "copy",
    "slice", "indexof", "includes", "contains",
];

const DRAWINGS: &[&str] = &["line", "label", "box", "table", "polyline", "linefill"];

/// The statements that take a value.
type Give<'a> = &'a mut dyn FnMut(&mut Fresh, Expr) -> Vec<Stmt>;

/// The names of the variables made here.
struct Fresh(u32);

impl Fresh {
    fn name(&mut self, what: &str) -> String {
        let name = format!("__stock_{what}{}", self.0);
        self.0 += 1;
        name
    }
}

struct Blocks<'f> {
    front: &'f Front,
    functions: Widths,
    fresh: Fresh,
    /// The variables of the loops taken apart (`trailing.rs`).
    loops: u32,
}

/// The script with its blocks written out.
pub(crate) fn lower(mut body: Vec<Stmt>, front: &Front) -> Vec<Stmt> {
    pasts(&mut body);
    let mut functions = Widths::default();
    crate::walk::statements(&body, &mut |s| {
        if let StmtKind::Function(f) = &s.kind {
            functions.add(f);
        }
    });
    let mut blocks = Blocks {
        front,
        functions,
        fresh: Fresh(0),
        loops: 0,
    };
    blocks.list(body)
}

fn stmt(kind: StmtKind, at: Pos) -> Stmt {
    Stmt {
        kind,
        line: at.line,
        start: at,
    }
}

fn expr(kind: ExprKind, pos: Pos) -> Expr {
    Expr {
        kind,
        pos,
        group_start: None,
    }
}

fn ident(name: &str, at: Pos) -> Expr {
    let kind = ExprKind::Ident {
        name: name.to_string(),
        pinets_var: false,
    };
    expr(kind, at)
}

/// `name := value`.
fn assign(target: Expr, value: Expr) -> Stmt {
    let at = value.pos;
    let op = AssignOp::Reassign;
    let assign = Assign { op, target, value };
    stmt(StmtKind::Assign(Box::new(assign)), at)
}

fn declare(mode: DeclMode, name: Name, ty: Option<String>, init: Expr) -> Stmt {
    let at = init.pos;
    let declarator = Declarator {
        mode,
        name,
        ty,
        init,
    };
    let declarators = vec![declarator];
    stmt(StmtKind::VarDecl(VarDecl { mode, declarators }), at)
}

fn name(text: &str, pos: Pos) -> Name {
    Name {
        text: text.to_string(),
        pos,
        group_start: None,
        pinets_var: false,
    }
}

fn is_loop(e: &Expr) -> bool {
    matches!(
        e.pinets_node().kind,
        ExprKind::ForRange(_) | ExprKind::While(_) | ExprKind::ForIn(_)
    )
}

fn is_block(e: &Expr) -> bool {
    is_loop(e) || matches!(e.pinets_node().kind, ExprKind::If(_) | ExprKind::Switch(_))
}

/// `c ? a : switch …`: the `if` it is, where a branch is a block.
fn written_out(e: &mut Expr) {
    fn holds(e: &Expr) -> bool {
        match &e.pinets_node().kind {
            ExprKind::Ternary {
                then, otherwise, ..
            } => [then, otherwise].iter().any(|b| is_block(b) || holds(b)),
            _ => false,
        }
    }
    if holds(e) {
        *e = as_if(e);
    }
}

/// The one expression a branch is.
fn single(body: &[Stmt]) -> Option<&Expr> {
    match body {
        [Stmt {
            kind: StmtKind::Expr(e),
            ..
        }] if !is_block(e) => Some(e),
        _ => None,
    }
}

/// `c ? f(x) : g(x)` of tuples, as the `if` it is.
fn as_if(e: &Expr) -> Expr {
    let node = e.pinets_node();
    let ExprKind::Ternary {
        test,
        then,
        otherwise,
    } = &node.kind
    else {
        return e.clone();
    };
    let branch = |e: &Expr| vec![stmt(StmtKind::Expr(as_if(e)), e.pos)];
    let written = pine_syntax::ast::IfExpr {
        test: (**test).clone(),
        then: branch(then),
        otherwise: Some(ElseExpr::Block(branch(otherwise))),
    };
    expr(ExprKind::If(Box::new(written)), node.pos)
}

fn one_of(e: &Expr, empty: &Expr) -> Option<Expr> {
    let node = e.pinets_node();
    let ExprKind::If(i) = &node.kind else {
        return None;
    };
    let otherwise = match &i.otherwise {
        None => empty.clone(),
        Some(ElseExpr::Block(body)) if body.is_empty() => empty.clone(),
        Some(ElseExpr::Block(body)) => single(body)?.clone(),
        Some(ElseExpr::If(next)) => one_of(next, empty)?,
    };
    let kind = ExprKind::Ternary {
        test: Box::new(i.test.clone()),
        then: Box::new(single(&i.then)?.clone()),
        otherwise: Box::new(otherwise),
    };
    Some(expr(kind, node.pos))
}

/// What the last statement of a function's branch gives.
enum Leaf {
    Value(Expr),
    /// A name, set by the statement itself.
    Set(Expr),
}

fn leaf(s: &Stmt) -> Option<Leaf> {
    Some(match &s.kind {
        StmtKind::Expr(e) => Leaf::Value(e.clone()),
        StmtKind::Assign(a) => Leaf::Set(a.target.clone()),
        StmtKind::VarDecl(d) => {
            let name = &d.declarators.last()?.name;
            Leaf::Set(ident(&name.text, name.pos))
        }
        _ => return None,
    })
}

/// The values a chain of `if`s ending a function gives.
fn leaves(chain: &IfStmt, out: &mut Vec<Expr>) {
    let mut block = |body: &[Stmt]| match body.last() {
        Some(Stmt {
            kind: StmtKind::If(inner),
            ..
        }) => leaves(inner, out),
        Some(last) => match leaf(last) {
            Some(Leaf::Value(e) | Leaf::Set(e)) => out.push(e),
            None => {}
        },
        None => {}
    };
    block(&chain.then);
    match chain.otherwise.as_deref() {
        Some(Else::Block(body)) => block(body),
        Some(Else::If(next)) => leaves(next, out),
        None => {}
    }
}

/// What a loop does every turn.
fn turn(s: &mut Stmt) -> Option<&mut Vec<Stmt>> {
    match &mut s.kind {
        StmtKind::ForRange(f) => Some(&mut f.body),
        StmtKind::ForIn(f) => Some(&mut f.body),
        StmtKind::While(w) => Some(&mut w.body),
        _ => None,
    }
}

/// The functions of the script, and how many values each gives where that is a tuple.
#[derive(Default)]
struct Widths(HashMap<String, Option<usize>>);

impl Widths {
    fn add(&mut self, f: &pine_syntax::ast::FunctionDecl) {
        let width = self.of(&f.body);
        let before = self.0.insert(f.name.text.clone(), width);
        if before.is_some_and(|w| w != width) {
            // Overloads that differ.
            self.0.insert(f.name.text.clone(), None);
        }
    }

    fn holds(&self, name: &str) -> bool {
        self.0.contains_key(name)
    }

    /// How many a body gives at its end.
    fn of(&self, body: &[Stmt]) -> Option<usize> {
        match &body.last()?.kind {
            StmtKind::ForRange(f) => self.of(&f.body),
            StmtKind::ForIn(f) => self.of(&f.body),
            StmtKind::While(w) => self.of(&w.body),
            StmtKind::If(i) => self.chain(i),
            StmtKind::Expr(e) => self.given(e),
            _ => None,
        }
    }

    fn chain(&self, i: &IfStmt) -> Option<usize> {
        self.of(&i.then).or_else(|| match i.otherwise.as_deref()? {
            Else::If(next) => self.chain(next),
            Else::Block(body) => self.of(body),
        })
    }

    fn given(&self, e: &Expr) -> Option<usize> {
        match &e.pinets_node().kind {
            ExprKind::Tuple(items) => Some(items.len()),
            ExprKind::Switch(sw) => sw.cases.iter().find_map(|c| self.of(&c.body)),
            ExprKind::Ternary {
                then, otherwise, ..
            } => self.given(then).or_else(|| self.given(otherwise)),
            ExprKind::Call { callee, args, .. } => match &callee.pinets_node().kind {
                ExprKind::Ident { name, .. } => self.0.get(name).copied().flatten(),
                ExprKind::Member {
                    object, property, ..
                } => match (object.pinets_ident().as_deref(), property.as_str()) {
                    (Some("ta"), "macd" | "bb" | "kc" | "dmi") => Some(3),
                    (Some("ta"), "supertrend") => Some(2),
                    (Some("request"), "security" | "security_lower_tf") => {
                        let mut named = args
                            .iter()
                            .filter(|a| a.name.as_ref().is_some_and(|n| n.text == "expression"));
                        let operand = args.get(2).filter(|a| a.name.is_none());
                        self.given(&operand.or_else(|| named.next())?.value)
                    }
                    _ => self.0.get(property).copied().flatten(),
                },
                _ => None,
            },
            _ => None,
        }
    }
}

/// Gives every `if` at the end of a function the `else` it lacks.
fn completed(i: &mut IfStmt, empty: &Expr) {
    let block = |body: &mut Vec<Stmt>| {
        if let Some(StmtKind::If(inner)) = body.last_mut().map(|s| &mut s.kind) {
            completed(inner, empty);
        }
    };
    block(&mut i.then);
    match i.otherwise.as_deref_mut() {
        Some(Else::If(next)) => completed(next, empty),
        Some(Else::Block(body)) => block(body),
        None => {
            let value = stmt(StmtKind::Expr(empty.clone()), empty.pos);
            i.otherwise = Some(Box::new(Else::Block(vec![value])));
        }
    }
}

fn simple(e: &Expr) -> bool {
    matches!(
        e.pinets_node().kind,
        ExprKind::Ident { .. }
            | ExprKind::Number { .. }
            | ExprKind::String { .. }
            | ExprKind::Bool(_)
            | ExprKind::Color { .. }
            | ExprKind::Call { .. }
    )
}

impl Blocks<'_> {
    /// What a block gives where no branch runs.
    fn missing(&self, block: &Expr) -> Expr {
        let node = block.pinets_node();
        self.empty_of(node).unwrap_or_else(|| ident("na", node.pos))
    }

    /// `emptyOf`: `false` or an empty text, by the type of the block. Of
    /// `if … else if …` the checker may note the last one alone.
    fn empty_of(&self, node: &Expr) -> Option<Expr> {
        let next = match &node.kind {
            ExprKind::If(i) => match &i.otherwise {
                Some(ElseExpr::If(next)) => Some(next.pinets_node()),
                _ => None,
            },
            _ => None,
        };
        self.empty_at(node.pos)
            .or_else(|| next.and_then(|next| self.empty_of(next)))
    }

    /// The same of a statement.
    fn missing_of(&self, i: &IfStmt) -> Option<Expr> {
        self.empty_at(i.start)
            .or_else(|| match i.otherwise.as_deref()? {
                Else::If(next) => self.missing_of(next),
                Else::Block(_) => None,
            })
    }

    fn empty_at(&self, at: Pos) -> Option<Expr> {
        let text = || ExprKind::String {
            value: String::new(),
            multiline: false,
        };
        if self.front.boolean_blocks.contains(&at) {
            return Some(expr(ExprKind::Bool(false), at));
        }
        let given = self.front.text_blocks.contains(&at);
        given.then(|| expr(text(), at))
    }

    /// What a variable holds ahead of its block.
    fn first_value(&self, d: &Declarator, init: &Expr) -> Expr {
        match d.ty.as_deref().and_then(|t| t.split_whitespace().last()) {
            Some("bool") => expr(ExprKind::Bool(false), init.pinets_node().pos),
            _ => self.missing(init),
        }
    }

    /// Statements, what stands in them first.
    fn list(&mut self, body: Vec<Stmt>) -> Vec<Stmt> {
        let mut out = Vec::with_capacity(body.len());
        for s in body {
            let s = self.inside(s);
            self.lowered(s, &mut out);
        }
        out
    }

    /// The branch of an `if` or a `switch` with a value; the parser takes a loop at
    /// its end apart.
    fn branch(&mut self, body: &[Stmt]) -> Vec<Stmt> {
        let body = trailing::valued(body, &mut self.loops).unwrap_or_else(|| body.to_vec());
        self.list(body)
    }

    fn inside(&mut self, mut s: Stmt) -> Stmt {
        match &mut s.kind {
            StmtKind::VarDecl(d) => d
                .declarators
                .iter_mut()
                .for_each(|d| written_out(&mut d.init)),
            StmtKind::Assign(a) => written_out(&mut a.value),
            StmtKind::If(i) => self.chain(i),
            StmtKind::ForRange(f) => f.body = self.list(std::mem::take(&mut f.body)),
            StmtKind::ForIn(f) => f.body = self.list(std::mem::take(&mut f.body)),
            StmtKind::While(w) => w.body = self.list(std::mem::take(&mut w.body)),
            StmtKind::Once(o) => o.body = self.list(std::mem::take(&mut o.body)),
            StmtKind::Sequence(list) => *list = self.list(std::mem::take(list)),
            StmtKind::Function(f) => {
                let body = crate::func::flatten(&f.body).into_iter().cloned();
                f.body = self.returning(body.collect());
            }
            _ => {}
        }
        s
    }

    fn chain(&mut self, i: &mut IfStmt) {
        i.then = self.list(std::mem::take(&mut i.then));
        match i.otherwise.as_deref_mut() {
            Some(Else::If(next)) => self.chain(next),
            Some(Else::Block(body)) => *body = self.list(std::mem::take(body)),
            None => {}
        }
    }

    fn lowered(&mut self, s: Stmt, out: &mut Vec<Stmt>) {
        let (line, start) = (s.line, s.start);
        let again = |kind: StmtKind| Stmt { kind, line, start };
        match s.kind {
            StmtKind::VarDecl(d) => {
                for d in d.declarators {
                    self.declaration(d, again, out);
                }
            }
            StmtKind::Tuple(t) => {
                let init = as_if(&t.init);
                if !is_block(&init) {
                    out.push(again(StmtKind::Tuple(t)));
                    return;
                }
                let mut names = Vec::with_capacity(t.names.len());
                for n in t.names {
                    let n = match n.text.as_str() {
                        "_" => name(&self.fresh.name("part"), n.pos),
                        _ => n,
                    };
                    let na = ident("na", n.pos);
                    names.push(n.text.clone());
                    out.push(declare(DeclMode::Plain, n, None, na));
                }
                let mut give = into(&names);
                out.extend(self.written(&init, &mut give, None, false));
            }
            StmtKind::Assign(a) if is_block(&a.value) => {
                let empty = self.missing(&a.value);
                if is_loop(&a.value) {
                    let value = self.fresh.name("value");
                    let at = a.value.pos;
                    let missing = empty.clone();
                    let own = name(&value, at);
                    out.push(declare(DeclMode::Plain, own, None, missing));
                    let mut give = into(std::slice::from_ref(&value));
                    out.extend(self.written(&a.value, &mut give, Some(&empty), false));
                    let value = ident(&value, at);
                    out.push(again(StmtKind::Assign(Box::new(Assign { value, ..*a }))));
                    return;
                }
                let mut give = |_: &mut Fresh, value: Expr| {
                    let (op, target) = (a.op, a.target.clone());
                    let at = value.pos;
                    let assign = Assign { op, target, value };
                    vec![stmt(StmtKind::Assign(Box::new(assign)), at)]
                };
                out.extend(self.written(&a.value, &mut give, Some(&empty), false));
            }
            StmtKind::Expr(e)
                if matches!(e.pinets_node().kind, ExprKind::Switch(_) | ExprKind::If(_)) =>
            {
                let mut give = |_: &mut Fresh, value: Expr| {
                    let at = value.pos;
                    vec![stmt(StmtKind::Expr(value), at)]
                };
                out.extend(self.written(&e, &mut give, None, false));
            }
            kind => out.push(again(kind)),
        }
    }

    fn declaration(
        &mut self,
        mut d: Declarator,
        again: impl Fn(StmtKind) -> Stmt,
        out: &mut Vec<Stmt>,
    ) {
        let whole = |d: Declarator| {
            let (mode, declarators) = (d.mode, vec![d]);
            again(StmtKind::VarDecl(VarDecl { mode, declarators }))
        };
        let block = is_block(&d.init);
        if d.mode != DeclMode::Plain {
            if block || self.acts(&d.init) {
                self.once(d, whole, out);
            } else {
                out.push(whole(d));
            }
            return;
        }
        if !block {
            out.push(whole(d));
            return;
        }
        // The past of an `if` without an `else` is read: the variable keeps its value
        // where no branch runs.
        let carried = self.front.carry_if.contains(&d.name.pos);
        if !carried {
            if let Some(value) = self.one_expression(&d.init) {
                d.init = value;
                out.push(whole(d));
                return;
            }
        }
        let init = d.init.clone();
        d.init = self.first_value(&d, &init);
        if carried {
            d.mode = DeclMode::Var;
        }
        let empty = (carried || is_loop(&init)).then(|| self.missing(&init));
        let names = [d.name.text.clone()];
        out.push(whole(d));
        out.extend(self.written(&init, &mut into(&names), empty.as_ref(), carried));
    }

    /// An `if` whose branches are one expression each stays one, na or `false` where
    /// it has no branch.
    fn one_expression(&self, e: &Expr) -> Option<Expr> {
        one_of(e, &self.missing(e))
    }

    /// Whether a first value does or reads something that another bar changes: a
    /// drawing, a function of the script, a collection.
    fn acts(&self, init: &Expr) -> bool {
        let mut found = false;
        crate::walk::expression(init, &mut |e| {
            let ExprKind::Call { callee, .. } = &e.kind else {
                return;
            };
            found |= match &callee.pinets_node().kind {
                ExprKind::Ident { name, .. } => self.functions.holds(name),
                ExprKind::Member {
                    object, property, ..
                } => {
                    let owner = object.pinets_ident();
                    let owner = owner.as_deref().unwrap_or("");
                    property == "new" && DRAWINGS.contains(&owner)
                        || !matches!(owner, "math" | "ta" | "str")
                            && (READS.contains(&property.as_str())
                                || self.functions.holds(property))
                }
                _ => false,
            };
        });
        found
    }

    /// `var x = value` of a value that is computed once.
    fn once(&mut self, mut d: Declarator, whole: impl Fn(Declarator) -> Stmt, out: &mut Vec<Stmt>) {
        let at = d.init.pos;
        let first = self.fresh.name("first");
        let bool = |b: bool| expr(ExprKind::Bool(b), at);
        let flag = declare(d.mode, name(&first, at), Some("bool".into()), bool(true));
        let missing = self.first_value(&d, &d.init);
        let init = std::mem::replace(&mut d.init, missing);
        if d.ty.is_none() {
            // `T.new(…)`, `label.new(…)`: the variable's type.
            if let ExprKind::Call { callee, .. } = &init.pinets_node().kind {
                if let ExprKind::Member {
                    object, property, ..
                } = &callee.pinets_node().kind
                {
                    let owner = object.pinets_ident().filter(|_| property == "new");
                    d.ty = owner.filter(|o| !matches!(o.as_str(), "array" | "matrix" | "map"));
                }
            }
        }
        let target = d.name.text.clone();
        let done = assign(ident(&first, at), bool(false));
        let missing = self.missing(&init);
        let set = |value: Expr| assign(ident(&target, value.pos), value);
        let then = if is_loop(&init) {
            // The first whole turn alone runs: one that `break` leaves is no whole one,
            // the next bar tries again.
            let mut give = |_: &mut Fresh, value: Expr| vec![set(value)];
            let mut then = self.written(&init, &mut give, Some(&missing), false);
            if let Some(turn) = then.last_mut().and_then(turn) {
                turn.extend([done, stmt(StmtKind::Break, at)]);
            }
            then
        } else if is_block(&init) {
            // Without an `else` an `if` that does not hold gives no value either.
            let mut give = |_: &mut Fresh, value: Expr| vec![done.clone(), set(value)];
            self.written(&init, &mut give, Some(&missing), true)
        } else {
            vec![done, set(init)]
        };
        let chain = IfStmt {
            test: ident(&first, at),
            then,
            otherwise: None,
            start: at,
        };
        out.push(flag);
        out.push(whole(d));
        out.push(stmt(StmtKind::If(Box::new(chain)), at));
    }

    /// The statements of a block with a value, which `give` receives; `empty` where
    /// no branch runs, but for an `open` `if` without an `else`.
    fn written(&mut self, block: &Expr, give: Give, empty: Option<&Expr>, open: bool) -> Vec<Stmt> {
        let node = block.pinets_node();
        let at = node.pos;
        match &node.kind {
            ExprKind::Switch(sw) => {
                let mut out = Vec::new();
                let subject = sw
                    .discriminant
                    .as_ref()
                    .map(|d| match d.pinets_node().kind {
                        ExprKind::Ident { .. }
                        | ExprKind::Number { .. }
                        | ExprKind::String { .. }
                        | ExprKind::Bool(_)
                        | ExprKind::Color { .. } => d.clone(),
                        _ => {
                            let text = self.fresh.name("switch");
                            out.push(declare(DeclMode::Plain, name(&text, at), None, d.clone()));
                            ident(&text, d.pos)
                        }
                    });
                let mut arms: Vec<(Option<&Expr>, Vec<Stmt>)> = Vec::new();
                for case in &sw.cases {
                    let body = self.branch(&case.body);
                    let body = self.ended(body, give, empty);
                    arms.push((case.test.as_ref(), body));
                }
                let mut chain = match arms.iter().any(|(test, _)| test.is_none()) {
                    true => None,
                    false => empty.map(|e| Else::Block(give(&mut self.fresh, e.clone()))),
                };
                for (test, then) in arms.into_iter().rev() {
                    let Some(test) = test else {
                        chain = Some(Else::Block(then));
                        continue;
                    };
                    let test = match &subject {
                        None => test.clone(),
                        Some(subject) => {
                            let kind = ExprKind::Binary {
                                op: BinaryOp::Eq,
                                left: Box::new(subject.clone()),
                                right: Box::new(test.clone()),
                            };
                            expr(kind, test.pos)
                        }
                    };
                    chain = Some(Else::If(IfStmt {
                        test,
                        then,
                        otherwise: chain.map(Box::new),
                        start: at,
                    }));
                }
                match chain {
                    Some(Else::If(i)) => out.push(stmt(StmtKind::If(Box::new(i)), at)),
                    Some(Else::Block(body)) => out.extend(body),
                    None => {}
                }
                out
            }
            ExprKind::If(i) => {
                let then = self.branch(&i.then);
                let then = self.ended(then, give, empty);
                let otherwise = match &i.otherwise {
                    Some(ElseExpr::If(next)) => Some(self.written(next, give, empty, open)),
                    Some(ElseExpr::Block(body)) if !body.is_empty() => {
                        let body = self.branch(body);
                        Some(self.ended(body, give, empty))
                    }
                    _ if open => None,
                    _ => empty.map(|e| give(&mut self.fresh, e.clone())),
                };
                let chain = IfStmt {
                    test: i.test.clone(),
                    then,
                    otherwise: otherwise.map(|body| Box::new(Else::Block(body))),
                    start: at,
                };
                vec![stmt(StmtKind::If(Box::new(chain)), at)]
            }
            ExprKind::ForRange(f) => {
                let mut f = f.clone();
                let body = self.list(std::mem::take(&mut f.body));
                f.body = self.ended(body, give, empty);
                vec![stmt(StmtKind::ForRange(f), at)]
            }
            ExprKind::ForIn(f) => {
                let mut f = f.clone();
                let body = self.list(std::mem::take(&mut f.body));
                f.body = self.ended(body, give, empty);
                vec![stmt(StmtKind::ForIn(f), at)]
            }
            ExprKind::While(w) => {
                let mut w = w.clone();
                let body = self.list(std::mem::take(&mut w.body));
                w.body = self.ended(body, give, empty);
                vec![stmt(StmtKind::While(w), at)]
            }
            _ => unreachable!("a block"),
        }
    }

    /// A branch, its last value given on.
    fn ended(&mut self, mut body: Vec<Stmt>, give: Give, empty: Option<&Expr>) -> Vec<Stmt> {
        let Some(last) = body.pop() else {
            return body;
        };
        match last.kind {
            StmtKind::Expr(e) => {
                // The na of a text is written "" (`Front::empty_strings`).
                let empty = matches!(&e.kind, ExprKind::Ident { name, .. } if name == "na")
                    && self.front.empty_strings.contains(&e.pos);
                let e = match empty {
                    true => expr(
                        ExprKind::String {
                            value: String::new(),
                            multiline: false,
                        },
                        e.pos,
                    ),
                    false => e,
                };
                body.extend(give(&mut self.fresh, e));
            }
            StmtKind::VarDecl(_) | StmtKind::Assign(_) => {
                let set = leaf(&last);
                body.push(last);
                // `x := 1` and `object.field := 1` give what they set.
                if let Some(Leaf::Set(e)) = set {
                    body.extend(give(&mut self.fresh, e));
                }
            }
            StmtKind::If(mut i) => {
                self.ended_chain(&mut i, give, empty);
                body.push(Stmt {
                    kind: StmtKind::If(i),
                    ..last
                });
            }
            // A loop at the end of a branch or of another loop gives its own last value.
            StmtKind::ForRange(mut f) => {
                f.body = self.ended(std::mem::take(&mut f.body), give, empty);
                let kind = StmtKind::ForRange(f);
                body.push(Stmt { kind, ..last });
            }
            StmtKind::ForIn(mut f) => {
                f.body = self.ended(std::mem::take(&mut f.body), give, empty);
                let kind = StmtKind::ForIn(f);
                body.push(Stmt { kind, ..last });
            }
            StmtKind::While(mut w) => {
                w.body = self.ended(std::mem::take(&mut w.body), give, empty);
                let kind = StmtKind::While(w);
                body.push(Stmt { kind, ..last });
            }
            _ => body.push(last),
        }
        body
    }

    fn ended_chain(&mut self, i: &mut IfStmt, give: Give, empty: Option<&Expr>) {
        i.then = self.ended(std::mem::take(&mut i.then), give, empty);
        match i.otherwise.as_deref_mut() {
            Some(Else::If(next)) => self.ended_chain(next, give, empty),
            Some(Else::Block(body)) => *body = self.ended(std::mem::take(body), give, empty),
            None => {
                let body = empty.map(|e| give(&mut self.fresh, e.clone()));
                i.otherwise = body.map(|body| Box::new(Else::Block(body)));
            }
        }
    }

    /// The body of a function, or a branch of the `if` it ends in: the last statement
    /// is its value.
    fn returning(&mut self, body: Vec<Stmt>) -> Vec<Stmt> {
        if let Some(body) = self.loop_of_tuples(&body) {
            return body;
        }
        let mut body = match trailing::valued(&body, &mut self.loops) {
            Some(valued) => valued,
            None => body,
        };
        let Some(last) = body.pop() else {
            return body;
        };
        let mut out = self.list(body);
        let mut last = last;
        if let StmtKind::Expr(e) = &mut last.kind {
            written_out(e);
            // `c ? f() : g()` of tuples.
            let ternary = matches!(e.pinets_node().kind, ExprKind::Ternary { .. });
            if ternary && self.functions.given(e).is_some() {
                *e = as_if(e);
            }
        }
        match last.kind {
            StmtKind::If(mut i) => {
                self.returning_chain(&mut i);
                let mut given = Vec::new();
                leaves(&i, &mut given);
                let empty = self.missing_of(&i);
                let returned = given.iter().all(simple);
                if let (true, Some(empty)) = (returned, &empty) {
                    completed(&mut i, empty);
                }
                let missing = empty.unwrap_or_else(|| ident("na", i.start));
                let last = Stmt {
                    kind: StmtKind::If(i),
                    ..last
                };
                match returned {
                    true => out.push(last),
                    false => out.extend(self.returned(vec![last], missing)),
                }
            }
            StmtKind::Expr(e) if is_block(&e) => {
                let mut give = |_: &mut Fresh, value: Expr| {
                    let at = value.pos;
                    vec![stmt(StmtKind::Expr(value), at)]
                };
                let written = self.written(&e, &mut give, None, false);
                let missing = self.missing(&e);
                out.extend(self.returned(written, missing));
            }
            kind => {
                let last = Stmt { kind, ..last };
                let set = leaf(&last);
                let written = self.list(vec![last]);
                let apart = written.len() > 1 || matches!(written[0].kind, StmtKind::If(_));
                out.extend(written);
                // Its value is still what it sets.
                if let (Some(Leaf::Set(e)), true) = (set, apart) {
                    let at = e.pos;
                    out.push(stmt(StmtKind::Expr(e), at));
                }
            }
        }
        out
    }

    /// A function whose last loop gives tuples: each part has a variable, and the tuple
    /// of these is the value.
    fn loop_of_tuples(&mut self, body: &[Stmt]) -> Option<Vec<Stmt>> {
        let (last, before) = body.split_last()?;
        let block = match &last.kind {
            StmtKind::ForRange(f) => ExprKind::ForRange(f.clone()),
            StmtKind::ForIn(f) => ExprKind::ForIn(f.clone()),
            StmtKind::While(w) => ExprKind::While(w.clone()),
            _ => return None,
        };
        let width = self.functions.of(body)?;
        let at = last.start;
        let mut out = self.list(before.to_vec());
        let names: Vec<String> = (0..width).map(|_| self.fresh.name("value")).collect();
        for n in &names {
            out.push(declare(DeclMode::Plain, name(n, at), None, ident("na", at)));
        }
        // A turn whose last `if` runs no branch gives na.
        let empty = expr(ExprKind::Tuple(vec![ident("na", at); width]), at);
        out.extend(self.written(&expr(block, at), &mut into(&names), Some(&empty), false));
        let items = names.iter().map(|n| ident(n, at)).collect();
        out.push(stmt(StmtKind::Expr(expr(ExprKind::Tuple(items), at)), at));
        Some(out)
    }

    fn returning_chain(&mut self, i: &mut IfStmt) {
        i.then = self.returning(std::mem::take(&mut i.then));
        match i.otherwise.as_deref_mut() {
            Some(Else::If(next)) => self.returning_chain(next),
            Some(Else::Block(body)) => *body = self.returning(std::mem::take(body)),
            None => {}
        }
    }

    /// The end of a function whose branches give its value: they set a variable, which
    /// is the value.
    fn returned(&mut self, mut body: Vec<Stmt>, empty: Expr) -> Vec<Stmt> {
        let at = empty.pos;
        let mut given = Vec::new();
        if let Some(Stmt {
            kind: StmtKind::If(i),
            ..
        }) = body.last()
        {
            leaves(i, &mut given);
        }
        let width = given.iter().find_map(|e| self.functions.given(e));
        let names: Vec<String> = (0..width.unwrap_or(1))
            .map(|_| self.fresh.name("value"))
            .collect();
        let mut out = Vec::new();
        for n in &names {
            let first = match width {
                None => empty.clone(),
                Some(_) => ident("na", at),
            };
            out.push(declare(DeclMode::Plain, name(n, at), None, first));
        }
        if let Some(Stmt {
            kind: StmtKind::If(i),
            ..
        }) = body.last_mut()
        {
            let mut give = into(&names);
            self.given_chain(i, &mut give);
        }
        out.extend(body);
        let value = match width {
            None => ident(&names[0], at),
            Some(_) => {
                let items = names.iter().map(|n| ident(n, at)).collect();
                expr(ExprKind::Tuple(items), at)
            }
        };
        out.push(stmt(StmtKind::Expr(value), at));
        out
    }

    fn given_chain(&mut self, i: &mut IfStmt, give: Give) {
        self.given(&mut i.then, give);
        match i.otherwise.as_deref_mut() {
            Some(Else::If(next)) => self.given_chain(next, give),
            Some(Else::Block(body)) => self.given(body, give),
            None => {}
        }
    }

    fn given(&mut self, body: &mut Vec<Stmt>, give: Give) {
        let Some(last) = body.last_mut() else {
            return;
        };
        if let StmtKind::If(i) = &mut last.kind {
            return self.given_chain(i, give);
        }
        match leaf(last) {
            Some(Leaf::Value(e)) => {
                body.pop();
                body.extend(give(&mut self.fresh, e));
            }
            Some(Leaf::Set(e)) => body.extend(give(&mut self.fresh, e)),
            None => {}
        }
    }
}

/// What a branch gives, put into variables: a tuple one by one.
fn into(names: &[String]) -> impl FnMut(&mut Fresh, Expr) -> Vec<Stmt> + '_ {
    move |fresh, value| {
        let at = value.pos;
        if let [name] = names {
            return vec![assign(ident(name, at), value)];
        }
        let items = match &value.pinets_node().kind {
            // One with fewer is refused where it is taken apart.
            ExprKind::Tuple(items) if items.len() >= names.len() => Some(items),
            _ => None,
        };
        if value.pinets_ident().as_deref() == Some("na") {
            let each = names.iter().map(|n| assign(ident(n, at), value.clone()));
            return each.collect();
        }
        if let Some(items) = items {
            let each = names.iter().zip(items);
            return each
                .map(|(n, item)| assign(ident(n, item.pos), item.clone()))
                .collect();
        }
        let parts: Vec<String> = names.iter().map(|_| fresh.name("part")).collect();
        let tuple = TupleDecl {
            names: parts.iter().map(|p| name(p, at)).collect(),
            init: value,
            open: at,
        };
        let mut out = vec![stmt(StmtKind::Tuple(Box::new(tuple)), at)];
        let each = names.iter().zip(&parts);
        out.extend(each.map(|(n, p)| assign(ident(n, at), ident(p, at))));
        out
    }
}

/// The names the statements of a body declare, but those of a function in it.
fn names_in(body: &[Stmt]) -> HashSet<String> {
    let mut found = HashSet::new();
    let mut add = |n: &Name| {
        found.insert(n.text.clone());
    };
    let own: Vec<&Stmt> = body
        .iter()
        .filter(|s| !matches!(s.kind, StmtKind::Function(_)))
        .collect();
    let mut each = |target: &ForTarget| match target {
        ForTarget::Name(n) => add(n),
        ForTarget::Tuple(names) => names.iter().for_each(&mut add),
    };
    for s in own {
        crate::walk::statements(std::slice::from_ref(s), &mut |s| match &s.kind {
            StmtKind::VarDecl(d) => {
                for d in &d.declarators {
                    each(&ForTarget::Name(d.name.clone()));
                }
            }
            StmtKind::Tuple(t) => each(&ForTarget::Tuple(t.names.clone())),
            StmtKind::ForRange(f) => each(&ForTarget::Name(f.var.clone())),
            StmtKind::ForIn(f) => each(&f.target),
            _ => {}
        });
        crate::walk::expressions(std::slice::from_ref(s), &mut |e| match &e.kind {
            ExprKind::ForRange(f) => each(&ForTarget::Name(f.var.clone())),
            ExprKind::ForIn(f) => each(&f.target),
            _ => {}
        });
    }
    found
}

/// The namespaces whose functions take the past of a chart's variable as the value
/// of an expression.
const NAMESPACES: &[&str] = &["math", "ta", "str", "color", "array", "matrix", "map"];

/// The pasts that are those of a value: `(x[1])[1]`, `timenow[1]`,
/// `timeframe.period[1]`; in a function `barstate.isfirst[1]` and, as an argument
/// itself, that of a variable of the chart.
struct Pasts<'n> {
    chart: &'n HashSet<String>,
    /// The function's own names.
    own: Option<HashSet<String>>,
    /// `barstate.*` and `session.*` whose past the function reads: a variable at its
    /// start, for the past counts the turns of the function, not those of a branch.
    states: Vec<Stmt>,
    made: u32,
}

fn pasts(body: &mut [Stmt]) {
    let chart = names_in(body);
    let mut made = 0;
    for s in body {
        let own = match &s.kind {
            StmtKind::Function(f) => {
                let mut own = names_in(&f.body);
                own.extend(f.params.iter().map(|p| p.name.text.clone()));
                Some(own)
            }
            _ => None,
        };
        let mut pasts = Pasts {
            chart: &chart,
            own,
            states: Vec::new(),
            made,
        };
        crate::walk::edit(std::slice::from_mut(s), &mut pasts);
        made = pasts.made;
        if let StmtKind::Function(f) = &mut s.kind {
            f.body.splice(0..0, pasts.states);
        }
    }
}

/// `test ? then : otherwise` where `e` stands.
fn choose(e: &mut Expr, test: Expr, then: Option<ExprKind>, otherwise: Expr) {
    let at = e.pos;
    let own = std::mem::replace(&mut e.kind, ExprKind::Bool(true));
    let then = expr(then.unwrap_or(own), at);
    e.kind = ExprKind::Ternary {
        test: Box::new(test),
        then: Box::new(then),
        otherwise: Box::new(otherwise),
    };
}

impl crate::walk::Edit for Pasts<'_> {
    fn expression(&mut self, e: &mut Expr) {
        let at = e.pos;
        let yes = expr(ExprKind::Bool(true), at);
        match &mut e.kind {
            ExprKind::Call { callee, args, .. } => {
                let ExprKind::Member { object, .. } = &callee.pinets_node().kind else {
                    return;
                };
                let owner = object.pinets_ident();
                let Some(own) = self.own.as_ref().filter(|_| {
                    let owner = owner.as_deref();
                    owner.is_some_and(|o| NAMESPACES.contains(&o))
                }) else {
                    return;
                };
                for a in args.iter_mut().filter(|a| a.name.is_none()) {
                    let ExprKind::Index { object, .. } = &mut a.value.kind else {
                        continue;
                    };
                    let name = object.pinets_ident();
                    if name.is_some_and(|n| self.chart.contains(&n) && !own.contains(&n)) {
                        choose(object, yes.clone(), None, ident("na", at));
                    }
                }
            }
            ExprKind::Index { object, index } => {
                let node = object.pinets_node();
                let owner = match &node.kind {
                    ExprKind::Member { object, .. } => object.pinets_ident(),
                    _ => None,
                };
                let own = node.pinets_ident();
                match (own.as_deref(), owner.as_deref()) {
                    _ if matches!(node.kind, ExprKind::Index { .. }) => {
                        choose(object, yes, None, ident("na", at));
                    }
                    (Some("timenow"), _) | (_, Some("timeframe" | "syminfo")) => {
                        let kind = ExprKind::Binary {
                            op: BinaryOp::Ge,
                            left: Box::new(ident("bar_index", at)),
                            right: index.clone(),
                        };
                        let then = node.kind.clone();
                        choose(e, expr(kind, at), Some(then), ident("na", at));
                    }
                    (_, Some("barstate" | "session")) if self.own.is_some() => {
                        let mut state = node.clone();
                        let test = state.clone();
                        let no = expr(ExprKind::Bool(false), at);
                        choose(&mut state, test, Some(ExprKind::Bool(true)), no);
                        let text = format!("__stock_state{}", self.made);
                        self.made += 1;
                        self.states
                            .push(declare(DeclMode::Plain, name(&text, at), None, state));
                        **object = ident(&text, at);
                    }
                    _ => {}
                }
            }
            _ => {}
        }
    }
}
