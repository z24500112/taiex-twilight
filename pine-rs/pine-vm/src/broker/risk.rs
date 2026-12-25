// SPDX-License-Identifier: AGPL-3.0-only

//! `strategy.risk.*` and margin calls.

use std::rc::Rc;

use pine_num::js::{math_max, math_min, math_sign, to_fixed};

use super::fills::Phase;
use super::price::{high_first, margin, path_of};
use super::{
    Broker, Category, Day, MarginRest, Order, OrderKind, Reason, Risk, RiskLimit, Status, Text,
    CLOSE_POSITION, MARGIN_CALL, RISK_DRAWDOWN, RISK_INTRADAY, RISK_LOSS_DAYS, RISK_ORDERS,
};
use crate::calendar::{fields, named, DateField, Zone};

/// Where on a bar a margin call is looked for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Look {
    Open,
    Favorable,
    Extreme,
    Close,
}

impl Broker {
    /// `Oc`: no order of this bar is taken.
    pub(super) fn risk_blocks(&self, bar: i64, accepted: bool) -> bool {
        let Some(n) = self.risk.as_ref().filter(|_| !accepted) else {
            return false;
        };
        n.halted_from.is_some_and(|h| bar >= h)
            || n.block_from
                .is_some_and(|b| bar >= b && n.block_to.is_none_or(|to| bar <= to))
    }

    /// `ah`.
    fn risk_state(&mut self) -> &mut Risk {
        let capital = self.initial_capital;
        self.risk.get_or_insert(Risk {
            day: None,
            day_start_bar: None,
            day_start_equity: capital,
            day_max_equity: capital,
            day_fills: 0.0,
            previous_day_equity: capital,
            loss_days: 0.0,
            realized_peak: capital,
            halted_from: None,
            block_from: None,
            block_to: None,
            blocked_day: None,
            closing_out: false,
            drawdown_at_close: None,
            next_open: None,
            at_point: None,
        })
    }

    /// `QY`: the day of the bar, by its opening in the exchange's time zone.
    fn day(&self) -> Day {
        let (e, r) = (self.now.open_time, self.now.close_time);
        if r.is_finite() && r - e >= 86_399_000.0 {
            return Day::At(e);
        }
        // A name `Intl` does not know is UTC.
        let zone = match named(self.market.timezone.as_deref().unwrap_or("")) {
            Zone::Unknown => Zone::Fixed(0.0),
            zone => zone,
        };
        match fields(e, zone) {
            Some(f) => Day::Date(
                f.field(DateField::Year),
                f.field(DateField::Month),
                f.field(DateField::DayOfMonth),
            ),
            None => Day::At(e),
        }
    }

    /// `wS`: the orders of this bar stay.
    fn keep_accepted(&self) {
        for e in &self.pending {
            let mut e = e.borrow_mut();
            if e.bar == self.now.idx && e.status == Status::Pending {
                e.accepted = true;
            }
        }
    }

    /// `$2`: no more orders on this day.
    fn block_day(&mut self) {
        let idx = self.now.idx;
        let state = self.risk_state();
        if state.blocked_day == state.day {
            return;
        }
        state.blocked_day = state.day;
        state.block_from = Some(idx);
        state.block_to = None;
        self.keep_accepted();
    }

    /// `tx`: the order that filled the day's number closes the position once the
    /// price goes on.
    pub(super) fn flush_order_cap(&mut self, next: f64) {
        let Some(n) = self.risk.as_ref().and_then(|r| r.at_point) else {
            return;
        };
        if next <= n.0 + 1e-9 {
            return;
        }
        self.risk_state().at_point = None;
        self.path_at = Some(n.0);
        self.close_out(RISK_ORDERS, n.1, true);
    }

    /// `mV`: the same where that order filled at the end of the bar before.
    pub(super) fn open_order_cap(&mut self) {
        let idx = self.now.idx;
        if self.risk.as_ref().and_then(|r| r.next_open) != Some(idx) {
            return;
        }
        self.risk_state().next_open = None;
        if self.position_size == 0.0 || self.position_size.is_nan() {
            return;
        }
        self.go_to(0.0);
        let why = Reason {
            id: Text::from(RISK_ORDERS),
            comment: Text::from(RISK_ORDERS),
            forced: true,
            ..Reason::default()
        };
        let (open, time) = (self.now.candle.open, self.now.open_time);
        self.close(self.position_size.abs(), open, time, &why);
        let limit = self.rules.day_orders.unwrap_or(f64::NAN);
        let state = self.risk_state();
        state.day_fills += 1.0;
        if state.day_fills >= limit {
            self.block_day();
        }
    }

    /// `o1`: a rule closes the position, for the day or for good.
    fn close_out(&mut self, id: &str, price: f64, day: bool) {
        let time = self.now.open_time;
        if self.path_at == Some(0.0) && !self.risk_state().closing_out {
            self.risk_state().closing_out = true;
            self.exits(Phase::Market, None);
            self.risk_state().closing_out = false;
            self.go_to(0.0);
        }
        if !self.trades.is_empty() && self.position_size != 0.0 {
            let why = Reason {
                id: Text::from(id),
                comment: Text::from(id),
                forced: true,
                ..Reason::default()
            };
            self.close(self.position_size.abs(), price, time, &why);
        }
        if day {
            self.block_day();
        } else {
            self.keep_accepted();
            let idx = self.now.idx;
            self.risk_state().halted_from = Some(idx);
        }
    }

    /// `Rx`: a new day.
    pub(super) fn begin_day(&mut self) {
        if self.rules.is_empty() {
            return;
        }
        let i = self.day();
        let idx = self.now.idx;
        let equity = self.equity;
        let limit = self.rules.loss_days;
        let state = self.risk_state();
        if state.day == Some(i) {
            return;
        }
        if state.block_from.is_some() && state.block_to.is_none() {
            state.block_to = Some(idx - 1);
        }
        if state.day.is_some() {
            if let Some(count) = limit.filter(|_| state.halted_from.is_none()) {
                state.loss_days = if equity < state.previous_day_equity - 1e-9 {
                    state.loss_days + 1.0
                } else {
                    0.0
                };
                if state.loss_days >= count {
                    state.halted_from = Some(idx);
                    let size = self.position_size;
                    if size != 0.0 {
                        let mut o = Order::new(
                            Text::from(RISK_LOSS_DAYS),
                            -math_sign(size) as i32,
                            size.abs(),
                            OrderKind::Market,
                            idx - 1,
                        );
                        o.comment = Text::from(RISK_LOSS_DAYS);
                        o.risk = true;
                        self.pending.push(Rc::new(std::cell::RefCell::new(o)));
                    }
                }
            }
            self.risk_state().previous_day_equity = equity;
        }
        let state = self.risk_state();
        state.day = Some(i);
        state.day_start_equity = equity;
        state.day_max_equity = equity;
        state.day_fills = 0.0;
        state.day_start_bar = Some(idx);
    }

    /// `uT`: at the open of a day its loss counts from the equity there.
    pub(super) fn begin_day_loss(&mut self) -> bool {
        let idx = self.now.idx;
        let starts = self
            .risk
            .as_ref()
            .is_some_and(|e| e.day_start_bar == Some(idx));
        if !starts || !self.path_at.is_none_or(|at| at == 0.0) {
            return false;
        }
        if self.segment.is_some_and(|(_, scale)| scale > 0.0) {
            return false;
        }
        let equity = self.equity_at(self.now.candle.open);
        let state = self.risk_state();
        state.day_start_equity = equity;
        state.day_max_equity = equity;
        true
    }

    fn passed(limit: RiskLimit, loss: f64, peak: f64) -> bool {
        if limit.percent {
            100.0 * loss / peak >= limit.value - 1e-12
        } else {
            loss >= limit.value - 1e-9
        }
    }

    /// `Tc`: an order was filled.
    pub(super) fn after_fill(&mut self, price: f64) {
        self.fill_count += 1;
        let n = std::mem::take(&mut self.fill_pnl);
        if self.rules.is_empty() {
            return;
        }
        if self.risk_state().day.is_none() {
            self.begin_day();
        }
        let idx = self.now.idx;
        let a = self.initial_capital + self.netprofit;
        let (drawdown, day_orders) = (self.rules.drawdown, self.rules.day_orders);
        let state = self.risk_state();
        if state.halted_from.is_some() || state.closing_out {
            return;
        }
        state.day_fills += 1.0;
        state.realized_peak = math_max([state.realized_peak, a]);
        if let Some(limit) = drawdown {
            if Self::passed(limit, state.realized_peak - a, state.realized_peak) {
                self.close_out(RISK_DRAWDOWN, price, false);
                return;
            }
        }
        if let Some(count) = day_orders {
            if state.day_fills >= count && state.blocked_day != state.day {
                self.block_day();
                let at = self.path_at.unwrap_or(0.0);
                let last = at >= self.path_end();
                let state = self.risk_state();
                if last {
                    state.next_open = Some(idx + 1);
                } else {
                    state.at_point = Some((at, price));
                }
                return;
            }
        }
        if self.rules.day_loss.is_some() && !self.begin_day_loss() {
            self.day_loss(price, n);
        }
    }

    /// `hT`: the day's loss at a price.
    fn day_loss(&mut self, price: f64, open: f64) {
        let Some(limit) = self.rules.day_loss else {
            return;
        };
        let state = self.risk_state();
        if state.blocked_day == state.day {
            return;
        }
        let a = if self.position_size != 0.0 {
            self.equity_at(price)
        } else {
            self.initial_capital + self.netprofit
        };
        let state = self.risk_state();
        state.day_max_equity = math_max([state.day_max_equity, a]);
        let o = state.day_start_equity - (a - open);
        let c = if limit.percent {
            limit.value / 100.0 * state.day_max_equity
        } else {
            limit.value
        };
        if o >= c - 1e-9 {
            self.close_out(RISK_INTRADAY, price, true);
        }
    }

    /// `XY`: a margin call may bring the drawdown to its limit; the position is
    /// closed at the bar's close.
    fn margin_drawdown(&mut self, price: f64) {
        let Some(limit) = self.rules.drawdown else {
            return;
        };
        if self.risk_state().halted_from.is_some() {
            return;
        }
        let equity = self.equity_at(price);
        let idx = self.now.idx;
        let state = self.risk_state();
        if Self::passed(limit, state.realized_peak - equity, state.realized_peak) {
            state.drawdown_at_close = Some(idx);
        }
    }

    /// `lE`.
    pub(super) fn close_on_drawdown(&mut self) {
        let idx = self.now.idx;
        let Some(e) = self
            .risk
            .as_mut()
            .filter(|e| e.drawdown_at_close == Some(idx))
        else {
            return;
        };
        e.drawdown_at_close = None;
        self.go_to(3.0);
        self.close_out(RISK_DRAWDOWN, self.now.candle.close, false);
    }

    /// `cE`: the day's loss at the bar's worst price.
    pub(super) fn day_loss_at_worst(&mut self) {
        if self.rules.day_loss.is_none() || self.position_size == 0.0 {
            return;
        }
        let idx = self.now.idx;
        if self.risk_state().halted_from.is_some_and(|h| h <= idx) {
            return;
        }
        let long = math_sign(self.position_size) == 1.0;
        let c = self.now.candle;
        let (best, worst) = if long {
            (c.high, c.low)
        } else {
            (c.low, c.high)
        };
        let equity = self.equity_at(best);
        let state = self.risk_state();
        state.day_max_equity = math_max([state.day_max_equity, equity]);
        let at = if path_of(&c)[1] == worst { 1.0 } else { 2.0 };
        self.go_to(at);
        self.day_loss(worst, 0.0);
    }

    /// `pE`: what a margin call left for the close.
    pub(super) fn rest_of_margin_call(&mut self) {
        let Some(r) = self.margin_rest.take() else {
            return;
        };
        if self.trades.is_empty() || math_sign(self.position_size) != r.dir {
            return;
        }
        self.go_to(-1.0);
        let qty = math_min([r.qty, self.position_size.abs()]);
        let price = self.slipped(-r.dir, r.price);
        self.close(qty, price, r.time, &margin_call());
        if self.position_size.abs() > 1e-9 {
            for n in &self.pending {
                let mut n = n.borrow_mut();
                if n.status == Status::Pending
                    && n.category != Category::Exit
                    && !n.reversal
                    && f64::from(n.direction) == r.dir
                {
                    n.status = Status::Cancelled;
                }
            }
            self.keep_pending();
        }
    }

    /// `sK`: the bar goes against the position first.
    pub(super) fn worst_first(&self) -> bool {
        let r = math_sign(self.position_size);
        if r == 0.0 {
            return false;
        }
        let c = self.now.candle;
        let a = high_first(c.open, c.high, c.low);
        if r == 1.0 {
            !a
        } else {
            a
        }
    }

    /// `qp`: a margin call where the equity does not cover the margin.
    pub(super) fn margin_call(&mut self, look: Look) {
        if self.trades.is_empty() {
            return;
        }
        let n = math_sign(self.position_size);
        if n == 0.0 {
            return;
        }
        let i = self.margin_percent(n);
        if !(i > 0.0) || self.risk.as_ref().is_some_and(|r| r.halted_from.is_some()) {
            return;
        }
        let c = self.now.candle;
        let idx = self.now.idx;
        let u = self.point_value();
        let h = match look {
            Look::Open => c.open,
            Look::Close => c.close,
            _ if (look == Look::Favorable) == (n == 1.0) => c.high,
            _ => c.low,
        };
        let p = match look {
            Look::Open => 0.0,
            Look::Close => 3.0,
            _ if path_of(&c)[1] == h => 1.0,
            _ => 2.0,
        };
        if let Some((_, from)) = self.margin_from.filter(|(bar, _)| *bar == idx) {
            let at = self.segment.map_or(p, |(offset, scale)| offset + p * scale);
            if at < from - 1e-9 {
                return;
            }
        }
        let g = self.position_size.abs();
        let equity = self.equity_at(h);
        let y = margin(g, h, i, u);
        if !(equity < y) {
            return;
        }
        let x = y - equity;
        let b = i / 100.0;
        let a = self.contracts(x / (h * u * b));
        let v = if a > 0.0 {
            math_min([g, to_fixed(4.0 * a, 10)])
        } else {
            math_min([g, 1.0])
        };
        let k = self.trades.clone();
        let (first_size, first_price) = {
            let e = k[0].borrow();
            (e.size.abs(), e.entry_price)
        };
        self.go_to(p);
        let time = self.now.open_time;
        let price = self.slipped(-n, h);
        self.close(v, price, time, &margin_call());
        self.margin_drawdown(h);
        if look == Look::Extreme && v >= first_size - 1e-9 && self.position_size.abs() > 1e-9 {
            let m = margin(first_size, h, i, u);
            let d = first_size * (h - first_price) * n * u;
            let rest = x - m + d;
            if rest > 0.0 {
                let whole = |x: f64| (x * 1e6).trunc() / 1e6;
                let g = whole(rest / (h * u * b));
                let qty = math_min([self.position_size.abs(), 4.0 * g]);
                if qty > 1e-9 {
                    self.margin_rest = Some(MarginRest {
                        qty,
                        price: c.close,
                        time,
                        dir: n,
                    });
                }
            }
        }
        let open = k.iter().find(|m| m.borrow().open);
        self.exit_lock = Some((idx, open.map(|m| m.borrow().id)));
    }
}

fn margin_call() -> Reason {
    Reason {
        id: Text::from(CLOSE_POSITION),
        comment: Text::from(MARGIN_CALL),
        forced: true,
        ..Reason::default()
    }
}
