// SPDX-License-Identifier: AGPL-3.0-only

//! The output side (DESIGN.md §2.2): `plot()` and, from M2 phase 7, the
//! markers, backgrounds, price lines, fills, alerts and drawings, and the
//! chart model the host reads, in the order and shape of the JavaScript
//! engine's model.

pub mod args;
pub mod boxes;
pub mod context;
pub mod display;
pub mod drawing;
pub mod json;
pub mod label;
pub mod line;
pub mod model;
mod patch;
pub mod plot;
mod scene;
pub mod strategy;
pub mod table;

pub use json::Json;
pub use patch::{packed, patch};
