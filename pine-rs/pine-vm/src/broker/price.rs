// SPDX-License-Identifier: AGPL-3.0-only

//! Prices on ticks, sizes, fees, and the way a bar's price goes.

use pine_num::js::{
    decimals, math_max, math_min, math_round, number_to_string, to_fixed, to_precision,
};

use super::{first, sort, Broker, Candle, FeeKind, Order, OrderKind, OrderRef, SizeKind, Trail};

/// `xd`: `t` steps of `e`, as a number of `e`'s decimals.
pub fn steps_of(t: f64, e: f64) -> f64 {
    to_fixed(t * e, decimals(e))
}

/// `km`: `ticks` ticks from a price.
pub fn from_price(price: f64, ticks: f64, tick: f64) -> f64 {
    let n = price + ticks * tick;
    if tick.is_nan() || tick <= 0.0 {
        return n;
    }
    let steps = price / tick + ticks;
    let whole = math_round(steps);
    if (steps - whole).abs() > 1e-6 {
        n
    } else {
        steps_of(whole, tick)
    }
}

/// `sE`: a price of an exit on its side of the current one.
pub fn away_from(price: f64, current: f64, tick: f64) -> f64 {
    if tick.is_nan() || tick <= 0.0 || !price.is_finite() || price == current {
        return price;
    }
    let steps = price / tick;
    let slack = 1e-4;
    steps_of(
        if price > current {
            (steps - slack).ceil()
        } else {
            (steps + slack).floor()
        },
        tick,
    )
}

/// `nd`: the price of an order on a tick, a stop's away from the market, a
/// limit's towards it.
pub fn order_price(price: f64, direction: i32, stop: bool, tick: f64) -> f64 {
    if tick.is_nan() || tick <= 0.0 || !price.is_finite() {
        return price;
    }
    let steps = price / tick;
    let slack = 1e-4;
    steps_of(
        if stop == (direction == 1) {
            (steps - slack).ceil()
        } else {
            (steps + slack).floor()
        },
        tick,
    )
}

/// `Sc`: the margin of a position.
pub fn margin(size: f64, price: f64, percent: f64, point: f64) -> f64 {
    size.abs() * price * point * percent / 100.0
}

/// `nT`: the price a size is worked out for.
pub fn sizing_price(stop: Option<f64>, limit: Option<f64>, price: f64, direction: i32) -> f64 {
    let long = direction == 1;
    let known = |p: Option<f64>| p.filter(|p| p.is_finite());
    if let Some(t) = known(stop) {
        let passed = if long { price >= t } else { price <= t };
        return if passed { price } else { t };
    }
    if let Some(e) = known(limit) {
        let passed = if long { price <= e } else { price >= e };
        return if passed { price } else { e };
    }
    price
}

/// `Gu`: ten significant digits, by the shortest decimal digits.
pub fn trade_precision(value: f64) -> f64 {
    if !value.is_finite() || value == 0.0 {
        return value;
    }
    let (digits, exponent) = pine_num::js::shortest_digits(value.abs());
    let number = |s: &str, e: i32| -> f64 { format!("{s}e{e}").parse().expect("a number") };
    let (head, tail) = digits.split_at(1);
    let digits = math_round(number(&format!("{head}.{tail}0"), 9));
    let rounded: f64 = format!("{}e{}", number_to_string(digits), exponent - 9)
        .parse()
        .expect("a number");
    if value < 0.0 {
        -rounded
    } else {
        rounded
    }
}

/// `b0`: ten significant digits, half away from zero on the decimal digits.
pub fn significant(value: f64) -> f64 {
    const DIGITS: usize = 10;
    if !value.is_finite() || value == 0.0 {
        return value;
    }
    let (digits, exponent) = pine_num::js::shortest_digits(value.abs());
    if digits.len() <= DIGITS {
        return value;
    }
    let mut kept: Vec<u8> = digits.as_bytes()[..DIGITS].to_vec();
    let mut exponent = exponent;
    if digits.as_bytes()[DIGITS] >= b'5' {
        let mut i = DIGITS;
        while i > 0 && kept[i - 1] == b'9' {
            kept[i - 1] = b'0';
            i -= 1;
        }
        if i == 0 {
            kept.insert(0, b'1');
            exponent += 1;
        } else {
            kept[i - 1] += 1;
        }
    }
    let kept = String::from_utf8(kept).expect("digits");
    let rounded: f64 = format!("{}.{}e{exponent}", &kept[..1], &kept[1..DIGITS])
        .parse()
        .expect("a number");
    if value < 0.0 {
        -rounded
    } else {
        rounded
    }
}

/// `Yu`.
pub fn percent_of(amount: f64, basis: f64) -> f64 {
    if basis > 0.0 {
        amount / basis * 100.0
    } else {
        0.0
    }
}

/// `hV`: the part of a fixed fee that one of several trades bears.
pub fn fee_share(fee: f64, qty: f64, total: f64) -> f64 {
    if total > 0.0 && qty < total {
        to_precision(fee * qty / total, 10)
    } else {
        fee
    }
}

/// `j2`: the high comes first only when it is nearer to the open.
pub fn high_first(open: f64, high: f64, low: f64) -> bool {
    (high - open).abs() < (open - low).abs()
}

/// `_a`: the way of a bar's price.
pub fn path_of(c: &Candle) -> [f64; 4] {
    if high_first(c.open, c.high, c.low) {
        [c.open, c.high, c.low, c.close]
    } else {
        [c.open, c.low, c.high, c.close]
    }
}

/// `Co`: where on the way the price first reaches a level from below (`up`)
/// or above.
pub fn reached(path: &[f64; 4], level: f64, up: bool) -> Option<f64> {
    if if up {
        path[0] >= level
    } else {
        path[0] <= level
    } {
        return Some(0.0);
    }
    for n in 0..3 {
        let (i, s) = (path[n], path[n + 1]);
        if if up {
            i <= level && s >= level
        } else {
            i >= level && s <= level
        } {
            let part = if s == i { 0.0 } else { (level - i) / (s - i) };
            return Some(n as f64 + part);
        }
    }
    None
}

/// A place on the way and the price there.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Point {
    pub at: f64,
    pub price: f64,
}

/// `R6`: where the price touches a level from a point on; the point itself
/// where it does already.
fn touch(path: &[f64; 4], level: f64, up: bool, start: Option<Point>) -> Option<Point> {
    let origin = start.unwrap_or(Point {
        at: 0.0,
        price: path[0],
    });
    if !origin.price.is_finite() || !level.is_finite() {
        return None;
    }
    let reached = |p: f64| if up { p >= level } else { p <= level };
    if reached(origin.price) {
        return Some(origin);
    }
    let (mut price, mut at) = (origin.price, origin.at);
    for (l, &next) in path
        .iter()
        .enumerate()
        .skip((origin.at.floor() + 1.0).max(0.0) as usize)
    {
        if reached(next) {
            let part = (level - price) / (next - price);
            return Some(Point {
                at: at + (l as f64 - at) * part,
                price: level,
            });
        }
        (price, at) = (next, l as f64);
    }
    None
}

/// `sV`: a stop-limit order that was triggered: where it fills, if it does.
#[derive(Debug, Clone, Copy)]
pub struct StopLimit {
    pub fill: Option<Point>,
}

/// `fV`.
pub fn stop_limit(order: &Order, path: &[f64; 4], slack: f64) -> Option<StopLimit> {
    let (stop, limit) = (order.stop?, order.limit?);
    let verified = verified_limit(order, slack)?;
    let buying = order.direction == 1;
    let activation = match order.stop_triggered {
        true => Point {
            at: 0.0,
            price: path[0],
        },
        false => touch(path, stop, buying, None)?,
    };
    // At the point of activation itself the price there counts.
    let origin = {
        let reached = if !buying {
            activation.price >= verified
        } else {
            activation.price <= verified
        };
        activation.price.is_finite() && verified.is_finite() && reached
    };
    let fill = touch(path, verified, !buying, Some(activation)).map(|p| match origin {
        true => activation,
        false => Point {
            at: p.at,
            price: limit,
        },
    });
    Some(StopLimit { fill })
}

/// `Jm`: a limit is reached only so many ticks beyond it.
pub fn verified_limit(order: &Order, slack: f64) -> Option<f64> {
    order.limit.map(|l| l - f64::from(order.direction) * slack)
}

/// `cV`.
pub fn limit_reached(order: &Order, price: f64, limit: f64) -> bool {
    if order.direction == 1 {
        price <= limit
    } else {
        price >= limit
    }
}

/// `kS`.
pub fn stop_reached(order: &Order, price: f64) -> bool {
    order.stop.is_some_and(|stop| {
        if order.direction == 1 {
            price >= stop
        } else {
            price <= stop
        }
    })
}

/// `uV`: the orders at the close of a bar, in the order they fill.
pub fn at_close(orders: &[OrderRef], bar: i64, price: f64, slack: f64) -> Vec<OrderRef> {
    let waiting = |o: &&OrderRef| o.borrow().bar == bar && o.borrow().pending();
    let mut queue: Vec<OrderRef> = orders.iter().filter(waiting).cloned().collect();
    for o in &queue {
        let triggered = o.borrow().kind == OrderKind::StopLimit && stop_reached(&o.borrow(), price);
        if triggered {
            o.borrow_mut().stop_triggered = true;
        }
    }
    let rank = |o: &Order| match (o.kind, o.is_exit(), o.limit) {
        (OrderKind::Market, ..) => 0.0,
        (_, true, _) => 3.0,
        (_, _, None) => 1.0,
        _ => 2.0,
    };
    let distance = |o: &Order| {
        if o.kind == OrderKind::Market || o.is_exit() {
            return 0.0;
        }
        let level = verified_limit(o, slack).or(o.stop);
        (level.unwrap_or(price) - price).abs()
    };
    sort(&mut queue, &|a, b| {
        let (a, b) = (a.borrow(), b.borrow());
        first(&[rank(&a) - rank(&b), distance(&a) - distance(&b)])
    });
    queue
}

/// `xb`: what the extremes of a bar on ticks were as traded.
#[derive(Debug, Clone, Copy)]
pub enum Peaks {
    /// The bar is as traded.
    Same,
    Raw {
        ticks: Candle,
        raw: Candle,
    },
}

impl Peaks {
    fn at(&self, price: f64) -> f64 {
        match self {
            Peaks::Same => price,
            Peaks::Raw { ticks, raw } => {
                if price == ticks.high {
                    raw.high
                } else if price == ticks.low {
                    raw.low
                } else if price == ticks.open {
                    raw.open
                } else {
                    price
                }
            }
        }
    }
}

/// What a trailing stop follows (`vb`'s third argument).
#[derive(Debug, Clone, Copy)]
pub struct Following {
    pub from: Trail,
    pub arm: Option<f64>,
    pub offset: f64,
    pub dir: f64,
    pub tick: f64,
    /// `offGrid`: `None` where the symbol has no tick.
    pub peaks: Option<Peaks>,
}

/// Where a trailing stop fills.
#[derive(Debug, Clone, Copy)]
pub struct TrailFill {
    pub price: f64,
    pub at: f64,
    pub level: f64,
}

/// `vb`: a trailing stop along the rest of a bar's way.
pub fn trail(path: &[f64; 4], start: Point, f: &Following) -> (Option<TrailFill>, Trail) {
    let s = |h: f64| f.dir * h;
    let tick = f.tick;
    let stop = |h: f64| {
        let p = from_price(h, -f.dir * f.offset, tick);
        if f.peaks.is_none() || tick == 0.0 || tick.is_nan() {
            return p;
        }
        let d = p / tick;
        steps_of(
            if f.dir == 1.0 {
                (d + 1e-6).floor()
            } else {
                (d - 1e-6).ceil()
            },
            tick,
        )
    };
    let peak = |h: f64| f.peaks.map_or(h, |p| p.at(h));
    let (mut armed, mut c) = (f.from.armed, f.from.peak);
    let done = |fill: TrailFill, armed: bool, peak: f64| (Some(fill), Trail { armed, peak });
    let here = |level: f64| TrailFill {
        price: start.price,
        at: start.at,
        level,
    };
    let mut points = vec![start];
    for (h, &price) in path
        .iter()
        .enumerate()
        .skip((start.at.floor() + 1.0).max(0.0) as usize)
    {
        points.push(Point {
            at: h as f64,
            price,
        });
    }
    if armed && s(start.price) <= s(stop(c)) {
        return done(here(stop(c)), armed, c);
    }
    if armed && s(peak(start.price)) > s(c) {
        c = peak(start.price);
        if s(start.price) <= s(stop(c)) {
            return done(here(stop(c)), armed, c);
        }
    }
    if let Some(arm) = f.arm.filter(|_| !armed) {
        if s(start.price) >= s(arm) {
            armed = true;
            c = peak(start.price);
            if f.offset <= 0.0 && start.at > 0.0 {
                return done(here(start.price), armed, c);
            }
        }
    }
    for pair in points.windows(2) {
        let (p, d) = (pair[0], pair[1]);
        let place = |g: f64| {
            if p.price == d.price {
                p.at
            } else {
                p.at + (g - p.price) / (d.price - p.price) * (d.at - p.at)
            }
        };
        if s(d.price) > s(p.price) {
            if let Some(arm) = f.arm.filter(|arm| !armed && s(d.price) >= s(*arm)) {
                armed = true;
                c = arm;
                if f.offset <= 0.0 {
                    let fill = TrailFill {
                        price: arm,
                        at: place(arm),
                        level: arm,
                    };
                    return done(fill, armed, c);
                }
            }
            if armed && s(peak(d.price)) > s(c) {
                c = peak(d.price);
            }
        } else if armed && s(d.price) < s(p.price) {
            let g = stop(c);
            if s(d.price) <= s(g) {
                let fill = TrailFill {
                    price: g,
                    at: place(g),
                    level: g,
                };
                return done(fill, armed, c);
            }
        }
    }
    (None, Trail { armed, peak: c })
}

/// The nearer of two prices of one leg, for a trade in direction `dir`.
fn nearer(given: Option<f64>, ticks: Option<f64>, low: bool) -> Option<f64> {
    match (given, ticks) {
        (None, l) => l,
        (o, None) => o,
        (Some(o), Some(l)) => Some(if low {
            math_min([o, l])
        } else {
            math_max([o, l])
        }),
    }
}

/// `bd`: the prices at which an exit takes profit and stops a loss.
pub fn bracket(order: &Order, entry: f64, dir: f64, tick: f64) -> (Option<f64>, Option<f64>) {
    let profit = order.profit.map(|p| from_price(entry, dir * p, tick));
    let loss = order.loss.map(|l| from_price(entry, -dir * l, tick));
    let long = dir == 1.0;
    (
        nearer(order.limit, profit, long),
        nearer(order.stop, loss, !long),
    )
}

/// `s1`: the price a trailing stop starts from.
pub fn trail_start(order: &Order, entry: f64, dir: f64, tick: f64) -> Option<f64> {
    let points = order.trail_points.map(|p| from_price(entry, dir * p, tick));
    nearer(order.trail_price, points, dir == 1.0)
}

impl Broker {
    /// `t.pine?.syminfo?.mintick ?? 0.01`.
    pub(super) fn tick(&self) -> f64 {
        self.market.mintick.unwrap_or(0.01)
    }

    /// `wo`: a price on the symbol's ticks.
    pub fn on_tick(&self, price: f64) -> f64 {
        let Some(tick) = self.market.mintick.filter(|t| *t > 0.0) else {
            return price;
        };
        if !price.is_finite() {
            return price;
        }
        let steps = match (self.market.minmove, self.market.pricescale) {
            (Some(n), Some(i)) if n > 0.0 && i >= 1.0 && n / i == tick => price / (1.0 / i) / n,
            _ => price / tick,
        };
        steps_of(math_round(steps), tick)
    }

    pub(super) fn has_tick(&self) -> bool {
        self.market.mintick.is_some_and(|t| t != 0.0 && !t.is_nan())
    }

    /// `xb`.
    pub(super) fn peaks(&self) -> Option<Peaks> {
        if !self.has_tick() {
            return None;
        }
        Some(match self.raw {
            None => Peaks::Same,
            Some(raw) => Peaks::Raw {
                ticks: Candle {
                    open: self.on_tick(raw.open),
                    high: self.on_tick(raw.high),
                    low: self.on_tick(raw.low),
                    close: raw.close,
                },
                raw,
            },
        })
    }

    /// `hn`: what one unit of price is worth in the account's currency.
    pub fn point_value(&self) -> f64 {
        let value = self.market.pointvalue.unwrap_or(1.0);
        match self.rate.filter(|r| r.is_finite() && self.foreign()) {
            Some(rate) => value * rate,
            None => value,
        }
    }

    /// `iT`.
    fn smallest(&self) -> f64 {
        self.market.mincontract.filter(|c| *c > 0.0).unwrap_or(1e-6)
    }

    /// `Cl`: a size in whole contracts.
    pub fn contracts(&self, size: f64) -> f64 {
        if !size.is_finite() || size <= 0.0 {
            return 0.0;
        }
        let r = self.smallest();
        let n = (size / r * (1.0 + 1e-10)).floor();
        let digits = (-r.log10()).ceil().clamp(0.0, 10.0);
        to_fixed(n * r, digits as usize)
    }

    /// `i1`: a percentage of a position.
    pub(super) fn part(&self, size: f64, percent: f64) -> f64 {
        let part = self.contracts(size * percent / 100.0);
        math_min([size, math_max([self.smallest(), part])])
    }

    /// `Lc`: how far beyond a limit the price must go.
    pub(super) fn slack(&self) -> f64 {
        let e = self.config.limit_ticks;
        if !e.is_finite() || e <= 0.0 {
            0.0
        } else {
            e * self.tick()
        }
    }

    /// `Pl`.
    pub(super) fn slipped(&self, direction: f64, price: f64) -> f64 {
        let n = self.config.slippage;
        if n == 0.0 || n.is_nan() {
            return price;
        }
        let s = n * self.tick();
        if direction == 1.0 {
            price + s
        } else {
            price - s
        }
    }

    pub(super) fn margin_percent(&self, direction: f64) -> f64 {
        if direction == 1.0 {
            self.config.margin_long
        } else {
            self.config.margin_short
        }
    }

    /// `bb`: the size of an order. `signed`: what
    /// `strategy.default_entry_qty()` gives.
    pub(super) fn size(
        &self,
        qty: Option<f64>,
        direction: i32,
        price: f64,
        slip: bool,
        signed: bool,
    ) -> f64 {
        if let Some(qty) = qty.filter(|q| !q.is_nan()) {
            return self.contracts(qty.abs());
        }
        let c = self.point_value();
        let n = match slip {
            true => self.slipped(f64::from(direction), price),
            false => price,
        };
        let l = self.config.size_value;
        let u = match self.config.size {
            SizeKind::Fixed | SizeKind::Other => l,
            SizeKind::Cash => l / (n * c),
            SizeKind::Equity => {
                let margin = match direction {
                    -1 => self.config.margin_short,
                    _ => self.config.margin_long,
                };
                let h = if margin == 0.0 {
                    math_min([l, 100.0])
                } else {
                    l
                };
                let p = self.equity * h / 100.0;
                let d = n * c;
                let g = match self.config.fee_value {
                    v if v.is_nan() => 0.0,
                    v => v,
                };
                match self.config.fee {
                    FeeKind::PerContract => p / (d + g),
                    FeeKind::PerOrder => (p - g) / d,
                    _ => p / (d * (1.0 + g / 100.0)),
                }
            }
        };
        if signed && u < 0.0 {
            -self.contracts(-u)
        } else {
            self.contracts(u)
        }
    }

    /// `id`: the fee of an order.
    pub(super) fn fee(&self, qty: f64, price: f64) -> f64 {
        let s = self.config.fee_value;
        if s == 0.0 || s.is_nan() {
            return 0.0;
        }
        match self.config.fee {
            // `vS`.
            FeeKind::Percent => {
                let unit = trade_precision(price * self.point_value() * (s / 100.0));
                trade_precision(qty.abs() * unit)
            }
            FeeKind::PerContract => qty.abs() * s,
            FeeKind::PerOrder => s,
            FeeKind::Other => 0.0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn numbers_of_the_bundle() {
        assert_eq!(trade_precision(1.7901234405), 1.790123441);
        assert_eq!(trade_precision(-0.00012345678949), -0.0001234567895);
        assert_eq!(significant(99999.999999), 100000.0);
        assert_eq!(significant(1.23456789049), 1.23456789);
        assert_eq!(steps_of(3.0, 0.05), 0.15);
        assert_eq!(steps_of(7.0, 1e-7), 7e-7);
        assert_eq!(from_price(100.0, 3.0, 0.05), 100.15);
        assert_eq!(order_price(100.03, 1, true, 0.05), 100.05);
        assert_eq!(order_price(100.03, 1, false, 0.05), 100.0);
    }

    #[test]
    fn the_way_of_a_bar() {
        let bar = |open, high, low, close| Candle {
            open,
            high,
            low,
            close,
        };
        // As far both ways: the low first.
        assert_eq!(
            path_of(&bar(10.0, 11.0, 9.0, 10.0)),
            [10.0, 9.0, 11.0, 10.0]
        );
        let path = path_of(&bar(10.0, 11.0, 8.0, 9.0));
        assert_eq!(path, [10.0, 11.0, 8.0, 9.0]);
        assert_eq!(reached(&path, 10.5, true), Some(0.5));
        assert_eq!(reached(&path, 9.5, false), Some(1.5));
        assert_eq!(reached(&path, 12.0, true), None);
    }
}
