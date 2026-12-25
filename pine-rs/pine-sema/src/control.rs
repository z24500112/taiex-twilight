// SPDX-License-Identifier: AGPL-3.0-only

//! Control flow (DESIGN.md §1.10, M2 phase 3): `if` statements, `switch`,
//! `for … to … by`, `while`, `break`/`continue`, `once`, tuple
//! declarations, as PineTS's code generator writes them with the site's
//! patches (`web/pine-execution-build.ts:425-470`, `pine-booleans.ts`).
//! Blocks with a value are statements by then (`blocks.rs`), but for an
//! `if` of one expression a branch, a `?:`.

use std::rc::Rc;

use pine_std::Ty;
use pine_syntax::ast::{self, Else, ExprKind, StmtKind as AstStmt};
use pine_vm::ir::{Body, Expr, ForLoop, Offset, SlotKind, Step, StmtKind};
use pine_vm::ops::UnOp;
use pine_vm::Value;

use crate::lower::{unsupported, Binding, Cx, Lowering};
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
    /// Its value is the function's: a tuple goes in one more.
    Function,
}

/// The types of the values a function gives.
#[derive(Default)]
pub(crate) struct Tails {
    pub types: Vec<Ty>,
}

impl Lowering {
    // -----------------------------------------------------------------
    // Blocks.

    /// A nested block of statements with a scope of its own.
    fn block(
        &mut self,
        stmts: &[ast::Stmt],
        prefix: &'static str,
        tail: Tail,
        tails: &mut Tails,
    ) -> Result<Body, CompileError> {
        self.nested(|me| {
            me.push_scope(prefix);
            let mut body = Body::default();
            let result = me.tail_statements(stmts, tail, tails, &mut body);
            me.scopes.pop();
            result.map(|()| body)
        })
    }

    /// Statements whose last one gives a value as `tail` says: an expression, what
    /// an assignment or a declaration sets, what the branches of an `if` give.
    pub(crate) fn tail_statements(
        &mut self,
        stmts: &[ast::Stmt],
        tail: Tail,
        tails: &mut Tails,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        for (i, stmt) in stmts.iter().enumerate() {
            if tail == Tail::None || i + 1 < stmts.len() {
                self.statement(stmt, body)?;
                continue;
            }
            let value = match &stmt.kind {
                AstStmt::Expr(e) => match self.void_tail(e, stmt.line, tails, body)? {
                    Some(nothing) => nothing,
                    None => self.function_value(e, tails)?,
                },
                AstStmt::If(inner) => {
                    let mut records = Vec::new();
                    let kind = self.if_chain(inner, tail, tails, &mut records, true)?;
                    self.push_records(records);
                    self.finish(kind, stmt.line, body);
                    continue;
                }
                AstStmt::Assign(_) | AstStmt::VarDecl(_) => self.set_value(stmt, tails, body)?,
                AstStmt::Tuple(_) | AstStmt::Sequence(_) => {
                    return Err(unsupported(
                        "this declaration as the value of a block",
                        stmt.start,
                    ))
                }
                _ => {
                    self.statement(stmt, body)?;
                    continue;
                }
            };
            self.finish(StmtKind::Return(value), stmt.line, body);
        }
        Ok(())
    }

    /// The value of an assignment or a declaration at the end of a block: what it
    /// sets.
    pub(crate) fn set_value(
        &mut self,
        stmt: &ast::Stmt,
        tails: &mut Tails,
        body: &mut Body,
    ) -> Result<Expr, CompileError> {
        let name = match &stmt.kind {
            AstStmt::Assign(a) => {
                if let Some(value) = self.field_set_value(a, stmt, body, tails)? {
                    return Ok(value);
                }
                match &a.target.kind {
                    ExprKind::Ident { name, .. } => name.clone(),
                    _ => unreachable!("a name"),
                }
            }
            AstStmt::VarDecl(d) => d.declarators.last().expect("a name").name.text.clone(),
            _ => unreachable!("a name is set"),
        };
        self.statement(stmt, body)?;
        let (value, ty) = match self.lookup(&name) {
            Some(Binding::Slot { slot, ty, .. }) => {
                let (slot, offset) = (*slot, Offset::Const(0.0));
                (Expr::Read { slot, offset }, *ty)
            }
            Some(Binding::Local { local, ty, .. }) => (Expr::Local(*local), *ty),
            None => {
                return Err(unsupported(
                    format!("\"{name}\" as the value of a block"),
                    stmt.start,
                ))
            }
        };
        tails.types.push(ty);
        Ok(value)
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

    pub(crate) fn push_records(&mut self, records: Vec<Step>) {
        for step in records {
            self.prelude.push(step);
            self.origins.push(0);
        }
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
        let (e, ty) = self.expr(&reassociate(test), cx)?;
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
        records: &mut Vec<Step>,
        test: impl FnOnce(&mut Self) -> Result<Expr, CompileError>,
    ) -> Result<Expr, CompileError> {
        let saved = self.redirected_records.replace(Vec::new());
        let test = test(self);
        let taken = std::mem::replace(&mut self.redirected_records, saved);
        records.extend(taken.unwrap_or_default());
        test
    }

    /// An `if` statement with its `else if` chain: the first test is hoisted
    /// into the current prelude; each `else if` is an `else` block holding
    /// the next `if` with its own prelude, except for history records,
    /// which go ahead of the whole statement (`records`, §1.5 rule 5).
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
            self.chained_test(records, |me| me.condition(&s.test, Cx::STATEMENT))?
        };
        let then = self.block(&s.then, "if", tail, tails)?;
        let otherwise = match s.otherwise.as_deref() {
            None => None,
            Some(Else::Block(stmts)) => Some(self.block(stmts, "els", tail, tails)?),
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

    // -----------------------------------------------------------------
    // Loops.

    /// `for i = from to to [by step]` as a statement.
    pub(crate) fn for_statement(&mut self, f: &ast::ForRange) -> Result<StmtKind, CompileError> {
        let mut tails = Tails::default();
        self.for_loop(f, &mut |me, stmts, body| {
            me.tail_statements(stmts, Tail::None, &mut tails, body)
        })
    }

    /// The loop itself; `body` lowers the body's statements.
    pub(crate) fn for_loop(
        &mut self,
        f: &ast::ForRange,
        body: &mut LowerBody<'_>,
    ) -> Result<StmtKind, CompileError> {
        let name = &f.var.text;
        self.check_loop_name(name, f.var.pos)?;
        let header = |me: &mut Self, e: &ast::Expr| -> Result<(Expr, Ty), CompileError> {
            let saved = std::mem::replace(&mut me.no_records, true);
            let r = me.expr(&reassociate(e), Cx::BOUND);
            me.no_records = saved;
            let (e2, ty) = r?;
            if !ty.is_numeric() {
                return Err(unsupported(format!("a {} loop bound", ty.name()), e.pos));
            }
            Ok((e2, ty))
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
        let (from, from_ty) = header(self, &f.from)?;
        let counter = self.new_local(&f.var.text);
        let bind = |me: &mut Self, ty: Ty| {
            me.push_scope("for");
            let key = me.binding_key(name);
            me.bind(
                name,
                Binding::Local {
                    local: counter,
                    ty,
                    declared: None,
                    key,
                    counter: true,
                },
            );
        };
        // `for i = 0 to i`: the end is the counter itself, whatever is named so
        // around the loop.
        let outer = self.lookup(name).is_some();
        if outer {
            bind(self, from_ty);
        }
        let ends = header(self, &f.to).and_then(|(to, _)| {
            Ok(match &f.step {
                Some(s) => {
                    let (e, ty) = header(self, s)?;
                    (to, Some(e), ty)
                }
                None => (to, None, Ty::Int),
            })
        });
        if outer {
            self.scopes.pop();
        }
        let (to, step, step_ty) = ends?;
        let ty = if from_ty == Ty::Int && step_ty == Ty::Int {
            Ty::Int
        } else {
            Ty::Float
        };
        let loop_body = self.nested(|me| {
            bind(me, ty);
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
        let mut tails = Tails::default();
        self.while_loop(w, &mut |me, stmts, body| {
            me.tail_statements(stmts, Tail::None, &mut tails, body)
        })
    }

    /// A request in the condition stays there and is made at every test.
    pub(crate) fn while_loop(
        &mut self,
        w: &ast::While,
        body: &mut LowerBody<'_>,
    ) -> Result<StmtKind, CompileError> {
        let saved = std::mem::replace(&mut self.no_records, true);
        let outer = std::mem::replace(&mut self.loop_test, true);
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
            me.push_scope("whl");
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
            me.push_scope("if");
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
            me.push_scope("if");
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

    /// `[a, b] = <call>`: a tuple slot (`glb1_temp_N`) holding
    /// `$.toTuple(value, n)`, then each name from its element.
    pub(crate) fn tuple_declaration(
        &mut self,
        t: &ast::TupleDecl,
        stmt: &ast::Stmt,
        body: &mut Body,
    ) -> Result<(), CompileError> {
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
                return self.finish_tuple(t, stmt, body, expr, vec![vec![Ty::Float; n]]);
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
                return self.finish_tuple(t, stmt, body, expr, vec![types]);
            }
        }
        // `[a, b] = f(x)`: the function returns `[[a, b]]`.
        let Some(call) = self.tuple_call(t.init.pinets_node())? else {
            return Err(unsupported("a tuple from this expression", t.init.pos));
        };
        let Some(types) = call.tuple else {
            return Err(unsupported(
                "a tuple from a function that returns no tuple",
                t.init.pos,
            ));
        };
        self.finish_tuple(t, stmt, body, call.expr, vec![types])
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
                    ExprKind::Member {
                        object, property, ..
                    } => Some((object, property)),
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
        value: Expr,
        literals: Vec<Vec<Ty>>,
    ) -> Result<(), CompileError> {
        let arity = t.names.len();
        if literals.is_empty() || literals.iter().any(|l| l.len() != arity) {
            return Err(unsupported(
                "a tuple whose branches are not tuples of its size",
                t.init.pos,
            ));
        }
        let (prefix, serial) = (self.scope().prefix, self.scope().serial);
        let temp_name = format!("{prefix}{serial}_temp_{}", self.tuple_temps);
        self.tuple_temps += 1;
        let temp = self.new_slot(temp_name, SlotKind::Let);
        self.finish(
            StmtKind::Init {
                slot: temp,
                value: Expr::ToTuple {
                    value: Box::new(value),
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
