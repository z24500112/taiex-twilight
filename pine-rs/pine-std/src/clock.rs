// SPDX-License-Identifier: AGPL-3.0-only

//! The calendar, timeframe and log built-ins: `hour(time, zone)` and its
//! kin (`ha`), `timestamp()` (`web/src/pine-timestamp.ts`), `timeframe.*()`
//! (`Ix`), `log.*` (`Nx`), and the calls that do nothing here
//! (`max_bars_back()`, `alert()` on history).

use pine_vm::calendar::{self, fields, DateField, Fields, Zone};
use pine_vm::ir::CallSite;
use pine_vm::ta::TaCall;
use pine_vm::{BuiltinSeries, RunError, State, SymInfo, Value};

use crate::timeframe::{runtime, Timeframe};
use crate::timestamp::{parse_string, Parsed};

type Result = std::result::Result<Value, RunError>;

const DAY: f64 = 86_400_000.0;

fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Undef)
}

fn unsupported(site: &CallSite, what: &str) -> RunError {
    RunError::new(format!(
        "not supported yet: {} {what} at {}:0",
        site.name, site.line
    ))
}

/// `r.timezone || syminfo.timezone || "UTC"`.
fn zone_name(state: &State, written: &Value) -> String {
    match written {
        Value::Str(s) if !s.is_empty() => s.as_str().to_string(),
        _ => symbol_zone(&state.syminfo).to_string(),
    }
}

fn symbol_zone(info: &SymInfo) -> &str {
    match info.timezone.as_deref() {
        Some(z) if !z.is_empty() => z,
        _ => "UTC",
    }
}

/// `ha.any(time, timezone)`.
fn date_part(state: &mut State, site: &CallSite, args: &[Value], field: DateField) -> Result {
    let time = match args.first() {
        None => state.bars.series(BuiltinSeries::Time, state.idx),
        Some(Value::Num(t)) => *t,
        // Only a number is a time.
        Some(_) => f64::NAN,
    };
    if time.is_nan() {
        return Ok(Value::NA);
    }
    let name = zone_name(state, &arg(args, 1));
    let zone = calendar::zone(&name);
    let limited = match zone {
        Zone::Fixed(offset) => time + offset,
        _ => time,
    };
    // An invalid `Date`.
    if limited.abs() > 8.64e15 {
        return Ok(Value::NA);
    }
    let found: Option<Fields> = match zone {
        Zone::Unknown => return Err(unsupported(site, "in this time zone")),
        zone => fields(time, zone),
    };
    match found {
        Some(f) => Ok(Value::Num(f.field(field))),
        None => Err(unsupported(site, "at this time")),
    }
}

macro_rules! parts {
    ($($name:ident $field:ident),*) => {
        $(pub fn $name(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
            date_part(state, site, args, DateField::$field)
        })*
    };
}

parts!(
    year Year, month Month, weekofyear WeekOfYear, dayofmonth DayOfMonth,
    dayofweek DayOfWeek, hour Hour, minute Minute, second Second
);

/// The zones `timeZone()` knows (`web/src/pine-session-clock.ts`): also
/// `UTC+0530`.
pub(crate) fn stamp_zone(name: &str) -> Zone {
    if matches!(name, "Etc/UTC" | "Etc/GMT") {
        return Zone::Fixed(0.0);
    }
    let upper = name.to_ascii_uppercase();
    if let Some(rest) = upper
        .strip_prefix("UTC")
        .or_else(|| upper.strip_prefix("GMT"))
    {
        if rest.is_empty() {
            return Zone::Fixed(0.0);
        }
        let sign = if rest.starts_with('-') { -1.0 } else { 1.0 };
        if let Some(digits) = rest.strip_prefix(['+', '-']) {
            let (hours, minutes) = match digits.split_once(':') {
                Some((h, m)) => (h, m),
                None if digits.len() > 2 => digits.split_at(digits.len() - 2),
                None => (digits, "00"),
            };
            let all = |s: &str| s.bytes().all(|b| b.is_ascii_digit());
            if all(hours) && all(minutes) && (1..=2).contains(&hours.len()) && minutes.len() == 2 {
                let (h, m): (f64, f64) = (
                    hours.parse().unwrap_or(99.0),
                    minutes.parse().unwrap_or(99.0),
                );
                return if h > 23.0 || m > 59.0 {
                    Zone::Invalid
                } else {
                    Zone::Fixed(sign * (h * 60.0 + m) * 60_000.0)
                };
            }
        }
        // `Intl` knows one other name that starts so.
        return match upper == "GMT0" {
            true => Zone::Fixed(0.0),
            false => Zone::Invalid,
        };
    }
    // `Intl` accepts letters, digits, `/`, `_`, `+`, `-` only.
    let known = |b: u8| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'_' | b'+' | b'-' | b':');
    if name.is_empty() || !name.bytes().all(known) {
        Zone::Invalid
    } else {
        calendar::named(name)
    }
}

/// `wallTime`: the parts as a UTC instant, in the Julian calendar before
/// October 15, 1582 (na is 0).
fn wall_time(p: &[f64; 6]) -> f64 {
    // `setUTC…` truncates its arguments.
    let or0 = |x: f64| if x.is_nan() { 0.0 } else { x };
    let [year, month, day, hour, minute, second] = p.map(or0);
    if p.iter().any(|x| x.is_infinite()) {
        return f64::NAN;
    }
    let trunc = f64::trunc;
    let (year, month0) = (trunc(year), trunc(month - 1.0));
    let y = year + (month0 / 12.0).floor();
    let m = month0 - (month0 / 12.0).floor() * 12.0;
    let first = calendar::days(y, m + 1.0, 1.0) * DAY;
    if first.abs() > 8.64e15 {
        return f64::NAN;
    }
    let leap_year = y - f64::from(m < 2.0);
    let date = first + (trunc(day) - 1.0) * DAY;
    if date.abs() > 8.64e15 {
        return f64::NAN;
    }
    let mut stamp =
        date + trunc(hour) * 3_600_000.0 + trunc(minute) * 60_000.0 + trunc(second) * 1000.0;
    if stamp.abs() > 8.64e15 {
        return f64::NAN;
    }
    // 1582-10-15.
    if stamp < -12_219_292_800_000.0 {
        let julian = (leap_year / 100.0).floor() - (leap_year / 400.0).floor() - 2.0;
        stamp += julian * DAY;
    }
    stamp
}

/// `zone.instant(stamp, 'later')`.
fn instant(stamp: f64, zone: Zone) -> Option<f64> {
    let offset = |t: f64| calendar::offset(zone, t);
    let before = stamp - offset(stamp - DAY)?;
    let after = stamp - offset(stamp + DAY)?;
    if before == after {
        return Some(before);
    }
    let is = |t: f64| Some(t + offset(t)? == stamp);
    Some(match (is(before)?, is(after)?) {
        (true, true) => before.max(after),
        (_, true) => after,
        (true, _) => before,
        _ => before.max(after),
    })
}

/// `timestamp(dateString)`, `timestamp([timezone, ]year, month, day, hour,
/// minute, second)`.
pub fn timestamp(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    if let [Value::Str(text)] = args {
        return match parse_string(text.as_str(), Some(6)) {
            Parsed::Time(t) => Ok(Value::Num(t)),
            Parsed::Local => Err(unsupported(site, "of a date in the machine's time zone")),
        };
    }
    let (written, parts) = match args.first() {
        Some(Value::Str(_)) => (args[0].clone(), &args[1..]),
        _ => (Value::Undef, args),
    };
    let mut numbers = [0.0; 6];
    for (n, v) in numbers.iter_mut().zip(parts) {
        *n = match v {
            Value::Num(x) => *x,
            Value::Undef | Value::Null => f64::NAN,
            _ => return Err(unsupported(site, "of these arguments")),
        };
    }
    let name = zone_name(state, &written);
    let zone = match stamp_zone(&name) {
        Zone::Unknown => return Err(unsupported(site, "in this time zone")),
        Zone::Invalid => {
            return Err(RunError::builtin(
                state.idx,
                "RE10133",
                &format!("Incorrect `timezone` value for the timestamp() function: \"{name}\". The value must be a string in either UTC/GMT notation (e.g. \"UTC-5\", \"GMT+0530\") or an IANA time zone database name (e.g. \"America/New_York\")."),
                "timestamp",
                None,
            ))
        }
        zone => zone,
    };
    let stamp = wall_time(&numbers);
    if !stamp.is_finite() || stamp.abs() > 8.64e15 - DAY {
        return Ok(Value::NA);
    }
    // 1900-01-01: before it the zone's standard offset.
    if stamp >= -2_208_988_800_000.0 {
        return match instant(stamp, zone) {
            Some(t) => Ok(Value::Num(t)),
            None => Err(unsupported(site, "at this time")),
        };
    }
    let standard = match zone {
        Zone::Fixed(o) => o,
        Zone::Taipei => 28_800_000.0,
        // What holds in winter and in summer 2050, for good as in 2039.
        Zone::Named(_) => {
            let at = |time| calendar::offset(zone, time).expect("a time of the table");
            at(2_177_452_800_000.0_f64).min(at(2_193_091_200_000.0))
        }
        _ => return Err(unsupported(site, "at this time")),
    };
    Ok(Value::Num(stamp - standard))
}

/// `resolve(tf)`: an empty or na timeframe is the chart's.
fn frame_of(info: &SymInfo, v: &Value) -> std::result::Result<Timeframe, String> {
    let chart = || {
        runtime(&info.timeframe).unwrap_or(Timeframe {
            unit: "D",
            multiplier: 1,
        })
    };
    match v {
        Value::Undef | Value::Null => Ok(chart()),
        Value::Num(n) if n.is_nan() => Ok(chart()),
        Value::Str(s) if s.is_empty() => Ok(chart()),
        other => {
            let text = other.to_js_string();
            runtime(text.as_str()).ok_or_else(|| text.as_str().to_string())
        }
    }
}

#[derive(Clone)]
struct Change {
    bar: Option<usize>,
    previous: f64,
    current: f64,
}

impl pine_vm::ta::Lasting for Change {}

/// `timeframe.change(timeframe)`: the period of this bar's open differs
/// from that of the finished bar the call last ran on.
pub fn change(call: &mut TaCall<'_>) -> Result {
    let frame = frame_of(call.syminfo, &call.value(0)).map_err(|text| {
        RunError::new(format!(
            "Cannot parse resolution '{text}'. - Invalid format"
        ))
    })?;
    let idx = call.idx;
    let open = call.bars.series(BuiltinSeries::Time, idx);
    let info = call.syminfo;
    let line = call.site.line;
    let finished = !call.bars.forming(idx);
    let state = call.state(|| Change {
        bar: None,
        previous: f64::NAN,
        current: f64::NAN,
    });
    if state.bar != Some(idx) {
        state.previous = state.current;
        state.bar = Some(idx);
    }
    if finished {
        state.current = open;
    }
    let previous = state.previous;
    if !previous.is_finite() || !open.is_finite() {
        return Ok(Value::Bool(false));
    }
    let bucket = |t: f64| {
        period_start(t, frame, info).ok_or_else(|| {
            RunError::new(format!(
                "not supported yet: timeframe.change() in this time zone at {line}:0"
            ))
        })
    };
    Ok(Value::Bool(bucket(open)? != bucket(previous)?))
}

/// `ix(time, frame, zone, session)`: the start of the period that holds a
/// time (a calendar one counts trading days in the symbol's time zone).
fn period_start(time: f64, frame: Timeframe, info: &SymInfo) -> Option<f64> {
    if !matches!(frame.unit, "D" | "W" | "M") {
        return Some(bucket(time, frame));
    }
    let f = fields(time, calendar::zone(symbol_zone(info)))?;
    let day = calendar::days(f.year, f.month, f.day) * DAY;
    let day = match info.overnight {
        Some(open) if f.hour * 60.0 + f.minute >= open => day + DAY,
        _ => day,
    };
    Some(bucket(day, frame))
}

/// `Jp`.
fn bucket(t: f64, frame: Timeframe) -> f64 {
    let r = f64::from(frame.multiplier);
    let day = (t / DAY).floor();
    let (year, month, _) = calendar::civil(day);
    match frame.unit {
        "D" => {
            let first = calendar::days(year, 1.0, 1.0);
            (first + ((day - first) / r).floor() * r) * DAY
        }
        "W" => {
            // 1970-01-01 was a Thursday.
            let monday = day - (day + 3.0).rem_euclid(7.0);
            let first = first_monday(calendar::civil(monday).0);
            let weeks = ((monday - first) / 7.0).round();
            (first + (weeks / r).floor() * r * 7.0) * DAY
        }
        "M" => calendar::days(year, ((month - 1.0) / r).floor() * r + 1.0, 1.0) * DAY,
        _ => {
            let span = seconds(frame) * 1000.0;
            let start = day * DAY;
            start + ((t - start) / span).floor() * span
        }
    }
}

/// `kS(year)`: the day of the year's first Monday.
fn first_monday(year: f64) -> f64 {
    let first = calendar::days(year, 1.0, 1.0);
    let weekday = (first + 4.0).rem_euclid(7.0);
    first + (8.0 - weekday).rem_euclid(7.0)
}

/// `Ui(frame)`.
fn seconds(frame: Timeframe) -> f64 {
    f64::from(frame.multiplier)
        * match frame.unit {
            "S" => 1.0,
            "" => 60.0,
            "D" => 86_400.0,
            "W" => 604_800.0,
            "M" => 2_628_003.0,
            _ => f64::NAN,
        }
}

/// `timeframe.in_seconds(timeframe)`.
pub fn in_seconds(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let v = arg(args, 0);
    let chart = match &v {
        Value::Undef | Value::Null => true,
        Value::Num(n) => n.is_nan(),
        Value::Str(s) => s.is_empty(),
        _ => false,
    };
    if chart {
        return Ok(Value::Num(match frame_of(&state.syminfo, &v) {
            Ok(frame) => seconds(frame),
            Err(_) => f64::NAN,
        }));
    }
    // `/^(\d*)([SDWMT]?)$/`.
    if let Value::Str(s) = &v {
        let s = s.as_str();
        let digits = s.bytes().take_while(u8::is_ascii_digit).count();
        let n: f64 = if digits == 0 {
            1.0
        } else {
            s[..digits].parse().unwrap_or(f64::NAN)
        };
        let unit = match &s[digits..] {
            "" => 60.0,
            "S" => 1.0,
            "D" => 86_400.0,
            "W" => 604_800.0,
            "M" => 2_628_003.0,
            "T" => f64::NAN,
            _ => 0.0,
        };
        if unit != 0.0 && n > 0.0 && n <= 9_007_199_254_740_991.0 {
            return Ok(Value::Num(unit * n));
        }
    }
    Err(RunError::builtin(
        state.idx,
        "RE10059",
        &format!(
            "Invalid value of the 'period' argument ('{}') in the 'timeframe.in_seconds()' function.",
            v.to_js_string().as_str()
        ),
        "timeframe.in_seconds",
        site.frame.as_ref(),
    ))
}

/// `timeframe.from_seconds(seconds)` (`Y$`).
pub fn from_seconds(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let t = match arg(args, 0) {
        Value::Undef | Value::Null => f64::NAN,
        v => v.to_number(),
    };
    if t.is_nan() {
        return Ok(Value::str("0D"));
    }
    let n = |x: f64| Value::Num(x).to_js_string().as_str().to_string();
    Ok(Value::str(&if t >= 365.0 * 86_400.0 {
        "12M".to_string()
    } else if t <= 30.0 {
        let list = [1.0, 5.0, 10.0, 15.0, 30.0];
        format!(
            "{}S",
            n(*list.iter().find(|e| t <= **e).unwrap_or(&f64::NAN))
        )
    } else if t < 86_400.0 {
        n((t / 60.0).ceil())
    } else if t % 604_800.0 == 0.0 {
        format!("{}W", n(t / 604_800.0))
    } else if t % 2_628_003.0 == 0.0 {
        format!("{}M", n(t / 2_628_003.0))
    } else {
        format!("{}D", n((t / 86_400.0).ceil()))
    }))
}

/// `max_bars_back(var, num)`: nothing.
pub fn nothing(_: &mut State, _: &CallSite, _: &[Value]) -> Result {
    Ok(Value::Undef)
}

/// `string(x)`: na is `""`.
pub fn string(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    Ok(match arg(args, 0) {
        Value::Undef | Value::Null => Value::str(""),
        Value::Num(n) if n.is_nan() => Value::str(""),
        v => Value::Str(v.to_js_string()),
    })
}

/// `[yyyy-MM-ddTHH:mm:ss.SSS+hh:mm]` of the bar's open time in the
/// symbol's time zone (`lQ`).
fn log_time(state: &State, site: &CallSite) -> std::result::Result<String, RunError> {
    let time = state.bars.series(BuiltinSeries::Time, state.idx);
    let minutes = match calendar::zone(symbol_zone(&state.syminfo)) {
        Zone::Fixed(o) => o / 60_000.0,
        Zone::Invalid => 0.0,
        zone => match calendar::offset(zone, time) {
            Some(o) => (o / 60_000.0).round(),
            None => return Err(unsupported(site, "in this time zone")),
        },
    };
    let local = time + minutes * 60_000.0;
    let f = fields(local, Zone::Fixed(0.0)).filter(|f| (0.0..10_000.0).contains(&f.year));
    let Some(f) = f else {
        return Err(unsupported(site, "at this time"));
    };
    Ok(format!(
        "[{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}{}{:02}:{:02}]",
        f.year,
        f.month,
        f.day,
        f.hour,
        f.minute,
        f.second,
        local.trunc().rem_euclid(1000.0),
        if minutes >= 0.0 { '+' } else { '-' },
        (minutes / 60.0).abs().floor(),
        (minutes % 60.0).abs(),
    ))
}

fn log(state: &mut State, site: &CallSite, args: &[Value], level: &'static str) -> Result {
    let stamp = log_time(state, site)?;
    let text = if args.len() > 1 {
        crate::string::format(state, site, args)?
    } else {
        arg(args, 0)
    };
    state
        .logs
        .push((level, format!("{stamp} {}", text.to_js_string().as_str())));
    Ok(Value::Undef)
}

pub fn log_info(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    log(state, site, args, "log")
}

pub fn log_warning(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    log(state, site, args, "warn")
}

pub fn log_error(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    log(state, site, args, "error")
}

/// `alert(message, freq)`: on a realtime bar, once for each call written unless `freq` says
/// always, or once the bar is over (`Nu.any` of the bundle).
pub fn alert(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    if !state.realtime() {
        return Ok(Value::Undef);
    }
    let freq = match args.get(1) {
        None | Some(Value::Undef) => "once_per_bar",
        Some(Value::Str(freq)) => freq.as_str(),
        _ => "",
    };
    let once = |freq: &str| matches!(freq, "once_per_bar" | "once_per_bar_close");
    let told =
        || {
            state.alerts.fired.iter().any(|a| {
                a.freq.as_deref().is_some_and(once) && *a.id == *site.id && a.bar == state.idx
            })
        };
    let sent = match freq {
        "once_per_bar_close" => state.bars.forming(state.idx) || told(),
        "once_per_bar" => told(),
        _ => false,
    };
    if !sent {
        let message = arg(args, 0).to_js_string().as_str().to_string();
        state.fire(site.id.to_string(), message, None, Some(freq.to_string()));
    }
    Ok(Value::Undef)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn utc(y: f64, m: f64, d: f64) -> f64 {
        calendar::days(y, m, d) * DAY
    }

    #[test]
    fn wall_times() {
        assert_eq!(
            wall_time(&[2020.0, 1.0, 1.0, 0.0, 0.0, 0.0]),
            utc(2020.0, 1.0, 1.0)
        );
        // na is zero, months and days carry over.
        assert_eq!(
            wall_time(&[2020.0, f64::NAN, 1.0, 0.0, 0.0, 0.0]),
            utc(2019.0, 12.0, 1.0)
        );
        assert_eq!(
            wall_time(&[2020.0, 14.0, 31.0, 25.0, 0.0, 0.0]),
            utc(2021.0, 3.0, 4.0) + 3_600_000.0
        );
        // October 5 and October 15, 1582 are the same day.
        assert_eq!(
            wall_time(&[1582.0, 10.0, 5.0, 0.0, 0.0, 0.0]),
            wall_time(&[1582.0, 10.0, 15.0, 0.0, 0.0, 0.0])
        );
    }

    #[test]
    fn periods() {
        let week = Timeframe {
            unit: "W",
            multiplier: 1,
        };
        assert_eq!(bucket(utc(2026.0, 1.0, 4.0), week), utc(2025.0, 12.0, 29.0));
        let quarter = Timeframe {
            unit: "M",
            multiplier: 3,
        };
        assert_eq!(
            bucket(utc(2026.0, 5.0, 4.0), quarter),
            utc(2026.0, 4.0, 1.0)
        );
    }

    #[test]
    fn zones_of_timestamp() {
        assert_eq!(stamp_zone("UTC+0530"), Zone::Fixed(19_800_000.0));
        assert_eq!(stamp_zone("gmt-5"), Zone::Fixed(-18_000_000.0));
        assert_eq!(stamp_zone("UTC+24"), Zone::Invalid);
        assert_eq!(stamp_zone("no zone"), Zone::Invalid);
        assert_eq!(stamp_zone("America/New_Amsterdam"), Zone::Unknown);
        assert_eq!(stamp_zone("asia/taipei"), Zone::Taipei);
    }
}
