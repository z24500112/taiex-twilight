// SPDX-License-Identifier: AGPL-3.0-only

//! What the broker does with a bar ahead of the script and behind it
//! (`_executeIterations` of the bundle), and with the legs of a bar that is
//! taken apart (`calc_on_order_fills`, `use_bar_magnifier`).

use std::rc::Rc;

use pine_num::js::{math_max, math_min, math_sign};

use super::fills::Phase;
use super::price::path_of;
use super::risk::Look;
use super::{Broker, Candle, Met, Now, OpenFills, OrderRef};

/// One of the parts a bar is taken apart into (`_excSeg`).
fn leg(path: &[f64], f: usize) -> (Candle, (f64, f64)) {
    let to = path[f];
    let from = if f == 0 { to } else { path[f - 1] };
    let candle = Candle {
        open: from,
        high: math_max([from, to]),
        low: math_min([from, to]),
        close: to,
    };
    let segment = match f {
        0 => (0.0, 0.0),
        f => (f as f64 - 1.0, 1.0 / 3.0),
    };
    (candle, segment)
}

impl Broker {
    /// `_snapBarForBroker`: the bar on the symbol's ticks.
    fn on_ticks(&mut self) {
        if !self.market.mintick.is_some_and(|t| t > 0.0) {
            return;
        }
        let s = self.now.candle;
        let a = Candle {
            open: self.on_tick(s.open),
            high: self.on_tick(s.high),
            low: self.on_tick(s.low),
            close: self.on_tick(s.close),
        };
        if a != s {
            self.now.candle = a;
            self.raw = Some(s);
        }
    }

    /// `_restoreRawBar`.
    fn as_traded(&mut self) {
        if let Some(raw) = self.raw.take() {
            self.now.candle = raw;
        }
    }

    /// The bar to work on next; the script's calls on it see it as traded.
    pub fn next_bar(&mut self, now: Now) {
        self.now = now;
        self.rate = None;
        self.open_rows.take();
    }

    /// Ahead of the fills of a bar: `Lx`, `Rx`, `pE`.
    pub fn begin(&mut self) {
        self.on_ticks();
        self.begin_course();
        self.begin_day();
        self.rest_of_margin_call();
    }

    /// `stockProcessBrokerTick`: the fills at the prices of an update, from the one met
    /// first to the last. A new bar has its open alone. `None`: no price of the chart's
    /// moved, and none is met.
    pub fn update_fills(&mut self, met: Option<Met>) {
        self.on_ticks();
        let Some(met) = met else { return };
        let whole = self.now.candle;
        let from = match met {
            Met::Open => whole.open,
            Met::High => whole.high,
            Met::Low => whole.low,
            Met::Close => whole.close,
        };
        let to = if met == Met::Open { from } else { whole.close };
        self.now.candle = Candle {
            open: from,
            high: math_max([from, to]),
            low: math_min([from, to]),
            close: to,
        };
        self.price_met = true;
        self.begin_course();
        self.begin_day();
        self.rest_of_margin_call();
        self.fills();
        self.price_met = false;
        self.now.candle = whole;
    }

    /// How many orders were filled so far.
    pub fn filled_so_far(&self) -> u64 {
        self.fill_count
    }

    /// The bar on ticks, for the way through its finer bars.
    pub fn candle(&self) -> Candle {
        self.now.candle
    }

    /// `_exc.path = path`.
    pub fn take_path(&mut self, path: &[f64]) {
        if let Some(course) = self.course.as_mut() {
            course.path = path.to_vec();
        }
    }

    /// `L0`: the fills of a bar, or of a leg of one.
    pub fn fills(&mut self) {
        let idx = self.now.idx;
        self.open_fills = Some(OpenFills {
            bar: idx,
            start: self.position_size,
            buys: 0.0,
            sells: 0.0,
            real: Vec::new(),
        });
        if self.rules.day_loss.is_some() {
            self.begin_day_loss();
        }
        let price = match self.segment {
            Some((_, scale)) if scale > 0.0 => self.now.candle.open,
            _ => self.now.previous_close,
        };
        if price.is_finite() {
            self.placement = Some((idx, price, self.equity_at(price)));
        }
        self.open_order_cap();
        self.exits(Phase::Market, None);
        self.entries(false);
        self.flush_order_cap(f64::INFINITY);
        self.margin_call(Look::Open);
        let worst = self.worst_first() && !self.exits_first();
        if worst {
            self.day_loss_at_worst();
            self.margin_call(Look::Extreme);
        }
        self.exits(Phase::Intrabar, None);
        self.deferred();
        self.flush_order_cap(f64::INFINITY);
        self.margin_call(Look::Favorable);
        if !worst {
            self.day_loss_at_worst();
            self.margin_call(Look::Extreme);
        }
        self.settle_open_fills();
    }

    /// The end of a leg: a trade opened in it is as any other in the next.
    fn end_leg(&mut self) {
        self.segment = None;
        let idx = self.now.idx;
        for trade in &self.trades {
            let mut l = trade.borrow_mut();
            if l.within.is_some_and(|w| w.bar == idx) {
                l.within = None;
            }
        }
    }

    /// `stockProcessMagnifiedBar`: the fills along the way of the finer bars.
    pub fn magnified_fills(&mut self, path: &[f64]) {
        let whole = self.now.candle;
        for f in 0..path.len() {
            let (candle, segment) = leg(path, f);
            self.now.candle = candle;
            self.segment = Some(segment);
            self.fills();
            self.end_leg();
        }
        self.now.candle = whole;
    }

    /// The way of the bar in a calculation on fills.
    pub fn way(&self) -> Vec<f64> {
        path_of(&self.now.candle).to_vec()
    }

    /// A leg of `_processBarWithOrderFills`: whether an order was filled on it.
    /// The script that runs on the fill sees the bar as traded.
    pub fn fill_leg(&mut self, path: &[f64], f: usize) -> bool {
        let before = self.fill_count;
        let whole = self.now.candle;
        let (candle, segment) = leg(path, f);
        self.now.candle = candle;
        self.segment = Some(segment);
        self.fills();
        self.end_leg();
        self.now.candle = whole;
        self.fill_count != before
    }

    /// The script is calculated on a fill at `price`; what stands in the queue
    /// now is told from what it adds ([`Self::end_calculation`]).
    pub fn begin_calculation(&mut self, price: f64) -> (Candle, Vec<OrderRef>) {
        let whole = self.now.candle;
        self.now.candle = self.raw.unwrap_or(whole);
        self.fill_point = Some(price);
        self.open_rows.take();
        (whole, self.pending.clone())
    }

    /// The orders of that calculation count from the bar before, but those to be
    /// filled at once. Whether one was.
    pub fn end_calculation(
        &mut self,
        path: &[f64],
        f: usize,
        (whole, old): (Candle, Vec<OrderRef>),
    ) -> bool {
        self.fill_point = None;
        let idx = self.now.idx;
        let at_once =
            |k: &OrderRef| k.borrow().bar == idx && k.borrow().immediately && k.borrow().pending();
        let mut filled = false;
        if self.pending.iter().any(at_once) {
            let before = self.fill_count;
            self.segment = Some(leg(path, f).1);
            self.closing_orders(Some(path[f]));
            self.segment = None;
            filled = self.fill_count != before;
        }
        for k in &self.pending {
            if !old.iter().any(|o| Rc::ptr_eq(o, k)) {
                let mut k = k.borrow_mut();
                if k.bar == idx {
                    k.bar = idx - 1;
                }
            }
        }
        self.now.candle = whole;
        filled
    }

    /// `aK`: the bar's fills are done; the script comes next.
    pub fn end_fills(&mut self) {
        self.mark(self.now.candle.close);
        if self.course.as_ref().is_none_or(|c| c.bar != self.now.idx) {
            self.begin_course();
        }
        self.end_trades();
        self.end_equity();
        if let Some(course) = self.course.as_mut() {
            course.finished = true;
        }
        self.note_month();
        self.as_traded();
        self.open_rows.take();
    }

    /// Behind the script: a margin call at the close, the orders that fill
    /// there.
    pub fn close_bar(&mut self) {
        self.on_ticks();
        self.close_on_drawdown();
        if self.margin_rest.is_none() {
            self.margin_call(Look::Close);
        }
        self.close_on_drawdown();
        self.closing_orders(None);
        self.as_traded();
        self.open_rows.take();
    }

    pub(super) fn side(&self) -> i32 {
        math_sign(self.position_size) as i32
    }
}
