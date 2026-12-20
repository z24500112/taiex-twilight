// SPDX-License-Identifier: AGPL-3.0-only

//! The built-ins (DESIGN.md §2.2): implementations and the catalogue the
//! compiler reads (parameters, accepted and returned types, schedule).
//!
//! Phase 1 of milestone M2: `na`, `nz`, `int`, `float`, `bool` and the
//! stateless `math.*`.

pub mod catalogue;
pub mod core;
pub mod math;

pub use catalogue::{color_constant, format_constant, function, math_constant, FunctionDef, Ty};
