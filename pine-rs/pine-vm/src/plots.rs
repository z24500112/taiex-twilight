// SPDX-License-Identifier: AGPL-3.0-only

//! `context.plots`: what `plot()` records on every bar it runs (DESIGN.md
//! §1.12.1), before the model turns it into chart points.

use std::collections::HashMap;
use std::rc::Rc;

use crate::value::Value;

#[derive(Debug, Default)]
pub struct PlotStore {
    entries: Vec<PlotEntry>,
    index: HashMap<String, usize>,
}

/// Which output made a `context.plots` entry (its `options.style`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PlotKind {
    /// `plot()` (`style` as written).
    Line,
    /// `plotshape()` (`"shape"`, with `shape` its style).
    Shape,
    /// `plotchar()` (`"char"`).
    Char,
    /// `plotarrow()` (`"shape"` without `shape`).
    Arrow,
    /// `bgcolor()` (`"background"`).
    Background,
    /// `barcolor()` (`"barcolor"`).
    Bar,
    /// `plotbar()` (`"bar"`): the value is `[open, high, low, close]`.
    Bars,
    /// `plotcandle()` (`"candle"`).
    Candles,
    /// `hline()` (`"hline"`, recorded by `plot.any`).
    Hline,
    /// `fill()` (`"fill"`).
    Fill,
}

#[derive(Debug)]
pub struct PlotEntry {
    /// The key in `context.plots`.
    pub key: String,
    /// The plot's title (`undefined` when not given; a fill's is `title ||
    /// "Fill"`), as the call gave it.
    pub title: Value,
    pub callsite: Rc<str>,
    pub kind: PlotKind,
    /// The options of the first call (`extractPlotOptions`, then `style`,
    /// `shape`, ...), by name; an option bound to `undefined` is present.
    pub options: Vec<(&'static str, Value)>,
    pub data: Vec<PlotPoint>,
    /// A fill's `plot1`/`plot2` keys (`_plotKey || title`).
    pub plot1: Option<Rc<str>>,
    pub plot2: Option<Rc<str>>,
}

#[derive(Debug, Clone)]
pub struct PlotPoint {
    /// The bar's open time.
    pub time: f64,
    pub value: Value,
    /// The point's `options`.
    pub options: PointOptions,
}

/// A data point's `options` object.
#[derive(Debug, Clone)]
pub enum PointOptions {
    /// `undefined` (a `plotshape` that is not drawn, a `plotarrow` of 0).
    Undefined,
    /// `{color}`, `plot()`'s and the others' most common shape.
    Color(Value),
    /// `{color, offset}` of a `plot()` with an `offset` argument.
    ColorOffset(Value, Value),
    /// Any other set of options, in order.
    Fields(Box<[(&'static str, Value)]>),
}

impl PointOptions {
    /// `options[name]`: `None` when the options or the key are missing.
    pub fn get(&self, name: &str) -> Option<&Value> {
        match self {
            PointOptions::Undefined => None,
            PointOptions::Color(c) => (name == "color").then_some(c),
            PointOptions::ColorOffset(c, o) => match name {
                "color" => Some(c),
                "offset" => Some(o),
                _ => None,
            },
            PointOptions::Fields(fields) => fields.iter().find(|(n, _)| *n == name).map(|(_, v)| v),
        }
    }

    /// `name in options`.
    pub fn has(&self, name: &str) -> bool {
        self.get(name).is_some()
    }

    pub fn is_undefined(&self) -> bool {
        matches!(self, PointOptions::Undefined)
    }
}

impl PlotPoint {
    /// `options?.color` (`Undef` when missing).
    pub fn color(&self) -> Value {
        self.options.get("color").cloned().unwrap_or(Value::Undef)
    }
}

impl PlotEntry {
    pub fn option(&self, name: &str) -> Option<&Value> {
        self.options
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, v)| v)
    }

    /// `options.style` as the model's `classifyStyle` sees it.
    pub fn style(&self) -> Option<&str> {
        match self.kind {
            PlotKind::Line => match self.option("style") {
                Some(Value::Str(s)) => Some(s.as_str()),
                _ => None,
            },
            PlotKind::Shape | PlotKind::Arrow => Some("shape"),
            PlotKind::Char => Some("char"),
            PlotKind::Background => Some("background"),
            PlotKind::Bar => Some("barcolor"),
            PlotKind::Bars => Some("bar"),
            PlotKind::Candles => Some("candle"),
            PlotKind::Hline => Some("hline"),
            PlotKind::Fill => Some("fill"),
        }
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

    /// How many points each entry has.
    pub fn lengths(&self) -> Vec<usize> {
        self.entries.iter().map(|e| e.data.len()).collect()
    }

    /// Takes the entries and the points made since away.
    pub fn cut(&mut self, lengths: &[usize]) {
        for entry in self.entries.drain(lengths.len()..) {
            self.index.remove(&entry.key);
        }
        for (entry, n) in self.entries.iter_mut().zip(lengths) {
            entry.data.truncate(*n);
        }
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
            title: Value::Undef,
            callsite: Rc::from("#0"),
            kind: PlotKind::Line,
            options: Vec::new(),
            data: Vec::new(),
            plot1: None,
            plot2: None,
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
