// SPDX-License-Identifier: AGPL-3.0-only

//! Series storage (DESIGN.md §1.4, §2.6): what a `$.let`/`$.var` slot, a
//! `$.params` record or a tuple slot of the JavaScript engine holds, sized
//! by the static history analysis.
//!
//! The JavaScript engine keeps every value of every series for the whole
//! run (`Series.data` grows by one element a bar through the carry,
//! `PTS/PineTS.class.ts:1387-1410`). A read `x[k]` only ever needs the
//! newest `k + 1` values and the number of values so far (an offset at or
//! beyond it reads `beforeStart`), so a store keeps a ring of
//! `history + 1` values and the count. `history` is the largest offset any
//! read of the slot uses: a literal, or 5000 for a dynamic offset
//! (`$.stockHistoryOffset` refuses anything larger, §4 T18).

use crate::value::Value;

/// A store that keeps every value since its creation: the source of a
/// `ta.*` call that reads its history back (a first-call backfill, a
/// series walk; DESIGN.md §1.7, §4 T30, T31).
pub const FULL_HISTORY: u32 = u32::MAX;

#[derive(Debug, Clone)]
pub struct Store {
    /// The JavaScript slot exists (`$.let.x` is a `Series`): its declaration
    /// ran at least once. Before that, `$.get($.let.x, n)` is `undefined`
    /// and `$.set` does nothing.
    created: bool,
    /// `var x = <loop>` without a value yet (`stockLoopPending`,
    /// `web/pine-execution-build.ts:614-636`).
    pub pending: bool,
    /// `Series.beforeStart`: NaN, or `false` once a v6 boolean was stored by
    /// `$.init`/`$.initVar` (`PTS/Context.class.ts:695-744`).
    before_start: Value,
    /// Values since creation (`Series.data.length`).
    len: u64,
    ring: Vec<Value>,
    /// The ring index of the current value.
    head: usize,
    /// Every value is kept ([`FULL_HISTORY`]): the ring grows by one value
    /// a bar.
    full: bool,
}

/// A store's current value, to be put back.
#[derive(Debug, Clone)]
pub struct Kept {
    created: bool,
    pending: bool,
    value: Value,
}

impl Store {
    /// A store whose reads use offsets up to `history`.
    pub fn new(history: u32) -> Store {
        let full = history == FULL_HISTORY;
        Store {
            created: false,
            pending: false,
            before_start: Value::NA,
            len: 0,
            ring: vec![Value::Undef; if full { 1 } else { history as usize + 1 }],
            head: 0,
            full,
        }
    }

    pub fn created(&self) -> bool {
        self.created
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The current value (`series.get(0)`).
    pub fn current(&self) -> &Value {
        &self.ring[self.head]
    }

    fn create(&mut self, value: Value) {
        if self.full {
            self.ring.truncate(1);
        }
        self.created = true;
        self.len = 1;
        self.head = 0;
        self.before_start = if matches!(value, Value::Bool(_)) {
            Value::Bool(false)
        } else {
            Value::NA
        };
        self.ring[0] = value;
    }

    /// `$.init(slot, value)`: the first execution creates the series, later
    /// ones overwrite the current value; a boolean makes `beforeStart`
    /// `false` for good.
    pub fn init(&mut self, value: Value) {
        if !self.created {
            self.create(value);
            return;
        }
        if matches!(value, Value::Bool(_)) {
            self.before_start = Value::Bool(false);
        }
        self.ring[self.head] = value;
    }

    /// `$.stockFunctionParameter(frame, k, source)`
    /// (`web/pine-execution-build.ts:140-145`): `$.init` of the source's
    /// current value, and a `beforeStart` of `false` copied from a source
    /// series that has one.
    pub fn bind(&mut self, value: Value, source_before_false: bool) {
        self.init(value);
        if source_before_false {
            self.before_start = Value::Bool(false);
        }
    }

    /// `beforeStart === false` (a series a v6 boolean initialised).
    pub fn before_start_is_false(&self) -> bool {
        matches!(self.before_start, Value::Bool(false))
    }

    /// `$.initVar(slot, value)`: only the first execution stores.
    pub fn init_var(&mut self, value: Value) {
        if !self.created {
            self.create(value);
        }
    }

    /// `stockInitLoopResult` with a value: a pending slot takes the value
    /// and the `beforeStart` of a fresh series holding it.
    pub fn resolve_pending(&mut self, value: Value) {
        if !self.created {
            self.create(value);
        } else {
            self.before_start = if matches!(value, Value::Bool(_)) {
                Value::Bool(false)
            } else {
                Value::NA
            };
            self.ring[self.head] = value;
        }
        self.pending = false;
    }

    /// `$.set(slot, value)`: overwrites the current value of an existing
    /// series (no rounding in v6); clears a pending loop initialiser.
    pub fn set(&mut self, value: Value) {
        if self.created {
            self.ring[self.head] = value;
            self.pending = false;
        }
    }

    /// A scalar `$.param(value, n, 'pN')`: the first call pushes, later
    /// calls overwrite the last element (`PTS/Context.class.ts:825-850`).
    pub fn record(&mut self, value: Value) {
        if !self.created {
            if self.full {
                self.ring.truncate(1);
            }
            self.created = true;
            self.len = 1;
            self.head = 0;
            self.ring[0] = value;
        } else {
            self.ring[self.head] = value;
        }
    }

    /// `$.var.x = undefined` (`var x = <if-expression with statements>`).
    pub fn destroy(&mut self) {
        self.created = false;
        self.pending = false;
        self.len = 0;
    }

    /// What [`Store::put_back`] needs (`_snapshotVarState`).
    pub fn keep(&self) -> Kept {
        Kept {
            created: self.created,
            pending: self.pending,
            value: self.ring[self.head].clone(),
        }
    }

    /// `_restoreVarState`: the last value again; a series that was not there
    /// is gone.
    pub fn put_back(&mut self, kept: Option<&Kept>) {
        match kept {
            Some(kept) if kept.created => {
                self.pending = kept.pending;
                if !matches!(kept.value, Value::Undef) {
                    self.ring[self.head] = kept.value.clone();
                }
            }
            _ => self.destroy(),
        }
    }

    /// The value `offset` bars back (`Series.get`): an offset at or beyond
    /// the values so far reads `before_start`, a negative one NaN. `offset`
    /// is already an integer.
    pub fn get_with(&self, offset: f64, before_start: &Value) -> Value {
        if !self.created {
            return Value::Undef;
        }
        if offset < 0.0 {
            return Value::NA;
        }
        if offset >= self.len as f64 {
            return before_start.clone();
        }
        let k = offset as usize;
        if self.full {
            return self.ring[self.head - k].clone();
        }
        debug_assert!(
            k < self.ring.len(),
            "history analysis: offset {k} beyond the ring"
        );
        if k >= self.ring.len() {
            return Value::NA;
        }
        let cap = self.ring.len();
        self.ring[(self.head + cap - k) % cap].clone()
    }

    pub fn get(&self, offset: f64) -> Value {
        self.get_with(offset, &self.before_start)
    }

    /// The carry at the end of a bar: a new element holding the current
    /// value.
    pub fn carry(&mut self) {
        if !self.created {
            return;
        }
        self.len += 1;
        if self.full {
            let current = self.ring[self.head].clone();
            self.ring.push(current);
            self.head += 1;
            return;
        }
        let cap = self.ring.len();
        if cap > 1 {
            let next = (self.head + 1) % cap;
            self.ring[next] = self.ring[self.head].clone();
            self.head = next;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn num(v: Value) -> f64 {
        v.as_num().unwrap()
    }

    #[test]
    fn ring_history() {
        let mut s = Store::new(2);
        assert!(matches!(s.get(0.0), Value::Undef));
        s.init(Value::Num(1.0));
        assert!(num(s.get(1.0)).is_nan());
        s.carry();
        s.init(Value::Num(2.0));
        s.carry();
        s.init(Value::Num(3.0));
        s.carry();
        s.set(Value::Num(4.0));
        assert_eq!(num(s.get(0.0)), 4.0);
        assert_eq!(num(s.get(1.0)), 3.0);
        assert_eq!(num(s.get(2.0)), 2.0);
        assert!(num(s.get(-1.0)).is_nan());
        assert_eq!(s.len(), 4);
    }

    #[test]
    fn booleans_before_start() {
        let mut s = Store::new(1);
        s.init(Value::NA);
        assert!(num(s.get(1.0)).is_nan());
        s.init(Value::Bool(true));
        assert!(matches!(s.get(1.0), Value::Bool(false)));
        // `$.set` does not change `beforeStart`.
        let mut t = Store::new(1);
        t.init(Value::NA);
        t.set(Value::Bool(true));
        assert!(num(t.get(1.0)).is_nan());
    }
}
