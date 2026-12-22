// SPDX-License-Identifier: AGPL-3.0-only

//! `request.security()` at run time (M3, `pine-rs/DESIGN-M3.md` §M1.3, §M2,
//! §M3, §M8): the datasets a run reads, the slices it runs on them, and the
//! value each bar of the chart gets.
//!
//! The first call of a site with a symbol and a timeframe reads the bars
//! (once per dataset, however many sites ask for it) and runs the site's
//! slice over all of them at once; every call picks one of the captured
//! values. The errors of a slice are therefore raised on the bar where the
//! site is first reached, normally the chart's first.

mod align;
mod market;
mod periods;

use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use pine_std::timeframe::{self, Timeframe};
use pine_vm::calendar::{self, Zone};
use pine_vm::ir::{Plan, Program, RequestSite};
use pine_vm::{BarData, Captured, Requests, RunError, SecurityCall, State, Value, Vm};

use align::{Cursor, Span};
pub use market::{ProviderError, Range, RequestProvider, SymbolInfo};

/// The chart a script runs on.
#[derive(Debug, Clone)]
pub struct Chart {
    /// `market.symbol`: what an empty symbol means.
    pub ticker: String,
    pub timeframe: String,
    pub info: Rc<SymbolInfo>,
    /// `market.session` (`regular`, `extended`).
    pub session: Option<String>,
    /// `stockChartTheme === 'light'`.
    pub light: bool,
    /// How many requests a run may make (`requestLimit`, 40).
    pub limit: usize,
}

/// The requests of one run.
pub struct RequestEnv<'a> {
    provider: &'a dyn RequestProvider,
    chart: Chart,
    datasets: RefCell<HashMap<DatasetKey, Rc<Dataset>>>,
    symbols: RefCell<HashMap<String, Rc<SymbolInfo>>>,
    /// `countUniqueRequests`.
    quota: RefCell<HashSet<String>>,
    sites: RefCell<Vec<Site>>,
    /// The time the slices took to run.
    secondary: Cell<Duration>,
}

/// A read: the ticker and the timeframe as written, the range.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DatasetKey {
    ticker: String,
    timeframe: String,
    from: Option<u64>,
    to: u64,
}

/// The bars of a ticker on a timeframe, shared by the sites that ask for
/// them.
struct Dataset {
    bars: Rc<BarData>,
    /// The times never go back.
    sorted: bool,
    info: Rc<SymbolInfo>,
    timeframe: String,
    frame: Timeframe,
    /// The exchange day or the end of the period of each bar
    /// (`createDailyLookahead`); `None` where a bar has no close time.
    keys: OnceCell<Option<Vec<i64>>>,
}

/// What a site keeps: the call it answered last, and every dataset it was
/// asked for (`context.cache`).
#[derive(Default)]
struct Site {
    last: Option<(Value, Value, Rc<Entry>)>,
    entries: HashMap<(String, String), Rc<Entry>>,
}

/// A site on one dataset.
struct Entry {
    values: Values,
    place: Place,
}

/// Where a site's values come from.
enum Values {
    /// The slice's capture, one value a bar.
    Captured(Captured),
    /// Candle columns (§M1.4).
    Columns {
        bars: Rc<BarData>,
        columns: Vec<(pine_vm::BuiltinSeries, u32)>,
        tuple: bool,
    },
    /// No such symbol, which the call ignores: na.
    Missing,
}

/// How a chart bar finds its requested bar (§M3.1).
enum Place {
    /// The chart's own bars.
    Same,
    Lower {
        dataset: Rc<Dataset>,
        cursor: Cursor,
        lookahead: bool,
        calendar_child: bool,
    },
    Higher {
        dataset: Rc<Dataset>,
        cursor: Cursor,
        lookahead: bool,
    },
    /// Lookahead by calendar: the chart bar's day (or its week's opening
    /// day) in the periods of the dataset (§M3.4 d); `fallback` where it has
    /// none.
    Calendar {
        dataset: Rc<Dataset>,
        cursor: Cursor,
        fallback: Cursor,
        zone: Zone,
        by_week_open: bool,
    },
}

fn unsupported(what: impl std::fmt::Display) -> RunError {
    RunError::new(format!("not supported yet: {what}"))
}

impl<'a> RequestEnv<'a> {
    pub fn new(provider: &'a dyn RequestProvider, chart: Chart) -> RequestEnv<'a> {
        RequestEnv {
            provider,
            chart,
            datasets: RefCell::default(),
            symbols: RefCell::default(),
            quota: RefCell::default(),
            sites: RefCell::default(),
            secondary: Cell::default(),
        }
    }

    /// How long the slices ran so far.
    pub fn secondary_time(&self) -> Duration {
        self.secondary.get()
    }

    /// The values of the market a program reads, on a ticker and timeframe.
    pub fn environment(
        &self,
        program: &Program,
        info: &SymbolInfo,
        timeframe: &str,
    ) -> Result<Vec<pine_vm::EnvValue>, String> {
        let market = pine_std::environment::Market {
            symbol: &|field| info.get(field),
            timeframe,
            main_timeframe: &self.chart.timeframe,
            main_tickerid: self
                .chart
                .info
                .get("tickerid")
                .unwrap_or_else(|| Value::str(&self.chart.ticker)),
            session: self.chart.session.as_deref(),
            light: self.chart.light,
        };
        program
            .env
            .iter()
            .map(|name| pine_std::environment::resolve(name, &market))
            .collect()
    }

    /// The first call of a site with these arguments: what it needs is
    /// checked, read and run.
    fn open(
        &self,
        call: &SecurityCall<'_>,
        symbol: &str,
        timeframe: &str,
    ) -> Result<Rc<Entry>, RunError> {
        if !timeframe.is_empty() && timeframe::parse(timeframe).is_none() {
            return Err(RunError::new(format!("Pine 週期語法無效：{timeframe}")));
        }
        self.count(call.site, symbol, timeframe)?;
        let ticker = if symbol.is_empty() {
            self.chart.ticker.as_str()
        } else {
            symbol
        };
        let timeframe = if timeframe.is_empty() {
            self.chart.timeframe.as_str()
        } else {
            timeframe
        };
        let key = (ticker.to_string(), timeframe.to_string());
        let known = self
            .sites
            .borrow()
            .get(call.index as usize)
            .and_then(|s| s.entries.get(&key).cloned());
        if let Some(entry) = known {
            return Ok(entry);
        }
        for t in [ticker, self.chart.ticker.as_str()] {
            if let Some(what) = special(t) {
                return Err(unsupported(format!("request.security() of {what}")));
            }
        }
        let (Some(frame), Some(chart)) = (
            timeframe::runtime(timeframe),
            timeframe::runtime(&self.chart.timeframe),
        ) else {
            return Err(unsupported("request.security() on this chart"));
        };
        let (Some(requested), Some(own), false, false) = (
            periods::seconds(frame),
            periods::seconds(chart),
            frame.unit == "S",
            chart.unit == "S",
        ) else {
            return Err(unsupported(
                "request.security() of ticks or seconds, or on a chart of them",
            ));
        };
        let site = call.site;
        let entry = if frame == chart && ticker == self.chart.ticker {
            // The same dataset (§M1.3 step 6): the chart's bars again, from
            // the first (`chartRequestSource`), its index the chart's.
            let run = Run {
                bars: &call.state.bars,
                info: &self.chart.info,
                timeframe: &self.chart.timeframe,
            };
            let values = match &site.direct {
                Some(program) => Values::Captured(self.run(program, site.width, &run)?),
                None => self.values(site, &run)?,
            };
            Entry {
                values,
                place: Place::Same,
            }
        } else {
            match self.dataset(call.state, ticker, timeframe, frame, requested)? {
                Err(e) if site.ignore_invalid && e.status == Some(404) => Entry {
                    values: Values::Missing,
                    place: Place::Same,
                },
                Err(e) => return Err(RunError::new(e.message)),
                Ok(dataset) => {
                    let run = Run {
                        bars: &dataset.bars,
                        info: &dataset.info,
                        timeframe: &dataset.timeframe,
                    };
                    let values = self.values(site, &run)?;
                    let place = self.place(site, &dataset, chart, ticker, own > requested)?;
                    Entry { values, place }
                }
            }
        };
        let entry = Rc::new(entry);
        let mut sites = self.sites.borrow_mut();
        let index = call.index as usize;
        if sites.len() <= index {
            sites.resize_with(index + 1, Site::default);
        }
        sites[index].entries.insert(key, Rc::clone(&entry));
        Ok(entry)
    }

    /// `stockCountPriceRequest`: the distinct requests of a run, counted by
    /// what the script writes.
    fn count(&self, site: &RequestSite, symbol: &str, timeframe: &str) -> Result<(), RunError> {
        let key = format!(
            "{}\u{0}{symbol}\u{0}{timeframe}\u{0}{} {} {}",
            site.quota, site.gaps, site.lookahead, site.ignore_invalid
        );
        let mut seen = self.quota.borrow_mut();
        if !seen.contains(&key) {
            if seen.len() == self.chart.limit {
                // Identical calls are one before they are counted (§M1.7),
                // which is not modelled yet: the count may be less.
                return Err(unsupported(format!(
                    "more than {} request.security() calls",
                    self.chart.limit
                )));
            }
            seen.insert(key);
        }
        Ok(())
    }

    /// The bars of a ticker (§M2.1), read once. The outer error is the
    /// run's, the inner one the read's.
    #[allow(clippy::type_complexity)]
    fn dataset(
        &self,
        chart: &State,
        ticker: &str,
        timeframe: &str,
        frame: Timeframe,
        seconds: f64,
    ) -> Result<Result<Rc<Dataset>, ProviderError>, RunError> {
        let bars = &chart.bars.bars;
        let (Some(first), Some(last)) = (bars.first(), bars.last()) else {
            return Err(unsupported("a request without bars on the chart"));
        };
        // Days, weeks and months as traded: their whole history. The rest
        // from 30 days (or two of its bars) before the chart.
        let full = matches!(frame.unit, "D" | "W" | "M");
        let from = (!full && first.time != 0.0)
            .then(|| first.time - f64::max(2_592_000_000.0, 2.0 * seconds * 1000.0));
        let range = Range {
            from,
            to: last.close_time,
            limit: None,
        };
        let key = DatasetKey {
            ticker: ticker.to_string(),
            timeframe: timeframe.to_string(),
            from: from.map(f64::to_bits),
            to: range.to.to_bits(),
        };
        if let Some(known) = self.datasets.borrow().get(&key) {
            return Ok(Ok(Rc::clone(known)));
        }
        let bars = match self.provider.bars(ticker, timeframe, &range) {
            Ok(bars) => bars,
            Err(mut e) => {
                if e.status == Some(404) {
                    e.message = format!("Invalid symbol: {ticker}");
                }
                return Ok(Err(e));
            }
        };
        let info = if ticker == self.chart.ticker {
            Rc::clone(&self.chart.info)
        } else {
            let known = self.symbols.borrow().get(ticker).cloned();
            match known {
                Some(info) => info,
                None => {
                    // The JavaScript engine goes on with a symbol of its own
                    // making when this read fails.
                    let info = self.provider.symbol(ticker).map_err(|e| {
                        unsupported(format!("a symbol without its details ({})", e.message))
                    })?;
                    self.symbols
                        .borrow_mut()
                        .insert(ticker.to_string(), Rc::clone(&info));
                    info
                }
            }
        };
        let dataset = Rc::new(Dataset {
            sorted: align::sorted(&bars),
            bars,
            info,
            timeframe: timeframe.to_string(),
            frame,
            keys: OnceCell::new(),
        });
        self.datasets.borrow_mut().insert(key, Rc::clone(&dataset));
        Ok(Ok(dataset))
    }

    /// Runs what the site needs on the bars.
    fn values(&self, site: &RequestSite, run: &Run<'_>) -> Result<Values, RunError> {
        match &site.plan {
            Plan::Columns(columns) => Ok(Values::Columns {
                bars: Rc::clone(run.bars),
                columns: columns.clone(),
                tuple: site.width.is_some(),
            }),
            Plan::Run(program) => {
                let started = Instant::now();
                let values = self.run(program, site.width, run);
                self.secondary.set(self.secondary.get() + started.elapsed());
                values.map(Values::Captured)
            }
            Plan::Pending => Err(unsupported("this request.security()")),
        }
    }

    fn run(
        &self,
        program: &Program,
        width: Option<usize>,
        run: &Run<'_>,
    ) -> Result<Captured, RunError> {
        let syminfo = run
            .info
            .quotation(run.timeframe, self.chart.session.as_deref());
        if program.calendar
            && !run
                .bars
                .set_zone(calendar::zone(syminfo.timezone.as_deref().unwrap_or("UTC")))
        {
            return Err(unsupported("the calendar of this time zone"));
        }
        let env = self
            .environment(program, run.info, run.timeframe)
            .map_err(unsupported)?;
        let mut vm = Vm::new(program, Rc::clone(run.bars));
        vm.state.syminfo = syminfo;
        vm.state.env = env;
        vm.capture(width)
    }

    /// Which rule finds the bars of a dataset (§M3.1).
    fn place(
        &self,
        site: &RequestSite,
        dataset: &Rc<Dataset>,
        chart: Timeframe,
        ticker: &str,
        lower: bool,
    ) -> Result<Place, RunError> {
        let dataset = Rc::clone(dataset);
        let cursor = Cursor::default();
        let lookahead = site.lookahead;
        let source = dataset.frame;
        if lower {
            // `usesTaiwanCalendarChild`.
            let calendar_child = matches!(chart.unit, "W" | "M")
                && source.unit == "D"
                && source.multiplier == 1
                && taiwan_stock(&self.chart.ticker)
                && taiwan_stock(ticker);
            return Ok(Place::Lower {
                dataset,
                cursor,
                lookahead,
                calendar_child,
            });
        }
        let zones = [&self.chart.info, &dataset.info].map(|i| i.text("timezone").unwrap_or(""));
        let once = |tf: Timeframe, unit: &str| tf.unit == unit && tf.multiplier == 1;
        let by_week_open = zones == ["Asia/Taipei"; 2] && once(chart, "W") && once(source, "M");
        // `calendarLookaheadIndex`, `createDailyLookahead`.
        let calendar = lookahead
            && (by_week_open || once(chart, "D"))
            && (matches!(source.unit, "W" | "M") || once(source, "D"));
        if !calendar {
            return Ok(Place::Higher {
                dataset,
                cursor,
                lookahead,
            });
        }
        let [zone, source_zone] = zones.map(calendar::zone);
        if matches!(zone, Zone::Unknown) || dataset.keys(source_zone).is_err() {
            return Err(unsupported("the calendar of this time zone"));
        }
        Ok(Place::Calendar {
            dataset,
            cursor,
            fallback: Cursor::default(),
            zone,
            by_week_open,
        })
    }
}

/// The bars a slice runs on, and whose they are.
struct Run<'a> {
    bars: &'a Rc<BarData>,
    info: &'a SymbolInfo,
    timeframe: &'a str,
}

impl Dataset {
    /// The key of each bar: the exchange day its close falls on, for weeks
    /// and months the last day of its period.
    fn keys(&self, zone: Zone) -> Result<Option<&[i64]>, ()> {
        if self.keys.get().is_none() {
            let mut keys = Some(Vec::with_capacity(self.bars.len()));
            for bar in &self.bars.bars {
                match (
                    periods::exchange_day(bar.close_time - 1.0, zone)?,
                    &mut keys,
                ) {
                    (Some(day), Some(keys)) => keys.push(self.key(day)),
                    _ => keys = None,
                }
            }
            let _ = self.keys.set(keys);
        }
        Ok(self.keys.get().and_then(Option::as_deref))
    }

    fn key(&self, day: i64) -> i64 {
        if self.frame.unit == "D" {
            day
        } else {
            periods::period_end(day, self.frame)
        }
    }
}

impl Place {
    /// The requested bar of the chart's bar.
    fn index(&self, chart: &State) -> Result<Option<usize>, RunError> {
        let bar = &chart.bars.bars[chart.idx];
        let at = Span {
            open: bar.time,
            close: bar.close_time,
        };
        Ok(match self {
            Place::Same => Some(chart.idx),
            Place::Lower {
                dataset: d,
                cursor,
                lookahead,
                calendar_child,
            } => cursor.lower(&d.bars, d.sorted, at, *lookahead, *calendar_child),
            Place::Higher {
                dataset: d,
                cursor,
                lookahead,
            } => cursor.higher(&d.bars, d.sorted, at, *lookahead),
            Place::Calendar {
                dataset: d,
                cursor,
                fallback,
                zone,
                by_week_open,
            } => {
                if d.bars.is_empty() {
                    return Ok(None);
                }
                // The week's opening counts for a month, else the bar's
                // close; an instant on the boundary is the day before's.
                let stamp = if *by_week_open {
                    at.open
                } else {
                    at.close - 1.0
                };
                let day = periods::exchange_day(stamp, *zone)
                    .map_err(|()| unsupported("the calendar of this time zone"))?;
                match (day, d.keys.get().and_then(Option::as_deref)) {
                    (Some(day), Some(keys)) => cursor.calendar(keys, d.sorted, d.key(day)),
                    // `mergePriceSpan(bars, open, open + 1, …)`.
                    _ if *by_week_open => {
                        let week = Span {
                            open: at.open,
                            close: at.open + 1.0,
                        };
                        fallback.higher(&d.bars, d.sorted, week, true)
                    }
                    _ => fallback.higher(&d.bars, d.sorted, at, true),
                }
            }
        })
    }
}

impl Values {
    fn get(&self, index: usize) -> Value {
        match self {
            Values::Captured(c) => c.get(index),
            Values::Missing => Value::NA,
            Values::Columns {
                bars,
                columns,
                tuple,
            } => {
                let at = |(series, back): &(pine_vm::BuiltinSeries, u32)| {
                    Value::Num(match index.checked_sub(*back as usize) {
                        Some(i) => bars.series(*series, i),
                        None => f64::NAN,
                    })
                };
                if *tuple {
                    Value::Tuple(columns.iter().map(at).collect())
                } else {
                    at(&columns[0])
                }
            }
        }
    }
}

impl Requests for RequestEnv<'_> {
    fn security(&self, call: &SecurityCall<'_>) -> Result<Value, RunError> {
        let same = |a: &Value, b: &Value| match (a, b) {
            (Value::Str(a), Value::Str(b)) => a.same(b) || a.as_str() == b.as_str(),
            _ => false,
        };
        let known = self
            .sites
            .borrow()
            .get(call.index as usize)
            .and_then(|s| s.last.as_ref())
            .filter(|(symbol, timeframe, _)| {
                same(symbol, call.symbol) && same(timeframe, call.timeframe)
            })
            .map(|(_, _, entry)| Rc::clone(entry));
        let entry = match known {
            Some(entry) => entry,
            None => {
                let (Value::Str(symbol), Value::Str(timeframe)) = (call.symbol, call.timeframe)
                else {
                    return Err(unsupported(
                        "request.security() of a symbol or a timeframe that is na",
                    ));
                };
                let entry = self.open(call, symbol.as_str(), timeframe.as_str())?;
                self.sites.borrow_mut()[call.index as usize].last = Some((
                    call.symbol.clone(),
                    call.timeframe.clone(),
                    Rc::clone(&entry),
                ));
                entry
            }
        };
        Ok(match entry.place.index(call.state)? {
            Some(index) => entry.values.get(index),
            None => Value::NA,
        })
    }
}

/// `taiwanTickerSymbol(ticker)`: a stock of the two Taiwan markets.
fn taiwan_stock(ticker: &str) -> bool {
    let upper = ticker.to_uppercase();
    let upper = upper
        .strip_prefix("TWSE_DLY:")
        .or(upper.strip_prefix("TWSE:").or(upper.strip_prefix("TPEX:")));
    upper.is_some_and(|code| !code.is_empty())
}

/// The tickers with rules of their own (phase D and later).
fn special(ticker: &str) -> Option<&'static str> {
    if ticker.starts_with('=') || ticker.contains(';') {
        return Some("an adjusted or synthetic ticker");
    }
    let upper = ticker.to_uppercase();
    if ["ECONOMICS:", "FUND:", "__PINE_SEED__"]
        .iter()
        .any(|p| upper.starts_with(p))
    {
        return Some("this kind of ticker");
    }
    None
}
