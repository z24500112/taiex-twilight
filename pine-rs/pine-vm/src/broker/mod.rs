// SPDX-License-Identifier: AGPL-3.0-only

//! The broker of a `strategy()` script (M5, DESIGN.md §1.16): its orders, the
//! price path of each bar, the fills, the ledger of trades, margin and risk
//! rules. A port, function by function, of PineTS's `namespaces/strategy` as
//! this site changes it (`web/pine-broker-build.ts`, `pine-risk-build.ts`,
//! `pine-order-path-build.ts`, `pine-math-build.ts`), for version 6; each
//! function names the one of the server's bundle it copies (`96085b01`).
//!
//! | File | Content |
//! |---|---|
//! | `mod.rs` | the state (`t.strategy`), orders, trades, the settings |
//! | `price.rs` | ticks, sizes, fees, the path of a bar |
//! | `fills.rs` | which orders fill, where and in what order |
//! | `ledger.rs` | opening and closing trades, the money, the excursions |
//! | `risk.rs` | `strategy.risk.*`, margin calls |
//! | `bar.rs` | what happens to a bar ahead of the script and behind it |
//! | `script.rs` | what the script calls: orders and values |
//! | `trace.rs` | the state after a bar, for the comparison |
//!
//! Objects are shared by reference as in JavaScript (an order stands in the
//! list of pending ones and in the copies a fill walks over).

// `!(a > b)`: true for a NaN too, as in the bundle.
#![allow(clippy::neg_cmp_op_on_partial_ord)]

use std::cell::RefCell;
use std::rc::Rc;

mod bar;
mod fills;
pub mod finer;
mod ledger;
mod price;
mod report;
mod risk;
mod script;
mod trace;

pub use report::Summary;
pub use script::{CloseCall, ClosingFigure, ExitCall, Figure, PlaceCall, Stop, TradeFigure};
pub use trace::Cell;

/// A text of the script: `undefined`, na, or a string.
#[derive(Debug, Clone, Default)]
pub enum Text {
    #[default]
    Undef,
    Na,
    Str(Rc<str>),
}

impl Text {
    /// `===`.
    pub fn is(&self, other: &Text) -> bool {
        match (self, other) {
            (Text::Undef, Text::Undef) => true,
            (Text::Str(a), Text::Str(b)) => a == b,
            _ => false,
        }
    }

    pub fn truthy(&self) -> bool {
        matches!(self, Text::Str(s) if !s.is_empty())
    }

    pub fn is_str(&self, text: &str) -> bool {
        matches!(self, Text::Str(s) if &**s == text)
    }

    /// `this ?? other`.
    pub fn or(&self, other: &Text) -> Text {
        match self {
            Text::Undef => other.clone(),
            t => t.clone(),
        }
    }
}

impl From<&str> for Text {
    fn from(s: &str) -> Text {
        Text::Str(Rc::from(s))
    }
}

/// `strategy.oca.*` (`No`).
pub const OCA_NONE: &str = "NONE";
pub const OCA_CANCEL: &str = "ONE_CANCEL_OTHERS";
pub const OCA_REDUCE: &str = "REDUCE_SIZE";

/// The exit id of a margin call and of `strategy.close_all()` (`Eb`).
pub const CLOSE_POSITION: &str = "Close position order";
pub const MARGIN_CALL: &str = "Margin call";

/// `Ol`: the exit ids of the risk rules.
pub const RISK_ORDERS: &str = "Close Position (Max number of filled orders in one day)";
pub const RISK_DRAWDOWN: &str = "Close Position (Max Drawdown)";
pub const RISK_INTRADAY: &str = "Close Position (Max intraday Loss)";
pub const RISK_LOSS_DAYS: &str = "Close Position (Max consecutive loss days)";

/// `strategy.commission.*`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FeeKind {
    Percent,
    PerContract,
    PerOrder,
    /// Any other text: no fee.
    Other,
}

/// `default_qty_type`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SizeKind {
    Fixed,
    Cash,
    Equity,
    /// Any other text counts as `fixed`.
    Other,
}

/// The settings of `strategy()` the broker reads (`strategy.config`).
#[derive(Debug, Clone, PartialEq)]
pub struct Config {
    pub pyramiding: f64,
    pub calc_on_order_fills: bool,
    pub limit_ticks: f64,
    pub size: SizeKind,
    pub size_value: f64,
    pub slippage: f64,
    pub fee: FeeKind,
    pub fee_value: f64,
    pub on_close: bool,
    /// `close_entries_rule = "ANY"`.
    pub any_entry: bool,
    pub margin_long: f64,
    pub margin_short: f64,
    pub bar_magnifier: bool,
    /// A year's, in percent (the Sharpe and Sortino ratios).
    pub risk_free_rate: f64,
}

impl Default for Config {
    /// `hK`.
    fn default() -> Config {
        Config {
            pyramiding: 1.0,
            calc_on_order_fills: false,
            limit_ticks: 0.0,
            size: SizeKind::Fixed,
            size_value: 1.0,
            slippage: 0.0,
            fee: FeeKind::Percent,
            fee_value: 0.0,
            on_close: false,
            any_entry: false,
            margin_long: 100.0,
            margin_short: 100.0,
            bar_magnifier: false,
            risk_free_rate: 2.0,
        }
    }
}

/// What the broker reads of the symbol.
#[derive(Debug, Clone, Default)]
pub struct Market {
    pub mintick: Option<f64>,
    pub minmove: Option<f64>,
    pub pricescale: Option<f64>,
    pub pointvalue: Option<f64>,
    pub mincontract: Option<f64>,
    pub currency: Option<Rc<str>>,
    pub timezone: Option<Rc<str>>,
    /// A stock or index of Taiwan (`taiwanTickerSymbol`): the account may be
    /// of another currency (`stockStrategyRate`).
    pub taiwan: bool,
}

/// The four prices.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Candle {
    pub open: f64,
    pub high: f64,
    pub low: f64,
    pub close: f64,
}

/// Which price of an update of a live chart is met first (`priceField`): the open of a new
/// bar, a new extreme of one that is there, else its last price.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Met {
    Open,
    High,
    Low,
    Close,
}

/// The bar the broker works on.
#[derive(Debug, Clone, Copy)]
pub struct Now {
    pub idx: i64,
    /// As traded, and as the broker takes it now: on ticks, or a leg of it.
    pub candle: Candle,
    pub open_time: f64,
    pub close_time: f64,
    /// `close[1]`.
    pub previous_close: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OrderKind {
    Market,
    Limit,
    Stop,
    StopLimit,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Status {
    Pending,
    Filled,
    Cancelled,
}

/// `category`: `strategy.order()` gives none, which counts as an entry in most
/// places.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Category {
    None,
    Entry,
    Exit,
}

/// What a trailing stop knows of one trade.
#[derive(Debug, Clone, Copy)]
pub struct Trail {
    pub armed: bool,
    pub peak: f64,
}

#[derive(Debug, Clone)]
pub struct Order {
    pub id: Text,
    pub direction: i32,
    pub qty: f64,
    pub kind: OrderKind,
    pub limit: Option<f64>,
    pub stop: Option<f64>,
    /// The bar it was placed on; one earlier for one of a calculation on a
    /// fill.
    pub bar: i64,
    pub status: Status,
    pub category: Category,
    pub oca_name: Text,
    pub oca_type: Text,
    pub comment: Text,
    /// `_isReversalEntry`, `_base_qty`, `_reversesPending`.
    pub reversal: bool,
    pub base_qty: Option<f64>,
    pub reverses_pending: bool,
    /// Placed by the rule on days of loss (`_risk`).
    pub risk: bool,
    pub placed: u64,
    // Of an exit.
    pub from_entry: Text,
    pub qty_percent: Option<f64>,
    pub profit: Option<f64>,
    pub loss: Option<f64>,
    pub trail_price: Option<f64>,
    pub trail_price_raw: Option<f64>,
    pub trail_points: Option<f64>,
    pub trail_offset: Option<f64>,
    pub comment_profit: Text,
    pub comment_loss: Text,
    pub comment_trailing: Text,
    pub placed_with_position: bool,
    pub placed_dir: i32,
    pub seq: Option<u32>,
    pub immediately: bool,
    /// `_intended_trade_ids`.
    pub trades: Option<Vec<u32>>,
    /// `_trailByTrade`.
    pub trails: Option<Vec<(u32, Trail)>>,
    // While it waits.
    pub stop_triggered: bool,
    pub deferred_bar: Option<i64>,
    pub deferred_price: Option<f64>,
    pub deferred_at: Option<f64>,
    pub accepted: bool,
}

impl Order {
    pub fn new(id: Text, direction: i32, qty: f64, kind: OrderKind, bar: i64) -> Order {
        Order {
            id,
            direction,
            qty,
            kind,
            limit: None,
            stop: None,
            bar,
            status: Status::Pending,
            category: Category::None,
            oca_name: Text::Undef,
            oca_type: Text::Undef,
            comment: Text::Undef,
            reversal: false,
            base_qty: None,
            reverses_pending: false,
            risk: false,
            placed: 0,
            from_entry: Text::Undef,
            qty_percent: None,
            profit: None,
            loss: None,
            trail_price: None,
            trail_price_raw: None,
            trail_points: None,
            trail_offset: None,
            comment_profit: Text::Undef,
            comment_loss: Text::Undef,
            comment_trailing: Text::Undef,
            placed_with_position: false,
            placed_dir: 0,
            seq: None,
            immediately: false,
            trades: None,
            trails: None,
            stop_triggered: false,
            deferred_bar: None,
            deferred_price: None,
            deferred_at: None,
            accepted: false,
        }
    }

    fn pending(&self) -> bool {
        self.status == Status::Pending
    }

    fn is_exit(&self) -> bool {
        self.category == Category::Exit
    }

    /// `Nl`: an exit at the market (`strategy.close()`).
    fn closes_at_market(&self) -> bool {
        self.is_exit()
            && self.kind == OrderKind::Market
            && self.profit.is_none()
            && self.loss.is_none()
            && self.limit.is_none()
            && self.stop.is_none()
            && self.trail_price.is_none()
            && self.trail_points.is_none()
    }

    /// `trail_offset` with a price or points to start from.
    fn trails(&self) -> bool {
        self.trail_offset.is_some() && (self.trail_price.is_some() || self.trail_points.is_some())
    }

    fn trail(&self, trade: u32) -> Trail {
        let kept = self.trails.as_ref();
        kept.and_then(|t| t.iter().find(|(id, _)| *id == trade))
            .map_or(
                Trail {
                    armed: false,
                    peak: f64::NAN,
                },
                |(_, t)| *t,
            )
    }

    fn set_trail(&mut self, trade: u32, trail: Trail) {
        let trails = self.trails.get_or_insert_with(Vec::new);
        match trails.iter_mut().find(|(id, _)| *id == trade) {
            Some(kept) => kept.1 = trail,
            None => trails.push((trade, trail)),
        }
    }
}

pub type OrderRef = Rc<RefCell<Order>>;

/// `_intrabarEntry`: where within its first bar a trade was opened.
#[derive(Debug, Clone, Copy)]
pub struct Within {
    pub bar: i64,
    pub level: f64,
    pub limit: bool,
    pub dir: i32,
    pub at: Option<f64>,
}

/// How far the price went for and against a trade, and since when it counts.
#[derive(Debug, Clone, Copy, Default)]
pub struct Marks {
    pub fav: Option<f64>,
    pub adv: Option<f64>,
    pub open_bar: Option<i64>,
    pub open_at: Option<f64>,
    pub from: Option<f64>,
}

/// A trade of `opentrades`.
#[derive(Debug, Clone)]
pub struct Trade {
    /// `trade_N`.
    pub id: u32,
    pub entry_id: Text,
    pub entry_comment: Text,
    pub entry_price: f64,
    pub entry_bar: i64,
    pub entry_time: f64,
    pub size: f64,
    pub commission: f64,
    pub max_drawdown: f64,
    pub max_runup: f64,
    pub open: bool,
    /// When its order was placed.
    pub order_bar: i64,
    /// `_entry_qty`.
    pub opened: f64,
    /// `_exits_filled`: the exits that took their part.
    pub exits: Vec<Text>,
    pub within: Option<Within>,
    pub marks: Marks,
}

pub type TradeRef = Rc<RefCell<Trade>>;

/// An entry of the ledger (`_ledger_entries`): what the reports and the money
/// go by, first in first out whatever trade an exit names.
#[derive(Debug, Clone)]
pub struct Booked {
    pub entry_id: Text,
    pub entry_comment: Text,
    pub entry_price: f64,
    pub entry_time: f64,
    pub entry_bar: i64,
    pub qty: f64,
    pub commission: f64,
    pub trade: u32,
    pub initial_qty: f64,
    pub initial_commission: f64,
    pub unit_fee: Option<f64>,
    pub dir: f64,
    pub partly_liquidated: bool,
    pub marks: Marks,
}

pub type EntryRef = Rc<RefCell<Booked>>;

/// A trade as the reports have it: closed, or a row of an open one.
#[derive(Debug, Clone)]
pub struct Row {
    /// `trade_N` (of an open one `open_N`, which nothing reads).
    pub id: u32,
    pub entry_id: Text,
    pub entry_comment: Text,
    pub entry_price: f64,
    pub entry_bar: i64,
    pub entry_time: f64,
    pub size: f64,
    pub commission: f64,
    /// Of an account in another currency.
    pub exit_point_value: Option<f64>,
    pub exit_fee: f64,
    pub entry_commission: Option<f64>,
    pub max_runup: f64,
    pub max_drawdown: f64,
    pub runup_percent: Option<f64>,
    pub drawdown_percent: Option<f64>,
    pub closed: bool,
    pub exit_price: f64,
    pub exit_bar: i64,
    pub exit_time: f64,
    pub exit_id: Text,
    pub exit_comment: Text,
    pub profit: f64,
}

/// What an exit is, for the ledger (`Qa`'s last argument).
#[derive(Debug, Clone, Default)]
struct Reason {
    id: Text,
    comment: Text,
    forced: bool,
    reversal: bool,
    /// `reversalShare`.
    share: Option<f64>,
}

/// An event of the equity's course within a bar (`dT`).
#[derive(Debug, Clone)]
struct Event {
    at: f64,
    seq: usize,
    price: f64,
    cash: f64,
    cash_after: Option<f64>,
    add: Option<Lot>,
    remove: Option<(Holder, f64, f64)>,
}

/// What a lot of [`Event`] belongs to: an entry of the ledger or a trade.
#[derive(Debug, Clone)]
enum Holder {
    Entry(EntryRef),
    Trade(TradeRef),
}

impl Holder {
    fn is(&self, other: &Holder) -> bool {
        match (self, other) {
            (Holder::Entry(a), Holder::Entry(b)) => Rc::ptr_eq(a, b),
            (Holder::Trade(a), Holder::Trade(b)) => Rc::ptr_eq(a, b),
            _ => false,
        }
    }

    fn marks(&self) -> Marks {
        match self {
            Holder::Entry(e) => e.borrow().marks,
            Holder::Trade(t) => t.borrow().marks,
        }
    }

    fn entry_price(&self) -> f64 {
        match self {
            Holder::Entry(e) => e.borrow().entry_price,
            Holder::Trade(t) => t.borrow().entry_price,
        }
    }
}

#[derive(Debug, Clone)]
struct Lot {
    of: Holder,
    dir: f64,
    qty: f64,
    entry: f64,
    fee: f64,
}

/// `t._exc`: the course of the equity on this bar.
#[derive(Debug, Clone)]
struct Course {
    bar: i64,
    path: Vec<f64>,
    events: Vec<Event>,
    start_cash: f64,
    lots: Vec<Lot>,
    /// `_excPreTicks`: the fills at the close before.
    before: Vec<(f64, Option<f64>)>,
    finished: bool,
}

/// `_openFills`.
#[derive(Debug, Clone)]
struct OpenFills {
    bar: i64,
    start: f64,
    buys: f64,
    sells: f64,
    real: Vec<f64>,
}

/// `strategy.risk.*`, in the order a script may set them.
#[derive(Debug, Clone, Default)]
pub struct RiskRules {
    /// 1 long, -1 short, 0 both; `None`: not set.
    pub direction: Option<i32>,
    pub loss_days: Option<f64>,
    pub drawdown: Option<RiskLimit>,
    pub day_orders: Option<f64>,
    pub day_loss: Option<RiskLimit>,
    pub position: Option<f64>,
}

impl RiskRules {
    fn is_empty(&self) -> bool {
        self.direction.is_none()
            && self.loss_days.is_none()
            && self.drawdown.is_none()
            && self.day_orders.is_none()
            && self.day_loss.is_none()
            && self.position.is_none()
    }
}

/// A limit in money or in percent of the equity.
#[derive(Debug, Clone, Copy)]
pub struct RiskLimit {
    pub value: f64,
    pub percent: bool,
}

/// Which day a bar is of (`QY`).
#[derive(Debug, Clone, Copy, PartialEq)]
enum Day {
    At(f64),
    Date(f64, f64, f64),
}

/// `strategy._risk`.
#[derive(Debug, Clone)]
struct Risk {
    day: Option<Day>,
    day_start_bar: Option<i64>,
    day_start_equity: f64,
    day_max_equity: f64,
    day_fills: f64,
    previous_day_equity: f64,
    loss_days: f64,
    realized_peak: f64,
    halted_from: Option<i64>,
    block_from: Option<i64>,
    block_to: Option<i64>,
    blocked_day: Option<Day>,
    closing_out: bool,
    drawdown_at_close: Option<i64>,
    next_open: Option<i64>,
    /// `stockRiskAtPoint`: the place on the path and the price.
    at_point: Option<(f64, f64)>,
}

/// What stands for `strategy` of a script's context.
#[derive(Debug)]
pub struct Broker {
    pub config: Config,
    pub market: Market,
    pub now: Now,
    /// The chart's last bar is still forming, and goes on: what is to be filled at its
    /// close waits.
    pub open_bar: bool,
    /// `stockBrokerTick`: a price of a live chart is met. An order placed on this very bar
    /// may be filled at it.
    price_met: bool,
    /// `_rawBar`: the bar as traded while the broker has it on ticks.
    raw: Option<Candle>,
    /// `stockStrategyRate()` on this bar, for an account in another currency.
    pub rate: Option<f64>,
    path_at: Option<f64>,
    /// `_excSeg`: the part of the path that a leg of the bar is.
    segment: Option<(f64, f64)>,
    on_vertex: Option<bool>,
    /// `_fillPointPrice`: in a calculation on a fill.
    fill_point: Option<f64>,

    trades: Vec<TradeRef>,
    closed: Vec<Row>,
    pending: Vec<OrderRef>,
    ledger: Vec<EntryRef>,
    pub initial_capital: f64,
    /// `account_currency`.
    pub account: Rc<str>,
    /// `stockDeclaredCurrency`.
    pub declared_currency: Rc<str>,
    position_size: f64,
    position_avg_price: f64,
    position_entry_name: Text,
    equity: f64,
    netprofit: f64,
    grossprofit: f64,
    grossloss: f64,
    openprofit: f64,
    max_drawdown: f64,
    max_runup: f64,
    equity_peak: f64,
    equity_trough: f64,
    max_drawdown_percent: f64,
    max_runup_percent: f64,
    wins: f64,
    losses: f64,
    evens: f64,
    wins_profit: f64,
    losses_loss: f64,
    max_held: [f64; 3],
    /// `_first_entry_price`; `_monthly_equity`, with the month of each.
    first_entry_price: Option<f64>,
    monthly: Vec<(f64, f64)>,
    /// `_pineOutstandingFees`.
    outstanding_fees: Option<f64>,

    pub rules: RiskRules,
    risk: Option<Risk>,
    place_count: u64,
    fill_count: u64,
    fill_pnl: f64,
    exit_seqs: Vec<(Text, Text)>,
    /// `_preFillSize`, `_placement`: the position and the equity ahead of a
    /// bar's fills.
    before_fills: Option<(i64, f64)>,
    placement: Option<(i64, f64, f64)>,
    open_fills: Option<OpenFills>,
    margin_from: Option<(i64, f64)>,
    /// `_mc_exit_lock`: the only trade that may still exit after a margin call.
    exit_lock: Option<(i64, Option<u32>)>,
    /// `_pending_close_mc`: what a margin call leaves for the close.
    margin_rest: Option<MarginRest>,
    course: Option<Course>,
    before_course: Vec<(f64, Option<f64>)>,
    /// The rows of the open trades, while the script runs ([`Self::rows`]).
    open_rows: RefCell<Option<Rc<Vec<Row>>>>,
}

#[derive(Debug, Clone, Copy)]
struct MarginRest {
    qty: f64,
    price: f64,
    time: f64,
    dir: f64,
}

impl Broker {
    /// `hK`: the account of the first `strategy()`.
    pub fn new(
        config: Config,
        market: Market,
        now: Now,
        capital: f64,
        currency: Option<Rc<str>>,
    ) -> Broker {
        let given = currency.clone().filter(|c| !c.is_empty());
        let written = match market.taiwan && given.as_deref() == Some("NONE") {
            true => None,
            false => given.clone(),
        };
        let own = market.currency.clone().filter(|c| !c.is_empty());
        let account = written.or(own).unwrap_or_else(|| Rc::from("USD"));
        Broker {
            config,
            market,
            now,
            open_bar: false,
            price_met: false,
            raw: None,
            rate: None,
            path_at: None,
            segment: None,
            on_vertex: None,
            fill_point: None,
            trades: Vec::new(),
            closed: Vec::new(),
            pending: Vec::new(),
            ledger: Vec::new(),
            initial_capital: capital,
            account,
            declared_currency: given.unwrap_or_else(|| Rc::from("NONE")),
            position_size: 0.0,
            position_avg_price: f64::NAN,
            position_entry_name: Text::from(""),
            equity: capital,
            netprofit: 0.0,
            grossprofit: 0.0,
            grossloss: 0.0,
            openprofit: 0.0,
            max_drawdown: 0.0,
            max_runup: 0.0,
            equity_peak: capital,
            equity_trough: capital,
            max_drawdown_percent: 0.0,
            max_runup_percent: 0.0,
            wins: 0.0,
            losses: 0.0,
            evens: 0.0,
            wins_profit: 0.0,
            losses_loss: 0.0,
            max_held: [0.0; 3],
            first_entry_price: None,
            monthly: Vec::new(),
            outstanding_fees: None,
            rules: RiskRules::default(),
            risk: None,
            place_count: 0,
            fill_count: 0,
            fill_pnl: 0.0,
            exit_seqs: Vec::new(),
            before_fills: None,
            placement: None,
            open_fills: None,
            margin_from: None,
            exit_lock: None,
            margin_rest: None,
            course: None,
            before_course: Vec::new(),
            open_rows: RefCell::new(None),
        }
    }

    /// `Eo`: the account is in another currency.
    pub fn foreign(&self) -> bool {
        self.market.taiwan && self.market.currency.as_deref() != Some(&*self.account)
    }

    /// The rate of this bar is needed and not known yet.
    pub fn needs_rate(&self) -> bool {
        self.foreign() && self.market.currency.is_some() && self.rate.is_none()
    }

    /// The trades that are closed, then the open ones as the broker holds them
    /// (`Uoe`).
    pub fn closed(&self) -> &[Row] {
        &self.closed
    }

    pub fn open(&self) -> &[TradeRef] {
        &self.trades
    }

    pub fn orders(&self) -> &[OrderRef] {
        &self.pending
    }
}

/// A stable sort by JavaScript's comparator: a difference that is na or 0
/// leaves two in their order. (`slice::sort_by` may end the program when a
/// comparator is no order, which na can make it.)
fn sort<T: Clone>(items: &mut Vec<T>, compare: &dyn Fn(&T, &T) -> f64) {
    if items.len() < 2 {
        return;
    }
    let mut right = items.split_off(items.len() / 2);
    sort(items, compare);
    sort(&mut right, compare);
    let left = std::mem::take(items);
    let (mut a, mut b) = (left.into_iter().peekable(), right.into_iter().peekable());
    loop {
        match (a.peek(), b.peek()) {
            (Some(x), Some(y)) if compare(x, y) > 0.0 => items.extend(b.next()),
            (Some(_), _) => items.extend(a.next()),
            (None, Some(_)) => items.extend(b.next()),
            (None, None) => return,
        }
    }
}

/// `a || b` of two differences.
fn first(differences: &[f64]) -> f64 {
    let decides = |d: &&f64| !(**d == 0.0 || d.is_nan());
    differences.iter().find(decides).copied().unwrap_or(0.0)
}
