// SPDX-License-Identifier: AGPL-3.0-only

//! PineTS's code generator re-associates operators (DESIGN.md §4 T1): it
//! parenthesises a right operand of the same precedence only for `-`, `/`,
//! `%` (and, with the site's patch, `%` under `*`), and the emitted
//! JavaScript is parsed again, left-associatively. So `a + (b + c)` runs as
//! `(a + b) + c` and `a == (b != c)` as `(a == b) != c`
//! (`PTS/transpiler/pineToJS/codegen.ts:1554-1599`,
//! `web/pine-direction-build.ts:86-87`).
//!
//! [`reassociate`] returns the tree JavaScript evaluates.

use pine_syntax::ast::{Arg, BinaryOp, Expr, ExprKind};

/// `getPrecedence` of the code generator.
fn precedence(e: &Expr) -> u8 {
    match &e.pinets_node().kind {
        ExprKind::Binary { op, .. } => binary_precedence(*op),
        ExprKind::Unary { .. } => 15,
        ExprKind::Ternary { .. } => 3,
        ExprKind::Call { .. } | ExprKind::Member { .. } | ExprKind::Index { .. } => 19,
        _ => 20,
    }
}

fn binary_precedence(op: BinaryOp) -> u8 {
    match op {
        BinaryOp::Mul | BinaryOp::Div | BinaryOp::Mod => 13,
        BinaryOp::Add | BinaryOp::Sub => 12,
        BinaryOp::Lt | BinaryOp::Le | BinaryOp::Gt | BinaryOp::Ge => 10,
        BinaryOp::Eq | BinaryOp::Ne => 9,
        BinaryOp::And => 5,
        BinaryOp::Or => 4,
    }
}

/// The expression as the re-parsed JavaScript groups it.
pub fn reassociate(e: &Expr) -> Expr {
    let kind = match &e.kind {
        ExprKind::Binary { op, left, right } => {
            let left = reassociate(left);
            let right = reassociate(right);
            let p = binary_precedence(*op);
            if let ExprKind::Binary { op: right_op, .. } = &right.kind {
                let same = binary_precedence(*right_op) == p;
                let keeps_parens = matches!(op, BinaryOp::Sub | BinaryOp::Div | BinaryOp::Mod)
                    || (*op == BinaryOp::Mul && *right_op == BinaryOp::Mod);
                if same && !keeps_parens {
                    return graft(right, *op, left, p);
                }
            }
            ExprKind::Binary {
                op: *op,
                left: Box::new(left),
                right: Box::new(right),
            }
        }
        ExprKind::Unary { op, operand } => ExprKind::Unary {
            op: *op,
            operand: Box::new(reassociate(operand)),
        },
        ExprKind::Ternary {
            test,
            then,
            otherwise,
        } => ExprKind::Ternary {
            test: Box::new(reassociate(test)),
            then: Box::new(reassociate(then)),
            otherwise: Box::new(reassociate(otherwise)),
        },
        ExprKind::Call {
            callee,
            generic,
            args,
        } => ExprKind::Call {
            callee: callee.clone(),
            generic: generic.clone(),
            args: args
                .iter()
                .map(|a| Arg {
                    name: a.name.clone(),
                    value: reassociate(&a.value),
                    start: a.start,
                })
                .collect(),
        },
        // A member's object and a history offset are generated (and
        // re-parsed) like any other expression: `(a * (b * c))[1]`.
        ExprKind::Index { object, index } => ExprKind::Index {
            object: Box::new(reassociate(object)),
            index: Box::new(reassociate(index)),
        },
        ExprKind::Tuple(items) => ExprKind::Tuple(items.iter().map(reassociate).collect()),
        other => other.clone(),
    };
    Expr {
        kind,
        pos: e.pos,
        group_start: e.group_start,
    }
}

/// `left op right` where `right` (already a left-associative chain at
/// precedence `p`) was written without parentheses: `left op` attaches to
/// the chain's leftmost operand.
fn graft(right: Expr, op: BinaryOp, left: Expr, p: u8) -> Expr {
    let Expr {
        kind,
        pos,
        group_start,
    } = right;
    let ExprKind::Binary {
        op: right_op,
        left: inner_left,
        right: inner_right,
    } = kind
    else {
        unreachable!("graft on a binary chain")
    };
    let new_left =
        if precedence(&inner_left) == p && matches!(inner_left.kind, ExprKind::Binary { .. }) {
            graft(*inner_left, op, left, p)
        } else {
            let pos = left.pos;
            Expr {
                kind: ExprKind::Binary {
                    op,
                    left: Box::new(left),
                    right: inner_left,
                },
                pos,
                group_start: None,
            }
        };
    Expr {
        kind: ExprKind::Binary {
            op: right_op,
            left: Box::new(new_left),
            right: inner_right,
        },
        pos,
        group_start,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn shape(e: &Expr) -> String {
        match &e.kind {
            ExprKind::Binary { op, left, right } => {
                format!(
                    "({} {} {})",
                    shape(left),
                    op.pinets_operator(),
                    shape(right)
                )
            }
            ExprKind::Ident { name, .. } => name.clone(),
            ExprKind::Unary { op, operand } => {
                format!("{}{}", op.pinets_operator(), shape(operand))
            }
            ExprKind::Index { object, index } => format!("{}[{}]", shape(object), shape(index)),
            ExprKind::Number { raw, .. } => raw.clone(),
            _ => "?".into(),
        }
    }

    fn js(src: &str) -> String {
        let program = pine_syntax::parse(&format!("//@version=6\nx = {src}\n")).unwrap();
        let pine_syntax::ast::StmtKind::VarDecl(d) = &program.body[0].kind else {
            panic!()
        };
        shape(&reassociate(&d.declarators[0].init))
    }

    #[test]
    fn same_precedence_right_operands_lose_their_parentheses() {
        assert_eq!(js("a + (b + c)"), "((a + b) + c)");
        assert_eq!(js("a + (b - c)"), "((a + b) - c)");
        assert_eq!(js("a - (b + c)"), "(a - (b + c))");
        assert_eq!(js("a * (b / c)"), "((a * b) / c)");
        assert_eq!(js("a * (b % c)"), "(a * (b % c))");
        assert_eq!(js("a / (b * c)"), "(a / (b * c))");
        assert_eq!(js("a + (b + (c + d))"), "(((a + b) + c) + d)");
        assert_eq!(js("a + ((b - c) + d)"), "(((a + b) - c) + d)");
        assert_eq!(js("a + (b - (c + d))"), "((a + b) - (c + d))");
        assert_eq!(js("a == (b != c)"), "((a == b) != c)");
        assert_eq!(js("a < (b >= c)"), "((a < b) >= c)");
        assert_eq!(js("a == (b < c)"), "(a == (b < c))");
        assert_eq!(js("a * (b + c)"), "(a * (b + c))");
        assert_eq!(js("x - (a + (b + c))"), "(x - ((a + b) + c))");
        assert_eq!(js("(a + b) * (c * d)"), "(((a + b) * c) * d)");
        assert_eq!(js("x[1] + (a * (b * c))[2]"), "(x[1] + ((a * b) * c)[2])");
    }
}
