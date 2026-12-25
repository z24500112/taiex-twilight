// SPDX-License-Identifier: AGPL-3.0-only

//! Control flow (DESIGN.md §1.10, M2 phase 3): `if` statements and
//! if-expressions, `switch`, `for … to … by`, `while`, `break`/`continue`,
//! loops used as values, `once`, tuple declarations, as PineTS's code
//! generator writes them (`generateIfStatementWithAssignment`,
//! `generateIIFEIfBlock`, `generateSwitchExpression`,
//! `generateSwitchAsIfElse`, `generateLoopAsExpression`) and the site's
//! patches (`web/pine-execution-build.ts:425-470`, `pine-booleans.ts`).

use std::collections::HashSet;
use std::rc::Rc;

use pine_std::Ty;
use pine_syntax::ast::{self, Else, ElseExpr, ExprKind, Pos, StmtKind as AstStmt};
use pine_vm::ir::{Body, Expr, ForLoop, Offset, SlotKind, Step, Stmt, StmtKind};
use pine_vm::ops::UnOp;
use pine_vm::{BuiltinSeries, Value};

use crate::lower::{needs_iife, single_value, unsupported, Binding, Cx, Lowering, Storage, Valued};
use crate::reassoc::reassociate;
use crate::CompileError;

/// Lowers a loop's body statements into a body.
pub(crate) type LowerBody<'a> =
    dyn FnMut(&mut Lowering, &[ast::Stmt], &mut Body) -> Result<(), CompileError> + 'a;

/// What the last statement of a block does.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Tail {
    /// Nothing: a plain statement.
    None,
    /// `x = <value>` (the declaration form of an if-expression).
    Assign(u32),
    /// `return <value>` (an IIFE).
    Return,
    /// `return <value>` of an IIFE whose value is discarded (a switch
    /// statement): a raw built-in series does not matter there.
    Discard,
    /// `return <value>` of a user function (`func.rs`): an assignment
    /// returns its variable (`$.set(x, v); return $.get(x, 0)`).
    Function,
    /// The body of a loop ending a user function: the value goes to its
    /// `__loopValue` slot (`$.set(lv, v)`; after an assignment or a
    /// declaration, `$.set(lv, $.get(x, 0))`).
    LoopValue(u32),
    /// The body of a `var` declaration's loop: `_$0 = {value: v}; break`,
    /// in every branch of a last `if` too.
    VarLoop(u32),
}

/// The values of the tails of an if/switch, their types and whether any is
/// a raw built-in series.
#[derive(Default)]
pub(crate) struct Tails {
    pub types: Vec<Ty>,
    pub raw: bool,
}

impl Tails {
    fn ty(&self) -> Ty {
        let mut it = self.types.iter().copied();
        let Some(first) = it.next() else {
            return Ty::Unknown;
        };
        it.fold(first, Ty::join)
    }
}

/// Where a loop's value goes.
#[derive(Clone, Copy, PartialEq, Eq)]
pub(crate) enum LoopUse {
    /// A declaration's, an expression's.
    Value,
    /// A `var` declaration's.
    Var,
    /// An assignment's (`x := for …`): the transformer leaves an IIFE with a
    /// loop to its ordinary walk, so that the loop's variables are slots
    /// (`$.let.for1_q`) and names are unwrapped (§4 T179). Its `__result` is
    /// registered as a
    /// variable of the scope, which the values of later loops there use too,
    /// without starting it at NaN (§4 T144).
    Assigned,
}

impl Lowering {
    // -----------------------------------------------------------------
    // Blocks.

    /// A nested block of statements with a scope of its own.
    fn block(
        &mut self,
        stmts: &[ast::Stmt],
        storage: Storage,
        prefix: &'static str,
        tail: Tail,
        tails: &mut Tails,
    ) -> Result<Body, CompileError> {
        self.nested(|me| {
            me.push_scope(storage, prefix);
            let mut body = Body::default();
            let result = me.tail_statements(stmts, tail, tails, &mut body);
            me.scopes.pop();
            result.map(|()| body)
        })
    }

    /// Statements whose last one is handled as `tail` says
    /// (`generateNestedIfWithAssignments`/`generateNestedIfWithReturns`): an
    /// expression is assigned or returned, an `if` statement gets the same
    /// treatment in each branch, anything else is a statement.
    pub(crate) fn tail_statements(
        &mut self,
        stmts: &[ast::Stmt],
        tail: Tail,
        tails: &mut Tails,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        // A loop at the end gives its value through a variable.
        let taken_apart;
        let mut stmts = stmts;
        if !matches!(tail, Tail::None | Tail::VarLoop(_))
            && stmts.last().is_some_and(crate::trailing::is_loop)
        {
            if crate::trailing::assigns_member(stmts) {
                return Err(unsupported(
                    "an assignment to a field as a loop's value",
                    stmts[stmts.len() - 1].start,
                ));
            }
            if let Some(valued) = crate::trailing::valued(stmts, &mut self.funcs.loop_values) {
                taken_apart = valued;
                stmts = &taken_apart;
            }
        }
        for (i, stmt) in stmts.iter().enumerate() {
            let last = i + 1 == stmts.len();
            if !last || tail == Tail::None {
                self.statement(stmt, body)?;
                continue;
            }
            if let Tail::VarLoop(result) = tail {
                let looped = |kind: ExprKind| ast::Expr {
                    kind,
                    pos: stmt.start,
                    group_start: None,
                };
                let inner;
                let e = match &stmt.kind {
                    AstStmt::Expr(e) => e,
                    AstStmt::If(inner) => {
                        let mut records = Vec::new();
                        let kind = self.if_chain(inner, tail, tails, &mut records, true)?;
                        self.push_records(records);
                        self.finish(kind, stmt.line, body);
                        continue;
                    }
                    AstStmt::ForRange(f) => {
                        inner = looped(ExprKind::ForRange(f.clone()));
                        &inner
                    }
                    AstStmt::While(w) => {
                        inner = looped(ExprKind::While(w.clone()));
                        &inner
                    }
                    AstStmt::ForIn(f) => {
                        inner = looped(ExprKind::ForIn(f.clone()));
                        &inner
                    }
                    _ => {
                        return Err(unsupported(
                            "this statement ending a var loop's body",
                            stmt.start,
                        ))
                    }
                };
                let v = self.value(e, Cx::STATEMENT, true)?;
                tails.types.push(v.ty);
                tails.raw |= v.raw;
                let set = StmtKind::SetLocal {
                    local: result,
                    value: Expr::Tuple(vec![v.expr]),
                };
                self.finish(set, stmt.line, body);
                self.finish(StmtKind::Break, stmt.line, body);
                continue;
            }
            if let Tail::LoopValue(lv) = tail {
                let value = match &stmt.kind {
                    AstStmt::Expr(e) if self.void_drawing_call(e) => self
                        .void_tail(e, stmt.line, tails, body)?
                        .expect("a drawing's call"),
                    AstStmt::Expr(e) => {
                        let v = self.value(e, Cx::STATEMENT, false)?;
                        if v.raw {
                            return Err(unsupported(
                                "a built-in series object as a loop's value",
                                e.pos,
                            ));
                        }
                        tails.types.push(v.ty);
                        v.expr
                    }
                    AstStmt::Assign(a) if !matches!(a.target.kind, ExprKind::Ident { .. }) => self
                        .field_set_value(a, stmt, body, tails)?
                        .expect("a field"),
                    AstStmt::Assign(_) | AstStmt::VarDecl(_) => {
                        let name = match &stmt.kind {
                            AstStmt::Assign(a) => match &a.target.kind {
                                ExprKind::Ident { name, .. } => name.clone(),
                                _ => String::new(),
                            },
                            AstStmt::VarDecl(d) if d.declarators.len() == 1 => {
                                d.declarators[0].name.text.clone()
                            }
                            _ => {
                                return Err(unsupported(
                                    "several declarations ending a loop",
                                    stmt.start,
                                ))
                            }
                        };
                        self.statement(stmt, body)?;
                        let Some(Binding::Slot { slot, ty, .. }) = self.lookup(&name).cloned()
                        else {
                            return Err(unsupported(
                                format!("a loop of a function ending with \"{name}\""),
                                stmt.start,
                            ));
                        };
                        tails.types.push(ty);
                        Expr::Read {
                            slot,
                            offset: Offset::Const(0.0),
                        }
                    }
                    AstStmt::If(inner) => {
                        let mut records = Vec::new();
                        let kind = self.if_chain(inner, tail, tails, &mut records, true)?;
                        self.push_records(records);
                        self.finish(kind, stmt.line, body);
                        continue;
                    }
                    // A loop in it that gives nothing.
                    _ if crate::trailing::is_loop(stmt) => {
                        self.statement(stmt, body)?;
                        continue;
                    }
                    _ => {
                        return Err(unsupported(
                            "this statement ending a loop of a function",
                            stmt.start,
                        ))
                    }
                };
                self.finish(StmtKind::Set { slot: lv, value }, stmt.line, body);
                continue;
            }
            if tail == Tail::Function {
                match &stmt.kind {
                    AstStmt::Expr(e) => {
                        let value = match self.void_tail(e, stmt.line, tails, body)? {
                            Some(nothing) => nothing,
                            None => self.function_value(e, tails, true)?,
                        };
                        self.finish(StmtKind::Return(value), stmt.line, body);
                        continue;
                    }
                    AstStmt::Assign(a) => {
                        if let Some(value) = self.field_set_value(a, stmt, body, tails)? {
                            self.finish(StmtKind::Return(value), stmt.line, body);
                            continue;
                        }
                        self.statement(stmt, body)?;
                        let name = match &a.target.kind {
                            ExprKind::Ident { name, .. } => name.clone(),
                            _ => String::new(),
                        };
                        self.return_slot(&name, a.target.pos, stmt.line, body, tails)?;
                        continue;
                    }
                    _ => {}
                }
            }
            match &stmt.kind {
                AstStmt::Expr(e)
                    if matches!(tail, Tail::Return | Tail::Discard)
                        && self.void_drawing_call(e) =>
                {
                    let nothing = self
                        .void_tail(e, stmt.line, tails, body)?
                        .expect("a drawing's call");
                    self.finish(StmtKind::Return(nothing), stmt.line, body);
                }
                AstStmt::Expr(e) => {
                    if tail == Tail::Discard && self.bare_records {
                        self.bare_record_names(e);
                    }
                    // In a function, a switch statement's arm returning
                    // `x[k]` returns a record of `x` (no entry capture;
                    // §4 T74, probe); the value is discarded. Not inside an
                    // IIFE, where it is captured as anywhere else.
                    if tail == Tail::Discard
                        && self.funcs.current.is_some()
                        && self.scope().storage != Storage::Local
                    {
                        if let ExprKind::Index { object, index } = &e.pinets_node().kind {
                            let mut ignored = Tails::default();
                            if let Some(expr) =
                                self.returned_history(object, index, e.pos, &mut ignored, false)?
                            {
                                self.finish(StmtKind::Return(expr), stmt.line, body);
                                continue;
                            }
                        }
                    }
                    // §4 T126: the arms of a switch statement at a
                    // function's top level return their values through the
                    // transform of a function's `return` (walked twice).
                    let twice = tail == Tail::Discard && self.discard_twice;
                    let saved_twice = self.funcs.return_expr;
                    self.funcs.return_expr |= twice;
                    let v = self.value(e, Cx::STATEMENT, tail == Tail::Return);
                    self.funcs.return_expr = saved_twice;
                    let v = v?;
                    let tail = if tail == Tail::Discard {
                        Tail::Return
                    } else {
                        tail
                    };
                    tails.types.push(v.ty);
                    match tail {
                        Tail::Assign(slot) => {
                            if v.raw {
                                return Err(unsupported(
                                    "assigning a built-in series returned by a switch, if or loop",
                                    e.pos,
                                ));
                            }
                            self.finish(
                                StmtKind::Set {
                                    slot,
                                    value: v.expr,
                                },
                                stmt.line,
                                body,
                            );
                        }
                        Tail::Return => {
                            tails.raw |= v.raw;
                            self.finish(StmtKind::Return(v.expr), stmt.line, body);
                        }
                        Tail::None
                        | Tail::Discard
                        | Tail::Function
                        | Tail::LoopValue(_)
                        | Tail::VarLoop(_) => {
                            unreachable!()
                        }
                    }
                }
                AstStmt::If(inner) => {
                    let mut records = Vec::new();
                    let kind = self.if_chain(inner, tail, tails, &mut records, true)?;
                    self.push_records(records);
                    self.finish(kind, stmt.line, body);
                }
                AstStmt::Assign(a) => match tail {
                    // `x = b = v`: the inner assignment's target is left
                    // as a bare JavaScript name.
                    Tail::Assign(_) => {
                        if let Some(value) = self.field_set_value(a, stmt, body, tails)? {
                            let Tail::Assign(slot) = tail else {
                                unreachable!()
                            };
                            self.finish(StmtKind::Set { slot, value }, stmt.line, body);
                            continue;
                        }
                        self.undeclared(&a.target)?;
                        self.statement(stmt, body)?;
                    }
                    Tail::Return | Tail::Discard => {
                        let value = match self.field_set_value(a, stmt, body, tails)? {
                            Some(value) => value,
                            None => self.assignment_value(a, stmt.start)?,
                        };
                        self.finish(StmtKind::Return(value), stmt.line, body);
                    }
                    Tail::None | Tail::Function | Tail::LoopValue(_) | Tail::VarLoop(_) => {
                        unreachable!()
                    }
                },
                AstStmt::VarDecl(_) | AstStmt::Tuple(_) | AstStmt::Sequence(_) => {
                    return Err(unsupported(
                        "a declaration as the value of an if/switch",
                        stmt.start,
                    ))
                }
                _ => self.statement(stmt, body)?,
            }
        }
        Ok(())
    }

    /// The JavaScript error of an assignment nested in another one
    /// (`__result = s = …`, `x = b = …`): the inner target stays a bare name
    /// the sandbox does not know (`Undeclared identifier "s"`), unless it is
    /// a JavaScript local.
    fn undeclared(&mut self, target: &ast::Expr) -> Result<(), CompileError> {
        let Some(name) = target.pinets_ident() else {
            return Err(unsupported(
                "an assignment to a field as a value here",
                target.pos,
            ));
        };
        self.sandbox_error(format!("Undeclared identifier \"{name}\""));
        Ok(())
    }

    /// `obj.f = v` as a value: what goes into the field. `None`: the target is
    /// a name.
    pub(crate) fn field_set_value(
        &mut self,
        a: &ast::Assign,
        stmt: &ast::Stmt,
        body: &mut Body,
        tails: &mut Tails,
    ) -> Result<Option<Expr>, CompileError> {
        if matches!(a.target.kind, ExprKind::Ident { .. }) {
            return Ok(None);
        }
        let mut kind = self.assignment_kind(a, stmt.start)?;
        let StmtKind::SetField {
            udt, field, into, ..
        } = &mut kind
        else {
            return Err(unsupported("this assignment as a value", stmt.start));
        };
        tails.types.push(self.udts.type_of(*udt, *field));
        let local = self.new_local("");
        *into = Some(local);
        self.finish(kind, stmt.line, body);
        Ok(Some(Expr::Local(local)))
    }

    /// An assignment used as a value: `$.set(...)` is `undefined`, a local's
    /// `t = v` is `v`.
    fn assignment_value(&mut self, a: &ast::Assign, pos: Pos) -> Result<Expr, CompileError> {
        Ok(match self.assignment_kind(a, pos)? {
            StmtKind::Set { slot, value } => Expr::SetSlot {
                slot,
                value: Box::new(value),
            },
            StmtKind::SetLocal { local, value } => Expr::AssignLocal {
                local,
                value: Box::new(value),
            },
            _ => unreachable!(),
        })
    }

    /// §4 T83: the discarded value of a switch statement's arm that is a
    /// history record `(e)[k]` keeps the names of `e` bare: the sandbox
    /// refuses the first variable (not a JavaScript local or parameter).
    fn bare_record_names(&mut self, e: &ast::Expr) {
        let ExprKind::Index { object, index } = &e.pinets_node().kind else {
            return;
        };
        let object = object.pinets_node();
        // `x[i]` with a tagged offset stays a computed member there.
        if let ExprKind::Ident { name, .. } = &object.kind {
            let limit = if self.lookup(name).is_none()
                && crate::lower::PRICE_SERIES.contains(&name.as_str())
            {
                10000
            } else {
                5000
            };
            if crate::lower::literal_offset(index, limit).is_none() {
                self.sandbox_error("dynamic computed member access is not allowed");
            }
            return;
        }
        if matches!(
            object.kind,
            ExprKind::Ident { .. }
                | ExprKind::Member { .. }
                | ExprKind::Number { .. }
                | ExprKind::Bool(_)
                | ExprKind::String { .. }
                | ExprKind::Color { .. }
                | ExprKind::Index { .. }
        ) {
            return;
        }
        // The member is looked at before the names inside it.
        if crate::lower::literal_offset(index, 5000).is_none() {
            self.sandbox_error("dynamic computed member access is not allowed");
            return;
        }
        if let Some(name) = self.first_slot_name(object) {
            self.sandbox_error(format!("Undeclared identifier \"{name}\""));
        }
    }

    pub(crate) fn push_records(&mut self, records: Vec<Step>) {
        for step in records {
            self.prelude.push(step);
            self.origins.push(0);
        }
    }

    /// Runs `f` as the body of a JavaScript IIFE: a prelude, a scope (with
    /// `storage`) and no enclosing loop of its own.
    fn iife(
        &mut self,
        storage: Storage,
        f: impl FnOnce(&mut Self) -> Result<Body, CompileError>,
    ) -> Result<Body, CompileError> {
        self.nested(|me| {
            let in_loop = std::mem::replace(&mut me.in_loop, false);
            let arm_tail = std::mem::replace(&mut me.arm_tail, false);
            me.push_scope(storage, "iife");
            let result = f(me);
            me.scopes.pop();
            me.in_loop = in_loop;
            me.arm_tail = arm_tail;
            result
        })
    }

    /// Whether a value may stand where a bool does: the type checks passed
    /// (`front`), and JavaScript takes any value (`ta.change(cond)` is a
    /// number, §4 T37). A bare `na` or built-in series there would be an
    /// object.
    pub(crate) fn conditional(&self, ty: Ty, e: &ast::Expr) -> bool {
        let node = e.pinets_node();
        ty == Ty::Bool
            || matches!(ty, Ty::Int | Ty::Float | Ty::Unknown)
                && !matches!(&node.kind, ExprKind::Ident { name, .. }
                    if self.lookup(name).is_none())
    }

    /// A bool condition.
    fn condition(&mut self, test: &ast::Expr, cx: Cx) -> Result<Expr, CompileError> {
        self.in_test += 1;
        let lowered = self.expr(&reassociate(test), cx);
        self.in_test -= 1;
        let (e, ty) = lowered?;
        if !self.conditional(ty, test) {
            return Err(unsupported(format!("a {} condition", ty.name()), test.pos));
        }
        Ok(e)
    }

    // -----------------------------------------------------------------
    // if.

    pub(crate) fn if_statement(
        &mut self,
        s: &ast::IfStmt,
        line: u32,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        let mut records = Vec::new();
        let mut tails = Tails::default();
        let kind = self.if_chain(s, Tail::None, &mut tails, &mut records, true)?;
        self.push_records(records);
        self.finish(kind, line, body);
        Ok(())
    }

    /// The test of an `else if`, in the prelude of the `else` block it is
    /// alone in; what goes ahead of the whole statement goes to `records`.
    fn chained_test(
        &mut self,
        test: &ast::Expr,
        tail: Tail,
        records: &mut Vec<Step>,
    ) -> Result<Expr, CompileError> {
        let returned = self.arm_tail && tail != Tail::None;
        if self.nested_storage() == Storage::Local && !returned {
            let test = self.condition(test, Cx::STATEMENT)?;
            records.append(&mut self.prelude);
            self.origins.clear();
            return Ok(test);
        }
        let saved = self.redirected_records.replace(Vec::new());
        let test = self.condition(test, Cx::STATEMENT);
        let taken = std::mem::replace(&mut self.redirected_records, saved);
        records.extend(taken.unwrap_or_default());
        test
    }

    /// An `if` statement with its `else if` chain: the first test is hoisted
    /// into the current prelude; each `else if` is an `else` block holding
    /// the next `if` with its own prelude, except for history records,
    /// which go ahead of the whole statement (`records`, §1.5 rule 5).
    /// Among the locals of an IIFE (a loop value's body, a switch value's
    /// arm) nothing makes that block, unless the statement ends a switch's
    /// arm: every call of every test goes ahead (§4 T169).
    pub(crate) fn if_chain(
        &mut self,
        s: &ast::IfStmt,
        tail: Tail,
        tails: &mut Tails,
        records: &mut Vec<Step>,
        top: bool,
    ) -> Result<StmtKind, CompileError> {
        let test = if top {
            self.condition(&s.test, Cx::STATEMENT)?
        } else {
            self.chained_test(&s.test, tail, records)?
        };
        let storage = self.nested_storage();
        let then = self.block(&s.then, storage, "if", tail, tails)?;
        let otherwise = match s.otherwise.as_deref() {
            None => None,
            Some(Else::Block(stmts)) => Some(self.block(stmts, storage, "els", tail, tails)?),
            Some(Else::If(inner)) => {
                let line = inner.start.line;
                Some(self.nested(|me| {
                    let kind = me.if_chain(inner, tail, tails, records, false)?;
                    let mut body = Body::default();
                    me.finish(kind, line, &mut body);
                    Ok(body)
                })?)
            }
        };
        Ok(StmtKind::If {
            test,
            then,
            otherwise,
        })
    }

    /// An if-expression as a value: `test ? a : b` when every branch is one
    /// expression (§4 T4), an IIFE otherwise.
    pub(crate) fn if_value(
        &mut self,
        ifx: &ast::IfExpr,
        pos: Pos,
        cx: Cx,
        tail: bool,
    ) -> Result<Valued, CompileError> {
        if needs_iife(ifx) {
            return self.if_iife(ifx, pos);
        }
        let test = self.condition(&ifx.test, cx)?;
        let branch = |me: &mut Self, stmts: &[ast::Stmt]| -> Result<Valued, CompileError> {
            match single_value(stmts) {
                Some(e) => me.value(e, cx.lazy(), tail),
                None => match stmts {
                    [ast::Stmt {
                        kind: AstStmt::Assign(a),
                        ..
                    }] => {
                        me.undeclared(&a.target)?;
                        Ok(Valued::plain((Expr::Const(Value::Undef), Ty::Unknown)))
                    }
                    _ => Err(unsupported(
                        "an if-expression branch that is not a value",
                        pos,
                    )),
                },
            }
        };
        let then_ast = single_value(&ifx.then);
        let mut then = branch(self, &ifx.then)?;
        let (mut otherwise, otherwise_ast) = match &ifx.otherwise {
            None => (None, None),
            Some(ElseExpr::If(e)) => (Some(self.value(e, cx.lazy(), tail)?), Some(e)),
            Some(ElseExpr::Block(stmts)) => (Some(branch(self, stmts)?), single_value(stmts)),
        };
        let ty = match &otherwise {
            Some(o) => then.ty.join(o.ty),
            None => then.ty,
        };
        // A string if-expression writes its literal `na` branches as `""`
        // (`pine-booleans.ts:670-676`).
        if then_ast.is_some_and(|e| self.is_empty_string(e)) {
            then.expr = Expr::Const(Value::str(""));
        }
        if let (Some(o), Some(e)) = (otherwise.as_mut(), otherwise_ast) {
            if self.is_empty_string(e) {
                o.expr = Expr::Const(Value::str(""));
            }
        }
        let otherwise_expr = match otherwise {
            Some(o) => {
                then.raw |= o.raw;
                o.expr
            }
            // An else-less if-expression is `null`, `false` for a bool one
            // (`pine-booleans.ts:667-668`).
            None if self.front.false_ifs.contains(&pos) => Expr::Const(Value::Bool(false)),
            None => Expr::Const(Value::Null),
        };
        Ok(Valued {
            expr: Expr::Cond {
                test: Box::new(test),
                then: Box::new(then.expr),
                otherwise: Box::new(otherwise_expr),
            },
            ty,
            raw: then.raw,
        })
    }

    /// `(() => { if (test) {…; return v} else {…; return w} })()`
    /// (`generateIIFEIfBlock`); no `else` returns `false`.
    fn if_iife(&mut self, ifx: &ast::IfExpr, pos: Pos) -> Result<Valued, CompileError> {
        let mut tails = Tails::default();
        let body = self.iife(Storage::Local, |me| {
            let test = me.condition(&ifx.test, Cx::STATEMENT)?;
            let then = me.block(&ifx.then, Storage::Local, "if", Tail::Return, &mut tails)?;
            let otherwise = match &ifx.otherwise {
                None => Body {
                    stmts: vec![Stmt {
                        prelude: Vec::new(),
                        kind: StmtKind::Return(Expr::Const(Value::Bool(false))),
                        line: pos.line,
                    }],
                },
                Some(ElseExpr::If(e)) => me.nested(|me| {
                    let v = me.value(e, Cx::STATEMENT, true)?;
                    tails.types.push(v.ty);
                    tails.raw |= v.raw;
                    let mut body = Body::default();
                    me.finish(StmtKind::Return(v.expr), e.pos.line, &mut body);
                    Ok(body)
                })?,
                Some(ElseExpr::Block(stmts)) => {
                    me.block(stmts, Storage::Local, "els", Tail::Return, &mut tails)?
                }
            };
            let mut body = Body::default();
            me.finish(
                StmtKind::If {
                    test,
                    then,
                    otherwise: Some(otherwise),
                },
                pos.line,
                &mut body,
            );
            Ok(body)
        })?;
        Ok(Valued {
            expr: Expr::Block(Box::new(body)),
            ty: tails.ty(),
            raw: tails.raw,
        })
    }

    /// A declaration whose value is an if-expression with statements
    /// (`generateIfStatementWithAssignment`): an `if` statement assigning the
    /// variable at the end of each branch; no `else` assigns `false`; an
    /// `else if` assigns the value of the rest of the chain.
    pub(crate) fn if_assign(
        &mut self,
        ifx: &ast::IfExpr,
        pos: Pos,
        slot: u32,
        line: u32,
        body: &mut Body,
    ) -> Result<Ty, CompileError> {
        let mut tails = Tails::default();
        let test = self.condition(&ifx.test, Cx::STATEMENT)?;
        let storage = self.nested_storage();
        let then = self.block(&ifx.then, storage, "if", Tail::Assign(slot), &mut tails)?;
        let otherwise = match &ifx.otherwise {
            None => Body {
                stmts: vec![Stmt {
                    prelude: Vec::new(),
                    kind: StmtKind::Set {
                        slot,
                        value: Expr::Const(Value::Bool(false)),
                    },
                    line: pos.line,
                }],
            },
            Some(ElseExpr::If(e)) => self.nested(|me| {
                let v = me.value(e, Cx::STATEMENT, false)?;
                if v.raw {
                    return Err(unsupported(
                        "assigning a built-in series returned by a switch, if or loop",
                        e.pos,
                    ));
                }
                tails.types.push(v.ty);
                let mut body = Body::default();
                me.finish(
                    StmtKind::Set {
                        slot,
                        value: v.expr,
                    },
                    e.pos.line,
                    &mut body,
                );
                Ok(body)
            })?,
            Some(ElseExpr::Block(stmts)) => {
                self.block(stmts, storage, "els", Tail::Assign(slot), &mut tails)?
            }
        };
        self.finish(
            StmtKind::If {
                test,
                then,
                otherwise: Some(otherwise),
            },
            line,
            body,
        );
        Ok(tails.ty())
    }

    /// The carry-if rewrite's `if (test) { x = v }`.
    pub(crate) fn carry_if_statement(
        &mut self,
        ifx: &ast::IfExpr,
        slot: u32,
        line: u32,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        let test = self.condition(&ifx.test, Cx::STATEMENT)?;
        let value = single_value(&ifx.then).expect("a carry-if has one expression");
        let then = self.nested(|me| {
            let v = me.value(value, Cx::STATEMENT, false)?;
            let mut body = Body::default();
            me.finish(
                StmtKind::Set {
                    slot,
                    value: v.expr,
                },
                value.pos.line,
                &mut body,
            );
            Ok(body)
        })?;
        self.finish(
            StmtKind::If {
                test,
                then,
                otherwise: None,
            },
            line,
            body,
        );
        Ok(())
    }

    // -----------------------------------------------------------------
    // switch.

    /// A switch as an IIFE (`generateSwitchExpression`,
    /// `generateSwitchAsIfElseIIFE`): the discriminant's and the arms'
    /// hoisted parts first, then the arms in order (`===` against the
    /// discriminant, or the arms' conditions), a missing default returning
    /// `false` for a bool switch, `""` when every arm is a string literal,
    /// na otherwise. `statement`: a switch statement with a discriminant,
    /// whose arms declare slots of the enclosing block.
    pub(crate) fn switch_value(
        &mut self,
        sw: &ast::SwitchExpr,
        pos: Pos,
        statement: bool,
    ) -> Result<Valued, CompileError> {
        if sw.cases.is_empty() {
            return Err(unsupported("an empty switch", pos));
        }
        if let Some(i) = sw.cases.iter().position(|c| c.test.is_none()) {
            if i + 1 != sw.cases.len() {
                return Err(unsupported("a switch default arm before other arms", pos));
            }
            if i == 0 {
                return Err(unsupported("a switch with only a default arm", pos));
            }
        }
        let storage = match (statement, self.scope().storage) {
            (false, _) => Storage::Local,
            (true, Storage::Slot | Storage::Shared) => Storage::ArmSlot,
            // Inside an IIFE, a switch statement's arms declare JavaScript
            // `let`s, like a switch value's (probe).
            (true, Storage::Local) => Storage::Local,
            // Nested in another switch statement's arm: the same enclosing
            // block's slots (probe).
            (true, Storage::ArmSlot) => Storage::ArmSlot,
            (true, _) => Storage::Refuse,
        };
        let mut tails = Tails::default();
        // §4 T83: a switch statement's arms (not at a function's top level)
        // return a history record's expression with bare names.
        // So is a switch statement written directly in an arm of such a
        // switch (probe: `f() => switch … => switch … => (12 - v0)[2]`).
        // Nor one inside an IIFE (a loop value, a tuple-valued `if`: phase-5
        // large comparison `seed 5` script 373, probe).
        let function_top = self.funcs.current.is_some() && self.scopes.len() == 2
            || self
                .exempt_switches
                .contains(&(sw as *const ast::SwitchExpr as usize))
            || self.scope().storage == Storage::Local;
        if function_top {
            for case in &sw.cases {
                for stmt in &case.body {
                    if let ast::StmtKind::Expr(e) = &stmt.kind {
                        if let ExprKind::Switch(inner) = &e.pinets_node().kind {
                            self.exempt_switches
                                .insert(&**inner as *const ast::SwitchExpr as usize);
                        }
                    }
                }
            }
        }
        // §4 T126: a switch statement with a discriminant directly in a
        // function's body (or directly in an arm of one) returns its arms'
        // values through a twice-walked `return`.
        let twice_arms = statement
            && sw.discriminant.is_some()
            && self.funcs.current.is_some()
            && (self.scopes.len() == 2
                || self
                    .exempt_switches
                    .contains(&(sw as *const ast::SwitchExpr as usize)));
        let saved_bare = std::mem::replace(&mut self.bare_records, statement && !function_top);
        let saved_twice = std::mem::replace(&mut self.discard_twice, twice_arms);
        let body = self.iife(Storage::Local, |me| {
            let mut body = Body::default();
            // The discriminant and every arm's test, hoisted at the start.
            let discriminant = match &sw.discriminant {
                Some(d) => {
                    if statement && !me.raw_safe(d) {
                        return Err(unsupported(
                            "a switch statement over an expression of built-in series",
                            d.pos,
                        ));
                    }
                    me.no_bare_series(d)?;
                    let (e, ty) = me.expr(&reassociate(d), Cx::STATEMENT)?;
                    // An object is no number to `===`.
                    if ty.is_trades() {
                        return Err(unsupported("a switch over a count of trades", d.pos));
                    }
                    Some((me.new_local(""), e))
                }
                None => None,
            };
            let mut tests = Vec::with_capacity(sw.cases.len());
            for case in &sw.cases {
                let Some(t) = &case.test else {
                    tests.push(None);
                    continue;
                };
                if statement && discriminant.is_some() && !me.raw_safe(t) {
                    return Err(unsupported(
                        "a switch statement arm over an expression of built-in series",
                        t.pos,
                    ));
                }
                me.no_bare_series(t)?;
                let (e, ty) = me.expr(&reassociate(t), Cx::STATEMENT)?;
                if ty.is_trades() || discriminant.is_none() && !me.conditional(ty, t) {
                    return Err(unsupported(format!("a {} switch arm", ty.name()), t.pos));
                }
                tests.push(Some(e));
            }
            let kind = match discriminant {
                Some((local, value)) => {
                    let d = local;
                    me.finish(StmtKind::SetLocal { local, value }, pos.line, &mut body);
                    Some(d)
                }
                None => {
                    me.finish(
                        StmtKind::Expr(Expr::Const(Value::Undef)),
                        pos.line,
                        &mut body,
                    );
                    None
                }
            };
            // The arms, as an if chain.
            let mut arms: Vec<(Option<Expr>, Body)> = Vec::with_capacity(sw.cases.len());
            for (case, test) in sw.cases.iter().zip(tests) {
                let arm = me.arm(&case.body, storage, statement, &mut tails, pos)?;
                let test = test.map(|t| match kind {
                    Some(d) => Expr::StrictEq {
                        left: Box::new(Expr::Local(d)),
                        right: Box::new(t),
                    },
                    None => t,
                });
                arms.push((test, arm));
            }
            let mut chain: Option<Body> = None;
            while let Some((test, arm)) = arms.pop() {
                chain = Some(match test {
                    None => arm,
                    Some(test) => Body {
                        stmts: vec![Stmt {
                            prelude: Vec::new(),
                            kind: StmtKind::If {
                                test,
                                then: arm,
                                otherwise: chain,
                            },
                            line: pos.line,
                        }],
                    },
                });
            }
            me.bare_records = false;
            body.stmts.extend(chain.expect("arms").stmts);
            if sw.cases.iter().all(|c| c.test.is_some()) {
                let default = if me.front.boolean_switches.contains(&pos) {
                    Value::Bool(false)
                } else {
                    switch_default(sw)
                };
                body.stmts.push(Stmt {
                    prelude: Vec::new(),
                    kind: StmtKind::Return(Expr::Const(default)),
                    line: pos.line,
                });
            }
            Ok(body)
        });
        self.bare_records = saved_bare;
        self.discard_twice = saved_twice;
        let body = body?;
        Ok(Valued {
            expr: Expr::Block(Box::new(body)),
            ty: tails.ty(),
            raw: tails.raw,
        })
    }

    /// A switch arm's body: its last statement returns its value; an `if`
    /// statement last returns from its branches, then `null`; anything else
    /// returns `null`.
    fn arm(
        &mut self,
        stmts: &[ast::Stmt],
        storage: Storage,
        statement: bool,
        tails: &mut Tails,
        pos: Pos,
    ) -> Result<Body, CompileError> {
        let Some(last) = stmts.last() else {
            return Err(unsupported("an empty switch arm", pos));
        };
        let returns_null = matches!(
            last.kind,
            AstStmt::If(_) | AstStmt::ForRange(_) | AstStmt::ForIn(_) | AstStmt::While(_)
        ) || matches!(last.kind, AstStmt::Break | AstStmt::Continue);
        if matches!(last.kind, AstStmt::VarDecl(_) | AstStmt::Tuple(_)) {
            return Err(unsupported(
                "a declaration as a switch arm's value",
                last.start,
            ));
        }
        // A switch statement's value is discarded.
        let tail = if statement {
            Tail::Discard
        } else {
            Tail::Return
        };
        let statement_arm = statement;
        self.statement_arms += u32::from(statement_arm);
        let arm_tail = std::mem::replace(&mut self.arm_tail, true);
        let body = self.block(stmts, storage, "sw", tail, tails);
        self.arm_tail = arm_tail;
        self.statement_arms -= u32::from(statement_arm);
        let mut body = body?;
        if returns_null {
            body.stmts.push(Stmt {
                prelude: Vec::new(),
                kind: StmtKind::Return(Expr::Const(Value::Null)),
                line: last.line,
            });
        }
        Ok(body)
    }

    /// A switch statement without discriminant: an `if`/`else if` chain of
    /// plain blocks (`generateSwitchAsIfElse`).
    pub(crate) fn switch_statement_chain(
        &mut self,
        sw: &ast::SwitchExpr,
        line: u32,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        if sw.cases.is_empty() {
            return Err(unsupported("an empty switch", Pos::new(line, 1)));
        }
        if let Some(i) = sw.cases.iter().position(|c| c.test.is_none()) {
            if i + 1 != sw.cases.len() || i == 0 {
                return Err(unsupported("this switch default arm", Pos::new(line, 1)));
            }
        }
        let mut records = Vec::new();
        let kind = self.switch_chain(&sw.cases, &mut records, true, line)?;
        self.push_records(records);
        self.finish(kind, line, body);
        Ok(())
    }

    fn switch_chain(
        &mut self,
        cases: &[ast::SwitchCase],
        records: &mut Vec<Step>,
        top: bool,
        line: u32,
    ) -> Result<StmtKind, CompileError> {
        let case = &cases[0];
        let test_ast = case.test.as_ref().expect("a test");
        let test = if top {
            self.condition(test_ast, Cx::STATEMENT)?
        } else {
            self.chained_test(test_ast, Tail::None, records)?
        };
        let storage = self.nested_storage();
        let mut tails = Tails::default();
        let then = self.block(&case.body, storage, "if", Tail::None, &mut tails)?;
        let otherwise = match cases.get(1) {
            None => None,
            Some(next) if next.test.is_none() => {
                Some(self.block(&next.body, storage, "els", Tail::None, &mut tails)?)
            }
            Some(_) => Some(self.nested(|me| {
                let kind = me.switch_chain(&cases[1..], records, false, line)?;
                let mut body = Body::default();
                me.finish(kind, line, &mut body);
                Ok(body)
            })?),
        };
        Ok(StmtKind::If {
            test,
            then,
            otherwise,
        })
    }

    /// A switch statement's discriminant (or arm test) whose built-in series
    /// the generated JavaScript leaves as series objects: safe when they are
    /// only operands of `%`, `-`, `/` or a unary minus (the object then
    /// converts to its current value), or the whole expression.
    fn raw_safe(&self, e: &ast::Expr) -> bool {
        let e = e.pinets_node();
        if !self.mentions_builtin(e) {
            return true;
        }
        match &e.kind {
            ExprKind::Ident { .. } => true,
            _ => self.raw_operand(e),
        }
    }

    pub(crate) fn raw_operand(&self, e: &ast::Expr) -> bool {
        let e = e.pinets_node();
        if !self.mentions_builtin(e) {
            return true;
        }
        match &e.kind {
            ExprKind::Ident { .. } => true,
            ExprKind::Binary {
                op: ast::BinaryOp::Mod | ast::BinaryOp::Sub | ast::BinaryOp::Div,
                left,
                right,
            } => self.raw_operand(left) && self.raw_operand(right),
            ExprKind::Unary {
                op: ast::UnaryOp::Neg,
                operand,
            } => self.raw_operand(operand),
            _ => false,
        }
    }

    /// Whether a built-in series is left as an object there: not `time` and
    /// its like (`$.get(time.__value, 0)`).
    fn mentions_builtin(&self, e: &ast::Expr) -> bool {
        // The arguments of a request are hoisted, written as anywhere else.
        let mut hoisted = HashSet::new();
        crate::walk::expression(e, &mut |x| match &x.kind {
            ExprKind::Call { callee, args, .. } if self.is_hoisted_request(callee) => {
                for a in args {
                    crate::walk::expression(&a.value, &mut |x| {
                        hoisted.insert(crate::order::node_id(x));
                    });
                }
            }
            _ => {}
        });
        let mut found = false;
        crate::walk::expression(e, &mut |x| {
            if let ExprKind::Ident { name, .. } = &x.kind {
                found |= !hoisted.contains(&crate::order::node_id(x))
                    && self.lookup(name).is_none()
                    && BuiltinSeries::from_name(name).is_some_and(|s| !s.is_helper());
            }
        });
        found
    }

    // -----------------------------------------------------------------
    // Loops.

    /// `for i = from to to [by step]` as a statement.
    pub(crate) fn for_statement(&mut self, f: &ast::ForRange) -> Result<StmtKind, CompileError> {
        let storage = self.nested_storage();
        let mut tails = Tails::default();
        self.for_loop(f, storage, &mut |me, stmts, body| {
            me.tail_statements(stmts, Tail::None, &mut tails, body)
        })
    }

    /// The loop itself; `body` lowers the body's statements.
    pub(crate) fn for_loop(
        &mut self,
        f: &ast::ForRange,
        storage: Storage,
        body: &mut LowerBody<'_>,
    ) -> Result<StmtKind, CompileError> {
        let name = &f.var.text;
        self.check_new_name(name, f.var.pos)?;
        if self.lookup(name).is_some() {
            return Err(unsupported(
                format!("a loop counter \"{name}\" shadowing a variable"),
                f.var.pos,
            ));
        }
        let header = |me: &mut Self, e: &ast::Expr| -> Result<(Expr, Ty), CompileError> {
            // `na(x)` there is `$.get(na, 0)(x)`: the na helper is not a
            // function (`$.get(...) is not a function`, §4 T85).
            let mut na_call = false;
            crate::walk::expression(e, &mut |x| {
                if let ExprKind::Call { callee, .. } = &x.kind {
                    if crate::lower::callee_name(callee).as_deref() == Some("na") {
                        na_call = true;
                    }
                }
            });
            if na_call {
                return Err(unsupported("na() in a for loop header", e.pos));
            }
            let saved = std::mem::replace(&mut me.no_records, true);
            let r = me.expr(&reassociate(e), Cx::BOUND);
            me.no_records = saved;
            let (e2, ty) = r?;
            if !ty.counted().is_numeric() {
                return Err(unsupported(format!("a {} loop bound", ty.name()), e.pos));
            }
            Ok((e2, ty.counted()))
        };
        let ordinary = [Some(&f.from), Some(&f.to), f.step.as_ref()].map(|e| {
            let mut found = false;
            crate::walk::expression(e.unwrap_or(&f.from), &mut |x| {
                if let ExprKind::Call { callee, .. } = &x.kind {
                    let name = crate::lower::callee_name(callee);
                    found |= self.is_hoisted_request(callee)
                        || name.is_some_and(|n| self.user_target(x, &n).is_some())
                        || match &callee.pinets_node().kind {
                            ExprKind::Member { property, .. } => self.funcs.is_method(property),
                            _ => false,
                        };
                }
            });
            found
        });
        // `let i = a`: the counter itself starts as the series.
        self.no_bare_series(&f.from)?;
        let (from, from_ty) = header(self, &f.from)?;
        let (to, _) = header(self, &f.to)?;
        let (step, step_ty) = match &f.step {
            Some(s) => {
                let (e, ty) = header(self, s)?;
                (Some(e), ty)
            }
            None => (None, Ty::Int),
        };
        let counter = self.new_local(&f.var.text);
        let ty = if from_ty == Ty::Int && step_ty == Ty::Int {
            Ty::Int
        } else {
            Ty::Float
        };
        let loop_body = self.nested(|me| {
            me.push_scope(storage, "for");
            let key = me.binding_key(name);
            me.bind(
                name,
                Binding::Local {
                    local: counter,
                    ty,
                    declared: None,
                    key,
                    counter: true,
                    iife: storage == Storage::Local,
                },
            );
            let in_loop = std::mem::replace(&mut me.in_loop, true);
            let mut out = Body::default();
            let result = body(me, &f.body, &mut out);
            me.in_loop = in_loop;
            me.scopes.pop();
            result.map(|()| out)
        })?;
        Ok(StmtKind::For(Box::new(ForLoop {
            counter,
            from,
            to,
            step,
            ordinary,
            read: Expr::Local(counter),
            body: loop_body,
        })))
    }

    pub(crate) fn while_statement(&mut self, w: &ast::While) -> Result<StmtKind, CompileError> {
        let storage = self.nested_storage();
        let mut tails = Tails::default();
        self.while_loop(w, storage, &mut |me, stmts, body| {
            me.tail_statements(stmts, Tail::None, &mut tails, body)
        })
    }

    /// A request in the condition stays there and is made at every test. In a
    /// value the transformer leaves as a function in place (`v = while …`, and any
    /// loop within one), it is made ahead of the loop, once, like any other; but
    /// not in the one a function returns (`switch` at its end).
    pub(crate) fn while_loop(
        &mut self,
        w: &ast::While,
        storage: Storage,
        body: &mut LowerBody<'_>,
    ) -> Result<StmtKind, CompileError> {
        let saved = std::mem::replace(&mut self.no_records, true);
        let returned = self.funcs.return_expr || self.funcs.unwrapped;
        let in_place = storage != Storage::Local || returned;
        let outer = std::mem::replace(&mut self.loop_test, in_place);
        let writes = std::mem::take(&mut self.loop_writes);
        crate::walk::statements(&w.body, &mut |s| match &s.kind {
            AstStmt::Assign(a) => {
                if let ExprKind::Ident { name, .. } = &a.target.pinets_node().kind {
                    self.loop_writes.insert(name.clone());
                }
            }
            // Declared again by every pass.
            AstStmt::VarDecl(d) => {
                let names = d.declarators.iter().map(|x| x.name.text.clone());
                self.loop_writes.extend(names);
            }
            _ => {}
        });
        let test = self.condition(&w.test, Cx::WHILE);
        self.loop_writes = writes;
        self.loop_test = outer;
        self.no_records = saved;
        let test = test?;
        let loop_body = self.nested(|me| {
            me.push_scope(storage, "whl");
            let in_loop = std::mem::replace(&mut me.in_loop, true);
            let mut out = Body::default();
            let result = body(me, &w.body, &mut out);
            me.in_loop = in_loop;
            me.scopes.pop();
            result.map(|()| out)
        })?;
        Ok(StmtKind::While {
            test,
            body: loop_body,
        })
    }

    /// A loop used as a value (`generateLoopAsExpression`): an IIFE whose
    /// `__result` takes the body's last expression at each iteration (NaN
    /// without one). `var_init`: a `var x = <loop>` initialiser, whose first
    /// iteration reaching the tail yields `{value}` and breaks.
    pub(crate) fn loop_value(
        &mut self,
        node: &ast::Expr,
        used: LoopUse,
    ) -> Result<Valued, CompileError> {
        let var_init = used == LoopUse::Var;
        let stmts = match &node.kind {
            ExprKind::ForRange(f) => &f.body,
            ExprKind::While(w) => &w.body,
            ExprKind::ForIn(f) => &f.body,
            _ => unreachable!("a loop"),
        };
        if !var_init
            && matches!(
                stmts.last().map(|s| &s.kind),
                Some(AstStmt::Break | AstStmt::Continue)
            )
        {
            // `__result = break`: a syntax error of the generated program.
            return Err(unsupported(
                "a loop value whose body ends in break or continue",
                node.pos,
            ));
        }
        let shared = match used {
            LoopUse::Var => None,
            LoopUse::Assigned => Some(self.loop_result_slot()),
            LoopUse::Value => self.scopes.iter().rev().find_map(|s| s.loop_result),
        };
        let mut tails = Tails::default();
        let storage = match used {
            LoopUse::Assigned => Storage::Slot,
            _ => Storage::Local,
        };
        let body = self.iife(Storage::Local, |me| {
            let result = me.new_local("__result");
            let mut body = Body::default();
            let initial = if var_init { Value::Undef } else { Value::NA };
            let value = Expr::Const(initial);
            let start = match shared {
                Some(slot) if used == LoopUse::Assigned => StmtKind::Init { slot, value },
                // `let __result = NaN`, which nothing reads.
                _ => StmtKind::SetLocal {
                    local: result,
                    value,
                },
            };
            me.finish(start, node.pos.line, &mut body);
            let store = |value: Expr| match shared {
                Some(slot) => StmtKind::Set { slot, value },
                None => StmtKind::SetLocal {
                    local: result,
                    value,
                },
            };
            let mut lower_body = |me: &mut Self,
                                  stmts: &[ast::Stmt],
                                  out: &mut Body|
             -> Result<(), CompileError> {
                if var_init {
                    return me.tail_statements(stmts, Tail::VarLoop(result), &mut tails, out);
                }
                for (i, stmt) in stmts.iter().enumerate() {
                    let last = i + 1 == stmts.len();
                    match (&stmt.kind, last) {
                        (AstStmt::Expr(e), true) => {
                            let v = me.value(e, Cx::STATEMENT, storage == Storage::Local)?;
                            tails.types.push(v.ty);
                            tails.raw |= v.raw;
                            me.finish(store(v.expr), stmt.line, out);
                        }
                        (AstStmt::Assign(a), true) => match me.assignment_kind(a, stmt.start)? {
                            StmtKind::SetLocal { local, value } => {
                                let value = Expr::AssignLocal {
                                    local,
                                    value: Box::new(value),
                                };
                                tails.types.push(Ty::Unknown);
                                me.finish(store(value), stmt.line, out);
                            }
                            other => {
                                me.undeclared(&a.target)?;
                                me.finish(other, stmt.line, out);
                            }
                        },
                        _ => me.statement(stmt, out)?,
                    }
                }
                Ok(())
            };
            let kind = match &node.kind {
                ExprKind::ForRange(f) => me.for_loop(f, storage, &mut lower_body)?,
                ExprKind::While(w) => me.while_loop(w, storage, &mut lower_body)?,
                ExprKind::ForIn(f) => me.for_in(f, storage, &mut lower_body)?,
                _ => unreachable!("a loop"),
            };
            me.finish(kind, node.pos.line, &mut body);
            let value = match shared {
                Some(slot) => Expr::Read {
                    slot,
                    offset: Offset::Const(0.0),
                },
                None => Expr::Local(result),
            };
            me.finish(StmtKind::Return(value), node.pos.line, &mut body);
            Ok(body)
        })?;
        Ok(Valued {
            expr: Expr::Block(Box::new(body)),
            ty: tails.ty(),
            raw: tails.raw,
        })
    }

    // -----------------------------------------------------------------
    // once, tuples.

    /// `once` (PineTS): `var __once_N = false; if (!__once_N) { __once_N :=
    /// true; … }`.
    pub(crate) fn once(
        &mut self,
        o: &ast::Once,
        stmt: &ast::Stmt,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        if !matches!(self.scope().storage, Storage::Slot | Storage::Shared) {
            return Err(unsupported(
                "once inside a switch, if or loop value",
                stmt.start,
            ));
        }
        let name = format!(
            "{}{}___once_{}",
            self.scope().prefix,
            self.scope().serial,
            self.once_count
        );
        self.once_count += 1;
        let flag = self.new_slot(name, SlotKind::Var);
        self.finish(
            StmtKind::InitVar {
                slot: flag,
                value: Expr::Const(Value::Bool(false)),
            },
            stmt.line,
            body,
        );
        let once = |me: &mut Self| -> Result<Body, CompileError> {
            me.push_scope(Storage::Slot, "if");
            let mut out = Body::default();
            me.finish(
                StmtKind::Set {
                    slot: flag,
                    value: Expr::Const(Value::Bool(true)),
                },
                stmt.line,
                &mut out,
            );
            let mut result = Ok(());
            for s in &o.body {
                result = me.statement(s, &mut out);
                if result.is_err() {
                    break;
                }
            }
            me.scopes.pop();
            result.map(|()| out)
        };
        let then = self.nested(|me| {
            let Some(test) = &o.test else {
                return once(me);
            };
            // `if (!done) { if (test) { done := true; … } }`.
            me.push_scope(Storage::Slot, "if");
            let mut out = Body::default();
            let test = me.condition(test, Cx::STATEMENT)?;
            let then = me.nested(once)?;
            let kind = StmtKind::If {
                test,
                then,
                otherwise: None,
            };
            me.finish(kind, stmt.line, &mut out);
            me.scopes.pop();
            Ok(out)
        })?;
        self.finish(
            StmtKind::If {
                test: Expr::Unary {
                    op: UnOp::Not,
                    arg: Box::new(Expr::Read {
                        slot: flag,
                        offset: Offset::Const(0.0),
                    }),
                },
                then,
                otherwise: None,
            },
            stmt.line,
            body,
        );
        Ok(())
    }

    /// `[a, b] = <if/switch>`: a tuple slot (`glb1_temp_N`) holding
    /// `$.toTuple(value, n)`, then each name from its element.
    pub(crate) fn tuple_declaration(
        &mut self,
        t: &ast::TupleDecl,
        stmt: &ast::Stmt,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        // Inside a switch statement (an IIFE) the destructured names stay
        // bare: the sandbox refuses them.
        if self.statement_arms > 0 {
            return Err(unsupported(
                "a tuple declaration inside a switch statement",
                t.open,
            ));
        }
        let arity = t.names.len();
        let mut seen: Vec<&str> = Vec::new();
        for n in &t.names {
            if n.text == "_" {
                continue;
            }
            self.check_new_name(&n.text, n.pos)?;
            if seen.contains(&n.text.as_str()) {
                return Err(unsupported("a tuple declaring a name twice", n.pos));
            }
            seen.push(&n.text);
        }
        let choice;
        let init = match t.init.pinets_node() {
            e if matches!(e.kind, ExprKind::Ternary { .. }) => {
                choice = as_if(e);
                &choice
            }
            e => e,
        };
        // `[m, s, h] = ta.macd(...)`: the built-in returns `[[m, s, h]]` (M2
        // phase 6, `ta.rs`).
        // Its arguments re-associated like any expression (§4 T1; phase-6
        // fuzzer `seed 6` script 313).
        let reassociated = reassociate(&t.init);
        if let ExprKind::Call { callee, args, .. } = &reassociated.pinets_node().kind {
            if let Some(def) = crate::lower::callee_name(callee)
                .filter(|n| !self.funcs.declared(n))
                .and_then(|n| pine_std::ta::function(&n))
            {
                let (expr, n) =
                    self.ta_tuple_call(reassociated.pinets_node(), def, args, Cx::STATEMENT)?;
                if n != arity {
                    return Err(unsupported(
                        "a tuple of another size than the built-in returns",
                        t.init.pos,
                    ));
                }
                return self.finish_tuple(
                    t,
                    stmt,
                    body,
                    Valued::plain((expr, Ty::Unknown)),
                    vec![vec![Ty::Float; n]],
                );
            }
        }
        // `[a, b] = request.security(...)` (M3, `request.rs`).
        if let ExprKind::Call { callee, args, .. } = &reassociated.pinets_node().kind {
            if self.is_request(callee) {
                let (expr, types) = self.security_tuple(reassociated.pinets_node(), args, true)?;
                if types.len() != arity {
                    return Err(unsupported(
                        "a tuple of another size than request.security() gives",
                        t.init.pos,
                    ));
                }
                return self.finish_tuple(
                    t,
                    stmt,
                    body,
                    Valued::plain((expr, Ty::Unknown)),
                    vec![types],
                );
            }
        }
        // `[a, b] = f(x)`: the function returns `[[a, b]]`.
        let user = self.tuple_call(init)?;
        if user.is_none() && self.scope().storage == Storage::Local {
            // The bare series of a tuple written out would stay objects.
            return Err(unsupported(
                "a tuple declaration of this value inside a switch, if or loop value",
                t.open,
            ));
        }
        let (v, literals) = if let Some(call) = user {
            let Some(types) = call.tuple else {
                return Err(unsupported(
                    "a tuple from a function that returns no tuple",
                    t.init.pos,
                ));
            };
            (Valued::plain((call.expr, Ty::Unknown)), vec![types])
        } else {
            if !matches!(
                init.kind,
                ExprKind::If(_)
                    | ExprKind::Switch(_)
                    | ExprKind::ForRange(_)
                    | ExprKind::While(_)
                    | ExprKind::ForIn(_)
            ) {
                return Err(unsupported("a tuple from this expression", t.init.pos));
            }
            let saved = self.tuple_types.replace(Vec::new());
            let v = self.value(init, Cx::STATEMENT, false);
            let literals = std::mem::replace(&mut self.tuple_types, saved).unwrap_or_default();
            (v?, literals)
        };
        if v.raw {
            return Err(unsupported(
                "a tuple from a built-in series returned by a switch or if",
                t.init.pos,
            ));
        }
        self.finish_tuple(t, stmt, body, v, literals)
    }

    /// Among the locals of an IIFE: `let [a, b] = $.toTuple(value, 2)[0]`, no
    /// block and no variable of its own.
    fn finish_local_tuple(
        &mut self,
        t: &ast::TupleDecl,
        stmt: &ast::Stmt,
        body: &mut Body,
        v: Valued,
        literals: Vec<Vec<Ty>>,
    ) -> Result<(), CompileError> {
        let whole = self.new_local("");
        let value = Expr::ToTuple {
            value: Box::new(v.expr),
            arity: t.names.len(),
            names: t.names.iter().map(|n| Rc::from(n.pinets_name())).collect(),
        };
        let set = StmtKind::SetLocal {
            local: whole,
            value,
        };
        self.finish(set, stmt.line, body);
        for (k, n) in t.names.iter().enumerate() {
            if n.text == "_" {
                continue;
            }
            let types = literals.iter().map(|l| l[k]);
            let ty = types.reduce(Ty::join).unwrap_or(Ty::Unknown);
            let local = self.new_local(&n.text);
            let value = Expr::TupleGet {
                tuple: Box::new(Expr::Local(whole)),
                index: k,
            };
            self.finish(StmtKind::SetLocal { local, value }, stmt.line, body);
            let key = self.binding_key(&n.text);
            let ty = self.widened(&key, ty);
            self.learnt.insert(key.clone(), ty);
            self.bind(
                &n.text,
                Binding::Local {
                    local,
                    ty,
                    declared: None,
                    key,
                    counter: false,
                    iife: true,
                },
            );
        }
        Ok(())
    }

    /// The call of a function or method of the script, as the value of a
    /// tuple declaration or the operand of a request; `None` for any other
    /// expression.
    pub(crate) fn tuple_call(
        &mut self,
        init: &ast::Expr,
    ) -> Result<Option<crate::func::Call>, CompileError> {
        Ok(match &init.kind {
            ExprKind::Call { callee, args, .. } => {
                let member = match &callee.pinets_node().kind {
                    ExprKind::Member { object, property } => Some((object, property)),
                    _ => None,
                };
                let method = member.and_then(|(object, property)| {
                    Some((object, self.resolved_method(init, property)?))
                });
                match (method, member) {
                    (Some((object, target)), _) => Some(self.resolved_method_call(
                        init,
                        target,
                        object,
                        args,
                        Cx::STATEMENT,
                    )?),
                    // A method of the script: `x.m(...)`.
                    (None, Some((object, property)))
                        if self.user_method(object, property)
                            && !self.funcs.overloads.contains_key(property) =>
                    {
                        Some(self.method_user_call(init, property, object, args, Cx::STATEMENT)?)
                    }
                    _ => match crate::lower::callee_name(callee)
                        .and_then(|n| self.user_target(init, &n))
                    {
                        Some(target) => Some(self.user_call(init, target, args, Cx::STATEMENT)?),
                        None => None,
                    },
                }
            }
            _ => None,
        })
    }

    /// The tuple slot and the declared names of a tuple declaration.
    fn finish_tuple(
        &mut self,
        t: &ast::TupleDecl,
        stmt: &ast::Stmt,
        body: &mut Body,
        v: Valued,
        literals: Vec<Vec<Ty>>,
    ) -> Result<(), CompileError> {
        let arity = t.names.len();
        if literals.is_empty() || literals.iter().any(|l| l.len() != arity) {
            return Err(unsupported(
                "a tuple whose branches are not tuples of its size",
                t.init.pos,
            ));
        }
        if self.scope().storage == Storage::Local {
            return self.finish_local_tuple(t, stmt, body, v, literals);
        }
        // Like the names, a `for … in` body's is the enclosing block's.
        let owner = self
            .scopes
            .iter()
            .rev()
            .find(|s| s.storage == Storage::Slot);
        let (prefix, serial) = owner.map_or(("glb", 1), |s| (s.prefix, s.serial));
        let temp_name = format!("{prefix}{serial}_temp_{}", self.tuple_temps);
        self.tuple_temps += 1;
        let temp = self.new_slot(temp_name, SlotKind::Let);
        self.finish(
            StmtKind::Init {
                slot: temp,
                value: Expr::ToTuple {
                    value: Box::new(v.expr),
                    arity,
                    names: t.names.iter().map(|n| Rc::from(n.pinets_name())).collect(),
                },
            },
            stmt.line,
            body,
        );
        for (k, n) in t.names.iter().enumerate() {
            if n.text == "_" {
                continue;
            }
            let ty = literals
                .iter()
                .map(|l| l[k])
                .reduce(Ty::join)
                .unwrap_or(Ty::Unknown);
            let slot = self.declaration_slot(n, SlotKind::Let)?;
            self.finish(
                StmtKind::Init {
                    slot,
                    value: Expr::TupleGet {
                        tuple: Box::new(Expr::Read {
                            slot: temp,
                            offset: Offset::Const(0.0),
                        }),
                        index: k,
                    },
                },
                stmt.line,
                body,
            );
            let key = self.binding_key(&n.text);
            let ty = self.widened(&key, ty);
            self.learnt.insert(key.clone(), ty);
            self.bind(
                &n.text,
                Binding::Slot {
                    slot,
                    ty,
                    declared: None,
                    key,
                },
            );
        }
        Ok(())
    }
}

/// `c ? f(x) : g(x)` of tuples: the if-expression that is written so.
fn as_if(e: &ast::Expr) -> ast::Expr {
    let ExprKind::Ternary {
        test,
        then,
        otherwise,
    } = &e.pinets_node().kind
    else {
        return e.clone();
    };
    let branch = |e: &ast::Expr| {
        vec![ast::Stmt {
            kind: AstStmt::Expr(as_if(e)),
            line: e.pos.line,
            start: e.pos,
        }]
    };
    ast::Expr {
        kind: ExprKind::If(Box::new(ast::IfExpr {
            test: (**test).clone(),
            then: branch(then),
            otherwise: Some(ElseExpr::Block(branch(otherwise))),
        })),
        pos: e.pos,
        group_start: None,
    }
}

/// `writeNaForMissingDefault`: `""` when every arm's value is a string
/// literal, na otherwise (a bool switch gives `false`).
fn switch_default(sw: &ast::SwitchExpr) -> Value {
    let all_strings = sw.cases.iter().all(|c| {
        matches!(
            c.body.last().map(|s| &s.kind),
            Some(AstStmt::Expr(e)) if matches!(e.pinets_node().kind, ExprKind::String { .. } | ExprKind::Color { .. })
        )
    });
    if all_strings {
        Value::str("")
    } else {
        Value::NA
    }
}
