// SPDX-License-Identifier: AGPL-3.0-only

//! The checks of `web/src/pine-request-rules.ts`
//! (`validatePineRequestScopes`) a v6 script without `request.*` can meet:
//! unused method receivers, divisions by a constant zero, the bounds of
//! `max_bars_back`, `max_polylines_count` and the `math.round` precision,
//! `dynamic_requests`. The checks of the request calls themselves belong to
//! milestone M3 (a script with one is refused by [`super::check`]).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::Pos;
use pine_syntax::js_number_to_string;

use super::declaration::{argument, parameters};
use super::tree::{Id, Tree, K};
use super::types::{eval_const, ConstEnv, Folded};
use super::{located, Fail};

type BindId = usize;
type ScopeId = usize;

#[derive(Default)]
struct Binding {
    /// A `simple` or `series` annotation: never folded.
    varying: bool,
    parameter: bool,
    collection: bool,
    initial: Option<Id>,
    writes: usize,
    in_loop: bool,
}

struct Scope {
    parent: Option<ScopeId>,
    names: HashMap<Rc<str>, BindId>,
    loops: u32,
    conditions: u32,
    in_function: bool,
}

struct Rules<'t> {
    t: &'t Tree,
    scopes: Vec<Scope>,
    bindings: Vec<Binding>,
    references: HashMap<Id, BindId>,
    seen: HashSet<Id>,
    used: HashSet<BindId>,
    divisions: Vec<(Id, ScopeId)>,
    /// The calls of the script body, then those of each function.
    global_sites: Vec<(Id, ScopeId)>,
    function_sites: Vec<Vec<(Id, ScopeId)>>,
    function: Option<usize>,
    functions: HashSet<String>,
    declaration: Option<Id>,
}

/// The names with a call `request.…` anywhere (their checks are not
/// ported).
pub fn check(t: &Tree) -> Result<(), Fail> {
    let mut r = Rules {
        t,
        scopes: vec![Scope {
            parent: None,
            names: HashMap::new(),
            loops: 0,
            conditions: 0,
            in_function: false,
        }],
        bindings: Vec::new(),
        references: HashMap::new(),
        seen: HashSet::new(),
        used: HashSet::new(),
        divisions: Vec::new(),
        global_sites: Vec::new(),
        function_sites: Vec::new(),
        function: None,
        functions: HashSet::new(),
        declaration: None,
    };
    for id in &t[t.root].list {
        r.scan(Some(*id), 0)?;
    }
    r.finish()
}

fn type_error<T>(message: String, at: Option<Pos>) -> Result<T, Fail> {
    Err(Fail::Type(located(&message, at)))
}

/// `pineCollectionMutators`.
fn is_mutator(name: &str) -> bool {
    matches!(
        name,
        "push"
            | "pop"
            | "shift"
            | "unshift"
            | "insert"
            | "remove"
            | "set"
            | "swap"
            | "clear"
            | "fill"
            | "sort"
            | "reverse"
            | "concat"
            | "put"
            | "put_all"
            | "add_row"
            | "add_col"
            | "remove_row"
            | "remove_col"
            | "replace_row"
            | "replace_col"
            | "reshape"
    )
}

fn is_collection_namespace(name: &str) -> bool {
    matches!(name, "array" | "map" | "matrix")
}

/// `collectionAnnotation`: `/\b(?:array|map|matrix)(?:<|\b)|\[\]/`.
fn collection_annotation(ty: &str) -> bool {
    ty.contains("[]")
        || ty
            .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
            .any(is_collection_namespace)
}

/// `/\b(simple|series)\b/`.
fn varying_annotation(ty: &str) -> bool {
    ty.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|w| w == "simple" || w == "series")
}

impl Rules<'_> {
    fn resolve(&self, scope: ScopeId, name: &str) -> Option<BindId> {
        let mut next = Some(scope);
        while let Some(s) = next {
            if let Some(b) = self.scopes[s].names.get(name) {
                return Some(*b);
            }
            next = self.scopes[s].parent;
        }
        None
    }

    fn inner(&mut self, scope: ScopeId, extra_loop: bool, condition: bool) -> ScopeId {
        let s = &self.scopes[scope];
        let new = Scope {
            parent: Some(scope),
            names: HashMap::new(),
            loops: s.loops + u32::from(extra_loop),
            conditions: s.conditions + u32::from(condition),
            in_function: s.in_function,
        };
        self.scopes.push(new);
        self.scopes.len() - 1
    }

    fn declare(
        &mut self,
        pattern: Option<Id>,
        scope: ScopeId,
        initial: Option<Id>,
        annotation: Option<&str>,
        in_loop: bool,
    ) -> Option<BindId> {
        let pattern = pattern?;
        let n = &self.t[pattern];
        if n.k == K::ArrayPattern {
            for child in &n.list {
                self.declare(Some(*child), scope, initial, None, in_loop);
            }
            return None;
        }
        if n.k != K::Identifier || &*n.name == "_" {
            return None;
        }
        let ty = annotation.or(n.var_type.as_deref()).unwrap_or("");
        let constructed = initial.is_some_and(|i| {
            let i = &self.t[i];
            i.k == K::CallExpression
                && i.a.is_some_and(|c| {
                    self.t[c].k == K::MemberExpression
                        && self
                            .t
                            .ident_name(self.t[c].a)
                            .is_some_and(is_collection_namespace)
                })
        });
        self.bindings.push(Binding {
            varying: varying_annotation(ty),
            parameter: false,
            collection: collection_annotation(ty) || constructed,
            initial,
            writes: 0,
            in_loop,
        });
        let b = self.bindings.len() - 1;
        self.scopes[scope].names.insert(n.name.clone(), b);
        self.references.insert(pattern, b);
        Some(b)
    }

    fn write(&mut self, target: Option<Id>, values: usize, scope: ScopeId) {
        let mut target = target;
        while let Some(t) = target {
            if self.t[t].k != K::MemberExpression {
                break;
            }
            target = self.t[t].a;
        }
        let Some(b) = target.and_then(|t| self.references.get(&t).copied()) else {
            return;
        };
        let s = &self.scopes[scope];
        self.bindings[b].writes += values + s.conditions as usize;
        self.bindings[b].in_loop |= s.loops > 0;
    }

    fn name_of(&self, id: Option<Id>) -> Option<String> {
        let id = id?;
        if let Some(name) = self.t.ident_name(Some(id)) {
            return Some(name.to_string());
        }
        self.t
            .member_names(id)
            .map(|(object, member)| format!("{object}.{member}"))
    }

    fn scan(&mut self, id: Option<Id>, scope: ScopeId) -> Result<(), Fail> {
        let Some(id) = id else { return Ok(()) };
        if !self.seen.insert(id) {
            return Ok(());
        }
        let t = self.t;
        let n = &t[id];
        match n.k {
            K::Identifier => {
                if !self.references.contains_key(&id) {
                    if let Some(b) = self.resolve(scope, &n.name) {
                        self.references.insert(id, b);
                        self.used.insert(b);
                    }
                }
            }
            K::BlockStatement => {
                for s in &n.list {
                    self.scan(Some(*s), scope)?;
                }
            }
            K::VariableDeclaration => {
                for d in &n.list {
                    let d = &t[*d];
                    self.scan(d.b, scope)?;
                    self.declare(d.a, scope, d.b, d.var_type.as_deref(), false);
                }
            }
            K::TypeDefinition => {}
            K::FunctionDeclaration => return self.scan_function(id, scope),
            K::ForStatement => {
                let inner = self.inner(scope, true, false);
                if let Some(init) = n.a {
                    for d in &t[init].list {
                        let d = &t[*d];
                        self.scan(d.b, inner)?;
                        self.declare(d.a, inner, None, d.var_type.as_deref(), true);
                    }
                }
                for part in [n.b, n.c, n.d] {
                    self.scan(part, inner)?;
                }
            }
            K::WhileStatement => {
                self.scan(n.a, scope)?;
                let inner = self.inner(scope, true, true);
                self.scan(n.b, inner)?;
            }
            K::IfStatement | K::ConditionalExpression => {
                self.scan(n.a, scope)?;
                let then = self.inner(scope, false, true);
                let other = self.inner(scope, false, true);
                self.scan(n.b, then)?;
                self.scan(n.c, other)?;
            }
            K::SwitchExpression => {
                self.scan(n.a, scope)?;
                for arm in &n.list {
                    let arm = &t[*arm];
                    self.scan(arm.a, scope)?;
                    let inner = self.inner(scope, false, arm.a.or(n.a).is_some());
                    if arm.stmts.is_empty() {
                        self.scan(arm.b, inner)?;
                    } else {
                        for s in &arm.stmts {
                            self.scan(Some(*s), inner)?;
                        }
                    }
                }
            }
            K::BinaryExpression => {
                if &*n.name == "/" {
                    self.divisions.push((id, scope));
                }
                self.scan(n.a, scope)?;
                let right = if matches!(&*n.name, "&&" | "||") {
                    self.inner(scope, false, true)
                } else {
                    scope
                };
                self.scan(n.b, right)?;
            }
            K::MemberExpression => {
                self.scan(n.a, scope)?;
                if n.computed {
                    self.scan(n.b, scope)?;
                }
            }
            K::Property => self.scan(n.b, scope)?,
            K::AssignmentExpression => {
                self.scan(n.a, scope)?;
                self.scan(n.b, scope)?;
                self.write(n.a, 1, scope);
            }
            K::UpdateExpression => {
                self.scan(n.a, scope)?;
                self.write(n.a, 1, scope);
            }
            K::CallExpression => return self.scan_call(id, scope),
            _ => {
                for (_, child) in t.children(id) {
                    self.scan(Some(child), scope)?;
                }
            }
        }
        Ok(())
    }

    fn scan_function(&mut self, id: Id, scope: ScopeId) -> Result<(), Fail> {
        let t = self.t;
        let n = &t[id];
        let name = &t[n.a.expect("a name")];
        self.functions.insert(name.name.to_string());
        self.function_sites.push(Vec::new());
        let outer = self.function.replace(self.function_sites.len() - 1);
        self.scopes.push(Scope {
            parent: Some(scope),
            names: HashMap::new(),
            loops: 0,
            conditions: 0,
            in_function: true,
        });
        let local = self.scopes.len() - 1;
        let mut receiver = None;
        for (i, p) in n.list.iter().enumerate() {
            let (id, default) = if t[*p].k == K::AssignmentPattern {
                (t[*p].a, t[*p].b)
            } else {
                (Some(*p), None)
            };
            let own = self.function;
            self.function = outer;
            self.scan(default, scope)?;
            self.function = own;
            if let Some(b) = self.declare(id, local, default, None, false) {
                self.bindings[b].parameter = true;
                if i == 0 {
                    receiver = Some((b, id.expect("a name")));
                }
            }
        }
        self.scan(n.b, local)?;
        self.function = outer;
        if let (true, Some((b, id))) = (name.is_method, receiver) {
            if !self.used.contains(&b) {
                return type_error(
                    format!("The \"{}\" argument is not used. The first method argument should be used. (CE10236)", t[id].name),
                    None,
                );
            }
        }
        Ok(())
    }

    fn scan_call(&mut self, id: Id, scope: ScopeId) -> Result<(), Fail> {
        let t = self.t;
        let n = &t[id];
        let method = self.name_of(n.a);
        let method = method.as_deref();
        if !self.scopes[scope].in_function && method.is_some_and(|m| parameters(m).is_some()) {
            self.declaration = self.declaration.or(Some(id));
        }
        match self.function {
            Some(f) => self.function_sites[f].push((id, scope)),
            None => self.global_sites.push((id, scope)),
        }
        self.scan(n.a, scope)?;
        let callee = &t[n.a.expect("a callee")];
        let object = callee.a.filter(|_| callee.k == K::MemberExpression);
        let bound = object.and_then(|o| self.references.get(&o).copied());
        if let (Some(m @ ("ta.vwap" | "timeframe.from_seconds")), None) = (method, bound) {
            let required = if m == "ta.vwap" { "source" } else { "seconds" };
            if argument(t, id, &[required], required).is_none() {
                return type_error(
                    format!("No value assigned to the \"{required}\" parameter in {m}() (CE10165)"),
                    object.and_then(|o| t[o].pos),
                );
            }
        }
        for a in &n.list {
            self.scan(Some(*a), scope)?;
        }
        let member = t
            .ident_name(callee.b.filter(|_| callee.k == K::MemberExpression))
            .unwrap_or("");
        if let (Some(object), true) = (object, is_mutator(member)) {
            let free = bound.is_none()
                && t.ident_name(Some(object))
                    .is_some_and(is_collection_namespace);
            if free {
                self.write(
                    n.list.first().copied(),
                    n.list.len().saturating_sub(1),
                    scope,
                );
            } else if bound.is_some_and(|b| self.bindings[b].collection) {
                self.write(Some(object), n.list.len(), scope);
            }
        }
        Ok(())
    }

    fn folded(&self, id: Id, scope: ScopeId) -> Option<Folded> {
        self.fold(id, scope, &RefCell::new(HashSet::new()))
    }

    fn fold(&self, id: Id, scope: ScopeId, checking: &RefCell<HashSet<BindId>>) -> Option<Folded> {
        let lookup = |name: &str| {
            let b = self.resolve(scope, name)?;
            let binding = &self.bindings[b];
            let initial = binding.initial?;
            if binding.parameter
                || binding.writes > 0
                || binding.in_loop
                || binding.varying
                || !checking.borrow_mut().insert(b)
            {
                return None;
            }
            let value = self.fold(initial, scope, checking);
            checking.borrow_mut().remove(&b);
            value
        };
        eval_const(
            self.t,
            id,
            &ConstEnv {
                lookup: &lookup,
                enums: &HashMap::new(),
            },
        )
    }

    fn check_history(
        &self,
        id: Id,
        scope: ScopeId,
        call: &str,
        parameter: &str,
    ) -> Result<(), Fail> {
        if let Some(v) = self.folded(id, scope).and_then(|f| f.int()) {
            if !(0.0..=5000.0).contains(&v) {
                let n = &self.t[id];
                return type_error(
                    format!("Invalid value \"{}\" for \"{parameter}\" parameter of the \"{call}()\" function. It must be between 0 and 5000 (CE10041)", js_number_to_string(v)),
                    n.argument_start.or(n.pos),
                );
            }
        }
        Ok(())
    }

    fn finish(&self) -> Result<(), Fail> {
        for (id, scope) in &self.divisions {
            let right = self.t[*id].b.expect("a divisor");
            if self.folded(right, *scope).and_then(|f| f.number()) == Some(0.0) {
                return Err(Fail::Other("Division by zero".into()));
            }
        }
        let sites = self
            .global_sites
            .iter()
            .chain(self.function_sites.iter().flatten());
        for (id, scope) in sites {
            let name = self.name_of(self.t[*id].a);
            let name = name.as_deref();
            if name == Some("max_bars_back")
                && self.resolve(*scope, "max_bars_back").is_none()
                && !self.functions.contains("max_bars_back")
            {
                if let Some(count) = argument(self.t, *id, &["var", "num"], "num") {
                    self.check_history(count, *scope, "max_bars_back", "num")?;
                }
            }
            if name != Some("math.round") || self.resolve(*scope, "math").is_some() {
                continue;
            }
            let precision = argument(self.t, *id, &["number", "precision"], "precision");
            let value = precision
                .and_then(|p| self.folded(p, *scope))
                .and_then(|f| f.int());
            if value.is_some_and(|v| !(0.0..=100.0).contains(&v)) {
                return Err(Fail::Other(
                    "math.round() precision must be between 0 and 100".into(),
                ));
            }
        }
        let Some(declaration) = self.declaration else {
            return Ok(());
        };
        let kind = self.name_of(self.t[declaration].a).expect("a declaration");
        let names = parameters(&kind).expect("a declaration");
        if let Some(history) = argument(self.t, declaration, names, "max_bars_back") {
            self.check_history(history, 0, &kind, "max_bars_back")?;
        }
        if let Some(count) = argument(self.t, declaration, names, "max_polylines_count") {
            if let Some(v) = self.folded(count, 0).and_then(|f| f.int()) {
                if !(1.0..=100.0).contains(&v) {
                    return type_error(
                        format!("Invalid value \"{}\" for \"max_polylines_count\" parameter of the \"{kind}()\" function. It must be between 1 and 100 (CE10041)", js_number_to_string(v)),
                        self.t[count].pos,
                    );
                }
            }
        }
        if let Some(flag) = argument(self.t, declaration, names, "dynamic_requests") {
            if self.folded(flag, 0).and_then(|f| f.boolean()).is_none() {
                return Err(Fail::Other("dynamic_requests 必須是 const bool".into()));
            }
        }
        Ok(())
    }
}
