// SPDX-License-Identifier: AGPL-3.0-only

//! What the market and the chart decide: `syminfo.*`, `timeframe.*`,
//! `chart.*`, `session.*` (`Ix`, `Mx`, `sx` of the bundle and the request's
//! `market.symbolInfo`), and the constants of the other namespaces.

use pine_vm::{EnvValue, Value};

use crate::constants::{constant, Constant};
use crate::timeframe;
use crate::Ty;

/// `syminfo.*`: a field of the request's symbol, `undefined` where it has
/// none.
fn syminfo(field: &str) -> Option<Ty> {
    Some(match field {
        "basecurrency" | "country" | "currency" | "current_contract" | "description"
        | "industry" | "isin" | "main_tickerid" | "prefix" | "root" | "sector" | "session"
        | "ticker" | "tickerid" | "timezone" | "type" | "volumetype" => Ty::Str,
        "mintick"
        | "mincontract"
        | "pointvalue"
        | "target_price_average"
        | "target_price_high"
        | "target_price_low"
        | "target_price_median" => Ty::Float,
        "employees"
        | "expiration_date"
        | "minmove"
        | "pricescale"
        | "recommendations_buy"
        | "recommendations_buy_strong"
        | "recommendations_date"
        | "recommendations_hold"
        | "recommendations_sell"
        | "recommendations_sell_strong"
        | "recommendations_total"
        | "shareholders"
        | "shares_outstanding_float"
        | "shares_outstanding_total"
        | "target_price_date"
        | "target_price_estimates" => Ty::Int,
        _ => return None,
    })
}

/// The type of a value the host fills in ([`resolve`]).
pub fn ty(name: &str) -> Option<Ty> {
    if name == NOW {
        return Some(Ty::Int);
    }
    let (space, field) = name.split_once('.')?;
    match space {
        "syminfo" => syminfo(field),
        "timeframe" => Some(match field {
            "period" | "main_period" => Ty::Str,
            "multiplier" => Ty::Int,
            "isdwm" | "isdaily" | "isweekly" | "ismonthly" | "isticks" | "isseconds"
            | "isminutes" | "isintraday" => Ty::Bool,
            _ => return None,
        }),
        "session" => Some(match field {
            "ismarket" | "ispremarket" | "ispostmarket" | "isfirstbar" | "isfirstbar_regular"
            | "islastbar" | "islastbar_regular" => Ty::Bool,
            _ => return None,
        }),
        "dividends" | "earnings" => forecast(name).map(|(_, _, ty)| ty),
        "chart" => Some(match field {
            "bg_color" | "fg_color" => Ty::Color,
            "left_visible_bar_time" | "right_visible_bar_time" => Ty::Int,
            "is_standard" | "is_heikinashi" | "is_kagi" | "is_linebreak" | "is_pnf"
            | "is_range" | "is_renko" => Ty::Bool,
            _ => return None,
        }),
        _ => None,
    }
}

/// The next dividend and report of the symbol: the namespace, the field of the
/// host's answer, the type.
fn forecast(name: &str) -> Option<(&'static str, &'static str, Ty)> {
    Some(match name {
        "dividends.future_amount" => ("dividends", "amount", Ty::Float),
        "dividends.future_ex_date" => ("dividends", "ex_date", Ty::Int),
        "dividends.future_pay_date" => ("dividends", "pay_date", Ty::Int),
        "earnings.future_eps" => ("earnings", "eps", Ty::Float),
        "earnings.future_revenue" => ("earnings", "revenue", Ty::Float),
        "earnings.future_time" => ("earnings", "time", Ty::Int),
        "earnings.future_period_end_time" => ("earnings", "period_end_time", Ty::Int),
        _ => return None,
    })
}

/// Whether the value is one of those, whose read may fail.
pub fn is_forecast(name: &str) -> bool {
    forecast(name).is_some()
}

/// `timenow`: one instant for the whole run (`Date.now()` as the host's
/// message came).
pub const NOW: &str = "timenow";

/// Whether the value reads the bars' calendar.
pub fn needs_calendar(name: &str) -> bool {
    matches!(
        name,
        "session.isfirstbar"
            | "session.isfirstbar_regular"
            | "session.islastbar"
            | "session.islastbar_regular"
    )
}

/// A constant of a namespace (`size.small`, `dayofweek.monday`,
/// `session.regular`), its value and type.
pub fn constant_value(name: &str) -> Option<(Value, Ty)> {
    let (space, member) = name.split_once('.')?;
    match (space, member) {
        ("session", "regular" | "extended") => return Some((Value::str(member), Ty::Str)),
        ("alert", "freq_all") => return Some((Value::str("all"), Ty::Str)),
        ("alert", "freq_once_per_bar") => return Some((Value::str("once_per_bar"), Ty::Str)),
        ("alert", "freq_once_per_bar_close") => {
            return Some((Value::str("once_per_bar_close"), Ty::Str))
        }
        _ => {}
    }
    // The next dividend and report are the market's (an `events` read).
    if matches!(space, "dividends" | "earnings") && member.starts_with("future_") {
        return None;
    }
    Some(match constant(space, member)? {
        Constant::Str(s) => (Value::str(s), Ty::Str),
        Constant::Num(n) => (Value::Num(*n), Ty::Int),
    })
}

/// The request's `market`, as the host reads it.
pub struct Market<'a> {
    /// A field of `market.symbolInfo`; `None` where it has none.
    pub symbol: &'a dyn Fn(&str) -> Option<Value>,
    /// The timeframe of the bars: the chart's, or the requested one.
    pub timeframe: &'a str,
    /// The chart's timeframe and ticker, also inside a request.
    pub main_timeframe: &'a str,
    pub main_tickerid: Value,
    /// `market.session` (`regular`, `extended`).
    pub session: Option<&'a str>,
    /// `stockChartTheme === 'light'`.
    pub light: bool,
    /// `Date.now()`.
    pub now: f64,
    /// The times of the first and the last bar the chart shows, where the host says.
    pub visible: Option<(f64, f64)>,
    /// The kind of the chart's bars, as its ticker says; empty for candles.
    pub style: &'a str,
    /// The bars are a Taiwan stock's or index's as they trade, in its time zone.
    pub taiwan: bool,
}

/// The value of an environment name for this run.
pub fn resolve(name: &str, market: &Market) -> Result<EnvValue, String> {
    let (space, field) = name.split_once('.').unwrap_or((name, ""));
    let chart = timeframe::runtime(market.timeframe);
    let unit = chart.as_ref().map(|c| c.unit);
    let constant = |v: Value| Ok(EnvValue::Const(v));
    if let Some((space, field, _)) = forecast(name) {
        return Ok(EnvValue::Forecast(space, field));
    }
    if let ("chart", "left_visible_bar_time" | "right_visible_bar_time") = (space, field) {
        let right = field.starts_with("right");
        let time = market.visible.map(|(l, r)| if right { r } else { l });
        return Ok(EnvValue::Visible { right, time });
    }
    match space {
        NOW => constant(Value::Num(market.now)),
        "syminfo" => constant(match field {
            "session" => Value::str(market.session.unwrap_or("regular")),
            "main_tickerid" => market.main_tickerid.clone(),
            _ => (market.symbol)(field).unwrap_or(Value::Undef),
        }),
        "timeframe" => constant(match field {
            "period" => Value::str(&period(market.timeframe)),
            "main_period" => Value::str(&period(market.main_timeframe)),
            "multiplier" => Value::Num(chart.map_or(1.0, |c| f64::from(c.multiplier))),
            "isdwm" => Value::Bool(matches!(unit, Some("D" | "W" | "M"))),
            "isintraday" => Value::Bool(!matches!(unit, Some("D" | "W" | "M"))),
            "isdaily" => Value::Bool(unit == Some("D")),
            "isweekly" => Value::Bool(unit == Some("W")),
            "ismonthly" => Value::Bool(unit == Some("M")),
            "isticks" => Value::Bool(unit == Some("T")),
            "isseconds" => Value::Bool(unit == Some("S")),
            _ => Value::Bool(unit == Some("")),
        }),
        "session" => match field {
            "ismarket" => constant(Value::Bool(true)),
            "ispremarket" | "ispostmarket" => constant(Value::Bool(false)),
            "isfirstbar" | "isfirstbar_regular" => Ok(EnvValue::FirstOfDay),
            // On minutes the exchange session's close decides
            // (`bindSessionClose`).
            _ => {
                let of = |field: &str| match (market.symbol)(field) {
                    Some(Value::Str(hours)) => Some(hours),
                    _ => None,
                };
                let hours = match (field, market.session) {
                    ("islastbar", Some("extended")) => of("session_extended").or(of("session")),
                    _ => of("session"),
                };
                let hours = hours.filter(|h| {
                    let minutes = matches!(unit, Some("" | "S"));
                    minutes && market.taiwan && h.as_str().contains('-')
                });
                Ok(match hours {
                    Some(hours) => EnvValue::ClosesSession(
                        std::rc::Rc::from(hours.as_str()),
                        crate::projection::closes_session,
                    ),
                    None => EnvValue::LastOfDay,
                })
            }
        },
        _ => constant(match (field, market.light) {
            ("bg_color", true) => Value::str("#ffffff"),
            ("bg_color", false) => Value::str("#151619"),
            ("fg_color", true) => Value::str("#1e293b"),
            ("fg_color", false) => Value::str("#b2b5be"),
            ("is_standard", _) => Value::Bool(matches!(market.style, "" | "standard")),
            ("is_heikinashi", _) => Value::Bool(market.style == "heikinashi"),
            // `is_kagi`, `is_renko`, …: the kind with its settings.
            (kind, _) => Value::Bool(
                kind.strip_prefix("is_")
                    .and_then(|kind| market.style.strip_prefix(kind))
                    .is_some_and(|rest| rest.starts_with('-')),
            ),
        }),
    }
}

/// `timeframe.period` (`kl(chart, true)`): the multiplier is always written.
pub fn period(chart: &str) -> String {
    match timeframe::runtime(chart) {
        Some(frame) => frame.name(),
        None => chart.to_string(),
    }
}

/// `ES(hours)`: the opening minute of an exchange session that opens on the
/// day before; `None` for one within a day.
pub fn overnight(hours: &str) -> Option<f64> {
    let hours = pine_vm::value::js_trim(hours);
    let window = hours.split(':').next()?.split(',').next()?;
    let (from, to) = window.split_once('-')?;
    let minute = |s: &str| {
        let digits = s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit());
        digits
            .then(|| Some(s[..2].parse::<f64>().ok()? * 60.0 + s[2..].parse::<f64>().ok()?))
            .flatten()
    };
    let (from, to) = (minute(from)?, minute(to)?);
    let to = if to == 0.0 { 1440.0 } else { to };
    (from >= to && to < 1440.0).then_some(from)
}
