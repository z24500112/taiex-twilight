// SPDX-License-Identifier: AGPL-3.0-only

//! The outputs a run keeps besides `context.plots` (M2 phase 7, DESIGN.md
//! §1.12): the drawings (PineTS's `LabelHelper`, `LineHelper`, … with the
//! site's collection rules; M4, §1.12.2a) and the last two values of each
//! `alertcondition()` the Pine Screener reads (`stockAlertCondition`,
//! `web/src/pine-worker.ts`).

use crate::given::Given;
use crate::ir::Declaration;
use crate::object::{ObjRef, Object};
use crate::value::Value;

/// The drawings of one kind in creation order (`_labels`, `_lines`, …).
/// Deleted ones are dropped at the end of each bar (`syncToPlot`); the model
/// is made of the rest after the last bar.
#[derive(Debug)]
pub struct DrawingStore {
    pub list: Vec<ObjRef>,
    /// The next id: a counter of the worker. It evaluates the bundle once per
    /// stock (`pine-screen-host.ts` starts a worker per run), so it starts at 0.
    pub next_id: u32,
    /// `indicator(max_labels_count=)` and the like, 50 by default.
    pub max: f64,
    /// The number of live drawings (`_labels.filter(r => !r._deleted)`),
    /// kept as they are made and deleted.
    pub live_count: usize,
    /// The bar each was made on (`_createdAtBar`), in the order of the list.
    made: Vec<usize>,
    /// The running bar.
    now: usize,
}

impl Default for DrawingStore {
    fn default() -> DrawingStore {
        DrawingStore {
            list: Vec::new(),
            next_id: 0,
            max: 50.0,
            live_count: 0,
            made: Vec::new(),
            now: 0,
        }
    }
}

impl DrawingStore {
    /// The id of a new drawing.
    pub fn id(&mut self) -> u32 {
        let id = self.next_id;
        self.next_id += 1;
        id
    }

    /// Adds a drawing (`_labels.push(g)`), then `_enforceMaxCount`: above
    /// `max + 5` live ones (v6, `web/pine-worker-build.ts:709-719`), the
    /// oldest are deleted down to `max`.
    pub fn add(&mut self, drawing: ObjRef) {
        self.push(drawing);
        let e = self.max;
        let live = self.live_count as f64;
        let allowance = if e > 0.0 { 5.0 } else { 0.0 };
        if live > e + allowance {
            self.retire(live - e);
        }
    }

    /// Adds a drawing without a look at the limit.
    pub fn push(&mut self, drawing: ObjRef) {
        self.list.push(drawing);
        self.made.push(self.now);
        self.live_count += 1;
    }

    /// An older one is given in the place of a new one.
    pub fn renew(&mut self, at: usize) {
        self.made[at] = self.now;
    }

    /// Deletes the oldest live drawings: `for (…) { if (i >= n) break; … }`.
    pub fn retire(&mut self, n: f64) {
        let mut i = 0.0;
        for drawing in &self.list {
            if i >= n {
                break;
            }
            if drawing.borrow_mut().delete() {
                i += 1.0;
            }
        }
        self.live_count -= i as usize;
    }

    /// `label.delete(id)`: marks a drawing deleted (once).
    pub fn delete(&mut self, drawing: &ObjRef) {
        if drawing.borrow_mut().delete() {
            self.live_count -= 1;
        }
    }

    /// `syncToPlot`: drops the deleted ones.
    pub fn sync(&mut self) {
        if self.live_count != self.list.len() {
            self.keep_if(|_| true);
        }
    }

    /// `rollbackFromBar`: those made on the running bar go, and the deleted.
    fn cut(&mut self) {
        let now = self.now;
        self.keep_if(|made| made < now);
        self.live_count = self.list.len();
    }

    /// The drawings as they are at the close of a bar.
    fn keep(&self) -> Kept {
        let live = self.list.iter().zip(&self.made);
        let live = live.filter(|(d, _)| !is_deleted(d));
        Kept(
            live.filter_map(|(d, made)| Some((d.clone(), d.borrow().drawing()?, *made)))
                .collect(),
        )
    }

    /// Those of the close of a bar again, each as it was; the ones made since go.
    fn put_back(&mut self, kept: &Kept) {
        for drawing in self.list.drain(..) {
            drawing.borrow_mut().delete();
        }
        self.made.clear();
        for (drawing, was, made) in &kept.0 {
            if let Some(was) = was.drawing() {
                *drawing.borrow_mut() = was;
            }
            self.list.push(drawing.clone());
            self.made.push(*made);
        }
        self.live_count = self.list.len();
    }

    /// Keeps the live ones made on such bars.
    fn keep_if(&mut self, on: impl Fn(usize) -> bool) {
        let mut to = 0;
        for from in 0..self.list.len() {
            if on(self.made[from]) && !is_deleted(&self.list[from]) {
                self.list.swap(to, from);
                self.made[to] = self.made[from];
                to += 1;
            }
        }
        self.list.truncate(to);
        self.made.truncate(to);
    }

    /// The live ones (`label.all`, the model's last data point).
    pub fn live(&self) -> Vec<ObjRef> {
        let live = self.list.iter().filter(|d| !is_deleted(d));
        live.cloned().collect()
    }
}

fn is_deleted(d: &ObjRef) -> bool {
    d.borrow().deleted() == Some(true)
}

/// Every drawing of a run.
#[derive(Debug, Default)]
pub struct Drawings {
    pub labels: DrawingStore,
    pub lines: DrawingStore,
    pub boxes: DrawingStore,
    pub linefills: DrawingStore,
    pub polylines: DrawingStore,
    pub tables: DrawingStore,
    /// A polyline was made: what the limit leaves depends on the script's
    /// variables, so the interpreter settles it ([`Drawings::settle`]).
    pub due: bool,
    budget: Option<Budget>,
}

/// The drawings of one kind at the close of a bar: each, what it was, and the bar
/// it was made on.
#[derive(Debug)]
struct Kept(Vec<(ObjRef, Object, usize)>);

/// The polylines at the close of a bar (`stockRememberPolylines`), and, for an
/// update of the next one, the labels, lines, boxes, fills and tables
/// (`stockKeepDrawings`).
#[derive(Debug)]
pub struct Before {
    polylines: Vec<ObjRef>,
    made: Vec<usize>,
    budget: Option<Budget>,
    others: Option<[Kept; 5]>,
}

/// `_collection` of the polylines (`web/pine-drawing-build.ts:116-160`): how
/// many more may be made before the oldest go.
#[derive(Debug, Clone, Copy)]
struct Budget {
    remaining: f64,
    target: f64,
    live: f64,
    retired: f64,
}

/// How many polylines go at once, and how many may stay beyond the limit.
const ALLOWANCE: f64 = 5.0;

impl Drawings {
    /// The limits of `indicator()`, or of its dialog; a strategy's count for nothing
    /// (DESIGN.md §4 T217).
    pub fn limit(&mut self, declaration: &Declaration, given: &Given) {
        let [labels, lines, boxes, polylines] = [
            "max_labels_count",
            "max_lines_count",
            "max_boxes_count",
            "max_polylines_count",
        ]
        .map(|name| match given.setting(name) {
            Some(Value::Num(count)) if !declaration.strategy => Some(*count),
            _ => None,
        });
        let of = |given: Option<f64>, kind: usize| {
            given.or(declaration.max_drawings[kind]).unwrap_or(50.0)
        };
        let (labels, lines) = (of(labels, 0), of(lines, 1));
        let (boxes, polylines) = (of(boxes, 2), of(polylines, 3));
        self.labels.max = labels;
        self.lines.max = lines;
        self.boxes.max = boxes;
        self.linefills.max = lines;
        self.polylines.max = polylines;
    }

    /// `syncToPlot` of the drawing helpers, at the end of each bar.
    pub fn sync(&mut self) {
        self.labels.sync();
        self.lines.sync();
        self.boxes.sync();
        self.linefills.sync();
        self.polylines.sync();
        self.tables.sync();
    }

    /// What [`Drawings::roll_back`] needs of the drawings as they are at the close of
    /// the bar before. `all`: an update of the bar takes back what was done to every
    /// one of them, deletions, texts, places and cells (TradingView, 2026-12-28:
    /// `testdata/live-20261228`); a calculation on a fill leaves that.
    pub fn keep(&self, all: bool) -> Before {
        Before {
            polylines: self.polylines.list.clone(),
            made: self.polylines.made.clone(),
            budget: self.budget,
            others: all.then(|| {
                [
                    self.labels.keep(),
                    self.lines.keep(),
                    self.boxes.keep(),
                    self.linefills.keep(),
                    self.tables.keep(),
                ]
            }),
        }
    }

    /// The bar the script runs on.
    pub fn begin(&mut self, bar: usize) {
        for store in [
            &mut self.labels,
            &mut self.lines,
            &mut self.boxes,
            &mut self.linefills,
            &mut self.polylines,
        ] {
            store.now = bar;
        }
    }

    /// `rollbackDrawings`: the drawings the calculations on the running bar made go; a
    /// table stays, unless `before` has them all. The polylines are those of the close
    /// of the bar before again, the ones that went since too.
    pub fn roll_back(&mut self, before: &Before) {
        if let Some([labels, lines, boxes, linefills, tables]) = &before.others {
            self.labels.put_back(labels);
            self.lines.put_back(lines);
            self.boxes.put_back(boxes);
            self.linefills.put_back(linefills);
            self.tables.put_back(tables);
        } else {
            self.labels.cut();
            self.lines.cut();
            self.boxes.cut();
            self.linefills.cut();
            self.tables.sync();
        }
        for made in &self.polylines.list {
            made.borrow_mut().delete();
        }
        for kept in &before.polylines {
            kept.borrow_mut().mark(false);
        }
        self.polylines.list.clone_from(&before.polylines);
        self.polylines.made.clone_from(&before.made);
        self.polylines.live_count = before.polylines.len();
        self.budget = before.budget;
    }

    /// `line.delete(id)`: the fills between it and another line go too
    /// (`deleteForLine`), which a line the collection takes leaves behind.
    pub fn delete_line(&mut self, line: &ObjRef) {
        self.lines.delete(line);
        for fill in &self.linefills.list {
            let of_line = match &*fill.borrow() {
                Object::Linefill(f) => {
                    std::rc::Rc::ptr_eq(&f.line1, line) || std::rc::Rc::ptr_eq(&f.line2, line)
                }
                _ => false,
            };
            if of_line && fill.borrow_mut().delete() {
                self.linefills.live_count -= 1;
            }
        }
    }

    /// `_enforceMaxCount` of the polylines after one was made. `held`: those
    /// the script's `var`s hold, which go last.
    pub fn settle(&mut self, held: impl FnOnce() -> Vec<ObjRef>) {
        self.due = false;
        let max = self.polylines.max;
        let live = self.polylines.live_count as f64;
        let before = live - 1.0;
        let mut b = self.budget.unwrap_or(Budget {
            remaining: max + ALLOWANCE,
            target: ALLOWANCE,
            live: 0.0,
            retired: 0.0,
        });
        let deleted = b.live - before;
        let retired = b.retired;
        if retired != 0.0 || deleted > 0.0 {
            b.target -= retired + 2.0 * deleted;
            if b.target <= 0.0 {
                b.remaining = max + ALLOWANCE - before;
                if deleted == 0.0 {
                    b.remaining = b.remaining.max(0.0);
                }
                b.target = ALLOWANCE;
            } else if retired != 0.0 {
                b.remaining += 2.0 * (retired + deleted) - 1.0;
            } else {
                b.remaining += 2.0 * deleted;
            }
        }
        b.retired = 0.0;
        if b.remaining <= 0.0 {
            let mut held = held();
            let live = self.polylines.live();
            held.extend(live.last().cloned());
            let is_held = |p: &&ObjRef| held.iter().any(|h| std::rc::Rc::ptr_eq(h, p));
            let unheld: Vec<&ObjRef> = live.iter().filter(|p| !is_held(p)).collect();
            let candidates = match unheld.is_empty() {
                true => live[..live.len() - 1].iter().collect(),
                false => unheld,
            };
            for p in candidates
                .into_iter()
                .take((ALLOWANCE + 1.0 - b.remaining) as usize)
            {
                self.polylines.delete(p);
                b.retired += 1.0;
            }
        } else {
            b.remaining -= 1.0;
        }
        b.live = live - b.retired;
        self.budget = Some(b);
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

/// `context.alerts`.
#[derive(Debug, Clone)]
pub struct Alert {
    pub id: String,
    pub message: String,
    pub title: Option<Value>,
    pub freq: Option<String>,
    pub time: f64,
    pub bar: usize,
}

/// `screenerAlerts`, a `Map` by id in insertion order, and the counter of
/// the `alertcondition_k` ids, reset on every bar (`_acCounter` per exec
/// tick).
#[derive(Debug, Default)]
pub struct AlertStore {
    pub alerts: Vec<ScreenerAlert>,
    pub counter: u32,
    /// What `alert()` and `alertcondition()` told, on bars still forming.
    pub fired: Vec<Alert>,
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
