// SPDX-License-Identifier: AGPL-3.0-only

//! The errors TradingView reports before it calculates a bar, in the parts of
//! a script the transpiler accepts as written (`web/src/pine-calls.ts`,
//! DESIGN.md §1.11.7), ported walk for walk: how many values a tuple has, the
//! arguments of the script's own and imported functions, methods, fields and the
//! history of a constant. The pass reads the linked tree, where the functions
//! of the imported libraries stand beside the script's own.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_syntax::ast::Pos;

use super::booleans::missing_overload;
use super::declaration;
use super::methods::is_builtin_method_name;
use super::overloads::{Overloads, VariantId};
use super::scopes::ScopeId;
use super::tree::{lit_text, Id, Lit, Tree, K};
use super::types::{annotation, describe, q, Qual, Qualified};
use super::{located, Fail};

/// How many values an expression gives: a tuple's types, or one value.
#[derive(Clone)]
enum Shape {
    One,
    Tuple(Vec<Option<Qualified>>),
}

/// `undefined`: nothing is known of it.
type Known = Option<Shape>;

type Checked<T = ()> = Result<T, Fail>;

/// `validatePineCalls`.
pub fn check(t: &mut Tree) -> Checked {
    let mut o = Overloads::new(t, true);
    o.declared();
    let mut enums = HashMap::new();
    for id in o.t[o.t.root].list.clone() {
        if o.t[id].k == K::VariableDeclaration && o.t[id].is_enum {
            let d = &o.t[o.t[id].list[0]];
            let name = o.t[d.a.expect("a name")].name.clone();
            let members = &o.t[d.b.expect("its members")].list;
            let members = members.iter().map(|p| o.t.key(*p).to_string()).collect();
            enums.insert(name, members);
        }
    }
    let mut called = HashSet::new();
    for id in super::nodes(o.t) {
        if o.t[id].k == K::CallExpression {
            let name = o.t[id].a.filter(|c| o.t[*c].k == K::Identifier);
            called.extend(name.map(|c| o.t[c].name.clone()));
        }
    }
    let mut c = Calls {
        o,
        enums,
        called,
        counters: HashSet::new(),
        written: Vec::new(),
        reading: Vec::new(),
        shapes: HashMap::new(),
        repeated: false,
        unlinked: false,
    };
    let scope = c.o.scopes.child(None);
    let body = c.o.t[c.o.t.root].list.clone();
    c.unlinked = body.iter().any(|id| c.o.t[*id].k == K::ImportDeclaration);
    for id in body {
        c.visit(Some(id), scope, true, None, false)?;
    }
    Ok(())
}

struct Calls<'t> {
    o: Overloads<'t>,
    enums: HashMap<Rc<str>, HashSet<String>>,
    /// The names something calls.
    called: HashSet<Rc<str>>,
    /// The variables of loops, by when they were set (`Scopes::stamped`).
    counters: HashSet<u32>,
    /// The linked names of the calls read so far, and how the script wrote them.
    written: Vec<(Rc<str>, Rc<str>)>,
    reading: Vec<VariantId>,
    /// What a function gives, by the types of its arguments.
    shapes: HashMap<(VariantId, String), Known>,
    /// A function came back to one being read: what is found then is not kept.
    repeated: bool,
    /// Read for its declaration alone, a script stands without its libraries: a
    /// method may be theirs.
    unlinked: bool,
}

fn fail<T>(message: impl AsRef<str>, at: Option<Pos>) -> Checked<T> {
    Err(Fail::Type(located(message.as_ref(), at)))
}

const UNKNOWN_NA: &str = "Value with NA type cannot be assigned to a variable that was defined without type keyword (CE10097)";

fn is_scalar(ty: &str) -> bool {
    matches!(ty, "int" | "float" | "bool" | "string" | "color")
}

fn is_collection(ty: &str) -> bool {
    ["array<", "matrix<", "map<"]
        .iter()
        .any(|k| ty.starts_with(k))
}

fn is_drawing(ty: &str) -> bool {
    matches!(
        ty,
        "line"
            | "label"
            | "box"
            | "table"
            | "polyline"
            | "linefill"
            | "chart.point"
            | "footprint"
            | "volume_row"
    )
}

/// The values a tuple of `ta.*` has.
fn tuple_of(name: &str) -> Option<usize> {
    Some(match name {
        "macd" | "bb" | "kc" | "dmi" => 3,
        "supertrend" => 2,
        _ => return None,
    })
}

/// A built-in's namespace wins over a value of the same name.
fn is_namespace(name: &str) -> bool {
    is_value_namespace(name)
        || matches!(
            name,
            "request"
                | "strategy"
                | "session"
                | "barstate"
                | "line"
                | "label"
                | "box"
                | "table"
                | "polyline"
                | "linefill"
                | "chart"
                | "log"
                | "runtime"
                | "footprint"
                | "volume_row"
        )
}

fn is_value_namespace(name: &str) -> bool {
    matches!(
        name,
        "ta" | "math"
            | "str"
            | "color"
            | "array"
            | "matrix"
            | "map"
            | "ticker"
            | "timeframe"
            | "input"
            | "syminfo"
    )
}

fn is_constant_namespace(name: &str) -> bool {
    matches!(
        name,
        "shape"
            | "location"
            | "size"
            | "position"
            | "text"
            | "xloc"
            | "yloc"
            | "extend"
            | "display"
            | "format"
            | "currency"
            | "dayofweek"
            | "order"
            | "scale"
            | "adjustment"
            | "barmerge"
            | "font"
            | "hline"
            | "plot"
    )
}

fn is_constant_member(owner: &str, name: &str) -> bool {
    match owner {
        "math" => matches!(name, "pi" | "e" | "phi" | "rphi"),
        "strategy" => matches!(
            name,
            "long" | "short" | "fixed" | "cash" | "percent_of_equity"
        ),
        "alert" => matches!(
            name,
            "freq_all" | "freq_once_per_bar" | "freq_once_per_bar_close"
        ),
        "session" => matches!(name, "regular" | "extended"),
        _ => false,
    }
}

fn joined(shapes: Vec<Known>) -> Known {
    let shapes: Vec<Shape> = shapes.into_iter().collect::<Option<_>>()?;
    let mut size = None;
    let mut one = false;
    for s in &shapes {
        match s {
            Shape::One => one = true,
            Shape::Tuple(t) if size.is_some_and(|n| n != t.len()) => return None,
            Shape::Tuple(t) => size = Some(t.len()),
        }
    }
    match (size, one) {
        (Some(_), true) => None,
        _ => shapes.into_iter().next(),
    }
}

impl Calls<'_> {
    fn locate(&self, id: Id) -> Option<Pos> {
        self.o.t.start_pos(id)
    }

    /// A linked function has its library's path in its name; the script wrote
    /// `alias.name`.
    fn spelled(&self, value: Id, ty: &Qualified) -> String {
        let mut text = describe(self.o.t, value, ty);
        for (linked, name) in &self.written {
            text = text.replace(&format!("\"{linked}\""), &format!("\"{name}\""));
        }
        text
    }

    fn bad_argument<T>(
        &self,
        call: &str,
        name: &str,
        value: Id,
        actual: &Qualified,
        expected: &str,
        code: &str,
    ) -> Checked<T> {
        let n = &self.o.t[value];
        let literal = n.k == K::Literal && actual.qual == Qual::Const;
        let qualifier = if literal {
            "literal"
        } else {
            actual.qual.name()
        };
        let mut text = self.spelled(value, actual);
        if text.is_empty() && n.k == K::Literal && n.lit != Lit::Null {
            text = lit_text(&n.lit);
        }
        fail(
            format!(
                "Cannot call \"{call}\" with argument \"{name}\"=\"{text}\". An argument of \"{qualifier} {}\" type was used but a \"{expected}\" is expected.{code}",
                actual.ty
            ),
            self.locate(value),
        )
    }

    fn methods(&self, name: &str) -> Vec<VariantId> {
        let list = self.o.by_name.get(name).into_iter().flatten().copied();
        list.filter(|v| self.o.variants[*v].is_method).collect()
    }

    fn user_function(&self, call: Id) -> Option<VariantId> {
        let callee = self.o.t[call].a?;
        let c = &self.o.t[callee];
        let list = match c.k {
            K::Identifier => self.o.by_name.get(&*c.name)?.clone(),
            K::MemberExpression if !c.computed => self.methods(self.o.t.ident_name(c.b)?),
            _ => return None,
        };
        match list.as_slice() {
            [one] => Some(*one),
            _ => None,
        }
    }

    /// No branch, or `na`.
    fn empty(&self, id: Option<Id>) -> bool {
        id.is_none_or(|id| {
            let n = &self.o.t[id];
            n.k == K::Literal && n.lit == Lit::Null || n.k == K::Identifier && &*n.name == "na"
        })
    }

    /// The shapes of the branches of an `if` or `switch` that gives a value;
    /// `None` of anything else.
    fn branches(&mut self, id: Id, scope: ScopeId) -> Option<Vec<Known>> {
        let n = &self.o.t[id];
        match n.k {
            K::ConditionalExpression if n.needs_iife => {
                let (then, other, extra) = (n.stmts.clone(), n.stmts2.clone(), n.extra);
                let mut out = vec![self.last(&then, scope)];
                if extra.is_some() {
                    out.push(self.shape(extra, scope));
                } else if !other.is_empty() {
                    out.push(self.last(&other, scope));
                }
                Some(out)
            }
            K::ConditionalExpression => {
                let (then, other) = (n.b, n.c);
                let mut out = vec![self.shape(then, scope)];
                if !self.empty(other) {
                    out.push(self.shape(other, scope));
                }
                Some(out)
            }
            K::SwitchExpression => {
                let mut out = Vec::new();
                for c in n.list.clone() {
                    let value = self.o.t[c].b;
                    if self.empty(value) {
                        continue;
                    }
                    let statements = self.o.t[c].stmts.clone();
                    out.push(match statements.is_empty() {
                        true => self.shape(value, scope),
                        false => self.last(&statements, scope),
                    });
                }
                Some(out)
            }
            K::IfStatement => {
                let mut out = Vec::new();
                for b in [n.b, n.c].into_iter().flatten() {
                    out.push(match self.o.t[b].k {
                        K::BlockStatement => {
                            let body = self.o.t[b].list.clone();
                            self.last(&body, scope)
                        }
                        _ => self.shape(Some(b), scope),
                    });
                }
                Some(out)
            }
            _ => None,
        }
    }

    fn last(&mut self, statements: &[Id], scope: ScopeId) -> Known {
        let local = self.o.scopes.child(Some(scope));
        for s in statements {
            if self.o.t[*s].k == K::VariableDeclaration && !self.o.t[*s].is_enum {
                for d in self.o.t[*s].list.clone() {
                    self.o.bind_variable(d, local);
                }
            }
        }
        let tail = *statements.last()?;
        let n = &self.o.t[tail];
        match n.k {
            K::ReturnStatement | K::ExpressionStatement => {
                let value = n.a;
                self.shape(value, local)
            }
            K::VariableDeclaration => {
                let id = self.o.t[*n.list.last()?].a?;
                (self.o.t[id].k == K::Identifier).then_some(Shape::One)
            }
            K::IfStatement => joined(self.branches(tail, local)?),
            _ => None,
        }
    }

    fn shape(&mut self, id: Option<Id>, scope: ScopeId) -> Known {
        let id = id?;
        let n = &self.o.t[id];
        match n.k {
            K::ArrayExpression => {
                let items = n.list.clone();
                let types = items.into_iter();
                let types = types.map(|i| self.o.value_type(Some(i), scope)).collect();
                Some(Shape::Tuple(types))
            }
            // The parser's own variable for the value of a loop has no place in
            // the source.
            K::Identifier => n.pos.map(|_| Shape::One),
            K::Literal | K::MemberExpression | K::BinaryExpression | K::UnaryExpression => {
                Some(Shape::One)
            }
            K::ConditionalExpression | K::SwitchExpression => joined(self.branches(id, scope)?),
            K::CallExpression => self.call_shape(id, scope),
            _ => None,
        }
    }

    fn call_shape(&mut self, id: Id, scope: ScopeId) -> Known {
        if let Some(v) = self.user_function(id) {
            let node = &self.o.t[self.o.variants[v].node];
            let own = node.a.and_then(|a| self.o.t[a].return_type.as_ref());
            if node.return_type.is_some() || own.is_some() {
                return Some(Shape::One);
            }
            if self.reading.contains(&v) {
                self.repeated = true;
                return None;
            }
            let body = node.b.expect("a body");
            let args = self.o.call_args(id);
            let (local, key) = self.o.call_frame(v, &args, scope)?;
            if let Some(known) = self.shapes.get(&(v, key.clone())) {
                return known.clone();
            }
            self.reading.push(v);
            let outer = std::mem::replace(&mut self.repeated, false);
            let statements = self.o.t[body].list.clone();
            let shape = self.last(&statements, local);
            self.reading.pop();
            if !self.repeated {
                self.shapes.insert((v, key), shape.clone());
            }
            self.repeated |= outer;
            return shape;
        }
        let (owner, name) = self.o.t.member_names(self.o.t[id].a?)?;
        if self.o.scopes.has(scope, owner) {
            return None;
        }
        let floats = |n: usize| Some(Shape::Tuple(vec![Some(q("float", Qual::Series)); n]));
        match (owner, name) {
            ("request", "security" | "security_lower_tf") => {
                let value = self.argument(id, 2, "expression");
                self.shape(value, scope)
            }
            ("ta", "vwap") => match self.argument(id, 2, "stdev_mult") {
                Some(_) => floats(3),
                None => Some(Shape::One),
            },
            ("ta", name) if tuple_of(name).is_some() => floats(tuple_of(name).expect("its size")),
            _ => is_value_namespace(owner).then_some(Shape::One),
        }
    }

    fn argument(&self, call: Id, index: usize, name: &str) -> Option<Id> {
        let t = &self.o.t;
        let args = &t[call].list;
        if let Some(a) = args.get(index).filter(|a| t[**a].k != K::ObjectExpression) {
            return Some(*a);
        }
        let named = t.named(args)?;
        let p = t[named].list.iter().find(|p| t.key(**p) == name)?;
        t[*p].b
    }

    fn listed(&self, types: &[Option<Qualified>], elements: Option<&[Id]>) -> String {
        let one = |(i, ty): (usize, &Option<Qualified>)| match ty {
            Some(ty) => {
                let element = elements.and_then(|e| e.get(i));
                let literal = element.is_some_and(|e| self.o.t[*e].k == K::Literal);
                match literal && ty.qual == Qual::Const {
                    true => format!("literal {}", ty.ty),
                    false => ty.text(),
                }
            }
            None => "series float".into(),
        };
        let all: Vec<String> = types.iter().enumerate().map(one).collect();
        format!("[{}]", all.join(", "))
    }

    fn tuple_declaration(&mut self, d: Id, scope: ScopeId) -> Checked {
        let (id, init) = (self.o.t[d].a.expect("a pattern"), self.o.t[d].b);
        if let Some(init) = init {
            if let Some(parts) = self.branches(init, scope) {
                self.branch_sizes(init, &parts)?;
            }
        }
        let right = self.shape(init, scope);
        if let (Some(init), Some(Shape::Tuple(_))) = (init, &right) {
            self.lost_elements(id, init)?;
        }
        let at = self.o.t[id].pos;
        let left = self.o.t[id].list.len();
        match right {
            Some(Shape::One) => fail(
                "Cannot assign a variable to a tuple. The right side must be a function call or structure (\"if\", \"switch\", \"for\", \"while\") returning a tuple with the same number of elements. (CE10172)",
                at,
            ),
            Some(Shape::Tuple(right)) if right.len() != left => fail(
                format!(
                    "Syntax error: The quantities of tuple elements on each side of the assignment operator do not match. The right side has {} but the left side has {left}. (CE10239)",
                    right.len()
                ),
                at,
            ),
            _ => Ok(()),
        }
    }

    fn branch_sizes(&self, init: Id, parts: &[Known]) -> Checked {
        let sizes: HashSet<usize> = parts
            .iter()
            .flatten()
            .map(|p| match p {
                Shape::One => 1,
                Shape::Tuple(t) => t.len(),
            })
            .collect();
        if sizes.len() < 2 {
            return Ok(());
        }
        let t = &self.o.t;
        let elements = |b: Option<Id>| {
            let b = b.filter(|b| t[*b].k == K::ArrayExpression);
            b.map(|b| t[b].list.as_slice())
        };
        let n = &t[init];
        let lists: Vec<Option<&[Id]>> = match n.k {
            K::ConditionalExpression => vec![elements(n.b), elements(n.c)],
            _ => n.list.iter().map(|c| elements(t[*c].b)).collect(),
        };
        let mut listed = Vec::new();
        for (i, p) in parts.iter().enumerate() {
            if let Some(Shape::Tuple(types)) = p {
                if types.iter().all(Option::is_some) {
                    listed.push(self.listed(types, lists.get(i).copied().flatten()));
                }
            }
        }
        let types = match listed.len() == parts.len() {
            true => format!(" ({})", listed.join("; ")),
            false => String::new(),
        };
        fail(
            format!("Return type of one of the \"if\" or \"switch\" blocks is not compatible with return type of other block(s){types} (CE10235)"),
            n.start,
        )
    }

    fn user_call(&mut self, id: Id, scope: ScopeId) -> Checked {
        let t = &self.o.t;
        let callee = t[id].a.expect("a callee");
        if t[callee].k != K::Identifier {
            return Ok(());
        }
        let name = t[callee].name.clone();
        let Some([v]) = self.o.by_name.get(&*name).map(Vec::as_slice) else {
            return Ok(());
        };
        let v = *v;
        let alias = t[id].written.clone().unwrap_or(name);
        let start = self.locate(callee);
        let args = t[id].list.clone();
        let named: Vec<Id> = t.named(&args).map_or(Vec::new(), |o| t[o].list.clone());
        let objects = args.iter().copied();
        let positional: Vec<Id> = objects.filter(|a| t[*a].k != K::ObjectExpression).collect();
        let params = self.o.variants[v].params.clone();
        let count = positional.len() + named.len();
        if count > params.len() {
            let first = positional
                .first()
                .copied()
                .or_else(|| named.first().and_then(|p| t[*p].b));
            return fail(
                format!(
                    "Too many arguments passed into the \"{alias}()\" function call. Passed {count} arguments but expected {}. (CE10115)",
                    params.len()
                ),
                first.and_then(|a| self.locate(a)).or(start),
            );
        }
        for p in &named {
            let key = t.key(*p);
            if !params.iter().any(|x| &*x.name == key) {
                let at = t[t[*p].a.expect("a key")].pos;
                return fail(
                    format!("The \"{alias}\" function does not have an argument with the name \"{key}\" (CE10120)"),
                    at.or(start),
                );
            }
        }
        let given: Vec<Option<Id>> = params
            .iter()
            .enumerate()
            .map(|(i, x)| {
                let name = || named.iter().find(|p| t.key(**p) == &*x.name);
                let value = positional.get(i).copied();
                value.or_else(|| name().and_then(|p| t[*p].b))
            })
            .collect();
        for (p, value) in params.iter().zip(&given) {
            if !p.optional && value.is_none() {
                return fail(
                    format!(
                        "No value assigned to the \"{}\" parameter in {alias}() (CE10165)",
                        p.name
                    ),
                    t[id].dot.or(start),
                );
            }
        }
        for (p, value) in params.iter().zip(given) {
            let Some(value) = value else { continue };
            if let Some(Shape::Tuple(_)) = self.shape(Some(value), scope) {
                return fail(
                    format!("The \"{}\" parameter of the \"{alias}()\" function cannot accept a tuple as an argument. Pass a single argument to this parameter. (CE10066)", p.name),
                    start,
                );
            }
            let actual = self.o.value_type(Some(value), scope);
            let (Some(ty), Some(actual)) = (&p.ty, actual) else {
                continue;
            };
            if !is_scalar(ty) || !is_scalar(&actual.ty) {
                continue;
            }
            if actual.is(ty) || actual.is("int") && ty == "float" {
                continue;
            }
            let expected = format!("{} {ty}", p.qual.unwrap_or(Qual::Series).name());
            self.bad_argument(&alias, &p.name, value, &actual, &expected, " (CE10123)")?;
        }
        Ok(())
    }

    /// A method of a value: the built-in ones belong to collections and
    /// drawings, the script's own to the type of their first parameter.
    fn method(&mut self, id: Id, scope: ScopeId) -> Checked {
        let t = &self.o.t;
        let callee = t[id].a.expect("a callee");
        let c = &t[callee];
        if c.k != K::MemberExpression || c.computed || self.unlinked {
            return Ok(());
        }
        let (object, dot) = (c.a.expect("an object"), c.dot);
        let name = t.ident_name(c.b).unwrap_or("").to_string();
        let variable = t.ident_name(Some(object)).map(str::to_string);
        if variable.as_deref().is_some_and(is_namespace) {
            return Ok(());
        }
        let Some(ty) = self.o.value_type(Some(object), scope) else {
            return Ok(());
        };
        if ty.is("na") {
            return Ok(());
        }
        let own = self.methods(&name);
        let takes = own.iter().any(|v| {
            let first = self.o.variants[*v].params.first();
            first
                .and_then(|p| p.ty.as_ref())
                .is_none_or(|first| *first == ty.ty)
        });
        if takes {
            return Ok(());
        }
        let at = dot.or_else(|| self.locate(id));
        let missing = |receiver: &str| {
            fail(
                format!("Could not find method or method reference '{receiver}.{name}' (CE10271)"),
                at,
            )
        };
        if is_scalar(&ty.ty) {
            return missing(match &variable {
                Some(v) => v,
                None if ty.is("int") => "integer",
                None => &ty.ty,
            });
        }
        let unknown = match self.o.fields.contains_key(&*ty.ty) {
            true => name != "copy" && own.is_empty(),
            false => {
                (is_collection(&ty.ty) || is_drawing(&ty.ty))
                    && own.is_empty()
                    && !is_builtin_method_name(&name)
            }
        };
        if unknown {
            return missing(variable.as_deref().unwrap_or(&ty.ty));
        }
        Ok(())
    }

    fn constant(&self, id: Id, scope: ScopeId) -> bool {
        let n = &self.o.t[id];
        if n.k == K::Literal {
            return n.lit != Lit::Null;
        }
        let Some((owner, name)) = self.o.t.member_names(id) else {
            return false;
        };
        if self.o.scopes.has(scope, owner) {
            return false;
        }
        if self.enums.contains_key(owner) {
            return true;
        }
        match owner {
            "color" => true,
            "line" | "label" | "box" => name.starts_with("style_"),
            _ => is_constant_namespace(owner) || is_constant_member(owner, name),
        }
    }

    /// The variables of a loop have a value for each turn, not for each bar.
    fn count(&mut self, header: Id, scope: ScopeId) {
        let t = &self.o.t;
        let target = t[t[header].list[0]].a.expect("a name");
        let names = match t[target].k {
            K::ArrayPattern => t[target].list.clone(),
            _ => vec![target],
        };
        for n in names {
            if let Some((at, Some(_))) = self.o.scopes.stamped(scope, &t[n].name) {
                self.counters.insert(at);
            }
        }
    }

    fn member(&mut self, id: Id, scope: ScopeId, callee: bool) -> Checked {
        let t = &self.o.t;
        let object = t[id].a.expect("an object");
        if t[id].computed {
            if t[object].k == K::Identifier {
                let name = &t[object].name;
                let set = self.o.scopes.stamped(scope, name);
                if set.is_some_and(|(at, _)| self.counters.contains(&at)) {
                    return fail(
                        format!("Variable \"{name}\" doesn't have history values. (CE10070)"),
                        self.locate(object),
                    );
                }
            }
            if self.constant(object, scope) {
                return fail(
                    "The history-referencing operator can not be used on literals or built-in constants. (CE10167)",
                    t[object].group.or_else(|| self.locate(object)),
                );
            }
            // The field of an object with a name: `(object[1]).field` reads the
            // past. A field of a call's result, `chart.point.now(close).price[1]`,
            // has a history of its own.
            let mut root = object;
            while t[root].k == K::MemberExpression && !t[root].computed {
                root = t[root].a.expect("an object");
            }
            if root == object
                || t[root].k != K::Identifier
                || !self.o.scopes.has(scope, &t[root].name)
            {
                return Ok(());
            }
            let (owner, group) = (t[object].a, t[object].group);
            let owner = self.o.value_type(owner, scope);
            let field =
                owner.is_some_and(|o| o.is("chart.point") || self.o.fields.contains_key(&*o.ty));
            if field {
                return fail(
                    "Cannot use the history-referencing operator on fields of user-defined types. Reference the history of the object first by enclosing it in parentheses, and then request the field, e.g. \"(object[1]).field\" instead of \"object.field[1]\". (CE10290)",
                    group.or_else(|| self.locate(id)),
                );
            }
            return Ok(());
        }
        if callee {
            return Ok(());
        }
        let name = t.ident_name(t[id].b).unwrap_or("").to_string();
        let variable = t.ident_name(Some(object));
        let members = variable
            .filter(|v| !self.o.scopes.has(scope, v))
            .and_then(|v| self.enums.get(v));
        let known = match members {
            Some(members) => members.contains(&name),
            None => {
                let Some(ty) = self.o.value_type(Some(object), scope) else {
                    return Ok(());
                };
                match self.o.fields.get(&*ty.ty) {
                    _ if ty.is("chart.point") => matches!(&*name, "time" | "index" | "price"),
                    Some(fields) => fields.contains_key(&name),
                    None => return Ok(()),
                }
            }
        };
        match known {
            true => Ok(()),
            false => fail(
                format!("Object has no field {name} (CE10198)"),
                self.locate(id),
            ),
        }
    }

    fn is_na(&self, id: Id) -> bool {
        let n = &self.o.t[id];
        n.k == K::Identifier && &*n.name == "na"
    }

    /// `[a, b] = switch …`, `[a, b] = request.*(…, [na, close])`: a name that every
    /// tuple written out gives na.
    fn lost_elements(&self, names: Id, init: Id) -> Checked {
        let t = &self.o.t;
        let n = &t[init];
        let lists: Vec<Option<Id>> = match n.k {
            K::SwitchExpression => n.list.iter().map(|c| t[*c].b).collect(),
            K::CallExpression => {
                let owner = n.a.and_then(|c| t[c].a);
                match t.ident_name(owner) == Some("request") {
                    true => vec![self.argument(init, 2, "expression")],
                    false => return Ok(()),
                }
            }
            _ => return Ok(()),
        };
        let tuple = |l: &Option<Id>| l.filter(|l| t[*l].k == K::ArrayExpression);
        let lists: Option<Vec<Id>> = lists.iter().map(tuple).collect();
        let Some(lists) = lists.filter(|l| !l.is_empty()) else {
            return Ok(());
        };
        for (i, name) in t[names].list.iter().enumerate() {
            let lost = |l: &Id| t[*l].list.get(i).is_some_and(|e| self.is_na(*e));
            if lists.iter().all(lost) {
                return fail(UNKNOWN_NA, t[*name].pos.or(t[names].pos));
            }
        }
        Ok(())
    }

    /// A drawing's or a collection's function called without the one it works on,
    /// or with another value first: `label.get_y()` stays the namespace's function
    /// where a variable is named `label`.
    fn owner_call(&mut self, id: Id, scope: ScopeId) -> Checked {
        let Some((owner, name)) = self.o.t[id].a.and_then(|c| self.o.t.member_names(c)) else {
            return Ok(());
        };
        let drawn = matches!(
            owner,
            "line" | "label" | "box" | "table" | "linefill" | "polyline"
        );
        let held = matches!(owner, "array" | "matrix" | "map");
        if !drawn && !held || name == "from" || name == "new" || name.starts_with("new_") {
            return Ok(());
        }
        let works = match drawn {
            true => {
                ["get_", "set_", "cell_set_"]
                    .iter()
                    .any(|p| name.starts_with(p))
                    || matches!(name, "delete" | "copy" | "cell" | "clear" | "merge_cells")
            }
            false => is_builtin_method_name(name),
        };
        if !works {
            return Ok(());
        }
        let call = format!("{owner}.{name}");
        let expected = match drawn {
            true => format!("series {owner}"),
            false => format!("{owner}<any>"),
        };
        let value = self.argument(id, 0, "id");
        let Some(value) = value.or_else(|| self.argument(id, 0, "id1")) else {
            return fail(
                format!("No value assigned to the \"id\" parameter in {call}() (CE10165)"),
                self.locate(id),
            );
        };
        match self.o.value_type(Some(value), scope) {
            Some(actual) if is_scalar(&actual.ty) => {
                self.bad_argument(&call, "id", value, &actual, &expected, " (CE10123)")
            }
            _ => Ok(()),
        }
    }

    /// What the branches of an `if` or a `switch` end with, if each ends with an
    /// expression.
    fn ends(&self, id: Id) -> Option<Vec<Id>> {
        let n = &self.o.t[id];
        let all = |list: Vec<Option<Id>>| -> Option<Vec<Id>> {
            let found: Option<Vec<Vec<Id>>> = list
                .into_iter()
                .map(|e| e.and_then(|e| self.ends(e)))
                .collect();
            found.map(|f| f.concat())
        };
        match n.k {
            K::ReturnStatement | K::ExpressionStatement => self.ends(n.a?),
            K::BlockStatement => self.ends(*n.list.last()?),
            K::IfStatement => all([n.b, n.c].into_iter().filter(Option::is_some).collect()),
            K::SwitchExpression => {
                let arm = |c: &Id| self.o.t[*c].stmts.last().copied().or(self.o.t[*c].b);
                all(n.list.iter().map(arm).collect())
            }
            K::ConditionalExpression if n.needs_iife => {
                let last = n.extra.or_else(|| n.stmts2.last().copied());
                let list = [n.stmts.last().copied(), last];
                all(list.into_iter().filter(Option::is_some).collect())
            }
            K::ConditionalExpression if n.if_block => {
                let null = |e: &Id| {
                    let e = &self.o.t[*e];
                    e.k == K::Literal && e.lit == Lit::Null
                };
                let list = [n.b, n.c.filter(|c| !null(c))];
                all(list.into_iter().filter(Option::is_some).collect())
            }
            K::Identifier
            | K::ArrayExpression
            | K::Literal
            | K::BinaryExpression
            | K::CallExpression
            | K::MemberExpression
            | K::UnaryExpression
            | K::ConditionalExpression => Some(vec![id]),
            _ => None,
        }
    }

    /// A function gives no na, alone or in a tuple: its type would be unknown. One
    /// without types for its parameters is only read where it is called.
    fn missing_value(&self, id: Id, scope: ScopeId) -> Checked {
        let t = &self.o.t;
        let n = &t[id];
        let Some(tail) = n.b.and_then(|b| t[b].list.last().copied()) else {
            return Ok(());
        };
        let value = match t[tail].k {
            K::ReturnStatement | K::ExpressionStatement => t[tail].a,
            _ => Some(tail),
        };
        let Some(value) = value else { return Ok(()) };
        let name = t.ident_name(n.a).unwrap_or("");
        let untyped = n.list.iter().any(|p| {
            let own = match t[*p].k {
                K::AssignmentPattern => t[*p].a.expect("a name"),
                _ => *p,
            };
            annotation(t[own].var_type.as_deref()).0.is_none()
        });
        if untyped && !self.called.contains(name) {
            return Ok(());
        }
        let lost = |id: Id| self.is_na(id) && !self.o.scopes.has(scope, "na");
        let v = &t[value];
        if v.k == K::ArrayExpression && v.list.iter().any(|e| lost(*e)) {
            let at = v.pos.or(t[tail].start);
            return fail(UNKNOWN_NA, at.or_else(|| self.locate(value)));
        }
        let none = format!("The \"{name}()\" function cannot return \"na\". (CE10096)");
        if lost(value) {
            return fail(none, self.locate(value));
        }
        // The last block: every branch gives na, alone or in one place of its tuples.
        let found = self.ends(value).unwrap_or_default();
        let Some(first) = found.first() else {
            return Ok(());
        };
        let start = v.start.or(t[tail].start);
        let start = start.or_else(|| self.locate(value));
        if found.iter().all(|e| lost(*e)) {
            return fail(none, start);
        }
        let tuples = found.iter().all(|e| t[*e].k == K::ArrayExpression);
        let same = |i: usize| {
            found
                .iter()
                .all(|e| t[*e].list.get(i).is_some_and(|x| lost(*x)))
        };
        if tuples && (0..t[*first].list.len()).any(same) {
            return fail(UNKNOWN_NA, start);
        }
        Ok(())
    }

    fn declaration(&self, id: Id, scope: ScopeId) -> Checked {
        let t = &self.o.t;
        let Some(name) = t.ident_name(t[id].a) else {
            return Ok(());
        };
        let Some(parameters) = declaration::parameters(name) else {
            return Ok(());
        };
        if self.o.scopes.has(scope, name) || self.o.by_name.contains_key(name) {
            return Ok(());
        }
        let Some(named) = t.named(&t[id].list) else {
            return Ok(());
        };
        for p in &t[named].list {
            let key = t.key(*p);
            if !parameters.contains(&key) && key != "calc_on_every_history_tick" {
                let at = t[t[*p].a.expect("a key")].pos;
                return fail(
                    format!("The \"{name}\" function does not have an argument with the name \"{key}\" (CE10120)"),
                    at.or_else(|| self.locate(id)),
                );
            }
        }
        Ok(())
    }

    fn builtin_call(&mut self, id: Id, scope: ScopeId) -> Checked {
        let t = &self.o.t;
        // `na`, `nz`, `fixnan`, `plot`: no member.
        let Some(name) = t.ident_name(t[id].a).map(str::to_string) else {
            return Ok(());
        };
        if self.o.by_name.contains_key(&name) || self.o.scopes.has(scope, &name) {
            return Ok(());
        }
        if let Some((parameter, expected)) = missing_overload(&name) {
            let value = self.argument(id, 0, parameter);
            let actual = self.o.value_type(value, scope);
            if let (Some(value), Some(actual)) = (value, actual) {
                if actual.is("bool") {
                    // A bool that reaches here came through a function or a
                    // tuple, which gives a series.
                    let actual = actual.with(Qual::Series);
                    return self.bad_argument(&name, parameter, value, &actual, expected, "");
                }
                if actual.is("string") && name == "nz" {
                    let code = " (CE10123)";
                    return self.bad_argument(&name, parameter, value, &actual, expected, code);
                }
            }
        }
        if name == "plot" {
            let value = self.argument(id, 0, "series");
            if let (Some(value), Some(Shape::Tuple(given))) = (value, self.shape(value, scope)) {
                let types = self.listed(&given, None);
                let tuple = q("tuple", Qual::Series);
                let mut text = self.spelled(value, &tuple);
                text = text.replacen("(series tuple)", &format!("({types})"), 1);
                return fail(
                    format!("Cannot call \"plot\" with argument \"series\"=\"{text}\". An argument of \"{types}\" type was used but a \"series float\" is expected. (CE10123)"),
                    self.locate(value),
                );
            }
        }
        Ok(())
    }

    fn all(&mut self, list: &[Id], scope: ScopeId, checked: bool) -> Checked {
        for id in list {
            self.visit(Some(*id), scope, checked, None, false)?;
        }
        Ok(())
    }

    fn inner(&mut self, list: &[Id], scope: ScopeId, checked: bool) -> Checked {
        let local = self.o.scopes.child(Some(scope));
        self.all(list, local, checked)
    }

    /// `position`: where the statement starts, if the parser has recorded it.
    fn visit(
        &mut self,
        id: Option<Id>,
        scope: ScopeId,
        checked: bool,
        position: Option<Pos>,
        callee: bool,
    ) -> Checked {
        let Some(id) = id else { return Ok(()) };
        let n = &self.o.t[id];
        let position = n.start.or(position);
        match n.k {
            K::FunctionDeclaration => return self.function(id, scope, checked, position),
            K::TypeDefinition => {
                if !checked || n.library {
                    return Ok(());
                }
                for f in &n.list {
                    let default = self.o.t[*f].a;
                    let Some(name) = self.o.t.ident_name(default) else {
                        continue;
                    };
                    if self.o.scopes.has(scope, name) {
                        return fail(
                            format!("Cannot use \"{name}\" as the default value of a type's field. The default value cannot be a function, variable or calculation. (CE10132)"),
                            default.and_then(|d| self.locate(d)),
                        );
                    }
                }
                return Ok(());
            }
            K::BlockStatement => {
                let (body, sequence) = (n.list.clone(), n.sequence);
                return match sequence {
                    true => self.all(&body, scope, checked),
                    false => self.inner(&body, scope, checked),
                };
            }
            K::ForStatement => {
                let parts = [n.a, n.b, n.c, n.d];
                let for_in = n.for_in;
                let local = self.o.scopes.child(Some(scope));
                if for_in {
                    let header = parts[0].expect("a header");
                    let iterable = self.o.t[self.o.t[header].list[0]].b;
                    self.visit(iterable, scope, checked, position, false)?;
                    self.o.bind_elements(id, local);
                    self.count(header, local);
                    return self.visit(parts[3], local, checked, position, false);
                }
                self.visit(parts[0], local, checked, position, false)?;
                self.count(parts[0].expect("a header"), local);
                for part in &parts[1..] {
                    self.visit(*part, local, checked, position, false)?;
                }
                return Ok(());
            }
            K::VariableDeclaration => {
                if n.is_enum {
                    return Ok(());
                }
                let at = n.at;
                for d in n.list.clone() {
                    self.declarator(d, scope, checked, position, at)?;
                }
                return Ok(());
            }
            K::AssignmentExpression => {
                let (left, right, loop_result) = (n.a.expect("a target"), n.b, n.loop_result);
                self.visit(right, scope, checked, position, false)?;
                let name = self.o.t.ident_name(Some(left)).map(str::to_string);
                let Some(name) = name else {
                    return self.visit(Some(left), scope, checked, position, false);
                };
                if checked && !loop_result {
                    if let Some(Shape::Tuple(_)) = self.shape(right, scope) {
                        if let Some(Some(ty)) = self.o.scopes.get(scope, &name) {
                            return fail(
                                format!("Cannot assign a value of the \"tuple\" type to the \"{name}\" variable. The variable is declared with the \"{}\" type. (CE10173)", ty.ty),
                                position,
                            );
                        }
                    }
                }
                return Ok(());
            }
            K::ConditionalExpression => {
                let (test, then, other) = (n.a, n.b, n.c);
                let (stmts, stmts2, extra) = (n.stmts.clone(), n.stmts2.clone(), n.extra);
                let iife = n.needs_iife;
                self.visit(test, scope, checked, position, false)?;
                if !iife {
                    self.visit(then, scope, checked, position, false)?;
                    return self.visit(other, scope, checked, position, false);
                }
                self.inner(&stmts, scope, checked)?;
                return match extra {
                    Some(_) => self.visit(extra, scope, checked, position, false),
                    None => self.inner(&stmts2, scope, checked),
                };
            }
            K::SwitchExpression => {
                let (discriminant, cases) = (n.a, n.list.clone());
                self.visit(discriminant, scope, checked, position, false)?;
                for c in cases {
                    let c = &self.o.t[c];
                    let (test, value, statements) = (c.a, c.b, c.stmts.clone());
                    self.visit(test, scope, checked, position, false)?;
                    match statements.is_empty() {
                        true => self.visit(value, scope, checked, position, false)?,
                        false => self.inner(&statements, scope, checked)?,
                    }
                }
                return Ok(());
            }
            K::MemberExpression => {
                let (object, property, computed) = (n.a, n.b, n.computed);
                self.visit(object, scope, checked, position, false)?;
                if computed {
                    self.visit(property, scope, checked, position, false)?;
                }
                return match checked {
                    true => self.member(id, scope, callee),
                    false => Ok(()),
                };
            }
            K::Property => {
                let value = n.b;
                return self.visit(value, scope, checked, position, false);
            }
            K::CallExpression => return self.call(id, scope, checked, position),
            K::Identifier | K::Literal => return Ok(()),
            _ => {}
        }
        for (_, child) in self.o.t.children(id) {
            self.visit(Some(child), scope, checked, position, false)?;
        }
        Ok(())
    }

    fn function(
        &mut self,
        id: Id,
        scope: ScopeId,
        checked: bool,
        position: Option<Pos>,
    ) -> Checked {
        self.o.declare(id, scope);
        let local = self.o.scopes.child(Some(scope));
        for p in self.o.t[id].list.clone() {
            let (name, default) = match self.o.t[p].k {
                K::AssignmentPattern => (self.o.t[p].a.expect("a name"), self.o.t[p].b),
                _ => (p, None),
            };
            let (ty, qual) = annotation(self.o.t[name].var_type.as_deref());
            self.visit(default, scope, checked, position, false)?;
            let ty = ty.map(|ty| Qualified {
                ty,
                qual: qual.unwrap_or(Qual::Series),
            });
            let name = self.o.t[name].name.clone();
            self.o.scopes.set(local, &name, ty);
        }
        // A library's own source is checked when it is read, not in each script
        // that imports it.
        let n = &self.o.t[id];
        let checked = checked && !n.library;
        let body = self.o.t[n.b.expect("a body")].list.clone();
        for child in body {
            self.visit(Some(child), local, checked, position, false)?;
        }
        match checked {
            true => self.missing_value(id, local),
            false => Ok(()),
        }
    }

    fn declarator(
        &mut self,
        d: Id,
        scope: ScopeId,
        checked: bool,
        position: Option<Pos>,
        at: Pos,
    ) -> Checked {
        let (id, init) = (self.o.t[d].a.expect("a name"), self.o.t[d].b);
        self.visit(init, scope, checked, position, false)?;
        let n = &self.o.t[id];
        // The parser gives a written tuple its place; a loop over a collection
        // declares its pair without one.
        if checked && n.k == K::ArrayPattern && n.pos.is_some() {
            self.tuple_declaration(d, scope)?;
        } else if checked && n.k == K::Identifier && init.is_some() {
            let name = n.name.clone();
            if let Some(Shape::Tuple(_)) = self.shape(init, scope) {
                return fail(
                    format!("Invalid assignment. Cannot assign a tuple to a variable \"{name}\". (CE10092)"),
                    position,
                );
            }
            // `x = na`: only a type can tell what the variable holds.
            if let Some(init) = init.filter(|_| at != Pos::default()) {
                let t = &self.o.t;
                let own = t[d].var_type.as_deref().or(t[id].var_type.as_deref());
                let n = &t[init];
                let block = n.k == K::Identifier || n.if_block || n.k == K::SwitchExpression;
                if block
                    && annotation(own).0.is_none()
                    && !self.o.scopes.has(scope, "na")
                    && self
                        .ends(init)
                        .is_some_and(|e| e.iter().all(|e| self.is_na(*e)))
                {
                    return fail(UNKNOWN_NA, Some(at));
                }
            }
        }
        self.o.bind_variable(d, scope);
        Ok(())
    }

    fn call(&mut self, id: Id, scope: ScopeId, checked: bool, position: Option<Pos>) -> Checked {
        let n = &self.o.t[id];
        let (callee, args) = (n.a.expect("a callee"), n.list.clone());
        if let (Some(name), K::Identifier) = (n.written.clone(), self.o.t[callee].k) {
            let linked = self.o.t[callee].name.clone();
            match self.written.iter_mut().find(|(l, _)| *l == linked) {
                Some(entry) => entry.1 = name,
                None => self.written.push((linked, name)),
            }
        }
        self.visit(Some(callee), scope, checked, position, true)?;
        self.all(&args, scope, checked)?;
        if !checked {
            return Ok(());
        }
        self.declaration(id, scope)?;
        self.user_call(id, scope)?;
        self.method(id, scope)?;
        self.owner_call(id, scope)?;
        self.builtin_call(id, scope)
    }
}
