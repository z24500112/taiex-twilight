// SPDX-License-Identifier: AGPL-3.0-only

//! The output side (DESIGN.md §2.2): `plot()` and, from M2 phase 7, the
//! markers, backgrounds, price lines, fills, alerts and labels, and the
//! chart model the host reads, in the order and shape of the JavaScript
//! engine's model.

pub mod args;
pub mod display;
pub mod json;
pub mod label;
pub mod model;
pub mod plot;
pub mod table;

pub use json::Json;
