// SPDX-License-Identifier: AGPL-3.0-only

//! `math.*` as the bundle runs them (the `WH` namespace of
//! `web/dist/pine-runtime.js`; DESIGN.md §1.9, §4 T13, T14). Every argument
//! is the current value (`Series.from(x).get(0)`); JavaScript's `Math.*`
//! convert with ToNumber.

use pine_num::finite_pine_number;
use pine_num::js::{math_max, math_min, math_round, math_sign, shortest_digits};
use pine_vm::ir::CallSite;
use pine_vm::ops::js_add;
use pine_vm::value::{number_to_string, string_to_number};
use pine_vm::{RunError, State, Value};

type Result = std::result::Result<Value, RunError>;

fn num(args: &[Value], i: usize) -> f64 {
    args.get(i).map_or(f64::NAN, Value::to_number)
}

fn unary(args: &[Value], f: fn(f64) -> f64) -> Result {
    Ok(Value::Num(f(num(args, 0))))
}

pub fn abs(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, f64::abs)
}

pub fn ceil(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, f64::ceil)
}

pub fn floor(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, f64::floor)
}

pub fn sqrt(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, f64::sqrt)
}

pub fn sign(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, math_sign)
}

/// java.lang.Math (`pine-libm.ts`, bit for bit in `pine-num`).
pub fn sin(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, pine_num::sin)
}

pub fn cos(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, pine_num::cos)
}

pub fn tan(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, pine_num::tan)
}

/// fdlibm's `asin` and `atan` (`m6`, `y6` in the bundle) return their
/// argument itself below 2^-26 / 2^-27 (`if (1e300 + t > 1) return t`): a
/// `false` or `null` argument (0 there) comes back as is (§4 T127; phase-6
/// fuzzer `seed 63` script 286, `math.atan` of a variable holding `false`).
fn tiny_identity(args: &[Value], f: fn(f64) -> f64) -> Result {
    match args.first() {
        Some(v @ (Value::Bool(false) | Value::Null)) => Ok(v.clone()),
        _ => unary(args, f),
    }
}

pub fn asin(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    tiny_identity(args, pine_num::asin)
}

pub fn acos(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, pine_num::acos)
}

pub fn atan(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    tiny_identity(args, pine_num::atan)
}

/// `stockFinitePineNumber(stockLibm.exp(x))`: an infinity is na.
pub fn exp(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, |x| finite_pine_number(pine_num::exp(x)))
}

pub fn log(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, |x| finite_pine_number(pine_num::log(x)))
}

pub fn log10(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    unary(args, |x| finite_pine_number(pine_num::log10(x)))
}

pub fn pow(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Num(finite_pine_number(pine_num::pow(
        num(args, 0),
        num(args, 1),
    ))))
}

/// `math.todegrees`: `r == null || Number.isNaN(r) ? NaN : r * 180 / Math.PI`.
pub fn todegrees(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let r = args.first().cloned().unwrap_or(Value::Undef);
    if r.is_missing() {
        return Ok(Value::NA);
    }
    Ok(Value::Num(r.to_number() * 180.0 / std::f64::consts::PI))
}

/// `math.toradians`: `r * Math.PI / 180`.
pub fn toradians(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let r = args.first().cloned().unwrap_or(Value::Undef);
    if r.is_missing() {
        return Ok(Value::NA);
    }
    Ok(Value::Num(r.to_number() * std::f64::consts::PI / 180.0))
}

pub fn max(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Num(math_max(args.iter().map(Value::to_number))))
}

pub fn min(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(Value::Num(math_min(args.iter().map(Value::to_number))))
}

/// `math.round_to_mintick(number)` (`gH`): the nearest tick, a half away
/// from zero judged on the binary value of the number and the decimal text
/// of the tick.
pub fn round_to_mintick(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let x = args.first().map_or(f64::NAN, |v| match v {
        Value::Undef | Value::Null => f64::NAN,
        v => v.to_number(),
    });
    let tick = state.syminfo.mintick.unwrap_or(f64::NAN);
    if !x.is_finite() || tick.is_nan() || tick <= 0.0 || x == 0.0 {
        return Ok(Value::Num(pine_num::js::math_round(x / tick) * tick));
    }
    let (digits, places) = decimal(tick);
    let ticks = nearest_ticks(x.abs(), tick, digits, places).ok_or_else(|| {
        pine_vm::RunError::new(format!(
            "not supported yet: math.round_to_mintick() of this number at {}:0",
            site.line
        ))
    })?;
    // `mH`: the ticks as an integer over a power of ten when they fit.
    let units = ticks * digits as f64;
    let value = if units.fract() == 0.0 && units.abs() <= 9_007_199_254_740_991.0 && places <= 22 {
        units / 10f64.powi(places as i32)
    } else {
        ticks * tick
    };
    Ok(Value::Num(pine_num::js::math_sign(x) * value))
}

/// `PS`: the digits of a number's shortest text and its decimal places.
fn decimal(x: f64) -> (u128, u32) {
    let text = pine_num::js::number_to_string(x);
    let (mantissa, exponent) = text.split_once('e').unwrap_or((&text, "0"));
    let (int, frac) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits: u128 = format!("{int}{frac}").parse().unwrap_or(0);
    let places = frac.len() as i32 - exponent.parse::<i32>().unwrap_or(0);
    if places >= 0 {
        (digits, places as u32)
    } else {
        (digits * 10u128.pow((-places) as u32), 0)
    }
}

/// `fH`: `Math.round(t / e)`, but a quotient close to a half compares the
/// exact remainder with `0.5 - 1e-10` of a tick. `None`: the integers do
/// not fit.
fn nearest_ticks(t: f64, tick: f64, digits: u128, places: u32) -> Option<f64> {
    let r = t / tick;
    let n = r.floor();
    let close = (r - n - 0.5).abs() <= 1e-6 + r * 1e-12;
    if !close || n > 9_007_199_254_740_991.0 {
        return Some(pine_num::js::math_round(r));
    }
    let bits = t.to_bits();
    let exponent = ((bits >> 52) & 0x7ff) as i32;
    let fraction = bits & ((1 << 52) - 1);
    let (i, s) = if exponent == 0 {
        (u128::from(fraction), -1074)
    } else {
        (u128::from(fraction | 1 << 52), exponent - 1075)
    };
    let l = i.checked_mul(10u128.checked_pow(places)?)?;
    let shift = |v: u128, by: u32| (by < v.leading_zeros()).then(|| v << by);
    let (l, c) = if s >= 0 {
        (shift(l, s as u32)?, digits)
    } else {
        (l, shift(digits, s.unsigned_abs())?)
    };
    // `2e10 * (l - n * c) >= (1e10 - 2) * c`.
    let rest = l.checked_sub((n as u128).checked_mul(c)?)?;
    let up = 20_000_000_000u128.checked_mul(rest)? >= 9_999_999_998u128.checked_mul(c)?;
    Some(if up { n + 1.0 } else { n })
}

/// `math.avg`: `values.reduce((n, i) => n + i, 0) / values.length`, with
/// JavaScript's `+`.
pub fn avg(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let mut sum = Value::Num(0.0);
    for v in args {
        sum = js_add(&sum, v);
    }
    Ok(Value::Num(sum.to_number() / args.len() as f64))
}

pub fn e(_: &mut State, _: &CallSite, _: &[Value]) -> Result {
    Ok(Value::Num(std::f64::consts::E))
}

pub fn pi(_: &mut State, _: &CallSite, _: &[Value]) -> Result {
    Ok(Value::Num(std::f64::consts::PI))
}

pub fn phi(_: &mut State, _: &CallSite, _: &[Value]) -> Result {
    Ok(Value::Num(1.618033988749895))
}

pub fn rphi(_: &mut State, _: &CallSite, _: &[Value]) -> Result {
    Ok(Value::Num(0.6180339887498948))
}

/// `math.round(x[, precision])` (`uH`): without a truthy precision
/// `Number.isNaN(x) ? NaN : Math.sign(x) * Math.round(Math.abs(x))` (half
/// away from zero, `-0` kept); with one, `s6(x, precision)`.
pub fn round(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let x = args.first().cloned().unwrap_or(Value::Undef);
    let precision = match args.get(1) {
        None | Some(Value::Undef) | Some(Value::Null) => Value::Num(0.0),
        Some(p) => p.clone(),
    };
    if precision.truthy() {
        return Ok(round_digits(&x, &precision));
    }
    if let Value::Num(n) = x {
        if n.is_nan() {
            return Ok(Value::NA);
        }
    }
    let n = x.to_number();
    Ok(Value::Num(math_sign(n) * math_round(n.abs())))
}

/// `s6(t, e)` of the bundle (`pineRoundDecimals`, `pine-moments.ts:74-90`):
/// rounds half away from zero on the shortest decimal digits of `t`.
fn round_digits(t: &Value, e: &Value) -> Value {
    let x = match t {
        Value::Num(x) if x.is_finite() && *x != 0.0 => *x,
        // `!Number.isFinite(t) || t === 0`: returned as is.
        _ => return t.clone(),
    };
    let (digits, exponent) = shortest_digits(x.abs());
    let digits: Vec<u8> = digits.bytes().map(|b| b - b'0').collect();
    // `Number(n) + 1 + e`, JavaScript's `+` (e is a number or converts).
    let s = js_add(&Value::Num(f64::from(exponent) + 1.0), e);
    let s = s.to_number();
    if s >= digits.len() as f64 {
        return t.clone();
    }
    if s < 0.0 {
        return Value::Num(if x < 0.0 { -0.0 } else { 0.0 });
    }
    // `i.slice(0, s)` truncates s (NaN slices nothing); `i[s]` is undefined
    // unless s is an integer.
    let keep = if s.is_nan() { 0 } else { s.trunc() as usize };
    let mut kept: Vec<u8> = digits[..keep.min(digits.len())].to_vec();
    let next = (s.fract() == 0.0)
        .then(|| digits.get(s as usize).copied())
        .flatten();
    if next.is_some_and(|d| d >= 5) {
        let mut l = kept.len() as isize - 1;
        while l >= 0 && kept[l as usize] == 9 {
            kept[l as usize] = 0;
            l -= 1;
        }
        if l < 0 {
            kept.insert(0, 1);
        } else {
            kept[l as usize] += 1;
        }
    }
    let mantissa: String = if kept.is_empty() {
        "0".to_string()
    } else {
        kept.iter().map(|d| char::from(b'0' + d)).collect()
    };
    // `+(mantissa + "e" + -e)`: Number() of the text.
    let negated = Value::Num(-e.to_number());
    let text = format!("{mantissa}e{}", number_to_string_value(&negated));
    let o = string_to_number(&text);
    Value::Num(if x < 0.0 { -o } else { o })
}

fn number_to_string_value(v: &Value) -> String {
    match v {
        Value::Num(n) => number_to_string(*n),
        other => other.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn r(x: f64, p: f64) -> f64 {
        round_digits(&Value::Num(x), &Value::Num(p))
            .as_num()
            .unwrap()
    }

    #[test]
    fn rounding_on_shortest_digits() {
        assert_eq!(r(1.005, 2.0), 1.01);
        assert_eq!(r(-1.005, 2.0), -1.01);
        assert_eq!(r(2.345, 1.0), 2.3);
        assert_eq!(r(9.996, 2.0), 10.0);
        assert_eq!(r(0.0004, 2.0), 0.0);
        assert!(r(-0.0004, 2.0).is_sign_negative());
        assert_eq!(r(123.456, 5.0), 123.456);
        assert!(r(1.25, 1.5).is_nan());
        assert_eq!(r(0.06, 1.0), 0.1);
    }

    /// §4 T127: fdlibm's tiny branch returns the argument itself.
    #[test]
    fn atan_and_asin_of_false() {
        let site = pine_vm::ir::CallSite {
            name: "math.atan".into(),
            id: "".into(),
            params: vec!["angle"],
            line: 1,
            frame: None,
        };
        let mut state = State::new(pine_vm::BarData::new(Vec::new()));
        for f in [atan, asin] {
            assert!(matches!(
                f(&mut state, &site, &[Value::Bool(false)]),
                Ok(Value::Bool(false))
            ));
            assert!(matches!(
                f(&mut state, &site, &[Value::Null]),
                Ok(Value::Null)
            ));
            assert!(
                matches!(f(&mut state, &site, &[Value::Bool(true)]), Ok(Value::Num(n)) if n > 0.7)
            );
        }
    }
}
