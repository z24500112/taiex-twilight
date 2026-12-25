// SPDX-License-Identifier: AGPL-3.0-only

//! Names nothing declares. The transformer leaves such a name bare, and the
//! sandbox that validates the generated JavaScript refuses the program with
//! `Undeclared identifier "x"` (no position; DESIGN.md §4 T142), whether or
//! not the code runs. A declaration is visible after it, in its block, as
//! for the transformer.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::Pos;

use super::context::{CONTEXT_NAMES, JAVASCRIPT_WORDS};
use super::tree::{Id, Lit, Tree, K};

/// What the undeclared names do to the script.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Undeclared {
    None,
    /// The sandbox's message.
    Refused(String),
    /// Written where the outcome is not modelled.
    Unknown(String, Pos),
}

/// `Y0`: the names of namespaces and outputs a variable may have. The code
/// generator renames such a variable (`line_$0`) wherever the name stands
/// alone, whatever it means there; `line.new` and `plot(...)` stay what they
/// are, in the variable's scope too (T148).
pub const RENAMED: &[&str] = &[
    "adjustment",
    "alert",
    "array",
    "barmerge",
    "barstate",
    "box",
    "chart",
    "color",
    "currency",
    "dayofweek",
    "display",
    "dividends",
    "earnings",
    "extend",
    "fill",
    "font",
    "footprint",
    "format",
    "hline",
    "input",
    "label",
    "line",
    "linefill",
    "location",
    "log",
    "map",
    "math",
    "matrix",
    "order",
    "plot",
    "polyline",
    "position",
    "request",
    "scale",
    "session",
    "settlement_as_close",
    "shape",
    "size",
    "splits",
    "str",
    "strategy",
    "syminfo",
    "ta",
    "table",
    "text",
    "ticker",
    "timeframe",
    "volume_row",
    "xloc",
    "yloc",
];

struct Use {
    name: Rc<str>,
    at: Pos,
    /// Read in an ordinary place: not a history offset, the object of a
    /// history, an assignment's target, a named argument, a default.
    ordinary: bool,
    /// The top-level or nested statement it is in.
    statement: u32,
}

struct Names<'t> {
    t: &'t Tree,
    scopes: Vec<HashSet<Rc<str>>>,
    /// Names the generated JavaScript declares itself: functions,
    /// parameters, loop counters, the locals of IIFEs.
    javascript: HashSet<Rc<str>>,
    uses: Vec<Use>,
    statement: u32,
    seen: HashMap<Id, ()>,
    /// The variables of the script named like a built-in name.
    renamed: HashSet<Rc<str>>,
    /// Such a name where the variable is not in scope: the transformer
    /// writes neither the variable nor the built-in there.
    stray: Option<(Rc<str>, Pos)>,
    /// `x[k] := v` somewhere: another error of the sandbox, maybe first.
    element: bool,
    /// Within the value of a declaration or an assignment, not in a call.
    in_value: bool,
}

/// The names nothing declares, and those the generated JavaScript declares
/// itself.
pub fn check(t: &Tree) -> (Undeclared, HashSet<Rc<str>>) {
    let mut n = Names {
        t,
        scopes: vec![HashSet::new()],
        javascript: HashSet::new(),
        uses: Vec::new(),
        statement: 0,
        seen: HashMap::new(),
        renamed: HashSet::new(),
        stray: None,
        element: false,
        in_value: false,
    };
    for id in super::nodes(t) {
        let node = &t[id];
        let target = match node.k {
            K::VariableDeclarator => node.a,
            _ => None,
        };
        let Some(target) = target else { continue };
        let names = match t[target].k {
            K::ArrayPattern => t[target].list.clone(),
            _ => vec![target],
        };
        for name in names {
            let name = &t[name].name;
            if RENAMED.binary_search(&&**name).is_ok()
                || CONTEXT_NAMES.binary_search(&&**name).is_ok()
            {
                n.renamed.insert(name.clone());
            }
        }
    }
    for s in &t[t.root].list {
        n.statement(*s, false);
    }
    let undeclared = n.undeclared();
    (undeclared, n.javascript)
}

impl Names<'_> {
    fn undeclared(&self) -> Undeclared {
        let n = self;
        if let Some((name, at)) = &n.stray {
            return Undeclared::Unknown(format!("\"{name}\" with another meaning beside it"), *at);
        }
        let Some(first) = n.uses.first() else {
            return Undeclared::None;
        };
        let unknown = |u: &Use| Undeclared::Unknown(format!("the name \"{}\"", u.name), u.at);
        let word = |name: &str| JAVASCRIPT_WORDS.binary_search(&name).is_ok();
        // Hoisted arguments come ahead of the rest of their statement: with two
        // names in one statement the first the sandbox meets is not told here.
        for u in n.uses.iter().take_while(|u| u.statement == first.statement) {
            if !u.ordinary || u.name != first.name {
                return unknown(u);
            }
        }
        // `p10`, `temp_3`: the generated program has these.
        let made = |name: &str| {
            let rest = name
                .strip_prefix("temp_")
                .or_else(|| name.strip_prefix('p'));
            rest.is_some_and(|r| !r.is_empty() && r.bytes().all(|b| b.is_ascii_digit()))
        };
        if n.javascript.contains(&first.name) || n.element || made(&first.name) {
            return unknown(first);
        }
        if &*first.name == "this" {
            return Undeclared::Refused("\"this\" is not available in Pine scripts".into());
        }
        if word(&first.name) {
            return unknown(first);
        }
        Undeclared::Refused(format!("Undeclared identifier \"{}\"", first.name))
    }
}

impl Names<'_> {
    fn declare(&mut self, id: Option<Id>, javascript: bool) {
        let Some(id) = id else { return };
        let n = &self.t[id];
        match n.k {
            K::Identifier => {
                if javascript {
                    self.javascript.insert(n.name.clone());
                }
                // `let m` twice: a syntax error of the generated program,
                // found before the sandbox looks at it.
                let again =
                    &*n.name != "_" && self.scopes.last().is_some_and(|s| s.contains(&n.name));
                if again && self.stray.is_none() {
                    self.stray = Some((n.name.clone(), n.pos.unwrap_or_default()));
                }
                self.scopes
                    .last_mut()
                    .expect("a scope")
                    .insert(n.name.clone());
            }
            K::ArrayPattern => {
                for e in &n.list {
                    self.declare(Some(*e), javascript);
                }
            }
            _ => {}
        }
    }

    fn block(&mut self, list: &[Id], iife: bool) {
        self.scopes.push(HashSet::new());
        for s in list {
            self.statement(*s, iife);
        }
        self.scopes.pop();
    }

    fn statement(&mut self, id: Id, iife: bool) {
        self.statement += 1;
        let n = &self.t[id];
        match n.k {
            K::VariableDeclaration => {
                for d in &n.list {
                    let d = &self.t[*d];
                    self.value(d.b);
                    self.declare(d.a, iife);
                }
            }
            K::FunctionDeclaration => {
                self.declare(n.a, true);
                self.scopes.push(HashSet::new());
                for p in &n.list {
                    if self.t[*p].k == K::AssignmentPattern {
                        self.read(self.t[*p].b, false);
                        self.declare(self.t[*p].a, true);
                    } else {
                        self.declare(Some(*p), true);
                    }
                }
                if let Some(body) = n.b {
                    self.block(&self.t[body].list, false);
                }
                self.scopes.pop();
            }
            K::TypeDefinition => {
                self.scopes
                    .last_mut()
                    .expect("a scope")
                    .insert(n.name.clone());
                for f in &n.list {
                    self.read(self.t[*f].a, false);
                }
            }
            K::BlockStatement if n.sequence => {
                for s in &n.list {
                    self.statement(*s, iife);
                }
            }
            K::BlockStatement => self.block(&n.list, iife),
            K::IfStatement => {
                self.read(n.a, true);
                for branch in [n.b, n.c].into_iter().flatten() {
                    self.statement(branch, iife);
                }
            }
            K::ForStatement => {
                self.scopes.push(HashSet::new());
                if let Some(init) = n.a {
                    for d in &self.t[init].list {
                        let d = &self.t[*d];
                        self.read(d.b, true);
                        self.declare(d.a, true);
                    }
                }
                self.read(n.b, true);
                self.read(n.c, true);
                if let Some(body) = n.d {
                    self.statement(body, iife);
                }
                self.scopes.pop();
            }
            K::WhileStatement => {
                self.read(n.a, true);
                if let Some(body) = n.b {
                    self.statement(body, iife);
                }
            }
            K::ReturnStatement | K::ExpressionStatement => self.read(n.a, true),
            _ => self.read(Some(id), true),
        }
    }

    /// The value of a declaration or an assignment. The argument of a method in
    /// it, `q = a.get(foo + 1)`, `q := strategy.opentrades.profit(foo - 2) + 1`, is
    /// `$.get($.let.foo, 0)`, no error; a name alone, or the call within the
    /// arguments of another or anywhere else, is one (§4 T253).
    fn value(&mut self, id: Option<Id>) {
        let saved = std::mem::replace(&mut self.in_value, true);
        self.read(id, true);
        self.in_value = saved;
    }

    /// The call of a method: of what is no namespace.
    fn is_method_call(&self, n: &super::tree::Node) -> bool {
        let callee = n.a.filter(|_| n.k == K::CallExpression).map(|a| &self.t[a]);
        let object = callee.and_then(|c| {
            let member = c.k == K::MemberExpression && !c.computed;
            c.a.filter(|_| member).map(|o| &self.t[o])
        });
        object.is_some_and(|o| {
            let known = CONTEXT_NAMES.binary_search(&&*o.name).is_ok();
            o.k != K::Identifier || !known
        })
    }

    fn read(&mut self, id: Option<Id>, ordinary: bool) {
        let Some(id) = id else { return };
        let n = &self.t[id];
        if self.in_value && n.k == K::CallExpression {
            if self.is_method_call(n) {
                self.read(n.a, ordinary);
                for argument in &n.list {
                    let alone = self.t[*argument].k == K::Identifier;
                    self.read(Some(*argument), ordinary && alone);
                }
                return;
            }
            self.in_value = false;
            self.read(Some(id), ordinary);
            self.in_value = true;
            return;
        }
        match n.k {
            K::Identifier => {
                if self.renamed.contains(&n.name)
                    && !self.scopes.iter().any(|s| s.contains(&n.name))
                    && self.stray.is_none()
                {
                    self.stray = Some((n.name.clone(), n.pos.unwrap_or_default()));
                }
                // Shared nodes (a loop's counter and bound) count once.
                if matches!(
                    &*n.name,
                    "na" | "break" | "continue" | "undefined" | "NaN" | "Infinity"
                ) || CONTEXT_NAMES.binary_search(&&*n.name).is_ok()
                    || self.scopes.iter().any(|s| s.contains(&n.name))
                    || self.seen.insert(id, ()).is_some()
                {
                    return;
                }
                self.uses.push(Use {
                    name: n.name.clone(),
                    at: n.pos.unwrap_or_default(),
                    ordinary,
                    statement: self.statement,
                });
            }
            // `position.top_right` beside a variable `position`: the renaming
            // passes by what stands ahead of a dot, wherever it is (T148).
            K::MemberExpression
                if !n.computed
                    && n.a.is_some_and(|a| {
                        let object = &self.t[a];
                        object.k == K::Identifier
                            && RENAMED.binary_search(&&*object.name).is_ok()
                            && self.renamed.contains(&object.name)
                    }) => {}
            K::MemberExpression => {
                let history = n.computed;
                // `barstate.isfirst[close]`: that is an error of its own too.
                let of = |id: Option<Id>| id.map(|i| self.t[i].k);
                let number = n.b.is_some_and(|i| matches!(self.t[i].lit, Lit::Num(..)));
                self.element |=
                    history && !number && matches!(of(n.a), Some(K::MemberExpression | K::Literal));
                self.read(n.a, ordinary && !history);
                if history {
                    self.read(n.b, false);
                }
            }
            // `[foo, 1]` is written `[$.let.foo, 1]`, as in `T.new(foo)`.
            K::ArrayExpression => {
                for item in &n.list {
                    let alone = self.t[*item].k == K::Identifier;
                    self.read(Some(*item), ordinary && !alone);
                }
            }
            K::AssignmentExpression => {
                self.element |=
                    n.a.is_some_and(|a| self.t[a].k == K::MemberExpression && self.t[a].computed);
                self.read(n.a, false);
                self.value(n.b);
            }
            K::Property => self.read(n.b, false),
            // `T.new(foo)` is written `…?.new?.($.let.foo)`: undefined, and
            // nothing the sandbox refuses.
            K::CallExpression
                if n.a
                    .and_then(|callee| self.t.member_names(callee))
                    .is_some_and(|(object, member)| {
                        member == "new" && RENAMED.binary_search(&object).is_err()
                    }) =>
            {
                for argument in &n.list {
                    self.read(Some(*argument), false);
                }
            }
            // `fill(p1, p2)` of what is no plot: no error of the sandbox.
            K::CallExpression
                if n.a.is_some_and(|a| {
                    let callee = &self.t[a];
                    callee.k == K::Identifier
                        && &*callee.name == "fill"
                        && !self.scopes.iter().any(|s| s.contains(&callee.name))
                }) =>
            {
                for argument in &n.list {
                    let alone = self.t[*argument].k == K::Identifier;
                    self.read(Some(*argument), ordinary && !alone);
                }
            }
            // `plot(...)`, `fill(...)`: neither what is called.
            K::CallExpression
                if n.a.is_some_and(|a| {
                    let callee = &self.t[a];
                    callee.k == K::Identifier
                        && RENAMED.binary_search(&&*callee.name).is_ok()
                        && self.renamed.contains(&callee.name)
                }) =>
            {
                for argument in &n.list {
                    self.read(Some(*argument), ordinary);
                }
            }
            K::ConditionalExpression if n.needs_iife => {
                self.read(n.a, ordinary);
                self.block(&n.stmts, true);
                self.block(&n.stmts2, true);
                self.read(n.extra, ordinary);
            }
            K::SwitchExpression => {
                self.read(n.a, ordinary);
                for c in &n.list {
                    let c = &self.t[*c];
                    self.read(c.a, ordinary);
                    if c.stmts.is_empty() {
                        self.read(c.b, ordinary);
                    } else {
                        self.block(&c.stmts, true);
                    }
                }
            }
            K::ForStatement | K::WhileStatement => self.statement(id, true),
            K::BlockStatement | K::VariableDeclaration => self.statement(id, true),
            _ => {
                for (_, child) in self.t.children(id) {
                    self.read(Some(child), ordinary);
                }
            }
        }
    }
}
