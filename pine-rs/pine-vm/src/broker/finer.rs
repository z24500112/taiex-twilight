// SPDX-License-Identifier: AGPL-3.0-only

//! `use_bar_magnifier`: the way of a price through the finer bars of a bar.

use pine_num::js::{math_max, math_min};

use super::price::path_of;
use super::Candle;
use crate::bars::Bar;

/// The finer timeframe of a chart's (`tV`): minutes for days, days for weeks
/// and months; none for a chart of one minute or of seconds.
pub fn timeframe_of(chart: &str) -> Option<&'static str> {
    let frame = chart.to_uppercase();
    let digits = frame.trim_end_matches(['D', 'W', 'M']);
    if !digits.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    match &frame[digits.len()..] {
        "D" => Some("1"),
        "W" | "M" => Some("D"),
        "" if digits.parse().is_ok_and(|n: f64| n > 1.0) => Some("1"),
        _ => None,
    }
}

/// The finer bars of a run's bars (`rV`).
#[derive(Debug, Default)]
pub struct FinerBars {
    bars: Vec<Candle>,
    /// Those of each bar.
    of: Vec<std::ops::Range<usize>>,
}

/// As many finer bars as count, the last ones.
const LONGEST: usize = 200_000;

impl FinerBars {
    pub fn new(chart: &[Bar], finer: &[Bar]) -> FinerBars {
        let known =
            |s: &&Bar| [s.time, s.open, s.high, s.low, s.close].map(f64::is_finite) == [true; 5];
        let mut bars: Vec<&Bar> = finer.iter().filter(known).collect();
        bars.sort_by(|s, a| s.time.total_cmp(&a.time));
        let bars = &bars[bars.len().saturating_sub(LONGEST)..];
        let mut i = 0;
        let of = (0..chart.len()).map(|s| {
            let next = chart.get(s + 1).map_or(f64::INFINITY, |b| b.time);
            while i < bars.len() && bars[i].time < chart[s].time {
                i += 1;
            }
            let from = i;
            while i < bars.len() && bars[i].time < next {
                i += 1;
            }
            from..i
        });
        FinerBars {
            of: of.collect(),
            bars: bars
                .iter()
                .map(|b| Candle {
                    open: b.open,
                    high: b.high,
                    low: b.low,
                    close: b.close,
                })
                .collect(),
        }
    }

    /// The turning points of a bar's price (`nV`); `None` where the finer bars
    /// are not of the same high and low.
    pub fn way(&self, idx: usize, bar: &Candle) -> Option<Vec<f64>> {
        let finer = &self.bars[self.of.get(idx).filter(|r| !r.is_empty())?.clone()];
        let mut prices = vec![bar.open];
        prices.extend(finer.iter().flat_map(path_of));
        prices.push(bar.close);
        let all = || prices.iter().copied();
        if math_max(all()) != bar.high || math_min(all()) != bar.low {
            return None;
        }
        let mut way: Vec<f64> = Vec::new();
        for s in prices {
            match way.as_mut_slice() {
                [.., last] if *last == s => {}
                [.., before, last] if (*last - *before) * (s - *last) > 0.0 => *last = s,
                _ => way.push(s),
            }
        }
        (way.len() > 1).then_some(way)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finer_timeframes() {
        let of = ["1D", "D", "3d", "1W", "M", "5", "1", "60", "30S", ""];
        let finer = [
            Some("1"),
            Some("1"),
            Some("1"),
            Some("D"),
            Some("D"),
            Some("1"),
            None,
            Some("1"),
            None,
            None,
        ];
        assert_eq!(of.map(timeframe_of), finer);
    }
}
