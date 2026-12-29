// SPDX-License-Identifier: AGPL-3.0-only

//! A run that goes on with its chart (DESIGN.md §2.14): a live one, whose last bar comes
//! again and again (`openLiveStream` of `web/pine-realtime-build.ts`), or bar replay, which
//! shows one more (`continuePineStatic`). The run waits here for the next message; one that
//! is not its own ends it. `done` says whether it can go on (`goesOn`).

use std::cell::RefCell;
use std::rc::Rc;

use pine_draw::context::{self, Run};
use pine_draw::Json;
use pine_request::{Caller, RequestEnv, SymbolInfo};
use pine_vm::interp::EnvValue;
use pine_vm::{Bar, BarData, Given, RunError, Vm};
use serde_json::Value as JsonValue;

use crate::study::Study;
use crate::{done, error, logs, told, variables, warning, wire, End, View};

pub(crate) struct Going<'a> {
    pub view: View<'a>,
    pub requests: &'a RequestEnv<'a>,
    pub info: &'a SymbolInfo,
    /// The chart's session.
    pub hours: Option<&'a str>,
    /// The timeframe of the bars the script runs on.
    pub frame: &'a str,
    /// Of a script on a timeframe of its own.
    pub own: Option<Own<'a>>,
    pub env: &'a [EnvValue],
    pub given: &'a Rc<Given>,
    pub live: bool,
    /// Tells ahead of an update what its requests will read ([`crate::Options::prefetch`]).
    pub prefetch: bool,
    /// [`crate::Options::patches`]
    pub patches: bool,
    /// The model as the page has it, where it is told what changes of it.
    pub known: RefCell<Option<Json>>,
}

/// What a script on a timeframe of its own goes on with: the bars of the chart, which its
/// plots are put on, and how the last of its own are read again (`refreshFrame` of
/// `web/src/pine-worker.ts` reads all of them).
pub(crate) struct Own<'a> {
    pub study: &'a Study,
    pub chart: RefCell<BarData>,
    /// Those from a time on, up to where the chart's last bar goes.
    pub read: Box<Tail<'a>>,
}

type Tail<'a> = dyn Fn(&Bar, f64) -> Result<Rc<BarData>, Json> + 'a;

impl Own<'_> {
    /// The script's own bars from its last one on, with the `next` of the chart's.
    fn follow(&self, last: f64, next: &BarData) -> Result<Rc<BarData>, Json> {
        let mut chart = self.chart.borrow_mut();
        *chart = chart.followed_by(next, true);
        (self.read)(&chart.bars[chart.len() - 1], last)
    }
}

/// The bars of the chart that the script runs on (`calculationWindow`): the last
/// `calc_bars_count` of those it begins with, and all that come.
struct Window {
    first: f64,
    last: f64,
    applied: f64,
}

impl Window {
    fn of(&mut self, bars: &BarData, count: f64) -> BarData {
        if count == 0.0 {
            return bars.part(0, bars.len());
        }
        let all = &bars.bars;
        if count > self.applied {
            let end = match self.last.is_nan() {
                true => all.len(),
                false => all.partition_point(|b| b.time <= self.last),
            };
            self.last = all[end - 1].time;
            self.first = all[end.saturating_sub(count as usize)].time;
            self.applied = count;
        }
        bars.part(all.partition_point(|b| b.time < self.first), all.len())
    }
}

/// How much of what a run tells of the page has heard.
#[derive(Default)]
struct Heard {
    alerts: usize,
    warnings: usize,
}

/// Why a run starts over.
enum Again {
    /// It asks for what has not been read: nothing of it counts.
    Wanting,
    /// A bar that was over is another now. A live chart's logs stay.
    Revised,
}

fn refused(e: &RunError) -> bool {
    e.message.starts_with(pine_sema::UNSUPPORTED)
}

impl<'a> Going<'a> {
    pub fn run(&self, mut bars: BarData) -> End {
        let requests = self.requests;
        requests.going.set(true);
        requests.live.set(self.live);
        let mut window = Window {
            first: f64::NAN,
            last: f64::NAN,
            applied: 0.0,
        };
        // Whether the logs of this calculation take the place of those there are.
        let mut fresh = true;
        loop {
            let own = Rc::new(window.of(&bars, requests.chart_bars()));
            let (mut vm, caller) = match self.set_up(&own) {
                Ok(set) => set,
                Err(e) => return error(&e.message).into(),
            };
            let outcome = vm.begin();
            let outcome = match (outcome, requests.again(&caller)) {
                (Err(e), _) if refused(&e) => Err(e),
                (_, Err(e)) => Err(e),
                // What a pass gave counts for nothing.
                (_, Ok(true)) => continue,
                (outcome, Ok(false)) => outcome,
            };
            match self.follow(&mut vm, outcome, &mut bars, fresh) {
                Ok(end) => return end,
                Err(Again::Wanting) => fresh = true,
                Err(Again::Revised) => fresh = !self.live,
            }
            drop(vm);
            requests.start_over();
        }
    }

    fn set_up(&self, bars: &Rc<BarData>) -> Result<(Vm<'a>, Rc<Caller<'a>>), RunError> {
        let requests = self.requests;
        let program = self.view.program;
        let syminfo = self.info.quotation(self.frame, self.hours);
        if program.calendar && !bars.set_zone(pine_request::zone_of(&syminfo)) {
            let what = "not supported yet: the calendar of this time zone";
            return Err(RunError::new(what));
        }
        let caller = Rc::new(requests.chart(Rc::clone(bars))?);
        let mut vm = Vm::new(program, Rc::clone(bars)).with_requests(Rc::clone(&caller) as _);
        vm.state.syminfo = caller.quoted_as(syminfo);
        vm.state.env = self.env.to_vec();
        vm.state.given = Rc::clone(self.given);
        vm.state.clock = requests.clock();
        vm.state.live = self.live;
        Ok((vm, caller))
    }

    /// Tells what the run came to, and goes on with what comes. `bars`: all of the chart's.
    fn follow(
        &self,
        vm: &mut Vm<'a>,
        outcome: Result<(), RunError>,
        bars: &mut BarData,
        fresh: bool,
    ) -> Result<End, Again> {
        let host = self.view.host;
        let mut heard = Heard::default();
        // A script that ended with an error is run no more on a live chart, and from the
        // start on one that is replayed.
        let mut over = !self.publish(vm, outcome, fresh, &mut heard);
        let known = !over;
        loop {
            let Some(message) = host.port.next() else {
                return Ok(End::Next(None));
            };
            match message.get("kind").and_then(JsonValue::as_str) {
                Some("context") => self.answer(known.then_some(&*vm), &message),
                Some("bars") if over && self.live => host.send(&done()),
                Some("bars") => {
                    let now = wire::number(message.get("now"));
                    let clock = self.requests.clock();
                    clock.now.set(now.unwrap_or_else(|| host.port.now()));
                    let next = match wire::bars(message.get("bars")) {
                        Ok(next) => next,
                        Err(what) => {
                            let what = format!("{}{what}", pine_sema::UNSUPPORTED);
                            return Ok(error(&what).into());
                        }
                    };
                    let own = Rc::clone(&vm.state.bars);
                    let next = match &self.own {
                        None => next,
                        Some(o) => match o.follow(own.bars[own.len() - 1].time, &next) {
                            Ok(next) => next.part(0, next.len()),
                            Err(failed) => return Ok(failed.into()),
                        },
                    };
                    let change = match self.own.is_some() && !self.live {
                        true => own.change_of_past(&next),
                        false => own.change(&next),
                    };
                    let Some(replaced) = change.filter(|_| !over) else {
                        if over {
                            *bars = bars.followed_by(&next, true);
                            return Err(Again::Revised);
                        }
                        // The same once more: the page hears it again.
                        over = !self.publish(vm, Ok(()), !self.live, &mut heard);
                        continue;
                    };
                    // A replayed bar that was not over is calculated from the start: what a
                    // strategy's orders came to on it does not go back.
                    let ordered = vm.state.strategy.is_some() && !self.live;
                    // So is one of the script's own timeframe.
                    let ordered = ordered || self.own.is_some() && !self.live;
                    let revised = replaced && (!own.is_forming() || ordered);
                    *bars = bars.followed_by(&next, true);
                    if revised {
                        return Err(Again::Revised);
                    }
                    let own = own.followed_by(&next, replaced);
                    if self.view.program.calendar {
                        own.set_zone(pine_request::zone_of(&vm.state.syminfo));
                    }
                    if self.prefetch {
                        self.tell_reads(&own);
                    }
                    let reason = message.get("reason").and_then(JsonValue::as_str);
                    let secondary = reason == Some("secondary");
                    let outcome = vm.go_on(Rc::new(own), replaced, true, secondary);
                    if self.requests.wanting() {
                        return Err(Again::Wanting);
                    }
                    over = !self.publish(vm, outcome, !self.live, &mut heard);
                }
                _ => return Ok(End::Next(Some(message))),
            }
        }
    }

    /// What the requests of the run read of the bars that come.
    fn tell_reads(&self, chart: &BarData) {
        let mut reads: Vec<Json> = Vec::new();
        for (ticker, timeframe, range) in self.requests.tails(chart) {
            let args = vec![
                (&*ticker).into(),
                (&*timeframe).into(),
                crate::wanted(&range),
            ];
            let read = Json::obj()
                .with("resource", "bars")
                .with("args", Json::Arr(args));
            if !reads.contains(&read) {
                reads.push(read);
            }
        }
        if !reads.is_empty() {
            self.view.host.send(
                &Json::obj()
                    .with("kind", "prefetch")
                    .with("reads", Json::Arr(reads)),
            );
        }
    }

    /// Tells the page what there is: `fresh`, the logs are all there are. Whether the
    /// script came to its end.
    fn publish(
        &self,
        vm: &mut Vm<'a>,
        outcome: Result<(), RunError>,
        fresh: bool,
        heard: &mut Heard,
    ) -> bool {
        let host = self.view.host;
        let of = |kind: &str, value: Json| Json::obj().with("kind", kind).with("value", value);
        let said = std::mem::take(&mut vm.state.logs);
        let said = match fresh {
            true => Some(logs(&said)),
            false => (!said.is_empty()).then(|| {
                let all = logs(&said);
                of("logs", all.get("value").cloned().unwrap_or(Json::Null))
            }),
        };
        if let Err(e) = outcome {
            // Of a script the page leaves to the other engine nothing is told.
            if !refused(&e) {
                said.iter().for_each(|s| host.send(s));
            }
            host.send(&error(&e.message));
            return false;
        }
        let state = &mut vm.state;
        let alerts: Vec<Json> = state.alerts.fired[heard.alerts..]
            .iter()
            .map(|a| of("alert", told(a)))
            .collect();
        // Which of them this bar has had is all that is asked of them later.
        let idx = state.idx;
        state.alerts.fired.retain(|a| a.bar == idx);
        heard.alerts = state.alerts.fired.len();
        let all = self.requests.warnings();
        let warnings = all[heard.warnings..].iter();
        let warnings: Vec<Json> = warnings.map(|w| of("warning", warning(w))).collect();
        heard.warnings = all.len();
        let declared = self.view.program.declared;
        let model = declared.then(|| {
            let chart = self.own.as_ref().map(|o| o.chart.borrow());
            let bars = chart.as_ref().map_or(&vm.state.bars.bars, |c| &c.bars);
            let (first, last) = (bars.first().map(|b| b.time), bars[bars.len() - 1].time);
            let view = &self.view;
            let align = |future: &dyn Fn(usize) -> f64| {
                let (study, own) = (self.own.as_ref()?.study, &vm.state.bars);
                Some(study.align(&vm.state.plots, bars, own, view.frame, self.live, future))
            };
            let (built, _) = view.model(&vm.state, &vm.state.plots, first, last, align);
            let mut model = built.model;
            let trades = vm.state.strategy.as_ref();
            let trades = trades.map(|b| pine_draw::strategy::trades(b));
            if let Some(trades) = trades.filter(|t| !t.is_empty()) {
                model.push("trades", Json::Arr(trades));
            }
            model
        });
        let told = model.as_ref().map(|model| {
            let known = self.known.borrow();
            match (&*known, self.patches) {
                (Some(before), true) => {
                    let change = pine_draw::patch(before, model).unwrap_or(Json::Null);
                    let told = Json::obj().with("kind", "model");
                    told.with("patch", pine_draw::packed(&change))
                }
                (None, true) => of("model", pine_draw::packed(model)),
                (_, false) => of("model", model.clone()),
            }
        });
        let (ahead, behind) = match self.live {
            true => (Vec::new(), [warnings, alerts].concat()),
            false => ([alerts, warnings].concat(), Vec::new()),
        };
        let all = ahead.iter().chain(&said).chain(&told).chain(&behind);
        all.for_each(|m| host.send(m));
        if self.patches {
            self.known.replace(model);
        }
        let mut end = done().with("goesOn", true);
        // An order may be filled at a price that the next update has left again.
        if self.live && self.view.program.decl.strategy {
            end.push("everyUpdate", true);
        }
        host.send(&end);
        true
    }

    /// The page's question about the run (`context`); there is none that failed at once.
    fn answer(&self, vm: Option<&Vm<'a>>, message: &JsonValue) {
        let select = message.get("select").and_then(JsonValue::as_array);
        let select: Option<Vec<&str>> =
            select.map(|a| a.iter().filter_map(JsonValue::as_str).collect());
        let value = vm.map_or(Json::Null, |vm| self.context(vm, select.as_deref()));
        let id = message.get("id").cloned();
        self.view.host.send(
            &Json::obj()
                .with("kind", "reply")
                .with("id", wire::id(&id))
                .with("value", value),
        );
    }

    fn context(&self, vm: &Vm<'a>, select: Option<&[&str]>) -> Json {
        let program = self.view.program;
        // A live chart's warnings are told and gone.
        let warnings = match self.live {
            true => Vec::new(),
            false => self.requests.warnings().iter().map(warning).collect(),
        };
        let run = Run {
            declared: program.declared,
            decl: &program.decl,
            dialog: self.view.dialog,
            // One that ended with an error came as far as this.
            bars: &vm.state.bars.bars[..=vm.state.idx],
            plots: Rc::default(),
            variables: Json::Null,
            strategy: vm.state.strategy.as_deref(),
            warnings,
            live: self.live,
        };
        let variables = || variables(vm, &program.slots);
        context::answer(&run, &vm.state.plots, variables, select)
    }
}
