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
    /// Of bars that went on: from which one on the run saw these to be the last, its
    /// index and its time. A bar is not run again for those that come later.
    ends: Vec<(usize, f64, f64)>,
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
            ends: Vec::new(),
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

    /// Whether they are the bars of a price chart.
    pub fn has_spans(&self) -> bool {
        self.spans.is_some()
    }

    /// Whether the last bar is still forming.
    pub fn is_forming(&self) -> bool {
        self.forming > 0
    }

    /// Whether bar `idx` is still forming.
    pub fn forming(&self, idx: usize) -> bool {
        idx + self.forming >= self.bars.len()
    }

    /// How these go on in `next`, the bars there are now from the last one of these on
    /// (earlier ones do not count): `None`, there is nothing new; else whether the last one
    /// is replaced (`_updateMarketData`).
    pub fn change(&self, next: &BarData) -> Option<bool> {
        let last = self.bars.last()?;
        let from = next.bars.partition_point(|b| b.time < last.time);
        let same = |a: f64, b: f64| a.to_bits() == b.to_bits() || a.is_nan() && b.is_nan();
        let first = next.bars.get(from)?;
        if first.time != last.time {
            return Some(false);
        }
        let fields = |x: &Bar| [x.open, x.high, x.low, x.close, x.volume, x.close_time];
        let kept = !self.is_forming()
            && !next.forming(from)
            && fields(last)
                .into_iter()
                .zip(fields(first))
                .all(|(a, b)| same(a, b));
        match kept {
            false => Some(true),
            true => (from + 1 < next.bars.len()).then_some(false),
        }
    }

    /// [`BarData::change`] in replay, where a bar that is still forming and has the same
    /// prices is nothing new either (`stockExtendsChartBars` of `web/src/pine-worker.ts`).
    pub fn change_of_past(&self, next: &BarData) -> Option<bool> {
        let change = self.change(next)?;
        let last = self.bars.last()?;
        let from = next.bars.partition_point(|b| b.time < last.time);
        let fields = |x: &Bar| [x.open, x.high, x.low, x.close, x.volume, x.close_time];
        let same = |a: f64, b: f64| a.to_bits() == b.to_bits() || a.is_nan() && b.is_nan();
        let mut pairs = fields(last).into_iter().zip(fields(&next.bars[from]));
        let kept =
            change && self.is_forming() == next.forming(from) && pairs.all(|(a, b)| same(a, b));
        match kept {
            false => Some(change),
            true => (from + 1 < next.bars.len()).then_some(false),
        }
    }

    /// These with what [`BarData::change`] tells of, the last one `replaced` or not.
    pub fn followed_by(&self, next: &BarData, replaced: bool) -> BarData {
        let last = self.bars.last().map_or(f64::NEG_INFINITY, |b| b.time);
        let news = &next.bars[next.bars.partition_point(|b| b.time < last)..];
        let old = self.bars.partition_point(|b| b.time < last);
        // Those of these that stay, and the first that the run comes to again.
        let kept = match news.first().is_none_or(|b| b.time != last) {
            true => self.bars.len(),
            false => old,
        };
        let first = if replaced { old } else { self.bars.len() };
        let bars = [&self.bars[..kept], news].concat();
        // Those ahead of the news are not read again: the bricks of a candle that goes on
        // are forming to the end.
        let forming = match next.forming < news.len() {
            true => next.forming,
            false => news.len() + (kept + self.forming).saturating_sub(self.bars.len()),
        };
        let own = next.bars.len() - news.len();
        let spans = (self.has_spans() || next.has_spans()).then(|| {
            let ends = (0..kept).map(|i| (self.observed_close(i), self.place_in_candle(i)));
            let news = own..next.bars.len();
            let news = news.map(|i| (next.observed_close(i), next.place_in_candle(i)));
            let (closes, places) = ends.chain(news).unzip();
            Spans { closes, places }
        });
        let mut out = BarData::new(bars).with_forming(forming).with_spans(spans);
        let mut ends = self.ends.clone();
        if ends.is_empty() {
            ends.push((0, self.last_index(), last));
        }
        ends.retain(|e| e.0 < first);
        ends.push((first, out.last_index(), out.last_time()));
        out.ends = ends;
        out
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

    fn last_index(&self) -> f64 {
        self.bars.len() as f64 - 1.0
    }

    fn last_time(&self) -> f64 {
        self.bars.last().map_or(f64::NAN, |b| b.time)
    }

    fn end(&self, idx: usize) -> Option<&(usize, f64, f64)> {
        self.ends.iter().rev().find(|e| e.0 <= idx)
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
            BuiltinSeries::LastBarIndex => self.end(idx).map_or(self.last_index(), |e| e.1),
            BuiltinSeries::LastBarTime => self.end(idx).map_or(self.last_time(), |e| e.2),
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

#[cfg(test)]
mod tests {
    use super::*;

    fn bars(list: &[(f64, f64)], forming: usize) -> BarData {
        let bar = |(time, close): &(f64, f64)| Bar {
            time: *time,
            close_time: time + 1.0,
            open: 1.0,
            high: 9.0,
            low: 1.0,
            close: *close,
            volume: f64::NAN,
        };
        BarData::new(list.iter().map(bar).collect()).with_forming(forming)
    }

    #[test]
    fn what_is_new_of_the_bars() {
        let over = bars(&[(1.0, 2.0), (2.0, 3.0)], 0);
        assert_eq!(over.change(&bars(&[(2.0, 3.0)], 0)), None);
        assert_eq!(over.change(&bars(&[(2.0, 4.0)], 0)), Some(true));
        assert_eq!(
            over.change(&bars(&[(2.0, 3.0), (3.0, 5.0)], 1)),
            Some(false)
        );
        assert_eq!(over.change(&bars(&[(3.0, 5.0)], 1)), Some(false));
        assert_eq!(over.change(&bars(&[], 0)), None);
        // One that is still forming is run again, whatever it is.
        let forming = bars(&[(1.0, 2.0), (2.0, 3.0)], 1);
        assert_eq!(forming.change(&bars(&[(2.0, 3.0)], 1)), Some(true));
    }

    #[test]
    fn a_bar_saw_the_last_one_of_its_time() {
        let end = |bars: &BarData, idx| bars.series(BuiltinSeries::LastBarIndex, idx);
        let first = bars(&[(1.0, 2.0), (2.0, 3.0)], 1);
        let moved = first.followed_by(&bars(&[(2.0, 4.0)], 1), true);
        assert_eq!([end(&moved, 0), end(&moved, 1)], [1.0, 1.0]);
        let next = moved.followed_by(&bars(&[(2.0, 4.0), (3.0, 5.0)], 0), true);
        assert_eq!([0, 1, 2].map(|i| end(&next, i)), [1.0, 2.0, 2.0]);
        let one_more = next.followed_by(&bars(&[(3.0, 5.0), (4.0, 6.0)], 0), false);
        assert_eq!([1, 2, 3].map(|i| end(&one_more, i)), [2.0, 2.0, 3.0]);
        assert_eq!(one_more.series(BuiltinSeries::LastBarTime, 2), 3.0);
        assert_eq!(one_more.len(), 4);
    }

    #[test]
    fn the_bars_of_a_price_chart_go_on_with_their_candles() {
        let spans = |closes: &[f64], places: &[f64]| {
            Some(Spans {
                closes: closes.to_vec(),
                places: places.to_vec(),
            })
        };
        let first = bars(&[(1.0, 2.0), (2.0, 3.0), (2.1, 4.0)], 2)
            .with_spans(spans(&[1.5, 3.0, 3.0], &[0.0, 0.0, 1.0]));
        let next = bars(&[(2.1, 4.0), (2.2, 5.0)], 2).with_spans(spans(&[3.5, 4.0], &[1.0, 2.0]));
        let moved = first.followed_by(&next, true);
        assert_eq!(moved.len(), 4);
        assert_eq!(
            [0, 1, 2, 3].map(|i| moved.forming(i)),
            [false, true, true, true]
        );
        assert_eq!([1, 2, 3].map(|i| moved.observed_close(i)), [3.0, 3.5, 4.0]);
        assert_eq!([1, 2, 3].map(|i| moved.place_in_candle(i)), [0.0, 1.0, 2.0]);
        // A brick that is gone stays, with what came instead of it behind it.
        let other = bars(&[(3.0, 1.0)], 1).with_spans(spans(&[4.0], &[0.0]));
        let kept = first.followed_by(&other, false);
        assert_eq!(
            [0, 1, 2, 3].map(|i| kept.forming(i)),
            [false, true, true, true]
        );
        assert_eq!([2, 3].map(|i| kept.observed_close(i)), [3.0, 4.0]);
    }
}
