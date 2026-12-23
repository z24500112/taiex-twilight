// SPDX-License-Identifier: AGPL-3.0-only

//! The outputs a run keeps besides `context.plots` (M2 phase 7, DESIGN.md
//! §1.12): the labels of `label.new` (PineTS `LabelHelper` with the site's
//! collection rule) and the last two values of each `alertcondition()`
//! the Pine Screener reads (`stockAlertCondition`, `web/src/pine-worker.ts`).

use crate::object::{ObjRef, Object};
use crate::value::Value;

/// `LabelHelper._labels`: the labels in creation order. Deleted ones are
/// dropped at the end of each bar (`syncToPlot`); the model is made of the
/// rest after the last bar.
#[derive(Debug)]
pub struct LabelStore {
    pub list: Vec<ObjRef>,
    /// `dX`: the next label id. The worker evaluates the bundle once per
    /// stock (`pine-screen-host.ts` starts a worker per run), so it starts
    /// at 0.
    pub next_id: u32,
    /// `indicator(max_labels_count=)`, 50 by default.
    pub max: f64,
    /// The number of live labels (`_labels.filter(r => !r._deleted)`),
    /// kept as labels are made and deleted.
    pub live_count: usize,
}

impl Default for LabelStore {
    fn default() -> LabelStore {
        LabelStore {
            list: Vec::new(),
            next_id: 0,
            max: 50.0,
            live_count: 0,
        }
    }
}

impl LabelStore {
    /// Adds a label (`_labels.push(g)`), then `_enforceMaxCount`: above
    /// `max + 5` live labels (v6, `web/pine-worker-build.ts:709-719`), the
    /// oldest are deleted down to `max`.
    pub fn add(&mut self, label: ObjRef) {
        self.list.push(label);
        self.live_count += 1;
        let e = self.max;
        let live = self.live_count as f64;
        let allowance = if e > 0.0 { 5.0 } else { 0.0 };
        if live > e + allowance {
            let n = live - e;
            let mut i = 0.0;
            for l in &self.list {
                if i >= n {
                    break;
                }
                if let Object::Label(label) = &mut *l.borrow_mut() {
                    if !label.deleted {
                        label.deleted = true;
                        i += 1.0;
                    }
                }
            }
            self.live_count -= i as usize;
        }
    }

    /// `label.delete(id)`: marks a label deleted (once).
    pub fn delete(&mut self, label: &ObjRef) {
        if let Object::Label(l) = &mut *label.borrow_mut() {
            if !l.deleted {
                l.deleted = true;
                self.live_count -= 1;
            }
        }
    }

    /// `syncToPlot`: drops the deleted labels.
    pub fn sync(&mut self) {
        self.list.retain(|l| !is_deleted(l));
    }

    /// The live labels (`label.all`, the model's last data point).
    pub fn live(&self) -> Vec<ObjRef> {
        self.list
            .iter()
            .filter(|l| !is_deleted(l))
            .cloned()
            .collect()
    }
}

fn is_deleted(l: &ObjRef) -> bool {
    match &*l.borrow() {
        Object::Label(label) => label.deleted,
        _ => false,
    }
}

/// `TableHelper._tables`: the tables in creation order; deleted ones are
/// dropped at the end of each bar.
#[derive(Debug, Default)]
pub struct TableStore {
    pub list: Vec<ObjRef>,
    /// `XX`: the next table id.
    pub next_id: u32,
}

impl TableStore {
    pub fn sync(&mut self) {
        let gone = |t: &ObjRef| matches!(&*t.borrow(), Object::Table(t) if t.deleted);
        self.list.retain(|t| !gone(t));
    }
}

/// One `alertcondition()` as the screener view keeps it
/// (`{title, bar, value, previous?}`).
#[derive(Debug, Clone)]
pub struct ScreenerAlert {
    pub id: String,
    pub title: Value,
    pub bar: usize,
    pub value: bool,
    pub previous: Option<bool>,
}

/// `screenerAlerts`, a `Map` by id in insertion order, and the counter of
/// the `alertcondition_k` ids, reset on every bar (`_acCounter` per exec
/// tick).
#[derive(Debug, Default)]
pub struct AlertStore {
    pub alerts: Vec<ScreenerAlert>,
    pub counter: u32,
}

impl AlertStore {
    /// `stockAlertCondition(id, title, condition, bar)`.
    pub fn record(&mut self, id: String, title: Value, condition: &Value, bar: usize) {
        let value = condition.truthy();
        match self.alerts.iter_mut().find(|a| a.id == id) {
            // A bar calculated again replaces its value.
            Some(kept) if kept.bar == bar => kept.value = value,
            Some(kept) => {
                let previous = (kept.bar + 1 == bar).then_some(kept.value);
                *kept = ScreenerAlert {
                    id,
                    title,
                    bar,
                    value,
                    previous,
                };
            }
            None => self.alerts.push(ScreenerAlert {
                id,
                title,
                bar,
                value,
                previous: None,
            }),
        }
    }
}
