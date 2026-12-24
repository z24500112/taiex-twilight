// SPDX-License-Identifier: AGPL-3.0-only

//! The chart's bars and the built-in series read from them (DESIGN.md §1.2).

use std::cell::OnceCell;

use crate::calendar::{fields, DateField, Fields, Zone};

/// One bar as the host sends it (`execute.request.bars[i]`). A missing
/// price or volume is NaN.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Bar {
    /// Open time, epoch milliseconds.
    pub time: f64,
    pub close_time: f64,
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
    pub volume: f64,
}

/// The built-in price and time series, plus `bar_index` and the right edge.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BuiltinSeries {
    Open,
    High,
    Low,
    Close,
    Volume,
    Hl2,
    Hlc3,
    Ohlc4,
    Hlcc4,
    Time,
    TimeClose,
    BarIndex,
    LastBarIndex,
    LastBarTime,
    /// `year`, `month`, ..., `second` of the bar's open time in the
    /// symbol's time zone.
    Date(DateField),
    /// The calendar day of the bar's close, as midnight UTC.
    TimeTradingday,
    /// `bid`, `ask`, `aggressor_side`: na, the site has no quotes.
    Bid,
    Ask,
    AggressorSide,
}

impl BuiltinSeries {
    pub fn from_name(name: &str) -> Option<BuiltinSeries> {
        Some(match name {
            "open" => BuiltinSeries::Open,
            "high" => BuiltinSeries::High,
            "low" => BuiltinSeries::Low,
            "close" => BuiltinSeries::Close,
            "volume" => BuiltinSeries::Volume,
            "hl2" => BuiltinSeries::Hl2,
            "hlc3" => BuiltinSeries::Hlc3,
            "ohlc4" => BuiltinSeries::Ohlc4,
            "hlcc4" => BuiltinSeries::Hlcc4,
            "time" => BuiltinSeries::Time,
            "time_close" => BuiltinSeries::TimeClose,
            "bar_index" => BuiltinSeries::BarIndex,
            "last_bar_index" => BuiltinSeries::LastBarIndex,
            "last_bar_time" => BuiltinSeries::LastBarTime,
            "time_tradingday" => BuiltinSeries::TimeTradingday,
            "bid" => BuiltinSeries::Bid,
            "ask" => BuiltinSeries::Ask,
            "aggressor_side" => BuiltinSeries::AggressorSide,
            _ => return DateField::from_name(name).map(BuiltinSeries::Date),
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            BuiltinSeries::Open => "open",
            BuiltinSeries::High => "high",
            BuiltinSeries::Low => "low",
            BuiltinSeries::Close => "close",
            BuiltinSeries::Volume => "volume",
            BuiltinSeries::Hl2 => "hl2",
            BuiltinSeries::Hlc3 => "hlc3",
            BuiltinSeries::Ohlc4 => "ohlc4",
            BuiltinSeries::Hlcc4 => "hlcc4",
            BuiltinSeries::Time => "time",
            BuiltinSeries::TimeClose => "time_close",
            BuiltinSeries::BarIndex => "bar_index",
            BuiltinSeries::LastBarIndex => "last_bar_index",
            BuiltinSeries::LastBarTime => "last_bar_time",
            BuiltinSeries::TimeTradingday => "time_tradingday",
            BuiltinSeries::Bid => "bid",
            BuiltinSeries::Ask => "ask",
            BuiltinSeries::AggressorSide => "aggressor_side",
            BuiltinSeries::Date(field) => field.name(),
        }
    }

    /// `time`, `time_close`, `year`, ...: helper objects whose series is
    /// `x.__value` (PineTS `NAMESPACES_LIKE`), not series themselves.
    pub fn is_helper(self) -> bool {
        matches!(
            self,
            BuiltinSeries::Time | BuiltinSeries::TimeClose | BuiltinSeries::Date(_)
        )
    }

    /// Needs the symbol's calendar ([`BarData::set_zone`]).
    pub fn needs_calendar(self) -> bool {
        matches!(self, BuiltinSeries::Date(_) | BuiltinSeries::TimeTradingday)
    }

    /// Integer-valued (Pine `int`) series.
    pub fn is_int(self) -> bool {
        matches!(
            self,
            BuiltinSeries::Time
                | BuiltinSeries::TimeClose
                | BuiltinSeries::BarIndex
                | BuiltinSeries::LastBarIndex
                | BuiltinSeries::LastBarTime
                | BuiltinSeries::Date(_)
                | BuiltinSeries::TimeTradingday
                | BuiltinSeries::AggressorSide
        )
    }
}

/// `barstate.*`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BarState {
    IsFirst,
    IsLast,
    IsHistory,
    IsRealtime,
    IsNew,
    IsConfirmed,
    IsLastConfirmedHistory,
}

impl BarState {
    pub fn from_name(name: &str) -> Option<BarState> {
        Some(match name {
            "isfirst" => BarState::IsFirst,
            "islast" => BarState::IsLast,
            "ishistory" => BarState::IsHistory,
            "isrealtime" => BarState::IsRealtime,
            "isnew" => BarState::IsNew,
            "isconfirmed" => BarState::IsConfirmed,
            "islastconfirmedhistory" => BarState::IsLastConfirmedHistory,
            _ => return None,
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            BarState::IsFirst => "isfirst",
            BarState::IsLast => "islast",
            BarState::IsHistory => "ishistory",
            BarState::IsRealtime => "isrealtime",
            BarState::IsNew => "isnew",
            BarState::IsConfirmed => "isconfirmed",
            BarState::IsLastConfirmedHistory => "islastconfirmedhistory",
        }
    }
}

/// What the bars of a price chart (Renko, Kagi, …) have besides: several may
/// be of one candle, and one that is still forming has no close time.
#[derive(Debug, Clone, Default)]
pub struct Spans {
    /// When the candle that ends each bar closed (`observedCloseTime`).
    pub closes: Vec<f64>,
    /// Which of its candle's bars each is (`syntheticIndex`).
    pub places: Vec<f64>,
}

/// The bars of a run with the derived sources precomputed in the bundle's
/// order of additions (`web/pine-worker-build.ts:319-328`, §4 T11).
#[derive(Debug, Default)]
pub struct BarData {
    pub bars: Vec<Bar>,
    hl2: Vec<f64>,
    hlc3: Vec<f64>,
    ohlc4: Vec<f64>,
    hlcc4: Vec<f64>,
    /// Each bar's open time and close day in the symbol's time zone, when
    /// a script reads them (a dataset has one symbol, hence one zone).
    calendar: OnceCell<Vec<(Option<Fields>, f64)>>,
    /// How many of the last bars are still forming: a requested week or month,
    /// the last bars of a price chart (`DESIGN-M3.md` §M2.3, §M15). The host
    /// leaves them out of the chart's.
    forming: usize,
    spans: Option<Spans>,
}

impl BarData {
    pub fn new(bars: Vec<Bar>) -> BarData {
        let hl2 = bars.iter().map(|b| (b.high + b.low) / 2.0).collect();
        let hlc3 = bars
            .iter()
            .map(|b| (b.high + b.low + b.close) / 3.0)
            .collect();
        let ohlc4 = bars
            .iter()
            .map(|b| (b.open + b.high + b.low + b.close) / 4.0)
            .collect();
        let hlcc4 = bars
            .iter()
            .map(|b| (b.high + b.low + 2.0 * b.close) / 4.0)
            .collect();
        BarData {
            bars,
            hl2,
            hlc3,
            ohlc4,
            hlcc4,
            calendar: OnceCell::new(),
            forming: 0,
            spans: None,
        }
    }

    /// The bars with the last `count` still forming.
    pub fn with_forming(mut self, count: usize) -> BarData {
        self.forming = count.min(self.bars.len());
        self
    }

    /// The bars as those of a price chart.
    pub fn with_spans(mut self, spans: Option<Spans>) -> BarData {
        self.spans = spans;
        self
    }

    /// `span.observedCloseTime ?? span.closeTime`.
    pub fn observed_close(&self, idx: usize) -> f64 {
        match &self.spans {
            Some(s) => s.closes[idx],
            None => self.bars[idx].close_time,
        }
    }

    /// `span.syntheticIndex ?? 0`.
    pub fn place_in_candle(&self, idx: usize) -> f64 {
        self.spans.as_ref().map_or(0.0, |s| s.places[idx])
    }

    /// Whether the last bar is still forming.
    pub fn is_forming(&self) -> bool {
        self.forming > 0
    }

    /// Whether bar `idx` is still forming.
    pub fn forming(&self, idx: usize) -> bool {
        idx + self.forming >= self.bars.len()
    }

    /// Other prices on the same bars.
    pub fn with_bars(&self, bars: Vec<Bar>) -> BarData {
        BarData::new(bars)
            .with_forming(self.forming)
            .with_spans(self.spans.clone())
    }

    /// Bars `start..end`, those that are forming among them.
    pub fn part(&self, start: usize, end: usize) -> BarData {
        let left = self.bars.len() - end;
        let spans = self.spans.as_ref().map(|s| Spans {
            closes: s.closes[start..end].to_vec(),
            places: s.places[start..end].to_vec(),
        });
        BarData::new(self.bars[start..end].to_vec())
            .with_forming(self.forming.saturating_sub(left))
            .with_spans(spans)
    }

    /// Reads the calendar of every bar in `zone`; `false` where the zone is
    /// not modelled.
    pub fn set_zone(&self, zone: Zone) -> bool {
        if self.calendar.get().is_some() {
            return true;
        }
        // `None`: not modelled; `Some(None)`: no time.
        let read = |time: f64| {
            if time.is_finite() {
                fields(time, zone).map(Some)
            } else {
                Some(None)
            }
        };
        let calendar: Option<Vec<_>> = self
            .bars
            .iter()
            .map(|b| {
                let day = read(b.close_time)?.map_or(f64::NAN, |f| {
                    crate::calendar::days(f.year, f.month, f.day) * 86_400_000.0
                });
                Some((read(b.time)?, day))
            })
            .collect();
        match calendar {
            Some(calendar) => {
                let _ = self.calendar.set(calendar);
                true
            }
            None => false,
        }
    }

    fn day(&self, idx: usize) -> Option<&(Option<Fields>, f64)> {
        self.calendar.get()?.get(idx)
    }

    /// Whether bar `idx` and the one before opened on different days (the
    /// first bar too).
    pub fn opens_day(&self, idx: usize) -> bool {
        let day = |i: usize| {
            self.day(i)
                .and_then(|c| c.0)
                .map(|f| (f.year, f.month, f.day))
        };
        idx == 0 || day(idx) != day(idx - 1)
    }

    pub fn len(&self) -> usize {
        self.bars.len()
    }

    pub fn is_empty(&self) -> bool {
        self.bars.is_empty()
    }

    /// A series' value on bar `idx`.
    pub fn series(&self, series: BuiltinSeries, idx: usize) -> f64 {
        let bar = &self.bars[idx];
        match series {
            BuiltinSeries::Open => bar.open,
            BuiltinSeries::High => bar.high,
            BuiltinSeries::Low => bar.low,
            BuiltinSeries::Close => bar.close,
            BuiltinSeries::Volume => bar.volume,
            BuiltinSeries::Hl2 => self.hl2[idx],
            BuiltinSeries::Hlc3 => self.hlc3[idx],
            BuiltinSeries::Ohlc4 => self.ohlc4[idx],
            BuiltinSeries::Hlcc4 => self.hlcc4[idx],
            BuiltinSeries::Time => bar.time,
            BuiltinSeries::TimeClose => bar.close_time,
            BuiltinSeries::BarIndex => idx as f64,
            BuiltinSeries::LastBarIndex => self.bars.len() as f64 - 1.0,
            BuiltinSeries::LastBarTime => self.bars.last().map_or(f64::NAN, |b| b.time),
            BuiltinSeries::Date(field) => self
                .day(idx)
                .and_then(|c| c.0)
                .map_or(f64::NAN, |f| f.field(field)),
            BuiltinSeries::TimeTradingday => self.day(idx).map_or(f64::NAN, |c| c.1),
            BuiltinSeries::Bid | BuiltinSeries::Ask | BuiltinSeries::AggressorSide => f64::NAN,
        }
    }

    /// `barstate.*` in a static run (`installBarState`,
    /// `web/src/pine-requests.ts:338-372`): every bar is confirmed history,
    /// `isrealtime` is never true, `isnew` always; a forming bar (of a
    /// requested dataset) is realtime and not confirmed.
    pub fn bar_state(&self, state: BarState, idx: usize) -> bool {
        let last = self.bars.len().saturating_sub(1);
        match state {
            BarState::IsFirst => idx == 0,
            BarState::IsLast => idx == last,
            BarState::IsLastConfirmedHistory => idx + usize::from(self.is_forming()) == last,
            BarState::IsNew => true,
            BarState::IsHistory | BarState::IsConfirmed => !self.forming(idx),
            BarState::IsRealtime => self.forming(idx),
        }
    }
}
