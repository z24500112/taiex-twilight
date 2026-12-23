// SPDX-License-Identifier: AGPL-3.0-only

//! The special cases that the java.lang.Math specification fixes.

use pine_num::{acos, asin, atan, cos, exp, log, log10, pow, sin, tan};
use std::f64::consts::{FRAC_PI_2, PI};

const INFINITY: f64 = f64::INFINITY;
const NEG_INFINITY: f64 = f64::NEG_INFINITY;
const NAN: f64 = f64::NAN;
const MIN_POSITIVE: f64 = f64::MIN_POSITIVE;

const TINY: f64 = 4.9e-324; // the smallest subnormal

#[track_caller]
fn same(got: f64, want: f64) {
    assert!(
        got.to_bits() == want.to_bits() || (got.is_nan() && want.is_nan()),
        "got {got:e} ({:016x}), want {want:e} ({:016x})",
        got.to_bits(),
        want.to_bits()
    );
}

#[test]
fn trigonometric() {
    for f in [sin, tan, asin, atan] {
        same(f(0.0), 0.0);
        same(f(-0.0), -0.0);
        same(f(TINY), TINY);
        same(f(-TINY), -TINY);
        same(f(NAN), NAN);
    }
    for f in [sin, cos, tan] {
        same(f(INFINITY), NAN);
        same(f(NEG_INFINITY), NAN);
    }
    same(cos(0.0), 1.0);
    same(cos(-0.0), 1.0);
    same(cos(TINY), 1.0);
    same(asin(1.0), FRAC_PI_2);
    same(asin(-1.0), -FRAC_PI_2);
    same(asin(1.0 + f64::EPSILON), NAN);
    same(acos(1.0), 0.0);
    same(acos(-1.0), PI);
    same(acos(2.0), NAN);
    same(acos(NAN), NAN);
    same(atan(INFINITY), FRAC_PI_2);
    same(atan(NEG_INFINITY), -FRAC_PI_2);
}

#[test]
fn exponential_and_logarithms() {
    same(exp(0.0), 1.0);
    same(exp(-0.0), 1.0);
    same(exp(TINY), 1.0);
    same(exp(INFINITY), INFINITY);
    same(exp(NEG_INFINITY), 0.0);
    same(exp(NAN), NAN);
    same(exp(709.8), INFINITY);
    same(exp(-746.0), 0.0);
    let subnormal = exp(-740.0);
    assert!(subnormal > 0.0 && subnormal < MIN_POSITIVE);
    for f in [log, log10] {
        same(f(1.0), 0.0);
        same(f(0.0), NEG_INFINITY);
        same(f(-0.0), NEG_INFINITY);
        same(f(-1.0), NAN);
        same(f(NEG_INFINITY), NAN);
        same(f(INFINITY), INFINITY);
        same(f(NAN), NAN);
    }
    same(log(TINY), -744.4400719213812);
    same(log(MIN_POSITIVE), -708.3964185322641);
    // log10(10^n) == n for every exactly representable power of ten.
    let mut power = 1.0;
    for n in 0..=22 {
        same(log10(power), f64::from(n));
        power *= 10.0;
    }
}

#[test]
fn pow_special_cases() {
    for x in [0.0, -0.0, 1.0, -1.0, 2.5, INFINITY, NEG_INFINITY, NAN] {
        same(pow(x, 0.0), 1.0);
        same(pow(x, -0.0), 1.0);
        same(pow(x, NAN), NAN);
    }
    // Java, unlike C, returns NaN for 1 to an infinite or NaN power.
    for x in [1.0, -1.0] {
        same(pow(x, INFINITY), NAN);
        same(pow(x, NEG_INFINITY), NAN);
    }
    same(pow(NAN, 1.0), NAN);
    same(pow(3.0, 1.0), 3.0);
    same(pow(0.1, 2.0), 0.1 * 0.1);
    same(pow(-3.0, 2.0), 9.0);
    same(pow(1e200, 2.0), INFINITY);
    same(pow(2.0, 0.5), 2f64.sqrt());
    same(pow(INFINITY, 0.5), INFINITY);
    same(pow(NEG_INFINITY, 0.5), INFINITY);
    same(pow(-0.0, 0.5), 0.0);
    same(pow(-4.0, 0.5), NAN);
    same(pow(-0.0, -1.0), NEG_INFINITY);
    same(pow(-0.0, -2.0), INFINITY);
    same(pow(0.0, -1.0), INFINITY);
    same(pow(-0.0, 3.0), -0.0);
    same(pow(-2.0, 3.0), -8.0);
    same(pow(-2.0, -3.0), -0.125);
    same(pow(-8.0, 1.0 / 3.0), NAN);
    same(pow(2.0, 1024.0), INFINITY);
    same(pow(2.0, -1074.0), TINY);
    same(pow(2.0, -1075.0), 0.0);
    same(pow(0.5, INFINITY), 0.0);
    same(pow(0.5, NEG_INFINITY), INFINITY);
    same(pow(2.0, INFINITY), INFINITY);
    same(pow(2.0, NEG_INFINITY), 0.0);
    same(pow(NEG_INFINITY, 3.0), NEG_INFINITY);
    same(pow(NEG_INFINITY, -3.0), -0.0);
    same(pow(TINY, 0.5), 2.2227587494850775e-162);
    same(pow(10.0, 3.0), 1000.0);
}

#[test]
fn calls_on_several_threads_agree() {
    let arguments: Vec<f64> = (0..20_000)
        .map(|i| (f64::from(i) - 10_000.0) * 0.0137)
        .collect();
    let compute = |xs: &[f64]| -> Vec<u64> {
        xs.iter()
            .flat_map(|&x| {
                [
                    sin(x),
                    cos(x),
                    tan(x),
                    exp(x),
                    log(x.abs()),
                    log10(x.abs()),
                    pow(x.abs(), x * 0.01),
                ]
            })
            .map(f64::to_bits)
            .collect()
    };
    let expected = compute(&arguments);
    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..8)
            .map(|_| scope.spawn(|| compute(&arguments)))
            .collect();
        for handle in handles {
            assert!(handle.join().unwrap() == expected);
        }
    });
}
