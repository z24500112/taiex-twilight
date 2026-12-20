// SPDX-License-Identifier: AGPL-3.0-only

//! The chart's bars and the built-in series read from them (DESIGN.md §1.2).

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
            _ => return None,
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
        }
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

/// The bars of a run with the derived sources precomputed in the bundle's
/// order of additions (`web/pine-worker-build.ts:319-328`, §4 T11).
#[derive(Debug, Default)]
pub struct BarData {
    pub bars: Vec<Bar>,
    hl2: Vec<f64>,
    hlc3: Vec<f64>,
    ohlc4: Vec<f64>,
    hlcc4: Vec<f64>,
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
        }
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
        }
    }

    /// `barstate.*` in a static run with no forming bar
    /// (`installBarState`, `web/src/pine-requests.ts:338-372`): every bar is
    /// confirmed history, `isrealtime` is never true, `isnew` always.
    pub fn bar_state(&self, state: BarState, idx: usize) -> bool {
        let last = self.bars.len().saturating_sub(1);
        match state {
            BarState::IsFirst => idx == 0,
            BarState::IsLast | BarState::IsLastConfirmedHistory => idx == last,
            BarState::IsHistory | BarState::IsNew | BarState::IsConfirmed => true,
            BarState::IsRealtime => false,
        }
    }
}
