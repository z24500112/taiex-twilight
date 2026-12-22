// SPDX-License-Identifier: AGPL-3.0-only

//! The engine as a process (DESIGN.md §2.2, `pine-rs/tools/README.md`): one
//! JSON message a line on standard input (`prepare`, `execute`, ...), the
//! engine's messages on standard output (`reply`, `logs`, `model`, `done`,
//! `error`), in the place of the JavaScript worker.
//!
//! ```text
//! pine-host [--raw-plots] [--timing] [--trace]   the protocol on stdin/stdout
//! pine-host --ir <script.pine>           print the compiled program
//! ```
//!
//! `--raw-plots` adds `{kind:'__raw', plots}` (context.plots before the
//! model) ahead of each `model`, `--timing` adds `{kind:'__timing', ...}`
//! (microseconds spent compiling, running, building the model) ahead of
//! `done`, `--trace` adds `{kind:'__trace', bars}` (the L2 trace: after each
//! bar, `[name, value]` of every global variable that exists, then of the
//! variables of the user-function frames as `@k.name`, `k` counting in
//! creation order the frames that hold one) ahead of `model`; all for the comparison harness (`pine-rs/tools/diff-run.mjs`). The
//! message `{kind:'__ir', id, source}` is answered with the compiled program
//! (`{hoisted, dump}`, `pine-rs/tools/schedule-phase1.mjs`).
//! A script using what this engine does not support yet is answered with
//! `error` "not supported yet: <feature> at line:column".

use std::io::{self, BufRead, BufWriter, Write};
use std::time::Instant;

use pine_draw::model::{build_model, context_plots, prepare_reply, raw_plots, screener_view};
use pine_draw::Json;
use pine_vm::ir::Setting;
use pine_vm::{Bar, BarData, Vm};
use serde_json::Value as JsonValue;

mod wire;

struct Options {
    raw_plots: bool,
    timing: bool,
    trace: bool,
}

fn main() {
    let mut args = std::env::args().skip(1);
    let mut options = Options {
        raw_plots: false,
        timing: false,
        trace: false,
    };
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--raw-plots" => options.raw_plots = true,
            "--timing" => options.timing = true,
            "--trace" => options.trace = true,
            "--ir" => {
                let path = args.next().expect("--ir <script.pine>");
                let source = std::fs::read_to_string(&path).expect("script");
                match pine_sema::compile(&source) {
                    Ok(program) => {
                        print!("{}", program.dump());
                        println!("hoisted {}", program.hoisted_calls().join(" "));
                    }
                    Err(e) => println!("error {e}"),
                }
                return;
            }
            other => {
                eprintln!("pine-host: unknown option {other}");
                std::process::exit(2);
            }
        }
    }
    let stdin = io::stdin();
    let stdout = io::stdout();
    let mut out = BufWriter::new(stdout.lock());
    let mut session = Session::default();
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let message: JsonValue = match serde_json::from_str(&line) {
            Ok(m) => m,
            Err(e) => {
                send(
                    &mut out,
                    &error(&format!("pine-host: unreadable message: {e}")),
                );
                continue;
            }
        };
        handle(&message, &options, &mut session, &mut out);
        let _ = out.flush();
    }
}

fn send(out: &mut impl Write, message: &Json) {
    let mut text = message.to_line();
    text.push('\n');
    let _ = out.write_all(text.as_bytes());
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

fn error(message: &str) -> Json {
    Json::obj().with("kind", "error").with("message", message)
}

/// What the last static run leaves for the host's questions after `done`
/// (the screener view and the `context` snapshot of its plots).
#[derive(Default)]
struct Session {
    screener: Option<Json>,
    plots: Option<Json>,
}

fn handle(message: &JsonValue, options: &Options, session: &mut Session, out: &mut impl Write) {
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
            let reply = match pine_sema::prepare(source) {
                Ok(decl) => reply.with("value", prepare_reply(&decl)),
                Err(e) => reply.with("error", e.to_string()),
            };
            send(out, &reply);
        }
        "execute" => {
            // `screenerPlots.clear(); screenerAlerts.clear()`.
            *session = Session::default();
            execute(message, options, session, out)
        }
        // The compiled program, for the schedule check (DESIGN.md §3, L3).
        "__ir" => {
            let source = message
                .get("source")
                .and_then(JsonValue::as_str)
                .unwrap_or("");
            let reply = Json::obj().with("kind", "reply").with("id", wire::id(&id));
            let reply = match pine_sema::compile(source) {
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
            send(out, &reply);
        }
        // Reads are never made yet.
        "data" => {}
        // `screenerView()`: the plots the model registered and the
        // `alertcondition()` values.
        "screener" => {
            let value = session.screener.clone().unwrap_or_else(|| {
                Json::obj()
                    .with("plots", Json::Arr(Vec::new()))
                    .with("alerts", Json::Arr(Vec::new()))
            });
            send(
                out,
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
            send(out, &reply)
        }
        other => send(
            out,
            &error(&format!("{}the {other} message", pine_sema::UNSUPPORTED)),
        ),
    }
}

fn execute(message: &JsonValue, options: &Options, session: &mut Session, out: &mut impl Write) {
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
        return send(out, &unsupported("live mode"));
    }
    for key in ["props", "inputs"] {
        if request
            .get(key)
            .and_then(JsonValue::as_object)
            .is_some_and(|o| !o.is_empty())
        {
            return send(out, &unsupported(&format!("request.{key}")));
        }
    }
    if request.get("historyState").and_then(JsonValue::as_str) == Some("backfill") {
        return send(out, &unsupported("deferred history"));
    }
    let started = Instant::now();
    let program = match pine_sema::compile(source) {
        Ok(p) => p,
        // Errors of the transpilation come after the run's first `logs`,
        // as the worker sends them; type errors and refusals alone.
        Err(e @ pine_sema::CompileError::Error(_)) => {
            send(out, &logs(&[]));
            return send(out, &error(&e.to_string()));
        }
        Err(e) => return send(out, &error(&e.to_string())),
    };
    let compiled = started.elapsed();
    let bars = match wire::bars(request.get("bars")) {
        Ok(b) => b,
        Err(what) => return send(out, &unsupported(&what)),
    };
    if bars.is_empty() {
        return send(out, &unsupported("a run without bars"));
    }
    let market = request.get("market").cloned().unwrap_or(JsonValue::Null);
    let chart = market
        .get("timeframe")
        .and_then(JsonValue::as_str)
        .unwrap_or("");
    if let Some(Setting::Str(frame)) = program.decl.setting("timeframe") {
        // `studyTimeframeSettings`: the script runs on another timeframe's
        // bars (a `bars` read, M3), unless it names the chart's.
        let name = |text: &str| pine_std::timeframe::parse(text).map(|t| t.name());
        if !frame.is_empty() && name(frame) != name(chart) {
            return send(
                out,
                &unsupported("indicator(timeframe=) of another timeframe"),
            );
        }
    }
    let bars = window(bars, &program.decl);
    let anchor = bars.first().map(|b: &Bar| b.time);
    let run_started = Instant::now();
    let mut bars = BarData::new(bars);
    let info = market.get("symbolInfo").cloned().unwrap_or(JsonValue::Null);
    let hours = market.get("session").and_then(JsonValue::as_str);
    let syminfo = symbol(&info, chart, hours);
    if program.calendar {
        let zone = pine_vm::calendar::zone(syminfo.timezone.as_deref().unwrap_or("UTC"));
        if !bars.set_zone(zone) {
            return send(out, &unsupported("the calendar of this time zone"));
        }
    }
    let market = pine_std::environment::Market {
        symbol: &|field| wire::value(info.get(field)?),
        timeframe: chart,
        session: hours,
        light: request.get("chartTheme").and_then(JsonValue::as_str) == Some("light"),
    };
    let env: Result<Vec<_>, String> = program
        .env
        .iter()
        .map(|name| pine_std::environment::resolve(name, &market))
        .collect();
    let env = match env {
        Ok(env) => env,
        Err(what) => return send(out, &unsupported(&what)),
    };
    let mut vm = Vm::new(&program, bars);
    vm.state.syminfo = syminfo;
    vm.state.env = env;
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
    let mut trace: Vec<Json> = Vec::new();
    let outcome = vm.run_with(|vm| {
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
            let function = &program.functions[frame.func as usize];
            let mut found = false;
            for (store, slot) in frame.stores.iter().zip(&function.slots) {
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
        trace.push(Json::Arr(entries));
    });
    let ran = run_started.elapsed();
    send(out, &logs(&vm.state.logs));
    if let Err(e) = outcome {
        return send(out, &error(&e.message));
    }
    let state = vm.into_state();
    if !program.declared {
        // No `indicator()`: no model (`declarationExecuted`), only `done`;
        // the host reports '腳本沒有輸出'.
        session.screener = Some(screener_view(&[], &state.alerts));
        session.plots = Some(context_plots(&state.plots));
        return send(out, &Json::obj().with("kind", "done"));
    }
    let model_started = Instant::now();
    let live = state.labels.live();
    let built = build_model(
        instance_id,
        &program.decl,
        &state.plots,
        &live,
        anchor,
        &state.input_activity,
    );
    if built.past_end {
        return send(out, &unsupported("a plot offset past the last bar"));
    }
    let model = built.model;
    session.screener = Some(screener_view(&built.screener_plots, &state.alerts));
    session.plots = Some(context_plots(&state.plots));
    let modelled = model_started.elapsed();
    if options.raw_plots {
        send(
            out,
            &Json::obj()
                .with("kind", "__raw")
                .with("plots", raw_plots(&state.plots)),
        );
    }
    if options.trace {
        send(
            out,
            &Json::obj()
                .with("kind", "__trace")
                .with("bars", Json::Arr(trace)),
        );
    }
    send(out, &Json::obj().with("kind", "model").with("value", model));
    if options.timing {
        send(
            out,
            &Json::obj()
                .with("kind", "__timing")
                .with("compile", compiled.as_micros() as f64)
                .with("run", ran.as_micros() as f64)
                .with("model", modelled.as_micros() as f64),
        );
    }
    send(out, &Json::obj().with("kind", "done"));
}

/// `syminfo.mintick` and friends (`format.mintick`), the time zone and the
/// session of the chart's symbol.
fn symbol(info: &JsonValue, chart: &str, session: Option<&str>) -> pine_vm::SymInfo {
    let number = |key: &str| info.get(key).and_then(JsonValue::as_f64);
    let text = |key: &str| info.get(key).and_then(JsonValue::as_str);
    // `info.exchangeHours`.
    let hours = match session {
        Some("extended") => text("session_extended").or(text("session")),
        _ => text("session"),
    };
    pine_vm::SymInfo {
        mintick: number("mintick"),
        minmove: number("minmove"),
        pricescale: number("pricescale"),
        timezone: text("timezone").map(std::rc::Rc::from),
        timeframe: std::rc::Rc::from(chart),
        overnight: hours.and_then(pine_std::environment::overnight),
        delayed_feed: text("tickerid").is_some_and(|t| t.starts_with("TWSE_DLY:")),
    }
}

/// `calculationWindow().bars` (`web/src/pine-declaration.ts:52-82`): the
/// last `calc_bars_count` bars, all of them without a count.
fn window(mut bars: Vec<Bar>, decl: &pine_vm::ir::Declaration) -> Vec<Bar> {
    let count = match decl.setting("calc_bars_count") {
        Some(Setting::Num(n)) if *n > 0.0 => *n as usize,
        _ => return bars,
    };
    let first = bars[bars.len().saturating_sub(count)].time;
    let from = bars.partition_point(|b| b.time < first);
    bars.split_off(from)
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
