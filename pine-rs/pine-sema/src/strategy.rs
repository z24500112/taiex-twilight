// SPDX-License-Identifier: AGPL-3.0-only

//! `strategy()` and `strategy.*` (M5, DESIGN.md §1.16; `pine-draw/src/strategy.rs`,
//! `pine-vm/src/broker`).
//!
//! ```text
//! const temp_1 = strategy.any({title: "S", pyramiding: 2, …});         // a statement of every bar
//! const temp_7 = strategy.entry(p4, temp_6, {qty: p5});                // hoisted
//! $.get($.let.glb1_x, 0) + strategy.equity()                           // in place
//! const temp_8 = strategy.equity(); nz(temp_8)                         // an argument itself
//! const p1 = $.param(strategy.equity(), undefined, 'p1', true)         // strategy.equity[1]: in the body
//! strategy.closedtrades().profit(strategy.closedtrades() - 1)          // in place
//! ```
//!
//! The dead-code pass knows none of them: each is an effect, also what only
//! reads ([`crate::outputs::has_effect`]). What a script reads changes between
//! its bars alone, never while it runs, so where a value is read does not
//! matter but for its history.

use pine_draw::strategy::{self, Kind, Member};
use pine_std::Ty;
use pine_syntax::ast::{self, ExprKind, Pos};
use pine_vm::ir::{Body, Declaration, Expr, SlotKind, Step, StmtKind};
use pine_vm::Value;

use crate::front::declaration::STRATEGY;
use crate::front::tree::Lit;
use crate::front::types::ConstType;
use crate::lower::{callee_name, unsupported, ArgParam, Cx, Lowered, Lowering};
use crate::order::node_id;
use crate::reassoc::reassociate;
use crate::CompileError;

/// The member of `strategy` an expression names, `strategy` no variable.
fn member_of(e: &ast::Expr) -> Option<&'static Member> {
    let node = e.pinets_node();
    if !matches!(node.kind, ExprKind::Member { .. }) {
        return None;
    }
    strategy::member(&callee_name(node)?)
}

/// Whether a value of `strategy` is read by a function of its own, which the
/// generated text calls (`strategy.equity()`, `strategy.long()`).
pub(crate) fn is_getter(name: &str) -> bool {
    strategy::constant(name).is_some()
        || strategy::member(name).is_some_and(|m| matches!(m.kind, Kind::Value | Kind::Trades))
}

/// Whether reading it can neither fail nor be seen by another part of the
/// script.
pub(crate) fn only_reads(name: &str) -> bool {
    strategy::member(name).is_some_and(|m| m.kind != Kind::Call)
}

/// A value of `strategy`, or a field of its trades: returned by a function as
/// it is, it is the function that reads it, or nothing (DESIGN.md §4 T86).
pub(crate) fn is_member(name: &str) -> bool {
    is_getter(name) || strategy::member(name).is_some_and(|m| m.kind == Kind::Field)
}

/// Whether a built-in makes no difference between `strategy.closedtrades` (an
/// object with a number in it) and that number (DESIGN.md §4 T216). `direct`: it
/// stands there itself, else in a variable, whose series has the object.
pub(crate) fn takes_trades(function: &str, args: &[ast::Arg], direct: bool) -> bool {
    match function {
        "na" | "nz" | "fixnan" => true,
        "int" | "float" | "bool" => direct,
        "math.sum" | "math.random" => false,
        "str.tostring" => args.len() == 1,
        name => name.starts_with("math."),
    }
}

/// The type of a value of an argument: `$.param` makes a number of an object,
/// but of a variable's or its history's, whose series it passes on, and of a
/// getter there itself.
pub(crate) fn passed(ty: Ty, argument: &ast::Expr) -> Ty {
    let series = |e: &ast::Expr| match &e.pinets_node().kind {
        ExprKind::Ident { .. } | ExprKind::Member { .. } => true,
        ExprKind::Index { object, .. } => {
            matches!(object.pinets_node().kind, ExprKind::Ident { .. })
        }
        _ => false,
    };
    match ty.is_trades() && !series(argument) {
        true => ty.counted(),
        false => ty,
    }
}

/// Whether argument `i` of a built-in is printed: an object as its count,
/// whatever the format says.
pub(crate) fn prints(function: &str, i: usize) -> bool {
    match function {
        "str.tostring" => i == 0,
        "str.format" => i > 0,
        name => name.starts_with("log."),
    }
}

/// The parameters of the drawings that take the number of the object.
pub(crate) const PLACES: &[&str] = &[
    "x", "y", "x1", "y1", "x2", "y2", "left", "top", "right", "bottom",
];

/// The same of a `ta` function that gets a variable's series.
pub(crate) fn ta_takes_trades(function: &str) -> bool {
    matches!(
        function,
        "ta.change"
            | "ta.crossover"
            | "ta.crossunder"
            | "ta.cross"
            | "ta.rising"
            | "ta.falling"
            | "ta.valuewhen"
    )
}

const ACCOUNT_CURRENCY: &str = "strategy.account_currency";

impl Lowering {
    /// `strategy(…)`, a statement of the script's body: evaluated on every bar.
    pub(crate) fn strategy_statement(
        &mut self,
        args: &[ast::Arg],
        pos: Pos,
        line: u32,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        self.new_declaration("strategy", pos)?;
        let mut decl = Declaration {
            // `hK`: what the settings are where they are not given.
            title: Some(String::new()),
            format: Some("inherit".into()),
            ..Declaration::default()
        };
        let front = std::rc::Rc::clone(&self.front);
        for (name, value) in &front.analysis.declared {
            let at = args
                .iter()
                .find(|a| a.name.as_ref().is_some_and(|n| n.text == *name))
                .map_or(pos, |a| a.start);
            let bad = || unsupported(format!("strategy({name}=) of this form"), at);
            let text = || match value {
                Some(v) if v.ty == ConstType::Str => match &v.value {
                    Lit::Str(s) => Ok(Some(s.to_string())),
                    _ => Err(bad()),
                },
                _ => Err(bad()),
            };
            match name.as_str() {
                "title" => decl.title = text()?,
                "shorttitle" => decl.shorttitle = text()?,
                "format" => decl.format = text()?,
                "overlay" => {
                    let value = value.as_ref().and_then(|v| v.boolean());
                    decl.overlay = Some(value.ok_or_else(bad)?);
                }
                // `max_labels_count` and its like count for nothing: the
                // drawings ask `context.indicator` alone (DESIGN.md §4 T217).
                name if STRATEGY.contains(&name) => {}
                "calc_on_every_history_tick" => {}
                _ => return Err(bad()),
            }
        }
        self.set_declaration(decl);
        let mut names = Vec::with_capacity(args.len());
        let mut values = Vec::with_capacity(args.len());
        for (i, a) in args.iter().enumerate() {
            let name = match &a.name {
                None => STRATEGY.get(i).copied(),
                Some(n) if n.text == "calc_on_every_history_tick" => {
                    Some("calc_on_every_history_tick")
                }
                Some(n) => STRATEGY.iter().copied().find(|s| *s == n.text),
            };
            let Some(name) = name else {
                return Err(unsupported("strategy() with this argument", a.start));
            };
            let value = reassociate(&a.value);
            let (value, _) = self.ordered_argument(&value, Cx::STATEMENT, ArgParam::Plain)?;
            names.push(name);
            values.push(value);
        }
        let site = self.site("strategy", String::new(), names, pos.line);
        let call = Expr::Call {
            f: strategy::declare,
            site,
            args: values,
        };
        let id = self.temp(call, 0);
        self.finish(StmtKind::Expr(Expr::Temp(id)), line, body);
        Ok(())
    }

    /// Whether `strategy` names the namespace here.
    fn strategy_member(&self, e: &ast::Expr) -> Option<&'static Member> {
        member_of(e).filter(|_| !self.hides("strategy"))
    }

    fn strategy_read(&mut self, m: &'static Member, name: &str, pos: Pos) -> Expr {
        self.account_currency_read |= name == ACCOUNT_CURRENCY;
        let site = self.site(name, String::new(), Vec::new(), pos.line);
        Expr::Call {
            f: m.f,
            site,
            args: Vec::new(),
        }
    }

    /// `strategy.equity`, `strategy.long`, in place. `None`: no member of
    /// `strategy`.
    pub(crate) fn strategy_value(
        &mut self,
        e: &ast::Expr,
        name: &str,
    ) -> Result<Option<Lowered>, CompileError> {
        if !name.starts_with("strategy.") || self.hides("strategy") {
            return Ok(None);
        }
        if let Some(text) = strategy::constant(name) {
            let value = Value::str(text);
            return Ok(Some((
                Expr::Named {
                    value,
                    called: true,
                },
                Ty::Str,
            )));
        }
        match strategy::member(name) {
            Some(m) if matches!(m.kind, Kind::Value | Kind::Trades | Kind::Field) => {
                Ok(Some((self.strategy_read(m, name, e.pos), m.ty)))
            }
            _ => Err(unsupported(format!("\"{name}\""), e.pos)),
        }
    }

    /// One that is an argument itself: read ahead of the statement, and passed
    /// as the plain value it gives.
    pub(crate) fn strategy_argument(&mut self, node: &ast::Expr) -> Option<Lowered> {
        let name = callee_name(node)?;
        if !is_getter(&name) || self.hides("strategy") {
            return None;
        }
        if strategy::constant(&name).is_some() {
            return self.strategy_value(node, &name).ok().flatten();
        }
        let m = strategy::member(&name)?;
        let read = self.strategy_read(m, &name, node.pos);
        let id = self.temp(read, node_id(node));
        Some((Expr::Temp(id), m.ty))
    }

    /// `String(strategy.closedtrades)`.
    pub(crate) fn trades_text(&mut self, value: Expr, pos: Pos) -> Expr {
        Expr::Call {
            f: strategy::trades_text,
            site: self.site("str.tostring", String::new(), vec!["value"], pos.line),
            args: vec![value],
        }
    }

    /// `$.stockRequestAccountCurrency(strategy.account_currency())`: what
    /// `request.currency_rate()` gets for `strategy.account_currency`.
    pub(crate) fn declared_currency(&mut self, node: &ast::Expr) -> Option<Expr> {
        let node = node.pinets_node();
        let ExprKind::Member { .. } = &node.kind else {
            return None;
        };
        let name = callee_name(node).filter(|n| n == ACCOUNT_CURRENCY)?;
        if self.hides("strategy") {
            return None;
        }
        Some(Expr::Call {
            f: strategy::declared_currency,
            site: self.site(&name, String::new(), Vec::new(), node.pos.line),
            args: Vec::new(),
        })
    }

    /// The record of a value whose history is read (`strategy.equity[1]`): taken
    /// on every bar by the script's body, ahead of the statement around it or of
    /// the function it is in, as that of `ta.nvi[1]` (DESIGN.md §4 T188). `None`:
    /// no member of `strategy`.
    pub(crate) fn strategy_record(
        &mut self,
        node: &ast::Expr,
        pos: Pos,
    ) -> Result<Option<(u32, u32, Ty)>, CompileError> {
        let Some(name) = callee_name(node).filter(|n| n.starts_with("strategy.")) else {
            return Ok(None);
        };
        if self.hides("strategy") {
            return Ok(None);
        }
        let m = strategy::member(&name).filter(|m| matches!(m.kind, Kind::Value | Kind::Trades));
        let Some(m) = m else {
            return Err(unsupported(format!("the history of {name}"), pos));
        };
        let at = match self.funcs.current {
            Some(_) => match self.function_positions.last() {
                Some(at) => Some(*at),
                None => {
                    return Err(unsupported(
                        format!("the history of {name} inside a function"),
                        pos,
                    ))
                }
            },
            None => None,
        };
        // Its record is the script body's.
        let current = self.funcs.current.take();
        let expr = self.strategy_read(m, &name, pos);
        let made = if at.is_some() || self.scopes.len() > 1 || self.nesting > 0 {
            let slot = self.new_slot(format!("p{}", self.slots.len()), SlotKind::Record);
            let temp = self.new_temp();
            let step = Step::Record {
                slot,
                temp,
                expr,
                any: true,
            };
            match at {
                Some(at) => self.function_hoists.entry(at).or_default().push(step),
                None => self.main_hoists.push(step),
            }
            (slot, temp)
        } else {
            self.record(expr, true)
        };
        self.funcs.current = current;
        // The record keeps the number of the object.
        let ty = if m.ty == Ty::Trades { Ty::Int } else { m.ty };
        Ok(Some((made.0, made.1, ty)))
    }

    /// `strategy.entry(…)`, `strategy.closedtrades.profit(…)`. `None`: no
    /// function of `strategy`.
    pub(crate) fn strategy_call(
        &mut self,
        e: &ast::Expr,
        callee: &ast::Expr,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Option<Lowered>, CompileError> {
        let Some(name) = callee_name(callee).filter(|n| n.starts_with("strategy.")) else {
            return Ok(None);
        };
        if self.hides("strategy") {
            return Ok(None);
        }
        let pos = e.pos;
        let member = self.strategy_member(callee);
        match member {
            Some(m) if m.kind == Kind::OfTrade => {
                self.trade_figure(m, &name, args, cx, pos).map(Some)
            }
            Some(m) if m.kind == Kind::Call => self.order_call(e, m, &name, args, cx).map(Some),
            _ => Err(unsupported(format!("{name}()"), pos)),
        }
    }

    /// `strategy.closedtrades().profit(n)`: in place, a plain argument.
    fn trade_figure(
        &mut self,
        m: &'static Member,
        name: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
    ) -> Result<Lowered, CompileError> {
        let known = |a: &ast::Arg| a.name.as_ref().is_none_or(|n| m.params.contains(&&*n.text));
        let arg = match args {
            [] => None,
            [a] if known(a) => Some(a),
            _ => return Err(unsupported(format!("{name}() with these arguments"), pos)),
        };
        let mut values = Vec::new();
        if let Some(a) = arg {
            self.no_bare_series(&a.value)?;
            let (v, ty) = self.expr(&reassociate(&a.value), cx)?;
            if !ty.counted().is_numeric() {
                return Err(unsupported(
                    format!("{name}() of a {} value", ty.name()),
                    a.start,
                ));
            }
            values.push(v);
        }
        let params = m.params[..values.len()].to_vec();
        let site = self.site(name, String::new(), params, pos.line);
        let call = Expr::Call {
            f: m.f,
            site,
            args: values,
        };
        Ok((call, m.ty))
    }

    /// An order, a rule, a conversion: hoisted, its arguments bound when it runs.
    fn order_call(
        &mut self,
        e: &ast::Expr,
        m: &'static Member,
        name: &str,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Lowered, CompileError> {
        let pos = e.pos;
        if cx.header {
            return Err(unsupported(format!("{name}() in a loop header"), pos));
        }
        self.no_lost_local(args)?;
        let bound = !name.starts_with("strategy.risk.") && m.ty != Ty::Float;
        // One behind a named one goes to another place in JavaScript (T252), but
        // for the orders.
        let named = args.iter().position(|a| a.name.is_some());
        let behind = named.and_then(|n| args[n..].iter().find(|a| a.name.is_none()));
        if let Some(a) = behind.filter(|_| !bound) {
            return Err(unsupported(
                format!("a positional argument of {name}() after a named one"),
                a.start,
            ));
        }
        let mut names: Vec<&'static str> = Vec::with_capacity(args.len());
        let mut values = Vec::with_capacity(args.len());
        let mut placed: Vec<(usize, &ast::Arg)> = Vec::with_capacity(args.len());
        for (i, a) in args.iter().enumerate() {
            let at = match &a.name {
                None => Some(i),
                Some(n) => m.params.iter().position(|p| *p == n.text),
            };
            // `strategy.cancel_all()` looks at its first argument.
            let known = at.filter(|k| *k < m.params.len() || name == "strategy.cancel_all");
            let Some(at) = known.filter(|k| placed.iter().all(|(p, _)| p != k)) else {
                return Err(unsupported(
                    match &a.name {
                        None => format!("{name}() with {} arguments", args.len()),
                        Some(n) => format!("{name}({}=)", n.text),
                    },
                    a.start,
                ));
            };
            placed.push((at, a));
        }
        // The arguments of the other functions are put in their places.
        if !bound {
            placed.sort_by_key(|(at, _)| *at);
        }
        for (at, a) in placed {
            // `strategy.param(x)` of what is left out ahead of it.
            while !bound && values.len() < at {
                names.push("");
                values.push(Expr::Const(Value::Undef));
            }
            let written = reassociate(&a.value);
            let before = self.loose;
            let (v, ty) = self.ordered_argument(&written, cx, ArgParam::Plain)?;
            let v = self.placed(v, &a.value, cx, before);
            // An object is no number here: `strategy.entry("L", strategy.long,
            // strategy.closedtrades)` has no size (DESIGN.md §4 T216).
            let ty = if bound { passed(ty, &a.value) } else { ty };
            if matches!(
                ty,
                Ty::Trades
                    | Ty::TradesOrInt
                    | Ty::TradesOrFloat
                    | Ty::Array(_)
                    | Ty::Udt(_)
                    | Ty::Map(..)
                    | Ty::Matrix(_)
                    | Ty::Drawing(_)
                    | Ty::Plot
                    | Ty::Display
            ) {
                return Err(unsupported(
                    format!("{name}() of a {} value", ty.name()),
                    a.start,
                ));
            }
            names.push(match &a.name {
                Some(_) if bound => m.params[at],
                _ => "",
            });
            values.push(v);
        }
        // `strategy.exit()` takes one of the plots' numbers.
        let id = match name {
            "strategy.exit" => self.exit_id(pos),
            _ => String::new(),
        };
        let site = self.site(name, id, names, pos.line);
        let call = Expr::Call {
            f: m.f,
            site,
            args: values,
        };
        Ok(match cx.lazy {
            true => (call, m.ty),
            false => (Expr::Temp(self.temp(call, node_id(e))), m.ty),
        })
    }
}
