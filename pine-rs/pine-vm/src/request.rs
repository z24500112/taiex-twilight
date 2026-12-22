// SPDX-License-Identifier: AGPL-3.0-only

//! What the interpreter needs of `request.security()` (M3,
//! `pine-rs/DESIGN-M3.md`): the trait a chart's run asks for a request's
//! value (implemented by `pine-request`, which runs the slice on the
//! requested bars), and the column of values a slice's run captures.

use std::rc::Rc;

use crate::interp::{RunError, State};
use crate::ir::RequestSite;
use crate::value::Value;

/// The requests of a run, shared by all its contexts.
pub trait Requests {
    /// The value of a `request.security()` call on the running bar.
    fn security(&self, call: &SecurityCall<'_>) -> Result<Value, RunError>;
}

/// One execution of a call.
pub struct SecurityCall<'a> {
    /// The site's index in its program, and the site.
    pub index: u32,
    pub site: &'a RequestSite,
    pub symbol: &'a Value,
    pub timeframe: &'a Value,
    /// The calling run: its bars and the bar it is on.
    pub state: &'a State,
}

/// The values of a request's expression, one per requested bar
/// (`params[pN]` of the secondary context, `stockCapturesRequest`; §M1.8):
/// numbers in plain columns, one per tuple slot.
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
    /// Something else than a number came by (`undefined` in a tuple).
    Any(Vec<Value>),
}

impl Column {
    fn len(&self) -> usize {
        match self {
            Column::Num(v) => v.len(),
            Column::Any(v) => v.len(),
        }
    }

    fn put(&mut self, idx: usize, value: &Value) {
        if let (Column::Num(numbers), false) = (&*self, matches!(value, Value::Num(_))) {
            *self = Column::Any(numbers.iter().map(|n| Value::Num(*n)).collect());
        }
        // The bars the statement did not run on repeat the last value (the
        // carry); before the first capture there is none.
        match self {
            Column::Num(v) => {
                let n = value.as_num().unwrap_or(f64::NAN);
                let last = v.last().copied().unwrap_or(f64::NAN);
                if v.len() > idx {
                    v[idx] = n;
                } else {
                    v.resize(idx, last);
                    v.push(n);
                }
            }
            Column::Any(v) => {
                let last = v.last().cloned().unwrap_or(Value::NA);
                if v.len() > idx {
                    v[idx] = value.clone();
                } else {
                    v.resize(idx, last);
                    v.push(value.clone());
                }
            }
        }
    }

    fn get(&self, idx: usize) -> Value {
        match self {
            Column::Num(v) => Value::Num(v[idx]),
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
    pub fn write(&mut self, idx: usize, value: &Value) {
        self.first = self.first.min(idx);
        self.len = idx + 1;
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
                Value::Tuple(Rc::from(items))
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
        c.write(1, &Value::Num(5.0));
        c.write(4, &Value::Num(7.0));
        c.write(4, &Value::Num(8.0));
        assert!(num(c.get(0)).is_nan());
        assert_eq!(
            [1, 2, 3, 4, 5].map(|i| num(c.get(i))),
            [5.0, 5.0, 5.0, 8.0, 8.0]
        );
    }

    #[test]
    fn tuples_and_other_values() {
        let mut c = Captured::new(Some(2), 3);
        let pair = |a: Value, b: Value| Value::Tuple(Rc::from(vec![a, b]));
        c.write(0, &pair(Value::Num(1.0), Value::Num(2.0)));
        c.write(1, &Value::NA);
        c.write(
            2,
            &Value::Tuple(Rc::from(vec![pair(Value::Num(3.0), Value::Undef)])),
        );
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
        s.write(0, &Value::Null);
        assert!(num(s.get(0)).is_nan());
    }
}
