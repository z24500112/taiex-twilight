// SPDX-License-Identifier: AGPL-3.0-only

//! What the interpreter needs of `request.security()` (M3,
//! `pine-rs/DESIGN-M3.md`): the trait a chart's run asks for a request's
//! value (implemented by `pine-request`, which runs the slice on the
//! requested bars), and the column of values a slice's run captures.

use std::rc::Rc;

use std::time::Duration;

use crate::interp::{Frame, RunError, SessionYear, State, MAIN};
use crate::ir::{DataKind, RequestOption, RequestSite};
use crate::object::{snapshot, Object};
use crate::value::Value;
use crate::BarData;

/// The requests of a run, shared by all its contexts.
pub trait Requests<'p> {
    /// The value of a `request.security()` or `request.security_lower_tf()` call
    /// on the running bar.
    fn security(&self, call: &SecurityCall<'_, 'p>) -> Result<Value, RunError>;

    /// The days of a year of the exchange's calendar; `None`: not in this pass.
    fn calendar(&self, year: i64) -> Result<Option<Rc<SessionYear>>, RunError>;

    /// Which values the requests of the chart gave last, for [`Requests::take_back`]: the
    /// bar about to run is still forming and is updated.
    fn keep_given(&self) {}

    fn take_back(&self) {}

    /// The run goes on, on these bars: what was requested for it does too, where it is
    /// asked for.
    fn updated(&self, _bars: &Rc<BarData>) {}

    /// The value of a request of company or economic data on the running bar.
    fn data(&self, call: &DataCall<'_>) -> Result<f64, RunError>;

    /// The value of `request.footprint()` on the running bar.
    fn footprint(&self, call: &DataCall<'_>) -> Result<Value, RunError>;

    /// `dividends.future_*`, `earnings.future_*`.
    fn forecast(&self, space: &str, field: &str) -> Result<f64, RunError>;

    /// What one unit of the symbol's currency is worth in the account's at the
    /// opening of the running bar; na where the rates are not known yet.
    fn account_rate(&self, from: &str, to: &str, state: &State) -> Result<f64, RunError>;

    /// The finer bars of the chart's own for `use_bar_magnifier`; `None` within a
    /// request, and where they cannot be read.
    fn finer(&self, timeframe: &str, state: &State) -> Option<Rc<BarData>>;

    /// How long the reads and the runs on requested bars took so far: no
    /// part of the time a loop around a request may take.
    fn elapsed(&self) -> Duration;
}

/// One execution of a call.
pub struct SecurityCall<'a, 'p> {
    /// The site's index in its program, and the site.
    pub index: u32,
    pub site: &'p RequestSite,
    pub symbol: &'a Value,
    pub timeframe: &'a Value,
    /// The `calc_bars_count` argument.
    pub depth: Option<&'a Value>,
    /// The `currency` argument.
    pub currency: Option<&'a Value>,
    pub flags: Flags,
    /// The operand's value here is an object: the JavaScript engine takes it
    /// for the named arguments (`remaining_options`), and none behind it
    /// counts.
    pub bare: bool,
    /// The calling run: its bars and the bar it is on.
    pub state: &'a State,
    /// The frame the call runs in ([`MAIN`] for the script's body): one per
    /// call path.
    pub frame: u32,
    pub frames: &'a [Frame],
}

/// One execution of a request of data ([`crate::ir::Expr::Data`]).
pub struct DataCall<'a> {
    pub kind: DataKind,
    /// The call's site in its program.
    pub site: u32,
    /// By parameter, `undefined` for one left out.
    pub args: &'a [Value],
    pub state: &'a State,
    pub frame: u32,
    pub frames: &'a [Frame],
}

impl DataCall<'_> {
    /// `context.peekId()`: the written calls that lead to the function the call
    /// is in; two calls in one function are the same request for the limit.
    pub fn path(&self) -> Vec<u32> {
        path(self.frames, self.frame)
    }
}

/// The arguments of a call that are on or off.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Flags {
    pub gaps: bool,
    pub lookahead: bool,
    pub ignore_symbol: bool,
    pub ignore_timeframe: bool,
    /// The one of `gaps` and `lookahead` that is no constant of `barmerge`.
    pub wrong: Option<&'static str>,
}

impl Flags {
    pub fn of(site: &RequestSite) -> Flags {
        let lower = site.intrabars.as_ref();
        Flags {
            gaps: site.gaps,
            lookahead: site.lookahead,
            ignore_symbol: site.ignore_invalid,
            ignore_timeframe: lower.is_some_and(|l| l.ignore_timeframe),
            wrong: None,
        }
    }

    /// A computed argument.
    pub fn set(&mut self, option: RequestOption, value: &Value) {
        let mut merge = |name: &'static str| match value {
            Value::Str(s) => match s.as_str().strip_prefix(name) {
                Some("_on") => true,
                Some("_off") => false,
                _ => {
                    self.wrong = self.wrong.or(Some(name));
                    false
                }
            },
            Value::Undef => false,
            _ => {
                self.wrong = self.wrong.or(Some(name));
                false
            }
        };
        match option {
            RequestOption::Gaps => self.gaps = merge("gaps"),
            RequestOption::Lookahead => self.lookahead = merge("lookahead"),
            RequestOption::IgnoreSymbol => self.ignore_symbol = matches!(value, Value::Bool(true)),
            RequestOption::IgnoreTimeframe => self.ignore_timeframe = value.truthy(),
            RequestOption::Count | RequestOption::Currency => {}
        }
    }
}

impl SecurityCall<'_, '_> {
    /// The written calls that lead to the site, from the script's body.
    pub fn path(&self) -> Vec<u32> {
        path(self.frames, self.frame)
    }
}

/// The written calls that lead to a frame (`$$.id`).
pub(crate) fn path(frames: &[Frame], mut frame: u32) -> Vec<u32> {
    let mut out = Vec::new();
    while frame != MAIN {
        let f = &frames[frame as usize];
        out.push(f.call);
        frame = f.caller;
    }
    out.reverse();
    out
}

/// The values of a request's expression, one per requested bar
/// (`params[pN]` of the secondary context, `stockCapturesRequest`; §M1.8):
/// numbers and booleans in plain columns, one per tuple slot.
#[derive(Debug, Default)]
pub struct Captured {
    /// The number of tuple slots; `None`: one value.
    width: Option<usize>,
    columns: Vec<Column>,
    /// The bars written so far; those before `first` were never captured.
    len: usize,
    first: usize,
}

#[derive(Debug)]
enum Column {
    Num(Vec<f64>),
    /// Booleans; [`NA`] where there is none.
    Bool(Vec<u8>),
    /// Anything else (texts, colours, `undefined` in a tuple; objects and
    /// collections, copied when they are captured and shared from then on).
    Any(Vec<Value>),
}

const NA: u8 = 2;

impl Column {
    fn len(&self) -> usize {
        match self {
            Column::Num(v) => v.len(),
            Column::Bool(v) => v.len(),
            Column::Any(v) => v.len(),
        }
    }

    /// The column holds values of this kind from now on.
    fn admit(&mut self, value: &Value) {
        let fits = match (&*self, value) {
            (Column::Any(_), _) | (Column::Num(_), Value::Num(_)) => true,
            (Column::Bool(_), Value::Bool(_)) => true,
            (Column::Bool(_), Value::Num(n)) => n.is_nan(),
            _ => false,
        };
        if fits {
            return;
        }
        *self = match (&*self, value) {
            (Column::Num(v), Value::Bool(_)) if v.iter().all(|n| n.is_nan()) => {
                let mut column = Vec::with_capacity(v.capacity());
                column.resize(v.len(), NA);
                Column::Bool(column)
            }
            (column, _) => {
                let mut values = Vec::with_capacity(match column {
                    Column::Num(v) => v.capacity(),
                    Column::Bool(v) => v.capacity(),
                    Column::Any(v) => v.capacity(),
                });
                values.extend((0..column.len()).map(|i| column.get(i)));
                Column::Any(values)
            }
        };
    }

    fn put(&mut self, idx: usize, value: &Value) {
        // The bars the statement did not run on repeat the last value (the
        // carry); before the first capture there is none.
        fn write<T: Clone>(v: &mut Vec<T>, idx: usize, value: T, none: T) {
            if v.len() > idx {
                v[idx] = value;
            } else {
                let last = v.last().cloned().unwrap_or(none);
                v.resize(idx, last);
                v.push(value);
            }
        }
        self.admit(value);
        match (self, value) {
            (Column::Num(v), value) => write(v, idx, value.as_num().unwrap_or(f64::NAN), f64::NAN),
            (Column::Bool(v), Value::Bool(b)) => write(v, idx, u8::from(*b), NA),
            (Column::Bool(v), _) => write(v, idx, NA, NA),
            (Column::Any(v), value) => write(v, idx, value.clone(), Value::NA),
        }
    }

    fn get(&self, idx: usize) -> Value {
        match self {
            Column::Num(v) => Value::Num(v[idx]),
            Column::Bool(v) => match v[idx] {
                NA => Value::NA,
                b => Value::Bool(b == 1),
            },
            Column::Any(v) => v[idx].clone(),
        }
    }
}

impl Captured {
    /// A store for `bars` requested bars.
    pub fn new(width: Option<usize>, bars: usize) -> Captured {
        let columns = (0..width.unwrap_or(1))
            .map(|_| Column::Num(Vec::with_capacity(bars)))
            .collect();
        Captured {
            width,
            columns,
            len: 0,
            first: usize::MAX,
        }
    }

    /// The operand's value on bar `idx` (again, when the bar runs it twice).
    pub fn write(&mut self, idx: usize, value: &Value) -> Result<(), RunError> {
        self.first = self.first.min(idx);
        self.len = idx + 1;
        // One object in two slots of a tuple stays one.
        fn holds(v: &Value) -> bool {
            match v {
                Value::Obj(_) => true,
                Value::Tuple(items) => items.iter().any(holds),
                _ => false,
            }
        }
        let copied;
        let value = match holds(value) {
            true => {
                copied = snapshot(value)?;
                &copied
            }
            false => value,
        };
        match (self.width, value) {
            (None, value) => {
                // `params[pN]?.[i] ?? NaN`.
                let value = match value {
                    Value::Undef | Value::Null => &Value::NA,
                    v => v,
                };
                self.columns[0].put(idx, value);
            }
            (Some(_), Value::Tuple(items)) => {
                // A function's tuple is `[[a, b]]`.
                let items = match items.first() {
                    Some(Value::Tuple(inner)) => inner,
                    _ => items,
                };
                for (k, column) in self.columns.iter_mut().enumerate() {
                    column.put(idx, items.get(k).unwrap_or(&Value::Undef));
                }
            }
            // A tuple that was not returned is na in every slot.
            (Some(_), _) => {
                for column in &mut self.columns {
                    column.put(idx, &Value::NA);
                }
            }
        }
        Ok(())
    }

    /// Takes back what bar `idx` and those after it gave: they are run again.
    pub fn cut(&mut self, idx: usize) {
        self.len = self.len.min(idx);
        for column in &mut self.columns {
            match column {
                Column::Num(v) => v.truncate(self.len),
                Column::Bool(v) => v.truncate(self.len),
                Column::Any(v) => v.truncate(self.len),
            }
        }
        if self.first >= idx {
            self.first = usize::MAX;
        }
    }

    /// What the values are made of now, the parts of their objects too: another
    /// number once one of these was written into.
    pub fn digest(&self) -> u64 {
        use std::hash::{DefaultHasher, Hash, Hasher};
        fn add(value: &Value, seen: &mut Vec<*const ()>, out: &mut DefaultHasher) {
            std::mem::discriminant(value).hash(out);
            match value {
                Value::Num(n) => n.to_bits().hash(out),
                Value::Bool(b) => b.hash(out),
                Value::Str(s) => s.as_str().hash(out),
                Value::Tuple(items) => items.iter().for_each(|v| add(v, seen, out)),
                Value::Obj(object) => {
                    let place: *const () = std::rc::Rc::as_ptr(object).cast();
                    if let Some(i) = seen.iter().position(|p| *p == place) {
                        return i.hash(out);
                    }
                    seen.push(place);
                    match &*object.borrow() {
                        Object::Udt(o) => o.values.iter().for_each(|v| add(v, seen, out)),
                        Object::Array(a) => {
                            a.items.len().hash(out);
                            a.items.iter().for_each(|v| add(v, seen, out));
                        }
                        Object::Map(m) => {
                            for (k, v) in m.entries.iter().flatten() {
                                add(k, seen, out);
                                add(v, seen, out);
                            }
                        }
                        Object::Matrix(m) => {
                            for row in &m.rows {
                                row.len().hash(out);
                                row.iter().for_each(|v| add(v, seen, out));
                            }
                        }
                        _ => {}
                    }
                }
                _ => {}
            }
        }
        let mut out = DefaultHasher::new();
        for column in &self.columns {
            if let Column::Any(values) = column {
                for v in values {
                    // One object shared by two bars is written into on both.
                    add(v, &mut Vec::new(), &mut out);
                }
            }
        }
        out.finish()
    }

    /// The bars captured (the last one's value holds for those after it).
    pub fn len(&self) -> usize {
        self.len
    }

    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The value of requested bar `idx`.
    pub fn get(&self, idx: usize) -> Value {
        if idx < self.first || self.len == 0 {
            return Value::NA;
        }
        let idx = idx.min(self.len - 1);
        debug_assert!(self.columns.iter().all(|c| c.len() == self.len));
        match self.width {
            None => self.columns[0].get(idx),
            Some(_) => {
                let items: Vec<Value> = self.columns.iter().map(|c| c.get(idx)).collect();
                Value::tuple(items)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn num(v: Value) -> f64 {
        v.as_num().unwrap()
    }

    #[test]
    fn carries_between_captures() {
        let mut c = Captured::new(None, 6);
        c.write(1, &Value::Num(5.0)).expect("written");
        c.write(4, &Value::Num(7.0)).expect("written");
        c.write(4, &Value::Num(8.0)).expect("written");
        assert!(num(c.get(0)).is_nan());
        assert_eq!(
            [1, 2, 3, 4, 5].map(|i| num(c.get(i))),
            [5.0, 5.0, 5.0, 8.0, 8.0]
        );
    }

    #[test]
    fn tuples_and_other_values() {
        let mut c = Captured::new(Some(2), 3);
        let pair = |a: Value, b: Value| Value::tuple(vec![a, b]);
        c.write(0, &pair(Value::Num(1.0), Value::Num(2.0)))
            .expect("written");
        c.write(1, &Value::NA).expect("written");
        c.write(2, &Value::tuple(vec![pair(Value::Num(3.0), Value::Undef)]))
            .expect("written");
        let Value::Tuple(last) = c.get(2) else {
            panic!("a tuple")
        };
        assert_eq!(num(last[0].clone()), 3.0);
        assert!(matches!(last[1], Value::Undef));
        let Value::Tuple(middle) = c.get(1) else {
            panic!("a tuple")
        };
        assert!(num(middle[0].clone()).is_nan() && num(middle[1].clone()).is_nan());
        let mut s = Captured::new(None, 1);
        s.write(0, &Value::Null).expect("written");
        assert!(num(s.get(0)).is_nan());
    }

    #[test]
    fn booleans_and_texts() {
        let mut c = Captured::new(None, 8);
        c.write(0, &Value::NA).expect("written");
        c.write(2, &Value::Bool(true)).expect("written");
        c.write(4, &Value::Bool(false)).expect("written");
        c.write(5, &Value::NA).expect("written");
        assert!(matches!(c.columns[0], Column::Bool(_)));
        assert!(num(c.get(1)).is_nan() && num(c.get(5)).is_nan());
        assert!(matches!(c.get(3), Value::Bool(true)));
        assert!(matches!(c.get(4), Value::Bool(false)));
        c.write(6, &Value::str("up")).expect("written");
        assert!(matches!(c.get(3), Value::Bool(true)));
        assert!(matches!(c.get(7), Value::Str(s) if s.as_str() == "up"));
        let mut s = Captured::new(None, 2);
        s.write(1, &Value::str("late")).expect("written");
        assert!(num(s.get(0)).is_nan());
    }
}
