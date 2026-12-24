// SPDX-License-Identifier: AGPL-3.0-only

//! A loop as the last statement of a branch, an arm or another loop whose
//! value is wanted (`_valueOfTrailingLoop`, `_captureLoopValue`,
//! `_emitLastValue` of PineTS's parser): its value goes through a variable
//! `__loopValue_N` declared ahead of it.
//!
//! ```text
//! x = if c                 x = if c
//!     for i = 0 to 3           __loopValue_0 = na
//!         i * 2                for i = 0 to 3
//!                                  __loopValue_0 := na
//!                                  __loopValue_0 := i * 2
//!                              __loopValue_0
//! ```

use pine_syntax::ast::{self, AssignOp, Expr, ExprKind, Name, Stmt, StmtKind};

fn ident(name: &str, at: &Stmt) -> Expr {
    Expr {
        kind: ExprKind::Ident {
            name: name.to_string(),
            pinets_var: false,
        },
        pos: at.start,
        group_start: None,
    }
}

/// `body` with its last loop taken apart so that the last statement is its
/// value; `None`: it ends in no loop, or in one that gives none.
pub(crate) fn valued(body: &[Stmt], count: &mut u32) -> Option<Vec<Stmt>> {
    is_loop(body.last()?).then_some(())?;
    let mut body = body.to_vec();
    let name = capture(&mut body, count)?;
    let at = body.last()?.clone();
    body.push(Stmt {
        kind: StmtKind::Expr(ident(&name, &at)),
        ..at
    });
    Some(body)
}

pub(crate) fn is_loop(s: &Stmt) -> bool {
    matches!(
        s.kind,
        StmtKind::ForRange(_) | StmtKind::ForIn(_) | StmtKind::While(_)
    )
}

/// `_captureLoopValue`: declares the variable ahead of the last loop, which
/// starts each turn with `na` and ends it with the turn's value.
fn capture(body: &mut Vec<Stmt>, count: &mut u32) -> Option<String> {
    let last = body.last_mut()?;
    let at = last.clone();
    let turn = match &mut last.kind {
        StmtKind::ForRange(f) => &mut f.body,
        StmtKind::ForIn(f) => &mut f.body,
        StmtKind::While(w) => &mut w.body,
        _ => return None,
    };
    let name = format!("__loopValue_{count}");
    *count += 1;
    if !emit(turn, &name, count) {
        return None;
    }
    let first = turn.first()?.clone();
    turn.insert(0, set(&name, ident("na", &first), &first));
    let declaration = ast::VarDecl {
        mode: ast::DeclMode::Plain,
        declarators: vec![ast::Declarator {
            mode: ast::DeclMode::Plain,
            name: Name {
                text: name.clone(),
                pos: at.start,
                group_start: None,
                pinets_var: false,
            },
            ty: None,
            init: ident("na", &at),
        }],
    };
    body.insert(
        body.len() - 1,
        Stmt {
            kind: StmtKind::VarDecl(declaration),
            ..at
        },
    );
    Some(name)
}

/// `name := value`.
fn set(name: &str, value: Expr, at: &Stmt) -> Stmt {
    Stmt {
        kind: StmtKind::Assign(Box::new(ast::Assign {
            op: AssignOp::Reassign,
            target: ident(name, at),
            value,
        })),
        ..at.clone()
    }
}

/// `_emitLastValue`: gives the value of the last statement to the variable;
/// `false`: it has none.
fn emit(body: &mut Vec<Stmt>, name: &str, count: &mut u32) -> bool {
    let Some(last) = body.last_mut() else {
        return false;
    };
    let at = last.clone();
    let value = match &mut last.kind {
        StmtKind::ForRange(_) | StmtKind::ForIn(_) | StmtKind::While(_) => {
            match capture(body, count) {
                Some(inner) => ident(&inner, &at),
                None => return false,
            }
        }
        StmtKind::Expr(e) => {
            let value = e.clone();
            *last = set(name, value, &at);
            return true;
        }
        StmtKind::Assign(a) => match &a.target.kind {
            ExprKind::Ident { .. } => a.target.clone(),
            // The whole assignment is the value: not modelled.
            _ => return false,
        },
        StmtKind::VarDecl(d) => match d.declarators.last() {
            Some(d) => ident(&d.name.text, &at),
            None => return false,
        },
        StmtKind::If(i) => {
            let mut any = false;
            let mut chain = Some(&mut **i);
            while let Some(i) = chain {
                any |= !i.then.is_empty() && emit(&mut i.then, name, count);
                chain = match i.otherwise.as_deref_mut() {
                    Some(ast::Else::If(next)) => Some(next),
                    Some(ast::Else::Block(b)) => {
                        any |= !b.is_empty() && emit(b, name, count);
                        None
                    }
                    None => None,
                };
            }
            return any;
        }
        _ => return false,
    };
    body.push(set(name, value, &at));
    true
}

/// Whether a loop that ends in an assignment to a field or an element is
/// among the loops taken apart.
pub(crate) fn assigns_member(body: &[Stmt]) -> bool {
    match body.last().map(|s| &s.kind) {
        Some(StmtKind::ForRange(f)) => assigns_member(&f.body),
        Some(StmtKind::ForIn(f)) => assigns_member(&f.body),
        Some(StmtKind::While(w)) => assigns_member(&w.body),
        Some(StmtKind::Assign(a)) => !matches!(a.target.kind, ExprKind::Ident { .. }),
        Some(StmtKind::If(i)) => {
            let mut chain = Some(&**i);
            while let Some(i) = chain {
                if assigns_member(&i.then) {
                    return true;
                }
                chain = match i.otherwise.as_deref() {
                    Some(ast::Else::If(next)) => Some(next),
                    Some(ast::Else::Block(b)) => return assigns_member(b),
                    None => None,
                };
            }
            false
        }
        _ => false,
    }
}
