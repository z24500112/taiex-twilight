// SPDX-License-Identifier: AGPL-3.0-only

//! The interpreter and the bar loop (DESIGN.md §1.2, §2.4).

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::Duration;

use crate::again::Contents;
use crate::bars::{Bar, BarData, BarState, BuiltinSeries};
use crate::broker::finer::{self, FinerBars};
use crate::broker::{Broker, Candle, Met, Now};
use crate::instant::Instant;
use crate::ir::{
    Body, CallSite, Capture, DataKind, Expr, ForInLoop, ForLoop, FuncId, Leaf, Offset, Place,
    Program, RequestOption, SlotId, Step, StmtKind, TaArg, TaSource, TempId,
};
use crate::ir::{FieldKind, SlotKind, UdtInfo};
use crate::object::{ElemKind, ObjRef, Object, UdtObject, POINT};
use crate::ops::{self, BinOp, UnOp};
use crate::plots::PlotStore;
use crate::request::{Captured, DataCall, Flags, Requests, SecurityCall};
use crate::store::{Kept, Store};
use crate::ta::{TaCall, TaSeries, TaState};
use crate::value::{Tuple, Value};

/// A built-in's implementation: the run state, the call site, the argument
/// values (one per entry of `CallSite::params`).
pub type BuiltinFn = fn(&mut State, &CallSite, &[Value]) -> Result<Value, RunError>;

/// A runtime error with the text the JavaScript engine reports. One pointer:
/// every value the interpreter hands on is a `Result` with it, which is then
/// no larger than the value.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunError(Box<Failure>);

/// What there is to say of an error.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Failure {
    pub message: String,
    /// `error.stockBuiltinFrames`: the source frames (`"f():4"`) of an error
    /// raised by `stockBuiltinRuntimeError` with a location, to which every
    /// tagged `$.call` the error crosses appends its own
    /// (`stockAppendBuiltinFrame`, `web/pine-execution-build.ts:728-743`).
    /// Empty for any other error.
    pub frames: Vec<Rc<str>>,
    /// No error of the script: a built-in needs this year of the exchange's
    /// calendar, which is read before it is called again ([`Clock`]).
    pub year: Option<i64>,
    /// `error.status` of a read that failed: a request that ignores an unknown
    /// symbol ignores one with 404, wherever on its bars it was raised.
    pub status: Option<u16>,
    /// No error of the script: a function of `strategy` needs the rate of the
    /// account's currency, which is looked up before it is called again
    /// ([`Broker::rate`]).
    pub rate: bool,
}

impl std::ops::Deref for RunError {
    type Target = Failure;

    fn deref(&self) -> &Failure {
        &self.0
    }
}

// What the interpreter hands on fits two registers.
const _: () = assert!(size_of::<Result<Value, RunError>>() == 16);

impl RunError {
    #[cold]
    pub fn of(failure: Failure) -> RunError {
        RunError(Box::new(failure))
    }

    #[cold]
    pub fn new(message: impl Into<String>) -> RunError {
        RunError::of(Failure {
            message: message.into(),
            ..Failure::default()
        })
    }

    /// `stockBuiltinRuntimeError(context, code, message, operation, frame)`:
    /// `CODE · Error on bar N: message（第 L 行）`, plus ` at frame` for the
    /// few operations that name their `#main()` frame at once.
    pub fn builtin(
        bar: usize,
        code: &str,
        message: &str,
        operation: &str,
        frame: Option<&Rc<str>>,
    ) -> RunError {
        let line = frame.and_then(|f| f.rsplit(':').next());
        let location = line.map_or(String::new(), |l| format!("（第 {l} 行）"));
        let main = match frame {
            Some(f)
                if (operation == "array.set"
                    || matches!(operation, "ta.mom" | "ta.roc" | "ta.change")
                    || operation.starts_with("table.cell_set_"))
                    && f.starts_with("#main():") =>
            {
                format!(" at {f}")
            }
            _ => String::new(),
        };
        RunError::of(Failure {
            message: format!("{code} · Error on bar {bar}: {message}{location}{main}"),
            frames: frame.map(|f| vec![Rc::clone(f)]).unwrap_or_default(),
            ..Failure::default()
        })
    }

    /// `stockAppendBuiltinFrame(error, frame)`: a tagged user call the error
    /// leaves names the builtin's frame (the first time) and its own.
    pub fn through_call(mut self, frame: Option<&Rc<str>>) -> RunError {
        let Some(frame) = frame else {
            return self;
        };
        let e = &mut *self.0;
        if e.frames.is_empty() {
            return self;
        }
        if e.frames.len() == 1 {
            e.message.push_str(" at ");
            e.message.push_str(&e.frames[0]);
        }
        e.message.push_str(" at ");
        e.message.push_str(frame);
        e.frames.push(Rc::clone(frame));
        self
    }
}

impl std::fmt::Display for RunError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.message)
    }
}

/// The longest string `+` may build in v6 (`stockCheckStringLength`).
pub const MAX_STRING_LENGTH: usize = 40960;

/// The wall-clock limit of one loop execution (`$.stockLoopDeadline`,
/// `web/pine-execution-build.ts:1-7`; §4 T57). The Rust engine keeps it as a
/// safety net only: it is much faster, so a loop the JavaScript engine stops
/// usually finishes here (DESIGN.md §5.1).
pub const LOOP_LIMIT: Duration = Duration::from_millis(500);

/// The message of a loop over its time limit (`loopError`).
pub const LOOP_TOO_LONG: &str = "Loop is too long (> 500 ms)";

/// A day of the exchange's calendar; `None`: not known yet.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct SessionDay {
    pub open: Option<bool>,
    pub multi_day_open: Option<bool>,
}

/// The days of a year, from 1970-01-01.
pub type SessionYear = HashMap<i64, SessionDay>;

/// What time it is, and the exchange's calendar as far as it was needed: of
/// the chart's run and of every run on requested bars.
#[derive(Debug, Default)]
pub struct Clock {
    /// `Date.now()`, the same for a whole run: one that goes on has another each time.
    pub now: Cell<f64>,
    pub years: RefCell<HashMap<i64, Rc<SessionYear>>>,
    /// The sessions of a year ahead of each of its days, by how they are
    /// counted (`pine-std/src/projection.rs`).
    pub counts: RefCell<HashMap<String, Vec<i64>>>,
}

impl Clock {
    pub fn at(now: f64) -> Clock {
        Clock {
            now: Cell::new(now),
            ..Clock::default()
        }
    }

    /// The calendar's entry of a day; an error that asks for its year when
    /// that has not been read.
    pub fn session(&self, day: i64) -> Result<Option<SessionDay>, RunError> {
        let year = crate::calendar::civil(day as f64).0 as i64;
        match self.years.borrow().get(&year) {
            Some(days) => Ok(days.get(&day).copied()),
            None => Err(RunError::of(Failure {
                message: "not supported yet: the exchange's calendar here".into(),
                year: Some(year),
                ..Failure::default()
            })),
        }
    }
}

/// What built-ins see and change: the bars, the current bar, the outputs.
#[derive(Debug)]
pub struct State {
    /// The bars of this run, shared with the other runs on the same
    /// dataset.
    pub bars: Rc<BarData>,
    pub idx: usize,
    /// `_execTick`: how many times the script has run.
    pub tick: i64,
    pub plots: PlotStore,
    /// The labels, lines, boxes, tables, … the script made.
    pub drawings: crate::outputs::Drawings,
    /// The `alertcondition()` values the screener view reports.
    pub alerts: crate::outputs::AlertStore,
    /// The symbol's quotation (`syminfo.mintick`, `minmove`, `pricescale`
    /// of the `execute` message's `market.symbolInfo`).
    pub syminfo: SymInfo,
    /// The market's values the script reads, in `Program::env`'s order.
    pub env: Vec<EnvValue>,
    /// The Pine Logs: the level and the text.
    pub logs: Vec<(&'static str, String)>,
    /// What the typed inputs' first calls evaluated, by id (`in_N`).
    pub inputs: HashMap<Rc<str>, Value>,
    /// `stockInputActivity`: the `active` of the inputs that give one.
    pub input_activity: Vec<(String, bool)>,
    /// What the host sets of the run.
    pub given: Rc<crate::Given>,
    pub clock: Rc<Clock>,
    /// `context.strategy`, once `strategy()` ran.
    pub strategy: Option<Box<Broker>>,
    /// The chart is live: the bars it begins with are history, one that is still forming
    /// too, and those that come are realtime ones. Not a request's run.
    pub live: bool,
    /// The chart's bar has come, or has come again (`stockChartTick`): whether it is new.
    pub update: Option<bool>,
    /// It is a strategy's, which is calculated at the close of a bar alone.
    at_close: bool,
    /// How often its bars have changed (`dataVersion`).
    pub version: u32,
    /// The opening of the last bar the script asked for its state while it was forming
    /// (`liveBars`): it is a realtime one for good.
    open_seen: Cell<f64>,
    /// The last run that asked whether its bar is new, that bar, and the answer.
    new_seen: Cell<(i64, f64, bool)>,
}

/// A value of the market or the chart.
#[derive(Debug, Clone)]
pub enum EnvValue {
    Const(Value),
    /// `timenow`.
    Now,
    /// `session.isfirstbar`, `session.islastbar`.
    FirstOfDay,
    LastOfDay,
    /// `session.islastbar` on minutes: whether a bar reaches the close of the
    /// exchange's hours.
    ClosesSession(Rc<str>, fn(&str, &crate::Bar) -> bool),
    /// `chart.left_visible_bar_time`, `chart.right_visible_bar_time`: the time the
    /// host gives, else that of the first or the last bar.
    Visible {
        right: bool,
        time: Option<f64>,
    },
    /// `dividends.future_amount`, …: the namespace, and the field of its next
    /// event the host knows ([`crate::Requests::forecast`]).
    Forecast(&'static str, &'static str),
}

/// What `format.mintick` reads of the symbol (`yre` in the bundle).
#[derive(Debug, Default, Clone)]
pub struct SymInfo {
    pub mintick: Option<f64>,
    pub minmove: Option<f64>,
    pub pricescale: Option<f64>,
    /// `syminfo.timezone` (`str.format_time`'s default zone).
    pub timezone: Option<Rc<str>>,
    /// The chart's timeframe (`ctx.timeframe`).
    pub timeframe: Rc<str>,
    /// The exchange's session opens on the day before (`ES(exchangeHours)`):
    /// its opening minute.
    pub overnight: Option<f64>,
    /// The chart shows the delayed Taiwan feed (`TWSE_DLY:`).
    pub delayed_feed: bool,
    /// `info.exchangeHours`, `info.type === 'crypto'`.
    pub hours: Option<Rc<str>>,
    pub crypto: bool,
    // What the broker of a strategy reads besides.
    pub pointvalue: Option<f64>,
    pub mincontract: Option<f64>,
    pub currency: Option<Rc<str>>,
    /// A ticker of Taiwan (`taiwanTickerSymbol`).
    pub taiwan: bool,
}

impl State {
    pub fn new(bars: impl Into<Rc<BarData>>) -> State {
        State {
            bars: bars.into(),
            idx: 0,
            tick: 0,
            plots: PlotStore::default(),
            drawings: Default::default(),
            alerts: Default::default(),
            syminfo: SymInfo::default(),
            env: Vec::new(),
            logs: Vec::new(),
            inputs: HashMap::new(),
            input_activity: Vec::new(),
            given: Rc::default(),
            clock: Rc::default(),
            strategy: None,
            live: false,
            update: None,
            at_close: false,
            version: 0,
            open_seen: Cell::new(f64::NAN),
            new_seen: Cell::new((-1, f64::NAN, true)),
        }
    }

    /// `barstate.isrealtime` (`installBarState` of `web/src/pine-requests.ts`).
    pub fn realtime(&self) -> bool {
        if self.live {
            return self.update.is_some();
        }
        let time = self.bars.bars[self.idx].time;
        if self.bars.forming(self.idx) {
            self.open_seen.set(time);
        }
        self.open_seen.get() == time
    }

    /// The bar is run with new prices of a dataset that goes on: a longer bar that is still
    /// forming is the last one now (`Ee`).
    pub fn developing(&self) -> bool {
        self.version > 0 && self.realtime()
    }

    pub fn bar_state(&self, state: BarState) -> bool {
        let last = self.bars.len() - 1;
        match state {
            BarState::IsFirst => self.idx == 0,
            BarState::IsLast => self.update.is_some() || self.idx == last,
            BarState::IsConfirmed => !self.bars.forming(self.idx),
            BarState::IsRealtime => self.realtime(),
            BarState::IsHistory => !self.realtime(),
            BarState::IsLastConfirmedHistory => {
                let open =
                    self.bars.is_forming() || self.open_seen.get() == self.bars.bars[last].time;
                self.update.is_none() && self.idx + usize::from(open) == last
            }
            BarState::IsNew => self.is_new(),
        }
    }

    fn is_new(&self) -> bool {
        if !self.realtime() {
            return true;
        }
        if self.live {
            // A strategy that waits for the close is calculated on the bar once.
            let once = self.at_close && !self.bars.forming(self.idx);
            return self.update == Some(true) || once;
        }
        let (run, bar, known) = self.new_seen.get();
        if run == self.tick {
            return known;
        }
        let time = self.bars.bars[self.idx].time;
        self.new_seen.set((self.tick, time, bar != time));
        bar != time
    }

    /// An alert on this bar.
    pub fn fire(
        &mut self,
        id: String,
        message: String,
        title: Option<Value>,
        freq: Option<String>,
    ) {
        self.alerts.fired.push(crate::outputs::Alert {
            id,
            message,
            title,
            freq,
            time: self.bars.bars[self.idx].time,
            bar: self.idx,
        });
    }

    /// The current bar as the broker of a strategy takes it.
    pub fn now(&self) -> Now {
        let bar = &self.bars.bars[self.idx];
        let before = self.idx.checked_sub(1).map(|i| &self.bars.bars[i]);
        Now {
            idx: self.idx as i64,
            candle: Candle {
                open: bar.open,
                high: bar.high,
                low: bar.low,
                close: bar.close,
            },
            open_time: bar.time,
            close_time: bar.close_time,
            previous_close: before.map_or(f64::NAN, |b| b.close),
        }
    }

    /// The current bar's open time.
    pub fn time(&self) -> f64 {
        self.bars.bars[self.idx].time
    }
}

/// How a statement list ended.
enum Flow {
    Normal,
    Break,
    Continue,
    Return(Value),
}

/// The local frame of a user-function call path (`$.peekCtx()`,
/// `PTS/Context.class.ts:996-1011`; DESIGN.md §2.5): created by the path's
/// first call, kept and carried for the rest of the run.
#[derive(Debug)]
pub struct Frame {
    pub func: FuncId,
    /// The frame of the caller, and the written call.
    pub caller: u32,
    pub call: u32,
    /// Where the function's slots, in frame order, the states of its stateful
    /// built-in sites on this path and the calls it makes begin among all of
    /// them.
    stores: usize,
    ta: usize,
    paths: usize,
    /// Where the value of a call goes that others take ([`SameCall`]).
    shared: Option<u32>,
}

/// The frame the script's body runs in.
pub const MAIN: u32 = u32::MAX;

/// The built-ins this file does itself where all is plain: the commonest methods
/// of an array, and an input, which is asked once a run.
#[derive(Clone, Copy, PartialEq)]
enum Quick {
    Size,
    Get,
    Input,
}

impl Quick {
    fn of(site: &CallSite) -> Option<Quick> {
        match &*site.name {
            "array.size" => Some(Quick::Size),
            "array.get" => Some(Quick::Get),
            "input" => Some(Quick::Input),
            name if name.starts_with("input.") => Some(Quick::Input),
            _ => None,
        }
    }
}

/// What a call has to do with others ([`SameCall`]).
#[derive(Clone, Copy)]
enum Shared {
    Takes(u32),
    Gives(u32),
}

/// Of an entry of [`Vm::paths`]: no frame, a value another call gives.
const TAKEN: u32 = 1 << 31;
/// A call that was not made yet.
const NEW: u32 = u32::MAX;

/// One run of a program over the bars.
pub struct Vm<'p> {
    program: &'p Program,
    pub state: State,
    /// The script's stores by slot (one that is a function's is never used),
    /// then those of every frame.
    stores: Vec<Store>,
    /// By slot.
    places: Vec<Place>,
    /// The stores that the end of a bar changes.
    carried: Vec<u32>,
    temps: Vec<Value>,
    /// For each record temporary: `$.param` returned its argument itself (a
    /// string or `null`), not a series over the record.
    passed: Vec<bool>,
    locals: Vec<Value>,
    /// The arguments of the calls being made, where they are more than a few
    /// ([`Vm::call_wide`]).
    stack: Vec<Value>,
    /// Tuples that are done with, empty.
    spare: Vec<Tuple>,
    /// By call site, the built-ins that are done here.
    quick: Vec<Option<Quick>>,
    /// What the inputs gave, by call site; empty where none was asked.
    inputs: Vec<Option<Value>>,
    /// The frames of the call paths, in creation order (`context.lctx`).
    frames: Vec<Frame>,
    /// The callee's frame of every call written in the script's body, then in each
    /// frame's function ([`Calls`]): the interned call paths (`parent + '|' +
    /// id`); or, with [`TAKEN`], the value it takes; [`NEW`]: not called yet.
    paths: Vec<u32>,
    /// By path what [`Program::same`] says of it: the value it takes, or the
    /// one it gives.
    same: HashMap<&'p [u32], Shared>,
    /// Those values, and the bars they are of.
    values: Vec<(usize, Value)>,
    /// The frame of the code running now (`MAIN` for the script body), and
    /// where its stores and states begin.
    frame: u32,
    own: usize,
    own_ta: usize,
    /// Where the calls it makes begin in `paths`, and the number of the first.
    own_paths: usize,
    own_calls: u32,
    /// The states of the stateful built-in sites: of the script's body, then of
    /// every frame.
    ta: Vec<TaState>,
    /// What answers the script's requests (`None`: nothing does).
    requests: Option<Rc<dyn Requests<'p> + 'p>>,
    /// What the last bar began with, once the run goes on ([`Vm::begin`]).
    before: Option<Before<'p>>,
    /// The end of the last bar is still to come.
    due: bool,
    /// What a slice captures ([`Step::Capture`]).
    captured: Captured,
    /// The requests met so far, where the last bar is still forming
    /// ([`Expr::Skipped`]).
    met: HashSet<(u32, u32, String, String)>,
    /// The run goes on: a bar to come asks for no request that is new.
    goes_on: bool,
    /// What a strategy's orders meet of the update that is calculated; `None`: nothing.
    meets: Option<Met>,
    /// The finer bars of the chart's, once a bar needed them
    /// (`use_bar_magnifier`).
    finer: Option<FinerBars>,
    /// The time as a loop last read it, and how many turns ago
    /// ([`Vm::check_loop`]).
    clock: Instant,
    turns: u32,
}

/// What a calculation on a fill puts back ([`crate::again`]).
struct Before<'p> {
    stores: Vec<Option<Kept>>,
    /// Those of each frame there was.
    frames: Vec<Vec<Option<Kept>>>,
    contents: Contents<'p>,
    /// Of a bar that is updated, besides.
    rest: Option<Rest>,
}

struct Rest {
    /// Those of `ta.*`.
    states: Vec<TaState>,
    /// The points of each plot.
    plots: Vec<usize>,
    drawings: crate::outputs::Before,
}

/// The stores from `from` on that the end of a bar changes, by their places.
fn with_past(stores: &[Store], from: usize) -> impl Iterator<Item = u32> + '_ {
    let new = stores.iter().enumerate().skip(from);
    new.filter(|(_, s)| s.has_past()).map(|(at, _)| at as u32)
}

const NO_DATA: &str = "not supported yet: a request of data here";

const NOT_ITERABLE: &str = "$.iter is not a function or its return value is not iterable";

/// The next element of a collection with its index, or the next live entry of
/// a map with its key, from the place `i` on.
fn next_item(
    object: &crate::object::ObjRef,
    i: &mut usize,
) -> Result<Option<(Value, Value)>, RunError> {
    Ok(match &*object.borrow() {
        Object::Array(a) => a.at(*i).map(|v| (Value::Num(*i as f64), v)),
        Object::Map(m) => {
            let mut next = None;
            while *i < m.entries.len() {
                if let Some((k, v)) = &m.entries[*i] {
                    next = Some((k.clone(), v.clone()));
                    break;
                }
                *i += 1;
            }
            next
        }
        // A matrix's rows: `row(n)`, a copy typed by its first
        // element (`Ic`).
        Object::Matrix(m) => m.rows.get(*i).map(|r| {
            let kind = match r.first() {
                Some(Value::Num(n)) if n.is_finite() && n.fract() == 0.0 => ElemKind::Int,
                Some(Value::Num(_)) => ElemKind::Float,
                Some(Value::Str(_)) => ElemKind::Str,
                Some(Value::Bool(_)) => ElemKind::Bool,
                _ => ElemKind::Any,
            };
            (
                Value::Num(*i as f64),
                crate::object::PineArray::new(r.clone(), kind).into_value(),
            )
        }),
        _ => return Err(RunError::new(NOT_ITERABLE)),
    })
}

/// `priceField` of `stockApplyChartUpdate`: what an update of the last bar has a strategy's
/// orders meet. `secondary`: another stock's prices moved, maybe these as well.
fn met_of(old: &BarData, new: &BarData, last: usize, secondary: bool) -> Option<Met> {
    let (a, b) = (&old.bars[last], &new.bars[last]);
    let open = new.forming(last);
    let same = |x: f64, y: f64| x.to_bits() == y.to_bits() || x.is_nan() && y.is_nan();
    let fields = |x: &Bar| [x.open, x.high, x.low, x.close, x.volume, x.close_time];
    let still = fields(a)
        .into_iter()
        .zip(fields(b))
        .all(|(x, y)| same(x, y));
    if secondary && open && still {
        return None;
    }
    // A bar on its way can hold a new extreme ahead of the last price: an order at the
    // market may be filled there while the script sees the whole.
    Some(match (open, b.high > a.high, b.low < a.low) {
        (true, true, false) => Met::High,
        (true, false, true) => Met::Low,
        _ => Met::Close,
    })
}

impl<'p> Vm<'p> {
    pub fn new(program: &'p Program, bars: impl Into<Rc<BarData>>) -> Vm<'p> {
        let slots = &program.slots;
        let stores = slots.iter();
        let stores: Vec<Store> = stores
            .map(|s| Store::new(if s.func.is_none() { s.history } else { 0 }))
            .collect();
        let places = slots.iter().enumerate();
        let places = places.map(|(slot, s)| Place::of(slot as SlotId, s));
        let mut same = HashMap::new();
        let mut values = 0;
        for s in &program.same {
            let at = match same.get(&*s.first) {
                Some(Shared::Gives(at)) => *at,
                _ => {
                    values += 1;
                    same.insert(&*s.first, Shared::Gives(values - 1));
                    values - 1
                }
            };
            same.insert(&*s.path, Shared::Takes(at));
        }
        Vm {
            program,
            state: State::new(bars),
            places: places.collect(),
            carried: with_past(&stores, 0).collect(),
            stores,
            temps: vec![Value::Undef; program.temps as usize],
            passed: vec![false; program.temps as usize],
            locals: vec![Value::Undef; program.locals as usize],
            stack: Vec::new(),
            spare: Vec::new(),
            quick: program.sites.iter().map(Quick::of).collect(),
            inputs: Vec::new(),
            frames: Vec::new(),
            paths: vec![NEW; program.main_calls.count()],
            same,
            values: vec![(usize::MAX, Value::Undef); values as usize],
            frame: MAIN,
            own: 0,
            own_ta: 0,
            own_paths: 0,
            own_calls: program.main_calls.first,
            ta: (0..program.ta_states).map(|_| None).collect(),
            requests: None,
            before: None,
            due: false,
            captured: Captured::default(),
            met: HashSet::new(),
            goes_on: false,
            meets: None,
            finer: None,
            clock: Instant::now(),
            turns: 0,
        }
    }

    /// Answers the script's `request.*` calls.
    pub fn with_requests(mut self, requests: Rc<dyn Requests<'p> + 'p>) -> Vm<'p> {
        self.requests = Some(requests);
        self
    }

    /// Runs a request's slice over the bars and returns what it captured,
    /// one value a bar.
    pub fn capture(&mut self, width: Option<usize>) -> Result<Captured, RunError> {
        self.captured = Captured::new(width, self.state.bars.len());
        self.run()?;
        let none = Captured::new(None, 0);
        Ok(std::mem::replace(&mut self.captured, none))
    }

    /// [`Vm::capture`] of a run that goes on, which keeps the values.
    pub fn begin_capture(&mut self, width: Option<usize>) -> Result<(), RunError> {
        self.captured = Captured::new(width, self.state.bars.len());
        self.begin()
    }

    /// Whether its script makes requests on its bars.
    pub fn makes_requests(&self) -> bool {
        !self.program.requests.is_empty()
    }

    /// Whether its script reads the calendar of its bars.
    pub fn reads_calendar(&self) -> bool {
        self.program.calendar
    }

    pub fn captured(&self) -> &Captured {
        &self.captured
    }

    /// Where a slot's store is: the script's, or the running frame's.
    #[inline(always)]
    fn at(&self, slot: SlotId) -> usize {
        self.find(self.places[slot as usize])
    }

    #[inline(always)]
    fn find(&self, place: Place) -> usize {
        place.index as usize + if place.framed { self.own } else { 0 }
    }

    #[inline(always)]
    fn store(&self, slot: SlotId) -> &Store {
        &self.stores[self.at(slot)]
    }

    #[inline(always)]
    fn store_mut(&mut self, slot: SlotId) -> &mut Store {
        let at = self.at(slot);
        &mut self.stores[at]
    }

    /// `$.call(f, id, ...args)` (`web/pine-execution-build.ts:328-339`):
    /// the callee runs in the frame of the path `caller | call`, binds the
    /// captured outer values and its parameters
    /// (`$.stockFunctionParameter`), and an `undefined` result is NaN.
    /// The arguments are on top of the stack, from `base` on.
    fn call_user(&mut self, func: FuncId, call: u32, base: usize) -> Result<Value, RunError> {
        let program = self.program;
        let function = &program.functions[func as usize];
        let caller = self.frame;
        let place = self.own_paths + (call - self.own_calls) as usize;
        let frame = match self.paths[place] {
            NEW => self.make_frame(func, call, place),
            f => f,
        };
        if frame & TAKEN != 0 {
            self.stack.truncate(base);
            let (bar, value) = &self.values[(frame & !TAKEN) as usize];
            assert_eq!(*bar, self.state.idx, "the call it takes its value from");
            return Ok(value.clone());
        }
        let (own, own_ta, own_paths, shared) = {
            let own = &self.frames[frame as usize];
            debug_assert_eq!(own.func, func, "one path, one function");
            (own.stores, own.ta, own.paths, own.shared)
        };
        // The captures read the caller's view of the globals and the bar; what
        // they are written into is the frame's own.
        for (slot, capture) in &function.captures {
            let (value, before_false) = match capture {
                Capture::BarIndex => (Value::Num(self.state.idx as f64), false),
                Capture::Global(g) => {
                    let store = &self.stores[*g as usize];
                    (
                        store.now(),
                        store.created() && store.before_start_is_false(),
                    )
                }
                Capture::Flag(i) => (self.environment(*i), false),
            };
            let at = own + self.places[*slot as usize].index as usize;
            self.stores[at].bind(value, before_false);
        }
        for (slot, value) in function.params.iter().zip(self.stack.drain(base..)) {
            let at = own + self.places[*slot as usize].index as usize;
            self.stores[at].bind(value, false);
        }
        let outer = (self.own, self.own_ta, self.own_paths, self.own_calls);
        self.frame = frame;
        (self.own, self.own_ta) = (own, own_ta);
        (self.own_paths, self.own_calls) = (own_paths, function.calls.first);
        let result = self.exec(&function.body);
        self.frame = caller;
        (self.own, self.own_ta, self.own_paths, self.own_calls) = outer;
        let value = match result? {
            Flow::Return(Value::Undef) | Flow::Normal | Flow::Break | Flow::Continue => Value::NA,
            Flow::Return(v) => v,
        };
        if let Some(at) = shared {
            let given = (self.state.idx, value.clone());
            let (_, old) = std::mem::replace(&mut self.values[at as usize], given);
            self.retire(old);
        }
        Ok(value)
    }

    /// The frame of a call path, on its first call; or the value it takes.
    #[cold]
    fn make_frame(&mut self, func: FuncId, call: u32, place: usize) -> u32 {
        let program = self.program;
        let mut shared = None;
        if !self.same.is_empty() {
            let mut path = crate::request::path(&self.frames, self.frame);
            path.push(call);
            match self.same.get(&path[..]) {
                Some(Shared::Takes(at)) => {
                    self.paths[place] = at | TAKEN;
                    return at | TAKEN;
                }
                Some(Shared::Gives(at)) => shared = Some(*at),
                None => {}
            }
        }
        let function = &program.functions[func as usize];
        let f = self.frames.len() as u32;
        let stores = self.stores.len();
        self.frames.push(Frame {
            func,
            caller: self.frame,
            call,
            stores,
            ta: self.ta.len(),
            paths: self.paths.len(),
            shared,
        });
        let calls = self.paths.len() + function.calls.count();
        self.paths.resize(calls, NEW);
        let own = function.slots.iter();
        let own = own.map(|s| Store::new(program.slots[*s as usize].history));
        self.stores.extend(own);
        self.carried.extend(with_past(&self.stores, stores));
        self.ta.extend((0..function.ta_states).map(|_| None));
        self.paths[place] = f;
        f
    }

    /// Evaluates the arguments of a call onto the stack and says where they
    /// start; after an error the stack is what it was.
    fn push_args(&mut self, args: &'p [Expr]) -> Result<usize, RunError> {
        let base = self.stack.len();
        for arg in args {
            match self.eval(arg) {
                Ok(value) => self.stack.push(value),
                Err(e) => {
                    self.stack.truncate(base);
                    return Err(e);
                }
            }
        }
        Ok(base)
    }

    /// The values of a call's few arguments, in the caller's own frame.
    #[inline(always)]
    fn few_args<const N: usize>(&mut self, args: &'p [Expr]) -> Result<[Value; N], RunError> {
        let mut values = [const { Value::Undef }; N];
        for (value, arg) in values.iter_mut().zip(args) {
            *value = self.eval(arg)?;
        }
        Ok(values)
    }

    /// A built-in ([`Expr::Call`]).
    fn call_builtin(
        &mut self,
        f: BuiltinFn,
        site: u32,
        args: &'p [Expr],
    ) -> Result<Value, RunError> {
        if self.quick[site as usize] == Some(Quick::Input) {
            return self.input(f, site, args);
        }
        match args.len() {
            0 => self.answer(f, site, &[]),
            1 => self.call_few::<1>(f, site, args),
            2 => self.call_few::<2>(f, site, args),
            3 => self.call_few::<3>(f, site, args),
            4 => self.call_few::<4>(f, site, args),
            _ => self.call_wide(f, site, args),
        }
    }

    /// An input of constants gives the same on every bar.
    #[inline(never)]
    fn input(&mut self, f: BuiltinFn, site: u32, args: &'p [Expr]) -> Result<Value, RunError> {
        if let Some(Some(v)) = self.inputs.get(site as usize) {
            return Ok(v.clone());
        }
        let value = self.call_wide(f, site, args)?;
        let constant = |a: &Expr| matches!(a, Expr::Const(_) | Expr::Named { .. });
        // A series the host names (`input()`, `input.source()`) is another one each bar.
        let given = &self.state.given.inputs;
        let named = |site: &CallSite| {
            matches!(&*site.name, "input" | "input.source") && given.contains_key(&site.id)
        };
        if args.iter().all(constant) && !named(&self.program.sites[site as usize]) {
            self.inputs.resize(self.program.sites.len(), None);
            self.inputs[site as usize] = Some(value.clone());
        }
        Ok(value)
    }

    #[inline(never)]
    fn call_few<const N: usize>(
        &mut self,
        f: BuiltinFn,
        site: u32,
        args: &'p [Expr],
    ) -> Result<Value, RunError> {
        let values = self.few_args::<N>(args)?;
        self.answer(f, site, &values)
    }

    #[inline(never)]
    fn call_wide(&mut self, f: BuiltinFn, site: u32, args: &'p [Expr]) -> Result<Value, RunError> {
        let base = self.push_args(args)?;
        // The built-in sees the run's state alone, never this stack.
        let stack = std::mem::take(&mut self.stack);
        let value = self.answer(f, site, &stack[base..]);
        self.stack = stack;
        self.stack.truncate(base);
        value
    }

    /// A method: the object, then the arguments.
    fn call_method(
        &mut self,
        f: BuiltinFn,
        site: &'p CallSite,
        object: Value,
        args: &'p [Expr],
    ) -> Result<Value, RunError> {
        match args {
            [] => f(&mut self.state, site, &[object]),
            [a] => {
                let values = [object, self.eval(a)?];
                f(&mut self.state, site, &values)
            }
            [a, b] => {
                let values = [object, self.eval(a)?, self.eval(b)?];
                f(&mut self.state, site, &values)
            }
            _ => {
                let mut values = Vec::with_capacity(args.len() + 1);
                values.push(object);
                for arg in args {
                    values.push(self.eval(arg)?);
                }
                f(&mut self.state, site, &values)
            }
        }
    }

    /// Calls a built-in, once more where it needed something read first.
    #[inline]
    fn answer(&mut self, f: BuiltinFn, site: u32, values: &[Value]) -> Result<Value, RunError> {
        let site = &self.program.sites[site as usize];
        let mut result = f(&mut self.state, site, values);
        while let Err(e) = &result {
            if let Some(year) = e.year {
                if !self.read_year(year)? {
                    result = Ok(Value::NA);
                    break;
                }
            } else if e.rate {
                self.read_rate()?;
            } else {
                break;
            }
            result = f(&mut self.state, site, values);
        }
        if self.state.drawings.due && result.is_ok() {
            self.settle_polylines();
        }
        result
    }

    /// The market's value `i` of [`Program::env`] at this bar.
    fn environment(&self, i: u32) -> Value {
        match self.state.env.get(i as usize) {
            Some(EnvValue::Const(v)) => v.clone(),
            Some(EnvValue::Now) => Value::Num(self.state.clock.now.get()),
            Some(EnvValue::FirstOfDay) => Value::Bool(self.state.bars.opens_day(self.state.idx)),
            Some(EnvValue::LastOfDay) => {
                let next = self.state.idx + 1;
                Value::Bool(next >= self.state.bars.len() || self.state.bars.opens_day(next))
            }
            Some(EnvValue::ClosesSession(hours, closes)) => {
                Value::Bool(closes(hours, &self.state.bars.bars[self.state.idx]))
            }
            Some(EnvValue::Visible { right, time }) => {
                let bars = &self.state.bars.bars;
                let edge = if *right { bars.last() } else { bars.first() };
                Value::Num(time.or(edge.map(|b| b.time)).unwrap_or(f64::NAN))
            }
            Some(EnvValue::Forecast(..)) | None => Value::Undef,
        }
    }

    /// The frames of the call paths, in creation order, for the L2 trace.
    pub fn frames(&self) -> &[Frame] {
        &self.frames
    }

    /// The stores of one of them, in frame order.
    pub fn frame_stores(&self, frame: &Frame) -> &[Store] {
        let count = self.program.functions[frame.func as usize].slots.len();
        &self.stores[frame.stores..][..count]
    }

    /// Runs every bar, first to last.
    pub fn run(&mut self) -> Result<(), RunError> {
        self.run_with(|_| {})
    }

    /// Runs every bar, calling `after_bar` at the end of each (before the
    /// carry): the L2 trace of the comparison harness (DESIGN.md §3).
    pub fn run_with(&mut self, mut after_bar: impl FnMut(&Self)) -> Result<(), RunError> {
        self.limits();
        for idx in 0..self.state.bars.len() {
            self.state.idx = idx;
            if self.run_bar()? {
                self.state.drawings.sync();
                after_bar(self);
                self.carry();
            }
        }
        Ok(())
    }

    fn limits(&mut self) {
        let given = Rc::clone(&self.state.given);
        self.state.drawings.limit(&self.program.decl, &given);
        self.state.at_close = self.program.decl.strategy && !self.every_tick();
    }

    /// Runs every bar of a run that goes on ([`Vm::go_on`]).
    pub fn begin(&mut self) -> Result<(), RunError> {
        self.limits();
        self.goes_on = true;
        let Some(last) = self.state.bars.len().checked_sub(1) else {
            return Ok(());
        };
        for idx in 0..last {
            self.state.idx = idx;
            if self.run_bar()? {
                self.state.drawings.sync();
                self.carry();
            }
        }
        self.run_last(last)
    }

    /// The last bar for now: what it begins with is kept, and its end waits for the next.
    fn run_last(&mut self, idx: usize) -> Result<(), RunError> {
        self.state.idx = idx;
        self.before = Some(self.keep(true)?);
        self.due = self.run_bar()?;
        if self.due {
            self.state.drawings.sync();
        }
        Ok(())
    }

    /// The bars as they are now, from the last one on: that one again where it was
    /// `replaced`, from what the bar before left, and those that came
    /// (`stockApplyChartUpdate`, `updateTail`). `chart`: they are the chart's. `secondary`:
    /// another stock's prices moved, which a strategy's orders do not meet.
    pub fn go_on(
        &mut self,
        bars: Rc<BarData>,
        replaced: bool,
        chart: bool,
        secondary: bool,
    ) -> Result<(), RunError> {
        let last = self.state.bars.len() - 1;
        if replaced && self.state.live && self.state.strategy.is_some() {
            self.meets = met_of(&self.state.bars, &bars, last, secondary);
        }
        self.state.bars = bars;
        self.state.version += 1;
        if let Some(requests) = &self.requests {
            requests.updated(&self.state.bars);
        }
        if replaced {
            let before = self.before.take().expect("a run that goes on");
            self.put_back(&before)?;
            self.captured.cut(last);
            self.state.idx = last;
            self.state.update = chart.then_some(false);
            self.due = self.run_bar()?;
            if self.due {
                self.state.drawings.sync();
            }
            self.before = Some(before);
        }
        for idx in last + 1..self.state.bars.len() {
            if std::mem::take(&mut self.due) {
                self.carry();
            }
            self.state.update = chart.then_some(true);
            self.meets = Some(Met::Open);
            self.run_last(idx)?;
        }
        self.state.update = None;
        Ok(())
    }

    /// The script on the bar; whether it ran: a strategy waits for the end of one that
    /// is still forming, unless it is calculated on every tick.
    fn run_bar(&mut self) -> Result<bool, RunError> {
        self.state.tick += 1;
        self.state.drawings.begin(self.state.idx);
        let open = self.state.live && self.state.bars.forming(self.state.idx);
        let mut on_fill = false;
        if let Some(b) = &mut self.state.strategy {
            b.open_bar = open;
            if self.state.live && self.state.update.is_some() {
                on_fill = self.meet_prices()?;
            } else {
                self.fill_orders()?;
            }
        }
        if open && self.program.decl.strategy && !self.every_tick() && !on_fill {
            return Ok(false);
        }
        // `_acCounter` restarts on every exec tick.
        self.state.alerts.counter = 0;
        self.exec(&self.program.main)?;
        if self.state.strategy.is_some() {
            self.close_bar()?;
        }
        Ok(true)
    }

    /// The carry (`PTS/PineTS.class.ts:1387-1410`, §4 T16), every frame included.
    fn carry(&mut self) {
        for at in &self.carried {
            self.stores[*at as usize].carry();
        }
    }

    /// `calc_on_every_tick`, as the dialog has it or as written.
    fn every_tick(&self) -> bool {
        let name = "calc_on_every_tick";
        match self.state.given.setting(name) {
            Some(v) => matches!(v, Value::Bool(true)),
            None => self.program.decl.setting(name) == Some(&crate::ir::Setting::Bool(true)),
        }
    }

    /// The first bar and the last one alone, whatever they come to: what they ask for.
    pub fn try_ends(&mut self) {
        let Some(last) = self.state.bars.len().checked_sub(1) else {
            return;
        };
        for idx in [0, last] {
            self.state.idx = idx;
            self.state.tick += 1;
            let _ = self.exec(&self.program.main);
            self.carry();
        }
    }

    fn broker(&mut self) -> &mut Broker {
        self.state.strategy.as_mut().expect("a strategy")
    }

    /// `stockStrategyRate()` of this bar, for an account in another currency.
    fn read_rate(&mut self) -> Result<(), RunError> {
        let Some(requests) = &self.requests else {
            return Err(RunError::new(NO_DATA));
        };
        let b = self.state.strategy.as_ref().expect("a strategy");
        let from = b.market.currency.clone().unwrap_or_default();
        let rate = requests.account_rate(&from, &b.account, &self.state)?;
        self.broker().rate = Some(rate);
        Ok(())
    }

    /// What a strategy's broker does with a bar ahead of the script
    /// (`_executeIterations`; DESIGN.md §1.16).
    fn fill_orders(&mut self) -> Result<(), RunError> {
        let now = self.state.now();
        self.broker().next_bar(now);
        if self.broker().needs_rate() {
            self.read_rate()?;
        }
        self.broker().begin();
        let finer = match self.broker().config.bar_magnifier {
            true => self.finer_way(),
            false => None,
        };
        let b = self.broker();
        if let Some(way) = &finer {
            b.take_path(way);
        }
        match finer {
            way if b.config.calc_on_order_fills => {
                let way = way.unwrap_or_else(|| b.way());
                self.calculate_on_fills(&way)?;
            }
            Some(way) => b.magnified_fills(&way),
            None => b.fills(),
        }
        self.broker().end_fills();
        Ok(())
    }

    /// The same on an update of a live chart: whether the script is to be calculated on a
    /// fill (`calc_on_order_fills`).
    fn meet_prices(&mut self) -> Result<bool, RunError> {
        let now = self.state.now();
        let met = self.meets;
        self.broker().next_bar(now);
        if self.broker().needs_rate() {
            self.read_rate()?;
        }
        let b = self.broker();
        let before = b.filled_so_far();
        b.update_fills(met);
        b.end_fills();
        Ok(b.config.calc_on_order_fills && b.filled_so_far() > before)
    }

    /// `stockMagnifiedPath`: the way of the bar's price through its finer bars.
    fn finer_way(&mut self) -> Option<Vec<f64>> {
        let state = &self.state;
        if self.finer.is_none() {
            let frame = finer::timeframe_of(&state.syminfo.timeframe);
            let read = frame.and_then(|f| self.requests.as_ref()?.finer(f, state));
            self.finer = Some(match read {
                Some(finer) => FinerBars::new(&state.bars.bars, &finer.bars),
                None => FinerBars::default(),
            });
        }
        let bar = state.strategy.as_ref()?.candle();
        self.finer.as_ref()?.way(state.idx, &bar)
    }

    /// `_processBarWithOrderFills`: the bar in the parts of its way, the script
    /// run again behind each on which an order was filled, but the last.
    fn calculate_on_fills(&mut self, way: &[f64]) -> Result<(), RunError> {
        let mut before = None;
        let mut again = false;
        for f in 0..way.len() {
            let filled = self.broker().fill_leg(way, f) || again;
            again = false;
            if f + 1 == way.len() || !filled {
                continue;
            }
            if before.is_none() {
                before = Some(self.keep(false)?);
            }
            let plots = self.state.plots.lengths();
            let drawings = self.state.drawings.keep(false);
            self.state.drawings.begin(self.state.idx);
            self.state.tick += 1;
            let queue = self.broker().begin_calculation(way[f]);
            self.state.alerts.counter = 0;
            self.exec(&self.program.main)?;
            again = self.broker().end_calculation(way, f, queue);
            self.state.plots.cut(&plots);
            self.state.drawings.roll_back(&drawings);
            if let Some(before) = &before {
                self.put_back(before)?;
            }
        }
        if before.is_some() {
            self.state.tick += 1;
        }
        Ok(())
    }

    /// `_snapshotVarState`.
    /// `records`: the records of arguments and the states of `ta.*` too, which a
    /// calculation on a fill leaves as they are.
    fn keep(&self, records: bool) -> Result<Before<'p>, RunError> {
        let program = self.program;
        let mut contents = Contents::new(&program.types);
        let mut keep = |slot: SlotId, store: &Store| {
            let info = &program.slots[slot as usize];
            if info.varip {
                // It stays, and so does what is in a collection; of an object the
                // fields that are no `varip` go back.
                contents.keep_fields(store.current())?;
            }
            if info.kind == SlotKind::Record && !records || info.varip {
                return Ok(None);
            }
            if info.kind == SlotKind::Var && store.created() {
                contents.keep(store.current())?;
            }
            Ok(Some(store.keep()))
        };
        let stores = self.stores().iter().enumerate();
        let stores = stores
            .map(|(slot, s)| keep(slot as SlotId, s))
            .collect::<Result<_, _>>()?;
        let mut frames = Vec::with_capacity(self.frames.len());
        for frame in &self.frames {
            let slots = &program.functions[frame.func as usize].slots;
            let kept = slots
                .iter()
                .zip(self.frame_stores(frame))
                .map(|(slot, s)| keep(*slot, s));
            frames.push(kept.collect::<Result<_, _>>()?);
        }
        let copy = |s: &TaState| s.as_ref().map(|s| (**s).copy());
        if let Some(requests) = self.requests.as_ref().filter(|_| records) {
            requests.keep_given();
        }
        Ok(Before {
            stores,
            frames,
            contents,
            rest: records.then(|| Rest {
                states: self.ta.iter().map(copy).collect(),
                plots: self.state.plots.lengths(),
                drawings: self.state.drawings.keep(true),
            }),
        })
    }

    /// `_restoreVarState`.
    fn put_back(&mut self, before: &Before<'p>) -> Result<(), RunError> {
        before.contents.put_back()?;
        let program = self.program;
        let goes_back = |slot: SlotId| {
            let info = &program.slots[slot as usize];
            (info.kind != SlotKind::Record || before.rest.is_some()) && !info.varip
        };
        let own = &mut self.stores[..program.slots.len()];
        for (slot, store) in own.iter_mut().enumerate() {
            if goes_back(slot as SlotId) {
                store.put_back(before.stores[slot].as_ref());
            }
        }
        for (i, frame) in self.frames.iter().enumerate() {
            let slots = &program.functions[frame.func as usize].slots;
            let own = &mut self.stores[frame.stores..];
            for (k, (slot, store)) in slots.iter().zip(own).enumerate() {
                if goes_back(*slot) {
                    store.put_back(before.frames.get(i).and_then(|f| f[k].as_ref()));
                }
            }
        }
        if let Some(rest) = &before.rest {
            for (i, state) in self.ta.iter_mut().enumerate() {
                let kept = rest.states.get(i).and_then(Option::as_ref);
                let mut kept = kept.map(|s| (**s).copy());
                if let (Some(kept), Some(gone)) = (&mut kept, state.as_mut()) {
                    (**kept).take_over(&mut **gone);
                }
                *state = kept;
            }
            self.state.plots.cut(&rest.plots);
            self.state.drawings.roll_back(&rest.drawings);
            if let Some(requests) = &self.requests {
                requests.take_back();
            }
        }
        Ok(())
    }

    /// And behind it.
    fn close_bar(&mut self) -> Result<(), RunError> {
        let b = self.broker();
        if b.needs_rate() && !(b.open().is_empty() && b.orders().is_empty()) {
            self.read_rate()?;
        }
        self.broker().close_bar();
        Ok(())
    }

    #[inline]
    fn step(&mut self, step: &'p Step) -> Result<(), RunError> {
        match step {
            Step::Capture { expr } => {
                let value = self.eval(expr)?;
                self.captured.write(self.state.idx, &value)?;
            }
            // Only the compiler has these.
            Step::Operand(_) => unreachable!("an operand in a program"),
            Step::Temp { id, expr } => {
                let value = self.eval(expr)?;
                let old = std::mem::replace(&mut self.temps[*id as usize], value);
                self.retire(old);
            }
            Step::Record {
                slot,
                temp,
                expr,
                any,
            } => {
                let value = self.eval(expr)?;
                let passed = !any && passes(&value);
                if !passed {
                    self.store_mut(*slot).record(value.clone());
                }
                self.passed[*temp as usize] = passed;
                self.temps[*temp as usize] = value;
            }
        }
        Ok(())
    }

    fn exec(&mut self, body: &'p Body) -> Result<Flow, RunError> {
        for stmt in &body.stmts {
            for step in &stmt.prelude {
                self.step(step)?;
            }
            match &stmt.kind {
                StmtKind::Init { slot, value } => {
                    let value = self.eval(value)?;
                    let old = self.store_mut(*slot).init(value);
                    self.retire(old);
                }
                StmtKind::InitVar { slot, value } => {
                    if !self.store(*slot).created() {
                        let value = self.eval(value)?;
                        self.store_mut(*slot).init_var(value);
                    }
                }
                StmtKind::Set { slot, value } => {
                    let value = self.eval(value)?;
                    self.store_mut(*slot).set(value);
                }
                StmtKind::SetLocal { local, value } => {
                    let value = self.eval(value)?;
                    self.locals[*local as usize] = value;
                }
                StmtKind::SetField {
                    object,
                    udt,
                    field,
                    value,
                    guard,
                    op,
                    into,
                } => {
                    let v = self.set_field(object, *udt, *field, value, *guard, *op)?;
                    if let Some(local) = into {
                        self.locals[*local as usize] = v;
                    }
                }
                StmtKind::Expr(expr) => {
                    self.eval(expr)?;
                }
                StmtKind::If {
                    test,
                    then,
                    otherwise,
                } => {
                    let flow = if self.truth(test)? {
                        self.exec(then)?
                    } else if let Some(otherwise) = otherwise {
                        self.exec(otherwise)?
                    } else {
                        Flow::Normal
                    };
                    if !matches!(flow, Flow::Normal) {
                        return Ok(flow);
                    }
                }
                StmtKind::For(f) => {
                    if let Some(flow) = self.for_to(f)? {
                        return Ok(flow);
                    }
                }
                StmtKind::ForIn(f) => {
                    if let Some(v) = self.for_in(f)? {
                        return Ok(v);
                    }
                }
                StmtKind::While { test, body } => {
                    if let Some(flow) = self.while_so(test, body)? {
                        return Ok(flow);
                    }
                }
                StmtKind::Break => return Ok(Flow::Break),
                StmtKind::Continue => return Ok(Flow::Continue),
                StmtKind::Return(expr) => {
                    let value = self.eval(expr)?;
                    return Ok(Flow::Return(value));
                }
            }
        }
        Ok(Flow::Normal)
    }

    /// `for i = from to to by step`. `Some(flow)` when the body returned.
    #[inline(never)]
    fn for_to(&mut self, f: &'p ForLoop) -> Result<Option<Flow>, RunError> {
        let mut i = self.eval(&f.from)?;
        // The end may name the counter (`for i = 0 to i`).
        let counter = f.counter as usize;
        self.locals[counter] = i.clone();
        let to = self.eval(&f.to)?;
        let up = ops::native_compare(BinOp::Le, &i, &to);
        let step = match &f.step {
            Some(s) => {
                let s = self.eval(s)?;
                Some(self.loop_step(s)?)
            }
            None => None,
        };
        let deadline = self.deadline();
        loop {
            let to = self.eval(&f.to)?;
            let go = if up {
                ops::native_compare(BinOp::Le, &i, &to)
            } else {
                ops::native_compare(BinOp::Ge, &i, &to)
            };
            if !go {
                break;
            }
            self.check_loop(&deadline)?;
            match self.exec(&f.body)? {
                Flow::Break => break,
                Flow::Return(v) => return Ok(Some(Flow::Return(v))),
                Flow::Normal | Flow::Continue => {}
            }
            i = match (&step, up) {
                (Some(s), true) => {
                    let v = ops::js_add(&i, s);
                    self.check_string_length(&v)?;
                    v
                }
                (Some(s), false) => Value::Num(ops::arith(BinOp::Sub, &i, s)),
                (None, true) => Value::Num(i.to_number() + 1.0),
                (None, false) => Value::Num(i.to_number() - 1.0),
            };
            self.locals[counter] = i.clone();
        }
        self.check_loop_end(&deadline)?;
        Ok(None)
    }

    #[inline(never)]
    fn while_so(&mut self, test: &'p Expr, body: &'p Body) -> Result<Option<Flow>, RunError> {
        let deadline = self.deadline();
        while self.truth(test)? {
            self.check_loop(&deadline)?;
            match self.exec(body)? {
                Flow::Break => break,
                Flow::Return(v) => return Ok(Some(Flow::Return(v))),
                Flow::Normal | Flow::Continue => {}
            }
        }
        self.check_loop_end(&deadline)?;
        Ok(None)
    }

    /// `for (const x of $.iter(id))`: the array iterator reads the live
    /// array at every step. `Some(flow)` when the body returned.
    #[inline(never)]
    fn for_in(&mut self, f: &'p ForInLoop) -> Result<Option<Flow>, RunError> {
        let collection = self.eval(&f.iterable)?;
        let deadline = self.deadline();
        let object = match collection {
            Value::Obj(o) => o,
            Value::Undef | Value::Null => {
                self.check_loop_end(&deadline)?;
                return Ok(None);
            }
            _ if f.entries => {
                self.check_loop_end(&deadline)?;
                return Ok(None);
            }
            _ => return Err(RunError::new(NOT_ITERABLE)),
        };
        let mut i = 0usize;
        loop {
            let item = next_item(&object, &mut i)?;
            let Some((key, item)) = item else {
                break;
            };
            self.check_loop(&deadline)?;
            if let Some(ix) = f.index {
                self.locals[ix as usize] = key;
            }
            self.locals[f.value as usize] = item;
            i += 1;
            match self.exec(&f.body)? {
                Flow::Break => break,
                Flow::Return(v) => return Ok(Some(Flow::Return(v))),
                Flow::Normal | Flow::Continue => {}
            }
        }
        self.check_loop_end(&deadline)?;
        Ok(None)
    }

    /// `T.new(args)`: the written fields, then the defaults, then the
    /// type's completion of missing values (`Type.new` of the bundle).
    fn new_object(&mut self, udt: u32, args: &'p [(u32, Expr)]) -> Result<Value, RunError> {
        let info: &UdtInfo = &self.program.types[udt as usize];
        let mut supplied: Vec<Option<Value>> = vec![None; info.fields.len()];
        for (field, arg) in args {
            let v = self.eval(arg)?;
            supplied[*field as usize] = Some(v);
        }
        let values = info
            .fields
            .iter()
            .zip(supplied)
            .map(|(f, v)| {
                let v = v.or_else(|| f.default.clone()).unwrap_or(Value::Undef);
                match f.kind {
                    FieldKind::Str if v.is_missing() => Value::str(""),
                    FieldKind::Num if matches!(v, Value::Undef) => Value::NA,
                    FieldKind::Bool if v.is_missing() => Value::Bool(false),
                    _ => v,
                }
            })
            .collect();
        Ok(UdtObject::new(udt, info.names.clone(), values).into_value())
    }

    /// A polyline was made: the limit's oldest go, those that a `var` of the
    /// script or of a call path holds last.
    #[cold]
    fn settle_polylines(&mut self) {
        let slots = &self.program.slots;
        let is_var = |slot: SlotId| slots[slot as usize].kind == SlotKind::Var;
        let polyline = |store: &Store| match store.current() {
            Value::Obj(o) if matches!(&*o.borrow(), Object::Polyline(_)) => Some(Rc::clone(o)),
            _ => None,
        };
        let (stores, frames) = (&self.stores, &self.frames);
        let functions = &self.program.functions;
        let script = &stores[..slots.len()];
        self.state.drawings.settle(|| -> Vec<ObjRef> {
            let global = script
                .iter()
                .enumerate()
                .filter(|(slot, _)| slots[*slot].func.is_none() && is_var(*slot as SlotId));
            let mut held: Vec<ObjRef> = global.filter_map(|(_, s)| polyline(s)).collect();
            for frame in frames {
                let own = functions[frame.func as usize].slots.iter();
                let vars = own
                    .zip(&stores[frame.stores..])
                    .filter(|(slot, _)| is_var(**slot));
                held.extend(vars.filter_map(|(_, s)| polyline(s)));
            }
            held
        });
    }

    /// `$.stockObjectReceiver(obj, "T.f")`: na is an error.
    fn object_guard(&self, object: &Value, udt: u32, field: u32) -> Result<(), RunError> {
        if object.is_missing() {
            let t = &self.program.types[udt as usize];
            let field = &t.names[field as usize];
            // A point's field goes by its name alone.
            let field = match udt {
                POINT => field.to_string(),
                _ => format!("{}.{field}", t.name),
            };
            return Err(RunError::new(format!(
                "Error on bar {}: Cannot access the '{field}' field of an undefined object. The object is 'na'.",
                self.state.idx
            )));
        }
        Ok(())
    }

    /// A JavaScript member read `object.name`.
    fn member(&self, object: &Value, name: &str) -> Result<Value, RunError> {
        match object {
            Value::Obj(o) => Ok(match &*o.borrow() {
                Object::Udt(u) => u
                    .names
                    .iter()
                    .position(|n| &**n == name)
                    .map_or(Value::Undef, |i| u.values[i].clone()),
                _ => Value::Undef,
            }),
            Value::Undef | Value::Null => Err(RunError::new(format!(
                "Cannot read properties of {object} (reading '{name}')"
            ))),
            _ => Ok(Value::Undef),
        }
    }

    #[inline(never)]
    fn set_field(
        &mut self,
        object: &'p Expr,
        udt: u32,
        field: u32,
        value: &'p Expr,
        guard: bool,
        op: Option<BinOp>,
    ) -> Result<Value, RunError> {
        let target = self.eval(object)?;
        if guard {
            self.object_guard(&target, udt, field)?;
        }
        let names = &self.program.types[udt as usize].names;
        let name = &names[field as usize];
        let v = match op {
            None => {
                let v = self.eval(value)?;
                if matches!(target, Value::Undef | Value::Null) {
                    return Err(RunError::new(format!(
                        "Cannot set properties of {target} (setting '{name}')"
                    )));
                }
                v
            }
            Some(op) => {
                let current = self.member(&target, name)?;
                let rhs = self.eval(value)?;
                let v = ops::binary(op, &current, &rhs);
                if op == BinOp::Add {
                    self.check_string_length(&v)?;
                }
                v
            }
        };
        // A primitive's property is not kept (sloppy mode).
        if let Value::Obj(o) = &target {
            if let Object::Udt(u) = &mut *o.borrow_mut() {
                let at = match Rc::ptr_eq(&u.names, names) {
                    true => Some(field as usize),
                    false => u.names.iter().position(|n| n == name),
                };
                if let Some(i) = at {
                    u.values[i] = v.clone();
                    u.own[i] = true;
                }
            }
        }
        Ok(v)
    }

    /// `$.stockLoopStep(step)`.
    fn loop_step(&self, step: Value) -> Result<Value, RunError> {
        if ops::native_compare(BinOp::Le, &step, &Value::Num(0.0)) {
            return Err(RunError::new(format!(
                "Error on bar {}: 'step' in loop must be greater than zero.",
                self.state.idx
            )));
        }
        Ok(step)
    }

    /// `$.stockHistoryOffset(value, limit, frame)`: the value itself, after
    /// the range check (RE10007/RE10008).
    fn checked_offset(
        &mut self,
        value: &'p Expr,
        limit: u32,
        frame: &Rc<str>,
    ) -> Result<f64, RunError> {
        let v = self.eval(value)?;
        let n = v.to_number();
        if n < 0.0 || n > f64::from(limit) {
            let (code, message) = if limit == 10000 {
                ("RE10007", "Invalid number of bars back specified in the history-referencing operator. It accepts a value between 0 and 10000.".to_string())
            } else {
                ("RE10008", format!("The script attempts to reference historical data that is too far from the current bar ({} bars back). The history-referencing length for the expression must be a value between 0 and 5000.", v.to_js_string()))
            };
            return Err(RunError::builtin(
                self.state.idx,
                code,
                &message,
                "[]",
                Some(frame),
            ));
        }
        Ok(n)
    }

    /// An offset as `$.get` uses it: `$.stockHistoryOffset`'s check for a
    /// tagged one, then na → 0 and truncation.
    fn offset(&mut self, offset: &'p Offset) -> Result<f64, RunError> {
        match offset {
            Offset::Const(n) => Ok(*n),
            Offset::Checked {
                value,
                limit,
                frame,
            } => {
                let v = self.eval(value)?;
                let n = v.to_number();
                if n < 0.0 || n > f64::from(*limit) {
                    let (code, message) = if *limit == 10000 {
                        ("RE10007", "Invalid number of bars back specified in the history-referencing operator. It accepts a value between 0 and 10000.".to_string())
                    } else {
                        ("RE10008", format!("The script attempts to reference historical data that is too far from the current bar ({} bars back). The history-referencing length for the expression must be a value between 0 and 5000.", v.to_js_string()))
                    };
                    return Err(RunError::builtin(
                        self.state.idx,
                        code,
                        &message,
                        "[]",
                        Some(frame),
                    ));
                }
                Ok(if n.is_nan() { 0.0 } else { n.trunc() })
            }
        }
    }

    /// Evaluates an expression: the smallest ones on the spot.
    #[inline(always)]
    fn eval(&mut self, expr: &'p Expr) -> Result<Value, RunError> {
        match expr {
            Expr::Const(Value::Num(n)) => Ok(Value::Num(*n)),
            Expr::Local(id) => Ok(self.locals[*id as usize].clone()),
            Expr::Now(place) => Ok(self.stores[self.find(*place)].now()),
            _ => self.eval_more(expr),
        }
    }

    /// The others: the common ones here, each of the rest in a function of its
    /// own, so that what they need of the machine's stack is not taken at every
    /// step down the tree.
    fn eval_more(&mut self, expr: &'p Expr) -> Result<Value, RunError> {
        match expr {
            Expr::Const(v) | Expr::Named { value: v, .. } => Ok(v.clone()),
            Expr::Temp(id) => Ok(self.temps[*id as usize].clone()),
            Expr::Local(id) => Ok(self.locals[*id as usize].clone()),
            Expr::Read { slot, offset } => {
                let k = self.offset(offset)?;
                Ok(self.store(*slot).get(k))
            }
            Expr::Series { series, offset } => {
                let k = self.offset(offset)?;
                let idx = self.state.idx as f64;
                Ok(if k < 0.0 || k > idx {
                    // Past the end, or before the first bar (`beforeStart`).
                    Value::NA
                } else {
                    Value::Num(self.state.bars.series(*series, (idx - k) as usize))
                })
            }
            Expr::Now(place) => Ok(self.stores[self.find(*place)].now()),
            Expr::Two { op, left, right } => self.two(*op, *left, *right),
            Expr::Price { series, back } => Ok(Value::Num(self.price(*series, *back))),
            Expr::Back { place, back } => Ok(self.stores[self.find(*place)].get(f64::from(*back))),
            Expr::Unary { op: UnOp::Not, arg } => Ok(Value::Bool(!self.truth(arg)?)),
            Expr::Unary { op, arg } => {
                let a = self.eval(arg)?;
                Ok(ops::unary(*op, &a))
            }
            Expr::Binary { op, left, right } => {
                let a = self.eval(left)?;
                let b = self.eval(right)?;
                if let (Value::Num(x), Value::Num(y)) = (&a, &b) {
                    return Ok(ops::numbers(*op, *x, *y));
                }
                self.binary(*op, a, b)
            }
            Expr::Native { op, left, right } => {
                let a = self.eval(left)?;
                let b = self.eval(right)?;
                Ok(Value::Bool(ops::native_compare(*op, &a, &b)))
            }
            Expr::Logical { and, left, right } => {
                let a = self.eval(left)?;
                if a.truthy() != *and {
                    return Ok(a);
                }
                self.eval(right)
            }
            Expr::Cond {
                test,
                then,
                otherwise,
            } => match self.truth(test)? {
                true => self.eval(then),
                false => self.eval(otherwise),
            },
            Expr::Call { f, site, args } => self.call_builtin(*f, *site, args),
            Expr::Ta {
                f,
                site,
                state,
                main,
                args,
            } => self.ta_call(*f, *site, *state, *main, args),
            Expr::Field {
                object,
                udt,
                field,
                guard,
            } => self.field(object, *udt, *field, *guard),
            Expr::RecordRead { slot, temp, offset } => self.record_read(*slot, *temp, offset),
            Expr::Record {
                slot,
                value,
                offset,
                typed,
            } => self.record(*slot, value, offset, *typed),
            Expr::CallUser {
                func,
                call,
                args,
                frame,
            } => self.call_path(*func, *call, args, frame.as_ref()),
            Expr::TupleGet { tuple, index } => self.tuple_get(tuple, *index),
            Expr::Tuple(items) => self.tuple(items),
            Expr::Method {
                f,
                site,
                receiver,
                args,
                optional,
            } => self.method(*f, *site, receiver, args, *optional),
            _ => self.eval_rare(expr),
        }
    }

    /// A collection's method, called on the collection.
    #[inline(never)]
    fn method(
        &mut self,
        f: BuiltinFn,
        site: u32,
        receiver: &'p Expr,
        args: &'p [Expr],
        optional: bool,
    ) -> Result<Value, RunError> {
        let object = self.eval(receiver)?;
        if let (Value::Obj(o), Some(quick)) = (&object, self.quick[site as usize]) {
            // The size and an element of an array, on the spot; whatever is not
            // plain is left to the built-in.
            match (quick, args) {
                (Quick::Size, []) => {
                    if let Object::Array(a) = &*o.borrow() {
                        if !a.is_view() {
                            return Ok(Value::Num(a.items.len() as f64));
                        }
                    }
                }
                (Quick::Get, [index]) => {
                    let i = self.eval(index)?;
                    if let (Value::Num(n), Object::Array(a)) = (&i, &*o.borrow()) {
                        if !a.is_view() && *n >= 0.0 && n.fract() == 0.0 {
                            if let Some(v) = a.items.get(*n as usize) {
                                return Ok(v.clone());
                            }
                        }
                    }
                    let site = &self.program.sites[site as usize];
                    return f(&mut self.state, site, &[object, i]);
                }
                _ => {}
            }
        }
        let site = &self.program.sites[site as usize];
        if optional {
            // `$.get(id, 0)?.get?.(...)`: only an object has the
            // method.
            if !matches!(object, Value::Obj(_)) {
                return Ok(Value::Undef);
            }
        } else if object.is_missing() && site.id.starts_with(CHAINED) {
            // A TypeError of JavaScript.
            let method = site.name.rsplit('.').next().unwrap_or("");
            return Err(RunError::new(match (&object, &site.id[CHAINED.len()..]) {
                (Value::Undef | Value::Null, _) => {
                    format!("Cannot read properties of {object} (reading '{method}')")
                }
                (_, "") => format!(
                    "not supported yet: a method of a na collection at {}:0",
                    site.line
                ),
                (_, of) => format!("{of}.{method} is not a function"),
            }));
        } else if object.is_missing() {
            // `stockNaMap`: the size of a na map is 0.
            if &*site.name == "map.size" {
                return Ok(Value::Num(0.0));
            }
            return Err(collection_na(self.state.idx, site));
        }
        self.call_method(f, site, object, args)
    }

    #[inline(never)]
    fn tuple(&mut self, items: &'p [Expr]) -> Result<Value, RunError> {
        let mut tuple = self.spare.pop().unwrap_or_default();
        for item in items {
            tuple.push(self.eval(item)?);
        }
        Ok(Value::Tuple(tuple))
    }

    /// A value nothing holds any more: a tuple's memory serves the next.
    #[inline(always)]
    fn retire(&mut self, old: Value) {
        if let Value::Tuple(tuple) = old {
            self.keep_spare(tuple);
        }
    }

    fn keep_spare(&mut self, tuple: Tuple) {
        if self.spare.len() < 32 {
            self.spare.extend(tuple.emptied());
        }
    }

    /// A price `back` bars ago; NaN before the first bar.
    #[inline(always)]
    fn price(&self, series: BuiltinSeries, back: u32) -> f64 {
        match self.state.idx.checked_sub(back as usize) {
            Some(idx) => self.state.bars.series(series, idx),
            None => f64::NAN,
        }
    }

    /// The number a small operand is; `None`: something else.
    #[inline(always)]
    fn leaf(&self, leaf: Leaf) -> Option<f64> {
        match leaf {
            Leaf::Now(place) => match self.stores[self.find(place)].current() {
                Value::Num(n) => Some(*n),
                _ => None,
            },
            Leaf::Num(n) => Some(n),
            Leaf::Price(series, back) => Some(self.price(series, back)),
        }
    }

    #[cold]
    fn leaf_value(&self, leaf: Leaf) -> Value {
        match leaf {
            Leaf::Now(place) => self.stores[self.find(place)].now(),
            Leaf::Num(n) => Value::Num(n),
            Leaf::Price(series, back) => Value::Num(self.price(series, back)),
        }
    }

    #[inline(always)]
    fn two(&mut self, op: BinOp, left: Leaf, right: Leaf) -> Result<Value, RunError> {
        if let (Some(x), Some(y)) = (self.leaf(left), self.leaf(right)) {
            return Ok(ops::numbers(op, x, y));
        }
        let (a, b) = (self.leaf_value(left), self.leaf_value(right));
        self.binary(op, a, b)
    }

    /// Whether an expression is true, without the value of what stands within it.
    fn truth(&mut self, expr: &'p Expr) -> Result<bool, RunError> {
        match expr {
            Expr::Logical { and, left, right } => match self.truth(left)? {
                a if a != *and => Ok(a),
                _ => self.truth(right),
            },
            Expr::Unary { op: UnOp::Not, arg } => Ok(!self.truth(arg)?),
            Expr::Binary { op, left, right } => {
                let a = self.eval(left)?;
                let b = self.eval(right)?;
                match ops::holds(*op, &a, &b) {
                    Some(holds) => Ok(holds),
                    None => Ok(self.binary(*op, a, b)?.truthy()),
                }
            }
            _ => Ok(self.eval(expr)?.truthy()),
        }
    }

    /// Two operands that are not both numbers.
    #[inline(never)]
    fn binary(&mut self, op: BinOp, a: Value, b: Value) -> Result<Value, RunError> {
        let value = ops::binary(op, &a, &b);
        if op == BinOp::Add {
            self.check_string_length(&value)?;
        }
        Ok(value)
    }

    #[inline(never)]
    fn call_path(
        &mut self,
        func: FuncId,
        call: u32,
        args: &'p [Expr],
        frame: Option<&Rc<str>>,
    ) -> Result<Value, RunError> {
        let base = self.push_args(args)?;
        self.call_user(func, call, base)
            .map_err(|e| e.through_call(frame))
    }

    #[inline(never)]
    fn record_read(
        &mut self,
        slot: SlotId,
        temp: TempId,
        offset: &'p Offset,
    ) -> Result<Value, RunError> {
        let k = self.offset(offset)?;
        if self.passed[temp as usize] {
            return Ok(self.temps[temp as usize].clone());
        }
        let store = self.store(slot);
        Ok(store.get_with(k, matches!(store.current(), Value::Bool(_))))
    }

    #[inline(never)]
    fn record(
        &mut self,
        slot: SlotId,
        value: &'p Expr,
        offset: &'p Offset,
        typed: bool,
    ) -> Result<Value, RunError> {
        let v = self.eval(value)?;
        let k = self.offset(offset)?;
        if passes(&v) {
            return Ok(v);
        }
        let before_false = typed && matches!(v, Value::Bool(_));
        let store = self.store_mut(slot);
        store.record(v);
        Ok(store.get_with(k, before_false))
    }

    #[inline(never)]
    fn field(
        &mut self,
        object: &'p Expr,
        udt: u32,
        field: u32,
        guard: bool,
    ) -> Result<Value, RunError> {
        let o = self.eval(object)?;
        let names = &self.program.types[udt as usize].names;
        if let Value::Obj(o) = &o {
            if let Object::Udt(u) = &*o.borrow() {
                // An object of this very type has the field in its place.
                if Rc::ptr_eq(&u.names, names) {
                    return Ok(u.values[field as usize].clone());
                }
            }
        }
        if guard {
            self.object_guard(&o, udt, field)?;
        }
        self.member(&o, &names[field as usize])
    }

    #[inline(never)]
    fn tuple_get(&mut self, tuple: &'p Expr, index: usize) -> Result<Value, RunError> {
        match self.eval(tuple)? {
            Value::Tuple(items) => Ok(items.get(index).cloned().unwrap_or(Value::Undef)),
            // A JavaScript member of `undefined`/`null` is a TypeError.
            v @ (Value::Undef | Value::Null) => Err(RunError::new(format!(
                "Cannot read properties of {} (reading '{index}')",
                v
            ))),
            _ => Ok(Value::Undef),
        }
    }

    #[inline(never)]
    fn eval_rare(&mut self, expr: &'p Expr) -> Result<Value, RunError> {
        Ok(match expr {
            Expr::Env(i) => match self.state.env.get(*i as usize) {
                Some(EnvValue::Forecast(space, field)) => match &self.requests {
                    Some(requests) => Value::Num(requests.forecast(space, field)?),
                    None => return Err(RunError::new(NO_DATA)),
                },
                _ => self.environment(*i),
            },
            Expr::Leftover => Value::Undef,
            Expr::BarState(state) => Value::Bool(self.state.bar_state(*state)),
            Expr::New { udt, args } => self.new_object(*udt, args)?,
            Expr::First { iterable, entries } => {
                let first = match self.eval(iterable)? {
                    Value::Obj(o) => next_item(&o, &mut 0)?,
                    Value::Undef | Value::Null => None,
                    _ if *entries => None,
                    _ => return Err(RunError::new(NOT_ITERABLE)),
                };
                match (first, entries) {
                    (Some((key, item)), true) => Value::tuple(vec![key, item]),
                    (Some((_, item)), false) => item,
                    (None, true) => Value::tuple(Vec::new()),
                    (None, false) => Value::Undef,
                }
            }
            Expr::CopyObject(object) => match self.eval(object)? {
                Value::Obj(o) => match &*o.borrow() {
                    Object::Udt(u) => u.copy().into_value(),
                    _ => Value::Undef,
                },
                _ => Value::Undef,
            },
            Expr::ToTuple { value, arity, .. } => match self.eval(value)? {
                Value::Tuple(items) => match items.first() {
                    Some(Value::Tuple(inner)) => Value::Tuple(inner.clone()),
                    _ => Value::Tuple(items),
                },
                _ => Value::tuple(vec![Value::NA; *arity]),
            },
            Expr::Data { kind, site, args } => {
                let mut values = Vec::with_capacity(args.len());
                for arg in args {
                    values.push(self.eval(arg)?);
                }
                let Some(requests) = &self.requests else {
                    return Err(RunError::new(NO_DATA));
                };
                let call = DataCall {
                    kind: *kind,
                    site: *site,
                    args: &values,
                    state: &self.state,
                    frame: self.frame,
                    frames: &self.frames,
                };
                match kind {
                    DataKind::Footprint => requests.footprint(&call)?,
                    _ => Value::Num(requests.data(&call)?),
                }
            }
            Expr::Skipped {
                site,
                symbol,
                timeframe,
                value,
            } => {
                let symbol = self.eval(symbol)?;
                let timeframe = self.eval(timeframe)?;
                if self.goes_on || self.state.bars.is_forming() {
                    self.meet(*site, &symbol, &timeframe)?;
                }
                self.eval(value)?
            }
            Expr::Request {
                site,
                symbol,
                timeframe,
                options,
                operand,
            } => {
                let symbol = self.eval(symbol)?;
                let timeframe = self.eval(timeframe)?;
                let request = &self.program.requests[*site as usize];
                let bare = request.object.is_some()
                    && request.everywhere
                    && matches!(self.temps[*operand as usize], Value::Obj(_));
                let (mut depth, mut currency) = (None, None);
                let mut flags = Flags::of(request);
                for (option, e) in options {
                    let value = self.eval(e)?;
                    match option {
                        RequestOption::Count => depth = Some(value),
                        RequestOption::Currency => currency = Some(value),
                        option => flags.set(*option, &value),
                    }
                }
                if self.goes_on || self.state.bars.is_forming() {
                    self.meet(*site, &symbol, &timeframe)?;
                }
                let Some(requests) = &self.requests else {
                    return Err(RunError::new("not supported yet: request.security() here"));
                };
                requests.security(&SecurityCall {
                    index: *site,
                    site: request,
                    symbol: &symbol,
                    timeframe: &timeframe,
                    depth: depth.as_ref().filter(|_| !bare),
                    currency: currency.as_ref().filter(|_| !bare),
                    flags: if bare { Flags::default() } else { flags },
                    bare,
                    state: &self.state,
                    frame: self.frame,
                    frames: &self.frames,
                })?
            }
            _ => unreachable!("evaluated above"),
        })
    }

    /// Reads a year of the exchange's calendar; `false`: it is read behind this
    /// pass, and what needs it is na until then.
    #[cold]
    fn read_year(&self, year: i64) -> Result<bool, RunError> {
        let Some(requests) = &self.requests else {
            return Err(RunError::new(
                "not supported yet: the exchange's calendar here",
            ));
        };
        let Some(days) = requests.calendar(year)? else {
            return Ok(false);
        };
        self.state.clock.years.borrow_mut().insert(year, days);
        Ok(true)
    }

    /// `recordRequest` of `web/src/pine-requests.ts`.
    fn meet(&mut self, site: u32, symbol: &Value, timeframe: &Value) -> Result<(), RunError> {
        if self.program.fixed_requests {
            return Ok(());
        }
        let (Value::Str(symbol), Value::Str(timeframe)) = (symbol, timeframe) else {
            return Ok(());
        };
        let key = (
            site,
            self.frame,
            symbol.as_str().to_string(),
            timeframe.as_str().to_string(),
        );
        if self.met.insert(key) && self.state.realtime() {
            return Err(RunError::new(
                "Pine 即時資料請求只能使用歷史 K 棒已存取的資料集與運算式",
            ));
        }
        Ok(())
    }

    /// A stateful built-in (`crate::ta`): `ta.param` of every argument in
    /// order (records written), then the built-in with its site's state.
    fn ta_call(
        &mut self,
        f: crate::ta::TaFn,
        site: u32,
        state: u32,
        main: bool,
        args: &'p [TaArg],
    ) -> Result<Value, RunError> {
        match args.len() {
            0 => self.ta_few::<0>(f, site, state, main, args),
            1 => self.ta_few::<1>(f, site, state, main, args),
            2 => self.ta_few::<2>(f, site, state, main, args),
            3 => self.ta_few::<3>(f, site, state, main, args),
            4 => self.ta_few::<4>(f, site, state, main, args),
            5 => self.ta_few::<5>(f, site, state, main, args),
            6 => self.ta_few::<6>(f, site, state, main, args),
            7 => self.ta_few::<7>(f, site, state, main, args),
            8 => self.ta_few::<8>(f, site, state, main, args),
            _ => unreachable!("a stateful built-in of more than eight arguments"),
        }
    }

    #[inline(never)]
    fn ta_few<const N: usize>(
        &mut self,
        f: crate::ta::TaFn,
        site: u32,
        state: u32,
        main: bool,
        args: &'p [TaArg],
    ) -> Result<Value, RunError> {
        // A value without a series, and how far back the series starts.
        let mut values: [(Option<Value>, f64); N] = [const { (None, 0.0) }; N];
        for (value, arg) in values.iter_mut().zip(args) {
            // `const temp = $.stockHistoryOffset(...)` first, then
            // `ta.param(x, temp)`: na is the series itself (offset 0).
            value.1 = match &arg.dynamic {
                None => arg.offset,
                Some(Offset::Checked {
                    value,
                    limit,
                    frame,
                }) => {
                    let n = self.checked_offset(value, *limit, frame)?;
                    if n.is_nan() {
                        0.0
                    } else {
                        n
                    }
                }
                Some(Offset::Const(n)) => *n,
            };
            match &arg.source {
                TaSource::Record { slot, value } => {
                    let v = self.eval(value)?;
                    self.store_mut(*slot).record(v);
                }
                TaSource::Value(v) => value.0 = Some(self.eval(v)?),
                TaSource::Series(_) | TaSource::Slot(_) => {}
            }
        }
        let state = state as usize + if main { 0 } else { self.own_ta };
        let mut taken = self.ta[state].take();
        let idx = self.state.idx;
        let mut at = args.iter().zip(values);
        let series: [TaSeries<'_>; N] = std::array::from_fn(|_| {
            let (arg, (value, offset)) = at.next().expect("an argument");
            match (&arg.source, value) {
                (_, Some(v)) => TaSeries::Value(v),
                (TaSource::Series(series), None) => TaSeries::Bars {
                    bars: &self.state.bars,
                    idx,
                    series: *series,
                    offset,
                },
                (TaSource::Slot(slot) | TaSource::Record { slot, .. }, None) => TaSeries::Store {
                    store: self.store(*slot),
                    offset,
                },
                (TaSource::Value(_), None) => TaSeries::Value(Value::Undef),
            }
        });
        let result = f(&mut TaCall {
            idx,
            tick: self.state.tick,
            bars: &self.state.bars,
            site: &self.program.sites[site as usize],
            state: &mut taken,
            args: &series,
            syminfo: &self.state.syminfo,
        });
        drop(series);
        self.ta[state] = taken;
        result
    }

    fn deadline(&mut self) -> Deadline {
        self.clock = Instant::now();
        Deadline {
            at: self.clock + LOOP_LIMIT,
            requests: self
                .requests
                .as_ref()
                .map_or(Duration::ZERO, |r| r.elapsed()),
        }
    }

    /// `$.stockCheckLoop(deadline)` ahead of a turn. The clock is read at every
    /// sixty-fourth turn of whatever loop and behind each loop
    /// ([`Vm::check_loop_end`]): reading it costs more than a short turn.
    #[inline]
    fn check_loop(&mut self, deadline: &Deadline) -> Result<(), RunError> {
        self.turns = self.turns.wrapping_add(1);
        if self.turns.is_multiple_of(64) {
            self.clock = Instant::now();
        }
        match self.clock <= deadline.at {
            true => Ok(()),
            false => self.check_loop_end(deadline),
        }
    }

    /// The same by the time of now.
    fn check_loop_end(&mut self, deadline: &Deadline) -> Result<(), RunError> {
        self.clock = Instant::now();
        if self.clock <= deadline.at {
            return Ok(());
        }
        let requests = self
            .requests
            .as_ref()
            .map_or(Duration::ZERO, |r| r.elapsed());
        if self.clock > deadline.at + (requests - deadline.requests) {
            return Err(too_long());
        }
        Ok(())
    }

    /// `$.stockCheckStringLength` (`web/pine-execution-build.ts:563-568`,
    /// §4 T15).
    fn check_string_length(&self, value: &Value) -> Result<(), RunError> {
        if let Value::Str(s) = value {
            let length = s.utf16_len();
            if length > MAX_STRING_LENGTH {
                return Err(RunError::new(format!(
                    "Error on bar {}: String is too long {length}, max allowed length is {MAX_STRING_LENGTH}.",
                    self.state.idx
                )));
            }
        }
        Ok(())
    }

    /// The program's series stores, by slot.
    pub fn stores(&self) -> &[Store] {
        &self.stores[..self.program.slots.len()]
    }

    pub fn into_state(self) -> State {
        self.state
    }
}

/// What `Context.param` hands back instead of recording it: a string, null
/// and an object, whose history is then the value itself. Not for the
/// history of an expression, which records them all (§4 T167).
fn passes(value: &Value) -> bool {
    matches!(value, Value::Str(_) | Value::Null | Value::Obj(_))
}

/// `stockCollectionReceiver` of a na collection: RE10052 (array), RE10053
/// (matrix), RE10037 (map), with the call's frame.
/// The key of a method called on what an expression gives, with nothing that
/// checks it (`x.v.size()` of a JavaScript local, `f().v.size()`); then how V8
/// writes that expression, where it is known.
pub const CHAINED: &str = "chained ";

pub fn collection_na(bar: usize, site: &CallSite) -> RunError {
    let kind = site.name.split('.').next().unwrap_or("array");
    let code = match kind {
        "matrix" => "RE10053",
        "map" => "RE10037",
        _ => "RE10052",
    };
    RunError::builtin(
        bar,
        code,
        &format!("Cannot call {kind} methods when id of {kind} is na."),
        &site.name,
        site.frame.as_ref(),
    )
}

fn too_long() -> RunError {
    RunError::new(LOOP_TOO_LONG)
}

/// `$.stockLoopDeadline()`: when a loop has run too long. The time of the
/// requests made in it does not count.
struct Deadline {
    at: Instant,
    requests: Duration,
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::bars::Bar;
    use crate::ir::{SlotInfo, SlotKind, Stmt};

    fn one_bar() -> BarData {
        BarData::new(vec![Bar {
            time: 0.0,
            close_time: 1.0,
            open: 1.0,
            high: 1.0,
            low: 1.0,
            close: 1.0,
            volume: 1.0,
        }])
    }

    #[test]
    fn string_length_limit() {
        let long = "a".repeat(MAX_STRING_LENGTH);
        let program = Program {
            main: Body {
                stmts: vec![
                    Stmt {
                        prelude: vec![],
                        kind: StmtKind::Init {
                            slot: 0,
                            value: Expr::Const(Value::str(&long)),
                        },
                        line: 3,
                    },
                    Stmt {
                        prelude: vec![],
                        kind: StmtKind::Set {
                            slot: 0,
                            value: Expr::Binary {
                                op: BinOp::Add,
                                left: Box::new(Expr::Read {
                                    slot: 0,
                                    offset: Offset::Const(0.0),
                                }),
                                right: Box::new(Expr::Const(Value::str("é"))),
                            },
                        },
                        line: 4,
                    },
                ],
            },
            slots: vec![SlotInfo {
                varip: false,
                titles: None,
                name: "glb1_s".into(),
                kind: SlotKind::Let,
                history: 0,
                func: None,
                index: 0,
            }],
            ..Program::default()
        };
        let mut vm = Vm::new(&program, one_bar());
        let err = vm.run().unwrap_err();
        assert_eq!(
            err.message,
            "Error on bar 0: String is too long 40961, max allowed length is 40960."
        );
    }

    #[test]
    fn logical_operators_return_operands() {
        let program = Program::default();
        let and = Expr::Logical {
            and: true,
            left: Box::new(Expr::Const(Value::NA)),
            right: Box::new(Expr::Const(Value::Bool(true))),
        };
        let or = Expr::Logical {
            and: false,
            left: Box::new(Expr::Const(Value::str(""))),
            right: Box::new(Expr::Const(Value::Num(2.0))),
        };
        let mut vm = Vm::new(&program, one_bar());
        assert!(matches!(vm.eval(&and).unwrap(), Value::Num(n) if n.is_nan()));
        assert!(matches!(vm.eval(&or).unwrap(), Value::Num(n) if n == 2.0));
    }
}
