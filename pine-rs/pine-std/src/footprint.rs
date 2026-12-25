// SPDX-License-Identifier: AGPL-3.0-only

//! What `request.footprint()` gives (PineTS 0.13.1, Copyright (C) 2026 LuxAlgo:
//! `FootprintObject` and `VolumeRowObject`, `_m` and `ym` in the bundle, with
//! the changes `web/pine-worker-build.ts` makes for Taiwanese prices): the
//! volume of a bar by rows of prices, and the functions that read it.
//!
//! Both are objects of a type of their own ([`FOOTPRINT`], [`VOLUME_ROW`]) whose
//! fields a script cannot name.

use std::collections::BTreeMap;
use std::rc::Rc;

use pine_num::js::math_round;
use pine_vm::ir::CallSite;
use pine_vm::object::{ElemKind, Object, PineArray, UdtObject, FOOTPRINT, VOLUME_ROW};
use pine_vm::{RunError, State, Value};

/// The fields, kept under names no script can write.
pub const FOOTPRINT_FIELDS: [&str; 9] = [
    " rows", " buy", " sell", " total", " delta", " poc", " vah", " val", " ticks",
];
pub const ROW_FIELDS: [&str; 8] = [
    " up", " down", " buy", " sell", " total", " delta", " bought", " sold",
];

/// What traded at a price.
#[derive(Debug, Clone, Copy)]
pub struct Level {
    pub price: f64,
    pub buy: f64,
    pub sell: f64,
}

/// The arguments of the call and what the symbol says about its prices.
#[derive(Debug, Clone, Copy)]
pub struct Rows {
    pub ticks: f64,
    pub mintick: f64,
    pub value_area: f64,
    pub imbalance: f64,
    /// A Taiwanese symbol: the rows are those with volume, their prices worked
    /// out from `pricescale` and `minmove`.
    pub taiwan: bool,
    pub pricescale: f64,
    pub minmove: f64,
}

const NEAR: f64 = 1e-10;

/// `FootprintObject.build(context, levels, options, candle)`; na without rows
/// or with more than 2000.
pub fn build(levels: &[Level], o: &Rows, low: f64, high: f64) -> Value {
    let size = o.ticks * o.mintick;
    let row_of = |price: f64| (math_round(price / o.mintick) / o.ticks).floor();
    // By row, whose numbers are whole.
    let mut volumes: BTreeMap<i64, (f64, f64)> = BTreeMap::new();
    for l in levels.iter().filter(|l| l.price.is_finite()) {
        let finite = |v: f64| if v.is_finite() { v } else { 0.0 };
        let row = volumes.entry(row_of(l.price) as i64).or_default();
        row.0 += finite(l.buy);
        row.1 += finite(l.sell);
    }
    let (Some((&first, _)), Some((&last, _))) =
        (volumes.first_key_value(), volumes.last_key_value())
    else {
        return Value::NA;
    };
    let (mut first, mut last) = (first as f64, last as f64);
    if low.is_finite() && high.is_finite() && low <= high {
        first = first.min(row_of(low));
        let top = ((math_round(high / o.mintick) - 1.0) / o.ticks).floor();
        last = last.max(first).max(top);
    }
    let count = match o.taiwan {
        true => volumes.len() as f64,
        false => last - first + 1.0,
    };
    if count > 2000.0 {
        return Value::NA;
    }
    let n = count as usize;
    let rows: Vec<f64> = match o.taiwan {
        true => volumes.keys().map(|k| *k as f64).collect(),
        false => (0..n).map(|i| first + i as f64).collect(),
    };
    let quoted = o.taiwan && o.pricescale > 0.0 && o.minmove > 0.0;
    let price = |row: f64| match quoted {
        true => row * o.ticks * (1.0 / o.pricescale) * o.minmove,
        false => row * size,
    };
    let traded: Vec<(f64, f64)> = rows
        .iter()
        .map(|r| volumes.get(&(*r as i64)).copied().unwrap_or_default())
        .collect();
    let totals: Vec<f64> = traded.iter().map(|(b, s)| b + s).collect();
    let (mut buy, mut sell) = (0.0, 0.0);
    for (b, s) in &traded {
        buy += b;
        sell += s;
    }
    let most = totals[1..].iter().fold(totals[0], |m, t| match *t > m {
        true => *t,
        false => m,
    });
    // The point of control: the largest, the one nearest to the middle.
    let middle = (count - 1.0) / 2.0;
    let mut control: Option<usize> = None;
    for (i, t) in totals.iter().enumerate() {
        if t + NEAR < most {
            continue;
        }
        let nearer = |c: usize| (i as f64 - middle).abs() < (c as f64 - middle).abs() - NEAR;
        if control.is_none_or(nearer) {
            control = Some(i);
        }
    }
    let control = control.unwrap_or(0);
    // The value area grows on the side with more volume.
    let total = buy + sell;
    let share = match o.value_area.is_nan() {
        true => 0.0,
        false => o.value_area,
    };
    let wanted = match total > 0.0 {
        true => total * share / 100.0 + 0.01,
        false => 0.0,
    };
    let (mut lo, mut hi, mut held) = (control, control, totals[control]);
    while lo > 0 || hi < n - 1 {
        let above = (hi < n - 1).then(|| totals[hi + 1]);
        let below = (lo > 0).then(|| totals[lo - 1]);
        let up = match (above, below) {
            (Some(a), Some(b)) if (a - b).abs() <= NEAR => hi + 1 - control <= control + 1 - lo,
            (Some(a), Some(b)) => a > b,
            (a, _) => a.is_some(),
        };
        let next = if up { above } else { below }.unwrap_or(f64::NEG_INFINITY);
        if held + next > wanted {
            break;
        }
        held += next;
        match up {
            true => hi += 1,
            false => lo -= 1,
        }
    }
    // `Math.max`, NaN with NaN.
    let factor = match o.imbalance.is_nan() {
        true => f64::NAN,
        false => (o.imbalance / 100.0).max(1.0),
    };
    let outweighs = |a: f64, b: f64| match o.taiwan {
        true => a > factor * b,
        false => a + NEAR >= factor * b,
    };
    let names: Rc<[Rc<str>]> = ROW_FIELDS.map(Rc::from).into();
    let made: Vec<Value> = (0..n)
        .map(|i| {
            let (b, s) = traded[i];
            let bought = i > 0 && b > 0.0 && outweighs(b, traded[i - 1].1);
            let sold = i + 1 < n && s > 0.0 && outweighs(s, traded[i + 1].0);
            let values = vec![
                Value::Num(price(rows[i] + 1.0)),
                Value::Num(price(rows[i])),
                Value::Num(b),
                Value::Num(s),
                Value::Num(b + s),
                Value::Num(b - s),
                Value::Bool(bought),
                Value::Bool(sold),
            ];
            UdtObject::new(VOLUME_ROW, Rc::clone(&names), values).into_value()
        })
        .collect();
    let row = |i: usize| made[i].clone();
    // Without a list a row is found by its number.
    let place = match o.taiwan {
        true => f64::NAN,
        false => first,
    };
    let place = PineArray::new(vec![Value::Num(size), Value::Num(place)], ElemKind::Any);
    let (at, high, low) = (row(control), row(hi), row(lo));
    let values = vec![
        PineArray::new(made, ElemKind::Any).into_value(),
        Value::Num(buy),
        Value::Num(sell),
        Value::Num(total),
        Value::Num(buy - sell),
        at,
        high,
        low,
        place.into_value(),
    ];
    UdtObject::new(FOOTPRINT, FOOTPRINT_FIELDS.map(Rc::from).into(), values).into_value()
}

/// `footprint.poc(id)`, `volume_row.delta(id)`, ...: the site's name says which.
pub fn read(_: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let (space, member) = site.name.split_once('.').unwrap_or(("", &site.name));
    let udt = match space {
        "footprint" => FOOTPRINT,
        _ => VOLUME_ROW,
    };
    // On na an error, whose text depends on what the JavaScript engine knows of
    // the variable; or none, and `undefined`.
    let Some(Value::Obj(object)) = args.first() else {
        return Err(RunError::new(format!(
            "not supported yet: {}() of na at {}:0",
            site.name, site.line
        )));
    };
    let object = object.borrow();
    let values = match &*object {
        Object::Udt(o) if o.udt == udt => &o.values,
        _ => return Err(RunError::new(format!("{}() of another object", site.name))),
    };
    let field = |names: &[&str], name: &str| {
        let i = names.iter().position(|n| n.trim_start() == name);
        i.map_or(Value::NA, |i| values[i].clone())
    };
    let volume = |names: &[&str]| match member {
        "buy_volume" => field(names, "buy"),
        "sell_volume" => field(names, "sell"),
        "total_volume" => field(names, "total"),
        name => field(names, name),
    };
    if udt == VOLUME_ROW {
        return Ok(match member {
            "up_price" => field(&ROW_FIELDS, "up"),
            "down_price" => field(&ROW_FIELDS, "down"),
            "has_buy_imbalance" => field(&ROW_FIELDS, "bought"),
            "has_sell_imbalance" => field(&ROW_FIELDS, "sold"),
            _ => volume(&ROW_FIELDS),
        });
    }
    let rows = elements(&values[0]);
    Ok(match member {
        "rows" => PineArray::new(rows, ElemKind::Any).into_value(),
        "get_row_by_price" => {
            let Some(Value::Num(price)) = args.get(1) else {
                return Ok(Value::NA);
            };
            let sizes = elements(&values[8]);
            let (size, first) = (number(&sizes[0]), number(&sizes[1]));
            row_at(&rows, *price, size, first)
        }
        _ => volume(&FOOTPRINT_FIELDS),
    })
}

/// `get_row_by_price(price)`.
fn row_at(rows: &[Value], price: f64, size: f64, first: f64) -> Value {
    if !price.is_finite() {
        return Value::NA;
    }
    if !first.is_nan() {
        let i = (price / size + 1e-6).floor() - first;
        return match i >= 0.0 && i < rows.len() as f64 {
            true => rows[i as usize].clone(),
            false => Value::NA,
        };
    }
    let (mut from, mut to) = (0, rows.len());
    while from < to {
        let i = (from + to) / 2;
        let Value::Obj(row) = &rows[i] else {
            return Value::NA;
        };
        let (up, down) = match &*row.borrow() {
            Object::Udt(o) => (number(&o.values[0]), number(&o.values[1])),
            _ => return Value::NA,
        };
        if price < down {
            to = i;
        } else if price >= up {
            from = i + 1;
        } else {
            return rows[i].clone();
        }
    }
    Value::NA
}

fn elements(v: &Value) -> Vec<Value> {
    match v {
        Value::Obj(o) => match &*o.borrow() {
            Object::Array(a) => a.items.clone(),
            _ => Vec::new(),
        },
        _ => Vec::new(),
    }
}

fn number(v: &Value) -> f64 {
    v.as_num().unwrap_or(f64::NAN)
}
