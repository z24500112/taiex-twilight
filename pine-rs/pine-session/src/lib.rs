// SPDX-License-Identifier: AGPL-3.0-only

//! The engine as a session of messages (DESIGN.md §2.2, §2.13): `prepare`, `execute`, … in,
//! `reply`, `logs`, `model`, `done`, `error` out, in the place of the JavaScript worker.
//! What is around it (the pipes of `pine-host`, the page of `pine-wasm`) is a [`Port`].

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Duration;

use pine_draw::model::{build_model, context_plots, prepare_reply, raw_plots, screener_view};
use pine_draw::Json;
use pine_request::{
    Chart, Events, FootprintBar, FootprintRange, ProviderError, Range, RequestEnv, RequestProvider,
    SymbolInfo,
};
use pine_vm::instant::Instant;
use pine_vm::ir::Setting;
use pine_vm::{Bar, BarData, Program, SessionYear, Vm};
use serde_json::Value as JsonValue;

pub mod memory;
mod study;
mod wire;

/// What is around a session.
pub trait Port {
    /// A message of the engine.
    fn send(&self, message: &Json);

    /// Asks for a resource and waits for the answer, a `data` message ([`answered`]).
    fn read(&self, resource: &str, args: Vec<Json>) -> Result<JsonValue, ProviderError>;

    /// What time it is, in milliseconds since 1970, where the message does not say.
    fn now(&self) -> f64;

    /// How long it waited for answers so far, and how long it took to parse them.
    fn times(&self) -> (Duration, Duration);
}

/// How a session answers.
#[derive(Debug, Clone, Copy, Default)]
pub struct Options {
    pub raw_plots: bool,
    pub timing: bool,
    pub trace: bool,
    pub strategy: bool,
    pub compile: pine_sema::Options,
}

/// What the answer to a read says: `reject(Object.assign(Error(message.error),
/// {status}))`, or the message with its `value`.
pub fn answered(message: JsonValue) -> Result<JsonValue, ProviderError> {
    let Some(e) = message.get("error").filter(|e| !e.is_null()) else {
        return Ok(message);
    };
    Err(ProviderError {
        message: e.as_str().map_or_else(|| e.to_string(), str::to_string),
        status: message
            .get("status")
            .and_then(JsonValue::as_u64)
            .and_then(|s| u16::try_from(s).ok()),
    })
}

/// The answers to a run's questions, through the port.
struct Host<'a> {
    port: &'a dyn Port,
    /// The time it took to turn answers into bars.
    parsed: Cell<Duration>,
}

impl Host<'_> {
    fn send(&self, message: &Json) {
        self.port.send(message);
    }

    fn read(&self, resource: &str, args: Vec<Json>) -> Result<JsonValue, ProviderError> {
        self.port.read(resource, args)
    }

    /// The bars of a ticker, of a session where the chart has one.
    fn bars_of(
        &self,
        ticker: &str,
        timeframe: &str,
        range: &Range,
        session: Option<&str>,
    ) -> Result<Rc<BarData>, ProviderError> {
        let mut wanted = Json::obj();
        if let Some(from) = range.from {
            wanted.push("from", from);
        }
        wanted.push("to", range.to);
        if let Some(limit) = range.limit {
            wanted.push("limit", f64::from(limit));
        }
        if let Some(session) = session {
            wanted.push("session", session);
        }
        let answer = self.read("bars", vec![ticker.into(), timeframe.into(), wanted])?;
        let started = Instant::now();
        let bars = wire::bars(answer.get("value"))
            .map(Rc::new)
            .map_err(|what| ProviderError::new(format!("{}{what}", pine_sema::UNSUPPORTED)));
        self.parsed.set(self.parsed.get() + started.elapsed());
        bars
    }
}

/// `read('library', [user, name, version])`.
impl pine_sema::Library for Host<'_> {
    fn source(&self, user: &str, name: &str, version: u64) -> Result<Option<String>, String> {
        let args = vec![user.into(), name.into(), Json::Num(version as f64)];
        let answer = self.read("library", args).map_err(|e| e.message)?;
        let source = answer.get("value").and_then(JsonValue::as_str);
        Ok(source.map(str::to_string))
    }
}

impl RequestProvider for Host<'_> {
    fn spent(&self) -> Duration {
        let (waited, parsed) = self.port.times();
        waited + parsed + self.parsed.get()
    }

    fn bars(
        &self,
        ticker: &str,
        timeframe: &str,
        range: &Range,
    ) -> Result<Rc<BarData>, ProviderError> {
        self.bars_of(ticker, timeframe, range, None)
    }

    fn calendar(&self, year: i64) -> Result<Rc<SessionYear>, ProviderError> {
        let answer = self.read("calendar", vec![Json::Num(year as f64)])?;
        wire::calendar(answer.get("value"))
            .map(Rc::new)
            .ok_or_else(|| ProviderError::new(format!("{}this calendar", pine_sema::UNSUPPORTED)))
    }

    fn events(&self, query: &[&str]) -> Result<Events, ProviderError> {
        let args = query.iter().map(|q| Json::from(*q)).collect();
        let answer = self.read("events", args)?;
        wire::events(answer.get("value"))
            .ok_or_else(|| ProviderError::new(format!("{}this data", pine_sema::UNSUPPORTED)))
    }

    fn seed(&self, source: &str, symbol: &str) -> Result<(BarData, Vec<f64>), ProviderError> {
        let answer = self.read("seed", vec![source.into(), symbol.into()])?;
        wire::seed(answer.get("value"))
            .ok_or_else(|| ProviderError::new(format!("{}this data", pine_sema::UNSUPPORTED)))
    }

    fn footprints(
        &self,
        symbol: &str,
        timeframe: &str,
        range: &FootprintRange,
    ) -> Result<Vec<FootprintBar>, ProviderError> {
        let wanted = Json::obj()
            .with("from", range.from)
            .with("to", range.to)
            .with("limit", range.limit as f64)
            .with("ticksPerRow", range.ticks);
        let answer = self.read("footprints", vec![symbol.into(), timeframe.into(), wanted])?;
        wire::footprints(answer.get("value")).ok_or_else(|| {
            ProviderError::new(format!("{}these footprints", pine_sema::UNSUPPORTED))
        })
    }

    fn symbol(&self, ticker: &str) -> Result<Rc<SymbolInfo>, ProviderError> {
        let answer = self.read("symbol", vec![ticker.into()])?;
        match answer.get("value") {
            Some(info @ JsonValue::Object(_)) => Ok(Rc::new(wire::symbol(info))),
            _ => Err(ProviderError::new("no details")),
        }
    }
}

/// The Pine Logs of a whole recalculation.
fn logs(entries: &[(&'static str, String)]) -> Json {
    let entry = |(level, text): &(&'static str, String)| {
        Json::obj()
            .with("level", *level)
            .with("text", text.as_str())
    };
    Json::obj()
        .with("kind", "logs")
        .with("value", Json::Arr(entries.iter().map(entry).collect()))
        .with("replace", true)
}

pub fn error(message: &str) -> Json {
    Json::obj().with("kind", "error").with("message", message)
}

/// What the last static run leaves for the host's questions after `done`
/// (the screener view and the `context` snapshot of its plots).
#[derive(Default)]
struct Answers {
    screener: Option<Json>,
    plots: Option<Json>,
}

/// A session: the engine for one message after the other.
pub struct Session {
    options: Options,
    answers: Answers,
    known: Option<Compiled>,
}

impl Session {
    pub fn new(options: Options) -> Session {
        Session {
            options,
            answers: Answers::default(),
            known: None,
        }
    }

    /// Answers a message.
    pub fn handle(&mut self, message: &JsonValue, port: &dyn Port) {
        let host = Host {
            port,
            parsed: Cell::default(),
        };
        handle(
            message,
            &self.options,
            &mut self.answers,
            &mut self.known,
            &host,
        );
    }
}

/// A library a script imports, and its text (`None`: the host has none).
type Text = ((String, String, u64), Option<String>);

/// The script compiled last, for the next stock it runs on: a program is the same
/// for all of them, and nothing of a run stays in it.
struct Compiled {
    source: String,
    /// The libraries, as the host was asked for them.
    libraries: Vec<Text>,
    program: Rc<Program>,
    bytes: usize,
}

/// The libraries of one run, each asked for once.
struct Libraries<'a, 'h> {
    host: &'a Host<'h>,
    texts: RefCell<Vec<Text>>,
}

impl pine_sema::Library for Libraries<'_, '_> {
    fn source(&self, user: &str, name: &str, version: u64) -> Result<Option<String>, String> {
        let key = (user.to_string(), name.to_string(), version);
        if let Some((_, text)) = self.texts.borrow().iter().find(|(k, _)| *k == key) {
            return Ok(text.clone());
        }
        let text = pine_sema::Library::source(self.host, user, name, version)?;
        self.texts.borrow_mut().push((key, text.clone()));
        Ok(text)
    }
}

impl Compiled {
    /// Whether the libraries are what they were; they are asked for in the order a
    /// compilation asks.
    fn same_libraries(&self, now: &Libraries<'_, '_>) -> bool {
        self.libraries.iter().all(|((user, name, version), text)| {
            pine_sema::Library::source(now, user, name, *version).as_ref() == Ok(text)
        })
    }
}

/// The program of a script: that of the run before where it is the same script.
fn compiled(
    source: &str,
    options: &Options,
    known: &mut Option<Compiled>,
    host: &Host<'_>,
) -> Result<Rc<Program>, pine_sema::CompileError> {
    let libraries = Libraries {
        host,
        texts: RefCell::default(),
    };
    if let Some(k) = known.as_ref().filter(|k| k.source == source) {
        memory::begin(k.bytes);
        if k.same_libraries(&libraries) {
            return Ok(Rc::clone(&k.program));
        }
    }
    *known = None;
    memory::begin(0);
    let before = memory::used();
    let program = Rc::new(pine_sema::compile_with(
        source,
        options.compile,
        &libraries,
    )?);
    if pine_sema::holds_no_object(&program) {
        *known = Some(Compiled {
            source: source.to_string(),
            libraries: libraries.texts.take(),
            program: Rc::clone(&program),
            bytes: memory::used().saturating_sub(before),
        });
    }
    Ok(program)
}

/// More than this in use between two runs (objects that hold each other are never
/// freed), and the next stock is better off in a new process.
const MOST_LEFT: usize = 512 << 20;

/// `{kind: 'done'}`, and whether the process may take another stock: it keeps the
/// compiled script, and nothing of a run is left but memory.
fn done() -> Json {
    Json::obj()
        .with("kind", "done")
        .with("reusable", memory::used() < MOST_LEFT)
}

fn handle(
    message: &JsonValue,
    options: &Options,
    session: &mut Answers,
    known: &mut Option<Compiled>,
    host: &Host<'_>,
) {
    let kind = message
        .get("kind")
        .and_then(JsonValue::as_str)
        .unwrap_or("");
    let id = message.get("id").cloned();
    match kind {
        "prepare" => {
            let source = message
                .get("source")
                .and_then(JsonValue::as_str)
                .unwrap_or("");
            let reply = Json::obj().with("kind", "reply").with("id", wire::id(&id));
            let reply = match pine_sema::prepare(source, host) {
                Ok(decl) => reply.with("value", prepare_reply(&decl)),
                Err(e) => reply.with("error", e.to_string()),
            };
            host.send(&reply);
        }
        "execute" => {
            // `screenerPlots.clear(); screenerAlerts.clear()`.
            *session = Answers::default();
            let failed = execute(message, options, session, known, host);
            // The bars and the values of the run are gone by now.
            host.send(&failed.unwrap_or_else(done))
        }
        // The compiled program, for the schedule check (DESIGN.md §3, L3).
        "__ir" => {
            let source = message
                .get("source")
                .and_then(JsonValue::as_str)
                .unwrap_or("");
            let reply = Json::obj().with("kind", "reply").with("id", wire::id(&id));
            // What the JavaScript engine compiles for the requests too.
            let compile = pine_sema::Options {
                keep_slices: true,
                short: false,
                ..options.compile
            };
            let reply = match pine_sema::compile_with(source, compile, host) {
                Ok(program) => reply.with(
                    "value",
                    Json::obj()
                        .with(
                            "hoisted",
                            program
                                .hoisted_calls()
                                .into_iter()
                                .map(Json::from)
                                .collect::<Vec<_>>(),
                        )
                        .with("dump", program.dump()),
                ),
                Err(e) => reply.with("error", e.to_string()),
            };
            host.send(&reply);
        }
        // An answer nobody waits for.
        "data" => {}
        // `screenerView()`: the plots the model registered and the
        // `alertcondition()` values.
        "screener" => {
            let value = session.screener.clone().unwrap_or_else(|| {
                Json::obj()
                    .with("plots", Json::Arr(Vec::new()))
                    .with("alerts", Json::Arr(Vec::new()))
            });
            host.send(
                &Json::obj()
                    .with("kind", "reply")
                    .with("id", wire::id(&id))
                    .with("value", value),
            )
        }
        // The context snapshot, for `select: ['plots']` (what the server
        // reads); `null` before a run.
        "context" => {
            let select: Vec<&str> = message
                .get("select")
                .and_then(JsonValue::as_array)
                .map(|a| a.iter().filter_map(JsonValue::as_str).collect())
                .unwrap_or_default();
            let reply = Json::obj().with("kind", "reply").with("id", wire::id(&id));
            let reply = match &session.plots {
                None => reply.with("value", Json::Null),
                Some(_) if select.iter().any(|s| *s != "plots") => reply.with(
                    "error",
                    format!("{}context {}", pine_sema::UNSUPPORTED, select.join(",")),
                ),
                Some(plots) => reply.with("value", Json::obj().with("plots", plots.clone())),
            };
            host.send(&reply)
        }
        other => host.send(&error(&format!(
            "{}the {other} message",
            pine_sema::UNSUPPORTED
        ))),
    }
}

/// `fetchStudyBars`: the bars of the timeframe a script declares, or the answer
/// to the run where there are none.
fn study_bars(
    study: &study::Study,
    market: &JsonValue,
    last: &pine_vm::Bar,
    host: &Host<'_>,
) -> Result<Rc<BarData>, Json> {
    let refused = |what: &str| error(&format!("{}{what}", pine_sema::UNSUPPORTED));
    let text = |key: &str| market.get(key).and_then(JsonValue::as_str);
    let ticker = text("symbol").unwrap_or("");
    let style = market.get("chartStyle").is_some_and(|s| !s.is_null());
    if style || ticker.starts_with("={") {
        return Err(refused("indicator(timeframe=) on this chart"));
    }
    let (to, limit) = study::Study::range(last);
    let range = Range {
        from: None,
        to,
        limit: Some(limit),
    };
    match host.bars_of(ticker, &study.timeframe, &range, text("session")) {
        Ok(b) if b.is_empty() => Err(refused("a run without bars")),
        Ok(b) => Ok(b),
        Err(e) if e.status == Some(404) => Err(error(&format!("Invalid symbol: {ticker}"))),
        Err(e) => Err(error(&e.message)),
    }
}

/// [`study_bars`] of a script that does not compile, for the answer alone.
fn study_of_failed(source: &str, request: &JsonValue, host: &Host<'_>) -> Option<Json> {
    if !source.contains("timeframe") {
        return None;
    }
    let decl = pine_sema::prepare(source, host).ok()?;
    let market = request.get("market")?;
    let frame = market.get("timeframe").and_then(JsonValue::as_str);
    let study = study::Study::of(&decl, frame.unwrap_or(""))?;
    let bars = wire::bars(request.get("bars")).ok()?.bars;
    study_bars(&study, market, bars.last()?, host).err()
}

/// Runs a script on a stock and says what it gives, but for the end: the error it ends
/// with, `None` when it is done.
fn execute(
    message: &JsonValue,
    options: &Options,
    session: &mut Answers,
    known: &mut Option<Compiled>,
    host: &Host<'_>,
) -> Option<Json> {
    let before = host.port.times();
    let source = message
        .get("source")
        .and_then(JsonValue::as_str)
        .unwrap_or("");
    let instance_id = message
        .get("instanceId")
        .and_then(JsonValue::as_str)
        .unwrap_or("");
    let request = message.get("request").cloned().unwrap_or(JsonValue::Null);
    let unsupported = |what: &str| error(&format!("{}{what}", pine_sema::UNSUPPORTED));
    if request.get("mode").and_then(JsonValue::as_str) != Some("static") {
        return Some(unsupported("live mode"));
    }
    for key in ["props", "inputs"] {
        if request
            .get(key)
            .and_then(JsonValue::as_object)
            .is_some_and(|o| !o.is_empty())
        {
            return Some(unsupported(&format!("request.{key}")));
        }
    }
    if request.get("historyState").and_then(JsonValue::as_str) == Some("backfill") {
        return Some(unsupported("deferred history"));
    }
    let started = Instant::now();
    let program = match compiled(source, options, known, host) {
        Ok(p) => p,
        // Errors of the transpilation come after the run's first `logs`,
        // as the worker sends them; type errors and refusals alone.
        Err(e @ pine_sema::CompileError::Error(_)) => {
            // The bars of a timeframe the script declares are read before that,
            // where the script alone (without a library) is right.
            if let Some(failed) = study_of_failed(source, &request, host) {
                return Some(failed);
            }
            host.send(&logs(&[]));
            return Some(error(&e.to_string()));
        }
        Err(e) => return Some(error(&e.to_string())),
    };
    let compiled = started.elapsed();
    let program = &*program;
    let read_started = Instant::now();
    let bars = match wire::bars(request.get("bars")) {
        Ok(b) if b.is_forming() => return Some(unsupported("forming bars")),
        Ok(b) => b.bars,
        Err(what) => return Some(unsupported(&what)),
    };
    let chart_read = read_started.elapsed();
    if bars.is_empty() {
        return Some(unsupported("a run without bars"));
    }
    if program.nested_heikin_ashi {
        host.send(&logs(&[]));
        return Some(error(pine_std::ticker::NESTED_HEIKIN_ASHI));
    }
    let market = request.get("market").cloned().unwrap_or(JsonValue::Null);
    let chart_frame = market
        .get("timeframe")
        .and_then(JsonValue::as_str)
        .unwrap_or("");
    let run_started = Instant::now();
    let ticker = market
        .get("symbol")
        .and_then(JsonValue::as_str)
        .unwrap_or("");
    // The script runs on the bars of the timeframe it declares.
    let study = study::Study::of(&program.decl, chart_frame);
    let chart_bars = bars.clone();
    let bars = match &study {
        None => Rc::new(BarData::new(bars)),
        Some(s) => match study_bars(s, &market, &chart_bars[chart_bars.len() - 1], host) {
            Ok(b) => b,
            Err(failed) => return Some(failed),
        },
    };
    let chart = study.as_ref().map_or(chart_frame, |s| &s.timeframe);
    let info = Rc::new(wire::symbol(
        market.get("symbolInfo").unwrap_or(&JsonValue::Null),
    ));
    let hours = market.get("session").and_then(JsonValue::as_str);
    let declared = match program.decl.setting("calc_bars_count") {
        Some(Setting::Num(n)) if *n > 0.0 => *n,
        _ => 0.0,
    };
    let requests = RequestEnv::new(
        host,
        Chart {
            ticker: ticker.to_string(),
            timeframe: chart.to_string(),
            info: Rc::clone(&info),
            session: hours.map(str::to_string),
            light: request.get("chartTheme").and_then(JsonValue::as_str) == Some("light"),
            // `request.requestLimit === 64 ? 64 : 40`.
            limit: match request.get("requestLimit").and_then(JsonValue::as_u64) {
                Some(64) => 64,
                _ => 40,
            },
            declared,
            fixed: program.fixed_requests,
            data: program.data,
            // One instant for the whole run: the host's, else this one.
            now: wire::number(request.get("now")).unwrap_or_else(|| host.port.now()),
        },
    );
    if !program.requests.is_empty() && hours == Some("extended") {
        return Some(unsupported("request.security() on an extended session"));
    }
    let env = match requests.environment(program, &info, chart, None) {
        Ok(env) => env,
        Err(what) => return Some(unsupported(&what)),
    };
    // The L2 trace: every global variable that exists, after each bar
    // (then the frames, below).
    let traced: Vec<(usize, &str)> = program
        .slots
        .iter()
        .enumerate()
        .filter(|(_, s)| {
            options.trace
                && s.kind != pine_vm::ir::SlotKind::Record
                && s.name.starts_with("glb1_")
                && !s.name.starts_with("glb1_temp_")
                && !s.name.contains("___once_")
        })
        .map(|(i, s)| (i, s.name.as_str()))
        .collect();
    let trace: RefCell<Vec<Json>> = RefCell::default();
    let brokers: RefCell<Vec<Json>> = RefCell::default();
    let mut after_bar = |vm: &Vm<'_>| {
        if options.strategy {
            let broker = vm.state.strategy.as_ref();
            let state = broker.map_or(Json::Null, |b| pine_draw::strategy::trace(&b.trace()));
            brokers.borrow_mut().push(state);
        }
        if !options.trace {
            return;
        }
        let mut bar: Vec<(&str, Json)> = traced
            .iter()
            .filter(|(i, _)| vm.stores()[*i].created())
            .map(|(i, name)| (*name, Json::from(vm.stores()[*i].current())))
            .collect();
        bar.sort_by(|a, b| a.0.cmp(b.0));
        let mut entries: Vec<Json> = bar
            .into_iter()
            .map(|(name, v)| Json::Arr(vec![Json::from(name), v]))
            .collect();
        // The frames of the call paths (`context.lctx`), in creation order,
        // numbered among those holding a traced variable: `@k.name`.
        let mut rank = 0;
        for frame in vm.frames() {
            let mut found = false;
            let function = &program.functions[frame.func as usize];
            for (store, slot) in vm.frame_stores(frame).iter().zip(&function.slots) {
                let info = &program.slots[*slot as usize];
                let Some(name) = traced_frame_name(&info.name) else {
                    continue;
                };
                if info.kind == pine_vm::ir::SlotKind::Record || !store.created() {
                    continue;
                }
                found = true;
                entries.push(Json::Arr(vec![
                    Json::from(format!("@{rank}.{name}").as_str()),
                    Json::from(store.current()),
                ]));
            }
            rank += usize::from(found);
        }
        trace.borrow_mut().push(Json::Arr(entries));
    };
    // The script runs again when a request turns out to need more bars than an
    // earlier one got (`discover` of `web/src/pine-worker.ts`).
    let (state, outcome, anchor) = loop {
        let bars = window(&bars, requests.chart_bars());
        let anchor = match &study {
            None => bars.bars.first().map(|b: &Bar| b.time),
            Some(_) => chart_bars.first().map(|b| b.time),
        };
        let syminfo = info.quotation(chart, hours);
        if program.calendar {
            let zone = pine_vm::calendar::zone(syminfo.timezone.as_deref().unwrap_or("UTC"));
            if !bars.set_zone(zone) {
                return Some(unsupported("the calendar of this time zone"));
            }
        }
        let bars = Rc::new(bars);
        let caller = match requests.chart(Rc::clone(&bars)) {
            Ok(caller) => caller,
            Err(e) => return Some(error(&e.message)),
        };
        let mut vm = Vm::new(program, bars).with_requests(&caller);
        vm.state.syminfo = caller.quoted_as(syminfo);
        vm.state.env = env.clone();
        vm.state.clock = requests.clock();
        let outcome = vm.run_with(&mut after_bar);
        let refused = |e: &pine_vm::RunError| e.message.starts_with(pine_sema::UNSUPPORTED);
        let outcome = match (outcome, requests.again()) {
            // What a pass gave counts for nothing, unless this engine stopped
            // it itself.
            (Err(e), _) if refused(&e) => Err(e),
            (_, Err(e)) => Err(e),
            (_, Ok(true)) => {
                trace.borrow_mut().clear();
                brokers.borrow_mut().clear();
                continue;
            }
            (outcome, Ok(false)) => outcome,
        };
        break (vm.into_state(), outcome, anchor);
    };
    let ran = run_started.elapsed();
    let (waited, parsed) = host.port.times();
    let waited = waited.saturating_sub(before.0);
    let parsed = parsed.saturating_sub(before.1) + host.parsed.get();
    let [secondary, inner, deepest] = requests.secondary_times();
    host.send(&logs(&state.logs));
    if let Err(e) = outcome {
        return Some(error(&e.message));
    }
    if !program.declared {
        // No `indicator()`: no model (`declarationExecuted`), only `done`;
        // the host reports '腳本沒有輸出'.
        session.screener = Some(screener_view(&[], &state.alerts));
        session.plots = Some(context_plots(&state.plots));
        return None;
    }
    let model_started = Instant::now();
    // A plot moved past the last bar (`placeFuturePlots`): the years of the
    // calendar it needs are read as they are met, one that cannot be is empty.
    let last = chart_bars.last().map_or(f64::NAN, |b| b.time);
    let syminfo = pine_vm::SymInfo {
        timeframe: Rc::from(chart_frame),
        ..state.syminfo.clone()
    };
    let next: RefCell<Vec<f64>> = RefCell::new(vec![last]);
    let more_years = Cell::new(false);
    let future = |distance: usize| {
        let mut next = next.borrow_mut();
        while next.len() <= distance {
            let time = next[next.len() - 1];
            let after = loop {
                match pine_std::projection::next_open(&syminfo, &state.clock, time) {
                    Ok(after) => break after,
                    Err(e) => {
                        let year = e.year.expect("a year to read");
                        let days = host.calendar(year).unwrap_or_default();
                        more_years.set(true);
                        state.clock.years.borrow_mut().insert(year, days);
                    }
                }
            };
            next.push(after);
        }
        next[distance]
    };
    let aligned = study
        .as_ref()
        .map(|s| s.align(&state.plots, &chart_bars, &bars, chart_frame, &future));
    let built = build_model(
        instance_id,
        &program.decl,
        aligned.as_ref().unwrap_or(&state.plots),
        &state.drawings,
        &future,
        anchor,
        &state.input_activity,
    );
    // The JavaScript engine runs the script again for these years.
    if more_years.get() {
        if let Err(e) = requests.objects_kept() {
            return Some(error(&e.message));
        }
    }
    let mut model = built.model;
    let trades = state
        .strategy
        .as_ref()
        .map(|b| pine_draw::strategy::trades(b));
    if let Some(trades) = trades.filter(|t| !t.is_empty()) {
        model.push("trades", Json::Arr(trades));
    }
    session.screener = Some(screener_view(&built.screener_plots, &state.alerts));
    session.plots = Some(context_plots(&state.plots));
    let modelled = model_started.elapsed();
    if options.raw_plots {
        host.send(
            &Json::obj()
                .with("kind", "__raw")
                .with("plots", raw_plots(&state.plots)),
        );
    }
    if options.strategy {
        host.send(
            &Json::obj()
                .with("kind", "__strategy")
                .with("bars", Json::Arr(brokers.take())),
        );
    }
    if options.trace {
        host.send(
            &Json::obj()
                .with("kind", "__trace")
                .with("bars", Json::Arr(trace.take())),
        );
    }
    host.send(&Json::obj().with("kind", "model").with("value", model));
    if options.timing {
        host.send(
            &Json::obj()
                .with("kind", "__timing")
                .with("compile", compiled.as_micros() as f64)
                // The whole run, and of it the requests' data (waiting for
                // it, reading it) and their slices.
                .with("run", ran.as_micros() as f64)
                .with("wait", waited.as_micros() as f64)
                .with("read", (chart_read + parsed).as_micros() as f64)
                .with("secondary", secondary.as_micros() as f64)
                .with("inner", inner.as_micros() as f64)
                .with("deepest", deepest.as_micros() as f64)
                .with(
                    "chart",
                    ran.saturating_sub(waited + parsed + secondary).as_micros() as f64,
                )
                .with("model", modelled.as_micros() as f64),
        );
    }
    None
}

/// `calculationWindow().bars` (`web/src/pine-declaration.ts:52-82`): the
/// last `calc_bars_count` bars, all of them without a count.
fn window(bars: &BarData, count: f64) -> BarData {
    if count == 0.0 {
        return bars.part(0, bars.len());
    }
    let count = count as usize;
    let first = bars.bars[bars.len().saturating_sub(count)].time;
    let from = bars.bars.partition_point(|b| b.time < first);
    bars.part(from, bars.len())
}

/// The name a frame variable is traced under: `$argument_k` (and the entry
/// captures) as is, a function-level `fnN_x` as `x`; block slots, tuple
/// temporaries and `once` flags are not traced (`engine-oracle.cjs`).
fn traced_frame_name(name: &str) -> Option<&str> {
    if name.starts_with("$argument_") {
        return Some(name);
    }
    let rest = name.strip_prefix("fn")?;
    let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
    let local = rest[digits..].strip_prefix('_')?;
    if digits == 0
        || local.starts_with("temp_")
        || local.contains("___once_")
        || local.contains("__loopValue")
    {
        return None;
    }
    Some(local)
}
