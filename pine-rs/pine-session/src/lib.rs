// SPDX-License-Identifier: AGPL-3.0-only

//! The engine as a session of messages (DESIGN.md §2.2, §2.13): `prepare`, `execute`, … in,
//! `reply`, `logs`, `model`, `done`, `error` out, in the place of the JavaScript worker.
//! What is around it (the pipes of `pine-host`, the page of `pine-wasm`) is a [`Port`].

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Duration;

use pine_draw::context::{variables, Run, Snapshot};
use pine_draw::model::{
    build_model, context_plots, prepare_reply, raw_plots, screener_view, Dialog, ModelOutput,
};
use pine_draw::Json;
use pine_request::{
    Chart, Events, FootprintBar, FootprintRange, ProviderError, Range, RequestEnv, RequestProvider,
    SymbolInfo,
};
use pine_vm::instant::Instant;
use pine_vm::ir::Setting;
use pine_vm::plots::PlotStore;
use pine_vm::{Bar, BarData, Given, Program, SessionYear, State, Value, Vm};
use serde_json::Value as JsonValue;

mod closes;
mod going;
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

    /// The next message, for a run that goes on; `None`: there are no more.
    fn next(&self) -> Option<JsonValue> {
        None
    }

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
    /// Answers `context` with all the page may ask for (the server reads the plots
    /// alone), and says what a run warns of.
    pub whole_context: bool,
    /// Tells ahead of a run what it will read, as far as its first bar shows
    /// (`{kind: 'prefetch', reads}`), for a host that can read at once.
    pub prefetch: bool,
    /// A run waits for the next message where its chart goes on (`bars`), a live one and one
    /// that is replayed (`request.replay`), and goes on with it ([`going`]).
    pub goes_on: bool,
    /// The model is told as the page makes it up ([`pine_draw::packed`]), and what an update
    /// changes of it in the place of the whole ([`pine_draw::patch`]).
    pub patches: bool,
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

/// A range as a read says it.
fn wanted(range: &Range) -> Json {
    let mut wanted = Json::obj();
    if let Some(from) = range.from {
        wanted.push("from", from);
    }
    if range.to.is_finite() {
        wanted.push("to", range.to);
    }
    if let Some(limit) = range.limit {
        wanted.push("limit", f64::from(limit));
    }
    wanted
}

/// The answers to a run's questions, through the port.
struct Host<'a> {
    port: &'a dyn Port,
    /// The time it took to turn answers into bars.
    parsed: Cell<Duration>,
    asked: Option<Asked>,
}

/// A host that only notes what it is asked for: bars it answers with one made up, so
/// that what the script asks for on these shows too, and the chart's symbol under other
/// names; there is none of the rest.
struct Asked {
    reads: RefCell<Vec<Json>>,
    info: Rc<SymbolInfo>,
}

impl Host<'_> {
    fn send(&self, message: &Json) {
        self.port.send(message);
    }

    fn read(&self, resource: &str, args: Vec<Json>) -> Result<JsonValue, ProviderError> {
        if let Some(asked) = &self.asked {
            // Trades are downloaded for a script that comes to ask for them, a symbol
            // there is not has no details, and which currency another symbol is
            // traded in is not known yet.
            let rate = args.first() == Some(&Json::from("currency_rate"));
            if !matches!(resource, "footprints" | "symbol") && !rate {
                let read = Json::obj()
                    .with("resource", resource)
                    .with("args", Json::Arr(args));
                asked.reads.borrow_mut().push(read);
            }
            return Err(ProviderError {
                message: "not read yet".into(),
                status: Some(404),
            });
        }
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
        let mut wanted = wanted(range);
        if let Some(session) = session {
            wanted.push("session", session);
        }
        let answer = self.read("bars", vec![ticker.into(), timeframe.into(), wanted]);
        if self.asked.is_some() {
            return Ok(Rc::new(BarData::new(vec![Bar {
                time: range.from.unwrap_or(range.to - 86_400_000.0),
                close_time: range.to,
                open: 1.0,
                high: 1.0,
                low: 1.0,
                close: 1.0,
                volume: 1.0,
            }])));
        }
        let answer = answer?;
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
        let mut wanted = Json::obj().with("from", range.from);
        if let Some(to) = range.to {
            wanted.push("to", to);
        }
        if let Some(limit) = range.limit {
            wanted.push("limit", limit as f64);
        }
        wanted.push("ticksPerRow", range.ticks);
        let answer = self.read("footprints", vec![symbol.into(), timeframe.into(), wanted])?;
        wire::footprints(answer.get("value")).ok_or_else(|| {
            ProviderError::new(format!("{}these footprints", pine_sema::UNSUPPORTED))
        })
    }

    fn symbol(&self, ticker: &str) -> Result<Rc<SymbolInfo>, ProviderError> {
        let answer = self.read("symbol", vec![ticker.into()]);
        if let Some(asked) = &self.asked {
            // The chart's symbol under this one's name: the script asks for more data
            // of the symbol it is run on.
            let (prefix, name) = ticker.split_once(':').unwrap_or(("", ticker));
            let own = [("tickerid", ticker), ("prefix", prefix), ("ticker", name)];
            let info = own
                .iter()
                .fold((*asked.info).clone(), |info, (field, text)| {
                    info.with(field, Value::str(text))
                });
            return Ok(Rc::new(info));
        }
        match answer?.get("value") {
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

/// `mapAlert`.
fn told(a: &pine_vm::outputs::Alert) -> Json {
    let mut out = Json::obj()
        .with("id", a.id.as_str())
        .with("message", a.message.as_str());
    if let Some(title) = &a.title {
        out.push("title", Json::from(title));
    }
    out.push("time", a.time);
    out.push("barIndex", a.bar as f64);
    if let Some(freq) = &a.freq {
        out.push("freq", freq.as_str());
    }
    out
}

fn warning(w: &pine_request::Warning) -> Json {
    Json::obj()
        .with("message", w.message.as_str())
        .with("method", w.method)
        .with("bar", w.bar as f64)
}

pub fn error(message: &str) -> Json {
    Json::obj().with("kind", "error").with("message", message)
}

/// What the last static run leaves for the host's questions after `done`
/// (the screener view and the `context` snapshot of its plots).
#[derive(Default)]
struct Answers {
    screener: Option<Json>,
    plots: Option<Rc<PlotStore>>,
    snapshot: Option<Snapshot>,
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
            asked: None,
        };
        let mut answer = |message: &JsonValue| {
            handle(
                message,
                &self.options,
                &mut self.answers,
                &mut self.known,
                &host,
            )
        };
        // A run that went on ends with the message that is not its own.
        let mut next = answer(message);
        while let Some(message) = next {
            next = answer(&message);
        }
    }
}

/// A library a script imports, and its text (`None`: the host has none).
type Text = ((String, String, u64), Option<String>);

/// The script compiled last, for the next stock it runs on: a program is the same
/// for all of them, and nothing of a run stays in it.
struct Compiled {
    source: String,
    /// It runs with any values of the inputs, not only the script's own.
    any_input: bool,
    /// It goes on with bars to come.
    goes_on: bool,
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
    (any_input, goes_on): (bool, bool),
) -> Result<Rc<Program>, pine_sema::CompileError> {
    let libraries = Libraries {
        host,
        texts: RefCell::default(),
    };
    if let Some(k) = known.as_ref().filter(|k| k.source == source) {
        memory::begin(k.bytes);
        let fits = (k.any_input || !any_input) && (k.goes_on || !goes_on);
        if k.same_libraries(&libraries) && fits {
            return Ok(Rc::clone(&k.program));
        }
    }
    *known = None;
    memory::begin(0);
    let before = memory::used();
    let compile = pine_sema::Options {
        any_input,
        goes_on,
        ..options.compile
    };
    let program = Rc::new(pine_sema::compile_with(source, compile, &libraries)?);
    if pine_sema::holds_no_object(&program) {
        *known = Some(Compiled {
            source: source.to_string(),
            any_input,
            goes_on: goes_on || pine_sema::goes_on_alike(&program),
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
) -> Option<JsonValue> {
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
            match execute(message, options, session, known, host) {
                // The bars and the values of the run are gone by now.
                End::Failed(e) => host.send(&e),
                End::Done => host.send(&done()),
                End::Next(message) => return message,
            }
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
            let select = message.get("select").and_then(JsonValue::as_array);
            let select: Option<Vec<&str>> =
                select.map(|a| a.iter().filter_map(JsonValue::as_str).collect());
            let reply = Json::obj().with("kind", "reply").with("id", wire::id(&id));
            if options.whole_context {
                let snapshot = session.snapshot.as_ref();
                let value = snapshot.map_or(Json::Null, |s| s.json(select.as_deref()));
                host.send(&reply.with("value", value));
                return None;
            }
            let select = select.unwrap_or_default();
            let reply = match &session.plots {
                None => reply.with("value", Json::Null),
                Some(_) if select.iter().any(|s| *s != "plots") => reply.with(
                    "error",
                    format!("{}context {}", pine_sema::UNSUPPORTED, select.join(",")),
                ),
                Some(plots) => {
                    let plots = context_plots(plots);
                    reply.with("value", Json::obj().with("plots", plots))
                }
            };
            host.send(&reply)
        }
        other => host.send(&error(&format!(
            "{}the {other} message",
            pine_sema::UNSUPPORTED
        ))),
    }
    None
}

/// How a run ends.
enum End {
    /// With an answer of its own.
    Failed(Json),
    Done,
    /// It went on, until this message: the next one's.
    Next(Option<JsonValue>),
}

impl From<Json> for End {
    fn from(answer: Json) -> End {
        End::Failed(answer)
    }
}

/// `chartTickerOf`: the chart's ticker, with the kind of its candles.
fn chart_ticker(market: &JsonValue) -> String {
    let text = |key: &str| market.get(key).and_then(JsonValue::as_str).unwrap_or("");
    match text("chartStyle") {
        style @ "heikinashi" => format!("{};{style}", text("symbol")),
        _ => text("symbol").to_string(),
    }
}

/// `fetchStudyBars`: the bars of the timeframe a script declares, or the answer
/// to the run where there are none.
fn study_bars(
    study: &study::Study,
    market: &JsonValue,
    last: &pine_vm::Bar,
    from: Option<f64>,
    host: &Host<'_>,
) -> Result<Rc<BarData>, Json> {
    let refused = |what: &str| error(&format!("{}{what}", pine_sema::UNSUPPORTED));
    let text = |key: &str| market.get(key).and_then(JsonValue::as_str);
    let ticker = &chart_ticker(market);
    if ticker.starts_with("={") {
        return Err(refused("indicator(timeframe=) on this chart"));
    }
    let (to, limit) = study::Study::range(last);
    // One that goes on reads its last bar again, and what came after it.
    let range = Range {
        from,
        to,
        limit: from.is_none().then_some(limit),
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
    let dialog = dialog(request)?;
    let study = study::Study::of(&decl, frame.unwrap_or(""), &dialog).ok()??;
    let bars = wire::bars(request.get("bars")).ok()?.bars;
    study_bars(&study, market, bars.last()?, None, host).err()
}

/// The values of the settings dialog a run is asked for with. `None`: one that is
/// no plain value.
fn dialog(request: &JsonValue) -> Option<Dialog> {
    let values = |key: &str| -> Option<Vec<(String, pine_vm::Value)>> {
        let values = request.get(key).and_then(JsonValue::as_object);
        let value = |(k, v): (&String, &JsonValue)| Some((k.clone(), wire::value(v)?));
        values.into_iter().flatten().map(value).collect()
    };
    let mut props = values("props")?;
    // `restoreStrategyProperties`: the spellings of earlier workspaces.
    for (key, value) in &mut props {
        let pine_vm::Value::Str(text) = &value else {
            continue;
        };
        let now = match (key.as_str(), text.as_str()) {
            ("default_qty_type", "strategy.fixed") => "fixed",
            ("default_qty_type", "cash" | "strategy.cash") => "cash_per_order",
            ("default_qty_type", "strategy.percent_of_equity") => "percent_of_equity",
            ("commission_type", "commission.percent") => "percent",
            ("commission_type", "commission.cash_per_contract") => "cash_per_contract",
            ("commission_type", "commission.cash_per_order") => "cash_per_order",
            _ => continue,
        };
        *value = pine_vm::Value::str(now);
    }
    Some(Dialog {
        inputs: values("inputs")?,
        props,
    })
}

/// `requireCalculatedBars` of the dialog's count, else the declared one.
fn calculated_bars(program: &Program, dialog: &Dialog) -> Result<f64, String> {
    match study::setting(&program.decl, dialog, "calc_bars_count") {
        None => Ok(match program.decl.setting("calc_bars_count") {
            Some(Setting::Num(n)) if *n > 0.0 => *n,
            _ => 0.0,
        }),
        Some(pine_vm::Value::Num(n)) if n.fract() == 0.0 && (0.0..=2f64.powi(53)).contains(n) => {
            Ok(*n)
        }
        Some(_) => Err("calc_bars_count 必須是大於或等於 0 的整數".into()),
    }
}

/// Runs a script on a stock and says what it gives, but for the end: the error it ends
/// with, `None` when it is done.
fn execute(
    message: &JsonValue,
    options: &Options,
    session: &mut Answers,
    known: &mut Option<Compiled>,
    host: &Host<'_>,
) -> End {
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
    // A chart that goes on: its bars so far, or (`again`) the last of them, which is
    // still forming, given once more.
    let live = match request.get("mode").and_then(JsonValue::as_str) {
        Some("static") => false,
        Some("live") if options.whole_context => true,
        _ => return unsupported("live mode").into(),
    };
    let Some(dialog) = dialog(&request) else {
        return unsupported("a setting of this form").into();
    };
    if request.get("historyState").and_then(JsonValue::as_str) == Some("backfill") {
        return unsupported("deferred history").into();
    }
    let started = Instant::now();
    // The page's dialog changes the inputs, and the program is to stay.
    let any_input = options.whole_context || !dialog.inputs.is_empty();
    // A chart of the past goes on only in replay: the machines that stay take memory.
    let replay = request.get("replay") == Some(&JsonValue::Bool(true));
    let goes_on = options.goes_on && options.whole_context && (live || replay);
    let program = match compiled(source, options, known, host, (any_input, goes_on)) {
        Ok(p) => p,
        // Errors of the transpilation come after the run's first `logs`,
        // as the worker sends them; type errors and refusals alone.
        Err(e @ pine_sema::CompileError::Error(_)) => {
            // The bars of a timeframe the script declares are read before that,
            // where the script alone (without a library) is right.
            if let Some(failed) = study_of_failed(source, &request, host) {
                return failed.into();
            }
            host.send(&logs(&[]));
            return error(&e.to_string()).into();
        }
        Err(e) => return error(&e.to_string()).into(),
    };
    let compiled = started.elapsed();
    let program = &*program;
    let declared = match calculated_bars(program, &dialog) {
        Ok(count) => count,
        Err(e) => return error(&e).into(),
    };
    // The requests are compiled for the script's own.
    let written = program.decl.setting("dynamic_requests") != Some(&Setting::Bool(false));
    let settings = dialog.settings(&program.decl);
    let asked = settings.iter().find(|(k, _)| k == "dynamic_requests");
    let other = asked.is_some_and(|(_, v)| v.truthy() != written);
    if other && !program.requests.is_empty() {
        return unsupported("dynamic_requests as the dialog has it").into();
    }
    let mut given = Given {
        settings,
        ..Given::default()
    };
    given.set_inputs(&program.decl.inputs, &dialog.inputs);
    let given = Rc::new(given);
    let read_started = Instant::now();
    let derived = request
        .get("bars")
        .zip(request.get("market"))
        .and_then(|(bars, market)| {
            let info = market.get("symbolInfo")?;
            closes::derived(bars, market.get("timeframe")?.as_str()?, info)
        });
    let bars = match wire::bars(derived.as_ref().or(request.get("bars"))) {
        // The server's charts end with the last finished bar.
        Ok(b) if b.is_forming() && !options.whole_context => {
            return unsupported("forming bars").into()
        }
        Ok(b) => b,
        Err(what) => return unsupported(&what).into(),
    };
    let chart_read = read_started.elapsed();
    if bars.bars.is_empty() {
        return unsupported("a run without bars").into();
    }
    if program.nested_heikin_ashi {
        host.send(&logs(&[]));
        return error(pine_std::ticker::NESTED_HEIKIN_ASHI).into();
    }
    let market = request.get("market").cloned().unwrap_or(JsonValue::Null);
    let chart_frame = market
        .get("timeframe")
        .and_then(JsonValue::as_str)
        .unwrap_or("");
    let run_started = Instant::now();
    let ticker = &*chart_ticker(&market);
    // The script runs on the bars of the timeframe it declares.
    let study = match study::Study::of(&program.decl, chart_frame, &dialog) {
        Ok(study) => study,
        Err(e) => return error(&e).into(),
    };
    let whole_chart = study.is_some().then(|| bars.part(0, bars.len()));
    let chart_bars = bars.bars.clone();
    let bars = match &study {
        None => Rc::new(bars),
        Some(s) => match study_bars(s, &market, &chart_bars[chart_bars.len() - 1], None, host) {
            Ok(b) => b,
            Err(failed) => return failed.into(),
        },
    };
    let chart = study.as_ref().map_or(chart_frame, |s| &s.timeframe);
    let info = Rc::new(wire::symbol(
        market.get("symbolInfo").unwrap_or(&JsonValue::Null),
    ));
    let hours = market.get("session").and_then(JsonValue::as_str);
    // The tickers a script makes of its own chart's have the chart's candles.
    let own = match ticker.ends_with(";heikinashi") {
        false => (*info).clone(),
        true => {
            let base = info.text("tickerid").unwrap_or(ticker);
            let base = base.split(';').next().unwrap_or(base);
            match pine_std::ticker::of_price_chart(&format!("{base};heikinashi")) {
                Ok(own) => info.with("tickerid", pine_vm::Value::str(&own)),
                Err(e) => return error(&e.message).into(),
            }
        }
    };
    let on = Chart {
        ticker: ticker.to_string(),
        tickerid: own
            .get("tickerid")
            .unwrap_or_else(|| pine_vm::Value::str(ticker)),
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
        given: Rc::clone(&given),
        fixed: program.fixed_requests,
        data: program.data,
        // One instant for the whole run: the host's, else this one.
        now: wire::number(request.get("now")).unwrap_or_else(|| host.port.now()),
    };
    let requests = RequestEnv::new(host, on.clone());
    if !program.requests.is_empty() && hours == Some("extended") {
        return unsupported("request.security() on an extended session").into();
    }
    // What the chart shows (`visibleRange`).
    let shown = request.get("visibleRange");
    let edge = |side: &str| wire::number(shown?.get(side));
    let visible = edge("left").zip(edge("right"));
    let env = match requests.environment(program, &own, chart, None, visible, ticker) {
        Ok(env) => env,
        Err(what) => return unsupported(&what).into(),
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
    if options.prefetch && (!program.requests.is_empty() || program.data) {
        let probe = Host {
            port: host.port,
            parsed: Cell::default(),
            asked: Some(Asked {
                reads: RefCell::default(),
                info: Rc::clone(&info),
            }),
        };
        let tried = RequestEnv::new(&probe, on).probing();
        // Once more where a request made another's window wider.
        for _ in 0..2 {
            let bars = Rc::new(window(&bars, tried.chart_bars()));
            let Ok(caller) = tried.chart(Rc::clone(&bars)) else {
                break;
            };
            let syminfo = caller.quoted_as(info.quotation(chart, hours));
            let mut vm = Vm::new(program, bars).with_requests(Rc::new(caller));
            vm.state.syminfo = syminfo;
            vm.state.env = env.clone();
            vm.state.given = Rc::clone(&given);
            vm.state.clock = tried.clock();
            vm.state.live = live;
            vm.try_ends();
            if !tried.tried() {
                break;
            }
            // Those of the wider windows are asked for instead.
            let asked = probe.asked.as_ref().expect("it notes them");
            let bars = |read: &Json| read.get("resource") == Some(&Json::from("bars"));
            asked.reads.borrow_mut().retain(|read| !bars(read));
        }
        requests.expect(&tried);
        drop(tried);
        let asked = probe.asked.map(|a| a.reads.into_inner());
        let reads = asked.unwrap_or_default();
        if !reads.is_empty() {
            host.send(
                &Json::obj()
                    .with("kind", "prefetch")
                    .with("reads", Json::Arr(reads)),
            );
        }
    }
    // What the engine cannot go on with ends here, and the page starts over with what comes.
    if goes_on && !bars.has_spans() {
        let own = study
            .as_ref()
            .zip(whole_chart)
            .map(|(study, chart)| going::Own {
                study,
                chart: RefCell::new(chart),
                read: Box::new(|last: &Bar, from: f64| {
                    study_bars(study, &market, last, Some(from), host)
                }),
            });
        let going = going::Going {
            view: View {
                instance_id,
                program,
                dialog: &dialog,
                host,
                frame: chart_frame,
            },
            requests: &requests,
            info: &info,
            hours,
            frame: chart,
            own,
            env: &env,
            given: &given,
            live,
            prefetch: options.prefetch,
            patches: options.patches,
            known: RefCell::default(),
        };
        return going.run(bars.part(0, bars.len()));
    }
    // The script runs again when a request turns out to need more bars than an
    // earlier one got (`discover` of `web/src/pine-worker.ts`).
    let mut passes: Vec<f64> = Vec::new();
    let (mut state, outcome, anchor, variables, caller) = loop {
        let pass = Instant::now();
        let bars = window(&bars, requests.chart_bars());
        let anchor = match &study {
            None => bars.bars.first().map(|b: &Bar| b.time),
            Some(_) => chart_bars.first().map(|b| b.time),
        };
        let syminfo = info.quotation(chart, hours);
        if program.calendar {
            let zone = pine_vm::calendar::zone(syminfo.timezone.as_deref().unwrap_or("UTC"));
            if !bars.set_zone(zone) {
                return unsupported("the calendar of this time zone").into();
            }
        }
        let bars = Rc::new(bars);
        let caller = match requests.chart(Rc::clone(&bars)) {
            Ok(caller) => Rc::new(caller),
            Err(e) => return error(&e.message).into(),
        };
        let mut vm = Vm::new(program, bars).with_requests(Rc::clone(&caller) as _);
        vm.state.syminfo = caller.quoted_as(syminfo);
        vm.state.env = env.clone();
        vm.state.given = Rc::clone(&given);
        vm.state.clock = requests.clock();
        vm.state.live = live;
        let outcome = vm.run_with(&mut after_bar);
        let refused = |e: &pine_vm::RunError| e.message.starts_with(pine_sema::UNSUPPORTED);
        let again = requests.again(&caller);
        passes.push(pass.elapsed().as_micros() as f64);
        let outcome = match (outcome, again) {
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
        let variables = match options.whole_context {
            true => variables(&vm, &program.slots),
            false => Json::Null,
        };
        break (vm.into_state(), outcome, anchor, variables, caller);
    };
    let plots = Rc::new(std::mem::take(&mut state.plots));
    let ran = run_started.elapsed();
    let (waited, parsed) = host.port.times();
    let waited = waited.saturating_sub(before.0);
    let parsed = parsed.saturating_sub(before.1) + host.parsed.get();
    let [secondary, inner, deepest] = requests.secondary_times();
    let warnings = match (options.whole_context, &outcome) {
        (true, Ok(())) => requests.warnings(),
        _ => Vec::new(),
    };
    let warnings: Vec<Json> = warnings.iter().map(warning).collect();
    let alerts = state.alerts.fired.iter();
    let alerts = alerts.filter(|_| options.whole_context && outcome.is_ok());
    let mut told: Vec<Json> = alerts
        .map(|a| Json::obj().with("kind", "alert").with("value", told(a)))
        .collect();
    let warned = warnings
        .iter()
        .map(|w| Json::obj().with("kind", "warning").with("value", w.clone()));
    // A chart that goes on tells of them behind the model, the warnings first, and then
    // has none.
    match live {
        true => told.splice(..0, warned).for_each(drop),
        false => told.extend(warned),
    }
    if !live {
        told.drain(..).for_each(|t| host.send(&t));
    }
    host.send(&logs(&state.logs));
    if options.whole_context && outcome.is_ok() {
        session.snapshot = Some(Snapshot::of(Run {
            declared: program.declared,
            decl: &program.decl,
            dialog: &dialog,
            bars: &state.bars.bars,
            plots: Rc::clone(&plots),
            variables,
            strategy: state.strategy.as_deref(),
            warnings: if live { Vec::new() } else { warnings },
            live,
        }));
    }
    if let Err(e) = outcome {
        return error(&e.message).into();
    }
    if !program.declared {
        // No `indicator()`: no model (`declarationExecuted`), only `done`;
        // the host reports '腳本沒有輸出'.
        session.screener = Some(screener_view(&[], &state.alerts));
        session.plots = Some(Rc::clone(&plots));
        return End::Done;
    }
    let model_started = Instant::now();
    let view = View {
        instance_id,
        program,
        dialog: &dialog,
        host,
        frame: chart_frame,
    };
    let last = chart_bars.last().map_or(f64::NAN, |b| b.time);
    let align = |future: &dyn Fn(usize) -> f64| {
        let study = study.as_ref()?;
        Some(study.align(&plots, &chart_bars, &bars, chart_frame, live, future))
    };
    let (built, more_years) = view.model(&state, &plots, anchor, last, align);
    // The JavaScript engine runs the script again for these years.
    if more_years {
        if let Err(e) = caller.objects_kept() {
            return error(&e.message).into();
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
    session.plots = Some(Rc::clone(&plots));
    let modelled = model_started.elapsed();
    if options.raw_plots {
        host.send(
            &Json::obj()
                .with("kind", "__raw")
                .with("plots", raw_plots(&plots)),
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
    let model = match options.patches {
        true => pine_draw::packed(&model),
        false => model,
    };
    host.send(&Json::obj().with("kind", "model").with("value", model));
    told.iter().for_each(|t| host.send(t));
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
                // Each time the whole script ran.
                .with(
                    "passes",
                    Json::Arr(passes.into_iter().map(Json::from).collect()),
                )
                .with(
                    "chart",
                    ran.saturating_sub(waited + parsed + secondary).as_micros() as f64,
                )
                .with("model", modelled.as_micros() as f64),
        );
    }
    End::Done
}

/// What the model of a run is made with.
struct View<'a> {
    instance_id: &'a str,
    program: &'a Program,
    dialog: &'a Dialog,
    host: &'a Host<'a>,
    /// The chart's timeframe.
    frame: &'a str,
}

impl View<'_> {
    /// The model, and whether it needed years of the calendar that were not read.
    /// `last`: the chart's last bar.
    fn model(
        &self,
        state: &State,
        plots: &PlotStore,
        anchor: Option<f64>,
        last: f64,
        align: impl FnOnce(&dyn Fn(usize) -> f64) -> Option<PlotStore>,
    ) -> (ModelOutput, bool) {
        // A plot moved past the last bar (`placeFuturePlots`): the years of the
        // calendar it needs are read as they are met, one that cannot be is empty.
        let syminfo = pine_vm::SymInfo {
            timeframe: Rc::from(self.frame),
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
                            let days = self.host.calendar(year).unwrap_or_default();
                            more_years.set(true);
                            state.clock.years.borrow_mut().insert(year, days);
                        }
                    }
                };
                next.push(after);
            }
            next[distance]
        };
        let aligned = align(&future);
        let built = build_model(
            self.instance_id,
            &self.program.decl,
            aligned.as_ref().unwrap_or(plots),
            &state.drawings,
            &future,
            anchor,
            (self.dialog, &state.input_activity),
        );
        (built, more_years.get())
    }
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
