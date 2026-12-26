// SPDX-License-Identifier: AGPL-3.0-only

//! The compiled program run bar by bar (DESIGN.md §2): JavaScript-like
//! values, the IR with its evaluation schedule, the operators, the bar loop,
//! the built-in series and `context.plots`.
//!
//! Milestone M2, phases 0 to 6: declarations and assignments, expressions,
//! `plot()`, series history and persistence (`x[n]`, records, `var`, the
//! carry), control flow (`if`, loops), user
//! functions (frames per call path, `interp.rs`), objects (arrays and
//! user-defined types, `object.rs`), the states of the stateful built-ins
//! per call path and site (phase 6, `ta.rs`). Milestone M3: what a run
//! asks of its requests, and a slice's capture (`request.rs`).

mod again;
pub mod bars;
pub mod broker;
pub mod calendar;
pub mod given;
pub mod instant;
pub mod interp;
pub mod ir;
pub mod object;
pub mod ops;
pub mod outputs;
pub mod plots;
pub mod request;
pub mod store;
pub mod ta;
pub mod value;

pub use bars::{Bar, BarData, BarState, BuiltinSeries, Spans};
pub use given::Given;
pub use interp::{
    BuiltinFn, Clock, EnvValue, Failure, RunError, SessionDay, SessionYear, Stage, State, SymInfo,
    Vm,
};
pub use ir::Program;
pub use request::{Captured, DataCall, Flags, Requests, SecurityCall};
pub use value::{JsStr, Tuple, Value};
