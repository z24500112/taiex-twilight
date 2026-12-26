// SPDX-License-Identifier: AGPL-3.0-only

//! What a strategy's run comes to once its last bar is done (`tx`, `rx`, `nx`
//! of the bundle), and its trades with what an open one is worth.

use super::{Broker, Row};
use crate::calendar::civil;
use crate::Bar;

/// `Math.pow`: the page's own in a browser, so that both engines agree there.
fn power(x: f64, y: f64) -> f64 {
    #[cfg(target_arch = "wasm32")]
    {
        #[link(wasm_import_module = "pine")]
        extern "C" {
            fn pow(x: f64, y: f64) -> f64;
        }
        // SAFETY: plain numbers in and out.
        unsafe { pow(x, y) }
    }
    #[cfg(not(target_arch = "wasm32"))]
    x.powf(y)
}

/// The figures of the account (`toStrategyState`); one that is no number is NaN.
#[derive(Debug, Clone, Copy)]
pub struct Summary {
    pub position: f64,
    pub average_price: f64,
    pub equity: f64,
    pub open_profit: f64,
    pub net_profit: f64,
    pub gross_profit: f64,
    pub gross_loss: f64,
    pub wins: f64,
    pub losses: f64,
    pub evens: f64,
    pub max_drawdown: f64,
    pub max_runup: f64,
    pub initial_capital: f64,
    pub cagr: f64,
    pub sharpe: f64,
    pub sortino: f64,
    pub held_profit: f64,
    pub held_percent: f64,
    pub outperformance: f64,
}

impl Broker {
    /// The end of a bar's fills: the equity of the month so far.
    pub(super) fn note_month(&mut self) {
        let time = self.now.open_time;
        if !time.is_finite() {
            return;
        }
        let (year, month, _) = civil((time / 86_400_000.0).floor());
        let month = year * 12.0 + month;
        match self.monthly.last_mut().filter(|(m, _)| *m == month) {
            Some((_, equity)) => *equity = self.equity,
            None => self.monthly.push((month, self.equity)),
        }
    }

    pub fn summary(&self, bars: &[Bar]) -> Summary {
        let (sharpe, sortino) = self.ratios();
        let held = match (self.first_entry_price, bars.last()) {
            (Some(entry), Some(last))
                if entry.is_finite() && last.close.is_finite() && entry != 0.0 =>
            {
                (last.close - entry) / entry
            }
            _ => f64::NAN,
        };
        let held_profit = self.initial_capital * held;
        Summary {
            position: self.position_size,
            average_price: self.position_avg_price,
            equity: self.equity,
            open_profit: self.openprofit,
            net_profit: self.netprofit,
            gross_profit: self.grossprofit,
            gross_loss: self.grossloss,
            wins: self.wins,
            losses: self.losses,
            evens: self.evens,
            max_drawdown: self.max_drawdown,
            max_runup: self.max_runup,
            initial_capital: self.initial_capital,
            cagr: self.yearly_growth(bars),
            sharpe,
            sortino,
            held_profit,
            held_percent: held * 100.0,
            outperformance: self.netprofit - held_profit,
        }
    }

    /// `sharpe_ratio` and `sortino_ratio`, of the months' returns.
    fn ratios(&self) -> (f64, f64) {
        let equities: Vec<f64> = std::iter::once(self.initial_capital)
            .chain(self.monthly.iter().map(|(_, e)| *e))
            .collect();
        let returns: Vec<f64> = equities
            .windows(2)
            .filter(|w| w[0] != 0.0 && w[0].is_finite() && w[1].is_finite())
            .map(|w| w[1] / w[0] - 1.0)
            .collect();
        if returns.len() < 2 {
            return (0.0, 0.0);
        }
        let count = returns.len() as f64;
        let free = self.config.risk_free_rate / 100.0 / 12.0;
        let mean = returns.iter().fold(0.0, |f, d| f + d) / count;
        let over = mean - free;
        let squares = |of: &dyn Fn(f64) -> f64| {
            let sum = returns.iter().fold(0.0, |f, d| f + of(*d) * of(*d));
            (sum / count).sqrt()
        };
        let all = squares(&|d| d - mean);
        let below = squares(&|d| f64::min(0.0, d - free));
        let ratio = |deviation: f64| match deviation > 0.0 {
            true => over / deviation,
            false => 0.0,
        };
        (ratio(all), ratio(below))
    }

    /// `cagr`.
    fn yearly_growth(&self, bars: &[Bar]) -> f64 {
        let (Some(first), Some(last)) = (bars.first(), bars.last()) else {
            return f64::NAN;
        };
        let capital = self.initial_capital;
        let end = capital + self.netprofit;
        let days = (last.time - first.time) / 86_400_000.0;
        if days.is_nan() || days < 1.0 || !capital.is_finite() || !end.is_finite() || capital == 0.0
        {
            return f64::NAN;
        }
        100.0 * (power(end / capital, 1.0 / (days / 365.0)) - 1.0)
    }

    /// `stockOpenTradeProfit`: what an open trade is worth at a price, its fees
    /// taken off.
    pub fn open_trade_profit(&self, row: &Row, price: f64) -> Option<f64> {
        if !price.is_finite() {
            return None;
        }
        let gross = (price - row.entry_price) * row.size * self.point_value();
        Some(gross - row.commission - self.fee(row.size, price))
    }
}
