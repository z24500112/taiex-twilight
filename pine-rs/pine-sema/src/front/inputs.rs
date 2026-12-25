// SPDX-License-Identifier: AGPL-3.0-only
//
// A port of PineTS 0.13.1's `inputs/analyzeInputs.ts` (Copyright (C) 2026
// LuxAlgo, AGPL-3.0-only) with this site's build-time changes, for v6.

//! The analysis of the `input*()` calls and of `indicator()`'s settings
//! (`Vee`, DESIGN.md §1.11.6): every reachable input call site in source
//! order with its folded arguments, the errors of a default or a setting
//! that is not a constant of the right type, the declaration bound in
//! TradingView's positional order with `calc_bars_count`, `timeframe` and
//! `timeframe_gaps` folded.

use std::cell::{Cell, RefCell};
use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::Pos;
use pine_syntax::js_number_to_string;

use super::declaration;
use super::tree::{lit_text, Id, Lit, Tree, K};
use super::types::{
    describe, eval_const, infer, is_source, q, ConstEnv, ConstType, Folded, Lookup, Qual, Qualified,
};
use super::Fail;

/// A folded argument.
#[derive(Debug, Clone, PartialEq)]
pub enum Given {
    /// `undefined`: not a constant.
    Undefined,
    One(Lit),
    List(Vec<Option<Lit>>),
}

/// An input call site.
#[derive(Debug, Clone)]
pub struct Site {
    /// `""` for the bare `input()`, else the name after `input.`.
    pub function: String,
    /// The variable the input is assigned to.
    pub variable: Option<String>,
    pub args: Vec<(String, Given)>,
    pub default_type: Option<ConstType>,
    /// `stockInitialActive`.
    pub active: Option<bool>,
    /// Where the call starts, and the default as the run reads it
    /// (`inlineDefval`): a literal that replaced the written one.
    pub at: Pos,
    pub inlined: Option<Lit>,
}

impl Site {
    pub fn arg(&self, name: &str) -> Option<&Given> {
        self.args.iter().find(|(n, _)| n == name).map(|(_, v)| v)
    }
}

/// The first declaration's settings as the settings scan reads them (`OC`,
/// `m2`), and whether it is a `strategy()`.
#[derive(Debug, Default, Clone)]
pub struct Settings {
    pub list: Vec<(String, Given)>,
    pub strategy: bool,
}

/// What the analysis leaves.
#[derive(Debug, Default)]
pub struct Analysis {
    pub sites: Vec<Site>,
    pub settings: Settings,
    /// What each argument of the first declaration folds to.
    pub declared: Vec<(String, Option<Folded>)>,
}

const TYPED: &[&str] = &[
    "bool",
    "color",
    "enum",
    "float",
    "int",
    "price",
    "session",
    "source",
    "string",
    "symbol",
    "text_area",
    "time",
    "timeframe",
];
const WITH_OPTIONS: &[&str] = &[
    "defval", "title", "options", "tooltip", "inline", "group", "confirm", "display", "active",
];
const RANGE: &[&str] = &[
    "defval", "title", "minval", "maxval", "step", "tooltip", "inline", "group", "confirm",
    "display", "active",
];
const PLAIN: &[&str] = &[
    "defval", "title", "tooltip", "inline", "group", "confirm", "display", "active",
];

/// The parameters of an input function in the order of its positional
/// arguments.
pub fn positional(function: &str) -> &'static [&'static str] {
    match function {
        "" => &[
            "defval", "title", "tooltip", "inline", "group", "display", "active",
        ],
        "enum" | "session" | "string" | "timeframe" => WITH_OPTIONS,
        "source" => &[
            "defval", "title", "tooltip", "inline", "group", "display", "active", "confirm",
        ],
        "text_area" => &[
            "defval", "title", "tooltip", "group", "confirm", "display", "active",
        ],
        _ => PLAIN,
    }
}

/// The type an argument must have, as a `const`.
fn expected_type(function: &str, parameter: &str) -> Option<&'static str> {
    Some(match parameter {
        "defval" => match function {
            "" | "bool" => "bool",
            "int" | "time" => "int",
            "float" | "price" => "float",
            "string" | "text_area" | "session" | "symbol" | "timeframe" => "string",
            "color" => "color",
            _ => return None,
        },
        "title" | "tooltip" | "group" | "inline" => "string",
        "minval" | "maxval" | "step" => {
            if function == "int" {
                "int"
            } else {
                "float"
            }
        }
        "confirm" => "bool",
        _ => return None,
    })
}

struct Value {
    init: Id,
    scope: ScopeId,
    constant: bool,
    declared_float: bool,
    input_derived: Cell<bool>,
    input_default: RefCell<Option<Folded>>,
    cache: RefCell<Option<Option<Folded>>>,
    busy: Cell<bool>,
}

enum Symbol {
    Value(Value),
    /// A loop counter or a parameter.
    Local,
}

type ScopeId = usize;

struct Scope {
    parent: Option<ScopeId>,
    names: HashMap<Rc<str>, usize>,
}

#[derive(Clone)]
struct Cx {
    scope: ScopeId,
    /// The variable the current expression is assigned to.
    target: Option<Rc<str>>,
}

/// An argument: its value, and where it is written (a position of the call,
/// or a property).
struct Raw {
    name: String,
    value: Id,
    holder: Result<usize, Id>,
}

struct Analyzer<'t> {
    t: &'t mut Tree,
    scopes: Vec<Scope>,
    symbols: Vec<Symbol>,
    /// `"E.member"` → title, in source order.
    enum_order: Vec<String>,
    enums: HashMap<String, Rc<str>>,
    reassigned: HashSet<Rc<str>>,
    visited: HashSet<Id>,
    defaults: HashMap<Id, Folded>,
    functions: HashSet<Rc<str>>,
    sites: Vec<Site>,
    declared: Option<Vec<(String, Option<Folded>)>>,
}

fn other<T>(message: impl Into<String>) -> Result<T, Fail> {
    Err(Fail::Other(message.into()))
}

fn at(pos: Option<Pos>) -> String {
    pos.map_or_else(String::new, |p| format!(" at {p}"))
}

/// `analyzeInputs`, then the settings scan.
pub fn analyze(t: &mut Tree) -> Result<Analysis, Fail> {
    let mut a = Analyzer {
        t,
        scopes: vec![Scope {
            parent: None,
            names: HashMap::new(),
        }],
        symbols: Vec::new(),
        enum_order: Vec::new(),
        enums: HashMap::new(),
        reassigned: HashSet::new(),
        visited: HashSet::new(),
        defaults: HashMap::new(),
        functions: HashSet::new(),
        sites: Vec::new(),
        declared: None,
    };
    a.collect();
    let cx = Cx {
        scope: 0,
        target: None,
    };
    let root = a.t.root;
    for s in a.t[root].list.clone() {
        a.visit(Some(s), &cx)?;
    }
    let sites = std::mem::take(&mut a.sites);
    let declared = a.declared.take().unwrap_or_default();
    Ok(Analysis {
        sites,
        settings: settings(t),
        declared,
    })
}

/// `inputFnName`: `""` for `input`, the name after `input.`.
fn input_name(t: &Tree, id: Id) -> Option<String> {
    let n = &t[id];
    if n.k != K::CallExpression {
        return None;
    }
    let name = t.dotted(n.a?)?;
    if name == "input" {
        return Some(String::new());
    }
    let rest = name.strip_prefix("input.")?;
    TYPED.contains(&rest).then(|| rest.to_string())
}

fn walk(
    t: &Tree,
    id: Id,
    seen: &mut HashSet<Id>,
    f: &mut dyn FnMut(Id, Option<(Id, &'static str)>),
) {
    fn step(
        t: &Tree,
        id: Id,
        parent: Option<(Id, &'static str)>,
        seen: &mut HashSet<Id>,
        f: &mut dyn FnMut(Id, Option<(Id, &'static str)>),
    ) {
        if !seen.insert(id) {
            return;
        }
        f(id, parent);
        for (key, child) in t.all_children(id) {
            step(t, child, Some((id, key)), seen, f);
        }
    }
    step(t, id, None, seen, f);
}

fn contains_input(t: &Tree, id: Id) -> bool {
    let mut found = false;
    walk(t, id, &mut HashSet::new(), &mut |n, _| {
        found = found || input_name(t, n).is_some();
    });
    found
}

impl Analyzer<'_> {
    fn collect(&mut self) {
        let mut found = Vec::new();
        walk(self.t, self.t.root, &mut HashSet::new(), &mut |id, _| {
            found.push(id)
        });
        for id in found {
            let n = &self.t[id];
            match n.k {
                K::FunctionDeclaration => {
                    if let Some(name) = n.a {
                        self.functions.insert(self.t[name].name.clone());
                    }
                }
                K::AssignmentExpression => {
                    if let Some(name) = self.t.ident_name(n.a) {
                        self.reassigned.insert(Rc::from(name));
                    }
                }
                K::VariableDeclaration => {
                    for d in &n.list {
                        let d = &self.t[*d];
                        let (Some(name), Some(init)) = (self.t.ident_name(d.a), d.b) else {
                            continue;
                        };
                        let object = &self.t[init];
                        if object.k != K::ObjectExpression {
                            continue;
                        }
                        for p in &object.list {
                            let value = self.t[*p].b.expect("a title");
                            if let Lit::Str(title) = &self.t[value].lit {
                                let key = format!("{name}.{}", self.t.key(*p));
                                if self.enums.insert(key.clone(), title.clone()).is_none() {
                                    self.enum_order.push(key);
                                }
                            }
                        }
                    }
                }
                _ => {}
            }
        }
    }

    /// `pineName`: the parser renames a variable sharing a function's name
    /// to `name_var`.
    fn pine_name(&self, name: &str) -> Rc<str> {
        match name.strip_suffix("_var") {
            Some(bare) if self.functions.contains(bare) => Rc::from(bare),
            _ => Rc::from(name),
        }
    }

    // -----------------------------------------------------------------
    // Names and constants.

    fn child(&mut self, parent: ScopeId) -> ScopeId {
        self.scopes.push(Scope {
            parent: Some(parent),
            names: HashMap::new(),
        });
        self.scopes.len() - 1
    }

    fn resolve(&self, scope: ScopeId, name: &str) -> Option<&Symbol> {
        let mut next = Some(scope);
        while let Some(s) = next {
            if let Some(i) = self.scopes[s].names.get(name) {
                return Some(&self.symbols[*i]);
            }
            next = self.scopes[s].parent;
        }
        None
    }

    fn declare(&mut self, scope: ScopeId, name: &str, symbol: Symbol) {
        self.symbols.push(symbol);
        let i = self.symbols.len() - 1;
        self.scopes[scope].names.insert(Rc::from(name), i);
    }

    fn declare_pattern(&mut self, scope: ScopeId, id: Option<Id>) {
        let Some(id) = id else { return };
        let n = &self.t[id];
        match n.k {
            K::Identifier => {
                let name = n.name.clone();
                self.declare(scope, &name, Symbol::Local);
            }
            K::ArrayPattern => {
                for e in n.list.clone() {
                    self.declare_pattern(scope, Some(e));
                }
            }
            K::AssignmentPattern => self.declare_pattern(scope, n.a),
            _ => {}
        }
    }

    /// `lookup` of the constant environment; `defaults`: a variable set
    /// from an input is that input's default (the `active` argument).
    fn constant(&self, scope: ScopeId, name: &str, defaults: bool) -> Option<Folded> {
        let Some(Symbol::Value(v)) = self.resolve(scope, name) else {
            return None;
        };
        if !v.constant {
            return None;
        }
        if defaults {
            if let Some(d) = v.input_default.borrow().as_ref() {
                return Some(d.clone());
            }
        }
        if v.busy.get() {
            return None;
        }
        if let Some(known) = v.cache.borrow().as_ref() {
            return known.clone();
        }
        v.busy.set(true);
        let mut value = self.fold(v.init, v.scope);
        if v.declared_float {
            if let Some(f) = &mut value {
                if f.ty == ConstType::Int {
                    f.ty = ConstType::Float;
                }
            }
        }
        v.busy.set(false);
        *v.cache.borrow_mut() = Some(value.clone());
        value
    }

    fn fold(&self, id: Id, scope: ScopeId) -> Option<Folded> {
        self.fold_with(id, scope, false)
    }

    fn fold_with(&self, id: Id, scope: ScopeId, defaults: bool) -> Option<Folded> {
        eval_const(
            self.t,
            id,
            &ConstEnv {
                lookup: &|name| self.constant(scope, name, defaults),
                enums: &self.enums,
            },
        )
    }

    fn condition(&self, id: Option<Id>, scope: ScopeId) -> Option<bool> {
        self.fold(id?, scope)?.boolean()
    }

    // -----------------------------------------------------------------
    // The walk.

    fn visit(&mut self, id: Option<Id>, cx: &Cx) -> Result<(), Fail> {
        let Some(id) = id else { return Ok(()) };
        if !self.visited.insert(id) {
            return Ok(());
        }
        let n = &self.t[id];
        let (a, b, c, d) = (n.a, n.b, n.c, n.d);
        match n.k {
            K::VariableDeclaration => {
                for d in n.list.clone() {
                    let n = &self.t[d];
                    let name = self.t.ident_name(n.a).map(str::to_string);
                    let init = n.b;
                    let own = n
                        .var_type
                        .clone()
                        .or_else(|| n.a.and_then(|i| self.t[i].var_type.clone()));
                    let target = match &name {
                        Some(name) => Some(self.pine_name(name)),
                        None => cx.target.clone(),
                    };
                    self.visit(
                        init,
                        &Cx {
                            scope: cx.scope,
                            target,
                        },
                    )?;
                    let (Some(name), Some(init)) = (name, init) else {
                        continue;
                    };
                    let ty = own.as_deref().unwrap_or("");
                    let varying = ty
                        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
                        .any(|w| w == "simple" || w == "series");
                    let value = Value {
                        init,
                        scope: cx.scope,
                        constant: !varying && !self.reassigned.contains(name.as_str()),
                        declared_float: ty == "float" || ty.ends_with(" float"),
                        input_derived: Cell::new(contains_input(self.t, init)),
                        input_default: RefCell::new(self.defaults.get(&init).cloned()),
                        cache: RefCell::new(None),
                        busy: Cell::new(false),
                    };
                    self.declare(cx.scope, &name, Symbol::Value(value));
                }
                Ok(())
            }
            K::AssignmentExpression => {
                let name = self.t.ident_name(a).map(str::to_string);
                let target = match &name {
                    Some(name) => Some(self.pine_name(name)),
                    None => cx.target.clone(),
                };
                self.visit(
                    b,
                    &Cx {
                        scope: cx.scope,
                        target,
                    },
                )?;
                if let (Some(name), Some(value)) = (name, b) {
                    if contains_input(self.t, value) {
                        if let Some(Symbol::Value(v)) = self.resolve(cx.scope, &name) {
                            v.input_derived.set(true);
                        }
                    }
                }
                Ok(())
            }
            K::BlockStatement => {
                let (list, shared) = (n.list.clone(), n.sequence);
                let cx = if shared {
                    cx.clone()
                } else {
                    Cx {
                        scope: self.child(cx.scope),
                        target: cx.target.clone(),
                    }
                };
                for s in list {
                    self.visit(Some(s), &cx)?;
                }
                Ok(())
            }
            K::IfStatement | K::ConditionalExpression => {
                let statement = n.k == K::IfStatement;
                self.visit(a, cx)?;
                let test = self.condition(a, cx.scope);
                for (branch, taken) in [(b, true), (c, false)] {
                    if test == Some(!taken) {
                        continue;
                    }
                    if statement {
                        self.visit_branch(branch, cx)?;
                    } else {
                        self.visit(branch, cx)?;
                    }
                }
                Ok(())
            }
            K::BinaryExpression => {
                let op = n.name.clone();
                self.visit(a, cx)?;
                if matches!(&*op, "&&" | "||") && self.condition(a, cx.scope) == Some(&*op == "||")
                {
                    return Ok(());
                }
                self.visit(b, cx)
            }
            K::SwitchExpression => self.visit_switch(id, cx),
            K::ForStatement => {
                let scope = self.child(cx.scope);
                if let Some(init) = a {
                    for d in self.t[init].list.clone() {
                        let (name, value) = (self.t[d].a, self.t[d].b);
                        self.visit(value, cx)?;
                        self.declare_pattern(scope, name);
                    }
                }
                let inner = Cx {
                    scope,
                    target: cx.target.clone(),
                };
                self.visit(b, &inner)?;
                self.visit(c, &inner)?;
                self.visit_branch(d, &inner)
            }
            K::FunctionDeclaration => {
                let params = n.list.clone();
                let scope = self.child(cx.scope);
                for p in &params {
                    self.declare_pattern(scope, Some(*p));
                }
                let inner = Cx {
                    scope,
                    target: None,
                };
                for p in params {
                    self.visit(Some(p), &inner)?;
                }
                self.visit_branch(b, &inner)
            }
            K::CallExpression => {
                let name = self.t.ident_name(a).map(str::to_string);
                if let Some(kind @ ("indicator" | "strategy")) = name.as_deref() {
                    self.bind_declaration(id, kind, cx.scope)?;
                }
                if let Some(function) = input_name(self.t, id) {
                    return self.record(id, &function, cx);
                }
                self.visit(a, cx)?;
                for x in self.t[id].list.clone() {
                    self.visit(Some(x), cx)?;
                }
                Ok(())
            }
            _ => {
                for (_, child) in self.t.all_children(id) {
                    self.visit(Some(child), cx)?;
                }
                Ok(())
            }
        }
    }

    /// A block opens a scope of its own; anything else (`else if`) gets one.
    fn visit_branch(&mut self, id: Option<Id>, cx: &Cx) -> Result<(), Fail> {
        if id.is_some_and(|i| self.t[i].k == K::BlockStatement) {
            return self.visit(id, cx);
        }
        let inner = Cx {
            scope: self.child(cx.scope),
            target: cx.target.clone(),
        };
        self.visit(id, &inner)
    }

    fn visit_switch(&mut self, id: Id, cx: &Cx) -> Result<(), Fail> {
        let discriminant = self.t[id].a;
        self.visit(discriminant, cx)?;
        let subject = discriminant.and_then(|d| self.fold(d, cx.scope));
        // Once an arm is statically selected the rest is dead.
        let mut taken = false;
        for case in self.t[id].list.clone() {
            let (test, value, stmts) = {
                let n = &self.t[case];
                (n.a, n.b, n.stmts.clone())
            };
            if taken {
                continue;
            }
            match test {
                Some(test) => {
                    self.visit(Some(test), cx)?;
                    if discriminant.is_some() {
                        let t = subject.as_ref().and_then(|_| self.fold(test, cx.scope));
                        if let (Some(s), Some(t)) = (&subject, &t) {
                            if s.ty == t.ty {
                                if s.value == t.value {
                                    taken = true;
                                } else {
                                    continue;
                                }
                            }
                        }
                    } else {
                        match self.condition(Some(test), cx.scope) {
                            Some(true) => taken = true,
                            Some(false) => continue,
                            None => {}
                        }
                    }
                }
                None => taken = true,
            }
            let inner = Cx {
                scope: self.child(cx.scope),
                target: cx.target.clone(),
            };
            if stmts.is_empty() {
                self.visit(value, &inner)?;
            } else {
                for s in stmts {
                    self.visit(Some(s), &inner)?;
                }
            }
        }
        Ok(())
    }

    /// The site's binding of `indicator()`/`strategy()`.
    fn bind_declaration(&mut self, id: Id, kind: &str, scope: ScopeId) -> Result<(), Fail> {
        let object = declaration::bind(self.t, id, kind)?;
        let find =
            |t: &Tree, name: &str| t[object].list.iter().copied().find(|p| t.key(*p) == name);
        if let Some(p) = find(self.t, "calc_bars_count") {
            let value = self.t[p].b.expect("a value");
            let count = self
                .fold(value, scope)
                .filter(|f| f.exact)
                .and_then(|f| f.int());
            let Some(count) = count.map(f64::trunc) else {
                return other("calc_bars_count 必須是 const int");
            };
            // `requireCalculatedBars`.
            if !(0.0..=9_007_199_254_740_991.0).contains(&count) {
                return other("calc_bars_count 必須是大於或等於 0 的整數");
            }
            let count = self.t.literal(Lit::Num(count));
            self.t[p].b = Some(count);
        }
        let frame = find(self.t, "timeframe");
        let gaps = find(self.t, "timeframe_gaps");
        if kind == "strategy" && gaps.is_some() && frame.is_none() {
            return other("timeframe_gaps 需要同時指定 timeframe");
        }
        if let Some(p) = frame {
            let value = self.t[p].b.expect("a value");
            let folded = self.fold(value, scope);
            let Some(Folded {
                value: Lit::Str(text),
                ty: ConstType::Str,
                exact: true,
            }) = folded
            else {
                return other("timeframe 必須是 const string");
            };
            if !text.is_empty() && pine_std::timeframe::parse(&text).is_none() {
                return other(format!("Pine 週期語法無效：{text}"));
            }
            let text = self.t.literal(Lit::Str(text));
            self.t[p].b = Some(text);
        }
        if let Some(p) = gaps {
            let value = self.t[p].b.expect("a value");
            let folded = self.fold(value, scope).filter(|f| f.exact);
            let Some(gaps) = folded.and_then(|f| f.boolean()) else {
                return other("timeframe_gaps 必須是 const bool");
            };
            let gaps = self.t.literal(Lit::Bool(gaps));
            self.t[p].b = Some(gaps);
        }
        self.t[id].list = vec![object];
        if self.declared.is_none() {
            let list = self.t[object].list.clone();
            self.declared = Some(
                list.into_iter()
                    .map(|p| {
                        let value = self.t[p].b.expect("a value");
                        (self.t.key(p).to_string(), self.fold(value, scope))
                    })
                    .collect(),
            );
        }
        Ok(())
    }

    // -----------------------------------------------------------------
    // Input call sites.

    fn is_builtin_source(&self, id: Option<Id>, scope: ScopeId) -> bool {
        self.t
            .ident_name(id)
            .is_some_and(|n| is_source(n) && self.resolve(scope, n).is_none())
    }

    fn record(&mut self, call: Id, function: &str, cx: &Cx) -> Result<(), Fail> {
        let scope = cx.scope;
        let args = self.t[call].list.clone();
        let object = self.t.named(&args);
        let named: Vec<Id> = object.map_or(Vec::new(), |o| self.t[o].list.clone());
        let written = &args[..args.len() - usize::from(object.is_some())];
        let full = if function.is_empty() {
            "input".to_string()
        } else {
            format!("input.{function}")
        };
        let default = written.first().copied().or_else(|| {
            named
                .iter()
                .find(|p| self.t.key(**p) == "defval")
                .and_then(|p| self.t[*p].b)
        });
        let ranged = matches!(function, "int" | "float");
        let layout = if ranged {
            let options = named.iter().any(|p| self.t.key(*p) == "options")
                || written
                    .get(2)
                    .is_some_and(|x| self.t[*x].k == K::ArrayExpression);
            if options {
                WITH_OPTIONS
            } else {
                RANGE
            }
        } else if function.is_empty() && self.is_builtin_source(default, scope) {
            &[
                "defval", "title", "inline", "group", "tooltip", "display", "active",
            ]
        } else {
            positional(function)
        };
        let mut raw: Vec<Raw> = written
            .iter()
            .zip(layout)
            .enumerate()
            .map(|(i, (value, name))| Raw {
                name: (*name).to_string(),
                value: *value,
                holder: Ok(i),
            })
            .collect();
        for p in &named {
            let key = self.t.key(*p).to_string();
            let allowed = if ranged {
                WITH_OPTIONS.contains(&key.as_str()) || RANGE.contains(&key.as_str())
            } else {
                positional(function).contains(&key.as_str())
            };
            if !allowed {
                let pos = self.t[*p].a.and_then(|k| self.t[k].pos);
                return other(format!(
                    "The \"{full}\" function does not have an argument with the name \"{key}\"{}",
                    at(pos)
                ));
            }
            let entry = Raw {
                name: key.clone(),
                value: self.t[*p].b.expect("a value"),
                holder: Err(*p),
            };
            match raw.iter_mut().find(|r| r.name == key) {
                Some(r) => *r = entry,
                None => raw.push(entry),
            }
        }
        let active = raw.iter().find(|r| r.name == "active").map(|r| r.value);
        self.validate_arguments(call, scope, active)?;
        self.check_types(call, function, &full, &raw, scope)?;

        let mut values: Vec<(String, Given)> = Vec::new();
        let mut default_type = None;
        for r in &raw {
            let folded = if self.t[r.value].k == K::ArrayExpression {
                None
            } else {
                self.fold_with(r.value, scope, r.name == "active")
            };
            if r.name == "defval" {
                default_type = folded.as_ref().map(|f| f.ty);
                if let Some(f) = &folded {
                    self.defaults.insert(call, f.clone());
                }
            }
            let given = match folded {
                Some(f) => Given::One(f.finalized()),
                None if self.t[r.value].k == K::ArrayExpression => Given::List(
                    self.t[r.value]
                        .list
                        .iter()
                        .map(|e| self.fold(*e, scope).map(|f| f.finalized()))
                        .collect(),
                ),
                None => Given::Undefined,
            };
            values.push((r.name.clone(), given));
        }
        self.check_default(call, function, &raw, &values, scope)?;
        if function == "enum"
            && !values
                .iter()
                .any(|(n, v)| n == "options" && *v != Given::Undefined)
        {
            // Without `options` the list is every member of the default's.
            let field = raw
                .iter()
                .find(|r| r.name == "defval")
                .and_then(|r| self.enum_field(r.value, scope));
            if let Some(dot) = field.as_ref().and_then(|f| f.rfind('.')) {
                let prefix = &field.as_ref().expect("a field")[..=dot];
                let titles = self
                    .enum_order
                    .iter()
                    .filter(|k| {
                        k.strip_prefix(prefix)
                            .is_some_and(|rest| !rest.contains('.'))
                    })
                    .map(|k| Some(Lit::Str(self.enums[k].clone())))
                    .collect();
                values.retain(|(n, _)| n != "options");
                values.push(("options".into(), Given::List(titles)));
            }
        }
        let inlined = raw
            .iter()
            .find(|r| r.name == "defval")
            .and_then(|r| self.inline_default(r.value, scope));
        if let (Some(value), Some(r)) = (&inlined, raw.iter().find(|r| r.name == "defval")) {
            let literal = self.t.literal(value.clone());
            match r.holder {
                Ok(i) => self.t[call].list[i] = literal,
                Err(p) => self.t[p].b = Some(literal),
            }
        }
        let is_active = |values: &[(String, Given)]| {
            values
                .iter()
                .any(|(n, v)| n == "active" && *v == Given::One(Lit::Bool(true)))
        };
        self.sites.push(Site {
            function: function.to_string(),
            variable: cx.target.as_deref().map(str::to_string),
            default_type,
            active: active.map(|_| is_active(&values)),
            at: self.t[call].at,
            inlined,
            args: values,
        });
        Ok(())
    }

    /// `inlineDefval`: a default whose value does not depend on the chart is
    /// written into the call.
    fn inline_default(&self, id: Id, scope: ScopeId) -> Option<Lit> {
        if self.t[id].k == K::Literal {
            return None;
        }
        let f = self.fold(id, scope)?;
        (f.exact
            && matches!(
                f.ty,
                ConstType::Int | ConstType::Float | ConstType::Bool | ConstType::Str
            ))
        .then(|| f.finalized())
    }

    fn lookup(&self, scope: ScopeId, name: &str, seen: &RefCell<Vec<*const Value>>) -> Lookup {
        let Some(symbol) = self.resolve(scope, name) else {
            return Lookup::Missing;
        };
        let Symbol::Value(v) = symbol else {
            return Lookup::Unknown;
        };
        if !v.constant || v.input_derived.get() || seen.borrow().contains(&(v as *const Value)) {
            return Lookup::Unknown;
        }
        // `fold({type: "Identifier", name})`.
        let folded = if name == "na" || is_source(name) {
            None
        } else {
            self.constant(scope, name, false)
        };
        let ty = folded.and_then(|f| match f.ty {
            ConstType::Int => Some("int"),
            ConstType::Float => Some("float"),
            ConstType::Bool => Some("bool"),
            ConstType::Str => Some("string"),
            _ => None,
        });
        if let Some(ty) = ty {
            return Lookup::Known(q(ty, Qual::Const));
        }
        seen.borrow_mut().push(v as *const Value);
        let ty = infer(self.t, v.init, &|name| self.lookup(v.scope, name, seen));
        seen.borrow_mut().pop();
        ty.map_or(Lookup::Unknown, Lookup::Known)
    }

    fn type_of(&self, id: Id, scope: ScopeId) -> Option<Qualified> {
        let seen = RefCell::new(Vec::new());
        infer(self.t, id, &|name| self.lookup(scope, name, &seen))
    }

    fn check_types(
        &self,
        call: Id,
        function: &str,
        full: &str,
        raw: &[Raw],
        scope: ScopeId,
    ) -> Result<(), Fail> {
        let callee = self.t[call].a.expect("a callee");
        let call_at = at(self.t.leftmost_pos(callee));
        for r in raw {
            let id = r.value;
            let n = &self.t[id];
            let start = at(self.t.start_pos(id));
            let is_default = r.name == "defval";
            if function == "source" && is_default {
                if self.is_builtin_source(Some(id), scope) {
                    continue;
                }
                return other(format!("Invalid value for the \"defval\" parameter of the \"input.source\" function. Possible values: [open, high, low, close, hl2, hlc3, ohlc4, hlcc4].{call_at}"));
            }
            if function == "enum" {
                continue;
            }
            if is_default
                && self.t.ident_name(Some(id)) == Some("na")
                && self.resolve(scope, "na").is_none()
            {
                return other(match function {
                    "" => format!("Arguments of input function must be of constant type, or \"source\" builtin variables.{call_at}"),
                    "bool" => format!("Cannot call \"input.bool\" with argument \"defval\"=\"na\". An argument of \"simple na\" type was used but a \"const bool\"  is expected.{start}"),
                    _ => format!("The \"defval\" parameter of the \"{full}()\" function cannot accept a \"na\" argument.{start}"),
                });
            }
            if r.name == "options" && n.k == K::ArrayExpression {
                self.check_options(full, function, id, scope)?;
                continue;
            }
            let Some(expected) = expected_type(function, &r.name) else {
                continue;
            };
            let Some(ty) = self.type_of(id, scope) else {
                continue;
            };
            let runtime = matches!(ty.qual, Qual::Simple | Qual::Series);
            if function.is_empty() && is_default {
                // The bare `input()` takes a constant of any type.
                if !runtime {
                    continue;
                }
                if !ty.is("bool") && !ty.is("string") {
                    if self.is_builtin_source(Some(id), scope) || n.k == K::ConditionalExpression {
                        continue;
                    }
                    return other(format!("Arguments of input function must be of constant type, or \"source\" builtin variables.{call_at}"));
                }
            } else if !runtime && compatible(&ty, expected) {
                continue;
            }
            let literal = n.k == K::Literal;
            let text = if literal {
                lit_text(&n.lit)
            } else {
                describe(self.t, id, &ty)
            };
            return other(format!(
                "Cannot call \"{full}\" with argument \"{}\"=\"{text}\". An argument of \"{} {}\" type was used but a \"const {expected}\"  is expected.{start}",
                r.name,
                if literal { "literal" } else { ty.qual.name() },
                ty.ty,
            ));
        }
        Ok(())
    }

    fn check_options(
        &self,
        full: &str,
        function: &str,
        id: Id,
        scope: ScopeId,
    ) -> Result<(), Fail> {
        let expected = match function {
            "int" => "int",
            "float" => "float",
            "string" | "session" | "timeframe" => "string",
            _ => return Ok(()),
        };
        let elements = &self.t[id].list;
        let types: Vec<Option<Qualified>> =
            elements.iter().map(|e| self.type_of(*e, scope)).collect();
        let Some(types) = types.into_iter().collect::<Option<Vec<_>>>() else {
            return Ok(());
        };
        if types
            .iter()
            .all(|t| !matches!(t.qual, Qual::Simple | Qual::Series) && compatible(t, expected))
        {
            return Ok(());
        }
        let literal = |e: Id| self.t[e].k == K::Literal;
        let texts: Vec<String> = elements
            .iter()
            .zip(&types)
            .map(|(e, t)| {
                if literal(*e) {
                    lit_text(&self.t[*e].lit)
                } else {
                    describe(self.t, *e, t)
                }
            })
            .collect();
        let used: Vec<String> = elements
            .iter()
            .zip(&types)
            .map(|(e, t)| {
                format!(
                    "{} {}",
                    if literal(*e) {
                        "literal"
                    } else {
                        t.qual.name()
                    },
                    t.ty
                )
            })
            .collect();
        other(format!(
            "Cannot call \"{full}\" with argument \"options\"=\"{}\". An argument of \"[{}]\" type was used but a \"[const {expected}...]\"  is expected.{}",
            texts.join(","),
            used.join(", "),
            at(self.t.start_pos(id))
        ))
    }

    /// `E.b` for an enum member, also through a constant `?:`.
    fn enum_field(&self, id: Id, scope: ScopeId) -> Option<String> {
        let n = &self.t[id];
        if n.k == K::ConditionalExpression {
            let test = self.condition(n.a, scope)?;
            return self.enum_field(if test { n.b? } else { n.c? }, scope);
        }
        self.t.dotted(id)
    }

    fn check_default(
        &self,
        call: Id,
        function: &str,
        raw: &[Raw],
        values: &[(String, Given)],
        scope: ScopeId,
    ) -> Result<(), Fail> {
        let find = |name: &str| raw.iter().find(|r| r.name == name).map(|r| r.value);
        let default = find("defval");
        let options = find("options");
        let listed = options.filter(|o| self.t[*o].k == K::ArrayExpression);
        let start = at(default.and_then(|d| self.t.start_pos(d)));
        if function == "enum" {
            let mut nodes = vec![default];
            if let Some(o) = listed {
                nodes.extend(self.t[o].list.iter().map(|e| Some(*e)));
            }
            let fields: Vec<Option<String>> = nodes
                .into_iter()
                .map(|n| self.enum_field(n?, scope))
                .collect();
            let known: Option<Vec<String>> = fields
                .into_iter()
                .map(|f| f.filter(|f| self.enums.contains_key(f)))
                .collect();
            let Some(known) = known else { return Ok(()) };
            let owner = |f: &str| f[..f.rfind('.').unwrap_or(0)].to_string();
            if known.iter().any(|f| owner(f) != owner(&known[0])) {
                let callee = self.t[call].a.expect("a callee");
                return other(format!("All values passed to \"input.enum()\" as its \"defval\" or \"options\" must be fields of the same enum.{}", at(self.t.leftmost_pos(callee))));
            }
            if options.is_some() && !known[1..].contains(&known[0]) {
                // Coded CE10079: `stockPineParserMessage`.
                let message = format!(
                    "input's defval should be in options, but '{}' is not in [{}]",
                    known[0],
                    known[1..].join(", ")
                );
                let pos = default.and_then(|d| self.t.start_pos(d));
                return Err(Fail::Type(format!(
                    "{} (CE10079)",
                    super::located(&message, pos)
                )));
            }
            return Ok(());
        }
        let value = |name: &str| {
            values
                .iter()
                .find(|(n, _)| n == name)
                .map_or(&Given::Undefined, |(_, v)| v)
        };
        let number = |name: &str| match value(name) {
            Given::One(Lit::Num(v)) => Some(*v),
            _ => None,
        };
        if let (Some(d), true) = (number("defval"), matches!(function, "int" | "float")) {
            if number("minval").is_some_and(|m| d < m) || number("maxval").is_some_and(|m| d > m) {
                return other(format!(
                    "Input's \"defval\" value must be between \"minval\" and \"maxval\"{start}"
                ));
            }
        }
        if let (Given::List(list), Some(_), Given::One(d @ (Lit::Num(_) | Lit::Str(_)))) =
            (value("options"), listed, value("defval"))
        {
            let found = list.iter().flatten().any(|o| match (o, d) {
                (Lit::Num(a), Lit::Num(b)) => (a - b).abs() < 1e-10,
                (a, b) => a == b,
            });
            let same = list.iter().all(|o| {
                matches!(
                    (o, d),
                    (Some(Lit::Num(_)), Lit::Num(_)) | (Some(Lit::Str(_)), Lit::Str(_))
                )
            });
            if !found && same {
                let shown = match d {
                    Lit::Str(s) => format!("'{s}'"),
                    other => lit_text(other),
                };
                let texts: Vec<String> = list.iter().flatten().map(lit_text).collect();
                return other(format!(
                    "input's defval should be in options, but {shown} is not in [{}]{start}",
                    texts.join(", ")
                ));
            }
        }
        Ok(())
    }

    /// Input arguments see constants only: a loop counter or a parameter is
    /// undeclared there, a variable holding an input is not a constant
    /// (but in `active`).
    fn validate_arguments(&self, call: Id, scope: ScopeId, active: Option<Id>) -> Result<(), Fail> {
        let mut exempt = HashSet::new();
        if let Some(active) = active {
            walk(self.t, active, &mut exempt, &mut |_, _| {});
        }
        let mut names = Vec::new();
        let mut seen = HashSet::new();
        for a in &self.t[call].list {
            walk(self.t, *a, &mut seen, &mut |id, parent| {
                let n = &self.t[id];
                if n.k != K::Identifier {
                    return;
                }
                if let Some((p, key)) = parent {
                    let p = &self.t[p];
                    if (p.k == K::Property && key == "key")
                        || (p.k == K::MemberExpression && key == "property" && !p.computed)
                    {
                        return;
                    }
                }
                names.push(id);
            });
        }
        for id in names {
            let n = &self.t[id];
            match self.resolve(scope, &n.name) {
                Some(Symbol::Local) => {
                    return other(format!("Undeclared identifier \"{}\"{}", n.name, at(n.pos)))
                }
                Some(Symbol::Value(v)) if v.input_derived.get() && !exempt.contains(&id) => {
                    let callee = self.t[call].a.expect("a callee");
                    return other(format!("Arguments of input function must be of constant type, or \"source\" builtin variables.{}", at(self.t.leftmost_pos(callee))));
                }
                _ => {}
            }
        }
        Ok(())
    }
}

fn compatible(ty: &Qualified, expected: &str) -> bool {
    ty.is(expected) || expected == "float" && ty.is("int")
}

/// `Ate`: the settings of the first `indicator()`/`strategy()` written as a
/// statement or a declaration's first value.
fn settings(t: &Tree) -> Settings {
    fn find(t: &Tree, id: Id) -> Option<Id> {
        let n = &t[id];
        let call = match n.k {
            K::ExpressionStatement => n.a,
            K::VariableDeclaration => n.list.first().and_then(|d| t[*d].b),
            _ => None,
        };
        if let Some(call) = call {
            if t[call].k == K::CallExpression
                && matches!(t.ident_name(t[call].a), Some("indicator" | "strategy"))
            {
                return Some(call);
            }
        }
        t.all_children(id).into_iter().find_map(|(_, c)| find(t, c))
    }
    let Some(call) = find(t, t.root) else {
        return Settings::default();
    };
    let strategy = t.ident_name(t[call].a) == Some("strategy");
    let mut out: Vec<(String, Given)> = Vec::new();
    for a in &t[call].list {
        for p in &t[*a].list {
            let key = t.key(*p).to_string();
            let value = setting(t, t[*p].b.expect("a value"));
            match out.iter_mut().find(|(k, _)| *k == key) {
                Some(entry) => entry.1 = value,
                None => out.push((key, value)),
            }
        }
    }
    Settings {
        list: out,
        strategy,
    }
}

/// `m2`: a literal's value, a name's or a member's last name, a negative
/// number; anything else is not a setting's default.
fn setting(t: &Tree, id: Id) -> Given {
    let n = &t[id];
    match n.k {
        K::Literal => Given::One(n.lit.clone()),
        K::Identifier => Given::One(Lit::Str(n.name.clone())),
        K::MemberExpression => {
            let mut last = id;
            while t[last].k == K::MemberExpression {
                last = t[last].b.expect("a property");
            }
            match t.ident_name(Some(last)) {
                Some(name) => Given::One(Lit::Str(Rc::from(name))),
                None => Given::Undefined,
            }
        }
        K::UnaryExpression if &*n.name == "-" => match n.a.map(|a| &t[a]) {
            Some(x) if x.k == K::Literal => match &x.lit {
                Lit::Num(v) => Given::One(Lit::Num(-v)),
                _ => Given::Undefined,
            },
            _ => Given::Undefined,
        },
        K::ArrayExpression => Given::List(
            n.list
                .iter()
                .map(|e| match setting(t, *e) {
                    Given::One(l) => Some(l),
                    _ => None,
                })
                .collect(),
        ),
        _ => Given::Undefined,
    }
}

/// JavaScript's `String(value)` of a folded argument.
pub fn text(given: &Given) -> String {
    match given {
        Given::Undefined => "undefined".into(),
        Given::One(Lit::Num(n)) => js_number_to_string(*n),
        Given::One(l) => lit_text(l),
        Given::List(items) => items
            .iter()
            .map(|i| i.as_ref().map_or_else(String::new, lit_text))
            .collect::<Vec<_>>()
            .join(","),
    }
}

/// A literal as the run reads it.
pub fn value(literal: &Lit) -> pine_vm::Value {
    match literal {
        Lit::Null => pine_vm::Value::Null,
        Lit::Bool(b) => pine_vm::Value::Bool(*b),
        Lit::Num(n) => pine_vm::Value::Num(*n),
        Lit::Str(s) => pine_vm::Value::str(s),
    }
}
