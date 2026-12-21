// SPDX-License-Identifier: AGPL-3.0-only

//! PineTS's compile-time evaluator (`PTS/transpiler/pineToJS/inputs/
//! constEval.ts`, `evalConst`) for the expressions the compiler supports,
//! and the two checks of `web/src/pine-request-rules.ts:324-339` that use
//! it: a `/` whose divisor folds to 0 ("Division by zero") and an int
//! `math.round` precision outside [0, 100].

use std::collections::{HashMap, HashSet};

use pine_syntax::ast::{BinaryOp, Expr, ExprKind, UnaryOp};

#[derive(Debug, Clone, PartialEq)]
pub enum Folded {
    Int(f64),
    Float(f64),
    Bool(bool),
    Str(String),
    /// A colour, a source, a namespace constant: not a number.
    Other,
}

impl Folded {
    fn number(&self) -> Option<f64> {
        match self {
            Folded::Int(n) | Folded::Float(n) => Some(*n),
            _ => None,
        }
    }

    fn is_int(&self) -> bool {
        matches!(self, Folded::Int(_))
    }
}

/// A user variable the evaluator may look through: declared with an
/// initial value, never assigned again, not annotated `simple`/`series`.
pub struct Binding<'a> {
    pub initial: &'a Expr,
    pub foldable: bool,
}

pub struct Folder<'a> {
    pub bindings: HashMap<String, Binding<'a>>,
}

fn num(value: f64, int: bool) -> Option<Folded> {
    if !value.is_finite() {
        return None;
    }
    Some(if int {
        Folded::Int(value)
    } else {
        Folded::Float(value)
    })
}

const SOURCES: &[&str] = &[
    "open", "high", "low", "close", "volume", "hl2", "hlc3", "ohlc4", "hlcc4", "hlcc4",
];

impl<'a> Folder<'a> {
    pub fn fold(&self, e: &Expr) -> Option<Folded> {
        self.eval(e, &mut HashSet::new())
    }

    fn eval(&self, e: &Expr, checking: &mut HashSet<String>) -> Option<Folded> {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::Number { value, raw } => {
                let float = raw.contains(['.', 'e', 'E']);
                num(*value, !float)
            }
            ExprKind::String { value, .. } => Some(Folded::Str(value.clone())),
            ExprKind::Bool(b) => Some(Folded::Bool(*b)),
            ExprKind::Color { .. } => Some(Folded::Other),
            ExprKind::Ident { name, .. } => {
                if name == "na" {
                    return None;
                }
                if SOURCES.contains(&name.as_str()) {
                    return Some(Folded::Other);
                }
                let binding = self.bindings.get(name)?;
                if !binding.foldable || checking.contains(name) {
                    return None;
                }
                checking.insert(name.clone());
                let value = self.eval(binding.initial, checking);
                checking.remove(name);
                value
            }
            ExprKind::Member { .. } => {
                let name = pine_syntax::ast::pinets_callee_name(e, None)?;
                match name.as_str() {
                    "math.pi" => num(std::f64::consts::PI, false),
                    "math.e" => num(std::f64::consts::E, false),
                    "math.phi" => num(1.618033988749895, false),
                    "math.rphi" => num(0.618033988749895, false),
                    _ => Some(Folded::Other),
                }
            }
            ExprKind::Unary { op, operand } => {
                let arg = self.eval(operand, checking)?;
                match op {
                    UnaryOp::Not | UnaryOp::Bang => match arg {
                        Folded::Bool(b) => Some(Folded::Bool(!b)),
                        _ => None,
                    },
                    UnaryOp::Neg => num(-arg.number()?, arg.is_int()),
                    UnaryOp::Plus => {
                        arg.number()?;
                        Some(arg)
                    }
                }
            }
            ExprKind::Binary { op, left, right } => self.binary(*op, left, right, checking),
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => match self.eval(test, checking)? {
                Folded::Bool(true) => self.eval(then, checking),
                Folded::Bool(false) => self.eval(otherwise, checking),
                _ => None,
            },
            ExprKind::Call { callee, args, .. } => {
                let name = pine_syntax::ast::pinets_callee_name(callee, None)?;
                if args.iter().any(|a| a.name.is_some()) {
                    return None;
                }
                let mut values = Vec::with_capacity(args.len());
                for a in args {
                    values.push(self.eval(&a.value, checking)?);
                }
                call(&name, &values)
            }
            _ => None,
        }
    }

    fn binary(
        &self,
        op: BinaryOp,
        left: &Expr,
        right: &Expr,
        checking: &mut HashSet<String>,
    ) -> Option<Folded> {
        if matches!(op, BinaryOp::And | BinaryOp::Or) {
            let Folded::Bool(l) = self.eval(left, checking)? else {
                return None;
            };
            if (op == BinaryOp::And && !l) || (op == BinaryOp::Or && l) {
                return Some(Folded::Bool(l));
            }
            return match self.eval(right, checking)? {
                Folded::Bool(r) => Some(Folded::Bool(r)),
                _ => None,
            };
        }
        let l = self.eval(left, checking)?;
        let r = self.eval(right, checking)?;
        if op == BinaryOp::Add {
            if let (Folded::Str(a), Folded::Str(b)) = (&l, &r) {
                return Some(Folded::Str(format!("{a}{b}")));
            }
        }
        if matches!(op, BinaryOp::Eq | BinaryOp::Ne) {
            let eq = match (&l, &r) {
                (a, b) if a.number().is_some() && b.number().is_some() => {
                    (a.number()? - b.number()?).abs() < 1e-10
                }
                (Folded::Str(a), Folded::Str(b)) => a == b,
                (Folded::Bool(a), Folded::Bool(b)) => a == b,
                _ => return None,
            };
            return Some(Folded::Bool(if op == BinaryOp::Eq { eq } else { !eq }));
        }
        let (a, b) = (l.number()?, r.number()?);
        let int = l.is_int() && r.is_int();
        match op {
            BinaryOp::Add => num(a + b, int),
            BinaryOp::Sub => num(a - b, int),
            BinaryOp::Mul => num(a * b, int),
            // v6: fractional division even for two ints.
            BinaryOp::Div => {
                if b == 0.0 {
                    None
                } else {
                    num(a / b, int)
                }
            }
            BinaryOp::Mod => {
                if b == 0.0 {
                    None
                } else {
                    num(a % b, int)
                }
            }
            BinaryOp::Gt => Some(Folded::Bool(a > b)),
            BinaryOp::Lt => Some(Folded::Bool(a < b)),
            BinaryOp::Ge => Some(Folded::Bool(a >= b)),
            BinaryOp::Le => Some(Folded::Bool(a <= b)),
            _ => None,
        }
    }
}

/// `evalCall` for `int`, `float` and `math.*` (the evaluator's
/// `MATH_FUNCTIONS`; its `Math.*` are V8's, whose results can differ from
/// java.lang.Math in the last bit, which cannot change whether a value is 0
/// or an int is in range).
fn call(name: &str, vals: &[Folded]) -> Option<Folded> {
    let all_numeric = vals.iter().all(|v| v.number().is_some());
    if name == "int" && vals.len() == 1 && all_numeric {
        return num(vals[0].number()?.trunc(), true);
    }
    if name == "float" && vals.len() == 1 && all_numeric {
        let v = vals[0].number()?;
        return num(if vals[0].is_int() { v.trunc() } else { v }, false);
    }
    let name = name.strip_prefix("math.")?;
    if !all_numeric {
        return None;
    }
    let x: Vec<f64> = vals.iter().filter_map(Folded::number).collect();
    let all_int = vals.iter().all(Folded::is_int);
    if name == "round" {
        if vals.is_empty() || vals.len() > 2 {
            return None;
        }
        if vals.len() == 1 {
            return num(pine_num::js::math_round(x[0]), true);
        }
        let scale = pine_num::pow(10.0, x[1]);
        return num(pine_num::js::math_round(x[0] * scale) / scale, false);
    }
    let (min, max, kind): (usize, usize, u8) = match name {
        "abs" => (1, 1, 0),
        "max" | "min" => (2, usize::MAX, 0),
        "avg" => (2, usize::MAX, 2),
        "floor" | "ceil" => (1, 1, 1),
        "pow" => (2, 2, 2),
        "sqrt" | "exp" | "log" | "log10" | "sign" | "sin" | "cos" | "tan" | "asin" | "acos"
        | "atan" | "todegrees" | "toradians" => (1, 1, 2),
        _ => return None,
    };
    if vals.len() < min || vals.len() > max {
        return None;
    }
    let value = match name {
        "abs" => x[0].abs(),
        "max" => pine_num::js::math_max(x.iter().copied()),
        "min" => pine_num::js::math_min(x.iter().copied()),
        "avg" => x.iter().fold(0.0, |s, v| s + v) / x.len() as f64,
        "floor" => x[0].floor(),
        "ceil" => x[0].ceil(),
        "sqrt" => x[0].sqrt(),
        "pow" => pine_num::pow(x[0], x[1]),
        "exp" => pine_num::exp(x[0]),
        "log" => pine_num::log(x[0]),
        "log10" => pine_num::log10(x[0]),
        "sign" => pine_num::js::math_sign(x[0]),
        "sin" => pine_num::sin(x[0]),
        "cos" => pine_num::cos(x[0]),
        "tan" => pine_num::tan(x[0]),
        "asin" => pine_num::asin(x[0]),
        "acos" => pine_num::acos(x[0]),
        "atan" => pine_num::atan(x[0]),
        "todegrees" => x[0] * 180.0 / std::f64::consts::PI,
        "toradians" => x[0] * std::f64::consts::PI / 180.0,
        _ => return None,
    };
    let int = match kind {
        0 => all_int,
        1 => true,
        _ => false,
    };
    num(value, int)
}

/// The checks of `validatePineRequestScopes` that fold constants, in its
/// order: every `/` first, then every `math.round` call.
pub fn check(folder: &Folder, expressions: &[&Expr]) -> Result<(), String> {
    let mut divisions = Vec::new();
    let mut rounds = Vec::new();
    for e in expressions {
        collect(e, &mut divisions, &mut rounds);
    }
    for divisor in divisions {
        if let Some(v) = folder.fold(divisor) {
            if v.number() == Some(0.0) {
                return Err("Division by zero".to_string());
            }
        }
    }
    for precision in rounds {
        if let Some(Folded::Int(v)) = folder.fold(precision) {
            if !(0.0..=100.0).contains(&v) {
                return Err("math.round() precision must be between 0 and 100".to_string());
            }
        }
    }
    Ok(())
}

/// Divisors of every `/` and `precision` arguments of every `math.round`,
/// in tree order.
fn collect<'e>(e: &'e Expr, divisions: &mut Vec<&'e Expr>, rounds: &mut Vec<&'e Expr>) {
    match &e.kind {
        ExprKind::Binary { op, left, right } => {
            if *op == BinaryOp::Div {
                divisions.push(right);
            }
            collect(left, divisions, rounds);
            collect(right, divisions, rounds);
        }
        ExprKind::Unary { operand, .. } => collect(operand, divisions, rounds),
        ExprKind::Ternary {
            test,
            then,
            otherwise,
        } => {
            collect(test, divisions, rounds);
            collect(then, divisions, rounds);
            collect(otherwise, divisions, rounds);
        }
        ExprKind::Call { callee, args, .. } => {
            if pine_syntax::ast::pinets_callee_name(callee, None).as_deref() == Some("math.round") {
                let precision = args
                    .iter()
                    .find(|a| a.name.as_ref().is_some_and(|n| n.text == "precision"))
                    .or_else(|| args.iter().filter(|a| a.name.is_none()).nth(1));
                if let Some(p) = precision {
                    rounds.push(&p.value);
                }
            }
            collect(callee, divisions, rounds);
            for a in args {
                collect(&a.value, divisions, rounds);
            }
        }
        ExprKind::Member { object, .. } => collect(object, divisions, rounds),
        ExprKind::Index { object, index } => {
            collect(object, divisions, rounds);
            collect(index, divisions, rounds);
        }
        ExprKind::Generic { target, .. } => collect(target, divisions, rounds),
        ExprKind::Tuple(items) => {
            for i in items {
                collect(i, divisions, rounds);
            }
        }
        // The tests and headers of if/switch/loop expressions (their
        // statements are collected by the caller).
        ExprKind::If(ifx) => {
            collect(&ifx.test, divisions, rounds);
            if let Some(pine_syntax::ast::ElseExpr::If(e)) = &ifx.otherwise {
                collect(e, divisions, rounds);
            }
        }
        ExprKind::Switch(sw) => {
            if let Some(d) = &sw.discriminant {
                collect(d, divisions, rounds);
            }
            for c in &sw.cases {
                if let Some(t) = &c.test {
                    collect(t, divisions, rounds);
                }
            }
        }
        ExprKind::ForRange(f) => {
            collect(&f.from, divisions, rounds);
            collect(&f.to, divisions, rounds);
            if let Some(s) = &f.step {
                collect(s, divisions, rounds);
            }
        }
        ExprKind::While(w) => collect(&w.test, divisions, rounds),
        _ => {}
    }
}
