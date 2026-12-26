// SPDX-License-Identifier: AGPL-3.0-only

//! The type checks and rewrites of `web/src/pine-booleans.ts`
//! (`resolvePineBooleans`, DESIGN.md §1.11.1, §1.11.2) for v6, with
//! `pine-format-diagnostics.ts`, `pine-plot-budget.ts` and
//! `pine-name-resolution.ts`, ported walk for walk: a check fires only when
//! the operand's type is known, and the first failure in the order of the
//! walk is the script's error.

use std::borrow::Cow;
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::Pos;

use super::declaration::{INDICATOR, STRATEGY};
use super::scopes::{ScopeId, Scopes};
use super::tree::{lit_text, Id, Lit, Tree, K};
use super::types::{annotation, describe, infer, q, Lookup, Qual, Qualified};
use super::{located, Fail};

type BindId = usize;

struct Bind {
    ty: Qualified,
    /// `written`: a colour, display or ticker option assigned after its
    /// declaration (series from then on).
    written: bool,
    /// `enumNamespaces`: the name of an enum.
    namespace: bool,
    /// `historyBranches`: the declarator of an else-less `if` value.
    branch: Option<Id>,
}

/// How a function's colours fold when it is called with constant arguments
/// (`PineColorCallPlan`): the sites of its tints, the plans of its calls.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Plan {
    pub tints: Vec<u32>,
    pub calls: Vec<(u32, Plan)>,
}

impl Plan {
    fn is_empty(&self) -> bool {
        self.tints.is_empty() && self.calls.is_empty()
    }
}

/// `color._stockTint`'s third argument.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tint {
    /// Always folded.
    Always,
    /// Folded where the plan of the running call names the site.
    Site(u32),
}

impl Notes {
    /// The notes of another text (a library); its plots are nobody's.
    pub fn add(&mut self, other: Notes) {
        self.tints.extend(other.tints);
        self.plans.extend(other.plans);
        self.sites.extend(other.sites);
        self.carry_if.extend(other.carry_if);
        self.boolean_blocks.extend(other.boolean_blocks);
        self.text_blocks.extend(other.text_blocks);
        self.empty_strings.extend(other.empty_strings);
        self.guards.extend(other.guards);
        self.merges.extend(other.merges);
    }
}

/// `missingOverloads`: the argument no variant takes a bool for, and what is
/// expected.
pub(super) fn missing_overload(name: &str) -> Option<(&'static str, &'static str)> {
    Some(match name {
        "na" => ("x", "simple float"),
        "nz" => ("source", "simple int"),
        "fixnan" => ("source", "series float"),
        _ => return None,
    })
}

/// What the checks leave for the later stages.
#[derive(Default)]
pub struct Notes {
    pub plot_count: u32,
    /// `color.new` calls written `color._stockTint`.
    pub tints: HashMap<Id, Tint>,
    /// `_stockColorInvocation` of the calls outside functions: the site and
    /// the plan of the called function's body.
    pub plans: HashMap<Id, (u32, Plan)>,
    /// The color site of every call that has one.
    pub sites: HashMap<Id, u32>,
    /// `_stockCarryIf`: the declarators of the carry-if rewrite.
    pub carry_if: HashSet<Id>,
    /// `_stockBooleanBlock`: an `if` or a `switch` that gives a bool.
    pub boolean_blocks: HashSet<Id>,
    /// Those that give a text.
    pub text_blocks: HashSet<Id>,
    /// The `na` branches written `""`.
    pub empty_strings: HashSet<Id>,
    /// `_stockObjectField`: the field accesses that check their object.
    pub guards: HashSet<Id>,
    /// `_stockRequestMerge`: how the value of a `request.security` call is
    /// merged into the chart's types.
    pub merges: HashMap<Id, String>,
}

struct Diagnostic {
    at: Option<Pos>,
    message: String,
}

pub struct Booleans<'t> {
    t: &'t mut Tree,
    /// `None`: declared, its type unknown.
    scopes: Scopes<Option<BindId>>,
    binds: Vec<Bind>,
    fields: HashMap<String, HashMap<String, Cow<'static, str>>>,
    enums: HashMap<String, HashSet<String>>,
    branch_results: HashMap<Id, Qualified>,
    constant_tints: Vec<(Id, Id)>,
    planned_tints: Vec<(Id, Id)>,
    color_results: HashMap<Id, Qualified>,
    traced: HashMap<ScopeId, HashMap<Id, Qualified>>,
    function_depth: u32,
    functions: HashMap<String, Option<Id>>,
    function_scopes: HashMap<Id, ScopeId>,
    active: HashSet<Id>,
    string_returns: HashMap<Id, Qualified>,
    libraries: HashSet<String>,
    name_errors: Vec<String>,
    saw_ticker_option: bool,
    expressions: Vec<Diagnostic>,
    logs: Vec<Diagnostic>,
    cascades: Vec<Diagnostic>,
    unresolved: HashSet<Id>,
    notes: Notes,
    source: u16,
}

const DISPLAY_MEMBERS: &[&str] = &[
    "pane",
    "data_window",
    "status_line",
    "price_scale",
    "pine_screener",
    "none",
    "all",
];
const TICKER_OPTIONS: &[(&str, &str)] = &[
    ("backadjustment", "backadjustment"),
    ("settlement_as_close", "settlement"),
];
const TICKER_VALUES: &[&str] = &["inherit", "on", "off"];
const INTERNAL_NAMES: &[&str] = &[
    "FLOAT_TOLERANCE",
    "FORMAT_PREFIX",
    "HEIKINASHI_PREFIX",
    "MATRIX_TAG",
    "color_black",
    "color_blue",
    "color_gray",
    "color_green",
    "color_navy",
    "color_orange",
    "color_purple",
    "color_red",
    "color_teal",
    "color_white",
    "requestKey",
    "safe_add",
    "safe_eq",
    "safe_ge",
    "safe_gt",
    "safe_le",
    "safe_lt",
    "safe_ne",
    "safe_sub",
    "box.style_dashed",
    "box.style_dotted",
    "box.style_solid",
    "strategy.processPendingOrders",
];

fn is_ticker_option(ty: &str) -> bool {
    ty == "backadjustment" || ty == "settlement"
}

fn is_display(ty: &str) -> bool {
    ty == "plot_display" || ty == "plot_simple_display"
}

/// `inputTypes` of `pine-overloads.ts`.
pub fn input_type(member: &str) -> Option<&'static str> {
    Some(match member {
        "int" | "time" => "int",
        "float" | "source" => "float",
        "bool" => "bool",
        "string" | "timeframe" | "session" | "symbol" | "text_area" => "string",
        "color" => "color",
        _ => return None,
    })
}

fn is_comparison(op: &str) -> bool {
    matches!(op, "<" | "<=" | ">" | ">=" | "==" | "!=")
}

fn is_logical(op: &str) -> bool {
    op == "&&" || op == "||"
}

type Typed = Option<Qualified>;

/// `resolvePineBooleans`. `source`: the text ([`Pos::file`]), which the colour
/// sites are numbered by.
pub fn resolve(t: &mut Tree, source: u16) -> Result<Notes, Fail> {
    let mut b = Booleans {
        t,
        scopes: Scopes::new(),
        binds: Vec::new(),
        fields: HashMap::new(),
        enums: HashMap::new(),
        branch_results: HashMap::new(),
        constant_tints: Vec::new(),
        planned_tints: Vec::new(),
        color_results: HashMap::new(),
        traced: HashMap::new(),
        function_depth: 0,
        functions: HashMap::new(),
        function_scopes: HashMap::new(),
        active: HashSet::new(),
        string_returns: HashMap::new(),
        libraries: HashSet::new(),
        name_errors: Vec::new(),
        saw_ticker_option: false,
        expressions: Vec::new(),
        logs: Vec::new(),
        cascades: Vec::new(),
        unresolved: HashSet::new(),
        notes: Notes::default(),
        source,
    };
    b.run()?;
    Ok(b.notes)
}

impl Booleans<'_> {
    fn run(&mut self) -> Result<(), Fail> {
        let root = self.t.root;
        for id in self.t[root].list.clone() {
            let n = &self.t[id];
            match n.k {
                K::TypeDefinition => {
                    let fields = n
                        .list
                        .iter()
                        .map(|f| {
                            let f = &self.t[*f];
                            let raw = f.var_type.as_deref().unwrap_or("");
                            let ty = annotation(Some(raw))
                                .0
                                .unwrap_or_else(|| Cow::Owned(raw.to_string()));
                            (f.name.to_string(), ty)
                        })
                        .collect();
                    self.fields.insert(n.name.to_string(), fields);
                }
                K::FunctionDeclaration => {
                    let name = n.a.expect("a name");
                    if !self.t[name].is_method {
                        let name = self.t[name].name.to_string();
                        let slot = if self.functions.contains_key(&name) {
                            None
                        } else {
                            Some(id)
                        };
                        self.functions.insert(name, slot);
                    }
                }
                K::ImportDeclaration => {
                    self.libraries.insert(n.name.to_string());
                }
                _ => {}
            }
        }
        let scope = self.new_scope(None);
        self.visit(Some(root), scope, None, false, false)?;
        if !self.name_errors.is_empty() {
            return Err(Fail::Type(self.name_errors.join("\n")));
        }
        self.throw_format_errors()?;
        self.apply_tints();
        Ok(())
    }

    // -----------------------------------------------------------------
    // Scopes.

    fn new_scope(&mut self, parent: Option<ScopeId>) -> ScopeId {
        self.scopes.child(parent)
    }

    fn get(&self, scope: ScopeId, name: &str) -> Option<Option<BindId>> {
        self.scopes.get(scope, name).copied()
    }

    fn has(&self, scope: ScopeId, name: &str) -> bool {
        self.scopes.has(scope, name)
    }

    fn set(&mut self, scope: ScopeId, name: &str, ty: Typed) -> Option<BindId> {
        let bind = ty.map(|ty| {
            self.binds.push(Bind {
                ty,
                written: false,
                namespace: false,
                branch: None,
            });
            self.binds.len() - 1
        });
        self.scopes.set(scope, name, bind);
        bind
    }

    /// `binding(name, scope)`.
    fn lookup(&self, scope: ScopeId, name: &str) -> Lookup {
        match self.get(scope, name) {
            None => Lookup::Missing,
            Some(None) => Lookup::Unknown,
            Some(Some(b)) => {
                let b = &self.binds[b];
                Lookup::Known(if b.written {
                    b.ty.with(Qual::Series)
                } else {
                    b.ty.clone()
                })
            }
        }
    }

    // -----------------------------------------------------------------
    // Types.

    /// `arg(call, index, name)`.
    fn arg(&self, call: Id, index: Option<usize>, name: &str) -> Option<Id> {
        let args = &self.t[call].list;
        if let Some(p) = index.and_then(|i| args.get(i)) {
            if self.t[*p].k != K::ObjectExpression {
                return Some(*p);
            }
        }
        let named = self.t.named(args)?;
        self.t[named]
            .list
            .iter()
            .find(|p| self.t.key(**p) == name)
            .and_then(|p| self.t[*p].b)
    }

    /// `callee.object?.name`, `callee.property?.name`.
    fn call_names(&self, call: Id) -> (Option<&str>, Option<&str>) {
        let Some(callee) = self.t[call].a else {
            return (None, None);
        };
        let c = &self.t[callee];
        if c.k != K::MemberExpression {
            return (None, None);
        }
        (self.t.ident_name(c.a), self.t.ident_name(c.b))
    }

    fn callee_computed(&self, call: Id) -> bool {
        self.t[call].a.is_some_and(|c| self.t[c].computed)
    }

    /// The bare name a call calls.
    fn callee_ident(&self, call: Id) -> Option<&str> {
        self.t.ident_name(self.t[call].a)
    }

    fn momentum_call(&self, id: Id, scope: ScopeId) -> Option<&'static str> {
        if self.t[id].k != K::CallExpression || self.callee_computed(id) {
            return None;
        }
        let (Some("ta"), Some(member)) = self.call_names(id) else {
            return None;
        };
        if self.has(scope, "ta") || self.libraries.contains("ta") {
            return None;
        }
        ["mom", "roc", "change"].into_iter().find(|m| *m == member)
    }

    /// The `expression` of a `request.security` call.
    fn security_value(&self, id: Option<Id>) -> Option<Id> {
        let id = id?;
        if self.t[id].k == K::CallExpression
            && self.call_names(id) == (Some("request"), Some("security"))
        {
            return self.arg(id, Some(2), "expression");
        }
        None
    }

    /// A parameter's name node and default.
    fn param(&self, p: Id) -> (Id, Option<Id>) {
        let n = &self.t[p];
        if n.k == K::AssignmentPattern {
            (n.a.expect("a name"), n.b)
        } else {
            (p, None)
        }
    }

    fn bind_call(&mut self, f: Id, call: Id, caller: ScopeId, declared: ScopeId) -> ScopeId {
        let local = self.new_scope(Some(declared));
        for (index, p) in self.t[f].list.clone().into_iter().enumerate() {
            let (id, default) = self.param(p);
            let name = self.t[id].name.clone();
            let (ty, qual) = annotation(self.t[id].var_type.as_deref());
            let value = match self.arg(call, Some(index), &name) {
                Some(supplied) => self.type_of(Some(supplied), caller),
                None => self.type_of(default, local),
            };
            let bound = match ty {
                Some(ty) => Some(Qualified {
                    ty,
                    qual: qual.unwrap_or(Qual::Series),
                }),
                None => value,
            };
            self.set(local, &name, bound);
        }
        local
    }

    fn returned_type(&mut self, call: Id, scope: ScopeId) -> Typed {
        let name = self.callee_ident(call)?;
        let f = (*self.functions.get(name)?)?;
        let declared = *self.function_scopes.get(&f)?;
        if self.active.contains(&f) {
            return None;
        }
        let body = self.t[self.t[f].b?].list.clone();
        let tail = body.last().copied();
        let single = body.len() == 1 && tail.is_some_and(|t| self.t[t].k == K::ReturnStatement);
        if !single {
            return self.string_returns.get(&f).cloned();
        }
        self.active.insert(f);
        let local = self.bind_call(f, call, scope, declared);
        let value = self.t[tail.expect("a tail")].a;
        let ty = self.type_of(value, local);
        self.active.remove(&f);
        ty.filter(|t| t.is("color") || is_display(&t.ty) || t.is("string"))
    }

    fn request_field(&mut self, value: Id, scope: ScopeId) -> Typed {
        let n = &self.t[value];
        if n.k == K::MemberExpression
            && !n.computed
            && self.t.ident_name(n.a) == Some("syminfo")
            && !self.has(scope, "syminfo")
            && !self.libraries.contains("syminfo")
            && matches!(
                self.t.ident_name(n.b),
                Some("tickerid" | "current_contract")
            )
        {
            return Some(q("string", Qual::Series));
        }
        self.type_of(Some(value), scope)
    }

    /// The element types of a tuple a security expression obtains, from a
    /// literal or a user function.
    fn tuple_fields(&mut self, id: Option<Id>, scope: ScopeId) -> Option<Vec<Typed>> {
        let id = id?;
        if self.t[id].k == K::ArrayExpression {
            let items = self.t[id].list.clone();
            return Some(
                items
                    .into_iter()
                    .map(|i| self.request_field(i, scope))
                    .collect(),
            );
        }
        if self.t[id].k != K::CallExpression {
            return None;
        }
        let f = (*self.functions.get(self.callee_ident(id)?)?)?;
        let declared = *self.function_scopes.get(&f)?;
        let body = self.t[self.t[f].b?].list.clone();
        let tail = *body.last()?;
        let value = self.t[tail].a;
        if self.active.contains(&f)
            || self.t[tail].k != K::ReturnStatement
            || !value.is_some_and(|v| matches!(self.t[v].k, K::ArrayExpression | K::CallExpression))
        {
            return None;
        }
        self.active.insert(f);
        let local = self.bind_call(f, id, scope, declared);
        for stmt in body {
            if self.t[stmt].k != K::VariableDeclaration {
                continue;
            }
            for entry in self.t[stmt].list.clone() {
                let (name, init) = (self.t[entry].a.expect("a name"), self.t[entry].b);
                if self.t[name].k == K::ArrayPattern {
                    let source = self.security_value(init).or(init);
                    let slots = self.tuple_fields(source, local);
                    for (i, id) in self.t[name].list.clone().into_iter().enumerate() {
                        let name = self.t[id].name.clone();
                        let ty = slots.as_ref().and_then(|s| s.get(i).cloned().flatten());
                        self.set(local, &name, ty);
                    }
                } else {
                    let (ty, qual) = self.declared(entry);
                    let ty = match ty {
                        Some(ty) => Some(Qualified {
                            ty,
                            qual: qual.unwrap_or(Qual::Series),
                        }),
                        None => init.and_then(|i| self.request_field(i, local)),
                    };
                    let name = self.t[name].name.clone();
                    self.set(local, &name, ty);
                }
            }
        }
        let source = self.security_value(value).or(value);
        let fields = self.tuple_fields(source, local);
        self.active.remove(&f);
        fields
    }

    /// `annotation(entry.varType ?? entry.id.varType)`.
    fn declared(&self, declarator: Id) -> (Option<Cow<'static, str>>, Option<Qual>) {
        let n = &self.t[declarator];
        let own = n.var_type.as_deref();
        annotation(own.or_else(|| n.a.and_then(|i| self.t[i].var_type.as_deref())))
    }

    /// `emptyBranch`.
    fn empty_branch(&self, id: Option<Id>) -> bool {
        id.is_none_or(|i| self.t[i].k == K::Literal && self.t[i].lit == Lit::Null)
    }

    fn qual_of(&mut self, id: Option<Id>, scope: ScopeId) -> Qual {
        self.type_of(id, scope).map_or(Qual::Series, |t| t.qual)
    }

    fn type_of(&mut self, id: Option<Id>, scope: ScopeId) -> Typed {
        let id = id?;
        if let Some(t) = self
            .traced
            .get(&scope)
            .and_then(|m| m.get(&id))
            .or_else(|| self.color_results.get(&id))
        {
            return Some(t.clone());
        }
        let n = &self.t[id];
        let k = n.k;
        if k == K::Literal && matches!(n.lit, Lit::Str(_)) {
            let ty = if n.color_literal { "color" } else { "string" };
            return Some(q(ty, Qual::Const));
        }
        if let Some(t) = self.branch_results.get(&id) {
            return Some(t.clone());
        }
        match k {
            K::Identifier if &*n.name == "na" => return Some(q("na", Qual::Simple)),
            K::MemberExpression => {
                if let Some(t) = self.member_type(id, scope) {
                    return Some(t);
                }
            }
            K::BinaryExpression if &*n.name == "+" || &*n.name == "-" => {
                let plus = &*n.name == "+";
                let (l, r) = (n.a, n.b);
                let a = self.type_of(l, scope);
                let b = self.type_of(r, scope);
                if let (Some(a), Some(b)) = (a, b) {
                    let qual = a.qual.max(b.qual);
                    if plus && a.is("string") && b.is("string") {
                        return Some(q("string", qual));
                    }
                    if is_display(&a.ty) && is_display(&b.ty) {
                        return Some(q("plot_display", qual));
                    }
                }
            }
            K::ConditionalExpression => {
                if let Some(t) = self.conditional_type(id, scope) {
                    return Some(t);
                }
            }
            K::SwitchExpression => {
                let types: Vec<Typed> = n
                    .list
                    .clone()
                    .into_iter()
                    .map(|c| {
                        let value = self.t[c].b;
                        self.type_of(value, scope)
                    })
                    .collect();
                if let Some(Some(first)) = types.first() {
                    if types
                        .iter()
                        .all(|t| t.as_ref().is_some_and(|t| t.ty == first.ty))
                    {
                        return Some(first.with(Qual::Series));
                    }
                }
            }
            K::CallExpression => {
                if let Some(t) = self.call_type(id, scope) {
                    return Some(t);
                }
                // These have the type of their source, and none where it is not
                // known: no table is asked.
                let source = match self.call_names(id) {
                    (Some("ta"), Some("valuewhen")) => true,
                    _ => matches!(self.callee_ident(id), Some("nz" | "fixnan")),
                };
                if source {
                    return None;
                }
            }
            _ => {}
        }
        if let Some(known) = infer(self.t, id, &|name| self.lookup(scope, name)) {
            return Some(known);
        }
        let n = &self.t[id];
        if k == K::UnaryExpression && &*n.name == "!" {
            let argument = n.a;
            return Some(q("bool", self.qual_of(argument, scope)));
        }
        if k == K::BinaryExpression && (is_logical(&n.name) || is_comparison(&n.name)) {
            let (l, r) = (n.a, n.b);
            let a = self.type_of(l, scope);
            let b = self.type_of(r, scope);
            let qual = match (a, b) {
                (Some(a), Some(b)) => a.qual.max(b.qual),
                _ => Qual::Series,
            };
            return Some(q("bool", qual));
        }
        None
    }

    fn member_type(&mut self, id: Id, scope: ScopeId) -> Typed {
        let n = &self.t[id];
        let (object, computed) = (n.a, n.computed);
        let member = self.t.ident_name(n.b).map(str::to_string);
        if let Some(ns) = self.t.ident_name(object).map(str::to_string) {
            if !computed {
                let member = member.as_deref().unwrap_or("");
                if let Some(Some(owner)) = self.get(scope, &ns) {
                    if self.binds[owner].namespace
                        && self.enums.get(&ns).is_some_and(|m| m.contains(member))
                    {
                        return Some(Qualified::named(&ns, Qual::Const));
                    }
                }
                let free = !self.has(scope, &ns)
                    && !self.libraries.contains(&ns)
                    && !self.fields.contains_key(&ns);
                if ns == "display" && free && DISPLAY_MEMBERS.contains(&member) {
                    let ty = if matches!(member, "all" | "none") {
                        "plot_simple_display"
                    } else {
                        "plot_display"
                    };
                    return Some(q(ty, Qual::Const));
                }
                if let Some((_, ty)) = TICKER_OPTIONS.iter().find(|(n, _)| *n == ns) {
                    if free && TICKER_VALUES.contains(&member) {
                        self.saw_ticker_option = true;
                        return Some(q(ty, Qual::Const));
                    }
                }
            }
        }
        let owner = self.type_of(object, scope)?;
        if computed {
            return Some(owner.with(Qual::Series));
        }
        let field = self.fields.get(&*owner.ty)?.get(member.as_deref()?)?;
        Some(Qualified {
            ty: field.clone(),
            qual: Qual::Series,
        })
    }

    fn conditional_type(&mut self, id: Id, scope: ScopeId) -> Typed {
        let n = &self.t[id];
        let (test, then, other) = (n.a, n.b, n.c);
        let a = self.type_of(then, scope);
        let b = self.type_of(other, scope);
        if let (Some(a), Some(b)) = (&a, &b) {
            if is_display(&a.ty) && is_display(&b.ty) {
                let qual = self.qual_of(test, scope).max(a.qual).max(b.qual);
                return Some(if a.ty == b.ty {
                    a.with(qual)
                } else {
                    q("plot_display", qual)
                });
            }
            if (a.is("color") && b.is("na")) || (a.is("na") && b.is("color")) {
                if let Some(Lit::Bool(taken)) = test
                    .filter(|t| self.t[*t].k == K::Literal)
                    .map(|t| &self.t[t].lit)
                {
                    let selected = if *taken { a } else { b };
                    let qual = if selected.is("na") {
                        Qual::Const
                    } else {
                        selected.qual
                    };
                    return Some(q("color", qual));
                }
                let color = if a.is("color") { a.qual } else { b.qual };
                return Some(q("color", color.max(self.qual_of(test, scope))));
            }
        }
        if let Some(a) = &a {
            if self.empty_branch(other) || b.as_ref().is_some_and(|b| b.is("na")) {
                return Some(a.with(Qual::Series));
            }
        }
        if let (Some(b), Some(a)) = (&b, &a) {
            if a.is("na") {
                return Some(b.with(Qual::Series));
            }
            if a.ty == b.ty {
                let qual = a.qual.max(b.qual).max(self.qual_of(test, scope));
                return Some(a.with(qual));
            }
        }
        None
    }

    fn call_type(&mut self, id: Id, scope: ScopeId) -> Typed {
        if let Some(momentum) = self.momentum_call(id, scope) {
            if momentum != "change" {
                return Some(q("float", Qual::Series));
            }
            let source = self.arg(id, Some(0), "source");
            if let Some(t) = self.type_of(source, scope) {
                return Some(t.with(Qual::Series));
            }
        }
        let (owner, member) = self.call_names(id);
        let owner = owner.map(str::to_string);
        let member = member.map(str::to_string);
        let (owner, member) = (owner.as_deref(), member.as_deref().unwrap_or(""));
        let free = owner.is_none_or(|o| !self.has(scope, o));
        if owner == Some("input") && member == "enum" && !self.enums.is_empty() && free {
            let value = self.arg(id, Some(0), "defval");
            if let Some(t) = self.type_of(value, scope) {
                if self.enums.contains_key(&*t.ty) {
                    return Some(t.with(Qual::Input));
                }
            }
        }
        if owner == Some("log") && free && matches!(member, "info" | "warning" | "error") {
            return Some(q("void", Qual::Series));
        }
        if owner == Some("str") && free && member == "tostring" {
            let value = self.arg(id, Some(0), "value");
            return Some(q("string", self.qual_of(value, scope)));
        }
        if let Some(name) = self.callee_ident(id).map(str::to_string) {
            match name.as_str() {
                "na" | "bool" => {
                    let x = self.arg(id, Some(0), "x");
                    return Some(q("bool", self.qual_of(x, scope)));
                }
                "nz" | "fixnan" => {
                    let source = self.arg(id, Some(0), "source");
                    return self.type_of(source, scope);
                }
                "color" if !self.has(scope, "color") => {
                    let x = self.arg(id, Some(0), "x");
                    if let Some(t) = self.type_of(x, scope) {
                        let qual = if t.is("na") { Qual::Const } else { t.qual };
                        return Some(q("color", qual));
                    }
                }
                "input" if !self.has(scope, "input") => {
                    let value = self.arg(id, Some(0), "defval");
                    if self.type_of(value, scope).is_some_and(|t| t.is("color")) {
                        return Some(q("color", Qual::Input));
                    }
                }
                _ => {}
            }
            if let Some(t) = self.returned_type(id, scope) {
                return Some(t);
            }
        }
        if owner == Some("color") && free {
            if matches!(member, "new" | "rgb" | "from_gradient") {
                let mut values = Vec::new();
                for a in &self.t[id].list {
                    if self.t[*a].k == K::ObjectExpression {
                        values.extend(self.t[*a].list.iter().map(|p| self.t[*p].b));
                    } else {
                        values.push(Some(*a));
                    }
                }
                let types: Vec<Typed> =
                    values.into_iter().map(|v| self.type_of(v, scope)).collect();
                if let (false, Some(types)) = (
                    types.is_empty(),
                    types.into_iter().collect::<Option<Vec<_>>>(),
                ) {
                    let qual = if member == "from_gradient" {
                        Qual::Series
                    } else {
                        types.iter().map(|t| t.qual).max().unwrap_or(Qual::Const)
                    };
                    return Some(q("color", qual));
                }
            }
            if matches!(member, "r" | "g" | "b" | "t") {
                let color = self.arg(id, Some(0), "color");
                return Some(q("float", self.qual_of(color, scope)));
            }
        }
        if owner == Some("input") {
            if let Some(ty) = input_type(member) {
                let qual = if member == "source" {
                    Qual::Series
                } else {
                    Qual::Input
                };
                return Some(q(ty, qual));
            }
        }
        if owner == Some("timeframe") && member == "change" {
            return Some(q("bool", Qual::Series));
        }
        let security = self.security_value(Some(id));
        if let Some(t) = self.type_of(security, scope) {
            return Some(t.with(Qual::Series));
        }
        if let Some(owner) = owner {
            if member == "new" && self.fields.contains_key(owner) {
                return Some(Qualified::named(owner, Qual::Series));
            }
        }
        if member == "valuewhen" && owner == Some("ta") {
            let source = self.arg(id, Some(1), "source");
            return self.type_of(source, scope);
        }
        None
    }

    // -----------------------------------------------------------------
    // Constant tints.

    fn color_site(&mut self, id: Id) -> u32 {
        let next = (u32::from(self.source) << 20) + self.notes.sites.len() as u32 + 1;
        *self.notes.sites.entry(id).or_insert(next)
    }

    /// `constantTintAlpha`: the transparency of a `color.new` of a constant
    /// shade and a constant number.
    fn constant_tint_alpha(&mut self, id: Id, scope: ScopeId) -> Option<Id> {
        if self.t[id].k != K::CallExpression
            || self.callee_computed(id)
            || self.call_names(id) != (Some("color"), Some("new"))
            || self.has(scope, "color")
        {
            return None;
        }
        let shade = self.arg(id, Some(0), "color");
        let shade = self.type_of(shade, scope);
        let alpha = self.arg(id, Some(1), "transp");
        let opacity = self.type_of(alpha, scope);
        let constant = |t: &Typed| t.as_ref().is_some_and(|t| t.qual == Qual::Const);
        (constant(&shade)
            && shade.is_some_and(|t| t.is("color"))
            && constant(&opacity)
            && opacity.is_some_and(|t| t.numeric()))
        .then_some(alpha)
        .flatten()
    }

    fn trace_color_call(
        &mut self,
        call: Id,
        caller: ScopeId,
        parent: Option<&mut Plan>,
        allow_fold: bool,
    ) -> Result<Typed, Fail> {
        let Some(name) = self.callee_ident(call) else {
            return Ok(None);
        };
        let Some(Some(f)) = self.functions.get(name).copied() else {
            return Ok(None);
        };
        let Some(declared) = self.function_scopes.get(&f).copied() else {
            return Ok(None);
        };
        if self.active.contains(&f) {
            return Ok(None);
        }
        let block = self.t[f].b.expect("a body");
        let body = self.t[block].list.clone();
        // A function with per-bar statements keeps its own qualifiers.
        let straight = body.last().is_some_and(|l| {
            self.t[*l].k == K::ReturnStatement
                && body[..body.len() - 1].iter().all(|s| {
                    let n = &self.t[*s];
                    n.k == K::VariableDeclaration
                        && matches!(&*n.name, "let" | "const")
                        && n.list
                            .iter()
                            .all(|d| self.t[*d].a.is_some_and(|i| self.t[i].k == K::Identifier))
                })
        });
        let fold = allow_fold && straight;
        let local = self.new_scope(Some(declared));
        self.traced.insert(local, HashMap::new());
        self.active.insert(f);
        for (index, p) in self.t[f].list.clone().into_iter().enumerate() {
            let (id, default) = self.param(p);
            let name = self.t[id].name.clone();
            let (ty, declared_qual) = annotation(self.t[id].var_type.as_deref());
            let value = match self.arg(call, Some(index), &name) {
                Some(supplied) => self.type_of(Some(supplied), caller),
                None => self.type_of(default, local),
            };
            let qual = if value.as_ref().is_some_and(|v| v.qual == Qual::Const) {
                Some(Qual::Const)
            } else {
                declared_qual.or(match (&ty, &value) {
                    (Some(_), _) => Some(Qual::Series),
                    (None, Some(v)) => Some(v.qual),
                    _ => None,
                })
            };
            let bound = match (qual, ty, value) {
                (Some(qual), Some(ty), _) => Some(Qualified { ty, qual }),
                (Some(qual), None, Some(v)) => Some(v.with(qual)),
                _ => None,
            };
            self.set(local, &name, bound);
        }
        let mut result = Ok(None);
        if straight {
            let mut plan = Plan::default();
            result = self.trace_color_expression(Some(block), local, &mut plan, fold);
            if result.is_ok() && !plan.is_empty() {
                let site = self.color_site(call);
                match parent {
                    Some(parent) => {
                        parent.calls.retain(|(s, _)| *s != site);
                        parent.calls.push((site, plan));
                    }
                    None => {
                        self.notes.plans.insert(call, (site, plan));
                    }
                }
            }
        }
        self.active.remove(&f);
        result
    }

    fn trace_color_expression(
        &mut self,
        id: Option<Id>,
        scope: ScopeId,
        plan: &mut Plan,
        fold: bool,
    ) -> Result<Typed, Fail> {
        let Some(id) = id else { return Ok(None) };
        let k = self.t[id].k;
        let mut scope = scope;
        if matches!(k, K::BlockStatement | K::ForStatement) {
            scope = self.new_scope(Some(scope));
            self.traced.insert(scope, HashMap::new());
        }
        if k == K::BlockStatement {
            let mut value = None;
            for s in self.t[id].list.clone() {
                value = self.trace_color_expression(Some(s), scope, plan, fold)?;
            }
            return Ok(value);
        }
        if k == K::ForStatement {
            let (init, test, update, body) = {
                let n = &self.t[id];
                (n.a, n.b, n.c, n.d)
            };
            self.trace_color_expression(init, scope, plan, false)?;
            self.series_counters(init, scope);
            for e in [test, update, body] {
                self.trace_color_expression(e, scope, plan, false)?;
            }
            return Ok(None);
        }
        for (_, child) in self.t.children(id) {
            self.trace_color_expression(Some(child), scope, plan, fold)?;
        }
        if k == K::VariableDeclarator {
            let (name, init) = (self.t[id].a.expect("a name"), self.t[id].b);
            if self.t[name].k == K::Identifier {
                let value = self.type_of(init, scope);
                let (ty, qual) = self.declared(id);
                let bound = match ty {
                    Some(ty) => Some(Qualified {
                        ty,
                        qual: qual.or(value.map(|v| v.qual)).unwrap_or(Qual::Series),
                    }),
                    None => value,
                };
                let name = self.t[name].name.clone();
                self.set(scope, &name, bound);
                return Ok(None);
            }
        }
        if k == K::AssignmentExpression {
            if let Some(name) = self.t.ident_name(self.t[id].a).map(str::to_string) {
                if let Some(Some(b)) = self.get(scope, &name) {
                    let ty = self.binds[b].ty.with(Qual::Series);
                    self.set(scope, &name, Some(ty));
                }
            }
        }
        self.validate_ticker_options(id, scope)?;
        if k == K::ReturnStatement {
            let value = self.t[id].a;
            return Ok(self.type_of(value, scope));
        }
        let resolved = if k == K::CallExpression {
            self.trace_color_call(id, scope, Some(plan), fold)?
        } else {
            None
        };
        if fold {
            if let Some(alpha) = self.constant_tint_alpha(id, scope) {
                if let Some(entry) = self.planned_tints.iter_mut().find(|(c, _)| *c == id) {
                    entry.1 = alpha;
                } else {
                    self.planned_tints.push((id, alpha));
                }
                let site = self.color_site(id);
                if !plan.tints.contains(&site) {
                    plan.tints.push(site);
                }
            }
        }
        let value = match resolved {
            Some(v) => Some(v),
            None => self.type_of(Some(id), scope),
        };
        if let (Some(v), Some(traced)) = (&value, self.traced.get_mut(&scope)) {
            traced.insert(id, v.clone());
        }
        Ok(value)
    }

    /// The names a `for` header declares vary with the bars.
    fn series_counters(&mut self, init: Option<Id>, scope: ScopeId) {
        let Some(init) = init else { return };
        for d in self.t[init].list.clone() {
            let Some(name) = self.t.ident_name(self.t[d].a).map(str::to_string) else {
                continue;
            };
            if let Some(Some(b)) = self.get(scope, &name) {
                let ty = self.binds[b].ty.with(Qual::Series);
                self.set(scope, &name, Some(ty));
            }
        }
    }

    /// The `color.new` calls rewritten into `color._stockTint(shade, transp,
    /// site)`.
    fn apply_tints(&mut self) {
        let mut calls = self.planned_tints.clone();
        for (call, alpha) in &self.constant_tints {
            match calls.iter_mut().find(|(c, _)| c == call) {
                Some(entry) => entry.1 = *alpha,
                None => calls.push((*call, *alpha)),
            }
        }
        for (call, alpha) in calls {
            let shade = self.arg(call, Some(0), "color");
            let constant = self.constant_tints.iter().any(|(c, _)| *c == call);
            let (tint, site) = if constant {
                (Tint::Always, Lit::Bool(true))
            } else {
                let site = self.color_site(call);
                (Tint::Site(site), Lit::Str(Rc::from(format!(":{site}"))))
            };
            self.notes.tints.insert(call, tint);
            let callee = self.t[call].a.expect("a callee");
            let property = self.t.ident("_stockTint");
            self.t[callee].b = Some(property);
            let site = self.t.literal(site);
            self.t[call].list = vec![shade.expect("a shade"), alpha, site];
        }
    }

    // -----------------------------------------------------------------
    // Errors.

    fn locate(&self, id: Id) -> Option<Pos> {
        self.t.start_pos(id)
    }

    #[allow(clippy::too_many_arguments)]
    fn argument_message(
        &self,
        call: &str,
        name: &str,
        value: Id,
        actual: &Qualified,
        expected: &str,
        code: &str,
        spelling: Option<&str>,
    ) -> String {
        let n = &self.t[value];
        let qualifier = if n.k == K::Literal && actual.qual == Qual::Const {
            "literal"
        } else {
            actual.qual.name()
        };
        let source = match spelling {
            Some(s) => s.to_string(),
            None => self.spelled(value, actual),
        };
        format!(
            "Cannot call \"{call}\" with argument \"{name}\"=\"{source}\". An argument of \"{qualifier} {}\" type was used but a \"{expected}\" is expected.{code}",
            actual.ty
        )
    }

    /// `describe(value, actual) || String(value.value ?? '')`.
    fn spelled(&self, value: Id, actual: &Qualified) -> String {
        let text = describe(self.t, value, actual);
        if !text.is_empty() {
            return text;
        }
        let n = &self.t[value];
        match (&n.k, &n.lit) {
            (K::Literal, Lit::Null) => String::new(),
            (K::Literal, lit) => lit_text(lit),
            _ => String::new(),
        }
    }

    fn bad_argument<T>(
        &self,
        call: &str,
        name: &str,
        value: Id,
        actual: &Qualified,
        expected: &str,
        code: &str,
    ) -> Result<T, Fail> {
        let message = self.argument_message(call, name, value, actual, expected, code, None);
        fail(message, self.locate(value))
    }

    fn validate_momentum(&mut self, id: Id, name: &str, scope: ScopeId) -> Result<(), Fail> {
        let call = format!("ta.{name}");
        let source = self.arg(id, Some(0), "source");
        let length = self.arg(id, Some(1), "length");
        let args = self.t[id].list.clone();
        let named = self.t.named(&args);
        let properties: Vec<Id> = named.map_or(Vec::new(), |n| self.t[n].list.clone());
        let count = if named.is_some() {
            args.len() + properties.len() - 1
        } else {
            args.len()
        };
        if count > 2 {
            let first = if self.t[args[0]].k == K::ObjectExpression {
                self.t[properties[0]].b.expect("a value")
            } else {
                args[0]
            };
            return fail(
                format!("Too many arguments passed into the \"{call}()\" function call. Passed {count} arguments but expected 2. (CE10115)"),
                self.locate(first),
            );
        }
        let invalid = properties
            .iter()
            .copied()
            .find(|p| !matches!(self.t.key(*p), "source" | "length"));
        let mut messages = Vec::new();
        if let Some(p) = invalid {
            messages.push(format!(
                "The \"{call}\" function does not have an argument with the name \"{}\" (CE10120)",
                self.t.key(p)
            ));
        }
        let missing = if source.is_none() {
            Some("source")
        } else if length.is_none() && (name != "change" || invalid.is_some()) {
            Some("length")
        } else {
            None
        };
        if let Some(missing) = missing {
            messages.push(format!(
                "No value assigned to the \"{missing}\" parameter in {call}() (CE10165)"
            ));
        }
        if !messages.is_empty() {
            let at = match invalid {
                Some(p) => self.t[p]
                    .a
                    .and_then(|k| self.locate(k))
                    .or_else(|| self.t[p].b.and_then(|v| self.locate(v))),
                None => self.t[id].a.and_then(|c| self.locate(c)),
            };
            return fail(messages.join("\n"), at);
        }
        let source_type = self.type_of(source, scope);
        let length_type = self.type_of(length, scope);
        if let (Some(source), Some(t)) = (source, source_type) {
            let number = matches!(&*t.ty, "float" | "int" | "na");
            if !number && (name != "change" || !t.is("bool")) {
                return self.bad_argument(
                    &call,
                    "source",
                    source,
                    &t,
                    "series float",
                    " (CE10123)",
                );
            }
        }
        if let (Some(length), Some(t)) = (length, length_type) {
            if !matches!(&*t.ty, "int" | "na") {
                return self.bad_argument(&call, "length", length, &t, "series int", " (CE10123)");
            }
        }
        Ok(())
    }

    fn validate_ticker_options(&mut self, id: Id, scope: ScopeId) -> Result<(), Fail> {
        let k = self.t[id].k;
        if k == K::CallExpression {
            let (Some("ticker"), Some(method @ ("new" | "modify"))) = self.call_names(id) else {
                return Ok(());
            };
            let method = if method == "new" { "new" } else { "modify" };
            if self.callee_computed(id)
                || self.has(scope, "ticker")
                || self.libraries.contains("ticker")
            {
                return Ok(());
            }
            for (i, (name, ty)) in TICKER_OPTIONS.iter().enumerate() {
                let index = if method == "new" { 4 } else { 3 } + i;
                let value = self.arg(id, Some(index), name);
                let actual = self.type_of(value, scope);
                let (Some(value), Some(actual)) = (value, actual) else {
                    continue;
                };
                if actual.is(ty) {
                    if actual.qual == Qual::Series {
                        return self.bad_argument(
                            &format!("ticker.{method}"),
                            name,
                            value,
                            &actual,
                            &format!("simple {ty}"),
                            " (CE10123)",
                        );
                    }
                } else if !actual.is("na") {
                    let choices: Vec<String> = TICKER_VALUES
                        .iter()
                        .map(|m| format!("{name}.{m}"))
                        .collect();
                    return fail(
                        format!("Invalid argument \"{name}\" in \"ticker.{method}\" call. Possible values: [{}] (CE10068)", choices.join(", ")),
                        self.locate(value),
                    );
                }
            }
        } else if self.saw_ticker_option && k == K::MemberExpression && self.t[id].computed {
            let object = self.t[id].a;
            if let (Some(object), Some(t)) = (object, self.type_of(object, scope)) {
                if is_ticker_option(&t.ty) {
                    return self.bad_argument(
                        "operator SQBR",
                        "expr0",
                        object,
                        &t,
                        "series na",
                        " (CE10123)",
                    );
                }
            }
        } else if self.saw_ticker_option
            && k == K::BinaryExpression
            && matches!(&*self.t[id].name, "+" | "==" | "!=")
        {
            let op = self.t[id].name.clone();
            let (l, r) = (self.t[id].a, self.t[id].b);
            let (Some(a), Some(b)) = (self.type_of(l, scope), self.type_of(r, scope)) else {
                return Ok(());
            };
            let (l, r) = (l.expect("left"), r.expect("right"));
            if !(is_ticker_option(&a.ty) || is_ticker_option(&b.ty)) {
                return Ok(());
            }
            if &*op == "+" {
                if a.is("string") {
                    return self.bad_argument(
                        "operator +",
                        "expr1",
                        r,
                        &b,
                        "const string",
                        " (CE10123)",
                    );
                }
                if b.is("string") {
                    return self.bad_argument(
                        "operator +",
                        "expr0",
                        l,
                        &a,
                        "const string",
                        " (CE10123)",
                    );
                }
            } else if is_ticker_option(&a.ty) && is_ticker_option(&b.ty) && a.ty != b.ty {
                return self.bad_argument(
                    &format!("operator {op}"),
                    "expr1",
                    r,
                    &b,
                    &a.text(),
                    " (CE10123)",
                );
            }
        }
        Ok(())
    }

    fn validate_history_size(&mut self, id: Id, name: &str, scope: ScopeId) -> Result<(), Fail> {
        let directive = name == "max_bars_back";
        let parameter = if directive { "num" } else { "max_bars_back" };
        if directive {
            if let Some(named) = self.t.named(&self.t[id].list) {
                for p in self.t[named].list.clone() {
                    let key = self.t.key(p);
                    let at = self.t[p].a.and_then(|k| self.locate(k));
                    if key == "var" {
                        return fail(
                            "\"\"var\"\" cannot be used as a variable or function name. (CE10150)"
                                .into(),
                            at,
                        );
                    }
                    if key != "num" {
                        return fail(
                            format!("The \"max_bars_back\" function does not have an argument with the name \"{key}\" (CE10120)"),
                            at,
                        );
                    }
                }
            }
            if let Some(target) = self.arg(id, Some(0), "var") {
                let n = &self.t[target];
                let bad = match n.k {
                    K::Identifier => {
                        !self.has(scope, &n.name)
                            && matches!(&*n.name, "hl2" | "hlc3" | "ohlc4" | "hlcc4")
                    }
                    K::Literal => false,
                    _ => true,
                };
                if bad {
                    return fail(
                        "'var' argument of 'max_bars_back' function should be a single identifier (CE10164)".into(),
                        n.argument_start.or_else(|| self.locate(target)),
                    );
                }
            }
        }
        let index = match name {
            "max_bars_back" => Some(1),
            "indicator" => INDICATOR.iter().position(|p| *p == parameter),
            _ => STRATEGY.iter().position(|p| *p == parameter),
        };
        let size = self.arg(id, index, parameter);
        if let (Some(size), Some(t)) = (size, self.type_of(size, scope)) {
            if !t.is("int") || t.qual != Qual::Const {
                return self.bad_argument(name, parameter, size, &t, "const int", " (CE10123)");
            }
        }
        Ok(())
    }

    fn condition(
        &mut self,
        value: Option<Id>,
        scope: ScopeId,
        operator: &str,
        index: u32,
        qual: &str,
    ) -> Result<(), Fail> {
        let (Some(value), Some(known)) = (value, self.type_of(value, scope)) else {
            return Ok(());
        };
        if known.is("bool") {
            return Ok(());
        }
        if operator == "if" || operator == "while" {
            return fail(
                format!("The condition of the \"{operator}\" statement must evaluate to a \"bool\" value."),
                self.locate(value),
            );
        }
        self.bad_argument(
            &format!("operator {operator}"),
            &format!("expr{index}"),
            value,
            &known,
            &format!("{qual} bool"),
            "",
        )
    }

    fn unify_returns(
        &mut self,
        id: Id,
        results: &[Typed],
        position: Option<Pos>,
    ) -> Result<Typed, Fail> {
        let known: Vec<&Qualified> = results.iter().flatten().filter(|r| !r.is("na")).collect();
        if known.is_empty() {
            return Ok(None);
        }
        let void = known.iter().filter(|r| r.is("void")).count();
        if void > 0 && void < known.len() {
            let types: Vec<String> = known
                .iter()
                .map(|r| {
                    if r.is("void") {
                        "void".into()
                    } else {
                        r.text()
                    }
                })
                .collect();
            return fail(
                format!("Return type of one of the \"if\" or \"switch\" blocks is not compatible with return type of other block(s) ({}) (CE10235)", types.join("; ")),
                position,
            );
        }
        if results.iter().any(Option::is_none) {
            return Ok(None);
        }
        let float = known.iter().any(|r| r.is("float"));
        let uniform =
            known.iter().all(|r| r.ty == known[0].ty) || known.iter().all(|r| r.numeric());
        if uniform {
            let qual = known.iter().map(|r| r.qual).max().expect("types");
            let merged = if float {
                q("float", qual)
            } else {
                known[0].with(qual)
            };
            self.branch_results.insert(id, merged.clone());
            return Ok(Some(merged));
        }
        Ok(None)
    }

    // -----------------------------------------------------------------
    // The walk.

    fn visit_block(
        &mut self,
        body: Vec<Id>,
        scope: ScopeId,
        position: Option<Pos>,
        needs_value: bool,
    ) -> Result<Typed, Fail> {
        let mut value = None;
        let last = body.len().wrapping_sub(1);
        for (i, child) in body.into_iter().enumerate() {
            value = self.visit(
                Some(child),
                scope,
                position,
                false,
                needs_value && i == last,
            )?;
        }
        Ok(value)
    }

    fn visit(
        &mut self,
        id: Option<Id>,
        scope: ScopeId,
        position: Option<Pos>,
        callee: bool,
        needs_value: bool,
    ) -> Result<Typed, Fail> {
        let Some(id) = id else { return Ok(None) };
        let n = &self.t[id];
        let position = n.start.or(position);
        let k = n.k;
        // `unresolvedPineName`: the execution library's own names.
        let written = match k {
            K::Identifier => Some((n.name.to_string(), n.name.to_string())),
            K::MemberExpression => self
                .t
                .member_names(id)
                .map(|(o, p)| (o.to_string(), format!("{o}.{p}"))),
            _ => None,
        };
        if let Some((owner, name)) = written {
            if INTERNAL_NAMES.contains(&name.as_str())
                && !self.has(scope, &owner)
                && !self.functions.contains_key(&owner)
                && !self.fields.contains_key(&owner)
                && !self.libraries.contains(&owner)
            {
                let message = if callee {
                    format!("Could not find function or function reference '{name}' (CE10271)")
                } else {
                    format!("Undeclared identifier \"{name}\" (CE10272)")
                };
                let message = located(&message, self.locate(id));
                if !self.name_errors.contains(&message) {
                    self.name_errors.push(message);
                }
            }
        }
        match k {
            K::BlockStatement => {
                let local = if self.t[id].sequence {
                    scope
                } else {
                    self.new_scope(Some(scope))
                };
                let body = self.t[id].list.clone();
                return self.visit_block(body, local, position, needs_value);
            }
            K::FunctionDeclaration => return self.visit_function(id, scope, position),
            K::ForStatement => {
                let local = self.new_scope(Some(scope));
                let (init, test, update, body) = {
                    let n = &self.t[id];
                    (n.a, n.b, n.c, n.d)
                };
                self.visit(init, local, position, false, false)?;
                self.series_counters(init, local);
                for child in [test, update, body] {
                    self.visit(child, local, position, false, false)?;
                }
                return Ok(None);
            }
            K::VariableDeclaration => {
                if self.t[id].is_enum {
                    return self.visit_enum(id, scope);
                }
                let plain = &*self.t[id].name == "let";
                for d in self.t[id].list.clone() {
                    self.visit_declarator(d, scope, self.t[d].start.or(position), plain)?;
                }
                return Ok(None);
            }
            K::ExpressionStatement => {
                let e = self.t[id].a;
                return self.visit(e, scope, position, false, needs_value);
            }
            K::ReturnStatement => {
                let e = self.t[id].a;
                return self.visit(e, scope, position, false, true);
            }
            K::AssignmentExpression => {
                return self.visit_assignment(id, scope, position, needs_value)
            }
            K::MemberExpression => {
                if let Some(t) = self.visit_member(id, scope) {
                    return Ok(Some(t));
                }
            }
            K::BinaryExpression => self.visit_binary(id, scope)?,
            K::UnaryExpression => {
                if &*self.t[id].name == "!" {
                    let argument = self.t[id].a;
                    self.condition(argument, scope, "not", 0, "simple")?;
                }
            }
            K::ConditionalExpression => return self.visit_conditional(id, scope, position),
            K::SwitchExpression => return self.visit_switch(id, scope, position, needs_value),
            K::IfStatement => {
                let (test, then, other, returns) = {
                    let n = &self.t[id];
                    (n.a, n.b, n.c, needs_value || n.returns_value)
                };
                self.condition(test, scope, "if", 0, "series")?;
                self.visit(test, scope, position, false, false)?;
                let a = self.visit(then, scope, position, false, returns)?;
                let b = self.visit(other, scope, position, false, returns)?;
                if !returns {
                    return Ok(None);
                }
                let ty = match other.is_some() {
                    true => self.unify_returns(id, &[a, b], position)?,
                    false => self.only_branch(id, a),
                };
                return Ok(self.block_type(id, ty));
            }
            K::WhileStatement => {
                let test = self.t[id].a;
                self.condition(test, scope, "while", 0, "series")?;
            }
            K::CallExpression => self.visit_call(id, scope)?,
            _ => {}
        }
        for (key, child) in self.t.children(id) {
            let n = &self.t[id];
            if (k == K::MemberExpression && !n.computed && key == "property")
                || (k == K::Property && key == "key")
            {
                continue;
            }
            let operand = k != K::Program
                && matches!(
                    key,
                    "arguments" | "elements" | "value" | "left" | "right" | "object"
                );
            self.visit(Some(child), scope, position, key == "callee", operand)?;
        }
        self.validate_ticker_options(id, scope)?;
        if k == K::BinaryExpression && matches!(&*self.t[id].name, "+" | "-") {
            let op = self.t[id].name.clone();
            for (index, value) in [self.t[id].a, self.t[id].b].into_iter().enumerate() {
                let (Some(value), Some(t)) = (value, self.type_of(value, scope)) else {
                    continue;
                };
                if t.qual == Qual::Series && is_display(&t.ty) {
                    let message = self.argument_message(
                        &format!("operator {op}"),
                        &format!("expr{index}"),
                        value,
                        &t,
                        "const int",
                        " (CE10123)",
                        None,
                    );
                    return fail(message, self.t[value].group.or_else(|| self.locate(value)));
                }
            }
        }
        if k == K::CallExpression {
            self.finish_call(id, scope)?;
        }
        if needs_value {
            return Ok(self.type_of(Some(id), scope));
        }
        Ok(None)
    }

    fn visit_function(
        &mut self,
        id: Id,
        scope: ScopeId,
        position: Option<Pos>,
    ) -> Result<Typed, Fail> {
        let declared = self.new_scope(Some(scope));
        self.function_scopes.insert(id, declared);
        let local = self.new_scope(Some(scope));
        for p in self.t[id].list.clone() {
            let (name, default) = self.param(p);
            let (ty, qual) = annotation(self.t[name].var_type.as_deref());
            self.visit(default, scope, position, false, false)?;
            let ty = ty.map(|ty| Qualified {
                ty,
                qual: qual.unwrap_or(Qual::Series),
            });
            let name = self.t[name].name.clone();
            self.set(local, &name, ty);
        }
        self.function_depth += 1;
        let body = self.t[id].b;
        let result = self.visit(body, local, position, false, false)?;
        if let Some(t) = result.filter(|t| t.is("string")) {
            self.string_returns.insert(id, t);
        }
        self.function_depth -= 1;
        Ok(None)
    }

    fn visit_enum(&mut self, id: Id, scope: ScopeId) -> Result<Typed, Fail> {
        let d = self.t[id].list[0];
        let name = self.t[self.t[d].a.expect("a name")].name.to_string();
        let object = self.t[d].b.expect("members");
        let mut members = HashSet::new();
        let mut labels: HashMap<String, String> = HashMap::new();
        for p in self.t[object].list.clone() {
            let member = self.t.key(p).to_string();
            let title = lit_text(&self.t[self.t[p].b.expect("a title")].lit);
            if let Some(previous) = labels.get(&member).or_else(|| labels.get(&title)) {
                return fail(
                    format!("The name or title of the \"{name}\" enum's \"{previous}\" field cannot match the name or title of the \"{member}\" field. Choose unique names and titles for all the enum's fields. (CE10283)"),
                    self.t[p].a.and_then(|k| self.locate(k)),
                );
            }
            members.insert(member.clone());
            labels.insert(member.clone(), member.clone());
            labels.insert(title, member);
        }
        self.enums.insert(name.clone(), members);
        let bind = self
            .set(scope, &name, Some(Qualified::named(&name, Qual::Const)))
            .expect("a binding");
        self.binds[bind].namespace = true;
        Ok(None)
    }

    fn visit_declarator(
        &mut self,
        id: Id,
        scope: ScopeId,
        position: Option<Pos>,
        plain: bool,
    ) -> Result<(), Fail> {
        let (name, init) = (self.t[id].a.expect("a name"), self.t[id].b);
        let defaultless = init.is_some_and(|i| self.t[i].if_block && !self.complete_if(i));
        self.visit(init, scope, position, false, true)?;
        let (ty, qual) = self.declared(id);
        let value = self.type_of(init, scope);
        if self.t[name].k == K::Identifier {
            let text = self.t[name].name.clone();
            let declared_as = qual.map_or("const", Qual::name);
            if let (Some(ty), Some(v)) = (&ty, &value) {
                if ty == "int" && v.is("float") {
                    return fail(
                        format!("Cannot assign a value of the \"{} float\" type to the \"{text}\" variable. The variable is declared with the \"{declared_as} int\" type. (CE10173)", v.qual.name()),
                        position,
                    );
                }
                if qual == Some(Qual::Const)
                    && ty == "string"
                    && v.is("string")
                    && v.qual != Qual::Const
                {
                    return fail(
                        format!("A variable declared with the \"const\" keyword cannot accept values of the \"{} string\" form. Assign a \"const\" value to this variable or remove the \"const\" keyword from its declaration. (CE10127)", v.qual.name()),
                        init.and_then(|i| self.locate(i)),
                    );
                }
                if ty == "bool" && v.is("na") {
                    return fail(
                        format!("Cannot assign a value of the \"{} na\" type to the \"{text}\" variable. The variable is declared with the \"{declared_as} bool\" type.", v.qual.name()),
                        position,
                    );
                }
            }
            let bound = match ty {
                Some(ty) => {
                    let own = value.as_ref().filter(|v| !v.is("na")).map(|v| v.qual);
                    Some(Qualified {
                        ty,
                        qual: qual.or(own).unwrap_or(Qual::Series),
                    })
                }
                None => value,
            };
            let carries = plain
                && defaultless
                && bound.as_ref().is_some_and(|b| {
                    matches!(&*b.ty, "int" | "float" | "string" | "color" | "bool")
                });
            let bind = self.set(scope, &text, bound);
            if let (true, Some(bind)) = (carries, bind) {
                self.binds[bind].branch = Some(id);
            }
        } else if self.t[name].k == K::ArrayPattern {
            let source = self.security_value(init).or(init);
            let slots = self.tuple_fields(source, scope);
            for (i, element) in self.t[name].list.clone().into_iter().enumerate() {
                let text = self.t[element].name.clone();
                let ty = slots
                    .as_ref()
                    .and_then(|s| s.get(i).cloned().flatten())
                    .map(|t| t.with(Qual::Series));
                self.set(scope, &text, ty);
            }
        }
        Ok(())
    }

    fn visit_assignment(
        &mut self,
        id: Id,
        scope: ScopeId,
        position: Option<Pos>,
        needs_value: bool,
    ) -> Result<Typed, Fail> {
        let (left, right, loop_result) = {
            let n = &self.t[id];
            (n.a, n.b, n.loop_result)
        };
        self.visit(left, scope, position, false, false)?;
        let right = self.visit(right, scope, position, false, true)?;
        let target = self.type_of(left, scope);
        let bound = self
            .t
            .ident_name(left)
            .and_then(|n| self.get(scope, n))
            .flatten();
        if let Some(b) = bound {
            let b = &mut self.binds[b];
            if b.ty.is("color") || is_ticker_option(&b.ty.ty) || is_display(&b.ty.ty) {
                b.written = true;
            }
        }
        // A loop's trailing value is typed by what its body writes.
        if let (true, Some(b), Some(r)) = (loop_result, bound, &right) {
            if !r.is("na") {
                self.binds[b].ty = r.with(Qual::Series);
            }
        }
        if needs_value {
            return Ok(target.or(right).map(|t| t.with(Qual::Series)));
        }
        Ok(None)
    }

    fn visit_member(&mut self, id: Id, scope: ScopeId) -> Typed {
        let n = &self.t[id];
        let (object, property, computed) = (
            n.a.expect("an object"),
            n.b.expect("a property"),
            n.computed,
        );
        if !computed && !self.has(scope, "runtime") && !self.libraries.contains("runtime") {
            let member = self.t.ident_name(Some(property)).unwrap_or("");
            let mode = if member == "mode" { id } else { object };
            let m = &self.t[mode];
            let is_mode = m.k == K::MemberExpression
                && !m.computed
                && self.t.ident_name(m.b) == Some("mode")
                && m.a
                    .is_some_and(|c| self.t.member_names(c) == Some(("runtime", "calculation")));
            if is_mode {
                if mode == id {
                    self.t[id].chart_mode = true;
                } else if member == "chart" || member == "alert" {
                    let value: Rc<str> = Rc::from(member);
                    let pos = self.locate(id);
                    let n = &mut self.t[id];
                    n.k = K::Literal;
                    n.raw = Some(Rc::from(format!("\"{value}\"")));
                    n.lit = Lit::Str(value);
                    n.pos = pos;
                    n.a = None;
                    n.b = None;
                    return Some(q("string", Qual::Const));
                }
            }
        }
        if computed && self.t[object].k == K::Identifier && self.t[property].k == K::Literal {
            let positive = match &self.t[property].lit {
                Lit::Num(v) => *v > 0.0,
                Lit::Bool(b) => *b,
                Lit::Null => false,
                Lit::Str(s) => pine_vm::value::string_to_number(s) > 0.0,
            };
            if positive {
                let name = self.t[object].name.clone();
                if let Some(Some(b)) = self.get(scope, &name) {
                    if let Some(d) = self.binds[b].branch {
                        self.notes.carry_if.insert(d);
                    }
                }
            }
        }
        if !computed {
            let owner = self.type_of(Some(object), scope);
            let field = self.t.ident_name(Some(property));
            if let (Some(owner), Some(field)) = (owner, field) {
                let known = if owner.is("chart.point") {
                    matches!(field, "time" | "index" | "price")
                } else {
                    self.fields
                        .get(&*owner.ty)
                        .is_some_and(|f| f.contains_key(field))
                };
                if known {
                    self.notes.guards.insert(id);
                }
            }
        }
        None
    }

    fn visit_binary(&mut self, id: Id, scope: ScopeId) -> Result<(), Fail> {
        let op = self.t[id].name.clone();
        let (l, r) = (self.t[id].a, self.t[id].b);
        if !self.enums.is_empty() && matches!(&*op, "==" | "!=") {
            if let (Some(a), Some(b)) = (self.type_of(l, scope), self.type_of(r, scope)) {
                if a.ty != b.ty
                    && self.enums.contains_key(&*a.ty)
                    && self.enums.contains_key(&*b.ty)
                {
                    return self.bad_argument(
                        &format!("operator {op}"),
                        "expr1",
                        r.expect("right"),
                        &b,
                        &a.text(),
                        " (CE10123)",
                    );
                }
            }
        }
        if is_logical(&op) {
            let name = if &*op == "&&" { "and" } else { "or" };
            self.condition(l, scope, name, 0, "series")?;
            self.condition(r, scope, name, 1, "series")?;
        }
        Ok(())
    }

    /// The type of an `if` without an `else` is that of its one branch.
    fn only_branch(&mut self, id: Id, result: Typed) -> Typed {
        let result = result.filter(|t| !t.is("na") && !t.is("void"))?;
        self.branch_results.insert(id, result.clone());
        Some(result)
    }

    /// Notes the block that gives a bool or a text (`markEmpty`).
    fn block_type(&mut self, id: Id, ty: Typed) -> Typed {
        if ty.as_ref().is_some_and(|t| t.is("bool")) {
            self.notes.boolean_blocks.insert(id);
        }
        if ty.as_ref().is_some_and(|t| t.is("string")) {
            self.notes.text_blocks.insert(id);
        }
        ty
    }

    /// `completeIf`: an `if` with a value that has an `else` at its end.
    fn complete_if(&self, id: Id) -> bool {
        let n = &self.t[id];
        if n.k != K::ConditionalExpression || !n.if_block {
            return !self.empty_branch(Some(id));
        }
        match n.extra {
            Some(e) => self.complete_if(e),
            None if n.needs_iife => !n.stmts2.is_empty(),
            None => n.c.is_some_and(|c| self.complete_if(c)),
        }
    }

    fn visit_conditional(
        &mut self,
        id: Id,
        scope: ScopeId,
        position: Option<Pos>,
    ) -> Result<Typed, Fail> {
        let n = &self.t[id];
        let (test, then, other, if_block) = (n.a, n.b, n.c, n.if_block);
        let operator = if if_block { "if" } else { "?:" };
        self.condition(test, scope, operator, 0, "const")?;
        self.visit(test, scope, position, false, false)?;
        if self.t[id].needs_iife {
            let (stmts, stmts2, extra) = {
                let n = &self.t[id];
                (n.stmts.clone(), n.stmts2.clone(), n.extra)
            };
            let local = self.new_scope(Some(scope));
            let a = self.visit_block(stmts, local, position, true)?;
            let b = match extra {
                Some(e) => self.visit(Some(e), scope, position, false, true)?,
                None => {
                    let local = self.new_scope(Some(scope));
                    self.visit_block(stmts2, local, position, true)?
                }
            };
            if !if_block {
                return Ok(None);
            }
            let n = &self.t[id];
            let ty = match n.extra.is_some() || !n.stmts2.is_empty() {
                true => self.unify_returns(id, &[a, b], position)?,
                false => self.only_branch(id, a),
            };
            return Ok(self.block_type(id, ty));
        }
        let a = self.visit(then, scope, position, false, true)?;
        let b = self.visit(other, scope, position, false, true)?;
        if if_block
            && self.empty_branch(other)
            && self.type_of(then, scope).is_some_and(|t| t.is("bool"))
        {
            let no = self.t.literal(Lit::Bool(false));
            self.t[id].c = Some(no);
        }
        let void = |t: &Typed| t.as_ref().is_some_and(|t| t.is("void"));
        if if_block && !self.empty_branch(self.t[id].c) && (void(&a) || void(&b)) {
            self.unify_returns(id, &[a, b], position)?;
        }
        let result = self.type_of(Some(id), scope);
        if if_block {
            let ty = match &result {
                Some(_) => result.clone(),
                None => self.type_of(then, scope),
            };
            self.block_type(id, ty);
        }
        if result.as_ref().is_some_and(|t| t.is("string")) {
            for branch in 0..2 {
                let slot = if branch == 0 {
                    self.t[id].b
                } else {
                    self.t[id].c
                };
                if self.t.ident_name(slot) == Some("na") {
                    self.notes.empty_strings.extend(slot);
                    let empty = self.t.literal(Lit::Str(Rc::from("")));
                    let n = &mut self.t[id];
                    if branch == 0 {
                        n.b = Some(empty);
                    } else {
                        n.c = Some(empty);
                    }
                }
            }
        }
        Ok(result)
    }

    fn visit_switch(
        &mut self,
        id: Id,
        scope: ScopeId,
        position: Option<Pos>,
        needs_value: bool,
    ) -> Result<Typed, Fail> {
        let discriminant = self.t[id].a;
        self.visit(discriminant, scope, position, false, false)?;
        let mut results = Vec::new();
        for case in self.t[id].list.clone() {
            let (test, value, stmts) = {
                let n = &self.t[case];
                (n.a, n.b, n.stmts.clone())
            };
            self.visit(test, scope, position, false, false)?;
            let local = self.new_scope(Some(scope));
            results.push(if stmts.is_empty() {
                self.visit(value, local, position, false, needs_value)?
            } else {
                self.visit_block(stmts, local, position, needs_value)?
            });
        }
        if needs_value
            && self
                .type_of(discriminant, scope)
                .is_some_and(|t| t.qual == Qual::Series)
            && results.iter().flatten().any(|r| is_display(&r.ty))
        {
            return fail(
                "const built-in variable can not be used as return value in if statement in case its condition is not constant. (CE10139)".into(),
                position,
            );
        }
        let unified = if needs_value {
            self.unify_returns(id, &results, position)?
        } else {
            None
        };
        let ty = match unified {
            Some(t) => Some(t),
            None => self.type_of(Some(id), scope),
        };
        Ok(self.block_type(id, ty))
    }

    fn visit_call(&mut self, id: Id, scope: ScopeId) -> Result<(), Fail> {
        let callee = self.t[id].a.expect("a callee");
        let name = self.callee_ident(id).unwrap_or("").to_string();
        let free = !self.has(scope, &name) && !self.functions.contains_key(&name);
        let at_callee = self.locate(callee).or_else(|| self.locate(id));
        if matches!(name.as_str(), "max_bars_back" | "indicator" | "strategy") && free {
            self.validate_history_size(id, &name, scope)?;
        }
        if name == "polyline" && free {
            return fail(
                "Could not find function or function reference 'polyline' (CE10271)".into(),
                at_callee,
            );
        }
        if name == "timestamp" && self.t[id].list.len() == 1 && free {
            if let Some(text) = self.arg(id, Some(0), "dateString") {
                if let (K::Literal, Lit::Str(s)) = (self.t[text].k, &self.t[text].lit) {
                    if pine_std::timestamp::parse_string(s, Some(6)).is_nan() {
                        return fail(
                            "timestamp(s): unrecognized datetime format (CE10275)".into(),
                            self.locate(text),
                        );
                    }
                }
            }
        }
        if !name.is_empty() && !self.has(scope, &name) {
            self.notes.plot_count += self.plot_count(id, &name, scope);
        }
        if let Some(alpha) = self.constant_tint_alpha(id, scope) {
            self.constant_tints.push((id, alpha));
        }
        let member_call = self.t[callee].k == K::MemberExpression && !self.t[callee].computed;
        let (owner, member) = self.call_names(id);
        let owner = owner.unwrap_or("").to_string();
        let member = member.unwrap_or("").to_string();
        let own = member_call && !self.has(scope, &owner) && !self.libraries.contains(&owner);
        if own && owner == "request" && member == "security_lower_tf" {
            const CALL: &str = "request.security_lower_tf";
            const COUNT: &str = "calc_bars_count";
            const EXPECTED: &str = "simple int";
            let count = self.arg(id, Some(6), COUNT);
            let actual = self.type_of(count, scope);
            if let (Some(count), Some(t)) = (count, &actual) {
                if !t.is("int") && !t.is("na") {
                    return self.bad_argument(CALL, COUNT, count, t, EXPECTED, " (CE10123)");
                }
            }
            // A parameter is what each call gives it: `rules.rs` finds out.
            if let Some(count) = count {
                let series = match &actual {
                    Some(t) => t.with(Qual::Series),
                    None => Qualified::named("int", Qual::Series),
                };
                let message = self.argument_message(
                    CALL,
                    COUNT,
                    count,
                    &series,
                    EXPECTED,
                    " (CE10123)",
                    None,
                );
                self.t[id].count_error = Some(Rc::new((message, self.locate(count))));
            }
        }
        if own && owner == "ta" {
            match member.as_str() {
                "mom" | "roc" | "change" => self.validate_momentum(id, &member, scope)?,
                "trix" => {
                    return fail(
                        "Could not find function or function reference 'ta.trix' (CE10271)".into(),
                        at_callee,
                    )
                }
                "rsi" | "rci" => {
                    let length = self.arg(id, Some(1), "length");
                    if let (Some(length), Some(t)) = (length, self.type_of(length, scope)) {
                        if !t.is("na") && (!t.is("int") || t.qual == Qual::Series) {
                            return self.bad_argument(
                                &format!("ta.{member}"),
                                "length",
                                length,
                                &t,
                                "simple int",
                                " (CE10123)",
                            );
                        }
                    }
                }
                "alma" => {
                    if let Some(named) = self.t.named(&self.t[id].list) {
                        for p in &self.t[named].list {
                            let key = self.t.key(*p);
                            if !matches!(key, "series" | "length" | "offset" | "sigma" | "floor") {
                                return fail(
                                    format!("The \"ta.alma\" function does not have an argument with the name \"{key}\" (CE10120)"),
                                    self.t[*p]
                                        .a
                                        .and_then(|k| self.locate(k))
                                        .or_else(|| self.t[*p].b.and_then(|v| self.locate(v))),
                                );
                            }
                        }
                    }
                }
                _ => {}
            }
        }
        let offset_slot = match name.as_str() {
            "plot" => Some(7),
            "plotchar" | "plotshape" => Some(5),
            "plotarrow" => Some(4),
            "bgcolor" | "barcolor" => Some(1),
            _ => None,
        };
        if let (Some(slot), false) = (offset_slot, self.has(scope, &name)) {
            let offset = self.arg(id, Some(slot), "offset");
            if let (Some(offset), Some(t)) = (offset, self.type_of(offset, scope)) {
                if t.qual == Qual::Series {
                    return self.bad_argument(
                        &name,
                        "offset",
                        offset,
                        &t,
                        "simple int",
                        " (CE10123)",
                    );
                }
            }
        }
        if let Some((argument, expected)) = missing_overload(&name) {
            let value = self.arg(id, Some(0), argument);
            if let (Some(value), Some(t)) = (value, self.type_of(value, scope)) {
                if t.is("bool") {
                    return self.bad_argument(&name, argument, value, &t, expected, "");
                }
            }
        }
        // `_stockRequestMerge`: a request's bool and string values merge as
        // such (na is `false`, `""`).
        if let Some(requested) = self.security_value(Some(id)) {
            let slot = |field: &Typed| match field {
                Some(f) if f.is("bool") => '1',
                Some(f) if f.is("string") => 's',
                _ => '0',
            };
            let merge = match self.tuple_fields(Some(requested), scope) {
                Some(fields) => {
                    let slots: String = fields.iter().map(slot).collect();
                    slots.contains(['1', 's']).then_some(slots)
                }
                None => match slot(&self.request_field(requested, scope)) {
                    '1' => Some("bool".into()),
                    's' => Some("string".into()),
                    _ => None,
                },
            };
            if let Some(merge) = merge {
                self.notes.merges.insert(id, merge);
            }
        }
        Ok(())
    }

    /// The checks after a call's arguments were visited.
    fn finish_call(&mut self, id: Id, scope: ScopeId) -> Result<(), Fail> {
        let name = self.callee_ident(id).unwrap_or("").to_string();
        let free = !self.has(scope, &name) && !self.functions.contains_key(&name);
        if name == "int" && free {
            let value = self.arg(id, Some(0), "x");
            if let (Some(value), Some(t)) = (value, self.type_of(value, scope)) {
                if is_display(&t.ty) {
                    return self.bad_argument("int", "x", value, &t, "simple int", " (CE10123)");
                }
            }
        }
        if name == "plot" && free {
            let title = self.arg(id, Some(1), "title");
            if let (Some(title), Some(t)) = (title, self.type_of(title, scope)) {
                if t.is("string") && t.qual != Qual::Const {
                    return self.bad_argument(
                        "plot",
                        "title",
                        title,
                        &t,
                        "const string",
                        " (CE10123)",
                    );
                }
            }
            let display = self.arg(id, Some(11), "display");
            if let (Some(display), Some(t)) = (display, self.type_of(display, scope)) {
                if !is_display(&t.ty) {
                    let values: Vec<String> = DISPLAY_MEMBERS
                        .iter()
                        .map(|m| format!("display.{m}"))
                        .collect();
                    return fail(
                        format!("Invalid argument \"display\" in \"plot\" call. Possible values: [{}] (CE10068)", values.join(", ")),
                        self.locate(display),
                    );
                }
                if matches!(t.qual, Qual::Series | Qual::Simple) {
                    let spelling =
                        (self.t[display].k == K::ConditionalExpression).then_some("operator ?:");
                    let message = self.argument_message(
                        "plot",
                        "display",
                        display,
                        &t,
                        "input plot_display",
                        " (CE10123)",
                        spelling,
                    );
                    return fail(message, self.locate(display));
                }
            }
        }
        if self.function_depth == 0 {
            let value = self.trace_color_call(id, scope, None, true)?;
            if let Some(v) = value.filter(|v| v.is("color")) {
                self.color_results.insert(id, v);
            }
        }
        let owner = self.call_names(id).0.map(str::to_string);
        if owner.is_none_or(|o| !self.has(scope, &o)) {
            self.format_visit(id, scope);
        }
        Ok(())
    }

    /// `pinePlotCount`.
    fn plot_count(&mut self, id: Id, name: &str, scope: ScopeId) -> u32 {
        let mut read = |position: Option<usize>, name: &str| {
            let value = self.arg(id, position, name);
            self.type_of(value, scope)
        };
        let cost = |t: &Typed| {
            u32::from(
                t.as_ref()
                    .is_some_and(|t| !t.is("na") && t.qual != Qual::Const),
            )
        };
        match name {
            "plot" => 1 + cost(&read(Some(2), "color")),
            "plotbar" => 4 + cost(&read(Some(5), "color")),
            "plotcandle" => {
                4 + cost(&read(Some(5), "color"))
                    + cost(&read(Some(6), "wickcolor"))
                    + cost(&read(Some(9), "bordercolor"))
            }
            "plotarrow" => 1 + cost(&read(Some(2), "colorup")) + cost(&read(Some(3), "colordown")),
            "plotchar" | "plotshape" => {
                1 + cost(&read(Some(4), "color")) + cost(&read(Some(7), "textcolor"))
            }
            "alertcondition" | "bgcolor" | "barcolor" => 1,
            "fill" => {
                let top = read(Some(2), "top_value");
                let bottom = read(Some(3), "bottom_value");
                let numeric = |t: &Typed| t.as_ref().is_some_and(Qualified::numeric);
                if numeric(&top)
                    || numeric(&bottom)
                    || read(None, "top_color").is_some()
                    || read(None, "bottom_color").is_some()
                {
                    cost(&top)
                        + cost(&bottom)
                        + cost(&read(Some(4), "top_color"))
                        + cost(&read(Some(5), "bottom_color"))
                } else {
                    cost(&read(Some(2), "color"))
                }
            }
            _ => 0,
        }
    }

    // -----------------------------------------------------------------
    // `pine-format-diagnostics.ts`.

    fn format_visit(&mut self, id: Id, scope: ScopeId) {
        let callee = self.t[id].a.expect("a callee");
        let Some((owner, name)) = self.t.member_names(callee) else {
            return;
        };
        let (owner, name) = (owner.to_string(), name.to_string());
        if owner == "str" && name == "tostring" {
            let value = self.arg(id, Some(0), "value");
            let (Some(value), Some(t)) = (value, self.type_of(value, scope)) else {
                return;
            };
            if !incompatible_value(&t.ty, true) {
                return;
            }
            let format = self.arg(id, Some(1), "format");
            let pattern = self.type_of(format, scope);
            let simple = format.is_some()
                && t.qual != Qual::Series
                && pattern.is_none_or(|p| p.qual != Qual::Series);
            let expected = if simple {
                "simple float"
            } else {
                "series float"
            };
            let d = self.check_arguments("str.tostring", "value", value, Some(&t), expected, false);
            self.expressions.push(d);
            self.unresolved.insert(id);
            return;
        }
        let is_format = owner == "str" && name == "format";
        let is_log = owner == "log" && matches!(name.as_str(), "info" | "warning" | "error");
        if !is_format && !is_log {
            return;
        }
        let all = self.t[id].list.clone();
        let args: Vec<Id> = all
            .iter()
            .copied()
            .filter(|a| self.t[*a].k != K::ObjectExpression)
            .collect();
        let object = self.t[callee].a;
        let at_object = object
            .and_then(|o| self.locate(o))
            .or_else(|| self.locate(callee));
        if is_format && args.len() < 2 && args.len() == all.len() {
            self.expressions.push(Diagnostic {
                at: at_object,
                message: format!("Wrong number of args: {} (CE10118)", args.len()),
            });
            return;
        }
        if is_log && args.len() == 1 {
            if let Some(t) = self.type_of(Some(args[0]), scope) {
                if !t.is("string") && !t.is("na") {
                    let d = self.check_arguments(
                        &format!("log.{name}"),
                        "message",
                        args[0],
                        Some(&t),
                        "series string",
                        false,
                    );
                    self.logs.push(d);
                }
            }
            return;
        }
        let series = is_log
            || args.iter().any(|a| {
                self.type_of(Some(*a), scope)
                    .is_some_and(|t| t.qual == Qual::Series)
            });
        let expected = if series {
            "series int/float/bool/string/array<int/float/bool/string>"
        } else {
            "simple int/float/bool/string"
        };
        let operation = format!("{owner}.{name}");
        for (index, value) in args.into_iter().enumerate().skip(1) {
            let t = self.type_of(Some(value), scope);
            if is_log && t.as_ref().is_some_and(|t| t.is("na")) {
                self.logs.push(Diagnostic {
                    at: at_object,
                    message: "Wrong type name: \"na\"".into(),
                });
                continue;
            }
            let key = format!("arg_{index}");
            if self.unresolved.contains(&value) {
                let d = self.check_arguments(&operation, &key, value, None, expected, true);
                if is_log {
                    self.cascades.push(d);
                } else {
                    self.expressions.push(d);
                }
            } else if let Some(t) = t.filter(|t| incompatible_value(&t.ty, false)) {
                let d = self.check_arguments(&operation, &key, value, Some(&t), expected, true);
                if is_log {
                    self.logs.push(d);
                } else {
                    self.expressions.push(d);
                }
            }
        }
    }

    fn check_arguments(
        &self,
        call: &str,
        key: &str,
        value: Id,
        actual: Option<&Qualified>,
        expected: &str,
        overloads: bool,
    ) -> Diagnostic {
        let n = &self.t[value];
        let supplied = match actual {
            None => "unknown".to_string(),
            Some(t)
                if ["array<", "matrix<", "map<"]
                    .iter()
                    .any(|p| t.ty.starts_with(p)) =>
            {
                t.ty.to_string()
            }
            Some(t) => {
                let qualifier = if n.k == K::Literal && t.qual == Qual::Const {
                    "literal"
                } else {
                    t.qual.name()
                };
                format!("{qualifier} {}", t.ty)
            }
        };
        let source = match actual {
            None => "call \"str.tostring\" (unknown)".to_string(),
            Some(t) => match &n.color_spelling {
                Some(s) => s.to_string(),
                None => self.spelled(value, t),
            },
        };
        let limit = if overloads {
            format!("one from \"{expected}\" is expected (CE10122)")
        } else {
            format!("a \"{expected}\" is expected. (CE10123)")
        };
        let object =
            n.a.filter(|_| n.k == K::CallExpression)
                .and_then(|c| self.t[c].a.filter(|_| self.t[c].k == K::MemberExpression));
        Diagnostic {
            at: self
                .locate(value)
                .or_else(|| self.locate(object.unwrap_or(value))),
            message: format!(
                "Cannot call \"{call}\" with argument \"{key}\"=\"{source}\". An argument of \"{supplied}\" type was used but {limit}"
            ),
        }
    }

    fn throw_format_errors(&mut self) -> Result<(), Fail> {
        let first = if self.expressions.is_empty() {
            std::mem::take(&mut self.logs)
        } else {
            std::mem::take(&mut self.expressions)
        };
        let mut active = first;
        active.append(&mut self.cascades);
        if active.is_empty() {
            return Ok(());
        }
        active.sort_by_key(|d| d.at.map_or((u32::MAX, i32::MAX), |p| (p.line, p.column)));
        let text: Vec<String> = active.iter().map(|d| located(&d.message, d.at)).collect();
        Err(Fail::Type(text.join("\n")))
    }
}

/// `incompatibleValue`: types `str.tostring` and the formats cannot print.
fn incompatible_value(ty: &str, allow_matrix: bool) -> bool {
    if matches!(
        ty,
        "color"
            | "line"
            | "linefill"
            | "box"
            | "label"
            | "table"
            | "chart.point"
            | "polyline"
            | "backadjustment"
            | "settlement"
            | "plot_display"
            | "plot_simple_display"
    ) || ty.starts_with("map<")
    {
        return true;
    }
    for (prefix, matrix) in [("array<", false), ("matrix<", true)] {
        if let Some(element) = ty.strip_prefix(prefix).and_then(|r| r.strip_suffix('>')) {
            if element.is_empty() {
                return false;
            }
            return !matches!(element, "int" | "float" | "bool" | "string")
                || matrix && !allow_matrix;
        }
    }
    false
}

fn fail<T>(message: String, at: Option<Pos>) -> Result<T, Fail> {
    Err(Fail::Type(located(&message, at)))
}
