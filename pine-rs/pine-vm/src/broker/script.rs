// SPDX-License-Identifier: AGPL-3.0-only

//! What a script asks of the broker: orders, and the values it reads.

use pine_num::js::{math_max, math_min, math_sign, number_to_string};

use super::price::{
    away_from, margin, order_price, percent_of, significant, sizing_price, trail_start,
};
use super::{
    Broker, Category, Config, FeeKind, Order, OrderKind, Row, Status, Text, Trail, CLOSE_POSITION,
    OCA_CANCEL, OCA_REDUCE,
};

/// Why a call did nothing.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Stop {
    /// The script ends with this error.
    Error(String),
    /// The rate of the account's currency is needed first ([`Broker::rate`]).
    Rate,
}

/// The arguments of `strategy.entry()` and `strategy.order()`; na numbers are
/// left out.
#[derive(Debug, Clone, Default)]
pub struct PlaceCall {
    pub id: Text,
    pub direction: i32,
    pub qty: Option<f64>,
    pub limit: Option<f64>,
    pub stop: Option<f64>,
    pub oca_name: Text,
    pub oca_type: Text,
    pub comment: Text,
}

/// The arguments of `strategy.exit()`.
#[derive(Debug, Clone, Default)]
pub struct ExitCall {
    pub id: Text,
    pub from_entry: Text,
    pub qty: Option<f64>,
    pub qty_percent: Option<f64>,
    pub profit: Option<f64>,
    pub limit: Option<f64>,
    pub loss: Option<f64>,
    pub stop: Option<f64>,
    pub trail_price: Option<f64>,
    pub trail_points: Option<f64>,
    pub trail_offset: Option<f64>,
    pub oca_name: Text,
    pub comment: Text,
    pub comment_profit: Text,
    pub comment_loss: Text,
    pub comment_trailing: Text,
}

/// The arguments of `strategy.close()`, and of `strategy.close_all()` without
/// an id.
#[derive(Debug, Clone, Default)]
pub struct CloseCall {
    pub id: Text,
    pub comment: Text,
    pub qty: Option<f64>,
    pub qty_percent: Option<f64>,
    pub immediately: bool,
}

/// `strategy.equity` and the other numbers without arguments.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Figure {
    PositionSize,
    PositionAvgPrice,
    Equity,
    NetProfit,
    NetProfitPercent,
    OpenProfit,
    OpenProfitPercent,
    GrossProfit,
    GrossProfitPercent,
    GrossLoss,
    GrossLossPercent,
    WinTrades,
    LossTrades,
    EvenTrades,
    AvgTrade,
    AvgTradePercent,
    AvgWinningTrade,
    AvgWinningTradePercent,
    AvgLosingTrade,
    AvgLosingTradePercent,
    MaxDrawdown,
    MaxDrawdownPercent,
    MaxRunup,
    MaxRunupPercent,
    MaxContractsHeldAll,
    MaxContractsHeldLong,
    MaxContractsHeldShort,
    InitialCapital,
    MarginLiquidationPrice,
    /// `strategy.opentrades`, `strategy.closedtrades` and their fields.
    OpenTrades,
    CapitalHeld,
    ClosedTrades,
    FirstIndex,
}

/// A figure of one trade.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TradeFigure {
    Profit,
    ProfitPercent,
    Size,
    Commission,
    EntryPrice,
    EntryBar,
    EntryTime,
    EntryId,
    EntryComment,
    ExitPrice,
    ExitBar,
    ExitTime,
    ExitId,
    ExitComment,
    MaxDrawdown,
    MaxDrawdownPercent,
    MaxRunup,
    MaxRunupPercent,
}

/// A trade's figure: a number or a text.
#[derive(Debug, Clone)]
pub enum ClosingFigure {
    Num(f64),
    Text(Text),
}

/// `vK`: how many closed trades a script can look at.
const TRADES_KEPT: usize = 9000;

/// `Al`: an empty comment is none.
fn comment(text: &Text) -> Text {
    if text.is_str("") {
        Text::Undef
    } else {
        text.clone()
    }
}

/// `gT`.
fn check_qty(function: &str, qty: Option<f64>) -> Result<(), Stop> {
    match qty.filter(|q| *q < 0.0) {
        None => Ok(()),
        Some(q) => Err(Stop::Error(format!(
            "Invalid `qty` value ({}) in the `{function}()` call. Use a positive number less or equal to 1000000000000.",
            number_to_string(q)
        ))),
    }
}

/// `yT`.
fn check_percent(percent: Option<f64>, exit: bool) -> Result<(), Stop> {
    match percent.filter(|e| *e > 100.0 || *e < 0.0 || *e == 0.0 && exit) {
        None => Ok(()),
        Some(e) => Err(Stop::Error(format!(
            "Invalid `qty_percent` value ({}) in the `strategy.exit()` call. Use a positive value less than or equal to 100 for this parameter.",
            number_to_string(e)
        ))),
    }
}

/// What JavaScript writes for a text in a template.
fn written(text: &Text) -> &str {
    match text {
        Text::Undef => "undefined",
        Text::Na => "NaN",
        Text::Str(s) => s,
    }
}

impl Broker {
    /// A later `strategy()` of a run changes the settings, nothing else.
    pub fn configure(&mut self, config: Config) {
        self.config = config;
    }

    /// No order is taken on this bar.
    pub fn halted(&self) -> bool {
        self.risk_blocks(self.now.idx, false)
    }

    /// The close as the orders of a bar see it.
    fn close_price(&self) -> f64 {
        self.now.candle.close
    }

    /// `_T`: one id has one direction.
    fn check_direction(&self, id: &Text, direction: i32) -> Result<(), Stop> {
        let same = self.pending.iter().find(|c| {
            let c = c.borrow();
            c.category != Category::Exit
                && !c.risk
                && c.id.is(id)
                && c.pending()
                && c.direction != direction
        });
        let Some(i) = same.map(|i| i.borrow()) else {
            return Ok(());
        };
        let made = match i.category {
            Category::Entry => "strategy.entry",
            _ => "strategy.order",
        };
        let side = |d: i32| if d == 1 { "long" } else { "short" };
        let (r, o, l) = (written(id), side(i.direction), side(direction));
        Err(Stop::Error(format!(
            "The '{made}' call already generated an order with the '{r}' ID in the '{o}' direction, which cannot be changed to '{l}'. Cancel the existing '{r}' order and create a new order in the desired direction, or specify a different 'id' for the '{l}' order."
        )))
    }

    fn kind_of(limit: Option<f64>, stop: Option<f64>) -> OrderKind {
        match (limit, stop) {
            (Some(_), Some(_)) => OrderKind::StopLimit,
            (Some(_), None) => OrderKind::Limit,
            (None, Some(_)) => OrderKind::Stop,
            (None, None) => OrderKind::Market,
        }
    }

    /// The order takes the place of the one of its id.
    fn replace(&mut self, order: Order) {
        self.pending.retain(|v| {
            let v = v.borrow();
            v.category == Category::Exit || !v.id.is(&order.id) || !v.pending()
        });
        self.place(order);
    }

    /// `strategy.order()` (`_K`). `true`: it gives the order.
    pub fn order(&mut self, r: &PlaceCall) -> Result<bool, Stop> {
        if self.halted() {
            return Ok(false);
        }
        let f = r.direction;
        check_qty("strategy.order", r.qty)?;
        self.check_direction(&r.id, f)?;
        let g = self.on_tick(self.close_price());
        let tick = self.market.mintick.unwrap_or(0.0);
        let limit = r.limit.map(|c| order_price(c, f, false, tick));
        let stop = r.stop.map(|u| order_price(u, f, true, tick));
        if r.qty.is_none() && self.needs_rate() {
            return Err(Stop::Rate);
        }
        let price = sizing_price(stop, limit, g, f);
        let y = self.size(r.qty, f, price, limit.is_none(), false);
        if y <= 0.0 {
            return Ok(false);
        }
        let kind = Self::kind_of(limit, stop);
        let mut a = Order::new(r.id.clone(), f, y, kind, self.now.idx);
        a.limit = limit;
        a.stop = stop;
        a.oca_name = r.oca_name.clone();
        a.oca_type = r.oca_type.clone();
        a.comment = comment(&r.comment);
        self.replace(a);
        Ok(true)
    }

    /// The position once this bar's orders at the market are filled.
    fn position_ahead(&self) -> f64 {
        let mut size = self.position_size;
        for h in &self.pending {
            let h = h.borrow();
            if h.bar != self.now.idx || !h.pending() {
                continue;
            }
            if h.category != Category::Exit && h.kind == OrderKind::Market {
                size += f64::from(h.direction) * h.qty;
            } else if h.closes_at_market() && size != 0.0 {
                let ids = h.trades.as_ref();
                let own = self.trades.iter().filter(|t| {
                    let t = t.borrow();
                    (!h.from_entry.truthy() || t.entry_id.is(&h.from_entry))
                        && ids.is_none_or(|ids| ids.contains(&t.id))
                });
                let ee = own.fold(0.0, |q, t| q + t.borrow().size.abs());
                let x = if h.qty > 0.0 {
                    math_min([h.qty, ee])
                } else {
                    match h.qty_percent.filter(|p| *p > 0.0) {
                        Some(p) => self.part(ee, p),
                        None => ee,
                    }
                };
                size -= math_sign(size) * math_min([x, size.abs()]);
            }
        }
        size
    }

    /// `strategy.entry()` (`oQ`).
    pub fn entry(&mut self, r: &PlaceCall) -> Result<(), Stop> {
        if self.halted() {
            return Ok(());
        }
        let f = r.direction;
        let dir = f64::from(f);
        check_qty("strategy.entry", r.qty)?;
        self.check_direction(&r.id, f)?;
        let held = self.position_ahead();
        if math_sign(held) == dir && held != 0.0 {
            let same = |t: &&super::TradeRef| math_sign(t.borrow().size) == dir;
            if self.trades.iter().filter(same).count() as f64 >= self.config.pyramiding {
                return Ok(());
            }
        }
        let y = self.on_tick(self.close_price());
        let kind = Self::kind_of(r.limit, r.stop);
        let tick = self.market.mintick.unwrap_or(0.0);
        let limit = r.limit.map(|c| order_price(c, f, false, tick));
        let stop = r.stop.map(|u| order_price(u, f, true, tick));
        let k = held != 0.0 && math_sign(held) != dir;
        if r.qty.is_none() && self.needs_rate() {
            return Err(Stop::Rate);
        }
        let price = sizing_price(stop, limit, y, f);
        let mut e = self.size(r.qty, f, price, limit.is_none(), false);
        if let Some(p) = self.rules.position {
            let room = p - if k { 0.0 } else { held.abs() };
            e = math_min([e, self.contracts(math_max([0.0, room]))]);
        }
        if e <= 0.0 && !k {
            return Ok(());
        }
        let c = if k { held.abs() + e } else { e };
        let s = self.position_size;
        let m = if s != 0.0 && math_sign(s) != dir {
            math_min([s.abs(), c])
        } else {
            0.0
        };
        let point = self.market.pointvalue.unwrap_or(1.0);
        if kind == OrderKind::Market
            && margin(c - m, y, self.margin_percent(dir), point) > self.equity
        {
            return Ok(());
        }
        let mut i = Order::new(r.id.clone(), f, c, kind, self.now.idx);
        i.limit = limit;
        i.stop = stop;
        i.category = Category::Entry;
        i.oca_name = r.oca_name.clone();
        i.oca_type = r.oca_type.clone();
        i.comment = comment(&r.comment);
        i.reversal = k;
        i.base_qty = Some(e);
        i.reverses_pending = k && math_sign(self.position_size) != math_sign(held);
        self.replace(i);
        Ok(())
    }

    /// `strategy.exit()` (`uQ`). `given`: it has one of the arguments that say
    /// when (`mK`).
    pub fn exit(&mut self, r: &ExitCall, given: bool) -> Result<(), Stop> {
        if self.halted() {
            return Ok(());
        }
        if !given {
            return Err(Stop::Error(
                "strategy.exit must have at least one of the following parameters: \"profit\", \"limit\", \"loss\", \"stop\" or one of the following pairs: \"trail_offset\" and \"trail_price\" / \"trail_points\". To close the position at market price, use \"strategy.close\"".into(),
            ));
        }
        let up = |f: Option<f64>| f.map(|f| (f - 1e-9).ceil());
        let profit = up(r.profit);
        let loss = up(r.loss);
        let trail_offset = r.trail_offset.map(|f| (f + math_sign(f) * 1e-9).trunc());
        let b = r.from_entry.or(&Text::from(""));
        let entry = self.pending.iter().find(|f| {
            let f = f.borrow();
            f.category == Category::Entry && (!b.truthy() || f.id.is(&b)) && f.pending()
        });
        let entry_side = entry.map(|a| a.borrow().direction);
        let own = |t: &&super::TradeRef| !b.truthy() || t.borrow().entry_id.is(&b);
        let trade_side = self.trades.iter().find(own).map(|t| {
            let size = t.borrow().size;
            math_sign(size) as i32
        });
        if b.truthy() && entry_side.is_none() && trade_side.is_none() {
            return Ok(());
        }
        if r.qty.is_none() {
            check_percent(r.qty_percent, true)?;
        }
        let tick = self.market.mintick.unwrap_or(0.0);
        let here = self.fill_point.unwrap_or(self.close_price());
        let side = trade_side.or(entry_side).unwrap_or(0);
        let on_side = |f: Option<f64>, stop: bool| {
            f.map(|f| match side {
                0 => away_from(f, here, tick),
                side => order_price(f, -side, stop, tick),
            })
        };
        let limit = on_side(r.limit, false);
        let stop = on_side(r.stop, true);
        let trail_price = r.trail_price.map(|p| away_from(p, here, tick));
        let id = r.id.or(&Text::from("exit"));
        let mut replaced = Vec::new();
        for f in (0..self.pending.len()).rev() {
            let same = {
                let z = self.pending[f].borrow();
                z.category == Category::Exit
                    && z.id.is(&id)
                    && z.from_entry.or(&Text::from("")).is(&b)
                    && z.pending()
            };
            if same {
                replaced.push(self.pending.remove(f));
            }
        }
        let legs = [profit, limit, loss, stop, trail_price, r.trail_points];
        if legs.iter().all(Option::is_none) {
            return Ok(());
        }
        let qty = r.qty.map_or(0.0, |a| self.contracts(a.abs()));
        let mut x = Order::new(id.clone(), 0, qty, OrderKind::Market, self.now.idx);
        x.category = Category::Exit;
        x.qty_percent = r.qty_percent;
        x.from_entry = b.clone();
        x.profit = profit;
        x.loss = loss;
        x.limit = limit;
        x.stop = stop;
        x.trail_price = trail_price;
        x.trail_price_raw = r.trail_price;
        x.trail_points = r.trail_points;
        x.trail_offset = trail_offset;
        x.oca_name = r.oca_name.clone();
        if r.oca_name.truthy() {
            x.oca_type = Text::from(OCA_REDUCE);
        }
        x.comment = comment(&r.comment);
        x.comment_profit = comment(&r.comment_profit);
        x.comment_loss = comment(&r.comment_loss);
        x.comment_trailing = comment(&r.comment_trailing);
        x.placed_with_position = !self.trades.is_empty();
        x.placed_dir = self.side();
        let before = replaced.iter().find(|f| {
            let f = f.borrow();
            f.trails.is_some()
                && f.trail_price_raw == r.trail_price
                && f.trail_points == r.trail_points
        });
        if let Some(q) = before {
            x.trails = q.borrow().trails.clone();
        }
        if trail_offset.is_some() && (trail_price.is_some() || r.trail_points.is_some()) {
            for z in &self.trades {
                let z = z.borrow();
                if b.truthy() && !z.entry_id.is(&b) || x.trail(z.id).armed {
                    continue;
                }
                let ye = math_sign(z.size);
                let start = trail_start(&x, z.entry_price, ye, tick);
                if here.is_finite() && start.is_some_and(|we| ye * (here - we) >= 0.0) {
                    x.set_trail(
                        z.id,
                        Trail {
                            armed: true,
                            peak: here,
                        },
                    );
                }
            }
        }
        let key = (Text::from(written(&id)), Text::from(written(&b)));
        let at = self
            .exit_seqs
            .iter()
            .position(|(i, e)| i.is(&key.0) && e.is(&key.1));
        x.seq = Some(match at {
            Some(i) => i as u32 + 1,
            None => {
                self.exit_seqs.push(key);
                self.exit_seqs.len() as u32
            }
        });
        self.place(x);
        Ok(())
    }

    /// The exits with a price go: the position is closed at the market.
    fn cancel_exits(&mut self, of: &dyn Fn(&Order) -> bool) {
        for p in &self.pending {
            let mut p = p.borrow_mut();
            if p.category == Category::Exit && !p.closes_at_market() && of(&p) && p.pending() {
                p.status = Status::Cancelled;
            }
        }
        self.keep_pending();
    }

    fn close_order(&mut self, id: &str, from_entry: &str, r: &CloseCall, trades: Vec<u32>) {
        let mut h = Order::new(Text::from(id), 0, 0.0, OrderKind::Market, self.now.idx);
        h.category = Category::Exit;
        h.from_entry = Text::from(from_entry);
        h.comment = comment(&r.comment);
        h.immediately = r.immediately;
        h.trades = Some(trades);
        if let Some(qty) = r.qty {
            h.qty = self.contracts(qty.abs());
        }
        h.qty_percent = r.qty_percent;
        self.pending
            .push(std::rc::Rc::new(std::cell::RefCell::new(h)));
    }

    /// `strategy.close()` (`dQ`).
    pub fn close_id(&mut self, r: &CloseCall) -> Result<(), Stop> {
        if self.halted() {
            return Ok(());
        }
        let own = self.trades.iter().filter(|p| p.borrow().entry_id.is(&r.id));
        let trades: Vec<u32> = own.map(|p| p.borrow().id).collect();
        let Text::Str(id) = &r.id else { return Ok(()) };
        if trades.is_empty() {
            return Ok(());
        }
        let qty = r.qty.map(|q| self.contracts(q.abs()));
        if qty.is_none() {
            check_percent(r.qty_percent, false)?;
        }
        let partly =
            qty.is_some_and(|a| a > 0.0) || r.qty_percent.is_some_and(|o| o > 0.0 && o < 100.0);
        self.cancel_exits(&|p| !partly && p.from_entry.or(&Text::from("")).is(&r.id));
        self.close_order(&format!("Close entry(s) order {id}"), id, r, trades);
        Ok(())
    }

    /// `strategy.close_all()` (`gQ`).
    pub fn close_all(&mut self, r: &CloseCall) {
        if self.halted() || self.trades.is_empty() {
            return;
        }
        self.cancel_exits(&|_| true);
        let trades = self.trades.iter().map(|a| a.borrow().id).collect();
        self.close_order(CLOSE_POSITION, "", r, trades);
    }

    /// `strategy.cancel()` (`aV`): the pending orders of its group go too.
    pub fn cancel(&mut self, id: &Text) {
        if matches!(id, Text::Undef) {
            return;
        }
        let mut groups: Vec<Text> = Vec::new();
        for i in &self.pending {
            let i = i.borrow();
            if i.pending() && i.id.is(id) && i.oca_type.is_str(OCA_CANCEL) && i.oca_name.truthy() {
                groups.push(i.oca_name.clone());
            }
        }
        self.pending.retain(|i| {
            let i = i.borrow();
            let grouped = i.oca_type.is_str(OCA_CANCEL) && groups.iter().any(|g| g.is(&i.oca_name));
            !i.pending() || !i.id.is(id) && !grouped
        });
    }

    /// `strategy.cancel_all()`.
    pub fn cancel_all(&mut self) {
        self.pending.retain(|r| !r.borrow().pending());
    }

    /// `strategy.default_entry_qty()` (`wQ`).
    pub fn default_size(&self, price: f64) -> Result<f64, Stop> {
        if self.needs_rate() {
            return Err(Stop::Rate);
        }
        Ok(self.size(None, 1, price, false, true))
    }

    /// `strategy.convert_to_account()` (`AQ`) and, `back`,
    /// `strategy.convert_to_symbol()` (`kQ`).
    pub fn converted(&self, e: f64, back: bool) -> Result<f64, Stop> {
        if !self.market.taiwan {
            let n = self.market.currency.as_deref().filter(|c| !c.is_empty());
            return Ok(if n.is_some_and(|n| n != &*self.account) {
                f64::NAN
            } else {
                e
            });
        }
        if e == 0.0 && !back {
            return Ok(0.0);
        }
        if self.needs_rate() {
            return Err(Stop::Rate);
        }
        let rate = match self.foreign() {
            true => self.rate.unwrap_or(1.0),
            false => 1.0,
        };
        Ok(if back { e / rate } else { e * rate })
    }

    /// `n1`: what a trade cost.
    fn cost(&self, t: &Row, e: f64) -> f64 {
        let r = t.entry_commission.unwrap_or(if t.closed {
            t.commission / 2.0
        } else {
            t.commission
        });
        t.size.abs() * t.entry_price * t.exit_point_value.unwrap_or(e) + r
    }

    /// The mean return of some of the closed trades.
    fn mean_return(&self, of: &dyn Fn(f64) -> bool, count: f64) -> f64 {
        if count == 0.0 {
            return f64::NAN;
        }
        let r = self.point_value();
        let mut n = 0.0;
        for i in self.closed.iter().filter(|i| of(i.profit)) {
            let s = self.cost(i, r);
            if s != 0.0 {
                n += i.profit / s;
            }
        }
        n / count * 100.0
    }

    /// Whether a figure depends on the rate of the account's currency.
    fn rated(figure: Figure) -> bool {
        matches!(
            figure,
            Figure::OpenTrades
                | Figure::CapitalHeld
                | Figure::ClosedTrades
                | Figure::FirstIndex
                | Figure::AvgTradePercent
                | Figure::AvgWinningTradePercent
                | Figure::AvgLosingTradePercent
                | Figure::MarginLiquidationPrice
        )
    }

    /// The value of `strategy.<figure>`.
    pub fn figure(&self, figure: Figure) -> Result<f64, Stop> {
        if Self::rated(figure) && self.needs_rate() {
            return Err(Stop::Rate);
        }
        let capital = self.initial_capital;
        let of_capital = |x: f64| {
            if capital == 0.0 || capital.is_nan() {
                0.0
            } else {
                x / capital * 100.0
            }
        };
        let mean = |sum: f64, count: f64| match count == 0.0 {
            true => f64::NAN,
            false => significant(sum / count),
        };
        let closed = self.closed.len() as f64;
        Ok(match figure {
            Figure::PositionSize => self.position_size,
            Figure::PositionAvgPrice if self.position_size == 0.0 => f64::NAN,
            Figure::PositionAvgPrice => self.position_avg_price,
            Figure::Equity => self.equity,
            Figure::NetProfit => self.netprofit,
            Figure::NetProfitPercent => of_capital(self.netprofit),
            Figure::OpenProfit => self.openprofit,
            Figure::OpenProfitPercent => {
                let r = capital + self.netprofit;
                if r == 0.0 || r.is_nan() {
                    0.0
                } else {
                    self.openprofit / r * 100.0
                }
            }
            Figure::GrossProfit => self.grossprofit,
            Figure::GrossProfitPercent => of_capital(self.grossprofit),
            Figure::GrossLoss => self.grossloss,
            Figure::GrossLossPercent => of_capital(self.grossloss),
            Figure::WinTrades => self.wins,
            Figure::LossTrades => self.losses,
            Figure::EvenTrades => self.evens,
            Figure::AvgTrade => mean(self.netprofit, closed),
            Figure::AvgTradePercent => self.mean_return(&|_| true, closed),
            Figure::AvgWinningTrade => mean(self.wins_profit, self.wins),
            Figure::AvgWinningTradePercent => self.mean_return(&|p| p > 0.0, self.wins),
            Figure::AvgLosingTrade => mean(self.grossloss, self.losses),
            Figure::AvgLosingTradePercent => self.mean_return(&|p| p < 0.0, self.losses),
            Figure::MaxDrawdown => self.max_drawdown,
            Figure::MaxDrawdownPercent => self.max_drawdown_percent,
            Figure::MaxRunup => self.max_runup,
            Figure::MaxRunupPercent => self.max_runup_percent,
            Figure::MaxContractsHeldAll => self.max_held[0],
            Figure::MaxContractsHeldLong => self.max_held[1],
            Figure::MaxContractsHeldShort => self.max_held[2],
            Figure::InitialCapital => capital,
            Figure::MarginLiquidationPrice => self.liquidation_price(),
            Figure::OpenTrades => self.rows().len() as f64,
            Figure::CapitalHeld => self.capital_held(),
            Figure::ClosedTrades => closed,
            Figure::FirstIndex => self.closed.len().saturating_sub(TRADES_KEPT) as f64,
        })
    }

    /// `iQ`.
    fn liquidation_price(&self) -> f64 {
        let r = self.position_avg_price;
        if self.position_size == 0.0 || !r.is_finite() {
            return f64::NAN;
        }
        let n = math_sign(self.position_size);
        let i = self.margin_percent(n);
        if !(i > 0.0) || n == 1.0 && i == 100.0 {
            return f64::NAN;
        }
        let s = self.position_size.abs();
        let a = self.point_value();
        let o = (self.initial_capital + self.netprofit) / (a * s) - n * r;
        let l = i / 100.0 - n;
        let u = self.tick();
        let h = o / l / u;
        if n == 1.0 {
            (h + 1e-6).floor() * u
        } else {
            (h - 1e-6).ceil() * u
        }
    }

    fn capital_held(&self) -> f64 {
        let (c, u) = (self.config.margin_long, self.config.margin_short);
        let h = math_sign(self.position_size);
        let none = if h > 0.0 {
            !(c > 0.0)
        } else {
            (h < 0.0 || !(c > 0.0)) && !(u > 0.0)
        };
        if none {
            return f64::NAN;
        }
        let s = self.point_value();
        let mut p = 0.0;
        for d in &*self.rows() {
            p += d.size.abs() * d.entry_price * s;
        }
        p
    }

    /// `strategy.position_entry_name`.
    pub fn position_entry_name(&self) -> Text {
        self.position_entry_name.clone()
    }

    /// `strategy.closedtrades.<figure>(number)`.
    pub fn closed_figure(&self, figure: TradeFigure, number: f64) -> Result<ClosingFigure, Stop> {
        if self.needs_rate() {
            return Err(Stop::Rate);
        }
        let e = &self.closed;
        let first = e.len().saturating_sub(TRADES_KEPT) as f64;
        let c = if number.is_nan() { 0.0 } else { number };
        let known = c >= first && c < e.len() as f64 && c.fract() == 0.0;
        let trade = known.then(|| &e[c as usize]);
        let basis = |t: &Row| self.cost(t, self.point_value());
        Ok(match (figure, trade) {
            (TradeFigure::ProfitPercent, Some(t)) => ClosingFigure::Num({
                let u = basis(t);
                match t.exit_point_value {
                    // `oV`.
                    Some(_) if u == 0.0 || u.is_nan() => f64::NAN,
                    Some(n) => {
                        let r = t.size.abs();
                        let i = t.exit_price * r * n;
                        let s = t.entry_price * r * n;
                        let fee = t.entry_commission.unwrap_or(f64::NAN);
                        ((i - s) * math_sign(t.size) - t.exit_fee - fee) / u * 100.0
                    }
                    None if u != 0.0 => t.profit / u * 100.0,
                    None => f64::NAN,
                }
            }),
            (figure, trade) => Self::plain_figure(figure, trade, &basis),
        })
    }

    /// `strategy.opentrades.<figure>(number)`.
    pub fn open_figure(&self, figure: TradeFigure, number: f64) -> Result<ClosingFigure, Stop> {
        if self.needs_rate() {
            return Err(Stop::Rate);
        }
        let rows = self.rows();
        let d = if number.is_nan() { 0.0 } else { number };
        let known = d >= 0.0 && d < rows.len() as f64 && d.fract() == 0.0;
        let trade = known.then(|| &rows[d as usize]);
        let s = self.point_value();
        let basis = |t: &Row| t.size.abs() * t.entry_price * s + t.commission;
        let profit = |d: &Row| {
            let f = self.on_tick(self.close_price());
            if !f.is_finite() {
                return f64::NAN;
            }
            let gain = if math_sign(d.size) == 1.0 {
                f - d.entry_price
            } else {
                d.entry_price - f
            };
            gain * d.size.abs() * s - d.commission - self.fee_to_close(d, f)
        };
        Ok(match (figure, trade) {
            (TradeFigure::Profit, Some(t)) => ClosingFigure::Num(profit(t)),
            (TradeFigure::ProfitPercent, Some(t)) => ClosingFigure::Num({
                let (f, g) = (profit(t), basis(t));
                if f.is_finite() && g != 0.0 {
                    f / g * 100.0
                } else {
                    f64::NAN
                }
            }),
            (figure, trade) => Self::plain_figure(figure, trade, &basis),
        })
    }

    /// `a` of `bK`.
    fn fee_to_close(&self, p: &Row, price: f64) -> f64 {
        let value = self.config.fee_value;
        if value == 0.0 || value.is_nan() {
            return 0.0;
        }
        match self.config.fee {
            FeeKind::PerOrder => value,
            _ => self.fee(p.size, price),
        }
    }

    fn plain_figure(
        figure: TradeFigure,
        trade: Option<&Row>,
        basis: &dyn Fn(&Row) -> f64,
    ) -> ClosingFigure {
        let or_zero = |f: fn(&Row) -> f64| ClosingFigure::Num(trade.map_or(0.0, f));
        let or_na = |f: fn(&Row) -> f64| ClosingFigure::Num(trade.map_or(f64::NAN, f));
        let text = |text: Option<Text>| {
            ClosingFigure::Text(text.unwrap_or(Text::Undef).or(&Text::from("")))
        };
        let percent = |amount: fn(&Row) -> f64, own: fn(&Row) -> Option<f64>| {
            ClosingFigure::Num(match trade {
                Some(t) if amount(t) != 0.0 && !amount(t).is_nan() => {
                    own(t).unwrap_or_else(|| percent_of(amount(t), basis(t)))
                }
                _ => 0.0,
            })
        };
        match figure {
            TradeFigure::Profit | TradeFigure::ProfitPercent => or_zero(|t| t.profit),
            TradeFigure::Size => or_zero(|t| t.size),
            TradeFigure::Commission => or_zero(|t| t.commission),
            TradeFigure::EntryPrice => or_na(|t| t.entry_price),
            TradeFigure::EntryBar => or_na(|t| t.entry_bar as f64),
            TradeFigure::EntryTime => or_na(|t| t.entry_time),
            TradeFigure::ExitPrice => or_na(|t| t.exit_price),
            TradeFigure::ExitBar => or_na(|t| t.exit_bar as f64),
            TradeFigure::ExitTime => or_na(|t| t.exit_time),
            TradeFigure::EntryId => text(trade.map(|t| t.entry_id.clone())),
            TradeFigure::EntryComment => text(trade.map(|t| t.entry_comment.or(&t.entry_id))),
            TradeFigure::ExitId => text(trade.map(|t| t.exit_id.clone())),
            TradeFigure::ExitComment => text(trade.map(|t| t.exit_comment.or(&t.exit_id))),
            TradeFigure::MaxDrawdown => or_zero(|t| t.max_drawdown),
            TradeFigure::MaxRunup => or_zero(|t| t.max_runup),
            TradeFigure::MaxDrawdownPercent => percent(|t| t.max_drawdown, |t| t.drawdown_percent),
            TradeFigure::MaxRunupPercent => percent(|t| t.max_runup, |t| t.runup_percent),
        }
    }
}
