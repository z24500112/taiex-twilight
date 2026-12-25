// SPDX-License-Identifier: AGPL-3.0-only

//! Variables with the name of a built-in one (`web/src/pine-shadows.ts`,
//! DESIGN.md §1.11.8). Pine keeps both: the built-in outside the variable's
//! scope, the variable inside. The JavaScript engine has one name for the two, so
//! the script's variable gets a name of its own (`close$own`), wherever the
//! script or a library reads the built-in too. The lowering then sees two
//! names as well.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::Pos;

use super::tree::{Id, Tree, K};
use super::{located, Fail};

pub fn is_builtin(name: &str) -> bool {
    matches!(
        name,
        "open"
            | "high"
            | "low"
            | "close"
            | "volume"
            | "bid"
            | "ask"
            | "hl2"
            | "hlc3"
            | "ohlc4"
            | "hlcc4"
            | "bar_index"
            | "last_bar_index"
            | "last_bar_time"
            | "time"
            | "time_close"
            | "time_tradingday"
            | "timenow"
            | "year"
            | "month"
            | "weekofyear"
            | "dayofmonth"
            | "dayofweek"
            | "hour"
            | "minute"
            | "second"
    )
}

struct Declaration {
    name: Rc<str>,
    names: Vec<Id>,
    parameter: bool,
}

struct Scope {
    names: HashMap<Rc<str>, usize>,
    parent: Option<usize>,
}

struct Shadows<'t> {
    t: &'t Tree,
    scopes: Vec<Scope>,
    declarations: Vec<Declaration>,
    /// The built-in variables read so far by the script itself, and by anyone.
    read: HashSet<Rc<str>>,
    builtin: HashSet<Rc<str>>,
    seen: HashSet<Id>,
}

/// `resolvePineShadows`: renames in the tree; gives where the renamed names are
/// written.
pub fn resolve(t: &mut Tree) -> Result<HashSet<Pos>, Fail> {
    let mut s = Shadows {
        t,
        scopes: Vec::new(),
        declarations: Vec::new(),
        read: HashSet::new(),
        builtin: HashSet::new(),
        seen: HashSet::new(),
    };
    let script = s.scope(None);
    for id in &s.t[s.t.root].list {
        s.visit(Some(*id), script, s.t[*id].library)?;
    }
    let (declarations, builtin) = (s.declarations, s.builtin);
    let mut renamed = HashSet::new();
    for d in declarations {
        if d.parameter || !is_builtin(&d.name) {
            continue;
        }
        let own: Rc<str> = Rc::from(format!("{}$own", d.name));
        let read = builtin.contains(&d.name);
        // Without a reader of the built-in there is one name anyway; the
        // lowering takes some of them for the built-in all the same.
        if read || crate::lower::is_reserved(&d.name) {
            renamed.extend(d.names.iter().map(|id| t[*id].at));
        }
        for id in d.names.into_iter().filter(|_| read) {
            t[id].name = own.clone();
        }
    }
    Ok(renamed)
}

impl Shadows<'_> {
    fn scope(&mut self, parent: Option<usize>) -> usize {
        self.scopes.push(Scope {
            names: HashMap::new(),
            parent,
        });
        self.scopes.len() - 1
    }

    fn declare(
        &mut self,
        id: Id,
        scope: usize,
        library: bool,
        parameter: bool,
    ) -> Result<(), Fail> {
        let n = &self.t[id];
        if n.k == K::ArrayPattern {
            for item in &n.list {
                self.declare(*item, scope, library, parameter)?;
            }
            return Ok(());
        }
        if n.k != K::Identifier {
            return Ok(());
        }
        if !parameter && !library && self.read.contains(&n.name) {
            return Err(Fail::Type(located(
                &format!("Cannot shadow the built-in variable \"{}\" because it has already been used as a built-in. (CE10190)", n.name),
                self.t.start_pos(id),
            )));
        }
        self.scopes[scope]
            .names
            .insert(n.name.clone(), self.declarations.len());
        self.declarations.push(Declaration {
            name: n.name.clone(),
            names: vec![id],
            parameter,
        });
        Ok(())
    }

    fn block(&mut self, body: &[Id], parent: usize, library: bool) -> Result<(), Fail> {
        let scope = self.scope(Some(parent));
        for id in body {
            self.visit(Some(*id), scope, library)?;
        }
        Ok(())
    }

    fn visit(&mut self, id: Option<Id>, scope: usize, library: bool) -> Result<(), Fail> {
        let Some(id) = id else { return Ok(()) };
        let t = self.t;
        let n = &t[id];
        match n.k {
            K::Identifier => {
                if self.seen.insert(id) {
                    self.name(id, scope, library);
                }
                return Ok(());
            }
            K::FunctionDeclaration => {
                // A library's function reads the built-in even if the script
                // that imports it has a variable of that name.
                let library = library || n.library;
                let local = self.scope((!n.library).then_some(scope));
                for p in &n.list {
                    let name = match t[*p].k {
                        K::AssignmentPattern => {
                            self.visit(t[*p].b, local, library)?;
                            t[*p].a.expect("a name")
                        }
                        _ => *p,
                    };
                    self.declare(name, local, library, true)?;
                }
                return self.block(&t[n.b.expect("a body")].list, local, library);
            }
            K::BlockStatement if !n.sequence => return self.block(&n.list, scope, library),
            K::VariableDeclarator => {
                self.visit(n.b, scope, library)?;
                return self.declare(n.a.expect("a name"), scope, library, false);
            }
            K::ForStatement => {
                let local = self.scope(Some(scope));
                for part in [n.a, n.b, n.c, n.d] {
                    self.visit(part, local, library)?;
                }
                return Ok(());
            }
            K::ConditionalExpression => {
                self.visit(n.a, scope, library)?;
                if n.needs_iife {
                    self.block(&n.stmts, scope, library)?;
                    match n.extra {
                        Some(_) => self.visit(n.extra, scope, library)?,
                        None => self.block(&n.stmts2, scope, library)?,
                    }
                }
                self.visit(n.b, scope, library)?;
                return self.visit(n.c, scope, library);
            }
            K::SwitchExpression => {
                self.visit(n.a, scope, library)?;
                for c in &n.list {
                    let c = &t[*c];
                    self.visit(c.a, scope, library)?;
                    if !c.stmts.is_empty() {
                        self.block(&c.stmts, scope, library)?;
                    }
                    self.visit(c.b, scope, library)?;
                }
                return Ok(());
            }
            K::MemberExpression => {
                // `dayofweek.monday` is the constant wherever a variable has
                // that name.
                if !n.computed && t.ident_name(n.a) == Some("dayofweek") {
                    self.builtin.insert(Rc::from("dayofweek"));
                } else {
                    self.visit(n.a, scope, library)?;
                }
                if n.computed {
                    self.visit(n.b, scope, library)?;
                }
                return Ok(());
            }
            K::CallExpression => {
                // `time("D")`, `year(time)` call the function, not the variable.
                match t.ident_name(n.a) {
                    Some(name) if is_builtin(name) => {
                        self.builtin.insert(Rc::from(name));
                    }
                    _ => self.visit(n.a, scope, library)?,
                }
                for a in &n.list {
                    self.visit(Some(*a), scope, library)?;
                }
                return Ok(());
            }
            K::Property => return self.visit(n.b, scope, library),
            _ => {}
        }
        for (_, child) in t.children(id) {
            self.visit(Some(child), scope, library)?;
        }
        Ok(())
    }

    fn name(&mut self, id: Id, scope: usize, library: bool) {
        let name = &self.t[id].name;
        let mut at = Some(scope);
        while let Some(s) = at {
            if let Some(d) = self.scopes[s].names.get(name) {
                self.declarations[*d].names.push(id);
                return;
            }
            at = self.scopes[s].parent;
        }
        if is_builtin(name) {
            self.builtin.insert(name.clone());
            if !library {
                self.read.insert(name.clone());
            }
        }
    }
}
