// SPDX-License-Identifier: AGPL-3.0-only

//! The checks of `web/src/pine-request-rules.ts`
//! (`validatePineRequestScopes`) a v6 script with dynamic requests can meet:
//! unused method receivers, divisions by a constant zero, the bounds of
//! `max_bars_back`, `max_polylines_count` and the `math.round` precision,
//! `dynamic_requests`; the operand of a `request.security()` that depends on
//! a variable of a loop around it ([`Rules::requests`]). A drawing in the
//! arguments of a request (CE10057) is left to `crate::slices::check`.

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
    /// The value, and which slot of it a destructured name takes.
    initial: Option<Id>,
    index: Option<usize>,
    name: Rc<str>,
    /// What is assigned to it, with the conditions around.
    writes: Vec<Id>,
    /// The loops that give it another value.
    loops: Vec<Id>,
    /// Declared in a function.
    local: bool,
}

struct Scope {
    parent: Option<ScopeId>,
    names: HashMap<Rc<str>, BindId>,
    loops: Vec<Id>,
    conditions: Vec<Id>,
    in_function: bool,
}

/// A function or method of the script.
struct Function {
    name: Rc<str>,
    method: bool,
    params: Vec<BindId>,
    body: Option<Id>,
    sites: Vec<(Id, ScopeId)>,
}

/// The loops a value may change with, and the variable that shows it
/// (`Fact`).
type Fact = Vec<(Id, Rc<str>)>;

/// The values of the parameters of the function being read, and what of it
/// is known (`Frame`).
#[derive(Default, Clone)]
struct Frame {
    parameters: HashMap<BindId, Fact>,
    memo: HashMap<BindId, Fact>,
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
    functions: Vec<Function>,
    function: Option<usize>,
    declaration: Option<Id>,
    /// Reading the facts: the variables being read, the functions whose
    /// result is, the shallowest variable a read came back to (`cycles`).
    resolving: Vec<BindId>,
    returning: Vec<usize>,
    low: usize,
    known: HashMap<BindId, Fact>,
    /// A call whose function is not known for certain was read.
    guessed: bool,
}

/// The parameters of `request.security()`.
const REQUEST: &[&str] = &[
    "symbol",
    "timeframe",
    "expression",
    "gaps",
    "lookahead",
    "ignore_invalid_symbol",
    "currency",
    "calc_bars_count",
];

pub fn check(t: &Tree) -> Result<(), Fail> {
    let mut r = Rules {
        t,
        scopes: vec![Scope {
            parent: None,
            names: HashMap::new(),
            loops: Vec::new(),
            conditions: Vec::new(),
            in_function: false,
        }],
        bindings: Vec::new(),
        references: HashMap::new(),
        seen: HashSet::new(),
        used: HashSet::new(),
        divisions: Vec::new(),
        global_sites: Vec::new(),
        functions: Vec::new(),
        function: None,
        declaration: None,
        resolving: Vec::new(),
        returning: Vec::new(),
        low: usize::MAX,
        known: HashMap::new(),
        guessed: false,
    };
    for id in &t[t.root].list {
        r.scan(Some(*id), 0)?;
    }
    r.finish()?;
    r.requests()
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

    fn inner(&mut self, scope: ScopeId, extra_loop: Option<Id>, condition: Option<Id>) -> ScopeId {
        let s = &self.scopes[scope];
        let new = Scope {
            parent: Some(scope),
            names: HashMap::new(),
            loops: s.loops.iter().copied().chain(extra_loop).collect(),
            conditions: s.conditions.iter().copied().chain(condition).collect(),
            in_function: s.in_function,
        };
        self.scopes.push(new);
        self.scopes.len() - 1
    }

    fn declare(
        &mut self,
        pattern: Option<Id>,
        scope: ScopeId,
        (initial, index): (Option<Id>, Option<usize>),
        annotation: Option<&str>,
        in_loop: Option<Id>,
    ) -> Option<BindId> {
        let pattern = pattern?;
        let n = &self.t[pattern];
        if n.k == K::ArrayPattern {
            for (i, child) in n.list.iter().enumerate() {
                self.declare(Some(*child), scope, (initial, Some(i)), None, in_loop);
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
            index,
            name: n.name.clone(),
            writes: Vec::new(),
            loops: in_loop.into_iter().collect(),
            local: self.scopes[scope].in_function,
        });
        let b = self.bindings.len() - 1;
        self.scopes[scope].names.insert(n.name.clone(), b);
        self.references.insert(pattern, b);
        Some(b)
    }

    fn write(&mut self, target: Option<Id>, values: &[Id], scope: ScopeId) {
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
        let binding = &mut self.bindings[b];
        binding.writes.extend(values);
        binding.writes.extend(&s.conditions);
        for l in &s.loops {
            if !binding.loops.contains(l) {
                binding.loops.push(*l);
            }
        }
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
                    self.declare(d.a, scope, (d.b, None), d.var_type.as_deref(), None);
                }
            }
            K::TypeDefinition => {}
            K::FunctionDeclaration => return self.scan_function(id, scope),
            K::ForStatement => {
                let inner = self.inner(scope, Some(id), None);
                if let Some(init) = n.a {
                    for d in &t[init].list {
                        let d = &t[*d];
                        self.scan(d.b, inner)?;
                        self.declare(d.a, inner, (None, None), d.var_type.as_deref(), Some(id));
                    }
                }
                for part in [n.b, n.c, n.d] {
                    self.scan(part, inner)?;
                }
            }
            K::WhileStatement => {
                self.scan(n.a, scope)?;
                let inner = self.inner(scope, Some(id), n.a);
                self.scan(n.b, inner)?;
            }
            K::IfStatement | K::ConditionalExpression => {
                self.scan(n.a, scope)?;
                let then = self.inner(scope, None, n.a);
                let other = self.inner(scope, None, n.a);
                self.scan(n.b, then)?;
                self.scan(n.c, other)?;
            }
            K::SwitchExpression => {
                self.scan(n.a, scope)?;
                for arm in &n.list {
                    let arm = &t[*arm];
                    self.scan(arm.a, scope)?;
                    let inner = self.inner(scope, None, arm.a.or(n.a));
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
                    self.inner(scope, None, n.a)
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
                self.write(n.a, n.b.as_slice(), scope);
            }
            K::UpdateExpression => {
                self.scan(n.a, scope)?;
                self.write(n.a, n.a.as_slice(), scope);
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
        self.functions.push(Function {
            name: name.name.clone(),
            method: name.is_method,
            params: Vec::new(),
            body: n.b,
            sites: Vec::new(),
        });
        let own = self.functions.len() - 1;
        let outer = self.function.replace(own);
        self.scopes.push(Scope {
            parent: Some(scope),
            names: HashMap::new(),
            loops: Vec::new(),
            conditions: Vec::new(),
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
            self.function = outer;
            self.scan(default, scope)?;
            self.function = Some(own);
            if let Some(b) = self.declare(id, local, (default, None), None, None) {
                self.bindings[b].parameter = true;
                self.functions[own].params.push(b);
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
            Some(f) => self.functions[f].sites.push((id, scope)),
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
                    n.list.get(1..).unwrap_or_default(),
                    scope,
                );
            } else if bound.is_some_and(|b| self.bindings[b].collection) {
                self.write(Some(object), &n.list, scope);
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
                || !binding.writes.is_empty()
                || !binding.loops.is_empty()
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
            .chain(self.functions.iter().flat_map(|f| &f.sites));
        for (id, scope) in sites {
            let name = self.name_of(self.t[*id].a);
            let name = name.as_deref();
            if name == Some("max_bars_back")
                && self.resolve(*scope, "max_bars_back").is_none()
                && !self.functions.iter().any(|f| &*f.name == "max_bars_back")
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

    // -----------------------------------------------------------------
    // The operands of requests in loops.

    fn is_request(&self, call: Id) -> bool {
        self.name_of(self.t[call].a).as_deref() == Some("request.security")
    }

    /// The functions a call may run (`calledFunction`): one, when its name
    /// is declared once. A method's receiver is not typed here, nor is an
    /// overload chosen: then the answer holds for all of them.
    fn called(&self, call: Id) -> (Vec<usize>, bool) {
        let callee = self.t[call].a.expect("a callee");
        let (name, method) = match self.t[callee].k {
            K::Identifier => (Some(&*self.t[callee].name), false),
            K::MemberExpression if !self.t[callee].computed => {
                (self.t.ident_name(self.t[callee].b), true)
            }
            _ => (None, false),
        };
        let found: Vec<usize> = (0..self.functions.len())
            .filter(|f| {
                let f = &self.functions[*f];
                name == Some(&f.name) && (f.method || !method)
            })
            .collect();
        let certain = found.is_empty() || !method && found.len() == 1;
        (found, certain)
    }

    /// What a request asks for may not change with a loop around the call,
    /// in the function it is in or around the calls of that function.
    fn requests(&mut self) -> Result<(), Fail> {
        let mut with: Vec<bool> = self
            .functions
            .iter()
            .map(|f| f.sites.iter().any(|(id, _)| self.is_request(*id)))
            .collect();
        loop {
            let leads = |f: &Function| {
                f.sites
                    .iter()
                    .any(|(id, _)| self.called(*id).0.iter().any(|g| with[*g]))
            };
            let Some(i) = (0..with.len()).find(|i| !with[*i] && leads(&self.functions[*i])) else {
                break;
            };
            with[i] = true;
        }
        let relevant = |id: Id| self.is_request(id) || self.called(id).0.iter().any(|g| with[*g]);
        let sites = |sites: &[(Id, ScopeId)]| -> Vec<(Id, ScopeId)> {
            sites
                .iter()
                .copied()
                .filter(|(id, _)| relevant(*id))
                .collect()
        };
        let global = sites(&self.global_sites);
        let own: Vec<_> = self.functions.iter().map(|f| sites(&f.sites)).collect();
        let checked = |s: &(Id, ScopeId)| {
            !self.scopes[s.1].loops.is_empty() || self.negative_count(s.0, s.1).is_some()
        };
        if !global.iter().chain(own.iter().flatten()).any(checked) {
            return Ok(());
        }
        let mut seen = HashSet::new();
        let mut walk = Walk {
            own: &own,
            seen: &mut seen,
            called: Vec::new(),
        };
        for (f, _) in with.iter().enumerate().filter(|(_, w)| **w) {
            let frame = self.parameters(f, None, &Frame::default());
            self.check_function(f, frame, &[], &mut walk)?;
        }
        self.check_sites(&global, Frame::default(), &[], &mut walk)
    }

    fn check_function(
        &mut self,
        f: usize,
        frame: Frame,
        loops: &[Id],
        walk: &mut Walk<'_>,
    ) -> Result<(), Fail> {
        if walk.called.contains(&f) {
            return Ok(());
        }
        let facts = self.functions[f]
            .params
            .iter()
            .map(|p| frame.parameters.get(p).cloned().unwrap_or_default())
            .collect();
        if !walk.seen.insert((f, loops.to_vec(), facts)) {
            return Ok(());
        }
        walk.called.push(f);
        let sites = &walk.own[f];
        let result = self.check_sites(sites, frame, loops, walk);
        walk.called.pop();
        result
    }

    fn check_sites(
        &mut self,
        sites: &[(Id, ScopeId)],
        mut frame: Frame,
        outer: &[Id],
        walk: &mut Walk<'_>,
    ) -> Result<(), Fail> {
        for (id, scope) in sites {
            let mut loops = outer.to_vec();
            loops.extend(&self.scopes[*scope].loops);
            if !self.is_request(*id) {
                for f in self.called(*id).0 {
                    let inner = self.parameters(f, Some(*id), &frame);
                    self.check_function(f, inner, &loops, walk)?;
                }
                continue;
            }
            if let Some(count) = self.negative_count(*id, *scope) {
                if self.mentions_drawing() {
                    let at = self.t.start_pos(*id).unwrap_or_default();
                    let what = "a negative calc_bars_count in a script with drawings";
                    return Err(Fail::Unsupported(what.into(), at));
                }
                return type_error(
                    "The \"request.security()\" function cannot have a negative \"calc_bars_count\" value. Use a positive value in the function call. (CE10039)".into(),
                    self.t[count].argument_start,
                );
            }
            let Some(value) = argument(self.t, *id, REQUEST, "expression") else {
                continue;
            };
            self.guessed = false;
            let fact = self.read(Some(value), &mut frame, None);
            let Some((_, name)) = fact.iter().find(|(l, _)| loops.contains(l)) else {
                continue;
            };
            // Which of several errors comes first is not worked out.
            if self.guessed || self.mentions_drawing() {
                let at = self.t.start_pos(*id).unwrap_or_default();
                let what = "request.security() of a value that may change with a loop";
                return Err(Fail::Unsupported(what.into(), at));
            }
            return Err(Fail::Other(format!(
                "request.security() 的 expression 不能依賴迴圈變數 {name}"
            )));
        }
        Ok(())
    }

    /// The `calc_bars_count` of a request where it is a negative constant.
    fn negative_count(&self, id: Id, scope: ScopeId) -> Option<Id> {
        if !self.is_request(id) {
            return None;
        }
        let count = argument(self.t, id, REQUEST, "calc_bars_count")?;
        let value = self.folded(count, scope)?.int()?;
        (value < 0.0).then_some(count)
    }

    fn mentions_drawing(&self) -> bool {
        super::nodes(self.t).into_iter().any(|id| {
            let n = &self.t[id];
            n.k == K::Identifier
                && matches!(
                    &*n.name,
                    "line" | "label" | "box" | "polyline" | "linefill" | "table"
                )
        })
    }

    /// `readParameters`.
    fn parameters(&mut self, f: usize, call: Option<Id>, parent: &Frame) -> Frame {
        let mut parent = parent.clone();
        let params = self.functions[f].params.clone();
        let names: Vec<Rc<str>> = params
            .iter()
            .map(|p| self.bindings[*p].name.clone())
            .collect();
        let names: Vec<&str> = names.iter().map(|n| &**n).collect();
        let mut out = Frame::default();
        for (i, p) in params.iter().enumerate() {
            let given = call.and_then(|call| {
                let callee = self.t[call].a.expect("a callee");
                if self.t[callee].k != K::MemberExpression {
                    return argument(self.t, call, &names, names[i]);
                }
                match i {
                    0 => self.t[callee].a,
                    _ => argument(self.t, call, &names[1..], names[i]),
                }
            });
            let value = given.or(self.bindings[*p].initial);
            let fact = self.read(value, &mut parent, None);
            out.parameters.insert(*p, fact);
        }
        out
    }

    /// `read`: what an expression's value (its slot `index`) changes with.
    fn read(&mut self, id: Option<Id>, frame: &mut Frame, index: Option<usize>) -> Fact {
        let Some(id) = id else {
            return Fact::new();
        };
        let t = self.t;
        let n = &t[id];
        match n.k {
            K::Identifier => self.read_name(id, frame),
            K::MemberExpression => {
                let mut out = self.read(n.a, frame, None);
                if n.computed {
                    merge(&mut out, self.read(n.b, frame, None));
                }
                out
            }
            K::Property => self.read(n.b, frame, index),
            K::ArrayExpression => match index {
                Some(i) => self.read(n.list.get(i).copied(), frame, None),
                None => self.read_all(n.list.clone(), frame),
            },
            K::BlockStatement => self.read(n.list.last().copied(), frame, index),
            K::ReturnStatement | K::ExpressionStatement => self.read(n.a, frame, index),
            K::ConditionalExpression => {
                let mut out = self.read(n.a, frame, None);
                merge(&mut out, self.read(n.b, frame, index));
                merge(&mut out, self.read(n.c, frame, index));
                out
            }
            K::SwitchExpression => {
                let mut out = self.read(n.a, frame, None);
                for arm in &n.list {
                    merge(&mut out, self.read(t[*arm].a, frame, None));
                    merge(&mut out, self.read(t[*arm].b, frame, index));
                }
                out
            }
            K::CallExpression => self.read_call(id, frame, index),
            _ => {
                let children = t.children(id).into_iter().map(|(_, c)| c).collect();
                self.read_all(children, frame)
            }
        }
    }

    fn read_all(&mut self, ids: Vec<Id>, frame: &mut Frame) -> Fact {
        let mut out = Fact::new();
        for id in ids {
            merge(&mut out, self.read(Some(id), frame, None));
        }
        out
    }

    fn read_name(&mut self, id: Id, frame: &mut Frame) -> Fact {
        let Some(b) = self.references.get(&id).copied() else {
            return Fact::new();
        };
        if self.bindings[b].parameter {
            return frame.parameters.get(&b).cloned().unwrap_or_default();
        }
        let local = self.bindings[b].local;
        let known = if local { &frame.memo } else { &self.known };
        if let Some(fact) = known.get(&b) {
            return fact.clone();
        }
        if let Some(depth) = self.resolving.iter().position(|r| *r == b) {
            self.low = self.low.min(depth);
            return Fact::new();
        }
        let depth = self.resolving.len();
        let outer = std::mem::replace(&mut self.low, usize::MAX);
        self.resolving.push(b);
        let (initial, index) = (self.bindings[b].initial, self.bindings[b].index);
        let mut out = self.read(initial, frame, index);
        for w in self.bindings[b].writes.clone() {
            merge(&mut out, self.read(Some(w), frame, None));
        }
        self.resolving.pop();
        let binding = &self.bindings[b];
        let own = binding.loops.iter().map(|l| (*l, binding.name.clone()));
        merge(&mut out, own.collect());
        // What reaches a variable still being read is read again later.
        if self.low >= depth {
            let known = if local {
                &mut frame.memo
            } else {
                &mut self.known
            };
            known.insert(b, out.clone());
        }
        self.low = self.low.min(outer);
        out
    }

    fn read_call(&mut self, id: Id, frame: &mut Frame, index: Option<usize>) -> Fact {
        let t = self.t;
        let n = &t[id];
        let (functions, certain) = self.called(id);
        self.guessed |= !certain;
        let mut out = Fact::new();
        for f in &functions {
            if self.returning.contains(f) {
                continue;
            }
            let mut inner = self.parameters(*f, Some(id), frame);
            self.returning.push(*f);
            let body = self.functions[*f].body;
            merge(&mut out, self.read(body, &mut inner, index));
            self.returning.pop();
        }
        if certain
            && functions
                .first()
                .is_some_and(|f| !self.returning.contains(f))
        {
            return out;
        }
        let name = self.name_of(n.a);
        if name.is_some_and(|n| n == "input" || n.starts_with("input.")) {
            return out;
        }
        let callee = &t[n.a.expect("a callee")];
        let object = callee.a.filter(|_| callee.k == K::MemberExpression);
        merge(&mut out, self.read(object, frame, None));
        merge(&mut out, self.read_all(n.list.clone(), frame));
        out
    }
}

/// The walk of the requests' checks: the sites of each function, the
/// functions already checked with some facts of their parameters, and those
/// being checked.
struct Walk<'a> {
    own: &'a [Vec<(Id, ScopeId)>],
    #[allow(clippy::type_complexity)]
    seen: &'a mut HashSet<(usize, Vec<Id>, Vec<Fact>)>,
    called: Vec<usize>,
}

/// `merge`: the later name of a loop stands at the place of the first.
fn merge(into: &mut Fact, other: Fact) {
    for (l, name) in other {
        match into.iter_mut().find(|(k, _)| *k == l) {
            Some(entry) => entry.1 = name,
            None => into.push((l, name)),
        }
    }
}
