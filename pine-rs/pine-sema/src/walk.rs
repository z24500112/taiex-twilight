// SPDX-License-Identifier: AGPL-3.0-only

//! Walks over the syntax tree that also enter the statements nested in
//! expressions (if-expressions, switches, loops used as values).

use pine_syntax::ast::{
    Else, ElseExpr, Expr, ExprKind, ForIn, ForRange, ForTarget, IfStmt, Stmt, StmtKind,
};

/// Every statement, nested ones included, in source order.
pub fn statements(stmts: &[Stmt], f: &mut impl FnMut(&Stmt)) {
    for s in stmts {
        f(s);
        for e in own_expressions(s) {
            for block in expression_blocks(e) {
                statements(block, f);
            }
        }
        for block in child_blocks(s) {
            statements(block, f);
        }
    }
}

/// Every expression of every statement, sub-expressions and nested
/// statements included.
pub fn expressions(stmts: &[Stmt], f: &mut impl FnMut(&Expr)) {
    statements(stmts, &mut |s| {
        for e in own_expressions(s) {
            for x in shallow(e) {
                f(x);
            }
        }
    });
}

/// An expression's sub-expressions, nested statements included.
pub fn expression(e: &Expr, f: &mut impl FnMut(&Expr)) {
    for x in shallow(e) {
        f(x);
    }
    for block in expression_blocks(e) {
        expressions(block, f);
    }
}

/// The expressions a statement holds itself (not those of nested blocks).
fn own_expressions(s: &Stmt) -> Vec<&Expr> {
    match &s.kind {
        StmtKind::Expr(e) => vec![e],
        StmtKind::Assign(a) => vec![&a.target, &a.value],
        StmtKind::VarDecl(d) => d.declarators.iter().map(|x| &x.init).collect(),
        StmtKind::Tuple(t) => vec![&t.init],
        StmtKind::If(i) => {
            let mut out = vec![&i.test];
            let mut next = i.otherwise.as_deref();
            while let Some(Else::If(inner)) = next {
                out.push(&inner.test);
                next = inner.otherwise.as_deref();
            }
            out
        }
        StmtKind::ForRange(l) => {
            let mut out = vec![&l.from, &l.to];
            if let Some(s) = &l.step {
                out.push(s);
            }
            out
        }
        StmtKind::ForIn(l) => vec![&l.iterable],
        StmtKind::While(w) => vec![&w.test],
        StmtKind::Once(o) => o.test.iter().collect(),
        _ => Vec::new(),
    }
}

/// The statement blocks a statement holds.
pub(crate) fn child_blocks(s: &Stmt) -> Vec<&[Stmt]> {
    match &s.kind {
        StmtKind::If(i) => {
            let mut out: Vec<&[Stmt]> = vec![&i.then];
            let mut next = i.otherwise.as_deref();
            loop {
                match next {
                    Some(Else::If(inner)) => {
                        out.push(&inner.then);
                        next = inner.otherwise.as_deref();
                    }
                    Some(Else::Block(b)) => {
                        out.push(b);
                        break;
                    }
                    None => break,
                }
            }
            out
        }
        StmtKind::ForRange(l) => vec![&l.body],
        StmtKind::ForIn(l) => vec![&l.body],
        StmtKind::While(w) => vec![&w.body],
        StmtKind::Once(o) => vec![&o.body],
        StmtKind::Sequence(items) => vec![items],
        StmtKind::Function(func) => vec![&func.body],
        _ => Vec::new(),
    }
}

/// The statement blocks inside an expression tree (if-expression branches,
/// switch arms, loop bodies), not entering them.
fn expression_blocks(e: &Expr) -> Vec<&[Stmt]> {
    let mut out: Vec<&[Stmt]> = Vec::new();
    for x in shallow(e) {
        match &x.kind {
            ExprKind::If(ifx) => {
                out.push(&ifx.then);
                if let Some(ElseExpr::Block(b)) = &ifx.otherwise {
                    out.push(b);
                }
            }
            ExprKind::Switch(sw) => {
                for c in &sw.cases {
                    out.push(&c.body);
                }
            }
            ExprKind::ForRange(l) => out.push(&l.body),
            ExprKind::ForIn(l) => out.push(&l.body),
            ExprKind::While(w) => out.push(&w.body),
            _ => {}
        }
    }
    out
}

/// An expression and its sub-expressions, without entering statement
/// blocks (the tests and headers of if/switch/loop expressions included).
fn shallow(e: &Expr) -> Vec<&Expr> {
    let mut out = Vec::new();
    let mut stack = vec![e];
    while let Some(e) = stack.pop() {
        out.push(e);
        let mut children: Vec<&Expr> = Vec::new();
        match &e.kind {
            ExprKind::Unary { operand, .. } => children.push(operand),
            ExprKind::Binary { left, right, .. } => children.extend([&**left, &**right]),
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => children.extend([&**test, &**then, &**otherwise]),
            ExprKind::Member { object, .. } => children.push(object),
            ExprKind::Index { object, index } => children.extend([&**object, &**index]),
            ExprKind::Call { callee, args, .. } => {
                children.push(callee);
                children.extend(args.iter().map(|a| &a.value));
            }
            ExprKind::Generic { target, .. } => children.push(target),
            ExprKind::Tuple(items) => children.extend(items.iter()),
            ExprKind::If(ifx) => {
                children.push(&ifx.test);
                if let Some(ElseExpr::If(x)) = &ifx.otherwise {
                    children.push(x);
                }
            }
            ExprKind::Switch(sw) => {
                children.extend(sw.discriminant.iter());
                children.extend(sw.cases.iter().filter_map(|c| c.test.as_ref()));
            }
            ExprKind::ForRange(l) => {
                children.extend([&l.from, &l.to]);
                children.extend(l.step.iter());
            }
            ExprKind::ForIn(l) => children.push(&l.iterable),
            ExprKind::While(w) => children.push(&w.test),
            ExprKind::Number { .. }
            | ExprKind::String { .. }
            | ExprKind::Bool(_)
            | ExprKind::Color { .. }
            | ExprKind::Ident { .. } => {}
        }
        // Keep source order: push in reverse.
        stack.extend(children.into_iter().rev());
    }
    out
}

/// Every name a variable is declared or read by, with whether the parser took it
/// for one that a function or a type has too (`Name::pinets_var`).
pub fn names_mut(stmts: &mut [Stmt], f: &mut impl FnMut(&mut String, &mut bool)) {
    for s in stmts {
        match &mut s.kind {
            StmtKind::Expr(e) => names_in(e, f),
            StmtKind::Assign(a) => {
                names_in(&mut a.target, f);
                names_in(&mut a.value, f);
            }
            StmtKind::VarDecl(d) => {
                for d in &mut d.declarators {
                    f(&mut d.name.text, &mut d.name.pinets_var);
                    names_in(&mut d.init, f);
                }
            }
            StmtKind::Tuple(t) => {
                for n in &mut t.names {
                    f(&mut n.text, &mut n.pinets_var);
                }
                names_in(&mut t.init, f);
            }
            StmtKind::Function(func) => {
                for p in &mut func.params {
                    f(&mut p.name.text, &mut p.name.pinets_var);
                    if let Some(d) = &mut p.default {
                        names_in(d, f);
                    }
                }
                names_mut(&mut func.body, f);
            }
            StmtKind::Type(t) => {
                for field in &mut t.fields {
                    if let Some(d) = &mut field.default {
                        names_in(d, f);
                    }
                }
            }
            StmtKind::Enum(_) | StmtKind::Import(_) | StmtKind::Break | StmtKind::Continue => {}
            StmtKind::If(i) => names_in_if(i, f),
            StmtKind::ForRange(l) => names_in_range(l, f),
            StmtKind::ForIn(l) => names_in_each(l, f),
            StmtKind::While(w) => {
                names_in(&mut w.test, f);
                names_mut(&mut w.body, f);
            }
            StmtKind::Once(o) => {
                if let Some(t) = &mut o.test {
                    names_in(t, f);
                }
                names_mut(&mut o.body, f);
            }
            StmtKind::Sequence(items) => names_mut(items, f),
        }
    }
}

fn names_in_if(i: &mut IfStmt, f: &mut impl FnMut(&mut String, &mut bool)) {
    names_in(&mut i.test, f);
    names_mut(&mut i.then, f);
    match i.otherwise.as_deref_mut() {
        Some(Else::If(inner)) => names_in_if(inner, f),
        Some(Else::Block(b)) => names_mut(b, f),
        None => {}
    }
}

fn names_in_range(l: &mut ForRange, f: &mut impl FnMut(&mut String, &mut bool)) {
    f(&mut l.var.text, &mut l.var.pinets_var);
    names_in(&mut l.from, f);
    names_in(&mut l.to, f);
    if let Some(s) = &mut l.step {
        names_in(s, f);
    }
    names_mut(&mut l.body, f);
}

fn names_in_each(l: &mut ForIn, f: &mut impl FnMut(&mut String, &mut bool)) {
    match &mut l.target {
        ForTarget::Name(n) => f(&mut n.text, &mut n.pinets_var),
        ForTarget::Tuple(names) => {
            for n in names {
                f(&mut n.text, &mut n.pinets_var);
            }
        }
    }
    names_in(&mut l.iterable, f);
    names_mut(&mut l.body, f);
}

fn names_in(e: &mut Expr, f: &mut impl FnMut(&mut String, &mut bool)) {
    match &mut e.kind {
        ExprKind::Ident { name, pinets_var } => f(name, pinets_var),
        ExprKind::Number { .. }
        | ExprKind::String { .. }
        | ExprKind::Bool(_)
        | ExprKind::Color { .. } => {}
        ExprKind::Unary { operand, .. } => names_in(operand, f),
        ExprKind::Binary { left, right, .. } => {
            names_in(left, f);
            names_in(right, f);
        }
        ExprKind::Ternary {
            test,
            then,
            otherwise,
        } => {
            names_in(test, f);
            names_in(then, f);
            names_in(otherwise, f);
        }
        ExprKind::Member { object, .. } => names_in(object, f),
        ExprKind::Index { object, index } => {
            names_in(object, f);
            names_in(index, f);
        }
        ExprKind::Call { callee, args, .. } => {
            names_in(callee, f);
            for a in args {
                names_in(&mut a.value, f);
            }
        }
        ExprKind::Generic { target, .. } => names_in(target, f),
        ExprKind::Tuple(items) => items.iter_mut().for_each(|x| names_in(x, f)),
        ExprKind::If(i) => {
            names_in(&mut i.test, f);
            names_mut(&mut i.then, f);
            match &mut i.otherwise {
                Some(ElseExpr::If(x)) => names_in(x, f),
                Some(ElseExpr::Block(b)) => names_mut(b, f),
                None => {}
            }
        }
        ExprKind::Switch(sw) => {
            if let Some(d) = &mut sw.discriminant {
                names_in(d, f);
            }
            for c in &mut sw.cases {
                if let Some(t) = &mut c.test {
                    names_in(t, f);
                }
                names_mut(&mut c.body, f);
            }
        }
        ExprKind::ForRange(l) => names_in_range(l, f),
        ExprKind::ForIn(l) => names_in_each(l, f),
        ExprKind::While(w) => {
            names_in(&mut w.test, f);
            names_mut(&mut w.body, f);
        }
    }
}
