// SPDX-License-Identifier: AGPL-3.0-only

//! The calendar of the higher timeframes (`web/src/pine-periods.ts`,
//! `web/src/pine-request-calendar.ts`): a timeframe's length, the exchange
//! day of an instant, the last day of a week or month block. Days are
//! counted from 1970-01-01.

use pine_std::timeframe::Timeframe;
use pine_vm::calendar::{days, fields, Zone};

const DAY: f64 = 86_400_000.0;

/// `Ui(tf)`: the seconds of a timeframe, a month as 2,628,003; `None` for
/// ticks.
pub fn seconds(tf: Timeframe) -> Option<f64> {
    let unit = match tf.unit {
        "S" => 1.0,
        "" => 60.0,
        "D" => 86_400.0,
        "W" => 604_800.0,
        "M" => 2_628_003.0,
        _ => return None,
    };
    Some(unit * f64::from(tf.multiplier))
}

/// `exchangeDate(stamp, zone)`: the day an instant falls on; `Err` where
/// the zone is not modelled, `None` for no instant.
pub fn exchange_day(stamp: f64, zone: Zone) -> Result<Option<i64>, ()> {
    if !stamp.is_finite() {
        return Ok(None);
    }
    let f = fields(stamp, zone).ok_or(())?;
    Ok(Some(days(f.year, f.month, f.day) as i64))
}

/// The year and the month (from 0) of a day.
fn civil(day: i64) -> (i64, i64) {
    let f = fields(day as f64 * DAY, Zone::Fixed(0.0)).expect("UTC");
    (f.year as i64, f.month as i64 - 1)
}

fn first_of(year: i64, month: i64) -> i64 {
    // `Date.UTC(year, 12, 1)` is the next January.
    let (year, month) = (year + month.div_euclid(12), month.rem_euclid(12));
    days(year as f64, month as f64 + 1.0, 1.0) as i64
}

/// `firstMonday(year)`.
fn first_monday(year: i64) -> i64 {
    let first = first_of(year, 0);
    // 1970-01-01 was a Thursday; Sunday is 0.
    let weekday = (first + 4).rem_euclid(7);
    first + (8 - weekday).rem_euclid(7)
}

/// `periodEnd(date, unit, count)`: the last day of the week or month block
/// a day is in. Blocks start over every year; a partial week at New Year
/// belongs to the year before.
pub fn period_end(day: i64, tf: Timeframe) -> i64 {
    let count = i64::from(tf.multiplier);
    let (year, month) = civil(day);
    if tf.unit == "M" {
        let start = month / count * count;
        return first_of(year, (start + count).min(12)) - 1;
    }
    let year = if day < first_monday(year) {
        year - 1
    } else {
        year
    };
    let anchor = first_monday(year);
    let length = count * 7;
    let start = anchor + (day - anchor).div_euclid(length) * length;
    (start + length).min(first_monday(year + 1)) - 1
}

#[cfg(test)]
mod tests {
    use super::*;

    fn day(y: i32, m: i32, d: i32) -> i64 {
        days(f64::from(y), f64::from(m), f64::from(d)) as i64
    }

    fn tf(text: &str) -> Timeframe {
        pine_std::timeframe::parse(text).unwrap()
    }

    /// Against `periodEnd` of `web/src/pine-periods.ts`.
    #[test]
    fn ends_of_weeks_and_months() {
        assert_eq!(period_end(day(2026, 1, 21), tf("W")), day(2026, 1, 25));
        assert_eq!(period_end(day(2026, 1, 25), tf("W")), day(2026, 1, 25));
        // Before the year's first Monday: the last week of 2025.
        assert_eq!(period_end(day(2026, 1, 2), tf("W")), day(2026, 1, 4));
        assert_eq!(period_end(day(2025, 12, 30), tf("2W")), day(2026, 1, 4));
        assert_eq!(period_end(day(2026, 2, 3), tf("M")), day(2026, 2, 28));
        assert_eq!(period_end(day(2026, 11, 3), tf("5M")), day(2026, 12, 31));
        assert_eq!(period_end(day(2026, 12, 3), tf("3M")), day(2026, 12, 31));
    }

    #[test]
    fn taiwan_days() {
        // 2026-01-05 13:25 in Taipei, a millisecond before.
        let close = days(2026.0, 1.0, 5.0) * DAY + 5.0 * 3_600_000.0 + 25.0 * 60_000.0;
        assert_eq!(
            exchange_day(close - 1.0, Zone::Taipei),
            Ok(Some(day(2026, 1, 5)))
        );
        assert_eq!(exchange_day(f64::NAN, Zone::Taipei), Ok(None));
    }
}
