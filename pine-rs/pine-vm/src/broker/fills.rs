// SPDX-License-Identifier: AGPL-3.0-only

//! Which orders fill on a bar, at what price and in what order.

use std::cell::RefCell;
use std::rc::Rc;

use pine_num::js::{math_max, math_min, math_sign};

use super::price::{
    at_close, bracket, high_first, limit_reached, margin, path_of, reached, stop_limit,
    stop_reached, trail, trail_start, verified_limit, Following, Point, StopLimit,
};
use super::{
    first, sort, Broker, Category, Order, OrderKind, OrderRef, Reason, Status, Text, TradeRef,
    Within, OCA_CANCEL, OCA_REDUCE,
};

const INFINITY: f64 = f64::INFINITY;

/// An exit's leg that the way of a bar meets (`aT`).
struct Meeting {
    at: f64,
    level: f64,
    order: OrderRef,
    trade: TradeRef,
}

/// How an exit was reached.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Leg {
    Profit,
    Loss,
    Trailing,
}

/// A part of an exit that fills (`S`, `M`, `ee` of `Em`).
#[derive(Debug, Clone)]
struct Take {
    qty: f64,
    price: f64,
    leg: Leg,
    trade: u32,
    at: Option<f64>,
}

/// What `Em` looks at.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Phase {
    /// The closes at the market, at the open.
    Market,
    Intrabar,
}

/// `Y0`.
fn in_group(o: &Order) -> bool {
    o.kind != OrderKind::Market
        && o.oca_name.truthy()
        && (o.oca_type.is_str(OCA_CANCEL) || o.oca_type.is_str(OCA_REDUCE))
}

/// `VY`: where an order's level is first reached.
fn place_of(o: &Order, price: Option<f64>, path: &[f64; 4]) -> Option<f64> {
    let limit = match o.kind {
        OrderKind::Market => return Some(0.0),
        OrderKind::Limit => true,
        _ => false,
    };
    let level = if limit { o.limit } else { o.stop }?;
    let up = if limit {
        o.direction == -1
    } else {
        o.direction == 1
    };
    reached(path, price.unwrap_or(level), up)
}

/// `d` and `p` of `oT`: where on a bar's way the orders fill.
struct Places {
    path: [f64; 4],
    slack: f64,
    idx: i64,
    /// Of each stop-limit order, worked out once: before a fill on the bar
    /// triggers it.
    plans: RefCell<Vec<(*const Order, Option<StopLimit>)>>,
}

impl Places {
    fn plan(&self, o: &Order) -> Option<StopLimit> {
        let mut plans = self.plans.borrow_mut();
        let key = std::ptr::from_ref(o);
        if let Some((_, p)) = plans.iter().find(|(k, _)| *k == key) {
            return *p;
        }
        let p = stop_limit(o, &self.path, self.slack);
        plans.push((key, p));
        p
    }

    fn of(&self, o: &Order, price: Option<f64>) -> Option<f64> {
        if o.kind != OrderKind::StopLimit {
            return place_of(o, price, &self.path);
        }
        let deferred = o.deferred_at.filter(|_| o.deferred_bar == Some(self.idx));
        deferred.or_else(|| self.plan(o)?.fill.map(|f| f.at))
    }
}

/// `iK`: the leg of an exit that a trade opened within the bar meets on the
/// rest of it. `None`: its entry is not on the way; `Some(None)`: no leg.
fn after_entry(
    entry: &Within,
    profit: Option<f64>,
    loss: Option<f64>,
    long: bool,
    path: &[f64; 4],
    slack: f64,
) -> Option<Option<(Leg, f64)>> {
    let down = entry.limit == (entry.dir == 1);
    let p = entry.level;
    let mut d = entry.at.map_or(-1.0, f64::floor);
    let mut g = 0;
    while d < 0.0 && g < 3 {
        let (a, b) = (path[g], path[g + 1]);
        if if down {
            a >= p && b <= p
        } else {
            a <= p && b >= p
        } {
            d = g as f64;
            break;
        }
        g += 1;
    }
    if d < 0.0 {
        return None;
    }
    if profit.is_some_and(|e| if long { p >= e } else { p <= e }) {
        return Some(Some((Leg::Profit, p)));
    }
    if loss.is_some_and(|r| if long { p <= r } else { p >= r }) {
        return Some(Some((Leg::Loss, p)));
    }
    let mut rest = vec![p];
    rest.extend(path.iter().skip(d as usize + 1));
    for pair in rest.windows(2) {
        let (from, to) = (pair[0], pair[1]);
        if to > from {
            if let Some(e) = profit.filter(|e| long && to >= e + slack) {
                return Some(Some((Leg::Profit, e)));
            }
            if let Some(r) = loss.filter(|r| !long && to >= *r) {
                return Some(Some((Leg::Loss, r)));
            }
        } else if to < from {
            if let Some(r) = loss.filter(|r| long && to <= *r) {
                return Some(Some((Leg::Loss, r)));
            }
            if let Some(e) = profit.filter(|e| !long && to <= e - slack) {
                return Some(Some((Leg::Profit, e)));
            }
        }
    }
    Some(None)
}

/// `Ml`: whether an exit is for a trade.
fn is_for(order: &Order, trade: &TradeRef) -> bool {
    if !order.from_entry.truthy() {
        return true;
    }
    let t = trade.borrow();
    t.entry_id.is(&order.from_entry) && (t.order_bar <= order.bar || order.closes_at_market())
}

fn took(trade: &TradeRef, order: &Order) -> bool {
    trade
        .borrow()
        .exits
        .iter()
        .any(|id| same_key(id, &order.id))
}

/// SameValueZero, by which a `Set` finds its members.
fn same_key(a: &Text, b: &Text) -> bool {
    a.is(b) || matches!((a, b), (Text::Na, Text::Na))
}

fn take_part(trade: &TradeRef, id: &Text) {
    let mut t = trade.borrow_mut();
    if !t.exits.iter().any(|e| same_key(e, id)) {
        t.exits.push(id.clone());
    }
}

fn size_of(trade: &TradeRef) -> f64 {
    trade.borrow().size.abs()
}

impl Broker {
    /// `qu`, `stockOrderIsReady`.
    fn waits(&self, o: &Order) -> bool {
        o.bar < self.now.idx || self.price_met
    }

    fn path(&self) -> [f64; 4] {
        path_of(&self.now.candle)
    }

    /// `sT`: from where on a trailing stop follows a trade.
    fn follows_from(&self, trade: &TradeRef, path: &[f64; 4]) -> Point {
        let t = trade.borrow();
        if let Some(n) = t.within.filter(|n| n.bar == self.now.idx) {
            let up = n.limit != (n.dir == 1);
            if let Some(at) = n.at.or_else(|| reached(path, n.level, up)) {
                return Point { at, price: n.level };
            }
        }
        Point {
            at: 0.0,
            price: path[0],
        }
    }

    fn following(&self, o: &Order, trade: &TradeRef, dir: f64, tick: f64) -> Following {
        let t = trade.borrow();
        Following {
            from: o.trail(t.id),
            arm: trail_start(o, t.entry_price, dir, tick),
            offset: o.trail_offset.unwrap_or(f64::NAN),
            dir,
            tick,
            peaks: self.peaks(),
        }
    }

    /// `aT`: the legs of the exits that a bar's way meets.
    fn meetings(&self, path: &[f64; 4], trailing: bool) -> Vec<Meeting> {
        let i = math_sign(self.position_size);
        let mut out = Vec::new();
        if i == 0.0 {
            return out;
        }
        let (tick, slack) = (self.tick(), self.slack());
        for order in &self.pending {
            let l = order.borrow();
            if !l.pending() || !l.is_exit() || l.bar >= self.now.idx {
                continue;
            }
            for trade in &self.trades {
                if !is_for(&l, trade) || took(trade, &l) {
                    continue;
                }
                let mut meet = |at: Option<f64>, level: f64| {
                    if let Some(at) = at {
                        out.push(Meeting {
                            at,
                            level,
                            order: Rc::clone(order),
                            trade: Rc::clone(trade),
                        });
                    }
                };
                let (profit, loss) = bracket(&l, trade.borrow().entry_price, i, tick);
                if let Some(p) = profit {
                    meet(reached(path, p + i * slack, i == 1.0), p);
                }
                if let Some(d) = loss {
                    meet(reached(path, d, i != 1.0), d);
                }
                if trailing && l.trails() {
                    let start = self.follows_from(trade, path);
                    let (fill, _) = trail(path, start, &self.following(&l, trade, i, tick));
                    if let Some(f) = fill {
                        meet(Some(f.at), f.level);
                    }
                }
            }
        }
        out
    }

    /// `jY`: an exit is met on the first leg of the bar.
    pub(super) fn exits_first(&self) -> bool {
        if self.position_size == 0.0 {
            return false;
        }
        let mut n: Option<f64> = None;
        for m in self.meetings(&self.path(), false) {
            if n.is_none_or(|n| m.at < n) {
                n = Some(m.at);
            }
        }
        n.is_some_and(|n| n < 1.0)
    }

    /// `Ab`.
    pub(super) fn place(&mut self, mut order: Order) {
        if self.risk_blocks(order.bar, false) {
            return;
        }
        self.place_count += 1;
        order.placed = self.place_count;
        self.pending.push(Rc::new(RefCell::new(order)));
    }

    /// `a1`: a fill of an order of a group cancels or cuts the others.
    fn settle_group(&self, filled: &Order, qty: Option<f64>, spared: &dyn Fn(&Order) -> bool) {
        let i = qty.unwrap_or_else(|| filled.base_qty.unwrap_or(filled.qty).abs());
        for order in &self.pending {
            // The order itself is the one that is borrowed.
            let Ok(mut s) = order.try_borrow_mut() else {
                continue;
            };
            if !s.pending() || !s.oca_name.is(&filled.oca_name) || !s.oca_type.is(&filled.oca_type)
            {
                continue;
            }
            if filled.oca_type.is_str(OCA_CANCEL) {
                s.status = Status::Cancelled;
            } else if !(spared(&s) || s.is_exit() && !(s.qty > 0.0)) {
                s.qty = math_max([0.0, s.qty - i]);
                s.base_qty = s.base_qty.map(|b| math_max([0.0, b - i]));
                if s.qty <= 1e-9 {
                    s.status = Status::Cancelled;
                }
            }
        }
    }

    /// `$Y`: where on the way an exit is first met.
    fn exit_place(&self, e: &Order, path: &[f64; 4]) -> f64 {
        if e.closes_at_market() {
            return 0.0;
        }
        let (tick, slack) = (self.tick(), self.slack());
        let mut a = INFINITY;
        for trade in &self.trades {
            if !is_for(e, trade) {
                continue;
            }
            let (l, entry) = {
                let t = trade.borrow();
                (math_sign(t.size), t.entry_price)
            };
            let (profit, loss) = bracket(e, entry, l, tick);
            if let Some(u) = profit {
                let at = reached(path, u + l * slack, l == 1.0);
                a = math_min([a, at.unwrap_or(INFINITY)]);
            }
            if let Some(h) = loss {
                a = math_min([a, reached(path, h, l != 1.0).unwrap_or(INFINITY)]);
            }
            if e.trails() {
                let start = Point {
                    at: 0.0,
                    price: path[0],
                };
                let (fill, _) = trail(path, start, &self.following(e, trade, l, tick));
                if let Some(f) = fill {
                    a = math_min([a, f.at]);
                }
            }
        }
        a
    }

    /// `zY`: how far beyond an exit's level the bar opens.
    fn exit_distance(&self, e: &Order, open: f64) -> Option<f64> {
        if e.closes_at_market() {
            return None;
        }
        let tick = self.tick();
        let mut i: Option<f64> = None;
        for trade in &self.trades {
            if !is_for(e, trade) {
                continue;
            }
            let (a, entry) = {
                let t = trade.borrow();
                (math_sign(t.size), t.entry_price)
            };
            let (profit, loss) = bracket(e, entry, a, tick);
            if let Some(o) = profit.filter(|o| a * (open - o) >= 0.0) {
                i = Some(math_min([i.unwrap_or(INFINITY), (open - o).abs()]));
            }
            if let Some(l) = loss.filter(|l| a * (l - open) >= 0.0) {
                i = Some(math_min([i.unwrap_or(INFINITY), (open - l).abs()]));
            }
        }
        i
    }

    /// `HY`: the entries that waited behind exits met before them.
    pub(super) fn deferred(&mut self) {
        let idx = self.now.idx;
        if !self
            .pending
            .iter()
            .any(|o| o.borrow().deferred_bar == Some(idx))
        {
            return;
        }
        let before: Vec<u32> = self.trades.iter().map(|t| t.borrow().id).collect();
        self.entries(true);
        let ids = self.trades.iter().map(|t| t.borrow().id);
        let opened: Vec<u32> = ids.filter(|id| !before.contains(id)).collect();
        if !opened.is_empty() {
            self.exits(Phase::Intrabar, Some(&opened));
        }
    }

    /// `oT`: the entries of a bar. `again`: those that waited behind exits.
    pub(super) fn entries(&mut self, again: bool) {
        let orders = self.pending.clone();
        let c = self.now.candle;
        let idx = self.now.idx;
        let (open, time) = (c.open, self.now.open_time);
        self.mark(open);
        let slack = self.slack();
        let path = self.path();
        let places = Places {
            path,
            slack,
            idx,
            plans: RefCell::default(),
        };
        let first_at = |o: &Order| -> f64 {
            if o.is_exit() || !o.pending() || !self.waits(o) || o.kind == OrderKind::Market {
                return 0.0;
            }
            if o.kind == OrderKind::StopLimit {
                return places.of(o, None).unwrap_or(INFINITY);
            }
            let limit = o.kind == OrderKind::Limit;
            let Some(level) = (if limit { o.limit } else { o.stop }) else {
                return 0.0;
            };
            let up = if limit {
                o.direction == -1
            } else {
                o.direction == 1
            };
            reached(&path, level, up).unwrap_or(INFINITY)
        };
        // `_`, `y`, `g`: limits last, the nearest first, buys at the market first.
        let rank = |o: &Order| match (o.is_exit(), o.kind, o.limit) {
            (true, ..) | (_, OrderKind::Market, _) => 0.0,
            (_, _, Some(_)) => 2.0,
            _ => 1.0,
        };
        let distance = |o: &Order, at: f64| {
            if at != 0.0 || o.kind == OrderKind::Market || o.is_exit() {
                return 0.0;
            }
            let level = verified_limit(o, slack).or(o.stop);
            level.map_or(0.0, |v| (v - open).abs())
        };
        let sells = |o: &Order, at: f64| {
            let market = at == 0.0 && o.kind == OrderKind::Market && !o.is_exit();
            f64::from(u8::from(market && o.direction != 1))
        };
        let mut queue: Vec<(OrderRef, f64, f64)> = orders
            .iter()
            .enumerate()
            .map(|(i, o)| (Rc::clone(o), i as f64, first_at(&o.borrow())))
            .collect();
        sort(&mut queue, &|b, a| {
            let ((b, bi, bt), (a, ai, at)) = (b, a);
            let (b, a) = (b.borrow(), a.borrow());
            first(&[
                bt - at,
                rank(&b) - rank(&a),
                distance(&b, *bt) - distance(&a, *at),
                sells(&b, *bt) - sells(&a, *at),
                bi - ai,
            ])
        });
        if !again {
            self.before_fills = Some((idx, self.position_size));
        }
        for (order, ..) in queue {
            {
                let b = order.borrow();
                if !b.pending()
                    || b.is_exit()
                    || again && b.deferred_bar != Some(idx)
                    || !self.waits(&b)
                {
                    continue;
                }
            }
            let mut price = None;
            let dir = order.borrow().direction;
            let kind = order.borrow().kind;
            match kind {
                OrderKind::Market => price = Some(open),
                OrderKind::Limit => {
                    if let Some(limit) = order.borrow().limit {
                        if dir == 1 && c.low <= limit - slack {
                            price = Some(if open <= limit - slack { open } else { limit });
                        } else if dir == -1 && c.high >= limit + slack {
                            price = Some(if open >= limit + slack { open } else { limit });
                        }
                    }
                }
                OrderKind::Stop => {
                    if let Some(stop) = order.borrow().stop {
                        if dir == 1 && c.high >= stop {
                            price = Some(math_max([open, stop]));
                        } else if dir == -1 && c.low <= stop {
                            price = Some(math_min([open, stop]));
                        }
                    }
                }
                OrderKind::StopLimit => {
                    let e = places.plan(&order.borrow());
                    if let Some(e) = e {
                        order.borrow_mut().stop_triggered = true;
                        price = e.fill.map(|f| f.price);
                    }
                }
            }
            if again {
                let deferred = order.borrow_mut().deferred_price.take();
                price = deferred.or(price);
            }
            // `k`: the exits met at the same point, which fill along with it.
            let mut along: Vec<(OrderRef, TradeRef)> = Vec::new();
            if let Some(v) = price.filter(|_| !again && kind != OrderKind::Market) {
                let p = math_sign(self.position_size);
                if p != 0.0 && p != f64::from(dir) {
                    let s = places.of(&order.borrow(), Some(v));
                    let met = match s {
                        None => Vec::new(),
                        Some(_) => self.meetings(&path, true),
                    };
                    let s = s.unwrap_or(f64::NAN);
                    let level = {
                        let b = order.borrow();
                        if kind == OrderKind::Limit {
                            b.limit
                        } else {
                            b.stop
                        }
                    };
                    let level = level.unwrap_or(f64::NAN);
                    let here =
                        |m: &Meeting| (m.at - s).abs() <= 1e-9 && m.trade.borrow().entry_bar < idx;
                    let key = |m: &Meeting| (m.order.borrow().placed, m.trade.borrow().id);
                    let mut farthest: Vec<((u64, u32), f64)> = Vec::new();
                    for m in met.iter().filter(|m| here(m)) {
                        let far = (m.level - open).abs();
                        match farthest.iter_mut().find(|(k, _)| *k == key(m)) {
                            Some((_, kept)) => *kept = math_max([*kept, far]),
                            None => farthest.push((key(m), math_max([0.0, far]))),
                        }
                    }
                    let own = (level - open).abs();
                    let placed = order.borrow().placed;
                    let before = met.iter().any(|m| {
                        if m.at < s - 1e-9 {
                            return true;
                        }
                        if !here(m) {
                            return false;
                        }
                        let q = farthest.iter().find(|(k, _)| *k == key(m));
                        let q = q.map_or(f64::NAN, |(_, f)| *f);
                        if s == 0.0 && (q - own).abs() > 1e-9 {
                            q < own
                        } else {
                            m.order.borrow().placed < placed
                        }
                    });
                    if before {
                        let mut b = order.borrow_mut();
                        b.deferred_bar = Some(idx);
                        b.deferred_price = Some(v);
                        if kind == OrderKind::StopLimit {
                            b.deferred_at = Some(s).filter(|s| !s.is_nan());
                        }
                        continue;
                    }
                    let mut seen = Vec::new();
                    for m in met.iter().filter(|m| here(m)) {
                        if !seen.contains(&key(m)) {
                            seen.push(key(m));
                            along.push((Rc::clone(&m.order), Rc::clone(&m.trade)));
                        }
                    }
                }
            }
            let Some(v) = price else { continue };
            if in_group(&order.borrow()) {
                let own = places.of(&order.borrow(), Some(v)).unwrap_or(INFINITY);
                let earlier = orders.iter().any(|p| {
                    if Rc::ptr_eq(p, &order) {
                        return false;
                    }
                    let (p, b) = (p.borrow(), order.borrow());
                    p.pending()
                        && p.oca_name.is(&b.oca_name)
                        && p.oca_type.is(&b.oca_type)
                        && in_group(&p)
                        && !p.is_exit()
                        && self.waits(&p)
                        && places.of(&p, None).unwrap_or(INFINITY) < own
                });
                if earlier {
                    continue;
                }
            }
            let sizes: Vec<f64> = along.iter().map(|(_, t)| size_of(t)).collect();
            let at = places.of(&order.borrow(), Some(v));
            self.go_to(at.unwrap_or(0.0));
            self.on_vertex = Some(kind == OrderKind::Market || v == open);
            self.fill(&order, v, time, open);
            self.on_vertex = None;
            if order.borrow().status == Status::Filled {
                for ((p, trade), size) in along.iter().zip(&sizes) {
                    if self.trades.iter().any(|t| Rc::ptr_eq(t, trade)) || !(*size > 1e-9) {
                        continue;
                    }
                    let p = p.borrow();
                    let side = -math_sign(trade.borrow().size) as i32;
                    let kind = match p.stop.is_some() || p.loss.is_some() {
                        true => OrderKind::Stop,
                        false => OrderKind::Limit,
                    };
                    let mut m = Order::new(p.id.clone(), side, *size, kind, idx);
                    m.comment = p.comment.clone();
                    drop(p);
                    let m = Rc::new(RefCell::new(m));
                    self.fill(&m, v, time, open);
                }
                let b = order.borrow();
                if in_group(&b) {
                    // Stops the bar opened beyond fill beside each other.
                    let opened = |o: &Order| {
                        o.kind == OrderKind::Stop
                            && o.stop.is_some()
                            && self.waits(o)
                            && !o.is_exit()
                            && stop_reached(o, open)
                    };
                    let spares = opened(&b);
                    self.settle_group(&b, None, &|o| spares && opened(o));
                }
            }
            let b = order.borrow();
            if b.status == Status::Filled
                && kind != OrderKind::Market
                && (v != open
                    || kind == OrderKind::StopLimit
                        && places.of(&b, Some(v)).is_some_and(|d| d > 0.0))
            {
                let limit =
                    kind == OrderKind::Limit || kind == OrderKind::StopLimit && b.limit == Some(v);
                let at = match kind {
                    OrderKind::StopLimit => places.of(&b, Some(v)),
                    _ => None,
                };
                for trade in &self.trades {
                    let mut t = trade.borrow_mut();
                    if t.entry_id.is(&b.id) && t.entry_bar == idx && t.within.is_none() {
                        t.within = Some(Within {
                            bar: idx,
                            level: v,
                            limit,
                            dir: b.direction,
                            at,
                        });
                    }
                }
            }
        }
        self.pending = orders;
        self.keep_pending();
        self.mark(c.close);
    }

    pub(super) fn keep_pending(&mut self) {
        self.pending.retain(|o| o.borrow().pending());
    }

    fn filled(&mut self, order: &OrderRef, price: f64) {
        order.borrow_mut().status = Status::Filled;
        self.after_fill(price);
    }

    /// `Nx`: an entry or an order fills, if the rules and the margin let it.
    fn fill(&mut self, order: &OrderRef, price: f64, time: f64, open: f64) {
        {
            let mut e = order.borrow_mut();
            if self.risk_blocks(e.bar, e.accepted) {
                e.status = Status::Cancelled;
                return;
            }
        }
        let (kind, dir) = {
            let e = order.borrow();
            (e.kind, f64::from(e.direction))
        };
        let r = match kind {
            OrderKind::Market | OrderKind::Stop => self.slipped(dir, price),
            _ => price,
        };
        let reason = |e: &Order| Reason {
            id: e.id.clone(),
            comment: e.comment.clone(),
            ..Reason::default()
        };
        if order.borrow().category == Category::Entry {
            let c = self.position_size;
            let u = f64::from(self.rules.direction.unwrap_or(0));
            if u != 0.0 && dir != u {
                if math_sign(c) == u {
                    let why = reason(&order.borrow());
                    self.close(c.abs(), r, time, &why);
                    self.filled(order, r);
                    return;
                }
                let mut e = order.borrow_mut();
                let h = match e.base_qty.filter(|_| e.reversal) {
                    Some(base) => e.qty - base,
                    None => 0.0,
                };
                if c != 0.0 || !(h > 1e-9) {
                    e.status = Status::Cancelled;
                    return;
                }
                e.qty = h;
                e.base_qty = Some(h);
            }
        }
        let l = self.margin_percent(dir);
        {
            let c = self.position_size;
            let u = math_sign(c);
            let against = u != 0.0 && u != dir;
            let before = self.before_fills.filter(|(bar, _)| *bar == self.now.idx);
            let d = before.map_or(c, |(_, size)| size);
            let f = against && math_sign(d) == u;
            let qty = order.borrow().qty;
            let g = if f {
                math_max([0.0, qty - c.abs()])
            } else {
                qty
            };
            if g > 0.0 && l > 0.0 && !order.borrow().risk {
                let point = self.point_value();
                let within = self
                    .path_at
                    .is_some_and(|at| at > 0.0 && at < self.path_end());
                let b = self.placement.filter(|(bar, ..)| {
                    kind == OrderKind::Market && self.path_at == Some(0.0) && *bar == self.now.idx
                });
                let mut used = 0.0;
                if u == dir {
                    used = self.margin_used(if within {
                        r
                    } else {
                        b.map_or(open, |(_, price, _)| price)
                    });
                }
                let funds = match b {
                    Some((.., equity)) => equity,
                    None if within && c != 0.0 => self.equity_at(r),
                    None => self.equity,
                };
                let v = funds - used;
                let (base, reversal, reverses) = {
                    let e = order.borrow();
                    (e.base_qty, e.reversal, e.reverses_pending)
                };
                let k = c == 0.0
                    && reversal
                    && !reverses
                    && kind != OrderKind::Market
                    && base.is_some();
                let e_qty = match base.filter(|_| k) {
                    Some(base) => math_min([base, g]),
                    None => g,
                };
                let need = margin(e_qty, r, l, point);
                if need > v && k && qty - base.unwrap_or(f64::NAN) > 1e-9 {
                    order.borrow_mut().qty -= base.unwrap_or(0.0);
                } else if need > v {
                    let i = math_min([c.abs(), qty]);
                    let affordable = b.is_some_and(|(_, price, _)| margin(g, price, l, point) <= v);
                    if f && i > 0.0 && !affordable {
                        let why = reason(&order.borrow());
                        self.close(i, r, time, &why);
                        self.filled(order, r);
                    } else {
                        order.borrow_mut().status = Status::Cancelled;
                    }
                    return;
                }
            }
        }
        let e = order.borrow().clone();
        self.trade(&e, r, time);
        self.filled(order, r);
    }

    /// `aE`: the orders at the close of the bar they were placed on:
    /// `process_orders_on_close`, `immediately`. `at`: after a calculation on a
    /// fill, the price there.
    pub(super) fn closing_orders(&mut self, at: Option<f64>) {
        if self.pending.is_empty() {
            return;
        }
        let on_close = at.is_none() && self.config.on_close && !self.open_bar;
        let i = at.unwrap_or(self.now.candle.close);
        let time = self.now.open_time;
        let idx = self.now.idx;
        self.go_to(3.0);
        let slack = if on_close { self.slack() } else { 0.0 };
        let queue = match on_close {
            true => at_close(&self.pending, idx, i, slack),
            false => self.pending.clone(),
        };
        for (c, order) in queue.iter().enumerate() {
            let u = order.borrow().clone();
            if !u.pending() || u.bar != idx || self.risk_blocks(u.bar, u.accepted) {
                continue;
            }
            if u.closes_at_market() {
                if !on_close && !u.immediately {
                    continue;
                }
                let mut h: Vec<TradeRef> = self
                    .trades
                    .iter()
                    .filter(|t| !u.from_entry.truthy() || t.borrow().entry_id.is(&u.from_entry))
                    .cloned()
                    .collect();
                if let Some(ids) = &u.trades {
                    h.retain(|t| ids.contains(&t.borrow().id));
                }
                let Some(trade) = h.first() else {
                    order.borrow_mut().status = Status::Cancelled;
                    continue;
                };
                let side = math_sign(trade.borrow().size);
                if !on_close {
                    let reversed = self.pending.iter().take(c).any(|o| {
                        let o = o.borrow();
                        o.pending()
                            && o.bar == idx
                            && !o.is_exit()
                            && o.kind == OrderKind::Market
                            && f64::from(o.direction) == -side
                    });
                    if reversed {
                        order.borrow_mut().status = Status::Cancelled;
                        continue;
                    }
                }
                let p = h.iter().fold(0.0, |g, t| g + size_of(t));
                let d = self.size_of_close(&u, p);
                let f = self.slipped(-side, i);
                let why = Reason {
                    id: u.id.clone(),
                    comment: u.comment.clone(),
                    ..Reason::default()
                };
                self.close_entry(&u.from_entry, d, f, time, &why, None);
                self.filled(order, f);
            } else if on_close
                && !u.is_exit()
                && (u.kind == OrderKind::Market || self.fills_at_close(&u, i, slack))
            {
                self.mark(i);
                self.fill(order, i, time, i);
                let b = order.borrow();
                if b.status == Status::Filled && in_group(&b) {
                    self.settle_group(&b, None, &|_| false);
                }
            } else if on_close && u.is_exit() {
                self.exit_at_close(order, i, time);
            }
        }
        self.keep_pending();
        self.mark(i);
    }

    /// The size of a close at the market of trades of `size` in all.
    fn size_of_close(&self, o: &Order, size: f64) -> f64 {
        if o.qty > 0.0 {
            math_min([o.qty, size])
        } else {
            match o.qty_percent.filter(|p| *p > 0.0) {
                Some(p) => self.part(size, p),
                None => size,
            }
        }
    }

    /// `WY`.
    fn fills_at_close(&self, o: &Order, price: f64, slack: f64) -> bool {
        if verified_limit(o, slack).is_some_and(|n| !limit_reached(o, price, n)) {
            return false;
        }
        match o.kind {
            OrderKind::StopLimit => o.stop_triggered,
            OrderKind::Stop => stop_reached(o, price),
            kind => kind == OrderKind::Limit,
        }
    }

    /// `GY`: an exit at the close of the bar.
    fn exit_at_close(&mut self, order: &OrderRef, price: f64, time: f64) {
        let e = order.borrow().clone();
        let tick = self.tick();
        let a: Vec<TradeRef> = self
            .trades
            .iter()
            .filter(|p| is_for(&e, p))
            .cloned()
            .collect();
        let Some(one) = a.first() else { return };
        let o = math_sign(one.borrow().size);
        let (mut c, parts) = self.shares(&e, order, &a);
        let mut any = false;
        for (p, part) in a.iter().zip(&parts) {
            if c <= 1e-9 {
                break;
            }
            if took(p, &e) || !(*part > 1e-9) {
                continue;
            }
            let (profit, loss) = bracket(&e, p.borrow().entry_price, o, tick);
            let long = o == 1.0;
            let stopped = loss.is_some_and(|g| if long { price <= g } else { price >= g });
            let gained = !stopped
                && profit.is_some_and(|f| {
                    if long {
                        price >= f + self.slack()
                    } else {
                        price <= f - self.slack()
                    }
                });
            if !stopped && !gained {
                continue;
            }
            let x = math_min([*part, c]);
            let at = if stopped {
                self.slipped(-o, price)
            } else {
                price
            };
            let comment = if gained {
                e.comment_profit.or(&e.comment)
            } else {
                e.comment_loss.or(&e.comment)
            };
            let why = Reason {
                id: e.id.clone(),
                comment,
                ..Reason::default()
            };
            let id = p.borrow().id;
            self.close_entry(&e.from_entry, x, at, time, &why, Some(id));
            if e.oca_name.truthy() && e.oca_type.is_str(OCA_REDUCE) {
                self.settle_group(&order.borrow(), Some(x), &|_| false);
            }
            take_part(p, &e.id);
            c -= x;
            any = true;
            self.after_fill(at);
        }
        let left = self.trades.iter().any(|p| is_for(&e, p) && !took(p, &e));
        if any && (self.trades.is_empty() || e.from_entry.truthy() && (!left || c <= 1e-9)) {
            order.borrow_mut().status = Status::Filled;
        }
    }

    /// `fT`: what an exit may close of each trade, behind the exits placed
    /// before it; the sum, and one for each of `trades`.
    fn shares(&self, e: &Order, own: &OrderRef, trades: &[TradeRef]) -> (f64, Vec<f64>) {
        let wanted = |c: &Order, trade: &TradeRef| {
            let size = size_of(trade);
            let p = if c.qty > 0.0 { c.qty } else { INFINITY };
            let f = match c.qty_percent.filter(|p| *p > 0.0 && !(c.qty > 0.0)) {
                Some(percent) => self.part(trade.borrow().opened, percent),
                None => p,
            };
            math_min([f, size])
        };
        let mut left: Vec<f64> = trades.iter().map(size_of).collect();
        let seq = |o: &Order| o.seq.map_or(INFINITY, f64::from);
        let ahead = |c: &&OrderRef| {
            if Rc::ptr_eq(c, own) {
                return false;
            }
            let c = c.borrow();
            c.pending() && c.is_exit() && !c.closes_at_market() && seq(&c) < seq(e)
        };
        // An exit of the whole trade ahead of it leaves nothing, wherever it
        // stands among them: a script that places another exit on every bar
        // has thousands.
        let mut whole = vec![false; trades.len()];
        for c in self.pending.iter().filter(ahead) {
            let c = c.borrow();
            for ((h, s), whole) in trades.iter().zip(&left).zip(&mut whole) {
                *whole |= !*whole && is_for(&c, h) && !took(h, &c) && wanted(&c, h) >= *s;
            }
            if whole.iter().all(|w| *w) {
                return (0.0, vec![0.0; trades.len()]);
            }
        }
        let mut others: Vec<OrderRef> = self.pending.iter().filter(ahead).cloned().collect();
        let place = |o: &OrderRef| o.borrow().seq.map_or(0.0, f64::from);
        sort(&mut others, &|a, b| place(a) - place(b));
        for c in others {
            let c = c.borrow();
            for (h, s) in trades.iter().zip(&mut left) {
                if is_for(&c, h) && !took(h, &c) {
                    *s = math_max([0.0, *s - wanted(&c, h)]);
                }
            }
        }
        let mut total = 0.0;
        let mut parts = Vec::with_capacity(trades.len());
        for (c, s) in trades.iter().zip(&left) {
            let h = math_min([wanted(e, c), *s]);
            parts.push(h);
            total += h;
        }
        (total, parts)
    }

    /// `Em`: the exits of a bar. `only`: of these trades.
    pub(super) fn exits(&mut self, phase: Phase, only: Option<&[u32]>) {
        if self.pending.is_empty() {
            return;
        }
        let c = self.now.candle;
        let (open, high, low, close) = (c.open, c.high, c.low, c.close);
        let time = self.now.open_time;
        let idx = self.now.idx;
        let (tick, slack) = (self.tick(), self.slack());
        let path = self.path();
        let intrabar = phase == Phase::Intrabar;
        let mut any = false;
        let mut queue: Vec<(OrderRef, f64, f64)> = self
            .pending
            .iter()
            .enumerate()
            .map(|(x, y)| {
                let b = y.borrow();
                let at = match intrabar && b.is_exit() {
                    true => self.exit_place(&b, &path),
                    false => 0.0,
                };
                (Rc::clone(y), x as f64, at)
            })
            .collect();
        sort(&mut queue, &|y, x| first(&[y.2 - x.2, y.1 - x.1]));
        // Those met at the open go by how far beyond their level it is.
        type Opened = ((OrderRef, f64, f64), f64, f64);
        let mut opened: Vec<Opened> = Vec::new();
        for (slot, y) in queue.iter().enumerate() {
            let b = y.0.borrow();
            if y.2 == 0.0 && b.is_exit() {
                if let Some(d) = self.exit_distance(&b, open) {
                    opened.push((y.clone(), slot as f64, d));
                }
            }
        }
        let slots: Vec<usize> = opened.iter().map(|o| o.1 as usize).collect();
        sort(&mut opened, &|y, x| first(&[y.2 - x.2, y.1 - x.1]));
        for (slot, y) in slots.into_iter().zip(opened) {
            queue[slot] = y.0;
        }
        for (order, ..) in queue {
            let y = order.borrow().clone();
            let at_market = y.closes_at_market();
            if !y.pending() || !y.is_exit() || !intrabar && !at_market {
                continue;
            }
            let mut x: Vec<TradeRef> = self
                .trades
                .iter()
                .filter(|q| is_for(&y, q))
                .cloned()
                .collect();
            if let Some(ids) = &y.trades {
                x.retain(|t| ids.contains(&t.borrow().id));
            }
            let cancel = |o: &OrderRef| o.borrow_mut().status = Status::Cancelled;
            if x.is_empty() {
                if intrabar {
                    let awaited = y.from_entry.truthy()
                        && self.pending.iter().any(|q| {
                            let q = q.borrow();
                            q.pending() && !q.is_exit() && q.id.is(&y.from_entry)
                        });
                    if !awaited {
                        cancel(&order);
                    }
                }
                continue;
            }
            if let Some(only) = only {
                if at_market {
                    continue;
                }
                x.retain(|t| only.contains(&t.borrow().id));
                if x.is_empty() {
                    continue;
                }
            }
            let size = |x: &[TradeRef]| x.iter().fold(0.0, |q, t| q + size_of(t));
            let dir = math_sign(x[0].borrow().size);
            if at_market {
                if !self.waits(&y) {
                    continue;
                }
                if phase == Phase::Market {
                    if y.immediately {
                        continue;
                    }
                    let own = self.pending.iter().position(|o| Rc::ptr_eq(o, &order));
                    // `slice(0, -1)` of a list it is no longer in.
                    let end = own.unwrap_or(self.pending.len().saturating_sub(1));
                    let behind = self.pending.iter().take(end).any(|n| {
                        let n = n.borrow();
                        n.pending() && !n.is_exit() && n.kind == OrderKind::Market && self.waits(&n)
                    });
                    if behind {
                        continue;
                    }
                }
                let price = if y.immediately { close } else { open };
                let price = self.slipped(-dir, price);
                self.go_to(if y.immediately { 3.0 } else { 0.0 });
                let qty = self.size_of_close(&y, size(&x));
                let why = Reason {
                    id: y.id.clone(),
                    comment: y.comment.clone(),
                    ..Reason::default()
                };
                self.close_entry(&y.from_entry, qty, price, time, &why, None);
                self.filled(&order, price);
                continue;
            }
            x.retain(|q| !took(q, &y));
            if x.is_empty() {
                if y.from_entry.truthy() && intrabar {
                    cancel(&order);
                }
                continue;
            }
            let sizes: Vec<f64> = x.iter().map(size_of).collect();
            let long = dir == 1.0;
            let up_first = high_first(open, high, low);
            let gain_first = if long { up_first } else { !up_first };
            let lock = self.exit_lock.filter(|(bar, _)| *bar == idx);
            let (total, parts) = self.shares(&y, &order, &x);
            let (mut gains, mut losses): (Vec<Take>, Vec<Take>) = (Vec::new(), Vec::new());
            for (q, &part) in x.iter().zip(&parts) {
                let (id, entry, entry_bar, within) = {
                    let q = q.borrow();
                    let within = q.within.filter(|w| w.bar == idx);
                    (q.id, q.entry_price, q.entry_bar, within)
                };
                if lock.is_some_and(|(_, trade)| trade != Some(id)) || !(part > 1e-9) {
                    continue;
                }
                let (profit, loss) = bracket(&y, entry, if long { 1.0 } else { -1.0 }, tick);
                let take = |leg: Leg, price: f64| Take {
                    qty: part,
                    price,
                    leg,
                    trade: id,
                    at: None,
                };
                if let Some(within) = within.filter(|_| lock.is_none()) {
                    if let Some(met) = after_entry(&within, profit, loss, long, &path, slack) {
                        match met {
                            Some((Leg::Profit, price)) => gains.push(take(Leg::Profit, price)),
                            Some((leg, price)) => losses.push(take(leg, price)),
                            None => {}
                        }
                        continue;
                    }
                }
                let gained = profit.is_some_and(|p| {
                    if long {
                        high >= p + slack
                    } else {
                        low <= p - slack
                    }
                });
                let lost = loss.is_some_and(|l| if long { low <= l } else { high >= l });
                let lost_at_open = loss.is_some_and(|l| if long { open <= l } else { open >= l });
                let gained_at_open = profit.is_some_and(|p| {
                    if long {
                        open >= p + slack
                    } else {
                        open <= p - slack
                    }
                });
                if lost && lost_at_open && !long && entry_bar == idx {
                    let before = self.before_fills.filter(|(bar, _)| *bar == idx);
                    if before.is_some_and(|(_, size)| size < 0.0) {
                        take_part(q, &y.id);
                        continue;
                    }
                }
                let leg = match (gained, lost) {
                    (true, true) if lost_at_open => Some(Leg::Loss),
                    (true, true) if gained_at_open || gain_first => Some(Leg::Profit),
                    (_, true) => Some(Leg::Loss),
                    (true, false) => Some(Leg::Profit),
                    (false, false) => None,
                };
                match leg {
                    Some(Leg::Loss) => losses.push(take(
                        Leg::Loss,
                        if lost_at_open {
                            open
                        } else {
                            loss.unwrap_or(f64::NAN)
                        },
                    )),
                    Some(_) => gains.push(take(
                        Leg::Profit,
                        if gained_at_open {
                            open
                        } else {
                            profit.unwrap_or(f64::NAN)
                        },
                    )),
                    None => {}
                }
            }
            let rising = |a: &Take, b: &Take| a.price - b.price;
            let falling = |a: &Take, b: &Take| b.price - a.price;
            if long {
                sort(&mut gains, &rising);
                sort(&mut losses, &falling);
            } else {
                sort(&mut gains, &falling);
                sort(&mut losses, &rising);
            }
            let mut followed: Vec<Take> = Vec::new();
            if intrabar && lock.is_none() && y.trails() {
                for (trade, &part) in x.iter().zip(&parts) {
                    let start = self.follows_from(trade, &path);
                    let side = if long { 1.0 } else { -1.0 };
                    let f = self.following(&order.borrow(), trade, side, tick);
                    let (fill, kept) = trail(&path, start, &f);
                    let id = trade.borrow().id;
                    order.borrow_mut().set_trail(id, kept);
                    if let Some(fill) = fill.filter(|_| part > 1e-9) {
                        followed.push(Take {
                            qty: part,
                            price: fill.price,
                            leg: Leg::Trailing,
                            trade: id,
                            at: Some(fill.at),
                        });
                    }
                }
            }
            for q in &mut gains {
                let level = q.price + if long { slack } else { -slack };
                q.at = Some(reached(&path, level, long).unwrap_or(0.0));
            }
            for q in &mut losses {
                q.at = Some(reached(&path, q.price, !long).unwrap_or(0.0));
            }
            let mut takes = Vec::new();
            if gain_first {
                takes.extend(gains);
                takes.extend(losses);
                takes.extend(followed);
            } else {
                takes.extend(losses);
                takes.extend(followed);
                takes.extend(gains);
            }
            let at = |q: &Take| q.at.unwrap_or(0.0);
            sort(&mut takes, &|a, b| at(a) - at(b));
            if takes.is_empty() {
                continue;
            }
            let mut left = total;
            let mut last = None;
            for take in takes {
                if left <= 1e-9 {
                    break;
                }
                let open_size = self.size_for(&y);
                if open_size <= 1e-9 {
                    break;
                }
                let qty = match take.qty == INFINITY {
                    true => open_size,
                    false => take.qty,
                };
                let qty = math_min([qty, left, open_size]);
                let price = match take.leg {
                    Leg::Profit => take.price,
                    _ => self.slipped(-dir, take.price),
                };
                let comment = match take.leg {
                    Leg::Profit => &y.comment_profit,
                    Leg::Loss => &y.comment_loss,
                    Leg::Trailing => &y.comment_trailing,
                };
                let why = Reason {
                    id: y.id.clone(),
                    comment: comment.or(&y.comment),
                    ..Reason::default()
                };
                self.go_to(if intrabar { at(&take) } else { 0.0 });
                self.close_entry(&y.from_entry, qty, price, time, &why, Some(take.trade));
                if y.oca_name.truthy() && y.oca_type.is_str(OCA_REDUCE) {
                    self.settle_group(&order.borrow(), Some(qty), &|_| false);
                }
                left -= qty;
                last = Some(price);
            }
            if let Some(price) = last {
                any = true;
                self.after_fill(price);
                if self.size_for(&y) <= 1e-9 || y.from_entry.truthy() && left <= 1e-9 {
                    order.borrow_mut().status = Status::Filled;
                }
            }
            for (trade, before) in x.iter().zip(&sizes) {
                if size_of(trade) < *before {
                    take_part(trade, &y.id);
                }
            }
        }
        if any && self.trades.is_empty() {
            let closed = self.closed.iter().rev().take_while(|x| x.exit_bar == idx);
            let entries: Vec<&Text> = closed.map(|x| &x.entry_id).collect();
            for order in &self.pending {
                let mut x = order.borrow_mut();
                if x.pending()
                    && x.is_exit()
                    && x.placed_with_position
                    && (!x.from_entry.truthy() || entries.iter().any(|e| e.is(&x.from_entry)))
                {
                    x.status = Status::Cancelled;
                }
            }
        }
        self.keep_pending();
        self.mark(close);
    }

    /// The size of the open trades an exit is for.
    fn size_for(&self, order: &Order) -> f64 {
        let own = self.trades.iter().filter(|t| is_for(order, t));
        own.fold(0.0, |f, t| f + size_of(t))
    }
}
