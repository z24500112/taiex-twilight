// SPDX-License-Identifier: AGPL-3.0-only

//! The arguments of `indicator()`, `strategy()` and `library()` in
//! TradingView's positional order (`web/src/pine-declaration.ts:5-9`).

use super::tree::{Id, Tree, K};
use super::Fail;

pub const INDICATOR: &[&str] = &[
    "title",
    "shorttitle",
    "overlay",
    "format",
    "precision",
    "scale",
    "max_bars_back",
    "timeframe",
    "timeframe_gaps",
    "explicit_plot_zorder",
    "max_lines_count",
    "max_labels_count",
    "max_boxes_count",
    "calc_bars_count",
    "max_polylines_count",
    "dynamic_requests",
    "behind_chart",
];

pub const STRATEGY: &[&str] = &[
    "title",
    "shorttitle",
    "overlay",
    "format",
    "precision",
    "scale",
    "pyramiding",
    "calc_on_order_fills",
    "calc_on_every_tick",
    "max_bars_back",
    "backtest_fill_limits_assumption",
    "default_qty_type",
    "default_qty_value",
    "initial_capital",
    "currency",
    "slippage",
    "commission_type",
    "commission_value",
    "process_orders_on_close",
    "close_entries_rule",
    "margin_long",
    "margin_short",
    "explicit_plot_zorder",
    "max_lines_count",
    "max_labels_count",
    "max_boxes_count",
    "calc_bars_count",
    "risk_free_rate",
    "use_bar_magnifier",
    "fill_orders_on_standard_ohlc",
    "max_polylines_count",
    "dynamic_requests",
    "behind_chart",
];

pub const LIBRARY: &[&str] = &["title", "overlay", "dynamic_requests"];

pub fn parameters(kind: &str) -> Option<&'static [&'static str]> {
    match kind {
        "indicator" => Some(INDICATOR),
        "strategy" => Some(STRATEGY),
        "library" => Some(LIBRARY),
        _ => None,
    }
}

/// `bindDeclaration`: the call's arguments as one object of named ones.
pub fn bind(t: &mut Tree, call: Id, kind: &str) -> Result<Id, Fail> {
    let names = parameters(kind).expect("a declaration");
    let args = t[call].list.clone();
    let named = t.named(&args);
    let positional = &args[..args.len() - usize::from(named.is_some())];
    if positional.len() > names.len() {
        return Err(Fail::Other(format!("{kind}() 的位置參數過多")));
    }
    let mut properties: Vec<Id> = positional
        .iter()
        .zip(names)
        .map(|(value, name)| t.property(name, *value))
        .collect();
    if let Some(named) = named {
        properties.extend(t[named].list.iter().copied());
    }
    for (i, p) in properties.iter().enumerate() {
        let name = t.key(*p);
        if properties[..i].iter().any(|q| t.key(*q) == name) {
            return Err(Fail::Other(format!("{kind}() 重複指定 {name}")));
        }
    }
    Ok(t.object(properties))
}

/// `argumentsFor(node, names)`: the last argument given for a name.
pub fn argument(t: &Tree, call: Id, names: &[&str], name: &str) -> Option<Id> {
    let mut found = None;
    for (i, a) in t[call].list.iter().enumerate() {
        if t[*a].k == K::ObjectExpression {
            for p in &t[*a].list {
                if t.key(*p) == name {
                    found = t[*p].b;
                }
            }
        } else if names.get(i) == Some(&name) {
            found = Some(*a);
        }
    }
    found
}
