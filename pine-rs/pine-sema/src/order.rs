// SPDX-License-Identifier: AGPL-3.0-only

//! The order in which PineTS hoists the calls inside a call's argument
//! (DESIGN.md §1.5). A statement's expression is hoisted left to right,
//! inner calls first; an argument goes through `transformFunctionArgument`
//! (`PTS/transpiler/transformers/ExpressionTransformer.ts:1002-1225`), which
//! for `a - (f(x) - 1)` first transforms the nested operands (`f(x)`) and
//! only then walks the expression for the calls left (`a`'s). So
//! `math.max(math.abs(c) - (math.floor(o) - 1), 1)` hoists `math.floor`
//! before `math.abs`.
//!
//! Constant getters (`math.pi`, `color.red`) follow the same machinery: a
//! getter that is a call's argument itself is hoisted (`const temp_N =
//! math.e()`), even when the call is in a lazy operand and stays in place;
//! one inside an argument's expression is turned into an in-place call
//! (`math.phi()`) by the walk of the expression that holds it, and hoisted
//! as a call by the next enclosing walk, if there is one: in
//! `nz(low + math.phi)` it stays in place, in `nz((low + math.phi) * 2)` it
//! is hoisted. A built-in variable of `ta` (`ta.vwap`) too: in place it has
//! the state all of them share, hoisted one of its own (M4).
//!
//! Calls inside lazy operands (`?:` branches, the right side of `and`/`or`)
//! are not hoisted, and nothing in their arguments is (`_lazyOperand`
//! suppresses hoisting, `ExpressionTransformer.ts:1771-1795`), except the
//! getters that are an argument themselves.

use std::collections::HashSet;

use pine_syntax::ast::{BinaryOp, Expr, ExprKind};

/// The identity of a syntax node (the lowering records it for each hoisted
/// step).
pub fn node_id(e: &Expr) -> usize {
    e.pinets_node() as *const Expr as usize
}

/// The calls, constant getters and arguments' records of an argument the
/// JavaScript engine hoists, in its order; and which of them are getters.
pub fn argument_order(arg: &Expr, lazy: bool) -> (Vec<usize>, HashSet<usize>) {
    // The argument of a lazy call: hoisting is suppressed.
    let mut order = Order {
        suppressed: lazy,
        ..Order::default()
    };
    order.argument(arg, lazy);
    (order.out, order.getters)
}

#[derive(Default)]
struct Order {
    out: Vec<usize>,
    done: HashSet<usize>,
    /// Getters an inner walk turned into in-place calls.
    converted: HashSet<usize>,
    getters: HashSet<usize>,
    /// Inside a lazy call's arguments.
    suppressed: bool,
}

fn is_getter(e: &Expr) -> bool {
    if !matches!(e.kind, ExprKind::Member { .. }) {
        return false;
    }
    pine_syntax::ast::pinets_callee_name(e, None).is_some_and(|name| {
        pine_std::math_constant(&name).is_some()
            || pine_std::color_constant(&name).is_some()
            || pine_std::ta::function(&name).is_some_and(|d| d.getter.is_some())
            || crate::strategy::is_getter(&name)
    })
}

fn logical(op: &BinaryOp) -> bool {
    matches!(op, BinaryOp::And | BinaryOp::Or)
}

impl Order {
    /// `transformFunctionArgument`.
    fn argument(&mut self, e: &Expr, lazy: bool) {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::Binary { .. } => self.composite(e, lazy),
            ExprKind::Unary { operand, .. } => {
                self.operand(operand, lazy);
                self.walk(e, lazy);
            }
            // `transformConditionalOperands`: a walk of the test.
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                self.walk(test, lazy);
                self.walk(then, true);
                self.walk(otherwise, true);
            }
            ExprKind::Call { .. } => self.call(e, lazy),
            ExprKind::Member { .. } if is_getter(e) => self.hoist(e, true),
            _ => {}
        }
    }

    /// A hoisted step; `direct`: a getter that is an argument itself, which
    /// is hoisted even inside a lazy call.
    fn hoist(&mut self, e: &Expr, direct: bool) {
        let id = node_id(e);
        if self.suppressed && !direct {
            return;
        }
        if self.done.insert(id) {
            self.out.push(id);
            if is_getter(e) {
                self.getters.insert(id);
            }
        }
    }

    /// `transformCallExpression`: the arguments, then the call itself
    /// (in place when lazy).
    fn call(&mut self, e: &Expr, lazy: bool) {
        if self.done.contains(&node_id(e)) {
            return;
        }
        let outer = self.suppressed;
        self.suppressed |= lazy;
        if let ExprKind::Call { args, .. } = &e.kind {
            for a in args {
                self.argument(&a.value, lazy);
                // The argument's own record, `const pN = $.param(...)`.
                let id = node_id(&a.value);
                if !self.suppressed && !self.out.contains(&id) {
                    self.out.push(id);
                }
            }
        }
        self.suppressed = outer;
        if lazy || outer {
            self.done.insert(node_id(e));
        } else {
            self.hoist(e, false);
        }
    }

    /// `getParamFromBinaryExpression`/`getParamFromLogicalExpression`: the
    /// operands' nested expressions first, then the calls the walk finds.
    fn composite(&mut self, e: &Expr, lazy: bool) {
        if let ExprKind::Binary { op, left, right } = &e.kind {
            self.operand(left, lazy);
            self.operand(right, lazy || logical(op));
        }
        self.walk(e, lazy);
    }

    /// `transformOperand`: composite operands are transformed now; calls
    /// wait for the enclosing walk.
    fn operand(&mut self, e: &Expr, lazy: bool) {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::Binary { .. } => self.composite(e, lazy),
            ExprKind::Unary { operand, .. } => {
                self.operand(operand, lazy);
                self.walk(e, lazy);
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                self.operand(test, lazy);
                self.operand(then, true);
                self.operand(otherwise, true);
            }
            _ => {}
        }
    }

    /// The walk for untransformed calls, in tree order.
    fn walk(&mut self, e: &Expr, lazy: bool) {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::Call { .. } => self.call(e, lazy),
            ExprKind::Binary { op, left, right } => {
                self.walk(left, lazy);
                self.walk(right, lazy || logical(op));
            }
            ExprKind::Unary { operand, .. } => self.walk(operand, lazy),
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                self.walk(test, lazy);
                self.walk(then, true);
                self.walk(otherwise, true);
            }
            ExprKind::Member { .. } if is_getter(e) => {
                // A converted getter is a call made after the lazy marking:
                // the next walk hoists it, lazy operand or not.
                if !self.converted.insert(node_id(e)) {
                    self.hoist(e, false);
                }
            }
            _ => {}
        }
    }
}
