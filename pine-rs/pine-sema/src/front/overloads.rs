// SPDX-License-Identifier: AGPL-3.0-only

//! Overloads and specialisation (`web/src/pine-overloads.ts`, DESIGN.md
//! §1.11.3) for v6, ported walk for walk. Active only when a name is
//! declared more than once or a user method shares a built-in method's name:
//! every declaration of such a name is renamed `name$overloadN`, each call
//! binds its arguments and picks a variant, and an untyped function whose
//! body reaches an overloaded name is cloned per argument signature
//! (`name$typeN`).

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::Pos;

use super::booleans::input_type;
use super::methods::is_builtin_method_name;
use super::scopes::{ScopeId, Scopes};
use super::tree::{Id, Tree, K};
use super::types::{
    annotation, binary_type, conditional_type, infer, q, unary_type, Lookup, Qual, Qualified,
};
use super::Fail;

/// A compiled body: 0 is the script, a function that is not specialised
/// shares it; every specialisation has its own.
pub type Instance = u32;

/// The function a written call runs.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Target {
    /// The declaration (where its name is written).
    pub decl: Pos,
    /// The instance its body's calls are resolved in.
    pub instance: Instance,
}

/// The calls of user functions and methods the resolution decided, by the
/// instance they are written in and where the call starts (and the member
/// called: `a.m().n()` starts once).
pub type Calls = HashMap<(Instance, Pos, String), Target>;

#[derive(Clone)]
pub(super) struct Parameter {
    pub name: Rc<str>,
    pub ty: Option<String>,
    pub qual: Option<Qual>,
    pub optional: bool,
    default: Option<Id>,
}

#[derive(Clone)]
pub(super) struct Variant {
    pub node: Id,
    name: String,
    pub params: Vec<Parameter>,
    pub is_method: bool,
    decl: Pos,
}

pub(super) type VariantId = usize;

/// A single type or the types of a tuple.
#[derive(Clone)]
enum Outcome {
    One(Option<Qualified>),
    Tuple(Vec<Option<Qualified>>),
}

const NOTHING: Outcome = Outcome::One(None);

/// `pineTypes`: the functions a script declares and the types its expressions
/// have, for the choice of an overload and for `calls.rs`.
pub(super) struct Overloads<'t> {
    pub t: &'t mut Tree,
    pub scopes: Scopes<Option<Qualified>>,
    pub variants: Vec<Variant>,
    pub by_name: HashMap<String, Vec<VariantId>>,
    of_node: HashMap<Id, VariantId>,
    groups: HashSet<String>,
    pub fields: HashMap<String, HashMap<String, String>>,
    /// `sourced`: the type of a `ta.*` that follows its source is not taken from
    /// the table, which types it a float.
    certain: bool,
    unsure: HashMap<Id, bool>,
    /// The variant a call was resolved to.
    selected: HashMap<Id, VariantId>,
    declarations: HashMap<VariantId, ScopeId>,
    inferring: HashSet<VariantId>,
    returns: HashMap<VariantId, HashMap<String, Outcome>>,
    /// Per specialised variant, its instances by signature: variants of
    /// their own, with a body of their own.
    specializations: HashMap<VariantId, Vec<(String, VariantId, Instance)>>,
    calls: Calls,
    instances: Instance,
}

/// What the resolution decided.
#[derive(Debug, Default)]
pub struct Resolution {
    /// The names declared more than once, and the methods named like a
    /// built-in one.
    pub groups: HashSet<String>,
    pub calls: Calls,
    /// The generated names (`f$overload2`, `g$overload1$type1`), which the
    /// source frames of errors show, by declaration and instance.
    pub names: HashMap<(Pos, Instance), String>,
}

/// `resolvePineOverloads`: `None` when no name is overloaded.
pub fn resolve(t: &mut Tree) -> Result<Option<Resolution>, Fail> {
    let mut o = Overloads::new(t, false);
    if !o.run()? {
        return Ok(None);
    }
    let mut names = HashMap::new();
    for variants in o.groups.iter().filter_map(|g| o.by_name.get(g)) {
        for v in variants {
            let variant = &o.variants[*v];
            names.insert((variant.decl, 0), variant.name.clone());
        }
    }
    for (_, v, number) in o.specializations.values().flatten() {
        let variant = &o.variants[*v];
        names.insert((variant.decl, *number), variant.name.clone());
    }
    Ok(Some(Resolution {
        groups: o.groups,
        calls: o.calls,
        names,
    }))
}

impl<'t> Overloads<'t> {
    pub fn new(t: &'t mut Tree, certain: bool) -> Overloads<'t> {
        Overloads {
            t,
            scopes: Scopes::new(),
            variants: Vec::new(),
            by_name: HashMap::new(),
            of_node: HashMap::new(),
            groups: HashSet::new(),
            fields: HashMap::new(),
            certain,
            unsure: HashMap::new(),
            selected: HashMap::new(),
            declarations: HashMap::new(),
            inferring: HashSet::new(),
            returns: HashMap::new(),
            specializations: HashMap::new(),
            calls: HashMap::new(),
            instances: 0,
        }
    }

    /// The functions, methods and types, by name; the names in their order.
    pub fn declared(&mut self) -> Vec<String> {
        let root = self.t.root;
        let mut names: Vec<String> = Vec::new();
        for id in self.t[root].list.clone() {
            let n = &self.t[id];
            if n.k == K::TypeDefinition {
                let fields = n
                    .list
                    .iter()
                    .map(|f| {
                        let f = &self.t[*f];
                        (
                            f.name.to_string(),
                            f.var_type.as_deref().unwrap_or("").to_string(),
                        )
                    })
                    .collect();
                self.fields.insert(n.name.to_string(), fields);
            }
            if n.k != K::FunctionDeclaration {
                continue;
            }
            let name = &self.t[n.a.expect("a name")];
            let key = name.name.to_string();
            let params = n
                .list
                .iter()
                .map(|p| {
                    let p = &self.t[*p];
                    let optional = p.k == K::AssignmentPattern;
                    let id = if optional {
                        &self.t[p.a.expect("a name")]
                    } else {
                        p
                    };
                    let (ty, qual) = annotation(id.var_type.as_deref());
                    Parameter {
                        name: id.name.clone(),
                        ty: ty.map(|t| t.to_string()),
                        qual,
                        optional,
                        default: if optional { p.b } else { None },
                    }
                })
                .collect();
            let list = self.by_name.entry(key.clone()).or_default();
            if list.is_empty() {
                names.push(key.clone());
            }
            list.push(self.variants.len());
            self.of_node.insert(id, self.variants.len());
            self.variants.push(Variant {
                node: id,
                name: format!("{key}$overload{}", list.len()),
                params,
                is_method: name.is_method,
                decl: n.at,
            });
        }
        names
    }

    /// The scope a function's body is read in, at the place of its declaration.
    pub fn declare(&mut self, node: Id, scope: ScopeId) {
        if let Some(v) = self.of_node.get(&node).copied() {
            let declared = self.scopes.child(Some(scope));
            self.declarations.insert(v, declared);
        }
    }

    fn run(&mut self) -> Result<bool, Fail> {
        let root = self.t.root;
        for name in &self.declared() {
            let list = &self.by_name[name];
            if list.len() > 1 || self.variants[list[0]].is_method && is_builtin_method_name(name) {
                self.groups.insert(name.clone());
            }
        }
        if self.groups.is_empty() {
            return Ok(false);
        }
        self.find_specializations();
        let declared = self.variants.len();
        let scope = self.scopes.child(None);
        self.visit(Some(root), scope, None, 0)?;
        for v in 0..declared {
            let name = self.t[self.variants[v].node].a.expect("a name");
            if self.groups.contains(&*self.t[name].name) {
                self.t[name].name = Rc::from(self.variants[v].name.as_str());
            }
        }
        if !self.specializations.is_empty() {
            let mut body = Vec::new();
            for id in self.t[root].list.clone() {
                let instances = self
                    .of_node
                    .get(&id)
                    .and_then(|v| self.specializations.get(v))
                    .filter(|i| !i.is_empty());
                match instances {
                    Some(list) => body.extend(list.iter().map(|(_, v, _)| self.variants[*v].node)),
                    None => body.push(id),
                }
            }
            self.t[root].list = body;
        }
        Ok(true)
    }

    /// Only untyped functions whose bodies reach an overloaded call need
    /// bodies of their own.
    fn find_specializations(&mut self) {
        let mut references: Vec<(VariantId, HashSet<String>)> = Vec::new();
        for (v, variant) in self.variants.iter().enumerate() {
            if variant.params.iter().all(|p| p.ty.is_some()) {
                continue;
            }
            let mut names = HashSet::new();
            let mut stack = vec![self.t[variant.node].b.expect("a body")];
            while let Some(id) = stack.pop() {
                let n = &self.t[id];
                if n.k == K::CallExpression {
                    let callee = &self.t[n.a.expect("a callee")];
                    let name = match callee.k {
                        K::Identifier => Some(&*callee.name),
                        K::MemberExpression => self.t.ident_name(callee.b),
                        _ => None,
                    };
                    if let Some(name) = name {
                        names.insert(name.to_string());
                    }
                }
                stack.extend(self.t.children(id).into_iter().map(|(_, c)| c));
            }
            references.push((v, names));
        }
        let mut typed: HashSet<String> = self.groups.clone();
        loop {
            let before = self.specializations.len();
            for (v, names) in &references {
                if !self.specializations.contains_key(v) && names.iter().any(|n| typed.contains(n))
                {
                    self.specializations.insert(*v, Vec::new());
                    let name = self.t[self.variants[*v].node].a.expect("a name");
                    typed.insert(self.t[name].name.to_string());
                }
            }
            if self.specializations.len() == before {
                break;
            }
        }
    }

    // -----------------------------------------------------------------
    // Types.

    /// `supplied`: each parameter's argument, `None` when they do not fit.
    fn supplied(&self, v: VariantId, args: &[Id]) -> Option<Vec<Option<Id>>> {
        let params = &self.variants[v].params;
        let mut bound: Vec<Option<Id>> = vec![None; params.len()];
        for (i, a) in args.iter().enumerate() {
            if self.t[*a].k == K::ObjectExpression {
                for p in &self.t[*a].list {
                    let key = self.t.key(*p);
                    let k = params.iter().position(|x| &*x.name == key)?;
                    if bound[k].is_some() {
                        return None;
                    }
                    bound[k] = self.t[*p].b;
                }
            } else {
                *bound.get_mut(i)? = Some(*a);
            }
        }
        params
            .iter()
            .zip(&bound)
            .all(|(p, b)| p.optional || b.is_some())
            .then_some(bound)
    }

    /// `callFrame`: the function's scope and signature for these arguments.
    pub fn call_frame(
        &mut self,
        v: VariantId,
        args: &[Id],
        caller: ScopeId,
    ) -> Option<(ScopeId, String)> {
        let bound = self.supplied(v, args)?;
        let declared = self.declarations.get(&v).copied();
        let local = self.scopes.child(declared);
        let mut signature = Vec::new();
        for (k, argument) in bound.into_iter().enumerate() {
            let p = &self.variants[v].params[k];
            let (name, default) = (p.name.clone(), p.default);
            let ty = match &p.ty {
                Some(ty) => Some(Qualified::named(ty, p.qual.unwrap_or(Qual::Series))),
                None => match argument {
                    Some(a) => self.value_type(Some(a), caller),
                    None => self.value_type(default, local),
                },
            };
            signature.push(ty.as_ref().map_or_else(|| "?".to_string(), Qualified::text));
            self.scopes.set(local, &name, ty);
        }
        Some((local, signature.join(",")))
    }

    /// `callArgs`: a member call's receiver is its first argument.
    pub fn call_args(&self, id: Id) -> Vec<Id> {
        let n = &self.t[id];
        let callee = &self.t[n.a.expect("a callee")];
        let mut args = n.list.clone();
        if callee.k == K::MemberExpression {
            args.insert(0, callee.a.expect("an object"));
        }
        args
    }

    fn function_result(&mut self, v: VariantId, args: &[Id], scope: ScopeId) -> Outcome {
        let Some((local, key)) = self.call_frame(v, args, scope) else {
            return NOTHING;
        };
        if self.inferring.contains(&v) {
            return NOTHING;
        }
        if let Some(known) = self.returns.get(&v).and_then(|c| c.get(&key)) {
            return known.clone();
        }
        self.inferring.insert(v);
        let body = self.t[self.variants[v].node].b;
        let result = self.returned(body, local);
        self.returns
            .entry(v)
            .or_default()
            .insert(key, result.clone());
        self.inferring.remove(&v);
        result
    }

    fn returned(&mut self, id: Option<Id>, scope: ScopeId) -> Outcome {
        let Some(id) = id else { return NOTHING };
        match self.t[id].k {
            K::ReturnStatement => {
                let value = self.t[id].a;
                self.expression_type(value, scope)
            }
            K::IfStatement => {
                let (then, other) = (self.t[id].b, self.t[id].c);
                let inner = self.scopes.child(Some(scope));
                let a = self.returned(then, inner);
                let b = match other {
                    Some(other) => {
                        let inner = self.scopes.child(Some(scope));
                        self.returned(Some(other), inner)
                    }
                    None => Outcome::One(Some(q("na", Qual::Series))),
                };
                joined_result(&a, &b)
            }
            K::BlockStatement => {
                let body = self.t[id].list.clone();
                for s in &body {
                    if self.t[*s].k == K::VariableDeclaration {
                        for d in self.t[*s].list.clone() {
                            self.bind_variable(d, scope);
                        }
                    }
                }
                self.returned(body.last().copied(), scope)
            }
            _ => NOTHING,
        }
    }

    pub fn value_type(&mut self, id: Option<Id>, scope: ScopeId) -> Option<Qualified> {
        match self.expression_type(id, scope) {
            Outcome::One(t) => t,
            Outcome::Tuple(_) => None,
        }
    }

    fn expression_type(&mut self, id: Option<Id>, scope: ScopeId) -> Outcome {
        let Some(id) = id else { return NOTHING };
        let one = |t: Qualified| Outcome::One(Some(t));
        let n = &self.t[id];
        match n.k {
            K::ArrayExpression => {
                let items = n.list.clone();
                return Outcome::Tuple(
                    items
                        .into_iter()
                        .map(|i| self.value_type(Some(i), scope))
                        .collect(),
                );
            }
            K::SwitchExpression => {
                let values: Vec<Option<Id>> = n.list.iter().map(|c| self.t[*c].b).collect();
                let types: Vec<Outcome> = values
                    .into_iter()
                    .map(|v| self.expression_type(v, scope))
                    .collect();
                if let Some(joined) = types.into_iter().reduce(|a, b| joined_result(&a, &b)) {
                    return joined;
                }
            }
            K::BinaryExpression | K::UnaryExpression | K::ConditionalExpression => {
                let (k, op, slots) = (n.k, n.name.clone(), [n.a, n.b, n.c]);
                // The operands become names, the statements of a branch do not.
                let rest: Vec<Id> = n.stmts.iter().chain(&n.stmts2).copied().collect();
                let rest = rest.into_iter().chain(n.extra);
                let sourced = self.certain && rest.fold(false, |s, x| self.sourced(x) || s);
                let types: Vec<Option<Qualified>> = slots
                    .into_iter()
                    .flatten()
                    .map(|s| self.value_type(Some(s), scope))
                    .collect();
                let ty = types.into_iter().collect::<Option<Vec<_>>>().and_then(|x| {
                    match (k, x.as_slice()) {
                        (K::UnaryExpression, [x]) => unary_type(&op, x.clone()),
                        (K::BinaryExpression, [a, b]) => binary_type(&op, a, b),
                        (_, [t, a, b]) => conditional_type(t, a, b),
                        _ => None,
                    }
                });
                if let Some(ty) = ty.filter(|_| !sourced) {
                    return one(if &*op == "/" && ty.is("int") {
                        q("float", ty.qual)
                    } else {
                        ty
                    });
                }
                if matches!(
                    &*op,
                    "==" | "!=" | "<" | "<=" | ">" | ">=" | "&&" | "||" | "!"
                ) {
                    return one(q("bool", Qual::Series));
                }
            }
            K::CallExpression => {
                if let Some(t) = self.call_type(id, scope) {
                    return t;
                }
            }
            K::MemberExpression => {
                let (object, computed) = (n.a, n.computed);
                let property = self.t.ident_name(n.b).map(str::to_string);
                let owner = self.value_type(object, scope);
                if let Some(owner) = owner {
                    if computed {
                        return one(owner.with(Qual::Series));
                    }
                    let field = property.and_then(|p| self.fields.get(&*owner.ty)?.get(&p));
                    if let Some(field) = field {
                        let ty = annotation(Some(field)).0;
                        return one(match ty {
                            Some(ty) => Qualified {
                                ty,
                                qual: Qual::Series,
                            },
                            None => Qualified::named(field, Qual::Series),
                        });
                    }
                }
            }
            _ => {}
        }
        if self.sourced(id) {
            return NOTHING;
        }
        let known = infer(self.t, id, &|name| match self.scopes.get(scope, name) {
            None => Lookup::Missing,
            Some(None) => Lookup::Unknown,
            Some(Some(t)) => Lookup::Known(t.clone()),
        });
        let n = &self.t[id];
        Outcome::One(known.map(|t| {
            if n.k == K::BinaryExpression && &*n.name == "/" && t.is("int") {
                q("float", t.qual)
            } else {
                t
            }
        }))
    }

    fn call_type(&mut self, id: Id, scope: ScopeId) -> Option<Outcome> {
        let one = |t: Qualified| Some(Outcome::One(Some(t)));
        let callee_id = self.t[id].a?;
        let callee = &self.t[callee_id];
        let member = callee.k == K::MemberExpression;
        let object = if member { callee.a } else { None };
        let receiver = self.t.ident_name(object).unwrap_or("").to_string();
        let method = if member {
            self.t.ident_name(callee.b).unwrap_or("").to_string()
        } else {
            String::new()
        };
        let name = self.t.ident_name(Some(callee_id)).map(str::to_string);
        let computed = callee.computed;
        let free = !self.scopes.has(scope, &receiver);
        let series = |ty: String| one(Qualified::named(&ty, Qual::Series));
        if receiver == "timeframe" && method == "change" {
            return one(q("bool", Qual::Series));
        }
        if receiver == "input" {
            if let Some(ty) = input_type(&method) {
                let qual = if method == "source" {
                    Qual::Series
                } else {
                    Qual::Input
                };
                return one(q(ty, qual));
            }
        }
        if receiver == "str" && method == "length" {
            let arg = self.t[id].list.first().copied();
            let value = arg.and_then(|a| {
                if self.t[a].k == K::ObjectExpression {
                    self.t[a].list.first().and_then(|p| self.t[*p].b)
                } else {
                    Some(a)
                }
            });
            let qual = self
                .value_type(value, scope)
                .map_or(Qual::Series, |t| t.qual);
            return one(q("int", qual));
        }
        if matches!(name.as_deref(), Some("time" | "time_close")) {
            return one(q("int", Qual::Series));
        }
        if method == "new" && self.fields.contains_key(&receiver) {
            return series(receiver);
        }
        if receiver == "array" && free && method == "from" {
            let types: Vec<Option<Qualified>> = self.t[id]
                .list
                .clone()
                .into_iter()
                .map(|a| self.value_type(Some(a), scope))
                .collect();
            let item = types
                .into_iter()
                .reduce(|a, b| joined_scalar(a.as_ref(), b.as_ref()))
                .flatten();
            if let Some(item) = item {
                return series(format!("array<{}>", item.ty));
            }
        }
        if matches!(receiver.as_str(), "array" | "matrix") && free {
            if let Some(element) = method.strip_prefix("new_") {
                return series(format!("{receiver}<{element}>"));
            }
        }
        if receiver == "map" && free && method == "new" {
            if let Some(types) = &self.t[id].map_types {
                return series(format!("map<{types}>"));
            }
        }
        if is_drawing(&receiver) && free && matches!(method.as_str(), "new" | "copy") {
            return series(receiver);
        }
        if method == "copy" && member && !computed {
            if let Some(owner) = self.value_type(object, scope) {
                if is_drawing(&owner.ty) {
                    return one(owner.with(Qual::Series));
                }
            }
        }
        if let Some(object) = object {
            if self.t.member_names(object) == Some(("chart", "point"))
                && !self.scopes.has(scope, "chart")
                && matches!(
                    method.as_str(),
                    "new" | "from_index" | "from_time" | "now" | "copy"
                )
            {
                return one(q("chart.point", Qual::Series));
            }
        }
        let list = name.as_deref().and_then(|n| self.by_name.get(n));
        let single = list.is_some_and(|l| l.len() == 1);
        let chosen = self.selected.get(&id).copied();
        let variant = chosen.or_else(|| list.and_then(|l| l.last().copied()));
        if let Some(v) = variant {
            let node = &self.t[self.variants[v].node];
            let raw = node
                .return_type
                .clone()
                .or_else(|| node.a.and_then(|i| self.t[i].return_type.clone()));
            let (ty, qual) = annotation(raw.as_deref());
            if let Some(ty) = ty {
                return one(Qualified {
                    ty,
                    qual: qual.unwrap_or(Qual::Series),
                });
            }
            if chosen.is_some() || single {
                let args = self.call_args(id);
                return Some(self.function_result(v, &args, scope));
            }
        }
        if let Some(name @ ("int" | "float" | "bool" | "string" | "color")) = name.as_deref() {
            let arg = self.t[id].list.first().copied();
            let qual = self.value_type(arg, scope).map_or(Qual::Series, |t| t.qual);
            return one(Qualified::named(name, qual));
        }
        None
    }

    pub fn bind_variable(&mut self, id: Id, scope: ScopeId) {
        let n = &self.t[id];
        let (name, init) = (n.a.expect("a name"), n.b);
        let own = n.var_type.clone().or_else(|| self.t[name].var_type.clone());
        let (ty, qual) = annotation(own.as_deref());
        let result = self.expression_type(init, scope);
        if self.t[name].k == K::Identifier {
            let text = self.t[name].name.clone();
            let value = match result {
                Outcome::One(t) => t,
                Outcome::Tuple(_) => None,
            };
            let bound = match ty {
                Some(ty) => Some(Qualified {
                    ty,
                    qual: qual.or(value.map(|v| v.qual)).unwrap_or(Qual::Series),
                }),
                None => value,
            };
            self.scopes.set(scope, &text, bound);
        } else {
            for (i, e) in self.t[name].list.clone().into_iter().enumerate() {
                if self.t[e].k == K::Identifier {
                    let ty = match &result {
                        Outcome::Tuple(items) => items.get(i).cloned().flatten(),
                        Outcome::One(_) => None,
                    };
                    let text = self.t[e].name.clone();
                    self.scopes.set(scope, &text, ty);
                }
            }
        }
    }

    /// `bindElements`: the variables of a `for … in` loop are the elements of
    /// its collection, and before them the index; a map gives its pairs, a
    /// matrix its rows.
    pub fn bind_elements(&mut self, node: Id, scope: ScopeId) {
        let init = self.t[node].a.expect("a header");
        let d = self.t[init].list[0];
        let (target, iterable) = (self.t[d].a.expect("a name"), self.t[d].b);
        let ty = self.value_type(iterable, scope);
        let text = ty.map(|t| t.ty.to_string()).unwrap_or_default();
        let parts = text.split_once('<').and_then(|(kind, rest)| {
            let types = rest.strip_suffix('>').filter(|t| !t.is_empty())?;
            matches!(kind, "array" | "matrix" | "map").then_some((kind, types))
        });
        let (key, value) = match parts {
            None => (None, None),
            Some(("map", types)) => {
                let mut types = types.split(',').map(|t| t.trim().to_string());
                (types.next(), types.next())
            }
            Some(("matrix", types)) => (Some("int".into()), Some(format!("array<{types}>"))),
            Some((_, types)) => (Some("int".into()), Some(types.to_string())),
        };
        let series = |ty: Option<String>| {
            let ty = ty.filter(|t| !t.is_empty());
            ty.map(|ty| Qualified::named(&ty, Qual::Series))
        };
        let (key, value) = (series(key), series(value));
        if self.t[target].k == K::Identifier {
            let name = self.t[target].name.clone();
            self.scopes.set(scope, &name, value);
            return;
        }
        for (i, part) in self.t[target].list.clone().into_iter().enumerate() {
            let name = self.t[part].name.clone();
            let ty = if i == 0 { &key } else { &value };
            self.scopes.set(scope, &name, ty.clone());
        }
    }

    /// Whether a value has the type of a source the table does not follow.
    fn sourced(&mut self, id: Id) -> bool {
        if !self.certain {
            return false;
        }
        if let Some(known) = self.unsure.get(&id) {
            return *known;
        }
        let n = &self.t[id];
        let callee = n.a.filter(|_| n.k == K::CallExpression);
        let own = callee.is_some_and(|c| match self.t.member_names(c) {
            Some(("ta", name)) => !has_a_type(name),
            _ => false,
        });
        let children = self.t.all_children(id);
        let result = own || children.into_iter().any(|(_, c)| self.sourced(c));
        self.unsure.insert(id, result);
        result
    }

    // -----------------------------------------------------------------
    // Calls.

    fn choose(
        &mut self,
        call: Id,
        candidates: &[VariantId],
        scope: ScopeId,
        owner: Option<VariantId>,
    ) -> Result<Option<VariantId>, Fail> {
        // Inside a variant only the earlier ones are candidates.
        let current = owner.and_then(|o| candidates.iter().position(|c| *c == o));
        let args = self.call_args(call);
        let mut matching: Vec<(VariantId, u32, u32)> = Vec::new();
        for v in candidates[..current.unwrap_or(candidates.len())]
            .iter()
            .copied()
        {
            if self.t[call].imported_call && !self.t[self.variants[v].node].exported {
                continue;
            }
            let Some(bound) = self.supplied(v, &args) else {
                continue;
            };
            let (mut casts, mut unknown, mut valid) = (0, 0, true);
            // In the order the arguments were bound (`Map`).
            for (k, argument) in self.binding_order(v, &args, &bound) {
                let actual = self.value_type(Some(argument), scope);
                let p = &self.variants[v].params[k];
                let (Some(actual), Some(ty)) = (actual, &p.ty) else {
                    unknown += 1;
                    continue;
                };
                if p.qual.is_some_and(|q| actual.qual > q) {
                    valid = false;
                    break;
                }
                if actual.is(ty) {
                    continue;
                }
                if actual.is("int") && ty == "float" {
                    casts += 1;
                } else {
                    valid = false;
                    break;
                }
            }
            if valid {
                matching.push((v, casts, unknown));
            }
        }
        matching.sort_by_key(|(_, casts, unknown)| (*casts, *unknown));
        let callee = &self.t[self.t[call].a.expect("a callee")];
        let member = (callee.k == K::MemberExpression)
            .then(|| self.t.ident_name(callee.b).unwrap_or("").to_string());
        if matching.is_empty() && member.as_deref().is_some_and(is_builtin_method_name) {
            return Ok(None);
        }
        let name = member.unwrap_or_else(|| callee.name.to_string());
        let name = name.split('$').next_back().unwrap_or("").to_string();
        let Some(first) = matching.first() else {
            return Err(Fail::Other(format!("函式 {name}() 的引數無法對應任何覆載")));
        };
        if matching
            .get(1)
            .is_some_and(|m| (m.1, m.2) == (first.1, first.2))
        {
            return Err(Fail::Other(format!("無法判定函式 {name}() 的覆載")));
        }
        Ok(Some(first.0))
    }

    fn binding_order(&self, v: VariantId, args: &[Id], bound: &[Option<Id>]) -> Vec<(usize, Id)> {
        let mut out = Vec::new();
        for (i, a) in args.iter().enumerate() {
            if self.t[*a].k == K::ObjectExpression {
                for p in &self.t[*a].list {
                    let key = self.t.key(*p);
                    if let Some(k) = self.variants[v].params.iter().position(|x| &*x.name == key) {
                        out.extend(bound[k].map(|b| (k, b)));
                    }
                }
            } else {
                out.push((i, *a));
            }
        }
        out
    }

    fn visit(
        &mut self,
        id: Option<Id>,
        scope: ScopeId,
        owner: Option<VariantId>,
        instance: Instance,
    ) -> Result<(), Fail> {
        let Some(id) = id else { return Ok(()) };
        match self.t[id].k {
            K::FunctionDeclaration => {
                let declared = self.scopes.child(Some(scope));
                let variant = self.of_node.get(&id).copied();
                if let Some(v) = variant {
                    self.declarations.insert(v, declared);
                    if self.specializations.contains_key(&v) {
                        return Ok(());
                    }
                }
                let local = self.scopes.child(Some(scope));
                for p in self.t[id].list.clone() {
                    let (name, default) = if self.t[p].k == K::AssignmentPattern {
                        (self.t[p].a.expect("a name"), self.t[p].b)
                    } else {
                        (p, None)
                    };
                    let (ty, qual) = annotation(self.t[name].var_type.as_deref());
                    self.visit(default, scope, owner, instance)?;
                    let text = self.t[name].name.clone();
                    let ty = ty.map(|ty| Qualified {
                        ty,
                        qual: qual.unwrap_or(Qual::Series),
                    });
                    self.scopes.set(local, &text, ty);
                }
                let body = self.t[id].b;
                return self.visit(body, local, variant, instance);
            }
            K::BlockStatement => {
                let local = if self.t[id].sequence {
                    scope
                } else {
                    self.scopes.child(Some(scope))
                };
                for s in self.t[id].list.clone() {
                    self.visit(Some(s), local, owner, instance)?;
                }
                return Ok(());
            }
            K::ForStatement => {
                let local = self.scopes.child(Some(scope));
                let n = &self.t[id];
                if n.for_in {
                    let (header, body) = (n.a.expect("a header"), n.d);
                    let iterable = self.t[self.t[header].list[0]].b;
                    self.visit(iterable, scope, owner, instance)?;
                    self.bind_elements(id, local);
                    return self.visit(body, local, owner, instance);
                }
                for part in [n.a, n.b, n.c, n.d] {
                    self.visit(part, local, owner, instance)?;
                }
                return Ok(());
            }
            K::VariableDeclarator => {
                let init = self.t[id].b;
                self.visit(init, scope, owner, instance)?;
                self.bind_variable(id, scope);
                return Ok(());
            }
            K::CallExpression => return self.visit_call(id, scope, owner, instance),
            _ => {}
        }
        for (_, child) in self.t.children(id) {
            self.visit(Some(child), scope, owner, instance)?;
        }
        Ok(())
    }

    fn visit_call(
        &mut self,
        id: Id,
        scope: ScopeId,
        owner: Option<VariantId>,
        instance: Instance,
    ) -> Result<(), Fail> {
        let callee = self.t[id].a.expect("a callee");
        let receiver = self.t[callee]
            .a
            .filter(|_| self.t[callee].k == K::MemberExpression);
        self.visit(receiver, scope, owner, instance)?;
        for a in self.t[id].list.clone() {
            self.visit(Some(a), scope, owner, instance)?;
        }
        let member = self.t[callee].k == K::MemberExpression && !self.t[callee].computed;
        let name = if member {
            self.t.ident_name(self.t[callee].b)
        } else {
            self.t.ident_name(Some(callee))
        };
        let Some(name) = name.map(str::to_string) else {
            return Ok(());
        };
        let Some(list) = self.by_name.get(&name).cloned() else {
            return Ok(());
        };
        if member {
            let r = receiver.expect("a receiver");
            if self.t[r].k == K::Identifier
                && !self.scopes.has(scope, &self.t[r].name)
                && self.value_type(Some(r), scope).is_none()
            {
                return Ok(());
            }
        }
        let candidates: Vec<VariantId> = if member {
            list.into_iter()
                .filter(|v| self.variants[*v].is_method)
                .collect()
        } else {
            list
        };
        if candidates.is_empty() {
            return Ok(());
        }
        let group = self.groups.contains(&name);
        let variant = if group {
            match self.choose(id, &candidates, scope, owner)? {
                Some(v) => v,
                None => return Ok(()),
            }
        } else {
            candidates[0]
        };
        let key = (instance, self.t[id].at, name.clone());
        let mut target = Target {
            decl: self.variants[variant].decl,
            instance: 0,
        };
        let specialized = self.specializations.contains_key(&variant);
        // The receiver becomes the first argument.
        if member && (group || specialized) {
            self.t[id].list = self.call_args(id);
            let callee = self.t.ident(&name);
            self.t[id].a = Some(callee);
        }
        let callee = self.t[id].a.expect("a callee");
        if specialized {
            let args = self.t[id].list.clone();
            let Some((local, signature)) = self.call_frame(variant, &args, scope) else {
                let name = &self.t[callee].name;
                return Err(Fail::Other(format!("函式 {name}() 的引數無法對應參數")));
            };
            let known = self.specializations[&variant]
                .iter()
                .find(|(s, _, _)| *s == signature)
                .map(|(_, v, i)| (*v, *i));
            let (body, number) = match known {
                Some(body) => body,
                None => {
                    let node = self
                        .t
                        .clone_deep(self.variants[variant].node, &mut HashMap::new());
                    let count = self.specializations[&variant].len() + 1;
                    let own = self.t[node].a.expect("a name");
                    let mut copy = self.variants[variant].clone();
                    copy.name = format!("{}$type{count}", copy.name);
                    copy.node = node;
                    self.t[own].name = Rc::from(copy.name.as_str());
                    self.instances += 1;
                    let number = self.instances;
                    let body = self.variants.len();
                    self.variants.push(copy);
                    self.specializations
                        .get_mut(&variant)
                        .expect("instances")
                        .push((signature, body, number));
                    let declared = match self.declarations.get(&variant) {
                        Some(d) => *d,
                        None => self.scopes.child(None),
                    };
                    self.declarations.insert(body, declared);
                    let block = self.t[node].b;
                    self.visit(block, local, Some(variant), number)?;
                    (body, number)
                }
            };
            target.instance = number;
            self.selected.insert(id, body);
            self.t[callee].name = Rc::from(self.variants[body].name.as_str());
        } else {
            self.selected.insert(id, variant);
            if group {
                self.t[callee].name = Rc::from(self.variants[variant].name.as_str());
            }
        }
        self.calls.insert(key, target);
        Ok(())
    }
}

/// The `ta.*` whose type is the same whatever they read.
fn has_a_type(name: &str) -> bool {
    matches!(
        name,
        "sma"
            | "ema"
            | "rma"
            | "wma"
            | "hma"
            | "vwma"
            | "swma"
            | "alma"
            | "rsi"
            | "atr"
            | "tr"
            | "stdev"
            | "variance"
            | "dev"
            | "cci"
            | "cmo"
            | "cog"
            | "mfi"
            | "linreg"
            | "sar"
            | "tsi"
            | "wpr"
            | "bbw"
            | "kcw"
            | "correlation"
            | "percentrank"
            | "obv"
            | "accdist"
            | "nvi"
            | "pvi"
            | "pvt"
            | "wad"
            | "wvad"
            | "iii"
            | "cross"
            | "crossover"
            | "crossunder"
            | "rising"
            | "falling"
            | "barssince"
            | "highestbars"
            | "lowestbars"
    )
}

fn is_drawing(ty: &str) -> bool {
    matches!(
        ty,
        "line" | "label" | "box" | "table" | "polyline" | "linefill"
    )
}

/// `joinedScalar`.
fn joined_scalar(a: Option<&Qualified>, b: Option<&Qualified>) -> Option<Qualified> {
    let (a, b) = (a?, b?);
    let qual = a.qual.max(b.qual);
    if a.ty == b.ty || b.is("na") {
        Some(a.with(qual))
    } else if a.is("na") {
        Some(b.with(qual))
    } else if a.numeric() && b.numeric() {
        Some(q("float", qual))
    } else {
        None
    }
}

/// `joinedResult`.
fn joined_result(a: &Outcome, b: &Outcome) -> Outcome {
    match (a, b) {
        (Outcome::Tuple(a), Outcome::Tuple(b)) if a.len() == b.len() => Outcome::Tuple(
            a.iter()
                .zip(b)
                .map(|(x, y)| joined_scalar(x.as_ref(), y.as_ref()))
                .collect(),
        ),
        (Outcome::One(a), Outcome::One(b)) => Outcome::One(joined_scalar(a.as_ref(), b.as_ref())),
        _ => NOTHING,
    }
}
