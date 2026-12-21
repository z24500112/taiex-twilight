// SPDX-License-Identifier: AGPL-3.0-only

//! The types the JavaScript engine's type checks see (`typeOf` of
//! `web/src/pine-booleans.ts:144-251` on top of PineTS's `inferQualified`,
//! `vi` in the bundle). They decide rewrites that change values: an
//! else-less bool if-expression yields `false`, a string one writes `na` as
//! `""`, a bool switch without default returns `false`, the carry-if rewrite
//! applies to int/float/bool. They are much weaker than the compiler's own
//! types (`Ty`): a name whose initialiser they could not type stays
//! untyped, a history reference inside an operator is untyped, `x / y` of
//! two ints is int. `None` is "untyped".

use std::collections::HashMap;

use pine_std::Ty;
use pine_syntax::ast::{self, BinaryOp, ElseExpr, ExprKind, StmtKind, UnaryOp};
use pine_vm::BuiltinSeries;

use crate::lower::{callee_name, single_value, Lowering};

/// The names a user function's body binds while the type checker types a
/// call of it (`bindCall`, the body's declarations), and the functions
/// being typed (`activeFunctions`).
#[derive(Default)]
pub(crate) struct JsEnv {
    pub frames: Vec<HashMap<String, Option<Ty>>>,
    pub active: Vec<String>,
}

fn numeric(t: Ty) -> bool {
    matches!(t, Ty::Int | Ty::Float)
}

/// `EC`: int when every type is int, else float.
fn ec(types: &[Ty]) -> Ty {
    if types.iter().all(|t| *t == Ty::Int) {
        Ty::Int
    } else {
        Ty::Float
    }
}

impl Lowering {
    /// The JavaScript type checker's type of a name: `Some(None)` for a
    /// variable it could not type, `None` for a name it does not bind.
    fn js_name(&self, name: &str) -> Option<Option<Ty>> {
        if let Some(frame) = self.js_env.borrow().frames.last() {
            if let Some(t) = frame.get(name) {
                return Some(*t);
            }
        }
        let key = match self.lookup(name)? {
            crate::lower::Binding::Slot { key, .. } | crate::lower::Binding::Local { key, .. } => {
                key
            }
        };
        Some(self.js_types.get(key).copied().flatten())
    }

    /// `typeOf`.
    pub(crate) fn js_type(&self, e: &ast::Expr) -> Option<Ty> {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::String { .. } => return Some(Ty::Str),
            ExprKind::Color { .. } => return Some(Ty::Color),
            ExprKind::Ident { name, .. } if name == "na" => return Some(Ty::Na),
            // A history reference has its object's type.
            ExprKind::Index { object, .. } => return self.js_type(object),
            // A field of a typed object: the field's type; an enum member:
            // the enum.
            ExprKind::Member { object, property } => {
                if let ExprKind::Ident { name, .. } = &object.pinets_node().kind {
                    if self.lookup(name).is_none() {
                        if let Some((id, _, _)) = self.udts.enums.get(name) {
                            return Some(Ty::Enum(*id));
                        }
                    }
                }
                if let Some(Ty::Udt(id)) = self.js_type(object) {
                    return self.udts.field(id, property).map(|(_, t)| t);
                }
            }
            ExprKind::Binary {
                op: BinaryOp::Add,
                left,
                right,
            } => {
                if self.js_type(left) == Some(Ty::Str) && self.js_type(right) == Some(Ty::Str) {
                    return Some(Ty::Str);
                }
            }
            ExprKind::Ternary {
                then, otherwise, ..
            } => {
                if let Some(t) =
                    self.js_conditional(self.js_type(then), Some(self.js_type(otherwise)))
                {
                    return Some(t);
                }
            }
            ExprKind::If(ifx) => {
                let then = single_value(&ifx.then).and_then(|v| self.js_type(v));
                let otherwise = match &ifx.otherwise {
                    None => None,
                    Some(ElseExpr::If(x)) => Some(self.js_type(x)),
                    Some(ElseExpr::Block(b)) => Some(single_value(b).and_then(|v| self.js_type(v))),
                };
                return self.js_conditional(then, otherwise);
            }
            // Every arm's value of one type.
            ExprKind::Switch(sw) => {
                let mut types = sw
                    .cases
                    .iter()
                    .map(|c| match c.body.last().map(|s| &s.kind) {
                        Some(ast::StmtKind::Expr(v)) => self.js_type(v),
                        _ => None,
                    });
                let first = types.next().flatten()?;
                return types.all(|t| t == Some(first)).then_some(first);
            }
            ExprKind::Call { callee, args, .. } => {
                let name = callee_name(callee)?;
                match name.as_str() {
                    "na" | "bool" => return Some(Ty::Bool),
                    "nz" | "fixnan" => return self.js_type(&args.first()?.value),
                    // `momentumCall`: `ta.change` has its source's type, `ta.mom`
                    // and `ta.roc` are float; `ta.valuewhen` its source's
                    // type (else `inferQualified`: float).
                    "ta.change" | "ta.valuewhen" => {
                        let i = usize::from(name == "ta.valuewhen");
                        // `arg(node, i, "source")`: named, else positional.
                        let source = args
                            .iter()
                            .find(|a| a.name.as_ref().is_some_and(|n| n.text == "source"))
                            .or_else(|| args.iter().filter(|a| a.name.is_none()).nth(i));
                        if let Some(t) = source.and_then(|a| self.js_type(&a.value)) {
                            return Some(t);
                        }
                    }
                    "ta.mom" | "ta.roc" => return Some(Ty::Float),
                    "str.tostring" => return Some(Ty::Str),
                    // Every argument (named ones too) typed.
                    "color.new" | "color.rgb" | "color.from_gradient" => {
                        if !args.is_empty() && args.iter().all(|a| self.js_type(&a.value).is_some())
                        {
                            return Some(Ty::Color);
                        }
                    }
                    "color.r" | "color.g" | "color.b" | "color.t" => return Some(Ty::Float),
                    n if self.funcs.declared(n) => return self.returned_type(n, args),
                    _ => {}
                }
                // `T.new(...)`: an object of T.
                if let Some(t) = name.strip_suffix(".new") {
                    if let Some(&id) = self.udts.by_name.get(t) {
                        return Some(Ty::Udt(id));
                    }
                }
            }
            _ => {}
        }
        if let Some(t) = self.vi(e) {
            return Some(t);
        }
        match &e.kind {
            ExprKind::Unary {
                op: UnaryOp::Not | UnaryOp::Bang,
                ..
            } => Some(Ty::Bool),
            ExprKind::Binary {
                op:
                    BinaryOp::And
                    | BinaryOp::Or
                    | BinaryOp::Lt
                    | BinaryOp::Le
                    | BinaryOp::Gt
                    | BinaryOp::Ge
                    | BinaryOp::Eq
                    | BinaryOp::Ne,
                ..
            } => Some(Ty::Bool),
            _ => None,
        }
    }

    /// `returnedType(call)`: a function of one expression is typed by that
    /// expression with its parameters bound (declared type, else the
    /// argument's or the default's), and only a colour or a string counts;
    /// a longer body is a string when its last expression is one, the
    /// parameters typed by their declarations alone (`stringReturns`).
    fn returned_type(&self, name: &str, args: &[ast::Arg]) -> Option<Ty> {
        let declared = std::rc::Rc::clone(self.funcs.declared.get(name)?);
        if self.js_env.borrow().active.iter().any(|a| a == name) {
            return None;
        }
        let decl = &declared.decl;
        let stmts = crate::func::flatten(&decl.body);
        let mut env: HashMap<String, Option<Ty>> = HashMap::new();
        let single = stmts.len() == 1;
        for (k, p) in decl.params.iter().enumerate() {
            let ty = match p.ty.as_deref().and_then(|t| self.annotation_ty(t)) {
                Some(t) => Some(t),
                None if single => {
                    let supplied = args
                        .iter()
                        .find(|a| a.name.as_ref().is_some_and(|n| n.text == p.name.text))
                        .or_else(|| args.get(k).filter(|a| a.name.is_none()));
                    match supplied {
                        Some(a) => self.js_type(&a.value),
                        None => p.default.as_ref().and_then(|d| self.js_type(d)),
                    }
                }
                None => None,
            };
            env.insert(p.name.text.clone(), ty);
        }
        {
            let mut js = self.js_env.borrow_mut();
            js.active.push(name.to_string());
            js.frames.push(env);
        }
        let result = (|| {
            let (last, rest) = stmts.split_last()?;
            for stmt in rest {
                if let StmtKind::VarDecl(d) = &stmt.kind {
                    for x in &d.declarators {
                        let ty =
                            x.ty.as_deref()
                                .and_then(|t| self.annotation_ty(t))
                                .or_else(|| self.js_type(&x.init));
                        if let Some(frame) = self.js_env.borrow_mut().frames.last_mut() {
                            frame.insert(x.name.text.clone(), ty);
                        }
                    }
                }
            }
            let StmtKind::Expr(e) = &last.kind else {
                return None;
            };
            let ty = self.js_type(e)?;
            if single {
                matches!(ty, Ty::Str | Ty::Color).then_some(ty)
            } else {
                (ty == Ty::Str).then_some(ty)
            }
        })();
        {
            let mut js = self.js_env.borrow_mut();
            js.active.pop();
            js.frames.pop();
        }
        result
    }

    /// `typeOf` of a `?:` (`otherwise`: `None` for an empty branch).
    pub(crate) fn js_conditional(&self, a: Option<Ty>, b: Option<Option<Ty>>) -> Option<Ty> {
        let empty = b.is_none();
        let b = b.flatten();
        match (a, b) {
            (Some(Ty::Color), Some(Ty::Na)) | (Some(Ty::Na), Some(Ty::Color)) => Some(Ty::Color),
            (Some(a), _) if empty || b == Some(Ty::Na) => Some(a),
            (_, Some(b)) if a == Some(Ty::Na) => Some(b),
            (Some(a), Some(b)) if a == b => Some(a),
            _ => None,
        }
    }

    /// `vi` (PineTS's qualifier inference).
    fn vi(&self, e: &ast::Expr) -> Option<Ty> {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::Number { raw, .. } => Some(if raw.contains(['.', 'e', 'E']) {
                Ty::Float
            } else {
                Ty::Int
            }),
            ExprKind::Bool(_) => Some(Ty::Bool),
            ExprKind::String { .. } => Some(Ty::Str),
            ExprKind::Color { .. } => Some(Ty::Color),
            ExprKind::Ident { name, .. } => {
                match self.js_name(name) {
                    Some(t) => t,
                    None => BuiltinSeries::from_name(name).map(|s| {
                        if s.is_int() {
                            Ty::Int
                        } else {
                            Ty::Float
                        }
                    }),
                }
            }
            ExprKind::Member { .. } => {
                let name = callee_name(e)?;
                if name.starts_with("barstate.") {
                    Some(Ty::Bool)
                } else if pine_std::color_constant(&name).is_some() {
                    Some(Ty::Color)
                } else {
                    None
                }
            }
            ExprKind::Unary { op, operand } => {
                let t = self.vi(operand)?;
                match op {
                    UnaryOp::Not | UnaryOp::Bang => (t == Ty::Bool).then_some(t),
                    _ => numeric(t).then_some(t),
                }
            }
            ExprKind::Binary { op, left, right } => {
                let (a, b) = (self.vi(left)?, self.vi(right)?);
                match op {
                    BinaryOp::And
                    | BinaryOp::Or
                    | BinaryOp::Lt
                    | BinaryOp::Le
                    | BinaryOp::Gt
                    | BinaryOp::Ge
                    | BinaryOp::Eq
                    | BinaryOp::Ne => Some(Ty::Bool),
                    BinaryOp::Add if a == Ty::Str && b == Ty::Str => Some(Ty::Str),
                    _ if numeric(a) && numeric(b) => Some(ec(&[a, b])),
                    _ => None,
                }
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                self.vi(test)?;
                let (a, b) = (self.vi(then)?, self.vi(otherwise)?);
                if a == b {
                    Some(a)
                } else if numeric(a) && numeric(b) {
                    Some(Ty::Float)
                } else {
                    None
                }
            }
            ExprKind::Call { callee, args, .. } => {
                let name = callee_name(callee)?;
                if let Some(f) = name.strip_prefix("ta.") {
                    return Some(match f {
                        "cross" | "crossover" | "crossunder" | "rising" | "falling" => Ty::Bool,
                        "barssince" | "highestbars" | "lowestbars" => Ty::Int,
                        _ => Ty::Float,
                    });
                }
                let types = args
                    .iter()
                    .filter(|a| a.name.is_none())
                    .map(|a| self.vi(&a.value))
                    .collect::<Option<Vec<Ty>>>()?;
                match name.as_str() {
                    "int" if types.len() == 1 && numeric(types[0]) => Some(Ty::Int),
                    "float" if types.len() == 1 && numeric(types[0]) => Some(Ty::Float),
                    "str.tostring" | "str.format" => Some(Ty::Str),
                    "color.new" | "color.rgb" => Some(Ty::Color),
                    _ => {
                        let f = name.strip_prefix("math.")?;
                        if types.is_empty() || !types.iter().all(|t| numeric(*t)) {
                            return None;
                        }
                        Some(match f {
                            "round" => {
                                if types.len() == 1 {
                                    Ty::Int
                                } else {
                                    Ty::Float
                                }
                            }
                            "floor" | "ceil" => Ty::Int,
                            "abs" | "max" | "min" => ec(&types),
                            _ => Ty::Float,
                        })
                    }
                }
            }
            _ => None,
        }
    }
}
