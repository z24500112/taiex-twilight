// SPDX-License-Identifier: AGPL-3.0-only

//! User functions (DESIGN.md §1.6, §2.5, M2 phase 4): declarations, calls
//! (`$.call(f, "_fnN", ...)`), call paths and frames, parameters
//! (`$.stockFunctionParameter`), the outer values captured at entry for
//! their history (`stockScopeFunctionHistory`), default arguments, returns.
//!
//! The generated JavaScript (probed with `tools/dump-transpiled.mjs`):
//!
//! ```text
//! function f(x, y = 2) {
//!   const $$ = $.peekCtx();
//!   const $stock_history_1 = $.stockFunctionParameter($$, "let.glb1_g", $.let.glb1_g);
//!   const $stock_bar_index = $.stockFunctionParameter($$, "bar_index", $.data.bar_index);
//!   x = $.stockFunctionParameter($$, 0, x);
//!   y = $.stockFunctionParameter($$, 1, y);
//!   ...
//!   return <the last statement's value>;
//! }
//! const p4 = $.param(close, undefined, 'p4');           // arguments: records,
//! $.let.glb1_a = $.init($.let.glb1_a, $.call(f, "_fn1", p4));  // the call inline
//! ```
//!
//! A function is lowered once per distinct signature of argument types
//! (the compiler's static types decide only what it accepts; the values do
//! not depend on them): every specialisation is a [`pine_vm::ir::Function`]
//! of its own, and every written call a call number, so a call path is the
//! chain of call numbers as in PineTS. Methods, overloads, recursion,
//! declared return types and a loop as the last statement are refused.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_std::Ty;
use pine_syntax::ast::{self, ExprKind, Pos, StmtKind as AstStmt, UnaryOp};
use pine_vm::ir::{Body, Capture, Expr, Function, Offset, SlotKind, StmtKind};
use pine_vm::{BuiltinSeries, Value};

use crate::control::{Tail, Tails};
use crate::front::Plan;
use crate::lower::{assignable, is_na, kept, unsupported, Binding, Cx, Lowering, Scope, Storage};
use crate::order::node_id;
use crate::reassoc::reassociate;
use crate::CompileError;

/// A declared function, as its call sites see it.
pub(crate) struct Declared {
    pub decl: ast::FunctionDecl,
    /// Its rank among the declarations: a body calls earlier ones only.
    pub rank: u32,
    /// The script's global scope when the function was declared: what its
    /// body can name.
    pub globals: Scope,
    /// `isStringVariable` at the declaration.
    pub string_vars: HashMap<String, bool>,
    /// A method (`method m(T this, ...)`, the JavaScript function `$M_m`).
    pub method: bool,
    /// The line of its statement, by which the statements are ordered.
    pub line: u32,
}

impl Declared {
    /// [`Function::marked`].
    fn marked(&self) -> bool {
        self.method || self.decl.params.iter().any(|p| p.ty.is_some())
    }
}

/// The key of one declaration of an overloaded name.
fn overload_key(name: &str, at: Pos) -> String {
    format!("{name}#{}:{}:{}", at.file, at.line, at.column)
}

/// One specialisation of a function.
#[derive(Clone)]
pub(crate) struct Spec {
    pub func: u32,
    pub ty: Ty,
    /// The element types of the tuples it returns (`None`: not a tuple).
    pub tuple: Option<Vec<Ty>>,
}

/// The function being lowered.
#[derive(Default)]
pub(crate) struct FuncCx {
    /// The captured outer values: `$argument_bar_index` and
    /// `$argument_let.glb1_x`, by key.
    pub captures: Vec<(u32, Capture)>,
    pub capture_keys: HashMap<String, u32>,
    /// The parameters' bindings (not assignable).
    pub params: Vec<u32>,
}

#[derive(Default)]
pub(crate) struct Functions {
    pub declared: HashMap<String, Rc<Declared>>,
    /// The overloaded names (`front::overloads`): their declarations are in
    /// `declared` under `name#line:column`.
    pub overloads: HashMap<String, Vec<String>>,
    /// The compiled body the statements being lowered belong to: 0, or a
    /// specialisation's (`name$typeN`), whose calls resolve on their own.
    pub instance: u32,
    specs: HashMap<(String, String), Spec>,
    /// The lowered functions (`None` while a body is being lowered).
    lowered: Vec<Option<Function>>,
    /// Each function's frame slots.
    slots: Vec<Vec<u32>>,
    /// Each function's stateful built-in sites (`$$.id + "_taN"`).
    pub ta_states: Vec<u32>,
    /// The function whose body is being lowered.
    pub current: Option<u32>,
    pub cx: Option<FuncCx>,
    /// The functions whose bodies are being lowered (recursion).
    pub active: Vec<String>,
    /// Written calls so far (`_fnN`).
    pub calls: u32,
    /// PineTS's `fn` scope count (`fn1_x`): one per declaration.
    declarations: u32,
    /// `__loopValue_N` slots so far.
    pub loop_values: u32,
    /// The plan of constant tints the running body was called with
    /// (`stockColorPlan`).
    pub plan: Option<Plan>,
    /// Lowering a function's own `return` expression or a returned tuple,
    /// which the transformer walks twice (§4 T84).
    pub return_expr: bool,
    /// In the `switch` a function returns: the transformer unwraps every name
    /// there, in its arms' statements too (`return $.get(close, 0)`, `let q =
    /// $.get(close, 0)`); no bare series.
    pub unwrapped: bool,
    /// [`Program::unseen`](pine_vm::Program).
    pub unseen: Vec<u32>,
}

impl Functions {
    pub fn declared(&self, name: &str) -> bool {
        self.declared.contains_key(name)
    }

    /// The function's one value is a tuple written out: the transformer knows
    /// its size (`getFunctionReturnTupleType`).
    pub fn ends_with_tuple(&self, name: &str) -> bool {
        let last = self.declared.get(name).and_then(|d| d.decl.body.last());
        last.is_some_and(|s| {
            matches!(&s.kind, ast::StmtKind::Expr(e)
                if matches!(e.pinets_node().kind, ast::ExprKind::Tuple(_)))
        })
    }

    /// A user method of this name (overloaded or not).
    pub fn is_method(&self, name: &str) -> bool {
        self.overloads
            .get(name)
            .is_some_and(|keys| keys.iter().any(|k| self.declared[k].method))
            || self.declared.get(name).is_some_and(|d| d.method)
    }

    /// Adds a slot to function `f`'s frame; returns its index there.
    pub fn own_slot(&mut self, f: u32, slot: u32) -> u32 {
        let list = &mut self.slots[f as usize];
        list.push(slot);
        (list.len() - 1) as u32
    }

    pub fn take_functions(&mut self) -> Vec<Function> {
        std::mem::take(&mut self.lowered)
            .into_iter()
            .map(|f| f.expect("every function lowered"))
            .collect()
    }
}

/// A lowered call.
pub(crate) struct Call {
    pub expr: Expr,
    pub ty: Ty,
    pub tuple: Option<Vec<Ty>>,
}

/// The lowering state a function body must not see from its call site.
struct Saved {
    scopes: Vec<Scope>,
    no_records: bool,
    loop_test: bool,
    in_loop: bool,
    tuple_types: Option<Vec<Vec<Ty>>>,
    statement_arms: u32,
    in_test: u32,
    in_offset: bool,
    in_param: u32,
    bare_fields: bool,
    in_hoisted_param: u32,
    bare_records: bool,
    return_expr: bool,
    unwrapped: bool,
    new_args_twice: bool,
    in_receiver: bool,
    string_vars: HashMap<String, bool>,
    body_hoists: Vec<pine_vm::ir::Step>,
    body_nesting: u32,
    current: Option<u32>,
    cx: Option<FuncCx>,
}

impl Lowering {
    /// `f(a, b = 1) => ...` at the top level of the script.
    pub(crate) fn function_declaration(
        &mut self,
        f: &ast::FunctionDecl,
        stmt: &ast::Stmt,
    ) -> Result<(), CompileError> {
        let pos = f.name.pos;
        // `plot(…)` stays the output wherever it is one.
        if f.name.text == "plot" {
            return Err(unsupported("a function named \"plot\"", pos));
        }
        // A library that means the price gets the script's function.
        if self.front.linked && crate::lower::PRICE_SERIES.contains(&f.name.text.as_str()) {
            let name = &f.name.text;
            return Err(unsupported(
                format!("a function named \"{name}\" beside a library"),
                pos,
            ));
        }
        if self.scopes.len() != 1 || self.funcs.current.is_some() {
            return Err(unsupported(
                "a function declared inside a block",
                stmt.start,
            ));
        }
        if f.method && f.params.first().and_then(|p| p.ty.as_ref()).is_none() {
            return Err(unsupported("a method without a typed receiver", pos));
        }
        if f.return_type.is_some() {
            return Err(unsupported("a declared return type", pos));
        }
        let name = &f.name.text;
        self.check_new_name(name, pos)?;
        // Each declaration of an overloaded name is a function of its own
        // (`name$overloadN`); the calls know which they run.
        let mut key = name.clone();
        let group = self
            .front
            .calls
            .as_ref()
            .is_some_and(|c| c.groups.contains(name));
        if group {
            key = overload_key(name, pos);
            self.funcs
                .overloads
                .entry(name.clone())
                .or_default()
                .push(key.clone());
        } else if self.funcs.declared(name) {
            return Err(unsupported(format!("redeclaring \"{name}\""), pos));
        }
        if pine_std::function(name).is_some() {
            return Err(unsupported(
                format!("a function named like the built-in \"{name}\""),
                pos,
            ));
        }
        let mut seen: Vec<&str> = Vec::new();
        for p in &f.params {
            // A parameter may shadow a global (a JavaScript parameter).
            if crate::lower::is_reserved(&p.name.text) {
                return Err(unsupported(
                    format!("declaring the built-in name \"{}\"", p.name.text),
                    p.name.pos,
                ));
            }
            if seen.contains(&p.name.text.as_str()) {
                return Err(unsupported("a parameter declared twice", p.name.pos));
            }
            seen.push(&p.name.text);
            if let Some(t) = &p.ty {
                self.annotation_ty(t)
                    .ok_or_else(|| unsupported(format!("a parameter of type \"{t}\""), p.start))?;
            }
            if let Some(d) = &p.default {
                if default_value(d).is_none() && !self.default_builtin(d, &f.params) {
                    return Err(unsupported("a default value of this form", d.pos));
                }
            }
        }
        if f.body.is_empty() {
            return Err(unsupported("an empty function", pos));
        }
        self.funcs.declarations += 1;
        self.funcs.declared.insert(
            key,
            Rc::new(Declared {
                decl: f.clone(),
                rank: self.funcs.declarations,
                globals: self.scopes[0].clone(),
                string_vars: self.string_vars.clone(),
                method: f.method,
                line: self.place.unwrap_or(stmt.line),
            }),
        );
        Ok(())
    }

    /// A built-in variable as a parameter's default (`src = close`,
    /// `tf = timeframe.period`): one that nothing of the script hides, the
    /// other parameters included.
    fn default_builtin(&self, e: &ast::Expr, params: &[ast::Param]) -> bool {
        const NAMESPACES: &[&str] = &[
            "adjustment",
            "alert",
            "barmerge",
            "barstate",
            "chart",
            "color",
            "currency",
            "dayofweek",
            "extend",
            "font",
            "format",
            "hline",
            "label",
            "location",
            "math",
            "order",
            "plot",
            "position",
            "scale",
            "session",
            "shape",
            "size",
            "syminfo",
            "ta",
            "text",
            "timeframe",
            "xloc",
            "yloc",
        ];
        const NAMES: &[&str] = &[
            "ask",
            "bid",
            "dayofmonth",
            "dayofweek",
            "hour",
            "last_bar_index",
            "last_bar_time",
            "minute",
            "month",
            "second",
            "time",
            "time_close",
            "time_tradingday",
            "timenow",
            "weekofyear",
            "year",
        ];
        let free =
            |name: &str| self.lookup(name).is_none() && params.iter().all(|p| p.name.text != name);
        match &e.pinets_node().kind {
            ExprKind::Ident { name, .. } => {
                (NAMES.contains(&name.as_str()) || BuiltinSeries::from_name(name).is_some())
                    && free(name)
            }
            ExprKind::Member { object, property } => {
                let object = object.pinets_ident();
                property != "all"
                    && object.is_some_and(|o| NAMESPACES.contains(&o.as_str()) && free(&o))
            }
            _ => false,
        }
    }

    /// The function a written call runs: the key of its declaration and the
    /// instance of its body. `None`: not a user function's call (or one the
    /// overload resolution left alone).
    pub(crate) fn user_target(&self, e: &ast::Expr, name: &str) -> Option<(String, u32)> {
        let plain = || self.funcs.declared(name).then(|| (name.to_string(), 0));
        let Some(resolution) = &self.front.calls else {
            return plain();
        };
        let at = (self.funcs.instance, e.pos, name.to_string());
        match resolution.calls.get(&at) {
            Some(target) if resolution.groups.contains(name) => {
                Some((overload_key(name, target.decl), target.instance))
            }
            Some(target) => plain().map(|(key, _)| (key, target.instance)),
            None => plain(),
        }
    }

    /// `x.m(args)` of an overloaded or specialised method: the resolution
    /// has written `m$overloadN(x, args)`, a plain call, and lost where it was:
    /// `$.call($M_m$overload1, "_fn0", …)`, no frame.
    pub(crate) fn resolved_method_call(
        &mut self,
        e: &ast::Expr,
        target: (String, u32),
        receiver: &ast::Expr,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Call, CompileError> {
        let mut all = Vec::with_capacity(args.len() + 1);
        all.push(ast::Arg {
            name: None,
            value: receiver.clone(),
            start: receiver.pos,
        });
        all.extend(args.iter().cloned());
        let mut call = self.user_call_with(e, target, &all, cx, false)?;
        if let Expr::CallUser { frame, .. } = &mut call.expr {
            *frame = None;
        }
        Ok(call)
    }

    /// `f(args)`: the arguments in parameter order (named ones moved to
    /// their parameter, `pine-overloads`' binding), each a `$.param` record
    /// hoisted ahead of the statement unless lazy, missing ones taking
    /// their default; then the call, inline.
    pub(crate) fn user_call(
        &mut self,
        e: &ast::Expr,
        target: (String, u32),
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Call, CompileError> {
        self.user_call_with(e, target, args, cx, false)
    }

    /// `x.m(args)` of a user method: `$.call($M_m, id, x, args...)`, the
    /// arguments' records hoisted before the receiver's (probe).
    pub(crate) fn method_user_call(
        &mut self,
        e: &ast::Expr,
        name: &str,
        receiver: &ast::Expr,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Call, CompileError> {
        if args.iter().any(|a| a.name.is_some()) {
            return Err(unsupported("named arguments of a method call", e.pos));
        }
        // A receiver declared of another type is not looked up among the
        // script's methods: `$.get(v, 0)?.m?.()`, undefined (§4 T247).
        let declared = match &receiver.pinets_node().kind {
            ExprKind::Ident { name, .. } => match self.lookup(name) {
                Some(Binding::Slot { declared, .. }) => *declared,
                _ => None,
            },
            ExprKind::Member { object, property } => self
                .udt_of(object)
                .and_then(|udt| self.udts.field(udt, property))
                .map(|(_, ty)| ty),
            _ => None,
        };
        let takes = self.funcs.declared.get(name).and_then(|d| {
            let this = d.decl.params.first()?;
            self.annotation_ty(this.ty.as_deref()?)
        });
        if let (Some(has), Some(takes)) = (declared, takes) {
            let plain = |t: Ty| matches!(t, Ty::Int | Ty::Float | Ty::Bool | Ty::Str | Ty::Color);
            let fits = has == takes || (has, takes) == (Ty::Int, Ty::Float);
            if plain(has) && plain(takes) && !fits {
                return Err(unsupported(
                    format!("a method for {} of a {}", takes.name(), has.name()),
                    e.pos,
                ));
            }
        }
        // `(1).m()` is written `1.m()`, which is no JavaScript.
        if let ExprKind::Number { raw, .. } = &receiver.pinets_node().kind {
            if raw.bytes().all(|b| b.is_ascii_digit()) {
                return Err(unsupported("a method of a whole number written out", e.pos));
            }
        }
        let mut all = Vec::with_capacity(args.len() + 1);
        all.push(ast::Arg {
            name: None,
            value: receiver.clone(),
            start: receiver.pos,
        });
        all.extend(args.iter().cloned());
        self.user_call_with(e, (name.to_string(), 0), &all, cx, true)
    }

    fn user_call_with(
        &mut self,
        e: &ast::Expr,
        (key, instance): (String, u32),
        args: &[ast::Arg],
        cx: Cx,
        receiver_last: bool,
    ) -> Result<Call, CompileError> {
        let name = key.as_str();
        let Some(declared) = self.funcs.declared.get(name).map(Rc::clone) else {
            // The declaration follows the call.
            return Err(unsupported(
                format!("calling {name}() before its declaration"),
                e.pos,
            ));
        };
        let params = &declared.decl.params;
        if self.funcs.active.iter().any(|a| a == name) {
            return Err(unsupported("recursion", e.pos));
        }
        // A body names the functions declared before it.
        if let Some(caller) = self.funcs.active.last() {
            if self.funcs.declared[caller].rank <= declared.rank {
                return Err(unsupported(
                    format!("calling {name}() before its declaration"),
                    e.pos,
                ));
            }
        }
        if args.len() > params.len() {
            return Err(unsupported(
                format!("{name}() with {} arguments", args.len()),
                e.pos,
            ));
        }
        let mut bound: Vec<Option<&ast::Arg>> = vec![None; params.len()];
        let mut positional = true;
        for (i, arg) in args.iter().enumerate() {
            match &arg.name {
                None if positional => bound[i] = Some(arg),
                None => {
                    return Err(unsupported(
                        "a positional argument after a named one",
                        arg.start,
                    ))
                }
                Some(n) => {
                    positional = false;
                    let k = params
                        .iter()
                        .position(|p| p.name.text == n.text)
                        .ok_or_else(|| {
                            unsupported(
                                format!("{name}() has no parameter \"{}\"", n.text),
                                arg.start,
                            )
                        })?;
                    if bound[k].is_some() {
                        return Err(unsupported(format!("{name}({}=) twice", n.text), arg.start));
                    }
                    bound[k] = Some(arg);
                }
            }
        }
        let mut slots: Vec<Option<(Expr, Ty)>> = vec![None; params.len()];
        let order: Vec<usize> = if receiver_last && !params.is_empty() {
            (1..params.len()).chain(0..1).collect()
        } else {
            (0..params.len()).collect()
        };
        // With a named argument the code generator writes the ones left out into
        // the call; else they are JavaScript's default parameters, evaluated
        // where the function begins.
        let written: Vec<Option<ast::Arg>> = params
            .iter()
            .zip(&bound)
            .map(|(p, b)| match (&p.default, b) {
                (Some(d), None) if !positional && default_value(d).is_none() => Some(ast::Arg {
                    name: None,
                    value: d.clone(),
                    start: d.pos,
                }),
                _ => None,
            })
            .collect();
        for k in order {
            let param = &params[k];
            let arg = bound[k].or(written[k].as_ref());
            let (value, ty) = match arg {
                Some(arg) => {
                    let before = self.loose;
                    let value = reassociate(&arg.value);
                    let (v, ty) = if logical_root(&value) {
                        self.logical_argument(&value, cx)?
                    } else {
                        self.ordered_argument(&value, cx, crate::lower::ArgParam::Dollar)?
                    };
                    if ty == Ty::Unknown {
                        return Err(unsupported(
                            format!("an argument of {name}() of an unknown type"),
                            arg.start,
                        ));
                    }
                    // `const pN = $.param(arg, undefined, 'pN')`.
                    let v = match v {
                        Expr::Const(_) | Expr::Temp(_) => v,
                        v if cx.lazy => v,
                        v => Expr::Temp(self.temp(v, node_id(&arg.value))),
                    };
                    self.loose = before;
                    let getter = matches!(arg.value.pinets_node().kind, ExprKind::Member { .. });
                    let ty = match getter {
                        true => ty.counted(),
                        false => crate::strategy::passed(ty, &arg.value),
                    };
                    (v, ty)
                }
                None => {
                    let d = param.default.as_ref().ok_or_else(|| {
                        unsupported(
                            format!("{name}() without its argument \"{}\"", param.name.text),
                            e.pos,
                        )
                    })?;
                    match default_value(d) {
                        Some(value) => value,
                        None if is_getter(d) => {
                            return Err(unsupported(
                                "a default value that is a function of the engine",
                                d.pos,
                            ))
                        }
                        None => self.expr(d, cx.lazy())?,
                    }
                }
            };
            let ty = match param.ty.as_deref().and_then(|t| self.annotation_ty(t)) {
                Some(declared) => {
                    if !assignable(declared, ty) {
                        return Err(unsupported(
                            format!(
                                "a {} argument for a {} parameter",
                                ty.name(),
                                declared.name()
                            ),
                            e.pos,
                        ));
                    }
                    kept(declared, ty)
                }
                None => ty,
            };
            slots[k] = Some((value, ty));
        }
        let (values, types): (Vec<Expr>, Vec<Ty>) = slots
            .into_iter()
            .map(|s| s.expect("every parameter"))
            .unzip();
        let plan = self.call_plan(e.pos);
        let spec = self.specialize((name, instance), &declared, types, plan, e.pos)?;
        let call = self.funcs.calls;
        self.funcs.calls += 1;
        // A call the linker has written has no place (`front/link.rs`), nor has a
        // method of what it gives, which begins where that does.
        let placed = !self.front.placeless.contains(&e.pos);
        let frame = (self.frames_on && placed).then(|| self.source_frame(e.pos.line));
        Ok(Call {
            expr: Expr::CallUser {
                func: spec.func,
                call,
                args: values,
                frame,
            },
            ty: spec.ty,
            tuple: spec.tuple,
        })
    }

    /// An argument whose root is `and`/`or` (§4 T75, probe): the history
    /// references that are direct operands of its logical operators stay
    /// JavaScript members of the series object (`$.let.glb1_b[1] &&
    /// true`), `undefined`; a computed offset there is a member the sandbox
    /// refuses. Anything below another operator is transformed as usual.
    fn logical_argument(&mut self, e: &ast::Expr, cx: Cx) -> Result<(Expr, Ty), CompileError> {
        let node = e.pinets_node();
        match &node.kind {
            ExprKind::Binary {
                op: op @ (ast::BinaryOp::And | ast::BinaryOp::Or),
                left,
                right,
            } => {
                let (l, tl) = self.logical_argument(left, cx)?;
                let (r, tr) = self.logical_argument(right, cx.lazy())?;
                if tl != Ty::Bool || tr != Ty::Bool {
                    return Err(unsupported(
                        "`and`/`or` on a value that is not a bool",
                        node.pos,
                    ));
                }
                Ok((
                    Expr::Logical {
                        and: *op == ast::BinaryOp::And,
                        left: Box::new(l),
                        right: Box::new(r),
                    },
                    Ty::Bool,
                ))
            }
            ExprKind::Index { object, index } => {
                let object = object.pinets_node();
                match &object.kind {
                    ExprKind::Ident { name, .. } => match self.lookup(name).cloned() {
                        Some(b) => {
                            let ty = b.ty();
                            Ok((self.raw_member(Some(&b), index), ty))
                        }
                        None => Err(unsupported(format!("the name \"{name}\""), node.pos)),
                    },
                    ExprKind::Bool(_) => Ok((self.raw_member(None, index), Ty::Bool)),
                    _ => Err(unsupported(
                        "the history of an expression as an operand of an argument's `and`/`or`",
                        node.pos,
                    )),
                }
            }
            _ => self.param_expr(e, cx),
        }
    }

    /// `withPineColorPlan`: how a call's constant arguments fold the tints
    /// of the function it runs.
    fn call_plan(&self, pos: Pos) -> Option<Plan> {
        let site = self.front.sites.get(&pos)?;
        if let Some(plan) = &self.funcs.plan {
            if let Some((_, inner)) = plan.calls.iter().find(|(s, _)| s == site) {
                return Some(inner.clone());
            }
        }
        self.front.plans.get(&pos).cloned()
    }

    /// The function lowered for these argument types (once per signature
    /// and plan of tints).
    fn specialize(
        &mut self,
        (name, instance): (&str, u32),
        declared: &Declared,
        types: Vec<Ty>,
        plan: Option<Plan>,
        pos: Pos,
    ) -> Result<Spec, CompileError> {
        let signature: Vec<&str> = types.iter().map(|t| t.name()).collect();
        let mut signature = signature.join(",");
        if let Some(plan) = &plan {
            signature.push_str(&format!(" {plan:?}"));
        }
        if instance != 0 {
            signature.push_str(&format!(" ${instance}"));
        }
        let key = (name.to_string(), signature.clone());
        if let Some(spec) = self.funcs.specs.get(&key) {
            return Ok(spec.clone());
        }
        let func = self.funcs.lowered.len() as u32;
        self.funcs.lowered.push(None);
        self.funcs.slots.push(Vec::new());
        self.funcs.ta_states.push(0);
        self.funcs.active.push(name.to_string());
        let saved = self.enter_function(declared, func);
        self.function_positions.push(declared.decl.name.pos);
        let outer = std::mem::replace(&mut self.funcs.plan, plan);
        let caller = std::mem::replace(&mut self.funcs.instance, instance);
        let result = self.function_body(declared, &types, pos);
        self.funcs.plan = outer;
        self.funcs.instance = caller;
        self.function_positions.pop();
        let cx = self.leave_function(saved);
        self.funcs.active.pop();
        let (body, params, ty, tuple) = result?;
        let column = declared.decl.name.pos.column;
        self.funcs.lowered[func as usize] = Some(Function {
            written: (declared.line, column, instance),
            signature,
            name: name.split('#').next().unwrap_or(name).to_string(),
            slots: self.funcs.slots[func as usize].clone(),
            params,
            captures: cx.captures,
            body,
            ta_states: self.funcs.ta_states[func as usize],
            marked: declared.marked(),
        });
        let spec = Spec { func, ty, tuple };
        self.funcs.specs.insert(key, spec.clone());
        Ok(spec)
    }

    /// The sandbox validates the functions nothing calls too: their bodies
    /// are lowered once the program is made, for the errors it would find
    /// (§4 T143). Whatever is not supported in them is never run, except the
    /// histories where the transformer may leave a name bare, which the
    /// sandbox refuses too: `(x[1])[2]`, `(c ? x : y)[1]` (R31), and names
    /// nothing declares (`T.new()` of no type). The script is refused for
    /// those.
    ///
    /// A marked function stays: what it reads runs.
    pub(crate) fn probe_uncalled(&mut self) -> Result<(), CompileError> {
        let mut refused = Ok(());
        let mut uncalled: Vec<(String, Rc<Declared>)> = self
            .funcs
            .declared
            .iter()
            .filter(|(name, _)| !self.funcs.specs.keys().any(|(n, _)| n == *name))
            .map(|(name, d)| (name.clone(), Rc::clone(d)))
            .collect();
        uncalled.sort_by_key(|(_, d)| d.rank);
        for (name, declared) in uncalled {
            // What the program keeps is put back afterwards.
            let kept = (
                self.slots.clone(),
                self.sites.len(),
                self.temps,
                self.locals,
                self.funcs.calls,
                self.funcs.lowered.len(),
                self.ta_states,
                self.udts.infos.len(),
                self.requests.len(),
            );
            let types = declared
                .decl
                .params
                .iter()
                .map(|p| {
                    p.ty.as_deref()
                        .and_then(|t| self.annotation_ty(t))
                        .unwrap_or(Ty::Float)
                })
                .collect();
            let pos = declared.decl.name.pos;
            let result = self.specialize((&name, 0), &declared, types, None, pos);
            match result.clone() {
                Err(CompileError::Unsupported {
                    feature,
                    line,
                    column,
                }) if feature == "the history of a history"
                    || feature == "the history of a conditional expression"
                    || feature == "the history of a namespace value"
                    || feature.starts_with("the name ")
                    || feature.strip_suffix(".new()").is_some_and(|t| {
                        !matches!(
                            t,
                            "line"
                                | "box"
                                | "table"
                                | "polyline"
                                | "linefill"
                                | "chart.point"
                                | "ticker"
                        )
                    }) =>
                {
                    refused = Err(CompileError::Unsupported {
                        feature,
                        line,
                        column,
                    });
                }
                _ => {}
            }
            let stays = declared.marked() && result.is_ok();
            if declared.marked() && !stays {
                self.unseen(&declared);
            }
            if !stays {
                self.slots = kept.0;
                self.sites.truncate(kept.1);
                self.temps = kept.2;
                self.locals = kept.3;
                self.local_names.truncate(kept.3 as usize);
                self.series_locals.retain(|local, _| *local < kept.3);
                self.parameter_names
                    .retain(|(slot, _)| (*slot as usize) < self.slots.len());
                self.funcs.calls = kept.4;
                self.funcs.lowered.truncate(kept.5);
                self.funcs.specs.retain(|_, s| (s.func as usize) < kept.5);
                self.funcs.slots.truncate(kept.5);
                self.funcs.ta_states.truncate(kept.5);
                self.ta_states = kept.6;
                self.requests.truncate(kept.8);
                debug_assert_eq!(self.udts.infos.len(), kept.7);
            }
            if self.sandbox.is_some() {
                break;
            }
        }
        if self.sandbox.is_some() {
            return Ok(());
        }
        refused
    }

    /// The global variables whose names stand in a function, and in those it
    /// may call.
    fn unseen(&mut self, declared: &Declared) {
        let (mut seen, mut work) = (HashSet::new(), vec![Rc::new(declared.decl.clone())]);
        while let Some(f) = work.pop() {
            crate::walk::expressions(&f.body, &mut |e| {
                let name = match &e.kind {
                    ExprKind::Ident { name, .. } => name,
                    ExprKind::Member { property, .. } => property,
                    _ => return,
                };
                if f.params.iter().any(|p| p.name.text == *name) || !seen.insert(name.clone()) {
                    return;
                }
                if let Some(Binding::Slot { slot, .. }) = declared.globals.names.get(name) {
                    self.funcs.unseen.push(*slot);
                }
                let keys = self.funcs.overloads.get(name).cloned().unwrap_or_default();
                for key in keys.iter().chain([name]) {
                    if let Some(d) = self.funcs.declared.get(key) {
                        work.push(Rc::new(d.decl.clone()));
                    }
                }
            });
        }
    }

    fn enter_function(&mut self, declared: &Declared, func: u32) -> Saved {
        Saved {
            scopes: std::mem::replace(&mut self.scopes, vec![declared.globals.clone()]),
            no_records: std::mem::replace(&mut self.no_records, false),
            loop_test: std::mem::replace(&mut self.loop_test, false),
            in_loop: std::mem::replace(&mut self.in_loop, false),
            tuple_types: self.tuple_types.take(),
            statement_arms: std::mem::replace(&mut self.statement_arms, 0),
            in_test: std::mem::replace(&mut self.in_test, 0),
            in_offset: std::mem::replace(&mut self.in_offset, false),
            in_param: std::mem::replace(&mut self.in_param, 0),
            bare_fields: std::mem::replace(&mut self.bare_fields, false),
            in_hoisted_param: std::mem::replace(&mut self.in_hoisted_param, 0),
            bare_records: std::mem::replace(&mut self.bare_records, false),
            return_expr: std::mem::replace(&mut self.funcs.return_expr, false),
            unwrapped: std::mem::replace(&mut self.funcs.unwrapped, false),
            new_args_twice: std::mem::replace(&mut self.new_args_twice, false),
            in_receiver: std::mem::replace(&mut self.in_receiver, false),
            string_vars: std::mem::replace(&mut self.string_vars, declared.string_vars.clone()),
            body_hoists: std::mem::take(&mut self.body_hoists),
            body_nesting: self.body_nesting,
            current: self.funcs.current.replace(func),
            cx: self.funcs.cx.replace(FuncCx::default()),
        }
    }

    fn leave_function(&mut self, saved: Saved) -> FuncCx {
        self.scopes = saved.scopes;
        self.no_records = saved.no_records;
        self.loop_test = saved.loop_test;
        self.in_loop = saved.in_loop;
        self.tuple_types = saved.tuple_types;
        self.statement_arms = saved.statement_arms;
        self.in_test = saved.in_test;
        self.in_offset = saved.in_offset;
        self.in_param = saved.in_param;
        self.bare_fields = saved.bare_fields;
        self.in_hoisted_param = saved.in_hoisted_param;
        self.bare_records = saved.bare_records;
        self.funcs.return_expr = saved.return_expr;
        self.funcs.unwrapped = saved.unwrapped;
        self.new_args_twice = saved.new_args_twice;
        self.in_receiver = saved.in_receiver;
        self.string_vars = saved.string_vars;
        self.body_hoists = saved.body_hoists;
        self.body_nesting = saved.body_nesting;
        self.funcs.current = saved.current;
        std::mem::replace(&mut self.funcs.cx, saved.cx).unwrap_or_default()
    }

    /// The body: the parameters bound in the function's scope, the
    /// statements, the last one returning its value.
    #[allow(clippy::type_complexity)]
    fn function_body(
        &mut self,
        declared: &Declared,
        types: &[Ty],
        pos: Pos,
    ) -> Result<(Body, Vec<u32>, Ty, Option<Vec<Ty>>), CompileError> {
        let decl = &declared.decl;
        self.nested(|me| {
            me.body_nesting = me.nesting;
            me.push_scope(Storage::Slot, "fn");
            let mut params = Vec::with_capacity(decl.params.len());
            for (k, (p, ty)) in decl.params.iter().zip(types).enumerate() {
                let slot = me.new_slot(format!("$argument_{k}"), SlotKind::Let);
                me.parameter_names
                    .push((slot, Rc::from(p.name.text.as_str())));
                let annotated = p.ty.as_deref().and_then(|t| me.annotation_ty(t));
                let key = me.binding_key(&p.name.text);
                me.learnt.insert(key.clone(), *ty);
                me.bind(
                    &p.name.text,
                    Binding::Slot {
                        slot,
                        ty: *ty,
                        declared: annotated,
                        key,
                    },
                );
                params.push(slot);
            }
            if let Some(cx) = me.funcs.cx.as_mut() {
                cx.params = params.clone();
            }
            // `setFunctionParamStaticTypes`: inside the body an annotated
            // collection parameter is typed by its annotation (method calls
            // on it check the receiver, §4 T91); the names' outer types come
            // back afterwards.
            let mut saved_kinds = Vec::new();
            for p in &decl.params {
                let kind = p.ty.as_deref().and_then(|t| {
                    if crate::collections::array_annotation(t).is_some() {
                        Some("array")
                    } else if crate::collections::map_annotation(t).is_some() {
                        Some("map")
                    } else if crate::collections::matrix_annotation(t).is_some() {
                        Some("matrix")
                    } else {
                        None
                    }
                });
                // A method's `this` is written `self`, which nothing types:
                // `$.get(self, 0)?.first?.()`.
                let own = decl.method && p.name.text == "this";
                if let Some(kind) = kind.filter(|_| !own) {
                    let old = me.static_arrays.insert(p.name.text.clone(), kind);
                    saved_kinds.push((p.name.text.clone(), old));
                }
            }
            let stmts = flatten(&decl.body);
            let mut body = Body::default();
            let (last, rest) = stmts.split_last().expect("a non-empty body");
            for stmt in rest {
                me.statement(stmt, &mut body)?;
            }
            let tail = me.function_tail(last, &mut body, pos);
            for (name, old) in saved_kinds.into_iter().rev() {
                match old {
                    Some(kind) => {
                        me.static_arrays.insert(name, kind);
                    }
                    None => {
                        me.static_arrays.remove(&name);
                    }
                }
            }
            let (ty, tuple) = tail?;
            if !me.body_hoists.is_empty() {
                return Err(unsupported("the history of a field here", pos));
            }
            me.scopes.pop();
            Ok((body, params, ty, tuple))
        })
    }

    /// The last statement of a function body: `return` its value
    /// (`return $.get(slot, 0)` after a declaration or an assignment; an
    /// `if` returns from each branch and falls off, NaN, without `else`).
    fn function_tail(
        &mut self,
        stmt: &ast::Stmt,
        body: &mut Body,
        pos: Pos,
    ) -> Result<(Ty, Option<Vec<Ty>>), CompileError> {
        let mut tails = Tails::default();
        let saved = self.tuple_types.replace(Vec::new());
        let result = self.function_tail_in(stmt, body, &mut tails);
        let literals = std::mem::replace(&mut self.tuple_types, saved).unwrap_or_default();
        result?;
        if tails.raw {
            return Err(unsupported(
                "a function returning a built-in series object",
                pos,
            ));
        }
        let falls_off = falls_off(std::slice::from_ref(stmt));
        if !literals.is_empty() {
            let arity = literals[0].len();
            if literals.iter().any(|l| l.len() != arity) {
                return Err(unsupported(
                    "a function returning tuples of different sizes",
                    pos,
                ));
            }
            let types = (0..arity)
                .map(|k| {
                    literals
                        .iter()
                        .map(|l| l[k])
                        .reduce(Ty::join)
                        .unwrap_or(Ty::Unknown)
                })
                .collect();
            return Ok((Ty::Unknown, Some(types)));
        }
        let mut ty = tails
            .types
            .iter()
            .copied()
            .reduce(Ty::join)
            .unwrap_or(Ty::Na);
        if falls_off {
            ty = ty.join(Ty::Na);
        }
        Ok((ty, None))
    }

    fn function_tail_in(
        &mut self,
        stmt: &ast::Stmt,
        body: &mut Body,
        tails: &mut Tails,
    ) -> Result<(), CompileError> {
        match &stmt.kind {
            AstStmt::Expr(e) => {
                // `return $.drawingOrNa(l)?.set_x1?.(…)`.
                let saved = std::mem::replace(&mut self.funcs.return_expr, true);
                let nothing = self.void_tail(e, stmt.line, tails, body);
                self.funcs.return_expr = saved;
                let expr = match nothing? {
                    Some(nothing) => nothing,
                    None => self.function_value(e, tails, false)?,
                };
                self.finish(StmtKind::Return(expr), stmt.line, body);
                Ok(())
            }
            AstStmt::VarDecl(d) if d.declarators.len() == 1 => {
                self.statement(stmt, body)?;
                let name = &d.declarators[0].name;
                self.return_slot(&name.text, name.pos, stmt.line, body, tails)
            }
            AstStmt::Assign(a) => {
                if let Some(value) = self.field_set_value(a, stmt, body, tails)? {
                    self.finish(StmtKind::Return(value), stmt.line, body);
                    return Ok(());
                }
                self.statement(stmt, body)?;
                let name = match &a.target.kind {
                    ExprKind::Ident { name, .. } => name.clone(),
                    _ => String::new(),
                };
                self.return_slot(&name, a.target.pos, stmt.line, body, tails)
            }
            AstStmt::If(s) => self.if_statement_tail(s, stmt.line, body, tails),
            AstStmt::ForRange(_) | AstStmt::While(_) | AstStmt::ForIn(_) => {
                self.loop_tail(stmt, body, tails)
            }
            _ => Err(unsupported(
                "this statement as the last of a function",
                stmt.start,
            )),
        }
    }

    /// A loop ending a function (probe, §4 T76): `$$.let.fnN___loopValue_k
    /// = NaN` before it, set to NaN at the start of every iteration and to
    /// the body's last value at its end; the function returns it (NaN
    /// after zero iterations or a `break` before the end).
    fn loop_tail(
        &mut self,
        stmt: &ast::Stmt,
        body: &mut Body,
        tails: &mut Tails,
    ) -> Result<(), CompileError> {
        let stmts = match &stmt.kind {
            AstStmt::ForRange(f) => &f.body,
            AstStmt::While(w) => &w.body,
            AstStmt::ForIn(f) => &f.body,
            _ => unreachable!(),
        };
        if matches!(
            stmts.last().map(|s| &s.kind),
            Some(AstStmt::Break | AstStmt::Continue)
        ) {
            return Err(unsupported(
                "this statement ending a loop of a function",
                stmt.start,
            ));
        }
        let name = format!(
            "{}{}___loopValue_{}",
            self.scope().prefix,
            self.scope().serial,
            self.funcs.loop_values
        );
        self.funcs.loop_values += 1;
        let lv = self.new_slot(name, SlotKind::Let);
        self.finish(
            StmtKind::Init {
                slot: lv,
                value: Expr::Const(Value::NA),
            },
            stmt.line,
            body,
        );
        let storage = self.nested_storage();
        let line = stmt.line;
        let mut lower = |me: &mut Lowering, stmts: &[ast::Stmt], out: &mut Body| {
            me.finish(
                StmtKind::Set {
                    slot: lv,
                    value: Expr::Const(Value::NA),
                },
                line,
                out,
            );
            me.tail_statements(stmts, Tail::LoopValue(lv), tails, out)
        };
        let kind = match &stmt.kind {
            AstStmt::ForRange(f) => self.for_loop(f, storage, &mut lower)?,
            AstStmt::While(w) => self.while_loop(w, storage, &mut lower)?,
            AstStmt::ForIn(f) => self.for_in(f, storage, &mut lower)?,
            _ => unreachable!(),
        };
        self.finish(kind, stmt.line, body);
        tails.types.push(Ty::Na);
        self.finish(
            StmtKind::Return(Expr::Read {
                slot: lv,
                offset: Offset::Const(0.0),
            }),
            stmt.line,
            body,
        );
        Ok(())
    }

    /// `return $.get(slot, 0)`.
    pub(crate) fn return_slot(
        &mut self,
        name: &str,
        pos: Pos,
        line: u32,
        body: &mut Body,
        tails: &mut Tails,
    ) -> Result<(), CompileError> {
        let Some(Binding::Slot { slot, ty, .. }) = self.lookup(name).cloned() else {
            return Err(unsupported(format!("returning \"{name}\""), pos));
        };
        tails.types.push(ty);
        self.finish(
            StmtKind::Return(Expr::Read {
                slot,
                offset: Offset::Const(0.0),
            }),
            line,
            body,
        );
        Ok(())
    }

    /// The value a function returns: `[[a, b]]` for a tuple literal, the
    /// IIFE of a switch, any other expression's value (a bare built-in
    /// series is read: `$.get(close, 0)`).
    pub(crate) fn function_value(
        &mut self,
        e: &ast::Expr,
        tails: &mut Tails,
        nested: bool,
    ) -> Result<Expr, CompileError> {
        let node = e.pinets_node();
        // A bare constant getter as the returned value (`f() => color.red`,
        // `math.pi`, also a branch's) is left uncalled: the function returns
        // the getter function itself (§4 T86, probe).
        if let ExprKind::Member { .. } = &node.kind {
            // `f() => ta.vwap` too (phase-6 fuzzer `seed 6` script 639).
            if crate::lower::callee_name(node).is_some_and(|n| {
                pine_std::math_constant(&n).is_some()
                    || pine_std::color_constant(&n).is_some()
                    || pine_std::ta::function(&n).is_some_and(|d| d.getter.is_some())
                    || crate::strategy::is_member(&n)
            }) {
                return Err(unsupported(
                    "a function returning a constant getter (the getter function itself)",
                    node.pos,
                ));
            }
        }
        // A field of a history or of a call's result is returned as bare
        // JavaScript (§4 T143).
        if let ExprKind::Member { object, property } = &node.kind {
            if let Some(root) = crate::udt::chain_root(object) {
                if let Some(message) = self.bare_error(object)? {
                    self.sandbox_error(message);
                    return Err(unsupported("a bare object", root.pos));
                }
                // `return make(x).grow(1).q` stays as it is written: the script's
                // methods are no members of its objects (§4 T233).
                if let Some(call) = self.method_in_chain(object) {
                    return Err(unsupported(
                        "a field of what a method gives as a function's result",
                        call,
                    ));
                }
                if let Some(udt) = self.udt_of(object) {
                    let (field, ty) = self.udts.field(udt, property).ok_or_else(|| {
                        unsupported(format!("the field \"{property}\""), node.pos)
                    })?;
                    let guard = self.guarded(object);
                    let object = self.bare_object(object)?;
                    tails.types.push(ty);
                    return Ok(Expr::Field {
                        object: Box::new(object),
                        udt,
                        field,
                        guard,
                    });
                }
            }
        }
        if let ExprKind::Index { object, index } = &node.kind {
            if let Some(expr) = self.returned_history(object, index, node.pos, tails, nested)? {
                return Ok(expr);
            }
        }
        // A branch's `return` leaves the built-in series inside operators
        // as series objects (§4 T74, as a switch statement's discriminant,
        // T65): only the operators that convert them to their value are
        // accepted; a bare one is read (`return $.get(close, 0)`), and the
        // arguments of a call are written as anywhere else.
        if nested
            && !matches!(
                node.kind,
                ExprKind::Switch(_)
                    | ExprKind::Ident { .. }
                    | ExprKind::Tuple(_)
                    | ExprKind::Call { .. }
            )
            && !self.raw_operand(node)
        {
            return Err(unsupported(
                "a built-in series inside an operator of a function's branch value",
                node.pos,
            ));
        }
        let saved = std::mem::replace(&mut self.funcs.return_expr, !nested);
        let tuple = self.returned_tuple_call(node, Cx::STATEMENT);
        self.funcs.return_expr = saved;
        if let Some((expr, types)) = tuple? {
            if let Some(list) = self.tuple_types.as_mut() {
                list.push(types);
            }
            tails.types.push(Ty::Unknown);
            return Ok(expr);
        }
        match &node.kind {
            ExprKind::Tuple(items) => {
                // `na` in a returned tuple literal is written `$.get(na, 0)`:
                // the `na` helper object itself (§4 T77, probe).
                if let Some(item) = items.iter().find(|i| is_na(i)) {
                    return Err(unsupported(
                        "na as an element of a tuple a function returns",
                        item.pos,
                    ));
                }
                // A function, a type or an enum itself is one there.
                if let Some(item) = items.iter().find(|i| {
                    i.pinets_ident().is_some_and(|n| {
                        self.lookup(&n).is_none()
                            // `spelled` has named a function that is no call so.
                            && (self.funcs.declared(n.strip_suffix("_var").unwrap_or(&n))
                                || self.udts.by_name.contains_key(&n)
                                || self.udts.enums.contains_key(&n))
                    })
                }) {
                    return Err(unsupported(
                        "a function or a type itself in a tuple a function returns",
                        item.pos,
                    ));
                }
                let saved = std::mem::replace(&mut self.funcs.return_expr, true);
                let lowered = self.expr(e, Cx::STATEMENT);
                self.funcs.return_expr = saved;
                let (expr, _) = lowered?;
                tails.types.push(Ty::Unknown);
                Ok(Expr::Tuple(vec![expr]))
            }
            ExprKind::Switch(sw) => {
                // The function's own `switch` is its `return (() => {…})()`:
                // all of it is walked twice, the arms' blocks too (§4 T84,
                // probe); not a branch's.
                let saved = std::mem::replace(&mut self.funcs.return_expr, !nested);
                let unwrapped = std::mem::replace(&mut self.funcs.unwrapped, true);
                let v = self.switch_value(sw, node.pos, false);
                self.funcs.return_expr = saved;
                self.funcs.unwrapped = unwrapped;
                let v = v?;
                tails.raw |= v.raw;
                tails.types.push(v.ty);
                Ok(v.expr)
            }
            ExprKind::ForRange(_) | ExprKind::ForIn(_) | ExprKind::While(_) => Err(unsupported(
                "a loop as the last statement of a function",
                node.pos,
            )),
            _ => {
                // The function's own `return` (not a branch's) is walked
                // twice by the transformer (§4 T84).
                let saved = std::mem::replace(&mut self.funcs.return_expr, !nested);
                let v = self.value(e, Cx::STATEMENT, false);
                self.funcs.return_expr = saved;
                let v = v?;
                tails.raw |= v.raw;
                tails.types.push(v.ty);
                Ok(v.expr)
            }
        }
    }

    /// Where a chain of members and calls calls a method of the script, or
    /// `copy()`.
    fn method_in_chain(&self, e: &ast::Expr) -> Option<ast::Pos> {
        let mut at = e.pinets_node();
        loop {
            at = match &at.kind {
                ExprKind::Member { object, .. } | ExprKind::Index { object, .. } => {
                    object.pinets_node()
                }
                ExprKind::Call { callee, .. } => match &callee.pinets_node().kind {
                    ExprKind::Member { property, .. }
                        if self.funcs.is_method(property) || property == "copy" =>
                    {
                        return Some(at.pos)
                    }
                    ExprKind::Member { object, .. } => object.pinets_node(),
                    ExprKind::Ident { name, .. } => {
                        return self.funcs.is_method(name).then_some(at.pos)
                    }
                    _ => return None,
                },
                _ => return None,
            }
        }
    }

    /// `f(x) => ta.kc(x, 3, 2)`, `g(x) => f(x)`: a call of a built-in that
    /// returns a tuple, a request of one, or a call of a function known to.
    pub(crate) fn returned_tuple_call(
        &mut self,
        node: &ast::Expr,
        cx: Cx,
    ) -> Result<Option<(Expr, Vec<Ty>)>, CompileError> {
        let ExprKind::Call { callee, args, .. } = &node.kind else {
            return Ok(None);
        };
        if self.is_request(callee) {
            return match self.gives_tuple(node, 0) {
                true => self.security_tuple(node, args, false).map(Some),
                false => Ok(None),
            };
        }
        let Some(name) = crate::lower::callee_name(callee) else {
            return Ok(None);
        };
        if let Some(target) = self.user_target(node, &name) {
            // Lowered once to learn what it returns: only for a function
            // whose last statement is a tuple or such a call.
            let declared = self.funcs.declared.get(&target.0).cloned();
            if !declared.is_some_and(|d| self.ends_lazy_calls(&d.decl, 0)) {
                return Ok(None);
            }
            let call = self.user_call(node, target, args, cx)?;
            return match call.tuple {
                Some(types) => Ok(Some((call.expr, types))),
                None => Err(unsupported(
                    format!("{name}() with branches that are not tuples"),
                    node.pos,
                )),
            };
        }
        let Some(def) = pine_std::ta::function(&name) else {
            return Ok(None);
        };
        let bands = def.name == "ta.vwap" && args.len() == 3;
        if !bands && !matches!(def.returns, pine_std::ta::Returns::Tuple(_)) {
            return Ok(None);
        }
        let (expr, n) = self.ta_tuple_call(node, def, args, cx)?;
        Ok(Some((expr, vec![Ty::Float; n])))
    }

    /// Whether a function returns a tuple, from what it ends in.
    fn ends_lazy_calls(&self, f: &ast::FunctionDecl, depth: u32) -> bool {
        fn tail<'a>(stmts: &'a [ast::Stmt], out: &mut Vec<&'a ast::Expr>) {
            match stmts.last().map(|s| &s.kind) {
                Some(AstStmt::Expr(e)) => out.push(e.pinets_node()),
                Some(AstStmt::If(i)) => {
                    tail(&i.then, out);
                }
                Some(AstStmt::Sequence(s)) => tail(s, out),
                _ => {}
            }
        }
        let mut ends = Vec::new();
        tail(&f.body, &mut ends);
        ends.iter().any(|e| self.gives_tuple(e, depth))
    }

    /// Whether an expression's value is a tuple, from how it is written.
    fn gives_tuple(&self, e: &ast::Expr, depth: u32) -> bool {
        match &e.pinets_node().kind {
            ExprKind::Tuple(_) => true,
            ExprKind::Call { callee, args, .. } => {
                let Some(name) = crate::lower::callee_name(callee) else {
                    return false;
                };
                if self.is_request(callee) {
                    let named =
                        |a: &&ast::Arg| a.name.as_ref().is_some_and(|n| n.text == "expression");
                    let third = args.get(2).filter(|a| a.name.is_none());
                    let operand = args.iter().find(named).or(third);
                    return depth < 8
                        && operand.is_some_and(|a| self.gives_tuple(&a.value, depth + 1));
                }
                if let Some(d) = self.funcs.declared.get(&name) {
                    return depth < 8 && self.ends_lazy_calls(&d.decl, depth + 1);
                }
                name == "ta.vwap" && args.len() == 3
                    || pine_std::ta::function(&name)
                        .is_some_and(|d| matches!(d.returns, pine_std::ta::Returns::Tuple(_)))
            }
            _ => false,
        }
    }

    /// A function's value written `x[k]` (§4 T74, probes):
    /// - as the function's own last statement, the history of a variable
    ///   (global or local, not a parameter) is a record of its current
    ///   value on this path read `k` back (`const p1 = $.param($.get(x, 0));
    ///   return $.get(p1, k)`), without the entry capture;
    /// - as the value of a branch of the last `if` statement, the reference
    ///   stays a JavaScript member (`return $.get(x, 0)[k]`, `return
    ///   close[k]`, `return p[k]`): `undefined` (NaN once returned) for a
    ///   literal offset, a computed member the sandbox refuses otherwise.
    pub(crate) fn returned_history(
        &mut self,
        object: &ast::Expr,
        index: &ast::Expr,
        pos: Pos,
        tails: &mut Tails,
        nested: bool,
    ) -> Result<Option<Expr>, CompileError> {
        let ExprKind::Ident { name, .. } = &object.pinets_node().kind else {
            if nested {
                return Err(unsupported(
                    "the history of an expression as a function's branch value",
                    pos,
                ));
            }
            return Ok(None);
        };
        let binding = self.lookup(name).cloned();
        if nested {
            let ty = match &binding {
                Some(b) => b.ty(),
                None => match BuiltinSeries::from_name(name) {
                    Some(s) if s.is_int() => Ty::Int,
                    Some(_) => Ty::Float,
                    None => return Err(unsupported(format!("the name \"{name}\""), pos)),
                },
            };
            if matches!(ty, Ty::Str | Ty::Color | Ty::Unknown) {
                return Err(unsupported(
                    "the history of this value as a function's branch value",
                    pos,
                ));
            }
            let member = self.raw_member(binding.as_ref(), index);
            tails.types.push(ty);
            return Ok(Some(member));
        }
        let Some(Binding::Slot { slot, ty, .. }) = binding else {
            return Ok(None);
        };
        if self.is_parameter(slot) {
            return Ok(None);
        }
        let (offset, need) = self.offset(index, 5000, pos.line, Cx::STATEMENT)?;
        let current = Expr::Read {
            slot,
            offset: Offset::Const(0.0),
        };
        let (record, temp) = self.record(current, true);
        self.need_history(record, need);
        tails.types.push(ty);
        Ok(Some(Expr::RecordRead {
            slot: record,
            temp,
            offset,
        }))
    }

    /// `x[k]` left a JavaScript member (§4 T74, T75): of a slot's value or
    /// of a JavaScript local, `undefined` (a TypeError when that is
    /// `undefined` itself: `TupleGet`), the slot being read; of a series
    /// object (a parameter, a built-in), `undefined`. A computed offset is a
    /// member the sandbox refuses.
    fn raw_member(&mut self, binding: Option<&Binding>, index: &ast::Expr) -> Expr {
        let k = match crate::lower::literal_offset(index, 5000) {
            Some(k) => k,
            None => {
                self.sandbox_error("dynamic computed member access is not allowed");
                0.0
            }
        };
        let value = match binding {
            Some(Binding::Slot { slot, .. }) if !self.is_parameter(*slot) => Expr::Read {
                slot: *slot,
                offset: Offset::Const(0.0),
            },
            Some(Binding::Local { local, .. }) => Expr::Local(*local),
            _ => return Expr::Const(Value::Undef),
        };
        Expr::TupleGet {
            tuple: Box::new(value),
            index: k as usize,
        }
    }

    /// An `if` statement ending a function: each branch returns its value.
    fn if_statement_tail(
        &mut self,
        s: &ast::IfStmt,
        line: u32,
        body: &mut Body,
        tails: &mut Tails,
    ) -> Result<(), CompileError> {
        let mut records = Vec::new();
        let kind = self.if_chain(s, Tail::Function, tails, &mut records, true)?;
        self.push_records(records);
        self.finish(kind, line, body);
        Ok(())
    }

    // -----------------------------------------------------------------
    // Captures.

    /// Inside a function, the capture of `bar_index` or of a global slot for
    /// its history (`stockScopeFunctionHistory`): the frame slot
    /// `$argument_<key>`, made on first use.
    pub(crate) fn capture(&mut self, capture: Capture) -> Option<u32> {
        self.funcs.cx.as_ref()?;
        let key = match capture {
            Capture::BarIndex => "bar_index".to_string(),
            Capture::Flag(i) => self.environment_name(i).to_string(),
            Capture::Global(g) => {
                let info = &self.slots[g as usize];
                let container = if info.kind == SlotKind::Var {
                    "var"
                } else {
                    "let"
                };
                format!("{container}.{}", info.name)
            }
        };
        if let Some(&slot) = self.funcs.cx.as_ref()?.capture_keys.get(&key) {
            return Some(slot);
        }
        let slot = self.new_slot(format!("$argument_{key}"), SlotKind::Let);
        let cx = self.funcs.cx.as_mut()?;
        cx.capture_keys.insert(key, slot);
        cx.captures.push((slot, capture));
        Some(slot)
    }

    /// Whether `slot` is a global variable of the script read from inside a
    /// function (`$.let.glb1_x`): its history is captured.
    pub(crate) fn captured_global(&self, slot: u32) -> bool {
        self.funcs.cx.is_some() && {
            let info = &self.slots[slot as usize];
            info.func.is_none() && info.name.starts_with("glb") && info.kind != SlotKind::Record
        }
    }

    /// A parameter's slot (parameters are not assignable).
    pub(crate) fn is_parameter(&self, slot: u32) -> bool {
        self.funcs
            .cx
            .as_ref()
            .is_some_and(|cx| cx.params.contains(&slot))
    }
}

/// `bar_index` named in a history offset that is not the literal 0 (the
/// capture's trigger, `offset.type === "Literal" && offset.value === 0`).
pub(crate) fn literal_zero(index: &ast::Expr) -> bool {
    matches!(index.pinets_node().kind, ExprKind::Number { value, .. } if value == 0.0)
}

/// A literal default value: its constant and type.
/// `color.red`, `math.pi`, `ta.tr`: where the generated JavaScript leaves such
/// a name alone it is the function that reads the value (§4 T86).
fn is_getter(e: &ast::Expr) -> bool {
    matches!(&e.pinets_node().kind, ExprKind::Member { object, .. }
        if matches!(object.pinets_ident().as_deref(), Some("color" | "math" | "ta")))
}

fn default_value(e: &ast::Expr) -> Option<(Expr, Ty)> {
    let e = e.pinets_node();
    Some(match &e.kind {
        ExprKind::Number { value, raw } => (
            Expr::Const(Value::Num(*value)),
            if raw.contains(['.', 'e', 'E']) {
                Ty::Float
            } else {
                Ty::Int
            },
        ),
        ExprKind::Bool(b) => (Expr::Const(Value::Bool(*b)), Ty::Bool),
        ExprKind::Unary {
            op: UnaryOp::Neg,
            operand,
        } => match &operand.pinets_node().kind {
            ExprKind::Number { value, raw } => (
                Expr::Const(Value::Num(-*value)),
                if raw.contains(['.', 'e', 'E']) {
                    Ty::Float
                } else {
                    Ty::Int
                },
            ),
            _ => return None,
        },
        _ if is_na(e) => (Expr::Const(Value::NA), Ty::Na),
        // A JavaScript default parameter holding the literal (a colour is
        // already upper case `#RRGGBBAA`, the lexer's).
        ExprKind::String { value, .. } => (Expr::Const(Value::str(value)), Ty::Str),
        ExprKind::Color { value, .. } => (Expr::Const(Value::str(value)), Ty::Color),
        _ => return None,
    })
}

/// A function body with its comma sequences flattened (PineTS flattens
/// them into the body).
pub(crate) fn flatten(stmts: &[ast::Stmt]) -> Vec<&ast::Stmt> {
    let mut out = Vec::new();
    for s in stmts {
        match &s.kind {
            AstStmt::Sequence(items) => out.extend(flatten(items)),
            _ => out.push(s),
        }
    }
    out
}

/// Whether the last statement may end without a value (an `if` without
/// `else` somewhere along its branches): the call is then NaN.
fn falls_off(stmts: &[ast::Stmt]) -> bool {
    let Some(last) = stmts.last() else {
        return true;
    };
    match &last.kind {
        AstStmt::If(s) => if_falls_off(s),
        AstStmt::Sequence(items) => falls_off(items),
        AstStmt::Expr(_) | AstStmt::VarDecl(_) | AstStmt::Assign(_) => false,
        _ => true,
    }
}

fn if_falls_off(s: &ast::IfStmt) -> bool {
    falls_off(&s.then)
        || match s.otherwise.as_deref() {
            None => true,
            Some(ast::Else::Block(b)) => falls_off(b),
            Some(ast::Else::If(inner)) => if_falls_off(inner),
        }
}

/// `BuiltinSeries::BarIndex` as written (`bar_index`, not shadowed).
pub(crate) fn is_bar_index(me: &Lowering, e: &ast::Expr) -> bool {
    matches!(&e.pinets_node().kind, ExprKind::Ident { name, .. }
        if name == "bar_index" && me.lookup(name).is_none()
            && BuiltinSeries::from_name(name) == Some(BuiltinSeries::BarIndex))
}

/// An argument whose root is `and`/`or`.
pub(crate) fn logical_root(e: &ast::Expr) -> bool {
    matches!(
        e.pinets_node().kind,
        ExprKind::Binary {
            op: ast::BinaryOp::And | ast::BinaryOp::Or,
            ..
        }
    )
}

/// A history reference that is a direct operand of the `and`/`or` operators
/// at the root of an argument (§4 T75).
pub(crate) fn logical_history_operand(e: &ast::Expr) -> bool {
    match &e.pinets_node().kind {
        ExprKind::Binary {
            op: ast::BinaryOp::And | ast::BinaryOp::Or,
            left,
            right,
        } => {
            logical_history_operand(left) || logical_history_operand(right) || {
                let direct = |x: &ast::Expr| matches!(x.pinets_node().kind, ExprKind::Index { .. });
                direct(left) || direct(right)
            }
        }
        _ => false,
    }
}
