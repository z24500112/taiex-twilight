// SPDX-License-Identifier: AGPL-3.0-only

//! The checks of `web/src/pine-request-rules.ts`
//! (`validatePineRequestScopes`) a v6 script with dynamic requests can meet:
//! unused method receivers, divisions by a constant zero, the bounds of
//! `max_bars_back`, `max_polylines_count` and the `math.round` precision,
//! `dynamic_requests`; of the requests ([`Rules::requests`]) an operand that
//! depends on a variable of a loop around it, one of
//! `request.security_lower_tf()` that is a collection or a variable that
//! changes, a `calc_bars_count` that is negative or that changes; with
//! `dynamic_requests = false` a call that not every bar makes, a symbol or
//! another argument that changes; an operand that is a parameter of a
//! library's exported function; a drawing in the arguments of a request
//! (CE10057, CE10061).

use std::cell::RefCell;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::Pos;
use pine_syntax::js_number_to_string;
use pine_vm::ir::DataKind;
use pine_vm::Value;

use super::declaration::{argument, parameters};
use super::tree::{Id, Lit, Tree, K};
use super::types::{eval_const, infer, ConstEnv, ConstType, Folded, Lookup, Qual};
use super::{located, Fail};

type BindId = usize;
type ScopeId = usize;

#[derive(Default)]
struct Binding {
    /// A `simple` or `series` annotation: never folded.
    varying: bool,
    /// The type and what qualifies it, as written.
    annotation: Option<Rc<str>>,
    /// A `series` annotation.
    series: bool,
    parameter: bool,
    collection: bool,
    /// `:=` gives it another value.
    reassigned: bool,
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
    /// The test of the `if` or `?:` this is a branch of, and which.
    branch: Option<(Id, bool)>,
    names: HashMap<Rc<str>, BindId>,
    loops: Vec<Id>,
    conditions: Vec<Id>,
    in_function: bool,
    /// In a block, a loop or an operand that not every bar gets to.
    local: bool,
}

/// A function or method of the script.
struct Function {
    name: Rc<str>,
    method: bool,
    exported: bool,
    /// `_stockRequestMode`: a library's, and whether its requests are dynamic.
    imported: Option<bool>,
    params: Vec<BindId>,
    body: Option<Id>,
    sites: Vec<(Id, ScopeId)>,
}

/// What a value changes with (`Fact`): from bar to bar, with which loops, and
/// the variable that shows it.
#[derive(Debug, Default, Clone, PartialEq, Eq, Hash)]
struct Fact {
    series: bool,
    loops: Vec<(Id, Rc<str>)>,
    /// The parameters of an exported function.
    exported: Vec<Rc<str>>,
}

impl Fact {
    /// `merge`: the later name of a loop stands at the place of the first.
    fn and(&mut self, other: Fact) {
        self.series |= other.series;
        for (l, name) in other.loops {
            match self.loops.iter_mut().find(|(k, _)| *k == l) {
                Some(entry) => entry.1 = name,
                None => self.loops.push((l, name)),
            }
        }
        for name in other.exported {
            if !self.exported.contains(&name) {
                self.exported.push(name);
            }
        }
    }
}

/// The values of the parameters of the function being read, and what of it
/// is known (`Frame`).
#[derive(Default, Clone)]
struct Frame {
    parameters: HashMap<BindId, Fact>,
    memo: HashMap<BindId, Fact>,
    /// The parameters whose values the compiler knows; `None` where it does not
    /// follow them (`fixedArguments`).
    fixed: Option<Fixed>,
}

type Fixed = HashMap<BindId, Folded>;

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
    /// The fields of the script's types and what they are.
    types: HashMap<Rc<str>, HashMap<Rc<str>, Rc<str>>>,
    /// What a call's value is assigned to where it is declared.
    initializers: HashMap<Id, Id>,
    /// A request is written for Heikin Ashi of a ticker with settings within
    /// its settings (`_stockInvalidFixedHeikinAshi`).
    nested_heikin_ashi: bool,
    /// `dynamic_requests = false`.
    fixed_requests: bool,
    /// The plain declarations `x = polyline.all` of each scope: the value and
    /// the variable.
    polyline_lists: Vec<(ScopeId, Id, BindId)>,
    /// The tree is of a library, checked alone.
    library: bool,
    /// What [`Rules::drawing_call`] found to lead to no drawing.
    undrawn: RefCell<HashSet<Id>>,
    /// `factsNeeded`: whether any check of the requests asks what a value
    /// changes with. Reading that of a long script takes long.
    facts_needed: bool,
    /// `returnedFacts`: what a call gives, by the function, the slot of its
    /// value and the facts of its arguments.
    #[allow(clippy::type_complexity)]
    returned_facts: HashMap<(usize, Option<usize>, Vec<Fact>), Fact>,
}

/// What the rules found out for the lowering.
pub struct Found {
    /// The script ends before its first bar with
    /// [`pine_std::ticker::NESTED_HEIKIN_ASHI`].
    pub nested_heikin_ashi: bool,
    /// See [`super::Front::snapshots`].
    pub snapshots: HashMap<Pos, Rc<str>>,
    /// `dynamic_requests`.
    pub dynamic: bool,
}

/// The parameters of `request.security()` and `request.security_lower_tf()`.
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
const INTRABARS: &[&str] = &[
    "symbol",
    "timeframe",
    "expression",
    "ignore_invalid_symbol",
    "currency",
    "ignore_invalid_timeframe",
    "calc_bars_count",
];

/// `library`: the path of the library the tree is of.
pub fn check(t: &Tree, library: Option<&str>) -> Result<Found, Fail> {
    let mut r = Rules {
        t,
        scopes: vec![Scope {
            parent: None,
            branch: None,
            names: HashMap::new(),
            loops: Vec::new(),
            conditions: Vec::new(),
            in_function: false,
            local: false,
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
        types: HashMap::new(),
        initializers: HashMap::new(),
        nested_heikin_ashi: false,
        fixed_requests: false,
        polyline_lists: Vec::new(),
        library: library.is_some(),
        undrawn: RefCell::default(),
        facts_needed: true,
        returned_facts: HashMap::new(),
    };
    for id in &t[t.root].list {
        r.scan(Some(*id), 0)?;
    }
    let snapshots = r.share_snapshots();
    r.finish()?;
    r.requests(library.is_some())
        .map_err(|e| match (e, library) {
            (Fail::Type(e) | Fail::Other(e), Some(path)) => {
                Fail::Other(format!("Library \"{path}\": {e}"))
            }
            (e, _) => e,
        })?;
    Ok(Found {
        nested_heikin_ashi: r.nested_heikin_ashi,
        snapshots,
        dynamic: !r.fixed_requests,
    })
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

/// `collectionAnnotation` in a type: which collection it is, `[]` for the old
/// spelling of an array.
fn collection_word(ty: &str) -> Option<&str> {
    let words = ty.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'));
    let word = words.into_iter().find(|w| is_collection_namespace(w));
    word.or(ty.contains("[]").then_some("[]"))
}

/// `drawingTypes`.
fn is_drawing(name: &str) -> bool {
    matches!(
        name,
        "line" | "label" | "box" | "polyline" | "linefill" | "table"
    )
}

/// `/\b(simple|series)\b/`.
fn varying_annotation(ty: &str) -> bool {
    has_word(ty, "simple") || has_word(ty, "series")
}

fn has_word(ty: &str, word: &str) -> bool {
    ty.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|w| w == word)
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
            branch: None,
            names: HashMap::new(),
            loops: s.loops.iter().copied().chain(extra_loop).collect(),
            conditions: s.conditions.iter().copied().chain(condition).collect(),
            in_function: s.in_function,
            local: true,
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
            annotation: (!ty.is_empty()).then(|| Rc::from(ty)),
            series: has_word(ty, "series"),
            parameter: false,
            collection: collection_annotation(ty) || constructed,
            reassigned: false,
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

    /// `assigned`: by `:=`, not into the object or the collection it holds.
    fn write(&mut self, target: Option<Id>, values: &[Id], scope: ScopeId, assigned: bool) {
        let named = target.is_some_and(|t| self.t[t].k == K::Identifier);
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
        binding.reassigned |= assigned && named;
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
                    if let (Some(init), Some(name)) = (d.b, d.a) {
                        self.initializers.insert(init, name);
                    }
                    self.scan(d.b, scope)?;
                    let b = self.declare(d.a, scope, (d.b, None), d.var_type.as_deref(), None);
                    let list = d.b.filter(|init| {
                        &*n.name == "let"
                            && self.name_of(Some(*init)).as_deref() == Some("polyline.all")
                            && t[*init]
                                .a
                                .is_some_and(|o| !self.references.contains_key(&o))
                    });
                    if let (Some(b), Some(init)) = (b, list) {
                        self.polyline_lists.push((scope, init, b));
                    }
                }
            }
            K::TypeDefinition => {
                let fields = n.list.iter().map(|f| {
                    let ty = t[*f].var_type.clone().unwrap_or_default();
                    (t[*f].name.clone(), ty)
                });
                self.types.insert(n.name.clone(), fields.collect());
            }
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
                self.scopes[then].branch = n.a.map(|test| (test, true));
                self.scopes[other].branch = n.a.map(|test| (test, false));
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
                self.write(n.a, n.b.as_slice(), scope, true);
            }
            K::UpdateExpression => {
                self.scan(n.a, scope)?;
                self.write(n.a, n.a.as_slice(), scope, true);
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
            exported: n.exported,
            imported: n.request_mode,
            params: Vec::new(),
            body: n.b,
            sites: Vec::new(),
        });
        let own = self.functions.len() - 1;
        let outer = self.function.replace(own);
        self.scopes.push(Scope {
            parent: Some(scope),
            branch: None,
            names: HashMap::new(),
            loops: Vec::new(),
            conditions: Vec::new(),
            in_function: true,
            local: false,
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
                    false,
                );
            } else if bound.is_some_and(|b| self.bindings[b].collection) {
                self.write(Some(object), &n.list, scope, false);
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

    /// Plain declarations of `polyline.all` in one scope share the first one's
    /// list, unless they are assigned again.
    fn share_snapshots(&mut self) -> HashMap<Pos, Rc<str>> {
        let mut first: HashMap<ScopeId, BindId> = HashMap::new();
        let mut shared = HashMap::new();
        for (scope, init, b) in std::mem::take(&mut self.polyline_lists) {
            if self.bindings[b].reassigned {
                continue;
            }
            let of = *first.entry(scope).or_insert(b);
            if of != b {
                let start = self.t[init].a.expect("a member of polyline");
                if let Some(at) = self.t[start].pos {
                    shared.insert(at, self.bindings[of].name.clone());
                }
            }
        }
        shared
    }

    fn finish(&mut self) -> Result<(), Fail> {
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
            match self.folded(flag, 0).and_then(|f| f.boolean()) {
                Some(dynamic) => self.fixed_requests = !dynamic,
                None => return Err(Fail::Other("dynamic_requests 必須是 const bool".into())),
            }
        }
        Ok(())
    }

    // -----------------------------------------------------------------
    // The operands of requests in loops.

    /// The name and the parameters of a request.
    fn request(&self, call: Id) -> Option<(&'static str, &'static [&'static str])> {
        let data = |name, kind: DataKind| Some((name, kind.parameters()));
        match self.name_of(self.t[call].a).as_deref() {
            Some("request.security") => Some(("request.security", REQUEST)),
            Some("request.security_lower_tf") => Some(("request.security_lower_tf", INTRABARS)),
            // The requests of data: with `dynamic_requests = false` alone.
            Some("request.currency_rate") => data("request.currency_rate", DataKind::CurrencyRate),
            Some("request.dividends") => data("request.dividends", DataKind::Dividends),
            Some("request.earnings") => data("request.earnings", DataKind::Earnings),
            Some("request.economic") => data("request.economic", DataKind::Economic),
            Some("request.financial") => data("request.financial", DataKind::Financial),
            Some("request.quandl") => data("request.quandl", DataKind::Quandl),
            Some("request.splits") => data("request.splits", DataKind::Splits),
            _ => None,
        }
    }

    fn is_request(&self, call: Id) -> bool {
        self.request(call).is_some()
    }

    /// The function a call runs (`calledFunction`): the one of its name, or the
    /// method of its name for the receiver's type; none where there are several.
    fn called(&self, call: Id) -> Option<usize> {
        self.function_of(call, &mut HashSet::new())
    }

    fn function_of(&self, call: Id, seen: &mut HashSet<Id>) -> Option<usize> {
        let callee = &self.t[self.t[call].a?];
        let only = |found: &mut dyn Iterator<Item = usize>| {
            let first = found.next();
            first.filter(|_| found.next().is_none())
        };
        let named = |name: &str| {
            let name: Rc<str> = Rc::from(name);
            (0..self.functions.len()).filter(move |f| self.functions[*f].name == name)
        };
        match callee.k {
            K::Identifier => only(&mut named(&callee.name)),
            K::MemberExpression if !callee.computed => {
                let receiver = self.declared_type(callee.a, seen)?;
                let method = self.t.ident_name(callee.b)?;
                let takes = |f: &usize| {
                    let f = &self.functions[*f];
                    let first = f.params.first().map(|p| &self.bindings[*p]);
                    let ty = first.and_then(|b| b.annotation.as_deref());
                    f.method && ty.and_then(|t| t.split(' ').next_back()) == Some(&*receiver)
                };
                only(&mut named(method).filter(takes))
            }
            _ => None,
        }
    }

    /// `declaredType`: the type written for a value, or for what it comes from.
    fn declared_type(&self, id: Option<Id>, seen: &mut HashSet<Id>) -> Option<Rc<str>> {
        let id = id.filter(|id| seen.insert(*id))?;
        let t = self.t;
        let n = &t[id];
        match n.k {
            K::Identifier => {
                let binding = &self.bindings[*self.references.get(&id)?];
                let mut ty = binding.annotation.as_deref().unwrap_or("");
                while let Some((first, rest)) = ty.split_once(char::is_whitespace) {
                    if !matches!(first, "const" | "input" | "simple" | "series") {
                        break;
                    }
                    ty = rest.trim_start();
                }
                if !ty.is_empty() {
                    return Some(Rc::from(ty));
                }
                match binding.index {
                    None => self.declared_type(binding.initial, seen),
                    Some(_) => None,
                }
            }
            K::MemberExpression => {
                let receiver = self.declared_type(n.a, seen)?;
                let field = t.ident_name(n.b.filter(|_| !n.computed))?;
                self.types.get(&receiver)?.get(field).cloned()
            }
            K::CallExpression => {
                if let Some((object, "new")) = n.a.and_then(|c| t.member_names(c)) {
                    let bound = || {
                        let object = t[n.a.expect("a callee")].a;
                        object.is_some_and(|o| self.references.contains_key(&o))
                    };
                    if self.types.contains_key(object) || is_drawing(object) && !bound() {
                        return Some(Rc::from(object));
                    }
                }
                let body = self.functions[self.function_of(id, seen)?].body;
                self.declared_type(self.returned(body), seen)
            }
            _ => None,
        }
    }

    /// `returned`: the expression a body gives.
    fn returned(&self, id: Option<Id>) -> Option<Id> {
        let id = id?;
        let n = &self.t[id];
        match n.k {
            K::BlockStatement => self.returned(n.list.last().copied()),
            K::ReturnStatement | K::ExpressionStatement => n.a,
            _ => Some(id),
        }
    }

    /// `returnsCollection`.
    fn returns_collection(&self, id: Option<Id>, seen: &mut HashSet<Id>) -> bool {
        let Some(id) = id.filter(|id| seen.insert(*id)) else {
            return false;
        };
        let t = self.t;
        let n = &t[id];
        let ty = self.declared_type(Some(id), &mut HashSet::new());
        if ty.is_some_and(|ty| collection_annotation(&ty)) {
            return true;
        }
        match n.k {
            K::Identifier => self.references.get(&id).is_some_and(|b| {
                let binding = &self.bindings[*b];
                binding.index.is_none() && self.returns_collection(binding.initial, seen)
            }),
            K::ConditionalExpression => {
                self.returns_collection(n.b, seen) || self.returns_collection(n.c, seen)
            }
            K::CallExpression => {
                if let Some(f) = self.called(id) {
                    return self.returns_collection(self.returned(self.functions[f].body), seen);
                }
                let Some((object, member)) = n.a.and_then(|c| t.member_names(c)) else {
                    return false;
                };
                let receiver = t[n.a.expect("a callee")].a.expect("an object");
                let bound = self.references.get(&receiver);
                let space = match bound {
                    Some(b) => {
                        let ty = self.bindings[*b].annotation.as_deref().unwrap_or("");
                        collection_word(ty)
                    }
                    None => Some(object).filter(|o| is_collection_namespace(o)),
                };
                let made = |space: &str| match space {
                    "array" => matches!(
                        member,
                        "from" | "slice" | "copy" | "concat" | "sort_indices"
                    ),
                    "matrix" => matches!(
                        member,
                        "copy"
                            | "row"
                            | "col"
                            | "diag"
                            | "submatrix"
                            | "sum"
                            | "diff"
                            | "mult"
                            | "transpose"
                            | "pow"
                            | "inv"
                            | "pinv"
                            | "eigenvalues"
                            | "eigenvectors"
                            | "kron"
                    ),
                    "map" => matches!(member, "copy" | "keys" | "values"),
                    _ => false,
                };
                let new = member == "new" || member.starts_with("new_");
                match space {
                    Some(space) if made(space) || bound.is_none() && new => true,
                    _ => bound.is_none() && object == "str" && member == "split",
                }
            }
            _ => false,
        }
    }

    /// `directMutable`: a variable that changes, read outside a call.
    fn direct_mutable(&self, id: Option<Id>) -> Option<Rc<str>> {
        let id = id?;
        let n = &self.t[id];
        match n.k {
            K::Identifier => {
                let binding = &self.bindings[*self.references.get(&id)?];
                binding.reassigned.then(|| binding.name.clone())
            }
            K::BinaryExpression | K::UnaryExpression | K::ConditionalExpression => [n.a, n.b, n.c]
                .into_iter()
                .find_map(|part| self.direct_mutable(part)),
            K::MemberExpression => self
                .direct_mutable(n.a)
                .or_else(|| self.direct_mutable(n.b.filter(|_| n.computed))),
            _ => None,
        }
    }

    /// `checkIntrabarExpression`.
    fn check_intrabars(&self, id: Id) -> Result<(), Fail> {
        let n = &self.t[id];
        if n.k == K::ArrayExpression {
            return n
                .list
                .iter()
                .try_for_each(|item| self.check_intrabars(*item));
        }
        if let Some(name) = self.direct_mutable(Some(id)) {
            return Err(Fail::Other(format!(
                "request.security_lower_tf() 的 expression 不能直接引用可變變數 {name}"
            )));
        }
        if self.returns_collection(Some(id), &mut HashSet::new()) {
            return Err(Fail::Other(
                "request.security_lower_tf() 的 expression 不能直接回傳集合，請使用自訂型別包裝"
                    .into(),
            ));
        }
        Ok(())
    }

    /// What a request asks for may not change with a loop around the call,
    /// in the function it is in or around the calls of that function.
    fn requests(&mut self, library: bool) -> Result<(), Fail> {
        let mut with: Vec<bool> = self
            .functions
            .iter()
            .map(|f| f.sites.iter().any(|(id, _)| self.is_request(*id)))
            .collect();
        // `withRequests`: those that ask, then those that lead there as each
        // pass over the functions finds them; the checks go in that order.
        let mut asking: Vec<usize> = (0..with.len()).filter(|i| with[*i]).collect();
        let mut found = usize::MAX;
        while found != asking.len() {
            found = asking.len();
            for (i, f) in self.functions.iter().enumerate() {
                let mut called = f.sites.iter().filter_map(|(id, _)| self.called(*id));
                if !with[i] && called.any(|g| with[g]) {
                    with[i] = true;
                    asking.push(i);
                }
            }
        }
        let relevant = |id: Id| self.is_request(id) || self.called(id).is_some_and(|g| with[g]);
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
            !self.scopes[s.1].loops.is_empty()
                || self.negative_count(s.0, s.1).is_some()
                || self
                    .request(s.0)
                    .is_some_and(|(name, _)| name == "request.security_lower_tf")
        };
        let heikin_ashi = !library && self.may_nest_heikin_ashi();
        let mut sites = global.iter().chain(own.iter().flatten());
        let strict = asking.iter().any(|f| {
            let f = &self.functions[*f];
            f.exported || !self.dynamic(Some(f))
        });
        if !heikin_ashi
            && !self.fixed_requests
            && !strict
            && !self.mentions_drawing()
            && !sites.any(checked)
        {
            return Ok(());
        }
        let asks = |s: &(Id, ScopeId)| {
            !self.scopes[s.1].loops.is_empty() || self.t[s.0].count_error.is_some()
        };
        let mut sites = global.iter().chain(own.iter().flatten());
        let facts_needed = self.fixed_requests || strict || sites.any(asks);
        self.facts_needed = facts_needed;
        let mut seen = HashSet::new();
        let mut walk = Walk {
            own: &own,
            seen: &mut seen,
            called: Vec::new(),
        };
        for f in asking {
            let mut frame = self.parameters(f, None, &mut Frame::default());
            if self.functions[f].exported {
                for p in &self.functions[f].params {
                    let name = self.bindings[*p].name.clone();
                    let fact = frame.parameters.get_mut(p).expect("a parameter");
                    fact.and(Fact {
                        exported: vec![name],
                        ..Fact::default()
                    });
                }
            }
            self.check_function(f, frame, &[], &mut walk)?;
        }
        let frame = Frame {
            fixed: heikin_ashi.then(Fixed::new),
            ..Frame::default()
        };
        self.check_sites(&global, frame, &[], &mut walk, None)
    }

    /// Whether the requests of the script's body or of a function may be
    /// dynamic: a library's functions keep what it declares.
    fn dynamic(&self, f: Option<&Function>) -> bool {
        f.and_then(|f| f.imported).unwrap_or(!self.fixed_requests)
    }

    /// Whether the text could make a ticker of Heikin Ashi within settings: with
    /// a function of `ticker`, or written out.
    fn may_nest_heikin_ashi(&self) -> bool {
        super::nodes(self.t).into_iter().any(|id| {
            let n = &self.t[id];
            match n.k {
                K::Identifier => &*n.name == "ticker",
                K::Literal => {
                    matches!(&n.lit, Lit::Str(s) if s.contains("BarSetHeikenAshi"))
                }
                _ => false,
            }
        })
    }

    /// `fixedValue`: a value the compiler knows, of literals, constants and the
    /// tickers made of them.
    fn fixed_value(
        &self,
        id: Option<Id>,
        fixed: &Fixed,
        resolving: &mut Vec<BindId>,
    ) -> Option<Folded> {
        let t = self.t;
        let id = id?;
        let n = &t[id];
        let bound = |id: Option<Id>| id.and_then(|id| self.references.get(&id).copied());
        let text = |s: String| Folded {
            value: Lit::Str(Rc::from(s)),
            ty: ConstType::Str,
            exact: false,
        };
        let string = |f: &Folded| match (&f.value, f.ty) {
            (Lit::Str(s), ConstType::Str) => Some(s.clone()),
            _ => None,
        };
        match n.k {
            K::Identifier => {
                let b = bound(Some(id))?;
                let binding = &self.bindings[b];
                if binding.series {
                    return None;
                }
                if binding.parameter {
                    return fixed.get(&b).cloned();
                }
                if binding.index.is_some()
                    || !binding.writes.is_empty()
                    || !binding.loops.is_empty()
                    || resolving.contains(&b)
                {
                    return None;
                }
                resolving.push(b);
                let value = self.fixed_value(binding.initial, fixed, resolving);
                resolving.pop();
                return value;
            }
            K::MemberExpression if bound(n.a).is_some() => return None,
            K::ConditionalExpression => {
                let test = self.fixed_value(n.a, fixed, resolving)?.boolean()?;
                return self.fixed_value(if test { n.b } else { n.c }, fixed, resolving);
            }
            K::BinaryExpression if &*n.name == "+" => {
                let left = self.fixed_value(n.a, fixed, resolving);
                let right = self.fixed_value(n.b, fixed, resolving);
                if let (Some(a), Some(b)) = (
                    left.as_ref().and_then(string),
                    right.as_ref().and_then(string),
                ) {
                    return Some(text(format!("{a}{b}")));
                }
            }
            K::CallExpression => {
                let callee = n.a?;
                if let Some(("ticker", method)) = t.member_names(callee) {
                    if bound(t[callee].a).is_none() {
                        return self
                            .fixed_ticker(method, &n.list, fixed, resolving)
                            .map(text);
                    }
                }
            }
            _ => {}
        }
        match self.name_of(Some(id)).as_deref() {
            Some("session.regular") => return Some(text("regular".into())),
            Some("session.extended") => return Some(text("extended".into())),
            _ => {}
        }
        let value = eval_const(
            t,
            id,
            &ConstEnv {
                lookup: &|_| None,
                enums: &HashMap::new(),
            },
        )?;
        let known = matches!(
            value.ty,
            ConstType::Bool | ConstType::Int | ConstType::Float | ConstType::Str
        );
        known.then_some(value)
    }

    /// `evaluateTicker(method, args)` of arguments that are all known.
    fn fixed_ticker(
        &self,
        method: &str,
        args: &[Id],
        fixed: &Fixed,
        resolving: &mut Vec<BindId>,
    ) -> Option<String> {
        let t = self.t;
        let function = pine_std::function(&format!("ticker.{method}"))?;
        let mut values = vec![Value::Undef; function.params.len()];
        for (i, arg) in args.iter().enumerate() {
            let given = match t[*arg].k {
                K::ObjectExpression => t[*arg].list.iter().map(|p| (t.key(*p), t[*p].b)).collect(),
                _ => vec![("", Some(*arg))],
            };
            for (name, value) in given {
                let value = match self.fixed_value(value, fixed, resolving)?.value {
                    Lit::Str(s) => Value::str(&s),
                    Lit::Num(n) => Value::Num(n),
                    Lit::Bool(b) => Value::Bool(b),
                    Lit::Null => return None,
                };
                let at = match name {
                    "" => i,
                    // They take the object itself.
                    _ if matches!(method, "standard" | "heikinashi") => {
                        values[0] = Value::str("[object Object]");
                        continue;
                    }
                    name => match function.params.iter().position(|p| *p == name) {
                        Some(at) => at,
                        None => continue,
                    },
                };
                if let Some(slot) = values.get_mut(at) {
                    *slot = value;
                }
            }
        }
        (!args.is_empty()).then_some(())?;
        pine_std::ticker::evaluate(method, &values)
    }

    /// `retainedFixedSite`: no test the compiler knows keeps the scope from
    /// running.
    fn retained(&self, scope: ScopeId, frame: &Frame) -> bool {
        let Some(fixed) = frame.fixed.as_ref().filter(|_| !self.nested_heikin_ashi) else {
            return false;
        };
        let mut next = Some(scope);
        while let Some(s) = next {
            if let Some((test, taken)) = self.scopes[s].branch {
                let known = self.fixed_value(Some(test), fixed, &mut Vec::new());
                if known.and_then(|v| v.boolean()).is_some_and(|v| v != taken) {
                    return false;
                }
            }
            next = self.scopes[s].parent;
        }
        true
    }

    /// `usesValue`: something reads a declared variable.
    fn uses_value(&self, pattern: Id) -> bool {
        let n = &self.t[pattern];
        if n.k == K::ArrayPattern {
            return n.list.iter().any(|p| self.uses_value(*p));
        }
        let binding = self.references.get(&pattern);
        binding.is_some_and(|b| self.used.contains(b))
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
        let params = &self.functions[f].params;
        let facts = params
            .iter()
            .map(|p| frame.parameters.get(p).cloned().unwrap_or_default())
            .collect();
        let known = frame.fixed.as_ref().map(|fixed| {
            let text = |p| fixed.get(p).map(|v: &Folded| format!("{v:?}"));
            params.iter().map(text).collect()
        });
        if !walk.seen.insert((f, loops.to_vec(), facts, known)) {
            return Ok(());
        }
        walk.called.push(f);
        let sites = &walk.own[f];
        let result = self.check_sites(sites, frame, loops, walk, Some(f));
        walk.called.pop();
        result
    }

    fn check_sites(
        &mut self,
        sites: &[(Id, ScopeId)],
        mut frame: Frame,
        outer: &[Id],
        walk: &mut Walk<'_>,
        function: Option<usize>,
    ) -> Result<(), Fail> {
        let function = function.map(|f| &self.functions[f]);
        let dynamic = self.dynamic(function);
        let exported = function.is_some_and(|f| f.exported);
        for (id, scope) in sites {
            let mut loops = outer.to_vec();
            loops.extend(&self.scopes[*scope].loops);
            let given = exported && self.is_request(*id);
            if !dynamic && (given || self.scopes[*scope].local) {
                let name = match (self.request(*id), self.called(*id)) {
                    (Some((name, _)), _) => name.to_string(),
                    (None, f) => self.functions[f.expect("a function with a request")]
                        .name
                        .to_string(),
                };
                return Err(Fail::Other(format!(
                    "{name}() 的局部呼叫需要 dynamic_requests=true"
                )));
            }
            let Some((method, parameters)) = self.request(*id) else {
                let f = self.called(*id).expect("a function with a request");
                let mut inner = self.parameters(f, Some(*id), &mut frame);
                if !self.retained(*scope, &frame) {
                    inner.fixed = None;
                }
                self.check_function(f, inner, &loops, walk)?;
                continue;
            };
            let read = self
                .initializers
                .get(id)
                .is_none_or(|p| self.uses_value(*p));
            let prices = method.starts_with("request.security");
            if prices && read && self.retained(*scope, &frame) {
                let symbol = argument(self.t, *id, parameters, "symbol");
                let fixed = frame.fixed.as_ref().expect("retained");
                let symbol = self.fixed_value(symbol, fixed, &mut Vec::new());
                self.nested_heikin_ashi = symbol.is_some_and(|s| {
                    matches!(&s.value, Lit::Str(s)
                        if pine_std::ticker::invalid_nested_heikin_ashi(s))
                });
            }
            if let Some(error) = &self.t[*id].count_error {
                let count = argument(self.t, *id, parameters, "calc_bars_count");
                if self.read(count, &mut frame, None).series {
                    return type_error(error.0.clone(), error.1);
                }
            }
            if let Some(count) = self.negative_count(*id, *scope) {
                return type_error(
                    format!("The \"{method}()\" function cannot have a negative \"calc_bars_count\" value. Use a positive value in the function call. (CE10039)"),
                    self.t[count].argument_start,
                );
            }
            for (argument, value) in self.arguments(*id, parameters) {
                if argument != "expression" && dynamic {
                    continue;
                }
                let fact = self.read(Some(value), &mut frame, None);
                if argument != "expression" {
                    if fact.series {
                        return Err(Fail::Other(format!(
                            "{method}() 的 {argument} 在 dynamic_requests=false 時必須是 simple 或更弱的型別"
                        )));
                    }
                    continue;
                }
                if let Some((_, name)) = fact.loops.iter().find(|(l, _)| loops.contains(l)) {
                    return Err(Fail::Other(format!(
                        "{method}() 的 expression 不能依賴迴圈變數 {name}"
                    )));
                }
                if let Some(name) = fact.exported.first() {
                    return Err(Fail::Other(format!(
                        "{method}() 的 expression 不能依賴匯出函式參數 {name}"
                    )));
                }
                if method == "request.security_lower_tf" {
                    self.check_intrabars(value)?;
                }
            }
            if !prices {
                continue;
            }
            for (_, value) in self.arguments(*id, parameters) {
                let mut seen = HashSet::new();
                let Some((name, imported)) = self.drawing_call(Some(value), &mut seen) else {
                    // All that it leads to was looked at.
                    self.undrawn.borrow_mut().extend(seen);
                    continue;
                };
                if imported {
                    return type_error(
                        format!("\"expression\" argument of {method} function should have no side effects (CE10061)"),
                        None,
                    );
                }
                return type_error(
                    format!("built-in \"{name}\" cannot be used with any parameter of the \"security()\" function. (CE10057)"),
                    None,
                );
            }
        }
        Ok(())
    }

    /// `argumentsFor`: the arguments of a call by name, in the order written.
    fn arguments(&self, call: Id, names: &[&'static str]) -> Vec<(String, Id)> {
        let t = self.t;
        let mut out = Vec::new();
        for (i, arg) in t[call].list.iter().enumerate() {
            if t[*arg].k == K::ObjectExpression {
                for p in &t[*arg].list {
                    out.extend(t[*p].b.map(|value| (t.key(*p).to_string(), value)));
                }
            } else if let Some(name) = names.get(i) {
                out.push((name.to_string(), *arg));
            }
        }
        out
    }

    /// The `calc_bars_count` of a request where it is a negative constant.
    fn negative_count(&self, id: Id, scope: ScopeId) -> Option<Id> {
        let (_, parameters) = self.request(id)?;
        let count = argument(self.t, id, parameters, "calc_bars_count")?;
        let value = self.folded(count, scope)?.int()?;
        (value < 0.0).then_some(count)
    }

    /// Whether anything could be a call of [`Rules::drawing_call`].
    fn mentions_drawing(&self) -> bool {
        super::nodes(self.t).into_iter().any(|id| {
            let n = &self.t[id];
            let word = |ty: &str| {
                let mut words = ty.split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'));
                words.any(is_drawing)
            };
            n.k == K::Identifier && is_drawing(&n.name) || n.var_type.as_deref().is_some_and(word)
        })
    }

    /// `drawingCall`: the first function of a drawing an expression leads to,
    /// and whether through a library's function.
    fn drawing_call(&self, id: Option<Id>, seen: &mut HashSet<Id>) -> Option<(String, bool)> {
        let new = |id: &Id| !self.undrawn.borrow().contains(id) && seen.insert(*id);
        let id = id.filter(new)?;
        let t = self.t;
        let n = &t[id];
        if n.k == K::Identifier {
            let binding = &self.bindings[*self.references.get(&id)?];
            let values = binding.initial.iter().chain(&binding.writes);
            return values
                .copied()
                .find_map(|v| self.drawing_call(Some(v), seen));
        }
        if n.k == K::CallExpression {
            let callee = &t[n.a.expect("a callee")];
            let object = callee.a.filter(|_| callee.k == K::MemberExpression);
            let namespace = object.and_then(|o| {
                let name = t
                    .ident_name(Some(o))
                    .filter(|name| is_drawing(name) && !self.references.contains_key(&o));
                match name {
                    Some(name) => Some(Rc::from(name)),
                    None => self.declared_type(Some(o), &mut HashSet::new()),
                }
            });
            if let Some(namespace) = namespace.filter(|n| is_drawing(n)) {
                if let (false, Some(member)) = (callee.computed, t.ident_name(callee.b)) {
                    return Some((format!("{namespace}.{member}"), false));
                }
            }
            if let Some(f) = self.called(id) {
                let f = &self.functions[f];
                if let Some((name, imported)) = self.drawing_call(f.body, seen) {
                    return Some((name, imported || f.imported.is_some() || self.library));
                }
            }
        }
        let children = t.children(id).into_iter();
        let mut children = children.filter(|(key, _)| n.computed || *key != "property");
        children.find_map(|(_, c)| self.drawing_call(Some(c), seen))
    }

    /// `readParameters`.
    fn parameters(&mut self, f: usize, call: Option<Id>, parent: &mut Frame) -> Frame {
        let params = self.functions[f].params.clone();
        let names: Vec<Rc<str>> = params
            .iter()
            .map(|p| self.bindings[*p].name.clone())
            .collect();
        let names: Vec<&str> = names.iter().map(|n| &**n).collect();
        let mut out = Frame {
            fixed: parent.fixed.clone(),
            ..Frame::default()
        };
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
            let mut fact = self.read(value, parent, None);
            let binding = &self.bindings[*p];
            let annotation = binding.annotation.as_deref().unwrap_or("");
            let varies = binding.series || collection_annotation(annotation);
            fact.series |= varies;
            out.parameters.insert(*p, fact);
            if let (Some(fixed), false) = (&parent.fixed, varies) {
                if let Some(v) = self.fixed_value(value, fixed, &mut Vec::new()) {
                    out.fixed.as_mut().expect("its own").insert(*p, v);
                }
            }
        }
        out
    }

    /// `isSeries`: the type checker's word on it.
    fn is_series(&self, id: Id) -> bool {
        infer(self.t, id, &|_| Lookup::Missing).is_some_and(|q| q.qual == Qual::Series)
    }

    /// `read`: what an expression's value (its slot `index`) changes with.
    fn read(&mut self, id: Option<Id>, frame: &mut Frame, index: Option<usize>) -> Fact {
        let Some(id) = id.filter(|_| self.facts_needed) else {
            return Fact::default();
        };
        let t = self.t;
        let n = &t[id];
        match n.k {
            K::Identifier => self.read_name(id, frame),
            K::MemberExpression => {
                if n.computed {
                    let mut out = self.read(n.a, frame, None);
                    out.and(self.read(n.b, frame, None));
                    out.series = true;
                    return out;
                }
                // A value of a namespace, though a variable may have its name.
                if let Some(known) = infer(t, id, &|_| Lookup::Missing) {
                    return Fact {
                        series: known.qual == Qual::Series,
                        ..Fact::default()
                    };
                }
                let none = HashMap::new();
                let constant = eval_const(
                    t,
                    id,
                    &ConstEnv {
                        lookup: &|_| None,
                        enums: &none,
                    },
                );
                match constant {
                    Some(c) if c.ty != ConstType::Other => Fact::default(),
                    _ => self.read(n.a, frame, None),
                }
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
                out.and(self.read(n.b, frame, index));
                out.and(self.read(n.c, frame, index));
                out
            }
            K::SwitchExpression => {
                let mut out = self.read(n.a, frame, None);
                for arm in &n.list {
                    out.and(self.read(t[*arm].a, frame, None));
                    out.and(self.read(t[*arm].b, frame, index));
                }
                out
            }
            K::CallExpression => self.read_call(id, frame, index),
            _ => {
                let children = t.children(id).into_iter().map(|(_, c)| c).collect();
                let mut out = self.read_all(children, frame);
                out.series |= self.is_series(id);
                out
            }
        }
    }

    fn read_all(&mut self, ids: Vec<Id>, frame: &mut Frame) -> Fact {
        let mut out = Fact::default();
        for id in ids {
            out.and(self.read(Some(id), frame, None));
        }
        out
    }

    fn read_name(&mut self, id: Id, frame: &mut Frame) -> Fact {
        let Some(b) = self.references.get(&id).copied() else {
            return Fact {
                series: self.is_series(id),
                ..Fact::default()
            };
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
            return Fact::default();
        }
        let depth = self.resolving.len();
        let outer = std::mem::replace(&mut self.low, usize::MAX);
        self.resolving.push(b);
        let (initial, index) = (self.bindings[b].initial, self.bindings[b].index);
        let mut out = self.read(initial, frame, index);
        for w in self.bindings[b].writes.clone() {
            out.and(self.read(Some(w), frame, None));
        }
        self.resolving.pop();
        let binding = &self.bindings[b];
        let own = binding.loops.iter().map(|l| (*l, binding.name.clone()));
        out.and(Fact {
            series: !binding.loops.is_empty() || binding.series || !binding.writes.is_empty(),
            loops: own.collect(),
            exported: Vec::new(),
        });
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
        if let Some(f) = self.called(id).filter(|f| !self.returning.contains(f)) {
            let mut inner = self.parameters(f, Some(id), frame);
            let params = self.functions[f].params.iter();
            let facts = params.map(|p| inner.parameters[p].clone()).collect();
            let key = (f, index, facts);
            if let Some(known) = self.returned_facts.get(&key) {
                return known.clone();
            }
            let depth = self.resolving.len();
            let outer = std::mem::replace(&mut self.low, usize::MAX);
            self.returning.push(f);
            let body = self.returned(self.functions[f].body);
            let out = self.read(body, &mut inner, index);
            self.returning.pop();
            if self.low >= depth {
                self.returned_facts.insert(key, out.clone());
            }
            self.low = self.low.min(outer);
            return out;
        }
        let name = self.name_of(n.a);
        let name = name.as_deref().unwrap_or("");
        if name == "input" || name.starts_with("input.") {
            return Fact {
                series: name == "input.source",
                ..Fact::default()
            };
        }
        let callee = &t[n.a.expect("a callee")];
        // `node.callee?.object`: also of `a.b[i]()`.
        let object = callee.a.filter(|_| callee.k == K::MemberExpression);
        let collection = match object.and_then(|o| self.references.get(&o)) {
            Some(b) => self.bindings[*b].collection,
            None => t.ident_name(object).is_some_and(is_collection_namespace),
        };
        let mut out = self.read(object, frame, None);
        out.and(self.read_all(n.list.clone(), frame));
        out.series |= collection || name.starts_with("request.") || self.is_series(id);
        out
    }
}

/// The walk of the requests' checks: the sites of each function, the
/// functions already checked with some facts of their parameters, and those
/// being checked.
struct Walk<'a> {
    own: &'a [Vec<(Id, ScopeId)>],
    #[allow(clippy::type_complexity)]
    seen: &'a mut HashSet<(usize, Vec<Id>, Vec<Fact>, Option<Vec<Option<String>>>)>,
    called: Vec<usize>,
}
