// SPDX-License-Identifier: AGPL-3.0-only

//! The operators as the generated JavaScript applies them (DESIGN.md §1.9,
//! §4 T2, T3, T6, T15).

use crate::value::{js_less_than, Value};

/// A binary operator of the IR, already the engine's (after PineTS's
/// re-association, §4 T1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum BinOp {
    /// `$.stockCheckStringLength(a + b)`.
    Add,
    Sub,
    /// `$.stockPineMultiply(a, b)`: finite × finite overflowing is NaN.
    Mul,
    /// `a * b` as written by `*=` (`_stockCompoundProduct`): no overflow to na.
    MulRaw,
    Div,
    Rem,
    /// `$.pine.math.__eq` and friends: the 1e-10 tolerance and the v6 rules
    /// for missing operands.
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
}

impl BinOp {
    pub fn name(self) -> &'static str {
        match self {
            BinOp::Add => "+",
            BinOp::Sub => "-",
            BinOp::Mul => "*",
            BinOp::MulRaw => "*raw",
            BinOp::Div => "/",
            BinOp::Rem => "%",
            BinOp::Eq => "==",
            BinOp::Ne => "!=",
            BinOp::Lt => "<",
            BinOp::Le => "<=",
            BinOp::Gt => ">",
            BinOp::Ge => ">=",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum UnOp {
    /// `-x`
    Neg,
    /// `+x` (ToNumber)
    Plus,
    /// `!x`, Pine `not`
    Not,
}

impl UnOp {
    pub fn name(self) -> &'static str {
        match self {
            UnOp::Neg => "-",
            UnOp::Plus => "+",
            UnOp::Not => "!",
        }
    }
}

/// JavaScript `a + b` on primitives: a string operand makes it a
/// concatenation of both operands' ToString, otherwise a numeric sum.
pub fn js_add(a: &Value, b: &Value) -> Value {
    match (a, b) {
        (Value::Num(x), Value::Num(y)) => Value::Num(x + y),
        (Value::Str(x), Value::Str(y)) => Value::Str(x.concat(y)),
        (Value::Str(x), other) => Value::Str(x.concat(&other.to_js_string())),
        (other, Value::Str(y)) => Value::Str(other.to_js_string().concat(y)),
        _ => Value::Num(a.to_number() + b.to_number()),
    }
}

/// `pineMultiply` of `web/src/pine-numbers.ts` on JavaScript values:
/// `Number.isFinite` does not convert, so a non-number operand keeps the raw
/// product.
pub fn pine_multiply(a: &Value, b: &Value) -> f64 {
    match (a, b) {
        (Value::Num(x), Value::Num(y)) => pine_num::pine_multiply(*x, *y),
        _ => a.to_number() * b.to_number(),
    }
}

/// The arithmetic operators other than `+` (ToNumber on both sides).
pub fn arith(op: BinOp, a: &Value, b: &Value) -> f64 {
    let (x, y) = (a.to_number(), b.to_number());
    match op {
        BinOp::Sub => x - y,
        BinOp::MulRaw => x * y,
        BinOp::Div => x / y,
        // IEEE fmod with the dividend's sign, as JavaScript's `%`.
        BinOp::Rem => x % y,
        _ => unreachable!("not an arithmetic operator: {op:?}"),
    }
}

/// `$.pine.math.__eq/__neq/__gt/__ge/__lt/__le` (the bundle's patched
/// versions, `web/pine-execution-build.ts:96-118`).
pub fn pine_compare(op: BinOp, a: &Value, b: &Value) -> bool {
    let mut left = a.clone();
    let mut right = b.clone();
    let left_missing = left.is_missing();
    let right_missing = right.is_missing();
    if left_missing || right_missing {
        if left_missing && matches!(right, Value::Bool(_)) {
            left = Value::Bool(false);
        } else if right_missing && matches!(left, Value::Bool(_)) {
            right = Value::Bool(false);
        } else {
            return false;
        }
    }
    if let (Value::Num(x), Value::Num(y)) = (&left, &right) {
        return compare_numbers(op, *x, *y);
    }
    match op {
        BinOp::Eq => left.strict_eq(&right),
        BinOp::Ne => !left.strict_eq(&right),
        BinOp::Lt => js_less_than(&left, &right) == Some(true),
        BinOp::Gt => js_less_than(&right, &left) == Some(true),
        BinOp::Le => js_less_than(&right, &left) == Some(false),
        BinOp::Ge => js_less_than(&left, &right) == Some(false),
        _ => unreachable!(),
    }
}

/// A JavaScript relational operator as written (`<`, `<=`, `>`, `>=`):
/// no tolerance, an undefined comparison (a NaN operand) is false. The
/// generated JavaScript keeps these in loop headers and `while` conditions
/// (DESIGN.md §4 T3).
pub fn native_compare(op: BinOp, a: &Value, b: &Value) -> bool {
    match op {
        BinOp::Lt => js_less_than(a, b) == Some(true),
        BinOp::Gt => js_less_than(b, a) == Some(true),
        BinOp::Le => js_less_than(b, a) == Some(false),
        BinOp::Ge => js_less_than(a, b) == Some(false),
        _ => unreachable!("not a relational operator: {op:?}"),
    }
}

/// What a comparison says of two values, `None` of an operator that is none.
#[inline]
pub fn holds(op: BinOp, a: &Value, b: &Value) -> Option<bool> {
    match op {
        BinOp::Eq | BinOp::Ne | BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge => {
            Some(match (a, b) {
                (Value::Num(x), Value::Num(y)) => compare_numbers(op, *x, *y),
                _ => pine_compare(op, a, b),
            })
        }
        _ => None,
    }
}

/// [`binary`] of two numbers.
#[inline]
pub fn numbers(op: BinOp, x: f64, y: f64) -> Value {
    Value::Num(match op {
        BinOp::Add => x + y,
        BinOp::Sub => x - y,
        BinOp::Mul => pine_num::pine_multiply(x, y),
        BinOp::MulRaw => x * y,
        BinOp::Div => x / y,
        BinOp::Rem => x % y,
        _ => return Value::Bool(compare_numbers(op, x, y)),
    })
}

/// [`pine_compare`] of two numbers: NaN is no more or less than anything, nor
/// unequal to it.
#[inline]
fn compare_numbers(op: BinOp, x: f64, y: f64) -> bool {
    if x.is_nan() || y.is_nan() {
        return false;
    }
    let near = (x - y).abs() <= 1e-10;
    match op {
        BinOp::Eq => near,
        BinOp::Ne => (x - y).abs() > 1e-10,
        BinOp::Gt => !near && x > y,
        BinOp::Lt => !near && x < y,
        BinOp::Ge => near || x > y,
        BinOp::Le => near || x < y,
        _ => unreachable!("not a relational operator: {op:?}"),
    }
}

/// A binary operator on two evaluated operands. `Add` is the raw `+`; the
/// string length check is the interpreter's (it needs the bar).
pub fn binary(op: BinOp, a: &Value, b: &Value) -> Value {
    match op {
        BinOp::Add => js_add(a, b),
        BinOp::Mul => Value::Num(pine_multiply(a, b)),
        BinOp::Sub | BinOp::MulRaw | BinOp::Div | BinOp::Rem => Value::Num(arith(op, a, b)),
        _ => Value::Bool(pine_compare(op, a, b)),
    }
}

pub fn unary(op: UnOp, a: &Value) -> Value {
    match op {
        UnOp::Neg => Value::Num(-a.to_number()),
        UnOp::Plus => Value::Num(a.to_number()),
        UnOp::Not => Value::Bool(!a.truthy()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The way of two numbers is the way of two values.
    #[test]
    fn numbers_as_values() {
        const OPS: [BinOp; 12] = [
            BinOp::Add,
            BinOp::Sub,
            BinOp::Mul,
            BinOp::MulRaw,
            BinOp::Div,
            BinOp::Rem,
            BinOp::Eq,
            BinOp::Ne,
            BinOp::Lt,
            BinOp::Le,
            BinOp::Gt,
            BinOp::Ge,
        ];
        let inf = f64::INFINITY;
        let of = [
            0.0,
            -0.0,
            1.0,
            -3.5,
            1e-10,
            1.0 + 1e-10,
            0.1 + 0.2,
            0.3,
            1e200,
            inf,
            -inf,
            f64::NAN,
        ];
        for op in OPS {
            for x in of {
                for y in of {
                    let same = numbers(op, x, y).same_value(&binary(op, &n(x), &n(y)));
                    assert!(same, "{x} {} {y}", op.name());
                }
            }
        }
    }

    fn n(x: f64) -> Value {
        Value::Num(x)
    }

    #[test]
    fn comparisons_have_the_inclusive_tolerance() {
        assert!(pine_compare(BinOp::Eq, &n(0.1 + 0.2), &n(0.3)));
        // |a - b| = 1e-10 exactly: equal, so not less, and less or equal.
        assert!(pine_compare(BinOp::Eq, &n(0.0), &n(1e-10)));
        assert!(pine_compare(BinOp::Le, &n(1e-10), &n(0.0)));
        assert!(!pine_compare(BinOp::Lt, &n(0.0), &n(1e-10)));
        // 1 + 1e-10 is 1.0000000827e-10 above 1.
        assert!(pine_compare(BinOp::Lt, &n(1.0), &n(1.0 + 1e-10)));
        assert!(!pine_compare(
            BinOp::Eq,
            &n(f64::INFINITY),
            &n(f64::INFINITY)
        ));
        assert!(pine_compare(BinOp::Gt, &n(f64::INFINITY), &n(5.0)));
        assert!(!pine_compare(BinOp::Ne, &Value::NA, &n(1.0)));
        assert!(pine_compare(BinOp::Eq, &Value::NA, &Value::Bool(false)));
        assert!(pine_compare(BinOp::Gt, &Value::Bool(true), &Value::Null));
        assert!(!pine_compare(BinOp::Eq, &n(1.0), &Value::Bool(true)));
        assert!(pine_compare(BinOp::Gt, &Value::str("b"), &Value::str("a")));
        assert!(pine_compare(BinOp::Ge, &Value::Bool(true), &n(1.0)));
        assert!(!pine_compare(BinOp::Ge, &Value::str("x"), &n(1.0)));
    }

    #[test]
    fn javascript_arithmetic() {
        assert!(matches!(js_add(&Value::str("a"), &n(1.0)), Value::Str(s) if s.as_str() == "a1"));
        assert!(matches!(js_add(&Value::Bool(true), &n(1.0)), Value::Num(x) if x == 2.0));
        assert!(matches!(js_add(&Value::Null, &n(1.0)), Value::Num(x) if x == 1.0));
        assert!(pine_multiply(&n(1e200), &n(1e200)).is_nan());
        assert_eq!(pine_multiply(&n(f64::INFINITY), &n(2.0)), f64::INFINITY);
        assert_eq!(pine_multiply(&Value::Bool(true), &n(1e308)), 1e308);
        assert_eq!(arith(BinOp::Rem, &n(-7.0), &n(3.0)), -1.0);
        assert!(arith(BinOp::Rem, &n(5.0), &n(0.0)).is_nan());
        assert!(
            matches!(unary(UnOp::Neg, &Value::Null), Value::Num(x) if x == 0.0 && x.is_sign_negative())
        );
    }
}
