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
/// with again.
pub trait Kept: Any {
    fn copy(&self) -> Box<dyn Kept>;
    fn as_any(&self) -> &dyn Any;
    fn as_any_mut(&mut self) -> &mut dyn Any;
    fn into_any(self: Box<Self>) -> Box<dyn Any>;
}

impl<T: Any + Clone> Kept for T {
    fn copy(&self) -> Box<dyn Kept> {
        Box::new(self.clone())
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
    pub fn state<T: Clone + 'static>(&mut self, make: impl FnOnce() -> T) -> &mut T {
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
