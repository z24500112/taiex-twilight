// SPDX-License-Identifier: AGPL-3.0-only

//! What the page asks of a run behind its model (`snapshotFromCtx` of
//! vela-pinets, as the site has it): the declaration, the plots' values, the
//! variables, a strategy's account and trades, the warnings.

use std::rc::Rc;

use pine_vm::broker::{Broker, Row, Summary, Text};
use pine_vm::ir::{Declaration, SlotKind};
use pine_vm::plots::PlotStore;
use pine_vm::{Bar, Value, Vm};

use crate::model::{context_plots, Dialog};
use crate::Json;

/// A run as the page may ask for it, all of it in the page's form.
#[derive(Debug, Clone)]
pub struct Snapshot {
    bar_index: f64,
    meta: Json,
    /// Turned into points when they are asked for.
    plots: Rc<PlotStore>,
    variables: Json,
    strategy: Option<Json>,
    trades: Vec<Json>,
    warnings: Json,
    phase: &'static str,
}

/// What a snapshot is made of.
pub struct Run<'a> {
    pub declared: bool,
    pub decl: &'a Declaration,
    pub dialog: &'a Dialog,
    pub bars: &'a [Bar],
    pub plots: Rc<PlotStore>,
    pub variables: Json,
    pub strategy: Option<&'a Broker>,
    pub warnings: Vec<Json>,
    /// The chart goes on.
    pub live: bool,
}

impl Snapshot {
    pub fn of(run: Run<'_>) -> Snapshot {
        let close = run.bars.last().map_or(f64::NAN, |b| b.close);
        Snapshot {
            bar_index: run.bars.len() as f64 - 1.0,
            meta: meta(&run),
            plots: run.plots,
            variables: run.variables,
            strategy: run.strategy.map(|b| account(&b.summary(run.bars))),
            trades: run.strategy.map_or_else(Vec::new, |b| trades(b, close)),
            warnings: Json::Arr(run.warnings),
            phase: if run.live { "streaming" } else { "idle" },
        }
    }

    /// The parts asked for; all of them without a list.
    pub fn json(&self, select: Option<&[&str]>) -> Json {
        let want = |part: &str| select.is_none_or(|s| s.contains(&part));
        let either = |part: &str, value: &Json, none: Json| match want(part) {
            true => value.clone(),
            false => none,
        };
        let no_meta = Json::obj().with("title", "").with("overlay", false);
        let mut out = Json::obj()
            .with("language", "pine")
            .with("phase", self.phase)
            .with("barIndex", self.bar_index)
            .with("meta", either("meta", &self.meta, no_meta))
            .with(
                "plots",
                match want("plots") {
                    true => context_plots(&self.plots),
                    false => Json::obj(),
                },
            )
            .with(
                "variables",
                either("variables", &self.variables, Json::obj()),
            );
        if let Some(strategy) = self.strategy.as_ref().filter(|_| want("strategy")) {
            out.push("strategy", strategy.clone());
        }
        if want("trades") && !self.trades.is_empty() {
            out.push("trades", Json::Arr(self.trades.clone()));
        }
        out.push(
            "warnings",
            either("warnings", &self.warnings, Json::Arr(Vec::new())),
        );
        out
    }
}

/// `normalizeContext(...).meta`: the declaration as the run has it.
fn meta(run: &Run<'_>) -> Json {
    if !run.declared {
        return Json::obj()
            .with("title", "Indicator")
            .with("overlay", false);
    }
    let settings = run.dialog.settings(run.decl);
    let given = |key: &str| settings.iter().find(|(k, _)| k == key).map(|(_, v)| v);
    let title = match run.decl.title.as_deref().unwrap_or("") {
        t if pine_vm::value::js_trim(t).is_empty() => "Study",
        t => t,
    };
    let overlay = match given("overlay") {
        Some(Value::Bool(overlay)) => *overlay,
        _ => run.decl.overlay.unwrap_or(false),
    };
    let precision = match given("precision") {
        Some(Value::Num(n)) => *n,
        _ => run.decl.precision.unwrap_or(10.0),
    };
    Json::obj()
        .with("title", title)
        .with("overlay", overlay)
        .with("precision", precision)
        .with("shorttitle", run.decl.shorttitle.as_deref().unwrap_or(""))
}

/// The variables of the script that hold a plain value (`pickVars`): by name,
/// `var` ahead of the others, which take the place of one of the same name.
pub fn variables(vm: &Vm<'_>, slots: &[pine_vm::ir::SlotInfo]) -> Json {
    let mut out = Json::obj();
    for kind in [SlotKind::Var, SlotKind::Let] {
        for (store, slot) in vm.stores().iter().zip(slots) {
            let own = slot.func.is_none() && slot.kind == kind && store.created();
            if !own || slot.name.starts_with('_') {
                continue;
            }
            let value = match &slot.titles {
                None => plain(store.current()),
                Some(titles) => {
                    let mut members = Json::obj();
                    for (name, title) in titles.iter() {
                        members.push(name, title.as_str());
                    }
                    Some(members)
                }
            };
            if let Some(value) = value {
                out.set(source_name(&slot.name), value);
            }
        }
    }
    out
}

/// `structuredClone` of a value: none for an object of the engine.
fn plain(value: &Value) -> Option<Json> {
    match value {
        Value::Undef | Value::Obj(_) => None,
        Value::Tuple(items) => {
            let items: Option<Vec<Json>> = items
                .iter()
                .map(|v| match v {
                    Value::Undef => Some(Json::Undef),
                    v => plain(v),
                })
                .collect();
            items.map(Json::Arr)
        }
        v => Some(Json::from(v)),
    }
}

/// `key.replace(/^glb\d+_/, "")`.
fn source_name(name: &str) -> &str {
    let own = |rest: &'_ str| {
        let digits = rest.bytes().take_while(u8::is_ascii_digit).count();
        (digits > 0 && rest[digits..].starts_with('_')).then_some(digits + 1)
    };
    match name.strip_prefix("glb") {
        Some(rest) => own(rest).map_or(name, |n| &rest[n..]),
        None => name,
    }
}

/// `toStrategyState`.
fn account(s: &Summary) -> Json {
    let mut out = Json::obj();
    for (key, value) in [
        ("position", s.position),
        ("avgPrice", s.average_price),
        ("equity", s.equity),
        ("openPnl", s.open_profit),
        ("netPnl", s.net_profit),
        ("grossProfit", s.gross_profit),
        ("grossLoss", s.gross_loss),
        ("wins", s.wins),
        ("losses", s.losses),
        ("even", s.evens),
        ("maxDrawdown", s.max_drawdown),
        ("maxRunup", s.max_runup),
        ("initialCapital", s.initial_capital),
    ] {
        out.push(key, if value.is_finite() { value } else { 0.0 });
    }
    for (key, value) in [
        ("cagr", s.cagr),
        ("sharpe", s.sharpe),
        ("sortino", s.sortino),
        ("buyHoldPnl", s.held_profit),
        ("buyHoldPct", s.held_percent),
        ("outperformance", s.outperformance),
    ] {
        number(&mut out, key, value);
    }
    out
}

/// `optNum`.
fn number(out: &mut Json, key: &str, value: f64) {
    if value.is_finite() {
        out.push(key, value);
    }
}

/// `toStrategyTrades`: the closed trades, then the open ones.
fn trades(b: &Broker, close: f64) -> Vec<Json> {
    let mut out = Vec::new();
    let open = b.rows();
    for t in b.closed().iter().chain(open.iter()) {
        let known = [t.entry_price, t.entry_time, t.size];
        if known.iter().any(|n| !n.is_finite()) || t.size == 0.0 {
            continue;
        }
        out.push(trade(b, t, close));
    }
    out
}

fn trade(b: &Broker, t: &Row, close: f64) -> Json {
    let id = |text: &Text| match text {
        Text::Str(s) => s.to_string(),
        _ => String::new(),
    };
    let side = |own: &Text, time: f64, price: f64, comment: &Text| {
        let mut out = Json::obj()
            .with("id", id(own))
            .with("time", time)
            .with("price", price);
        if let Text::Str(comment) = comment {
            out.push("comment", &**comment);
        }
        out
    };
    let mut out = Json::obj()
        .with("id", format!("trade_{}", t.id))
        .with("side", if t.size > 0.0 { "long" } else { "short" })
        .with("qty", t.size.abs())
        .with(
            "entry",
            side(&t.entry_id, t.entry_time, t.entry_price, &t.entry_comment),
        );
    if t.closed && t.exit_price.is_finite() && t.exit_time.is_finite() {
        out.push(
            "exit",
            side(&t.exit_id, t.exit_time, t.exit_price, &t.exit_comment),
        );
    }
    out.push("open", !t.closed);
    let profit = match t.closed {
        true => t.profit,
        false => b.open_trade_profit(t, close).unwrap_or(f64::NAN),
    };
    number(&mut out, "pnl", profit);
    number(&mut out, "commission", t.commission);
    number(&mut out, "maxDrawdown", t.max_drawdown);
    number(&mut out, "maxRunup", t.max_runup);
    out
}
