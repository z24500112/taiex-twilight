// SPDX-License-Identifier: AGPL-3.0-only

//! Pine timeframes (`web/src/pine-periods.ts`, `parsePineTimeframe`).

/// The unit's letter (`""` for minutes) and the multiplier.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Timeframe {
    pub unit: &'static str,
    pub multiplier: u32,
}

impl Timeframe {
    /// `name`: the multiplier always written (`1D`).
    pub fn name(self) -> String {
        format!("{}{}", self.multiplier, self.unit)
    }
}

/// `None`: `Pine 週期語法無效`.
pub fn parse(text: &str) -> Option<Timeframe> {
    let digits = text.bytes().take_while(u8::is_ascii_digit).count();
    let (unit, maximum) = match &text[digits..] {
        "" => ("", 1440),
        "D" => ("D", 365),
        "W" => ("W", 52),
        "M" => ("M", 12),
        "S" => ("S", 45),
        "T" => ("T", 1000),
        _ => return None,
    };
    let multiplier: f64 = if digits == 0 {
        1.0
    } else {
        text[..digits].parse().ok()?
    };
    if text.is_empty() || multiplier < 1.0 || multiplier > f64::from(maximum) {
        return None;
    }
    let multiplier = multiplier as u32;
    let listed = match unit {
        "S" => matches!(multiplier, 1 | 5 | 10 | 15 | 30 | 45),
        "T" => matches!(multiplier, 1 | 10 | 100 | 1000),
        _ => true,
    };
    listed.then_some(Timeframe { unit, multiplier })
}

/// `un(text)`: the timeframes PineTS itself reads (`timeframe.change`,
/// `timeframe.*` of the chart): any count, lower case and hours too.
pub fn runtime(text: &str) -> Option<Timeframe> {
    let text = pine_vm::value::js_trim(text);
    let digits = text.bytes().take_while(u8::is_ascii_digit).count();
    let written = digits > 0;
    let n: f64 = if written {
        text[..digits].parse().ok()?
    } else {
        1.0
    };
    if text.is_empty() || n < 1.0 {
        return None;
    }
    let (unit, n) = match &text[digits..] {
        "" => ("", n),
        "T" if matches!(n as u64, 1 | 10 | 100 | 1000) => ("T", n),
        "S" | "s" => ("S", n),
        "D" | "d" => ("D", n),
        "W" | "w" => ("W", n),
        "M" => ("M", n),
        "m" if written => ("", n),
        "m" => ("M", 1.0),
        "H" | "h" => ("", n * 60.0),
        _ => return None,
    };
    if unit.is_empty() && n > 1440.0 || n > f64::from(u32::MAX) {
        return None;
    }
    Some(Timeframe {
        unit,
        multiplier: n as u32,
    })
}
