// SPDX-License-Identifier: AGPL-3.0-only

//! java.lang.Math as TradingView's Pine runtime computes it, bit for bit.
//!
//! TradingView runs Pine on Java (OpenJDK 17 on x86_64). There:
//!
//! - `Math.sin`, `cos`, `tan`, `exp`, `log`, `log10` and `pow` are HotSpot
//!   intrinsics, Intel's libm algorithms. This crate runs Intel's own code,
//!   compiled from its x86_64 instructions (`intel_program.rs`).
//! - `Math.asin`, `acos` and `atan` delegate to StrictMath, fdlibm 5.3
//!   (`fdlibm.rs`). The oracle records both the Math and the StrictMath
//!   results of these three; they are the same.
//!
//! The Pine built-ins map to these as the JavaScript engine wires them
//! (`web/pine-math-build.ts`, `web/pine-execution-build.ts`):
//!
//! | Pine                          | here                                        |
//! |-------------------------------|---------------------------------------------|
//! | `math.sin`, `math.cos`, `math.tan` | [`sin`], [`cos`], [`tan`]              |
//! | `math.asin`, `math.acos`, `math.atan` | [`asin`], [`acos`], [`atan`]        |
//! | `math.exp`, `math.log`, `math.log10`, `math.pow` | [`exp`], [`log`], [`log10`], [`pow`], then [`crate::finite_pine_number`] (an infinity is `na`) |
//! | `ta.alma` weights             | `exp(-((i - m) * (i - m)) / (2 * s * s))`   |
//!
//! The legacy runtime of Pine v1 to v5 (`web/pine-legacy-build.ts`) uses
//! [`crate::pine_log`] for `math.log` instead.
//!
//! These never call the platform's libm, whose last bits differ between
//! systems; only IEEE 754 arithmetic and the correctly rounded `sqrt`.

use crate::{fdlibm, intel_program};

/// `Math.sin`.
#[inline]
pub fn sin(x: f64) -> f64 {
    intel_program::sin(x)
}

/// `Math.cos`.
#[inline]
pub fn cos(x: f64) -> f64 {
    intel_program::cos(x)
}

/// `Math.tan`.
#[inline]
pub fn tan(x: f64) -> f64 {
    intel_program::tan(x)
}

/// `Math.exp`.
#[inline]
pub fn exp(x: f64) -> f64 {
    intel_program::exp(x)
}

/// `Math.log`, the natural logarithm.
#[inline]
pub fn log(x: f64) -> f64 {
    intel_program::log(x)
}

/// `Math.log10`.
#[inline]
pub fn log10(x: f64) -> f64 {
    intel_program::log10(x)
}

/// `Math.pow`.
///
/// Java returns NaN for a NaN exponent and for a base of magnitude one with
/// an infinite exponent, where the C library returns 1. HotSpot computes
/// `pow(x, 2)` as `x * x` and, on Java 17 and later, a positive base to the
/// power 0.5 as its square root.
#[inline]
pub fn pow(x: f64, y: f64) -> f64 {
    if y == 0.0 {
        return 1.0;
    }
    if y.is_nan() || (x.abs() == 1.0 && y.is_infinite()) {
        return f64::NAN;
    }
    if y == 2.0 {
        return x * x;
    }
    if y == 0.5 && x > 0.0 {
        return x.sqrt();
    }
    intel_program::pow(x, y)
}

/// `Math.asin` (= `StrictMath.asin`, fdlibm).
#[inline]
pub fn asin(x: f64) -> f64 {
    fdlibm::asin(x)
}

/// `Math.acos` (= `StrictMath.acos`, fdlibm).
#[inline]
pub fn acos(x: f64) -> f64 {
    fdlibm::acos(x)
}

/// `Math.atan` (= `StrictMath.atan`, fdlibm).
#[inline]
pub fn atan(x: f64) -> f64 {
    fdlibm::atan(x)
}
