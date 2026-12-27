// SPDX-License-Identifier: AGPL-3.0-only

//! Numbers as TradingView computes them: java.lang.Math bit for bit, the 1e-10
//! rounding of Pine's comparisons, compensated sums.
//!
//! - [`math`]: `sin`, `cos`, `tan`, `exp`, `log`, `log10`, `pow`, `asin`,
//!   `acos`, `atan` with the bits of java.lang.Math (also re-exported here).
//! - [`js`]: JavaScript number semantics the engine relies on
//!   (`Number.prototype.toString`, `Math.round`, `Math.max`, ...).
//! - [`numbers`]: the number helpers of the JavaScript engine (finite results,
//!   multiplication, sum residuals, the legacy logarithm).
//! - [`format`]: the engine's number formatting (`str.tostring`, Java
//!   `DecimalFormat` patterns, `Double.toString`).
//!
//! Everything is pure Rust with no platform libm, so Windows and Linux builds
//! give the same bits, and every function is reentrant: the engine may call
//! them from several threads at once.

mod fdlibm;
pub mod format;
mod intel;
#[rustfmt::skip]
#[allow(clippy::all)]
mod intel_program;
pub mod java_format;
pub mod js;
pub mod math;
pub mod numbers;

pub use math::{acos, asin, atan, cos, exp, log, log10, pow, sin, tan};
pub use numbers::{
    finite_pine_number, pine_log, pine_multiply, pine_plot_number, pine_sum_residual,
};
