// SPDX-License-Identifier: AGPL-3.0-only

//! `strategy()` and `strategy.*` (M5, DESIGN.md §1.16): what the script calls
//! and reads, on the broker of `pine-vm/src/broker`. The arguments of the
//! orders are bound as those of the drawings (`sr`, `args.rs`).
//!
//! A value no version of the script's text can mean (a number for an id, a
//! bool for a price) is refused when it comes: `not supported yet`.

use std::cell::RefCell;
use std::rc::Rc;

use pine_std::Ty;
use pine_vm::broker::{
    Broker, Cell, CloseCall, ClosingFigure, Config, ExitCall, FeeKind, Figure, Market, PlaceCall,
    RiskLimit, SizeKind, Stop, Text, TradeFigure,
};
use pine_vm::ir::CallSite;
use pine_vm::object::{Object, PlotHandle};
use pine_vm::{BuiltinFn, Failure, RunError, State, Value};

use crate::args::{bind, ArgType, Bound, Passing};
use crate::Json;

type Result<T = Value> = std::result::Result<T, RunError>;

/// What a member of `strategy` is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    /// A value the bundle reads through a function of its own
    /// (`strategy.equity()`).
    Value,
    /// The same, an object: `strategy.opentrades`, `strategy.closedtrades`.
    Trades,
    /// A field of one of these (`strategy.closedtrades.first_index`).
    Field,
    /// A function of a trade's number.
    OfTrade,
    /// An order, a rule, a conversion.
    Call,
}

/// A member of `strategy`.
pub struct Member {
    pub name: &'static str,
    pub kind: Kind,
    pub f: BuiltinFn,
    /// Its type, or what it gives. `Unknown`: nothing.
    pub ty: Ty,
    /// The parameters.
    pub params: &'static [&'static str],
}

pub fn member(name: &str) -> Option<&'static Member> {
    let rest = name.strip_prefix("strategy.")?;
    MEMBERS.iter().find(|m| m.name == rest)
}

/// The constants (`SQ`, `No`, `TQ` and the getters of texts).
pub fn constant(name: &str) -> Option<&'static str> {
    Some(match name.strip_prefix("strategy.")? {
        "long" | "direction.long" => "long",
        "short" | "direction.short" => "short",
        "direction.all" => "all",
        "fixed" => "fixed",
        "cash" => "cash_per_order",
        "percent_of_equity" => "percent_of_equity",
        "oca.none" => "NONE",
        "oca.cancel" => "ONE_CANCEL_OTHERS",
        "oca.reduce" => "REDUCE_SIZE",
        "commission.percent" => "percent",
        "commission.cash_per_order" => "cash_per_order",
        "commission.cash_per_contract" => "cash_per_contract",
        _ => return None,
    })
}

const ORDER: &[&str] = &[
    "id",
    "direction",
    "qty",
    "limit",
    "stop",
    "oca_name",
    "oca_type",
    "comment",
    "alert_message",
    "disable_alert",
];
const EXIT: &[&str] = &[
    "id",
    "from_entry",
    "qty",
    "qty_percent",
    "profit",
    "limit",
    "loss",
    "stop",
    "trail_price",
    "trail_points",
    "trail_offset",
    "oca_name",
    "comment",
    "comment_profit",
    "comment_loss",
    "comment_trailing",
    "alert_message",
    "alert_profit",
    "alert_loss",
    "alert_trailing",
    "disable_alert",
];
const CLOSE: &[&str] = &[
    "id",
    "comment",
    "qty",
    "qty_percent",
    "alert_message",
    "immediately",
    "disable_alert",
];
const CLOSE_ALL: &[&str] = &["comment", "alert_message", "immediately", "disable_alert"];
const CANCEL: &[&str] = &["id", "immediately"];
const TRADE: &[&str] = &["trade_num"];

fn types(name: &str) -> Option<ArgType> {
    Some(match name {
        "direction" | "qty" | "qty_percent" | "limit" | "stop" | "profit" | "loss"
        | "trail_price" | "trail_points" | "trail_offset" => ArgType::Series,
        "disable_alert" | "immediately" => ArgType::Boolean,
        _ => ArgType::Str,
    })
}

fn refused(site: &CallSite, what: &str) -> RunError {
    RunError::new(format!(
        "not supported yet: {}() with {what} at {}:0",
        site.name, site.line
    ))
}

/// A stop of the broker as an error of the run.
fn stopped(stop: Stop) -> RunError {
    match stop {
        Stop::Error(message) => RunError::new(message),
        Stop::Rate => RunError::of(Failure {
            message: "not supported yet: the rate of the account's currency here".into(),
            rate: true,
            ..Failure::default()
        }),
    }
}

/// The arguments of a call, bound.
struct Args<'a> {
    site: &'a CallSite,
    bound: Bound,
}

impl Args<'_> {
    fn text(&self, name: &str) -> Result<Text> {
        match self.bound.get(name) {
            None | Some(Value::Undef) => Ok(Text::Undef),
            Some(Value::Num(n)) if n.is_nan() => Ok(Text::Na),
            Some(Value::Str(s)) => Ok(Text::from(s.as_str())),
            Some(v) => Err(refused(self.site, &format!("a {} {name}", v.type_name()))),
        }
    }

    /// A number; na is none.
    fn number(&self, name: &str) -> Result<Option<f64>> {
        match self.bound.get(name) {
            None | Some(Value::Undef) => Ok(None),
            Some(Value::Num(n)) => Ok((!n.is_nan()).then_some(*n)),
            Some(v) => Err(refused(self.site, &format!("a {} {name}", v.type_name()))),
        }
    }

    /// `Qr`.
    fn direction(&self) -> Result<i32> {
        match self.bound.get("direction") {
            Some(Value::Str(s)) => Ok(match s.as_str() {
                "long" => 1,
                "short" => -1,
                _ => 0,
            }),
            None | Some(Value::Undef) => Ok(0),
            Some(Value::Num(n)) if n.is_nan() => Err(refused(self.site, "a na direction")),
            Some(v) => Err(refused(
                self.site,
                &format!("a {} direction", v.type_name()),
            )),
        }
    }

    fn is_true(&self, name: &str) -> bool {
        matches!(self.bound.get(name), Some(Value::Bool(true)))
    }

    /// The argument is there, na too.
    fn has(&self, name: &str) -> bool {
        self.bound
            .get(name)
            .is_some_and(|v| !matches!(v, Value::Undef))
    }
}

fn bound<'a>(site: &'a CallSite, values: &[Value], signature: &'static [&'static str]) -> Args<'a> {
    Args {
        site,
        bound: bind(&[signature], types, &site.params, values, Passing::Plain),
    }
}

/// `strategy.close(id, true)` of version 4: refused by the engine when a number
/// or a bool stands there.
fn no_when(site: &CallSite, values: &[Value], at: usize) -> Result<()> {
    let positional = site.params.get(at).is_some_and(|p| p.is_empty());
    match values.get(at).filter(|_| positional) {
        Some(Value::Bool(_) | Value::Num(_)) => Err(RunError::new(format!(
            "Pine v6 的 {}() 不接受位置 when 參數",
            site.name
        ))),
        _ => Ok(()),
    }
}

fn broker<'a>(state: &'a mut State, site: &CallSite) -> Result<&'a mut Broker> {
    state.strategy.as_deref_mut().ok_or_else(|| {
        RunError::new(format!(
            "{}() called before strategy() declaration",
            site.name
        ))
    })
}

/// `strategy(…)`: every bar; the first makes the account, the others change its
/// settings.
pub fn declare(state: &mut State, site: &CallSite, values: &[Value]) -> Result {
    let mut config = match &state.strategy {
        Some(b) => b.config.clone(),
        None => Config::default(),
    };
    let mut capital = 1_000_000.0;
    let mut currency: Option<Rc<str>> = None;
    let given = Rc::clone(&state.given);
    let written = site.params.iter().copied().zip(values);
    let given = given.settings.iter().map(|(name, v)| (name.as_str(), v));
    for (name, v) in written.chain(given) {
        let bad = || refused(site, &format!("this {name}"));
        let number = || match v {
            Value::Num(n) if !n.is_nan() => Ok(*n),
            _ => Err(bad()),
        };
        let boolean = || match v {
            Value::Bool(b) => Ok(*b),
            _ => Err(bad()),
        };
        let text = || match v {
            Value::Str(s) => Ok(s.as_str()),
            _ => Err(bad()),
        };
        match name {
            "pyramiding" => config.pyramiding = number()?,
            "calc_on_order_fills" => config.calc_on_order_fills = boolean()?,
            "backtest_fill_limits_assumption" => config.limit_ticks = number()?,
            "default_qty_type" => {
                config.size = match text()? {
                    "fixed" => SizeKind::Fixed,
                    "cash" | "cash_per_order" => SizeKind::Cash,
                    "percent_of_equity" => SizeKind::Equity,
                    _ => SizeKind::Other,
                }
            }
            "default_qty_value" => config.size_value = number()?,
            "initial_capital" => capital = number()?,
            "currency" => currency = Some(Rc::from(text()?)),
            "slippage" => config.slippage = number()?,
            "commission_type" => {
                config.fee = match text()? {
                    "percent" => FeeKind::Percent,
                    "cash_per_contract" => FeeKind::PerContract,
                    "cash_per_order" => FeeKind::PerOrder,
                    _ => FeeKind::Other,
                }
            }
            "commission_value" => config.fee_value = number()?,
            "process_orders_on_close" => config.on_close = boolean()?,
            "close_entries_rule" => config.any_entry = text()?.to_uppercase() == "ANY",
            "margin_long" => config.margin_long = number()?,
            "margin_short" => config.margin_short = number()?,
            "use_bar_magnifier" => config.bar_magnifier = boolean()?,
            // Read for the ratios alone: whatever it is, the run goes on.
            "risk_free_rate" => {
                config.risk_free_rate = match v {
                    Value::Undef | Value::Null => 2.0,
                    v => v.to_number(),
                }
            }
            "calc_on_every_history_tick" => {
                if boolean()? && state.strategy.is_none() {
                    return Err(RunError::new("本站尚未實作 calc_on_every_history_tick=true 的每個歷史 tick 執行：本站未收錄歷史逐筆成交"));
                }
            }
            _ => {}
        }
    }
    if let Some(b) = state.strategy.as_mut() {
        b.configure(config);
        return Ok(Value::Undef);
    }
    let info = &state.syminfo;
    let market = Market {
        mintick: info.mintick,
        minmove: info.minmove,
        pricescale: info.pricescale,
        pointvalue: info.pointvalue,
        mincontract: info.mincontract,
        currency: info.currency.clone(),
        timezone: info.timezone.clone(),
        taiwan: info.taiwan,
    };
    let account = Broker::new(config, market, state.now(), capital, currency);
    state.strategy = Some(Box::new(account));
    Ok(Value::Undef)
}

fn place_call(args: &Args<'_>) -> Result<PlaceCall> {
    Ok(PlaceCall {
        id: args.text("id")?,
        direction: args.direction()?,
        qty: args.number("qty")?,
        limit: args.number("limit")?,
        stop: args.number("stop")?,
        oca_name: args.text("oca_name")?,
        oca_type: args.text("oca_type")?,
        comment: args.text("comment")?,
    })
}

fn entry(state: &mut State, site: &CallSite, values: &[Value]) -> Result {
    let b = broker(state, site)?;
    if !b.halted() {
        b.entry(&place_call(&bound(site, values, ORDER))?)
            .map_err(stopped)?;
    }
    Ok(Value::Undef)
}

fn order(state: &mut State, site: &CallSite, values: &[Value]) -> Result {
    let b = broker(state, site)?;
    let placed = !b.halted()
        && b.order(&place_call(&bound(site, values, ORDER))?)
            .map_err(stopped)?;
    // It gives the order, an object nothing takes: here a plot's handle.
    Ok(match placed {
        true => Value::Obj(Rc::new(RefCell::new(Object::Plot(PlotHandle {
            key: Rc::from("order"),
            hline: false,
        })))),
        false => Value::Undef,
    })
}

fn exit(state: &mut State, site: &CallSite, values: &[Value]) -> Result {
    let b = broker(state, site)?;
    if b.halted() {
        return Ok(Value::Undef);
    }
    let a = bound(site, values, EXIT);
    let given = ["profit", "limit", "loss", "stop"].iter().any(|n| a.has(n))
        || a.has("trail_offset") && (a.has("trail_price") || a.has("trail_points"));
    let call = ExitCall {
        id: a.text("id")?,
        from_entry: a.text("from_entry")?,
        qty: a.number("qty")?,
        qty_percent: a.number("qty_percent")?,
        profit: a.number("profit")?,
        limit: a.number("limit")?,
        loss: a.number("loss")?,
        stop: a.number("stop")?,
        trail_price: a.number("trail_price")?,
        trail_points: a.number("trail_points")?,
        trail_offset: a.number("trail_offset")?,
        oca_name: a.text("oca_name")?,
        comment: a.text("comment")?,
        comment_profit: a.text("comment_profit")?,
        comment_loss: a.text("comment_loss")?,
        comment_trailing: a.text("comment_trailing")?,
    };
    b.exit(&call, given).map_err(stopped)?;
    Ok(Value::Undef)
}

fn close(state: &mut State, site: &CallSite, values: &[Value]) -> Result {
    let b = broker(state, site)?;
    no_when(site, values, 1)?;
    if b.halted() {
        return Ok(Value::Undef);
    }
    let a = bound(site, values, CLOSE);
    let call = CloseCall {
        id: a.text("id")?,
        comment: a.text("comment")?,
        qty: a.number("qty")?,
        qty_percent: a.number("qty_percent")?,
        immediately: a.is_true("immediately"),
    };
    b.close_id(&call).map_err(stopped)?;
    Ok(Value::Undef)
}

fn close_all(state: &mut State, site: &CallSite, values: &[Value]) -> Result {
    let b = broker(state, site)?;
    no_when(site, values, 0)?;
    let a = bound(site, values, CLOSE_ALL);
    if !b.halted() {
        b.close_all(&CloseCall {
            comment: a.text("comment")?,
            immediately: a.is_true("immediately"),
            ..CloseCall::default()
        });
    }
    Ok(Value::Undef)
}

fn cancel(state: &mut State, site: &CallSite, values: &[Value]) -> Result {
    let b = broker(state, site)?;
    no_when(site, values, 1)?;
    b.cancel(&bound(site, values, CANCEL).text("id")?);
    Ok(Value::Undef)
}

fn cancel_all(state: &mut State, site: &CallSite, values: &[Value]) -> Result {
    let b = broker(state, site)?;
    no_when(site, values, 0)?;
    b.cancel_all();
    Ok(Value::Undef)
}

/// `Number(Ar(x))`.
fn number(values: &[Value], i: usize) -> f64 {
    values.get(i).map_or(f64::NAN, Value::to_number)
}

fn limit(values: &[Value]) -> RiskLimit {
    RiskLimit {
        value: number(values, 0),
        percent: matches!(values.get(1), Some(Value::Str(s)) if s.as_str() == "percent_of_equity"),
    }
}

macro_rules! rules {
    ($($f:ident: |$rules:ident, $values:ident| $set:expr;)*) => {$(
        fn $f(state: &mut State, _: &CallSite, $values: &[Value]) -> Result {
            if let Some(b) = state.strategy.as_mut() {
                let $rules = &mut b.rules;
                $set;
            }
            Ok(Value::Undef)
        }
    )*};
}

rules! {
    rule_direction: |r, v| r.direction = Some(match v.first() {
        Some(Value::Str(s)) if s.as_str() == "long" => 1,
        Some(Value::Str(s)) if s.as_str() == "short" => -1,
        _ => 0,
    });
    rule_loss_days: |r, v| r.loss_days = Some(number(v, 0));
    rule_drawdown: |r, v| r.drawdown = Some(limit(v));
    rule_day_orders: |r, v| r.day_orders = Some(number(v, 0));
    rule_day_loss: |r, v| r.day_loss = Some(limit(v));
    rule_position: |r, v| r.position = Some(number(v, 0));
}

/// A figure without `strategy()`: what the bundle falls back on.
fn without(figure: Figure) -> f64 {
    match figure {
        Figure::Equity => 10_000.0,
        Figure::PositionAvgPrice
        | Figure::AvgTrade
        | Figure::AvgTradePercent
        | Figure::AvgWinningTrade
        | Figure::AvgWinningTradePercent
        | Figure::AvgLosingTrade
        | Figure::AvgLosingTradePercent
        | Figure::MarginLiquidationPrice
        | Figure::CapitalHeld => f64::NAN,
        _ => 0.0,
    }
}

fn figure(state: &State, figure: Figure) -> Result {
    let value = match &state.strategy {
        Some(b) => b.figure(figure).map_err(stopped)?,
        None => without(figure),
    };
    Ok(Value::Num(value))
}

fn text(text: Text) -> Value {
    match text {
        Text::Undef => Value::Undef,
        Text::Na => Value::NA,
        Text::Str(s) => Value::str(&s),
    }
}

fn of_trade(state: &State, values: &[Value], figure: TradeFigure, open: bool) -> Result {
    let n = number(values, 0);
    let Some(b) = &state.strategy else {
        use TradeFigure as T;
        return Ok(match figure {
            T::EntryId | T::EntryComment | T::ExitId | T::ExitComment => Value::str(""),
            T::EntryPrice | T::EntryBar | T::EntryTime => Value::NA,
            T::ExitPrice | T::ExitBar | T::ExitTime => Value::NA,
            _ => Value::Num(0.0),
        });
    };
    let value = if open {
        b.open_figure(figure, n)
    } else {
        b.closed_figure(figure, n)
    };
    Ok(match value.map_err(stopped)? {
        ClosingFigure::Num(n) => Value::Num(n),
        ClosingFigure::Text(t) => text(t),
    })
}

fn position_entry_name(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    Ok(match &state.strategy {
        Some(b) => text(b.position_entry_name().or(&Text::from(""))),
        None => Value::str(""),
    })
}

fn account_currency(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    Ok(match &state.strategy {
        Some(b) => Value::str(&b.account),
        None => Value::str("USD"),
    })
}

/// `$.stockRequestAccountCurrency(strategy.account_currency())`: of a request
/// of rates the declared one.
pub fn declared_currency(state: &mut State, site: &CallSite, values: &[Value]) -> Result {
    match &state.strategy {
        Some(b) if b.market.taiwan => Ok(Value::str(&b.declared_currency)),
        _ => account_currency(state, site, values),
    }
}

fn converted(state: &State, values: &[Value], back: bool) -> Result {
    let e = number(values, 0);
    let value = match &state.strategy {
        Some(b) => b.converted(e, back).map_err(stopped)?,
        None if state.syminfo.taiwan => e,
        None => match state.syminfo.currency.as_deref() {
            Some(n) if !n.is_empty() && n != "USD" => f64::NAN,
            _ => e,
        },
    };
    Ok(Value::Num(value))
}

fn convert_to_account(state: &mut State, _: &CallSite, values: &[Value]) -> Result {
    converted(state, values, false)
}

fn convert_to_symbol(state: &mut State, _: &CallSite, values: &[Value]) -> Result {
    converted(state, values, true)
}

fn default_entry_qty(state: &mut State, _: &CallSite, values: &[Value]) -> Result {
    Ok(Value::Num(match &state.strategy {
        Some(b) => b.default_size(number(values, 0)).map_err(stopped)?,
        None => 0.0,
    }))
}

/// The broker's state for the comparison (`--strategy`).
pub fn trace(cell: &Cell) -> Json {
    match cell {
        Cell::Undef | Cell::Text(Text::Undef) => Json::Undef,
        Cell::Text(Text::Na) => Json::Num(f64::NAN),
        Cell::Text(Text::Str(s)) => Json::Str(s.to_string()),
        Cell::Num(n) => Json::Num(*n),
        Cell::Bool(b) => Json::Bool(*b),
        Cell::List(cells) => Json::Arr(cells.iter().map(trace).collect()),
    }
}

/// `trades` of the model (`Uoe`, `ule`): a mark for each entry and each exit,
/// those of one time, side and text in one.
pub fn trades(b: &Broker) -> Vec<Json> {
    struct Mark {
        time: f64,
        price: f64,
        buy: bool,
        entry: bool,
        label: Text,
        qty: f64,
        trade: u32,
    }
    let mut marks: Vec<Mark> = Vec::new();
    let mut add = |n: Mark| {
        let same = |a: &Text, b: &Text| match (a, b) {
            (Text::Str(a), Text::Str(b)) => a == b,
            (Text::Str(a), _) | (_, Text::Str(a)) => a.is_empty(),
            _ => true,
        };
        let kept = marks
            .iter_mut()
            .find(|s| s.time == n.time && s.buy == n.buy && same(&s.label, &n.label));
        match kept {
            None => marks.push(n),
            Some(s) => {
                s.qty += n.qty;
                if n.entry && !s.entry {
                    s.entry = true;
                    s.price = n.price;
                    s.trade = n.trade;
                }
            }
        }
    };
    // Only a text counts, and one that is not empty for the ids.
    let label = |comment: &Text, id: &Text| match (comment, id) {
        (c @ Text::Str(_), _) => c.clone(),
        (_, i @ Text::Str(_)) => i.clone(),
        _ => Text::Undef,
    };
    let mut trade = |entry: (f64, f64, Text), exit: Option<(f64, f64, Text)>, size: f64, id| {
        let known = entry.0.is_finite() && entry.1.is_finite() && size.is_finite();
        if !known || size == 0.0 {
            return;
        }
        let mark = |(time, price, label): (f64, f64, Text), buy: bool, entry: bool| Mark {
            time,
            price,
            buy,
            entry,
            label,
            qty: size.abs(),
            trade: id,
        };
        add(mark(entry, size > 0.0, true));
        if let Some(exit) = exit.filter(|e| e.0.is_finite() && e.1.is_finite()) {
            add(mark(exit, size < 0.0, false));
        }
    };
    for t in b.closed() {
        let id = match &t.entry_id {
            Text::Str(_) => t.entry_id.clone(),
            _ => Text::from(""),
        };
        trade(
            (t.entry_time, t.entry_price, label(&t.entry_comment, &id)),
            Some((
                t.exit_time,
                t.exit_price,
                label(&t.exit_comment, &t.exit_id),
            )),
            t.size,
            t.id,
        );
    }
    for t in b.open() {
        let t = t.borrow();
        let id = match &t.entry_id {
            Text::Str(_) => t.entry_id.clone(),
            _ => Text::from(""),
        };
        let entry = (t.entry_time, t.entry_price, label(&t.entry_comment, &id));
        trade(entry, None, t.size, t.id);
    }
    marks.sort_by(|n, i| n.time.total_cmp(&i.time));
    let json = |m: &Mark| {
        let mut j = Json::obj()
            .with("time", m.time)
            .with("price", m.price)
            .with("side", if m.buy { "buy" } else { "sell" })
            .with("kind", if m.entry { "entry" } else { "exit" });
        if let Text::Str(s) = &m.label {
            j.push("label", &**s);
        }
        j.with("qty", m.qty)
            .with("tradeId", format!("trade_{}", m.trade).as_str())
    };
    marks.iter().map(json).collect()
}

macro_rules! members {
    (
        values { $($v:ident $figure:ident $ty:ident;)* }
        trades { $($t:ident $open:ident $closed:ident $tf:ident $tty:ident;)* }
        closed { $($c:ident $cf:ident $cty:ident;)* }
        calls { $($name:literal $f:ident $params:expr, $gives:ident;)* }
    ) => {
        $(fn $v(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
            figure(state, Figure::$figure)
        })*
        $(fn $open(state: &mut State, _: &CallSite, values: &[Value]) -> Result {
            of_trade(state, values, TradeFigure::$tf, true)
        }
        fn $closed(state: &mut State, _: &CallSite, values: &[Value]) -> Result {
            of_trade(state, values, TradeFigure::$tf, false)
        })*
        $(fn $c(state: &mut State, _: &CallSite, values: &[Value]) -> Result {
            of_trade(state, values, TradeFigure::$cf, false)
        })*
        const MEMBERS: &[Member] = &[
            $(Member { name: stringify!($v), kind: Kind::Value, f: $v, ty: Ty::$ty, params: &[] },)*
            $(Member { name: concat!("opentrades.", stringify!($t)), kind: Kind::OfTrade, f: $open,
                ty: Ty::$tty, params: TRADE },
            Member { name: concat!("closedtrades.", stringify!($t)), kind: Kind::OfTrade, f: $closed,
                ty: Ty::$tty, params: TRADE },)*
            $(Member { name: concat!("closedtrades.", stringify!($c)), kind: Kind::OfTrade, f: $c,
                ty: Ty::$cty, params: TRADE },)*
            $(Member { name: $name, kind: Kind::Call, f: $f, ty: Ty::$gives, params: $params },)*
            Member { name: "opentrades", kind: Kind::Trades, f: opentrades, ty: Ty::Int, params: &[] },
            Member { name: "closedtrades", kind: Kind::Trades, f: closedtrades, ty: Ty::Int, params: &[] },
            Member { name: "opentrades.capital_held", kind: Kind::Field, f: capital_held,
                ty: Ty::Float, params: &[] },
            Member { name: "closedtrades.first_index", kind: Kind::Field, f: first_index,
                ty: Ty::Int, params: &[] },
            Member { name: "position_entry_name", kind: Kind::Value, f: position_entry_name,
                ty: Ty::Str, params: &[] },
            Member { name: "account_currency", kind: Kind::Value, f: account_currency,
                ty: Ty::Str, params: &[] },
        ];
    };
}

fn opentrades(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    figure(state, Figure::OpenTrades)
}

fn closedtrades(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    figure(state, Figure::ClosedTrades)
}

fn capital_held(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    figure(state, Figure::CapitalHeld)
}

fn first_index(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    figure(state, Figure::FirstIndex)
}

members! {
    values {
        position_size PositionSize Float;
        position_avg_price PositionAvgPrice Float;
        equity Equity Float;
        netprofit NetProfit Float;
        netprofit_percent NetProfitPercent Float;
        openprofit OpenProfit Float;
        openprofit_percent OpenProfitPercent Float;
        grossprofit GrossProfit Float;
        grossprofit_percent GrossProfitPercent Float;
        grossloss GrossLoss Float;
        grossloss_percent GrossLossPercent Float;
        wintrades WinTrades Int;
        losstrades LossTrades Int;
        eventrades EvenTrades Int;
        avg_trade AvgTrade Float;
        avg_trade_percent AvgTradePercent Float;
        avg_winning_trade AvgWinningTrade Float;
        avg_winning_trade_percent AvgWinningTradePercent Float;
        avg_losing_trade AvgLosingTrade Float;
        avg_losing_trade_percent AvgLosingTradePercent Float;
        max_drawdown MaxDrawdown Float;
        max_drawdown_percent MaxDrawdownPercent Float;
        max_runup MaxRunup Float;
        max_runup_percent MaxRunupPercent Float;
        max_contracts_held_all MaxContractsHeldAll Float;
        max_contracts_held_long MaxContractsHeldLong Float;
        max_contracts_held_short MaxContractsHeldShort Float;
        initial_capital InitialCapital Float;
        margin_liquidation_price MarginLiquidationPrice Float;
    }
    trades {
        profit open_profit closed_profit Profit Float;
        profit_percent open_profit_percent closed_profit_percent ProfitPercent Float;
        size open_size closed_size Size Float;
        commission open_commission closed_commission Commission Float;
        entry_price open_entry_price closed_entry_price EntryPrice Float;
        entry_bar_index open_entry_bar closed_entry_bar EntryBar Int;
        entry_time open_entry_time closed_entry_time EntryTime Int;
        entry_id open_entry_id closed_entry_id EntryId Str;
        entry_comment open_entry_comment closed_entry_comment EntryComment Str;
        max_drawdown open_max_drawdown closed_max_drawdown MaxDrawdown Float;
        max_drawdown_percent open_drawdown_percent closed_drawdown_percent MaxDrawdownPercent Float;
        max_runup open_max_runup closed_max_runup MaxRunup Float;
        max_runup_percent open_runup_percent closed_runup_percent MaxRunupPercent Float;
    }
    closed {
        exit_price ExitPrice Float;
        exit_bar_index ExitBar Int;
        exit_time ExitTime Int;
        exit_id ExitId Str;
        exit_comment ExitComment Str;
    }
    calls {
        "entry" entry ORDER, Unknown;
        "order" order ORDER, Plot;
        "exit" exit EXIT, Unknown;
        "close" close CLOSE, Unknown;
        "close_all" close_all CLOSE_ALL, Unknown;
        "cancel" cancel CANCEL, Unknown;
        "cancel_all" cancel_all &[], Unknown;
        "risk.allow_entry_in" rule_direction &["value"], Unknown;
        "risk.max_cons_loss_days" rule_loss_days &["count", "alert_message"], Unknown;
        "risk.max_drawdown" rule_drawdown &["value", "type", "alert_message"], Unknown;
        "risk.max_intraday_filled_orders" rule_day_orders &["count", "alert_message"], Unknown;
        "risk.max_intraday_loss" rule_day_loss &["value", "type", "alert_message"], Unknown;
        "risk.max_position_size" rule_position &["contracts"], Unknown;
        "convert_to_account" convert_to_account &["value"], Float;
        "convert_to_symbol" convert_to_symbol &["value"], Float;
        "default_entry_qty" default_entry_qty &["fill_price"], Float;
    }
}
