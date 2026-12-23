// SPDX-License-Identifier: AGPL-3.0-only

//! `request.security()` at run time (M3, `pine-rs/DESIGN-M3.md` §M1.3, §M2,
//! §M3, §M5, §M8): the datasets a run reads, the slices it runs on them, and
//! the value each bar of the caller gets.
//!
//! The first call of a site with a symbol and a timeframe reads the bars
//! (once per dataset, however many sites ask for it) and runs the site's
//! slice over all of them at once; every call picks one of the captured
//! values. The errors of a slice are therefore raised on the bar where the
//! site is first reached, normally the chart's first.
//!
//! A slice may make requests itself (§M5.1). Every run has a [`Caller`]: its
//! bars' symbol and timeframe, which an empty argument means and which the
//! requested bars are lined up with, and the requests opened from it
//! (`context.cache`). The datasets, the limit of 40 requests and the windows of
//! `calc_bars_count` are the whole run's ([`RequestEnv`]).

mod align;
mod market;
mod periods;
mod place;
mod windows;

use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use pine_std::timeframe::{self, Timeframe};
use pine_vm::calendar;
use pine_vm::interp::MAIN;
use pine_vm::ir::{Plan, PriceColumn, Program, RequestSite};
use pine_vm::{
    BarData, Captured, Clock, Requests, RunError, SecurityCall, SessionYear, State, Value, Vm,
};

pub use market::{ProviderError, Range, RequestProvider, SymbolInfo};
use place::{Column, Place, Values};
use windows::{Whose, Windows};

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
    /// `indicator(calc_bars_count=)`; 0 without one.
    pub declared: f64,
    /// `Date.now()`.
    pub now: f64,
}

/// The requests of one run.
pub struct RequestEnv<'a> {
    provider: &'a dyn RequestProvider,
    chart: Chart,
    /// The bars of the chart's run.
    bars: RefCell<Option<Rc<BarData>>>,
    datasets: RefCell<HashMap<DatasetKey, Rc<Dataset>>>,
    symbols: RefCell<HashMap<String, Rc<SymbolInfo>>>,
    /// `countUniqueRequests`.
    quota: RefCell<HashSet<String>>,
    windows: Windows,
    /// A request that gives objects ran in a pass (`again`).
    objects: Cell<bool>,
    /// The time and the exchange's calendar, shared by every run.
    clock: Rc<Clock>,
    /// The time the runs on requested bars took, without that of the reads:
    /// those of the chart's requests, of these the ones made by their requests,
    /// and of these the deeper ones.
    levels: [Cell<Duration>; 3],
}

/// A run that makes requests: the chart's, or a request's on its bars.
pub struct Caller<'e> {
    env: &'e RequestEnv<'e>,
    ticker: String,
    timeframe: String,
    info: Rc<SymbolInfo>,
    /// `sDate`: where a request's bars were asked for from.
    start: Option<f64>,
    /// How many requests it is within.
    depth: usize,
    /// Where its requests find bars before they are read.
    source: Option<Rc<Source>>,
    /// What the requests of its own bars get instead.
    own: OnceCell<Rc<Source>>,
    sites: RefCell<Vec<Site>>,
    /// The last bars of this run, by how many (`calc_bars_count` on its own
    /// dataset).
    tails: RefCell<HashMap<usize, Rc<BarData>>>,
    elapsed: Cell<Duration>,
}

/// `chartRequestSource`: a request of the caller's own ticker and timeframe
/// runs on the caller's bars, and whatever asks for that ticker and that
/// timeframe on the way down from there gets those too, as far as its range and
/// its window go.
struct Source {
    ticker: String,
    timeframe: String,
    bars: Rc<BarData>,
    /// Where the caller's requests find theirs.
    beyond: Option<Rc<Source>>,
    parts: RefCell<HashMap<DatasetKey, Rc<Dataset>>>,
}

impl Source {
    fn find(from: &Option<Rc<Source>>, ticker: &str, timeframe: &str) -> Option<Rc<Source>> {
        let mut at = from.as_ref();
        while let Some(s) = at {
            if s.ticker == ticker && s.timeframe == timeframe {
                return Some(Rc::clone(s));
            }
            at = s.beyond.as_ref();
        }
        None
    }

    /// The bars that open in a range, the last ones of a window.
    fn part(&self, range: &Range) -> Rc<BarData> {
        let bars = &self.bars.bars;
        let end = bars.iter().rposition(|b| b.time <= range.to);
        let end = end.map_or(0, |i| i + 1);
        let start = range.from.map_or(0, |from| {
            let before = bars[..end].iter().rposition(|b| b.time < from);
            before.map_or(0, |i| i + 1)
        });
        let start = range
            .limit
            .map_or(start, |n| start.max(end.saturating_sub(n as usize)));
        if start == 0 && end == bars.len() {
            return Rc::clone(&self.bars);
        }
        let forming = self.bars.is_forming() && end == bars.len();
        Rc::new(BarData::new(bars[start..end].to_vec()).with_forming(forming))
    }
}

/// A read: the ticker and the timeframe as written, the range.
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct DatasetKey {
    ticker: String,
    timeframe: String,
    from: Option<u64>,
    to: u64,
    limit: Option<u32>,
}

/// The bars of a ticker on a timeframe, shared by the sites that ask for
/// them.
struct Dataset {
    bars: Rc<BarData>,
    /// The times never go back.
    sorted: bool,
    ticker: String,
    info: Rc<SymbolInfo>,
    timeframe: String,
    frame: Timeframe,
    from: Option<f64>,
    /// The exchange day or the end of the period of each bar
    /// (`createDailyLookahead`); `None` where a bar has no close time.
    keys: OnceCell<Option<Vec<i64>>>,
    /// Of a limited window: when the bar ahead of its first one closed
    /// (`stockFirstIntrabarOutsideWindow`).
    earlier: OnceCell<Option<f64>>,
    /// Not read.
    source: Option<Rc<Source>>,
}

/// What a site keeps: every call path and dataset it was asked for
/// (`context.cache`), the last one asked for first looked at.
#[derive(Default)]
struct Site {
    last: usize,
    opened: Vec<Opened>,
}

/// The calls of a site in one frame with the same arguments.
struct Opened {
    frame: u32,
    symbol: Value,
    timeframe: Value,
    /// The bits of `calc_bars_count`.
    depth: Option<u64>,
    /// [`SecurityCall::bare`].
    bare: bool,
    /// `None`: the window has no bars (§M2.2), na without a read.
    entry: Option<Rc<Entry>>,
}

impl Opened {
    fn is(&self, call: &SecurityCall<'_>) -> bool {
        let same = |a: &Value, b: &Value| match (a, b) {
            (Value::Str(a), Value::Str(b)) => a.same(b) || a.as_str() == b.as_str(),
            _ => false,
        };
        self.frame == call.frame
            && self.bare == call.bare
            && self.depth == depth_of(call.depth).map(f64::to_bits)
            && same(&self.symbol, call.symbol)
            && same(&self.timeframe, call.timeframe)
    }
}

/// `calc_bars_count` where it is a number (`typeof value === 'number'`, not
/// NaN).
fn depth_of(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_num).filter(|n| !n.is_nan())
}

/// A site on one dataset.
struct Entry {
    /// The dataset as asked for, and the frame of the call (`MAIN`: every
    /// call path gets these values).
    ticker: String,
    timeframe: String,
    frame: u32,
    bare: bool,
    /// The window the values were read with.
    window: Option<f64>,
    values: Values,
    place: Place,
}

fn unsupported(what: impl std::fmt::Display) -> RunError {
    RunError::new(format!("not supported yet: {what}"))
}

impl<'a> RequestEnv<'a> {
    pub fn new(provider: &'a dyn RequestProvider, chart: Chart) -> RequestEnv<'a> {
        RequestEnv {
            provider,
            windows: Windows::new(&chart),
            clock: Rc::new(Clock::at(chart.now)),
            chart,
            bars: RefCell::default(),
            datasets: RefCell::default(),
            symbols: RefCell::default(),
            quota: RefCell::default(),
            objects: Cell::default(),
            levels: Default::default(),
        }
    }

    /// The requests of the chart's run on these bars.
    pub fn chart(&self, bars: Rc<BarData>) -> Caller<'_> {
        let own = |k: &DatasetKey| self.is_chart(&k.ticker, &k.timeframe);
        self.datasets.borrow_mut().retain(|k, _| !own(k));
        *self.bars.borrow_mut() = Some(bars);
        Caller {
            env: self,
            ticker: self.chart.ticker.clone(),
            timeframe: self.chart.timeframe.clone(),
            info: Rc::clone(&self.chart.info),
            start: None,
            depth: 0,
            source: None,
            own: OnceCell::new(),
            sites: RefCell::default(),
            tails: RefCell::default(),
            elapsed: Cell::default(),
        }
    }

    /// `isChartSeries`: what a request made on other bars gets for the chart's
    /// ticker and timeframe, written as the host does, is the chart's bars,
    /// whatever range and window it asks for.
    fn is_chart(&self, ticker: &str, timeframe: &str) -> bool {
        ticker == self.chart.ticker && timeframe == self.chart.timeframe
    }

    /// What a run's [`State::clock`] is.
    pub fn clock(&self) -> Rc<Clock> {
        Rc::clone(&self.clock)
    }

    /// How long the runs on requested bars took so far, those within each
    /// other counted in both (`levels`).
    pub fn secondary_times(&self) -> [Duration; 3] {
        self.levels.each_ref().map(Cell::get)
    }

    /// How many bars the chart's run has under `indicator(calc_bars_count=)`
    /// (0: all of them): a request of the chart's own bars may have asked for
    /// more (`chartBars`).
    pub fn chart_bars(&self) -> f64 {
        self.windows.chart_bars()
    }

    /// Whether a pass that has ended, with an error or without, has to run
    /// again: a request asked for more bars of a dataset than an earlier one of
    /// it got, and all of them share the widest window (§M2.2). What the pass
    /// gave counts for nothing then, its error included.
    ///
    /// The JavaScript engine keeps what most requests gave for the next pass,
    /// objects with what the chart has written into them.
    pub fn again(&self) -> Result<bool, RunError> {
        self.quota.borrow_mut().clear();
        let objects = self.objects.take();
        match self.windows.again()? {
            true if objects => Err(unsupported(
                "objects of a request in a script whose requests share a longer calc_bars_count",
            )),
            again => Ok(again),
        }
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
            now: self.chart.now,
        };
        program
            .env
            .iter()
            .map(|name| pine_std::environment::resolve(name, &market))
            .collect()
    }

    /// The bars of a ticker, read once, or those of a run on the way to the
    /// one that asks. The outer error is the run's, the inner one the read's.
    #[allow(clippy::type_complexity)]
    fn dataset(
        &self,
        asked: &Asked<'_>,
        frame: Timeframe,
        range: Range,
        source: &Option<Rc<Source>>,
    ) -> Result<Result<Rc<Dataset>, ProviderError>, RunError> {
        let (ticker, timeframe) = (asked.ticker, asked.timeframe);
        let key = DatasetKey {
            ticker: ticker.to_string(),
            timeframe: timeframe.to_string(),
            from: range.from.map(f64::to_bits),
            to: range.to.to_bits(),
            limit: range.limit,
        };
        let source = Source::find(source, ticker, timeframe);
        let datasets = source.as_ref().map_or(&self.datasets, |s| &s.parts);
        if let Some(known) = datasets.borrow().get(&key) {
            return Ok(Ok(Rc::clone(known)));
        }
        let own = match &source {
            Some(source) => Some(source.part(&range)),
            None if self.is_chart(ticker, timeframe) => self.bars.borrow().clone(),
            None => None,
        };
        let read = match own {
            Some(bars) => Ok(bars),
            None => self.provider.bars(ticker, timeframe, &range),
        };
        let bars = match read {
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
            ticker: ticker.to_string(),
            info,
            timeframe: timeframe.to_string(),
            frame,
            from: range.from,
            keys: OnceCell::new(),
            earlier: OnceCell::new(),
            source: source.clone(),
        });
        datasets.borrow_mut().insert(key, Rc::clone(&dataset));
        Ok(Ok(dataset))
    }
}

/// The bars a slice runs on, and whose they are.
struct Run<'r> {
    bars: Rc<BarData>,
    ticker: &'r str,
    info: &'r Rc<SymbolInfo>,
    timeframe: &'r str,
    start: Option<f64>,
    source: Option<Rc<Source>>,
}

/// The arguments of a call, an empty one replaced by the caller's.
struct Asked<'r> {
    ticker: &'r str,
    timeframe: &'r str,
    /// `calc_bars_count`, or what the declaration's comes to, the widest of
    /// the requests of the dataset so far.
    window: Option<f64>,
}

impl Caller<'_> {
    /// On the bars of a request.
    fn nested(&self) -> bool {
        self.depth > 0
    }

    /// The first call of a site with these arguments: what it needs is
    /// checked, read and run.
    fn open(
        &self,
        call: &SecurityCall<'_>,
        symbol: &str,
        timeframe: &str,
    ) -> Result<Option<Rc<Entry>>, RunError> {
        if !timeframe.is_empty() && timeframe::parse(timeframe).is_none() {
            return Err(RunError::new(format!("Pine 週期語法無效：{timeframe}")));
        }
        let depth = depth_of(call.depth);
        let mut asked = Asked {
            ticker: if symbol.is_empty() {
                &self.ticker
            } else {
                symbol
            },
            timeframe: if timeframe.is_empty() {
                &self.timeframe
            } else {
                timeframe
            },
            window: None,
        };
        asked.window = self.window(&asked, depth)?;
        self.count(call, symbol, timeframe, depth)?;
        if asked.window == Some(0.0) {
            return Ok(None);
        }
        // Only a program made for a call path gives another value there.
        let by_path = matches!(call.site.plan, Plan::Paths(_));
        let frame = if by_path { call.frame } else { MAIN };
        let known = self.sites.borrow().get(call.index as usize).and_then(|s| {
            let same = |e: &&Rc<Entry>| {
                e.frame == frame
                    && e.bare == call.bare
                    && e.ticker == asked.ticker
                    && e.timeframe == asked.timeframe
            };
            let entries = s.opened.iter().filter_map(|o| o.entry.as_ref());
            entries.into_iter().find(same).cloned()
        });
        if let Some(entry) = known {
            // On the caller's own bars the window decides what is run.
            if entry.window.is_none() != asked.window.is_none() {
                return Err(unsupported(
                    "request.security() with and without calc_bars_count at one place",
                ));
            }
            return Ok(Some(entry));
        }
        let (values, place) = self.run_on(call, &asked)?;
        Ok(Some(Rc::new(Entry {
            ticker: asked.ticker.to_string(),
            timeframe: asked.timeframe.to_string(),
            frame,
            bare: call.bare,
            window: asked.window,
            values,
            place,
        })))
    }

    fn run_on(
        &self,
        call: &SecurityCall<'_>,
        asked: &Asked<'_>,
    ) -> Result<(Values, Place), RunError> {
        for t in [asked.ticker, self.ticker.as_str()] {
            if let Some(what) = special(t) {
                return Err(unsupported(format!("request.security() of {what}")));
            }
        }
        let (Some(frame), Some(own)) = (
            timeframe::runtime(asked.timeframe),
            timeframe::runtime(&self.timeframe),
        ) else {
            return Err(unsupported("request.security() on this chart"));
        };
        let (Some(requested), Some(length), false, false) = (
            periods::seconds(frame),
            periods::seconds(own),
            frame.unit == "S",
            own.unit == "S",
        ) else {
            return Err(unsupported(
                "request.security() of ticks or seconds, or on a chart of them",
            ));
        };
        let site = call.site;
        if site.objects && self.keeps(call, frame, asked.window) {
            self.env.objects.set(true);
        }
        if frame == own && asked.ticker == self.ticker {
            // The same dataset (§M1.3 step 6): the caller's bars again, all of
            // them or the last few (`chartRequestSource`).
            let bars = self.tail(&call.state.bars, asked.window);
            let ahead = call.state.bars.len() - bars.len();
            let run = Run {
                bars,
                ticker: &self.ticker,
                info: &self.info,
                timeframe: &self.timeframe,
                start: None,
                source: Some(Rc::clone(self.own.get_or_init(|| {
                    Rc::new(Source {
                        ticker: self.ticker.clone(),
                        timeframe: self.timeframe.clone(),
                        bars: Rc::clone(&call.state.bars),
                        beyond: self.source.clone(),
                        parts: RefCell::default(),
                    })
                }))),
            };
            let values = match (&site.direct, asked.window) {
                (Some(program), None) => self.captured(program, site, &run)?,
                _ => self.values(call, &run)?,
            };
            return Ok((values, Place::Same { ahead }));
        }
        let range = self.range(call.state, frame, requested, asked.window)?;
        match self.env.dataset(asked, frame, range, &self.source)? {
            Err(e) if call.ignores_invalid() && e.status == Some(404) => {
                Ok((Values::Missing, Place::Same { ahead: 0 }))
            }
            Err(e) => Err(RunError::new(e.message)),
            Ok(dataset) => {
                let run = Run {
                    bars: Rc::clone(&dataset.bars),
                    ticker: &dataset.ticker,
                    info: &dataset.info,
                    timeframe: &dataset.timeframe,
                    start: dataset.from,
                    source: self.source.clone(),
                };
                let values = self.values(call, &run)?;
                let place = self.place(call, &dataset, own, asked, length > requested)?;
                Ok((values, place))
            }
        }
    }

    /// `reusable` of `pine-request-reuse.ts`, but for whether the operand can
    /// tell which bar is the last.
    fn keeps(&self, call: &SecurityCall<'_>, frame: Timeframe, window: Option<f64>) -> bool {
        !self.nested() && !call.lookahead() && window.is_none() && !whole_history(frame)
    }

    /// `stockRequestDepth`: how many bars the request may have.
    fn window(&self, asked: &Asked<'_>, depth: Option<f64>) -> Result<Option<f64>, RunError> {
        let own = asked.ticker == self.ticker
            && timeframe::runtime(asked.timeframe) == timeframe::runtime(&self.timeframe);
        let whose = match (own, self.nested()) {
            (false, _) => Whose::Shared,
            (true, false) => Whose::Chart,
            (true, true) => Whose::Own,
        };
        let windows = &self.env.windows;
        windows.depth(asked.ticker, asked.timeframe, depth, whose)
    }

    /// The last bars of this run.
    fn tail(&self, bars: &Rc<BarData>, window: Option<f64>) -> Rc<BarData> {
        let count = window.map_or(usize::MAX, |n| n as usize);
        if count >= bars.len() {
            return Rc::clone(bars);
        }
        let mut tails = self.tails.borrow_mut();
        let tail = tails.entry(count).or_insert_with(|| {
            let last = bars.bars[bars.len() - count..].to_vec();
            Rc::new(BarData::new(last).with_forming(bars.is_forming()))
        });
        Rc::clone(tail)
    }

    /// The bars a request asks for (§M2.1): those of days, weeks and months as
    /// traded from their first; the rest from 30 days (or two of its bars)
    /// before the caller's; with a window its last ones.
    fn range(
        &self,
        state: &State,
        frame: Timeframe,
        seconds: f64,
        window: Option<f64>,
    ) -> Result<Range, RunError> {
        let bars = &state.bars.bars;
        let (Some(first), Some(last)) = (bars.first(), bars.last()) else {
            return Err(unsupported("a request without bars on the chart"));
        };
        let start = self.start.unwrap_or(first.time);
        let full = window.is_some() || whole_history(frame);
        Ok(Range {
            from: (!full && start != 0.0)
                .then(|| start - f64::max(2_592_000_000.0, 2.0 * seconds * 1000.0)),
            to: last.close_time,
            limit: window.map(|n| n as u32),
        })
    }

    /// `stockCountPriceRequest`: the distinct requests of a run, counted by
    /// what the script writes, a site in a function once per call path; made
    /// on requested bars they are counted apart from the chart's, with the
    /// symbol and the timeframe an empty argument stands for there (§M5.4).
    fn count(
        &self,
        call: &SecurityCall<'_>,
        symbol: &str,
        timeframe: &str,
        depth: Option<f64>,
    ) -> Result<(), RunError> {
        let site = call.site;
        let mut id = match &site.quota {
            Some(shape) => shape.to_string(),
            None => format!("p{} {:?}", site.id, call.path()),
        };
        if self.nested() {
            let stands_for = |given: &str, own: &str| match given.is_empty() {
                true => own.to_string(),
                false => String::new(),
            };
            id = format!(
                "[{id}\u{0}{}\u{0}{}]",
                stands_for(symbol, &self.ticker),
                stands_for(timeframe, &self.timeframe)
            );
        }
        let key = format!(
            "{id}\u{0}{symbol}\u{0}{timeframe}\u{0}{} {} {} {:?}",
            site.gaps && !call.bare,
            call.lookahead(),
            call.ignores_invalid(),
            depth
        );
        let limit = self.env.chart.limit;
        let mut seen = self.env.quota.borrow_mut();
        if !seen.contains(&key) {
            if seen.len() == limit {
                return Err(RunError::new(format!(
                    "The script executes too many unique request.*() function calls. Limit: {limit}."
                )));
            }
            seen.insert(key);
        }
        Ok(())
    }

    /// Runs what the site needs on the bars.
    fn values(&self, call: &SecurityCall<'_>, run: &Run<'_>) -> Result<Values, RunError> {
        let site = call.site;
        let program = match &site.plan {
            Plan::Columns(columns) => {
                let column = |c: &PriceColumn| match c {
                    PriceColumn::Price(series, back) => Column::Price(*series, *back),
                    PriceColumn::Symbol(field) => {
                        Column::Fixed(run.info.get(field).unwrap_or(Value::NA))
                    }
                };
                return Ok(Values::Columns {
                    bars: Rc::clone(&run.bars),
                    columns: columns.iter().map(column).collect(),
                    tuple: site.width.is_some(),
                });
            }
            Plan::Run(program) => &**program,
            Plan::Paths(paths) => {
                let path = call.path();
                paths
                    .iter()
                    .find(|(p, _)| **p == path[..])
                    .map(|(_, program)| &**program)
                    .ok_or_else(|| unsupported("request.security() on this call path"))?
            }
            Plan::Pending => return Err(unsupported("this request.security()")),
        };
        let (started, read) = (Instant::now(), self.env.provider.spent());
        let values = self.captured(program, site, run);
        if let Some(spent) = self.env.levels.get(self.depth) {
            let read = self.env.provider.spent() - read;
            spent.set(spent.get() + started.elapsed().saturating_sub(read));
        }
        values
    }

    /// What a program captures; where nothing reads it, only what is left to
    /// fail or to be read is run.
    fn captured(
        &self,
        program: &Program,
        site: &RequestSite,
        run: &Run<'_>,
    ) -> Result<Values, RunError> {
        if !site.unread {
            return self.run(program, site.width, run).map(Values::Captured);
        }
        if !program.main.stmts.is_empty() {
            self.run(program, None, run)?;
        }
        Ok(Values::Missing)
    }

    fn run(
        &self,
        program: &Program,
        width: Option<usize>,
        run: &Run<'_>,
    ) -> Result<Captured, RunError> {
        let env = self.env;
        let program = match &program.forming {
            Some(whole) if run.bars.is_forming() => whole,
            _ => program,
        };
        let syminfo = run
            .info
            .quotation(run.timeframe, env.chart.session.as_deref());
        if program.calendar
            && !run
                .bars
                .set_zone(calendar::zone(syminfo.timezone.as_deref().unwrap_or("UTC")))
        {
            return Err(unsupported("the calendar of this time zone"));
        }
        let values = env
            .environment(program, run.info, run.timeframe)
            .map_err(unsupported)?;
        let inner = Caller {
            env,
            ticker: run.ticker.to_string(),
            timeframe: run.timeframe.to_string(),
            info: Rc::clone(run.info),
            start: run.start,
            depth: self.depth + 1,
            source: run.source.clone(),
            own: OnceCell::new(),
            sites: RefCell::default(),
            tails: RefCell::default(),
            elapsed: Cell::default(),
        };
        let mut vm = Vm::new(program, Rc::clone(&run.bars)).with_requests(&inner);
        vm.state.syminfo = syminfo;
        vm.state.env = values;
        vm.state.clock = env.clock();
        vm.capture(width)
    }

    /// The values a call gets: opened before, or read and run now. `None`:
    /// a window without bars.
    fn entry(&self, call: &SecurityCall<'_>) -> Result<Option<Rc<Entry>>, RunError> {
        let index = call.index as usize;
        {
            let mut sites = self.sites.borrow_mut();
            if sites.len() <= index {
                sites.resize_with(index + 1, Site::default);
            }
            let site = &mut sites[index];
            if let Some(last) = site.opened.get(site.last).filter(|o| o.is(call)) {
                return Ok(last.entry.clone());
            }
            if let Some(i) = site.opened.iter().position(|o| o.is(call)) {
                site.last = i;
                return Ok(site.opened[i].entry.clone());
            }
        }
        let (Value::Str(symbol), Value::Str(timeframe)) = (call.symbol, call.timeframe) else {
            return Err(unsupported(
                "request.security() of a symbol or a timeframe that is na",
            ));
        };
        let started = Instant::now();
        let entry = self.open(call, symbol.as_str(), timeframe.as_str());
        self.elapsed.set(self.elapsed.get() + started.elapsed());
        let entry = entry?;
        let site = &mut self.sites.borrow_mut()[index];
        site.last = site.opened.len();
        site.opened.push(Opened {
            frame: call.frame,
            symbol: call.symbol.clone(),
            timeframe: call.timeframe.clone(),
            depth: depth_of(call.depth).map(f64::to_bits),
            bare: call.bare,
            entry: entry.clone(),
        });
        Ok(entry)
    }
}

impl Requests for Caller<'_> {
    fn security(&self, call: &SecurityCall<'_>) -> Result<Value, RunError> {
        let Some(entry) = self.entry(call)? else {
            return Ok(Value::NA);
        };
        let Some(index) = entry.place.index(call.state)? else {
            return Ok(Value::NA);
        };
        if index == 0 && entry.window.is_some() {
            // Another request may have asked for all of them since.
            let asked = Asked {
                ticker: &entry.ticker,
                timeframe: &entry.timeframe,
                window: None,
            };
            let limited = self.window(&asked, depth_of(call.depth))?.is_some();
            if limited && entry.place.outside_window(self.env, call.state)? {
                return Ok(Value::NA);
            }
        }
        Ok(entry.values.get(index))
    }

    fn calendar(&self, year: i64) -> Result<Rc<SessionYear>, RunError> {
        let started = Instant::now();
        let days = self.env.provider.calendar(year);
        self.elapsed.set(self.elapsed.get() + started.elapsed());
        days.map_err(|e| RunError::new(e.message))
    }

    fn elapsed(&self) -> Duration {
        self.elapsed.get()
    }
}

/// `stockFullSecurityHistory`: a request of days, weeks or months as traded
/// gets them from the first.
fn whole_history(frame: Timeframe) -> bool {
    matches!(frame.unit, "D" | "W" | "M")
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
