// SPDX-License-Identifier: AGPL-3.0-only

//! Series storage (DESIGN.md §1.4, §2.6): what a `$.let`/`$.var` slot, a
//! `$.params` record or a tuple slot of the JavaScript engine holds, sized
//! by the static history analysis.
//!
//! The JavaScript engine keeps every value of every series for the whole
//! run (`Series.data` grows by one element a bar through the carry,
//! `PTS/PineTS.class.ts:1387-1410`). A read `x[k]` only ever needs the
//! newest `k + 1` values and the number of values so far (an offset at or
//! beyond it reads `beforeStart`), so a store keeps the current value and a
//! ring of the `history` before it. `history` is the largest offset any
//! read of the slot uses: a literal, or 5000 for a dynamic offset
//! (`$.stockHistoryOffset` refuses anything larger, §4 T18). Most have none:
//! for them a bar's end changes nothing.

use crate::value::Value;

/// A store that keeps every value since its creation: the source of a
/// `ta.*` call that reads its history back (a first-call backfill, a
/// series walk; DESIGN.md §1.7, §4 T30, T31).
pub const FULL_HISTORY: u32 = u32::MAX;

#[derive(Debug, Clone)]
pub struct Store {
    /// The current value (`series.get(0)`).
    current: Value,
    /// The values before it, at most `history`: the newest ahead of `head`,
    /// where the next one goes once there are as many as that.
    past: Vec<Value>,
    head: u32,
    history: u32,
    /// The JavaScript slot exists (`$.let.x` is a `Series`): its declaration
    /// ran at least once. Before that, `$.get($.let.x, n)` is `undefined`
    /// and `$.set` does nothing.
    created: bool,
    /// `Series.beforeStart` is `false`, not NaN: a v6 boolean was stored by
    /// `$.init`/`$.initVar` (`PTS/Context.class.ts:695-744`).
    before_false: bool,
}

/// A store's current value, to be put back.
#[derive(Debug, Clone)]
pub struct Kept {
    created: bool,
    value: Value,
}

impl Store {
    /// A store whose reads use offsets up to `history`.
    pub fn new(history: u32) -> Store {
        Store {
            current: Value::Undef,
            past: Vec::new(),
            head: 0,
            history,
            created: false,
            before_false: false,
        }
    }

    #[inline]
    pub fn created(&self) -> bool {
        self.created
    }

    /// Whether the end of a bar changes it.
    pub fn has_past(&self) -> bool {
        self.history > 0
    }

    /// The current value (`series.get(0)`); `undefined` where there is no series.
    #[inline]
    pub fn current(&self) -> &Value {
        &self.current
    }

    #[cold]
    fn create(&mut self, value: Value) {
        self.past.clear();
        self.head = 0;
        self.created = true;
        self.before_false = matches!(value, Value::Bool(_));
        self.current = value;
    }

    /// `$.init(slot, value)`: the first execution creates the series, later
    /// ones overwrite the current value; a boolean makes `beforeStart`
    /// `false` for good. Gives the value that is replaced.
    #[inline]
    pub fn init(&mut self, value: Value) -> Value {
        if !self.created {
            self.create(value);
            return Value::Undef;
        }
        self.before_false |= matches!(value, Value::Bool(_));
        std::mem::replace(&mut self.current, value)
    }

    /// `$.stockFunctionParameter(frame, k, source)`
    /// (`web/pine-execution-build.ts:140-145`): `$.init` of the source's
    /// current value, and a `beforeStart` of `false` copied from a source
    /// series that has one.
    #[inline]
    pub fn bind(&mut self, value: Value, source_before_false: bool) {
        self.init(value);
        self.before_false |= source_before_false;
    }

    /// `beforeStart === false` (a series a v6 boolean initialised).
    pub fn before_start_is_false(&self) -> bool {
        self.before_false
    }

    /// `$.initVar(slot, value)`: only the first execution stores.
    pub fn init_var(&mut self, value: Value) {
        if !self.created {
            self.create(value);
        }
    }

    /// `$.set(slot, value)`: overwrites the current value of an existing
    /// series (no rounding in v6).
    #[inline]
    pub fn set(&mut self, value: Value) {
        if self.created {
            self.current = value;
        }
    }

    /// A scalar `$.param(value, n, 'pN')`: the first call pushes, later
    /// calls overwrite the last element (`PTS/Context.class.ts:825-850`).
    #[inline]
    pub fn record(&mut self, value: Value) {
        if !self.created {
            self.past.clear();
            self.head = 0;
            self.created = true;
        }
        self.current = value;
    }

    /// No series at all, as before its declaration ran.
    fn destroy(&mut self) {
        self.created = false;
        self.current = Value::Undef;
    }

    /// What [`Store::put_back`] needs (`_snapshotVarState`).
    pub fn keep(&self) -> Kept {
        Kept {
            created: self.created,
            value: self.current.clone(),
        }
    }

    /// `_restoreVarState`: the last value again; a series that was not there
    /// is gone.
    pub fn put_back(&mut self, kept: Option<&Kept>) {
        match kept {
            Some(kept) if kept.created => {
                if !matches!(kept.value, Value::Undef) {
                    self.current = kept.value.clone();
                }
            }
            _ => self.destroy(),
        }
    }

    /// The value of now, as a script reads it: `undefined` without a series, which
    /// is what it holds then.
    #[inline]
    pub fn now(&self) -> Value {
        self.current.clone()
    }

    /// The value `offset` bars back (`Series.get`): an offset at or beyond
    /// the values so far reads `beforeStart` (`false` or NaN), a negative one
    /// NaN. `offset` is already an integer.
    #[inline]
    pub fn get_with(&self, offset: f64, before_false: bool) -> Value {
        if offset == 0.0 {
            return self.now();
        }
        self.back(offset, before_false)
    }

    fn back(&self, offset: f64, before_false: bool) -> Value {
        if !self.created {
            return Value::Undef;
        }
        if offset < 0.0 {
            return Value::NA;
        }
        if offset > self.past.len() as f64 {
            debug_assert!(
                self.past.len() < self.history as usize,
                "history analysis: offset {offset} beyond the {} kept",
                self.history
            );
            return match before_false {
                true => Value::Bool(false),
                false => Value::NA,
            };
        }
        let (k, head) = (offset as usize, self.head as usize);
        let i = if k > head {
            self.past.len() + head - k
        } else {
            head - k
        };
        self.past[i].clone()
    }

    #[inline]
    pub fn get(&self, offset: f64) -> Value {
        self.get_with(offset, self.before_false)
    }

    /// The carry at the end of a bar: a new element holding the current
    /// value. Only of a store that [has a past](Store::has_past).
    #[inline]
    pub fn carry(&mut self) {
        if !self.created {
            return;
        }
        let value = self.current.clone();
        if self.past.len() < self.history as usize {
            self.past.push(value);
        } else {
            self.past[self.head as usize] = value;
            self.head += 1;
            if self.head == self.history {
                self.head = 0;
            }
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
    }

    /// As many values back as the ring keeps, whatever came before, and all of
    /// them where it keeps every one.
    #[test]
    fn rings_of_every_size() {
        for history in [1, 2, 3, 7, FULL_HISTORY] {
            let mut s = Store::new(history);
            for bar in 0..40 {
                s.init(Value::Num(f64::from(bar)));
                for k in 0..=history.min(30) {
                    let back = num(s.get(f64::from(k)));
                    match bar >= k as i32 {
                        true => assert_eq!(back, f64::from(bar - k as i32)),
                        false => assert!(back.is_nan()),
                    }
                }
                s.carry();
            }
        }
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
