// SPDX-License-Identifier: AGPL-3.0-only

//! The checks' lexical scopes: JavaScript `Map`s copied for every block
//! (`new Map(scope)`), so a copy does not see what is set in its parent
//! afterwards. Here a scope names its parent and the time of the copy, and
//! a lookup in the parent stops at that time.

use std::collections::HashMap;
use std::rc::Rc;

pub type ScopeId = usize;

struct Scope<V> {
    parent: Option<(ScopeId, u32)>,
    /// Each name's values over time.
    names: HashMap<Rc<str>, Vec<(u32, V)>>,
}

pub struct Scopes<V> {
    scopes: Vec<Scope<V>>,
    clock: u32,
}

impl<V: Clone> Scopes<V> {
    pub fn new() -> Scopes<V> {
        Scopes {
            scopes: Vec::new(),
            clock: 0,
        }
    }

    /// `new Map()`, `new Map(parent)`.
    pub fn child(&mut self, parent: Option<ScopeId>) -> ScopeId {
        self.scopes.push(Scope {
            parent: parent.map(|p| (p, self.clock)),
            names: HashMap::new(),
        });
        self.scopes.len() - 1
    }

    pub fn get(&self, scope: ScopeId, name: &str) -> Option<&V> {
        self.stamped(scope, name).map(|(_, v)| v)
    }

    /// The value of a name and the time it was set, which tells it from any other.
    pub fn stamped(&self, scope: ScopeId, name: &str) -> Option<(u32, &V)> {
        let (mut scope, mut before) = (scope, u32::MAX);
        loop {
            let s = &self.scopes[scope];
            if let Some(values) = s.names.get(name) {
                if let Some((at, v)) = values.iter().rev().find(|(at, _)| *at <= before) {
                    return Some((*at, v));
                }
            }
            let (parent, at) = s.parent?;
            scope = parent;
            before = before.min(at);
        }
    }

    pub fn has(&self, scope: ScopeId, name: &str) -> bool {
        self.get(scope, name).is_some()
    }

    pub fn set(&mut self, scope: ScopeId, name: &str, value: V) {
        self.clock += 1;
        let at = self.clock;
        self.scopes[scope]
            .names
            .entry(Rc::from(name))
            .or_default()
            .push((at, value));
    }
}
