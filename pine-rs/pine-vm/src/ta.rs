// SPDX-License-Identifier: AGPL-3.0-only

//! What a stateful built-in (`ta.*`, `fixnan`) sees of a call (DESIGN.md
//! §1.7, §2.7): its arguments as the series `ta.param` makes of them, the
//! state of its call site in the running frame, the bar.
//!
//! The generated JavaScript passes every argument through `ta.param(x, n,
//! 'pN')` (`AG` in the bundle): a series (a variable, a parameter, a
//! built-in price series) is passed as is or as a view `n` back, anything
//! else is recorded in `$.params[pN]` (the first call pushes, later calls
//! overwrite the last element; the carry copies it every bar) and passed
//! as a series over that record. The built-in reads `L.from(x).get(k)`: the
//! current value, and for a few of them the history (a first-call
//! backfill, a series walk), which is why a source that is read back keeps
//! every value ([`crate::store::FULL_HISTORY`]).

use std::any::Any;

use crate::bars::{BarData, BuiltinSeries};
use crate::interp::{RunError, SymInfo};
use crate::ir::CallSite;
use crate::store::Store;
use crate::value::Value;

/// A call site's state in its frame (`context.taState[key]`): made by the
/// built-in on its first call.
pub type TaState = Option<Box<dyn Kept>>;

/// What a built-in keeps from bar to bar. A copy is what a bar that is updated begins
/// with again; it takes over what grows with the bars from the state it is put in the
/// place of ([`Trail`]).
pub trait Kept: Any {
    fn copy(&self) -> Box<dyn Kept>;
    fn take_over(&mut self, gone: &mut dyn Kept);
    fn as_any(&self) -> &dyn Any;
    fn as_any_mut(&mut self) -> &mut dyn Any;
    fn into_any(self: Box<Self>) -> Box<dyn Any>;
}

/// [`Kept::take_over`] of a state: nothing where it has no [`Trail`].
pub trait Lasting {
    fn take_over(&mut self, _gone: &mut Self) {}
}

impl<T: Any + Clone + Lasting> Kept for T {
    fn copy(&self) -> Box<dyn Kept> {
        Box::new(self.clone())
    }

    fn take_over(&mut self, gone: &mut dyn Kept) {
        let gone = gone.as_any_mut().downcast_mut::<T>();
        Lasting::take_over(self, gone.expect("the state of the same call"));
    }

    fn as_any(&self) -> &dyn Any {
        self
    }

    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }

    fn into_any(self: Box<Self>) -> Box<dyn Any> {
        self
    }
}

/// It is the same for all the copies (`math.random()`).
impl<T> Lasting for std::rc::Rc<T> {}

impl<A: Lasting, B: Lasting> Lasting for (A, B) {
    fn take_over(&mut self, gone: &mut (A, B)) {
        self.0.take_over(&mut gone.0);
        self.1.take_over(&mut gone.1);
    }
}

/// A list with a value of every bar: it only grows, but for those of the bar that is
/// updated, and may leave out its oldest ones. A copy has only where it ended, and no
/// items until it takes them over from the list it was made of.
#[derive(Debug)]
pub struct Trail<T> {
    items: Vec<T>,
    /// How many are left out ahead of the items.
    base: usize,
    /// Of a copy: how many there were, those left out too.
    cut: Option<usize>,
}

impl<T> Trail<T> {
    /// How many are left out.
    pub fn base(&self) -> usize {
        self.base
    }

    /// The next one. The room for more grows by a quarter: many such lists stay as long as
    /// the chart does.
    pub fn push(&mut self, item: T) {
        if self.items.len() == self.items.capacity() {
            self.items.reserve_exact((self.items.len() / 4).max(64));
        }
        self.items.push(item);
    }

    /// Leaves out the oldest `count` that there are.
    pub fn leave_out(&mut self, count: usize) {
        self.items.drain(..count);
        self.base += count;
    }
}

impl<T> From<Vec<T>> for Trail<T> {
    fn from(items: Vec<T>) -> Trail<T> {
        Trail {
            items,
            base: 0,
            cut: None,
        }
    }
}

impl<T> Clone for Trail<T> {
    fn clone(&self) -> Trail<T> {
        Trail {
            items: Vec::new(),
            base: 0,
            cut: Some(self.cut.unwrap_or(self.base + self.items.len())),
        }
    }
}

impl<T> std::ops::Deref for Trail<T> {
    type Target = Vec<T>;

    #[inline(always)]
    fn deref(&self) -> &Vec<T> {
        &self.items
    }
}

impl<T> std::ops::DerefMut for Trail<T> {
    #[inline(always)]
    fn deref_mut(&mut self) -> &mut Vec<T> {
        &mut self.items
    }
}

impl<T> Lasting for Trail<T> {
    fn take_over(&mut self, gone: &mut Trail<T>) {
        if let Some(cut) = self.cut.take() {
            self.items = std::mem::take(&mut gone.items);
            self.base = gone.base;
            self.items.truncate(cut.saturating_sub(self.base));
        }
    }
}

/// A stateful built-in.
pub type TaFn = fn(&mut TaCall<'_>) -> Result<Value, RunError>;

/// An argument as the built-in reads it (`L.from(x)`).
#[derive(Debug)]
pub enum TaSeries<'a> {
    /// A built-in price series, `offset` back (`ta.param(close, 1)`).
    Bars {
        bars: &'a BarData,
        idx: usize,
        series: BuiltinSeries,
        offset: f64,
    },
    /// A store (a variable, a parameter's series, a record), `offset` back.
    /// The series itself (offset 0) keeps its own `beforeStart` (`false`
    /// for a v6 boolean); a view (`new L(data, offset)`) has NaN.
    Store { store: &'a Store, offset: f64 },
    /// A value with no history (`fixnan`'s `$.param` value, a missing
    /// argument): `L.from(value)`, itself at 0 and NaN further back.
    Value(Value),
}

impl TaSeries<'_> {
    /// `series.get(k)` (`L.get`): a null or NaN `k` is 0, the offset is
    /// truncated, an offset before the first value reads `beforeStart`, one
    /// after the current value NaN.
    pub fn get(&self, k: f64) -> Value {
        let k = if k.is_nan() { 0.0 } else { k };
        match self {
            TaSeries::Bars {
                bars,
                idx,
                series,
                offset,
            } => {
                let r = (offset + k).trunc();
                if r < 0.0 || r > *idx as f64 {
                    // Past the end, or before the first bar (`beforeStart`).
                    Value::NA
                } else {
                    Value::Num(bars.series(*series, idx - r as usize))
                }
            }
            TaSeries::Store { store, offset } => {
                let r = (offset + k).trunc();
                if *offset == 0.0 {
                    store.get(r)
                } else {
                    store.get_with(r, false)
                }
            }
            TaSeries::Value(v) => {
                if k.trunc() == 0.0 {
                    v.clone()
                } else {
                    Value::NA
                }
            }
        }
    }

    /// `L.from(x).get(0)`.
    #[inline]
    pub fn current(&self) -> Value {
        match self {
            TaSeries::Store { store, offset } if *offset == 0.0 => store.now(),
            TaSeries::Value(v) => v.clone(),
            _ => self.get(0.0),
        }
    }
}

/// One call of a stateful built-in.
pub struct TaCall<'a> {
    /// `context.idx`.
    pub idx: usize,
    /// `context._execTick`: how many times the script has run.
    pub tick: i64,
    pub bars: &'a BarData,
    pub site: &'a CallSite,
    /// The call site's state in the running frame.
    pub state: &'a mut TaState,
    /// The arguments in parameter order (missing ones are absent).
    pub args: &'a [TaSeries<'a>],
    /// The chart's symbol (`syminfo.timezone`: `ta.vwap`'s sessions,
    /// `timeframe.change`).
    pub syminfo: &'a SymInfo,
}

impl TaCall<'_> {
    /// Argument `i`, if written.
    pub fn arg(&self, i: usize) -> Option<&TaSeries<'_>> {
        self.args.get(i)
    }

    /// The current value of argument `i` (`undefined` when missing).
    pub fn value(&self, i: usize) -> Value {
        self.args.get(i).map_or(Value::Undef, TaSeries::current)
    }

    /// A built-in price series on this bar, `k` back (`t.get(t.data.close,
    /// k)`): NaN before the first bar.
    pub fn price(&self, series: BuiltinSeries, k: usize) -> f64 {
        if k > self.idx {
            f64::NAN
        } else {
            self.bars.series(series, self.idx - k)
        }
    }

    /// The site's state, made by `make` on the first call.
    pub fn state<T: Clone + Lasting + 'static>(&mut self, make: impl FnOnce() -> T) -> &mut T {
        if self
            .state
            .as_ref()
            .is_none_or(|s| !(**s).as_any().is::<T>())
        {
            *self.state = Some(Box::new(make()));
        }
        self.state
            .as_mut()
            .and_then(|s| (**s).as_any_mut().downcast_mut::<T>())
            .expect("the state was just made")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_copy_takes_over_what_there_was() {
        let mut now = Trail::from(vec![1, 2]);
        let kept = now.clone();
        for value in [3, 4] {
            // Each run of the bar begins with what the bar before left.
            let mut again = kept.clone();
            assert!(again.is_empty());
            Lasting::take_over(&mut again, &mut now);
            assert_eq!(*again, vec![1, 2]);
            again.push(value);
            now = again;
        }
        assert_eq!(*now, vec![1, 2, 4]);
        // What was left out since stays so.
        let kept = now.clone();
        now.push(5);
        now.leave_out(1);
        let mut again = kept.clone();
        Lasting::take_over(&mut again, &mut now);
        assert_eq!((again.base(), &**again), (1, &[2, 4][..]));
    }
}
