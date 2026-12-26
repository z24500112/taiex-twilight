// SPDX-License-Identifier: AGPL-3.0-only

//! The requests of data: `request.financial()`, `dividends()`, `earnings()`,
//! `splits()`, `economic()`, `currency_rate()`, `quandl()`, and
//! `dividends.future_*`, `earnings.future_*` (`web/src/pine-requests.ts`;
//! `DESIGN-M3.md` §M16).
//!
//! A dataset is a list of dated values the host gives. Which of them a bar gets
//! depends on the bar's times and the arguments alone ([`Loaded::at`]), on the
//! chart's bars and on requested ones. A dataset nobody has read is na: the run
//! goes on to its end, what it met is read in the order it was met, and the
//! script runs again (`discover` of `web/src/pine-worker.ts`). So what a script
//! asks for because of a value that was na is asked for here too.

use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_num::js::{math_max, math_min, number_to_string};
use pine_std::ticker;
use pine_std::timeframe;
use pine_vm::calendar::days;
use pine_vm::ir::DataKind;
use pine_vm::{DataCall, RunError, State, Value};

use crate::{failed, unsupported, Caller, ProviderError, RequestEnv};

/// A value of a dataset as the host gives it (`PineEventPoint`), times in
/// milliseconds; a value that is na is NaN.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct Event {
    pub time: f64,
    pub value: f64,
    pub open_time: Option<f64>,
    pub close_time: Option<f64>,
    pub available_at: Option<f64>,
    pub historical_open: Option<f64>,
    pub historical_intraday: Option<f64>,
}

/// The host's answer to an `events` read.
#[derive(Debug, Clone, Default)]
pub struct Events {
    pub items: Vec<Event>,
    pub unit: String,
    /// Of `forecast`: the fields of the next event.
    pub forecast: HashMap<String, f64>,
}

#[derive(Debug, Clone, Copy)]
struct Sample {
    time: f64,
    value: f64,
}

/// What is asked for: the kind, the symbol, the field and the period.
type Query = Vec<String>;

/// A dataset, read or not yet.
pub struct Dataset {
    query: Query,
    loaded: OnceCell<Result<Loaded, ProviderError>>,
}

/// `loadDataset`: what is prepared of an answer.
struct Loaded {
    unit: String,
    forecast: HashMap<String, f64>,
    /// In the order of their times.
    values: Vec<Event>,
    /// Of an economic series, by when each value was known.
    available: Option<Vec<Sample>>,
    /// Of dividends, reports and splits, on days and on minutes.
    opening: Vec<Sample>,
    closing: Vec<Sample>,
    intraday_opening: Vec<Sample>,
    intraday_closing: Vec<Sample>,
    /// `earningsReportDates`, `exDateSeries`, `intradayObserved`.
    report_dates: bool,
    ex_dates: bool,
    intraday_observed: bool,
}

/// The datasets of a script, kept from one pass to the next.
#[derive(Default)]
pub struct Store {
    known: RefCell<HashMap<Query, Rc<Dataset>>>,
    pending: RefCell<Vec<Rc<Dataset>>>,
    /// `eventsSeen`: what the pass has asked for on a finished bar; `true`: the
    /// chart has, or a request it made itself.
    seen: RefCell<HashMap<Query, bool>>,
    /// Passes run again to read data.
    pub(crate) passes: Cell<u32>,
    /// What a try of the script asked for: read when a pass asks for it.
    pub(crate) expected: RefCell<HashSet<Query>>,
    /// That saved a pass.
    pub(crate) spared: Cell<bool>,
}

/// A call with its arguments read, for the next bars.
pub(crate) struct Asked {
    frame: u32,
    args: Vec<Value>,
    question: Rc<Question>,
}

enum Question {
    /// `from` and `to` are the same, or one of them is none.
    Fixed(f64),
    Of {
        data: Rc<Dataset>,
        kind: DataKind,
        gaps: bool,
        ignore: bool,
        lookahead: Option<bool>,
        currency: String,
        field: String,
        /// Financial data of a Taiwan stock on the bars of a week or a month, or
        /// in a window of less than a day.
        merge: Option<(Merge, String)>,
    },
}

/// `financialMerge`.
#[derive(Clone, Copy, PartialEq)]
pub(crate) enum Merge {
    Empty,
    Aggregate,
}

/// `PineRequestBar`.
struct Moment {
    open: f64,
    close: f64,
    previous: Option<(f64, f64)>,
    next_open: Option<f64>,
    minute: Option<f64>,
    realtime: bool,
    intraday: bool,
    /// Of a week or a month.
    period: bool,
    /// Of one month, of a Taiwan stock.
    month: bool,
    /// `indicator(calc_bars_count=)`.
    declared: bool,
    now: f64,
}

/// `lowerBound`: the first point that is not before `time`.
fn lower_bound<T>(points: &[T], at: impl Fn(&T) -> f64, time: f64) -> usize {
    // Not `partition_point`: a time that is na finds the first.
    let (mut from, mut to) = (0, points.len());
    while from < to {
        let middle = (from + to) / 2;
        if at(&points[middle]) < time {
            from = middle + 1;
        } else {
            to = middle;
        }
    }
    from
}

/// The value of the last rate at or before an instant.
fn rate_at(rates: &[Event], time: f64) -> f64 {
    let after = lower_bound(rates, |p| p.time, time + 1.0);
    after.checked_sub(1).map_or(f64::NAN, |i| rates[i].value)
}

/// `eventTimeline`.
fn timeline(points: &[Event], opening: bool, ex_date: bool, intraday: bool) -> Vec<Sample> {
    let mut out: Vec<Sample> = Vec::with_capacity(points.len());
    let mut places: HashMap<u64, usize> = HashMap::new();
    for p in points {
        let mut time = p.time;
        let known = p.available_at.unwrap_or(time);
        match (p.historical_intraday, p.historical_open) {
            (Some(at), _) if intraday => time = at,
            (_, Some(at)) if opening && !intraday => time = at,
            _ => {
                if let (Some(open), Some(close)) = (p.open_time, p.close_time) {
                    if known <= close {
                        let at_open = ex_date && time == open && known <= open;
                        time = if opening || at_open && intraday {
                            open
                        } else if at_open {
                            close
                        } else {
                            close - 1.0
                        };
                    }
                }
            }
        }
        let sample = Sample {
            time,
            value: p.value,
        };
        match places.get(&time.to_bits()) {
            Some(i) => out[*i] = sample,
            None => {
                places.insert(time.to_bits(), out.len());
                out.push(sample);
            }
        }
    }
    out.sort_by(|a, b| a.time.total_cmp(&b.time));
    out
}

impl Loaded {
    fn of(kind: &str, events: Events) -> Loaded {
        let Events {
            items,
            unit,
            forecast,
        } = events;
        let mut available = None;
        if kind == "economic" && items.iter().any(|p| p.available_at.is_some()) {
            let mut releases: Vec<(f64, f64, f64)> = items
                .iter()
                .map(|p| {
                    let known = math_max([p.time, p.available_at.unwrap_or(p.time)]);
                    (known, p.time, p.value)
                })
                .collect();
            releases.sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.total_cmp(&b.1)));
            let mut latest = f64::NEG_INFINITY;
            // A revision of a value behind the newest changes nothing.
            releases.retain(|r| {
                let newer = r.1 >= latest;
                latest = if newer { r.1 } else { latest };
                newer
            });
            let sample = |r: &(f64, f64, f64)| Sample {
                time: r.0,
                value: r.2,
            };
            available = Some(releases.iter().map(sample).collect());
        }
        let mut out = Loaded {
            unit,
            forecast,
            values: Vec::new(),
            available,
            opening: Vec::new(),
            closing: Vec::new(),
            intraday_opening: Vec::new(),
            intraday_closing: Vec::new(),
            report_dates: false,
            ex_dates: false,
            intraday_observed: false,
        };
        if matches!(kind, "dividends" | "earnings" | "splits") {
            let earnings = kind == "earnings";
            let dated = |p: &Event| p.open_time == Some(p.time) && p.close_time.is_some();
            out.ex_dates = !earnings && items.iter().any(dated);
            let reported = |p: &Event| p.historical_open.is_some();
            out.report_dates = earnings && !items.is_empty() && items.iter().all(reported);
            out.intraday_observed =
                earnings && items.iter().any(|p| p.historical_intraday.is_some());
            let line = |opening, intraday| timeline(&items, opening, !earnings, intraday);
            out.opening = line(true, false);
            out.closing = line(false, false);
            out.intraday_opening = line(true, out.intraday_observed || items.iter().any(reported));
            out.intraday_closing = line(false, !earnings || out.intraday_observed);
        }
        out.values = items;
        out.values.sort_by(|a, b| a.time.total_cmp(&b.time));
        out
    }

    /// `valueAt`: what a bar gets.
    fn at(&self, bar: &Moment, kind: DataKind, gaps: bool, lookahead: Option<bool>) -> f64 {
        let first = lookahead == Some(true) && !bar.realtime;
        let (opening, closing) = match bar.intraday {
            true => (&self.intraday_opening, &self.intraday_closing),
            false => (&self.opening, &self.closing),
        };
        // An ex-date, or a report's day, is given on the period behind it.
        let after_period = lookahead == Some(false)
            && !bar.realtime
            && (!bar.intraday && self.report_dates || bar.period && self.ex_dates);
        let samples: &[Sample] = match lookahead {
            _ if bar.realtime => match &self.available {
                Some(known) => known,
                None => return self.own_at(bar, kind, gaps, lookahead),
            },
            None => return self.own_at(bar, kind, gaps, lookahead),
            _ if first || after_period => opening,
            _ => closing,
        };
        let time = |s: &Sample| s.time;
        let value = |i: usize| samples[i].value;
        self.choose(bar, kind, gaps, lookahead, samples, time, value, |_| false)
    }

    /// The same on the values as they are.
    fn own_at(&self, bar: &Moment, kind: DataKind, gaps: bool, lookahead: Option<bool>) -> f64 {
        let values = &self.values;
        self.choose(
            bar,
            kind,
            gaps,
            lookahead,
            values,
            |p| p.time,
            |i| values[i].value,
            |i| kind == DataKind::Financial && values[i].open_time == Some(values[i].time),
        )
    }

    #[allow(clippy::too_many_arguments)]
    fn choose<T>(
        &self,
        bar: &Moment,
        kind: DataKind,
        gaps: bool,
        lookahead: Option<bool>,
        samples: &[T],
        time: impl Fn(&T) -> f64 + Copy,
        value: impl Fn(usize) -> f64,
        dated: impl Fn(usize) -> bool,
    ) -> f64 {
        if samples.is_empty() {
            return f64::NAN;
        }
        let first = lookahead == Some(true) && !bar.realtime;
        let after_period = lookahead == Some(false)
            && !bar.realtime
            && (!bar.intraday && self.report_dates || bar.period && self.ex_dates);
        let width = bar.minute.filter(|_| first && self.intraday_observed);
        // A rate is of the bars that open once it is known.
        let mut end = match kind {
            _ if after_period => bar.open,
            DataKind::CurrencyRate => bar.open + 1.0,
            _ => bar.close,
        };
        if bar.realtime {
            end = math_min([end, bar.now + 1.0]);
        }
        if let Some(width) = width {
            let next = bar.next_open.unwrap_or(f64::INFINITY);
            end = math_max([end, math_min([bar.open + width, next])]);
        }
        let after = lower_bound(samples, time, end);
        let Some(i) = after.checked_sub(1) else {
            return f64::NAN;
        };
        let at = time(&samples[i]);
        let economic = kind == DataKind::Economic;
        let mut start = match bar.previous {
            Some((open, _)) if after_period => open,
            Some((_, close)) if !after_period && (economic || dated(i) || lookahead.is_some()) => {
                close
            }
            _ => bar.open,
        };
        if let (Some(width), Some((open, _))) = (width, bar.previous) {
            start = math_min([bar.open, math_max([start, open + width])]);
        }
        if after_period
            && kind == DataKind::Dividends
            && gaps
            && bar.previous.is_none()
            && bar.month
        {
            if bar.declared {
                return value(i);
            }
            // The first bar of a chart gets the dividend of the month before.
            let month = month_of(bar.open);
            let before = month_of(month - 1.0);
            let point = self.values.get(lower_bound(&self.values, |p| p.time, at));
            let dated = |p: &Event| {
                p.time == at
                    && p.open_time == Some(p.time)
                    && p.close_time.is_some()
                    && p.available_at.unwrap_or(p.time) <= p.time
            };
            if at >= before && at < month && point.is_some_and(dated) {
                return value(i);
            }
        }
        let initial =
            (kind == DataKind::Financial || economic) && !bar.realtime && bar.previous.is_none();
        if at < start {
            return if gaps && !initial { f64::NAN } else { value(i) };
        }
        match first {
            true => value(lower_bound(samples, time, start)),
            false => value(i),
        }
    }
}

/// `periodBounds(time, 'M', 1).start`.
fn month_of(time: f64) -> f64 {
    let (year, month, _) = pine_vm::calendar::civil((time / 86_400_000.0).floor());
    days(year, month, 1.0) * 86_400_000.0
}

/// `Number(x.toFixed(8))`: to the nearest, a tie away from zero.
fn to_eight_decimals(x: f64) -> f64 {
    if !x.is_finite() || x.abs() >= 1e21 {
        return x;
    }
    let mut text = format!("{:.8}", x.abs());
    let nine = format!("{:.9}", x.abs());
    // Only a multiple of 2^-9 lies in the middle of two.
    if nine.ends_with('5') && (x * 512.0).fract() == 0.0 {
        let digits: u128 = nine.replace('.', "").parse().expect("digits");
        let digits = format!("{:09}", (digits + 5) / 10);
        let (whole, rest) = digits.split_at(digits.len() - 8);
        text = format!("{whole}.{rest}");
    }
    let rounded: f64 = text.parse().expect("a number");
    if x.is_sign_negative() {
        -rounded
    } else {
        rounded
    }
}

/// `String(x)`.
fn text(value: &Value) -> String {
    match value {
        Value::Str(s) => s.as_str().to_string(),
        Value::Num(n) => number_to_string(*n),
        Value::Bool(b) => b.to_string(),
        Value::Undef => "undefined".to_string(),
        _ => "null".to_string(),
    }
}

/// `String(value || other)`.
fn text_or(value: &Value, other: &str) -> String {
    match value.truthy() {
        true => text(value),
        false => other.to_string(),
    }
}

impl Store {
    /// Another calculation asks for its data anew; what was read stays.
    pub(crate) fn start_over(&self) {
        self.seen.borrow_mut().clear();
    }

    /// Whether a pass asked for data nobody has read.
    pub(crate) fn wanting(&self) -> bool {
        !self.pending.borrow().is_empty()
    }
}

impl RequestEnv<'_> {
    /// `requestDataset`: one that was never asked for waits for the end of the
    /// pass.
    fn data(&self, query: Query) -> Rc<Dataset> {
        if let Some(known) = self.data.known.borrow().get(&query) {
            return Rc::clone(known);
        }
        let dataset = Rc::new(Dataset {
            query: query.clone(),
            loaded: OnceCell::new(),
        });
        let expected = self.data.expected.borrow().contains(&query);
        let mut known = self.data.known.borrow_mut();
        known.insert(query, Rc::clone(&dataset));
        drop(known);
        match expected {
            true => {
                self.data.spared.set(true);
                self.load(&dataset);
            }
            false => self.data.pending.borrow_mut().push(Rc::clone(&dataset)),
        }
        dataset
    }

    /// The queries it has asked for.
    pub(crate) fn queries(&self) -> HashSet<Query> {
        self.data.known.borrow().keys().cloned().collect()
    }

    fn load<'d>(&self, dataset: &'d Dataset) -> &'d Result<Loaded, ProviderError> {
        dataset.loaded.get_or_init(|| {
            let query: Vec<&str> = dataset.query.iter().map(String::as_str).collect();
            let events = self.provider.events(&query)?;
            Ok(Loaded::of(query[0], events))
        })
    }

    /// `hydrate`: whether a pass asked for data nobody had read, which is read
    /// now.
    pub(crate) fn read_pending(&self) -> bool {
        let pending = self.data.pending.take();
        let mut read = false;
        for dataset in pending.iter().filter(|d| d.loaded.get().is_none()) {
            self.load(dataset);
            read = true;
        }
        self.data.seen.borrow_mut().clear();
        read
    }

    /// The rates of a currency pair, read at once (`stockPriceSource`).
    pub(crate) fn rates(&self, from: &str, to: &str) -> Result<Rates, RunError> {
        let dataset = self.data(rates_query(from, to));
        match self.load(&dataset) {
            Ok(_) => Ok(Rates(dataset)),
            Err(e) => Err(failed(e.clone())),
        }
    }
}

fn rates_query(from: &str, to: &str) -> Query {
    vec!["currency_rate".into(), from.into(), to.into()]
}

/// The rates of a currency pair.
pub(crate) struct Rates(Rc<Dataset>);

impl Rates {
    pub(crate) fn at(&self, time: f64) -> f64 {
        match self.0.loaded.get() {
            Some(Ok(loaded)) => rate_at(&loaded.values, time),
            _ => f64::NAN,
        }
    }
}

impl Caller<'_> {
    fn moment(&self, state: &State) -> Moment {
        let bars = &state.bars.bars;
        let (i, bar) = (state.idx, &bars[state.idx]);
        let frame = timeframe::runtime(&self.timeframe);
        let unit = frame.map_or("", |f| f.unit);
        let one_month = frame.is_some_and(|f| f.unit == "M" && f.multiplier == 1);
        Moment {
            open: bar.time,
            close: bar.close_time,
            previous: i.checked_sub(1).map(|p| (bars[p].time, bars[p].close_time)),
            next_open: bars.get(i + 1).map(|b| b.time),
            minute: frame
                .filter(|f| f.unit.is_empty())
                .map(|f| f64::from(f.multiplier) * 60_000.0),
            realtime: state.realtime(),
            intraday: !matches!(unit, "D" | "W" | "M"),
            period: matches!(unit, "W" | "M"),
            month: one_month && self.ticker.taiwan.is_some(),
            declared: self.env.chart.declared > 0.0,
            now: self.env.clock.now.get(),
        }
    }

    /// `financialMerge` of the caller's bars.
    fn merge(&self) -> Option<Merge> {
        *self.merge.get_or_init(|| {
            let frame = timeframe::runtime(&self.timeframe)?;
            let minutes = f64::from(frame.multiplier) / 1440.0;
            let days = match frame.unit {
                "W" | "M" => return Some(Merge::Aggregate),
                "" => minutes,
                "S" => minutes / 60.0,
                _ => return None,
            };
            let window = self.limit.filter(|n| *n > 0.0)?;
            ((window * days).floor() == 0.0).then_some(Merge::Empty)
        })
    }

    /// The arguments of a call, counted in the limit (`series`).
    fn question(&self, call: &DataCall<'_>, realtime: bool) -> Result<Question, RunError> {
        let (kind, args) = (call.kind, call.args);
        let is = |name: &str| {
            let at = kind.parameters().iter().position(|p| *p == name)?;
            args.get(at).filter(|v| !matches!(v, Value::Undef))
        };
        let on = |name: &str, constant: &str| matches!(is(name), Some(Value::Str(s)) if s.as_str() == constant);
        let env = self.env;
        if kind == DataKind::CurrencyRate {
            let own = match self.info.get("currency") {
                Some(v) if v.truthy() => text(&v),
                _ => String::new(),
            };
            let [from, to] = [0, 1].map(|i| text_or(&args[i], &own).to_uppercase());
            let ignore = matches!(args[2], Value::Bool(true));
            if from == to {
                return Ok(Question::Fixed(1.0));
            }
            if self.ticker.taiwan.is_some() && (from == "NONE" || to == "NONE") {
                if ignore {
                    return Ok(Question::Fixed(f64::NAN));
                }
                let quoted = |s: &str| pine_std::json::Json::Str(s.to_string()).to_text();
                return Err(RunError::new(format!(
                    "Symbol resolve error: ={{\"base-currency-id\":{},\"currency-id\":{}}}",
                    quoted(&from),
                    quoted(&to)
                )));
            }
            env.count_once(
                format!(
                    "{} {:?}\u{0}{from}\u{0}{to}\u{0}{ignore}",
                    kind.name(),
                    call.path()
                ),
                self.depth > 0,
            )?;
            let query = rates_query(&from, &to);
            self.meet(&query, realtime)?;
            return Ok(Question::Of {
                data: env.data(query),
                kind,
                gaps: false,
                ignore,
                lookahead: None,
                currency: "NONE".into(),
                field: String::new(),
                merge: None,
            });
        }
        let gaps = on("gaps", "gaps_on");
        let ignore = matches!(is("ignore_invalid_symbol"), Some(Value::Bool(true)));
        let corporate = matches!(
            kind,
            DataKind::Dividends | DataKind::Splits | DataKind::Earnings
        );
        let or_empty = |v: &Value| match v {
            Value::Undef | Value::Null => String::new(),
            v => text(v),
        };
        let symbol = match kind {
            DataKind::Economic => or_empty(&args[0]),
            _ => text_or(&args[0], &self.ticker.text),
        };
        let field = match kind {
            DataKind::Economic => or_empty(&args[1]),
            DataKind::Quandl => is("index").map_or("0".into(), text),
            _ => {
                let default = match kind {
                    DataKind::Dividends => "gross",
                    DataKind::Splits => "numerator",
                    _ => "actual",
                };
                let field = text_or(&args[1], default);
                ["dividends_", "earnings_", "splits_"]
                    .iter()
                    .find_map(|p| field.strip_prefix(p))
                    .map_or(field.clone(), str::to_string)
            }
        };
        let period = (kind == DataKind::Financial).then(|| text(&args[2]));
        let lookahead = corporate.then(|| on("lookahead", "lookahead_on"));
        let currency = is("currency").map_or("NONE".into(), |v| text(v).to_uppercase());
        env.count_once(
            format!(
                "{} {:?}\u{0}{symbol}\u{0}{field}\u{0}{period:?} {gaps} {ignore} {lookahead:?} {currency}",
                kind.name(),
                call.path()
            ),
            self.depth > 0,
        )?;
        let mut query = vec![kind.name().to_string(), symbol.clone(), field.clone()];
        if kind == DataKind::Economic {
            query[1] = query[1].to_uppercase();
            query[2] = query[2].to_uppercase();
        }
        query.extend(period);
        self.meet(&query, realtime)?;
        let merge = self.merge().filter(|_| kind == DataKind::Financial);
        Ok(Question::Of {
            data: env.data(query),
            kind,
            gaps,
            ignore,
            lookahead,
            currency,
            field,
            merge: merge.map(|merge| (merge, symbol)),
        })
    }

    /// `recordRequest`: on a bar that is still forming only what a finished one
    /// has asked for.
    fn meet(&self, query: &Query, realtime: bool) -> Result<(), RunError> {
        if self.env.chart.fixed {
            return Ok(());
        }
        let mut seen = self.env.data.seen.borrow_mut();
        let outer = self.depth == 0;
        if !realtime {
            *seen.entry(query.clone()).or_default() |= outer;
            return Ok(());
        }
        match seen.get(query) {
            Some(true) => Ok(()),
            // A request that was kept from the pass before does not ask again.
            Some(false) if self.env.data.passes.get() < 2 => Ok(()),
            Some(false) => Err(unsupported("data on a bar that is still forming")),
            None => Err(RunError::new(
                "Pine 即時資料請求只能使用歷史 K 棒已存取的資料集與運算式",
            )),
        }
    }

    /// The value of a call on the running bar.
    pub(crate) fn data_value(&self, call: &DataCall<'_>) -> Result<f64, RunError> {
        let index = call.site as usize;
        let known = self.data.borrow().get(index).and_then(|asked| {
            let same = |a: &Asked| {
                a.frame == call.frame && a.args.iter().zip(call.args).all(|(a, b)| same(a, b))
            };
            asked
                .iter()
                .find(|a| same(a))
                .map(|a| Rc::clone(&a.question))
        });
        let bar = self.moment(call.state);
        let question = match known {
            Some(question) => question,
            None => {
                let question = Rc::new(self.question(call, bar.realtime)?);
                let mut data = self.data.borrow_mut();
                if data.len() <= index {
                    data.resize_with(index + 1, Vec::new);
                }
                data[index].insert(
                    0,
                    Asked {
                        frame: call.frame,
                        args: call.args.to_vec(),
                        question: Rc::clone(&question),
                    },
                );
                question
            }
        };
        let (data, kind, gaps, ignore, lookahead, currency, field, merge) = match &*question {
            Question::Fixed(n) => return Ok(*n),
            Question::Of {
                data,
                kind,
                gaps,
                ignore,
                lookahead,
                currency,
                field,
                merge,
            } => (
                data, *kind, *gaps, *ignore, *lookahead, currency, field, merge,
            ),
        };
        let read = |data: &Dataset, kind, gaps, lookahead| match data.loaded.get() {
            None => Ok(f64::NAN),
            Some(Ok(loaded)) => Ok(loaded.at(&bar, kind, gaps, lookahead)),
            Some(Err(e)) if ignore && e.status == Some(404) => Ok(f64::NAN),
            Some(Err(e)) => Err(failed(e.clone())),
        };
        let mut value = read(data, kind, gaps, lookahead)?;
        let unit = match data.loaded.get() {
            Some(Ok(loaded)) => &*loaded.unit,
            _ => "",
        };
        // The symbol is looked at behind the read: that may have failed.
        let merge = match merge {
            Some((merge, symbol)) => {
                let stock = self.env.ticker(symbol)?.taiwan.is_some();
                Some(*merge).filter(|_| stock)
            }
            None => None,
        };
        match merge {
            Some(Merge::Empty) => return Ok(f64::NAN),
            Some(Merge::Aggregate) if value.is_finite() => {
                let percent = matches!(
                    &**field,
                    "GROSS_MARGIN"
                        | "OPERATING_MARGIN"
                        | "NET_MARGIN"
                        | "REVENUE_ONE_YEAR_GROWTH"
                        | "EARNINGS_PER_SHARE_BASIC_ONE_YEAR_GROWTH"
                        | "EARNINGS_PER_SHARE_DILUTED_ONE_YEAR_GROWTH"
                );
                if unit == "ratio" || unit == "percent" && percent {
                    value = to_eight_decimals(value);
                }
            }
            _ => {}
        }
        if currency == "NONE" || kind == DataKind::Splits || !value.is_finite() {
            return Ok(value);
        }
        let base = unit.strip_suffix("/share").unwrap_or(unit);
        if base.len() != 3 || !base.bytes().all(|b| b.is_ascii_uppercase()) {
            const PLAIN: &[&str] = &[
                "%",
                "percent",
                "ratio",
                "count",
                "shares",
                "employees",
                "days",
                "years",
                "units",
            ];
            if PLAIN.contains(&&*unit.to_lowercase()) {
                return Ok(value);
            }
            return Err(RunError::new(format!(
                "相容性缺口：無法從來源單位「{unit}」判定 {field} 的換算幣別"
            )));
        }
        if base == currency {
            return Ok(value);
        }
        let rates = self.env.data(rates_query(base, currency));
        Ok(value * read(&rates, DataKind::CurrencyRate, false, None)?)
    }

    /// `accountRate` (`installStrategyRate`): the rate of a strategy's account,
    /// at the opening of the bar.
    pub(crate) fn rate_of_account(
        &self,
        from: &str,
        to: &str,
        state: &State,
    ) -> Result<f64, RunError> {
        let bar = self.moment(state);
        match self.env.data(rates_query(from, to)).loaded.get() {
            None => Ok(f64::NAN),
            Some(Ok(rates)) => Ok(rates.at(&bar, DataKind::CurrencyRate, false, None)),
            Some(Err(e)) => Err(failed(e.clone())),
        }
    }

    /// `dividends.future_*`, `earnings.future_*`.
    pub(crate) fn next_event(&self, space: &str, field: &str) -> Result<f64, RunError> {
        let own = self.info.text("tickerid").filter(|t| !t.is_empty());
        let symbol = ticker::parse(own.unwrap_or(&self.ticker.text))?.symbol;
        let data = self
            .env
            .data(vec!["forecast".into(), symbol, space.to_string()]);
        let loaded = match data.loaded.get() {
            None => return Ok(f64::NAN),
            Some(Err(e)) if e.status == Some(404) => return Ok(f64::NAN),
            Some(Err(e)) => return Err(failed(e.clone())),
            Some(Ok(loaded)) => loaded,
        };
        let currency = self.info.text("currency").unwrap_or("");
        let unit = &loaded.unit;
        if matches!(field, "amount" | "eps" | "revenue")
            && !unit.is_empty()
            && !currency.is_empty()
            && unit != currency
        {
            return Err(RunError::new(format!(
                "Pine 公司預告的來源幣別 {unit} 與商品幣別 {currency} 不符"
            )));
        }
        Ok(loaded.forecast.get(field).copied().unwrap_or(f64::NAN))
    }
}

/// The same argument as on an earlier bar.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Str(a), Value::Str(b)) => a.same(b) || a.as_str() == b.as_str(),
        (Value::Num(a), Value::Num(b)) => a.to_bits() == b.to_bits(),
        (Value::Bool(a), Value::Bool(b)) => a == b,
        (Value::Undef, Value::Undef) | (Value::Null, Value::Null) => true,
        _ => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn eight_decimals_as_to_fixed() {
        // `Number(x.toFixed(8))` of Node.
        for (x, want) in [
            (0.001953125, 0.00195313),
            (-0.001953125, -0.00195313),
            (0.005859375, 0.00585938),
            (1.123456785, 1.12345678),
            (12.5, 12.5),
            (1.0 / 3.0, 0.33333333),
            (12345.001953125, 12345.00195313),
            (2e22, 2e22),
        ] {
            assert_eq!(to_eight_decimals(x), want, "{x}");
        }
    }

    #[test]
    fn months() {
        assert_eq!(month_of(1_767_225_600_000.0 + 5.0), 1_767_225_600_000.0);
        assert_eq!(month_of(1_767_225_600_000.0 - 1.0), 1_764_547_200_000.0);
    }
}
