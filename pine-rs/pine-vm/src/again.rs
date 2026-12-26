// SPDX-License-Identifier: AGPL-3.0-only

//! What a calculation on a fill leaves behind (`calc_on_order_fills`,
//! `_processBarWithOrderFills` of the bundle; DESIGN.md §1.16.6): the script
//! runs on the bar once more, and its variables, its plots and its drawings go
//! back to what they were. What the JavaScript engine does not put back stays:
//! the records of the arguments, the states of `ta.*`, a `varip`, the logs, what
//! was done to an older drawing.

use std::rc::Rc;

use crate::interp::RunError;
use crate::ir::UdtInfo;
use crate::object::{ObjRef, Object, POINT};
use crate::value::Value;

/// The collections and objects the `var`s hold, and what is in them (`Ac`).
#[derive(Debug)]
pub struct Contents<'p> {
    types: &'p [UdtInfo],
    seen: Vec<(ObjRef, Inside)>,
}

#[derive(Debug)]
enum Inside {
    Items(Vec<Value>),
    /// Of a slice: the array its elements are in, and how many it has.
    View(Value, usize),
    Entries(Vec<Option<(Value, Value)>>),
    Rows(Vec<Vec<Value>>),
    Fields {
        values: Vec<Value>,
        own: Vec<bool>,
    },
}

impl<'p> Contents<'p> {
    pub fn new(types: &'p [UdtInfo]) -> Contents<'p> {
        Contents {
            types,
            seen: Vec::new(),
        }
    }

    /// The values of an object that go back, by their places.
    fn going(&self, udt: u32) -> impl Fn(usize) -> bool + 'p {
        let fields = &self.types[udt as usize].fields;
        move |i| !fields[i].varip
    }

    /// Keeps what an object of the script's types holds, a `varip`'s.
    pub fn keep_fields(&mut self, value: &Value) -> Result<(), RunError> {
        match value {
            Value::Obj(o) if matches!(&*o.borrow(), Object::Udt(_)) => self.keep(value),
            _ => Ok(()),
        }
    }

    /// Keeps what a value holds, and what that holds.
    pub fn keep(&mut self, value: &Value) -> Result<(), RunError> {
        let Value::Obj(object) = value else {
            return Ok(());
        };
        if self.seen.iter().any(|(o, _)| Rc::ptr_eq(o, object)) {
            return Ok(());
        }
        let inside = match &*object.borrow() {
            Object::Array(a) => match a.parent() {
                Some(parent) => Inside::View(Value::Obj(parent), a.len()),
                None => Inside::Items(a.items.clone()),
            },
            Object::Map(m) => Inside::Entries(m.entries.clone()),
            Object::Matrix(m) => Inside::Rows(m.rows.clone()),
            // A point is no object of the script's types, nor is a footprint.
            Object::Udt(o) if o.udt != POINT && !self.types[o.udt as usize].fields.is_empty() => {
                Inside::Fields {
                    values: o.values.clone(),
                    own: o.own.clone(),
                }
            }
            _ => return Ok(()),
        };
        let parts: Vec<Value> = match &inside {
            Inside::Items(items) => items.clone(),
            Inside::View(parent, _) => vec![parent.clone()],
            Inside::Entries(entries) => entries.iter().flatten().map(|e| e.1.clone()).collect(),
            Inside::Rows(rows) => rows.concat(),
            Inside::Fields { values, .. } => values.clone(),
        };
        // A `varip` field keeps what it has, and what is in that.
        let parts: Vec<Value> = match &*object.borrow() {
            Object::Udt(o) => {
                let goes = self.going(o.udt);
                let parts = parts.into_iter().enumerate();
                parts.filter(|(i, _)| goes(*i)).map(|(_, v)| v).collect()
            }
            _ => parts,
        };
        self.seen.push((Rc::clone(object), inside));
        parts.iter().try_for_each(|v| self.keep(v))
    }

    pub fn put_back(&self) -> Result<(), RunError> {
        for (object, inside) in &self.seen {
            match (&mut *object.borrow_mut(), inside) {
                (Object::Array(a), Inside::Items(items)) => a.items.clone_from(items),
                (Object::Array(a), Inside::View(_, len)) => a.set_view_len(*len),
                (Object::Map(m), Inside::Entries(entries)) => m.entries.clone_from(entries),
                (Object::Matrix(m), Inside::Rows(rows)) => m.rows.clone_from(rows),
                (Object::Udt(o), Inside::Fields { values, own }) => {
                    let goes = self.going(o.udt);
                    for i in 0..values.len() {
                        if goes(i) {
                            o.values[i] = values[i].clone();
                            o.own[i] = own[i];
                        }
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }
}
