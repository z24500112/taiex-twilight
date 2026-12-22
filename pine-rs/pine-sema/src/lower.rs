// SPDX-License-Identifier: AGPL-3.0-only

//! The syntax tree to the IR (DESIGN.md §2.4) for the features of M2 phases
//! 1 to 3: declarations (`var`/`varip` included) and assignments,
//! expressions, `plot()`, the history operator, and the control flow of
//! `control.rs`. Anything else is refused with
//! [`CompileError::Unsupported`], so the host can leave the script to the
//! JavaScript engine.
//!
//! Storage follows the generated JavaScript (DESIGN.md §1.3): a declaration
//! at the top level or in a statement block (`if`, `for`, `while`, `once`,
//! the arms of a `switch` statement without discriminant) is a series slot;
//! one inside an IIFE (the arms of a switch used as a value, an
//! if-expression with statements outside a declaration, a loop used as a
//! value) is a JavaScript `let` without history; the arms of a `switch`
//! statement with a discriminant are an IIFE whose declarations are slots of
//! the enclosing block, shared by name.

use std::collections::{HashMap, HashSet};
use std::rc::Rc;

use pine_std::catalogue::{Accepts, FunctionDef, Returns, Schedule};
use pine_std::Ty;
use pine_syntax::ast::{
    self, AssignOp, BinaryOp, DeclMode, ExprKind, Pos, StmtKind as AstStmt, UnaryOp,
};
use pine_vm::ir::{
    Body, CallSite, Capture, Declaration, Expr, Offset, Program, SlotInfo, SlotKind, Step, Stmt,
    StmtKind, DYNAMIC_HISTORY,
};
use pine_vm::ops::{BinOp, UnOp};
use pine_vm::{BarState, BuiltinFn, BuiltinSeries, Value};

use crate::order::{argument_order, node_id};
use crate::reassoc::reassociate;
use crate::CompileError;

/// Names a script may not redeclare in this phase (the built-ins it can
/// read, and the namespaces).
pub(crate) const RESERVED: &[&str] = &[
    "open",
    "high",
    "low",
    "close",
    "volume",
    "hl2",
    "hlc3",
    "ohlc4",
    "hlcc4",
    "time",
    "time_close",
    "bar_index",
    "last_bar_index",
    "last_bar_time",
    "na",
    "nz",
    "int",
    "float",
    "bool",
    "string",
    "color",
    "math",
    "plot",
    "indicator",
    "barstate",
    "format",
    "true",
    "false",
    "ta",
    "str",
    "array",
    "map",
    "matrix",
    "label",
    "line",
    "box",
    "table",
    "request",
    "input",
    "strategy",
    "syminfo",
    "timeframe",
    "session",
    "chart",
    "runtime",
    "log",
    "alert",
    "alertcondition",
    "fixnan",
    "timestamp",
    "plotshape",
    "plotchar",
    "hline",
    "fill",
    "bgcolor",
    "barcolor",
];

/// The built-in series whose history limit is 10000 (`Qde`,
/// `web/src/pine-request-rules.ts:229-240`); 5000 for anything else.
pub(crate) const PRICE_SERIES: &[&str] = &[
    "open",
    "high",
    "low",
    "close",
    "volume",
    "time",
    "time_close",
    "hl2",
    "hlc3",
    "ohlc4",
    "hlcc4",
];

/// How a call passes an argument written `x[n]` (DESIGN.md §1.4): the
/// generated JavaScript calls the namespace's `param`.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum ArgParam {
    /// `$.param(x, n, 'pN')` (`nz`, `int`, `float`, `bool`): a series is
    /// viewed `n` back, anything else recorded (booleans typed).
    Dollar,
    /// `math.param`: the same without the boolean `beforeStart`.
    Math,
    /// `na.param`, `plot.param`: `Series.from(x).get(n)`, so a value that
    /// is not a series is itself at `n = 0` and na further back.
    Plain,
}

impl ArgParam {
    pub fn of(name: &str) -> ArgParam {
        // `str.param`, `color.param`, `array.param`: `Series.from(x).get(n)`
        // too (no record, no capture of `bar_index`).
        if name == "na"
            || name == "plot"
            || name.starts_with("runtime.")
            || name.starts_with("str.")
            || name.starts_with("color.")
            || name.starts_with("array.")
            || name.starts_with("map.")
            || name.starts_with("matrix.")
        {
            ArgParam::Plain
        } else if name.starts_with("math.") {
            ArgParam::Math
        } else {
            ArgParam::Dollar
        }
    }
}

/// How an expression is evaluated.
#[derive(Clone, Copy, Default, Debug)]
pub(crate) struct Cx {
    /// Inside a lazy operand (a `?:` branch, the right side of `and`/`or`,
    /// a loop header): calls stay in place (DESIGN.md §1.5 rule 3).
    pub lazy: bool,
    /// A loop header or `while` condition: `<`, `<=`, `>`, `>=` are the
    /// native JavaScript operators (§4 T3).
    pub native: bool,
}

impl Cx {
    pub const STATEMENT: Cx = Cx {
        lazy: false,
        native: false,
    };
    pub const HEADER: Cx = Cx {
        lazy: true,
        native: true,
    };

    pub fn lazy(self) -> Cx {
        Cx { lazy: true, ..self }
    }
}

/// Where the declarations of a scope are stored.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Storage {
    /// Series slots of their own (`$.let.if2_x`).
    Slot,
    /// The arms of a `switch` statement with a discriminant: slots of the
    /// enclosing block, by name (`$.let.glb1_t` from any arm).
    ArmSlot,
    /// JavaScript `let`s (inside an IIFE).
    Local,
    /// Not supported (blocks nested in a switch statement's arms).
    Refuse,
}

#[derive(Clone)]
pub(crate) struct Scope {
    pub storage: Storage,
    pub names: HashMap<String, Binding>,
    /// The slots declared by the arms of switch statements in this storage
    /// scope, by name.
    pub arm_slots: HashMap<String, u32>,
    pub serial: u32,
    /// PineTS's scope prefix (`glb`, `if`, `for`, ...), for slot names.
    pub prefix: &'static str,
}

#[derive(Clone, Debug)]
pub(crate) enum Binding {
    Slot {
        slot: u32,
        ty: Ty,
        /// The declared type, which assignments must keep.
        declared: Option<Ty>,
        /// A `const` value for the type checker: a constant initialiser, no
        /// `simple`/`series` annotation, never assigned again.
        constant: bool,
        /// The key of the learnt type.
        key: String,
    },
    Local {
        local: u32,
        ty: Ty,
        declared: Option<Ty>,
        key: String,
        /// A loop counter (not assignable).
        counter: bool,
        /// Declared inside an IIFE (a switch or if value, a loop value):
        /// named in a history offset it is `$.get($.let.x, 0)`, `undefined`.
        iife: bool,
    },
}

impl Binding {
    pub fn ty(&self) -> Ty {
        match self {
            Binding::Slot { ty, .. } | Binding::Local { ty, .. } => *ty,
        }
    }
}

/// A lowered expression and its static type.
pub(crate) type Lowered = (Expr, Ty);

/// A value in a statement position (an initialiser, an assignment, an
/// IIFE's `return`): it may be a JavaScript IIFE, and in a `return` a bare
/// built-in series stays the series object itself (`return close`).
pub(crate) struct Valued {
    pub expr: Expr,
    pub ty: Ty,
    /// The value may be a raw built-in `Series` object (only `$.init` and
    /// `$.initVar` turn it into its value; anywhere else the JavaScript
    /// engine stores or computes with the object itself).
    pub raw: bool,
}

impl Valued {
    pub fn plain((expr, ty): Lowered) -> Valued {
        Valued {
            expr,
            ty,
            raw: false,
        }
    }
}

pub struct Lowering {
    pub(crate) scopes: Vec<Scope>,
    pub(crate) scope_serial: u32,
    /// Variable types from the previous pass (assignments widen them).
    known: HashMap<String, Ty>,
    /// Types learnt in this pass.
    pub(crate) learnt: HashMap<String, Ty>,
    pub(crate) slots: Vec<SlotInfo>,
    pub(crate) sites: Vec<CallSite>,
    pub(crate) temps: u32,
    pub(crate) locals: u32,
    plots: usize,
    /// Built-in variables of `ta` written as arguments inside blocks of the
    /// script body, hoisted to its enclosing statement (§4 T113).
    pub(crate) main_hoists: Vec<Step>,
    /// The same inside function bodies: hoisted ahead of the function's
    /// declaration (a placeholder statement of the script body, by the
    /// declaration's position).
    pub(crate) function_hoists: HashMap<(u32, i32), Vec<Step>>,
    pub(crate) function_hoist_slots: HashMap<(u32, i32), usize>,
    /// The declarations of the functions being lowered (innermost last).
    pub(crate) function_positions: Vec<(u32, i32)>,
    /// The script calls no `indicator()` at its top level.
    no_indicator: bool,
    /// The per-function counters of the bare output calls' ids
    /// (`plotshape#0`, `bgcolor#0`, ...; `getNextBareCallsiteId`).
    bare_ids: HashMap<String, u32>,
    pub(crate) prelude: Vec<Step>,
    /// The syntax node each prelude step comes from ([`order::node_id`]).
    pub(crate) origins: Vec<usize>,
    /// Constant getters inside arguments that the JavaScript engine hoists.
    hoisted_getters: HashSet<usize>,
    decl: Option<Declaration>,
    /// Names assigned with `:=` or a compound operator anywhere.
    assigned: HashSet<String>,
    plot_count: u32,
    /// `isStringVariable` of the code generator: by name, the latest
    /// declaration in source order (`codegen.ts`, `stringVarScopes`).
    pub(crate) string_vars: HashMap<String, bool>,
    /// `x[k]` reads with a literal `k > 0`, by name and position (the
    /// carry-if rewrite, `web/src/pine-booleans.ts:570-631`).
    history_reads: Vec<(String, Pos)>,
    /// Records of an `else if` condition are taken ahead of the whole `if`
    /// statement (§1.5 rule 5).
    pub(crate) redirected_records: Option<Vec<Step>>,
    /// Records are refused (loop headers, `while` conditions).
    pub(crate) no_records: bool,
    /// Inside a loop body (not crossing an IIFE): `break`/`continue` allowed.
    pub(crate) in_loop: bool,
    /// Element types of the tuple literals of the tuple declaration being
    /// lowered (`Some` while one is).
    pub(crate) tuple_types: Option<Vec<Vec<Ty>>>,
    /// The `once` flags declared so far.
    pub(crate) once_count: u32,
    /// Tuple declaration temporaries so far (`glb1_temp_N`).
    pub(crate) tuple_temps: u32,
    /// The first error of the sandbox that validates the generated
    /// JavaScript (`Undeclared identifier "x"`, `dynamic computed member
    /// access is not allowed`): raised when the script is compiled, after
    /// the constant checks, not by `prepare`.
    pub(crate) sandbox: Option<String>,
    /// Inside the arms of switch statements with a discriminant.
    pub(crate) statement_arms: u32,
    /// Inside an if/switch/while condition.
    pub(crate) in_test: u32,
    /// The JavaScript type checker's type of each binding (by key), `None`
    /// when it could not type it (`jstype.rs`).
    pub(crate) js_types: HashMap<String, Option<Ty>>,
    /// Lowering the offset of a history read that is not an argument: an
    /// IIFE's local named there is `$.get($.let.x, 0)` (`undefined`).
    pub(crate) in_offset: bool,
    /// Inside the expression of a `$.param`/`math.param` record (a call's
    /// argument below its root, a history record `(e)[n]`), where the
    /// transformer leaves names unwrapped in a nested history offset
    /// (§4 T60, T72).
    pub(crate) in_param: u32,
    /// Inside the expression of a hoisted (not lazy) `param` record: the
    /// user calls in its lazy operands are not walked twice (§4 T84).
    pub(crate) in_hoisted_param: u32,
    /// Lowering the arms of a switch statement whose discarded values keep
    /// the names of a history record bare (§4 T83).
    pub(crate) bare_records: bool,
    /// The switch statements (by address) whose arms keep their names
    /// (§4 T83: nested directly in a function's top-level switch).
    pub(crate) exempt_switches: HashSet<usize>,
    /// Lowering the arms of a switch statement with a discriminant at a
    /// function's top level (or directly in an arm of one): their returned
    /// values are transformed twice, like the function's own `return`
    /// (§4 T84, T126).
    pub(crate) discard_twice: bool,
    /// User functions (`func.rs`): the declarations by name, their
    /// specialisations, the lowered functions and the one being lowered.
    pub(crate) funcs: crate::func::Functions,
    /// The source names one of the framed built-ins' words
    /// (`stockBuiltinFrames`, [`crate::frames_on`]): user calls and framed
    /// built-ins carry their source frame.
    pub(crate) frames_on: bool,
    /// The names bound while the type checker's view of a user call is
    /// computed (`jstype.rs`).
    pub(crate) js_env: std::cell::RefCell<crate::jstype::JsEnv>,
    /// The names the transformer types `array` or `map` (`collections.rs`).
    pub(crate) static_arrays: HashMap<String, &'static str>,
    /// The names the transformer marks as objects (`udt.rs`).
    pub(crate) js_objects: HashSet<String>,
    /// The `var` slots set to `undefined` every bar (§4 T66).
    pub(crate) destroyed_slots: HashSet<u32>,
    /// Lowering the arguments of `T.new(...)` in a function's own `return`
    /// (§4 T84).
    pub(crate) new_args_twice: bool,

    /// The `array.from` calls written `array.__from_int` (by position).
    pub(crate) from_int: HashSet<(u32, i32)>,
    /// User-defined types (`udt.rs`).
    pub(crate) udts: crate::udt::Udts,
    /// Bindings `constant` for the plot budget whose value the type checker
    /// qualifies `simple` (an initialiser naming `na`, whose qualifier is
    /// `simple`): not constant for tint folding.
    pub(crate) js_nonconst: HashSet<String>,
    /// The stateful built-in sites of the script body (`"_taN"`, `ta.rs`).
    pub(crate) ta_states: u32,
    /// The states of the built-in variables every path shares (`ta.obv`,
    /// key `"obv"`), by name.
    pub(crate) shared_ta: HashMap<&'static str, u32>,
}

pub(crate) fn unsupported(feature: impl Into<String>, pos: Pos) -> CompileError {
    CompileError::Unsupported {
        feature: feature.into(),
        line: pos.line,
        column: pos.column,
    }
}

impl Lowering {
    pub fn new(known: HashMap<String, Ty>, frames_on: bool) -> Lowering {
        Lowering {
            frames_on,
            js_env: Default::default(),
            static_arrays: HashMap::new(),
            js_objects: HashSet::new(),
            destroyed_slots: HashSet::new(),
            new_args_twice: false,

            from_int: HashSet::new(),
            udts: Default::default(),
            js_nonconst: HashSet::new(),
            ta_states: 0,
            shared_ta: HashMap::new(),
            scopes: Vec::new(),
            scope_serial: 0,
            known,
            learnt: HashMap::new(),
            slots: Vec::new(),
            sites: Vec::new(),
            temps: 0,
            locals: 0,
            plots: 0,
            main_hoists: Vec::new(),
            function_hoists: HashMap::new(),
            function_hoist_slots: HashMap::new(),
            function_positions: Vec::new(),
            no_indicator: false,
            bare_ids: HashMap::new(),
            prelude: Vec::new(),
            origins: Vec::new(),
            hoisted_getters: HashSet::new(),
            decl: None,
            assigned: HashSet::new(),
            plot_count: 0,
            string_vars: HashMap::new(),
            history_reads: Vec::new(),
            redirected_records: None,
            no_records: false,
            in_loop: false,
            tuple_types: None,
            once_count: 0,
            tuple_temps: 0,
            sandbox: None,
            in_offset: false,
            in_param: 0,
            in_hoisted_param: 0,
            bare_records: false,
            exempt_switches: HashSet::new(),
            discard_twice: false,
            statement_arms: 0,
            in_test: 0,
            js_types: HashMap::new(),
            funcs: crate::func::Functions::default(),
        }
    }

    /// Lowers the script; also returns the variable types this pass found
    /// (a fixed point is reached when they equal the ones it started from).
    pub fn run(
        mut self,
        stmts: &[ast::Stmt],
    ) -> (
        Result<Program, CompileError>,
        HashMap<String, Ty>,
        Option<String>,
    ) {
        let result = self.program(stmts);
        (result, self.learnt, self.sandbox)
    }

    /// Records a sandbox error (the first one wins).
    pub(crate) fn sandbox_error(&mut self, message: impl Into<String>) {
        if self.sandbox.is_none() {
            self.sandbox = Some(message.into());
        }
    }

    fn program(&mut self, stmts: &[ast::Stmt]) -> Result<Program, CompileError> {
        self.no_indicator = !stmts.iter().any(|s| {
            matches!(&s.kind, AstStmt::Expr(e) if matches!(&e.kind,
                ExprKind::Call { callee, .. } if callee_name(callee).as_deref() == Some("indicator")))
        });
        self.static_arrays = crate::collections::static_arrays(stmts);
        self.js_objects = crate::udt::js_object_names(stmts);
        self.from_int = crate::collections::from_int_sites(stmts);
        crate::walk::statements(stmts, &mut |s| collect_assigned(s, &mut self.assigned));
        crate::walk::expressions(stmts, &mut |e| {
            collect_history_reads(e, &mut self.history_reads)
        });
        self.push_scope(Storage::Slot, "glb");
        let mut body = Body::default();
        for stmt in stmts {
            self.statement(stmt, &mut body)?;
        }
        self.scopes.pop();
        for (key, index) in std::mem::take(&mut self.function_hoist_slots) {
            if let Some(steps) = self.function_hoists.remove(&key) {
                body.stmts[index].prelude = steps;
            }
        }
        // Without `indicator()` the script runs, but no model comes out
        // (`declarationExecuted`; the host reports '腳本沒有輸出').
        let declared = self.decl.is_some();
        let decl = self.decl.take().unwrap_or_default();
        let calls = self.funcs.calls;
        let functions = self.funcs.take_functions();
        Ok(Program {
            main: body,
            slots: std::mem::take(&mut self.slots),
            sites: std::mem::take(&mut self.sites),
            temps: self.temps,
            locals: self.locals,
            decl,
            declared,
            plot_count: self.plot_count,
            functions,
            calls,
            types: std::mem::take(&mut self.udts.infos),
            ta_states: self.ta_states,
        })
    }

    // -----------------------------------------------------------------
    // Scopes, slots, locals.

    pub(crate) fn push_scope(&mut self, storage: Storage, prefix: &'static str) {
        self.scope_serial += 1;
        self.scopes.push(Scope {
            storage,
            names: HashMap::new(),
            arm_slots: HashMap::new(),
            serial: self.scope_serial,
            prefix,
        });
    }

    /// The storage of a block nested in the current scope.
    pub(crate) fn nested_storage(&self) -> Storage {
        // Blocks nested in a switch statement's arm get slots of their own
        // (`$.let.if2_t`), like any statement block.
        match self.scope().storage {
            Storage::Slot | Storage::ArmSlot => Storage::Slot,
            Storage::Local => Storage::Local,
            Storage::Refuse => Storage::Refuse,
        }
    }

    pub(crate) fn scope(&self) -> &Scope {
        self.scopes.last().expect("a scope")
    }

    pub(crate) fn lookup(&self, name: &str) -> Option<&Binding> {
        self.scopes.iter().rev().find_map(|s| s.names.get(name))
    }

    pub(crate) fn new_slot(&mut self, name: String, kind: SlotKind) -> u32 {
        let id = self.slots.len() as u32;
        // A slot made while a function body is lowered is in its frame.
        let (func, index) = match self.funcs.current {
            Some(f) => (Some(f), self.funcs.own_slot(f, id)),
            None => (None, 0),
        };
        self.slots.push(SlotInfo {
            name,
            kind,
            history: 0,
            func,
            index,
        });
        id
    }

    pub(crate) fn new_local(&mut self) -> u32 {
        self.locals += 1;
        self.locals - 1
    }

    pub(crate) fn new_temp(&mut self) -> u32 {
        self.temps += 1;
        self.temps - 1
    }

    /// A slot needs `k` values of history.
    pub(crate) fn need_history(&mut self, slot: u32, k: u32) {
        let info = &mut self.slots[slot as usize];
        info.history = info.history.max(k);
    }

    /// The key of a new binding's learnt type, and the type a previous pass
    /// learnt for it.
    pub(crate) fn binding_key(&self, name: &str) -> String {
        format!("{}:{name}", self.scope().serial)
    }

    pub(crate) fn widened(&self, key: &str, ty: Ty) -> Ty {
        match self.known.get(key) {
            Some(&wider) => ty.join(wider),
            None => ty,
        }
    }

    pub(crate) fn bind(&mut self, name: &str, binding: Binding) {
        self.scopes
            .last_mut()
            .expect("a scope")
            .names
            .insert(name.to_string(), binding);
    }

    /// A new name in the current scope: not a built-in, not declared in this
    /// scope yet.
    pub(crate) fn check_new_name(&self, name: &str, pos: Pos) -> Result<(), CompileError> {
        if RESERVED.contains(&name) {
            return Err(unsupported(
                format!("declaring the built-in name \"{name}\""),
                pos,
            ));
        }
        if self.scope().names.contains_key(name) {
            return Err(unsupported(format!("redeclaring \"{name}\""), pos));
        }
        Ok(())
    }

    /// The slot a declaration in the current scope uses: its own, or, in a
    /// switch statement's arm, the enclosing block's slot of that name.
    pub(crate) fn declaration_slot(
        &mut self,
        name: &ast::Name,
        kind: SlotKind,
    ) -> Result<u32, CompileError> {
        match self.scope().storage {
            Storage::Slot => {
                let s = self.scope();
                let slot_name = format!("{}{}_{}", s.prefix, s.serial, name.pinets_name());
                Ok(self.new_slot(slot_name, kind))
            }
            Storage::ArmSlot => {
                // The storage scope: the nearest enclosing slot scope.
                let index = self
                    .scopes
                    .iter()
                    .rposition(|s| s.storage == Storage::Slot)
                    .expect("a slot scope");
                if self.scopes[index].names.contains_key(&name.text) {
                    return Err(unsupported(
                        format!("a switch arm redeclaring \"{}\"", name.text),
                        name.pos,
                    ));
                }
                // `$.let.x` and `$.var.x` are different containers.
                let key = format!("{}:{}", kind == SlotKind::Var, name.text);
                if let Some(&slot) = self.scopes[index].arm_slots.get(&key) {
                    return Ok(slot);
                }
                let s = &self.scopes[index];
                let slot_name = format!("{}{}_{}", s.prefix, s.serial, name.pinets_name());
                let slot = self.new_slot(slot_name, kind);
                self.scopes[index].arm_slots.insert(key, slot);
                Ok(slot)
            }
            Storage::Local | Storage::Refuse => unreachable!("not a slot scope"),
        }
    }

    // -----------------------------------------------------------------
    // Statements.

    pub(crate) fn statement(
        &mut self,
        stmt: &ast::Stmt,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        match &stmt.kind {
            AstStmt::Sequence(items) => {
                for s in items {
                    self.statement(s, body)?;
                }
                Ok(())
            }
            AstStmt::VarDecl(decl) => {
                for d in &decl.declarators {
                    self.declaration(d, stmt.line, body)?;
                }
                Ok(())
            }
            AstStmt::Assign(assign) => self.assignment(assign, stmt, body),
            AstStmt::Expr(e) => self.expression_statement(e, stmt, body),
            AstStmt::Tuple(t) => self.tuple_declaration(t, stmt, body),
            AstStmt::If(i) => self.if_statement(i, stmt.line, body),
            AstStmt::ForRange(f) => {
                let kind = self.for_statement(f)?;
                self.finish(kind, stmt.line, body);
                Ok(())
            }
            AstStmt::While(w) => {
                let kind = self.while_statement(w)?;
                self.finish(kind, stmt.line, body);
                Ok(())
            }
            AstStmt::Break | AstStmt::Continue => {
                if !self.in_loop {
                    return Err(unsupported("break/continue outside a loop", stmt.start));
                }
                let kind = if matches!(stmt.kind, AstStmt::Break) {
                    StmtKind::Break
                } else {
                    StmtKind::Continue
                };
                self.finish(kind, stmt.line, body);
                Ok(())
            }
            AstStmt::Once(o) => self.once(o, stmt, body),
            AstStmt::Function(f) => {
                self.function_declaration(f, stmt)?;
                // Where the built-in variables of `ta` written as arguments
                // in its body are hoisted to (§4 T113): filled when the body
                // is lowered, at its first call.
                if self.scopes.len() == 1 {
                    let key = (f.name.pos.line, f.name.pos.column);
                    self.function_hoist_slots.insert(key, body.stmts.len());
                    body.stmts.push(Stmt {
                        prelude: Vec::new(),
                        kind: StmtKind::Expr(Expr::Const(Value::Undef)),
                        line: stmt.line,
                    });
                }
                Ok(())
            }
            AstStmt::Type(t) => self.type_declaration(t, stmt),
            AstStmt::Enum(e) => self.enum_declaration(e, stmt, body),
            AstStmt::ForIn(f) => {
                let kind = self.for_in_statement(f)?;
                self.finish(kind, stmt.line, body);
                Ok(())
            }
            other => Err(unsupported(statement_name(other), stmt.start)),
        }
    }

    pub(crate) fn finish(&mut self, kind: StmtKind, line: u32, body: &mut Body) {
        let mut prelude = {
            self.origins.clear();
            std::mem::take(&mut self.prelude)
        };
        // A script-body statement takes the built-in variables of `ta`
        // hoisted out of its blocks, IIFEs and lazy operands (§4 T113).
        if self.scopes.len() == 1 && self.funcs.current.is_none() {
            prelude.append(&mut self.main_hoists);
        }
        body.stmts.push(Stmt {
            prelude,
            kind,
            line,
        });
    }

    /// Runs `f` with an empty prelude of its own (a nested statement) and
    /// restores the current one.
    pub(crate) fn nested<T>(
        &mut self,
        f: impl FnOnce(&mut Self) -> Result<T, CompileError>,
    ) -> Result<T, CompileError> {
        let prelude = std::mem::take(&mut self.prelude);
        let origins = std::mem::take(&mut self.origins);
        let redirected = self.redirected_records.take();
        let result = f(self);
        self.prelude = prelude;
        self.origins = origins;
        self.redirected_records = redirected;
        result
    }

    fn declaration(
        &mut self,
        d: &ast::Declarator,
        line: u32,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        let name = &d.name.text;
        self.check_new_name(name, d.name.pos)?;
        let declared = match &d.ty {
            None => None,
            Some(t) => Some(
                self.annotation_ty(t)
                    .ok_or_else(|| unsupported(format!("the type \"{t}\""), d.name.pos))?,
            ),
        };
        let init = reassociate(&d.init);
        if mentions(&init, name) {
            return Err(unsupported(
                format!("a declaration of \"{name}\" reading an outer \"{name}\""),
                d.name.pos,
            ));
        }
        // Declared `string`, or undeclared with a string (or colour) literal.
        let string = match &d.ty {
            Some(t) => is_string_type(t),
            None => matches!(
                init.pinets_node().kind,
                ExprKind::String { .. } | ExprKind::Color { .. }
            ),
        };
        // The code generator records it, except for a declaration it
        // writes as an `if` statement (an if-expression with statements,
        // the carry-if rewrite).
        let iife_if = matches!(&init.pinets_node().kind, ExprKind::If(x) if needs_iife(x));
        if !iife_if && self.carry_if(d, &init, declared).is_none() {
            self.string_vars.insert(name.clone(), string);
        }
        let storage = self.scope().storage;
        if storage == Storage::Refuse {
            return Err(unsupported(
                "a declaration in a block of a switch statement's arm",
                d.name.pos,
            ));
        }
        if storage == Storage::Local {
            if d.mode != DeclMode::Plain {
                return Err(unsupported(
                    format!("{} inside a switch, if or loop value", d.mode.pinets_kind()),
                    d.name.pos,
                ));
            }
            return self.local_declaration(d, declared, string, &init, line, body);
        }
        let js = declared.or_else(|| self.js_type(&init));
        let js_key = self.binding_key(name);
        self.js_types.insert(js_key, js);
        // `pine-booleans.ts` (the plot budget's qualifiers): the declared
        // qualifier, else the value's, whatever the mode (`var` included);
        // a colour turns series only from its first `:=` on, in source
        // order (see [`Self::assignment_kind`]).
        let constant = !d
            .ty
            .as_deref()
            .is_some_and(|t| t.split_whitespace().any(|w| w == "simple" || w == "series"))
            && self.is_const(&init);
        let key = self.binding_key(name);
        if constant && !self.is_const_js(&init) {
            self.js_nonconst.insert(key.clone());
        }
        match d.mode {
            DeclMode::Plain => {
                // `p = plot(...)`, `h = hline(...)` at the top level: the
                // plot is the value (M2 phase 7).
                if let Some((value, ty)) = self.plot_declaration(&init, line)? {
                    let slot = self.declaration_slot(&d.name, SlotKind::Let)?;
                    self.finish(StmtKind::Init { slot, value }, line, body);
                    return self.declare_slot(name, slot, ty, declared, constant, key, d.name.pos);
                }
                if let Some(ty) = self.carry_if(d, &init, declared) {
                    // `var x = na` (`false` for a bool) and `if c ⏎ x := v`.
                    let slot = self.declaration_slot(&d.name, SlotKind::Var)?;
                    let fallback = if ty == Ty::Bool {
                        Value::Bool(false)
                    } else {
                        Value::NA
                    };
                    self.finish(
                        StmtKind::InitVar {
                            slot,
                            value: Expr::Const(fallback),
                        },
                        line,
                        body,
                    );
                    let ExprKind::If(ifx) = &init.pinets_node().kind else {
                        unreachable!()
                    };
                    let ty = self.widened(&key, ty);
                    self.learnt.insert(key.clone(), ty);
                    self.carry_if_statement(ifx, slot, line, body)?;
                    self.bind(
                        name,
                        Binding::Slot {
                            slot,
                            ty,
                            declared,
                            constant: false,
                            key,
                        },
                    );
                    return Ok(());
                }
                let slot = self.declaration_slot(&d.name, SlotKind::Let)?;
                let ty = if let ExprKind::If(ifx) = &init.pinets_node().kind {
                    if needs_iife(ifx) {
                        // `x = NaN; if (c) {…; x = v} else {…}` (§1.10).
                        self.finish(
                            StmtKind::Init {
                                slot,
                                value: Expr::Const(Value::NA),
                            },
                            line,
                            body,
                        );
                        self.if_assign(ifx, init.pos, slot, line, body)?
                    } else {
                        self.init_value(&init, slot, string, line, body)?
                    }
                } else {
                    self.init_value(&init, slot, string, line, body)?
                };
                self.declare_slot(name, slot, ty, declared, constant, key, d.name.pos)
            }
            DeclMode::Var | DeclMode::Varip => {
                let slot = self.declaration_slot(&d.name, SlotKind::Var)?;
                // `var lb = label.new(...)`: a thunk run once (§4 T21).
                if let Some((value, ty)) = self.factory_thunk(&init)? {
                    self.finish(StmtKind::InitVarThunk { slot, value }, line, body);
                    return self.declare_slot(name, slot, ty, declared, constant, key, d.name.pos);
                }
                let node = init.pinets_node();
                let ty = match &node.kind {
                    ExprKind::If(ifx) if needs_iife(ifx) => {
                        // `$.var.x = undefined` then assignments that do
                        // nothing (the slot is not a series).
                        self.destroyed_slots.insert(slot);
                        self.finish(StmtKind::Destroy { slot }, line, body);
                        self.if_assign(ifx, init.pos, slot, line, body)?
                    }
                    ExprKind::ForRange(_) | ExprKind::While(_) => {
                        let v = self.loop_value(node, true)?;
                        self.finish(
                            StmtKind::InitVarLoop {
                                slot,
                                value: v.expr,
                            },
                            line,
                            body,
                        );
                        v.ty
                    }
                    _ => {
                        let (value, ty) = if string && is_na(&init) {
                            (Expr::Const(Value::str("")), Ty::Na)
                        } else {
                            let v = self.value(&init, Cx::STATEMENT, false)?;
                            (v.expr, v.ty)
                        };
                        self.finish(StmtKind::InitVar { slot, value }, line, body);
                        ty
                    }
                };
                self.declare_slot(name, slot, ty, declared, constant, key, d.name.pos)
            }
        }
    }

    /// `$.init(slot, value)` of a plain declaration.
    fn init_value(
        &mut self,
        init: &ast::Expr,
        slot: u32,
        string: bool,
        line: u32,
        body: &mut Body,
    ) -> Result<Ty, CompileError> {
        let (value, ty) = if string && is_na(init) {
            (Expr::Const(Value::str("")), Ty::Na)
        } else if let Some(literal) = self.indexed_literal(init)? {
            literal
        } else {
            let v = self.value(init, Cx::STATEMENT, false)?;
            // `$.init` turns a raw series into its value.
            (v.expr, v.ty)
        };
        self.finish(StmtKind::Init { slot, value }, line, body);
        Ok(ty)
    }

    /// A declaration's value `(literal)[k]` with a literal `k` is written
    /// `$.init(x, literal, k)`: the literal itself (`init` ignores `k` for a
    /// non-array).
    fn indexed_literal(&mut self, init: &ast::Expr) -> Result<Option<Lowered>, CompileError> {
        let ExprKind::Index { object, index } = &init.pinets_node().kind else {
            return Ok(None);
        };
        let literal = matches!(
            object.pinets_node().kind,
            ExprKind::Number { .. }
                | ExprKind::Bool(_)
                | ExprKind::String { .. }
                | ExprKind::Color { .. }
                | ExprKind::Index { .. }
        );
        if !literal || literal_offset(index, 5000).is_none() {
            return Ok(None);
        }
        Ok(Some(self.expr(object, Cx::STATEMENT)?))
    }

    #[allow(clippy::too_many_arguments)]
    fn declare_slot(
        &mut self,
        name: &str,
        slot: u32,
        ty: Ty,
        declared: Option<Ty>,
        constant: bool,
        key: String,
        pos: Pos,
    ) -> Result<(), CompileError> {
        if let Some(declared) = declared {
            if !assignable(declared, ty) {
                return Err(unsupported(
                    format!("a {} value declared {}", ty.name(), declared.name()),
                    pos,
                ));
            }
        }
        let mut ty = declared.unwrap_or(ty);
        if declared.is_none() {
            ty = self.widened(&key, ty);
        }
        self.learnt.insert(key.clone(), ty);
        self.bind(
            name,
            Binding::Slot {
                slot,
                ty,
                declared,
                constant,
                key,
            },
        );
        Ok(())
    }

    /// `let x = value` inside an IIFE.
    fn local_declaration(
        &mut self,
        d: &ast::Declarator,
        declared: Option<Ty>,
        string: bool,
        init: &ast::Expr,
        line: u32,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        let node = init.pinets_node();
        if self.raw_branches(node, init.pos)? {
            return Err(unsupported(
                "a local initialised with a built-in series",
                init.pos,
            ));
        }
        if matches!(
            node.kind,
            ExprKind::If(_) | ExprKind::Switch(_) | ExprKind::ForRange(_) | ExprKind::While(_)
        ) {
            return Err(unsupported(
                "a local initialised with an if, switch or loop",
                init.pos,
            ));
        }
        let (value, ty) = if string && is_na(init) {
            (Expr::Const(Value::str("")), Ty::Na)
        } else {
            self.expr(init, Cx::STATEMENT)?
        };
        let local = self.new_local();
        self.finish(StmtKind::SetLocal { local, value }, line, body);
        let key = self.binding_key(&d.name.text);
        let js = declared.or_else(|| self.js_type(init));
        self.js_types.insert(key.clone(), js);
        if let Some(declared) = declared {
            if !assignable(declared, ty) {
                return Err(unsupported(
                    format!("a {} value declared {}", ty.name(), declared.name()),
                    d.name.pos,
                ));
            }
        }
        let mut ty = declared.unwrap_or(ty);
        if declared.is_none() {
            ty = self.widened(&key, ty);
        }
        self.learnt.insert(key.clone(), ty);
        self.bind(
            &d.name.text,
            Binding::Local {
                local,
                ty,
                declared,
                key,
                counter: false,
                iife: true,
            },
        );
        Ok(())
    }

    /// The carry-if rewrite (§4 T5, `web/src/pine-booleans.ts:570-631`): a
    /// plain declaration whose value is an else-less if-expression of single
    /// expressions, of type int, float or bool, with some `x[k]` (literal
    /// `k > 0`) after it. Returns the binding's type when it applies.
    fn carry_if(&self, d: &ast::Declarator, init: &ast::Expr, declared: Option<Ty>) -> Option<Ty> {
        let ExprKind::If(ifx) = &init.pinets_node().kind else {
            return None;
        };
        if d.mode != DeclMode::Plain || ifx.otherwise.is_some() || needs_iife(ifx) {
            return None;
        }
        let read_later = self.history_reads.iter().any(|(n, p)| {
            *n == d.name.text && (p.line, p.column) > (d.name.pos.line, d.name.pos.column)
        });
        if !read_later {
            return None;
        }
        // The type checker's binding type decides (`historyBranches`); the
        // compiler's own type is the slot's.
        let js = declared.or_else(|| self.js_type(init))?;
        if !matches!(js, Ty::Int | Ty::Float | Ty::Bool) {
            return None;
        }
        let value = single_value(&ifx.then)?;
        Some(declared.or_else(|| self.static_type(value)).unwrap_or(js))
    }

    /// A conservative static type of an expression without lowering it
    /// (for the carry-if rule).
    fn static_type(&self, e: &ast::Expr) -> Option<Ty> {
        let e = e.pinets_node();
        Some(match &e.kind {
            ExprKind::Number { raw, .. } => {
                if raw.contains(['.', 'e', 'E']) {
                    Ty::Float
                } else {
                    Ty::Int
                }
            }
            ExprKind::Bool(_) => Ty::Bool,
            ExprKind::Ident { name, .. } => {
                if let Some(b) = self.lookup(name) {
                    b.ty()
                } else {
                    let s = BuiltinSeries::from_name(name)?;
                    if s.is_int() {
                        Ty::Int
                    } else {
                        Ty::Float
                    }
                }
            }
            ExprKind::Binary { op, left, right } => match op {
                BinaryOp::Lt
                | BinaryOp::Le
                | BinaryOp::Gt
                | BinaryOp::Ge
                | BinaryOp::Eq
                | BinaryOp::Ne
                | BinaryOp::And
                | BinaryOp::Or => Ty::Bool,
                _ => {
                    let a = self.static_type(left)?;
                    let b = self.static_type(right)?;
                    let bin = match op {
                        BinaryOp::Add => BinOp::Add,
                        BinaryOp::Sub => BinOp::Sub,
                        BinaryOp::Mul => BinOp::Mul,
                        BinaryOp::Div => BinOp::Div,
                        _ => BinOp::Rem,
                    };
                    arithmetic_type(bin, a, b)
                }
            },
            ExprKind::Unary { op, operand } => match op {
                UnaryOp::Not | UnaryOp::Bang => Ty::Bool,
                _ => match self.static_type(operand)? {
                    Ty::Int => Ty::Int,
                    _ => Ty::Float,
                },
            },
            ExprKind::Index { object, .. } => self.static_type(object)?,
            ExprKind::Ternary {
                then, otherwise, ..
            } => {
                let a = self.static_type(then);
                let b = self.static_type(otherwise);
                match (a, b) {
                    (Some(a), Some(b)) => a.join(b),
                    (Some(t), None) | (None, Some(t)) if is_na(then) || is_na(otherwise) => t,
                    _ => return None,
                }
            }
            ExprKind::Call { callee, args, .. } => {
                let def = pine_std::function(&callee_name(callee)?)?;
                let types: Vec<Option<Ty>> =
                    args.iter().map(|a| self.static_type(&a.value)).collect();
                match def.returns {
                    Returns::Bool => Ty::Bool,
                    Returns::Int => Ty::Int,
                    Returns::Float => Ty::Float,
                    Returns::Numeric => {
                        if types.iter().all(|t| *t == Some(Ty::Int)) {
                            Ty::Int
                        } else {
                            Ty::Float
                        }
                    }
                    Returns::First => match types.first().copied().flatten() {
                        Some(Ty::Na) | None if is_na(&args.first()?.value) => {
                            types.get(1).copied().flatten()?
                        }
                        t => t?,
                    },
                    Returns::Round => {
                        if args.len() == 1 {
                            Ty::Int
                        } else {
                            Ty::Float
                        }
                    }
                    Returns::Str => Ty::Str,
                    Returns::Color => Ty::Color,
                    _ => return None,
                }
            }
            ExprKind::Member { .. } => {
                let name = callee_name(e)?;
                if name.starts_with("barstate.") {
                    Ty::Bool
                } else if pine_std::math_constant(&name).is_some() {
                    Ty::Float
                } else {
                    return None;
                }
            }
            _ => return None,
        })
    }

    fn assignment(
        &mut self,
        assign: &ast::Assign,
        stmt: &ast::Stmt,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        let kind = self.assignment_kind(assign, stmt.start)?;
        self.finish(kind, stmt.line, body);
        Ok(())
    }

    /// The statement of `x := v` / `x op= v`.
    pub(crate) fn assignment_kind(
        &mut self,
        assign: &ast::Assign,
        pos: Pos,
    ) -> Result<StmtKind, CompileError> {
        let ExprKind::Ident { name, .. } = &assign.target.kind else {
            if let ExprKind::Member { object, property } = &assign.target.pinets_node().kind {
                return self.field_assignment(assign, object, property);
            }
            return Err(unsupported(
                "assigning to a field or element",
                assign.target.pos,
            ));
        };
        if assign.op == AssignOp::Eq {
            return Err(unsupported("`=` on an existing name", assign.target.pos));
        }
        let Some(binding) = self.lookup(name).cloned() else {
            return Err(unsupported(
                format!("assigning the undeclared \"{name}\""),
                assign.target.pos,
            ));
        };
        if let Binding::Slot { slot, .. } = &binding {
            if self.funcs.current.is_some() && self.slots[*slot as usize].func.is_none() {
                return Err(unsupported(
                    "assigning a global variable inside a function",
                    assign.target.pos,
                ));
            }
            if self.is_parameter(*slot) {
                return Err(unsupported("assigning a parameter", assign.target.pos));
            }
        }
        let value = reassociate(&assign.value);
        let string = self.string_vars.get(name).copied().unwrap_or(false);
        let rhs = if assign.op == AssignOp::Reassign && string && is_na(&value) {
            Valued::plain((Expr::Const(Value::str("")), Ty::Na))
        } else {
            self.value(&value, Cx::STATEMENT, false)?
        };
        // `written.add(assigned)` (`pine-booleans.ts`): an assigned colour
        // is series for every later plot. The value is scanned first: a
        // `color.new(c, t)` in it still sees `c` constant and folds (§4 T89;
        // phase-6 fuzzer `seed 6` script 27).
        if let Binding::Slot {
            ty: Ty::Color,
            constant: true,
            ..
        } = binding
        {
            if let Some(Binding::Slot { constant, .. }) = self
                .scopes
                .iter_mut()
                .rev()
                .find_map(|s| s.names.get_mut(name.as_str()))
            {
                *constant = false;
            }
        }
        if rhs.raw {
            return Err(unsupported(
                "assigning a built-in series returned by a switch, if or loop",
                assign.value.pos,
            ));
        }
        let (current, current_ty, declared) = match &binding {
            Binding::Slot {
                slot, ty, declared, ..
            } => (
                Expr::Read {
                    slot: *slot,
                    offset: Offset::Const(0.0),
                },
                *ty,
                *declared,
            ),
            Binding::Local {
                local,
                ty,
                declared,
                counter,
                ..
            } => {
                if *counter {
                    return Err(unsupported("assigning a loop counter", assign.target.pos));
                }
                if self.raw_branches(&value, assign.value.pos)? {
                    return Err(unsupported(
                        "assigning a built-in series to a local",
                        assign.value.pos,
                    ));
                }
                (Expr::Local(*local), *ty, *declared)
            }
        };
        let (value, ty) = match assign.op {
            AssignOp::Reassign => (rhs.expr, rhs.ty),
            op => {
                let bin = match op {
                    AssignOp::Add => BinOp::Add,
                    AssignOp::Sub => BinOp::Sub,
                    // `*=` is a raw product (`_stockCompoundProduct`, §4 T2).
                    AssignOp::Mul => BinOp::MulRaw,
                    AssignOp::Div => BinOp::Div,
                    AssignOp::Mod => BinOp::Rem,
                    _ => unreachable!(),
                };
                let ty = arithmetic_type(bin, current_ty, rhs.ty);
                (
                    Expr::Binary {
                        op: bin,
                        left: Box::new(current),
                        right: Box::new(rhs.expr),
                    },
                    ty,
                )
            }
        };
        let key = match &binding {
            Binding::Slot { key, .. } | Binding::Local { key, .. } => key.clone(),
        };
        match declared {
            Some(declared) => {
                if !assignable(declared, ty) {
                    return Err(unsupported(
                        format!(
                            "assigning a {} value to a {} variable",
                            ty.name(),
                            declared.name()
                        ),
                        pos,
                    ));
                }
            }
            None => {
                let before = self.learnt.get(&key).copied().unwrap_or(current_ty);
                self.learnt.insert(key, before.join(ty));
            }
        }
        Ok(match binding {
            Binding::Slot { slot, .. } => StmtKind::Set { slot, value },
            Binding::Local { local, .. } => StmtKind::SetLocal { local, value },
        })
    }

    fn expression_statement(
        &mut self,
        e: &ast::Expr,
        stmt: &ast::Stmt,
        body: &mut Body,
    ) -> Result<(), CompileError> {
        let line = stmt.line;
        let global = self.scopes.len() == 1;
        if let ExprKind::Call { callee, args, .. } = &e.kind {
            match callee_name(callee).as_deref() {
                Some("indicator") => {
                    if !global {
                        return Err(unsupported("indicator() in a block", e.pos));
                    }
                    return self.indicator(args, e.pos);
                }
                Some("plot") => {
                    if !global {
                        return Err(unsupported("plot() in a block", e.pos));
                    }
                    let call = self.plot(args, e.pos, line)?;
                    let id = self.temp(call, node_id(e));
                    self.finish(StmtKind::Expr(Expr::Temp(id)), line, body);
                    return Ok(());
                }
                _ => {}
            }
            // The outputs and labels of M2 phase 7 (`outputs.rs`).
            if self.output_statement(e, line, body)? {
                return Ok(());
            }
        }
        let node = e.pinets_node();
        match &node.kind {
            ExprKind::Switch(sw) if sw.discriminant.is_none() => {
                return self.switch_statement_chain(sw, line, body);
            }
            ExprKind::Switch(sw) => {
                let v = self.switch_value(sw, node.pos, true)?;
                self.finish(StmtKind::Expr(v.expr), line, body);
                return Ok(());
            }
            ExprKind::If(_) | ExprKind::ForRange(_) | ExprKind::While(_) | ExprKind::ForIn(_) => {
                return Err(unsupported("this statement form", e.pos));
            }
            _ => {}
        }
        let e = reassociate(e);
        let (value, _) = self.expr(&e, Cx::STATEMENT)?;
        self.finish(StmtKind::Expr(value), line, body);
        Ok(())
    }

    pub(crate) fn temp(&mut self, expr: Expr, origin: usize) -> u32 {
        let id = self.new_temp();
        self.prelude.push(Step::Temp { id, expr });
        self.origins.push(origin);
        id
    }

    /// An eager history record (`const pN = $.param(expr, undefined, 'pN')`,
    /// §1.5 rule 5): ahead of the statement, or ahead of the whole `if` for
    /// an `else if` condition.
    pub(crate) fn record(&mut self, expr: Expr) -> (u32, u32) {
        let slot = self.new_slot(format!("p{}", self.slots.len()), SlotKind::Record);
        let temp = self.new_temp();
        let step = Step::Record { slot, temp, expr };
        match &mut self.redirected_records {
            Some(steps) => steps.push(step),
            None => {
                self.prelude.push(step);
                self.origins.push(0);
            }
        }
        (slot, temp)
    }

    /// Lowers a call argument and puts the steps it hoisted in the
    /// JavaScript engine's order (`order.rs`).
    pub(crate) fn ordered_argument(
        &mut self,
        arg: &ast::Expr,
        cx: Cx,
        param: ArgParam,
    ) -> Result<Lowered, CompileError> {
        let start = self.prelude.len();
        let (order, getters) = argument_order(arg, cx.lazy);
        // Node identities are addresses: they only mean something while
        // this argument's tree is alive, so they are dropped afterwards.
        let added: Vec<usize> = getters
            .into_iter()
            .filter(|g| self.hoisted_getters.insert(*g))
            .collect();
        let lowered = self.argument(arg, cx, param);
        for g in &added {
            self.hoisted_getters.remove(g);
        }
        let lowered = lowered?;
        let rank = |origin: &usize| order.iter().position(|o| o == origin);
        // A step the model does not know keeps the lowering's order (inner
        // calls first), which is always safe to run.
        if self.prelude.len() - start > 1 && self.origins[start..].iter().all(|o| rank(o).is_some())
        {
            let mut steps: Vec<(usize, Step, usize)> = self
                .prelude
                .drain(start..)
                .zip(self.origins.drain(start..))
                .map(|(step, origin)| (rank(&origin).unwrap_or(usize::MAX), step, origin))
                .collect();
            steps.sort_by_key(|(rank, _, _)| *rank);
            for (_, step, origin) in steps {
                self.prelude.push(step);
                self.origins.push(origin);
            }
        }
        Ok(lowered)
    }

    pub(crate) fn site(
        &mut self,
        name: &str,
        id: String,
        params: Vec<&'static str>,
        line: u32,
    ) -> u32 {
        // `stockFramedBuiltin` (`web/pine-execution-build.ts:762-765`):
        // these get their source frame as a last argument.
        let framed = matches!(
            name,
            "array.first" | "array.set" | "str.substring" | "str.repeat" | "runtime.error"
        ) || name.starts_with("array.")
            || name.starts_with("map.")
            || name.starts_with("matrix.");
        let frame = (framed && self.frames_on).then(|| self.source_frame(line));
        self.sites.push(CallSite {
            name: Rc::from(name),
            id: Rc::from(id),
            params,
            line,
            frame,
        });
        (self.sites.len() - 1) as u32
    }

    /// The source frame of a line in the code being lowered
    /// (`(stockSourceFunction ?? "#main") + "():" + line`).
    /// The declaration a method call names: an overload by the receiver's
    /// type.
    fn method_key(
        &self,
        property: &str,
        object: &ast::Expr,
        pos: Pos,
    ) -> Result<String, CompileError> {
        let id = self.udt_of(object);
        let Some(list) = self.funcs.overloads.get(property) else {
            // A built-in method's name on something else than an object of
            // the method's type is the built-in's (or `$.callMethod`'s).
            if crate::func::is_builtin_method(property) {
                let own = self.funcs.declared.get(property).and_then(|d| {
                    d.decl
                        .params
                        .first()?
                        .ty
                        .as_deref()?
                        .split_whitespace()
                        .last()
                        .map(str::to_string)
                });
                let ty = id.map(|id| self.udts.infos[id as usize].name.to_string());
                if own.is_none() || own != ty {
                    return Err(unsupported(format!("{property}() on this receiver"), pos));
                }
            }
            return Ok(property.to_string());
        };
        let ty = id.map(|id| self.udts.infos[id as usize].name.to_string());
        list.iter()
            .find(|(t, _)| Some(t) == ty.as_ref())
            .map(|(_, k)| k.clone())
            .ok_or_else(|| unsupported(format!("{property}() on this receiver"), pos))
    }

    pub(crate) fn source_frame(&self, line: u32) -> Rc<str> {
        // A method's frame is its Pine name too (`bump():8`, probe).
        let function = self.funcs.active.last().map_or("#main".to_string(), |f| {
            // An overload's key `m#T`.
            f.split('#').next().unwrap_or(f).to_string()
        });
        Rc::from(format!("{function}():{line}"))
    }

    /// `indicator(title, shorttitle, overlay, format, precision)` with
    /// literal arguments.
    fn indicator(&mut self, args: &[ast::Arg], pos: Pos) -> Result<(), CompileError> {
        if self.decl.is_some() {
            return Err(unsupported("a second indicator()", pos));
        }
        if self.plots > 0 {
            return Err(unsupported("plot() before indicator()", pos));
        }
        const ORDER: &[&str] = &["title", "shorttitle", "overlay", "format", "precision"];
        const NAMED: &[&str] = &["max_labels_count"];
        let mut decl = Declaration::default();
        let mut seen: Vec<&str> = Vec::new();
        let mut positional = 0;
        for arg in args {
            let name = match &arg.name {
                Some(n) if NAMED.contains(&n.text.as_str()) => n.text.as_str(),
                Some(n) => n.text.as_str(),
                None => {
                    let Some(name) = ORDER.get(positional) else {
                        return Err(unsupported("indicator() argument", arg.start));
                    };
                    positional += 1;
                    name
                }
            };
            if seen.contains(&name) {
                return Err(unsupported(format!("indicator({name}=) twice"), arg.start));
            }
            seen.push(name);
            let v = arg.value.pinets_node();
            let bad = || unsupported(format!("indicator({name}=) of this form"), arg.start);
            match (name, &v.kind) {
                ("title", ExprKind::String { value, .. }) => decl.title = Some(value.clone()),
                ("shorttitle", ExprKind::String { value, .. }) => {
                    decl.shorttitle = Some(value.clone())
                }
                ("overlay", ExprKind::Bool(b)) => decl.overlay = Some(*b),
                ("format", ExprKind::Member { .. }) => {
                    let member = callee_name(v).ok_or_else(bad)?;
                    let format = pine_std::format_constant(&member).ok_or_else(bad)?;
                    decl.format = Some(format.to_string());
                }
                ("precision", ExprKind::Number { value, raw })
                    if !raw.contains(['.', 'e', 'E']) && (0.0..=16.0).contains(value) =>
                {
                    decl.precision = Some(*value)
                }
                ("max_labels_count", ExprKind::Number { value, raw })
                    if !raw.contains(['.', 'e', 'E']) && (1.0..=500.0).contains(value) =>
                {
                    decl.max_labels_count = Some(*value)
                }
                _ => return Err(bad()),
            }
        }
        if decl.title.is_none() {
            return Err(unsupported("indicator() without a title", pos));
        }
        self.decl = Some(decl);
        Ok(())
    }

    /// `plot(series, title, color, linewidth)`: a hoisted `plot.any` call
    /// with call-site id `#N`.
    fn plot(&mut self, args: &[ast::Arg], pos: Pos, line: u32) -> Result<Expr, CompileError> {
        if !self.has_declaration() {
            return Err(unsupported("plot() before indicator()", pos));
        }
        let mut params: Vec<&'static str> = Vec::new();
        let mut values = Vec::new();
        let mut positional = 0;
        for arg in args {
            let name: &'static str = match &arg.name {
                Some(n) => pine_draw::plot::PLOT_PARAMS
                    .iter()
                    .find(|p| **p == n.text)
                    .copied()
                    .ok_or_else(|| unsupported(format!("plot({}=)", n.text), arg.start))?,
                None => {
                    let name = pine_draw::plot::PLOT_PARAMS
                        .get(positional)
                        .copied()
                        .ok_or_else(|| unsupported("plot() argument after linewidth", arg.start))?;
                    positional += 1;
                    name
                }
            };
            if params.contains(&name) {
                return Err(unsupported(format!("plot({name}=) twice"), arg.start));
            }
            let value = arg.value.pinets_node();
            let lowered = match name {
                "title" => match &value.kind {
                    ExprKind::String { value, .. } => Expr::Const(Value::str(value)),
                    _ => {
                        return Err(unsupported(
                            "a plot title that is not a string literal",
                            arg.start,
                        ))
                    }
                },
                "linewidth" => match &value.kind {
                    ExprKind::Number { value, .. } => Expr::Const(Value::Num(*value)),
                    _ => {
                        return Err(unsupported(
                            "a plot linewidth that is not a number literal",
                            arg.start,
                        ))
                    }
                },
                "color" => {
                    let value = reassociate(value);
                    let (e, ty) = self.ordered_argument(&value, Cx::STATEMENT, ArgParam::Plain)?;
                    if !matches!(ty, Ty::Color | Ty::Na) {
                        return Err(unsupported(
                            format!("a {} plot color", ty.name()),
                            arg.start,
                        ));
                    }
                    e
                }
                _ => {
                    self.ordered_argument(&reassociate(value), Cx::STATEMENT, ArgParam::Plain)?
                        .0
                }
            };
            params.push(name);
            values.push(lowered);
        }
        if !params.contains(&"series") {
            return Err(unsupported("plot() without a series", pos));
        }
        // `pinePlotCount`: a plot, plus one for a colour that is not const.
        let color = args.iter().enumerate().find_map(|(i, a)| match &a.name {
            Some(n) if n.text == "color" => Some(&a.value),
            None if i == 2 => Some(&a.value),
            _ => None,
        });
        self.plot_count += 1 + u32::from(color.is_some_and(|c| !self.is_const(c)));
        let id = format!("#{}", self.plots);
        self.plots += 1;
        let site = self.site("plot", id, params, line);
        Ok(Expr::Call {
            f: pine_draw::plot::plot as BuiltinFn,
            site,
            args: values,
        })
    }

    /// The value of `p = plot(...)` / `h = hline(...)`: the hoisted call
    /// (its result is the plot).
    fn plot_declaration(
        &mut self,
        init: &ast::Expr,
        line: u32,
    ) -> Result<Option<Lowered>, CompileError> {
        let node = init.pinets_node();
        let ExprKind::Call { callee, args, .. } = &node.kind else {
            return Ok(None);
        };
        let Some(name) = callee_name(callee) else {
            return Ok(None);
        };
        if !matches!(name.as_str(), "plot" | "hline")
            || self.funcs.declared(&name)
            || self.lookup(&name).is_some()
        {
            return Ok(None);
        }
        if self.scopes.len() != 1 || self.funcs.current.is_some() {
            return Err(unsupported(format!("{name}() in a block"), node.pos));
        }
        let (call, ty) = if name == "plot" {
            (self.plot(args, node.pos, line)?, Ty::Plot)
        } else {
            match self.output_call(&name, args, node.pos, line)? {
                Some(lowered) => lowered,
                None => return Ok(None),
            }
        };
        let id = self.temp(call, node_id(node));
        Ok(Some((Expr::Temp(id), ty)))
    }

    /// `indicator()` was seen, or the script has none (its outputs are
    /// recorded, no model is made).
    pub(crate) fn has_declaration(&self) -> bool {
        self.decl.is_some() || self.no_indicator
    }

    /// [`Self::is_const`] for the plot budget of the outputs.
    pub(crate) fn is_const_value(&self, e: &ast::Expr) -> bool {
        self.is_const(e)
    }

    pub(crate) fn add_plot_count(&mut self, n: u32) {
        self.plot_count += n;
    }

    /// The next `#N` id of `plot`, `hline` and `fill` (one counter).
    pub(crate) fn next_plot_id(&mut self) -> String {
        let id = format!("#{}", self.plots);
        self.plots += 1;
        id
    }

    /// The next `name#N` id of a bare output call (`plotshape#0`).
    pub(crate) fn next_bare_id(&mut self, name: &str) -> String {
        let n = self.bare_ids.entry(name.to_string()).or_insert(0);
        let id = format!("{name}#{n}");
        *n += 1;
        id
    }

    // -----------------------------------------------------------------
    // Expressions.

    /// A value in a statement position: an if-expression, a switch or a loop
    /// may be an IIFE here. `tail`: the value an IIFE returns, where a bare
    /// built-in series is the series object itself.
    pub(crate) fn value(
        &mut self,
        e: &ast::Expr,
        cx: Cx,
        tail: bool,
    ) -> Result<Valued, CompileError> {
        let node = e.pinets_node();
        match &node.kind {
            ExprKind::If(ifx) => self.if_value(ifx, node.pos, cx, tail),
            ExprKind::Switch(sw) => self.switch_value(sw, node.pos, false),
            ExprKind::ForRange(_) | ExprKind::While(_) => self.loop_value(node, false),
            ExprKind::ForIn(_) => Err(unsupported("a for…in loop as a value", node.pos)),
            ExprKind::Ident { name, .. } if tail && self.lookup(name).is_none() => {
                match BuiltinSeries::from_name(name) {
                    Some(BuiltinSeries::Time | BuiltinSeries::TimeClose) => Err(unsupported(
                        format!("returning the built-in \"{name}\" from a switch, if or loop"),
                        node.pos,
                    )),
                    Some(series) => Ok(Valued {
                        expr: Expr::Series {
                            series,
                            offset: Offset::Const(0.0),
                        },
                        ty: if series.is_int() { Ty::Int } else { Ty::Float },
                        raw: true,
                    }),
                    None => Ok(Valued::plain(self.expr(&reassociate(e), cx)?)),
                }
            }
            _ => {
                let raw = tail && self.raw_branches(node, node.pos)?;
                let (expr, ty) = self.expr(&reassociate(e), cx)?;
                Ok(Valued { expr, ty, raw })
            }
        }
    }

    /// Whether a value written where the generated JavaScript leaves names
    /// unwrapped (an IIFE's `return`, a `let` initialiser) may be a bare
    /// built-in series: itself, or a branch of a `?:`. A bare `time` there is
    /// an object the engine stores as is: refused.
    pub(crate) fn raw_branches(&self, e: &ast::Expr, pos: Pos) -> Result<bool, CompileError> {
        let e = e.pinets_node();
        Ok(match &e.kind {
            ExprKind::Ident { name, .. } if self.lookup(name).is_none() => {
                match BuiltinSeries::from_name(name) {
                    Some(BuiltinSeries::Time | BuiltinSeries::TimeClose) => {
                        return Err(unsupported(
                            format!("the built-in \"{name}\" as a value of a switch, if or loop"),
                            pos,
                        ))
                    }
                    Some(_) => true,
                    None => false,
                }
            }
            ExprKind::Ternary {
                then, otherwise, ..
            } => self.raw_branches(then, pos)? | self.raw_branches(otherwise, pos)?,
            _ => false,
        })
    }

    /// An expression, with its static type.
    pub(crate) fn expr(&mut self, e: &ast::Expr, cx: Cx) -> Result<Lowered, CompileError> {
        let e = e.pinets_node();
        Ok(match &e.kind {
            ExprKind::Number { value, raw } => {
                let ty = if raw.contains(['.', 'e', 'E']) {
                    Ty::Float
                } else {
                    Ty::Int
                };
                (Expr::Const(Value::Num(*value)), ty)
            }
            ExprKind::String { value, .. } => (Expr::Const(Value::str(value)), Ty::Str),
            ExprKind::Bool(b) => (Expr::Const(Value::Bool(*b)), Ty::Bool),
            ExprKind::Color { value, .. } => (Expr::Const(Value::str(value)), Ty::Color),
            ExprKind::Ident { name, .. } => self.identifier(name, e.pos)?,
            ExprKind::Member { .. } => self.member(e, cx)?,
            ExprKind::Unary { op, operand } => {
                let (arg, ty) = self.expr(operand, cx)?;
                match op {
                    UnaryOp::Not | UnaryOp::Bang => {
                        if ty != Ty::Bool {
                            return Err(unsupported(
                                format!("`not` on a {} value", ty.name()),
                                e.pos,
                            ));
                        }
                        (
                            Expr::Unary {
                                op: UnOp::Not,
                                arg: Box::new(arg),
                            },
                            Ty::Bool,
                        )
                    }
                    UnaryOp::Neg | UnaryOp::Plus => {
                        let out = match ty {
                            Ty::Int => Ty::Int,
                            Ty::Float | Ty::Na | Ty::Bool => Ty::Float,
                            _ => Ty::Unknown,
                        };
                        let op = if *op == UnaryOp::Neg {
                            UnOp::Neg
                        } else {
                            UnOp::Plus
                        };
                        (
                            Expr::Unary {
                                op,
                                arg: Box::new(arg),
                            },
                            out,
                        )
                    }
                }
            }
            ExprKind::Binary { op, left, right } => self.binary(*op, left, right, cx)?,
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                let (test_e, test_ty) = self.expr(test, cx)?;
                if test_ty != Ty::Bool {
                    return Err(unsupported(
                        format!("a {} condition", test_ty.name()),
                        test.pos,
                    ));
                }
                let (mut a, ta) = self.expr(then, cx.lazy())?;
                let (mut b, tb) = self.expr(otherwise, cx.lazy())?;
                let ty = ta.join(tb);
                // A string `?:` writes a literal `na` branch as `""`
                // (`pine-booleans.ts:670-676`, DESIGN.md §4 T4), as the type
                // checker types it.
                if self.js_type(e) == Some(Ty::Str) {
                    if is_na(then) {
                        a = Expr::Const(Value::str(""));
                    }
                    if is_na(otherwise) {
                        b = Expr::Const(Value::str(""));
                    }
                }
                (
                    Expr::Cond {
                        test: Box::new(test_e),
                        then: Box::new(a),
                        otherwise: Box::new(b),
                    },
                    ty,
                )
            }
            ExprKind::Call { callee, args, .. } => self.call(e, callee, args, cx)?,
            ExprKind::Index { object, index } => self.index(object, index, e.pos, cx, None)?,
            ExprKind::If(ifx) if !needs_iife(ifx) => {
                let v = self.if_value(ifx, e.pos, cx, false)?;
                (v.expr, v.ty)
            }
            ExprKind::If(_) | ExprKind::Switch(_) => {
                return Err(unsupported(
                    "an if/switch with statements inside an expression",
                    e.pos,
                ))
            }
            ExprKind::ForRange(_) | ExprKind::ForIn(_) | ExprKind::While(_) => {
                return Err(unsupported("a loop inside an expression", e.pos))
            }
            ExprKind::Tuple(items) => {
                let Some(types) = self.tuple_types.as_mut() else {
                    return Err(unsupported("a tuple outside a tuple declaration", e.pos));
                };
                types.push(Vec::new());
                let mut values = Vec::with_capacity(items.len());
                let mut tys = Vec::with_capacity(items.len());
                for item in items {
                    let v = self.value(item, cx, true)?;
                    if matches!(v.expr, Expr::Block(_)) {
                        return Err(unsupported("an if/switch inside a tuple", item.pos));
                    }
                    values.push(v.expr);
                    tys.push(v.ty);
                }
                if let Some(types) = self.tuple_types.as_mut() {
                    *types.last_mut().expect("pushed") = tys;
                }
                (Expr::Tuple(values), Ty::Unknown)
            }
            ExprKind::Generic { .. } => return Err(unsupported("generic types", e.pos)),
        })
    }

    /// A call argument. A constant getter written as the argument itself
    /// (`math.max(math.e, 1)`, `plot(x, color=color.red)`) is called ahead
    /// of the statement, even inside a lazy operand (`const temp_N =
    /// math.e()`); anywhere else it is called in place. A history reference
    /// as the argument itself is `$.param(x, n, 'pN')`: a view of a series,
    /// a record of a JavaScript local.
    fn argument(
        &mut self,
        e: &ast::Expr,
        cx: Cx,
        param: ArgParam,
    ) -> Result<Lowered, CompileError> {
        let node = e.pinets_node();
        if let ExprKind::Member { .. } = node.kind {
            if let Some(hoisted) = self.getter(node) {
                return Ok(hoisted);
            }
            // A built-in variable of `ta` written as an argument itself:
            // hoisted with the site's key (`ta.rs`).
            if let Some(def) = callee_name(node)
                .and_then(|n| pine_std::ta::function(&n))
                .filter(|d| d.getter.is_some())
            {
                return self.ta_getter_argument(def, node.pos, node_id(node));
            }
        }
        if let ExprKind::Index { object, index } = &node.kind {
            // The argument itself: `$.param(x, offset)`.
            let saved = std::mem::replace(&mut self.in_param, 0);
            let result = self.index(object, index, node.pos, cx, Some(param));
            self.in_param = saved;
            return result;
        }
        // `$.param(bar_index, undefined, $$.id + 'pN')` in a function reads
        // the entry capture (same value; §4 T26), except where a function's
        // `return` was walked twice (`$.get(bar_index, 0)`, §4 T84), where a
        // global passed as is is captured instead.
        let twice = cx.lazy && self.funcs.return_expr;
        if param == ArgParam::Dollar && !twice && crate::func::is_bar_index(self, node) {
            self.capture(Capture::BarIndex);
        }
        // Not inside a hoisted record's expression (`color.param(c ? f(g)
        // : x)` keeps the global: phase-5 fuzzer `seed 201`).
        // Not inside a hoisted record's expression (`color.param(c ? g(a)
        // : x)` keeps `a`, `seed 201`), while the inline records of a lazy
        // call do capture (`c ? color.rgb(300, f(a)) : x`, phase-6 fuzzer
        // `seed 6` script 61).
        if param == ArgParam::Dollar && twice && self.in_hoisted_param == 0 {
            if let ExprKind::Ident { name, .. } = &node.kind {
                if let Some(Binding::Slot { slot, .. }) = self.lookup(name).cloned() {
                    if self.captured_global(slot) {
                        self.capture(Capture::Global(slot));
                    }
                }
            }
        }
        self.param_expr(e, cx)
    }

    /// An expression inside a `param` record (see [`Lowering::in_param`]).
    pub(crate) fn param_expr(&mut self, e: &ast::Expr, cx: Cx) -> Result<Lowered, CompileError> {
        self.in_param += 1;
        let hoisted = u32::from(!cx.lazy);
        self.in_hoisted_param += hoisted;
        let result = self.expr(e, cx);
        self.in_hoisted_param -= hoisted;
        self.in_param -= 1;
        result
    }

    /// A constant getter as a hoisted call (`const temp_N = math.e()`).
    fn getter(&mut self, node: &ast::Expr) -> Option<Lowered> {
        let name = callee_name(node)?;
        let (value, ty) = pine_std::math_constant(&name)
            .map(|v| (Value::Num(v), Ty::Float))
            .or_else(|| pine_std::color_constant(&name).map(|c| (Value::str(c), Ty::Color)))?;
        let site = self.site(&name, String::new(), vec!["value"], node.pos.line);
        let id = self.temp(
            Expr::Call {
                f: pine_std::core::getter,
                site,
                args: vec![Expr::Const(value)],
            },
            node_id(node),
        );
        Some((Expr::Temp(id), ty))
    }

    /// Whether the type checker sees a `const` value (for the plot budget):
    /// literals, `na`, constant getters, constant variables, and what is
    /// built from them; the bars, `barstate` and calls with a non-constant
    /// argument are not.
    fn is_const(&self, e: &ast::Expr) -> bool {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::Number { .. }
            | ExprKind::String { .. }
            | ExprKind::Bool(_)
            | ExprKind::Color { .. } => true,
            ExprKind::Ident { name, .. } => {
                name == "na"
                    || matches!(
                        self.lookup(name),
                        Some(Binding::Slot { constant: true, .. })
                    )
            }
            ExprKind::Member { .. } => callee_name(e).is_some_and(|n| {
                pine_std::math_constant(&n).is_some() || pine_std::color_constant(&n).is_some()
            }),
            ExprKind::Unary { operand, .. } => self.is_const(operand),
            ExprKind::Binary { left, right, .. } => self.is_const(left) && self.is_const(right),
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => self.is_const(test) && self.is_const(then) && self.is_const(otherwise),
            // A user function's result follows its arguments (`returnedType`
            // of a constant colour, corpus: plot-budget function-constant-color).
            ExprKind::Call { callee, args, .. } => {
                (const_by_arguments(callee)
                    || callee_name(callee).is_some_and(|n| self.funcs.declared(&n)))
                    && args.iter().all(|a| self.is_const(&a.value))
            }
            _ => false,
        }
    }

    /// The type checker's `const` qualifier (`typeOf(...).qual`): as
    /// [`Self::is_const`], but `na` is `simple`.
    pub(crate) fn is_const_js(&self, e: &ast::Expr) -> bool {
        let e = e.pinets_node();
        match &e.kind {
            ExprKind::Number { .. }
            | ExprKind::String { .. }
            | ExprKind::Bool(_)
            | ExprKind::Color { .. } => true,
            ExprKind::Ident { name, .. } => match self.lookup(name) {
                Some(Binding::Slot {
                    constant: true,
                    key,
                    ..
                }) => !self.js_nonconst.contains(key),
                _ => false,
            },
            ExprKind::Member { .. } => callee_name(e).is_some_and(|n| {
                pine_std::math_constant(&n).is_some() || pine_std::color_constant(&n).is_some()
            }),
            ExprKind::Unary { operand, .. } => self.is_const_js(operand),
            ExprKind::Binary { left, right, .. } => {
                self.is_const_js(left) && self.is_const_js(right)
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => self.is_const_js(test) && self.is_const_js(then) && self.is_const_js(otherwise),
            // The calls `typeOf` qualifies by their arguments; any other is
            // `series` (`color.from_gradient`), at least `simple`
            // (`str.format`) or untyped (fuzzer).
            ExprKind::Call { callee, args, .. } => {
                const_by_arguments(callee) && args.iter().all(|a| self.is_const_js(&a.value))
            }
            _ => false,
        }
    }

    fn identifier(&mut self, name: &str, pos: Pos) -> Result<Lowered, CompileError> {
        if name == "na" {
            return Ok((Expr::Const(Value::NA), Ty::Na));
        }
        if let Some(b) = self.lookup(name) {
            return Ok(match b {
                Binding::Slot { slot, ty, .. } => (
                    Expr::Read {
                        slot: *slot,
                        offset: Offset::Const(0.0),
                    },
                    *ty,
                ),
                Binding::Local { iife: true, ty, .. } if self.in_offset => {
                    (Expr::Const(Value::Undef), *ty)
                }
                Binding::Local { local, ty, .. } => (Expr::Local(*local), *ty),
            });
        }
        if let Some(series) = BuiltinSeries::from_name(name) {
            let ty = if series.is_int() { Ty::Int } else { Ty::Float };
            return Ok((
                Expr::Series {
                    series,
                    offset: Offset::Const(0.0),
                },
                ty,
            ));
        }
        Err(unsupported(format!("the name \"{name}\""), pos))
    }

    fn member(&mut self, e: &ast::Expr, cx: Cx) -> Result<Lowered, CompileError> {
        // A field of an object, an enum member (M2 phase 5, `udt.rs`).
        if let ExprKind::Member { object, property } = &e.kind {
            if let Some(udt) = self.udt_of(object) {
                return self.field_read(object, property, udt, cx, e.pos);
            }
        }
        if let Some(member) = self.enum_member(e) {
            return member;
        }
        if self.hoisted_getters.contains(&node_id(e)) {
            if let Some(hoisted) = self.getter(e) {
                return Ok(hoisted);
            }
        }
        let name = callee_name(e).ok_or_else(|| unsupported("this member access", e.pos))?;
        if let Some(state) = name.strip_prefix("barstate.").and_then(BarState::from_name) {
            return Ok((Expr::BarState(state), Ty::Bool));
        }
        if let Some(v) = pine_std::math_constant(&name) {
            return Ok((Expr::Const(Value::Num(v)), Ty::Float));
        }
        if let Some(c) = pine_std::color_constant(&name) {
            return Ok((Expr::Const(Value::str(c)), Ty::Color));
        }
        // The drawing and output constants (`outputs.rs`); the display
        // symbols only as a `display` argument.
        if let Some((family, v)) = self.drawing_constant_of(e) {
            if family == "display" {
                return Err(unsupported(
                    format!("\"{name}\" outside a display argument"),
                    e.pos,
                ));
            }
            return Ok((Expr::Const(Value::str(v)), Ty::Str));
        }
        // `ta.tr`: a built-in variable, `ta.tr()` in place.
        if let Some(def) = pine_std::ta::function(&name) {
            if def.getter.is_some() {
                return self.ta_getter(def, e.pos);
            }
        }
        // `order.*`: plain members of the namespace (`order.descending`).
        match name.as_str() {
            "order.ascending" => return Ok((Expr::Const(Value::Num(1.0)), Ty::Int)),
            "order.descending" => return Ok((Expr::Const(Value::Num(0.0)), Ty::Int)),
            _ => {}
        }
        Err(unsupported(format!("\"{name}\""), e.pos))
    }

    /// `x[n]` (DESIGN.md §1.4, §1.5 rule 5, §4 T7, T18, T19, T20).
    fn index(
        &mut self,
        object: &ast::Expr,
        index: &ast::Expr,
        pos: Pos,
        cx: Cx,
        argument: Option<ArgParam>,
    ) -> Result<Lowered, CompileError> {
        let node = object.pinets_node();
        let line = pos.line;
        if let ExprKind::Ident { name, .. } = &node.kind {
            if name == "na" {
                return Err(unsupported("na[...]", pos));
            }
            // §4 T84: in the arguments of `T.new(...)` in a function's own
            // `return`, `x[k]` of a parameter or a price series is
            // `$.get($.get(x, 0), k)`: the current value (probe).
            if argument.is_none() && self.new_args_twice {
                let current = match self.lookup(name).cloned() {
                    Some(Binding::Slot { slot, ty, .. }) if self.is_parameter(slot) => Some((
                        Expr::Read {
                            slot,
                            offset: Offset::Const(0.0),
                        },
                        ty,
                    )),
                    Some(_) => None,
                    // `time` is `$.get(time.__value, k)`: its real history
                    // (phase-6 fuzzer `seed 6` script 801, §4 T84).
                    None if matches!(name.as_str(), "time" | "time_close") => None,
                    None if PRICE_SERIES.contains(&name.as_str()) => BuiltinSeries::from_name(name)
                        .map(|series| {
                            (
                                Expr::Series {
                                    series,
                                    offset: Offset::Const(0.0),
                                },
                                if series.is_int() { Ty::Int } else { Ty::Float },
                            )
                        }),
                    None => {
                        return Err(unsupported(
                            format!("the history of \"{name}\" in a returned T.new()"),
                            pos,
                        ))
                    }
                };
                if let Some(read) = current {
                    if literal_offset(index, 10000).is_none() {
                        return Err(unsupported(
                            "a computed history offset in a returned T.new()",
                            pos,
                        ));
                    }
                    return Ok(read);
                }
            }
            // §4 T84: in a function's twice-walked `return`, a lazy
            // argument `x[k]` of a JavaScript name (a parameter, a built-in
            // series) is `param($.get(x, 0), k)`: a record of its value.
            if let (Some(param), true) = (argument, cx.lazy && self.funcs.return_expr) {
                let source = match self.lookup(name).cloned() {
                    Some(Binding::Slot { slot, ty, .. }) if self.is_parameter(slot) => Some((
                        Expr::Read {
                            slot,
                            offset: Offset::Const(0.0),
                        },
                        ty,
                    )),
                    None => BuiltinSeries::from_name(name).map(|series| {
                        (
                            Expr::Series {
                                series,
                                offset: Offset::Const(0.0),
                            },
                            if series.is_int() { Ty::Int } else { Ty::Float },
                        )
                    }),
                    _ => None,
                };
                if let Some((value, ty)) = source {
                    let k = literal_offset(index, 5000).ok_or_else(|| {
                        unsupported("a computed history offset in a function's return", pos)
                    })?;
                    if self.no_records {
                        return Err(unsupported("a history record in a loop header", pos));
                    }
                    if matches!(
                        BuiltinSeries::from_name(name),
                        Some(BuiltinSeries::Time | BuiltinSeries::TimeClose)
                    ) && self.lookup(name).is_none()
                    {
                        return Err(unsupported(
                            "the history of time in a function's return",
                            pos,
                        ));
                    }
                    return Ok((self.param_value(value, k, param), ty));
                }
            }
            if let Some(binding) = self.lookup(name).cloned() {
                // §4 T66: a `var` the transformer sets to `undefined` every
                // bar is no series: `$.param(undefined, k)` records the
                // value (NaN on the first bar, `undefined` after).
                if let (Binding::Slot { slot, ty, .. }, Some(param)) = (&binding, argument) {
                    if self.destroyed_slots.contains(slot) {
                        let k = literal_offset(index, 5000).ok_or_else(|| {
                            unsupported("a computed history offset of this variable", pos)
                        })?;
                        // `Series.from(undefined)` is empty: NaN (`plot.param`,
                        // `math.param`, probe).
                        if param != ArgParam::Dollar {
                            return Ok((Expr::Const(Value::NA), *ty));
                        }
                        return Ok((self.param_value(Expr::Const(Value::Undef), k, param), *ty));
                    }
                }
                return match binding {
                    Binding::Slot { slot, ty, .. } => {
                        let (offset, need) = self.offset_of(index, 5000, line, cx, argument)?;
                        // Inside a function, `$.get`/`$.param` of a global
                        // with a history offset reads the copy captured at
                        // entry (§4 T26; not `math.param`, `na.param`).
                        let slot = if self.captured_global(slot)
                            && !crate::func::literal_zero(index)
                            && matches!(argument, None | Some(ArgParam::Dollar))
                        {
                            self.capture(Capture::Global(slot)).expect("in a function")
                        } else {
                            slot
                        };
                        self.need_history(slot, need);
                        Ok((Expr::Read { slot, offset }, ty))
                    }
                    Binding::Local { local, ty, .. } => {
                        let k = literal_offset(index, 5000).ok_or_else(|| {
                            unsupported("a history offset on a local that is not a literal", pos)
                        })?;
                        if let Some(param) = argument {
                            if self.no_records {
                                return Err(unsupported("a history record in a loop header", pos));
                            }
                            Ok((self.param_value(Expr::Local(local), k, param), ty))
                        } else {
                            // `$.get($.let.i, n)` or `i[n]` on a JavaScript
                            // number: `undefined` (§4 T7).
                            Ok((Expr::Const(Value::Undef), ty))
                        }
                    }
                };
            }
            if let Some(series) = BuiltinSeries::from_name(name) {
                // `time[i]`/`time_close[i]` inside a `param` record's
                // expression: the computed offset keeps the Pine variables
                // it names as bare JavaScript names, which the sandbox does
                // not know (§4 T72; `close[i]` is fine, so are loop
                // counters and parameters).
                // Not in a lazy operand there (a `?:` branch: phase-5 fuzzer
                // `seed 183`).
                if self.in_param > 0
                    && !cx.lazy
                    && matches!(series, BuiltinSeries::Time | BuiltinSeries::TimeClose)
                    && literal_offset(index, 10000).is_none()
                {
                    if let Some(bare) = self.first_slot_name(index) {
                        self.sandbox_error(format!("Undeclared identifier \"{bare}\""));
                    }
                }
                let limit = if PRICE_SERIES.contains(&name.as_str()) {
                    10000
                } else {
                    5000
                };
                let (offset, need) = self.offset_of(index, limit, line, cx, argument)?;
                let ty = if series.is_int() { Ty::Int } else { Ty::Float };
                // `bar_index[n]` in a function: the entry capture (§4 T26).
                if series == BuiltinSeries::BarIndex
                    && !crate::func::literal_zero(index)
                    && matches!(argument, None | Some(ArgParam::Dollar))
                {
                    if let Some(slot) = self.capture(Capture::BarIndex) {
                        self.need_history(slot, need);
                        return Ok((Expr::Read { slot, offset }, ty));
                    }
                }
                return Ok((Expr::Series { series, offset }, ty));
            }
            return Err(unsupported(format!("the name \"{name}\""), node.pos));
        }
        if let ExprKind::Member {
            object: owner,
            property,
        } = &node.kind
        {
            if let Some(read) = self.field_history(owner, property, index, cx, pos)? {
                return Ok(read);
            }
            return Err(unsupported("the history of a namespace value", pos));
        }
        // A literal is indexed as a JavaScript value (`true[1]`): a tagged
        // offset is a computed member the sandbox refuses.
        if matches!(
            node.kind,
            ExprKind::Number { .. }
                | ExprKind::Bool(_)
                | ExprKind::String { .. }
                | ExprKind::Color { .. }
        ) {
            if let Some(param) = argument {
                // `$.param(5, 1, 'pN')`: a record of the literal.
                let k = literal_offset(index, 5000)
                    .ok_or_else(|| unsupported("a computed history offset on a literal", pos))?;
                let (value, ty) = self.expr(object, cx)?;
                return Ok((self.param_value(value, k, param), ty));
            }
            if literal_offset(index, 5000).is_none() {
                self.sandbox_error("dynamic computed member access is not allowed");
                let (_, ty) = self.expr(object, cx)?;
                return Ok((Expr::Const(Value::Undef), ty));
            }
            if matches!(node.kind, ExprKind::String { .. } | ExprKind::Color { .. }) {
                return Err(unsupported("the history of a string literal", pos));
            }
            let (_, ty) = self.expr(object, cx)?;
            return Ok((Expr::Const(Value::Undef), ty));
        }
        // `(x[a])[b]`: a JavaScript member of `$.get(x, a)` whose generated
        // form depends on where it is written (a bare `x` in a parameter or
        // a condition, `undefined` members, TypeErrors): only the direct value
        // of a plain declaration is supported (`indexed_literal`).
        if let ExprKind::Index { .. } = node.kind {
            return Err(unsupported("the history of a history", pos));
        }
        if matches!(
            node.kind,
            ExprKind::Ternary { .. } | ExprKind::If(_) | ExprKind::Switch(_)
        ) {
            return Err(unsupported("the history of a conditional expression", pos));
        }
        // `(expr)[n]`: an eager record of the expression.
        if self.no_records {
            return Err(unsupported("a history record in a loop header", pos));
        }
        let start = self.prelude.len();
        let (value, ty) = self.param_expr(object, cx)?;
        if matches!(value, Expr::Block(_) | Expr::Tuple(_)) || ty == Ty::Unknown {
            return Err(unsupported("the history of this expression", pos));
        }
        // A record taken ahead of the whole `if` takes the steps its
        // expression hoisted along (`const p3 = $.param(x, 1)` before `const
        // p4 = $.param(nz(p3) >= y)`).
        if let Some(records) = self.redirected_records.as_mut() {
            records.extend(self.prelude.drain(start..));
            self.origins.truncate(start);
        }
        let (slot, temp) = self.record(value);
        let (offset, need) = self.offset_of(index, 5000, line, cx, argument)?;
        self.need_history(slot, need);
        Ok((Expr::RecordRead { slot, temp, offset }, ty))
    }

    /// The first variable slot an expression names.
    pub(crate) fn first_slot_name(&self, e: &ast::Expr) -> Option<String> {
        let mut found = None;
        crate::walk::expression(e, &mut |x| {
            if found.is_none() {
                if let ExprKind::Ident { name, .. } = &x.kind {
                    if let Some(Binding::Slot { slot, .. }) = self.lookup(name) {
                        if !self.is_parameter(*slot) {
                            found = x.pinets_ident();
                        }
                    }
                }
            }
        });
        found
    }

    /// The `param` of a value that is not a series, `k` back.
    fn param_value(&mut self, value: Expr, k: f64, param: ArgParam) -> Expr {
        match param {
            ArgParam::Plain if k == 0.0 => value,
            ArgParam::Plain => Expr::Const(Value::NA),
            ArgParam::Dollar | ArgParam::Math => {
                let slot = self.new_slot(format!("p{}", self.slots.len()), SlotKind::Record);
                self.need_history(slot, k as u32);
                Expr::Record {
                    slot,
                    value: Box::new(value),
                    offset: Offset::Const(k),
                    typed: param == ArgParam::Dollar,
                }
            }
        }
    }

    /// [`Self::offset`] of a read that is an argument (`Some`) or not.
    fn offset_of(
        &mut self,
        index: &ast::Expr,
        limit: u32,
        line: u32,
        cx: Cx,
        argument: Option<ArgParam>,
    ) -> Result<(Offset, u32), CompileError> {
        // Not inside a lazy operand, where the local is itself (probe).
        let saved = std::mem::replace(
            &mut self.in_offset,
            argument.is_none() && !cx.lazy && self.in_param == 0,
        );
        let result = self.offset(index, limit, line, cx);
        self.in_offset = saved;
        result
    }

    /// A history offset and the history it needs: a literal within the
    /// limit as is (truncated by `$.get`), anything else through
    /// `$.stockHistoryOffset` (§4 T18).
    pub(crate) fn offset(
        &mut self,
        index: &ast::Expr,
        limit: u32,
        line: u32,
        cx: Cx,
    ) -> Result<(Offset, u32), CompileError> {
        if let Some(k) = literal_offset(index, limit) {
            return Ok((Offset::Const(k), k as u32));
        }
        let (value, ty) = self.expr(&reassociate(index), cx)?;
        if !ty.is_numeric() {
            return Err(unsupported(
                format!("a {} history offset", ty.name()),
                index.pos,
            ));
        }
        Ok((
            Offset::Checked {
                value: Box::new(value),
                limit,
                frame: self.source_frame(line),
            },
            DYNAMIC_HISTORY.min(limit),
        ))
    }

    fn binary(
        &mut self,
        op: BinaryOp,
        left: &ast::Expr,
        right: &ast::Expr,
        cx: Cx,
    ) -> Result<Lowered, CompileError> {
        if matches!(op, BinaryOp::And | BinaryOp::Or) {
            let (l, tl) = self.expr(left, cx)?;
            if tl != Ty::Bool {
                return Err(unsupported(
                    format!("`{}` on a {} value", op_name(op), tl.name()),
                    left.pos,
                ));
            }
            let (r, tr) = self.expr(right, cx.lazy())?;
            if tr != Ty::Bool {
                return Err(unsupported(
                    format!("`{}` on a {} value", op_name(op), tr.name()),
                    right.pos,
                ));
            }
            return Ok((
                Expr::Logical {
                    and: op == BinaryOp::And,
                    left: Box::new(l),
                    right: Box::new(r),
                },
                Ty::Bool,
            ));
        }
        let (l, tl) = self.expr(left, cx)?;
        let (r, tr) = self.expr(right, cx)?;
        // `==` across enum types is CE10123 (`pine-booleans.ts`).
        if let (Ty::Enum(a), Ty::Enum(b)) = (tl, tr) {
            if a != b {
                return Err(unsupported("comparing members of two enums", left.pos));
            }
        }
        if matches!(tl, Ty::Enum(_)) != matches!(tr, Ty::Enum(_))
            && matches!(op, BinaryOp::Eq | BinaryOp::Ne)
            && !(is_na(left) || is_na(right))
        {
            return Err(unsupported(
                "comparing an enum member with another value",
                left.pos,
            ));
        }
        let bin = match op {
            BinaryOp::Add => BinOp::Add,
            BinaryOp::Sub => BinOp::Sub,
            BinaryOp::Mul => BinOp::Mul,
            BinaryOp::Div => BinOp::Div,
            BinaryOp::Mod => BinOp::Rem,
            BinaryOp::Lt => BinOp::Lt,
            BinaryOp::Le => BinOp::Le,
            BinaryOp::Gt => BinOp::Gt,
            BinaryOp::Ge => BinOp::Ge,
            BinaryOp::Eq => BinOp::Eq,
            BinaryOp::Ne => BinOp::Ne,
            BinaryOp::And | BinaryOp::Or => unreachable!(),
        };
        if cx.native && matches!(bin, BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge) {
            return Ok((
                Expr::Native {
                    op: bin,
                    left: Box::new(l),
                    right: Box::new(r),
                },
                Ty::Bool,
            ));
        }
        let ty = match bin {
            BinOp::Eq | BinOp::Ne | BinOp::Lt | BinOp::Le | BinOp::Gt | BinOp::Ge => Ty::Bool,
            _ => arithmetic_type(bin, tl, tr),
        };
        Ok((
            Expr::Binary {
                op: bin,
                left: Box::new(l),
                right: Box::new(r),
            },
            ty,
        ))
    }

    fn call(
        &mut self,
        e: &ast::Expr,
        callee: &ast::Expr,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Lowered, CompileError> {
        let pos = e.pos;
        // `id.method(...)` on an array (M2 phase 5, `collections.rs`),
        // `T.new(...)`, `obj.copy()` (`udt.rs`).
        if let ExprKind::Member { object, property } = &callee.pinets_node().kind {
            // A method of a label variable (M2 phase 7, `outputs.rs`).
            if let Some(lowered) = self.label_method(object, property, args, cx, pos, false)? {
                return Ok(lowered);
            }
            if let Some(lowered) = self.method_call(object, property, args, cx, pos)? {
                return Ok(lowered);
            }
            if let Some(lowered) = self.udt_call(object, property, args, cx, pos)? {
                return Ok(lowered);
            }
            // `x.m(...)` of a user method.
            if self.funcs.is_method(property)
                && !matches!(&object.pinets_node().kind, ExprKind::Ident { name, .. }
                    if self.lookup(name).is_none()
                        && (self.udts.by_name.contains_key(name)
                            || crate::lower::RESERVED.contains(&name.as_str())
                                && BuiltinSeries::from_name(name).is_none()))
            {
                let key = self.method_key(property, object, pos)?;
                let call = self.method_user_call(e, &key, object, args, cx)?;
                if call.tuple.is_some() {
                    return Err(unsupported(
                        format!("the tuple of {property}() outside a tuple declaration"),
                        pos,
                    ));
                }
                return Ok((call.expr, call.ty));
            }
        }
        let generic = match &e.kind {
            ExprKind::Call { generic, .. } => generic.as_ref(),
            _ => None,
        };
        let mut name = ast::pinets_callee_name(callee, generic)
            .ok_or_else(|| unsupported("this call", pos))?;
        // `TypeInferencePass`: `array.from` of ints is an int array.
        if name == "array.from" && self.from_int.contains(&(pos.line, pos.column)) {
            name = "array.__from_int".to_string();
        }
        if name == "plot" || name == "indicator" {
            return Err(unsupported(format!("{name}() inside an expression"), pos));
        }
        // `label.*` and the outputs of M2 phase 7 (`outputs.rs`).
        if !self.funcs.declared(&name)
            && self.lookup(name.split('.').next().unwrap_or("")).is_none()
        {
            if let Some(lowered) = self.label_call(e, &name, args, cx, false)? {
                return Ok(lowered);
            }
            if let Some(lowered) = self.label_all_size(e, &name, args, cx)? {
                return Ok(lowered);
            }
            if matches!(
                name.as_str(),
                "plotshape"
                    | "plotchar"
                    | "plotarrow"
                    | "bgcolor"
                    | "hline"
                    | "fill"
                    | "alertcondition"
            ) {
                return Err(unsupported(format!("{name}() inside an expression"), pos));
            }
        }
        // A method named like a built-in one, or overloaded, called as a
        // function.
        if self.funcs.overloads.contains_key(&name)
            || self.funcs.declared.get(&name).is_some_and(|d| d.method)
                && crate::func::is_builtin_method(&name)
        {
            return Err(unsupported(format!("{name}() called as a function"), pos));
        }
        // `array.new<T>` of a user-defined type: `array.new(size, initial)`.
        let mut array_type = None;
        if name == "array.new" {
            let first = generic.and_then(|g| g.first_name().map(str::to_string));
            match first.and_then(|t| self.udts.by_name.get(&t).copied()) {
                Some(id) => array_type = Some(Ty::Array(pine_std::Elem::Udt(id))),
                None => return Err(unsupported("array.new() of this type", pos)),
            }
        }
        // Sorting objects goes by their first field (`sh`): refused.
        if matches!(
            name.as_str(),
            "array.sort"
                | "array.sort_indices"
                | "array.binary_search"
                | "array.binary_search_leftmost"
                | "array.binary_search_rightmost"
        ) {
            if let Some(ExprKind::Ident { name: id, .. }) =
                args.first().map(|a| &a.value.pinets_node().kind)
            {
                if matches!(
                    self.lookup(id).map(|b| b.ty()),
                    Some(Ty::Array(pine_std::Elem::Udt(_)))
                ) {
                    return Err(unsupported(format!("{name}() of an array of objects"), pos));
                }
            }
        }
        // `map.new<K, V>()`: `map.new('V', 'K')` (value type first).
        let mut map_type = None;
        let map_args: Vec<ast::Arg>;
        let args: &[ast::Arg] = if name == "map.new" {
            let types = generic.map(|g| g.types()).unwrap_or_default();
            let (Some(k), Some(v), true) = (types.first(), types.get(1), args.is_empty()) else {
                return Err(unsupported("map.new() without its two types", pos));
            };
            let elem = |t: &str| {
                pine_std::Elem::from_name(t)
                    .ok_or_else(|| unsupported(format!("a map of {t}"), pos))
            };
            // Values may be objects of a user-defined type (`map<string, T>`).
            let value = match self.udts.by_name.get(v.as_str()) {
                Some(&id) => pine_std::Elem::Udt(id),
                None => elem(v)?,
            };
            map_type = Some(Ty::Map(elem(k)?, value));
            let literal = |text: &str| ast::Arg {
                name: None,
                value: ast::Expr {
                    kind: ExprKind::String {
                        value: text.to_string(),
                        multiline: false,
                    },
                    pos,
                    group_start: None,
                },
                start: pos,
            };
            map_args = vec![literal(v), literal(k)];
            &map_args
        } else {
            args
        };
        // The stateful built-ins (`ta.rs`, M2 phase 6).
        if let Some(def) = pine_std::ta::function(&name) {
            if !self.funcs.declared(&name) {
                return self.ta_call(e, def, args, cx);
            }
        }
        if self.funcs.declared(&name) {
            let call = self.user_call(e, &name, args, cx)?;
            if call.tuple.is_some() {
                return Err(unsupported(
                    format!("the tuple of {name}() outside a tuple declaration"),
                    pos,
                ));
            }
            return Ok((call.expr, call.ty));
        }
        let def: &'static FunctionDef =
            pine_std::function(&name).ok_or_else(|| unsupported(format!("{name}()"), pos))?;
        if let Some(a) = args.iter().find(|a| a.name.is_some()) {
            return Err(unsupported(format!("named arguments of {name}()"), a.start));
        }
        if cx.native && args.iter().any(|a| has_relational(&a.value)) {
            return Err(unsupported(
                "a comparison inside a call in a loop header",
                pos,
            ));
        }
        let max = if def.variadic {
            usize::MAX
        } else {
            def.params.len()
        };
        if args.len() < def.min_args || args.len() > max {
            return Err(unsupported(
                format!("{name}() with {} arguments", args.len()),
                pos,
            ));
        }
        self.builtin_checks(def, args, pos)?;
        let mut values = Vec::with_capacity(args.len());
        let mut types = Vec::with_capacity(args.len());
        let mut params = Vec::with_capacity(args.len());
        for (i, arg) in args.iter().enumerate() {
            // §4 T75: also the namespace calls of phase 5 (`str.tostring(b
            // and x[0])` prints "undefined", fuzzer).
            if (ArgParam::of(def.name) == ArgParam::Dollar
                || def.name.starts_with("str.")
                || def.name.starts_with("color.")
                || def.name.starts_with("array.")
                || def.name.starts_with("map.")
                || def.name.starts_with("matrix."))
                && crate::func::logical_history_operand(&arg.value)
            {
                return Err(unsupported(
                    "a history reference as an operand of an argument's `and`/`or`",
                    arg.start,
                ));
            }
            let kind = def.kind(i);
            let (v, ty) = if kind == Accepts::Pattern {
                self.pattern_argument(def.name, &arg.value, cx)?
            } else {
                self.ordered_argument(&arg.value, cx, ArgParam::of(def.name))?
            };
            // `const pN = color.param(<expr>)` runs in the arguments' order:
            // an argument calling a user function keeps its place before a
            // later argument's hoisted calls (the frames' order; large
            // comparison `seed 5` script 811).
            let v = if !cx.lazy
                && def.schedule == Schedule::Hoisted
                && ArgParam::of(def.name) == ArgParam::Plain
                && !matches!(v, Expr::Const(_) | Expr::Temp(_))
                && self.calls_user_function(&arg.value)
            {
                Expr::Temp(self.temp(v, node_id(&arg.value)))
            } else {
                v
            };
            let ok = crate::collections::accepts(kind, ty)
                && (kind != Accepts::Element
                    || crate::collections::element_fits(types.first().copied(), ty));
            if !ok {
                return Err(unsupported(
                    format!("{name}() of a {} value", ty.name()),
                    arg.start,
                ));
            }
            values.push(v);
            types.push(ty);
            params.push(*def.params.get(i).unwrap_or(def.params.last().unwrap()));
        }
        if !crate::collections::matrix_ok(def.name, &types) {
            return Err(unsupported(format!("{name}() of these types"), pos));
        }
        let matrix_ty = crate::collections::matrix_result(def.name, &types);
        let ty = match def.name {
            _ if matrix_ty.is_some() => matrix_ty.unwrap_or(Ty::Unknown),
            "array.from" | "array.__from_int" => Ty::Array(crate::collections::from_elem(
                &types,
                def.name == "array.__from_int",
            )),
            "map.new" => map_type.unwrap_or(Ty::Unknown),
            "array.new" => array_type.unwrap_or(Ty::Unknown),
            _ => crate::collections::returns(def, &types),
        };
        // `color.new` of a constant shade and transparency is
        // `color._stockTint(shade, transp, true)` (§4 T46).
        let def: &'static FunctionDef = if def.name == "color.new" && self.folded_tint(args, pos)? {
            &pine_std::catalogue::TINT_FOLDED
        } else {
            def
        };
        let site = self.site(def.name, String::new(), params, callee.pos.line);
        // The arguments of a call evaluated in place (`nz`, `int`, ...) are
        // still hoisted as `const pN = $.param(...)` outside lazy operands:
        // their history checks (RE10007/RE10008) run there.
        let values = if def.schedule == Schedule::InPlace && !cx.lazy {
            values
                .into_iter()
                .map(|v| match v {
                    // A nested in-place call keeps its place (its own
                    // arguments are hoisted).
                    Expr::Const(_) | Expr::Temp(_) | Expr::Call { .. } => v,
                    v => Expr::Temp(self.temp(v, node_id(e))),
                })
                .collect()
        } else {
            values
        };
        let call = Expr::Call {
            f: def.f,
            site,
            args: values,
        };
        if def.schedule == Schedule::Hoisted && !cx.lazy {
            let id = self.temp(call, node_id(e));
            Ok((Expr::Temp(id), ty))
        } else {
            Ok((call, ty))
        }
    }
}

impl Lowering {
    /// The compile-time checks of the string built-ins that real scripts
    /// can meet: `str.format` with fewer than two arguments (CE10118,
    /// refused). (`str.repeat` with a negative literal count, CE10039, is
    /// checked over the whole tree once lowering succeeded:
    /// `check_string_repeats`, §4 T112.)
    fn builtin_checks(
        &self,
        def: &FunctionDef,
        args: &[ast::Arg],
        pos: Pos,
    ) -> Result<(), CompileError> {
        match def.name {
            "str.format" if args.len() < 2 => {
                return Err(unsupported(
                    "str.format() with fewer than two arguments",
                    pos,
                ))
            }
            // A zone the bundle resolves through `Intl` (§4 T109).
            "str.format_time" => {
                if let Some(zone) = args.get(2) {
                    if let ExprKind::String { value, .. } = &zone.value.pinets_node().kind {
                        if pine_std::datetime::resolve(value)
                            == pine_std::datetime::Resolved::Unsupported
                        {
                            return Err(unsupported(
                                format!("str.format_time() in the time zone \"{value}\""),
                                zone.start,
                            ));
                        }
                    }
                }
            }
            _ => {}
        }
        Ok(())
    }

    /// A pattern argument: `str.tostring`'s format (a string literal or a
    /// `format.*` constant; `format.mintick` needs the symbol's tick and is
    /// refused), `str.format`'s pattern (a string literal without a date or
    /// time placeholder).
    fn pattern_argument(
        &mut self,
        function: &str,
        e: &ast::Expr,
        cx: Cx,
    ) -> Result<Lowered, CompileError> {
        let node = e.pinets_node();
        match &node.kind {
            ExprKind::String { value, .. } => {
                if function == "str.format" && pine_std::string::pattern_needs_dates(value) {
                    return Err(unsupported(
                        "a str.format() pattern with a date, time or unknown placeholder",
                        e.pos,
                    ));
                }
                self.ordered_argument(e, cx, ArgParam::Plain)
            }
            ExprKind::Member { .. } if function == "str.tostring" => {
                let name = callee_name(node).unwrap_or_default();
                match pine_std::format_constant(&name) {
                    None => Err(unsupported(format!("str.tostring() with {name}"), e.pos)),
                    Some(format) => Ok((Expr::Const(Value::str(format)), Ty::Str)),
                }
            }
            _ => Err(unsupported(
                format!("a {function}() pattern that is not a literal"),
                e.pos,
            )),
        }
    }

    /// Whether `color.new(shade, transp)` is a folded tint: the type checker
    /// sees a `const` colour and a `const` number (`constantTintAlpha`).
    /// Folding truncates the transparency and keeps a na shade na; where
    /// that could change the colour and the constness depends on what the
    /// compiler does not follow (a user function's result, a parameter of a
    /// straight function, whose constant arguments plan a fold per call),
    /// the call is refused.
    fn folded_tint(&self, args: &[ast::Arg], pos: Pos) -> Result<bool, CompileError> {
        let (Some(shade), Some(alpha)) = (args.first(), args.get(1)) else {
            return Ok(false);
        };
        let (shade, alpha) = (&shade.value, &alpha.value);
        let integer_alpha = match &alpha.pinets_node().kind {
            ExprKind::Number { value, .. } => value.fract() == 0.0,
            ExprKind::Unary { operand, .. } => matches!(
                &operand.pinets_node().kind,
                ExprKind::Number { value, .. } if value.fract() == 0.0
            ),
            _ => false,
        };
        // A constant colour is never na (literals and getters are not, a
        // tint of them neither; a na shade is not typed `const color`), so
        // the fold only truncates the transparency: harmless for an integer
        // literal.
        let harmless = integer_alpha;
        let calls_user = |e: &ast::Expr| {
            let mut found = false;
            crate::walk::expression(e, &mut |x| {
                if let ExprKind::Call { callee, .. } = &x.kind {
                    if callee_name(callee).is_some_and(|n| self.funcs.declared(&n)) {
                        found = true;
                    }
                }
            });
            found
        };
        if harmless {
            return Ok(false);
        }
        if calls_user(alpha) {
            return Err(unsupported(
                "color.new() of a user function's result (constant tint folding)",
                pos,
            ));
        }
        if self.funcs.current.is_some() && self.mentions_parameter(alpha) {
            return Err(unsupported(
                "color.new() with a transparency from a parameter (planned tint folding)",
                pos,
            ));
        }
        let alpha_const =
            matches!(self.js_type(alpha), Some(Ty::Int | Ty::Float)) && self.is_const_js(alpha);
        if !alpha_const {
            return Ok(false);
        }
        if calls_user(shade) {
            return Err(unsupported(
                "color.new() of a user function's result (constant tint folding)",
                pos,
            ));
        }
        // A shade from a parameter: folded per call when the argument is
        // constant (`withPineColorPlan`, fuzzer `seed 91` script 16).
        if self.funcs.current.is_some() && self.mentions_parameter(shade) {
            return Err(unsupported(
                "color.new() of a parameter's colour (planned tint folding)",
                pos,
            ));
        }
        Ok(self.js_type(shade) == Some(Ty::Color) && self.is_const_js(shade))
    }

    /// Whether an expression calls a user function or method.
    pub(crate) fn calls_user_function(&self, e: &ast::Expr) -> bool {
        let mut found = false;
        crate::walk::expression(e, &mut |x| {
            if let ExprKind::Call { callee, .. } = &x.kind {
                let user = match &callee.pinets_node().kind {
                    ExprKind::Member { property, .. } => self.funcs.is_method(property),
                    _ => callee_name(callee).is_some_and(|n| self.funcs.declared(&n)),
                };
                found |= user;
            }
        });
        found
    }

    /// Whether an expression names a parameter of the function being
    /// lowered.
    fn mentions_parameter(&self, e: &ast::Expr) -> bool {
        let mut found = false;
        crate::walk::expression(e, &mut |x| {
            if let ExprKind::Ident { name, .. } = &x.kind {
                if let Some(Binding::Slot { slot, .. }) = self.lookup(name) {
                    if self.is_parameter(*slot) {
                        found = true;
                    }
                }
            }
        });
        found
    }
}

/// The calls `typeOf` qualifies by their arguments; any other is `series`
/// (`color.from_gradient`), at least `simple` (`str.format`) or untyped (a
/// user function is followed by neither, fuzzer).
fn const_by_arguments(callee: &ast::Expr) -> bool {
    let name = callee_name(callee).unwrap_or_default();
    matches!(
        name.as_str(),
        "color.new"
            | "color.rgb"
            | "color.r"
            | "color.g"
            | "color.b"
            | "color.t"
            | "str.tostring"
            | "na"
            | "bool"
            | "nz"
            | "fixnan"
            | "int"
            | "float"
    ) || (name.starts_with("math.") && name != "math.random")
}

/// A history offset written as a number literal within `[0, limit]` (not
/// tagged by `pine-request-rules.ts`): its truncated value.
pub(crate) fn literal_offset(index: &ast::Expr, limit: u32) -> Option<f64> {
    match &index.pinets_node().kind {
        ExprKind::Number { value, .. } if *value >= 0.0 && *value <= f64::from(limit) => {
            Some(value.trunc())
        }
        _ => None,
    }
}

/// The names a script assigns with `:=` or a compound operator.
fn collect_assigned(stmt: &ast::Stmt, out: &mut HashSet<String>) {
    if let AstStmt::Assign(a) = &stmt.kind {
        if let ExprKind::Ident { name, .. } = &a.target.kind {
            out.insert(name.clone());
        }
    }
}

/// `x[k]` with a literal `k > 0` (the carry-if rule's trigger).
fn collect_history_reads(e: &ast::Expr, out: &mut Vec<(String, Pos)>) {
    if let ExprKind::Index { object, index } = &e.kind {
        if let (ExprKind::Ident { name, .. }, ExprKind::Number { value, .. }) =
            (&object.pinets_node().kind, &index.pinets_node().kind)
        {
            if *value > 0.0 {
                out.push((name.clone(), e.pos));
            }
        }
    }
}

/// Whether an expression reads the name `name`.
fn mentions(e: &ast::Expr, name: &str) -> bool {
    let mut found = false;
    crate::walk::expression(e, &mut |x| {
        if let ExprKind::Ident { name: n, .. } = &x.kind {
            if n == name {
                found = true;
            }
        }
    });
    found
}

/// A relational operator anywhere in an expression.
fn has_relational(e: &ast::Expr) -> bool {
    let mut found = false;
    crate::walk::expression(e, &mut |x| {
        if let ExprKind::Binary { op, .. } = &x.kind {
            if matches!(
                op,
                BinaryOp::Lt | BinaryOp::Le | BinaryOp::Gt | BinaryOp::Ge
            ) {
                found = true;
            }
        }
    });
    found
}

/// PineTS's `needsIIFE` (the parser): a branch of more than one statement,
/// or one holding an `if`, a loop or a block.
pub(crate) fn needs_iife(ifx: &ast::IfExpr) -> bool {
    let otherwise: &[ast::Stmt] = match &ifx.otherwise {
        Some(ast::ElseExpr::Block(stmts)) => stmts,
        _ => &[],
    };
    let compound = |stmts: &[ast::Stmt]| {
        stmts.iter().any(|s| {
            matches!(
                s.kind,
                AstStmt::If(_)
                    | AstStmt::ForRange(_)
                    | AstStmt::ForIn(_)
                    | AstStmt::While(_)
                    | AstStmt::Sequence(_)
            )
        })
    };
    ifx.then.len() > 1 || otherwise.len() > 1 || compound(&ifx.then) || compound(otherwise)
}

/// `getBlockValue` of a one-statement branch: its expression (`None` for an
/// empty branch; refused by the caller for anything else).
pub(crate) fn single_value(stmts: &[ast::Stmt]) -> Option<&ast::Expr> {
    match stmts {
        [ast::Stmt {
            kind: AstStmt::Expr(e),
            ..
        }] => Some(e),
        _ => None,
    }
}

/// `isStringType` of the code generator: `/(^|\s)string$/`.
fn is_string_type(text: &str) -> bool {
    text == "string" || text.ends_with(" string") || text.ends_with("\tstring")
}

/// The identifier `na` itself.
pub(crate) fn is_na(e: &ast::Expr) -> bool {
    matches!(&e.pinets_node().kind, ExprKind::Ident { name, .. } if name == "na")
}

fn op_name(op: BinaryOp) -> &'static str {
    match op {
        BinaryOp::And => "and",
        BinaryOp::Or => "or",
        other => other.pinets_operator(),
    }
}

/// The dotted name of a callee or member (`math.max`).
pub(crate) fn callee_name(e: &ast::Expr) -> Option<String> {
    ast::pinets_callee_name(e, None)
}

/// The result type of an arithmetic operator.
pub(crate) fn arithmetic_type(op: BinOp, a: Ty, b: Ty) -> Ty {
    if a.is_numeric() && b.is_numeric() {
        let both_int = a == Ty::Int && b == Ty::Int;
        return match op {
            BinOp::Div => Ty::Float,
            _ if both_int => Ty::Int,
            _ => Ty::Float,
        };
    }
    if op == BinOp::Add && a == Ty::Str && b == Ty::Str {
        return Ty::Str;
    }
    // JavaScript converts a bool to a number: the result is a number.
    let number_like = |t: Ty| t.is_numeric() || t == Ty::Bool;
    if number_like(a) && number_like(b) {
        return Ty::Float;
    }
    Ty::Unknown
}

/// A declared type the compiler checks: `[const|simple|series] int|float|bool|string|color`.
pub(crate) fn annotation(text: &str) -> Option<Ty> {
    if let Some(elem) = crate::collections::array_annotation(text) {
        return Some(Ty::Array(elem));
    }
    if let Some((k, v)) = crate::collections::map_annotation(text) {
        return Some(Ty::Map(k, v));
    }
    if let Some(elem) = crate::collections::matrix_annotation(text) {
        return Some(Ty::Matrix(elem));
    }
    let mut words = text.split_whitespace().collect::<Vec<_>>();
    if words.len() == 2 && matches!(words[0], "const" | "simple" | "series") {
        words.remove(0);
    }
    if words.len() != 1 {
        return None;
    }
    Some(match words[0] {
        "int" => Ty::Int,
        "float" => Ty::Float,
        "bool" => Ty::Bool,
        "string" => Ty::Str,
        "color" => Ty::Color,
        "label" => Ty::Label,
        _ => return None,
    })
}

/// A value of type `value` may be stored in a variable declared `declared`
/// without a compile error (conservatively: anything doubtful is refused).
pub(crate) fn assignable(declared: Ty, value: Ty) -> bool {
    match declared {
        Ty::Int => matches!(value, Ty::Int | Ty::Na),
        Ty::Float => value.is_numeric(),
        Ty::Bool => value == Ty::Bool,
        Ty::Str => matches!(value, Ty::Str | Ty::Na),
        Ty::Color => matches!(value, Ty::Color | Ty::Na),
        Ty::Array(_) | Ty::Udt(_) | Ty::Enum(_) | Ty::Map(..) | Ty::Matrix(_) | Ty::Label => {
            value == declared || value == Ty::Na
        }
        _ => false,
    }
}

fn statement_name(kind: &AstStmt) -> &'static str {
    match kind {
        AstStmt::Expr(_) => "expression statements",
        AstStmt::Assign(_) => "assignments",
        AstStmt::VarDecl(_) => "declarations",
        AstStmt::Tuple(_) => "tuple declarations",
        AstStmt::Function(_) => "user functions",
        AstStmt::Type(_) => "user types",
        AstStmt::Enum(_) => "enums",
        AstStmt::Import(_) => "libraries",
        AstStmt::If(_) => "if statements",
        AstStmt::ForRange(_) | AstStmt::ForIn(_) => "for loops",
        AstStmt::While(_) => "while loops",
        AstStmt::Break | AstStmt::Continue => "break/continue",
        AstStmt::Once(_) => "once blocks",
        AstStmt::Sequence(_) => "statement sequences",
    }
}
