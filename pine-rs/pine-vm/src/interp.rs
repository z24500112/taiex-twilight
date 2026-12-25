// SPDX-License-Identifier: AGPL-3.0-only

//! The interpreter and the bar loop (DESIGN.md §1.2, §2.4).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;
use std::time::{Duration, Instant};

use crate::again::{lasting, Contents};
use crate::bars::BarData;
use crate::broker::finer::{self, FinerBars};
use crate::broker::{Broker, Candle, Now};
use crate::ir::{
    Body, CallSite, Capture, DataKind, Expr, ForInLoop, FuncId, Offset, Program, RequestOption,
    SlotId, Step, StmtKind, TaArg, TaSource,
};
use crate::ir::{FieldKind, SlotKind, UdtInfo};
use crate::object::{ElemKind, ObjRef, Object, UdtObject, POINT};
use crate::ops::{self, BinOp};
use crate::plots::PlotStore;
use crate::request::{Captured, DataCall, Flags, Requests, SecurityCall};
use crate::store::{Kept, Store};
use crate::ta::{TaCall, TaSeries, TaState};
use crate::value::Value;

/// A built-in's implementation: the run state, the call site, the argument
/// values (one per entry of `CallSite::params`).
pub type BuiltinFn = fn(&mut State, &CallSite, &[Value]) -> Result<Value, RunError>;

/// A runtime error with the text the JavaScript engine reports.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RunError {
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

impl RunError {
    pub fn new(message: impl Into<String>) -> RunError {
        RunError {
            message: message.into(),
            frames: Vec::new(),
            year: None,
            status: None,
            rate: false,
        }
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
        RunError {
            message: format!("{code} · Error on bar {bar}: {message}{location}{main}"),
            frames: frame.map(|f| vec![Rc::clone(f)]).unwrap_or_default(),
            year: None,
            status: None,
            rate: false,
        }
    }

    /// `stockAppendBuiltinFrame(error, frame)`: a tagged user call the error
    /// leaves names the builtin's frame (the first time) and its own.
    pub fn through_call(mut self, frame: Option<&Rc<str>>) -> RunError {
        let Some(frame) = frame else {
            return self;
        };
        if self.frames.is_empty() {
            return self;
        }
        if self.frames.len() == 1 {
            let first = Rc::clone(&self.frames[0]);
            self.message.push_str(" at ");
            self.message.push_str(&first);
        }
        self.message.push_str(" at ");
        self.message.push_str(frame);
        self.frames.push(Rc::clone(frame));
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
    /// `Date.now()`, the same for the whole run.
    pub now: f64,
    pub years: RefCell<HashMap<i64, Rc<SessionYear>>>,
    /// The sessions of a year ahead of each of its days, by how they are
    /// counted (`pine-std/src/projection.rs`).
    pub counts: RefCell<HashMap<String, Vec<i64>>>,
}

impl Clock {
    pub fn at(now: f64) -> Clock {
        Clock {
            now,
            ..Clock::default()
        }
    }

    /// The calendar's entry of a day; an error that asks for its year when
    /// that has not been read.
    pub fn session(&self, day: i64) -> Result<Option<SessionDay>, RunError> {
        let year = crate::calendar::civil(day as f64).0 as i64;
        match self.years.borrow().get(&year) {
            Some(days) => Ok(days.get(&day).copied()),
            None => Err(RunError {
                year: Some(year),
                ..RunError::new("not supported yet: the exchange's calendar here")
            }),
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
    pub clock: Rc<Clock>,
    /// `context.strategy`, once `strategy()` ran.
    pub strategy: Option<Box<Broker>>,
}

/// A value of the market or the chart.
#[derive(Debug, Clone)]
pub enum EnvValue {
    Const(Value),
    /// `session.isfirstbar`, `session.islastbar`.
    FirstOfDay,
    LastOfDay,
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
            clock: Rc::default(),
            strategy: None,
        }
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
    /// The function's slots, in frame order.
    pub stores: Vec<Store>,
    /// The states of the function's stateful built-in sites on this path.
    pub ta: Vec<TaState>,
}

/// The frame the script's body runs in.
pub const MAIN: u32 = u32::MAX;

/// One run of a program over the bars.
pub struct Vm<'p> {
    program: &'p Program,
    pub state: State,
    stores: Vec<Store>,
    temps: Vec<Value>,
    /// For each record temporary: `$.param` returned its argument itself (a
    /// string or `null`), not a series over the record.
    passed: Vec<bool>,
    locals: Vec<Value>,
    /// The frames of the call paths, in creation order (`context.lctx`).
    frames: Vec<Frame>,
    /// `(caller's frame, call)` to the callee's frame: the interned call
    /// paths (`parent + '|' + id`).
    paths: HashMap<(u32, u32), u32>,
    /// The frame of the code running now (`MAIN` for the script body).
    frame: u32,
    /// The states of the script body's stateful built-in sites.
    ta: Vec<TaState>,
    /// What answers the script's requests (`None`: nothing does).
    requests: Option<&'p dyn Requests>,
    /// What a slice captures ([`Step::Capture`]).
    captured: Captured,
    /// The requests met so far, where the last bar is still forming
    /// ([`Expr::Skipped`]).
    met: HashSet<(u32, u32, String, String)>,
    /// The finer bars of the chart's, once a bar needed them
    /// (`use_bar_magnifier`).
    finer: Option<FinerBars>,
}

/// What a calculation on a fill puts back ([`crate::again`]).
struct Before<'p> {
    stores: Vec<Option<Kept>>,
    /// Those of each frame there was.
    frames: Vec<Vec<Option<Kept>>>,
    contents: Contents<'p>,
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

impl<'p> Vm<'p> {
    pub fn new(program: &'p Program, bars: impl Into<Rc<BarData>>) -> Vm<'p> {
        Vm {
            program,
            state: State::new(bars),
            stores: program
                .slots
                .iter()
                .map(|s| Store::new(if s.func.is_none() { s.history } else { 0 }))
                .collect(),
            temps: vec![Value::Undef; program.temps as usize],
            passed: vec![false; program.temps as usize],
            locals: vec![Value::Undef; program.locals as usize],
            frames: Vec::new(),
            paths: HashMap::new(),
            frame: MAIN,
            ta: (0..program.ta_states).map(|_| None).collect(),
            requests: None,
            captured: Captured::default(),
            met: HashSet::new(),
            finer: None,
        }
    }

    /// Answers the script's `request.*` calls.
    pub fn with_requests(mut self, requests: &'p dyn Requests) -> Vm<'p> {
        self.requests = Some(requests);
        self
    }

    /// Runs a request's slice over the bars and returns what it captured,
    /// one value a bar.
    pub fn capture(mut self, width: Option<usize>) -> Result<Captured, RunError> {
        self.captured = Captured::new(width, self.state.bars.len());
        self.run()?;
        Ok(self.captured)
    }

    /// The store of a slot: the script's, or the running frame's.
    fn store(&self, slot: SlotId) -> &Store {
        let info = &self.program.slots[slot as usize];
        match info.func {
            None => &self.stores[slot as usize],
            Some(_) => &self.frames[self.frame as usize].stores[info.index as usize],
        }
    }

    fn store_mut(&mut self, slot: SlotId) -> &mut Store {
        let info = &self.program.slots[slot as usize];
        match info.func {
            None => &mut self.stores[slot as usize],
            Some(_) => &mut self.frames[self.frame as usize].stores[info.index as usize],
        }
    }

    /// `$.call(f, id, ...args)` (`web/pine-execution-build.ts:328-339`):
    /// the callee runs in the frame of the path `caller | call`, binds the
    /// captured outer values and its parameters
    /// (`$.stockFunctionParameter`), and an `undefined` result is NaN.
    fn call_user(&mut self, func: FuncId, call: u32, args: Vec<Value>) -> Result<Value, RunError> {
        let program = self.program;
        let function = &program.functions[func as usize];
        let caller = self.frame;
        let frame = match self.paths.get(&(caller, call)) {
            Some(&f) => f,
            None => {
                let f = self.frames.len() as u32;
                self.frames.push(Frame {
                    func,
                    caller,
                    call,
                    stores: function
                        .slots
                        .iter()
                        .map(|s| Store::new(program.slots[*s as usize].history))
                        .collect(),
                    ta: (0..function.ta_states).map(|_| None).collect(),
                });
                self.paths.insert((caller, call), f);
                f
            }
        };
        // The captures read the caller's view of the globals and the bar.
        let mut captured = Vec::with_capacity(function.captures.len());
        for (slot, capture) in &function.captures {
            let (value, before_false) = match capture {
                Capture::BarIndex => (Value::Num(self.state.idx as f64), false),
                Capture::Global(g) => {
                    let store = &self.stores[*g as usize];
                    let value = if store.created() {
                        store.current().clone()
                    } else {
                        Value::Undef
                    };
                    (value, store.created() && store.before_start_is_false())
                }
                Capture::Flag(i) => (self.environment(*i), false),
            };
            captured.push((*slot, value, before_false));
        }
        debug_assert_eq!(
            self.frames[frame as usize].func, func,
            "one path, one function"
        );
        self.frame = frame;
        for (slot, value, before_false) in captured {
            self.store_mut(slot).bind(value, before_false);
        }
        for (slot, value) in function.params.iter().zip(args) {
            self.store_mut(*slot).bind(value, false);
        }
        let result = self.exec(&function.body);
        self.frame = caller;
        Ok(match result? {
            Flow::Return(Value::Undef) | Flow::Normal | Flow::Break | Flow::Continue => Value::NA,
            Flow::Return(v) => v,
        })
    }

    /// The market's value `i` of [`Program::env`] at this bar.
    fn environment(&self, i: u32) -> Value {
        match self.state.env.get(i as usize) {
            Some(EnvValue::Const(v)) => v.clone(),
            Some(EnvValue::FirstOfDay) => Value::Bool(self.state.bars.opens_day(self.state.idx)),
            Some(EnvValue::LastOfDay) => {
                let next = self.state.idx + 1;
                Value::Bool(next >= self.state.bars.len() || self.state.bars.opens_day(next))
            }
            Some(EnvValue::Forecast(..)) | None => Value::Undef,
        }
    }

    /// The frames of the call paths, in creation order, for the L2 trace.
    pub fn frames(&self) -> &[Frame] {
        &self.frames
    }

    /// Runs every bar, first to last.
    pub fn run(&mut self) -> Result<(), RunError> {
        self.run_with(|_| {})
    }

    /// Runs every bar, calling `after_bar` at the end of each (before the
    /// carry): the L2 trace of the comparison harness (DESIGN.md §3).
    pub fn run_with(&mut self, mut after_bar: impl FnMut(&Self)) -> Result<(), RunError> {
        self.state.drawings.limit(&self.program.decl);
        for idx in 0..self.state.bars.len() {
            self.state.idx = idx;
            self.state.tick += 1;
            if self.state.strategy.is_some() {
                self.fill_orders()?;
            }
            // `_acCounter` restarts on every exec tick.
            self.state.alerts.counter = 0;
            self.exec(&self.program.main)?;
            if self.state.strategy.is_some() {
                self.close_bar()?;
            }
            // `syncToPlot` of the drawing helpers.
            self.state.drawings.sync();
            after_bar(self);
            // The carry (`PTS/PineTS.class.ts:1387-1410`, §4 T16), every
            // frame included.
            for store in &mut self.stores {
                store.carry();
            }
            for frame in &mut self.frames {
                for store in &mut frame.stores {
                    store.carry();
                }
            }
        }
        Ok(())
    }

    fn broker(&mut self) -> &mut Broker {
        self.state.strategy.as_mut().expect("a strategy")
    }

    /// `stockStrategyRate()` of this bar, for an account in another currency.
    fn read_rate(&mut self) -> Result<(), RunError> {
        let Some(requests) = self.requests else {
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

    /// `stockMagnifiedPath`: the way of the bar's price through its finer bars.
    fn finer_way(&mut self) -> Option<Vec<f64>> {
        let state = &self.state;
        if self.finer.is_none() {
            let frame = finer::timeframe_of(&state.syminfo.timeframe);
            let read = frame.and_then(|f| self.requests?.finer(f, state));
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
                before = Some(self.keep()?);
            }
            let plots = self.state.plots.lengths();
            let drawings = self.state.drawings.counts();
            self.state.tick += 1;
            let queue = self.broker().begin_calculation(way[f]);
            self.state.alerts.counter = 0;
            self.exec(&self.program.main)?;
            again = self.broker().end_calculation(way, f, queue);
            self.state.plots.cut(&plots);
            if !self.state.drawings.roll_back(drawings) {
                return Err(RunError::new(
                    "not supported yet: a polyline with calc_on_order_fills = true",
                ));
            }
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
    fn keep(&self) -> Result<Before<'p>, RunError> {
        let program = self.program;
        let mut contents = Contents::new(&program.types);
        let mut keep = |slot: SlotId, store: &Store| {
            let info = &program.slots[slot as usize];
            if info.varip {
                lasting(store.current())?;
            }
            if info.kind == SlotKind::Record || info.varip {
                return Ok(None);
            }
            if info.kind == SlotKind::Var && store.created() {
                contents.keep(store.current())?;
            }
            Ok(Some(store.keep()))
        };
        let stores = self.stores.iter().enumerate();
        let stores = stores
            .map(|(slot, s)| keep(slot as SlotId, s))
            .collect::<Result<_, _>>()?;
        let mut frames = Vec::with_capacity(self.frames.len());
        for frame in &self.frames {
            let slots = &program.functions[frame.func as usize].slots;
            let kept = slots
                .iter()
                .zip(&frame.stores)
                .map(|(slot, s)| keep(*slot, s));
            frames.push(kept.collect::<Result<_, _>>()?);
        }
        Ok(Before {
            stores,
            frames,
            contents,
        })
    }

    /// `_restoreVarState`.
    fn put_back(&mut self, before: &Before<'p>) -> Result<(), RunError> {
        before.contents.put_back()?;
        let program = self.program;
        let goes_back = |slot: SlotId, store: &Store| {
            let info = &program.slots[slot as usize];
            if info.varip {
                lasting(store.current())?;
            }
            Ok::<bool, RunError>(info.kind != SlotKind::Record && !info.varip)
        };
        for (slot, store) in self.stores.iter_mut().enumerate() {
            if goes_back(slot as SlotId, store)? {
                store.put_back(before.stores[slot].as_ref());
            }
        }
        for (i, frame) in self.frames.iter_mut().enumerate() {
            let slots = &program.functions[frame.func as usize].slots;
            for (k, (slot, store)) in slots.iter().zip(&mut frame.stores).enumerate() {
                if goes_back(*slot, store)? {
                    store.put_back(before.frames.get(i).and_then(|f| f[k].as_ref()));
                }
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
                self.temps[*id as usize] = value;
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
                    self.store_mut(*slot).init(value);
                }
                StmtKind::InitVar { slot, value } => {
                    let value = self.eval(value)?;
                    self.store_mut(*slot).init_var(value);
                }
                StmtKind::InitVarThunk { slot, value } => {
                    // `$.initVar(x, () => label.new(...))`: the drawing is
                    // made on the first execution only.
                    if !self.store(*slot).created() {
                        let value = self.eval(value)?;
                        self.store_mut(*slot).init_var(value);
                    }
                }
                StmtKind::InitVarLoop { slot, value } => {
                    let store = self.store(*slot);
                    if !store.created() || store.pending {
                        let result = self.eval(value)?;
                        let store = self.store_mut(*slot);
                        match result {
                            Value::Tuple(items) => store
                                .resolve_pending(items.first().cloned().unwrap_or(Value::Undef)),
                            _ => {
                                store.init_var(Value::NA);
                                store.pending = true;
                            }
                        }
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
                StmtKind::Destroy { slot } => self.store_mut(*slot).destroy(),
                StmtKind::Expr(expr) => {
                    self.eval(expr)?;
                }
                StmtKind::If {
                    test,
                    then,
                    otherwise,
                } => {
                    let flow = if self.eval(test)?.truthy() {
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
                    let mut i = self.eval(&f.from)?;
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
                        self.locals[f.counter as usize] = i.clone();
                        match self.exec(&f.body)? {
                            Flow::Break => break,
                            Flow::Return(v) => return Ok(Flow::Return(v)),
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
                    }
                    self.check_loop(&deadline)?;
                }
                StmtKind::ForIn(f) => {
                    if let Some(v) = self.for_in(f)? {
                        return Ok(v);
                    }
                }
                StmtKind::While { test, body } => {
                    let deadline = self.deadline();
                    while self.eval(test)?.truthy() {
                        self.check_loop(&deadline)?;
                        match self.exec(body)? {
                            Flow::Break => break,
                            Flow::Return(v) => return Ok(Flow::Return(v)),
                            Flow::Normal | Flow::Continue => {}
                        }
                    }
                    self.check_loop(&deadline)?;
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

    /// `for (const x of $.iter(id))`: the array iterator reads the live
    /// array at every step. `Some(flow)` when the body returned.
    fn for_in(&mut self, f: &'p ForInLoop) -> Result<Option<Flow>, RunError> {
        let collection = self.eval(&f.iterable)?;
        let deadline = self.deadline();
        let object = match collection {
            Value::Obj(o) => o,
            Value::Undef | Value::Null => {
                self.check_loop(&deadline)?;
                return Ok(None);
            }
            _ if f.entries => {
                self.check_loop(&deadline)?;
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
        self.check_loop(&deadline)?;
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
        self.state.drawings.settle(|| -> Vec<ObjRef> {
            let global = stores
                .iter()
                .enumerate()
                .filter(|(slot, _)| slots[*slot].func.is_none() && is_var(*slot as SlotId));
            let mut held: Vec<ObjRef> = global.filter_map(|(_, s)| polyline(s)).collect();
            for frame in frames {
                let own = functions[frame.func as usize].slots.iter();
                let vars = own.zip(&frame.stores).filter(|(slot, _)| is_var(**slot));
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
        let name = self.program.types[udt as usize].names[field as usize].clone();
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
                let current = self.member(&target, &name)?;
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
                if let Some(i) = u.names.iter().position(|n| *n == name) {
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

    fn eval(&mut self, expr: &'p Expr) -> Result<Value, RunError> {
        Ok(match expr {
            Expr::Const(v) | Expr::Named { value: v, .. } => v.clone(),
            Expr::Temp(id) => self.temps[*id as usize].clone(),
            Expr::Local(id) => self.locals[*id as usize].clone(),
            Expr::Read { slot, offset } => {
                let k = self.offset(offset)?;
                self.store(*slot).get(k)
            }
            Expr::Series { series, offset } => {
                let k = self.offset(offset)?;
                let idx = self.state.idx as f64;
                if k < 0.0 || k > idx {
                    // Past the end, or before the first bar (`beforeStart`).
                    Value::NA
                } else {
                    Value::Num(self.state.bars.series(*series, (idx - k) as usize))
                }
            }
            Expr::RecordRead { slot, temp, offset } => {
                let k = self.offset(offset)?;
                if self.passed[*temp as usize] {
                    self.temps[*temp as usize].clone()
                } else {
                    let store = self.store(*slot);
                    let before = if matches!(store.current(), Value::Bool(_)) {
                        Value::Bool(false)
                    } else {
                        Value::NA
                    };
                    store.get_with(k, &before)
                }
            }
            Expr::Record {
                slot,
                value,
                offset,
                typed,
            } => {
                let v = self.eval(value)?;
                let k = self.offset(offset)?;
                if passes(&v) {
                    v
                } else {
                    let before = if *typed && matches!(v, Value::Bool(_)) {
                        Value::Bool(false)
                    } else {
                        Value::NA
                    };
                    let store = self.store_mut(*slot);
                    store.record(v);
                    store.get_with(k, &before)
                }
            }
            Expr::Env(i) => match self.state.env.get(*i as usize) {
                Some(EnvValue::Forecast(space, field)) => match self.requests {
                    Some(requests) => Value::Num(requests.forecast(space, field)?),
                    None => return Err(RunError::new(NO_DATA)),
                },
                _ => self.environment(*i),
            },
            Expr::Leftover => Value::Undef,
            Expr::BarState(state) => Value::Bool(self.state.bars.bar_state(*state, self.state.idx)),
            Expr::Unary { op, arg } => {
                let a = self.eval(arg)?;
                ops::unary(*op, &a)
            }
            Expr::Binary { op, left, right } => {
                let a = self.eval(left)?;
                let b = self.eval(right)?;
                let value = ops::binary(*op, &a, &b);
                if *op == BinOp::Add {
                    self.check_string_length(&value)?;
                }
                value
            }
            Expr::Native { op, left, right } => {
                let a = self.eval(left)?;
                let b = self.eval(right)?;
                Value::Bool(ops::native_compare(*op, &a, &b))
            }
            Expr::StrictEq { left, right } => {
                let a = self.eval(left)?;
                let b = self.eval(right)?;
                Value::Bool(a.strict_eq(&b))
            }
            Expr::Logical { and, left, right } => {
                let a = self.eval(left)?;
                if a.truthy() != *and {
                    a
                } else {
                    self.eval(right)?
                }
            }
            Expr::Cond {
                test,
                then,
                otherwise,
            } => {
                if self.eval(test)?.truthy() {
                    self.eval(then)?
                } else {
                    self.eval(otherwise)?
                }
            }
            Expr::Call { f, site, args } => {
                let mut values = Vec::with_capacity(args.len());
                for arg in args {
                    values.push(self.eval(arg)?);
                }
                let site = &self.program.sites[*site as usize];
                let value = loop {
                    match f(&mut self.state, site, &values) {
                        Err(RunError {
                            year: Some(year), ..
                        }) if !self.read_year(year)? => break Value::NA,
                        Err(RunError { year: Some(_), .. }) => {}
                        Err(RunError { rate: true, .. }) => self.read_rate()?,
                        result => break result?,
                    }
                };
                if self.state.drawings.due {
                    self.settle_polylines();
                }
                value
            }
            Expr::Block(body) => match self.exec(body)? {
                Flow::Return(v) => v,
                _ => Value::Undef,
            },
            Expr::New { udt, args } => self.new_object(*udt, args)?,
            Expr::Field {
                object,
                udt,
                field,
                guard,
            } => {
                let o = self.eval(object)?;
                if *guard {
                    self.object_guard(&o, *udt, *field)?;
                }
                let name = self.program.types[*udt as usize].names[*field as usize].clone();
                self.member(&o, &name)?
            }
            Expr::First { iterable, entries } => {
                let first = match self.eval(iterable)? {
                    Value::Obj(o) => next_item(&o, &mut 0)?,
                    Value::Undef | Value::Null => None,
                    _ if *entries => None,
                    _ => return Err(RunError::new(NOT_ITERABLE)),
                };
                match (first, entries) {
                    (Some((key, item)), true) => Value::Tuple(vec![key, item].into()),
                    (Some((_, item)), false) => item,
                    (None, true) => Value::Tuple(Vec::new().into()),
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
            Expr::Method {
                f,
                site,
                receiver,
                args,
                optional,
            } => {
                let object = self.eval(receiver)?;
                let site = &self.program.sites[*site as usize];
                if *optional {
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
                let mut values = Vec::with_capacity(args.len() + 1);
                values.push(object);
                for arg in args {
                    values.push(self.eval(arg)?);
                }
                f(&mut self.state, site, &values)?
            }
            Expr::Tuple(items) => {
                let mut values = Vec::with_capacity(items.len());
                for item in items {
                    values.push(self.eval(item)?);
                }
                Value::Tuple(Rc::from(values))
            }
            Expr::ToTuple { value, arity, .. } => match self.eval(value)? {
                Value::Tuple(items) => match items.first() {
                    Some(Value::Tuple(inner)) => Value::Tuple(Rc::clone(inner)),
                    _ => Value::Tuple(items),
                },
                _ => Value::Tuple(Rc::from(vec![Value::NA; *arity])),
            },
            Expr::TupleGet { tuple, index } => match self.eval(tuple)? {
                Value::Tuple(items) => items.get(*index).cloned().unwrap_or(Value::Undef),
                // A JavaScript member of `undefined`/`null` is a TypeError.
                v @ (Value::Undef | Value::Null) => {
                    return Err(RunError::new(format!(
                        "Cannot read properties of {} (reading '{index}')",
                        v
                    )))
                }
                _ => Value::Undef,
            },
            Expr::AssignLocal { local, value } => {
                let v = self.eval(value)?;
                self.locals[*local as usize] = v.clone();
                v
            }
            Expr::SetSlot { slot, value } => {
                let v = self.eval(value)?;
                self.store_mut(*slot).set(v);
                Value::Undef
            }
            Expr::Ta {
                f,
                site,
                state,
                main,
                args,
            } => self.ta_call(*f, *site, *state, *main, args)?,
            Expr::CallUser {
                func,
                call,
                args,
                frame,
            } => {
                let mut values = Vec::with_capacity(args.len());
                for arg in args {
                    values.push(self.eval(arg)?);
                }
                self.call_user(*func, *call, values)
                    .map_err(|e| e.through_call(frame.as_ref()))?
            }
            Expr::Data { kind, site, args } => {
                let mut values = Vec::with_capacity(args.len());
                for arg in args {
                    values.push(self.eval(arg)?);
                }
                let Some(requests) = self.requests else {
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
                if self.state.bars.is_forming() {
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
                // On requested bars only: no chart's bar is still forming.
                if self.state.bars.is_forming() {
                    self.meet(*site, &symbol, &timeframe)?;
                }
                let Some(requests) = self.requests else {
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
        })
    }

    /// Reads a year of the exchange's calendar; `false`: it is read behind this
    /// pass, and what needs it is na until then.
    #[cold]
    fn read_year(&self, year: i64) -> Result<bool, RunError> {
        let Some(requests) = self.requests else {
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
        if self.met.insert(key) && self.state.bars.forming(self.state.idx) {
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
        let mut values: Vec<Option<Value>> = Vec::with_capacity(args.len());
        let mut offsets: Vec<f64> = Vec::with_capacity(args.len());
        for arg in args {
            // `const temp = $.stockHistoryOffset(...)` first, then
            // `ta.param(x, temp)`: na is the series itself (offset 0).
            offsets.push(match &arg.dynamic {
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
                None => arg.offset,
            });
            values.push(match &arg.source {
                TaSource::Record { slot, value } => {
                    let v = self.eval(value)?;
                    self.store_mut(*slot).record(v);
                    None
                }
                TaSource::Value(value) => Some(self.eval(value)?),
                TaSource::Series(_) | TaSource::Slot(_) => None,
            });
        }
        let frame = if main { MAIN } else { self.frame };
        let mut taken = match frame {
            MAIN => std::mem::take(&mut self.ta[state as usize]),
            f => std::mem::take(&mut self.frames[f as usize].ta[state as usize]),
        };
        let idx = self.state.idx;
        let series: Vec<TaSeries<'_>> = args
            .iter()
            .zip(values)
            .zip(offsets)
            .map(|((arg, value), offset)| match (&arg.source, value) {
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
            })
            .collect();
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
        match frame {
            MAIN => self.ta[state as usize] = taken,
            f => self.frames[f as usize].ta[state as usize] = taken,
        }
        result
    }

    fn deadline(&self) -> Deadline {
        Deadline {
            at: Instant::now() + LOOP_LIMIT,
            requests: self.requests.map_or(Duration::ZERO, |r| r.elapsed()),
        }
    }

    /// `$.stockCheckLoop(deadline)`.
    fn check_loop(&self, deadline: &Deadline) -> Result<(), RunError> {
        let now = Instant::now();
        if now <= deadline.at {
            return Ok(());
        }
        let requests = self.requests.map_or(Duration::ZERO, |r| r.elapsed());
        if now > deadline.at + (requests - deadline.requests) {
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
        &self.stores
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
        let mut vm = Vm::new(&program, one_bar());
        let and = Expr::Logical {
            and: true,
            left: Box::new(Expr::Const(Value::NA)),
            right: Box::new(Expr::Const(Value::Bool(true))),
        };
        assert!(matches!(vm.eval(&and).unwrap(), Value::Num(n) if n.is_nan()));
        let or = Expr::Logical {
            and: false,
            left: Box::new(Expr::Const(Value::str(""))),
            right: Box::new(Expr::Const(Value::Num(2.0))),
        };
        assert!(matches!(vm.eval(&or).unwrap(), Value::Num(n) if n == 2.0));
    }
}
