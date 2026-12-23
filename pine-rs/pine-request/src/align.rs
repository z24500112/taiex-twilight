// SPDX-License-Identifier: AGPL-3.0-only

//! Which requested bar a chart bar gets (`DESIGN-M3.md` §M3, gaps off).
//!
//! The JavaScript engine searches the requested open and close times by
//! halves on every call. Chart bars only move forward and the times are
//! sorted, so every bound is a counter that moves along (§M8.4); a chart
//! bar before the last one, or unsorted times, fall back to the same
//! search.

use std::cell::Cell;

use pine_vm::BarData;

/// The leading elements that satisfy a condition, for conditions that hold
/// for more and more of them.
#[derive(Debug, Default)]
pub struct Bound(Cell<usize>);

/// The search of the JavaScript engine: the number of leading elements that
/// satisfy `below`, which must hold for a prefix of them.
fn halves(count: usize, below: &impl Fn(usize) -> bool) -> usize {
    let (mut low, mut high) = (0, count);
    while low < high {
        let middle = low + (high - low) / 2;
        if below(middle) {
            low = middle + 1;
        } else {
            high = middle;
        }
    }
    low
}

impl Bound {
    pub fn count(&self, count: usize, sorted: bool, below: impl Fn(usize) -> bool) -> usize {
        if !sorted {
            return halves(count, &below);
        }
        let mut i = self.0.get();
        if i > 0 && !below(i - 1) {
            i = halves(count, &below);
        }
        while i < count && below(i) {
            i += 1;
        }
        debug_assert_eq!(i, halves(count, &below), "a cursor off its place");
        self.0.set(i);
        i
    }
}

/// The two bounds a site keeps on its dataset.
#[derive(Debug, Default)]
pub struct Cursor {
    first: Bound,
    second: Bound,
}

/// The open and the close time of the chart's bar.
#[derive(Debug, Clone, Copy)]
pub struct Span {
    pub open: f64,
    pub close: f64,
}

impl Cursor {
    /// A longer or an equal timeframe (`findSecContextIdx`, §M3.2): the last
    /// bar that has closed by the chart's close; with lookahead the last one
    /// that opened before it.
    pub fn higher(&self, bars: &BarData, sorted: bool, at: Span, lookahead: bool) -> Option<usize> {
        let n = bars.len();
        let count = if lookahead {
            self.first
                .count(n, sorted, |i| bars.bars[i].time < at.close)
        } else {
            self.first
                .count(n, sorted, |i| bars.bars[i].close_time <= at.close)
        };
        count.checked_sub(1)
    }

    /// A shorter timeframe (`findLTFContextIdx` as `web/pine-tick-build.ts`
    /// has it, §M3.3): the last bar that closes within the chart's bar, with
    /// lookahead the first; without any, the one before. `calendar_child`:
    /// daily bars in a week or month of Taiwan, whose first session a halt
    /// may have taken.
    pub fn lower(
        &self,
        bars: &BarData,
        sorted: bool,
        at: Span,
        lookahead: bool,
        calendar_child: bool,
    ) -> Option<usize> {
        let n = bars.len();
        let close = |i: usize| bars.bars[i].close_time;
        let from = self.first.count(n, sorted, |i| close(i) <= at.open);
        let to = self.second.count(n, sorted, |i| close(i) <= at.close);
        if from < to && lookahead {
            if calendar_child && from > 0 && bars.bars[from].time > at.open {
                return Some(from - 1);
            }
            return Some(from);
        }
        to.checked_sub(1)
    }

    /// The last of the sorted calendar keys up to `target` (§M3.4 d).
    pub fn calendar(&self, keys: &[i64], sorted: bool, target: i64) -> Option<usize> {
        self.first
            .count(keys.len(), sorted, |i| keys[i] <= target)
            .checked_sub(1)
    }
}

/// Whether the open and the close times never go back.
pub fn sorted(bars: &BarData) -> bool {
    bars.bars
        .windows(2)
        .all(|w| w[0].time <= w[1].time && w[0].close_time <= w[1].close_time)
}

#[cfg(test)]
mod tests {
    use super::*;
    use pine_vm::Bar;

    fn bars(times: &[(f64, f64)]) -> BarData {
        BarData::new(
            times
                .iter()
                .map(|(time, close_time)| Bar {
                    time: *time,
                    close_time: *close_time,
                    open: 1.0,
                    high: 1.0,
                    low: 1.0,
                    close: 1.0,
                    volume: 1.0,
                })
                .collect(),
        )
    }

    #[test]
    fn higher_and_lower() {
        // Two bars of 5 within the chart's bars of 10, the third chart bar
        // without any.
        let b = bars(&[(0.0, 5.0), (5.0, 10.0), (10.0, 15.0), (15.0, 20.0)]);
        let chart = [(0.0, 10.0), (10.0, 20.0), (20.0, 30.0)];
        let span = |(open, close): (f64, f64)| Span { open, close };
        let (off, on) = (Cursor::default(), Cursor::default());
        let picks =
            |c: &Cursor, lookahead| chart.map(|at| c.lower(&b, true, span(at), lookahead, false));
        assert_eq!(picks(&off, false), [Some(1), Some(3), Some(3)]);
        assert_eq!(picks(&on, true), [Some(0), Some(2), Some(3)]);
        // The chart of 5, bars of 10.
        let h = bars(&[(0.0, 10.0), (10.0, 20.0)]);
        let c = Cursor::default();
        let at = |i: usize| Span {
            open: 5.0 * i as f64,
            close: 5.0 * (i + 1) as f64,
        };
        let got: Vec<_> = (0..4).map(|i| c.higher(&h, true, at(i), false)).collect();
        assert_eq!(got, [None, Some(0), Some(0), Some(1)]);
        // Back to an earlier bar.
        assert_eq!(c.higher(&h, true, at(0), false), None);
        let c = Cursor::default();
        let got: Vec<_> = (0..4).map(|i| c.higher(&h, true, at(i), true)).collect();
        assert_eq!(got, [Some(0), Some(0), Some(1), Some(1)]);
    }

    #[test]
    fn a_week_whose_first_session_was_halted() {
        // Days 1..=5 of the week before, then days 9.. (8 has no bar); the
        // week opens at 8.
        let b = bars(&[(4.0, 4.5), (5.0, 5.5), (9.0, 9.5), (10.0, 10.5)]);
        let week = Span {
            open: 8.0,
            close: 12.5,
        };
        assert_eq!(Cursor::default().lower(&b, true, week, true, true), Some(1));
        assert_eq!(
            Cursor::default().lower(&b, true, week, true, false),
            Some(2)
        );
    }
}
