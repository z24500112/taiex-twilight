// SPDX-License-Identifier: AGPL-3.0-only

//! Calls of `request.security()` (M3, `pine-rs/DESIGN-M3.md` §M1.1).
//!
//! The generated JavaScript hoists the call with its arguments ahead of the
//! statement that holds it, never lazily:
//!
//! ```text
//! const p1 = request.param(sym, undefined, 'p1');
//! const p2 = request.param(tf, undefined, 'p2');
//! const p3 = $.stockRequestEvaluation('p3', false)            // the operand
//!   ? request.param(<expr>, undefined, 'p3') : [NaN, 'p3'];
//! const temp_1 = await request.security(p1, p2, p3);
//! ```
//!
//! and guards the statements hoisted out of the operand by the same
//! condition. Here the operand is one [`Step::Operand`]: `slices.rs` takes
//! it out of the chart's program and cuts the script at it. A call anywhere
//! else than in a statement of the script body, and operands other than
//! numbers and tuples of numbers, are refused so far (phases B and C).

use std::fmt::Write as _;
use std::rc::Rc;

use pine_std::Ty;
use pine_syntax::ast::{self, BinaryOp, ExprKind, UnaryOp};
use pine_vm::ir::{Expr, Operand, Plan, RequestSite, Step};
use pine_vm::{BuiltinSeries, Value};

use crate::lower::{callee_name, unsupported, ArgParam, Cx, Lowered, Lowering, PRICE_SERIES};
use crate::order::node_id;
use crate::CompileError;

/// The parameters in their order (`SECURITY_SIGNATURES`).
const PARAMETERS: &[&str] = &[
    "symbol",
    "timeframe",
    "expression",
    "gaps",
    "lookahead",
    "ignore_invalid_symbol",
    "currency",
    "calc_bars_count",
];

/// The lowered operand: its steps, its value, the types of its slots, and
/// whether it is a tuple.
struct Lifted {
    steps: Vec<Step>,
    value: Expr,
    types: Vec<Ty>,
    tuple: bool,
}

impl Lowering {
    /// Whether a call is the built-in `request.security()`.
    pub(crate) fn is_security(&self, callee: &ast::Expr) -> bool {
        callee_name(callee).as_deref() == Some("request.security")
            && !self.funcs.declared("request.security")
            && self.lookup("request").is_none()
    }

    /// `request.security(...)` as a value.
    pub(crate) fn security_value(
        &mut self,
        e: &ast::Expr,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Lowered, CompileError> {
        let (value, types, tuple) = self.security_call(e, args, cx)?;
        match types[..] {
            [ty] if !tuple => Ok((value, ty)),
            _ => Err(unsupported(
                "the tuple of request.security() outside a tuple declaration",
                e.pos,
            )),
        }
    }

    /// `[a, b] = request.security(...)`: the call and the slots' types.
    pub(crate) fn security_tuple(
        &mut self,
        e: &ast::Expr,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<(Expr, Vec<Ty>), CompileError> {
        let (value, types, tuple) = self.security_call(e, args, cx)?;
        if !tuple {
            return Err(unsupported("a tuple from one requested value", e.pos));
        }
        Ok((value, types))
    }

    fn security_call(
        &mut self,
        e: &ast::Expr,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<(Expr, Vec<Ty>, bool), CompileError> {
        let pos = e.pos;
        let refused = |what: &str| Err(unsupported(format!("request.security() {what}"), pos));
        if self.in_request {
            return refused("inside another request");
        }
        if self.funcs.current.is_some() {
            return refused("inside a function");
        }
        if self.scopes.len() != 1 || self.statement_arms > 0 {
            return refused("inside a block");
        }
        if cx.lazy || cx.native {
            return refused("in an operand evaluated lazily");
        }
        if self.loose {
            return refused("after an argument that may fail");
        }
        let bound = bind(args, pos)?;
        let (Some(symbol), Some(timeframe), Some(expression)) = (bound[0], bound[1], bound[2])
        else {
            return refused("without its symbol, timeframe or expression");
        };
        if let Some(at) = bound[6] {
            return Err(unsupported("request.security(currency=)", at.start));
        }
        if let Some(at) = bound[7] {
            return Err(unsupported("request.security(calc_bars_count=)", at.start));
        }
        let gaps = merge_flag(bound[3], "gaps")?;
        if gaps {
            return Err(unsupported(
                "request.security() with barmerge.gaps_on",
                bound[3].map_or(pos, |a| a.start),
            ));
        }
        let lookahead = merge_flag(bound[4], "lookahead")?;
        let ignore_invalid = match bound[5] {
            None => false,
            Some(a) => match a.value.pinets_node().kind {
                ExprKind::Bool(b) => b,
                _ => {
                    return Err(unsupported(
                        "a computed ignore_invalid_symbol argument",
                        a.start,
                    ))
                }
            },
        };
        self.in_request = true;
        let parts = (|| {
            let symbol = self.request_text(symbol, "symbol")?;
            let timeframe = self.request_text(timeframe, "timeframe")?;
            Ok((symbol, timeframe, self.operand(&expression.value)?))
        })();
        self.in_request = false;
        // What stood in the operand went with it.
        self.loose = false;
        let (symbol, timeframe, lifted) = parts?;
        let site = self.requests.len() as u32;
        let shape = self.shape(&expression.value);
        let plan = match self.columns(&expression.value) {
            Some(columns) => Plan::Columns(columns),
            None => Plan::Pending,
        };
        self.requests.push(RequestSite {
            gaps,
            lookahead,
            ignore_invalid,
            width: lifted.tuple.then_some(lifted.types.len()),
            quota: match &shape {
                Some(shape) => Rc::from(shape.as_str()),
                None => Rc::from(format!("p{site}")),
            },
            everywhere: false,
            line: pos.line,
            column: pos.column,
            plan,
            direct: None,
        });
        let temp = self.new_temp();
        let origin = node_id(e);
        self.prelude.push(Step::Operand(Box::new(Operand {
            site,
            temp,
            steps: lifted.steps,
            value: lifted.value,
            stateless: shape.is_some(),
        })));
        self.origins.push(origin);
        let call = Expr::Request {
            site,
            symbol: Box::new(symbol),
            timeframe: Box::new(timeframe),
            operand: temp,
        };
        let value = Expr::Temp(self.temp(call, origin));
        Ok((value, lifted.types, lifted.tuple))
    }

    /// The symbol or the timeframe: `const pN = request.param(value)`. One
    /// that cannot fail stays in the call.
    fn request_text(&mut self, arg: &ast::Arg, name: &str) -> Result<Expr, CompileError> {
        let (value, ty) = self.ordered_argument(&arg.value, Cx::STATEMENT, ArgParam::Plain)?;
        if ty != Ty::Str {
            return Err(unsupported(
                format!("request.security() with a {} {name}", ty.name()),
                arg.start,
            ));
        }
        self.loose = false;
        Ok(match value {
            Expr::Const(_) | Expr::Temp(_) | Expr::Env(_) => value,
            value => Expr::Temp(self.temp(value, node_id(&arg.value))),
        })
    }

    /// The operand, taken out of the statement with what it hoisted.
    fn operand(&mut self, e: &ast::Expr) -> Result<Lifted, CompileError> {
        let param = ArgParam::Request;
        let start = self.prelude.len();
        let node = e.pinets_node();
        // A constant or a built-in variable written as the operand itself is
        // hoisted without `request.param`: the call does not find its
        // operand and the script stops (R28).
        if let ExprKind::Member { .. } = &node.kind {
            let name = callee_name(node).unwrap_or_default();
            if pine_std::math_constant(&name).is_some()
                || pine_std::ta::function(&name).is_some_and(|d| d.getter.is_some())
            {
                return Err(unsupported(
                    format!("request.security() of {name} itself"),
                    node.pos,
                ));
            }
        }
        let (value, types, tuple) = match &node.kind {
            ExprKind::Tuple(items) => {
                let mut values = Vec::with_capacity(items.len());
                let mut types = Vec::with_capacity(items.len());
                for item in items {
                    let (v, ty) = self.expr(item, Cx::STATEMENT)?;
                    values.push(v);
                    types.push(ty);
                }
                (Expr::Tuple(values), types, true)
            }
            ExprKind::Call { callee, args, .. } => {
                let user = self.tuple_call(node)?;
                let ta = callee_name(callee)
                    .filter(|n| !self.funcs.declared(n))
                    .and_then(|n| pine_std::ta::function(&n))
                    .filter(|d| {
                        matches!(d.returns, pine_std::ta::Returns::Tuple(_))
                            || d.name == "ta.vwap" && args.len() == 3
                    });
                match (user, ta) {
                    (Some(call), _) => match call.tuple {
                        Some(types) => (call.expr, types, true),
                        None => (call.expr, vec![call.ty], false),
                    },
                    (None, Some(def)) => {
                        let (expr, n) = self.ta_tuple_call(node, def, args, Cx::STATEMENT)?;
                        (expr, vec![Ty::Float; n], true)
                    }
                    (None, None) => {
                        let (v, ty) = self.ordered_argument(e, Cx::STATEMENT, param)?;
                        (v, vec![ty], false)
                    }
                }
            }
            _ => {
                let (v, ty) = self.ordered_argument(e, Cx::STATEMENT, param)?;
                (v, vec![ty], false)
            }
        };
        if let Some(ty) = types.iter().find(|t| !t.is_numeric()) {
            return Err(unsupported(
                format!("request.security() of a {} value", ty.name()),
                e.pos,
            ));
        }
        self.origins.truncate(start);
        Ok(Lifted {
            steps: self.prelude.split_off(start),
            value,
            types,
            tuple,
        })
    }

    /// `price` of `requestExpressionPlans` (`web/src/pine-unused.ts`): a
    /// candle column, or a tuple of them, each a literal number of bars
    /// back.
    fn columns(&self, e: &ast::Expr) -> Option<Vec<(BuiltinSeries, u32)>> {
        match &e.pinets_node().kind {
            ExprKind::Tuple(items) if !items.is_empty() => {
                items.iter().map(|i| self.column(i)).collect()
            }
            _ => self.column(e).map(|c| vec![c]),
        }
    }

    fn column(&self, e: &ast::Expr) -> Option<(BuiltinSeries, u32)> {
        let node = e.pinets_node();
        let (name, offset) = match &node.kind {
            ExprKind::Ident { name, .. } => (name, 0),
            ExprKind::Index { object, index } => {
                match (&object.pinets_node().kind, &index.pinets_node().kind) {
                    (ExprKind::Ident { name, .. }, ExprKind::Number { value, .. })
                        if value.fract() == 0.0 && (0.0..=10000.0).contains(value) =>
                    {
                        (name, *value as u32)
                    }
                    _ => return None,
                }
            }
            _ => return None,
        };
        if !PRICE_SERIES.contains(&name.as_str()) || self.lookup(name).is_some() {
            return None;
        }
        Some((BuiltinSeries::from_name(name)?, offset))
    }

    /// The shape of a stateless operand (`stableExpression`): candles,
    /// literals and the operators the generator writes as such. Equal
    /// shapes are one request for the limit.
    fn shape(&self, e: &ast::Expr) -> Option<String> {
        if let Some(columns) = self.columns(e) {
            let tuple = matches!(e.pinets_node().kind, ExprKind::Tuple(_));
            return Some(format!("prices {tuple} {columns:?}"));
        }
        let mut out = String::new();
        self.write_shape(e, &mut out).then_some(out)
    }

    fn write_shape(&self, e: &ast::Expr, out: &mut String) -> bool {
        let node = e.pinets_node();
        if let Some((series, offset)) = self.column(node) {
            let _ = write!(out, "{}[{offset}]", series.name());
            return true;
        }
        match &node.kind {
            ExprKind::Number { value, .. } => {
                let _ = write!(out, "{}", Value::Num(*value));
                true
            }
            ExprKind::Bool(b) => {
                let _ = write!(out, "{b}");
                true
            }
            ExprKind::Unary { op, operand } => {
                out.push_str(match op {
                    UnaryOp::Neg => "(neg ",
                    UnaryOp::Plus => "(plus ",
                    UnaryOp::Not | UnaryOp::Bang => "(not ",
                });
                let ok = self.write_shape(operand, out);
                out.push(')');
                ok
            }
            ExprKind::Binary { op, left, right } => {
                // A comparison is a call (`math.__gt`).
                if !matches!(
                    op,
                    BinaryOp::Add
                        | BinaryOp::Sub
                        | BinaryOp::Mul
                        | BinaryOp::Div
                        | BinaryOp::Mod
                        | BinaryOp::And
                        | BinaryOp::Or
                ) {
                    return false;
                }
                let _ = write!(out, "({} ", op.pinets_operator());
                let ok = self.write_shape(left, out) && {
                    out.push(' ');
                    self.write_shape(right, out)
                };
                out.push(')');
                ok
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                out.push_str("(? ");
                let ok = [test, then, otherwise].iter().all(|x| {
                    let ok = self.write_shape(x, out);
                    out.push(' ');
                    ok
                });
                out.push(')');
                ok
            }
            ExprKind::Tuple(items) => {
                out.push('[');
                let ok = items.iter().all(|x| {
                    let ok = self.write_shape(x, out);
                    out.push(' ');
                    ok
                });
                out.push(']');
                ok
            }
            _ => false,
        }
    }
}

/// The arguments by parameter; named ones follow the positional ones.
fn bind(args: &[ast::Arg], pos: ast::Pos) -> Result<Vec<Option<&ast::Arg>>, CompileError> {
    let mut bound: Vec<Option<&ast::Arg>> = vec![None; PARAMETERS.len()];
    for (i, arg) in args.iter().enumerate() {
        let k = match &arg.name {
            None => i,
            Some(n) => PARAMETERS
                .iter()
                .position(|p| *p == n.text)
                .ok_or_else(|| {
                    unsupported(
                        format!("the argument \"{}\" of request.security()", n.text),
                        arg.start,
                    )
                })?,
        };
        match bound.get_mut(k) {
            Some(slot) if slot.is_none() => *slot = Some(arg),
            _ => {
                return Err(unsupported(
                    format!("request.security() with {} arguments", args.len()),
                    pos,
                ))
            }
        }
    }
    Ok(bound)
}

/// `barmerge.gaps_on` / `barmerge.gaps_off` as written.
fn merge_flag(arg: Option<&ast::Arg>, name: &str) -> Result<bool, CompileError> {
    let Some(arg) = arg else {
        return Ok(false);
    };
    match callee_name(arg.value.pinets_node()).as_deref() {
        Some(n) if n == format!("barmerge.{name}_on") => Ok(true),
        Some(n) if n == format!("barmerge.{name}_off") => Ok(false),
        _ => Err(unsupported(
            format!("this {name} argument of request.security()"),
            arg.start,
        )),
    }
}
