// SPDX-License-Identifier: AGPL-3.0-only

//! The built-ins (DESIGN.md §2.2): implementations and the catalogue the
//! compiler reads (parameters, accepted and returned types, schedule).
//!
//! Milestone M2: `na`, `nz`, `int`, `float`, `bool`, the stateless
//! `math.*` (phase 1), `str.*` and `color.*` (phase 5), the stateful
//! `ta.*`, `fixnan` and `math.sum` (phase 6, `ta.rs`).

pub mod array;
pub mod catalogue;
pub mod clock;
pub use pine_num::format;
pub mod color;
pub mod constants;
pub mod core;
pub mod datetime;
mod eigen;
pub mod environment;
pub mod footprint;
pub mod input;
pub mod json;
pub mod map;
pub mod math;
pub mod matrix;
pub mod projection;
mod regex;
pub mod string;
pub mod ta;
pub mod ticker;
pub mod timeframe;
pub mod timestamp;

pub use catalogue::{
    color_constant, format_constant, function, math_constant, Elem, FunctionDef, Ty,
};
