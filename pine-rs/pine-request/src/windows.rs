// SPDX-License-Identifier: AGPL-3.0-only

//! How many bars a request gets (`calc_bars_count`, `DESIGN-M3.md` §M2.2;
//! `web/src/pine-request-history.ts`, `stockRequestDepth` of
//! `web/src/pine-requests.ts`).
//!
//! All requests of a symbol and a timeframe share the widest window any of them
//! asks for. One that asks for more than an earlier one got marks the pass: it
//! runs to its end (what it asks for on the way counts too), and then the whole
//! script runs again with the windows it left.

use std::cell::{Cell, RefCell};
use std::collections::HashMap;

use pine_std::timeframe::{self, Timeframe};
use pine_vm::{RunError, Value};

use crate::{unsupported, Chart};

/// `mu`: no request has more bars.
pub const MOST: f64 = 100_000.0;

/// Whose bars a request is of.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Whose {
    /// Another dataset than the caller's.
    Shared,
    /// The chart's, asked for by the chart.
    Chart,
    /// Its caller's own, on the bars of a request.
    Own,
}

/// How often a script runs again.
const PASSES: u32 = 40;

/// A dataset: the symbol and the normalised timeframe.
type Key = (String, String);

/// The windows of a run, kept from one pass to the next.
pub struct Windows {
    /// `calculatedBars`: `indicator(calc_bars_count=)`, 0 without one.
    declared: f64,
    /// The seconds of the chart's bars (a month 31 days); `None` for ticks.
    chart: Option<f64>,
    /// `None`: all bars.
    widest: RefCell<HashMap<Key, Option<f64>>>,
    /// `chartDepth`.
    chart_depth: Cell<f64>,
    /// `replay`.
    wider: Cell<bool>,
    passes: Cell<u32>,
    /// The windows a try of the script left: the first pass has them from the start.
    expected: RefCell<HashMap<Key, Option<f64>>>,
    expected_chart: Cell<f64>,
    /// These saved a pass.
    spared: Cell<bool>,
}

/// The wider one of two windows (`None`: all bars).
fn wider_of(a: Option<f64>, b: Option<f64>) -> Option<f64> {
    a.zip(b).map(|(a, b)| a.max(b))
}

/// `depthSeconds`: months of 31 days.
fn seconds(tf: Timeframe) -> Option<f64> {
    let unit = match tf.unit {
        "" => 60.0,
        "S" => 1.0,
        "D" => 86_400.0,
        "W" => 604_800.0,
        "M" => 2_678_400.0,
        _ => return None,
    };
    Some(unit * f64::from(tf.multiplier))
}

impl Windows {
    pub fn new(chart: &Chart) -> Windows {
        Windows {
            declared: chart.declared,
            chart: timeframe::runtime(&chart.timeframe).and_then(seconds),
            widest: RefCell::default(),
            chart_depth: Cell::new(0.0),
            wider: Cell::new(false),
            passes: Cell::new(0),
            expected: RefCell::default(),
            expected_chart: Cell::new(0.0),
            spared: Cell::new(false),
        }
    }

    /// Takes the windows that a try of the script came to (`RequestEnv::tried`).
    pub fn expect(&self, tried: &Windows) {
        *self.expected.borrow_mut() = tried.widest.take();
        self.expected_chart.set(tried.chart_depth.get());
    }

    /// Whether the pass would have come to an end that makes it run again without the
    /// windows it was given.
    pub fn spared(&self) -> bool {
        self.spared.take()
    }

    pub fn chart_bars(&self) -> f64 {
        if self.declared > 0.0 {
            let chart = f64::max(self.chart_depth.get(), self.expected_chart.get());
            f64::max(self.declared, chart)
        } else {
            0.0
        }
    }

    /// `requestHistoryDepth`: the argument, else what the declaration's bars
    /// come to in this timeframe.
    ///
    /// `coded`: an error has its number (`request.security_lower_tf()`).
    fn wanted(
        &self,
        frame: Timeframe,
        argument: Option<f64>,
        coded: bool,
    ) -> Result<Option<f64>, RunError> {
        if let Some(n) = argument {
            if n <= 0.0 {
                return Err(RunError::new(format!(
                    "Invalid value of the 'calc_bars_count' argument ({}) in the 'request.security' function. It must be > 0.{}",
                    Value::Num(n),
                    if coded { " (RE10001)" } else { "" }
                )));
            }
            if n.fract() != 0.0 {
                return Err(unsupported("a calc_bars_count that is not a whole number"));
            }
            return Ok(Some(n.min(MOST)));
        }
        if self.declared == 0.0 {
            return Ok(None);
        }
        let (Some(chart), Some(source)) = (self.chart, seconds(frame)) else {
            return Ok(None);
        };
        let bars = (self.declared * chart / source).floor();
        Ok(Some(bars.min(MOST)))
    }

    /// `stockRequestDepth`.
    pub fn depth(
        &self,
        ticker: &str,
        timeframe: &str,
        argument: Option<f64>,
        coded: bool,
        whose: Whose,
    ) -> Result<Option<f64>, RunError> {
        let Some(frame) = timeframe::runtime(timeframe) else {
            return Err(RunError::new(format!("Pine 週期語法無效：{timeframe}")));
        };
        let wanted = self.wanted(frame, argument, coded)?;
        if self.declared > 0.0 {
            match whose {
                Whose::Chart => {
                    // `includeChartBars`.
                    let known = f64::max(self.declared, self.chart_depth.get());
                    if let Some(n) = wanted.filter(|n| *n > known) {
                        match n > self.chart_bars() {
                            true => self.wider.set(true),
                            false => self.spared.set(true),
                        }
                        self.chart_depth.set(n);
                    }
                    return Ok(None);
                }
                Whose::Own => return Ok(wanted),
                Whose::Shared => {}
            }
        }
        let key = (ticker.to_string(), frame.name());
        let expected = self.expected.borrow().get(&key).copied();
        let given = |window| expected.map_or(window, |e| wider_of(window, e));
        let mut widest = self.widest.borrow_mut();
        Ok(match widest.get(&key).copied() {
            Some(None) => None,
            Some(Some(known)) if wanted.is_some_and(|n| n <= known) => given(Some(known)),
            known => {
                if let Some(known) = known {
                    match given(known) == given(wanted) {
                        true => self.spared.set(true),
                        false => self.wider.set(true),
                    }
                }
                widest.insert(key, wanted);
                given(wanted)
            }
        })
    }

    /// Whether a request asked for more bars than an earlier one got.
    pub fn wanting(&self) -> bool {
        self.wider.get()
    }

    /// Whether the pass that ended runs again. A window only grows, so passes
    /// come to an end; one that grows by a bar in each would take too many.
    pub fn again(&self) -> Result<bool, RunError> {
        // Not as wide as the try had them: they are to be as the script has them.
        let expected = self.expected.take();
        let widest = self.widest.borrow();
        let unasked = expected
            .iter()
            .any(|(k, e)| widest.get(k).is_some_and(|w| w != e));
        if unasked || self.expected_chart.take() > self.chart_depth.get() {
            self.wider.set(true);
        }
        drop(widest);
        if !self.wider.take() {
            return Ok(false);
        }
        self.passes.set(self.passes.get() + 1);
        match self.passes.get() > PASSES {
            true => Err(unsupported("requests whose calc_bars_count keeps growing")),
            false => Ok(true),
        }
    }
}

#[cfg(test)]
mod tests {
    use std::rc::Rc;

    use super::*;

    fn windows(declared: f64, timeframe: &str) -> Windows {
        Windows::new(&Chart {
            ticker: "X".into(),
            tickerid: pine_vm::Value::str("X"),
            timeframe: timeframe.into(),
            info: Default::default(),
            session: None,
            light: false,
            limit: 40,
            declared,
            given: Rc::default(),
            data: false,
            now: 0.0,
            fixed: false,
        })
    }

    fn shared(w: &Windows, timeframe: &str, n: Option<f64>) -> Option<f64> {
        w.depth("X", timeframe, n, false, Whose::Shared)
            .expect("a window")
    }

    /// The requests of a dataset share the widest window; a later wider one
    /// makes the script run again.
    #[test]
    fn the_widest_window_counts() {
        let w = windows(0.0, "1D");
        assert_eq!(shared(&w, "60", Some(20.0)), Some(20.0));
        assert_eq!(shared(&w, "60", Some(5.0)), Some(20.0));
        assert_eq!(w.again(), Ok(false));
        assert_eq!(shared(&w, "60", Some(30.0)), Some(30.0));
        assert_eq!(w.again(), Ok(true));
        assert_eq!(shared(&w, "60", Some(20.0)), Some(30.0));
        assert_eq!(w.again(), Ok(false));
        // All bars, for good.
        assert_eq!(shared(&w, "60", None), None);
        assert_eq!(shared(&w, "60", Some(50.0)), None);
        assert_eq!(w.again(), Ok(true));
        // `1D` and `D` are one dataset, `15` another.
        assert_eq!(shared(&w, "1D", Some(3.0)), Some(3.0));
        assert_eq!(shared(&w, "D", Some(2.0)), Some(3.0));
        assert_eq!(shared(&w, "15", Some(2.0)), Some(2.0));
    }

    /// What a try came to saves the pass that finds the widest window out; one that
    /// is wider than the script's own does not stay.
    #[test]
    fn windows_a_try_found() {
        let tried = windows(0.0, "1D");
        shared(&tried, "60", Some(20.0));
        shared(&tried, "60", Some(30.0));
        assert_eq!(tried.again(), Ok(true));
        let w = windows(0.0, "1D");
        w.expect(&tried);
        assert_eq!(shared(&w, "60", Some(20.0)), Some(30.0));
        assert_eq!(shared(&w, "60", Some(30.0)), Some(30.0));
        assert!(w.spared());
        assert_eq!(w.again(), Ok(false));
        let tried = windows(0.0, "1D");
        shared(&tried, "60", None);
        let w = windows(0.0, "1D");
        w.expect(&tried);
        assert_eq!(shared(&w, "60", Some(20.0)), None);
        assert!(!w.spared());
        assert_eq!(w.again(), Ok(true));
        assert_eq!(shared(&w, "60", Some(20.0)), Some(20.0));
        assert_eq!(w.again(), Ok(false));
    }

    /// `indicator(calc_bars_count = 10)`: as many bars as those come to, a
    /// month having 31 days.
    #[test]
    fn a_declaration_counts_for_every_request() {
        let w = windows(10.0, "1D");
        assert_eq!(shared(&w, "60", None), Some(240.0));
        assert_eq!(shared(&w, "1M", None), Some(0.0));
        assert_eq!(shared(&w, "W", None), Some(1.0));
        // The chart's own bars: it gets more of them.
        assert_eq!(
            w.depth("X", "1D", Some(25.0), false, Whose::Chart),
            Ok(None)
        );
        assert_eq!(w.chart_bars(), 25.0);
        assert_eq!(w.again(), Ok(true));
        assert_eq!(
            w.depth("X", "1D", Some(7.0), false, Whose::Own),
            Ok(Some(7.0))
        );
    }

    #[test]
    fn counts_that_are_refused() {
        let w = windows(0.0, "1D");
        for (n, message) in [
            (0.0, "Invalid value of the 'calc_bars_count' argument (0) in the 'request.security' function. It must be > 0."),
            (-2.0, "Invalid value of the 'calc_bars_count' argument (-2) in the 'request.security' function. It must be > 0."),
            (2.5, "not supported yet: a calc_bars_count that is not a whole number"),
        ] {
            let e = w.depth("X", "60", Some(n), false, Whose::Shared).expect_err("refused");
            assert_eq!(e.message, message);
        }
        for i in 1..100 {
            shared(&w, "60", Some(f64::from(i)));
            if let Err(e) = w.again() {
                assert_eq!(i, 42);
                assert!(
                    e.message.starts_with("not supported yet: "),
                    "{}",
                    e.message
                );
                return;
            }
        }
        panic!("it goes on");
    }
}
