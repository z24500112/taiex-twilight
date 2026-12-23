// SPDX-License-Identifier: AGPL-3.0-only

//! Which requested bar a bar of the caller gets (`DESIGN-M3.md` §M3.1), and
//! the value there.

use std::rc::Rc;

use pine_std::timeframe::Timeframe;
use pine_vm::calendar::{self, Zone};
use pine_vm::{BarData, Captured, RunError, SecurityCall, State, Value};

use crate::align::{Cursor, Span};
use crate::{periods, taiwan_stock, unsupported, Asked, Caller, Dataset, Range, RequestEnv};

/// Where a site's values come from.
pub enum Values {
    /// The slice's capture, one value a bar.
    Captured(Captured),
    /// Candle columns (§M1.4).
    Columns {
        bars: Rc<BarData>,
        columns: Vec<Column>,
        tuple: bool,
    },
    /// No such symbol, which the call ignores: na.
    Missing,
}

/// A value read without a script.
pub enum Column {
    Price(pine_vm::BuiltinSeries, u32),
    /// A field of the symbol, on every bar.
    Fixed(Value),
}

/// How a bar finds its requested bar (§M3.1).
pub enum Place {
    /// The caller's own bars, but for the first few.
    Same { ahead: usize },
    Lower {
        dataset: Rc<Dataset>,
        cursor: Cursor,
        lookahead: bool,
        calendar_child: bool,
    },
    Higher {
        dataset: Rc<Dataset>,
        cursor: Cursor,
        lookahead: bool,
    },
    /// Lookahead by calendar: the chart bar's day (or its week's opening
    /// day) in the periods of the dataset (§M3.4 d); `fallback` where it has
    /// none.
    Calendar {
        dataset: Rc<Dataset>,
        cursor: Cursor,
        fallback: Cursor,
        zone: Zone,
        by_week_open: bool,
    },
}

impl Caller<'_> {
    /// Which rule finds the bars of a dataset.
    pub(crate) fn place(
        &self,
        call: &SecurityCall<'_>,
        dataset: &Rc<Dataset>,
        own: Timeframe,
        asked: &Asked<'_>,
        lower: bool,
    ) -> Result<Place, RunError> {
        let dataset = Rc::clone(dataset);
        let cursor = Cursor::default();
        let lookahead = call.lookahead();
        let source = dataset.frame;
        if lower {
            // `usesTaiwanCalendarChild`.
            let calendar_child = matches!(own.unit, "W" | "M")
                && source.unit == "D"
                && source.multiplier == 1
                && taiwan_stock(&self.ticker)
                && taiwan_stock(asked.ticker);
            return Ok(Place::Lower {
                dataset,
                cursor,
                lookahead,
                calendar_child,
            });
        }
        let zones = [&self.info, &dataset.info].map(|i| i.text("timezone").unwrap_or(""));
        let once = |tf: Timeframe, unit: &str| tf.unit == unit && tf.multiplier == 1;
        let by_week_open = zones == ["Asia/Taipei"; 2] && once(own, "W") && once(source, "M");
        // `calendarLookaheadIndex`, `createDailyLookahead`.
        let calendar = lookahead
            && (by_week_open || once(own, "D"))
            && (matches!(source.unit, "W" | "M") || once(source, "D"));
        if !calendar {
            return Ok(Place::Higher {
                dataset,
                cursor,
                lookahead,
            });
        }
        let [zone, source_zone] = zones.map(calendar::zone);
        if matches!(zone, Zone::Unknown) || dataset.keys(source_zone).is_err() {
            return Err(unsupported("the calendar of this time zone"));
        }
        Ok(Place::Calendar {
            dataset,
            cursor,
            fallback: Cursor::default(),
            zone,
            by_week_open,
        })
    }
}

impl Dataset {
    /// The key of each bar: the exchange day its close falls on, for weeks
    /// and months the last day of its period.
    fn keys(&self, zone: Zone) -> Result<Option<&[i64]>, ()> {
        if self.keys.get().is_none() {
            let mut keys = Some(Vec::with_capacity(self.bars.len()));
            for bar in &self.bars.bars {
                match (
                    periods::exchange_day(bar.close_time - 1.0, zone)?,
                    &mut keys,
                ) {
                    (Some(day), Some(keys)) => keys.push(self.key(day)),
                    _ => keys = None,
                }
            }
            let _ = self.keys.set(keys);
        }
        Ok(self.keys.get().and_then(Option::as_deref))
    }

    fn key(&self, day: i64) -> i64 {
        if self.frame.unit == "D" {
            day
        } else {
            periods::period_end(day, self.frame)
        }
    }
}

impl Place {
    /// The requested bar of the caller's bar.
    pub fn index(&self, chart: &State) -> Result<Option<usize>, RunError> {
        let bar = &chart.bars.bars[chart.idx];
        let at = Span {
            open: bar.time,
            close: bar.close_time,
        };
        Ok(match self {
            Place::Same { ahead } => chart.idx.checked_sub(*ahead),
            Place::Lower {
                dataset: d,
                cursor,
                lookahead,
                calendar_child,
            } => cursor.lower(&d.bars, d.sorted, at, *lookahead, *calendar_child),
            Place::Higher {
                dataset: d,
                cursor,
                lookahead,
            } => cursor.higher(&d.bars, d.sorted, at, *lookahead),
            Place::Calendar {
                dataset: d,
                cursor,
                fallback,
                zone,
                by_week_open,
            } => {
                if d.bars.is_empty() {
                    return Ok(None);
                }
                // The week's opening counts for a month, else the bar's
                // close; an instant on the boundary is the day before's.
                let stamp = if *by_week_open {
                    at.open
                } else {
                    at.close - 1.0
                };
                let day = periods::exchange_day(stamp, *zone)
                    .map_err(|()| unsupported("the calendar of this time zone"))?;
                match (day, d.keys.get().and_then(Option::as_deref)) {
                    (Some(day), Some(keys)) => cursor.calendar(keys, d.sorted, d.key(day)),
                    // `mergePriceSpan(bars, open, open + 1, …)`.
                    _ if *by_week_open => {
                        let week = Span {
                            open: at.open,
                            close: at.open + 1.0,
                        };
                        fallback.higher(&d.bars, d.sorted, week, true)
                    }
                    _ => fallback.higher(&d.bars, d.sorted, at, true),
                }
            }
        })
    }

    /// `stockFirstIntrabarOutsideWindow`: with lookahead the first intrabar of
    /// a limited window was chosen, although the bar ahead of it, which is not
    /// in the window, closed in the caller's bar too (R18).
    pub fn outside_window(&self, env: &RequestEnv<'_>, chart: &State) -> Result<bool, RunError> {
        let Place::Lower {
            dataset: d,
            lookahead: true,
            ..
        } = self
        else {
            return Ok(false);
        };
        let bar = &chart.bars.bars[chart.idx];
        let first = d.bars.bars[0].time;
        if first <= bar.time {
            return Ok(false);
        }
        if d.earlier.get().is_none() {
            let range = Range {
                from: None,
                to: first - 1.0,
                limit: Some(1),
            };
            let bars = match &d.source {
                Some(source) => source.part(&range),
                None if env.is_chart(&d.ticker, &d.timeframe) => Rc::clone(&d.bars),
                None => env
                    .provider
                    .bars(&d.ticker, &d.timeframe, &range)
                    .map_err(|e| RunError::new(e.message))?,
            };
            let _ = d.earlier.set(bars.bars.last().map(|b| b.close_time));
        }
        let close = d.earlier.get().copied().flatten();
        Ok(close.is_some_and(|c| c > bar.time && c <= bar.close_time))
    }
}

impl Values {
    pub fn get(&self, index: usize) -> Value {
        match self {
            Values::Captured(c) => c.get(index),
            Values::Missing => Value::NA,
            Values::Columns {
                bars,
                columns,
                tuple,
            } => {
                let at = |column: &Column| match column {
                    Column::Fixed(value) => value.clone(),
                    Column::Price(series, back) => {
                        Value::Num(match index.checked_sub(*back as usize) {
                            Some(i) => bars.series(*series, i),
                            None => f64::NAN,
                        })
                    }
                };
                if *tuple {
                    Value::Tuple(columns.iter().map(at).collect())
                } else {
                    at(&columns[0])
                }
            }
        }
    }
}
