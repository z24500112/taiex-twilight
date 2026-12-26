// SPDX-License-Identifier: AGPL-3.0-only

//! Which requested bar a chart bar gets (`DESIGN-M3.md` §M3).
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

/// The open and the close time of a bar.
#[derive(Debug, Clone, Copy)]
pub struct Span {
    pub open: f64,
    pub close: f64,
}

/// The caller's bar.
#[derive(Debug, Clone, Copy)]
pub struct At {
    pub bar: Span,
    /// The one before it.
    pub previous: Option<Span>,
    /// `barstate.isrealtime` of it.
    pub live: bool,
    /// It is run again with new prices: a longer bar that is still forming is the last
    /// one now.
    pub updated: bool,
}

/// `mergePriceSpan`: the last bar whose edge the caller's bar has seen, its
/// close or with lookahead its opening. With gaps only a new one: since
/// `previous_close`, else since the bar opened.
pub fn price_span(
    bars: &BarData,
    bar: Span,
    previous_close: Option<f64>,
    lookahead: bool,
    gaps: bool,
) -> Option<usize> {
    let edge = |i: usize| match lookahead {
        true => bars.bars[i].time,
        false => bars.observed_close(i),
    };
    let seen = |i: usize| match lookahead {
        true => edge(i) < bar.close,
        false => edge(i) <= bar.close,
    };
    let last = halves(bars.len(), &seen).checked_sub(1)?;
    let fresh = match lookahead {
        true => edge(last) >= bar.open,
        false => edge(last) > previous_close.unwrap_or(bar.open),
    };
    (!gaps || fresh).then_some(last)
}

impl Cursor {
    /// A longer or an equal timeframe (`findSecContextIdx`, §M3.2): the last
    /// bar that has closed by the chart's close; with lookahead the last one
    /// that opened before it. With gaps only where that happens in the
    /// chart's bar.
    pub fn higher(
        &self,
        bars: &BarData,
        sorted: bool,
        at: At,
        lookahead: bool,
        gaps: bool,
    ) -> Option<usize> {
        let n = bars.len();
        let At {
            bar: at, updated, ..
        } = at;
        let count = if lookahead || updated {
            self.first
                .count(n, sorted, |i| bars.bars[i].time < at.close)
        } else {
            self.first
                .count(n, sorted, |i| bars.bars[i].close_time <= at.close)
        };
        let last = count.checked_sub(1)?;
        let bar = &bars.bars[last];
        let within = || match lookahead {
            true => at.open <= bar.time && bar.time < at.close,
            false => at.open < bar.close_time && bar.close_time <= at.close,
        };
        (!gaps || within()).then_some(last)
    }

    /// A shorter timeframe (`findLTFContextIdx` as `web/pine-tick-build.ts`
    /// has it, §M3.3): the last bar that closes within the chart's bar, with
    /// lookahead the first; without any, the one before. With gaps that one
    /// comes once more at most: where a halt took a whole period, or the last
    /// close is the bar's opening. `calendar_child`: daily bars in a week or
    /// month of Taiwan, whose first session a halt may have taken.
    pub fn lower(
        &self,
        bars: &BarData,
        sorted: bool,
        at: At,
        lookahead: bool,
        gaps: bool,
        calendar_child: bool,
    ) -> Option<usize> {
        let n = bars.len();
        let At {
            bar,
            previous,
            live,
            ..
        } = at;
        if live && !lookahead && !gaps {
            // The latest bar, though its own end is still to come.
            return halves(n, &|i| bars.bars[i].time < bar.close).checked_sub(1);
        }
        let close = |i: usize| bars.bars[i].close_time;
        let from = self.first.count(n, sorted, |i| close(i) <= bar.open);
        let to = self.second.count(n, sorted, |i| close(i) <= bar.close);
        let first_halted = calendar_child && !live;
        if from < to {
            return match lookahead {
                false => Some(to - 1),
                true if first_halted && from > 0 && bars.bars[from].time > bar.open => {
                    Some(from - 1)
                }
                true => Some(from),
            };
        }
        let last = to.checked_sub(1)?;
        if !gaps {
            return Some(last);
        }
        let previous = previous.filter(|_| lookahead)?;
        // The bar before had chosen an earlier one.
        let passed = last > 0 && close(last - 1) > previous.open;
        let boundary = previous.close == bar.open && close(last) == bar.open;
        (passed && (first_halted || boundary)).then_some(last)
    }

    /// The bars within the chart's bar (`stockIntrabarRange`): from the first
    /// that closes after its opening to before the first that closes after its
    /// close.
    pub fn within(&self, bars: &BarData, sorted: bool, at: Span) -> (usize, usize) {
        let n = bars.len();
        let close = |i: usize| bars.bars[i].close_time;
        (
            self.first.count(n, sorted, |i| close(i) <= at.open),
            self.second.count(n, sorted, |i| close(i) <= at.close),
        )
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
        let bars_of = bars(&[(0.0, 5.0), (5.0, 10.0), (10.0, 15.0), (15.0, 20.0)]);
        let chart = [(0.0, 10.0), (10.0, 20.0), (20.0, 30.0)];
        let at = |(open, close): (f64, f64)| At {
            bar: Span { open, close },
            previous: None,
            live: false,
            updated: false,
        };
        let (off, on) = (Cursor::default(), Cursor::default());
        let picks = |c: &Cursor, lookahead| {
            chart.map(|b| c.lower(&bars_of, true, at(b), lookahead, false, false))
        };
        assert_eq!(picks(&off, false), [Some(1), Some(3), Some(3)]);
        assert_eq!(picks(&on, true), [Some(0), Some(2), Some(3)]);
        // The chart of 5, bars of 10.
        let h = bars(&[(0.0, 10.0), (10.0, 20.0)]);
        let c = Cursor::default();
        let at = |i: usize| At {
            bar: Span {
                open: 5.0 * i as f64,
                close: 5.0 * (i + 1) as f64,
            },
            previous: None,
            live: false,
            updated: false,
        };
        let got: Vec<_> = (0..4)
            .map(|i| c.higher(&h, true, at(i), false, false))
            .collect();
        assert_eq!(got, [None, Some(0), Some(0), Some(1)]);
        // Run again, the bar of 10 that is still forming.
        let again = At {
            live: true,
            updated: true,
            ..at(2)
        };
        assert_eq!(
            Cursor::default().higher(&h, true, again, false, false),
            Some(1)
        );
        // Back to an earlier bar.
        assert_eq!(c.higher(&h, true, at(0), false, false), None);
        let c = Cursor::default();
        let got: Vec<_> = (0..4)
            .map(|i| c.higher(&h, true, at(i), true, false))
            .collect();
        assert_eq!(got, [Some(0), Some(0), Some(1), Some(1)]);
        // With gaps on the bar it closes in, or opens in, alone.
        let gaps = |lookahead| {
            let c = Cursor::default();
            (0..4)
                .map(|i| c.higher(&h, true, at(i), lookahead, true))
                .collect::<Vec<_>>()
        };
        assert_eq!(gaps(false), [None, Some(0), None, Some(1)]);
        assert_eq!(gaps(true), [Some(0), None, Some(1), None]);
    }

    #[test]
    fn a_week_whose_first_session_was_halted() {
        // Days 1..=5 of the week before, then days 9.. (8 has no bar); the
        // week opens at 8.
        let b = bars(&[(4.0, 4.5), (5.0, 5.5), (9.0, 9.5), (10.0, 10.5)]);
        let week = At {
            bar: Span {
                open: 8.0,
                close: 12.5,
            },
            previous: Some(Span {
                open: 1.0,
                close: 5.5,
            }),
            live: false,
            updated: false,
        };
        let pick = |at: At, gaps, child| Cursor::default().lower(&b, true, at, true, gaps, child);
        assert_eq!(pick(week, false, true), Some(1));
        assert_eq!(pick(week, false, false), Some(2));
        // A week without any session: with gaps its last day once more, when
        // the week before had given an earlier one.
        let halted = At {
            bar: Span {
                open: 11.0,
                close: 12.5,
            },
            previous: Some(week.bar),
            live: false,
            updated: false,
        };
        assert_eq!(pick(halted, true, true), Some(3));
        assert_eq!(pick(halted, true, false), None);
        assert_eq!(pick(halted, false, true), Some(3));
    }
}
