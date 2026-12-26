// SPDX-License-Identifier: AGPL-3.0-only

//! `time(timeframe, …)` and `time_close(timeframe, …)`: where the period of a
//! timeframe that holds a bar begins and ends (`web/src/pine-clock.ts`,
//! `project`; `web/src/pine-session-clock.ts`; the arguments: `sr` over the
//! signatures `oz` of the bundle).
//!
//! The JavaScript engine asks for a year of the exchange's calendar the first
//! time it needs one, gives na meanwhile and runs the whole script again when
//! it has it. Here the year is read where it is needed
//! (`pine-rs/DESIGN-M3.md` §M7.4).
//!
//! Dates are days from 1970-01-01, instants milliseconds. What the engine
//! leaves to PineTS's own clock (`project` gives `undefined`: another market
//! than Taiwan's, sessions it does not read) is refused.

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use pine_vm::calendar::{self, Zone};
use pine_vm::ir::CallSite;
use pine_vm::{Bar, BarData, Clock, RunError, SessionDay, State, SymInfo, Value};

use crate::clock::stamp_zone;
use crate::timeframe::{parse, Timeframe};

type Result<T> = std::result::Result<T, RunError>;

const DAY: f64 = 86_400_000.0;
const MINUTE: f64 = 60_000.0;

/// What `site.params` calls an argument by its place.
pub const POSITIONAL: &str = "#";

/// The parameters by name.
pub const PARAMETERS: &[&str] = &[
    "timeframe",
    "session",
    "timezone",
    "bars_back",
    "timeframe_bars_back",
];

#[derive(Clone, Copy, PartialEq)]
enum Edge {
    Start,
    End,
}

/// A period; `end` is the instant after it.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Bounds {
    start: f64,
    end: f64,
}

impl Bounds {
    fn edge(self, edge: Edge) -> f64 {
        match edge {
            Edge::Start => self.start,
            Edge::End => self.end,
        }
    }
}

/// The arguments bound to the parameters.
#[derive(Debug, Clone, Default, PartialEq)]
struct Args {
    timeframe: Option<String>,
    session: Option<String>,
    timezone: Option<String>,
    bars_back: Option<f64>,
    timeframe_bars_back: Option<f64>,
}

/// `sr(args, oz, lz)`: each signature takes the arguments by their place as
/// long as their types fit; what any of them took stays.
fn bind(names: &[&'static str], values: &[Value]) -> Option<Args> {
    const SIGNATURES: &[&[&str]] = &[
        &["timeframe"],
        &["timeframe", "bars_back"],
        &["timeframe", "session", "bars_back"],
        &["timeframe", "session", "bars_back", "timeframe_bars_back"],
        &[
            "timeframe",
            "session",
            "timezone",
            "bars_back",
            "timeframe_bars_back",
        ],
    ];
    let mut out = Args::default();
    let mut open = [true; SIGNATURES.len()];
    let named = names.iter().position(|n| *n != POSITIONAL);
    let count = named.unwrap_or(values.len());
    for (i, v) in values[..count].iter().enumerate() {
        if matches!(v, Value::Undef) {
            continue;
        }
        for (signature, open) in SIGNATURES.iter().zip(&mut open) {
            if !*open {
                continue;
            }
            *open = match (signature.get(i).copied(), v) {
                (Some(p @ ("bars_back" | "timeframe_bars_back")), Value::Num(n)) => {
                    out.number(p, *n);
                    true
                }
                (Some(p @ ("timeframe" | "session" | "timezone")), Value::Str(s)) => {
                    out.text(p, s.as_str());
                    true
                }
                _ => false,
            };
        }
    }
    // The named ones come as they are.
    for (name, v) in names.iter().zip(values).skip(count) {
        match (*name, v) {
            ("bars_back" | "timeframe_bars_back", Value::Num(n)) => out.number(name, *n),
            ("timeframe" | "session" | "timezone", Value::Str(s)) => out.text(name, s.as_str()),
            _ => return None,
        }
    }
    Some(out)
}

impl Args {
    fn number(&mut self, name: &str, value: f64) {
        match name {
            "bars_back" => self.bars_back = Some(value),
            _ => self.timeframe_bars_back = Some(value),
        }
    }

    fn text(&mut self, name: &str, value: &str) {
        let slot = match name {
            "timeframe" => &mut self.timeframe,
            "session" => &mut self.session,
            _ => &mut self.timezone,
        };
        *slot = Some(value.to_string());
    }
}

/// `time(…)`.
pub fn time(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
    call(state, site, args, Edge::Start)
}

/// `time_close(…)`.
pub fn time_close(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
    call(state, site, args, Edge::End)
}

fn call(state: &State, site: &CallSite, args: &[Value], edge: Edge) -> Result<Value> {
    let refused = |what: &str| {
        RunError::new(format!(
            "not supported yet: {}() {what} at {}:0",
            site.name, site.line
        ))
    };
    let args = bind(&site.params, args).ok_or_else(|| refused("of these arguments"))?;
    match project(state, edge, &args)? {
        Some(t) => Ok(Value::Num(t)),
        None => Err(refused("on this market or in this session")),
    }
}

/// `text || other`: an empty text counts for none.
fn given(text: &Option<String>) -> Option<&str> {
    text.as_deref().filter(|t| !t.is_empty())
}

fn frame(text: &str) -> Result<Timeframe> {
    parse(text).ok_or_else(|| RunError::new(format!("Pine 週期語法無效：{text}")))
}

/// The open time of the chart's next candle after one that opened at `time`
/// (`placeFuturePlots`, `web/src/pine-worker.ts`): by the exchange's calendar
/// where it is known, else by the length of a candle.
pub fn next_open(info: &SymInfo, clock: &Rc<Clock>, time: f64) -> Result<f64> {
    let main = frame(&info.timeframe)?;
    let length = match main.unit {
        "" => MINUTE,
        "S" => 1000.0,
        "D" => DAY,
        "W" => 7.0 * DAY,
        "M" => 2_628_003_000.0,
        _ => 1.0,
    };
    let regular = time + f64::from(main.multiplier) * length;
    if info.timezone.as_deref() != Some("Asia/Taipei") || main.unit == "T" {
        return Ok(regular);
    }
    let bar = Bar {
        time,
        close_time: time,
        open: f64::NAN,
        high: f64::NAN,
        low: f64::NAN,
        close: f64::NAN,
        volume: f64::NAN,
    };
    let mut state = State::new(BarData::new(vec![bar]));
    state.syminfo = info.clone();
    state.clock = Rc::clone(clock);
    let ahead = Args {
        bars_back: Some(-1.0),
        ..Args::default()
    };
    match project_from(&state, Edge::Start, &ahead, false) {
        Ok(Some(next)) if next > time => Ok(next),
        // A year of the calendar to read first.
        Err(e) if e.year.is_some() => Err(e),
        _ => Ok(regular),
    }
}

/// `project(ctx, field, args)`; `None`: `undefined`.
fn project(state: &State, edge: Edge, args: &Args) -> Result<Option<f64>> {
    project_from(state, edge, args, true)
}

/// `forecasts`: later years go by the weekly session, not by the calendar
/// (`forecastFromWeeklySession`).
fn project_from(state: &State, edge: Edge, args: &Args, forecasts: bool) -> Result<Option<f64>> {
    let info = &state.syminfo;
    let main = frame(&info.timeframe)?;
    let target = frame(given(&args.timeframe).unwrap_or(&info.timeframe))?;
    let chart_back = args.bars_back.unwrap_or(0.0);
    let back = args.timeframe_bars_back.unwrap_or(0.0);
    let counts = |n: f64| n.fract() == 0.0 && (-500.0..=5000.0).contains(&n);
    if !counts(chart_back) || !counts(back) {
        return Err(RunError::new("Pine 時間偏移必須在 -500 至 5000 根 K 棒內"));
    }
    if main.unit == "T" || target.unit == "T" {
        return Ok(None);
    }
    let bars = &state.bars.bars;
    let Some(at) = state.idx.checked_sub(f64::max(0.0, chart_back) as usize) else {
        return Ok(Some(f64::NAN));
    };
    let source = &bars[at];
    let exchange = info.hours.as_deref().unwrap_or("");
    let intraday = matches!(main.unit, "" | "S");
    let (session, timezone) = (given(&args.session), given(&args.timezone));
    if let (Some(zone), None, true, true) = (timezone, session, back == 0.0, chart_back >= 0.0) {
        if matches!(target.unit, "W" | "M") && target.multiplier == 1 {
            let zone = match stamp_zone(zone) {
                Zone::Unknown => return Ok(None),
                zone => zone,
            };
            if let Some(schedule) = Schedule::of(exchange, zone, "23456") {
                let period = |time: f64| zoned_period(time, target.unit == "W", &schedule);
                let Some(zoned) = period(source.time) else {
                    return Ok(Some(f64::NAN));
                };
                // A bar of a session that opened before the chart's first
                // bar has no period.
                if intraday && zoned.session < bars[0].time {
                    return Ok(Some(f64::NAN));
                }
                if edge == Edge::Start {
                    return Ok(Some(zoned.bounds.start));
                }
                // The close is projected on the period's first chart bar.
                let mut first = at;
                while first > 0 && period(bars[first - 1].time).is_some_and(|p| p.key == zoned.key)
                {
                    first -= 1;
                }
                if bars[first].time >= zoned.bounds.end {
                    return Ok(Some(f64::NAN));
                }
                return Ok(Some(if intraday {
                    zoned.next
                } else {
                    zoned.bounds.end
                }));
            }
        }
    }
    let info_zone = info.timezone.as_deref().unwrap_or("");
    if let Some(session) = session {
        let time = if chart_back < 0.0 {
            let ahead = Args {
                bars_back: Some(chart_back),
                ..Args::default()
            };
            match project(state, Edge::Start, &ahead)? {
                Some(t) => t,
                None => return Ok(None),
            }
        } else {
            source.time
        };
        let day_or_less =
            matches!(target.unit, "S" | "") || target.unit == "D" && target.multiplier == 1;
        if day_or_less {
            let name = timezone.unwrap_or(if info_zone.is_empty() {
                "Etc/UTC"
            } else {
                info_zone
            });
            let zone = match stamp_zone(name) {
                Zone::Unknown => return Ok(None),
                zone => zone,
            };
            if let Some(schedule) = Schedule::of(session, zone, "1234567") {
                let bar = explicit_session(time, target, &schedule, back);
                return Ok(Some(bar.map_or(f64::NAN, |b| b.edge(edge))));
            }
        }
    }
    let zone = match (session, timezone) {
        (Some(_), Some(zone)) => zone,
        _ => info_zone,
    };
    let offset = match zone {
        "Etc/UTC" | "UTC" | "GMT" | "Etc/GMT" | "UTC+0" => 0.0,
        "Asia/Taipei" | "UTC+8" | "GMT+8" | "UTC+08:00" => 480.0 * MINUTE,
        _ => return Ok(None),
    };
    let taiwan = info_zone == "Asia/Taipei";
    let continuous = matches!(exchange, "24x7" | "0000-0000") || exchange.is_empty() && info.crypto;
    if !continuous && !taiwan {
        return Ok(None);
    }
    let hours = session.unwrap_or(if continuous { "0000-0000" } else { exchange });
    let Some((open, close, days)) = exchange_hours(hours) else {
        return Ok(None);
    };
    let year = |t: f64| calendar::civil(((t + offset) / DAY).floor()).0;
    let last = bars.last().map_or(f64::NAN, |b| b.time);
    let forecast = (forecasts && taiwan && session.is_none()).then(|| {
        calendar::days(year(f64::max(state.clock.now.get(), last)) + 1.0, 1.0, 1.0) as i64
    });
    let grid = Grid {
        state,
        offset,
        open,
        close,
        days,
        taiwan,
        continuous,
        session: session.is_some(),
        intraday,
        by_day: matches!(main.unit, "D" | "W" | "M"),
        forecast,
    };
    if session.is_none() && back == 0.0 && chart_back >= 0.0 && main == target {
        return Ok(Some(match edge {
            Edge::Start => source.time,
            Edge::End => source.close_time,
        }));
    }
    let time = if chart_back < 0.0 && session.is_some() {
        // `bars_back` selects a chart bar before the session filters it.
        let ahead = Args {
            bars_back: Some(chart_back),
            ..Args::default()
        };
        project(state, Edge::Start, &ahead)?.unwrap_or(f64::NAN)
    } else if chart_back < 0.0 {
        let ahead = grid.offset_period(source.time, main, chart_back as i64)?;
        ahead.map_or(f64::NAN, |b| b.start)
    } else {
        source.time
    };
    if !time.is_finite() {
        return Ok(Some(f64::NAN));
    }
    let wanted = grid.offset_period(time, target, back as i64)?;
    Ok(Some(wanted.map_or(f64::NAN, |b| b.edge(edge))))
}

/// `/^(\d{2})(\d{2})-(\d{2})(\d{2})(?::([1-7]+))?$/`: the opening and the
/// close as milliseconds of the day, and the weekdays (1: Sunday).
fn exchange_hours(hours: &str) -> Option<(f64, f64, Option<String>)> {
    let hours = if hours == "24x7" { "0000-0000" } else { hours };
    let (clock, days) = match hours.split_once(':') {
        Some((clock, days)) => (clock, Some(days)),
        None => (hours, None),
    };
    let weekdays = |d: &str| !d.is_empty() && d.bytes().all(|b| (b'1'..=b'7').contains(&b));
    if days.is_some_and(|d| !weekdays(d)) {
        return None;
    }
    let (from, to) = clock.split_once('-')?;
    let read = |s: &str| {
        let digits = s.len() == 4 && s.bytes().all(|b| b.is_ascii_digit());
        digits.then(|| (s[..2].parse::<f64>().ok(), s[2..].parse::<f64>().ok()))
    };
    let ((Some(h), Some(m)), (Some(h2), Some(m2))) = (read(from)?, read(to)?) else {
        return None;
    };
    let start = (h * 60.0 + m) * MINUTE;
    let mut end = (h2 * 60.0 + m2) * MINUTE;
    if start == 0.0 && end == 0.0 {
        end = DAY;
    }
    if start >= end || end > DAY || m > 59.0 || m2 > 59.0 {
        return None;
    }
    Some((start, end, days.map(str::to_string)))
}

/// 0: Sunday.
fn weekday(day: i64) -> i64 {
    (day + 4).rem_euclid(7)
}

fn year_of(day: i64) -> i64 {
    calendar::civil(day as f64).0 as i64
}

fn new_year(year: i64) -> i64 {
    calendar::days(year as f64, 1.0, 1.0) as i64
}

/// `firstMonday(year)`.
fn first_monday(year: i64) -> i64 {
    let first = new_year(year);
    first + (8 - weekday(first)).rem_euclid(7)
}

/// `periodBounds(time, unit, count)`: the first day of a week or month block
/// and the day after it.
fn period_bounds(day: i64, frame: Timeframe) -> (i64, i64) {
    let count = i64::from(frame.multiplier);
    let (year, month, _) = calendar::civil(day as f64);
    let year = year as i64;
    if frame.unit == "M" {
        let first = (month as i64 - 1) / count * count;
        let of = |month: i64| {
            let (year, month) = (year + month.div_euclid(12), month.rem_euclid(12));
            calendar::days(year as f64, month as f64 + 1.0, 1.0) as i64
        };
        return (of(first), of((first + count).min(12)));
    }
    let year = if day < first_monday(year) {
        year - 1
    } else {
        year
    };
    let (anchor, length) = (first_monday(year), count * 7);
    let start = anchor + (day - anchor).div_euclid(length) * length;
    (start, (start + length).min(first_monday(year + 1)))
}

/// `shiftWeek(date, multiplier, barsBack)`.
fn shift_week(day: i64, count: i64, back: i64) -> i64 {
    let width = count * 7;
    let mut cursor = day - (weekday(day) + 6) % 7;
    if back < 0 {
        for _ in 0..-back {
            cursor = (cursor + width).min(first_monday(year_of(cursor) + 1));
        }
        return cursor;
    }
    // January sessions before the first Monday start from the prior year's
    // last block.
    if cursor < first_monday(year_of(day)) {
        let blocks = Timeframe {
            unit: "W",
            multiplier: count as u32,
        };
        cursor = period_bounds(cursor, blocks).0;
    }
    for _ in 0..back {
        let year = year_of(cursor);
        let anchor = first_monday(year);
        let candidate = cursor - width;
        if candidate >= anchor {
            cursor = candidate;
        } else {
            // The backward step ends on the prior year's grid.
            let prior = first_monday(year - 1);
            let remaining = anchor - candidate;
            cursor = prior + (anchor - prior - 7).div_euclid(remaining) * remaining;
        }
    }
    cursor
}

/// The exchange's sessions as the clock counts them.
struct Grid<'s> {
    state: &'s State,
    offset: f64,
    /// The session within a day.
    open: f64,
    close: f64,
    days: Option<String>,
    taiwan: bool,
    continuous: bool,
    /// A session was given.
    session: bool,
    intraday: bool,
    by_day: bool,
    /// The day from which the weekly session stands for the calendar.
    forecast: Option<i64>,
}

impl Grid<'_> {
    fn clock_day(&self, time: f64) -> i64 {
        ((time + self.offset) / DAY).floor() as i64
    }

    fn allowed(&self, day: i64) -> bool {
        let written = |d: &String| d.contains(char::from(b'1' + weekday(day) as u8));
        self.days.as_ref().is_none_or(written)
    }

    fn tradable(&self, day: i64, multi_day: bool) -> Result<bool> {
        if !self.allowed(day) {
            return Ok(false);
        }
        if !self.taiwan {
            return Ok(true);
        }
        if self.forecast.is_some_and(|from| day >= from) {
            return Ok((1..=5).contains(&weekday(day)));
        }
        let entry = self.state.clock.session(day)?;
        let open = entry.and_then(|e: SessionDay| match multi_day {
            true => e.multi_day_open.or(e.open),
            false => e.open,
        });
        open.ok_or_else(|| {
            let (y, m, d) = calendar::civil(day as f64);
            RunError::new(format!(
                "Pine 時間投影缺少已確認的交易日曆 · {y:04}-{m:02}-{d:02}"
            ))
        })
    }

    fn trading_date(&self, mut day: i64, step: i64, multi_day: bool) -> Result<i64> {
        while !self.tradable(day, multi_day)? {
            day += step;
        }
        Ok(day)
    }

    fn planned(&self, frame: Timeframe) -> bool {
        self.taiwan && !self.session && frame.unit == "D" && frame.multiplier > 1
    }

    /// `shiftedDate(d, n, multiDay, annualProjection)`.
    fn shifted_date(&self, day: i64, n: i64, multi_day: bool, annual: bool) -> Result<i64> {
        if !self.taiwan && self.days.is_none() {
            return Ok(day + n);
        }
        let (mut day, step, mut remaining) = (day, n.signum(), n.abs());
        while remaining > 0 {
            let next_year = new_year(year_of(day) + 1);
            let mut weeks = remaining / 5;
            if annual {
                weeks = weeks.min((next_year - day - 1).div_euclid(7));
            }
            let weekly = self.days.as_deref().is_none_or(|d| d == "23456");
            if step > 0 && self.forecast.is_some_and(|f| day >= f) && weeks > 0 && weekly {
                day += weeks * 7;
                remaining -= weeks * 5;
            } else {
                let candidate = day + step;
                day = self.trading_date(candidate, step, multi_day)?;
                remaining -= 1;
                // A forward daily projection counts the closed tail of a year
                // as a slot of its own.
                if annual && step > 0 && candidate < next_year && day >= next_year {
                    remaining = (remaining - 1).max(0);
                }
            }
        }
        Ok(day)
    }

    /// `priorTradingDays`: the sessions of the year ahead of a day.
    fn sessions_before(&self, day: i64, first: i64, planned: bool) -> Result<i64> {
        let forecast = self.forecast.is_some_and(|f| first >= f);
        let key = format!(
            "{first} {} {} {planned} {forecast}",
            self.days.as_deref().unwrap_or(""),
            self.taiwan
        );
        let mut counts = self.state.clock.counts.borrow_mut();
        let counts = counts.entry(key).or_insert_with(|| vec![0]);
        while (counts.len() as i64) <= day - first {
            let prior = counts.len() - 1;
            let open = self.tradable(first + prior as i64, planned)?;
            counts.push(counts[prior] + i64::from(open));
        }
        Ok(counts[(day - first) as usize])
    }

    fn session_bounds(&self, day: i64) -> Bounds {
        let midnight = day as f64 * DAY - self.offset;
        Bounds {
            start: midnight + self.open,
            end: midnight + self.close,
        }
    }

    /// The bar of a timeframe that holds an instant.
    fn locate(&self, time: f64, frame: Timeframe) -> Result<Option<Bounds>> {
        let day = self.clock_day(time);
        let session = self.session_bounds(day);
        if !self.allowed(day) || time < session.start || time >= session.end {
            return Ok(None);
        }
        let count = i64::from(frame.multiplier);
        Ok(Some(match frame.unit {
            "S" | "" => {
                let width = count as f64 * if frame.unit == "S" { 1000.0 } else { MINUTE };
                let t = session.start + ((time - session.start) / width).floor() * width;
                Bounds {
                    start: t,
                    end: f64::min(t + width, session.end),
                }
            }
            "D" if count == 1 => session,
            "D" => {
                let year = year_of(day);
                let (first, next_year) = (new_year(year), new_year(year + 1));
                let planned = self.planned(frame);
                let within = self.sessions_before(day, first, planned)? % count;
                let initial = self.shifted_date(day, -within, planned, false)?;
                let (mut last, mut remaining) = (day, count - within - 1);
                let mut k = day + 1;
                while k < next_year && remaining > 0 {
                    if self.tradable(k, planned)? {
                        last = k;
                        remaining -= 1;
                    }
                    k += 1;
                }
                let end = if planned && self.intraday {
                    self.session_bounds(self.trading_date(last + 1, 1, true)?)
                        .start
                } else {
                    self.session_bounds(last).end
                };
                Bounds {
                    start: self.session_bounds(initial).start,
                    end,
                }
            }
            _ => {
                let (first, after) = period_bounds(day, frame);
                // A daily or higher chart projects exchange sessions; on
                // intraday charts these periods close at the next open.
                let end = if self.session || self.by_day {
                    self.session_bounds(self.trading_date(after - 1, -1, false)?)
                        .end
                } else {
                    self.session_bounds(self.trading_date(after, 1, false)?)
                        .start
                };
                Bounds {
                    start: self
                        .session_bounds(self.trading_date(first, 1, false)?)
                        .start,
                    end,
                }
            }
        }))
    }

    /// The bar `count` bars later.
    fn shift(&self, bounds: Bounds, frame: Timeframe, count: i64) -> Result<Option<Bounds>> {
        if count == 0 {
            return Ok(Some(bounds));
        }
        let within_day =
            matches!(frame.unit, "S" | "") || frame.unit == "D" && frame.multiplier == 1;
        if self.continuous
            && self.days.is_none()
            && self.open == 0.0
            && self.close == DAY
            && within_day
        {
            let unit = match frame.unit {
                "D" => DAY,
                "S" => 1000.0,
                _ => MINUTE,
            };
            let span = f64::from(frame.multiplier) * unit;
            if DAY % span == 0.0 {
                return Ok(Some(Bounds {
                    start: bounds.start + count as f64 * span,
                    end: bounds.end + count as f64 * span,
                }));
            }
        }
        let step = count.signum();
        let planned = self.planned(frame);
        let mut bounds = bounds;
        for _ in 0..count.abs() {
            let mut target = if step > 0 {
                bounds.end
            } else {
                bounds.start - 1.0
            };
            let day = self.clock_day(target);
            let session = self.session_bounds(day);
            let of = |day: i64, step: i64| -> Result<Bounds> {
                Ok(self.session_bounds(self.trading_date(day, step, planned)?))
            };
            if target >= session.end {
                target = of(day + 1, 1)?.start;
            } else if target < session.start {
                target = of(day - 1, -1)?.end - 1.0;
            } else if !self.tradable(day, planned)? {
                let t = of(day, step)?;
                target = if step > 0 { t.start } else { t.end - 1.0 };
            }
            let Some(next) = self.locate(target, frame)? else {
                return Ok(None);
            };
            bounds = next;
        }
        Ok(Some(bounds))
    }

    /// `offsetPeriod(time, tf, barsBack)`.
    fn offset_period(&self, time: f64, frame: Timeframe, back: i64) -> Result<Option<Bounds>> {
        let Some(here) = self.locate(time, frame)? else {
            return Ok(None);
        };
        // Taiwan's projections move on the calendar's grid, wholly closed
        // periods included.
        if self.taiwan && !self.session && back != 0 {
            let day = self.clock_day(time);
            let count = i64::from(frame.multiplier);
            let date = match frame.unit {
                "M" => {
                    let (year, month, _) = calendar::civil(day as f64);
                    let month = month as i64 - 1 - back * count;
                    let first = calendar::days(
                        year + month.div_euclid(12) as f64,
                        month.rem_euclid(12) as f64 + 1.0,
                        1.0,
                    );
                    Some(self.trading_date(first as i64, 1, false)?)
                }
                "D" => Some(self.shifted_date(day, -back * count, true, true)?),
                "W" => Some(self.trading_date(shift_week(day, count, back), 1, false)?),
                _ => None,
            };
            if let Some(date) = date {
                return self.locate(self.session_bounds(date).start, frame);
            }
        }
        self.shift(here, frame, -back)
    }
}

// ---------------------------------------------------------------------
// `pine-session-clock.ts`.

/// Sessions in a time zone of their own, whatever the exchange's holidays.
struct Schedule {
    zone: Zone,
    days: String,
    ranges: Vec<Bounds>,
    windows: RefCell<HashMap<i64, Rc<Vec<Bounds>>>>,
}

/// `minuteOfDay(text)`, in milliseconds.
fn minute_of_day(text: &str) -> Option<f64> {
    let padded = format!("{text:0>4}");
    let (h, m): (f64, f64) = (padded[..2].parse().ok()?, padded[2..].parse().ok()?);
    (m < 60.0 && (h < 24.0 || h == 24.0 && m == 0.0)).then_some((h * 60.0 + m) * MINUTE)
}

impl Schedule {
    fn of(session: &str, zone: Zone, default_days: &str) -> Option<Schedule> {
        let (hours, days) = match session {
            "24x7" => ("0000-0000", "1234567"),
            _ => session.split_once(':').unwrap_or((session, default_days)),
        };
        if days.is_empty() || !days.bytes().all(|b| (b'1'..=b'7').contains(&b)) {
            return None;
        }
        let mut ranges = Vec::new();
        for range in hours.split(',') {
            let (from, to) = range.split_once('-')?;
            let clock = |s: &str| {
                let s = pine_vm::value::js_trim(s);
                let digits = matches!(s.len(), 3 | 4) && s.bytes().all(|b| b.is_ascii_digit());
                digits.then(|| minute_of_day(s)).flatten()
            };
            let (start, end) = (clock(from)?, clock(to)?);
            if start == DAY {
                return None;
            }
            ranges.push(if start == 0.0 && end == 0.0 {
                Bounds { start, end: DAY }
            } else {
                // A night session belongs to the day on which it ends.
                Bounds {
                    start: if start >= end { start - DAY } else { start },
                    end,
                }
            });
        }
        if matches!(zone, Zone::Invalid | Zone::Unknown) {
            return None;
        }
        Some(Schedule {
            zone,
            days: days.to_string(),
            ranges,
            windows: RefCell::default(),
        })
    }

    fn local(&self, stamp: f64) -> f64 {
        stamp
            // The times are of bars: between 1890 and 2040.
            + calendar::offset(self.zone, stamp).unwrap_or(0.0)
    }

    /// `instant(stamp)`: the earlier of two.
    fn instant(&self, stamp: f64) -> f64 {
        let before = stamp - (self.local(stamp - DAY) - stamp + DAY);
        let after = stamp - (self.local(stamp + DAY) - stamp - DAY);
        if before == after {
            return before;
        }
        match (self.local(before) == stamp, self.local(after) == stamp) {
            (true, true) => before.min(after),
            (_, true) => after,
            (true, _) => before,
            _ => before.max(after),
        }
    }

    fn windows(&self, day: i64) -> Rc<Vec<Bounds>> {
        if let Some(known) = self.windows.borrow().get(&day) {
            return Rc::clone(known);
        }
        let mut out = Vec::new();
        if self.days.contains(char::from(b'1' + weekday(day) as u8)) {
            let midnight = day as f64 * DAY;
            for r in &self.ranges {
                let w = Bounds {
                    start: self.instant(midnight + r.start),
                    end: self.instant(midnight + r.end),
                };
                if w.start < w.end {
                    out.push(w);
                }
            }
            out.sort_by(|a, b| a.start.total_cmp(&b.start));
        }
        let out = Rc::new(out);
        self.windows.borrow_mut().insert(day, Rc::clone(&out));
        out
    }

    fn day(&self, time: f64) -> i64 {
        (self.local(time) / DAY).floor() as i64
    }
}

struct Zoned {
    key: i64,
    bounds: Bounds,
    /// The opening of the bar's session.
    session: f64,
    /// The first session of the next period.
    next: f64,
}

/// `zonedPeriod`: a week or month asked for in a time zone without a session.
fn zoned_period(time: f64, week: bool, hours: &Schedule) -> Option<Zoned> {
    if !time.is_finite() {
        return None;
    }
    let open = |day: i64| hours.windows(day).first().map(|w| w.start);
    let mut day = hours.day(time);
    let mut opening = None;
    for _ in 0..14 {
        opening = open(day);
        if opening.is_some_and(|o| o <= time) {
            break;
        }
        day -= 1;
    }
    let (first, next) = period_bounds(
        day,
        Timeframe {
            unit: "M",
            multiplier: 1,
        },
    );
    let (first, next) = if week {
        let monday = day - (weekday(day) + 6) % 7;
        (monday, monday + 7)
    } else {
        (first, next)
    };
    let start = (first..next).find_map(open)?;
    let end = (first..next).rev().find_map(|d| {
        let windows = hours.windows(d);
        windows.iter().map(|w| w.end).reduce(f64::max)
    })?;
    let following = (next..next + 14).find_map(open)?;
    Some(Zoned {
        key: first,
        bounds: Bounds { start, end },
        session: opening?,
        next: following,
    })
}

/// `selectBar`: the bar `width` long (0: the whole session) that holds an
/// instant, or the nearest one in a direction.
fn select(ranges: &[Bounds], time: f64, width: f64, direction: i64) -> Option<Bounds> {
    let range = if direction == -1 {
        ranges.iter().rfind(|w| w.start <= time)
    } else {
        ranges
            .iter()
            .find(|w| w.end > time && (direction == 1 || w.start <= time))
    }?;
    if width == 0.0 {
        return Some(*range);
    }
    let within = f64::min(f64::max(time, range.start), range.end - 1.0);
    let start = range.start + ((within - range.start) / width).floor() * width;
    Some(Bounds {
        start,
        end: f64::min(start + width, range.end),
    })
}

/// `bindSessionClose`: whether a bar reaches the close of the day's session.
pub fn closes_session(hours: &str, bar: &pine_vm::Bar) -> bool {
    let day = Timeframe {
        unit: "D",
        multiplier: 1,
    };
    let schedule = Schedule::of(hours, stamp_zone("Asia/Taipei"), "1234567");
    let bounds = schedule.and_then(|s| explicit_session(bar.time, day, &s, 0.0));
    bounds.is_some_and(|b| bar.close_time >= b.end)
}

/// `projectExplicitSession`.
fn explicit_session(time: f64, frame: Timeframe, hours: &Schedule, back: f64) -> Option<Bounds> {
    if !time.is_finite() {
        return None;
    }
    let width = match frame.unit {
        "D" => 0.0,
        "S" => f64::from(frame.multiplier) * 1000.0,
        _ => f64::from(frame.multiplier) * MINUTE,
    };
    let ranges = |day: i64| -> Vec<Bounds> {
        let windows = hours.windows(day);
        match (width == 0.0, windows.first()) {
            (true, Some(first)) => vec![Bounds {
                start: first.start,
                end: windows
                    .iter()
                    .map(|w| w.end)
                    .fold(f64::NEG_INFINITY, f64::max),
            }],
            _ => windows.to_vec(),
        }
    };
    let locate = |at: f64, direction: i64| -> Option<Bounds> {
        let day = hours.day(at);
        let mut nearby = ranges(day);
        nearby.extend(ranges(day + 1));
        nearby.sort_by(|a, b| a.start.total_cmp(&b.start));
        let found = select(&nearby, at, width, direction);
        if found.is_some() || direction == 0 {
            return found;
        }
        let first = if direction == 1 { 2 } else { -1 };
        (0..7)
            .map(|i| ranges(day + first + i * direction))
            .find(|next| !next.is_empty())
            .and_then(|next| select(&next, at, width, direction))
    };
    let mut bar = locate(time, i64::from(back != 0.0));
    let step = if back < 0.0 { 1 } else { -1 };
    for _ in 0..back.abs() as usize {
        let Some(b) = bar else { break };
        bar = locate(if step == 1 { b.end } else { b.start - 1.0 }, step);
    }
    bar
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arguments_by_their_types() {
        let text = |s: &str| Value::str(s);
        let bound = |values: &[Value]| bind(&vec![POSITIONAL; values.len()], values).unwrap();
        assert_eq!(bound(&[text("D"), Value::Num(2.0)]).bars_back, Some(2.0));
        let a = bound(&[
            text("60"),
            text("0900-1000"),
            Value::Num(1.0),
            Value::Num(2.0),
        ]);
        assert_eq!((a.bars_back, a.timeframe_bars_back), (Some(1.0), Some(2.0)));
        let a = bound(&[text("60"), text("0900-1000"), text("UTC"), Value::Num(3.0)]);
        assert_eq!(a.timezone.as_deref(), Some("UTC"));
        assert_eq!(a.bars_back, Some(3.0));
        // A na timeframe fits no signature.
        assert_eq!(bound(&[Value::NA]), Args::default());
        let named = bind(&[POSITIONAL, "timezone"], &[text("W"), text("UTC")]).unwrap();
        assert_eq!(named.timezone.as_deref(), Some("UTC"));
    }

    #[test]
    fn weeks_back_over_new_year() {
        let day = |y: f64, m: f64, d: f64| calendar::days(y, m, d) as i64;
        // Friday, January 2, 2026 is in the last week of 2025.
        assert_eq!(
            shift_week(day(2026.0, 1.0, 2.0), 1, 1),
            day(2025.0, 12.0, 22.0)
        );
        assert_eq!(
            shift_week(day(2026.0, 1.0, 14.0), 1, -1),
            day(2026.0, 1.0, 19.0)
        );
    }

    #[test]
    fn hours_and_weekdays() {
        let (open, close, days) = exchange_hours("0900-1325:23456").unwrap();
        assert_eq!((open, close), (540.0 * MINUTE, 805.0 * MINUTE));
        assert_eq!(days.as_deref(), Some("23456"));
        assert_eq!(exchange_hours("24x7").map(|h| h.1), Some(DAY));
        assert!(exchange_hours("0900-0800").is_none());
        assert!(exchange_hours("0900-1000:8").is_none());
    }
}
