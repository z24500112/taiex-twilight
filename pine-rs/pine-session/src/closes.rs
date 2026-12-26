// SPDX-License-Identifier: AGPL-3.0-only

//! When the bars of a chart close where the host does not say: the chart library
//! makes Heikin Ashi candles without it (`sessionCloser` of vela-pinets).

use pine_vm::calendar::{offset, zone};
use serde_json::{json, Value};

use crate::wire::number;

const MINUTE: f64 = 60_000.0;
const DAY: f64 = 1440.0;

/// The minutes of the day a session opens and closes at (`0900-1330`).
type Hours = (f64, f64);

fn hours(text: Option<&Value>) -> Option<Hours> {
    let (open, close) = text?.as_str()?.split_once('-')?;
    let minute = |s: &str| {
        let digits = s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit());
        let of = |part: &str| part.parse::<f64>().ok();
        digits.then(|| Some(of(&s[..2])? * 60.0 + of(&s[2..])?))?
    };
    Some((minute(open)?, minute(close)?))
}

fn within(minute: f64, (open, close): Hours) -> bool {
    match open <= close {
        true => minute >= open && minute < close,
        false => minute >= open || minute < close,
    }
}

/// How long a bar is, in minutes: only of minutes and of a day.
fn length(timeframe: &str) -> Option<f64> {
    match timeframe {
        "D" | "1D" | "d" | "1d" => Some(DAY),
        t if t.bytes().all(|b| b.is_ascii_digit()) => t.parse().ok(),
        _ => None,
    }
}

/// The bars with the time each closes; `None` where it cannot be told, or where every
/// bar has it.
pub fn derived(bars: &Value, timeframe: &str, info: &Value) -> Option<Value> {
    let rows = bars.as_array()?;
    if rows.iter().all(|b| number(b.get("closeTime")).is_some()) {
        return None;
    }
    let length = length(timeframe)?;
    let regular = hours(info.get("session"))?;
    let zone = zone(info.get("timezone")?.as_str()?);
    let minute = |time: f64| {
        Some(
            ((time + offset(zone, time)?) / MINUTE)
                .floor()
                .rem_euclid(DAY),
        )
    };
    let times: Option<Vec<f64>> = rows.iter().map(|b| number(b.get("time"))).collect();
    let times = times?;
    let extended = hours(info.get("session_extended")).filter(|extended| {
        let late = |m: f64| !within(m, regular) && within(m, *extended);
        times.iter().any(|t| minute(*t).is_some_and(late))
    });
    let hours = extended.unwrap_or(regular);
    let close = |time: f64| {
        let minute = minute(time).filter(|m| within(*m, hours))?;
        let left = match (hours.1 - minute + DAY).rem_euclid(DAY) {
            0.0 => DAY,
            left => left,
        };
        Some(time + f64::min(length, left) * MINUTE)
    };
    let rows = rows.iter().zip(times).map(|(row, time)| {
        let mut row = row.clone();
        if number(row.get("closeTime")).is_none() {
            row["closeTime"] = json!(close(time)?);
        }
        Some(row)
    });
    rows.collect::<Option<Vec<_>>>().map(Value::Array)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_bar_closes_with_the_session_at_the_latest() {
        let at = |hour: f64, minute: f64| 1_767_571_200_000.0 + (hour * 60.0 + minute) * MINUTE;
        let info = json!({"session": "0900-1330", "timezone": "Asia/Taipei"});
        let bars =
            |times: &[f64]| json!(times.iter().map(|t| json!({"time": t})).collect::<Vec<_>>());
        let closes = |times: &[f64], frame: &str| -> Option<Vec<f64>> {
            let bars = derived(&bars(times), frame, &info)?;
            let rows = bars.as_array()?.iter();
            rows.map(|b| b["closeTime"].as_f64()).collect()
        };
        // 2026-01-05 00:00 UTC is 08:00 in Taipei.
        assert_eq!(closes(&[at(1.0, 0.0)], "1D"), Some(vec![at(5.0, 30.0)]));
        assert_eq!(
            closes(&[at(1.0, 0.0), at(5.0, 0.0)], "60"),
            Some(vec![at(2.0, 0.0), at(5.5, 0.0)])
        );
        assert_eq!(closes(&[at(1.0, 0.0)], "1W"), None);
        assert_eq!(closes(&[at(9.0, 0.0)], "60"), None);
    }
}
