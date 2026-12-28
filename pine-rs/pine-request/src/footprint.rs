// SPDX-License-Identifier: AGPL-3.0-only

//! `request.footprint()` (PineTS 0.13.1, Copyright (C) 2026 LuxAlgo: `MW`, `Q6`
//! of the bundle; `stockCountFootprint` of `web/src/pine-requests.ts`): the
//! volume at each price of the bars of a run, read at its first call for all of
//! them, and the object it makes of a bar's.

use std::collections::HashMap;

use pine_num::js::number_to_string;
use pine_std::footprint::{build, Level, Rows};
use pine_vm::{DataCall, RunError, Value};

use crate::{unsupported, Caller};

/// What a run has read, by the opening of the bars, and what it has made of it.
#[derive(Default)]
pub(crate) struct Bars {
    levels: HashMap<u64, Vec<Level>>,
    built: HashMap<u64, Value>,
    /// The version of the run's bars they were read for (`loadedVersion`).
    version: u32,
    warned: bool,
}

/// The read (`read('footprints', [symbol, timeframe, range])`).
#[derive(Debug, Clone, Copy)]
pub struct FootprintRange {
    pub from: f64,
    /// The end and how many bars there are: not of what is read once the bars went on.
    pub to: Option<f64>,
    pub limit: Option<usize>,
    pub ticks: f64,
}

/// The volume at each price of a bar.
#[derive(Debug, Clone)]
pub struct FootprintBar {
    pub open_time: f64,
    pub levels: Vec<Level>,
}

impl Caller<'_> {
    pub(crate) fn footprint_of(&self, call: &DataCall<'_>) -> Result<Value, RunError> {
        let given = |i: usize, other: f64| match call.args.get(i) {
            None | Some(Value::Undef) => other,
            Some(Value::Num(n)) => *n,
            Some(_) => f64::NAN,
        };
        let ticks = given(0, f64::NAN).trunc();
        let (area, imbalance) = (given(1, 70.0), given(2, 300.0));
        let timeframe = match self.timeframe.as_str() {
            "1D" | "1W" | "1M" => &self.timeframe[1..],
            other => other,
        };
        let numbers = [ticks, area, imbalance].map(number_to_string);
        let key = format!("{}\n{timeframe}\n{}", self.ticker.text, numbers.join("|"));
        let mut one = self.env.footprint.borrow_mut();
        if one.as_ref().is_some_and(|k| *k != key) {
            return Err(RunError::new(
                "The script executes too many request.footprint() function calls.",
            ));
        }
        *one = Some(key);
        drop(one);
        let names = ["ticks_per_row", "va_percent", "imbalance_percent"];
        for (name, value) in names.iter().zip([ticks, area, imbalance]) {
            if value < 0.0 {
                return Err(RunError::new(format!(
                    "Invalid value of the '{name}' argument ({}) in the 'request.footprint' function. It must be >= 0.",
                    number_to_string(value)
                )));
            }
        }
        if ticks.is_nan() || ticks <= 0.0 {
            return Ok(Value::NA);
        }
        let info = &call.state.syminfo;
        let Some(mintick) = info.mintick.filter(|m| *m > 0.0) else {
            return Err(unsupported(
                "request.footprint() of a symbol without a tick",
            ));
        };
        let state = call.state;
        let bar = &state.bars.bars[state.idx];
        let mut known = self.footprints.borrow_mut();
        let bars = match &mut *known {
            Some(bars) => {
                // From this bar on they are read again (`kl` with its opening).
                if state.version > bars.version {
                    let range = FootprintRange {
                        from: bar.time,
                        to: None,
                        limit: None,
                        ticks,
                    };
                    self.read_footprints(call, range, bars)?;
                }
                bars
            }
            None => {
                let all = &state.bars.bars;
                let (Some(first), Some(last)) = (all.first(), all.last()) else {
                    return Err(unsupported("request.footprint() without bars"));
                };
                let range = FootprintRange {
                    from: first.time,
                    to: Some(last.close_time),
                    limit: Some(all.len()),
                    ticks,
                };
                let mut bars = Bars::default();
                self.read_footprints(call, range, &mut bars)?;
                known.insert(bars)
            }
        };
        let at = bar.time.to_bits();
        let Some(levels) = bars.levels.get(&at) else {
            return Ok(Value::NA);
        };
        let make = || {
            let prefix = self.info.text("prefix").unwrap_or("");
            let rows = Rows {
                ticks,
                mintick,
                // `Math.min`, NaN with NaN.
                value_area: if area > 100.0 { 100.0 } else { area },
                imbalance,
                taiwan: matches!(prefix, "TWSE" | "TWSE_DLY" | "TPEX"),
                pricescale: info.pricescale.unwrap_or(f64::NAN),
                minmove: info.minmove.unwrap_or(f64::NAN),
            };
            build(levels, &rows, bar.low, bar.high)
        };
        Ok(bars.built.entry(at).or_insert_with(make).clone())
    }

    fn read_footprints(
        &self,
        call: &DataCall<'_>,
        range: FootprintRange,
        bars: &mut Bars,
    ) -> Result<(), RunError> {
        let symbol = self.ticker.text.split(';').next().unwrap_or("");
        let read = self
            .env
            .provider
            .footprints(symbol, &self.timeframe, &range);
        // Where they cannot be read there is a warning, and every bar is na.
        let read = match read {
            Err(e) if e.message.starts_with("not supported yet") => {
                return Err(RunError::new(e.message))
            }
            Err(e) => {
                if !std::mem::replace(&mut bars.warned, true) {
                    let what = "request.footprint(): footprint data could not be loaded";
                    let what = format!("{what} ({})", e.message);
                    self.warn(call.state, "request.footprint", what);
                }
                Vec::new()
            }
            Ok(read) => read,
        };
        for bar in read {
            let at = bar.open_time.to_bits();
            bars.levels.insert(at, bar.levels);
            bars.built.remove(&at);
        }
        bars.version = call.state.version;
        Ok(())
    }
}
