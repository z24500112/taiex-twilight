// SPDX-License-Identifier: AGPL-3.0-only

//! The output side (DESIGN.md §2.2): `plot()` and the chart model the host
//! reads, in the order and shape of the JavaScript engine's model.

pub mod json;
pub mod model;
pub mod plot;

pub use json::Json;
