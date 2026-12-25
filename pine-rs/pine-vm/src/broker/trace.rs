// SPDX-License-Identifier: AGPL-3.0-only

//! The broker's state after a bar, for the comparison with the JavaScript
//! engine (`--strategy` of `pine-host`, `strategy` of `tools/engine-oracle.cjs`).

use super::{Broker, Category, OrderKind, Row, Text};

/// A value of the trace.
#[derive(Debug, Clone)]
pub enum Cell {
    Undef,
    Num(f64),
    Bool(bool),
    Text(Text),
    List(Vec<Cell>),
}

impl From<f64> for Cell {
    fn from(n: f64) -> Cell {
        Cell::Num(n)
    }
}

impl From<Option<f64>> for Cell {
    fn from(n: Option<f64>) -> Cell {
        n.map_or(Cell::Undef, Cell::Num)
    }
}

impl From<i64> for Cell {
    fn from(n: i64) -> Cell {
        Cell::Num(n as f64)
    }
}

impl From<&Text> for Cell {
    fn from(t: &Text) -> Cell {
        Cell::Text(t.clone())
    }
}

impl From<&str> for Cell {
    fn from(t: &str) -> Cell {
        Cell::Text(Text::from(t))
    }
}

macro_rules! list {
    ($($e:expr),* $(,)?) => { Cell::List(vec![$(Cell::from($e)),*]) };
}

fn closed(t: &Row) -> Cell {
    list![
        i64::from(t.id),
        &t.entry_id,
        &t.entry_comment,
        t.entry_price,
        t.entry_bar,
        t.entry_time,
        t.size,
        t.commission,
        t.entry_commission,
        t.max_drawdown,
        t.max_runup,
        t.drawdown_percent,
        t.runup_percent,
        t.exit_price,
        t.exit_bar,
        t.exit_time,
        &t.exit_id,
        &t.exit_comment,
        t.profit,
    ]
}

impl Broker {
    /// What the bar left: the account, the orders, the open trades, the ledger,
    /// the trades closed on it.
    pub fn trace(&self) -> Cell {
        let figures = list![
            self.position_size,
            self.position_avg_price,
            &self.position_entry_name,
            self.equity,
            self.netprofit,
            self.grossprofit,
            self.grossloss,
            self.openprofit,
            self.max_drawdown,
            self.max_runup,
            self.equity_peak,
            self.equity_trough,
            self.max_drawdown_percent,
            self.max_runup_percent,
            self.wins,
            self.losses,
            self.evens,
            self.wins_profit,
            self.losses_loss,
            self.max_held[0],
            self.max_held[1],
            self.max_held[2],
            self.closed.len() as f64,
        ];
        let orders = self.pending.iter().map(|o| {
            let o = o.borrow();
            let kind = match o.kind {
                OrderKind::Market => "market",
                OrderKind::Limit => "limit",
                OrderKind::Stop => "stop",
                OrderKind::StopLimit => "stop-limit",
            };
            let category = match o.category {
                Category::None => "",
                Category::Entry => "entry",
                Category::Exit => "exit",
            };
            let mut cells = vec![
                Cell::from(&o.id),
                Cell::from(i64::from(o.direction)),
                Cell::from(o.qty),
                Cell::from(kind),
                Cell::from(o.limit),
                Cell::from(o.stop),
                Cell::from(o.bar),
                Cell::from(category),
                Cell::from(&o.from_entry),
                Cell::from(o.profit),
                Cell::from(o.loss),
                Cell::from(o.trail_price),
                Cell::from(o.trail_points),
                Cell::from(o.trail_offset),
                Cell::from(o.base_qty),
            ];
            cells.push(Cell::Bool(o.stop_triggered));
            Cell::List(cells)
        });
        let trades = self.trades.iter().map(|t| {
            let t = t.borrow();
            list![
                i64::from(t.id),
                &t.entry_id,
                &t.entry_comment,
                t.entry_price,
                t.entry_bar,
                t.entry_time,
                t.size,
                t.commission,
                t.max_drawdown,
                t.max_runup,
            ]
        });
        let ledger = self.ledger.iter().map(|e| {
            let e = e.borrow();
            list![
                &e.entry_id,
                e.entry_price,
                e.qty,
                e.commission,
                e.marks.fav,
                e.marks.adv,
            ]
        });
        let on_bar = self
            .closed
            .iter()
            .rev()
            .take_while(|t| t.exit_bar == self.now.idx)
            .count();
        let rows = &self.closed[self.closed.len() - on_bar..];
        Cell::List(vec![
            figures,
            Cell::List(orders.collect()),
            Cell::List(trades.collect()),
            Cell::List(ledger.collect()),
            Cell::List(rows.iter().map(closed).collect()),
        ])
    }
}
