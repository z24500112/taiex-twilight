// SPDX-License-Identifier: AGPL-3.0-only

//! The syntax tree to the IR (DESIGN.md §2.4) for the features of M2 phase
//! 1: global declarations and assignments, expressions over the current bar,
//! `plot()`. Anything else is refused with [`CompileError::Unsupported`], so
//! the host can leave the script to the JavaScript engine.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_std::catalogue::{Accepts, FunctionDef, Returns, Schedule};
use pine_std::Ty;
use pine_syntax::ast::{
    self, AssignOp, BinaryOp, DeclMode, ExprKind, Pos, StmtKind as AstStmt, UnaryOp,
};
use pine_vm::ir::{Body, CallSite, Declaration, Expr, Program, SlotInfo, Step, Stmt, StmtKind};
use pine_vm::ops::{BinOp, UnOp};
use pine_vm::{BarState, BuiltinFn, BuiltinSeries, Value};

use crate::order::{argument_order, node_id};
use crate::reassoc::reassociate;
use crate::CompileError;

/// Names a script may not redeclare in this phase (the built-ins it can
/// read, and the namespaces).
const RESERVED: &[&str] = &[
    "open",
    "high",
    "low",
    "close",
    "volume",
    "hl2",
    "hlc3",
    "ohlc4",
    "hlcc4",
    "time",
    "time_close",
    "bar_index",
    "last_bar_index",
    "last_bar_time",
    "na",
    "nz",
    "int",
    "float",
    "bool",
    "string",
    "color",
    "math",
    "plot",
    "indicator",
    "barstate",
    "format",
    "true",
    "false",
    "ta",
    "str",
    "array",
    "map",
    "matrix",
    "label",
    "line",
    "box",
    "table",
    "request",
    "input",
    "strategy",
    "syminfo",
    "timeframe",
    "session",
    "chart",
    "runtime",
    "log",
    "alert",
    "alertcondition",
    "fixnan",
    "timestamp",
    "plotshape",
    "plotchar",
    "hline",
    "fill",
    "bgcolor",
    "barcolor",
];

#[derive(Clone)]
struct Global {
    slot: u32,
    ty: Ty,
    /// The declared type, which assignments must keep.
    declared: Option<Ty>,
    /// PineTS's code generator holds it for a string variable: `na`
    /// assigned to it is written `""` (`codegen.ts:990-1002, 1622-1646`).
    string: bool,
    /// A `const` value for the type checker: a constant initialiser, no
    /// `simple`/`series` annotation, never assigned again.
    constant: bool,
}

pub struct Lowering {
    globals: HashMap<String, Global>,
    /// Variable types from the previous pass (assignments widen them).
    known: HashMap<String, Ty>,
    /// Types learnt in this pass.
    learnt: HashMap<String, Ty>,
    slots: Vec<SlotInfo>,
    sites: Vec<CallSite>,
    temps: u32,
    plots: usize,
    prelude: Vec<Step>,
    /// The syntax node each prelude step comes from ([`order::node_id`]).
    origins: Vec<usize>,
    /// Constant getters inside arguments that the JavaScript engine hoists.
    hoisted_getters: HashSet<usize>,
    decl: Option<Declaration>,
    /// Names assigned with `:=` or a compound operator anywhere.
    assigned: HashSet<String>,
    plot_count: u32,
}

fn unsupported(feature: impl Into<String>, pos: Pos) -> CompileError {
    CompileError::Unsupported {
        feature: feature.into(),
        line: pos.line,
        column: pos.column,
    }
}

type Lowered = (Expr, Ty);

impl Lowering {
    pub fn new(known: HashMap<String, Ty>) -> Lowering {
        Lowering {
            globals: HashMap::new(),
            known,
            learnt: HashMap::new(),
            slots: Vec::new(),
            sites: Vec::new(),
            temps: 0,
            plots: 0,
            prelude: Vec::new(),
            origins: Vec::new(),
            hoisted_getters: HashSet::new(),
            decl: None,
            assigned: HashSet::new(),
            plot_count: 0,
        }
    }

    /// Lowers the script; also returns the variable types this pass found
    /// (a fixed point is reached when they equal the ones it started from).
    pub fn run(
        mut self,
        stmts: &[ast::Stmt],
    ) -> (Result<Program, CompileError>, HashMap<String, Ty>) {
        let result = self.program(stmts);
        (result, self.learnt)
    }

    fn program(&mut self, stmts: &[ast::Stmt]) -> Result<Program, CompileError> {
        let mut body = Body::default();
        collect_assigned(stmts, &mut self.assigned);
        for stmt in stmts {
            self.statement(stmt, &mut body)?;
        }
        let Some(decl) = self.decl.take() else {
            return Err(unsupported(
                "a script without indicator()",
                Pos { line: 1, column: 1 },
            ));
        };
        Ok(Program {
            main: body,
            slots: std::mem::take(&mut self.slots),
            sites: std::mem::take(&mut self.sites),
            temps: self.temps,
            decl,
            plot_count: self.plot_count,
        })
    }

    fn statement(&mut self, stmt: &ast::Stmt, body: &mut Body) -> Result<(), CompileError> {
        match &stmt.kind {
            AstStmt::Sequence(items) => {
                for s in items {
                    self.statement(s, body)?;
                }
                Ok(())
            }
            AstStmt::VarDecl(decl) => {
                for d in &decl.declarators {
                    self.declaration(d, stmt.line, body)?;
                }
                Ok(())
            }
            AstStmt::Assign(assign) => self.assignment(assign, stmt, body),
            AstStmt::Expr(e) => self.expression_statement(e, stmt.line, body),
            other => Err(unsupported(statement_name(other), stmt.start)),
        }
    }

    fn finish(&mut self, kind: StmtKind, line: u32, body: &mut Body) {
        body.stmts.push(Stmt {
            prelude: {
                self.origins.clear();
                std::mem::take(&mut self.prelude)
            },
            kind,
            line,
        });
    }

    fn declaration(
        &mut self,
        d: &ast::Declarator,
        line: u32,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        let name = &d.name.text;
        if d.mode != DeclMode::Plain {
            return Err(unsupported(
                format!("{} declaration", d.mode.pinets_kind()),
                d.name.pos,
            ));
        }
        if RESERVED.contains(&name.as_str()) {
            return Err(unsupported(
                format!("declaring the built-in name \"{name}\""),
                d.name.pos,
            ));
        }
        if self.globals.contains_key(name) {
            return Err(unsupported(format!("redeclaring \"{name}\""), d.name.pos));
        }
        let declared = match &d.ty {
            None => None,
            Some(t) => Some(
                annotation(t)
                    .ok_or_else(|| unsupported(format!("the type \"{t}\""), d.name.pos))?,
            ),
        };
        let init = reassociate(&d.init);
        // Declared `string`, or undeclared with a string (or colour) literal.
        let string = match &d.ty {
            Some(t) => is_string_type(t),
            None => matches!(init.kind, ExprKind::String { .. } | ExprKind::Color { .. }),
        };
        let constant = !d
            .ty
            .as_deref()
            .is_some_and(|t| t.split_whitespace().any(|w| w == "simple" || w == "series"))
            && !self.assigned.contains(name)
            && self.is_const(&init);
        let (value, ty) = if string && is_na(&init) {
            (Expr::Const(Value::str("")), Ty::Na)
        } else {
            self.expr(&init, false)?
        };
        if let Some(declared) = declared {
            if !assignable(declared, ty) {
                return Err(unsupported(
                    format!("a {} value declared {}", ty.name(), declared.name()),
                    d.name.pos,
                ));
            }
        }
        let slot = self.slots.len() as u32;
        self.slots.push(SlotInfo {
            name: format!("glb1_{}", d.name.pinets_name()),
        });
        let mut ty = declared.unwrap_or(ty);
        if declared.is_none() {
            if let Some(&wider) = self.known.get(name) {
                ty = ty.join(wider);
            }
        }
        self.learnt.insert(name.clone(), ty);
        self.globals.insert(
            name.clone(),
            Global {
                slot,
                ty,
                declared,
                string,
                constant,
            },
        );
        self.finish(StmtKind::Init { slot, value }, line, body);
        Ok(())
    }

    fn assignment(
        &mut self,
        assign: &ast::Assign,
        stmt: &ast::Stmt,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        let ExprKind::Ident { name, .. } = &assign.target.kind else {
            return Err(unsupported(
                "assigning to a field or element",
                assign.target.pos,
            ));
        };
        if assign.op == AssignOp::Eq {
            return Err(unsupported("`=` on an existing name", assign.target.pos));
        }
        let Some(global) = self.globals.get(name).cloned() else {
            return Err(unsupported(
                format!("assigning the undeclared \"{name}\""),
                assign.target.pos,
            ));
        };
        let value = reassociate(&assign.value);
        let (rhs, rhs_ty) = self.expr(&value, false)?;
        let current = Expr::Slot(global.slot);
        let (value, ty) = match assign.op {
            AssignOp::Reassign if global.string && is_na(&value) => {
                (Expr::Const(Value::str("")), Ty::Na)
            }
            AssignOp::Reassign => (rhs, rhs_ty),
            op => {
                let bin = match op {
                    AssignOp::Add => BinOp::Add,
                    AssignOp::Sub => BinOp::Sub,
                    // `*=` is a raw product (`_stockCompoundProduct`, §4 T2).
                    AssignOp::Mul => BinOp::MulRaw,
                    AssignOp::Div => BinOp::Div,
                    AssignOp::Mod => BinOp::Rem,
                    _ => unreachable!(),
                };
                let ty = arithmetic_type(bin, global.ty, rhs_ty);
                (
                    Expr::Binary {
                        op: bin,
                        left: Box::new(current),
                        right: Box::new(rhs),
                    },
                    ty,
                )
            }
        };
        match global.declared {
            Some(declared) => {
                if !assignable(declared, ty) {
                    return Err(unsupported(
                        format!(
                            "assigning a {} value to a {} variable",
                            ty.name(),
                            declared.name()
                        ),
                        stmt.start,
                    ));
                }
            }
            None => {
                let before = self.learnt.get(name).copied().unwrap_or(global.ty);
                self.learnt.insert(name.clone(), before.join(ty));
            }
        }
        self.finish(
            StmtKind::Set {
                slot: global.slot,
                value,
            },
            stmt.line,
            body,
        );
        Ok(())
    }

    fn expression_statement(
        &mut self,
        e: &ast::Expr,
        line: u32,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        if let ExprKind::Call { callee, args, .. } = &e.kind {
            match callee_name(callee).as_deref() {
                Some("indicator") => return self.indicator(args, e.pos),
                Some("plot") => {
                    let call = self.plot(args, e.pos, line)?;
                    let id = self.temp(call, node_id(e));
                    self.finish(StmtKind::Expr(Expr::Temp(id)), line, body);
                    return Ok(());
                }
                _ => {}
            }
        }
        let e = reassociate(e);
        let (value, _) = self.expr(&e, false)?;
        self.finish(StmtKind::Expr(value), line, body);
        Ok(())
    }

    fn temp(&mut self, expr: Expr, origin: usize) -> u32 {
        let id = self.temps;
        self.temps += 1;
        self.prelude.push(Step::Temp { id, expr });
        self.origins.push(origin);
        id
    }

    /// Lowers a call argument and puts the steps it hoisted in the
    /// JavaScript engine's order (`order.rs`).
    fn ordered_argument(&mut self, arg: &ast::Expr, lazy: bool) -> Result<Lowered, CompileError> {
        let start = self.prelude.len();
        let (order, getters) = argument_order(arg, lazy);
        // Node identities are addresses: they only mean something while
        // this argument's tree is alive, so they are dropped afterwards.
        let added: Vec<usize> = getters
            .into_iter()
            .filter(|g| self.hoisted_getters.insert(*g))
            .collect();
        let lowered = self.argument(arg, lazy);
        for g in &added {
            self.hoisted_getters.remove(g);
        }
        let lowered = lowered?;
        let rank = |origin: &usize| order.iter().position(|o| o == origin);
        // A step the model does not know keeps the lowering's order (inner
        // calls first), which is always safe to run.
        if self.prelude.len() - start > 1 && self.origins[start..].iter().all(|o| rank(o).is_some())
        {
            let mut steps: Vec<(usize, Step, usize)> = self
                .prelude
                .drain(start..)
                .zip(self.origins.drain(start..))
                .map(|(step, origin)| (rank(&origin).unwrap_or(usize::MAX), step, origin))
                .collect();
            steps.sort_by_key(|(rank, _, _)| *rank);
            for (_, step, origin) in steps {
                self.prelude.push(step);
                self.origins.push(origin);
            }
        }
        Ok(lowered)
    }

    fn site(&mut self, name: &str, id: String, params: Vec<&'static str>, line: u32) -> u32 {
        self.sites.push(CallSite {
            name: Rc::from(name),
            id: Rc::from(id),
            params,
            line,
        });
        (self.sites.len() - 1) as u32
    }

    /// `indicator(title, shorttitle, overlay, format, precision)` with
    /// literal arguments.
    fn indicator(&mut self, args: &[ast::Arg], pos: Pos) -> Result<(), CompileError> {
        if self.decl.is_some() {
            return Err(unsupported("a second indicator()", pos));
        }
        if self.plots > 0 {
            return Err(unsupported("plot() before indicator()", pos));
        }
        const ORDER: &[&str] = &["title", "shorttitle", "overlay", "format", "precision"];
        let mut decl = Declaration::default();
        let mut seen: Vec<&str> = Vec::new();
        let mut positional = 0;
        for arg in args {
            let name = match &arg.name {
                Some(n) => n.text.as_str(),
                None => {
                    let Some(name) = ORDER.get(positional) else {
                        return Err(unsupported("indicator() argument", arg.start));
                    };
                    positional += 1;
                    name
                }
            };
            if seen.contains(&name) {
                return Err(unsupported(format!("indicator({name}=) twice"), arg.start));
            }
            seen.push(name);
            let v = arg.value.pinets_node();
            let bad = || unsupported(format!("indicator({name}=) of this form"), arg.start);
            match (name, &v.kind) {
                ("title", ExprKind::String { value, .. }) => decl.title = Some(value.clone()),
                ("shorttitle", ExprKind::String { value, .. }) => {
                    decl.shorttitle = Some(value.clone())
                }
                ("overlay", ExprKind::Bool(b)) => decl.overlay = Some(*b),
                ("format", ExprKind::Member { .. }) => {
                    let member = callee_name(v).ok_or_else(bad)?;
                    let format = pine_std::format_constant(&member).ok_or_else(bad)?;
                    decl.format = Some(format.to_string());
                }
                ("precision", ExprKind::Number { value, raw })
                    if !raw.contains(['.', 'e', 'E']) && (0.0..=16.0).contains(value) =>
                {
                    decl.precision = Some(*value)
                }
                _ => return Err(bad()),
            }
        }
        if decl.title.is_none() {
            return Err(unsupported("indicator() without a title", pos));
        }
        self.decl = Some(decl);
        Ok(())
    }

    /// `plot(series, title, color, linewidth)`: a hoisted `plot.any` call
    /// with call-site id `#N`.
    fn plot(&mut self, args: &[ast::Arg], pos: Pos, line: u32) -> Result<Expr, CompileError> {
        if self.decl.is_none() {
            return Err(unsupported("plot() before indicator()", pos));
        }
        let mut params: Vec<&'static str> = Vec::new();
        let mut values = Vec::new();
        let mut positional = 0;
        for arg in args {
            let name: &'static str = match &arg.name {
                Some(n) => pine_draw::plot::PLOT_PARAMS
                    .iter()
                    .find(|p| **p == n.text)
                    .copied()
                    .ok_or_else(|| unsupported(format!("plot({}=)", n.text), arg.start))?,
                None => {
                    let name = pine_draw::plot::PLOT_PARAMS
                        .get(positional)
                        .copied()
                        .ok_or_else(|| unsupported("plot() argument after linewidth", arg.start))?;
                    positional += 1;
                    name
                }
            };
            if params.contains(&name) {
                return Err(unsupported(format!("plot({name}=) twice"), arg.start));
            }
            let value = arg.value.pinets_node();
            let lowered = match name {
                "title" => match &value.kind {
                    ExprKind::String { value, .. } => Expr::Const(Value::str(value)),
                    _ => {
                        return Err(unsupported(
                            "a plot title that is not a string literal",
                            arg.start,
                        ))
                    }
                },
                "linewidth" => match &value.kind {
                    ExprKind::Number { value, .. } => Expr::Const(Value::Num(*value)),
                    _ => {
                        return Err(unsupported(
                            "a plot linewidth that is not a number literal",
                            arg.start,
                        ))
                    }
                },
                "color" => {
                    let value = reassociate(value);
                    let (e, ty) = self.ordered_argument(&value, false)?;
                    if !matches!(ty, Ty::Color | Ty::Na) {
                        return Err(unsupported(
                            format!("a {} plot color", ty.name()),
                            arg.start,
                        ));
                    }
                    e
                }
                _ => self.ordered_argument(&reassociate(value), false)?.0,
            };
            params.push(name);
            values.push(lowered);
        }
        if !params.contains(&"series") {
            return Err(unsupported("plot() without a series", pos));
        }
        // `pinePlotCount`: a plot, plus one for a colour that is not const.
        let color = args.iter().enumerate().find_map(|(i, a)| match &a.name {
            Some(n) if n.text == "color" => Some(&a.value),
            None if i == 2 => Some(&a.value),
            _ => None,
        });
        self.plot_count += 1 + u32::from(color.is_some_and(|c| !self.is_const(c)));
        let id = format!("#{}", self.plots);
        self.plots += 1;
        let site = self.site("plot", id, params, line);
        Ok(Expr::Call {
            f: pine_draw::plot::plot as BuiltinFn,
            site,
            args: values,
        })
    }

    /// An expression, with its static type. `lazy`: inside a lazy operand
    /// (a `?:` branch, the right side of `and`/`or`), where calls stay in
    /// place (DESIGN.md §1.5 rule 3).
    fn expr(&mut self, e: &ast::Expr, lazy: bool) -> Result<Lowered, CompileError> {
        let e = e.pinets_node();
        Ok(match &e.kind {
            ExprKind::Number { value, raw } => {
                let ty = if raw.contains(['.', 'e', 'E']) {
                    Ty::Float
                } else {
                    Ty::Int
                };
                (Expr::Const(Value::Num(*value)), ty)
            }
            ExprKind::String { value, .. } => (Expr::Const(Value::str(value)), Ty::Str),
            ExprKind::Bool(b) => (Expr::Const(Value::Bool(*b)), Ty::Bool),
            ExprKind::Color { value, .. } => (Expr::Const(Value::str(value)), Ty::Color),
            ExprKind::Ident { name, .. } => self.identifier(name, e.pos)?,
            ExprKind::Member { .. } => self.member(e)?,
            ExprKind::Unary { op, operand } => {
                let (arg, ty) = self.expr(operand, lazy)?;
                match op {
                    UnaryOp::Not | UnaryOp::Bang => {
                        if ty != Ty::Bool {
                            return Err(unsupported(
                                format!("`not` on a {} value", ty.name()),
                                e.pos,
                            ));
                        }
                        (
                            Expr::Unary {
                                op: UnOp::Not,
                                arg: Box::new(arg),
                            },
                            Ty::Bool,
                        )
                    }
                    UnaryOp::Neg | UnaryOp::Plus => {
                        let out = match ty {
                            Ty::Int => Ty::Int,
                            Ty::Float | Ty::Na | Ty::Bool => Ty::Float,
                            _ => Ty::Unknown,
                        };
                        let op = if *op == UnaryOp::Neg {
                            UnOp::Neg
                        } else {
                            UnOp::Plus
                        };
                        (
                            Expr::Unary {
                                op,
                                arg: Box::new(arg),
                            },
                            out,
                        )
                    }
                }
            }
            ExprKind::Binary { op, left, right } => self.binary(*op, left, right, lazy)?,
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                let (test_e, test_ty) = self.expr(test, lazy)?;
                if test_ty != Ty::Bool {
                    return Err(unsupported(
                        format!("a {} condition", test_ty.name()),
                        test.pos,
                    ));
                }
                let (mut a, ta) = self.expr(then, true)?;
                let (mut b, tb) = self.expr(otherwise, true)?;
                let ty = ta.join(tb);
                // A string `?:` writes a literal `na` branch as `""`
                // (`pine-booleans.ts:670-676`, DESIGN.md §4 T4).
                if ty == Ty::Str {
                    if is_na(then) {
                        a = Expr::Const(Value::str(""));
                    }
                    if is_na(otherwise) {
                        b = Expr::Const(Value::str(""));
                    }
                }
                (
                    Expr::Cond {
                        test: Box::new(test_e),
                        then: Box::new(a),
                        otherwise: Box::new(b),
                    },
                    ty,
                )
            }
            ExprKind::Call { callee, args, .. } => self.call(e, callee, args, lazy)?,
            ExprKind::Index { .. } => return Err(unsupported("the history operator []", e.pos)),
            ExprKind::If(_) | ExprKind::Switch(_) => {
                return Err(unsupported("if/switch expressions", e.pos))
            }
            ExprKind::ForRange(_) | ExprKind::ForIn(_) | ExprKind::While(_) => {
                return Err(unsupported("loops", e.pos))
            }
            ExprKind::Tuple(_) => return Err(unsupported("tuples", e.pos)),
            ExprKind::Generic { .. } => return Err(unsupported("generic types", e.pos)),
        })
    }

    /// A call argument. A constant getter written as the argument itself
    /// (`math.max(math.e, 1)`, `plot(x, color=color.red)`) is called ahead
    /// of the statement, even inside a lazy operand (`const temp_N =
    /// math.e()`); anywhere else it is called in place.
    fn argument(&mut self, e: &ast::Expr, lazy: bool) -> Result<Lowered, CompileError> {
        let node = e.pinets_node();
        if let ExprKind::Member { .. } = node.kind {
            if let Some(hoisted) = self.getter(node) {
                return Ok(hoisted);
            }
        }
        self.expr(e, lazy)
    }

    /// A constant getter as a hoisted call (`const temp_N = math.e()`).
    fn getter(&mut self, node: &ast::Expr) -> Option<Lowered> {
        let name = callee_name(node)?;
        let (value, ty) = pine_std::math_constant(&name)
            .map(|v| (Value::Num(v), Ty::Float))
            .or_else(|| pine_std::color_constant(&name).map(|c| (Value::str(c), Ty::Color)))?;
        let site = self.site(&name, String::new(), vec!["value"], node.pos.line);
        let id = self.temp(
            Expr::Call {
                f: pine_std::core::getter,
                site,
                args: vec![Expr::Const(value)],
            },
            node_id(node),
        );
        Some((Expr::Temp(id), ty))
    }

    /// Whether the type checker sees a `const` value (for the plot budget):
    /// literals, `na`, constant getters, constant variables, and what is
    /// built from them; the bars, `barstate` and calls with a non-constant
    /// argument are not.
    fn is_const(&self, e: &ast::Expr) -> bool {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::Number { .. }
            | ExprKind::String { .. }
            | ExprKind::Bool(_)
            | ExprKind::Color { .. } => true,
            ExprKind::Ident { name, .. } => {
                name == "na" || self.globals.get(name).is_some_and(|g| g.constant)
            }
            ExprKind::Member { .. } => callee_name(e).is_some_and(|n| {
                pine_std::math_constant(&n).is_some() || pine_std::color_constant(&n).is_some()
            }),
            ExprKind::Unary { operand, .. } => self.is_const(operand),
            ExprKind::Binary { left, right, .. } => self.is_const(left) && self.is_const(right),
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => self.is_const(test) && self.is_const(then) && self.is_const(otherwise),
            ExprKind::Call { args, .. } => args.iter().all(|a| self.is_const(&a.value)),
            _ => false,
        }
    }

    fn identifier(&mut self, name: &str, pos: Pos) -> Result<Lowered, CompileError> {
        if name == "na" {
            return Ok((Expr::Const(Value::NA), Ty::Na));
        }
        if let Some(g) = self.globals.get(name) {
            return Ok((Expr::Slot(g.slot), g.ty));
        }
        if let Some(series) = BuiltinSeries::from_name(name) {
            let ty = if series.is_int() { Ty::Int } else { Ty::Float };
            return Ok((Expr::Series(series), ty));
        }
        Err(unsupported(format!("the name \"{name}\""), pos))
    }

    fn member(&mut self, e: &ast::Expr) -> Result<Lowered, CompileError> {
        if self.hoisted_getters.contains(&node_id(e)) {
            if let Some(hoisted) = self.getter(e) {
                return Ok(hoisted);
            }
        }
        let name = callee_name(e).ok_or_else(|| unsupported("this member access", e.pos))?;
        if let Some(state) = name.strip_prefix("barstate.").and_then(BarState::from_name) {
            return Ok((Expr::BarState(state), Ty::Bool));
        }
        if let Some(v) = pine_std::math_constant(&name) {
            return Ok((Expr::Const(Value::Num(v)), Ty::Float));
        }
        if let Some(c) = pine_std::color_constant(&name) {
            return Ok((Expr::Const(Value::str(c)), Ty::Color));
        }
        Err(unsupported(format!("\"{name}\""), e.pos))
    }

    fn binary(
        &mut self,
        op: BinaryOp,
        left: &ast::Expr,
        right: &ast::Expr,
        lazy: bool,
    ) -> Result<Lowered, CompileError> {
        if matches!(op, BinaryOp::And | BinaryOp::Or) {
            let (l, tl) = self.expr(left, lazy)?;
            if tl != Ty::Bool {
                return Err(unsupported(
                    format!("`{}` on a {} value", op_name(op), tl.name()),
                    left.pos,
                ));
            }
            let (r, tr) = self.expr(right, true)?;
            if tr != Ty::Bool {
                return Err(unsupported(
                    format!("`{}` on a {} value", op_name(op), tr.name()),
                    right.pos,
                ));
            }
            return Ok((
                Expr::Logical {
                    and: op == BinaryOp::And,
                    left: Box::new(l),
                    right: Box::new(r),
                },
                Ty::Bool,
            ));
        }
        let (l, tl) = self.expr(left, lazy)?;
        let (r, tr) = self.expr(right, lazy)?;
        let bin = match op {
            BinaryOp::Add => BinOp::Add,
            BinaryOp::Sub => BinOp::Sub,
            BinaryOp::Mul => BinOp::Mul,
            BinaryOp::Div => BinOp::Div,
            BinaryOp::Mod => BinOp::Rem,
            BinaryOp::Lt => BinOp::Lt,
            BinaryOp::Le => BinOp::Le,
            BinaryOp::Gt => BinOp::Gt,
            BinaryOp::Ge => BinOp::Ge,
            BinaryOp::Eq => BinOp::Eq,
            BinaryOp::Ne => BinOp::Ne,
            BinaryOp::And | BinaryOp::Or => unreachable!(),
        };
        let ty = match bin {
            BinOp::Eq | BinOp::Ne | BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge => Ty::Bool,
            _ => arithmetic_type(bin, tl, tr),
        };
        Ok((
            Expr::Binary {
                op: bin,
                left: Box::new(l),
                right: Box::new(r),
            },
            ty,
        ))
    }

    fn call(
        &mut self,
        e: &ast::Expr,
        callee: &ast::Expr,
        args: &[ast::Arg],
        lazy: bool,
    ) -> Result<Lowered, CompileError> {
        let pos = e.pos;
        let name = callee_name(callee).ok_or_else(|| unsupported("this call", pos))?;
        if name == "plot" || name == "indicator" {
            return Err(unsupported(format!("{name}() inside an expression"), pos));
        }
        let def: &'static FunctionDef =
            pine_std::function(&name).ok_or_else(|| unsupported(format!("{name}()"), pos))?;
        if let Some(a) = args.iter().find(|a| a.name.is_some()) {
            return Err(unsupported(format!("named arguments of {name}()"), a.start));
        }
        let max = if def.variadic {
            usize::MAX
        } else {
            def.params.len()
        };
        if args.len() < def.min_args || args.len() > max {
            return Err(unsupported(
                format!("{name}() with {} arguments", args.len()),
                pos,
            ));
        }
        let mut values = Vec::with_capacity(args.len());
        let mut types = Vec::with_capacity(args.len());
        let mut params = Vec::with_capacity(args.len());
        for (i, arg) in args.iter().enumerate() {
            let (v, ty) = self.ordered_argument(&arg.value, lazy)?;
            let ok = match def.accepts {
                Accepts::Numeric => ty.is_numeric(),
                Accepts::NotBool => !matches!(ty, Ty::Bool | Ty::Unknown),
                Accepts::NumericOrBool => ty.is_numeric() || ty == Ty::Bool,
            };
            if !ok {
                return Err(unsupported(
                    format!("{name}() of a {} value", ty.name()),
                    arg.start,
                ));
            }
            values.push(v);
            types.push(ty);
            params.push(*def.params.get(i).unwrap_or(def.params.last().unwrap()));
        }
        let ty = match def.returns {
            Returns::Bool => Ty::Bool,
            Returns::Int => Ty::Int,
            Returns::Float => Ty::Float,
            Returns::Numeric => {
                if types.iter().all(|t| *t == Ty::Int) {
                    Ty::Int
                } else {
                    Ty::Float
                }
            }
            Returns::First => match types[0] {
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
        };
        let site = self.site(def.name, String::new(), params, callee.pos.line);
        let call = Expr::Call {
            f: def.f,
            site,
            args: values,
        };
        if def.schedule == Schedule::Hoisted && !lazy {
            let id = self.temp(call, node_id(e));
            Ok((Expr::Temp(id), ty))
        } else {
            Ok((call, ty))
        }
    }
}

/// The names a script assigns with `:=` or a compound operator.
fn collect_assigned(stmts: &[ast::Stmt], out: &mut HashSet<String>) {
    for stmt in stmts {
        match &stmt.kind {
            AstStmt::Sequence(items) => collect_assigned(items, out),
            AstStmt::Assign(a) => {
                if let ExprKind::Ident { name, .. } = &a.target.kind {
                    out.insert(name.clone());
                }
            }
            _ => {}
        }
    }
}

/// `isStringType` of the code generator: `/(^|\s)string$/`.
fn is_string_type(text: &str) -> bool {
    text == "string" || text.ends_with(" string") || text.ends_with("\tstring")
}

/// The identifier `na` itself.
fn is_na(e: &ast::Expr) -> bool {
    matches!(&e.pinets_node().kind, ExprKind::Ident { name, .. } if name == "na")
}

fn op_name(op: BinaryOp) -> &'static str {
    match op {
        BinaryOp::And => "and",
        BinaryOp::Or => "or",
        other => other.pinets_operator(),
    }
}

/// The dotted name of a callee or member (`math.max`).
fn callee_name(e: &ast::Expr) -> Option<String> {
    ast::pinets_callee_name(e, None)
}

/// The result type of an arithmetic operator.
fn arithmetic_type(op: BinOp, a: Ty, b: Ty) -> Ty {
    if a.is_numeric() && b.is_numeric() {
        let both_int = a == Ty::Int && b == Ty::Int;
        return match op {
            BinOp::Div => Ty::Float,
            _ if both_int => Ty::Int,
            _ => Ty::Float,
        };
    }
    if op == BinOp::Add && a == Ty::Str && b == Ty::Str {
        return Ty::Str;
    }
    // JavaScript converts a bool to a number: the result is a number.
    let number_like = |t: Ty| t.is_numeric() || t == Ty::Bool;
    if number_like(a) && number_like(b) {
        return Ty::Float;
    }
    Ty::Unknown
}

/// A declared type the compiler checks: `[const|simple|series] int|float|bool|string|color`.
fn annotation(text: &str) -> Option<Ty> {
    let mut words = text.split_whitespace().collect::<Vec<_>>();
    if words.len() == 2 && matches!(words[0], "const" | "simple" | "series") {
        words.remove(0);
    }
    if words.len() != 1 {
        return None;
    }
    Some(match words[0] {
        "int" => Ty::Int,
        "float" => Ty::Float,
        "bool" => Ty::Bool,
        "string" => Ty::Str,
        "color" => Ty::Color,
        _ => return None,
    })
}

/// A value of type `value` may be stored in a variable declared `declared`
/// without a compile error (conservatively: anything doubtful is refused).
fn assignable(declared: Ty, value: Ty) -> bool {
    match declared {
        Ty::Int => matches!(value, Ty::Int | Ty::Na),
        Ty::Float => value.is_numeric(),
        Ty::Bool => value == Ty::Bool,
        Ty::Str => matches!(value, Ty::Str | Ty::Na),
        Ty::Color => matches!(value, Ty::Color | Ty::Na),
        _ => false,
    }
}

fn statement_name(kind: &AstStmt) -> &'static str {
    match kind {
        AstStmt::Expr(_) => "expression statements",
        AstStmt::Assign(_) => "assignments",
        AstStmt::VarDecl(_) => "declarations",
        AstStmt::Tuple(_) => "tuple declarations",
        AstStmt::Function(_) => "user functions",
        AstStmt::Type(_) => "user types",
        AstStmt::Enum(_) => "enums",
        AstStmt::Import(_) => "libraries",
        AstStmt::If(_) => "if statements",
        AstStmt::ForRange(_) | AstStmt::ForIn(_) => "for loops",
        AstStmt::While(_) => "while loops",
        AstStmt::Break | AstStmt::Continue => "break/continue",
        AstStmt::Once(_) => "once blocks",
        AstStmt::Sequence(_) => "statement sequences",
    }
}
