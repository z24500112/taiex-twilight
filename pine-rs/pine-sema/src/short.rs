// SPDX-License-Identifier: AGPL-3.0-only

//! The last step of the compiler: the commonest small expressions as one node
//! each, for the VM to take in one step instead of one for every part (DESIGN.md
//! §2.12.5). A variable, a variable or a price some bars back, an operation on two
//! variables, prices or numbers. They mean what they were made of; no analysis
//! comes after them.

use std::collections::HashMap;
use std::rc::Rc;

use pine_vm::ir::{Expr, Leaf, Offset, Place, Plan, Program, SlotInfo};
use pine_vm::Value;

use crate::irwalk::{self, Renumber};

/// Of a program and all it runs.
pub fn shorten(p: &mut Program) {
    Shorten::default().program(p);
}

#[derive(Default)]
struct Shorten {
    /// A program that several requests run, before and after.
    shared: HashMap<*const Program, (Rc<Program>, Rc<Program>)>,
}

impl Shorten {
    fn program(&mut self, p: &mut Program) {
        let mut short = Short {
            slots: std::mem::take(&mut p.slots),
        };
        irwalk::renumber(p, &mut short);
        p.slots = short.slots;
        if let Some(whole) = &mut p.forming {
            self.program(whole);
        }
        for r in &mut p.requests {
            self.plan(&mut r.plan);
            if let Some(plan) = &mut r.limited {
                self.plan(plan);
            }
            if let Some(direct) = &mut r.direct {
                self.held(direct);
            }
        }
    }

    fn plan(&mut self, plan: &mut Plan) {
        match plan {
            Plan::Run(p) => self.held(p),
            Plan::Paths(paths) => {
                let mut all = paths.to_vec();
                for (_, p) in &mut all {
                    self.held(p);
                }
                *paths = Rc::new(all);
            }
            Plan::Pending | Plan::Columns(_) => {}
        }
    }

    fn held(&mut self, held: &mut Rc<Program>) {
        if let Some(p) = Rc::get_mut(held) {
            return self.program(p);
        }
        let at = Rc::as_ptr(held);
        if let Some((_, short)) = self.shared.get(&at) {
            *held = Rc::clone(short);
            return;
        }
        let mut p = (**held).clone();
        self.program(&mut p);
        let old = std::mem::replace(held, Rc::new(p));
        self.shared.insert(at, (old, Rc::clone(held)));
    }
}

struct Short {
    slots: Vec<SlotInfo>,
}

impl Short {
    fn place(&self, slot: u32) -> Place {
        Place::of(slot, &self.slots[slot as usize])
    }
}

/// A literal number of bars back.
fn back(offset: &Offset) -> Option<u32> {
    match offset {
        Offset::Const(n) if n.fract() == 0.0 && (0.0..1e9).contains(n) => Some(*n as u32),
        _ => None,
    }
}

fn leaf(e: &Expr) -> Option<Leaf> {
    match e {
        Expr::Now(place) => Some(Leaf::Now(*place)),
        Expr::Price { series, back } => Some(Leaf::Price(*series, *back)),
        Expr::Const(Value::Num(n)) => Some(Leaf::Num(*n)),
        _ => None,
    }
}

impl Renumber for Short {
    fn expression(&mut self, e: &mut Expr) {
        let short = match e {
            Expr::Read { slot, offset } => match back(offset) {
                Some(0) => Expr::Now(self.place(*slot)),
                Some(back) => Expr::Back {
                    place: self.place(*slot),
                    back,
                },
                None => return,
            },
            Expr::Series { series, offset } => match back(offset) {
                Some(back) => Expr::Price {
                    series: *series,
                    back,
                },
                None => return,
            },
            Expr::Binary { op, left, right } => match (leaf(left), leaf(right)) {
                (Some(left), Some(right)) => Expr::Two {
                    op: *op,
                    left,
                    right,
                },
                _ => return,
            },
            _ => return,
        };
        *e = short;
    }
}
