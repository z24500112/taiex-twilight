// SPDX-License-Identifier: AGPL-3.0-only

//! The compiled program run bar by bar (DESIGN.md §2): JavaScript-like
//! values, the IR with its evaluation schedule, the operators, the bar loop,
//! the built-in series and `context.plots`.
//!
//! Milestone M2, phases 0 and 1: global declarations and assignments,
//! expressions over the current bar, `plot()`. Series history, user
//! functions and control flow come with the later phases (DESIGN.md §3).

pub mod bars;
pub mod interp;
pub mod ir;
pub mod ops;
pub mod plots;
pub mod value;

pub use bars::{Bar, BarData, BarState, BuiltinSeries};
pub use interp::{BuiltinFn, RunError, State, Vm};
pub use ir::Program;
pub use value::{JsStr, Value};
