// SPDX-License-Identifier: AGPL-3.0-only

//! The engine as a process (DESIGN.md §2.2, `pine-rs/tools/README.md`): one
//! JSON message a line on standard input (`prepare`, `execute`, ...), the
//! engine's messages on standard output (`reply`, `logs`, `model`, `done`,
//! `error`), in the place of the JavaScript worker.
//!
//! ```text
//! pine-host [--raw-plots] [--timing] [--trace] [--strategy] [--keep-calls]
//!           [--whole-context] [--memory-limit <MB>]   the protocol on stdin/stdout
//! pine-host --ir <script.pine>           print the compiled program
//! ```
//!
//! A run that needs data of the market (`request.security()`, M3) writes
//! `{kind:'read', id, resource, args}` and reads its input until the
//! `data` with that id; messages that arrive in between wait their turn.
//! `--keep-calls` runs in every request the helper calls that cannot fail
//! too, as the JavaScript engine does (`pine-sema/src/fallible.rs`), to
//! compare; `--memory-limit` see `memory.rs`. `--whole-context` answers `context`
//! as the stock page's worker does, not with the plots alone.
//!
//! `--raw-plots` adds `{kind:'__raw', plots}` (context.plots before the
//! model) ahead of each `model`, `--timing` adds `{kind:'__timing', ...}`
//! (microseconds spent compiling, running, building the model) ahead of
//! `done`, `--trace` adds `{kind:'__trace', bars}` (the L2 trace: after each
//! bar, `[name, value]` of every global variable that exists, then of the
//! variables of the user-function frames as `@k.name`, `k` counting in
//! creation order the frames that hold one) ahead of `model`, `--strategy` adds
//! `{kind:'__strategy', bars}` (the broker's state after each bar, `null`
//! without `strategy()`) there; all for the comparison harness
//! (`pine-rs/tools/diff-run.mjs`). The message `{kind:'__ir', id, source}` is answered with the compiled program
//! (`{hoisted, dump}`, `pine-rs/tools/schedule-phase1.mjs`).
//! A script using what this engine does not support yet is answered with
//! `error` "not supported yet: <feature> at line:column".

use std::cell::{Cell, RefCell};
use std::collections::VecDeque;
use std::io::{self, BufRead, BufReader, BufWriter, Write};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use pine_draw::Json;
use pine_request::ProviderError;
use pine_session::{answered, error, memory, Options, Port, Session};
use serde_json::Value as JsonValue;

#[global_allocator]
static ALLOCATOR: memory::Limited = memory::Limited;

/// The stack of the engine: a script nests as deep as its author writes, and
/// a request's slice runs within the chart's statement (Windows gives a
/// process one megabyte).
const STACK: usize = 256 << 20;

fn main() {
    let engine = std::thread::Builder::new().stack_size(STACK).spawn(run);
    if engine.expect("a thread").join().is_err() {
        std::process::exit(101);
    }
}

fn run() {
    let mut args = std::env::args().skip(1);
    let mut options = Options::default();
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--raw-plots" => options.raw_plots = true,
            "--timing" => options.timing = true,
            "--trace" => options.trace = true,
            "--strategy" => options.strategy = true,
            "--whole-context" => options.whole_context = true,
            "--goes-on" => options.goes_on = true,
            "--patches" => options.patches = true,
            "--keep-calls" => options.compile.drop_calls = false,
            "--memory-limit" => {
                let megabytes = args.next().and_then(|n| n.parse().ok());
                memory::limit(megabytes.expect("--memory-limit <megabytes>"));
            }
            "--ir" => {
                let path = args.next().expect("--ir <script.pine>");
                let source = std::fs::read_to_string(&path).expect("script");
                options.compile.short = false;
                match pine_sema::compile_with(&source, options.compile, &pine_sema::NoLibraries) {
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
    // An answer with bars is megabytes on one line.
    let host = Pipes {
        input: RefCell::new(BufReader::with_capacity(1 << 20, io::stdin().lock())),
        out: RefCell::new(BufWriter::new(io::stdout().lock())),
        waiting: RefCell::default(),
        reads: Cell::new(0),
        waited: Cell::default(),
        parsed: Cell::default(),
    };
    let mut session = Session::new(options);
    loop {
        let Some(message) = host.next() else {
            break;
        };
        session.handle(&message, &host);
        host.flush();
    }
}

/// The host at the other end of the two pipes.
struct Pipes<'a> {
    input: RefCell<BufReader<io::StdinLock<'a>>>,
    out: RefCell<BufWriter<io::StdoutLock<'a>>>,
    /// Messages that came while a run waited for its data.
    waiting: RefCell<VecDeque<JsonValue>>,
    /// The number of the last read.
    reads: Cell<u64>,
    /// The time spent waiting for data, and parsing it.
    waited: Cell<Duration>,
    parsed: Cell<Duration>,
}

impl Pipes<'_> {
    fn flush(&self) {
        let _ = self.out.borrow_mut().flush();
    }

    /// The next line; `None` at the end of the input.
    fn line(&self) -> Option<String> {
        let mut line = String::new();
        loop {
            line.clear();
            match self.input.borrow_mut().read_line(&mut line) {
                Ok(n) if n > 0 => {}
                _ => return None,
            }
            if !line.trim().is_empty() {
                return Some(line);
            }
        }
    }

    /// The next message; an unreadable line is answered with an error.
    fn receive(&self) -> Option<JsonValue> {
        loop {
            match serde_json::from_str(&self.line()?) {
                Ok(message) => return Some(message),
                Err(e) => {
                    self.send(&error(&format!("pine-host: unreadable message: {e}")));
                    self.flush();
                }
            }
        }
    }
}

impl Port for Pipes<'_> {
    fn send(&self, message: &Json) {
        let mut text = message.to_line();
        text.push('\n');
        let _ = self.out.borrow_mut().write_all(text.as_bytes());
    }

    fn read(&self, resource: &str, args: Vec<Json>) -> Result<JsonValue, ProviderError> {
        let id = self.reads.get() + 1;
        self.reads.set(id);
        self.send(
            &Json::obj()
                .with("kind", "read")
                .with("id", id as f64)
                .with("resource", resource)
                .with("args", Json::Arr(args)),
        );
        self.flush();
        loop {
            let started = Instant::now();
            let line = self.line();
            self.waited.set(self.waited.get() + started.elapsed());
            let Some(line) = line else {
                // Nobody is left to answer, or to read the run's output.
                std::process::exit(0);
            };
            let started = Instant::now();
            let message = serde_json::from_str::<JsonValue>(&line);
            self.parsed.set(self.parsed.get() + started.elapsed());
            let message = message
                .map_err(|e| ProviderError::new(format!("pine-host: unreadable message: {e}")))?;
            let kind = message.get("kind").and_then(JsonValue::as_str);
            if kind != Some("data") {
                self.waiting.borrow_mut().push_back(message);
                continue;
            }
            if message.get("id").and_then(JsonValue::as_u64) != Some(id) {
                continue;
            }
            return answered(message);
        }
    }

    fn next(&self) -> Option<JsonValue> {
        self.flush();
        let waiting = self.waiting.borrow_mut().pop_front();
        waiting.or_else(|| self.receive())
    }

    fn now(&self) -> f64 {
        let now = SystemTime::now().duration_since(UNIX_EPOCH);
        now.map_or(0.0, |d| d.as_millis() as f64)
    }

    fn times(&self) -> (Duration, Duration) {
        (self.waited.get(), self.parsed.get())
    }
}
