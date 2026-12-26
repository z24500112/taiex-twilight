// SPDX-License-Identifier: AGPL-3.0-only

//! The stateful built-ins (`ta.*`, `fixnan`; DESIGN.md §1.7, §2.7, M2
//! phase 6), ported from the patched bundle (`web/dist/pine-runtime.js`,
//! the `ta` factories `RW` … `dY` and their helpers `wr`, `ux`, `td`, `Os`,
//! `VS`, `ub`, `jS`): each keeps the state of its call site in the running
//! frame, with the bundle's bar protocol (a new bar commits the previous
//! bar's tentative state, a second call on the same bar recomputes from the
//! committed one), its summation orders and its JavaScript coercions.
//!
//! The JavaScript helpers the bundle relies on are reproduced exactly:
//! `Math.max`/`Math.min` with NaN, the double-double prefix sums of the
//! windows (never rebased), typed-array reads past the end (`undefined`,
//! NaN in arithmetic), `null + x`.
//!
//! The negated comparisons (`!(n >= 1.0)`) are the bundle's own: they are
//! true for NaN.
#![allow(clippy::neg_cmp_op_on_partial_ord)]

use std::cell::Cell;
use std::rc::Rc;

use pine_num::js::{math_max, math_min, number_to_string};
use pine_num::numbers::pine_sum_residual;
use pine_vm::object::{ElemKind, PineArray};
use pine_vm::ops::{self, BinOp};
use pine_vm::ta::{Lasting, TaCall, TaFn, TaSeries, Trail};
use pine_vm::{BuiltinSeries, RunError, Value};

use crate::Ty;

// ---------------------------------------------------------------------------
// The catalogue.

/// What an argument accepts (anything else is refused by the compiler).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A numeric series (int, float, na).
    Series,
    /// A numeric or bool series (`ta.change`).
    SeriesOrBool,
    /// A condition (bool).
    Bool,
    /// A number: a length, an offset, a multiplier.
    Number,
    /// A string (`timeframe.change`).
    Text,
    /// A number, a bool, a string or a colour (`ta.valuewhen`'s source).
    Any,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Returns {
    Float,
    Bool,
    Int,
    /// The type of argument `n` (`ta.change(bool)`, `ta.valuewhen`), as the
    /// type checker gives it.
    Arg(usize),
    /// An array of floats (`ta.pivot_point_levels`).
    Levels,
    /// A tuple of floats (`[[a, b, c]]`): only in a tuple declaration.
    Tuple(usize),
}

/// How the compiler binds and checks a call.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    Plain,
    /// `ta.change`, `ta.mom`, `ta.roc` (the `G_` wrapper, `validateMomentum`).
    Momentum,
    /// `ta.highest(length)` is `ta.highest(high, length)` (`lowest`: low).
    Extreme(BuiltinSeries),
    /// `ta.pivothigh(left, right)` is `ta.pivothigh(high, left, right)`.
    Pivot(BuiltinSeries),
    /// `fixnan(source)`: a `$.param` argument, in place, key `fixnan#N`.
    Fixnan,
}

pub struct TaDef {
    pub name: &'static str,
    pub params: &'static [&'static str],
    pub kinds: &'static [Kind],
    pub min_args: usize,
    pub returns: Returns,
    pub f: TaFn,
    /// The arguments whose history the built-in reads (a first-call
    /// backfill, a series walk): their stores keep every value.
    pub history: &'static [usize],
    pub shape: Shape,
    /// A built-in variable (`ta.tr`, `ta.obv`): written without parentheses
    /// it is `ta.tr()`, in place; `Some(true)` when its state is shared by
    /// every call path (a literal key, §4 T27).
    pub getter: Option<bool>,
    /// The site appends its source frame (`stockFramedTAOperation`).
    pub framed: bool,
}

macro_rules! ta {
    ($name:literal, [$($p:literal : $k:ident),*], $min:expr, $ret:expr, $f:path, $hist:expr, $shape:expr) => {
        TaDef {
            name: $name,
            params: &[$($p),*],
            kinds: &[$(Kind::$k),*],
            min_args: $min,
            returns: $ret,
            f: $f,
            history: $hist,
            shape: $shape,
            getter: None,
            framed: false,
        }
    };
}

static DEFS: &[TaDef] = &[
    TaDef {
        framed: true,
        ..ta!("ta.pivot_point_levels", ["type": Text, "anchor": Bool, "developing": Bool], 2, Returns::Levels, pivot_point_levels, &[], Shape::Plain)
    },
    // `math.random(min, max, seed, "_taN")`: a generator per site.
    ta!("math.random", ["min": Number, "max": Number, "seed": Number], 0, Returns::Float, random, &[], Shape::Plain),
    // `const temp_N = timeframe.change(p1, "_taN")`: the same sites.
    ta!("timeframe.change", ["timeframe": Text], 1, Returns::Bool, crate::clock::change, &[], Shape::Plain),
    ta!("ta.sma", ["source": Series, "length": Number], 2, Returns::Float, sma, &[], Shape::Plain),
    ta!("ta.ema", ["source": Series, "length": Number], 2, Returns::Float, ema, &[], Shape::Plain),
    ta!("ta.rma", ["source": Series, "length": Number], 2, Returns::Float, rma, &[], Shape::Plain),
    ta!("ta.wma", ["source": Series, "length": Number], 2, Returns::Float, wma, &[0], Shape::Plain),
    TaDef {
        framed: true,
        // A number even for a bool source (§4 T37); the type checker's
        // `?:` test types it float (phase-6 fuzzer `seed 6` script 14).
        ..ta!("ta.change", ["source": SeriesOrBool, "length": Number], 1, Returns::Float, change, &[], Shape::Momentum)
    },
    TaDef {
        framed: true,
        ..ta!("ta.mom", ["source": Series, "length": Number], 2, Returns::Float, mom, &[], Shape::Momentum)
    },
    TaDef {
        framed: true,
        ..ta!("ta.roc", ["source": Series, "length": Number], 2, Returns::Float, roc, &[0], Shape::Momentum)
    },
    ta!("ta.crossover", ["source1": Series, "source2": Series], 2, Returns::Bool, crossover, &[0, 1], Shape::Plain),
    ta!("ta.crossunder", ["source1": Series, "source2": Series], 2, Returns::Bool, crossunder, &[0, 1], Shape::Plain),
    ta!("ta.cross", ["source1": Series, "source2": Series], 2, Returns::Bool, cross, &[0, 1], Shape::Plain),
    ta!("ta.highest", ["source": Series, "length": Number], 1, Returns::Float, highest, &[], Shape::Extreme(BuiltinSeries::High)),
    ta!("ta.lowest", ["source": Series, "length": Number], 1, Returns::Float, lowest, &[], Shape::Extreme(BuiltinSeries::Low)),
    ta!("ta.highestbars", ["source": Series, "length": Number], 1, Returns::Int, highestbars, &[], Shape::Extreme(BuiltinSeries::High)),
    ta!("ta.lowestbars", ["source": Series, "length": Number], 1, Returns::Int, lowestbars, &[], Shape::Extreme(BuiltinSeries::Low)),
    ta!("ta.stdev", ["source": Series, "length": Number, "biased": Bool], 2, Returns::Float, stdev, &[], Shape::Plain),
    ta!("ta.variance", ["source": Series, "length": Number, "biased": Bool], 2, Returns::Float, variance, &[], Shape::Plain),
    ta!("ta.dev", ["source": Series, "length": Number], 2, Returns::Float, dev, &[0], Shape::Plain),
    ta!("ta.valuewhen", ["condition": Bool, "source": Any, "occurrence": Number], 3, Returns::Arg(1), valuewhen, &[], Shape::Plain),
    ta!("ta.barssince", ["condition": Bool], 1, Returns::Int, barssince, &[], Shape::Plain),
    ta!("ta.cum", ["source": Series], 1, Returns::Float, cum, &[], Shape::Plain),
    ta!("ta.rsi", ["source": Series, "length": Number], 2, Returns::Float, rsi, &[], Shape::Plain),
    TaDef {
        getter: Some(false),
        ..ta!("ta.tr", ["handle_na": Bool], 0, Returns::Float, tr, &[], Shape::Plain)
    },
    ta!("ta.atr", ["length": Number], 1, Returns::Float, atr, &[], Shape::Plain),
    ta!("ta.rising", ["source": Series, "length": Number], 2, Returns::Bool, rising, &[0], Shape::Plain),
    ta!("ta.falling", ["source": Series, "length": Number], 2, Returns::Bool, falling, &[0], Shape::Plain),
    ta!("fixnan", ["source": Series], 1, Returns::Arg(0), fixnan, &[], Shape::Fixnan),
    ta!("ta.vwma", ["source": Series, "length": Number], 2, Returns::Float, vwma, &[], Shape::Plain),
    ta!("ta.swma", ["source": Series], 1, Returns::Float, swma, &[0], Shape::Plain),
    ta!("ta.hma", ["source": Series, "length": Number], 2, Returns::Float, hma, &[0], Shape::Plain),
    ta!("ta.alma", ["series": Series, "length": Number, "offset": Number, "sigma": Number, "floor": Bool], 4, Returns::Float, alma, &[0], Shape::Plain),
    ta!("ta.linreg", ["source": Series, "length": Number, "offset": Number], 3, Returns::Float, linreg, &[0], Shape::Plain),
    ta!("ta.macd", ["source": Series, "fastlen": Number, "slowlen": Number, "siglen": Number], 4, Returns::Tuple(3), macd, &[], Shape::Plain),
    ta!("ta.bb", ["series": Series, "length": Number, "mult": Number], 3, Returns::Tuple(3), bb, &[], Shape::Plain),
    ta!("ta.bbw", ["series": Series, "length": Number, "mult": Number], 3, Returns::Float, bbw, &[], Shape::Plain),
    ta!("ta.kc", ["series": Series, "length": Number, "mult": Number, "useTrueRange": Bool], 3, Returns::Tuple(3), kc, &[], Shape::Plain),
    ta!("ta.kcw", ["series": Series, "length": Number, "mult": Number, "useTrueRange": Bool], 3, Returns::Float, kcw, &[], Shape::Plain),
    ta!("ta.stoch", ["source": Series, "high": Series, "low": Series, "length": Number], 4, Returns::Float, stoch, &[], Shape::Plain),
    ta!("ta.cci", ["source": Series, "length": Number], 2, Returns::Float, cci, &[0], Shape::Plain),
    ta!("ta.mfi", ["series": Series, "length": Number], 2, Returns::Float, mfi, &[], Shape::Plain),
    TaDef {
        getter: Some(true),
        ..ta!("ta.obv", [], 0, Returns::Float, obv, &[], Shape::Plain)
    },
    ta!("ta.supertrend", ["factor": Number, "atrPeriod": Number], 2, Returns::Tuple(2), supertrend, &[], Shape::Plain),
    ta!("ta.dmi", ["diLength": Number, "adxSmoothing": Number], 2, Returns::Tuple(3), dmi, &[], Shape::Plain),
    ta!("ta.sar", ["start": Number, "inc": Number, "max": Number], 3, Returns::Float, sar, &[], Shape::Plain),
    ta!("ta.pivothigh", ["source": Series, "leftbars": Number, "rightbars": Number], 2, Returns::Float, pivothigh, &[], Shape::Pivot(BuiltinSeries::High)),
    ta!("ta.pivotlow", ["source": Series, "leftbars": Number, "rightbars": Number], 2, Returns::Float, pivotlow, &[], Shape::Pivot(BuiltinSeries::Low)),
    TaDef {
        framed: true,
        ..ta!("ta.percentrank", ["source": Series, "length": Number], 2, Returns::Float, percentrank, &[0], Shape::Plain)
    },
    ta!("ta.median", ["source": Series, "length": Number], 2, Returns::Float, median, &[], Shape::Plain),
    TaDef {
        framed: true,
        ..ta!("ta.range", ["source": Series, "length": Number], 2, Returns::Float, range, &[], Shape::Plain)
    },
    ta!("ta.correlation", ["source1": Series, "source2": Series, "length": Number], 3, Returns::Float, correlation, &[], Shape::Plain),
    ta!("ta.cog", ["source": Series, "length": Number], 2, Returns::Float, cog, &[0], Shape::Plain),
    ta!("ta.tsi", ["source": Series, "short_length": Number, "long_length": Number], 3, Returns::Float, tsi, &[], Shape::Plain),
    ta!("ta.wpr", ["length": Number], 1, Returns::Float, wpr, &[], Shape::Plain),
    ta!("ta.mode", ["source": Series, "length": Number], 2, Returns::Float, mode, &[], Shape::Plain),
    ta!("math.sum", ["source": Series, "length": Number], 2, Returns::Float, math_sum, &[0], Shape::Plain),
    ta!("ta.rci", ["source": Series, "length": Number], 2, Returns::Float, rci, &[0], Shape::Plain),
    TaDef {
        framed: true,
        ..ta!("ta.percentile_linear_interpolation", ["source": Series, "length": Number, "percentage": Number], 3, Returns::Float, percentile_linear, &[0], Shape::Plain)
    },
    TaDef {
        framed: true,
        ..ta!("ta.percentile_nearest_rank", ["source": Series, "length": Number, "percentage": Number], 3, Returns::Float, percentile_nearest, &[0], Shape::Plain)
    },
    ta!("ta.cmo", ["series": Series, "length": Number], 2, Returns::Float, cmo, &[], Shape::Plain),
    ta!("ta.max", ["source": Series], 1, Returns::Float, ta_max, &[], Shape::Plain),
    ta!("ta.min", ["source": Series], 1, Returns::Float, ta_min, &[], Shape::Plain),
    TaDef {
        getter: Some(false),
        ..ta!("ta.iii", [], 0, Returns::Float, iii, &[], Shape::Plain)
    },
    TaDef {
        getter: Some(false),
        ..ta!("ta.wvad", [], 0, Returns::Float, wvad, &[], Shape::Plain)
    },
    TaDef {
        getter: Some(true),
        ..ta!(
            "ta.accdist",
            [],
            0,
            Returns::Float,
            accdist,
            &[],
            Shape::Plain
        )
    },
    TaDef {
        getter: Some(true),
        ..ta!("ta.nvi", [], 0, Returns::Float, nvi, &[], Shape::Plain)
    },
    TaDef {
        getter: Some(true),
        ..ta!("ta.pvi", [], 0, Returns::Float, pvi, &[], Shape::Plain)
    },
    TaDef {
        getter: Some(true),
        ..ta!("ta.pvt", [], 0, Returns::Float, pvt, &[], Shape::Plain)
    },
    TaDef {
        getter: Some(true),
        ..ta!("ta.wad", [], 0, Returns::Float, wad, &[], Shape::Plain)
    },
    TaDef {
        getter: Some(true),
        ..ta!("ta.vwap", ["source": Series, "anchor": Bool, "stdev_mult": Number], 1, Returns::Float, vwap, &[], Shape::Plain)
    },
];

/// The stateful built-in of this name.
pub fn function(name: &str) -> Option<&'static TaDef> {
    DEFS.iter().find(|d| d.name == name)
}

impl TaDef {
    /// The static type of a call's value given its arguments' types.
    pub fn result_type(&self, args: &[Ty]) -> Ty {
        match self.returns {
            Returns::Float => Ty::Float,
            Returns::Bool => Ty::Bool,
            Returns::Int => Ty::Int,
            Returns::Arg(i) => match args.get(i) {
                Some(Ty::Na) | None => Ty::Float,
                Some(t) => *t,
            },
            Returns::Levels => Ty::Array(crate::Elem::Float),
            Returns::Tuple(_) => Ty::Unknown,
        }
    }
}

// ---------------------------------------------------------------------------
// JavaScript helpers.

/// A typed array or array read `a[i]` used as a number: `undefined` (NaN)
/// for an index that is not an integer in range.
fn at(a: &[f64], i: f64) -> f64 {
    if i >= 0.0 && i.fract() == 0.0 && (i as usize) < a.len() {
        a[i as usize]
    } else {
        f64::NAN
    }
}

fn max2(a: f64, b: f64) -> f64 {
    math_max([a, b])
}

fn min2(a: f64, b: f64) -> f64 {
    math_min([a, b])
}

/// `x == null ? NaN : Number(x)` (`Os.push`).
fn number(v: &Value) -> f64 {
    match v {
        Value::Undef | Value::Null => f64::NAN,
        v => v.to_number(),
    }
}

/// `Number.isFinite(x)`: no coercion.
fn finite(v: &Value) -> Option<f64> {
    match v {
        Value::Num(n) if n.is_finite() => Some(*n),
        _ => None,
    }
}

/// `isNaN(x)` (with coercion).
fn is_nan(v: &Value) -> bool {
    v.to_number().is_nan()
}

/// `ci`: `x == null || Number.isNaN(x)`.
fn missing(v: &Value) -> bool {
    v.is_missing()
}

fn lt(a: &Value, b: &Value) -> bool {
    ops::native_compare(BinOp::Lt, a, b)
}

fn gt(a: &Value, b: &Value) -> bool {
    ops::native_compare(BinOp::Gt, a, b)
}

fn le(a: &Value, b: &Value) -> bool {
    ops::native_compare(BinOp::Le, a, b)
}

fn ge(a: &Value, b: &Value) -> bool {
    ops::native_compare(BinOp::Ge, a, b)
}

/// Dekker's error of a product (`O6`).
fn two_prod_lo(t: f64, e: f64, r: f64) -> f64 {
    const SPLIT: f64 = 134217729.0;
    let mut n = SPLIT * t;
    let i = n - (n - t);
    let s = t - i;
    n = SPLIT * e;
    let a = n - (n - e);
    let o = e - a;
    i * a - r + i * o + s * a + s * o
}

/// The Neumaier sum of `Nu` / `addCompensated`.
#[derive(Default, Clone, Copy)]
struct Compensated {
    value: f64,
    error: f64,
}

impl Compensated {
    fn add(&mut self, e: f64) {
        let r = self.value;
        let n = r + e;
        self.error += if r.abs() >= e.abs() {
            r - n + e
        } else {
            e - n + r
        };
        self.value = n;
    }
}

/// `gp(values, sum, biased)` (`pineWindowVariance`): `values` newest first.
fn window_variance(values: &[f64], sum: f64, biased: bool) -> f64 {
    let mut n = Compensated::default();
    for &l in values {
        n.add(l * l);
    }
    let i = n.value + n.error;
    let s = values.len() as f64;
    let a = sum / s;
    let o = if biased {
        i / s - a * a
    } else {
        i / (s - 1.0) - sum * a / (s - 1.0)
    };
    max2(0.0, o)
}

// ---------------------------------------------------------------------------
// The states with a value of every bar in them, and those without.

/// The parts that have one.
macro_rules! lasting {
    ($($state:ident: $($part:ident)+;)+) => {
        $(impl Lasting for $state {
            fn take_over(&mut self, gone: &mut $state) {
                $(self.$part.take_over(&mut gone.$part);)+
            }
        })+
    };
}

lasting! {
    Window: h bars;
    Carry: h;
    ValueWhen: values;
    Wma: carry;
    Dev: carry mean;
    Alma: carry;
    Linreg: carry;
    Stoch: high low;
    Cci: carry mean;
    Mfi: up down;
    Percentrank: carry;
    Correlation: x y xy xx yy;
    Cog: carry sum;
    ModeWindow: w;
    Percentile: carry;
    Cmo: up down;
}

impl Lasting for Hma {
    fn take_over(&mut self, gone: &mut Hma) {
        for (own, gone) in [
            (&mut self.wma1, &mut gone.wma1),
            (&mut self.wma2, &mut gone.wma2),
        ] {
            if let (Some(own), Some(gone)) = (own, gone) {
                own.take_over(gone);
            }
        }
    }
}

macro_rules! short {
    ($($state:ident)+) => { $(impl Lasting for $state {})+ };
}

short! {
    Average Count Rsi Fixnan CarryRing Macd Keltner Sar Tsi Vwap Rci Pivots
}

impl<T: Clone> Lasting for Shared<T> {}

impl<T> Lasting for Stepped<T> {}

// ---------------------------------------------------------------------------
// The history of a window (`td`): values, NaN prefix counts and
// double-double prefix sums from the first push (never rebased, §4 T32).
// The oldest values are left out as the bundle leaves them out
// (`compact`): 5,000 stay at least, and twice the longest window. A place
// is counted from the first one there is.

#[derive(Debug, Clone)]
struct Hist {
    v: Trail<f64>,
    /// Nothing of a window (`counts`), whose values are all finite.
    nan: Trail<i32>,
    counts: bool,
    ph: Trail<f64>,
    pl: Trail<f64>,
    qh: Trail<f64>,
    ql: Trail<f64>,
    level: u8,
    /// How many stay at least.
    keep: f64,
    /// The size of the bundle's buffer, which says when it leaves some out.
    room: usize,
}

impl Lasting for Hist {
    fn take_over(&mut self, gone: &mut Hist) {
        (self.keep, self.room) = (gone.keep, gone.room);
        self.v.take_over(&mut gone.v);
        self.nan.take_over(&mut gone.nan);
        self.ph.take_over(&mut gone.ph);
        self.pl.take_over(&mut gone.pl);
        self.qh.take_over(&mut gone.qh);
        self.ql.take_over(&mut gone.ql);
    }
}

impl Hist {
    fn new(level: u8) -> Hist {
        let sums = |of: u8| Trail::from(if level >= of { vec![0.0] } else { Vec::new() });
        Hist {
            v: Trail::from(Vec::new()),
            nan: Trail::from(vec![0]),
            counts: true,
            ph: sums(1),
            pl: sums(1),
            qh: sums(2),
            ql: sums(2),
            level,
            keep: 5000.0,
            room: 64,
        }
    }

    /// `keepFor`: a window of so many is asked for.
    fn keep_for(&mut self, length: f64) {
        if 2.0 * length > self.keep {
            self.keep = 2.0 * length;
        }
    }

    /// `compact`, ahead of a new bar's value.
    fn compact(&mut self) {
        let old = self.size() as f64 - self.keep;
        if !(old > 0.0) || (self.size() as f64) < self.room as f64 * 0.75 {
            return;
        }
        let old = old as usize;
        self.v.leave_out(old);
        if self.counts {
            self.nan.leave_out(old);
        }
        if self.level >= 1 {
            self.ph.leave_out(old);
            self.pl.leave_out(old);
        }
        if self.level >= 2 {
            self.qh.leave_out(old);
            self.ql.leave_out(old);
        }
    }

    /// How many there have been.
    fn count(&self) -> usize {
        self.v.base() + self.v.len()
    }

    /// The value of a place counted from the very first one.
    fn of(&self, place: usize) -> f64 {
        let place = place.checked_sub(self.v.base());
        place.and_then(|i| self.v.get(i)).map_or(f64::NAN, |v| *v)
    }

    fn size(&self) -> usize {
        self.v.len()
    }

    fn end(&self) -> usize {
        self.v.len()
    }

    fn push(&mut self, e: f64) {
        let r = self.v.len();
        if r >= self.room {
            self.room *= 2;
        }
        self.v.push(e);
        let n = e.is_nan();
        if self.counts {
            let nans = self.nan[r] + i32::from(n);
            self.nan.push(nans);
        }
        let i = if n { 0.0 } else { e };
        if self.level >= 1 {
            let s = self.ph[r];
            let a = s + i;
            let o = a - s;
            let l = s - (a - o) + (i - o) + self.pl[r];
            let c = a + l;
            self.ph.push(c);
            self.pl.push(l - (c - a));
        }
        if self.level >= 2 {
            let s = (self.count() - 1) as f64;
            let a = s * i;
            let o = two_prod_lo(s, i, a);
            let l = self.qh[r];
            let c = l + a;
            let u = c - l;
            let h = l - (c - u) + (a - u) + o + self.ql[r];
            let p = c + h;
            self.qh.push(p);
            self.ql.push(h - (p - c));
        }
    }

    fn truncate(&mut self, end: usize) {
        self.v.truncate(end);
        if self.counts {
            self.nan.truncate(end + 1);
        }
        if self.level >= 1 {
            self.ph.truncate(end + 1);
            self.pl.truncate(end + 1);
        }
        if self.level >= 2 {
            self.qh.truncate(end + 1);
            self.ql.truncate(end + 1);
        }
    }

    /// `at(e)`: `e` back from the newest; NaN before the first value (and
    /// `undefined` for a fractional `e`).
    fn at(&self, e: f64) -> f64 {
        let r = self.end() as f64 - 1.0 - e;
        if r >= 0.0 {
            at(&self.v, r)
        } else {
            f64::NAN
        }
    }

    /// `view(e)`: the newest `e` values, oldest first (`subarray` truncates
    /// its bounds).
    fn view(&self, e: f64) -> &[f64] {
        let r = self.end() as f64;
        let begin = (r - e).trunc().clamp(0.0, r) as usize;
        &self.v[begin..]
    }

    /// `nas(e)`: NaN values among the newest `e`.
    fn nas(&self, e: f64) -> f64 {
        let r = self.end() as f64;
        let a = self.nan[self.end()] as f64;
        let b = at_i32(&self.nan, r - e);
        a - b
    }

    fn diff(&self, high: &[f64], low: &[f64], n: f64) -> (f64, f64) {
        let i = self.end() as f64;
        let s = at(high, i);
        let a = -at(high, i - n);
        let o = s + a;
        let l = o - s;
        let c = s - (o - l) + (a - l) + (at(low, i) - at(low, i - n));
        let u = o + c;
        (u, c - (u - o))
    }

    /// The window sum of the newest `n` values.
    fn sum(&self, n: f64) -> f64 {
        let (r, e) = self.diff(&self.ph, &self.pl, n);
        r + e
    }

    /// The weighted window sum (`wsum`): weights 1 (oldest) to `n`.
    fn wsum(&self, e: f64) -> f64 {
        let (r, n) = self.diff(&self.qh, &self.ql, e);
        let (i, s) = self.diff(&self.ph, &self.pl, e);
        let a = self.count() as f64 - e - 1.0;
        let o = a * i;
        let l = two_prod_lo(a, i, o) + a * s;
        let c = -o;
        let u = r + c;
        let h = u - r;
        let p = r - (u - h) + (c - h) + (n - l);
        u + p
    }
}

fn at_i32(a: &[i32], i: f64) -> f64 {
    if i >= 0.0 && i.fract() == 0.0 && (i as usize) < a.len() {
        f64::from(a[i as usize])
    } else {
        f64::NAN
    }
}

// ---------------------------------------------------------------------------
// `wr` / `ux`: the window of finite values a site pushed (no first-call
// backfill in the site's build, §4 T30).

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum WindowKind {
    Values,
    Extremes,
}

#[derive(Debug, Clone)]
struct Window {
    h: Hist,
    /// The bar of each value (`extremes`).
    bars: Trail<f64>,
    last_idx: i64,
    saved_end: usize,
    kind: WindowKind,
    length: f64,
    sum: f64,
}

impl Window {
    fn new(kind: WindowKind) -> Window {
        // Of extremes nobody asks for a sum.
        let mut h = Hist::new(u8::from(kind == WindowKind::Values));
        (h.nan, h.counts) = (Trail::from(Vec::new()), false);
        Window {
            h,
            bars: Trail::from(Vec::new()),
            last_idx: -1,
            saved_end: 0,
            kind,
            length: 0.0,
            sum: f64::NAN,
        }
    }

    /// `wr(t, key, source, n, kind, value, mode)`: pushes this call's value
    /// (`value`, else the source's current value) when finite; `true` when
    /// the window is ready (`o` returned).
    fn step(&mut self, idx: usize, c: &Value, n: f64, bars_mode: bool) -> bool {
        if !(n >= 1.0) {
            return false;
        }
        self.h.keep_for(n);
        if idx as i64 != self.last_idx {
            let before = self.h.v.base();
            if self.last_idx >= 0 {
                self.h.compact();
            }
            if self.kind == WindowKind::Extremes {
                self.bars.leave_out(self.h.v.base() - before);
            }
            self.saved_end = self.h.end();
            self.last_idx = idx as i64;
        } else {
            self.h.truncate(self.saved_end);
            if self.kind == WindowKind::Extremes {
                self.bars.truncate(self.saved_end);
            }
        }
        if let Some(c) = finite(c) {
            self.h.push(c);
            if self.kind == WindowKind::Extremes {
                self.bars.push(idx as f64);
            }
        }
        let size = self.h.size() as f64;
        let u = if bars_mode {
            if (idx as f64) < n - 1.0 || size == 0.0 {
                return false;
            }
            min2(n, size)
        } else {
            if size < n {
                return false;
            }
            n
        };
        self.length = u;
        if self.kind == WindowKind::Values {
            self.sum = self.h.sum(u);
        }
        true
    }

    /// The index of the window's extreme (`dm.find`): the newest one among
    /// equal values, over the values at indices `>= end - length`.
    fn extreme(&self, max: bool) -> Option<usize> {
        let end = self.h.end() as f64;
        let start = (end - self.length).max(0.0).ceil() as usize;
        let mut best: Option<usize> = None;
        for i in start..self.h.end() {
            let v = self.h.v[i];
            match best {
                None => best = Some(i),
                Some(b) => {
                    let w = self.h.v[b];
                    if (max && v >= w) || (!max && v <= w) {
                        best = Some(i);
                    }
                }
            }
        }
        best
    }

    /// `values()`: the newest `length` values, newest first; a fractional
    /// length cannot be an array's length.
    fn values(&self) -> Result<Vec<f64>, RunError> {
        let e = self.length;
        if e.fract() != 0.0 || e < 0.0 {
            return Err(RunError::new("Invalid array length"));
        }
        let view = self.h.view(e);
        let mut out: Vec<f64> = view.iter().rev().copied().collect();
        // `r.length = e` past the view (cannot happen: the window is full).
        out.resize(e as usize, f64::NAN);
        Ok(out)
    }
}

// ---------------------------------------------------------------------------
// `Os`: the history of a site's values on every bar since its first call,
// the bars it skipped filled with its last value (`CarryHistory`).

#[derive(Debug, Clone)]
struct Carry {
    h: Hist,
    last_idx: i64,
    saved_end: usize,
    new_bar: bool,
    /// `uY`: a non-finite value is replaced by the last one (`ta.wma`).
    fill: bool,
    backfill: bool,
}

impl Carry {
    fn new(level: u8, fill: bool) -> Carry {
        Carry {
            h: Hist::new(level),
            last_idx: -1,
            saved_end: 0,
            new_bar: false,
            fill,
            backfill: true,
        }
    }

    fn write(&mut self, e: f64) {
        let e = if self.fill {
            let previous = if self.h.size() > 0 {
                self.h.at(0.0)
            } else {
                f64::NAN
            };
            if e.is_finite() {
                e
            } else {
                previous
            }
        } else {
            e
        };
        self.h.push(e);
    }

    /// `push(idx, value, length, series)`.
    fn push(&mut self, idx: usize, value: &Value, r: f64, series: Option<&TaSeries<'_>>) {
        self.visit(idx, r, series);
        self.write(number(value));
    }

    fn visit(&mut self, e: usize, r: f64, n: Option<&TaSeries<'_>>) {
        let ef = e as f64;
        self.h.keep_for(r + 1.0);
        if e as i64 != self.last_idx {
            self.new_bar = true;
            let keep = max2(5000.0, 2.0 * (r + 1.0));
            if self.last_idx < 0 {
                if let (true, Some(n)) = (self.backfill, n) {
                    let mut s = max2(0.0, ef - keep);
                    while s < ef {
                        let a = n.get(ef - s);
                        self.write(number(&a));
                        s += 1.0;
                    }
                }
            } else {
                self.h.compact();
                let s = min2(ef - self.last_idx as f64 - 1.0, keep);
                if self.h.size() > 0 {
                    let mut a = 0.0;
                    while a < s {
                        let last = self.h.at(0.0);
                        self.h.push(last);
                        a += 1.0;
                    }
                }
            }
            self.saved_end = self.h.end();
            self.last_idx = e as i64;
        } else {
            self.new_bar = false;
            self.h.truncate(self.saved_end);
        }
    }
}

// ---------------------------------------------------------------------------
// Errors.

/// The `G_` wrapper of `ta.change`, `ta.mom`, `ta.roc` (v6): the length must
/// be a number above 0 and at most 5000.
fn momentum_length(call: &TaCall<'_>, name: &str, written: bool) -> Result<(), RunError> {
    let l = if written {
        call.value(1)
    } else {
        Value::Num(1.0)
    };
    // `l == null || Number.isNaN(l)`.
    let na = missing(&l);
    let frame = call.site.frame.as_ref();
    let operation = format!("ta.{name}");
    let text = |v: &Value| match v {
        Value::Num(n) => number_to_string(*n),
        other => other.to_js_string().as_str().to_string(),
    };
    if na || le(&l, &Value::Num(0.0)) {
        let quoted = if name == "change" {
            "''change''".to_string()
        } else {
            format!("'{name}'")
        };
        let message = format!(
            "Invalid value of the 'length' argument{} in the {quoted} function. It must {}",
            if na {
                String::new()
            } else {
                format!(" ({})", text(&l))
            },
            if na { "not be na" } else { "be > 0." }
        );
        return Err(RunError::builtin(
            call.idx,
            if na { "RE10003" } else { "RE10001" },
            &message,
            &operation,
            frame,
        ));
    }
    if gt(&l, &Value::Num(5000.0)) {
        // `directPrice`: `ta.roc` of a price written as is (`_stockRocPrice`).
        let what = match name {
            "change" => "'change'",
            "mom" => "'mom'->'change'",
            _ if &*call.site.id == "price" => "roc",
            _ => "'roc'->'offset'",
        };
        return Err(RunError::builtin(
            call.idx,
            "RE10004",
            &format!(
                "The {what} function references too many historical candles ({}), the limit is 5000.",
                text(&l)
            ),
            &operation,
            frame,
        ));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// The built-ins.

fn len(call: &TaCall<'_>, i: usize) -> f64 {
    call.value(i).to_number()
}

/// Whether argument `i` is a number: `count === true` never holds, so an
/// average of a bool length has no first value of its own (§4 T165).
fn exact(call: &TaCall<'_>, i: usize) -> bool {
    matches!(call.value(i), Value::Num(_))
}

/// `ta.sma` (`YG`).
fn sma(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let c = call.value(0);
    let idx = call.idx;
    let w = call.state(|| Window::new(WindowKind::Values));
    Ok(Value::Num(if w.step(idx, &c, i, false) {
        w.sum / i
    } else {
        f64::NAN
    }))
}

/// The committed and tentative parts of `ta.ema` / `ta.rma` (`QW`, `zG`).
#[derive(Clone, Default)]
struct Average {
    last_idx: i64,
    prev: Option<f64>,
    prev_sum: f64,
    prev_count: f64,
    prev_residual: Option<f64>,
    cur: Option<f64>,
    cur_sum: f64,
    cur_count: f64,
    cur_residual: Option<f64>,
}

impl Average {
    fn new() -> Average {
        Average {
            last_idx: -1,
            ..Average::default()
        }
    }

    fn begin(&mut self, idx: usize, residual: bool) {
        if idx as i64 > self.last_idx {
            if self.last_idx >= 0 {
                self.prev = self.cur;
                if residual {
                    self.prev_residual = self.cur_residual;
                }
                self.prev_sum = self.cur_sum;
                self.prev_count = self.cur_count;
            }
            self.last_idx = idx as i64;
        }
    }
}

/// `ta.ema` (`QW`, `web/pine-window-build.ts:53-68`): a compensated seed,
/// then `prev + α (x - prev)`; a non-finite value is NaN, the state kept.
fn ema(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let exact = exact(call, 1);
    let o = call.value(0);
    let idx = call.idx;
    let a = call.state(Average::new);
    a.begin(idx, true);
    ema_step(a, &o, i, exact)
}

/// `exact`: whether the length is a number (`l === true` is never so).
fn ema_step(a: &mut Average, o: &Value, i: f64, exact: bool) -> Result<Value, RunError> {
    let Some(o) = finite(o) else {
        a.cur = a.prev;
        a.cur_sum = a.prev_sum;
        a.cur_count = a.prev_count;
        a.cur_residual = a.prev_residual;
        return Ok(Value::NA);
    };
    let mut l = a.prev_count;
    let mut c = a.prev_sum;
    if l < i {
        a.cur_residual = Some(a.prev_residual.unwrap_or(0.0) + pine_sum_residual(c, o, c + o));
        c += o;
        l += 1.0;
        a.cur_sum = c;
        a.cur_count = l;
        return Ok(Value::Num(if exact && l == i {
            let v = (c + a.cur_residual.unwrap_or(f64::NAN)) / i;
            a.cur = Some(v);
            v
        } else {
            f64::NAN
        }));
    }
    let h = 2.0 / (i + 1.0);
    // `null + h * (o - null)`: a missing average is 0.
    let u = a.prev.unwrap_or(0.0);
    let v = u + h * (o - u);
    a.cur = Some(v);
    Ok(Value::Num(v))
}

/// `ta.rma` (`zG`, `web/pine-math-build.ts:25`): a plain seed, then
/// `(prev (n - 1) + x) / n`.
fn rma(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let exact = exact(call, 1);
    let o = call.value(0);
    let idx = call.idx;
    let a = call.state(Average::new);
    a.begin(idx, false);
    let Some(o) = finite(&o) else {
        a.cur = a.prev;
        a.cur_sum = a.prev_sum;
        a.cur_count = a.prev_count;
        return Ok(Value::NA);
    };
    let mut l = a.prev_count;
    let mut c = a.prev_sum;
    if l < i {
        c += o;
        l += 1.0;
        a.cur_sum = c;
        a.cur_count = l;
        if exact && l == i {
            let p = c / i;
            a.cur = Some(p);
            return Ok(Value::Num(p));
        }
        return Ok(Value::NA);
    }
    let u = a.prev.unwrap_or(0.0);
    let h = (u * (i - 1.0) + o) / i;
    a.cur = Some(h);
    Ok(Value::Num(h))
}

#[derive(Clone)]
struct Wma {
    carry: Carry,
    saved_seen: f64,
    seen: f64,
    started: bool,
}

/// `ta.wma` (`hY`): the carried history with non-finite values replaced by
/// the last one and a first-call backfill from the source, its weighted
/// double-double window sum; `seen` counts the finite values.
fn wma(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 1);
    if !(s >= 1.0) {
        return Ok(Value::NA);
    }
    let idx = call.idx;
    let u = call.value(0);
    let source = call.args.first();
    let mut state = call
        .state
        .take()
        .and_then(|b| b.into_any().downcast::<Wma>().ok())
        .map(|b| *b)
        .unwrap_or_else(|| Wma {
            carry: Carry::new(2, true),
            saved_seen: 0.0,
            seen: 0.0,
            started: false,
        });
    let result = wma_step(&mut state, idx, &u, s, source);
    *call.state = Some(Box::new(state));
    Ok(Value::Num(result))
}

fn wma_step(o: &mut Wma, idx: usize, u: &Value, s: f64, c: Option<&TaSeries<'_>>) -> f64 {
    o.carry.push(idx, u, s, c);
    if o.started {
        if o.carry.new_bar {
            o.saved_seen = o.seen;
        } else {
            o.seen = o.saved_seen;
        }
    } else {
        o.started = true;
        let mut p = 1.0;
        while p <= idx as f64 && o.seen < s {
            if c.is_some_and(|c| finite(&c.get(p)).is_some()) {
                o.seen += 1.0;
            }
            p += 1.0;
        }
        o.saved_seen = o.seen;
    }
    let finite_u = finite(u).is_some();
    if finite_u {
        o.seen += 1.0;
    }
    if !finite_u {
        return f64::NAN;
    }
    let h = &o.carry.h;
    if o.seen < s || (h.size() as f64) < s || h.nas(s) > 0.0 {
        return f64::NAN;
    }
    h.wsum(s) / (s * (s + 1.0) / 2.0)
}

/// `ta.change` (`FW` behind `G_`): the carried history without backfill
/// (v6); the current value minus the value `length` calls back.
fn change(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let written = call.args.len() > 1;
    momentum_length(call, "change", written)?;
    let s = if written { len(call, 1) } else { 1.0 };
    Ok(change_value(call, s))
}

fn change_value(call: &mut TaCall<'_>, s: f64) -> Value {
    let c = call.value(0);
    let idx = call.idx;
    let o = call.state(|| Carry::new(0, false));
    o.push(idx, &c, s, None);
    Value::Num(if !(s >= 0.0) || o.h.size() as f64 <= s {
        f64::NAN
    } else {
        c.to_number() - o.h.at(s)
    })
}

/// `ta.mom` (`xG` behind `G_`): `ta.change` of the same site.
fn mom(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    momentum_length(call, "mom", true)?;
    let s = len(call, 1);
    Ok(change_value(call, s))
}

/// `ta.roc` (`HG` behind `G_`): the carried history with a first-call
/// backfill from the source (§4 T30).
fn roc(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    momentum_length(call, "roc", true)?;
    let s = len(call, 1);
    let c = call.value(0);
    let idx = call.idx;
    let source = call.args.first();
    let mut o = take_state(call.state, || Carry::new(0, false));
    o.push(idx, &c, s, source);
    let result = if !(s >= 0.0) || o.h.size() as f64 <= s {
        f64::NAN
    } else {
        let u = o.h.at(s);
        100.0 * (c.to_number() - u) / u
    };
    *call.state = Some(Box::new(o));
    Ok(Value::Num(result))
}

/// `pine-random`: Java's generator, one per site; the seed of the first
/// call. Without a seed the JavaScript engine draws from `Math.random()`.
fn random(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let or = |v: Value, d: f64| match v {
        Value::Undef => d,
        v => v.to_number(),
    };
    let (min, max) = (or(call.value(0), 0.0), or(call.value(1), 1.0));
    let seed = or(call.value(2), f64::NAN);
    if seed.is_nan() || seed == 0.0 || !seed.is_finite() || seed.abs() >= 1e30 {
        return Err(RunError::new(format!(
            "not supported yet: math.random() without a seed at {}:0",
            call.site.line
        )));
    }
    const MULTIPLIER: u64 = 0x5_DEEC_E66D;
    const MASK: u64 = (1 << 48) - 1;
    let scrambled = ((seed.trunc() as i128 as u64) ^ MULTIPLIER) & MASK;
    // It goes on where a bar is updated, too: its copies are one.
    let state = call.state(|| Rc::new(Cell::new(scrambled)));
    let next = |s: u64| s.wrapping_mul(MULTIPLIER).wrapping_add(0xB) & MASK;
    let first = next(state.get());
    let second = next(first);
    state.set(second);
    let drawn = ((first >> 22) * (1 << 27) + (second >> 21)) as f64 / (1u64 << 53) as f64;
    Ok(Value::Num(min + (max - min) * drawn))
}

#[derive(Clone, Copy)]
struct Period {
    open: f64,
    high: f64,
    low: f64,
    close: f64,
}

#[derive(Clone)]
struct Pivots {
    last: Option<usize>,
    before: (Option<Period>, Option<[f64; 11]>),
    current: (Option<Period>, Option<[f64; 11]>),
}

/// `H6`: the levels P, R1, S1, ..., R5, S5 of a finished period.
fn levels(kind: &str, p: Period, open: f64) -> [f64; 11] {
    let Period {
        high, low, close, ..
    } = p;
    let (e, r, n) = (high, low, close);
    let s = e - r;
    let a = (e + r + n) / 3.0;
    let x = f64::NAN;
    match kind {
        "Traditional" => [
            a,
            a * 2.0 - r,
            a * 2.0 - e,
            a + s,
            a - s,
            a * 2.0 + (e - 2.0 * r),
            a * 2.0 - (2.0 * e - r),
            a * 3.0 + (e - 3.0 * r),
            a * 3.0 - (3.0 * e - r),
            a * 4.0 + (e - 4.0 * r),
            a * 4.0 - (4.0 * e - r),
        ],
        "Fibonacci" => [
            a,
            a + 0.382 * s,
            a - 0.382 * s,
            a + 0.618 * s,
            a - 0.618 * s,
            a + s,
            a - s,
            x,
            x,
            x,
            x,
        ],
        "Woodie" => {
            let o = (e + r + 2.0 * open) / 4.0;
            let l = e + 2.0 * (o - r);
            let c = r - 2.0 * (e - o);
            [
                o,
                2.0 * o - r,
                2.0 * o - e,
                o + s,
                o - s,
                l,
                c,
                l + s,
                c - s,
                x,
                x,
            ]
        }
        "Classic" => [
            a,
            2.0 * a - r,
            2.0 * a - e,
            a + s,
            a - s,
            a + 2.0 * s,
            a - 2.0 * s,
            a + 3.0 * s,
            a - 3.0 * s,
            x,
            x,
        ],
        "DM" => {
            let o = if n < open {
                e + 2.0 * r + n
            } else if n > open {
                2.0 * e + r + n
            } else {
                e + r + 2.0 * n
            };
            [o / 4.0, o / 2.0 - r, o / 2.0 - e, x, x, x, x, x, x, x, x]
        }
        _ => {
            let o = e / r * n;
            [
                a,
                n + s * 1.1 / 12.0,
                n - s * 1.1 / 12.0,
                n + s * 1.1 / 6.0,
                n - s * 1.1 / 6.0,
                n + s * 1.1 / 4.0,
                n - s * 1.1 / 4.0,
                n + s * 1.1 / 2.0,
                n - s * 1.1 / 2.0,
                o,
                n - (o - n),
            ]
        }
    }
}

/// `ta.pivot_point_levels(type, anchor, developing)` (`OG`): the levels of
/// the period the last anchor ended, or of the one under way.
fn pivot_point_levels(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    const KINDS: &[&str] = &[
        "Traditional",
        "Fibonacci",
        "Woodie",
        "Classic",
        "DM",
        "Camarilla",
    ];
    let kind = call.value(0).to_js_string();
    let kind = kind.as_str();
    let anchor = matches!(call.value(1), Value::Bool(true));
    let developing = matches!(call.value(2), Value::Bool(true));
    let fail = |code: &str, message: &str| {
        Err(RunError::builtin(
            call.idx,
            code,
            message,
            "ta.pivot_point_levels",
            call.site.frame.as_ref(),
        ))
    };
    if !KINDS.contains(&kind) {
        return fail("RE10005", &format!("Invalid argument '{kind}' for 'type' in the 'ta.pivot_point_levels' function. Possible values: ['Camarilla', 'Traditional', 'DM', 'Classic', 'Fibonacci', 'Woodie']"));
    }
    if developing && kind == "Woodie" {
        return fail("RE10128", "The `developing` parameter of the `ta.pivot_point_levels()` cannot be `true` when `type` is \"Woodie\".");
    }
    let bar = Period {
        open: call.price(BuiltinSeries::Open, 0),
        high: call.price(BuiltinSeries::High, 0),
        low: call.price(BuiltinSeries::Low, 0),
        close: call.price(BuiltinSeries::Close, 0),
    };
    let idx = call.idx;
    let state = call.state(|| Pivots {
        last: None,
        before: (None, None),
        current: (None, None),
    });
    if state.last.is_none_or(|l| idx > l) {
        if state.last.is_some() {
            state.before = state.current;
        }
        state.last = Some(idx);
    }
    let (period, mut shown) = state.before;
    let period = match period {
        Some(p) if !anchor => Period {
            open: p.open,
            high: math_max([p.high, bar.high]),
            low: math_min([p.low, bar.low]),
            close: bar.close,
        },
        before => {
            if let Some(p) = before {
                let open = if kind == "Woodie" { bar.open } else { p.open };
                shown = Some(levels(kind, p, open));
            }
            bar
        }
    };
    state.current = (Some(period), shown);
    let out = if developing {
        levels(kind, period, period.open)
    } else {
        shown.unwrap_or([f64::NAN; 11])
    };
    let items = out.iter().map(|x| Value::Num(*x)).collect();
    Ok(PineArray::new(items, ElemKind::Float).into_value())
}

/// Takes a site's state out (to use it beside the arguments).
fn take_state<T: Clone + Lasting + 'static>(
    state: &mut pine_vm::ta::TaState,
    make: impl FnOnce() -> T,
) -> T {
    state
        .take()
        .and_then(|b| b.into_any().downcast::<T>().ok())
        .map(|b| *b)
        .unwrap_or_else(make)
}

// `VS`: the committed and tentative parts of the cross and trend
// built-ins; a second call on the same bar (and tick) switches the site to
// walking the source series for good (§4 T31).

#[derive(Clone)]
struct Shared<T: Clone> {
    last_idx: i64,
    shared: bool,
    prev: T,
    current: T,
    tick: i64,
}

#[derive(Clone)]
struct CrossPair {
    a: Value,
    b: Value,
    call_idx: i64,
}

impl Default for CrossPair {
    fn default() -> CrossPair {
        CrossPair {
            a: Value::NA,
            b: Value::NA,
            call_idx: -1,
        }
    }
}

#[derive(Clone)]
struct Trend {
    count: f64,
    call_idx: i64,
    value: Value,
}

impl Default for Trend {
    fn default() -> Trend {
        Trend {
            count: 0.0,
            call_idx: -1,
            value: Value::NA,
        }
    }
}

trait CallIdx {
    fn call_idx(&self) -> i64;
}

impl CallIdx for CrossPair {
    fn call_idx(&self) -> i64 {
        self.call_idx
    }
}

impl CallIdx for Trend {
    fn call_idx(&self) -> i64 {
        self.call_idx
    }
}

impl<T: Clone + Default + CallIdx> Shared<T> {
    fn new() -> Shared<T> {
        Shared {
            last_idx: -1,
            shared: false,
            prev: T::default(),
            current: T::default(),
            tick: -1,
        }
    }

    /// `VS(t, key, init)`: `true` while the site uses its own state.
    fn begin(&mut self, idx: usize, tick: i64) -> bool {
        if idx as i64 > self.last_idx {
            if self.last_idx >= 0 {
                self.prev = self.current.clone();
            }
            self.last_idx = idx as i64;
        } else if self.current.call_idx() == idx as i64 && self.tick == tick {
            self.shared = true;
        }
        self.tick = tick;
        !self.shared
    }
}

/// `ub`: the current pair and the previous valid one (`cross`: unequal).
fn cross_pair(call: &mut TaCall<'_>, distinct: bool) -> (Value, Value, Value, Value) {
    let r = &call.args[0];
    let n = &call.args[1];
    let s = r.current();
    let a = n.current();
    let idx = call.idx;
    let mut state = take_state(call.state, Shared::<CrossPair>::new);
    let own = state.begin(idx, call.tick);
    let (mut l, mut c) = (Value::NA, Value::NA);
    if own {
        if state.prev.call_idx >= 0 {
            l = state.prev.a.clone();
            c = state.prev.b.clone();
        }
    } else {
        for u in 1..=idx {
            let h = r.get(u as f64);
            let p = n.get(u as f64);
            if !missing(&h) && !missing(&p) && (!distinct || !h.strict_eq(&p)) {
                l = h;
                c = p;
                break;
            }
        }
    }
    if own {
        let valid = !missing(&s) && !missing(&a) && (!distinct || !s.strict_eq(&a));
        state.current = CrossPair {
            a: if valid { s.clone() } else { l.clone() },
            b: if valid { a.clone() } else { c.clone() },
            call_idx: idx as i64,
        };
    }
    *call.state = Some(Box::new(state));
    (s, a, l, c)
}

/// `ta.crossover` (`HW`): plain comparisons, no tolerance (§4 T34).
fn crossover(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let (i, s, a, o) = cross_pair(call, false);
    Ok(Value::Bool(
        !(missing(&i) || missing(&s)) && le(&a, &o) && gt(&i, &s),
    ))
}

/// `ta.crossunder` (`WW`).
fn crossunder(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let (i, s, a, o) = cross_pair(call, false);
    Ok(Value::Bool(
        !(missing(&i) || missing(&s)) && ge(&a, &o) && lt(&i, &s),
    ))
}

/// `ta.cross` (`zW`): the previous pair skips ties.
fn cross(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let (i, s, a, o) = cross_pair(call, true);
    if missing(&i) || missing(&s) || missing(&a) || missing(&o) {
        return Ok(Value::Bool(false));
    }
    let up = gt(&i, &s) && le(&a, &o);
    let down = lt(&i, &s) && ge(&a, &o);
    Ok(Value::Bool(up || down))
}

/// The source of `ta.highest(length)`: the first argument, or the chart's
/// series when only the length is written (the compiler passes it).
fn extreme_window(call: &mut TaCall<'_>) -> (bool, Window) {
    let i = len(call, 1);
    let c = call.value(0);
    let idx = call.idx;
    let mut w = take_state(call.state, || Window::new(WindowKind::Extremes));
    let ready = w.step(idx, &c, i, true);
    (ready, w)
}

/// `ta.highest` (`ZW`): warm-up by bar index (§4 T35).
fn highest(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    extreme_value(call, true)
}

/// `ta.lowest` (`cG`).
fn lowest(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    extreme_value(call, false)
}

fn extreme_value(call: &mut TaCall<'_>, max: bool) -> Result<Value, RunError> {
    let (ready, w) = extreme_window(call);
    let v = if ready {
        w.extreme(max).map_or(f64::NAN, |i| w.h.v[i])
    } else {
        f64::NAN
    };
    *call.state = Some(Box::new(w));
    Ok(Value::Num(v))
}

/// `ta.highestbars` (`tG` over `$S`): `-0` when the current bar wins.
fn highestbars(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    extreme_bars(call, true)
}

/// `ta.lowestbars` (`uG`).
fn lowestbars(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    extreme_bars(call, false)
}

fn extreme_bars(call: &mut TaCall<'_>, max: bool) -> Result<Value, RunError> {
    let i = len(call, 1);
    let idx = call.idx;
    let (ready, w) = extreme_window(call);
    let a = if ready {
        let bar = w.extreme(max).map_or(f64::NAN, |k| w.bars[k]);
        if bar == idx as f64 {
            -0.0
        } else {
            bar - idx as f64
        }
    } else {
        f64::NAN
    };
    *call.state = Some(Box::new(w));
    Ok(Value::Num(if (idx as f64) < i - 1.0 {
        f64::NAN
    } else {
        a
    }))
}

/// `ta.stdev` (`KG`): the window's compensated variance (`gp`).
fn stdev(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    Ok(Value::Num(moment(call)?.sqrt()))
}

/// `ta.variance` (`iY`).
fn variance(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    Ok(Value::Num(moment(call)?))
}

fn moment(call: &mut TaCall<'_>) -> Result<f64, RunError> {
    let s = len(call, 1);
    let biased = call.args.len() < 3 || call.value(2).truthy();
    let c = call.value(0);
    let idx = call.idx;
    let w = call.state(|| Window::new(WindowKind::Values));
    if !w.step(idx, &c, s, false) {
        return Ok(f64::NAN);
    }
    let values = w.values()?;
    Ok(window_variance(&values, w.sum, biased))
}

#[derive(Clone)]
struct Dev {
    carry: Carry,
    mean: Window,
}

/// `ta.dev` (`YW`): the mean of the window of finite values (no backfill),
/// the deviations over the carried history (backfilled, NaN kept).
fn dev(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 1);
    let c = call.value(0);
    let idx = call.idx;
    let source = call.args.first();
    let mut d = take_state(call.state, || Dev {
        carry: Carry::new(0, false),
        mean: Window::new(WindowKind::Values),
    });
    d.carry.push(idx, &c, s, source);
    let ready = d.mean.step(idx, &c, s, false);
    let result = if !ready || (d.carry.h.size() as f64) < s {
        f64::NAN
    } else {
        let u = d.mean.sum / s;
        let h = d.carry.h.view(s);
        let mut p = 0.0;
        let mut f = 0.0;
        while f < s {
            p += (at(h, s - 1.0 - f) - u).abs();
            f += 1.0;
        }
        p / s
    };
    *call.state = Some(Box::new(d));
    Ok(Value::Num(result))
}

#[derive(Clone)]
struct ValueWhen {
    last_idx: i64,
    values: Trail<Value>,
    pending: bool,
    pending_value: Value,
}

/// `ta.valuewhen` (`nY`): the previous call's value is committed on a new
/// bar; a fractional occurrence reads `undefined`.
fn valuewhen(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let idx = call.idx;
    let o = call.value(0);
    let l = call.value(1);
    let c = call.value(2);
    let a = call.state(|| ValueWhen {
        last_idx: -1,
        values: Trail::from(Vec::new()),
        pending: false,
        pending_value: Value::Undef,
    });
    if idx as i64 > a.last_idx {
        if a.pending {
            let v = a.pending_value.clone();
            a.values.push(v);
        }
        a.pending = false;
        a.last_idx = idx as i64;
    }
    a.pending = o.truthy();
    a.pending_value = l.clone();
    if is_nan(&c) || lt(&c, &Value::Num(0.0)) {
        return Ok(Value::NA);
    }
    let c = c.to_number();
    let length = a.values.len() as f64;
    let p = if a.pending {
        if c == 0.0 {
            return Ok(l);
        }
        length - c
    } else {
        length - 1.0 - c
    };
    if p < 0.0 {
        return Ok(Value::NA);
    }
    Ok(if p.fract() == 0.0 && (p as usize) < a.values.len() {
        a.values[p as usize].clone()
    } else {
        Value::Undef
    })
}

#[derive(Clone)]
struct Count {
    last_idx: i64,
    prev: f64,
    current: f64,
}

/// `ta.barssince` (`LW`, `web/pine-worker-build.ts:1056-1066`): per
/// execution of the call (§4 T35).
fn barssince(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let idx = call.idx;
    let s = call.value(0).truthy();
    let i = call.state(|| Count {
        last_idx: -1,
        prev: f64::NAN,
        current: f64::NAN,
    });
    if idx as i64 > i.last_idx {
        if i.last_idx >= 0 {
            i.prev = i.current;
        }
        i.last_idx = idx as i64;
    }
    i.current = if s { 0.0 } else { i.prev + 1.0 };
    Ok(Value::Num(i.current))
}

/// `ta.cum` (`GW`): a plain running sum; a non-finite value is NaN.
fn cum(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let idx = call.idx;
    let s = call.value(0);
    let i = call.state(|| Count {
        last_idx: -1,
        prev: 0.0,
        current: 0.0,
    });
    if idx as i64 > i.last_idx {
        if i.last_idx >= 0 {
            i.prev = i.current;
        }
        i.last_idx = idx as i64;
    }
    let Some(s) = finite(&s) else {
        i.current = i.prev;
        return Ok(Value::NA);
    };
    i.current = i.prev + s;
    Ok(Value::Num(i.current))
}

#[derive(Clone)]
struct Rsi {
    last_idx: i64,
    prev_value: Option<f64>,
    prev_gain: f64,
    prev_loss: f64,
    gains: Vec<f64>,
    losses: Vec<f64>,
    cur_value: Option<f64>,
    cur_gain: f64,
    cur_loss: f64,
    cur_init: Option<(f64, f64)>,
}

fn rsi_value(c: f64, u: f64) -> f64 {
    if u.abs() <= 1e-10 {
        100.0
    } else if c.abs() <= 1e-10 {
        0.0
    } else {
        100.0 - 100.0 / (1.0 + c / u)
    }
}

/// `ta.rsi` (`WG`, `web/pine-math-build.ts:30-31`).
fn rsi(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let idx = call.idx;
    let o = call.value(0);
    let a = call.state(|| Rsi {
        last_idx: -1,
        prev_value: None,
        prev_gain: 0.0,
        prev_loss: 0.0,
        gains: Vec::new(),
        losses: Vec::new(),
        cur_value: None,
        cur_gain: 0.0,
        cur_loss: 0.0,
        cur_init: None,
    });
    if idx as i64 > a.last_idx {
        if a.last_idx >= 0 {
            a.prev_value = a.cur_value;
            a.prev_gain = a.cur_gain;
            a.prev_loss = a.cur_loss;
            if let Some((g, l)) = a.cur_init {
                a.gains.push(g);
                a.losses.push(l);
            }
        }
        a.cur_init = None;
        a.last_idx = idx as i64;
    }
    if matches!(o, Value::Undef | Value::Null) || is_nan(&o) {
        a.cur_value = Some(f64::NAN);
        a.cur_init = None;
        a.cur_gain = a.prev_gain;
        a.cur_loss = a.prev_loss;
        return Ok(Value::NA);
    }
    let o = o.to_number();
    let l = match a.prev_value {
        Some(l) if !l.is_nan() => l,
        _ => {
            a.cur_value = Some(o);
            a.cur_init = None;
            a.cur_gain = a.prev_gain;
            a.cur_loss = a.prev_loss;
            return Ok(Value::NA);
        }
    };
    let (mut c, mut u) = (a.prev_gain, a.prev_loss);
    let h = o - l;
    let p = if h > 0.0 { h } else { 0.0 };
    let d = if h < 0.0 { -h } else { 0.0 };
    if (a.gains.len() as f64) < i {
        a.cur_init = Some((p, d));
        a.cur_value = Some(o);
        if a.gains.len() as f64 + 1.0 == i {
            c = (a.gains.iter().fold(0.0, |s, x| s + x) + p) / i;
            u = (a.losses.iter().fold(0.0, |s, x| s + x) + d) / i;
            a.cur_gain = c;
            a.cur_loss = u;
            return Ok(Value::Num(rsi_value(c, u)));
        }
        return Ok(Value::NA);
    }
    a.cur_init = None;
    c = (c * (i - 1.0) + p) / i;
    u = (u * (i - 1.0) + d) / i;
    a.cur_gain = c;
    a.cur_loss = u;
    a.cur_value = Some(o);
    Ok(Value::Num(rsi_value(c, u)))
}

/// `ta.tr(handle_na)` (`tY`, `web/pine-direction-build.ts:81`): `handle_na`
/// is `false` unless written (§4 T36).
fn tr(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let n = call.args.first().is_some_and(|a| a.current().truthy());
    let i = call.price(BuiltinSeries::High, 0);
    let s = call.price(BuiltinSeries::Low, 0);
    let a = call.price(BuiltinSeries::Close, 1);
    if a.is_nan() {
        return Ok(Value::Num(if n { i - s } else { f64::NAN }));
    }
    Ok(Value::Num(math_max([i - s, (i - a).abs(), (s - a).abs()])))
}

/// `ta.atr` (`MW`): `high - low` on the first bar, a plain seed, then RMA.
fn atr(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let n = len(call, 0);
    let idx = call.idx;
    let a = call.price(BuiltinSeries::High, 0);
    let o = call.price(BuiltinSeries::Low, 0);
    let l = call.price(BuiltinSeries::Close, 0);
    let c = if idx > 0 {
        Some(call.price(BuiltinSeries::Close, 1))
    } else {
        None
    };
    let s = call.state(Average::new);
    s.begin(idx, false);
    if a.is_nan() || o.is_nan() || l.is_nan() {
        return Ok(Value::NA);
    }
    let u = match c {
        Some(c) if !c.is_nan() => math_max([a - o, (a - c).abs(), (o - c).abs()]),
        _ => a - o,
    };
    let mut h = s.prev_count;
    let mut p = s.prev_sum;
    if h < n {
        p += u;
        h += 1.0;
        s.cur_sum = p;
        s.cur_count = h;
        if h == n {
            let g = p / n;
            s.cur = Some(g);
            return Ok(Value::Num(g));
        }
        return Ok(Value::NA);
    }
    let d = s.prev.unwrap_or(0.0);
    let f = (d * (n - 1.0) + u) / n;
    s.cur = Some(f);
    Ok(Value::Num(f))
}

/// `jS`: consecutive moves of the source, per execution of the call; the
/// series walk once the site is shared.
fn trend(call: &mut TaCall<'_>, up: bool) -> Result<Value, RunError> {
    let n = call.value(1);
    let r = &call.args[0];
    let idx = call.idx;
    let moved = |l: &Value, c: &Value| if up { gt(l, c) } else { lt(l, c) };
    let mut state = take_state(call.state, Shared::<Trend>::new);
    let own = state.begin(idx, call.tick);
    let o = if own {
        let l = r.current();
        let c = state.prev.value.clone();
        if missing(&l) || missing(&c) {
            state.prev.count
        } else if moved(&l, &c) {
            state.prev.count + 1.0
        } else {
            0.0
        }
    } else {
        let mut o = 0.0;
        let mut l = 0usize;
        while l < idx && lt(&Value::Num(o), &n) {
            let c = r.get(l as f64);
            let u = r.get(l as f64 + 1.0);
            if !(missing(&c) || missing(&u)) {
                if !moved(&c, &u) {
                    break;
                }
                o += 1.0;
            }
            l += 1;
        }
        o
    };
    if own {
        state.current = Trend {
            count: o,
            call_idx: idx as i64,
            value: r.current(),
        };
    }
    *call.state = Some(Box::new(state));
    Ok(Value::Bool(ge(&Value::Num(o), &n)))
}

/// `ta.rising` (`$G`).
fn rising(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    trend(call, true)
}

/// `ta.falling` (`XW`).
fn falling(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    trend(call, false)
}

#[derive(Clone)]
struct Fixnan {
    bar: i64,
    previous: Value,
    current: Value,
}

/// `fixnan(source)` (`pine-execution-build.ts:154-168`): only NaN is
/// replaced (not ±Infinity); the state commits on confirmed bars, every bar
/// of a static run (§4 T38).
fn fixnan(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let idx = call.idx;
    let i = call.value(0);
    let a = call.state(|| Fixnan {
        bar: -1,
        previous: Value::NA,
        current: Value::NA,
    });
    if idx as i64 != a.bar {
        a.previous = a.current.clone();
        a.bar = idx as i64;
    }
    let o = if matches!(i, Value::Undef | Value::Null) || matches!(i, Value::Num(n) if n.is_nan()) {
        a.previous.clone()
    } else {
        i
    };
    a.current = o.clone();
    Ok(o)
}

// ---------------------------------------------------------------------------
// `Ku`: a ring of the values of the calls on earlier bars (committed when a
// new bar begins), the current call's value tentative; with `carry` the
// bars the site skipped repeat its last value (`hma`, `swma`).

#[derive(Debug, Clone)]
enum Tentative {
    Fast { x: f64, evict: bool, cap: f64 },
    Rebuilt { values: Vec<f64>, cap: f64 },
}

#[derive(Debug, Clone)]
struct CarryRing {
    carry: bool,
    last_idx: i64,
    /// Oldest first.
    ring: std::collections::VecDeque<f64>,
    calls: f64,
    cap: f64,
    t: Option<Tentative>,
    t_calls: f64,
}

impl CarryRing {
    fn new(carry: bool) -> CarryRing {
        CarryRing {
            carry,
            last_idx: -1,
            ring: std::collections::VecDeque::new(),
            calls: 0.0,
            cap: f64::NAN,
            t: None,
            t_calls: 0.0,
        }
    }

    /// `cm.at(e)`: `e` back from the newest.
    fn ring_at(&self, e: usize) -> f64 {
        let n = self.ring.len();
        if e < n {
            self.ring[n - 1 - e]
        } else {
            f64::NAN
        }
    }

    fn begin(&mut self, e: usize) {
        if e as i64 <= self.last_idx {
            return;
        }
        if let Some(t) = self.t.take() {
            match t {
                Tentative::Rebuilt { values, cap } => {
                    self.ring = values.into_iter().rev().collect();
                    self.cap = cap;
                }
                Tentative::Fast { x, evict, cap } => {
                    self.ring.push_back(x);
                    if evict {
                        self.ring.pop_front();
                    }
                    self.cap = cap;
                }
            }
            self.calls = self.t_calls;
        }
        if self.carry && self.last_idx >= 0 && !self.ring.is_empty() {
            let n = min2(e as f64 - self.last_idx as f64 - 1.0, self.cap);
            let mut i = 0.0;
            while i < n {
                let s = self.ring_at(0);
                self.ring.push_back(s);
                if self.ring.len() as f64 > self.cap {
                    self.ring.pop_front();
                }
                i += 1.0;
            }
        }
        self.last_idx = e as i64;
    }

    /// `push(idx, value, cap, opts, series)`; `backfill`: `wH` with the
    /// source series.
    fn push(&mut self, e: usize, r: f64, n: f64, backfill: Option<&TaSeries<'_>>) {
        let a = self.calls + 1.0;
        self.t_calls = a;
        let o = self.ring.len() as f64;
        let l = backfill.is_some() && min2(o + 1.0, n) < n && (a >= n || e as f64 >= n - 1.0);
        if o <= n && !l {
            self.t = Some(Tentative::Fast {
                x: r,
                evict: o + 1.0 > n,
                cap: n,
            });
            return;
        }
        let mut c: Vec<f64> = self.ring.iter().rev().copied().collect();
        c.insert(0, r);
        while c.len() as f64 > n {
            c.pop();
        }
        if let (true, Some(source)) = (l, backfill) {
            while (c.len() as f64) < n {
                c.push(source.get(c.len() as f64).to_number());
            }
        }
        self.t = Some(Tentative::Rebuilt { values: c, cap: n });
    }

    fn size(&self) -> usize {
        match &self.t {
            Some(Tentative::Rebuilt { values, .. }) => values.len(),
            Some(Tentative::Fast { evict, .. }) => self.ring.len() + usize::from(!evict),
            None => self.ring.len(),
        }
    }

    fn at(&self, e: usize) -> f64 {
        match &self.t {
            Some(Tentative::Rebuilt { values, .. }) => values.get(e).copied().unwrap_or(f64::NAN),
            Some(Tentative::Fast { x, .. }) => {
                if e == 0 {
                    *x
                } else {
                    self.ring_at(e - 1)
                }
            }
            None => self.ring_at(e),
        }
    }
}

// ---------------------------------------------------------------------------
// Second set.

/// `ta.vwma` (`aY`): two windows, of `source * volume` and of volume; v6
/// divides the two means.
fn vwma(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let idx = call.idx;
    let volume = call.price(BuiltinSeries::Volume, 0);
    let sv = Value::Num(call.value(0).to_number() * volume);
    let w = call.state(|| {
        (
            Window::new(WindowKind::Values),
            Window::new(WindowKind::Values),
        )
    });
    let l = w.0.step(idx, &sv, i, false);
    let c = w.1.step(idx, &Value::Num(volume), i, false);
    Ok(Value::Num(if l && c {
        w.0.sum / i / (w.1.sum / i)
    } else {
        f64::NAN
    }))
}

/// `ta.swma` (`eY`): weights 1, 2, 2, 1 over the carried ring, backfilled
/// from the source on a late first call.
fn swma(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let idx = call.idx;
    let x = call.value(0).to_number();
    let source = call.args.first();
    let mut a = take_state(call.state, || CarryRing::new(true));
    a.begin(idx);
    a.push(idx, x, 4.0, source);
    let result = if a.size() < 4 {
        f64::NAN
    } else {
        let weights = [1.0, 2.0, 2.0, 1.0];
        let mut l = 0.0;
        for (c, w) in weights.iter().enumerate() {
            l += w * a.at(3 - c);
        }
        l / 6.0
    };
    *call.state = Some(Box::new(a));
    Ok(Value::Num(result))
}

#[derive(Clone)]
struct Hma {
    wma1: Option<Wma>,
    wma2: Option<Wma>,
    last: CarryRing,
}

fn new_wma() -> Wma {
    Wma {
        carry: Carry::new(2, true),
        saved_seen: 0.0,
        seen: 0.0,
        started: false,
    }
}

/// `ta.wma` of a site's own state (`t.pine.ta.wma(e, n, key)`).
fn wma_of(state: &mut Option<Wma>, idx: usize, source: Option<&TaSeries<'_>>, s: f64) -> f64 {
    if !(s >= 1.0) {
        return f64::NAN;
    }
    let u = source.map_or(Value::Undef, TaSeries::current);
    let w = state.get_or_insert_with(new_wma);
    wma_step(w, idx, &u, s, source)
}

/// `ta.hma` (`rG`): two WMAs of the source, then a WMA of `2 a - b` over a
/// carried ring.
fn hma(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let s = (i / 2.0).floor();
    let a = i.sqrt().floor();
    let idx = call.idx;
    let source = call.args.first();
    let mut st = take_state(call.state, || Hma {
        wma1: None,
        wma2: None,
        last: CarryRing::new(true),
    });
    let l = wma_of(&mut st.wma1, idx, source, s);
    let c = wma_of(&mut st.wma2, idx, source, i);
    let u = l.is_nan() || c.is_nan();
    let h = 2.0 * l - c;
    let d = &mut st.last;
    d.begin(idx);
    let result = if u {
        if !d.ring.is_empty() {
            let last = d.ring_at(0);
            d.push(idx, last, a, None);
        }
        f64::NAN
    } else {
        d.push(idx, h, a, None);
        if (d.size() as f64) < a {
            f64::NAN
        } else {
            let (mut f, mut g) = (0.0, 0.0);
            let mut y = a - 1.0;
            while y >= 0.0 {
                let x = a - y;
                f += d.at(y as usize) * x;
                g += x;
                y -= 1.0;
            }
            f / g
        }
    };
    *call.state = Some(Box::new(st));
    Ok(Value::Num(result))
}

#[derive(Clone)]
struct Alma {
    carry: Carry,
    key: String,
    weights: Vec<f64>,
}

/// `ta.alma` (`IW`): Gaussian weights (Java's `exp`, normalised), over the
/// carried history (backfilled).
fn alma(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let o = len(call, 1);
    let l = len(call, 2);
    let c = len(call, 3);
    let u = call.args.len() > 4 && call.value(4).truthy();
    let idx = call.idx;
    let source = call.args.first();
    let value = call.value(0);
    let mut p = take_state(call.state, || Alma {
        carry: Carry::new(0, false),
        key: String::new(),
        weights: Vec::new(),
    });
    let key = format!(
        "{}_{}_{}_{}",
        number_to_string(o),
        number_to_string(l),
        number_to_string(c),
        u
    );
    if p.key != key {
        if o > LONGEST {
            return Err(RunError::new(TOO_LONG));
        }
        let a = if u {
            (l * (o - 1.0)).floor()
        } else {
            l * (o - 1.0)
        };
        let v = o / c;
        let mut k = Vec::new();
        let mut e = 0.0;
        let mut i = 0.0;
        while i < o {
            let n = pine_num::math::exp(-((i - a) * (i - a)) / (2.0 * v * v));
            k.push(n);
            e += n;
            i += 1.0;
        }
        for w in &mut k {
            *w /= e;
        }
        p.weights = k;
        p.key = key;
    }
    p.carry.push(idx, &value, o, source);
    let h = &p.carry.h;
    let result = if !(o >= 1.0) || (h.size() as f64) < o {
        f64::NAN
    } else {
        let b = h.view(o);
        let mut x = 0.0;
        let mut a = 0.0;
        while a < o {
            x += at(&p.weights, a) * at(b, a);
            a += 1.0;
        }
        x
    };
    *call.state = Some(Box::new(p));
    Ok(Value::Num(result))
}

/// `Number.isInteger(n) && n >= 1` (`Qu`).
fn whole(n: f64) -> bool {
    n.is_finite() && n.fract() == 0.0 && n >= 1.0
}

/// `ym`: a ring of `length + 1` slots by bar, written by calls or
/// prefilled from the source; an unwritten slot reads 0.
#[derive(Debug, Clone)]
struct BarRing {
    length: f64,
    vals: Vec<f64>,
    bars: Vec<f64>,
    by_call: Vec<bool>,
}

/// The longest window kept whole. The JavaScript engine takes minutes and
/// gigabytes for a longer one; here it would end the whole host.
const LONGEST: f64 = 4_194_304.0;
const TOO_LONG: &str = "not supported yet: a window of this length";

fn too_long(length: f64) -> RunError {
    // `new Array(n)` past 2^32 - 1.
    if length + 1.0 > 4_294_967_295.0 {
        return RunError::new("Invalid array length");
    }
    RunError::new(TOO_LONG)
}

impl BarRing {
    fn new(length: f64) -> Result<BarRing, RunError> {
        if length > LONGEST {
            return Err(too_long(length));
        }
        let size = length as usize + 1;
        Ok(BarRing {
            length,
            vals: vec![0.0; size],
            bars: vec![-1.0; size],
            by_call: vec![false; size],
        })
    }

    fn slot(&self, e: f64) -> usize {
        let size = self.vals.len() as f64;
        (((e % size) + size) % size) as usize
    }

    fn write(&mut self, e: f64, r: f64) {
        let n = self.slot(e);
        self.vals[n] = r;
        self.bars[n] = e;
        self.by_call[n] = true;
    }

    fn prefill(&mut self, e: f64, r: Option<&TaSeries<'_>>) {
        let mut n = max2(0.0, e - self.length);
        while n < e {
            let i = self.slot(n);
            self.vals[i] = r.map_or(f64::NAN, |r| r.get(e - n).to_number());
            self.bars[i] = n;
            self.by_call[i] = false;
            n += 1.0;
        }
    }

    fn read(&self, e: f64) -> f64 {
        if e < 0.0 {
            return f64::NAN;
        }
        let r = self.slot(e);
        if self.by_call[r] || self.bars[r] == e {
            self.vals[r]
        } else {
            0.0
        }
    }
}

/// `gx`: running sums of a linear regression window.
#[derive(Debug, Clone)]
struct Slots {
    ring: Option<BarRing>,
    last_call: f64,
    s: f64,
    n: f64,
    ok: bool,
    steps: f64,
    saved_for: f64,
    saved: (f64, f64, f64, bool, f64),
}

impl Slots {
    fn new() -> Slots {
        Slots {
            ring: None,
            last_call: -1.0,
            s: 0.0,
            n: 0.0,
            ok: false,
            steps: 0.0,
            saved_for: -1.0,
            saved: (-1.0, 0.0, 0.0, false, 0.0),
        }
    }

    fn step(&mut self, e: f64, r: f64, n: f64, i: Option<&TaSeries<'_>>) -> Result<bool, RunError> {
        if !whole(n) {
            return Ok(false);
        }
        if self.ring.as_ref().is_none_or(|ring| ring.length != n) {
            let mut ring = BarRing::new(n)?;
            ring.prefill(e, i);
            self.ring = Some(ring);
            self.last_call = -1.0;
            self.ok = false;
            self.saved_for = -1.0;
        }
        if e == self.saved_for {
            (self.last_call, self.s, self.n, self.ok, self.steps) = self.saved;
        } else {
            self.saved_for = e;
            self.saved = (self.last_call, self.s, self.n, self.ok, self.steps);
        }
        let ring = self.ring.as_mut().expect("made above");
        let a = self.ok && self.last_call == e - 1.0 && self.steps + 1.0 < n;
        let o = if a { ring.read(e - n) } else { f64::NAN };
        ring.write(e, r);
        self.last_call = e;
        if a && !r.is_nan() && !o.is_nan() {
            self.n = self.n - self.s + n * r;
            self.s = self.s - o + r;
            self.steps += 1.0;
            return Ok(true);
        }
        let (mut l, mut c) = (0.0, 0.0);
        let mut u = 0.0;
        while u < n {
            let h = ring.read(e - u);
            c += h * (n - u);
            l += h;
            u += 1.0;
        }
        self.s = l;
        self.n = c;
        self.steps = 0.0;
        self.ok = !(l + c).is_nan();
        Ok(self.ok)
    }
}

#[derive(Clone)]
struct Linreg {
    slots: Slots,
    carry: Carry,
    first_length: f64,
    series_form: bool,
    committed_line: Option<(f64, f64)>,
    line: Option<(f64, f64)>,
}

/// `ta.linreg` (`lG` over `yx`): the window of the calls (prefilled from
/// the source) while the length stays the first one, else the carried
/// history.
fn linreg(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 1);
    let a = len(call, 2);
    let idx = call.idx;
    let source = call.args.first();
    let value = call.value(0);
    let mut l = take_state(call.state, || Linreg {
        slots: Slots::new(),
        carry: Carry::new(2, false),
        first_length: f64::NAN,
        series_form: false,
        committed_line: None,
        line: None,
    });
    let e = idx as f64;
    let r = value.to_number();
    l.carry
        .push(idx, &value, if whole(s) { s } else { 1.0 }, source);
    if l.carry.new_bar {
        l.committed_line = l.line;
    }
    l.line = l.committed_line;
    if l.first_length.is_nan() {
        l.first_length = s;
    } else if s != l.first_length {
        l.series_form = true;
    }
    let window: Option<Vec<f64>> = if !l.series_form {
        if l.slots.step(e, r, s, source)? {
            let ring = l.slots.ring.as_ref().expect("stepped");
            let mut v = Vec::new();
            let mut o = s - 1.0;
            while o >= 0.0 {
                v.push(ring.read(e - o));
                o -= 1.0;
            }
            Some(v)
        } else {
            None
        }
    } else {
        let h = &l.carry.h;
        if !whole(s) || (h.size() as f64) < s || h.nas(s) > 0.0 {
            None
        } else {
            Some(h.view(s).to_vec())
        }
    };
    let result = match window {
        None => f64::NAN,
        Some(u) => {
            let h = s;
            let (mut p, mut d, mut f, mut g) = (0.0, 0.0, 0.0, 0.0);
            for (b, v) in u.iter().enumerate() {
                let aa = b as f64 + 1.0;
                p += aa;
                d += v;
                f += aa * aa;
                g += aa * v;
            }
            let q = h * f - p * p;
            if q == 0.0 {
                match l.line {
                    Some((y, x)) => x + y * (s - 1.0 - a),
                    None => f64::NAN,
                }
            } else {
                let y = (h * g - p * d) / q;
                let x = d / h - y * p / h + y;
                l.line = Some((y, x));
                x + y * (s - 1.0 - a)
            }
        }
    };
    *call.state = Some(Box::new(l));
    Ok(Value::Num(result))
}

/// A tuple as a built-in returns it (`[[a, b, c]]`).
fn tuple(values: &[f64]) -> Value {
    let inner = Value::Tuple(values.iter().map(|v| Value::Num(*v)).collect());
    Value::tuple(vec![inner])
}

#[derive(Clone)]
struct Macd {
    fast: Average,
    slow: Average,
    signal: Average,
}

/// `ta.macd` (`hG`): `ta.ema` of the source twice and of their difference
/// (only on bars where it is a number).
fn macd(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let a = len(call, 1);
    let o = len(call, 2);
    let l = len(call, 3);
    let (exact_a, exact_o, exact_l) = (exact(call, 1), exact(call, 2), exact(call, 3));
    let e = call.value(0);
    let idx = call.idx;
    let m = call.state(|| Macd {
        fast: Average::new(),
        slow: Average::new(),
        signal: Average::new(),
    });
    m.fast.begin(idx, true);
    let d = ema_step(&mut m.fast, &e, a, exact_a)?.to_number();
    m.slow.begin(idx, true);
    let f = ema_step(&mut m.slow, &e, o, exact_o)?.to_number();
    let g = if !d.is_nan() && !f.is_nan() {
        d - f
    } else {
        f64::NAN
    };
    let s = if g.is_nan() {
        f64::NAN
    } else {
        m.signal.begin(idx, true);
        ema_step(&mut m.signal, &Value::Num(g), l, exact_l)?.to_number()
    };
    let y = if !g.is_nan() && !s.is_nan() {
        g - s
    } else {
        f64::NAN
    };
    Ok(tuple(&[g, s, y]))
}

/// `ta.bb` (`PW`).
fn bb(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 1);
    let a = len(call, 2);
    let c = call.value(0);
    let idx = call.idx;
    let w = call.state(|| Window::new(WindowKind::Values));
    if !w.step(idx, &c, s, false) {
        return Ok(tuple(&[f64::NAN; 3]));
    }
    let mean = w.sum / s;
    let u = window_variance(&w.values()?, w.sum, true).sqrt();
    Ok(tuple(&[mean, mean + a * u, mean - a * u]))
}

/// `ta.bbw` (`OW`).
fn bbw(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 1);
    let a = len(call, 2);
    let c = call.value(0);
    let idx = call.idx;
    let w = call.state(|| Window::new(WindowKind::Values));
    if !w.step(idx, &c, s, false) {
        return Ok(Value::NA);
    }
    let mean = w.sum / s;
    if mean == 0.0 {
        return Ok(Value::NA);
    }
    let u = a * window_variance(&w.values()?, w.sum, true).sqrt();
    Ok(Value::Num((mean + u - (mean - u)) / mean * 100.0))
}

/// The plain-seeded EMA of `ta.kc` (`g`): `(committed, current)`.
#[derive(Default, Clone, Copy)]
struct Seeded {
    prev: Option<f64>,
    sum: f64,
    count: f64,
}

fn seeded(a: &Seeded, v: &mut Seeded, k: f64, e: f64) -> f64 {
    if k.is_nan() {
        *v = *a;
        return f64::NAN;
    }
    let (mut o, mut n, s) = (a.count, a.sum, a.prev);
    if o < e {
        n += k;
        o += 1.0;
        v.sum = n;
        v.count = o;
        v.prev = s;
        if o == e {
            let i = n / e;
            v.prev = Some(i);
            return i;
        }
        return f64::NAN;
    }
    let m = 2.0 / (e + 1.0);
    let s = s.unwrap_or(0.0);
    let d = s + m * (k - s);
    v.prev = Some(d);
    v.sum = n;
    v.count = o;
    d
}

#[derive(Clone)]
struct Keltner {
    last_idx: i64,
    basis: Seeded,
    range: Seeded,
    cur_basis: Seeded,
    cur_range: Seeded,
}

fn keltner(call: &mut TaCall<'_>) -> (f64, f64, f64) {
    let a = len(call, 1);
    let o = len(call, 2);
    let use_tr = call.args.len() < 4 || call.value(3).truthy();
    let high = call.price(BuiltinSeries::High, 0);
    let low = call.price(BuiltinSeries::Low, 0);
    let c = if use_tr {
        let prev = call.price(BuiltinSeries::Close, 1);
        if prev.is_nan() {
            f64::NAN
        } else {
            math_max([high - low, (high - prev).abs(), (low - prev).abs()])
        }
    } else {
        high - low
    };
    let p = call.value(0).to_number();
    let idx = call.idx;
    let f = call.state(|| Keltner {
        last_idx: -1,
        basis: Seeded::default(),
        range: Seeded::default(),
        cur_basis: Seeded::default(),
        cur_range: Seeded::default(),
    });
    if idx as i64 > f.last_idx {
        if f.last_idx >= 0 {
            f.basis = f.cur_basis;
            f.range = f.cur_range;
        }
        f.last_idx = idx as i64;
    }
    let basis = f.basis;
    let range = f.range;
    let m = seeded(&basis, &mut f.cur_basis, p, a);
    let r = seeded(&range, &mut f.cur_range, c, a);
    (m, r, o)
}

/// `ta.kc` (`iG`).
fn kc(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let (m, r, o) = keltner(call);
    Ok(tuple(&[m, m + r * o, m - r * o]))
}

/// `ta.kcw` (`sG`).
fn kcw(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let (m, r, o) = keltner(call);
    Ok(Value::Num(if m.is_nan() || r.is_nan() || m == 0.0 {
        f64::NAN
    } else {
        (m + r * o - (m - r * o)) / m
    }))
}

#[derive(Clone)]
struct Stoch {
    last_idx: i64,
    prev: f64,
    cur: f64,
    high: Window,
    low: Window,
}

/// `ta.stoch` (`ZG`): a na result keeps the previous one (`S_`).
fn stoch(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let o = len(call, 3);
    let u = call.value(0);
    let h = call.value(1);
    let p = call.value(2);
    let idx = call.idx;
    let c = call.state(|| Stoch {
        last_idx: -1,
        prev: f64::NAN,
        cur: f64::NAN,
        high: Window::new(WindowKind::Extremes),
        low: Window::new(WindowKind::Extremes),
    });
    if idx as i64 != c.last_idx {
        c.prev = c.cur;
        c.last_idx = idx as i64;
    }
    let keep = |c: &mut Stoch, r: f64| {
        c.cur = if r.is_nan() { c.prev } else { r };
        Value::Num(c.cur)
    };
    let d = c.high.step(idx, &h, o, true);
    let f = c.low.step(idx, &p, o, true);
    if !d || !f {
        return Ok(keep(c, f64::NAN));
    }
    let g = c.high.extreme(true).map_or(f64::NAN, |i| c.high.h.v[i]);
    let low = c.low.extreme(false).map_or(f64::NAN, |i| c.low.h.v[i]);
    let y = g - low;
    if y == 0.0 {
        if u.strict_eq(&Value::Num(low)) {
            return Ok(keep(c, f64::NAN));
        }
        c.cur = f64::NAN;
        return Ok(Value::NA);
    }
    let r = 100.0 * (u.to_number() - low) / y;
    Ok(keep(c, r))
}

#[derive(Clone)]
struct Cci {
    carry: Carry,
    mean: Window,
    bar: Option<usize>,
    previous: Option<f64>,
    value: Option<f64>,
}

/// `ta.cci` (`DW`): a zero deviation repeats the previous result (0 at
/// first).
fn cci(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 1);
    let c = call.value(0);
    let idx = call.idx;
    let source = call.args.first();
    let mut l = take_state(call.state, || Cci {
        carry: Carry::new(0, false),
        mean: Window::new(WindowKind::Values),
        bar: None,
        previous: None,
        value: None,
    });
    l.carry.push(idx, &c, s, source);
    let ready = l.mean.step(idx, &c, s, false);
    if l.bar != Some(idx) {
        l.previous = l.value;
        l.bar = Some(idx);
    }
    let result = if !ready || (l.carry.h.size() as f64) < s {
        f64::NAN
    } else {
        let h = l.mean.sum / s;
        let p = l.carry.h.view(s);
        let mut d = 0.0;
        let mut g = 0.0;
        while g < s {
            d += (at(p, s - 1.0 - g) - h).abs();
            g += 1.0;
        }
        let f = d / s;
        if f == 0.0 {
            match l.previous {
                Some(p) if !p.is_nan() => p,
                _ => 0.0,
            }
        } else {
            (c.to_number() - h) / (0.015 * f)
        }
    };
    l.value = Some(result);
    *call.state = Some(Box::new(l));
    Ok(Value::Num(result))
}

#[derive(Clone)]
struct Mfi {
    prev: CarryRing,
    up: Window,
    down: Window,
}

/// `ta.mfi` (`gG`): the money flow of the up and down moves since the
/// previous call.
fn mfi(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let idx = call.idx;
    let u = call.value(0).to_number();
    let d = call.price(BuiltinSeries::Volume, 0);
    let a = call.state(|| Mfi {
        prev: CarryRing::new(false),
        up: Window::new(WindowKind::Values),
        down: Window::new(WindowKind::Values),
    });
    a.prev.begin(idx);
    let h = if a.prev.ring.is_empty() {
        f64::NAN
    } else {
        a.prev.ring_at(0)
    };
    a.prev.push(idx, u, 1.0, None);
    let p = u - h;
    let f = a.up.step(
        idx,
        &Value::Num(d * if p <= 1e-10 { 0.0 } else { u }),
        i,
        false,
    );
    let g = a.down.step(
        idx,
        &Value::Num(d * if p >= -1e-10 { 0.0 } else { u }),
        i,
        false,
    );
    if !f || !g {
        return Ok(Value::NA);
    }
    let (up, down) = (a.up.sum, a.down.sum);
    if down == 0.0 {
        return Ok(Value::Num(100.0));
    }
    if up == 0.0 {
        return Ok(Value::Num(0.0));
    }
    Ok(Value::Num(100.0 - 100.0 / (1.0 + up / down)))
}

/// `ta.obv` (`vG`): one state for the whole script (key `"obv"`).
fn obv(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let idx = call.idx;
    let n = call.price(BuiltinSeries::Close, 0);
    let i = call.price(BuiltinSeries::Volume, 0);
    let s = call.price(BuiltinSeries::Close, 1);
    let r = call.state(|| Count {
        last_idx: -1,
        prev: 0.0,
        current: 0.0,
    });
    if idx as i64 > r.last_idx {
        if r.last_idx >= 0 {
            r.prev = r.current;
        }
        r.last_idx = idx as i64;
    }
    if idx == 0 {
        r.current = 0.0;
        return Ok(Value::NA);
    }
    if s.is_nan() {
        r.current = 0.0;
        return Ok(Value::Num(0.0));
    }
    let mut a = r.prev;
    if n > s {
        a += i;
    } else if n < s {
        a -= i;
    }
    r.current = a;
    Ok(Value::Num(a))
}

/// `dp`: Wilder's average with a compensated seed (`web/src/pine-direction.ts`).
#[derive(Debug, Clone, Copy)]
struct Wilder {
    count: f64,
    sum: f64,
    compensation: f64,
    value: f64,
}

impl Default for Wilder {
    fn default() -> Wilder {
        Wilder {
            count: 0.0,
            sum: 0.0,
            compensation: 0.0,
            value: f64::NAN,
        }
    }
}

fn wilder(t: Option<Wilder>, e: f64, r: f64) -> Wilder {
    let n = t.unwrap_or_default();
    if e.is_nan() {
        return n;
    }
    let i = n.count + 1.0;
    if i <= r {
        let s = e - n.compensation;
        let a = n.sum + s;
        return Wilder {
            count: i,
            sum: a,
            compensation: a - n.sum - s,
            value: if i == r { a / r } else { f64::NAN },
        };
    }
    Wilder {
        count: i,
        value: (n.value * (r - 1.0) + e) / r,
        ..n
    }
}

/// `D5`: the true range.
fn true_range(h: f64, l: f64, c: f64) -> f64 {
    math_max([h - l, (h - c).abs(), (l - c).abs()])
}

#[derive(Clone, Copy)]
struct Direction {
    high: f64,
    low: f64,
    range: Wilder,
    rising: Wilder,
    falling: Wilder,
    average: Wilder,
    plus: f64,
    minus: f64,
    adx: f64,
}

/// Each bar's state and the one before (a second call on the same bar
/// starts again from `previous`).
#[derive(Clone)]
struct Stepped<T> {
    index: usize,
    previous: Option<T>,
    current: T,
}

fn stepped<T: Copy + 'static>(
    state: &mut pine_vm::ta::TaState,
    idx: usize,
    f: impl FnOnce(Option<T>) -> Result<T, RunError>,
) -> Result<T, RunError> {
    let last = state
        .as_ref()
        .and_then(|s| (**s).as_any().downcast_ref::<Stepped<T>>());
    let c = match last {
        Some(l) if l.index == idx => l.previous,
        Some(l) => Some(l.current),
        None => None,
    };
    let u = f(c)?;
    *state = Some(Box::new(Stepped {
        index: idx,
        previous: c,
        current: u,
    }));
    Ok(u)
}

/// Pine's comparison of two floats: closer than this they are equal. The
/// differences of prices need it (`web/src/pine-direction.ts`): 59.2 - 58.9 and
/// 58.4 - 58.1 are not the same double.
fn more(a: f64, b: f64) -> bool {
    a - b > 1e-10
}

/// `ta.dmi` (`KW` over `Zf`, `web/src/pine-direction.ts`, §4 T39).
fn dmi(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 0);
    let s = len(call, 1);
    let idx = call.idx;
    let e = call.price(BuiltinSeries::High, 0);
    let r = call.price(BuiltinSeries::Low, 0);
    let n = if idx > 0 {
        call.price(BuiltinSeries::Close, 1)
    } else {
        f64::NAN
    };
    let u = stepped(call.state, idx, |t: Option<Direction>| {
        let a = e - t.map_or(f64::NAN, |t| t.high);
        let o = t.map_or(f64::NAN, |t| t.low) - r;
        let l = a.is_nan() || o.is_nan();
        let c = wilder(t.map(|t| t.range), true_range(e, r, n), i);
        let u = wilder(
            t.map(|t| t.rising),
            if l {
                f64::NAN
            } else if more(a, o) && more(a, 0.0) {
                a
            } else {
                0.0
            },
            i,
        );
        let h = wilder(
            t.map(|t| t.falling),
            if l {
                f64::NAN
            } else if more(o, a) && more(o, 0.0) {
                o
            } else {
                0.0
            },
            i,
        );
        let p = if c.value == 0.0 {
            t.map_or(f64::NAN, |t| t.plus)
        } else {
            100.0 * u.value / c.value
        };
        let d = if c.value == 0.0 {
            t.map_or(f64::NAN, |t| t.minus)
        } else {
            100.0 * h.value / c.value
        };
        let f = p + d;
        let g = wilder(
            t.map(|t| t.average),
            (p - d).abs() / if f == 0.0 { 1.0 } else { f },
            s,
        );
        Ok(Direction {
            high: e,
            low: r,
            range: c,
            rising: u,
            falling: h,
            average: g,
            plus: p,
            minus: d,
            adx: 100.0 * g.value,
        })
    })?;
    Ok(tuple(&[u.plus, u.minus, u.adx]))
}

#[derive(Clone, Copy)]
struct Trend2 {
    factor: f64,
    average: Wilder,
    lower: f64,
    upper: f64,
    line: f64,
    direction: f64,
}

/// `x || 0` of a number.
fn or_zero(x: f64) -> f64 {
    if x == 0.0 || x.is_nan() {
        0.0
    } else {
        x
    }
}

/// `ta.supertrend` (`JG` over `Jf`, §4 T39).
fn supertrend(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 0);
    let a = len(call, 1);
    let o = call.idx;
    let e = call.price(BuiltinSeries::High, 0);
    let r = call.price(BuiltinSeries::Low, 0);
    let n = call.price(BuiltinSeries::Close, 0);
    let i = if o > 0 {
        call.price(BuiltinSeries::Close, 1)
    } else {
        f64::NAN
    };
    let u = stepped(call.state, o, |t: Option<Trend2>| {
        if t.is_none() {
            let bad = if s <= 0.0 {
                Some(("factor", s))
            } else if a <= 0.0 {
                Some(("atrLen", a))
            } else {
                None
            };
            if let Some((name, v)) = bad {
                return Err(RunError::new(format!(
                    "Error on bar {o}: Invalid value of the '{name}' argument ({}) in the ''supertrend'' function. It must be > 0.",
                    number_to_string(v)
                )));
            }
        }
        let l = t.map_or(s, |t| t.factor);
        let c = if i.is_nan() {
            e - r
        } else {
            true_range(e, r, i)
        };
        let u = wilder(t.map(|t| t.average), c, a);
        if o == 0 {
            return Ok(Trend2 {
                factor: l,
                average: u,
                lower: 0.0,
                upper: 0.0,
                line: 0.0,
                direction: 1.0,
            });
        }
        let h = (e + r) / 2.0;
        let p = or_zero(t.map_or(0.0, |t| t.lower));
        let d = or_zero(t.map_or(0.0, |t| t.upper));
        let mut f = h - l * u.value;
        let mut g = h + l * u.value;
        if !(f > p || i < p) {
            f = p;
        }
        if !(g < d || i > d) {
            g = d;
        }
        let mut dir = 1.0;
        if o as f64 >= a {
            dir = if t.map_or(0.0, |t| t.line) == d {
                if n > g {
                    -1.0
                } else {
                    1.0
                }
            } else if n < f {
                1.0
            } else {
                -1.0
            };
        }
        Ok(Trend2 {
            factor: l,
            average: u,
            lower: f,
            upper: g,
            line: if dir == -1.0 { f } else { g },
            direction: dir,
        })
    })?;
    Ok(tuple(&[u.line, u.direction]))
}

#[derive(Clone)]
struct Sar {
    last_idx: i64,
    prev: (f64, f64, f64, bool, f64),
    cur: (f64, f64, f64, bool, f64),
    previous_call: f64,
    second_call: f64,
}

/// `ta.sar` (`GG`).
fn sar(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 0);
    let a = len(call, 1);
    let o = len(call, 2);
    let idx = call.idx;
    let bars = call.bars;
    // `t.get(t.data.close, k)`: NaN outside the bars.
    let price = |series: BuiltinSeries, k: f64| -> f64 {
        if k.is_nan() || k < 0.0 || k > idx as f64 {
            f64::NAN
        } else {
            bars.series(series, idx - k.trunc() as usize)
        }
    };
    let g = price(BuiltinSeries::High, 0.0);
    let low = price(BuiltinSeries::Low, 0.0);
    let y = price(BuiltinSeries::Close, 0.0);
    // Reads before the state changes.
    let st = take_state(call.state, || Sar {
        last_idx: -1,
        prev: (f64::NAN, f64::NAN, f64::NAN, false, 0.0),
        cur: (f64::NAN, f64::NAN, f64::NAN, false, 0.0),
        previous_call: -1.0,
        second_call: -1.0,
    });
    let mut c = st;
    if idx as i64 > c.last_idx {
        if c.last_idx >= 0 {
            c.prev = c.cur;
            c.second_call = c.previous_call;
            c.previous_call = c.last_idx as f64;
        }
        c.last_idx = idx as i64;
    }
    let (mut u, mut h, mut p, mut d, mut f) = c.prev;
    let x = idx as f64 - c.previous_call;
    let b = if x == 1.0 {
        idx as f64 - c.second_call
    } else {
        x
    };
    let close_x = price(BuiltinSeries::Close, x);
    let v = price(BuiltinSeries::High, x);
    let k = price(BuiltinSeries::Low, x);
    let e_b = price(BuiltinSeries::High, b);
    let o_b = price(BuiltinSeries::Low, b);
    if g.is_nan() || low.is_nan() || y.is_nan() {
        c.cur = c.prev;
        *call.state = Some(Box::new(c));
        return Ok(Value::NA);
    }
    let mut n = false;
    if f == 1.0 && idx == 1 {
        if y > close_x {
            d = true;
            h = g;
            u = k;
        } else {
            d = false;
            h = low;
            u = v;
        }
        n = true;
        p = s;
    }
    if f >= 1.0 {
        u += p * (h - u);
        if d {
            if u > low {
                n = true;
                d = false;
                u = math_max([g, h]);
                h = low;
                p = s;
            }
        } else if u < g {
            n = true;
            d = true;
            u = math_min([low, h]);
            h = g;
            p = s;
        }
        if !n {
            if d {
                if g > h {
                    h = g;
                    p = math_min([p + a, o]);
                }
            } else if low < h {
                h = low;
                p = math_min([p + a, o]);
            }
        }
        if d {
            u = math_min([u, k]);
            if f > 1.0 {
                u = math_min([u, o_b]);
            }
        } else {
            u = math_max([u, v]);
            if f > 1.0 {
                u = math_max([u, e_b]);
            }
        }
    }
    f += 1.0;
    c.cur = (u, h, p, d, f);
    *call.state = Some(Box::new(c));
    Ok(Value::Num(if f <= 1.0 { f64::NAN } else { u }))
}

/// `ta.pivothigh` / `ta.pivotlow` (`MG`, `LG` over `zS`): the extreme of the
/// window of `left + right + 1` values must be the bar `right` back (the
/// newest one among equal values).
fn pivot(call: &mut TaCall<'_>, max: bool) -> Result<Value, RunError> {
    let s = len(call, 1);
    let a = len(call, 2);
    let c = call.value(0);
    let idx = call.idx;
    let w = call.state(|| Window::new(WindowKind::Extremes));
    let ready = w.step(idx, &c, s + a + 1.0, true);
    if !ready || !(a >= 0.0) {
        return Ok(Value::NA);
    }
    let Some(k) = w.extreme(max) else {
        return Ok(Value::NA);
    };
    Ok(Value::Num(if w.bars[k] == idx as f64 - a {
        w.h.v[k]
    } else {
        f64::NAN
    }))
}

fn pivothigh(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    pivot(call, true)
}

fn pivotlow(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    pivot(call, false)
}

/// The `$0` wrapper of `ta.range`, `ta.percentrank`, `ta.percentile_*`:
/// a length that is na (but for the percentiles) or not above 0 is an
/// error.
fn positive_length(call: &TaCall<'_>, name: &str, percentile: bool) -> Result<bool, RunError> {
    let o = call.value(1);
    let na = missing(&o);
    if na && percentile {
        return Ok(true);
    }
    if na || le(&o, &Value::Num(0.0)) {
        let tail = if na {
            format!(" in the '{name}' function. It must not be na")
        } else {
            format!(
                " ({}) in the '{name}' function. It must be > 0.",
                match &o {
                    Value::Num(n) => number_to_string(*n),
                    other => other.to_js_string().as_str().to_string(),
                }
            )
        };
        return Err(RunError::builtin(
            call.idx,
            if na { "RE10003" } else { "RE10001" },
            &format!("Invalid value of the 'length' argument{tail}"),
            &format!("ta.{name}"),
            call.site.frame.as_ref(),
        ));
    }
    Ok(true)
}

/// `ta.range` (`BG`).
fn range(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    positive_length(call, "range", false)?;
    let i = len(call, 1);
    if !(i >= 1.0) {
        return Ok(Value::NA);
    }
    let c = call.value(0);
    let idx = call.idx;
    let w = call.state(|| Window::new(WindowKind::Extremes));
    if !w.step(idx, &c, i, false) {
        return Ok(Value::NA);
    }
    let hi = w.extreme(true).map_or(f64::NAN, |k| w.h.v[k]);
    let lo = w.extreme(false).map_or(f64::NAN, |k| w.h.v[k]);
    Ok(Value::Num(math_max([hi, f64::from_bits(1)]) - lo))
}

/// The window's values in ascending order.
fn sorted_window(w: &Window) -> Vec<f64> {
    let end = w.h.end() as f64;
    let start = (end - w.length).max(0.0).ceil() as usize;
    let mut v: Vec<f64> = w.h.v[start..].to_vec();
    v.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
    v
}

/// `ta.median` (`dG`).
fn median(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let c = call.value(0);
    let idx = call.idx;
    let w = call.state(|| Window::new(WindowKind::Values));
    if !w.step(idx, &c, i, false) {
        return Ok(Value::NA);
    }
    // A fractional length makes the sorted window's bounds fractional:
    // it holds `undefined` reads (`hm.sync`), its middle is `undefined`
    // (phase-6 fuzzer `seed 62` script 234).
    if i.fract() != 0.0 {
        return Ok(Value::Undef);
    }
    let sorted = sorted_window(w);
    // The original keeps the window sorted value by value, and which of two
    // zeros leaves it depends on all that came before.
    let zero = |negative: bool| {
        let of = |v: &f64| *v == 0.0 && v.is_sign_negative() == negative;
        sorted.iter().any(of)
    };
    if zero(true) && zero(false) {
        return Err(RunError::new(
            "not supported yet: ta.median() of zeros of both signs",
        ));
    }
    let o = (i / 2.0).floor();
    let kth = |k: f64| at(&sorted, k);
    Ok(Value::Num(if i % 2.0 == 0.0 {
        (kth(o - 1.0) + kth(o)) / 2.0
    } else {
        kth(o)
    }))
}

#[derive(Clone)]
struct Percentrank {
    carry: Carry,
}

/// `ta.percentrank` (`RG`): the share of the previous `length` values (of
/// the carried, backfilled history) at or below the current one.
fn percentrank(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    positive_length(call, "percentrank", false)?;
    let s = len(call, 1);
    let o = call.value(0);
    let idx = call.idx;
    let source = call.args.first();
    let mut c = take_state(call.state, || Percentrank {
        carry: Carry::new(0, false),
    });
    c.carry.push(idx, &o, s, source);
    if (idx as f64) >= s && s.fract() != 0.0 {
        return Err(RunError::new(
            "not supported yet: ta.percentrank() of a fractional length",
        ));
    }
    let result = if (idx as f64) < s {
        f64::NAN
    } else {
        let h = &c.carry.h;
        let i = h.end() as f64 - 1.0;
        let start = max2(0.0, i - s).ceil();
        let mut l = 0;
        if !missing(&o) && start < i {
            let x = o.to_number();
            // NaN is at or below nothing.
            let window = &h.v[start as usize..i as usize];
            l = window.iter().map(|v| usize::from(*v <= x)).sum();
        }
        l as f64 * 100.0 / s
    };
    *call.state = Some(Box::new(c));
    Ok(Value::Num(result))
}

#[derive(Clone)]
struct Correlation {
    x: Window,
    y: Window,
    xy: Window,
    xx: Window,
    yy: Window,
}

/// `i6`: the compensated mean, oldest value first.
fn window_mean(w: &Window) -> Result<f64, RunError> {
    let values = w.values()?;
    let mut e = Compensated::default();
    for v in values.iter().rev() {
        e.add(*v);
    }
    Ok((e.value + e.error) / values.len() as f64)
}

/// `ta.correlation` (`$W`): five independent windows.
fn correlation(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 2);
    let a = call.value(0).to_number();
    let o = call.value(1).to_number();
    let idx = call.idx;
    let st = call.state(|| Correlation {
        x: Window::new(WindowKind::Values),
        y: Window::new(WindowKind::Values),
        xy: Window::new(WindowKind::Values),
        xx: Window::new(WindowKind::Values),
        yy: Window::new(WindowKind::Values),
    });
    let mean = |w: &mut Window, v: f64| -> Result<f64, RunError> {
        if w.step(idx, &Value::Num(v), s, false) {
            window_mean(w)
        } else {
            Ok(f64::NAN)
        }
    };
    let u = mean(&mut st.x, a)?;
    let h = mean(&mut st.y, o)?;
    let p = mean(&mut st.xy, a * o)?;
    let d = mean(&mut st.xx, a * a)?;
    let f = mean(&mut st.yy, o * o)?;
    if [u, h, p, d, f].iter().any(|v| v.is_nan()) {
        return Ok(Value::NA);
    }
    let cov = p - u * h;
    if cov.abs() <= 1e-10 {
        return Ok(Value::Num(0.0));
    }
    let vx = max2(0.0, d - u * u);
    let vy = max2(0.0, f - h * h);
    Ok(Value::Num(cov / (vx * vy).sqrt()))
}

#[derive(Clone)]
struct Cog {
    carry: Carry,
    sum: Window,
}

/// `ta.cog` (`jW`).
fn cog(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 1);
    if !(s >= 1.0) {
        return Ok(Value::NA);
    }
    let c = call.value(0);
    let idx = call.idx;
    let source = call.args.first();
    let mut st = take_state(call.state, || Cog {
        carry: Carry::new(0, false),
        sum: Window::new(WindowKind::Values),
    });
    st.carry.push(idx, &c, s, source);
    let ready = st.sum.step(idx, &c, s, false);
    let h = &st.carry.h;
    let result = if !ready || (h.size() as f64) < s || h.nas(s) > 0.0 {
        f64::NAN
    } else {
        let o = st.sum.sum;
        let p = h.view(s);
        let mut l = 0.0;
        let mut d = 0.0;
        while d < s {
            l += at(p, s - 1.0 - d) * (d + 1.0);
            d += 1.0;
        }
        if o == 0.0 {
            f64::NAN
        } else {
            -l / o
        }
    };
    *call.state = Some(Box::new(st));
    Ok(Value::Num(result))
}

/// `ta.wpr` (`pY`).
fn wpr(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let n = len(call, 0);
    let idx = call.idx;
    let s = call.price(BuiltinSeries::High, 0);
    let a = call.price(BuiltinSeries::Low, 0);
    let o = call.price(BuiltinSeries::Close, 0);
    let l = s.is_nan() || a.is_nan() || o.is_nan();
    let st = call.state(|| {
        (
            Window::new(WindowKind::Extremes),
            Window::new(WindowKind::Extremes),
        )
    });
    let c =
        st.0.step(idx, &Value::Num(if l { f64::NAN } else { s }), n, true);
    let u =
        st.1.step(idx, &Value::Num(if l { f64::NAN } else { a }), n, true);
    if l || !c || !u {
        return Ok(Value::NA);
    }
    let h = st.0.extreme(true).map_or(f64::NAN, |k| st.0.h.v[k]);
    let p = st.1.extreme(false).map_or(f64::NAN, |k| st.1.h.v[k]);
    let d = h - p;
    Ok(Value::Num(if d == 0.0 {
        f64::NAN
    } else {
        100.0 * (o - h) / d
    }))
}

#[derive(Clone)]
struct Tsi {
    last_idx: i64,
    prev: TsiPart,
    cur: TsiPart,
    seed_p1: Vec<(usize, f64)>,
    seed_a1: Vec<(usize, f64)>,
    seed_p2: Vec<(usize, f64)>,
    seed_a2: Vec<(usize, f64)>,
}

#[derive(Clone, Copy)]
struct TsiPart {
    source: f64,
    p1: (f64, f64, f64),
    p2: (f64, f64, f64),
    a1: (f64, f64, f64),
    a2: (f64, f64, f64),
}

impl Default for TsiPart {
    fn default() -> TsiPart {
        TsiPart {
            source: f64::NAN,
            p1: (f64::NAN, 0.0, 0.0),
            p2: (f64::NAN, 0.0, 0.0),
            a1: (f64::NAN, 0.0, 0.0),
            a2: (f64::NAN, 0.0, 0.0),
        }
    }
}

/// `stockSeed[k][idx] = v` (a bar's sample replaces its own) and
/// `pineSeedMean` over the samples in key order.
fn seed_set(seed: &mut Vec<(usize, f64)>, idx: usize, v: f64) {
    match seed.iter_mut().find(|(i, _)| *i == idx) {
        Some(e) => e.1 = v,
        None => {
            seed.push((idx, v));
            seed.sort_by_key(|(i, _)| *i);
        }
    }
}

fn seed_mean(seed: &[(usize, f64)], e: f64) -> f64 {
    let mut r = Compensated::default();
    for (_, v) in seed {
        r.add(*v);
    }
    (r.value + r.error) / e
}

/// `ta.tsi` (`rY`): double-smoothed momentum, seeds compensated by bar.
fn tsi(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let s = len(call, 1);
    let a = len(call, 2);
    let idx = call.idx;
    let c = call.value(0).to_number();
    let l = call.state(|| Tsi {
        last_idx: -1,
        prev: TsiPart::default(),
        cur: TsiPart::default(),
        seed_p1: Vec::new(),
        seed_a1: Vec::new(),
        seed_p2: Vec::new(),
        seed_a2: Vec::new(),
    });
    if idx as i64 > l.last_idx {
        if l.last_idx >= 0 {
            l.prev = l.cur;
        }
        l.last_idx = idx as i64;
    }
    if c.is_nan() {
        l.cur.source = f64::NAN;
        return Ok(Value::NA);
    }
    let u = if l.prev.source.is_nan() {
        f64::NAN
    } else {
        c - l.prev.source
    };
    l.cur.source = c;
    if u.is_nan() {
        return Ok(Value::NA);
    }
    let h = u.abs();
    let p = 2.0 / (a + 1.0);
    let d = 2.0 / (s + 1.0);
    let (mut x, mut count, mut sum) = l.prev.p1;
    count += 1.0;
    if count <= a {
        sum += u;
        seed_set(&mut l.seed_p1, idx, u);
        if count == a {
            x = seed_mean(&l.seed_p1, a);
        }
    } else {
        x += p * (u - x);
    }
    let (mut v, mut b, mut aa) = l.prev.a1;
    b += 1.0;
    if b <= a {
        aa += h;
        seed_set(&mut l.seed_a1, idx, h);
        if b == a {
            v = seed_mean(&l.seed_a1, a);
        }
    } else {
        v += p * (h - v);
    }
    if x.is_nan() || v.is_nan() {
        l.cur.p1 = (x, count, sum);
        l.cur.a1 = (v, b, aa);
        return Ok(Value::NA);
    }
    let (mut o2, mut k, mut e2) = l.prev.p2;
    k += 1.0;
    if k <= s {
        e2 += x;
        seed_set(&mut l.seed_p2, idx, x);
        if k == s {
            o2 = seed_mean(&l.seed_p2, s);
        }
    } else {
        o2 += d * (x - o2);
    }
    let (mut m, mut n, mut sa) = l.prev.a2;
    n += 1.0;
    if n <= s {
        sa += v;
        seed_set(&mut l.seed_a2, idx, v);
        if n == s {
            m = seed_mean(&l.seed_a2, s);
        }
    } else {
        m += d * (v - m);
    }
    l.cur.p1 = (x, count, sum);
    l.cur.a1 = (v, b, aa);
    l.cur.p2 = (o2, k, e2);
    l.cur.a2 = (m, n, sa);
    if o2.is_nan() || m.is_nan() || m == 0.0 {
        return Ok(Value::NA);
    }
    Ok(Value::Num(o2 / m))
}

// ---------------------------------------------------------------------------
// Third set: `ta.mode`, the percentiles, `ta.cmo`, `ta.max`, `ta.min`,
// `ta.iii`, `ta.wvad`.

/// Lower bound (`ed`): the first index whose value is not below `e`.
fn lower_bound(t: &[f64], e: f64) -> usize {
    let (mut r, mut n) = (0, t.len());
    while r < n {
        let i = (r + n) / 2;
        if t[i] < e {
            r = i + 1;
        } else {
            n = i;
        }
    }
    r
}

/// Upper bound (`Jm`): the first index whose value is above `e`.
fn upper_bound(t: &[f64], e: f64) -> usize {
    let (mut r, mut n) = (0, t.len());
    while r < n {
        let i = (r + n) / 2;
        if t[i] <= e {
            r = i + 1;
        } else {
            n = i;
        }
    }
    r
}

/// A `Map` key (SameValueZero: `-0` is `+0`).
fn map_key(e: f64) -> u64 {
    (e + 0.0).to_bits()
}

/// `ox`: counts per value and, per count, the values sorted.
#[derive(Debug, Clone, Default)]
struct Counts {
    counts: std::collections::HashMap<u64, u32>,
    by_count: std::collections::HashMap<u32, Vec<f64>>,
    max_count: u32,
}

impl Counts {
    fn add(&mut self, e: f64) {
        let r = self.counts.get(&map_key(e)).copied().unwrap_or(0);
        if r > 0 {
            if let Some(list) = self.by_count.get_mut(&r) {
                let i = lower_bound(list, e);
                if i < list.len() {
                    list.remove(i);
                }
            }
        }
        self.counts.insert(map_key(e), r + 1);
        let list = self.by_count.entry(r + 1).or_default();
        let i = upper_bound(list, e);
        list.insert(i, e);
        if r + 1 > self.max_count {
            self.max_count = r + 1;
        }
    }

    fn remove(&mut self, e: f64) {
        let r = self.counts.get(&map_key(e)).copied().unwrap_or(0);
        let empty = {
            let list = self.by_count.entry(r).or_default();
            let i = lower_bound(list, e);
            if i < list.len() {
                list.remove(i);
            }
            list.is_empty()
        };
        if r > 1 {
            self.counts.insert(map_key(e), r - 1);
            let list = self.by_count.entry(r - 1).or_default();
            let i = upper_bound(list, e);
            list.insert(i, e);
        } else {
            self.counts.remove(&map_key(e));
        }
        if r == self.max_count && empty {
            self.max_count -= 1;
        }
    }

    fn mode(&self) -> f64 {
        if self.max_count == 0 {
            return f64::NAN;
        }
        self.by_count
            .get(&self.max_count)
            .and_then(|l| l.first().copied())
            .unwrap_or(f64::NAN)
    }
}

/// `hm`: a window kept in step with a history, with an undo log for the
/// same bar's calls.
#[derive(Debug, Clone, Default)]
struct Synced {
    lo: usize,
    hi: usize,
    saved_lo: usize,
    saved_hi: usize,
    log: Vec<(bool, f64)>,
    counts: Counts,
}

impl Synced {
    fn commit(&mut self) {
        self.log.clear();
        self.saved_lo = self.lo;
        self.saved_hi = self.hi;
    }

    fn rollback(&mut self) {
        while let Some((added, n)) = self.log.pop() {
            if added {
                self.counts.remove(n);
            } else {
                self.counts.add(n);
            }
        }
        self.lo = self.saved_lo;
        self.hi = self.saved_hi;
    }

    fn add(&mut self, e: f64) {
        if !e.is_nan() {
            self.counts.add(e);
            self.log.push((true, e));
        }
    }

    fn remove(&mut self, e: f64) {
        if !e.is_nan() {
            self.counts.remove(e);
            self.log.push((false, e));
        }
    }

    /// `sync(history, r)`: the newest `r` values.
    fn sync(&mut self, h: &Hist, r: usize) {
        // Places from the very first value on.
        let i = h.count();
        let s = i.saturating_sub(r).max(h.v.base());
        if s >= self.hi || i <= self.lo {
            while self.lo < self.hi {
                let v = h.of(self.lo);
                self.lo += 1;
                self.remove(v);
            }
            self.lo = s;
            self.hi = s;
        }
        while self.hi > i {
            self.hi -= 1;
            let v = h.of(self.hi);
            self.remove(v);
        }
        while self.lo < s {
            let v = h.of(self.lo);
            self.lo += 1;
            self.remove(v);
        }
        while self.hi < i {
            let v = h.of(self.hi);
            self.hi += 1;
            self.add(v);
        }
        while self.lo > s {
            self.lo -= 1;
            let v = h.of(self.lo);
            self.add(v);
        }
    }
}

#[derive(Clone)]
struct ModeWindow {
    w: Window,
    counts: Synced,
}

/// `ta.mode` (`_G`): the smallest of the most frequent values of the
/// window (`ox`), warm-up by bar index.
fn mode(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let c = call.value(0);
    let idx = call.idx;
    let m = call.state(|| ModeWindow {
        w: Window::new(WindowKind::Values),
        counts: Synced::default(),
    });
    // `wr`: commit on a new bar, roll back a repeated call.
    if i >= 1.0 {
        if idx as i64 != m.w.last_idx {
            m.counts.commit();
        } else {
            m.counts.rollback();
        }
    }
    if !m.w.step(idx, &c, i, false) {
        return Ok(Value::NA);
    }
    if i.fract() != 0.0 {
        return Err(RunError::new(
            "not supported yet: ta.mode() of a fractional length",
        ));
    }
    m.counts.sync(&m.w.h, i as usize);
    Ok(Value::Num(if idx as f64 >= i - 1.0 {
        m.counts.counts.mode()
    } else {
        f64::NAN
    }))
}

/// One undoable change of `xm`.
#[derive(Debug, Clone)]
enum Undo {
    Put { at: usize, old: f64 },
    Unshift,
    Pop,
    Head,
    Insert { at: usize, nan: bool },
    Remove { at: usize, value: f64 },
}

/// `xm`: the sorted window of a percentile site (the carried, backfilled
/// history), with repeated calls in one execution accumulating (§4 T31).
#[derive(Clone)]
struct Percentile {
    arr: Vec<f64>,
    nan: usize,
    held: Vec<f64>,
    head: usize,
    carry: Carry,
    undo: Vec<Undo>,
    last_tick: Option<i64>,
}

impl Percentile {
    fn new() -> Percentile {
        Percentile {
            arr: Vec::new(),
            nan: 0,
            held: Vec::new(),
            head: 0,
            carry: Carry::new(0, false),
            undo: Vec::new(),
            last_tick: None,
        }
    }

    fn insert_at(&self, e: f64) -> usize {
        if self.nan == 0 && !e.is_nan() {
            return lower_bound(&self.arr, e);
        }
        let mut n = 0;
        while n < self.arr.len() && !(e <= self.arr[n]) {
            n += 1;
        }
        n
    }

    fn index_of(&self, e: f64) -> Option<usize> {
        if self.nan == 0 && !e.is_nan() {
            let n = lower_bound(&self.arr, e);
            return (n < self.arr.len() && self.arr[n] == e).then_some(n);
        }
        if e.is_nan() {
            return self.arr.iter().position(|v| v.is_nan());
        }
        self.arr.iter().position(|v| *v == e)
    }

    fn insert(&mut self, e: f64) {
        let r = self.insert_at(e);
        self.arr.insert(r, e);
        if e.is_nan() {
            self.nan += 1;
        }
        self.undo.push(Undo::Insert {
            at: r,
            nan: e.is_nan(),
        });
    }

    fn remove_value(&mut self, e: f64) {
        if let Some(r) = self.index_of(e) {
            self.arr.remove(r);
            if e.is_nan() {
                self.nan -= 1;
            }
            self.undo.push(Undo::Remove { at: r, value: e });
        }
    }

    fn drop_oldest(&mut self) {
        let e = self.held[self.head];
        self.head += 1;
        self.undo.push(Undo::Head);
        self.remove_value(e);
    }

    fn rollback(&mut self) {
        while let Some(u) = self.undo.pop() {
            match u {
                Undo::Put { at, old } => {
                    self.held[at] = old;
                    self.head += 1;
                }
                Undo::Unshift => {
                    self.held.remove(0);
                }
                Undo::Pop => {
                    self.held.pop();
                }
                Undo::Head => self.head -= 1,
                Undo::Insert { at, nan } => {
                    self.arr.remove(at);
                    if nan {
                        self.nan -= 1;
                    }
                }
                Undo::Remove { at, value } => {
                    self.arr.insert(at, value);
                    if value.is_nan() {
                        self.nan += 1;
                    }
                }
            }
        }
    }

    /// `step(idx, value, length, series, tick)`: the window when full.
    fn step(
        &mut self,
        (e, tick): (usize, i64),
        r: &Value,
        n: f64,
        i: Option<&TaSeries<'_>>,
    ) -> bool {
        let a = number(r);
        self.carry.push(e, &Value::Num(a), n, i);
        if self.carry.new_bar {
            self.undo.clear();
            if self.head > 1024 && self.head * 2 > self.held.len() {
                self.held.drain(..self.head);
                self.head = 0;
            }
        } else if self.last_tick != Some(tick) {
            self.rollback();
        }
        self.last_tick = Some(tick);
        let size = |p: &Percentile| (p.held.len() - p.head) as f64;
        while size(self) > n {
            self.drop_oldest();
        }
        while size(self) < n && self.carry.h.size() as f64 > size(self) + 1.0 {
            let l = self.carry.h.at(size(self) + 1.0);
            if self.head > 0 {
                self.head -= 1;
                let c = self.held[self.head];
                self.held[self.head] = l;
                self.undo.push(Undo::Put {
                    at: self.head,
                    old: c,
                });
            } else {
                self.held.insert(0, l);
                self.undo.push(Undo::Unshift);
            }
            self.insert(l);
        }
        self.insert(a);
        self.held.push(a);
        self.undo.push(Undo::Pop);
        if size(self) > n {
            self.drop_oldest();
        }
        size(self) >= n
    }
}

fn percentile(call: &mut TaCall<'_>, linear: bool) -> Result<Value, RunError> {
    let name = if linear {
        "percentile_linear_interpolation"
    } else {
        "percentile_nearest_rank"
    };
    positive_length(call, name, true)?;
    let a = len(call, 1);
    let o = len(call, 2);
    if !whole(a) {
        return Ok(Value::NA);
    }
    let idx = call.idx;
    let value = call.value(0);
    let source = call.args.first();
    let mut p = take_state(call.state, Percentile::new);
    let full = p.step((idx, call.tick), &value, a, source);
    let result = if !full || (idx as f64) < a - 1.0 {
        Value::NA
    } else {
        let t = &p.arr;
        let r = t.len() as f64;
        if linear {
            let n = min2(max2(o / 100.0 * r - 0.5, 0.0), r - 1.0);
            let i = n.floor();
            Value::Num(if i >= r - 1.0 {
                at(t, r - 1.0)
            } else {
                at(t, i) + (n - i) * (at(t, i + 1.0) - at(t, i))
            })
        } else {
            let n = min2(max2((o / 100.0 * r).ceil() - 1.0, 0.0), r - 1.0);
            // `t[NaN]` is `undefined`.
            if n.is_nan() {
                Value::Undef
            } else {
                Value::Num(at(t, n))
            }
        }
    };
    *call.state = Some(Box::new(p));
    Ok(result)
}

/// `ta.percentile_linear_interpolation` (`TG`).
fn percentile_linear(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    percentile(call, true)
}

/// `ta.percentile_nearest_rank` (`CG`).
fn percentile_nearest(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    percentile(call, false)
}

#[derive(Clone)]
struct Cmo {
    prev: CarryRing,
    up: Window,
    down: Window,
}

/// `ta.cmo` (`VW`).
fn cmo(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    let idx = call.idx;
    let c = call.value(0).to_number();
    let o = call.state(|| Cmo {
        prev: CarryRing::new(false),
        up: Window::new(WindowKind::Values),
        down: Window::new(WindowKind::Values),
    });
    o.prev.begin(idx);
    let u = if o.prev.ring.is_empty() {
        f64::NAN
    } else {
        o.prev.ring_at(0)
    };
    o.prev.push(idx, c, 1.0, None);
    let h = c - u;
    let p =
        o.up.step(idx, &Value::Num(if h >= 0.0 { h } else { 0.0 }), i, false);
    let d = o
        .down
        .step(idx, &Value::Num(if h >= 0.0 { 0.0 } else { -h }), i, false);
    if !p || !d {
        return Ok(Value::NA);
    }
    let f = o.up.sum + o.down.sum;
    Ok(Value::Num(if f == 0.0 {
        f64::NAN
    } else {
        100.0 * (o.up.sum - o.down.sum) / f
    }))
}

/// `ta.max` / `ta.min` (`pG`, `yG`): the extreme of every value so far.
fn extreme_so_far(call: &mut TaCall<'_>, max: bool) -> Result<Value, RunError> {
    let idx = call.idx;
    let s = call.value(0).to_number();
    let i = call.state(|| Count {
        last_idx: -1,
        prev: f64::NAN,
        current: f64::NAN,
    });
    if idx as i64 > i.last_idx {
        if i.last_idx >= 0 {
            i.prev = i.current;
        }
        i.last_idx = idx as i64;
    }
    let a = if s.is_nan() {
        i.prev
    } else if i.prev.is_nan() {
        s
    } else if max {
        max2(i.prev, s)
    } else {
        min2(i.prev, s)
    };
    i.current = a;
    Ok(Value::Num(a))
}

fn ta_max(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    extreme_so_far(call, true)
}

fn ta_min(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    extreme_so_far(call, false)
}

/// `ta.iii` (`nG`).
fn iii(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let r = call.price(BuiltinSeries::Close, 0);
    let n = call.price(BuiltinSeries::High, 0);
    let i = call.price(BuiltinSeries::Low, 0);
    let s = call.price(BuiltinSeries::Volume, 0);
    if r.is_nan() || n.is_nan() || i.is_nan() || s.is_nan() {
        return Ok(Value::NA);
    }
    let a = n - i;
    Ok(Value::Num(if a == 0.0 {
        f64::NAN
    } else {
        (2.0 * r - n - i) / a * s
    }))
}

/// `ta.wvad` (`dY`).
fn wvad(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let r = call.price(BuiltinSeries::Close, 0);
    let n = call.price(BuiltinSeries::Open, 0);
    let i = call.price(BuiltinSeries::High, 0);
    let s = call.price(BuiltinSeries::Low, 0);
    let a = call.price(BuiltinSeries::Volume, 0);
    if r.is_nan() || n.is_nan() || i.is_nan() || s.is_nan() || a.is_nan() {
        return Ok(Value::NA);
    }
    let o = i - s;
    Ok(Value::Num(if o == 0.0 {
        f64::NAN
    } else {
        (r - n) / o * a
    }))
}

// ---------------------------------------------------------------------------
// Fourth set: the volume family (`ta.accdist`, `ta.nvi`, `ta.pvi`,
// `ta.pvt`, `ta.wad`) and `ta.vwap`.

fn committed<'c>(call: &'c mut TaCall<'_>, start: f64) -> &'c mut Count {
    let idx = call.idx;
    let n = call.state(|| Count {
        last_idx: -1,
        prev: start,
        current: start,
    });
    if idx as i64 > n.last_idx {
        if n.last_idx >= 0 {
            n.prev = n.current;
        }
        n.last_idx = idx as i64;
    }
    n
}

/// `ta.accdist` (`RW`).
fn accdist(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = call.price(BuiltinSeries::Close, 0);
    let s = call.price(BuiltinSeries::High, 0);
    let a = call.price(BuiltinSeries::Low, 0);
    let o = call.price(BuiltinSeries::Volume, 0);
    let n = committed(call, 0.0);
    if i.is_nan() || s.is_nan() || a.is_nan() || o.is_nan() {
        n.current = n.prev;
        return Ok(Value::Num(n.prev));
    }
    let l = s - a;
    let c = if l != 0.0 {
        (i - a - (s - i)) / l * o
    } else {
        0.0
    };
    n.current = n.prev + c;
    Ok(Value::Num(n.current))
}

/// `ta.nvi` / `ta.pvi` (`bG`, `DG`): moved by the close's change on bars
/// whose volume fell (rose).
fn volume_index(call: &mut TaCall<'_>, rising: bool) -> Result<Value, RunError> {
    let z = |x: f64| if x.is_nan() { 0.0 } else { x };
    let l = z(call.price(BuiltinSeries::Close, 0));
    let c = z(call.price(BuiltinSeries::Close, 1));
    let u = z(call.price(BuiltinSeries::Volume, 0));
    let h = z(call.price(BuiltinSeries::Volume, 1));
    let n = committed(call, 1.0);
    let mut p = n.prev;
    let moved = if rising { u > h } else { u < h };
    if !(l == 0.0 || c == 0.0) && moved {
        let d = (l - c) / c;
        p += d * p;
    }
    n.current = p;
    Ok(Value::Num(p))
}

fn nvi(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    volume_index(call, false)
}

fn pvi(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    volume_index(call, true)
}

/// `ta.pvt` (`FG`): NaN on the first bar (v6).
fn pvt(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let idx = call.idx;
    let i = call.price(BuiltinSeries::Close, 0);
    let s = call.price(BuiltinSeries::Close, 1);
    let a = call.price(BuiltinSeries::Volume, 0);
    let n = committed(call, 0.0);
    let mut o = n.prev;
    if !i.is_nan() && !s.is_nan() && !a.is_nan() && s != 0.0 {
        o += (i - s) / s * a;
    }
    n.current = o;
    Ok(Value::Num(if idx == 0 { f64::NAN } else { o }))
}

/// `ta.wad` (`oY`).
fn wad(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = call.price(BuiltinSeries::Close, 0);
    let s = call.price(BuiltinSeries::High, 0);
    let a = call.price(BuiltinSeries::Low, 0);
    let o = call.price(BuiltinSeries::Close, 1);
    let n = committed(call, 0.0);
    if i.is_nan() || s.is_nan() || a.is_nan() {
        n.current = n.prev;
        return Ok(Value::Num(n.prev));
    }
    let mut l = 0.0;
    if !o.is_nan() {
        let u = math_max([s, o]);
        let h = math_min([a, o]);
        let p = i - o;
        if p > 0.0 {
            l = i - h;
        } else if p < 0.0 {
            l = i - u;
        }
    }
    n.current = n.prev + l;
    Ok(Value::Num(n.current))
}

#[derive(Clone, Copy, Default)]
struct VwapPart {
    pv: f64,
    volume: f64,
    ppv: f64,
    started: bool,
    session: Option<(f64, f64, f64)>,
}

#[derive(Clone)]
struct Vwap {
    last_idx: i64,
    prev: VwapPart,
    cur: VwapPart,
}

/// The calendar date of `t` in the symbol's time zone (`Ll`): UTC, a fixed
/// `UTC±h[:mm]` offset, or `Asia/Taipei` from 1980 on (+08:00 without
/// daylight time); anything else is not modelled.
fn session_date(t: f64, zone: Option<&str>) -> Result<(f64, f64, f64), RunError> {
    let zone = zone.unwrap_or("UTC");
    let r = zone.trim();
    let date = |ms: f64| {
        let days = (ms / 86_400_000.0).floor();
        crate::datetime::civil_from_days_pub(days)
    };
    if r == "UTC" || r == "GMT" || r == "Etc/UTC" {
        return Ok(date(t));
    }
    // `UTC` or `GMT` (any case), a sign, one or two hours, `:mm`.
    let upper = r.to_ascii_uppercase();
    if let Some(rest) = upper
        .strip_prefix("UTC")
        .or_else(|| upper.strip_prefix("GMT"))
    {
        let sign = match rest.chars().next() {
            Some('+') => 1.0,
            Some('-') => -1.0,
            _ => 0.0,
        };
        let body = rest.get(1..).unwrap_or("");
        let (h, m) = match body.split_once(':') {
            Some((h, m)) => (h, Some(m)),
            None => (body, None),
        };
        let digits = |s: &str, min: usize, max: usize| {
            s.len() >= min && s.len() <= max && s.bytes().all(|b| b.is_ascii_digit())
        };
        if sign != 0.0 && digits(h, 1, 2) && m.is_none_or(|m| digits(m, 2, 2)) {
            let h: f64 = h.parse().unwrap_or(0.0);
            let m: f64 = m.map_or(0.0, |m| m.parse().unwrap_or(0.0));
            return Ok(date(t + sign * (h * 60.0 + m) * 60_000.0));
        }
    }
    if zone == "Asia/Taipei" && t >= 315_532_800_000.0 {
        return Ok(date(t + 8.0 * 3_600_000.0));
    }
    Err(RunError::new(format!(
        "not supported yet: ta.vwap() in the time zone \"{zone}\" at this time"
    )))
}

/// `ta.vwap` (`sY`): sums since the session (the day in the symbol's time
/// zone) or the anchor began; with a third argument the bands.
fn vwap(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let idx = call.idx;
    let l = if call.args.is_empty() {
        call.price(BuiltinSeries::Hlc3, 0)
    } else {
        call.value(0).to_number()
    };
    let anchored = call.args.len() >= 2;
    let bands = call.args.len() >= 3;
    let anchor = anchored && call.value(1).truthy();
    let y = if bands {
        call.value(2).to_number()
    } else {
        f64::NAN
    };
    let c = call.price(BuiltinSeries::Volume, 0);
    let time = call.bars.bars[idx].time;
    let zone = call.syminfo.timezone.as_deref();
    let o = call.state(|| Vwap {
        last_idx: -1,
        prev: VwapPart::default(),
        cur: VwapPart::default(),
    });
    if idx as i64 > o.last_idx {
        if o.last_idx >= 0 {
            o.prev = o.cur;
        }
        o.last_idx = idx as i64;
    }
    let mut p = o.prev;
    let g = if anchored {
        anchor
    } else {
        let e = session_date(time, zone)?;
        let g = p.session != Some(e);
        p.session = Some(e);
        g
    };
    if g {
        p.pv = 0.0;
        p.volume = 0.0;
        p.ppv = 0.0;
        p.started = true;
    }
    if p.started {
        p.pv += l * c;
        p.volume += c;
        p.ppv += l * l * c;
    }
    o.cur = p;
    let v = if p.started && p.volume != 0.0 {
        p.pv / p.volume
    } else {
        f64::NAN
    };
    if !bands {
        return Ok(Value::Num(v));
    }
    let x = p.ppv / p.volume - v * v;
    let b = max2(x, 0.0).sqrt();
    Ok(tuple(&[v, v + y * b, v - y * b]))
}

/// `math.sum` (`IH`): the window of the site's finite values for a whole
/// length; otherwise the source's own history walked back (the first
/// `length` values that are not na).
fn math_sum(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    if i >= 1.0 && i.fract() == 0.0 && i.is_finite() {
        let c = call.value(0);
        let idx = call.idx;
        let w = call.state(|| Window::new(WindowKind::Values));
        return Ok(Value::Num(if w.step(idx, &c, i, false) {
            w.sum
        } else {
            f64::NAN
        }));
    }
    let s = &call.args[0];
    let (mut a, mut o) = (0.0, 0.0);
    let mut l = 0usize;
    while o < i && l <= call.idx {
        let c = s.get(l as f64);
        if !missing(&c) {
            a += c.to_number();
            o += 1.0;
        }
        l += 1;
    }
    Ok(Value::Num(if o < i { f64::NAN } else { a }))
}

impl BarRing {
    /// `readSlot(slot, bar)`.
    fn read_slot(&self, e: usize, r: f64) -> f64 {
        if self.by_call[e] || self.bars[e] == r {
            self.vals[e]
        } else {
            0.0
        }
    }

    /// `stalePrefill(slot, bar)`: a prefilled value of another bar.
    fn stale_prefill(&self, e: usize, r: f64) -> bool {
        !self.by_call[e] && self.bars[e] >= 0.0 && self.bars[e] != r
    }
}

/// `_x`: the ring of `ta.rci` with its values sorted (slot by slot).
#[derive(Clone)]
struct Rci {
    length: f64,
    ring: BarRing,
    vals: Vec<f64>,
    slots: Vec<usize>,
    index: Option<usize>,
    result: Option<f64>,
    previous_result: f64,
    previous_slot: (f64, f64, bool),
    written: bool,
}

impl Rci {
    fn new(length: f64, idx: usize, source: Option<&TaSeries<'_>>) -> Result<Rci, RunError> {
        let mut ring = BarRing::new(length)?;
        ring.prefill(idx as f64, source);
        let mut r = Rci {
            length,
            ring,
            vals: Vec::new(),
            slots: Vec::new(),
            index: None,
            result: None,
            previous_result: f64::NAN,
            previous_slot: (0.0, -1.0, false),
            written: false,
        };
        for i in 0..r.ring.vals.len() {
            let v = r.ring.vals[i];
            r.insert(v, i);
        }
        Ok(r)
    }

    fn insert(&mut self, e: f64, r: usize) {
        if e.is_nan() {
            return;
        }
        let n = upper_bound(&self.vals, e);
        self.vals.insert(n, e);
        self.slots.insert(n, r);
    }

    fn remove(&mut self, e: f64, r: usize) {
        if e.is_nan() {
            return;
        }
        let mut n = lower_bound(&self.vals, e);
        while n < self.slots.len() && self.slots[n] != r {
            n += 1;
        }
        if n < self.slots.len() {
            self.vals.remove(n);
            self.slots.remove(n);
        }
    }

    /// `step(idx, value)`: `false` for a na value (the bar's slot restored).
    fn step(&mut self, e: usize, r: f64) -> bool {
        let i = self.ring.slot(e as f64);
        if self.index != Some(e) {
            self.index = Some(e);
            self.previous_result = self.result.unwrap_or(f64::NAN);
            self.previous_slot = (self.ring.vals[i], self.ring.bars[i], self.ring.by_call[i]);
            self.written = false;
        }
        if r.is_nan() {
            if self.written {
                let v = self.ring.vals[i];
                self.remove(v, i);
                (self.ring.vals[i], self.ring.bars[i], self.ring.by_call[i]) = self.previous_slot;
                let v = self.ring.vals[i];
                self.insert(v, i);
                self.written = false;
            }
            return false;
        }
        let v = self.ring.vals[i];
        self.remove(v, i);
        self.ring.write(e as f64, r);
        self.insert(r, i);
        self.written = true;
        true
    }
}

/// `VG`: Spearman's rank correlation of the values (oldest first) with
/// time, ties within 1e-10 sharing their mean rank.
fn rank_correlation(t: &[f64], e: usize) -> f64 {
    let mut r: Vec<usize> = (0..t.len()).collect();
    r.sort_by(|&l, &c| {
        let d = t[l] - t[c];
        d.partial_cmp(&0.0).unwrap_or(std::cmp::Ordering::Equal)
    });
    let mut n = vec![0.0; e];
    let mut l = 0;
    while l < e {
        let mut c = l;
        while c + 1 < e && (t[r[c + 1]] - t[r[l]]).abs() <= 1e-10 {
            c += 1;
        }
        let u = (l + c) as f64 / 2.0 + 1.0;
        for h in l..=c {
            n[r[h]] = u;
        }
        l = c + 1;
    }
    let i = (e as f64 + 1.0) / 2.0;
    let (mut s, mut a, mut o) = (0.0, 0.0, 0.0);
    for (l, rank) in n.iter().enumerate() {
        let c = l as f64 + 1.0 - i;
        let u = rank - i;
        s += c * u;
        a += c * c;
        o += u * u;
    }
    let e = e as f64;
    if o == 0.0 {
        f64::NAN
    } else {
        s / e * 100.0 / ((a / e).sqrt() * (o / e).sqrt())
    }
}

/// `ta.rci` (`jG`): the rank correlation index of the window of the calls
/// (prefilled from the source on a new state).
fn rci(call: &mut TaCall<'_>) -> Result<Value, RunError> {
    let i = len(call, 1);
    if !whole(i) {
        return Ok(Value::NA);
    }
    let l = call.idx;
    let c = call.value(0);
    let source = call.args.first();
    let mut o = match call
        .state
        .take()
        .and_then(|b| b.into_any().downcast::<Rci>().ok())
    {
        Some(o) if o.length == i => *o,
        _ => Rci::new(i, l, source)?,
    };
    let value = match c {
        Value::Undef | Value::Null => f64::NAN,
        v => v.to_number(),
    };
    let result = rci_value(&mut o, l, value, i);
    o.result = Some(result);
    *call.state = Some(Box::new(o));
    Ok(Value::Num(result))
}

fn rci_value(o: &mut Rci, l: usize, c: f64, i: f64) -> f64 {
    if !o.step(l, c) {
        return o.previous_result;
    }
    if i < 2.0 || (l as f64) < i {
        return f64::NAN;
    }
    let n = i as usize;
    let u = &o.ring;
    let h = u.vals.len();
    let p = u.slot(l as f64);
    let mut d = false;
    for v in 0..n {
        let k = (p + h - v % h) % h;
        let e = u.read_slot(k, l as f64 - v as f64);
        if (l as f64) - (v as f64) < 0.0 {
            return f64::NAN;
        }
        if e.is_nan() || u.stale_prefill(k, l as f64 - v as f64) {
            d = true;
        }
    }
    if d {
        let mut values = Vec::with_capacity(n);
        let mut e = i - 1.0;
        while e >= 0.0 {
            let x = u.read(l as f64 - e);
            // `x || 0`: NaN and -0 are 0.
            values.push(if x.is_nan() || x == 0.0 { 0.0 } else { x });
            e -= 1.0;
        }
        return rank_correlation(&values, n);
    }
    let f = (p + 1) % h;
    let g = (i + 1.0) / 2.0;
    let (mut s, mut y, mut x) = (0.0, 0.0, 0.0);
    for v in 0..n {
        let k = v as f64 + 1.0 - g;
        y += k * k;
    }
    let b = &o.vals;
    let a = &o.slots;
    let mut v = 0;
    let mut k = 0.0;
    while v < b.len() {
        let mut e = v;
        let mut count = if a[v] == f { 0.0 } else { 1.0 };
        while e + 1 < b.len() && (b[e + 1] - b[v]).abs() <= 1e-10 {
            e += 1;
            if a[e] != f {
                count += 1.0;
            }
        }
        let rank = k + (count - 1.0) / 2.0 + 1.0 - g;
        for &slot in &a[v..=e] {
            if slot == f {
                continue;
            }
            let m = (p + h - slot) % h;
            s += (i - m as f64 - g) * rank;
            x += rank * rank;
        }
        k += count;
        v = e + 1;
    }
    if x == 0.0 {
        f64::NAN
    } else {
        s / i * 100.0 / ((y / i).sqrt() * (x / i).sqrt())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The interpreter has room for as many arguments (`Vm::ta_call`).
    #[test]
    fn no_more_than_eight_arguments() {
        assert!(DEFS.iter().all(|d| d.params.len() <= 8));
    }

    /// What a history leaves out no window reads, and every sum over one stays the same to
    /// the last bit, also of a bar that is updated.
    #[test]
    fn a_history_leaves_old_values_out() {
        let value = |i: usize| match i % 97 {
            0 => f64::NAN,
            _ => ((i * 7919) % 10_007) as f64 / 37.0,
        };
        for longest in [1.0, 300.0, 4_999.0] {
            let (mut all, mut some) = (Hist::new(2), Hist::new(2));
            let mut counts = [Synced::default(), Synced::default()];
            let mut most = 0;
            for i in 0..30_000 {
                some.keep_for(longest);
                some.compact();
                counts.iter_mut().for_each(Synced::commit);
                // Its first value, taken back, then its last.
                for v in [f64::from(i as u32), value(i)] {
                    let mut again = some.clone();
                    let before = (all.end(), some.end());
                    all.push(v);
                    some.push(v);
                    if v.to_bits() != value(i).to_bits() {
                        all.truncate(before.0);
                        again.take_over(&mut some);
                        some = again;
                        assert_eq!(some.end(), before.1);
                    }
                }
                most = most.max(some.size());
                if i as f64 >= longest && i % 13 == 0 {
                    for n in [1.0, longest] {
                        let of = |h: &Hist| {
                            let sums = [h.sum(n), h.wsum(n), h.nas(n), h.at(n - 1.0)];
                            sums.map(f64::to_bits)
                        };
                        assert_eq!(of(&all), of(&some), "{n} at {i}");
                    }
                }
                let r = longest as usize;
                counts[0].sync(&all, r);
                counts[1].sync(&some, r);
                if i % 1_000 == 999 {
                    let [a, b] = &counts;
                    assert_eq!(a.counts.mode().to_bits(), b.counts.mode().to_bits());
                    assert!(all
                        .view(longest)
                        .iter()
                        .map(|v| v.to_bits())
                        .eq(some.view(longest).iter().map(|v| v.to_bits())));
                }
            }
            assert_eq!(all.end(), 30_000);
            assert!(most <= 12_289, "{longest}: {most}");
        }
    }
}
