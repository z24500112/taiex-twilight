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
mod convert;
mod data;
mod footprint;
mod market;
mod periods;
mod place;
mod windows;

use std::cell::{Cell, OnceCell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Duration;

use pine_std::ticker;
use pine_std::timeframe::{self, Timeframe};
use pine_vm::calendar;
use pine_vm::instant::Instant;
use pine_vm::interp::MAIN;
use pine_vm::ir::{Intrabars, Plan, PriceColumn, Program, RequestSite};
use pine_vm::{
    BarData, Clock, DataCall, Failure, Flags, Requests, RunError, SecurityCall, SessionYear, State,
    SymInfo, Value, Vm,
};

pub use data::{Event, Events};
pub use footprint::{FootprintBar, FootprintRange};
pub use market::{ProviderError, Range, RequestProvider, SymbolInfo};
use place::{Column, Going, Place, Values, Within};
use windows::{Whose, Windows, MOST};

/// The chart a script runs on.
#[derive(Debug, Clone)]
pub struct Chart {
    /// `market.symbol`: what an empty symbol means.
    pub ticker: String,
    /// `syminfo.main_tickerid`.
    pub tickerid: Value,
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
    /// What the host sets of the run, for the script on other bars too.
    pub given: Rc<pine_vm::Given>,
    /// `Date.now()`.
    pub now: f64,
    /// `dynamic_requests = false` ([`Program::fixed_requests`]).
    pub fixed: bool,
    /// [`Program::data`].
    pub data: bool,
}

/// What the chart asks for with a request (`bindStaticRequests`), as written and
/// with its own symbol and timeframe for an empty text.
#[derive(Clone)]
struct Binding {
    raw: [String; 2],
    symbol: String,
    timeframe: String,
    currency: String,
}

/// A ticker, and what the rules of requests read off its text.
struct Ticker {
    text: String,
    /// The symbol and the price chart as the bundle takes them apart (`To`),
    /// `standard` being none.
    symbol: String,
    modifier: Option<String>,
    settings: ticker::Ticker,
    /// `taiwanTickerSymbol`: the stock, where it is of a Taiwan market.
    taiwan: Option<String>,
}

impl Ticker {
    fn of(text: &str) -> Result<Ticker, RunError> {
        let settings = ticker::parse(text)?;
        let (symbol, modifier) = ticker::symbol_and_chart(text)?;
        let upper = settings.symbol.to_uppercase();
        let upper = match upper.strip_prefix("TWSE_DLY:") {
            Some(code) => format!("TWSE:{code}"),
            None => upper,
        };
        let stock = upper.split(';').next().unwrap_or("");
        let listed = ["TWSE:", "TPEX:"]
            .iter()
            .any(|p| stock.strip_prefix(p).is_some_and(|code| !code.is_empty()));
        Ok(Ticker {
            text: text.to_string(),
            symbol,
            modifier: modifier.filter(|m| m != "standard"),
            taiwan: listed.then(|| stock.to_string()),
            settings,
        })
    }

    /// `stockSameDataset`, but for the timeframe: the same symbol and price
    /// chart, and where one has settings the same text.
    fn same(&self, other: &Ticker) -> bool {
        let plain = |t: &Ticker| !t.text.starts_with("={");
        self.symbol == other.symbol
            && self.modifier == other.modifier
            && (plain(self) && plain(other) || self.text == other.text)
    }

    /// `parseSeedTicker`: the source and the symbol of a `request.seed()`, and
    /// whether one that does not exist is empty.
    fn seed(&self) -> Result<Option<(&str, &str, bool)>, RunError> {
        let Some(seed) = self.text.strip_prefix(pine_syntax::SEED) else {
            return Ok(None);
        };
        match seed.split('~').collect::<Vec<_>>()[..] {
            [source, symbol, ignore] if !source.is_empty() && !symbol.is_empty() => {
                Ok(Some((source, symbol, ignore == "i")))
            }
            _ => Err(RunError::new("request.seed() 的來源或代號無效")),
        }
    }
}

/// The requests of one run.
pub struct RequestEnv<'a> {
    provider: &'a dyn RequestProvider,
    chart: Chart,
    tickers: RefCell<HashMap<String, Rc<Ticker>>>,
    /// The bars of the chart's run.
    bars: RefCell<Option<Rc<BarData>>>,
    datasets: RefCell<HashMap<DatasetKey, Rc<Dataset>>>,
    symbols: RefCell<HashMap<String, Rc<SymbolInfo>>>,
    /// `seedFeeds`: the series of `request.seed()`, by their ticker.
    seeds: RefCell<HashMap<String, Result<Rc<Dataset>, ProviderError>>>,
    /// `countUniqueRequests`.
    quota: RefCell<HashSet<String>>,
    windows: Windows,
    /// With `dynamic_requests = false`: by the written call and its call path.
    bindings: RefCell<HashMap<(u32, Vec<u32>), Binding>>,
    /// The years of the calendar the pass has met: the JavaScript engine reads
    /// them behind it and runs again. Rust does where the script asks for data
    /// (it may ask for some because a time was na), else it reads each at once.
    years: RefCell<Vec<i64>>,
    /// The datasets of `request.financial()` and its like.
    data: data::Store,
    /// The one `request.footprint()` of the pass: whose rows, and how.
    footprint: RefCell<Option<String>>,
    /// A request that another one makes counts in the limit.
    inner_counts: Cell<bool>,
    warnings: RefCell<Vec<Warning>>,
    /// Nothing is read: what cannot be is na, to see what else is asked for.
    probing: Cell<bool>,
    /// The chart goes on: the runs of its requests are kept.
    pub going: Cell<bool>,
    /// And is live.
    pub live: Cell<bool>,
    /// The datasets that were read, as they are now.
    current: RefCell<Vec<Rc<Dataset>>>,
    /// The datasets that have gone on since the chart last did, by what they were, and
    /// whether their last bar was replaced; `None`: nothing new.
    renewed: RefCell<Vec<Renewed>>,
    /// The missing symbols it has warned of.
    warned: RefCell<HashSet<(u32, u32, String, String)>>,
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
    ticker: Rc<Ticker>,
    timeframe: String,
    info: Rc<SymbolInfo>,
    /// `sDate`, `eDate`: from where and to where a request's bars were asked for.
    start: Option<f64>,
    end: Option<f64>,
    /// How many requests it is within.
    depth: usize,
    /// How many bars it was asked for at most (`context.limit`), the chart's by
    /// its declaration.
    limit: Option<f64>,
    merge: OnceCell<Option<data::Merge>>,
    /// The requests of data it has made, by their site.
    data: RefCell<Vec<Vec<data::Asked>>>,
    /// What `request.footprint()` read and made for its bars.
    footprints: RefCell<Option<footprint::Bars>>,
    /// Where its requests find bars before they are read.
    source: Option<Rc<Source>>,
    /// What the requests of its own bars get instead.
    own: OnceCell<Rc<Source>>,
    sites: RefCell<Vec<Site<'e>>>,
    /// How often this run has gone on (`dataVersion`).
    version: Cell<u32>,
    /// What the requests that the JavaScript engine keeps for the next pass gave
    /// of objects, and what these were made of then ([`Captured::digest`]).
    objects: RefCell<Vec<(Rc<Values<'e>>, u64)>>,
    /// `keep_given`: by site and what it opened.
    given: RefCell<Vec<Vec<Option<usize>>>>,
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
    bars: RefCell<Rc<BarData>>,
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
        convert::part(&self.bars.borrow(), range)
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

impl DatasetKey {
    fn of(asked: &Asked<'_>, range: &Range) -> DatasetKey {
        DatasetKey {
            ticker: asked.ticker.text.clone(),
            timeframe: asked.timeframe.to_string(),
            from: range.from.map(f64::to_bits),
            to: range.to.to_bits(),
            limit: range.limit,
        }
    }
}

/// A dataset, and what it is now.
struct Renewed {
    from: Rc<Dataset>,
    to: Option<(Rc<Dataset>, bool)>,
}

/// The bars of a ticker on a timeframe, shared by the sites that ask for
/// them.
struct Dataset {
    bars: Rc<BarData>,
    /// The times never go back.
    sorted: bool,
    ticker: Rc<Ticker>,
    info: Rc<SymbolInfo>,
    timeframe: String,
    frame: Timeframe,
    from: Option<f64>,
    to: f64,
    /// The exchange day or the end of the period of each bar
    /// (`createDailyLookahead`); `None` where a bar has no close time.
    keys: OnceCell<Option<Vec<i64>>>,
    /// Of a limited window: when the bar ahead of its first one closed
    /// (`stockFirstIntrabarOutsideWindow`).
    earlier: OnceCell<Option<f64>>,
    /// Not read.
    source: Option<Rc<Source>>,
    /// Of `request.seed()`: by when each bar and those before it were known.
    known: Option<Vec<f64>>,
}

/// What a site keeps: every call path and dataset it was asked for
/// (`context.cache`), the last one asked for first looked at.
#[derive(Default)]
struct Site<'e> {
    last: usize,
    opened: Vec<Opened<'e>>,
}

/// The calls of a site in one frame with the same arguments.
struct Opened<'e> {
    frame: u32,
    symbol: Value,
    timeframe: Value,
    /// The bits of `calc_bars_count`.
    depth: Option<u64>,
    currency: String,
    /// [`SecurityCall::bare`].
    bare: bool,
    flags: Flags,
    /// `None`: the window has no bars (§M2.2), na without a read.
    entry: Option<Rc<Entry<'e>>>,
    /// `_prevIdx`, shared by the calls of a frame that get the same dataset.
    given: Rc<Cell<Option<usize>>>,
}

impl Opened<'_> {
    fn is(&self, call: &SecurityCall<'_, '_>) -> bool {
        let same = |a: &Value, b: &Value| match (a, b) {
            (Value::Str(a), Value::Str(b)) => a.same(b) || a.as_str() == b.as_str(),
            _ => false,
        };
        self.frame == call.frame
            && self.bare == call.bare
            && self.flags == call.flags
            && self.depth == depth_of(call.depth).map(f64::to_bits)
            && call
                .currency
                .map_or(self.currency.is_empty(), |c| is_currency(c, &self.currency))
            && same(&self.symbol, call.symbol)
            && same(&self.timeframe, call.timeframe)
    }
}

/// `calc_bars_count` where it is a number (`typeof value === 'number'`, not
/// NaN).
fn depth_of(value: Option<&Value>) -> Option<f64> {
    value.and_then(Value::as_num).filter(|n| !n.is_nan())
}

/// `requestCurrency`: the currency an argument names, none for `NONE`.
fn currency_of(value: Option<&Value>) -> String {
    match value {
        Some(Value::Str(s)) => Some(s.as_str().to_uppercase())
            .filter(|c| c != "NONE")
            .unwrap_or_default(),
        _ => String::new(),
    }
}

/// The same currency as on the bar before, without a text of its own.
fn is_currency(value: &Value, known: &str) -> bool {
    match value {
        Value::Str(s) if s.as_str() == known => known != "NONE",
        value => currency_of(Some(value)) == known,
    }
}

/// What the symbol of a ticker in another currency is as traded; `shared`: its
/// bars are the same for whoever asks.
struct Traded {
    info: Rc<SymbolInfo>,
    shared: bool,
}

/// A site on one dataset.
struct Entry<'e> {
    /// The dataset as asked for, and the frame of the call (`MAIN`: every
    /// call path gets these values).
    ticker: String,
    timeframe: String,
    frame: u32,
    bare: bool,
    flags: Flags,
    /// The window the values were read with.
    window: Option<f64>,
    values: Rc<Values<'e>>,
    /// The caller's version they are of.
    version: u32,
    /// The bars of the values, `None` where it has none to line up.
    dataset: Option<Rc<Dataset>>,
    place: Place,
}

/// A read that failed, with its status.
fn failed(e: ProviderError) -> RunError {
    RunError::of(Failure {
        message: e.message,
        status: e.status,
        ..Failure::default()
    })
}

/// The time zone of a symbol.
pub fn zone_of(syminfo: &SymInfo) -> calendar::Zone {
    calendar::zone(syminfo.timezone.as_deref().unwrap_or("UTC"))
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
            tickers: RefCell::default(),
            bars: RefCell::default(),
            datasets: RefCell::default(),
            symbols: RefCell::default(),
            seeds: RefCell::default(),
            quota: RefCell::default(),
            bindings: RefCell::default(),
            years: RefCell::default(),
            data: Default::default(),
            footprint: RefCell::default(),
            inner_counts: Cell::default(),
            warnings: RefCell::default(),
            warned: RefCell::default(),
            probing: Cell::default(),
            going: Cell::default(),
            live: Cell::default(),
            current: RefCell::default(),
            renewed: RefCell::default(),
            levels: Default::default(),
        }
    }

    fn ticker(&self, text: &str) -> Result<Rc<Ticker>, RunError> {
        if let Some(known) = self.tickers.borrow().get(text) {
            return Ok(Rc::clone(known));
        }
        let ticker = Rc::new(Ticker::of(text)?);
        let mut tickers = self.tickers.borrow_mut();
        tickers.insert(text.to_string(), Rc::clone(&ticker));
        Ok(ticker)
    }

    /// The requests of the chart's run on these bars.
    pub fn chart(&self, bars: Rc<BarData>) -> Result<Caller<'_>, RunError> {
        let own = |k: &DatasetKey| self.is_chart(&k.ticker, &k.timeframe);
        self.datasets.borrow_mut().retain(|k, _| !own(k));
        *self.bars.borrow_mut() = Some(bars);
        self.bindings.borrow_mut().clear();
        self.warnings.borrow_mut().clear();
        self.warned.borrow_mut().clear();
        Ok(Caller {
            env: self,
            ticker: self.ticker(&self.chart.ticker)?,
            timeframe: self.chart.timeframe.clone(),
            info: Rc::clone(&self.chart.info),
            start: None,
            end: None,
            depth: 0,
            limit: Some(self.chart.declared).filter(|n| *n > 0.0),
            merge: OnceCell::new(),
            data: RefCell::default(),
            footprints: RefCell::default(),
            source: None,
            own: OnceCell::new(),
            sites: RefCell::default(),
            version: Cell::default(),
            objects: RefCell::default(),
            given: RefCell::default(),
            tails: RefCell::default(),
            elapsed: Cell::default(),
        })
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

    /// For a run that only shows what a script asks for (`provider` notes it and has
    /// nothing).
    pub fn probing(self) -> Self {
        self.probing.set(true);
        self
    }

    /// Whether a pass that has ended, with an error or without, has to run
    /// again: a request asked for more bars of a dataset than an earlier one of
    /// it got, and all of them share the widest window (§M2.2). What the pass
    /// gave counts for nothing then, its error included.
    ///
    /// So it does when the pass met data nobody had read, which is read now
    /// (§M16.1).
    ///
    /// The JavaScript engine keeps what most requests gave for the next pass,
    /// objects with what the chart has written into them.
    pub fn again(&self, caller: &Caller<'_>) -> Result<bool, RunError> {
        self.quota.borrow_mut().clear();
        self.inner_counts.set(false);
        self.footprint.take();
        let years = self.years.take();
        // The JavaScript engine had run again for what a try told ahead.
        let spared = self.data.spared.take() | self.windows.spared();
        if spared {
            self.data.passes.set(self.data.passes.get() + 1);
        }
        let wider = self.windows.again()?;
        let mut again = self.read_pending() || wider;
        if self.chart.data {
            for year in &years {
                let days = self.provider.calendar(*year);
                let days = days.map_err(|e| RunError::new(e.message))?;
                self.clock.years.borrow_mut().insert(*year, days);
                again = true;
            }
        }
        if again {
            self.data.passes.set(self.data.passes.get() + 1);
        }
        // A run that goes on asks later for what it has asked for so far.
        if again || !self.going.get() {
            self.data.start_over();
        }
        match again || spared || !years.is_empty() {
            true => caller.objects_kept().map(|()| again),
            false => Ok(false),
        }
    }

    /// What the datasets of the run will read when the chart goes on to these bars, as far
    /// as its requests ask for them again.
    pub fn tails(&self, chart: &BarData) -> Vec<(String, String, Range)> {
        let last = chart.bars.last().filter(|_| !self.live.get());
        let to = last.map_or(f64::INFINITY, |b| b.close_time);
        let tail = |d: &Rc<Dataset>| {
            let from = d.bars.bars.last().map(|b| b.time);
            let range = Range {
                from,
                to,
                limit: None,
            };
            (d.ticker.text.clone(), d.timeframe.clone(), range)
        };
        self.current.borrow().iter().map(tail).collect()
    }

    /// A chart that goes on is calculated from the start: with what its requests give now.
    pub fn start_over(&self) {
        self.quota.borrow_mut().clear();
        self.inner_counts.set(false);
        self.footprint.take();
        self.current.borrow_mut().clear();
        self.datasets.borrow_mut().clear();
        self.renewed.borrow_mut().clear();
        self.data.start_over();
    }

    /// The end of a try of the script ([`RequestEnv::probing`]): whether another one has
    /// wider windows.
    pub fn tried(&self) -> bool {
        self.quota.borrow_mut().clear();
        self.inner_counts.set(false);
        self.footprint.take();
        self.years.take();
        self.read_pending();
        self.data.start_over();
        let wider = self.windows.again().unwrap_or(false);
        if wider {
            self.datasets.borrow_mut().clear();
        }
        wider
    }

    /// Takes what a try of the script asked for: the first pass knows it.
    pub fn expect(&self, tried: &RequestEnv<'_>) {
        self.windows.expect(&tried.windows);
        *self.data.expected.borrow_mut() = tried.queries();
    }

    /// Whether an update of the chart asks for what nobody has read, or for more bars than
    /// there are: the script starts over then (`discover` of `web/src/pine-worker.ts`).
    pub fn wanting(&self) -> bool {
        let years = self.chart.data && !self.years.borrow().is_empty();
        years || self.data.wanting() || self.windows.wanting()
    }

    /// `countUniqueRequests`. `inner`: made on the bars of another request.
    fn count_once(&self, key: String, inner: bool) -> Result<(), RunError> {
        let limit = self.chart.limit;
        let mut seen = self.quota.borrow_mut();
        if !seen.contains(&key) {
            if seen.len() == limit {
                // In a pass after the first the JavaScript engine does not count
                // what a request asked for that it kept from the one before.
                let kept = self.data.passes.get() > 0 || !self.clock.years.borrow().is_empty();
                if kept && self.inner_counts.get() {
                    return Err(unsupported(
                        "the limit of requests in a script that runs again",
                    ));
                }
                return Err(RunError::new(format!(
                    "The script executes too many unique request.*() function calls. Limit: {limit}."
                )));
            }
            seen.insert(key);
        }
        if inner {
            self.inner_counts.set(true);
        }
        Ok(())
    }

    /// The values of the market a program reads, on a ticker (`session`: its
    /// own) and timeframe.
    pub fn environment(
        &self,
        program: &Program,
        info: &SymbolInfo,
        timeframe: &str,
        session: Option<&str>,
        visible: Option<(f64, f64)>,
        ticker: &str,
    ) -> Result<Vec<pine_vm::EnvValue>, String> {
        let own = self.ticker(ticker).map_err(|e| e.message.clone())?;
        let chart = &self.chart.ticker;
        let market = pine_std::environment::Market {
            symbol: &|field| info.get(field),
            timeframe,
            main_timeframe: &self.chart.timeframe,
            main_tickerid: self.chart.tickerid.clone(),
            session: session.or(self.chart.session.as_deref()),
            light: self.chart.light,
            visible,
            taiwan: own.taiwan.is_some()
                && !own.settings.chart.price_spans()
                && info.text("timezone") == Some("Asia/Taipei"),
            style: chart.split_once(';').map_or("", |(_, style)| style),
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
        let (ticker, timeframe) = (&*asked.ticker.text, asked.timeframe);
        let key = DatasetKey::of(asked, &range);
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
        let fetched = own.is_none();
        let read = match own {
            Some(bars) => Ok(bars),
            None => self.provider.bars(ticker, timeframe, &range),
        };
        let bars = match read {
            Ok(bars) => bars,
            Err(mut e) => {
                if e.status == Some(404) {
                    let nested =
                        ticker.starts_with("={") && asked.ticker.settings.symbol.starts_with("={");
                    let what = match nested {
                        true => "Symbol resolve error",
                        false => "Invalid symbol",
                    };
                    e.message = format!("{what}: {ticker}");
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
                    let info = match asked.ticker.settings.chart {
                        ticker::Chart::Standard => info,
                        _ => {
                            let own = ticker::of_price_chart(ticker)?;
                            Rc::new(info.with("tickerid", Value::str(&own)))
                        }
                    };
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
            ticker: Rc::clone(&asked.ticker),
            info,
            timeframe: timeframe.to_string(),
            frame,
            from: range.from,
            to: range.to,
            keys: OnceCell::new(),
            earlier: OnceCell::new(),
            source: source.clone(),
            known: None,
        });
        if fetched && self.going.get() {
            self.current.borrow_mut().push(Rc::clone(&dataset));
        }
        datasets.borrow_mut().insert(key, Rc::clone(&dataset));
        Ok(Ok(dataset))
    }
}

impl RequestEnv<'_> {
    /// What there is of a dataset by now: `None`, it cannot be read.
    fn read_on(
        &self,
        source: &Option<Rc<Source>>,
        ticker: &str,
        timeframe: &str,
        range: &Range,
    ) -> Option<Rc<BarData>> {
        match (source, &*self.bars.borrow()) {
            (Some(source), _) => Some(source.part(range)),
            (None, Some(chart)) if self.is_chart(ticker, timeframe) => {
                Some(convert::part(chart, range))
            }
            _ => self.provider.bars(ticker, timeframe, range).ok(),
        }
    }

    /// The details of a symbol that were read.
    fn symbol_known(&self, ticker: &str) -> Option<Rc<SymbolInfo>> {
        match ticker == self.chart.ticker {
            true => Some(Rc::clone(&self.chart.info)),
            false => self.symbols.borrow().get(ticker).cloned(),
        }
    }
}

/// What the chart's run warns of (`context.warn`).
#[derive(Debug, Clone)]
pub struct Warning {
    pub message: String,
    pub method: &'static str,
    pub bar: usize,
}

impl<'e> Caller<'e> {
    /// `ignore_invalid_symbol`: once for each request and way to it.
    fn warn_of_symbol(&self, call: &SecurityCall<'_, 'e>, entry: &Entry<'e>, why: &str) {
        let key = (
            call.index,
            call.frame,
            entry.ticker.clone(),
            entry.timeframe.clone(),
        );
        if self.depth == 0 && self.env.warned.borrow_mut().insert(key) {
            let text = format!(
                "request.security({}, {}) returns na: {why}",
                entry.ticker, entry.timeframe
            );
            self.warn(call.state, "request.security", text);
        }
    }

    /// Only the chart's own warnings are shown.
    fn warn(&self, state: &State, method: &'static str, message: String) {
        if self.depth == 0 {
            self.env.warnings.borrow_mut().push(Warning {
                message,
                method,
                bar: state.idx,
            });
        }
    }
}

impl RequestEnv<'_> {
    /// The warnings of the pass that ended.
    pub fn warnings(&self) -> Vec<Warning> {
        self.warnings.borrow().clone()
    }

    /// The days of a `request.seed()`, all of them whatever is asked for.
    fn seed(
        &self,
        asked: &Asked<'_>,
        frame: Timeframe,
        range: Range,
        (source, symbol, ignore): (&str, &str, bool),
    ) -> Result<Rc<Dataset>, RunError> {
        if let Some(known) = self.seeds.borrow().get(&asked.ticker.text) {
            return known.clone().map_err(failed);
        }
        let (bars, mut known) = match self.provider.seed(source, symbol) {
            Err(e) if ignore && e.status == Some(404) => Default::default(),
            Err(e) => {
                // Not asked for again when the script runs again.
                let mut seeds = self.seeds.borrow_mut();
                seeds.insert(asked.ticker.text.clone(), Err(e.clone()));
                return Err(failed(e));
            }
            Ok(read) => read,
        };
        if known.iter().any(|t| !t.is_finite()) {
            return Err(RunError::new("Pine Seeds 資料缺少可取得時間"));
        }
        let mut latest = f64::NEG_INFINITY;
        for t in &mut known {
            latest = latest.max(*t);
            *t = latest;
        }
        let text = |field: &str, value: &str| (field.to_string(), Value::str(value));
        let fields = [
            text("ticker", symbol),
            text("tickerid", &asked.ticker.text),
            text("prefix", source),
            text("timezone", "Etc/UTC"),
            text("session", "24x7"),
            text("type", "economic"),
        ];
        let dataset = Rc::new(Dataset {
            sorted: align::sorted(&bars),
            bars: Rc::new(bars),
            ticker: Rc::clone(&asked.ticker),
            info: Rc::new(SymbolInfo {
                fields: fields.into_iter().collect(),
            }),
            timeframe: asked.timeframe.to_string(),
            frame,
            from: range.from,
            to: range.to,
            keys: OnceCell::new(),
            earlier: OnceCell::new(),
            source: None,
            known: Some(known),
        });
        let mut seeds = self.seeds.borrow_mut();
        seeds.insert(asked.ticker.text.clone(), Ok(Rc::clone(&dataset)));
        Ok(dataset)
    }
}

/// The bars a slice runs on, and whose they are.
struct Run<'r> {
    /// `context.limit`.
    limit: Option<f64>,
    bars: Rc<BarData>,
    ticker: &'r Rc<Ticker>,
    info: &'r Rc<SymbolInfo>,
    timeframe: &'r str,
    start: Option<f64>,
    end: Option<f64>,
    source: Option<Rc<Source>>,
}

/// The bars the values of a request are of.
enum Basis {
    /// The caller's own, but for the first few.
    Own {
        ahead: usize,
    },
    Read(Rc<Dataset>),
}

/// The arguments of a call, an empty one replaced by the caller's.
struct Asked<'r> {
    ticker: Rc<Ticker>,
    timeframe: &'r str,
    /// `calc_bars_count`, or what the declaration's comes to, the widest of
    /// the requests of the dataset so far.
    window: Option<f64>,
}

impl<'e> Caller<'e> {
    /// Refuses a pass that wrote into the objects of a request (`Held`) and that
    /// the JavaScript engine does not end with.
    pub fn objects_kept(&self) -> Result<(), RunError> {
        let objects = self.objects.borrow();
        let written = |(values, before): &(Rc<Values<'e>>, u64)| match &**values {
            Values::Captured(c) => c.digest() != *before,
            Values::Going(g) => g.borrow().vm.captured().digest() != *before,
            _ => false,
        };
        match objects.iter().any(written) {
            true => Err(unsupported(
                "writing into the objects of a request in a script that runs again",
            )),
            false => Ok(()),
        }
    }

    /// On the bars of a request.
    fn nested(&self) -> bool {
        self.depth > 0
    }

    /// With `dynamic_requests = false`: the chart's request, which may not
    /// change, or on other bars what the chart asked for with the same call.
    fn binding(
        &self,
        call: &SecurityCall<'_, 'e>,
        symbol: &str,
        timeframe: &str,
    ) -> Result<Binding, RunError> {
        let or = |given: &str, own: &str| match given.is_empty() {
            true => own.to_string(),
            false => given.to_string(),
        };
        let own = Binding {
            raw: [symbol.to_string(), timeframe.to_string()],
            symbol: or(symbol, &self.ticker.text),
            timeframe: or(timeframe, &self.timeframe),
            currency: currency_of(call.currency),
        };
        if !self.env.chart.fixed {
            return Ok(own);
        }
        let key = (call.site.id, call.path());
        let mut bindings = self.env.bindings.borrow_mut();
        let known = bindings.get(&key);
        if self.nested() {
            return known.cloned().ok_or_else(|| {
                unsupported("a request the chart has not made, with dynamic_requests = false")
            });
        }
        let changed = |b: &Binding| {
            b.symbol != own.symbol || b.timeframe != own.timeframe || b.currency != own.currency
        };
        if known.is_some_and(changed) {
            return Err(RunError::new(
                "關閉 dynamic_requests 時，資料請求的商品、週期與幣別須為固定值",
            ));
        }
        bindings.insert(key, own.clone());
        Ok(own)
    }

    /// The first call of a site with these arguments: what it needs is
    /// checked, read and run.
    fn open(
        &self,
        call: &SecurityCall<'_, 'e>,
        symbol: &str,
        timeframe: &str,
    ) -> Result<Option<Rc<Entry<'e>>>, RunError> {
        let binding = self.binding(call, symbol, timeframe)?;
        let (symbol, timeframe) = match self.env.chart.fixed && self.nested() {
            true => (&*binding.symbol, &*binding.timeframe),
            false => (symbol, timeframe),
        };
        // `validateRequestTimeframes`: the ticker's settings, then the timeframe.
        let ticker = match symbol.is_empty() {
            true => Rc::clone(&self.ticker),
            false => self.env.ticker(symbol)?,
        };
        if !timeframe.is_empty() && timeframe::parse(timeframe).is_none() {
            return Err(RunError::new(format!("Pine 週期語法無效：{timeframe}")));
        }
        if let Some(name) = call.flags.wrong {
            return Err(RunError::new(format!(
                "request.security() 的 {name} 必須使用 barmerge.{name}_on 或 barmerge.{name}_off"
            )));
        }
        // One left out stays so where the chart's symbol is taken.
        let currency = match call.currency {
            Some(_) => &*binding.currency,
            None => "",
        };
        let ticker = match currency {
            "" => ticker,
            currency => self
                .env
                .ticker(&ticker::in_currency(&ticker.text, Some(currency))?)?,
        };
        let depth = depth_of(call.depth);
        let mut asked = Asked {
            ticker,
            timeframe: if timeframe.is_empty() {
                &self.timeframe
            } else {
                timeframe
            },
            window: None,
        };
        let lower = call.site.intrabars.is_some();
        asked.window = self.window(&asked, depth, call.site)?;
        if lower {
            let length = |tf: &str| timeframe::runtime(tf).and_then(periods::seconds);
            let (requested, own) = (length(asked.timeframe), length(&self.timeframe));
            if requested.zip(own).is_some_and(|(r, o)| r > o) {
                if call.flags.ignore_timeframe {
                    return Ok(Some(Rc::new(Entry {
                        ticker: asked.ticker.text.clone(),
                        timeframe: asked.timeframe.to_string(),
                        frame: call.frame,
                        bare: call.bare,
                        flags: call.flags,
                        window: asked.window,
                        values: Rc::new(Values::Missing(None)),
                        version: self.version.get(),
                        dataset: None,
                        place: Place::Same { ahead: 0 },
                    })));
                }
                return Err(RunError::new(format!(
                    "Timeframe {} is not lower than or equal to chart timeframe {}",
                    asked.timeframe, self.timeframe
                )));
            }
        }
        self.count(call, &binding.raw[0], &binding.raw[1], currency, depth)?;
        if asked.window == Some(0.0) {
            // `installSeedMerge` looks at the name behind the request.
            asked.ticker.seed()?;
            return Ok(None);
        }
        // Only a program made for a call path gives another value there.
        let paths = |p: &Plan| matches!(p, Plan::Paths(_));
        let by_path = paths(&call.site.plan) || call.site.limited.as_ref().is_some_and(paths);
        let frame = if by_path { call.frame } else { MAIN };
        let known = self.sites.borrow().get(call.index as usize).and_then(|s| {
            let same = |e: &&Rc<Entry>| {
                e.frame == frame
                    && e.bare == call.bare
                    && e.ticker == asked.ticker.text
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
            if entry.flags == call.flags {
                return Ok(Some(entry));
            }
            // The same values, lined up in another way.
            let place = match (&entry.dataset, &entry.place) {
                (Some(dataset), _) => self.lined_up(call, dataset)?,
                (None, Place::Same { ahead }) => Place::Same { ahead: *ahead },
                _ => unreachable!("lined up without a dataset"),
            };
            return Ok(Some(Rc::new(Entry {
                ticker: entry.ticker.clone(),
                timeframe: entry.timeframe.clone(),
                frame,
                bare: call.bare,
                flags: call.flags,
                window: entry.window,
                values: Rc::clone(&entry.values),
                version: entry.version,
                dataset: entry.dataset.clone(),
                place,
            })));
        }
        // `error.status`: of the request's own symbol, or of one that its bars
        // ask for.
        let (values, basis) = match self.run_on(call, &asked) {
            Err(e)
                if (call.flags.ignore_symbol || self.env.probing.get())
                    && e.status == Some(404) =>
            {
                let missing = Values::Missing(Some(Rc::from(e.message.as_str())));
                (missing, Basis::Own { ahead: 0 })
            }
            result => result?,
        };
        let place = match &basis {
            Basis::Own { ahead } => Place::Same { ahead: *ahead },
            Basis::Read(dataset) => self.lined_up(call, dataset)?,
        };
        let values = Rc::new(values);
        if call.site.objects.is_some() {
            let frame = timeframe::runtime(asked.timeframe).expect("checked by `run_on`");
            let digest = match &*values {
                Values::Captured(c) => Some(c.digest()),
                Values::Going(g) => Some(g.borrow().vm.captured().digest()),
                _ => None,
            };
            if let Some(digest) = digest.filter(|_| self.keeps(call, &asked, frame)) {
                let mut objects = self.objects.borrow_mut();
                objects.push((Rc::clone(&values), digest));
            }
        }
        Ok(Some(Rc::new(Entry {
            ticker: asked.ticker.text.clone(),
            timeframe: asked.timeframe.to_string(),
            frame,
            bare: call.bare,
            flags: call.flags,
            window: asked.window,
            values,
            version: self.version.get(),
            dataset: match basis {
                Basis::Own { .. } => None,
                Basis::Read(dataset) => Some(dataset),
            },
            place,
        })))
    }

    /// How the caller's bars find those of a dataset.
    fn lined_up(
        &self,
        call: &SecurityCall<'_, 'e>,
        dataset: &Rc<Dataset>,
    ) -> Result<Place, RunError> {
        let own = timeframe::runtime(&self.timeframe).expect("checked by `run_on`");
        let shorter = periods::seconds(own) > periods::seconds(dataset.frame);
        match call.site.intrabars {
            None if dataset.known.is_some() => Ok(Place::Known(Rc::clone(dataset))),
            Some(_) => Ok(Place::Within(Within::new(dataset, own, shorter))),
            None => self.place(call, dataset, own, shorter),
        }
    }

    /// Reads what a request asks for and runs what it needs on it.
    fn run_on(
        &self,
        call: &SecurityCall<'_, 'e>,
        asked: &Asked<'_>,
    ) -> Result<(Values<'e>, Basis), RunError> {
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
        let lower = site.intrabars.is_some();
        let same = match lower {
            true => self.own_ticker(&asked.ticker),
            false => asked.ticker.same(&self.ticker),
        };
        if frame == own && same {
            // The same dataset (§M1.3 step 6): the caller's bars again, all of
            // them or the last few (`chartRequestSource`).
            let bars = self.tail(&call.state.bars, asked.window);
            let ahead = call.state.bars.len() - bars.len();
            let run = Run {
                limit: asked.window,
                bars,
                ticker: &self.ticker,
                info: &self.info,
                timeframe: &self.timeframe,
                start: None,
                end: None,
                source: Some(Rc::clone(self.own.get_or_init(|| {
                    Rc::new(Source {
                        ticker: self.ticker.text.clone(),
                        timeframe: self.timeframe.clone(),
                        bars: RefCell::new(Rc::clone(&call.state.bars)),
                        beyond: self.source.clone(),
                        parts: RefCell::default(),
                    })
                }))),
            };
            let values = match (&site.direct, asked.window) {
                (Some(program), None) => self.captured(program, site, &run)?,
                (_, Some(_)) => self.values(call, &run, site.limited.as_ref())?,
                _ => self.values(call, &run, None)?,
            };
            return Ok((values, Basis::Own { ahead }));
        }
        // `stockPriceSource`.
        if ticker::invalid_nested_heikin_ashi(&asked.ticker.text) {
            return Err(RunError::new(ticker::NESTED_HEIKIN_ASHI));
        }
        let shorter = length > requested;
        let range = match lower {
            true => self.intrabar_range(call.state, asked, shorter)?,
            false => self.range(call.state, asked, frame, requested)?,
        };
        let dataset = self.read(call.state, asked, frame, range)?;
        let run = Run {
            limit: range.limit.map(f64::from),
            bars: Rc::clone(&dataset.bars),
            ticker: &dataset.ticker,
            info: &dataset.info,
            timeframe: &dataset.timeframe,
            start: dataset.from,
            end: Some(dataset.to),
            source: self.source.clone(),
        };
        let values = self.values(call, &run, None)?;
        Ok((values, Basis::Read(dataset)))
    }

    /// The bars of a ticker, in its currency.
    fn read(
        &self,
        state: &State,
        asked: &Asked<'_>,
        frame: Timeframe,
        range: Range,
    ) -> Result<Rc<Dataset>, RunError> {
        let env = self.env;
        if let Some(seed) = asked.ticker.seed()? {
            return self.env.seed(asked, frame, range, seed);
        }
        if asked.ticker.settings.currency.is_none() {
            return env
                .dataset(asked, frame, range, &self.source)?
                .map_err(failed);
        }
        let key = DatasetKey::of(asked, &range);
        if let Some(known) = env.datasets.borrow().get(&key) {
            return Ok(Rc::clone(known));
        }
        let (bars, traded) =
            self.quoted(state, &asked.ticker, asked.timeframe, frame, range, false)?;
        let Traded { info, shared } = traded;
        let text = &asked.ticker.text;
        let currency = asked.ticker.settings.currency.as_deref();
        let mut info = convert::symbol(&info, text, currency.unwrap_or(""));
        if asked.ticker.settings.chart != ticker::Chart::Standard {
            info = info.with("tickerid", Value::str(&ticker::of_price_chart(text)?));
        }
        let dataset = Rc::new(Dataset {
            sorted: align::sorted(&bars),
            bars,
            ticker: Rc::clone(&asked.ticker),
            info: Rc::new(info),
            timeframe: asked.timeframe.to_string(),
            frame,
            from: range.from,
            to: range.to,
            keys: OnceCell::new(),
            earlier: OnceCell::new(),
            source: None,
            known: None,
        });
        if shared {
            env.datasets.borrow_mut().insert(key, Rc::clone(&dataset));
        }
        Ok(dataset)
    }

    /// `stockPriceSource`: the prices of a ticker in the currency it names, and
    /// what the symbol is as traded. `on`: those that come behind a dataset, which are
    /// not kept.
    fn quoted(
        &self,
        state: &State,
        ticker: &Ticker,
        timeframe: &str,
        frame: Timeframe,
        range: Range,
        on: bool,
    ) -> Result<(Rc<BarData>, Traded), RunError> {
        let env = self.env;
        let traded = env.ticker(&ticker::in_currency(&ticker.text, None)?)?;
        let own = timeframe::runtime(&self.timeframe);
        let read = |timeframe: &str, frame: Timeframe, range: Range| {
            if traded.text == self.ticker.text && Some(frame) == own {
                let traded = Traded {
                    info: Rc::clone(&self.info),
                    shared: false,
                };
                return Ok((convert::part(&state.bars, &range), traded));
            }
            let info = env.symbol_known(&traded.text).filter(|_| on);
            if let Some(info) = info {
                let source = Source::find(&self.source, &traded.text, timeframe);
                let bars = env.read_on(&source, &traded.text, timeframe, &range);
                let bars = bars.ok_or_else(|| RunError::new("nothing new"))?;
                return Ok((
                    bars,
                    Traded {
                        info,
                        shared: false,
                    },
                ));
            }
            let asked = Asked {
                ticker: Rc::clone(&traded),
                timeframe,
                window: None,
            };
            let dataset = env.dataset(&asked, frame, range, &self.source)?;
            let dataset = dataset.map_err(failed)?;
            let traded = Traded {
                info: Rc::clone(&dataset.info),
                shared: dataset.source.is_none() && !env.is_chart(&traded.text, timeframe),
            };
            Ok((Rc::clone(&dataset.bars), traded))
        };
        let (bars, traded) = read(timeframe, frame, range)?;
        let (Some(first), Some(last)) = (bars.bars.first(), bars.bars.last()) else {
            return Ok((bars, traded));
        };
        let base = traded.info.text("currency").unwrap_or("").to_string();
        if base.is_empty() {
            return Err(RunError::new(format!(
                "Pine 的商品來源缺少計價幣別：{}",
                ticker::in_currency(&ticker.text, None)?
            )));
        }
        let currency = ticker.settings.currency.as_deref().unwrap_or("");
        if base == currency {
            return Ok((bars, traded));
        }
        let rates = env.rates(&base, currency)?;
        let days = match convert::of_days(frame) {
            false => None,
            true => {
                if last.close_time.is_nan() {
                    return Err(unsupported("a bar without its close in another currency"));
                }
                let range = Range {
                    from: Some(first.time),
                    // Of a dataset that goes on nobody says where it ends.
                    to: match on {
                        true => last.close_time,
                        false => range.to.min(last.close_time),
                    },
                    limit: None,
                };
                let day = timeframe::runtime("1D").expect("a day");
                Some(read("1D", day, range)?.0)
            }
        };
        let bars = Rc::new(convert::bars(&bars, days.as_deref(), &rates));
        Ok((bars, traded))
    }

    /// `reusable` of `pine-request-reuse.ts`, but for whether the operand can
    /// tell which bar is the last.
    fn keeps(&self, call: &SecurityCall<'_, 'e>, asked: &Asked<'_>, frame: Timeframe) -> bool {
        !self.nested()
            && call.site.intrabars.is_none()
            && !call.flags.lookahead
            && asked.window.is_none()
            && !whole_history(&asked.ticker, frame)
    }

    /// `stockRequestDepth`: how many bars the request may have.
    fn window(
        &self,
        asked: &Asked<'_>,
        depth: Option<f64>,
        site: &RequestSite,
    ) -> Result<Option<f64>, RunError> {
        let lower = site.intrabars.is_some();
        let own = self.own_ticker(&asked.ticker)
            && timeframe::runtime(asked.timeframe) == timeframe::runtime(&self.timeframe);
        let whose = match (own, self.nested()) {
            (false, _) => Whose::Shared,
            (true, false) => Whose::Chart,
            // One in a function of a library reads the chart's own there too.
            (true, true) if site.imported => match !lower && self.on_chart() {
                true => Whose::Chart,
                false => Whose::Shared,
            },
            (true, true) => Whose::Own,
        };
        let windows = &self.env.windows;
        windows.depth(&asked.ticker.text, asked.timeframe, depth, lower, whose)
    }

    /// Whether the caller's bars are of the chart's ticker and timeframe.
    fn on_chart(&self) -> bool {
        self.ticker.text == self.env.chart.ticker
            && timeframe::runtime(&self.timeframe) == timeframe::runtime(&self.env.chart.timeframe)
    }

    /// The caller's ticker as it is written; `…;standard` is the plain one's.
    fn own_ticker(&self, ticker: &Ticker) -> bool {
        let standard = || ticker.text.strip_suffix(";standard") == Some(&self.ticker.text);
        ticker.text == self.ticker.text || self.ticker.modifier.is_none() && standard()
    }

    /// The last bars of this run.
    fn tail(&self, bars: &Rc<BarData>, window: Option<f64>) -> Rc<BarData> {
        let count = window.map_or(usize::MAX, |n| n as usize);
        if count >= bars.len() {
            return Rc::clone(bars);
        }
        let mut tails = self.tails.borrow_mut();
        let tail = tails
            .entry(count)
            .or_insert_with(|| Rc::new(bars.part(bars.len() - count, bars.len())));
        Rc::clone(tail)
    }

    /// The bars a request asks for (§M2.1): those of days, weeks and months as
    /// traded from their first; the rest from 30 days (or two of its bars)
    /// before the caller's; with a window its last ones.
    fn range(
        &self,
        state: &State,
        asked: &Asked<'_>,
        frame: Timeframe,
        seconds: f64,
    ) -> Result<Range, RunError> {
        let bars = &state.bars.bars;
        let (Some(first), Some(last)) = (bars.first(), bars.last()) else {
            return Err(unsupported("a request without bars on the chart"));
        };
        let start = self.start.unwrap_or(first.time);
        let full = asked.window.is_some() || whole_history(&asked.ticker, frame);
        Ok(Range {
            from: (!full && start != 0.0)
                .then(|| start - f64::max(2_592_000_000.0, 2.0 * seconds * 1000.0)),
            to: self.end_of(last),
            limit: asked.window.map(|n| n as u32),
        })
    }

    /// The bars `request.security_lower_tf()` asks for: the last 100,000 that are
    /// `shorter` than the caller's, or those of a price chart; others from the
    /// caller's first.
    fn intrabar_range(
        &self,
        state: &State,
        asked: &Asked<'_>,
        shorter: bool,
    ) -> Result<Range, RunError> {
        let bars = &state.bars.bars;
        let (Some(first), Some(last)) = (bars.first(), bars.last()) else {
            return Err(unsupported("a request without bars on the chart"));
        };
        let limited = shorter || asked.ticker.settings.chart.price_spans();
        let window = asked.window.or(limited.then_some(MOST));
        let start = self.start.filter(|s| *s != 0.0).unwrap_or(first.time);
        Ok(Range {
            from: window.is_none().then_some(start),
            to: self.end_of(last),
            limit: window.map(|n| n as u32),
        })
    }

    /// `stockRequestedEnd`: a bar of a price chart that is still forming has no
    /// close time.
    fn end_of(&self, last: &pine_vm::Bar) -> f64 {
        let given = |t: &f64| !t.is_nan() && *t != 0.0;
        Some(last.close_time)
            .filter(given)
            .or(self.end.filter(given))
            .unwrap_or(self.env.clock.now.get())
    }

    /// `stockCountPriceRequest`: the distinct requests of a run, counted by
    /// what the script writes, a site in a function once per call path; made
    /// on requested bars they are counted apart from the chart's, with the
    /// symbol and the timeframe an empty argument stands for there (§M5.4);
    /// with `dynamic_requests = false` they are the chart's.
    fn count(
        &self,
        call: &SecurityCall<'_, 'e>,
        symbol: &str,
        timeframe: &str,
        currency: &str,
        depth: Option<f64>,
    ) -> Result<(), RunError> {
        let site = call.site;
        let mut id = match &site.quota {
            Some(shape) => shape.to_string(),
            None => format!("p{} {:?}", site.id, call.path()),
        };
        if self.nested() && !self.env.chart.fixed {
            let stands_for = |given: &str, own: &str| match given.is_empty() {
                true => own.to_string(),
                false => String::new(),
            };
            id = format!(
                "[{id}\u{0}{}\u{0}{}]",
                stands_for(symbol, &self.ticker.text),
                stands_for(timeframe, &self.timeframe)
            );
        }
        let key = format!(
            "{} {id}\u{0}{symbol}\u{0}{timeframe}\u{0}{currency} {} {} {} {} {:?}",
            site.intrabars.is_some(),
            call.flags.ignore_timeframe,
            call.flags.gaps,
            call.flags.lookahead,
            call.flags.ignore_symbol,
            depth
        );
        self.env.count_once(key, self.nested())
    }

    /// Runs what the site needs on the bars; `plan`: something else than its
    /// own.
    fn values(
        &self,
        call: &SecurityCall<'_, 'e>,
        run: &Run<'_>,
        plan: Option<&'e Plan>,
    ) -> Result<Values<'e>, RunError> {
        let site = call.site;
        let program = match plan.unwrap_or(&site.plan) {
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
        program: &'e Program,
        site: &RequestSite,
        run: &Run<'_>,
    ) -> Result<Values<'e>, RunError> {
        if site.unread && program.main.stmts.is_empty() {
            return Ok(Values::Missing(None));
        }
        let width = site.width.filter(|_| !site.unread);
        let mut vm = self.set_up(program, run)?;
        if self.env.going.get() {
            vm.begin_capture(width)?;
            return Ok(Values::Going(Rc::new(RefCell::new(Going {
                vm,
                version: self.version.get(),
                now: self.now(),
            }))));
        }
        let values = vm.capture(width)?;
        Ok(match site.unread {
            true => Values::Missing(None),
            false => Values::Captured(values),
        })
    }

    /// A run of a program on requested bars.
    fn set_up(&self, program: &'e Program, run: &Run<'_>) -> Result<Vm<'e>, RunError> {
        let env = self.env;
        let program = match &program.forming {
            Some(whole) if run.bars.is_forming() => whole,
            _ => program,
        };
        let session = run.ticker.settings.session.as_deref();
        let session = session.or(env.chart.session.as_deref());
        let syminfo = run.info.quotation(run.timeframe, session);
        if program.calendar && !run.bars.set_zone(zone_of(&syminfo)) {
            return Err(unsupported("the calendar of this time zone"));
        }
        let values = env
            .environment(
                program,
                run.info,
                run.timeframe,
                session,
                None,
                &run.ticker.text,
            )
            .map_err(unsupported)?;
        let inner = Rc::new(Caller {
            env,
            ticker: Rc::clone(run.ticker),
            timeframe: run.timeframe.to_string(),
            info: Rc::clone(run.info),
            start: run.start,
            end: run.end,
            depth: self.depth + 1,
            limit: run.limit,
            merge: OnceCell::new(),
            data: RefCell::default(),
            footprints: RefCell::default(),
            source: run.source.clone(),
            own: OnceCell::new(),
            sites: RefCell::default(),
            version: Cell::default(),
            objects: RefCell::default(),
            given: RefCell::default(),
            tails: RefCell::default(),
            elapsed: Cell::default(),
        });
        let syminfo = inner.quoted_as(syminfo);
        let mut vm = Vm::new(program, Rc::clone(&run.bars)).with_requests(inner);
        vm.state.syminfo = syminfo;
        vm.state.env = values;
        vm.state.given = Rc::clone(&env.chart.given);
        vm.state.clock = env.clock();
        Ok(vm)
    }

    /// Up to when a chart that goes on has data: a replayed one to its end.
    fn now(&self) -> f64 {
        let chart = self.env.bars.borrow();
        let last = chart.as_ref().and_then(|c| c.bars.last());
        let last = last.filter(|_| !self.env.live.get());
        last.map_or(f64::INFINITY, |b| self.end_of(b))
    }

    /// A dataset as it is now (`updateTail`), and whether its last bar was replaced;
    /// `None`: nothing new.
    fn renewed(
        &self,
        state: &State,
        d: &Rc<Dataset>,
    ) -> Result<Option<(Rc<Dataset>, bool)>, RunError> {
        let env = self.env;
        let known = |r: &&Renewed| Rc::ptr_eq(&r.from, d);
        if let Some(known) = env.renewed.borrow().iter().find(known) {
            return Ok(known.to.clone());
        }
        // All the days of a seed were read at once.
        if d.known.is_some() {
            return Ok(None);
        }
        let from = d.bars.bars.last().map(|b| b.time);
        let range = Range {
            from,
            to: self.now(),
            limit: None,
        };
        // `_updateMarketData` goes on without what cannot be read.
        let read = match d.ticker.settings.currency {
            None => env.read_on(&d.source, &d.ticker.text, &d.timeframe, &range),
            Some(_) => match self.quoted(state, &d.ticker, &d.timeframe, d.frame, range, true) {
                Err(e) if e.message.starts_with("not supported yet") => return Err(e),
                read => read.ok().map(|(bars, _)| bars),
            },
        };
        let change = read.and_then(|next| d.bars.change(&next).map(|r| (next, r)));
        let to = change.map(|(next, replaced)| {
            let bars = Rc::new(d.bars.followed_by(&next, replaced));
            let dataset = Dataset {
                sorted: d.sorted && align::sorted(&next),
                bars,
                ticker: Rc::clone(&d.ticker),
                info: Rc::clone(&d.info),
                timeframe: d.timeframe.clone(),
                frame: d.frame,
                from: d.from,
                to: d.to,
                keys: OnceCell::new(),
                earlier: d.earlier.clone(),
                source: d.source.clone(),
                known: None,
            };
            let dataset = Rc::new(dataset);
            let mut current = env.current.borrow_mut();
            if let Some(own) = current.iter_mut().find(|own| Rc::ptr_eq(own, d)) {
                *own = Rc::clone(&dataset);
            }
            (dataset, replaced)
        });
        env.renewed.borrow_mut().push(Renewed {
            from: Rc::clone(d),
            to: to.clone(),
        });
        Ok(to)
    }

    /// What a site has once the caller's bars have gone on.
    fn gone_on(
        &self,
        call: &SecurityCall<'_, 'e>,
        entry: &Entry<'e>,
    ) -> Result<Rc<Entry<'e>>, RunError> {
        let version = self.version.get();
        // The bars there are now, where there is something new, and how these are found.
        let (bars, dataset, place) = match (&entry.dataset, &*entry.values) {
            (None, Values::Missing(_)) => (None, None, Place::Same { ahead: 0 }),
            (None, values) => {
                let old = match values {
                    Values::Going(g) => Rc::clone(&g.borrow().vm.state.bars),
                    Values::Columns { bars, .. } => Rc::clone(bars),
                    _ => unreachable!("a run that is kept"),
                };
                let chart = &call.state.bars;
                let Place::Same { ahead } = entry.place else {
                    unreachable!("the caller's own bars")
                };
                let next = old.change(chart).map(|replaced| match ahead {
                    0 => (Rc::clone(chart), replaced),
                    _ => (Rc::new(old.followed_by(chart, replaced)), replaced),
                });
                (next, None, Place::Same { ahead })
            }
            (Some(dataset), _) => match self.renewed(call.state, dataset)? {
                None => {
                    let place = self.lined_up(call, dataset)?;
                    (None, Some(Rc::clone(dataset)), place)
                }
                Some((dataset, replaced)) => {
                    let place = self.lined_up(call, &dataset)?;
                    let bars = Rc::clone(&dataset.bars);
                    (Some((bars, replaced)), Some(dataset), place)
                }
            },
        };
        let values = match (&*entry.values, bars) {
            (Values::Columns { columns, tuple, .. }, Some((bars, _))) => Rc::new(Values::Columns {
                bars,
                columns: columns.clone(),
                tuple: *tuple,
            }),
            (Values::Going(going), bars) => {
                let mut going = going.borrow_mut();
                if going.version != version {
                    going.version = version;
                    // In replay a bar that went on behind the chart's end is run again: what
                    // the script requests on it had come no further.
                    let old = Rc::clone(&going.vm.state.bars);
                    let open = old.bars.last().is_some_and(|b| b.close_time > going.now);
                    let again = open && going.vm.makes_requests();
                    going.now = self.now();
                    let bars = match bars {
                        None if again => Some((old, true)),
                        bars => bars.map(|(bars, replaced)| (bars, replaced || again)),
                    };
                    if let Some((bars, replaced)) = bars {
                        if going.vm.reads_calendar() {
                            bars.set_zone(zone_of(&going.vm.state.syminfo));
                        }
                        going.vm.go_on(bars, replaced, false, false)?;
                    }
                }
                Rc::clone(&entry.values)
            }
            _ => Rc::clone(&entry.values),
        };
        Ok(Rc::new(Entry {
            ticker: entry.ticker.clone(),
            timeframe: entry.timeframe.clone(),
            frame: entry.frame,
            bare: entry.bare,
            flags: entry.flags,
            window: entry.window,
            values,
            version,
            dataset,
            place,
        }))
    }

    /// The values a call gets: opened before, or read and run now. `None`:
    /// a window without bars.
    fn entry(&self, call: &SecurityCall<'_, 'e>) -> Result<Option<Rc<Entry<'e>>>, RunError> {
        let index = call.index as usize;
        {
            let mut sites = self.sites.borrow_mut();
            if sites.len() <= index {
                sites.resize_with(index + 1, Site::default);
            }
            let site = &mut sites[index];
            let found = match site.opened.get(site.last).is_some_and(|o| o.is(call)) {
                true => Some(site.last),
                false => site.opened.iter().position(|o| o.is(call)),
            };
            if let Some(i) = found {
                site.last = i;
                let entry = site.opened[i].entry.clone();
                let Some(old) = entry.as_ref().filter(|e| e.version != self.version.get()) else {
                    return Ok(entry);
                };
                let old = Rc::clone(old);
                drop(sites);
                let started = Instant::now();
                let entry = Some(self.gone_on(call, &old)?);
                self.elapsed.set(self.elapsed.get() + started.elapsed());
                self.sites.borrow_mut()[index].opened[i].entry = entry.clone();
                return Ok(entry);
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
        let twin = |o: &&Opened| match (&o.entry, &entry) {
            (Some(a), Some(b)) => {
                o.frame == call.frame && a.ticker == b.ticker && a.timeframe == b.timeframe
            }
            _ => false,
        };
        let given = site.opened.iter().find(twin).map(|o| Rc::clone(&o.given));
        site.opened.push(Opened {
            frame: call.frame,
            symbol: call.symbol.clone(),
            timeframe: call.timeframe.clone(),
            depth: depth_of(call.depth).map(f64::to_bits),
            currency: currency_of(call.currency),
            bare: call.bare,
            flags: call.flags,
            entry: entry.clone(),
            given: given.unwrap_or_default(),
        });
        Ok(entry)
    }
}

impl<'e> Caller<'e> {
    /// `request.security_lower_tf()`: every value within the bar, in an array of
    /// its own for each slot of a tuple.
    fn intrabars(&self, call: &SecurityCall<'_, 'e>, i: &Intrabars) -> Result<Value, RunError> {
        let width = call.site.width;
        let entry = self.entry(call)?;
        // Of a tuple whose size only its values could tell.
        let blank = || match i.hinted {
            true => Ok(Vec::new()),
            false => Err(unsupported(
                "request.security_lower_tf() of a tuple without any bar",
            )),
        };
        let rows: Vec<Value> = match entry.as_ref().map(|e| (&*e.values, &e.place)) {
            None => blank()?,
            Some((Values::Missing(_), _)) => return Ok(Value::NA),
            Some((values, _)) if values.is_empty() => blank()?,
            Some((values, place)) => {
                let bars = place.within(call.state);
                bars.into_iter().map(|b| values.get(b)).collect()
            }
        };
        let array = pine_std::core::intrabar_array;
        let Some(width) = width else {
            return Ok(array(rows, i.ints[0]));
        };
        let slot = |k: usize| {
            let of = |row: &Value| match row {
                Value::Tuple(items) => items.get(k).cloned().unwrap_or(Value::Undef),
                _ => Value::Undef,
            };
            array(rows.iter().map(of).collect(), i.ints[k])
        };
        Ok(Value::Tuple((0..width).map(slot).collect()))
    }
}

impl Caller<'_> {
    /// The symbol's quotation, with what its ticker says.
    pub fn quoted_as(&self, syminfo: SymInfo) -> SymInfo {
        SymInfo {
            taiwan: self.ticker.taiwan.is_some(),
            ..syminfo
        }
    }
}

impl<'e> Requests<'e> for Caller<'e> {
    fn security(&self, call: &SecurityCall<'_, 'e>) -> Result<Value, RunError> {
        if let Some(intrabars) = &call.site.intrabars {
            return self.intrabars(call, intrabars);
        }
        let Some(entry) = self.entry(call)? else {
            return Ok(Value::NA);
        };
        if let Values::Missing(Some(why)) = &*entry.values {
            self.warn_of_symbol(call, &entry, why);
        }
        let Some(index) = entry.place.index(call.state)? else {
            return Ok(Value::NA);
        };
        if index == 0
            && entry.window.is_some()
            && call.state.update.is_none()
            && !call.state.developing()
        {
            // Another request may have asked for all of them since.
            let asked = Asked {
                ticker: self.env.ticker(&entry.ticker)?,
                timeframe: &entry.timeframe,
                window: None,
            };
            let limited = self
                .window(&asked, depth_of(call.depth), call.site)?
                .is_some();
            if limited && entry.place.outside_window(self, call.state)? {
                return Ok(Value::NA);
            }
        }
        if entry.place.once() {
            let site = &self.sites.borrow()[call.index as usize];
            let given = &site.opened[site.last].given;
            if given.replace(Some(index)) == Some(index) {
                return Ok(Value::NA);
            }
        }
        Ok(entry.values.get(index))
    }

    fn keep_given(&self) {
        let sites = self.sites.borrow();
        let given = |site: &Site| site.opened.iter().map(|o| o.given.get()).collect();
        *self.given.borrow_mut() = sites.iter().map(given).collect();
    }

    fn take_back(&self) {
        let given = self.given.borrow();
        for (i, site) in self.sites.borrow().iter().enumerate() {
            for (k, opened) in site.opened.iter().enumerate() {
                let before = given.get(i).and_then(|s| s.get(k)).copied().flatten();
                opened.given.set(before);
            }
        }
    }

    fn updated(&self, bars: &Rc<BarData>) {
        self.version.set(self.version.get() + 1);
        self.tails.borrow_mut().clear();
        if let Some(own) = self.own.get() {
            *own.bars.borrow_mut() = Rc::clone(bars);
            own.parts.borrow_mut().clear();
        }
        if !self.nested() {
            let env = self.env;
            *env.bars.borrow_mut() = Some(Rc::clone(bars));
            env.datasets.borrow_mut().clear();
            env.renewed.borrow_mut().clear();
        }
    }

    fn data(&self, call: &DataCall<'_>) -> Result<f64, RunError> {
        self.data_value(call)
    }

    fn footprint(&self, call: &DataCall<'_>) -> Result<Value, RunError> {
        self.footprint_of(call)
    }

    fn forecast(&self, space: &str, field: &str) -> Result<f64, RunError> {
        self.next_event(space, field)
    }

    fn calendar(&self, year: i64) -> Result<Option<Rc<SessionYear>>, RunError> {
        let mut years = self.env.years.borrow_mut();
        if !years.contains(&year) {
            years.push(year);
        }
        if self.env.chart.data {
            return Ok(None);
        }
        let started = Instant::now();
        let days = self.env.provider.calendar(year);
        self.elapsed.set(self.elapsed.get() + started.elapsed());
        days.map(Some).map_err(|e| RunError::new(e.message))
    }

    fn account_rate(&self, from: &str, to: &str, state: &State) -> Result<f64, RunError> {
        self.rate_of_account(from, to, state)
    }

    fn finer(&self, timeframe: &str, state: &State) -> Option<Rc<BarData>> {
        let (first, last) = (state.bars.bars.first()?, state.bars.bars.last()?);
        if self.depth > 0 {
            return None;
        }
        let range = Range {
            from: Some(first.time),
            to: last.close_time,
            limit: None,
        };
        let read = self
            .env
            .provider
            .bars(&self.env.chart.ticker, timeframe, &range);
        read.ok()
    }

    fn elapsed(&self) -> Duration {
        self.elapsed.get()
    }
}

/// `stockFullSecurityHistory`: a request of days, weeks or months as traded
/// gets them from the first.
fn whole_history(ticker: &Ticker, frame: Timeframe) -> bool {
    let adjustment = ticker.settings.adjustment.as_deref();
    matches!(frame.unit, "D" | "W" | "M") && matches!(adjustment, None | Some("none"))
}
