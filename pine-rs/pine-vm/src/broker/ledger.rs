// SPDX-License-Identifier: AGPL-3.0-only

//! Opening and closing trades, the money, and how far the price and the equity
//! went.

use std::cell::RefCell;
use std::rc::Rc;

use pine_num::js::{math_max, math_min, math_sign, to_precision};

use super::price::{fee_share, margin, path_of, percent_of, trade_precision};
use super::{
    first, sort, Booked, Broker, Course, EntryRef, Event, FeeKind, Holder, Lot, Marks, Order, Row,
    Text, Trade, TradeRef, CLOSE_POSITION, MARGIN_CALL,
};
use super::{Category, Reason, Status};

/// How far for and against, in money (`Mx`).
#[derive(Debug, Clone, Copy)]
struct Excursion {
    runup: f64,
    drawdown: f64,
}

/// A part of the ledger an exit closes (`JY`).
struct Slice {
    of: Option<EntryRef>,
    entry_id: Text,
    entry_comment: Text,
    qty: f64,
    entry_price: f64,
    entry_time: f64,
    entry_bar: i64,
    commission: f64,
}

/// `Mx`.
fn excursion(fav: Option<f64>, adv: Option<f64>, qty: f64, point: f64, fee: f64) -> Excursion {
    if !(qty > 0.0) {
        return Excursion {
            runup: 0.0,
            drawdown: 0.0,
        };
    }
    Excursion {
        runup: fav.map_or(0.0, |t| math_max([0.0, t * qty * point - fee])),
        drawdown: adv.map_or(0.0, |e| math_max([0.0, e * qty * point + fee])),
    }
}

/// The excursion's fields of a trade's row (`ex`).
struct Reached {
    runup: f64,
    drawdown: f64,
    percents: Option<(f64, f64)>,
}

impl Broker {
    /// `Jp`.
    fn excursion(&self, m: &Marks, qty: f64, point: f64, fee: f64) -> Excursion {
        let point = if self.foreign() { 1.0 } else { point };
        excursion(m.fav, m.adv, qty, point, fee)
    }

    /// `tm`: a fixed fee's or excursion's part, at ten significant digits.
    fn part_of_fixed(&self, entry: Option<&Booked>, qty: f64, amount: f64) -> f64 {
        let part = entry.is_some_and(|e| qty < e.initial_qty);
        if self.config.fee == FeeKind::PerOrder && part {
            to_precision(amount, 10)
        } else {
            amount
        }
    }

    /// `ex`.
    fn reached(
        &self,
        t: Excursion,
        entry: Option<&Booked>,
        qty: f64,
        marks: &Marks,
        point: f64,
    ) -> Reached {
        let foreign = self.foreign();
        let mut out = Reached {
            runup: self.part_of_fixed(entry, qty, t.runup),
            drawdown: self.part_of_fixed(entry, qty, t.drawdown),
            percents: None,
        };
        let Some(e) = entry else { return out };
        let unit = if foreign { 1.0 } else { point };
        if e.unit_fee.is_some_and(|f| f > 0.0)
            || foreign && self.config.fee == FeeKind::PerContract && e.initial_qty > 0.0
        {
            let fee = e.unit_fee.unwrap_or(e.initial_commission / e.initial_qty);
            let u = excursion(marks.fav, marks.adv, 1.0, unit, fee);
            out.runup = trade_precision(u.runup * qty);
            out.drawdown = trade_precision(u.drawdown * qty);
        }
        if self.config.fee == FeeKind::PerOrder && e.initial_qty > 0.0 {
            let fee = to_precision(e.initial_commission / e.initial_qty, 10);
            let basis = e.entry_price * point + fee;
            let u = excursion(marks.fav, marks.adv, 1.0, unit, fee);
            out.percents = Some((percent_of(u.runup, basis), percent_of(u.drawdown, basis)));
        }
        out
    }

    /// `kb`: size, price and fee of what is open.
    fn positions(&self) -> Vec<(f64, f64, f64, f64)> {
        if !self.ledger.is_empty() {
            let dir = match math_sign(self.position_size) {
                d if d == 0.0 || d.is_nan() => 1.0,
                d => d,
            };
            let row = |n: &EntryRef| {
                let n = n.borrow();
                (n.qty, n.entry_price, n.commission, dir)
            };
            return self.ledger.iter().map(row).collect();
        }
        let row = |n: &TradeRef| {
            let n = n.borrow();
            (n.size.abs(), n.entry_price, n.commission, math_sign(n.size))
        };
        self.trades.iter().map(row).collect()
    }

    /// `Dc`: the equity at a price.
    pub(super) fn equity_at(&self, price: f64) -> f64 {
        let n = self.point_value();
        let mut i = 0.0;
        for (qty, entry, _, dir) in self.positions() {
            let a = if dir == 1.0 {
                price - entry
            } else {
                entry - price
            };
            i += a * qty * n;
        }
        self.initial_capital + self.netprofit + i
    }

    /// `qY`: the margin of what is open.
    pub(super) fn margin_used(&self, price: f64) -> f64 {
        let n = self.point_value();
        let mut i = 0.0;
        for t in &self.trades {
            let size = t.borrow().size;
            let percent = self.margin_percent(math_sign(size));
            i += margin(size, price, percent, n);
        }
        i
    }

    /// `Xu`: what is open at a price.
    pub(super) fn mark(&mut self, price: f64) {
        let n = self.point_value();
        let mut i = 0.0;
        if self.position_size != 0.0 {
            i = (price - self.position_avg_price) * self.position_size * n;
        }
        self.openprofit = i;
        self.equity = self.initial_capital + self.netprofit + i;
    }

    /// `AS`: the balance from the sums of the trades and the fees of what is
    /// open, which leaves no remainder of many small sums behind.
    fn balance(&mut self, paid: f64) {
        let foreign = self.foreign();
        let free = self.config.fee_value == 0.0 || self.config.fee_value.is_nan();
        if foreign && free {
            self.netprofit = self.grossprofit - self.grossloss;
            return;
        }
        let kind = matches!(self.config.fee, FeeKind::Percent | FeeKind::PerOrder);
        if free || !foreign && !kind {
            return;
        }
        let fees = self.outstanding_fees.unwrap_or(0.0) + paid;
        self.outstanding_fees = Some(fees);
        self.grossloss = self.losses_loss + fees;
        self.netprofit = self.grossprofit - self.grossloss;
    }

    /// `vl`: where the way of the bar ends.
    pub(super) fn path_end(&self) -> f64 {
        let course = self.course.as_ref().filter(|c| c.bar == self.now.idx);
        course.map_or(3.0, |c| c.path.len() as f64 - 1.0)
    }

    /// `Za`: the next fills are at this place of the way.
    pub(super) fn go_to(&mut self, at: f64) {
        let at = match self.segment {
            Some((offset, scale)) => offset + at * scale,
            None => at,
        };
        self.flush_order_cap(at);
        self.path_at = Some(at);
    }

    /// `wb`: the price was here.
    fn see(&self, marks: &mut Marks, entry: f64, dir: f64, price: f64) {
        let point = if self.foreign() {
            self.point_value()
        } else {
            1.0
        };
        let i = dir * (price - entry) * point;
        if !marks.fav.is_some_and(|f| i <= f) {
            marks.fav = Some(i);
        }
        if !marks.adv.is_some_and(|a| -i <= a) {
            marks.adv = Some(-i);
        }
    }

    /// `Ix`: the corners of the way between two places.
    fn see_corners(&self, marks: &mut Marks, entry: f64, dir: f64, from: f64, to: (f64, bool)) {
        let Some(course) = &self.course else { return };
        for (o, &price) in course.path.iter().enumerate() {
            let o = o as f64;
            let within = if to.1 {
                o <= to.0 + 1e-9
            } else {
                o < to.0 - 1e-9
            };
            if o > from + 1e-9 && within {
                self.see(marks, entry, dir, price);
            }
        }
    }

    /// `hE`: a trade was opened here.
    fn begin_marks(&self, entry: f64, dir: f64) -> Marks {
        let n = self.path_at.unwrap_or(0.0);
        let mut marks = Marks {
            fav: None,
            adv: None,
            open_bar: Some(self.now.idx),
            open_at: Some(n),
            from: Some(n),
        };
        let course = self.course.as_ref().filter(|c| c.bar == self.now.idx);
        let vertex = self.on_vertex.unwrap_or(n == 0.0 || n == self.path_end());
        if let Some(path) = course.map(|c| &c.path).filter(|_| vertex) {
            if n.fract() == 0.0 && n >= 0.0 && (n as usize) < path.len() {
                self.see(&mut marks, entry, dir, path[n as usize]);
            }
        }
        marks
    }

    /// `tK`: how far the price went until a trade closes here.
    fn end_marks(&self, of: &Holder, dir: f64, price: f64, exit: &Text) -> Marks {
        let e = of.marks();
        let mut s = self.path_at.unwrap_or(self.path_end());
        let opened = e.open_bar == Some(self.now.idx);
        let open_at = e.open_at.unwrap_or(f64::NAN);
        if opened && open_at.is_finite() {
            s = math_max([s, open_at]);
        }
        if opened && (open_at - s).abs() < 1e-9 && !exit.is_str(CLOSE_POSITION) {
            return Marks::default();
        }
        let mut marks = Marks {
            fav: e.fav,
            adv: e.adv,
            ..Marks::default()
        };
        let entry = of.entry_price();
        if self.course.as_ref().is_some_and(|c| c.bar == self.now.idx) {
            self.see_corners(&mut marks, entry, dir, e.from.unwrap_or(-0.5), (s, false));
        }
        let old = self.foreign() && s == 0.0 && !opened && price == self.now.previous_close;
        if !old {
            self.see(&mut marks, entry, dir, price);
        }
        marks
    }

    /// `dT`: the equity's course on the bar gets an event.
    fn note(&mut self, mut event: Event) {
        let idx = self.now.idx;
        let Some(course) = self.course.as_mut().filter(|c| c.bar == idx) else {
            return;
        };
        if course.finished {
            let fee = event.add.as_ref().is_some_and(|a| a.fee > 0.0);
            let cash = fee.then_some(self.initial_capital + self.netprofit);
            self.before_course.push((event.price, cash));
            return;
        }
        let mut at = self.path_at.unwrap_or(0.0);
        if let Some((of, ..)) = &event.remove {
            let m = of.marks();
            if let Some(o) = m
                .open_at
                .filter(|o| m.open_bar == Some(idx) && o.is_finite())
            {
                at = math_max([at, o]);
            }
        }
        event.at = at;
        event.seq = course.events.len();
        course.events.push(event);
    }

    /// `Lx`: a new bar.
    pub(super) fn begin_course(&mut self) {
        let ledger = |n: &EntryRef| {
            let e = n.borrow();
            Lot {
                of: Holder::Entry(Rc::clone(n)),
                dir: e.dir,
                qty: e.qty,
                entry: e.entry_price,
                fee: e.commission,
            }
        };
        let trade = |n: &TradeRef| {
            let t = n.borrow();
            Lot {
                of: Holder::Trade(Rc::clone(n)),
                dir: math_sign(t.size),
                qty: t.size.abs(),
                entry: t.entry_price,
                fee: t.commission,
            }
        };
        let lots = match self.ledger.is_empty() {
            true => self.trades.iter().map(trade).collect(),
            false => self.ledger.iter().map(ledger).collect(),
        };
        self.course = Some(Course {
            bar: self.now.idx,
            path: path_of(&self.now.candle).to_vec(),
            events: Vec::new(),
            start_cash: self.netprofit,
            lots,
            before: std::mem::take(&mut self.before_course),
            finished: false,
        });
        self.path_at = None;
        self.segment = None;
        for t in &self.trades {
            t.borrow_mut().marks.from = Some(-0.5);
        }
        for e in &self.ledger {
            e.borrow_mut().marks.from = Some(-0.5);
        }
    }

    /// `lT`: how much was held.
    fn held(&mut self, change: f64, price: f64, counted: bool) {
        let open = self.now.candle.open;
        let slip = self.config.slippage;
        let slip = if slip.is_nan() { 0.0 } else { slip } * self.tick();
        let at_open = (price - open).abs() <= slip + 1e-9 * open.abs();
        let start = self.path_at == Some(0.0);
        let (idx, size) = (self.now.idx, self.position_size);
        if let Some(s) = self
            .open_fills
            .as_mut()
            .filter(|s| counted && s.bar == idx && start && at_open)
        {
            if change > 0.0 {
                s.buys += change;
            } else {
                s.sells += change;
            }
            s.real.push(size);
            return;
        }
        self.hold(size);
    }

    /// `K0`.
    fn hold(&mut self, size: f64) {
        for (kept, held) in self.max_held.iter_mut().zip([size.abs(), size, -size]) {
            if held > *kept {
                *kept = held;
            }
        }
    }

    /// `YY`: the fills at the open count as one buy and one sale.
    pub(super) fn settle_open_fills(&mut self) {
        let Some(e) = self.open_fills.take().filter(|e| !e.real.is_empty()) else {
            return;
        };
        let near = |x: f64| if x.abs() < 1e-9 { 0.0 } else { x };
        let r = e.start + e.buys;
        let n = e.start + e.buys + e.sells;
        let i = math_sign(near(r));
        if i == 0.0 || i == math_sign(e.start) || i == math_sign(near(n)) {
            self.hold(r);
            self.hold(near(n));
        } else {
            for s in e.real {
                self.hold(s);
            }
        }
    }

    /// `uE`: a trade is opened; `share`: this part of a reversing order.
    fn open_trade(&mut self, e: &Order, dir: f64, qty: f64, price: f64, share: Option<f64>) {
        let u = (self.trades.len() + self.closed.len()) as u32;
        let f = self.fee(qty, price);
        let g = match share.filter(|_| self.config.fee == FeeKind::PerOrder) {
            Some(o) => f * o,
            None => f,
        };
        let size = dir * qty;
        let time = self.now.open_time;
        let comment = e.comment.or(&e.id);
        let mut trade = Trade {
            id: u,
            entry_id: e.id.clone(),
            entry_comment: comment.clone(),
            entry_price: price,
            entry_bar: self.now.idx,
            entry_time: time,
            size,
            commission: g,
            max_drawdown: 0.0,
            max_runup: 0.0,
            open: true,
            order_bar: e.bar,
            opened: size.abs(),
            exits: Vec::new(),
            within: None,
            marks: Marks::default(),
        };
        let unit = match self.config.fee {
            FeeKind::Percent => Some(self.fee(1.0, price)),
            _ => None,
        };
        let mut entry = Booked {
            entry_id: e.id.clone(),
            entry_comment: comment,
            entry_price: price,
            entry_time: time,
            entry_bar: self.now.idx,
            qty,
            commission: g,
            trade: u,
            initial_qty: qty,
            initial_commission: g,
            unit_fee: unit,
            dir,
            partly_liquidated: false,
            marks: Marks::default(),
        };
        if g > 0.0 {
            self.netprofit -= g;
            self.grossloss += g;
            self.balance(g);
        }
        let x = self.path_at.unwrap_or(0.0);
        let idx = self.now.idx;
        if x > 0.0
            && !self
                .margin_from
                .is_some_and(|(bar, at)| bar == idx && at >= x)
        {
            self.margin_from = Some((idx, x));
        }
        trade.marks = self.begin_marks(price, dir);
        entry.marks = self.begin_marks(price, dir);
        let v = self.excursion(&trade.marks, qty, self.point_value(), g);
        trade.max_runup = v.runup;
        trade.max_drawdown = v.drawdown;
        let entry = Rc::new(RefCell::new(entry));
        self.trades.push(Rc::new(RefCell::new(trade)));
        self.first_entry_price.get_or_insert(price);
        self.ledger.push(Rc::clone(&entry));
        let cash_after = (self.config.fee == FeeKind::Percent && g != 0.0 && !g.is_nan())
            .then_some(self.netprofit);
        self.note(Event {
            at: 0.0,
            seq: 0,
            price,
            cash: -g,
            cash_after,
            add: Some(Lot {
                of: Holder::Entry(entry),
                dir,
                qty,
                entry: price,
                fee: g,
            }),
            remove: None,
        });
        let k = self.position_size;
        let sum = k + size;
        if k == 0.0 {
            self.position_size = sum;
            self.position_avg_price = price;
            self.position_entry_name = e.id.clone();
        } else if math_sign(k) == math_sign(sum) {
            let p = k.abs() * self.position_avg_price + qty * price;
            self.position_avg_price = p / sum.abs();
            self.position_size = sum;
        }
        self.held(size, price, true);
    }

    /// `ZY`: an order's fill opens a trade, or closes and reverses.
    pub(super) fn trade(&mut self, e: &Order, price: f64, time: f64) {
        let s = f64::from(e.direction);
        let a = self.position_size;
        let o = math_sign(a);
        if !(o == 1.0 && s == -1.0 || o == -1.0 && s == 1.0) {
            self.open_trade(e, s, e.qty, price, None);
            return;
        }
        let l = math_min([a.abs(), e.qty]);
        let c = e.qty - l;
        let why = Reason {
            id: e.id.clone(),
            comment: e.comment.clone(),
            forced: false,
            reversal: c > 0.0,
            share: Some(l / e.qty),
        };
        self.close(l, price, time, &why);
        if c > 0.0 {
            for h in &self.pending {
                let Ok(mut h) = h.try_borrow_mut() else {
                    continue;
                };
                if h.pending()
                    && h.category == Category::Exit
                    && !h.from_entry.truthy()
                    && h.placed_with_position
                    && f64::from(h.placed_dir) == o
                {
                    h.status = Status::Cancelled;
                }
            }
            self.open_trade(e, s, c, price, Some(c / e.qty));
        }
    }

    /// `JY`: what a close takes off the ledger.
    fn slices(&mut self, trade: &TradeRef, qty: f64) -> Vec<Slice> {
        let e = trade.borrow();
        let mut out = Vec::new();
        let mut i = qty;
        for entry in &self.ledger {
            if i <= 1e-9 {
                break;
            }
            let mut o = entry.borrow_mut();
            if self.config.any_entry && !o.entry_id.is(&e.entry_id) || o.qty <= 1e-9 {
                continue;
            }
            let l = math_min([o.qty, i]);
            let c = if o.qty > 0.0 {
                o.commission * (l / o.qty)
            } else {
                0.0
            };
            out.push(Slice {
                of: Some(Rc::clone(entry)),
                entry_id: o.entry_id.clone(),
                entry_comment: o.entry_comment.clone(),
                qty: l,
                entry_price: o.entry_price,
                entry_time: o.entry_time,
                entry_bar: o.entry_bar,
                commission: c,
            });
            o.qty -= l;
            o.commission -= c;
            i -= l;
        }
        self.ledger.retain(|o| o.borrow().qty > 1e-9);
        if i > 1e-9 {
            let o = e.size.abs();
            out.push(Slice {
                of: None,
                entry_id: e.entry_id.clone(),
                entry_comment: e.entry_comment.clone(),
                qty: i,
                entry_price: e.entry_price,
                entry_time: e.entry_time,
                entry_bar: e.entry_bar,
                commission: if o > 0.0 { e.commission * (i / o) } else { 0.0 },
            });
        }
        out
    }

    /// `L_`: a closed trade counts, or no more.
    fn count(&mut self, profit: f64, r: f64) {
        let n = profit;
        if n > 0.0 {
            self.grossprofit += r * n;
            self.wins += r;
            self.wins_profit += r * n;
        } else if n < 0.0 {
            self.grossloss += r * n.abs();
            self.losses += r;
            self.losses_loss += r * n.abs();
        } else {
            self.evens += r;
        }
    }

    /// `dV`: the entry's fee that a closed part reports.
    fn entry_fee(&self, slice: &Slice, why: &Reason, already: f64) -> f64 {
        let own = slice.commission;
        if self.config.fee == FeeKind::PerOrder {
            let entry = slice.of.as_ref().map(|e| e.borrow());
            return self.part_of_fixed(entry.as_deref(), slice.qty, own);
        }
        let Some(entry) = slice
            .of
            .as_ref()
            .filter(|_| self.config.fee == FeeKind::Percent)
        else {
            return own;
        };
        let mut i = entry.borrow_mut();
        if why.forced {
            if why.comment.is_str(MARGIN_CALL) {
                i.partly_liquidated = true;
            }
            return match i.unit_fee {
                None => own,
                Some(_) => trade_precision(i.initial_commission * slice.qty / i.initial_qty),
            };
        }
        if !i.partly_liquidated {
            return own;
        }
        let s = |a: f64| to_precision(i.initial_commission * a / i.initial_qty, 10);
        s(already + slice.qty) - s(already)
    }

    /// `Qa`: `qty` of what is open is closed, the trades in their order.
    pub(super) fn close(&mut self, qty: f64, price: f64, time: f64, why: &Reason) {
        let point = self.point_value();
        let mut left = qty;
        let mut released = 0.0;
        let first_event = self.course.as_ref().map_or(0, |c| c.events.len());
        let before = self.netprofit;
        let h = std::mem::take(&mut self.trades);
        let count = h.len();
        // The last row made here, and whose it is.
        let mut last: Option<Option<EntryRef>> = None;
        for trade in &h {
            if left <= 0.0 {
                self.trades.push(Rc::clone(trade));
                continue;
            }
            let (size, fee) = {
                let t = trade.borrow();
                (t.size, t.commission)
            };
            let y = size.abs();
            let x = math_min([y, left]);
            let b = math_sign(size);
            let whole = x >= y - 1e-9;
            if whole {
                trade.borrow_mut().open = false;
            }
            let v = if whole { y } else { x };
            let slices = {
                let fixed = self.config.fee == FeeKind::PerOrder;
                let p = match fixed {
                    true => fee_share(self.fee(qty, price), v, qty),
                    false => self.fee(v, price),
                };
                let c = if why.reversal && fixed {
                    p * why.share.unwrap_or(0.5)
                } else {
                    p
                };
                (c, self.slices(trade, v))
            };
            let (c, slices) = slices;
            for m in slices {
                let d = c * (m.qty / v);
                let gross = if b == 1.0 {
                    price - m.entry_price
                } else {
                    m.entry_price - price
                } * m.qty
                    * point;
                let of = match &m.of {
                    Some(e) => Holder::Entry(Rc::clone(e)),
                    None => Holder::Trade(Rc::clone(trade)),
                };
                let marks = self.end_marks(&of, b, price, &why.id);
                let g = self.excursion(&marks, m.qty, point, m.commission);
                self.note(Event {
                    at: 0.0,
                    seq: 0,
                    price,
                    cash: gross - d,
                    cash_after: None,
                    add: None,
                    remove: Some((of, m.qty, m.commission)),
                });
                let joins =
                    m.of.as_ref()
                        .is_some_and(|e| matches!(&last, Some(Some(kept)) if Rc::ptr_eq(kept, e)));
                let already = match joins {
                    true => self.closed.last().map_or(0.0, |r| r.size.abs()),
                    false => 0.0,
                };
                let ee = self.entry_fee(&m, why, already);
                released += ee;
                let entry_commission = match self.config.fee {
                    FeeKind::PerOrder => ee,
                    _ => m.commission,
                };
                let reached = {
                    let e = m.of.as_ref().map(|e| e.borrow());
                    self.reached(g, e.as_deref(), m.qty, &marks, point)
                };
                let row = Row {
                    id: (self.trades.len() + self.closed.len() + count) as u32,
                    entry_id: m.entry_id.clone(),
                    entry_comment: m.entry_comment.clone(),
                    entry_price: m.entry_price,
                    entry_bar: m.entry_bar,
                    entry_time: m.entry_time,
                    size: b * m.qty,
                    commission: ee + d,
                    exit_point_value: self.foreign().then_some(point),
                    exit_fee: d,
                    entry_commission: Some(entry_commission),
                    max_runup: reached.runup,
                    max_drawdown: reached.drawdown,
                    runup_percent: reached.percents.map(|p| p.0),
                    drawdown_percent: reached.percents.map(|p| p.1),
                    closed: true,
                    exit_price: price,
                    exit_bar: self.now.idx,
                    exit_time: time,
                    exit_id: why.id.clone(),
                    exit_comment: why.comment.clone(),
                    profit: gross - ee - d,
                };
                self.netprofit += gross - d;
                self.grossloss -= m.commission;
                if joins {
                    // Another part of the row just made.
                    let mut q = self.closed.pop().expect("a row");
                    self.count(q.profit, -1.0);
                    q.size += row.size;
                    q.commission += row.commission;
                    q.exit_fee += row.exit_fee;
                    q.profit += row.profit;
                    q.entry_commission = Some(q.entry_commission.unwrap_or(0.0) + m.commission);
                    let size = q.size.abs();
                    let y = self.excursion(&marks, size, point, q.entry_commission.unwrap_or(0.0));
                    let e = m.of.as_ref().map(|e| e.borrow());
                    let reached = self.reached(y, e.as_deref(), size, &marks, point);
                    drop(e);
                    q.max_runup = reached.runup;
                    q.max_drawdown = reached.drawdown;
                    if let Some((runup, drawdown)) = reached.percents {
                        q.runup_percent = Some(runup);
                        q.drawdown_percent = Some(drawdown);
                    }
                    self.count(q.profit, 1.0);
                    self.closed.push(q);
                    continue;
                }
                self.count(row.profit, 1.0);
                self.closed.push(row);
                last = Some(m.of.clone());
            }
            if whole {
                left -= x;
            } else {
                let mut t = trade.borrow_mut();
                t.size = b * (y - x);
                t.commission = fee - fee * (x / y);
                drop(t);
                self.trades.push(Rc::clone(trade));
                left = 0.0;
            }
        }
        self.balance(-released);
        // `lV`.
        let free = self.config.fee_value == 0.0 || self.config.fee_value.is_nan();
        if self.config.fee == FeeKind::Percent && !free {
            let cash = self.netprofit;
            if let Some(c) = self.course.as_mut() {
                if c.events.len() > first_event {
                    c.events.last_mut().expect("an event").cash_after = Some(cash);
                }
            }
        }
        let d = self.position_size;
        let f = math_sign(d) * qty;
        let mut g = d - f;
        if g.abs() < 1e-9 {
            g = 0.0;
        }
        self.position_size = g;
        self.held(g - d, price, !why.forced);
        if why.reversal {
            self.fill_pnl += self.netprofit - before;
        }
        if g == 0.0 {
            self.position_avg_price = f64::NAN;
            self.position_entry_name = Text::from("");
        } else if !self.trades.is_empty() {
            let (mut value, mut size) = (0.0, 0.0);
            for (qty, entry, ..) in self.positions() {
                value += qty * entry;
                size += qty;
            }
            self.position_avg_price = value / size;
            self.position_entry_name = match self.ledger.first() {
                Some(e) => e.borrow().entry_id.or(&self.trades[0].borrow().entry_id),
                None => self.trades[0].borrow().entry_id.clone(),
            };
        }
    }

    /// `wm`: a close of the trades of one entry, or of one trade.
    pub(super) fn close_entry(
        &mut self,
        entry: &Text,
        qty: f64,
        price: f64,
        time: f64,
        why: &Reason,
        trade: Option<u32>,
    ) {
        let of: Box<dyn Fn(&TradeRef) -> bool> = match trade {
            Some(id) => Box::new(move |t| t.borrow().id == id),
            None if !entry.truthy() => {
                self.close(qty, price, time, why);
                return;
            }
            None => {
                let entry = entry.clone();
                Box::new(move |t| t.borrow().entry_id.is(&entry))
            }
        };
        let order = self.trades.clone();
        let (own, rest): (Vec<TradeRef>, Vec<TradeRef>) =
            self.trades.iter().cloned().partition(|t| of(t));
        let size = match trade {
            Some(_) => match own.first() {
                Some(t) => t.borrow().size.abs(),
                None => return,
            },
            None => own.iter().fold(0.0, |f, t| f + t.borrow().size.abs()),
        };
        if trade.is_none() && size == 0.0 {
            return;
        }
        self.trades = own.into_iter().chain(rest).collect();
        self.close(math_min([qty, size]), price, time, why);
        let place = |t: &TradeRef| {
            let at = order.iter().position(|o| Rc::ptr_eq(o, t));
            at.map_or(f64::INFINITY, |i| i as f64)
        };
        sort(&mut self.trades, &|f, g| place(f) - place(g));
    }

    /// `rK`: the open trades at the end of a bar.
    pub(super) fn end_trades(&mut self) {
        let r = self.point_value();
        let idx = self.now.idx;
        let running = self
            .course
            .as_ref()
            .is_some_and(|c| c.bar == idx && !c.finished);
        let end = self.path_end();
        for trade in &self.trades {
            let mut s = trade.borrow_mut();
            let mut marks = s.marks;
            if running {
                let from = marks.from.unwrap_or(-0.5);
                let dir = math_sign(s.size);
                self.see_corners(&mut marks, s.entry_price, dir, from, (end, true));
            }
            marks.from = Some(end);
            s.marks = marks;
            let o = self.excursion(&marks, s.size.abs(), r, s.commission);
            s.max_runup = o.runup;
            s.max_drawdown = o.drawdown;
        }
        for entry in &self.ledger {
            let mut s = entry.borrow_mut();
            let mut marks = s.marks;
            if running {
                let from = marks.from.unwrap_or(-0.5);
                self.see_corners(&mut marks, s.entry_price, s.dir, from, (end, true));
            }
            marks.from = Some(end);
            s.marks = marks;
        }
    }

    /// `nK`: the highest and the lowest equity of a bar, fill by fill.
    pub(super) fn end_equity(&mut self) {
        let idx = self.now.idx;
        let Some(r) = self.course.take() else { return };
        if r.bar == idx && !r.finished {
            self.replay(&r);
        }
        self.course = Some(r);
    }

    fn replay(&mut self, r: &Course) {
        let n = self.point_value();
        let capital = self.initial_capital;
        let mut lots = r.lots.clone();
        let mut a = r.start_cash;
        let ordered = r.events.windows(2).all(|w| w[1].at >= w[0].at);
        for (price, cash) in &r.before {
            self.observe(&lots, a, *price, *cash, n);
        }
        // The corners of the way, each behind the fills at it.
        let corner = |(at, &price): (usize, &f64)| (at as f64, price, None);
        let mut points: Vec<(f64, f64, Option<&Event>)> =
            r.path.iter().enumerate().map(corner).collect();
        points.extend(r.events.iter().map(|e| (e.at, e.price, Some(e))));
        sort(&mut points, &|h, p| {
            let vertex = |x: &Option<&Event>| f64::from(u8::from(x.is_none()));
            let seq = |x: &Option<&Event>| x.map_or(-1.0, |e| e.seq as f64);
            first(&[
                h.0 - p.0,
                vertex(&h.2) - vertex(&p.2),
                seq(&h.2) - seq(&p.2),
            ])
        });
        for (_, price, event) in points {
            let mut cash = None;
            if let Some(h) = event {
                if let Some(add) = &h.add {
                    match lots.iter_mut().find(|l| l.of.is(&add.of)) {
                        Some(p) => {
                            p.entry = (p.entry * p.qty + add.entry * add.qty) / (p.qty + add.qty);
                            p.qty += add.qty;
                            p.fee += add.fee;
                        }
                        None => lots.push(add.clone()),
                    }
                }
                if let Some((of, qty, fee)) = &h.remove {
                    if let Some(i) = lots.iter().position(|l| l.of.is(of)) {
                        lots[i].qty -= qty;
                        lots[i].fee -= fee;
                        if lots[i].qty <= 1e-12 {
                            lots.remove(i);
                        }
                    }
                }
                a = match h.cash_after.filter(|_| ordered) {
                    Some(after) => after,
                    None => a + h.cash,
                };
                if h.add.as_ref().is_some_and(|l| l.fee > 0.0) {
                    cash = Some(capital + a);
                }
            }
            self.observe(&lots, a, price, cash, n);
        }
    }

    /// `l` of `nK`: the equity at a price; `cash`: what an entry's fee left.
    fn observe(&mut self, lots: &[Lot], a: f64, price: f64, cash: Option<f64>, n: f64) {
        let capital = self.initial_capital;
        let (mut d, mut f) = (0.0, 0.0);
        for l in lots {
            d += (price - l.entry) * l.dir * l.qty * n;
            f += l.fee;
        }
        let g = capital + a + d;
        let whole = capital + (a + f);
        self.equity_peak = math_max([self.equity_peak, math_min([whole, g + f])]);
        self.equity_trough = math_min([self.equity_trough, math_max([capital + a, g])]);
        let y = cash.map_or(g, |p| math_min([g, p]));
        let x = self.equity_peak - y;
        let b = g - self.equity_trough;
        if x > self.max_drawdown {
            self.max_drawdown = x;
        }
        if b > self.max_runup {
            self.max_runup = b;
        }
        if self.equity_peak > 0.0 {
            let percent = x / self.equity_peak * 100.0;
            self.max_drawdown_percent = math_max([self.max_drawdown_percent, percent]);
        }
        if g > 0.0 {
            self.max_runup_percent = math_max([self.max_runup_percent, b / g * 100.0]);
        }
    }

    /// `pT`: the open trades as the script and the reports see them.
    pub fn rows(&self) -> Rc<Vec<Row>> {
        if let Some(rows) = &*self.open_rows.borrow() {
            return Rc::clone(rows);
        }
        let n = self.point_value();
        let row = |id: u32| Row {
            id,
            entry_id: Text::Undef,
            entry_comment: Text::Undef,
            entry_price: f64::NAN,
            entry_bar: 0,
            entry_time: f64::NAN,
            size: 0.0,
            commission: 0.0,
            exit_point_value: None,
            exit_fee: 0.0,
            entry_commission: None,
            max_runup: 0.0,
            max_drawdown: 0.0,
            runup_percent: None,
            drawdown_percent: None,
            closed: false,
            exit_price: f64::NAN,
            exit_bar: 0,
            exit_time: f64::NAN,
            exit_id: Text::Undef,
            exit_comment: Text::Undef,
            profit: f64::NAN,
        };
        let entry = |s: &EntryRef| {
            let s = s.borrow();
            let o = self.excursion(&s.marks, s.qty, n, s.commission);
            let reached = self.reached(o, Some(&s), s.qty, &s.marks, n);
            // `pV`.
            let part = self.config.fee == FeeKind::Percent && s.qty < s.initial_qty;
            Row {
                entry_id: s.entry_id.clone(),
                entry_comment: s.entry_comment.clone(),
                entry_price: s.entry_price,
                entry_bar: s.entry_bar,
                entry_time: s.entry_time,
                size: s.dir * s.qty,
                commission: match part {
                    true => trade_precision(s.initial_commission * s.qty / s.initial_qty),
                    false => self.part_of_fixed(Some(&s), s.qty, s.commission),
                },
                max_runup: reached.runup,
                max_drawdown: reached.drawdown,
                runup_percent: reached.percents.map(|p| p.0),
                drawdown_percent: reached.percents.map(|p| p.1),
                ..row(s.trade)
            }
        };
        let trade = |t: &TradeRef| {
            let t = t.borrow();
            Row {
                entry_id: t.entry_id.clone(),
                entry_comment: t.entry_comment.clone(),
                entry_price: t.entry_price,
                entry_bar: t.entry_bar,
                entry_time: t.entry_time,
                size: t.size,
                commission: t.commission,
                max_runup: t.max_runup,
                max_drawdown: t.max_drawdown,
                ..row(t.id)
            }
        };
        let rows: Rc<Vec<Row>> = Rc::new(match self.ledger.is_empty() {
            true => self.trades.iter().map(trade).collect(),
            false => self.ledger.iter().map(entry).collect(),
        });
        *self.open_rows.borrow_mut() = Some(Rc::clone(&rows));
        rows
    }
}
