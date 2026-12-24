// SPDX-License-Identifier: AGPL-3.0-only

//! The bars of a ticker in another currency (`stockPriceSource` of
//! `web/src/pine-requests.ts`): the host gives the prices as traded and the
//! rates, the engine multiplies. The volume stays; the bars of several days,
//! of weeks and months are put together again from the converted days.

use std::rc::Rc;

use pine_num::js::{math_max, math_min};
use pine_std::timeframe::Timeframe;
use pine_vm::{Bar, BarData, Value};

use crate::data::Rates;
use crate::SymbolInfo;

/// Whether a timeframe's bars are made of the converted days.
pub(crate) fn of_days(frame: Timeframe) -> bool {
    matches!(frame.unit, "W" | "M") || frame.unit == "D" && frame.multiplier > 1
}

/// `convertedCandle`: by the last rate known when the bar opened.
fn candle(bar: &Bar, rates: &Rates) -> Bar {
    let rate = rates.at(bar.time);
    Bar {
        open: bar.open * rate,
        high: bar.high * rate,
        low: bar.low * rate,
        close: bar.close * rate,
        ..*bar
    }
}

/// `convertedPeriods`: the extremes of the days that open within each bar.
fn period(
    bar: &Bar,
    days: &mut std::iter::Peekable<std::slice::Iter<'_, Bar>>,
    rates: &Rates,
) -> Bar {
    let mut out = Bar {
        open: f64::NAN,
        high: f64::NAN,
        low: f64::NAN,
        close: f64::NAN,
        ..*bar
    };
    while days.next_if(|d| d.time < bar.time).is_some() {}
    let mut first = true;
    while let Some(day) = days.next_if(|d| d.time < bar.close_time) {
        let day = candle(day, rates);
        if std::mem::take(&mut first) {
            out.open = day.open;
        }
        if day.high.is_finite() {
            out.high = match out.high.is_nan() {
                true => day.high,
                false => math_max([out.high, day.high]),
            };
        }
        if day.low.is_finite() {
            out.low = match out.low.is_nan() {
                true => day.low,
                false => math_min([out.low, day.low]),
            };
        }
        out.close = day.close;
    }
    out
}

/// The bars converted; `days`: those of the whole time, for a timeframe
/// [`of_days`].
pub(crate) fn bars(raw: &BarData, days: Option<&BarData>, rates: &Rates) -> BarData {
    let bars = match days {
        None => raw.bars.iter().map(|b| candle(b, rates)).collect(),
        Some(days) => {
            let mut days = days.bars.iter().peekable();
            let one = |b| period(b, &mut days, rates);
            raw.bars.iter().map(one).collect()
        }
    };
    raw.with_bars(bars)
}

/// `quotedSymbol`: the symbol with its prices in a currency, to the decimals
/// that has.
pub(crate) fn symbol(base: &SymbolInfo, ticker: &str, currency: &str) -> SymbolInfo {
    let mut info = base.with("tickerid", Value::str(ticker));
    if base.text("currency") != Some(currency) {
        let scale = 10f64.powi(decimals(currency));
        info = info
            .with("currency", Value::str(currency))
            .with("mintick", Value::Num(1.0 / scale))
            .with("minmove", Value::Num(1.0))
            .with("pricescale", Value::Num(scale));
    }
    info
}

/// `maximumFractionDigits` of a currency in `Intl` (ICU 76), 2 for a code it
/// does not know and for one that is no three letters.
fn decimals(currency: &str) -> i32 {
    match currency {
        "ADP" | "AFN" | "ALL" | "BIF" | "BYR" | "CLP" | "DJF" | "ESP" | "GNF" | "IQD" | "IRR"
        | "ISK" | "ITL" | "JPY" | "KMF" | "KPW" | "KRW" | "LAK" | "LBP" | "LUF" | "MGA" | "MGF"
        | "MMK" | "MRO" | "PYG" | "RSD" | "RWF" | "SLL" | "SOS" | "STD" | "SYP" | "TMM" | "TRL"
        | "UGX" | "UYI" | "VND" | "VUV" | "XAF" | "XOF" | "XPF" | "YER" | "ZMK" | "ZWD" => 0,
        "BHD" | "JOD" | "KWD" | "LYD" | "OMR" | "TND" => 3,
        "CLF" | "UYW" => 4,
        _ => 2,
    }
}

/// `chartRequestSource`: the bars that open in a range, the last ones of a
/// window.
pub(crate) fn part(bars: &Rc<BarData>, range: &crate::Range) -> Rc<BarData> {
    let all = &bars.bars;
    let end = all.iter().rposition(|b| b.time <= range.to);
    let end = end.map_or(0, |i| i + 1);
    let start = range.from.map_or(0, |from| {
        let before = all[..end].iter().rposition(|b| b.time < from);
        before.map_or(0, |i| i + 1)
    });
    let start = range
        .limit
        .map_or(start, |n| start.max(end.saturating_sub(n as usize)));
    if start == 0 && end == all.len() {
        return Rc::clone(bars);
    }
    Rc::new(bars.part(start, end))
}
