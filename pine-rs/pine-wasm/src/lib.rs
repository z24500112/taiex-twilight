// SPDX-License-Identifier: AGPL-3.0-only

//! The engine in a browser (DESIGN.md §2.13): the messages of `pine-host` as texts in
//! the module's memory, without a library in between. For other targets there is
//! nothing here.
//!
//! The page gives (module `pine`):
//!
//! - `send(text, length)`: a message of the engine, one JSON object;
//! - `read(text, length, answer_length) -> answer`: the engine asks for a resource
//!   (`{kind: 'read', …}`) and waits: the page puts the `data` message in memory it
//!   [`reserve`]s, and its length where `answer_length` points;
//! - `next(message_length) -> message`: a run that goes on with its chart waits for the
//!   next message, given as the answer of a read is;
//! - `clock()`: milliseconds that never go back (`performance.now()`), `date()`:
//!   `Date.now()`;
//! - `pow(x, y)`: `Math.pow`;
//! - `panicked(text, length)`: what a panic says, before the module traps;
//!   `out_of_memory()`: the limit is reached, which throws.
//!
//! After a trap or a throw the instance is done with.
#![cfg(target_arch = "wasm32")]

use std::cell::RefCell;
use std::time::Duration;

use pine_draw::Json;
use pine_request::ProviderError;
use pine_session::{answered, error, memory, Options, Port, Session};
use pine_vm::instant::Instant;
use serde_json::Value as JsonValue;

#[global_allocator]
static ALLOCATOR: memory::Limited = memory::Limited;

#[link(wasm_import_module = "pine")]
extern "C" {
    fn send(text: *const u8, length: usize);
    fn read(text: *const u8, length: usize, answer_length: *mut usize) -> *mut u8;
    fn next(length: *mut usize) -> *mut u8;
    fn date() -> f64;
    fn panicked(text: *const u8, length: usize);
}

/// What [`start`] is told, one bit each.
const RAW_PLOTS: u32 = 1;
const TIMING: u32 = 2;
const TRACE: u32 = 4;
const STRATEGY: u32 = 8;
const KEEP_CALLS: u32 = 16;
const PREFETCH: u32 = 32;
const GOES_ON: u32 = 64;
const PATCHES: u32 = 128;

struct Engine {
    session: Session,
    page: Page,
}

thread_local! {
    static ENGINE: RefCell<Option<Engine>> = const { RefCell::new(None) };
}

/// The page around the module.
#[derive(Default)]
struct Page {
    /// The number of the last read, and the times.
    state: RefCell<(u64, Duration, Duration)>,
}

impl Port for Page {
    fn send(&self, message: &Json) {
        let text = message.to_line();
        // SAFETY: the page reads the text before it returns.
        unsafe { send(text.as_ptr(), text.len()) }
    }

    fn read(&self, resource: &str, args: Vec<Json>) -> Result<JsonValue, ProviderError> {
        self.state.borrow_mut().0 += 1;
        let id = self.state.borrow().0;
        let question = Json::obj()
            .with("kind", "read")
            .with("id", id as f64)
            .with("resource", resource)
            .with("args", Json::Arr(args))
            .to_line();
        let started = Instant::now();
        let mut length = 0;
        // SAFETY: the page gives a text of `length` bytes that it reserved here.
        let answer = unsafe {
            let answer = read(question.as_ptr(), question.len(), &mut length);
            taken(answer, length)
        };
        let asked = Instant::now();
        let message = serde_json::from_slice(&answer);
        let mut state = self.state.borrow_mut();
        state.1 += asked - started;
        state.2 += asked.elapsed();
        let unreadable = |e| ProviderError::new(format!("pine-wasm: unreadable message: {e}"));
        answered(message.map_err(unreadable)?)
    }

    fn next(&self) -> Option<JsonValue> {
        loop {
            let mut length = 0;
            // SAFETY: as in `read`.
            let text = unsafe {
                let text = next(&mut length);
                taken(text, length)
            };
            match serde_json::from_slice(&text) {
                Ok(message) => return Some(message),
                Err(e) => self.send(&error(&format!("pine-wasm: unreadable message: {e}"))),
            }
        }
    }

    fn now(&self) -> f64 {
        // SAFETY: it gives a plain number.
        unsafe { date() }
    }

    fn times(&self) -> (Duration, Duration) {
        let state = self.state.borrow();
        (state.1, state.2)
    }
}

/// Memory for a text of the page; the function it is given to frees it.
#[no_mangle]
pub extern "C" fn reserve(length: usize) -> *mut u8 {
    Box::into_raw(vec![0u8; length].into_boxed_slice()).cast()
}

/// The text the page wrote into what it reserved.
///
/// # Safety
/// `text` comes from [`reserve`] with this very length, and nobody uses it after.
unsafe fn taken(text: *mut u8, length: usize) -> Box<[u8]> {
    Box::from_raw(std::ptr::slice_from_raw_parts_mut(text, length))
}

/// A new session; ahead of the first message.
#[no_mangle]
pub extern "C" fn start(flags: u32) {
    std::panic::set_hook(Box::new(|info| {
        let text = info.to_string();
        // SAFETY: the page reads the text before it returns.
        unsafe { panicked(text.as_ptr(), text.len()) }
    }));
    let has = |flag: u32| flags & flag != 0;
    let options = Options {
        raw_plots: has(RAW_PLOTS),
        timing: has(TIMING),
        trace: has(TRACE),
        strategy: has(STRATEGY),
        whole_context: true,
        prefetch: has(PREFETCH),
        goes_on: has(GOES_ON),
        patches: has(PATCHES),
        compile: pine_sema::Options {
            drop_calls: !has(KEEP_CALLS),
            ..Default::default()
        },
    };
    let engine = Engine {
        session: Session::new(options),
        page: Page::default(),
    };
    ENGINE.with(|e| *e.borrow_mut() = Some(engine));
}

/// Answers a message; returns when the answer is sent, and a run that goes on has ended.
///
/// # Safety
/// `text` comes from [`reserve`] with this very length.
#[no_mangle]
pub unsafe extern "C" fn message(text: *mut u8, length: usize) {
    let text = taken(text, length);
    ENGINE.with(|e| {
        let mut engine = e.borrow_mut();
        let Engine { session, page } = engine.as_mut().expect("a session");
        match serde_json::from_slice(&text) {
            Ok(message) => {
                drop(text);
                session.handle(&message, page);
            }
            Err(e) => page.send(&error(&format!("pine-wasm: unreadable message: {e}"))),
        }
    });
}
