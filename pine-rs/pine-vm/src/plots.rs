// SPDX-License-Identifier: AGPL-3.0-only

//! `context.plots`: what `plot()` records on every bar it runs (DESIGN.md
//! §1.12.1), before the model turns it into chart points.

use std::collections::HashMap;
use std::rc::Rc;

use crate::value::{JsStr, Value};

#[derive(Debug, Default)]
pub struct PlotStore {
    entries: Vec<PlotEntry>,
    index: HashMap<String, usize>,
}

#[derive(Debug)]
pub struct PlotEntry {
    /// The key in `context.plots`.
    pub key: String,
    /// The plot's title argument (`undefined` when not given).
    pub title: Option<JsStr>,
    pub callsite: Rc<str>,
    /// The options of the first call (`extractPlotOptions`), by name.
    pub options: Vec<(&'static str, Value)>,
    pub data: Vec<PlotPoint>,
}

#[derive(Debug, Clone)]
pub struct PlotPoint {
    /// The bar's open time.
    pub time: f64,
    pub value: Value,
    /// The point's `options.color` (`Undef` when it has none).
    pub color: Value,
}

impl PlotEntry {
    pub fn option(&self, name: &str) -> Option<&Value> {
        self.options
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, v)| v)
    }
}

impl PlotStore {
    pub fn get(&self, key: &str) -> Option<&PlotEntry> {
        self.index.get(key).map(|&i| &self.entries[i])
    }

    pub fn get_mut(&mut self, key: &str) -> Option<&mut PlotEntry> {
        self.index.get(key).map(|&i| &mut self.entries[i])
    }

    pub fn insert(&mut self, entry: PlotEntry) -> &mut PlotEntry {
        let i = self.entries.len();
        self.index.insert(entry.key.clone(), i);
        self.entries.push(entry);
        &mut self.entries[i]
    }

    /// The entries in `Object.entries(context.plots)` order: integer-like
    /// keys first, ascending, then the others in insertion order.
    pub fn ordered(&self) -> Vec<&PlotEntry> {
        let mut indexed: Vec<(&PlotEntry, Option<u32>)> = self
            .entries
            .iter()
            .map(|e| (e, array_index(&e.key)))
            .collect();
        indexed.sort_by_key(|(_, n)| match n {
            Some(n) => (0, *n),
            None => (1, 0),
        });
        indexed.into_iter().map(|(e, _)| e).collect()
    }
}

/// A canonical array index (`"0"`, `"17"`; not `"01"` or `"4294967295"`).
fn array_index(key: &str) -> Option<u32> {
    if key.is_empty() || (key.len() > 1 && key.starts_with('0')) {
        return None;
    }
    if !key.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    let n: u64 = key.parse().ok()?;
    (n < u64::from(u32::MAX)).then_some(n as u32)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(key: &str) -> PlotEntry {
        PlotEntry {
            key: key.to_string(),
            title: None,
            callsite: Rc::from("#0"),
            options: Vec::new(),
            data: Vec::new(),
        }
    }

    #[test]
    fn integer_keys_come_first() {
        let mut store = PlotStore::default();
        for key in ["b", "10", "a", "2", "02", "#0"] {
            store.insert(entry(key));
        }
        let keys: Vec<&str> = store.ordered().iter().map(|e| e.key.as_str()).collect();
        assert_eq!(keys, ["2", "10", "b", "a", "02", "#0"]);
    }
}
