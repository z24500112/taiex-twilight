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

use pine_std::catalogue::{Accepts, Drawing, FunctionDef, Returns, Schedule};
use pine_std::{projection, Ty};
use pine_syntax::ast::{
    self, AssignOp, BinaryOp, DeclMode, ExprKind, Pos, StmtKind as AstStmt, UnaryOp,
};
use pine_vm::ir::{
    Body, CallSite, Capture, Declaration, Expr, Offset, Program, SlotInfo, SlotKind, Step, Stmt,
    StmtKind, DYNAMIC_HISTORY,
};
use pine_vm::ops::{BinOp, UnOp};
use pine_vm::{BarState, BuiltinFn, BuiltinSeries, Value};

use crate::front::tree::Lit;
use crate::front::types::ConstType;
use crate::front::{Front, Tint};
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

/// Whether a variable of this name is refused: the names of functions and
/// types. A price series or a namespace may be hidden by one (`front/names.rs`
/// refuses the script where the built-in is meant beside it).
pub(crate) fn is_reserved(name: &str) -> bool {
    RESERVED.contains(&name)
        && crate::front::names::RENAMED.binary_search(&name).is_err()
        && !PRICE_SERIES.contains(&name)
}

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

/// `time`, `dayofmonth`, ...: helper objects, read as `x.__value`.
pub(crate) fn is_helper(name: &str) -> bool {
    BuiltinSeries::from_name(name).is_some_and(BuiltinSeries::is_helper)
}

/// `time(…)`, `time_close(…)`: they take their arguments by type
/// (`pine-std/src/projection.rs`).
fn is_clock(name: &str) -> bool {
    matches!(name, "time" | "time_close")
}

fn clock_parameter(name: &str) -> Option<&'static &'static str> {
    projection::PARAMETERS.iter().find(|p| **p == name)
}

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
    /// `request.param`: a series is read `n` back, any other value is
    /// itself, whatever `n` (R30).
    Request,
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
            || name.starts_with("log.")
            || name.starts_with("timeframe.")
            || name == "alert"
            || is_helper(name)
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
    /// A `while` condition: `<`, `<=`, `>`, `>=` are the native JavaScript
    /// operators, in the arguments of its calls too (§4 T3).
    pub native: bool,
    /// The header of a loop: evaluated on every turn, nothing hoisted.
    pub header: bool,
}

impl Cx {
    pub const STATEMENT: Cx = Cx {
        lazy: false,
        native: false,
        header: false,
    };
    /// The bounds and the step of a `for`.
    pub const BOUND: Cx = Cx {
        lazy: true,
        native: false,
        header: true,
    };
    pub const WHILE: Cx = Cx {
        lazy: true,
        native: true,
        header: true,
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
    /// The body of a `for … in` statement: slots of the enclosing block, by
    /// name (the transformer opens no scope for it, §4 T171).
    Shared,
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
    /// The slot of the `__result` an assigned loop value registered here.
    pub loop_result: Option<u32>,
}

#[derive(Clone, Debug)]
pub(crate) enum Binding {
    Slot {
        slot: u32,
        ty: Ty,
        /// The declared type, which assignments must keep.
        declared: Option<Ty>,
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
    /// What the checks found out about the script (`front`).
    pub(crate) front: Rc<Front>,
    pub(crate) scopes: Vec<Scope>,
    pub(crate) scope_serial: u32,
    /// Variable types from the previous pass (assignments widen them).
    pub(crate) known: HashMap<String, Ty>,
    /// Types learnt in this pass.
    pub(crate) learnt: HashMap<String, Ty>,
    pub(crate) slots: Vec<SlotInfo>,
    /// The market's values read so far.
    env: Vec<Rc<str>>,
    pub(crate) sites: Vec<CallSite>,
    pub(crate) temps: u32,
    pub(crate) locals: u32,
    pub(crate) local_names: Vec<Rc<str>>,
    /// The JavaScript locals that hold a price series itself (`let a = close`),
    /// and which; `None`: one that may hold a number as well (`c ? close : 5`,
    /// or assigned later). Read, they are the current value.
    pub(crate) series_locals: HashMap<u32, Option<BuiltinSeries>>,
    /// The names that `:=` may give a price series as it is.
    pub(crate) assigned_series: HashSet<String>,
    pub(crate) parameter_names: Vec<(u32, Rc<str>)>,
    plots: usize,
    /// Built-in variables of `ta` written as arguments inside blocks of the
    /// script body, hoisted to its enclosing statement (§4 T113).
    pub(crate) main_hoists: Vec<Step>,
    /// The records of fields read in blocks of the function being lowered,
    /// hoisted to its body's enclosing statement (§4 T97), and the nesting of
    /// that body.
    pub(crate) body_hoists: Vec<Step>,
    pub(crate) body_nesting: u32,
    /// How many [`Lowering::nested`] statements the current one is in: the
    /// `if` of an `else if` and an IIFE's statements open no scope, and yet
    /// what they hoist to the script body goes ahead of the whole statement
    /// (R39).
    pub(crate) nesting: u32,
    /// The same inside function bodies: hoisted ahead of the function's
    /// declaration (a placeholder statement of the script body, by the
    /// declaration's position).
    pub(crate) function_hoists: HashMap<ast::Pos, Vec<Step>>,
    pub(crate) function_hoist_slots: HashMap<ast::Pos, usize>,
    /// The declarations of the functions being lowered (innermost last).
    pub(crate) function_positions: Vec<ast::Pos>,
    /// Which of the script's statements is being lowered, where they are of
    /// several texts: it stands for its line in what goes by their order.
    pub(crate) place: Option<u32>,
    /// The script calls no `indicator()` at its top level.
    no_indicator: bool,
    /// `strategy.account_currency` has been read.
    pub(crate) account_currency_read: bool,
    exit_ids: HashMap<Pos, String>,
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
    /// `isStringVariable` of the code generator: by name, the latest
    /// declaration in source order (`codegen.ts`, `stringVarScopes`).
    pub(crate) string_vars: HashMap<String, bool>,
    /// Records of an `else if` condition are taken ahead of the whole `if`
    /// statement (§1.5 rule 5).
    pub(crate) redirected_records: Option<Vec<Step>>,
    /// Records are refused (loop headers, `while` conditions).
    pub(crate) no_records: bool,
    /// Lowering the condition of a `while`.
    pub(crate) loop_test: bool,
    /// The variables that the loop of that condition writes.
    pub(crate) loop_writes: HashSet<String>,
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
    /// Lowering the offset of a history read that is not an argument: an
    /// IIFE's local named there is `$.get($.let.x, 0)` (`undefined`).
    pub(crate) in_offset: bool,
    /// Inside the expression of a `$.param`/`math.param` record (a call's
    /// argument below its root, a history record `(e)[n]`), where the
    /// transformer leaves names unwrapped in a nested history offset
    /// (§4 T60, T72).
    pub(crate) in_param: u32,
    /// The same where the fields of a history stay bare too: not under an
    /// argument that is a `?:` as a whole (§4 T97).
    pub(crate) bare_fields: bool,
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
    /// In a switch's arm: the `if` ending it returns from its branches,
    /// each `else if` in a block of its own.
    pub(crate) arm_tail: bool,
    /// User functions (`func.rs`): the declarations by name, their
    /// specialisations, the lowered functions and the one being lowered.
    pub(crate) funcs: crate::func::Functions,
    /// The source names one of the framed built-ins' words
    /// (`stockBuiltinFrames`, [`crate::frames_on`]): user calls and framed
    /// built-ins carry their source frame.
    pub(crate) frames_on: bool,
    /// The names the transformer types `array` or `map` (`collections.rs`).
    pub(crate) static_arrays: HashMap<String, &'static str>,
    /// The names the transformer marks as objects (`udt.rs`).
    pub(crate) js_objects: HashSet<String>,
    /// The `var` slots set to `undefined` every bar (§4 T66).
    pub(crate) destroyed_slots: HashSet<u32>,
    /// Lowering the arguments of `T.new(...)` in a function's own `return`
    /// (§4 T84).
    pub(crate) new_args_twice: bool,
    /// Within the receiver of a method ([`Lowering::method_receiver`]).
    pub(crate) in_receiver: bool,

    /// The `array.from` calls written `array.__from_int` (by position).
    pub(crate) from_int: HashSet<ast::Pos>,
    /// The int slots of the `request.security_lower_tf()` calls (by position).
    pub(crate) int_intrabars: HashMap<ast::Pos, Vec<bool>>,
    /// User-defined types (`udt.rs`).
    pub(crate) udts: crate::udt::Udts,
    /// The stateful built-in sites of the script body (`"_taN"`, `ta.rs`).
    pub(crate) ta_states: u32,
    /// The states of the built-in variables every path shares (`ta.obv`,
    /// key `"obv"`), by name.
    pub(crate) shared_ta: HashMap<&'static str, u32>,
    /// The sites of `request.security()` (`request.rs`).
    pub(crate) requests: Vec<pine_vm::ir::RequestSite>,
    /// How many operands of requests what is being lowered stands in.
    pub(crate) in_operands: u32,
    /// The requests made so far in the block being lowered and in those
    /// around it, by what they ask for (`request.rs`).
    pub(crate) made: Vec<HashMap<String, crate::request::Made>>,
    /// The next call is a statement of its own.
    bare_call: bool,
    /// The next call is run once, by a `var` initialiser: the drawings made in
    /// its arguments are thunks in it ([`Self::factory_thunk`]).
    pub(crate) in_thunk: bool,
    /// An argument that may fail (or be seen) is lowered but still stands in
    /// its call, which the JavaScript engine has already evaluated in a
    /// record of its own (`const pN = math.param($.call(f, …))`): the slice
    /// of a request further right would miss it (R33).
    pub(crate) loose: bool,
}

pub(crate) fn unsupported(feature: impl Into<String>, pos: Pos) -> CompileError {
    CompileError::Unsupported {
        feature: feature.into(),
        line: pos.line,
        column: pos.column,
    }
}

impl Lowering {
    pub fn new(known: HashMap<String, Ty>, frames_on: bool, front: Rc<Front>) -> Lowering {
        Lowering {
            front,
            frames_on,
            static_arrays: HashMap::new(),
            js_objects: HashSet::new(),
            destroyed_slots: HashSet::new(),
            new_args_twice: false,
            in_receiver: false,

            from_int: HashSet::new(),
            int_intrabars: HashMap::new(),
            udts: Default::default(),
            ta_states: 0,
            shared_ta: HashMap::new(),
            requests: Vec::new(),
            in_operands: 0,
            made: vec![HashMap::new()],
            bare_call: false,
            in_thunk: false,
            loose: false,
            scopes: Vec::new(),
            scope_serial: 0,
            known,
            learnt: HashMap::new(),
            slots: Vec::new(),
            sites: Vec::new(),
            temps: 0,
            locals: 0,
            local_names: Vec::new(),
            series_locals: HashMap::new(),
            assigned_series: HashSet::new(),
            parameter_names: Vec::new(),
            plots: 0,
            main_hoists: Vec::new(),
            body_hoists: Vec::new(),
            body_nesting: 0,
            nesting: 0,
            function_hoists: HashMap::new(),
            function_hoist_slots: HashMap::new(),
            function_positions: Vec::new(),
            place: None,
            no_indicator: false,
            account_currency_read: false,
            exit_ids: HashMap::new(),
            bare_ids: HashMap::new(),
            prelude: Vec::new(),
            origins: Vec::new(),
            hoisted_getters: HashSet::new(),
            decl: None,
            env: Vec::new(),
            assigned: HashSet::new(),
            string_vars: HashMap::new(),
            redirected_records: None,
            no_records: false,
            loop_test: false,
            loop_writes: HashSet::new(),
            in_loop: false,
            tuple_types: None,
            once_count: 0,
            tuple_temps: 0,
            sandbox: None,
            in_offset: false,
            in_param: 0,
            bare_fields: false,
            in_hoisted_param: 0,
            bare_records: false,
            exempt_switches: HashSet::new(),
            discard_twice: false,
            arm_tail: false,
            statement_arms: 0,
            in_test: 0,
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
                ExprKind::Call { callee, .. } if matches!(callee_name(callee).as_deref(), Some("indicator" | "strategy" | "library"))))
        });
        strategy_first(stmts)?;
        self.static_arrays = crate::collections::static_arrays(stmts);
        self.js_objects = crate::udt::js_object_names(stmts);
        (self.from_int, self.int_intrabars) = crate::collections::from_int_sites(stmts);
        crate::walk::statements(stmts, &mut |s| collect_assigned(s, &mut self.assigned));
        self.assigned_series = assigned_series(stmts);
        if let Some(name) = var_conflict(stmts, &mut Vec::new()) {
            return Err(unsupported(
                format!("a var named like \"{}\" of the block around it", name.text),
                name.pos,
            ));
        }
        self.push_scope(Storage::Slot, "glb");
        let mut body = Body::default();
        for (stmt, place) in stmts.iter().zip(1..) {
            let from = body.stmts.len();
            if self.front.linked {
                self.place = Some(place);
            }
            self.statement(stmt, &mut body)?;
            if self.front.linked {
                for s in &mut body.stmts[from..] {
                    s.line = place;
                }
            }
        }
        self.scopes.pop();
        for (key, index) in std::mem::take(&mut self.function_hoist_slots) {
            if let Some(steps) = self.function_hoists.remove(&key) {
                body.stmts[index].prelude = steps;
            }
        }
        if self.sandbox.is_none() {
            self.probe_uncalled()?;
        }
        // Without `indicator()` the script runs, but no model comes out
        // (`declarationExecuted`; the host reports '腳本沒有輸出').
        let declared = self.decl.is_some();
        let decl = self.decl.take().unwrap_or_default();
        let calls = self.funcs.calls;
        let functions = self.funcs.take_functions();
        Ok(Program {
            main: body,
            calendar: calendar_names(stmts)
                || self
                    .env
                    .iter()
                    .any(|n| pine_std::environment::needs_calendar(n)),
            env: std::mem::take(&mut self.env),
            slots: std::mem::take(&mut self.slots),
            sites: std::mem::take(&mut self.sites),
            temps: self.temps,
            locals: self.locals,
            local_names: std::mem::take(&mut self.local_names),
            parameter_names: std::mem::take(&mut self.parameter_names),
            decl,
            declared,
            functions,
            calls,
            unseen: std::mem::take(&mut self.funcs.unseen),
            types: std::mem::take(&mut self.udts.infos),
            ta_states: self.ta_states,
            requests: std::mem::take(&mut self.requests),
            forming: None,
            nested_heikin_ashi: false,
            data: false,
            fixed_requests: false,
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
            loop_result: None,
        });
    }

    /// The current scope's `__result` (§4 T144).
    pub(crate) fn loop_result_slot(&mut self) -> u32 {
        if let Some(slot) = self.scope().loop_result {
            return slot;
        }
        let name = format!("{}{}___result", self.scope().prefix, self.scope().serial);
        let slot = self.new_slot(name, SlotKind::Let);
        self.scopes.last_mut().expect("a scope").loop_result = Some(slot);
        slot
    }

    /// The storage of a block nested in the current scope.
    pub(crate) fn nested_storage(&self) -> Storage {
        // Blocks nested in a switch statement's arm get slots of their own
        // (`$.let.if2_t`), like any statement block.
        match self.scope().storage {
            Storage::Slot | Storage::ArmSlot | Storage::Shared => Storage::Slot,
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

    /// Whether a name ahead of a dot or of its arguments is a variable. One
    /// named like a namespace never is: `position.top_right` and `plot(x)`
    /// stay the built-ins (`front/names.rs`, T148).
    pub(crate) fn hides(&self, name: &str) -> bool {
        self.lookup(name).is_some() && crate::front::names::RENAMED.binary_search(&name).is_err()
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
            varip: false,
        });
        id
    }

    /// A JavaScript local of this name (`""`: the generated JavaScript has
    /// none for it).
    pub(crate) fn new_local(&mut self, name: &str) -> u32 {
        self.locals += 1;
        self.local_names.push(Rc::from(name));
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
        if is_reserved(name) {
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
                // A `for … in` body or a switch's arm ahead of it has made
                // the slot of this name.
                let key = format!("{}:{}", kind == SlotKind::Var, name.text);
                if let Some(&slot) = self.scope().arm_slots.get(&key) {
                    return Ok(slot);
                }
                let s = self.scope();
                let slot_name = format!("{}{}_{}", s.prefix, s.serial, name.pinets_name());
                Ok(self.new_slot(slot_name, kind))
            }
            Storage::ArmSlot | Storage::Shared => {
                // A name of a `for … in` body stays declared after it.
                if self.scope().storage == Storage::Shared && self.lookup(&name.text).is_some() {
                    return Err(unsupported(
                        format!("a for…in body redeclaring \"{}\"", name.text),
                        name.pos,
                    ));
                }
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
                    self.learn_object(d);
                }
                Ok(())
            }
            AstStmt::Assign(assign) => self.assignment(assign, stmt, body),
            AstStmt::Expr(e) if self.front.pruned.contains(&e.pinets_node().pos) => {
                // `if (false) { a.push(x); }` (§4 T51).
                let mut then = Body::default();
                self.nested(|me| me.expression_statement(e, stmt, &mut then))?;
                let kind = StmtKind::If {
                    test: Expr::Const(Value::Bool(false)),
                    then,
                    otherwise: None,
                };
                self.finish(kind, stmt.line, body);
                Ok(())
            }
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
                self.count_outputs(&f.body);
                // Where the built-in variables of `ta` written as arguments
                // in its body are hoisted to (§4 T113): filled when the body
                // is lowered, at its first call.
                if self.scopes.len() == 1 {
                    let key = f.name.pos;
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
        self.loose = false;
        let mut prelude = {
            self.origins.clear();
            std::mem::take(&mut self.prelude)
        };
        // A script-body statement takes the built-in variables of `ta`
        // hoisted out of its blocks, IIFEs and lazy operands (§4 T113).
        if self.scopes.len() == 1 && self.nesting == 0 && self.funcs.current.is_none() {
            prelude.append(&mut self.main_hoists);
        }
        if self.funcs.current.is_some() && self.at_body_top() {
            prelude.append(&mut self.body_hoists);
        }
        // `blockTransfers`: what follows may not run (`inspectSecurityCalls`).
        if matches!(
            kind,
            StmtKind::If { .. }
                | StmtKind::For(_)
                | StmtKind::ForIn(_)
                | StmtKind::While { .. }
                | StmtKind::Break
                | StmtKind::Continue
                | StmtKind::Return(_)
        ) {
            if let Some(made) = self.made.last_mut() {
                made.clear();
            }
        }
        body.stmts.push(Stmt {
            prelude,
            kind,
            line,
        });
    }

    /// Whether the statement being lowered stands in no block, of the script
    /// or of the function it is in.
    pub(crate) fn at_body_top(&self) -> bool {
        match self.funcs.current {
            Some(_) => self.scopes.len() == 2 && self.nesting == self.body_nesting,
            None => self.scopes.len() == 1 && self.nesting == 0,
        }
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
        self.nesting += 1;
        self.made.push(HashMap::new());
        let result = f(self);
        self.made.pop();
        self.nesting -= 1;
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
        let mut init = reassociate(&d.init);
        if let Some(first) = self.front.snapshots.get(&d.init.pos) {
            init.kind = ExprKind::Ident {
                name: first.to_string(),
                pinets_var: false,
            };
        }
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
        let key = self.binding_key(name);
        match d.mode {
            DeclMode::Plain => {
                // `p = plot(...)`, `h = hline(...)` at the top level: the
                // plot is the value (M2 phase 7).
                if let Some((value, ty)) = self.plot_declaration(&init, line)? {
                    let slot = self.declaration_slot(&d.name, SlotKind::Let)?;
                    self.finish(StmtKind::Init { slot, value }, line, body);
                    return self.declare_slot(name, slot, ty, declared, key, d.name.pos);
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
                self.declare_slot(name, slot, ty, declared, key, d.name.pos)
            }
            DeclMode::Var | DeclMode::Varip => {
                let slot = self.declaration_slot(&d.name, SlotKind::Var)?;
                self.slots[slot as usize].varip |= d.mode == DeclMode::Varip;
                // `var lb = label.new(...)`: a thunk run once (§4 T21).
                if let Some((value, ty)) = self.factory_thunk(&init)? {
                    self.finish(StmtKind::InitVarThunk { slot, value }, line, body);
                    return self.declare_slot(name, slot, ty, declared, key, d.name.pos);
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
                    ExprKind::ForRange(_) | ExprKind::While(_) | ExprKind::ForIn(_) => {
                        let v = self.loop_value(node, crate::control::LoopUse::Var)?;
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
                self.declare_slot(name, slot, ty, declared, key, d.name.pos)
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
        // In a function the capture of a session's flag is made but `$.init`
        // still takes the flag itself.
        let flag = callee_name(object.pinets_node())
            .filter(|n| n.starts_with("session.is") && self.funcs.current.is_some())
            .filter(|_| self.namespace_value(object.pinets_node()));
        if let Some(name) = flag {
            if literal_offset(index, 5000).is_none() {
                return Err(unsupported(
                    "a computed history offset on a literal",
                    index.pos,
                ));
            }
            if !crate::func::literal_zero(index) {
                let env = self.environment(&name);
                self.capture(Capture::Flag(env));
            }
            return Ok(Some(self.expr(object, Cx::STATEMENT)?));
        }
        let literal = matches!(
            object.pinets_node().kind,
            ExprKind::Number { .. }
                | ExprKind::Bool(_)
                | ExprKind::String { .. }
                | ExprKind::Color { .. }
                | ExprKind::Index { .. }
        ) || {
            // `$.init(x, syminfo.mintick, 1)`; a flag is a record.
            let node = object.pinets_node();
            matches!(node.kind, ExprKind::Member { .. })
                && self.namespace_value(node)
                && callee_name(node).is_some_and(|n| {
                    // So is `$.init(x, barstate.isnew, 1)` in a function (§4 T242).
                    let state = n.starts_with("barstate.") && self.funcs.current.is_some();
                    state || pine_std::environment::ty(&n).is_some() && !n.starts_with("session.")
                })
        };
        if !literal || literal_offset(index, 5000).is_none() {
            return Ok(None);
        }
        Ok(Some(self.expr(object, Cx::STATEMENT)?))
    }

    fn declare_slot(
        &mut self,
        name: &str,
        slot: u32,
        ty: Ty,
        declared: Option<Ty>,
        key: String,
        pos: Pos,
    ) -> Result<(), CompileError> {
        if let Some(declared) = declared {
            if !assignable(declared, ty) && !loosely(declared, ty) {
                return Err(unsupported(
                    format!("a {} value declared {}", ty.name(), declared.name()),
                    pos,
                ));
            }
        }
        // A value of an unknown type stays one: what takes a number or a
        // string only refuses it.
        let ty = declared
            .filter(|d| !loosely(*d, ty))
            .map_or(ty, |d| kept(d, ty));
        let ty = self.widened(&key, ty);
        self.learnt.insert(key.clone(), ty);
        self.bind(
            name,
            Binding::Slot {
                slot,
                ty,
                declared,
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
        let name = &d.name.text;
        let mut held = match self.raw_branches(node) {
            true if self.assigned.contains(name) => Some(None),
            true => Some(self.held_series(node)),
            false => self.assigned_series.contains(name).then_some(None),
        };
        let block = matches!(
            node.kind,
            ExprKind::If(_) | ExprKind::Switch(_) | ExprKind::ForRange(_) | ExprKind::While(_)
        );
        let (value, ty) = if string && is_na(init) {
            (Expr::Const(Value::str("")), Ty::Na)
        } else if block {
            let v = self.value(init, Cx::STATEMENT, false)?;
            if v.raw {
                held = Some(None);
            }
            (v.expr, v.ty)
        } else {
            self.expr(init, Cx::STATEMENT)?
        };
        let local = self.new_local(&d.name.text);
        if let Some(series) = held {
            self.series_locals.insert(local, series);
        }
        self.finish(StmtKind::SetLocal { local, value }, line, body);
        let key = self.binding_key(&d.name.text);
        if let Some(declared) = declared {
            if !assignable(declared, ty) {
                return Err(unsupported(
                    format!("a {} value declared {}", ty.name(), declared.name()),
                    d.name.pos,
                ));
            }
        }
        let ty = declared.map_or(ty, |d| kept(d, ty));
        let ty = self.widened(&key, ty);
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
        let js = match self.front.carry_if.get(&d.name.pos)?.as_str() {
            "int" => Ty::Int,
            "bool" => Ty::Bool,
            _ => Ty::Float,
        };
        let ExprKind::If(ifx) = &init.pinets_node().kind else {
            return None;
        };
        let value = single_value(&ifx.then)?;
        Some(declared.or_else(|| self.static_type(value)).unwrap_or(js))
    }

    /// A literal `na` branch the type checker writes `""` (§4 T4, T45).
    pub(crate) fn is_empty_string(&self, e: &ast::Expr) -> bool {
        is_na(e) && self.front.empty_strings.contains(&e.pos)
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
            ExprKind::String { .. } => Ty::Str,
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
                } else if let Some(ty) = pine_std::environment::ty(&name) {
                    ty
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
            // `q[1] := v`: bare JavaScript too (§4 T143; not `+=`, and
            // `q[0] := v` assigns `q`).
            let current = matches!(&assign.target.pinets_node().kind,
                ExprKind::Index { index, .. } if crate::func::literal_zero(index));
            if assign.op == AssignOp::Reassign && !current {
                if let Some(message) = self.bare_error(&assign.target)? {
                    self.sandbox_error(message);
                }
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
        let looped = matches!(
            value.pinets_node().kind,
            ExprKind::ForRange(_) | ExprKind::While(_) | ExprKind::ForIn(_)
        );
        if looped && self.scope().storage == Storage::Shared {
            return Err(unsupported(
                "assigning the value of a loop in a for…in body",
                assign.value.pos,
            ));
        }
        let rhs = if assign.op == AssignOp::Reassign && string && is_na(&value) {
            Valued::plain((Expr::Const(Value::str("")), Ty::Na))
        } else if looped && self.scope().storage == Storage::Slot {
            self.loop_value(value.pinets_node(), crate::control::LoopUse::Assigned)?
        } else {
            self.value(&value, Cx::STATEMENT, false)?
        };
        if rhs.raw {
            return Err(unsupported(
                "assigning a built-in series returned by a switch, if or loop",
                assign.value.pos,
            ));
        }
        if assign.op != AssignOp::Reassign || matches!(binding, Binding::Slot { .. }) {
            self.no_bare_series(&value)?;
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
                // `x += close` is a string of the object; the other operators
                // take its number.
                if assign.op == AssignOp::Add && self.raw_branches(&value) {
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
                object_operand(current_ty, rhs.ty, pos)?;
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
        let ty = match declared {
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
                kept(declared, ty)
            }
            None => ty,
        };
        let before = self.learnt.get(&key).copied().unwrap_or(current_ty);
        self.learnt.insert(key, before.join(ty));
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
                Some("library") => {
                    if !global {
                        return Err(unsupported("library() in a block", e.pos));
                    }
                    return self.library(args, e.pos);
                }
                Some("strategy") => {
                    if !global {
                        return Err(unsupported("strategy() in a block", e.pos));
                    }
                    return self.strategy_statement(args, e.pos, line, body);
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
        self.bare_call = matches!(e.pinets_node().kind, ExprKind::Call { .. });
        let value = self.expr(&e, Cx::STATEMENT);
        self.bare_call = false;
        self.finish(StmtKind::Expr(value?.0), line, body);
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
    /// `any`: strings and objects too (`recordHistory`, §4 T167).
    pub(crate) fn record(&mut self, expr: Expr, any: bool) -> (u32, u32) {
        let slot = self.new_slot(format!("p{}", self.slots.len()), SlotKind::Record);
        let temp = self.new_temp();
        let step = Step::Record {
            slot,
            temp,
            expr,
            any,
        };
        match &mut self.redirected_records {
            Some(steps) => steps.push(step),
            None => {
                self.prelude.push(step);
                self.origins.push(0);
            }
        }
        (slot, temp)
    }

    /// Lowers an argument whose getters `getters` are hoisted. Node identities
    /// are addresses: they only mean something while the argument's tree is
    /// alive, so they are dropped afterwards.
    pub(crate) fn with_getters<T>(
        &mut self,
        getters: HashSet<usize>,
        lower: impl FnOnce(&mut Self) -> T,
    ) -> T {
        let added: Vec<usize> = getters
            .into_iter()
            .filter(|g| self.hoisted_getters.insert(*g))
            .collect();
        let lowered = lower(self);
        for g in &added {
            self.hoisted_getters.remove(g);
        }
        lowered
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
        let lowered = self.with_getters(getters, |me| me.argument(arg, cx, param))?;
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
        self.loose |= !cx.lazy && self.keeps_place(&lowered.0);
        Ok(lowered)
    }

    /// `const pN = color.param(<expr>)` runs in the arguments' order: an
    /// argument that calls a user function, may fail or reads what a function
    /// may write keeps its place before a later argument's hoisted calls (the
    /// frames' order; large comparison `seed 5` script 811; every `param`,
    /// R36). `before`: [`Lowering::loose`] ahead of the argument.
    pub(crate) fn placed(&mut self, v: Expr, arg: &ast::Expr, cx: Cx, before: bool) -> Expr {
        if cx.lazy
            || matches!(v, Expr::Const(_) | Expr::Temp(_))
            || !(self.calls_user_function(arg) || self.keeps_place(&v))
        {
            return v;
        }
        self.loose = before;
        Expr::Temp(self.temp(v, node_id(arg)))
    }

    /// Whether evaluating a value may raise an error or be seen, so that its
    /// place among the hoisted steps matters.
    pub(crate) fn keeps_place(&self, v: &Expr) -> bool {
        let mut found = false;
        crate::irwalk::expr(v, &mut |e| {
            found |= match e {
                Expr::CallUser { .. }
                | Expr::Method { .. }
                | Expr::Block(_)
                | Expr::New { .. }
                | Expr::CopyObject(_)
                | Expr::Data { .. }
                | Expr::Field { .. } => true,
                Expr::Read { offset, .. }
                | Expr::Series { offset, .. }
                | Expr::RecordRead { offset, .. }
                | Expr::Record { offset, .. } => matches!(offset, Offset::Checked { .. }),
                Expr::Env(i) => pine_std::environment::is_forecast(self.environment_name(*i)),
                Expr::Call { site, .. } => {
                    let name = &*self.sites[*site as usize].name;
                    !(crate::strategy::only_reads(name)
                        || name.starts_with("math.")
                        || name.starts_with("color.")
                        || matches!(name, "na" | "nz" | "int" | "float" | "bool"))
                }
                _ => false,
            }
        });
        found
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
            "array.first"
                | "array.set"
                | "str.substring"
                | "str.repeat"
                | "runtime.error"
                | "timeframe.in_seconds"
        ) || name.starts_with("array.")
            || name.starts_with("map.")
            || name.starts_with("matrix.")
            || name.starts_with("table.cell")
            || name == "table.clear"
            || crate::drawings::is_framed(name);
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
    pub(crate) fn source_frame(&self, line: u32) -> Rc<str> {
        // A method's frame is its Pine name too (`bump():8`, probe), an
        // overload's or a specialisation's the name of the generated
        // function (`f$overload2():5`).
        let function = self.funcs.active.last().map_or("#main".to_string(), |f| {
            let declared = self.funcs.declared.get(f);
            let names = self.front.calls.as_ref().map(|c| &c.names);
            declared
                .zip(names)
                .and_then(|(d, names)| names.get(&(d.decl.name.pos, self.funcs.instance)))
                .map_or_else(
                    || f.split('#').next().unwrap_or(f).to_string(),
                    String::clone,
                )
        });
        Rc::from(format!("{function}():{line}"))
    }

    /// `indicator(...)`: what the run records of its arguments
    /// (`context.indicator`; the rest is read from the text, `settings.rs`).
    /// Only arguments that fold to a constant are supported.
    fn indicator(&mut self, args: &[ast::Arg], pos: Pos) -> Result<(), CompileError> {
        self.new_declaration("indicator", pos)?;
        let mut decl = Declaration::default();
        let front = Rc::clone(&self.front);
        for (name, value) in &front.analysis.declared {
            let at = args
                .iter()
                .find(|a| a.name.as_ref().is_some_and(|n| n.text == *name))
                .map_or(pos, |a| a.start);
            let bad = || unsupported(format!("indicator({name}=) of this form"), at);
            let value = value.as_ref().ok_or_else(bad)?;
            let text = || match &value.value {
                Lit::Str(s) if value.ty == ConstType::Str => Ok(s.to_string()),
                _ => Err(bad()),
            };
            match name.as_str() {
                "title" => decl.title = Some(text()?),
                "shorttitle" => decl.shorttitle = Some(text()?),
                "format" => decl.format = Some(text()?),
                "overlay" => decl.overlay = Some(value.boolean().ok_or_else(bad)?),
                "max_labels_count"
                | "max_lines_count"
                | "max_boxes_count"
                | "max_polylines_count" => {
                    let kind = match name.as_str() {
                        "max_labels_count" => 0,
                        "max_lines_count" => 1,
                        "max_boxes_count" => 2,
                        _ => 3,
                    };
                    let count = value
                        .number()
                        .filter(|_| matches!(value.ty, ConstType::Int | ConstType::Float));
                    decl.max_drawings[kind] = Some(count.ok_or_else(bad)?);
                }
                name if crate::front::declaration::INDICATOR.contains(&name) => {}
                _ => return Err(bad()),
            }
        }
        self.decl = Some(decl);
        Ok(())
    }

    /// `library(title, overlay, dynamic_requests)`: a script like one with
    /// `indicator(title)`; the settings the page reads know no library.
    fn library(&mut self, args: &[ast::Arg], pos: Pos) -> Result<(), CompileError> {
        self.new_declaration("library", pos)?;
        let mut decl = Declaration::default();
        let names = crate::front::declaration::LIBRARY;
        for (i, arg) in args.iter().enumerate() {
            let name = match &arg.name {
                Some(n) => names.iter().find(|p| **p == n.text),
                None => names.get(i),
            };
            let value = &arg.value.pinets_node().kind;
            match (name, value) {
                (Some(&"title"), ExprKind::String { value, .. }) => {
                    decl.title = Some(value.clone());
                }
                (Some(&("overlay" | "dynamic_requests")), ExprKind::Bool(_)) => {}
                _ => return Err(unsupported("library() of this form", arg.start)),
            }
        }
        self.decl = Some(decl);
        Ok(())
    }

    /// The first of `indicator()` and `strategy()`, ahead of any plot.
    pub(crate) fn new_declaration(&self, kind: &str, pos: Pos) -> Result<(), CompileError> {
        if self.decl.is_some() {
            return Err(unsupported(format!("a second {kind}()"), pos));
        }
        if self.plots > 0 {
            return Err(unsupported(format!("plot() before {kind}()"), pos));
        }
        Ok(())
    }

    pub(crate) fn set_declaration(&mut self, decl: Declaration) {
        self.decl = Some(decl);
    }

    /// `plot(series, title, color, linewidth)`: a hoisted `plot.any` call
    /// with call-site id `#N`.
    fn plot(&mut self, args: &[ast::Arg], pos: Pos, line: u32) -> Result<Expr, CompileError> {
        if !self.has_declaration() {
            return Err(unsupported("plot() before indicator()", pos));
        }
        let (params, values, bound) = self.plot_arguments(args)?;
        if !bound.contains(&"series") {
            return Err(unsupported("plot() without a series", pos));
        }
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
            || self.hides(&name)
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

    /// The next `#N` id of `plot`, `hline` and `fill` (one counter).
    pub(crate) fn next_plot_id(&mut self) -> String {
        let id = format!("#{}", self.plots);
        self.plots += 1;
        id
    }

    /// The number `strategy.exit()` takes of the plots' (§4 T219): in a
    /// function the one of where the function stands.
    pub(crate) fn exit_id(&mut self, pos: Pos) -> String {
        match self.exit_ids.get(&pos) {
            Some(id) => id.clone(),
            None => self.next_plot_id(),
        }
    }

    /// The outputs written in a function have ids too, though nothing calls it
    /// (one that is called is refused, §4 T243).
    fn count_outputs(&mut self, body: &[ast::Stmt]) {
        let mut calls = Vec::new();
        crate::walk::expressions(body, &mut |e| {
            if let ExprKind::Call { callee, .. } = &e.kind {
                calls.extend(callee_name(callee).map(|name| (name, e.pos)));
            }
        });
        for (name, pos) in calls {
            if self.funcs.declared(&name) || self.hides(&name) {
                continue;
            }
            match name.as_str() {
                "plot" | "hline" | "fill" => {
                    self.next_plot_id();
                }
                // The one output a function may have that is called.
                "strategy.exit" => {
                    let id = self.next_plot_id();
                    self.exit_ids.insert(pos, id);
                }
                "plotshape" | "plotchar" | "plotarrow" | "plotbar" | "plotcandle" | "bgcolor"
                | "barcolor" => {
                    self.next_bare_id(&name);
                }
                _ => {}
            }
        }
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
        if (tail || cx.lazy) && self.tuple_types.is_some() {
            if let Some((expr, types)) = self.returned_tuple_call(node, cx)? {
                self.tuple_types.as_mut().expect("a tuple").push(types);
                return Ok(Valued::plain((expr, Ty::Unknown)));
            }
        }
        match &node.kind {
            ExprKind::If(ifx) => self.if_value(ifx, node.pos, cx, tail),
            ExprKind::Switch(sw) => self.switch_value(sw, node.pos, false),
            ExprKind::ForRange(_) | ExprKind::While(_) | ExprKind::ForIn(_) => {
                self.loop_value(node, crate::control::LoopUse::Value)
            }
            ExprKind::Ident { name, .. }
                if tail && !self.funcs.unwrapped && self.lookup(name).is_none() =>
            {
                match BuiltinSeries::from_name(name) {
                    // `$.get(time.__value, 0)`: a number, as elsewhere.
                    Some(series) if series.is_helper() => {
                        Ok(Valued::plain(self.identifier(name, node.pos)?))
                    }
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
                let raw = tail && self.raw_branches(node);
                let (expr, ty) = self.expr(&reassociate(e), cx)?;
                Ok(Valued { expr, ty, raw })
            }
        }
    }

    /// Whether a value written where the generated JavaScript leaves names
    /// unwrapped (an IIFE's `return`, a `let` initialiser) may be a bare
    /// built-in series: itself, or a branch of a `?:`. `time` and its like are
    /// read there (`$.get(time.__value, 0)`).
    pub(crate) fn raw_branches(&self, e: &ast::Expr) -> bool {
        if self.funcs.unwrapped {
            return false;
        }
        match &e.pinets_node().kind {
            ExprKind::Ident { name, .. } if self.lookup(name).is_some() => {
                self.held_by(name).is_some()
            }
            ExprKind::Ident { name, .. } if self.lookup(name).is_none() => {
                BuiltinSeries::from_name(name).is_some_and(|s| !s.is_helper())
            }
            ExprKind::Ternary {
                then, otherwise, ..
            } => self.raw_branches(then) | self.raw_branches(otherwise),
            _ => false,
        }
    }

    /// What a JavaScript local holds: a price series ([`Self::series_locals`]).
    pub(crate) fn held_by(&self, name: &str) -> Option<Option<BuiltinSeries>> {
        match self.lookup(name)? {
            Binding::Local { local, .. } => self.series_locals.get(local).copied(),
            Binding::Slot { .. } => None,
        }
    }

    /// The series a bare name stands for.
    fn held_series(&self, e: &ast::Expr) -> Option<BuiltinSeries> {
        let ExprKind::Ident { name, .. } = &e.pinets_node().kind else {
            return None;
        };
        match self.held_by(name) {
            Some(series) => series,
            None => BuiltinSeries::from_name(name),
        }
    }

    /// Refuses a local that holds a price series where the generated text has
    /// its bare name (`o := a`, `xs.push(a)`, `switch a`): what is stored or
    /// compared there is the series object.
    pub(crate) fn no_bare_series(&self, e: &ast::Expr) -> Result<(), CompileError> {
        match &e.pinets_node().kind {
            ExprKind::Ident { name, .. } if self.held_by(name).is_some() => Err(unsupported(
                format!("\"{name}\", a built-in series in a local, as it is"),
                e.pos,
            )),
            ExprKind::Ternary {
                then, otherwise, ..
            } => {
                self.no_bare_series(then)?;
                self.no_bare_series(otherwise)
            }
            _ => Ok(()),
        }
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
                if matches!(operand.pinets_node().kind, ExprKind::If(_)) {
                    return Err(unsupported("an if inside an operator", e.pos));
                }
                let (arg, ty) = self.expr(operand, cx)?;
                match op {
                    UnaryOp::Not | UnaryOp::Bang => {
                        if !self.conditional(ty, operand) {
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
                        // `-display.all`: a JavaScript symbol is no number.
                        if ty == Ty::Display {
                            return Err(unsupported("an operator on a display value", e.pos));
                        }
                        let out = match ty {
                            Ty::Int | Ty::Trades | Ty::TradesOrInt => Ty::Int,
                            Ty::TradesOrFloat | Ty::Float | Ty::Na | Ty::Bool => Ty::Float,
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
                if !self.conditional(test_ty, test) {
                    return Err(unsupported(
                        format!("a {} condition", test_ty.name()),
                        test.pos,
                    ));
                }
                let (mut a, ta) = self.branch_value(then, cx)?;
                let (mut b, tb) = self.branch_value(otherwise, cx)?;
                let ty = ta.join(tb);
                // A string `?:` writes a literal `na` branch as `""`
                // (`pine-booleans.ts:670-676`, DESIGN.md §4 T4), as the type
                // checker types it.
                if self.is_empty_string(then) {
                    a = Expr::Const(Value::str(""));
                }
                if self.is_empty_string(otherwise) {
                    b = Expr::Const(Value::str(""));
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
        self.runs_once(node)?;
        if let ExprKind::Member { .. } = node.kind {
            if let Some(hoisted) = self.getter(node) {
                return Ok(hoisted);
            }
            if let Some(hoisted) = self.strategy_argument(node) {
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
            let saved_bare = std::mem::replace(&mut self.bare_fields, false);
            let result = self.index(object, index, node.pos, cx, Some(param));
            self.in_param = saved;
            self.bare_fields = saved_bare;
            return result;
        }
        // `$.param(bar_index, undefined, $$.id + 'pN')` in a function reads
        // the entry capture (same value; §4 T26), except where a function's
        // `return` was walked twice (`$.get(bar_index, 0)`, §4 T84), where a
        // global passed as is is captured instead.
        let twice = self.walked_twice(cx);
        if param == ArgParam::Dollar && !twice && crate::func::is_bar_index(self, node) {
            self.capture(Capture::BarIndex);
        }
        // Not inside a hoisted record's expression (`color.param(c ? f(g)
        // : x)` keeps the global: phase-5 fuzzer `seed 201`).
        // Not inside a hoisted record's expression (`color.param(c ? g(a)
        // : x)` keeps `a`, `seed 201`), while the inline records of a lazy
        // call do capture (`c ? color.rgb(300, f(a)) : x`, phase-6 fuzzer
        // `seed 6` script 61).
        if param == ArgParam::Dollar && twice {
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

    /// A branch of a `?:`: an `if` with statements or a `switch` may stand there,
    /// evaluated in place (`c ? a : (() => { … })()`).
    fn branch_value(&mut self, e: &ast::Expr, cx: Cx) -> Result<Lowered, CompileError> {
        let statements = match &e.pinets_node().kind {
            ExprKind::If(i) => needs_iife(i),
            ExprKind::Switch(_) => true,
            _ => false,
        };
        if !statements || self.in_param > 0 || self.funcs.return_expr || self.no_records {
            return self.expr(e, cx.lazy());
        }
        let v = self.value(e, cx.lazy(), false)?;
        match v.raw {
            true => Err(unsupported(
                "a built-in series given by a switch or if here",
                e.pos,
            )),
            false => Ok((v.expr, v.ty)),
        }
    }

    /// Whether a function's own `return` is being lowered where the
    /// transformer walks it a second time (§4 T84): its lazy operands, but
    /// not those inside a hoisted record (`return math.max(c ? ta.wma(high,
    /// 5) : x, 1)` has `const p4 = math.param(c ? … : …)` ahead of it, walked
    /// once; R29).
    pub(crate) fn walked_twice(&self, cx: Cx) -> bool {
        cx.lazy && self.funcs.return_expr && self.in_hoisted_param == 0 && !self.in_receiver
    }

    /// The arguments of `T.new(…)` or of a method, which stay where they are
    /// written: in a function's own `return` they are walked twice (§4 T84),
    /// but not in an argument hoisted ahead of it (`const p4 =
    /// $.param(T.new($.get(close, 1)))`, T239).
    pub(crate) fn in_a_return<T>(&mut self, f: impl FnOnce(&mut Self) -> T) -> T {
        let walked = self.funcs.return_expr && self.in_hoisted_param == 0 && !self.in_receiver;
        let saved = std::mem::replace(&mut self.new_args_twice, walked);
        let out = f(self);
        self.new_args_twice = saved;
        out
    }

    /// `a.slice(k[1], 3)` of `a.slice(k[1], 3).get(0)`: walked once there.
    pub(crate) fn method_receiver(
        &mut self,
        object: &ast::Expr,
        cx: Cx,
    ) -> Result<Lowered, CompileError> {
        let saved = std::mem::replace(&mut self.in_receiver, true);
        let receiver = self.expr(object, cx);
        self.in_receiver = saved;
        receiver
    }

    /// An expression inside a `param` record (see [`Lowering::in_param`]).
    pub(crate) fn param_expr(&mut self, e: &ast::Expr, cx: Cx) -> Result<Lowered, CompileError> {
        self.in_param += 1;
        let bare = !matches!(e.pinets_node().kind, ExprKind::Ternary { .. });
        let saved_bare = std::mem::replace(&mut self.bare_fields, bare);
        let hoisted = u32::from(!cx.lazy);
        self.in_hoisted_param += hoisted;
        let result = self.expr(e, cx);
        self.bare_fields = saved_bare;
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
                // In a returned `switch` names are what they are.
                Binding::Local { iife: true, ty, .. }
                    if self.in_offset && !self.funcs.unwrapped =>
                {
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
        // `timenow` of `$.pine`: a number.
        if name == pine_std::environment::NOW {
            return Ok((Expr::Env(self.environment(name)), Ty::Int));
        }
        Err(unsupported(format!("the name \"{name}\""), pos))
    }

    fn member(&mut self, e: &ast::Expr, cx: Cx) -> Result<Lowered, CompileError> {
        // A field of an object, an enum member (M2 phase 5, `udt.rs`).
        if let ExprKind::Member { object, property } = &e.kind {
            if let Some(udt) = self.udt_of(object) {
                return self.field_read(object, property, udt, cx, e.pos);
            }
            if self.is_made(object) {
                return self.made_field(object, property, cx, e.pos);
            }
        }
        if let Some(member) = self.enum_member(e) {
            return member;
        }
        if self.hoisted_getters.contains(&node_id(e)) {
            if let Some(hoisted) = self.getter(e) {
                return Ok(hoisted);
            }
            if let Some(def) = callee_name(e).and_then(|n| pine_std::ta::function(&n)) {
                // In a nested operand: a call like any other.
                let (call, ty) = self.ta_getter_with(def, e.pos, true)?;
                return Ok((Expr::Temp(self.temp(call, node_id(e))), ty));
            }
        }
        let name = callee_name(e).ok_or_else(|| unsupported("this member access", e.pos))?;
        if let Some(state) = name.strip_prefix("barstate.").and_then(BarState::from_name) {
            return Ok((Expr::BarState(state), Ty::Bool));
        }
        let named = |value: Value, called: bool| Expr::Named { value, called };
        if let Some(v) = pine_std::math_constant(&name) {
            return Ok((named(Value::Num(v), true), Ty::Float));
        }
        if let Some(c) = pine_std::color_constant(&name) {
            return Ok((named(Value::str(c), true), Ty::Color));
        }
        if let Some(all) = self.all_drawings(&name, e.pos) {
            return Ok(all);
        }
        if let Some(value) = self.strategy_value(e, &name)? {
            return Ok(value);
        }
        // The drawing and output constants (`outputs.rs`); the display
        // symbols only as a `display` argument.
        if let Some((family, v)) = self.drawing_constant_of(e) {
            let ty = if family == "display" {
                Ty::Display
            } else {
                Ty::Str
            };
            return Ok((Expr::Const(Value::str(v)), ty));
        }
        // `ta.tr`: a built-in variable, `ta.tr()` in place.
        if let Some(def) = pine_std::ta::function(&name) {
            if def.getter.is_some() {
                return self.ta_getter(def, e.pos);
            }
        }
        // `order.*`: plain members of the namespace (`order.descending`).
        match name.as_str() {
            "order.ascending" => return Ok((named(Value::Num(1.0), false), Ty::Int)),
            "order.descending" => return Ok((named(Value::Num(0.0), false), Ty::Int)),
            // Scripts run on the chart here, never in an alert.
            "runtime.calculation.mode" => return Ok((Expr::Const(Value::str("chart")), Ty::Str)),
            "runtime.calculation.mode.chart" => {
                return Ok((Expr::Const(Value::str("chart")), Ty::Str))
            }
            "runtime.calculation.mode.alert" => {
                return Ok((Expr::Const(Value::str("alert")), Ty::Str))
            }
            _ => {}
        }
        let space = name.split('.').next().unwrap_or("");
        if !self.hides(space) {
            if let Some(ty) = pine_std::environment::ty(&name) {
                return Ok((Expr::Env(self.environment(&name)), ty));
            }
            if let Some((value, ty)) = pine_std::environment::constant_value(&name) {
                return Ok((named(value, false), ty));
            }
        }
        Err(unsupported(format!("\"{name}\""), e.pos))
    }

    /// Whether `x.m(...)` calls a method of the script: not a function of a
    /// namespace, nor a type's `new`.
    pub(crate) fn user_method(&self, object: &ast::Expr, method: &str) -> bool {
        self.funcs.is_method(method)
            && !matches!(&object.pinets_node().kind, ExprKind::Ident { name, .. }
                if !self.hides(name)
                    && (self.udts.by_name.contains_key(name)
                        || crate::front::names::RENAMED.binary_search(&name.as_str()).is_ok()
                        || RESERVED.contains(&name.as_str())
                            && BuiltinSeries::from_name(name).is_none()))
    }

    /// Whether `x.m(...)` calls the script's method whatever `x` is: the name
    /// is none of the collections' and drawings' (`BUILTIN_METHOD_NAMES`),
    /// and not overloaded.
    pub(crate) fn own_method(&self, object: &ast::Expr, method: &str) -> bool {
        self.user_method(object, method)
            && !self.funcs.overloads.contains_key(method)
            && !crate::front::methods::is_builtin_method_name(method)
    }

    /// The target of `x.m(...)` where the overload resolution wrote the call
    /// anew (`m$overloadN(x, ...)`, `m$typeN(x, ...)`).
    pub(crate) fn resolved_method(&self, e: &ast::Expr, method: &str) -> Option<(String, u32)> {
        if let ExprKind::Call { callee, .. } = &e.pinets_node().kind {
            if let ExprKind::Member { object, .. } = &callee.pinets_node().kind {
                if !self.user_method(object, method) {
                    return None;
                }
            }
        }
        let resolution = self.front.calls.as_ref()?;
        let at = (self.funcs.instance, e.pos, method.to_string());
        let target = resolution.calls.get(&at)?;
        if target.instance == 0 && !resolution.groups.contains(method) {
            return None;
        }
        self.user_target(e, method)
    }

    /// The value of a call that is not a tuple's.
    fn single_value_call(
        &self,
        call: crate::func::Call,
        name: &str,
        pos: Pos,
    ) -> Result<Lowered, CompileError> {
        if call.tuple.is_some() {
            return Err(unsupported(
                format!("the tuple of {name}() outside a tuple declaration"),
                pos,
            ));
        }
        Ok((call.expr, call.ty))
    }

    /// A namespace's value whose history is a plain value's. In the script
    /// body `barstate.isfirst[1]` and the session's flags are records of
    /// the flag instead (`$.param(flag, undefined, 'p', true)`).
    pub(crate) fn plain_value(&self, e: &ast::Expr) -> bool {
        let node = e.pinets_node();
        let flag = || {
            callee_name(node)
                .is_some_and(|n| n.starts_with("barstate.") || n.starts_with("session.is"))
        };
        matches!(node.kind, ExprKind::Member { .. })
            && self.namespace_value(node)
            && (self.funcs.current.is_some() || !flag())
    }

    /// A built-in value that is no series: `barstate.*`, `syminfo.*`,
    /// `timeframe.*`, a constant.
    fn namespace_value(&self, node: &ast::Expr) -> bool {
        let Some(name) = callee_name(node) else {
            return false;
        };
        let space = name.split('.').next().unwrap_or("");
        !self.hides(space)
            && (name
                .strip_prefix("barstate.")
                .is_some_and(|n| BarState::from_name(n).is_some())
                || pine_std::environment::ty(&name).is_some())
    }

    pub(crate) fn environment_name(&self, index: u32) -> &str {
        &self.env[index as usize]
    }

    /// The index of a value the host fills in ([`Program::env`]).
    pub(crate) fn environment(&mut self, name: &str) -> u32 {
        if let Some(i) = self.env.iter().position(|n| &**n == name) {
            return i as u32;
        }
        self.env.push(Rc::from(name));
        (self.env.len() - 1) as u32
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
            // `$.get($.get(x, 0), k)`: the current value (probe). So it is
            // below the root of a lazy call's argument there: `return c ?
            // ta.barssince(high > high[3]) : 5` (R29).
            let lazily = self.in_param > 0 && self.walked_twice(cx);
            let twice = self.new_args_twice && self.in_hoisted_param == 0;
            if argument.is_none() && (twice || lazily) {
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
                    None if is_helper(name) => None,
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
                            format!("the history of \"{name}\" in a function's return"),
                            pos,
                        ))
                    }
                };
                if let Some(read) = current {
                    if literal_offset(index, 10000).is_none() {
                        return Err(unsupported(
                            "a computed history offset in a function's return",
                            pos,
                        ));
                    }
                    return Ok(read);
                }
            }
            // §4 T84: in a function's twice-walked `return`, a lazy
            // argument `x[k]` of a JavaScript name (a parameter, a built-in
            // series) is `param($.get(x, 0), k)`: a record of its value.
            if let (Some(param), true) = (argument, self.walked_twice(cx)) {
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
                    if is_helper(name) && self.lookup(name).is_none() {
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
                            // `$.param(a, 1)` of a series is a view of it.
                            match self.series_locals.get(&local) {
                                None => {}
                                Some(Some(series))
                                    if param != ArgParam::Request && !self.walked_twice(cx) =>
                                {
                                    let offset = Offset::Const(k);
                                    let series = *series;
                                    return Ok((Expr::Series { series, offset }, ty));
                                }
                                Some(_) => {
                                    return Err(unsupported(
                                        "the history of a built-in series in a local",
                                        pos,
                                    ))
                                }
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
                    && series.is_helper()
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
        let mut plain_member = false;
        if let ExprKind::Member {
            object: owner,
            property,
        } = &node.kind
        {
            if let Some(read) = self.field_history(owner, property, index, cx, pos)? {
                return Ok(read);
            }
            if let Some(def) = callee_name(node)
                .filter(|n| !self.hides(n.split('.').next().unwrap_or("")))
                .and_then(|n| pine_std::ta::function(&n))
                .filter(|d| d.getter.is_some())
            {
                // `ta.nvi[1]`: `$.param(ta.nvi("_ta0"), undefined, 'p1', true)`
                // where a getter that is an argument itself goes.
                let (slot, temp, ty) = self.ta_getter_record(def, pos)?;
                let (offset, need) = self.offset_of(index, 5000, line, cx, argument)?;
                self.need_history(slot, need);
                return Ok((Expr::RecordRead { slot, temp, offset }, ty));
            }
            if let Some((slot, temp, ty)) = self.strategy_record(node, pos)? {
                let (offset, need) = self.offset_of(index, 5000, line, cx, argument)?;
                self.need_history(slot, need);
                return Ok((Expr::RecordRead { slot, temp, offset }, ty));
            }
            if !self.namespace_value(node) {
                return Err(unsupported("the history of a namespace value", pos));
            }
            plain_member = self.plain_value(node);
            // `session.ismarket[1]` in a function: the flag is captured at
            // entry (`stockScopeFunctionHistory`), read at any offset.
            let flag = callee_name(node).filter(|n| n.starts_with("session.is"));
            if let (Some(name), None | Some(ArgParam::Dollar), true) =
                (flag, argument, self.funcs.current.is_some())
            {
                if crate::func::literal_zero(index) {
                    return self.expr(object, cx);
                }
                let env = self.environment(&name);
                if let Some(slot) = self.capture(Capture::Flag(env)) {
                    let (offset, need) = self.offset_of(index, 5000, line, cx, argument)?;
                    self.need_history(slot, need);
                    return Ok((Expr::Read { slot, offset }, Ty::Bool));
                }
            }
            // `barstate.isfirst[1]` in a block, a loop or an IIFE of the
            // script's body: the body records it on every bar, as `ta.nvi[1]`
            // (`namespaceVariableHistory`).
            if !plain_member && (self.scopes.len() > 1 || self.nesting > 0 || self.no_records) {
                let (expr, ty) = self.expr(object, Cx::STATEMENT)?;
                let slot = self.new_slot(format!("p{}", self.slots.len()), SlotKind::Record);
                let temp = self.new_temp();
                self.main_hoists.push(Step::Record {
                    slot,
                    temp,
                    expr,
                    any: true,
                });
                let (offset, need) = self.offset_of(index, 5000, line, cx, argument)?;
                self.need_history(slot, need);
                return Ok((Expr::RecordRead { slot, temp, offset }, ty));
            }
        }
        // A literal is indexed as a JavaScript value (`true[1]`): a tagged
        // offset is a computed member the sandbox refuses.
        if plain_member
            || matches!(
                node.kind,
                ExprKind::Number { .. }
                    | ExprKind::Bool(_)
                    | ExprKind::String { .. }
                    | ExprKind::Color { .. }
            )
        {
            if let Some(param) = argument {
                // `$.param(5, 1, 'pN')`: a record of the literal.
                let Some(k) = literal_offset(index, 5000) else {
                    // `$.param(flag, temp, 'pN')` behind the offset's check.
                    if !matches!(param, ArgParam::Dollar | ArgParam::Math) || self.no_records {
                        return Err(unsupported("a computed history offset on a literal", pos));
                    }
                    let (offset, need) = self.offset_of(index, 5000, line, cx, argument)?;
                    let (value, ty) = self.expr(object, cx)?;
                    let slot = self.new_slot(format!("p{}", self.slots.len()), SlotKind::Record);
                    self.need_history(slot, need);
                    let read = Expr::Record {
                        slot,
                        value: Box::new(value),
                        offset,
                        typed: param == ArgParam::Dollar,
                    };
                    return Ok((read, ty));
                };
                let (value, ty) = self.expr(object, cx)?;
                return Ok((self.param_value(value, k, param), ty));
            }
            if literal_offset(index, 5000).is_none() {
                self.sandbox_error("dynamic computed member access is not allowed");
                let (_, ty) = self.expr(object, cx)?;
                return Ok((Expr::Const(Value::Undef), ty));
            }
            let (value, ty) = self.expr(object, cx)?;
            // `"abc"[1]` is a character.
            if !matches!(ty, Ty::Int | Ty::Float | Ty::Bool) {
                return Err(unsupported("the history of a string", pos));
            }
            return Ok((self.instead(value, Value::Undef), ty));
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
        // Its getters are hoisted as an argument's are.
        let (_, getters) = argument_order(object, cx.lazy);
        let (value, ty) = self.with_getters(getters, |me| me.param_expr(object, cx))?;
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
        let (slot, temp) = self.record(value, true);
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
            ArgParam::Request => value,
            ArgParam::Plain => self.instead(value, Value::NA),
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

    /// A value in the place of another that is not used: one of the host's data
    /// is read all the same (`dividends.future_amount[1]`).
    fn instead(&self, value: Expr, result: Value) -> Expr {
        let name = match value {
            Expr::Env(i) => self.environment_name(i),
            _ => "",
        };
        if !pine_std::environment::is_forecast(name) {
            return Expr::Const(result);
        }
        Expr::Cond {
            test: Box::new(value),
            then: Box::new(Expr::Const(result.clone())),
            otherwise: Box::new(Expr::Const(result)),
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
        // `close[i[0]]` of a JavaScript variable (a loop's): its record, where
        // `i[0]` elsewhere is `undefined` (§4 T248).
        if let ExprKind::Index { object, .. } = &index.pinets_node().kind {
            let name = object.pinets_ident();
            if name.is_some_and(|n| matches!(self.lookup(&n), Some(Binding::Local { .. }))) {
                return Err(unsupported(
                    "the history of a loop's variable as a history offset",
                    index.pos,
                ));
            }
        }
        // A value read by a function of its own is that function here for some
        // of what has a history, not its number (DESIGN.md §4 T230).
        let node = index.pinets_node();
        if matches!(node.kind, ExprKind::Member { .. })
            && callee_name(node).is_some_and(|n| crate::slices::is_getter(&n))
        {
            return Err(unsupported(
                "a built-in value itself as a history offset",
                index.pos,
            ));
        }
        let (value, ty) = self.expr(&reassociate(index), cx)?;
        if !ty.counted().is_numeric() {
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
            if !self.conditional(tl, left) {
                return Err(unsupported(
                    format!("`{}` on a {} value", op_name(op), tl.name()),
                    left.pos,
                ));
            }
            let (r, tr) = self.expr(right, cx.lazy())?;
            if !self.conditional(tr, right) {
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
        // `display.all - display.status_line`.
        if tl == Ty::Display && tr == Ty::Display && matches!(op, BinaryOp::Add | BinaryOp::Sub) {
            let add = op == BinaryOp::Add;
            if let (Expr::Const(Value::Str(a)), Expr::Const(Value::Str(b))) = (&l, &r) {
                if let Some(t) = pine_draw::display::combine(a.as_str(), b.as_str(), add) {
                    return Ok((Expr::Const(Value::str(&t)), Ty::Display));
                }
            }
            let name = if add {
                "display.__union"
            } else {
                "display.__minus"
            };
            let site = self.site(name, String::new(), vec!["left", "right"], left.pos.line);
            let f: BuiltinFn = if add {
                pine_draw::display::union
            } else {
                pine_draw::display::minus
            };
            return Ok((
                Expr::Call {
                    f,
                    site,
                    args: vec![l, r],
                },
                Ty::Display,
            ));
        }
        if (tl == Ty::Display || tr == Ty::Display) && !matches!(op, BinaryOp::Eq | BinaryOp::Ne) {
            return Err(unsupported("an operator on a display value", left.pos));
        }
        if !matches!(op, BinaryOp::Eq | BinaryOp::Ne) {
            object_operand(tl, tr, left.pos)?;
        }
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
        let bare = std::mem::take(&mut self.bare_call);
        // `id.method(...)` on an array (M2 phase 5, `collections.rs`),
        // `T.new(...)`, `obj.copy()` (`udt.rs`).
        if let Some(lowered) = self.strategy_call(e, callee, args, cx)? {
            return Ok(lowered);
        }
        if let ExprKind::Member { object, property } = &callee.pinets_node().kind {
            // An overloaded or specialised method.
            if let Some(target) = self.resolved_method(e, property) {
                let call = self.resolved_method_call(e, target, object, args, cx)?;
                return self.single_value_call(call, property, pos);
            }
            // One of a footprint or its rows (`footprints.rs`).
            if let Some(lowered) = self.footprint_method(object, property, args, cx, pos)? {
                return Ok(lowered);
            }
            // A method of a drawing (`drawings.rs`).
            if let Some(lowered) = self.drawing_method(object, property, args, cx, pos)? {
                return Ok(lowered);
            }
            if let Some(lowered) = self.method_call(object, property, args, cx, pos, bare)? {
                return Ok(lowered);
            }
            if let Some(lowered) = self.udt_call(object, property, args, cx, pos)? {
                return Ok(lowered);
            }
            // `x.m(...)` of a user method.
            if self.user_method(object, property) {
                if self.funcs.overloads.contains_key(property) {
                    return Err(unsupported(format!("{property}() on this receiver"), pos));
                }
                let call = self.method_user_call(e, property, object, args, cx)?;
                return self.single_value_call(call, property, pos);
            }
        }
        let generic = match &e.kind {
            ExprKind::Call { generic, .. } => generic.as_ref(),
            _ => None,
        };
        let mut name = ast::pinets_callee_name(callee, generic)
            .ok_or_else(|| unsupported("this call", pos))?;
        // `TypeInferencePass`: `array.from` of ints is an int array.
        if name == "array.from" && self.from_int.contains(&pos) {
            name = "array.__from_int".to_string();
        }
        if name == "plot" || name == "indicator" {
            return Err(unsupported(format!("{name}() inside an expression"), pos));
        }
        // The drawings (`drawings.rs`) and the outputs (`outputs.rs`).
        if !self.funcs.declared(&name) && !self.hides(name.split('.').next().unwrap_or("")) {
            if let Some(lowered) = self.drawing_call(e, &name, args, cx)? {
                return Ok(lowered);
            }
            if matches!(
                name.as_str(),
                "plotshape"
                    | "plotchar"
                    | "plotarrow"
                    | "plotbar"
                    | "plotcandle"
                    | "bgcolor"
                    | "barcolor"
                    | "hline"
                    | "fill"
                    | "alertcondition"
            ) {
                return Err(unsupported(format!("{name}() inside an expression"), pos));
            }
        }
        if !name.contains('.') && self.hides(&name) {
            // The variable hides the built-in: "e is not a function".
            return Err(unsupported(format!("calling the variable \"{name}\""), pos));
        }
        if self.is_request(callee) {
            return self.security_value(e, args);
        }
        if let Some(kind) = self.data_kind(callee) {
            return self.data_call(e, kind, args);
        }
        if let Some(target) = self.user_target(e, &name) {
            let call = self.user_call(e, target, args, cx)?;
            return self.single_value_call(call, &name, pos);
        }
        if self.funcs.overloads.contains_key(&name) {
            return Err(unsupported(format!("overloads of \"{name}\""), pos));
        }
        // `array.new<T>` of a user-defined type: `array.new(size, initial)`.
        let mut array_type = None;
        if name == "array.new" || name == "matrix.new" {
            let elem = match generic.and_then(|g| self.element_type(&g.top_level())) {
                Some(elem @ (pine_std::Elem::Udt(_) | pine_std::Elem::Drawing(_))) => elem,
                _ => return Err(unsupported(format!("{name}() of this type"), pos)),
            };
            array_type = Some(if name == "array.new" {
                Ty::Array(elem)
            } else {
                Ty::Matrix(elem)
            });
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
                self.element_type(t)
                    .ok_or_else(|| unsupported(format!("a map of {t}"), pos))
            };
            let key = match elem(k)? {
                pine_std::Elem::Udt(_) => return Err(unsupported(format!("a map by {k}"), pos)),
                key => key,
            };
            map_type = Some(Ty::Map(key, elem(v)?));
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
        if (name == "input" || name.starts_with("input."))
            && !self.funcs.declared(&name)
            && !self.hides("input")
        {
            return self.input_call(e, &name, args, cx);
        }
        let def: &'static FunctionDef =
            pine_std::function(&name).ok_or_else(|| unsupported(format!("{name}()"), pos))?;
        let mut ordered = self.positional_arguments(def, args)?;
        if def.name == "ticker.standard" && args.is_empty() && !self.hides("syminfo") {
            ordered = Some(vec![main_ticker(pos)]);
        }
        let args = ordered.as_deref().unwrap_or(args);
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
        let outer = self.loose;
        for (i, arg) in args.iter().enumerate() {
            let before = self.loose;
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
                let (v, ty) = self.pattern_argument(def.name, &arg.value, cx)?;
                // An object where the text of the format goes, or an array of
                // the script's objects with one.
                let object = |t: &Ty| {
                    matches!(
                        t,
                        Ty::Udt(_) | Ty::Array(_) | Ty::Map(..) | Ty::Matrix(_) | Ty::Drawing(_)
                    )
                };
                let printed = matches!(types.first(), Some(Ty::Array(pine_std::Elem::Udt(_))));
                if object(&ty) || printed && ty != Ty::Na {
                    return Err(unsupported(
                        format!("{}() of objects with a format", def.name),
                        arg.start,
                    ));
                }
                (v, ty)
            } else {
                self.ordered_argument(&arg.value, cx, ArgParam::of(def.name))?
            };
            let v = self.placed(v, &arg.value, cx, before);
            let direct = matches!(arg.value.pinets_node().kind, ExprKind::Member { .. });
            let ty = crate::strategy::passed(ty, &arg.value);
            let printed = ty == Ty::Trades;
            let ty = match ty {
                _ if !ty.is_trades() => ty,
                Ty::Trades if crate::strategy::prints(def.name, i) => Ty::Str,
                _ if !crate::strategy::takes_trades(def.name, args, direct) => Ty::Unknown,
                _ if direct => Ty::Int,
                _ => ty,
            };
            // `String(object)`, whatever the format.
            let v = match printed && ty == Ty::Str {
                true => self.trades_text(v, pos),
                false => v,
            };
            // So does one that may fail before a later argument's request.
            let v = if !cx.lazy
                && def.schedule == Schedule::Hoisted
                && !matches!(v, Expr::Const(_) | Expr::Temp(_))
                && self.loose
                && !before
                && self.requests_later(&args[i + 1..])
            {
                self.loose = before;
                Expr::Temp(self.temp(v, node_id(&arg.value)))
            } else {
                v
            };
            let ok = crate::collections::accepts(kind, ty.counted())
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
            params.push(match &arg.name {
                _ if !is_clock(def.name) => {
                    *def.params.get(i).unwrap_or(def.params.last().unwrap())
                }
                None => projection::POSITIONAL,
                Some(n) => *clock_parameter(&n.text).expect("a parameter"),
            });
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
            "array.new" | "matrix.new" => array_type.unwrap_or(Ty::Unknown),
            name if Drawing::from_name(name).is_some() => {
                Ty::Drawing(Drawing::from_name(name).expect("a drawing"))
            }
            _ => crate::collections::returns(def, &types),
        };
        // `color.new` of a constant shade and transparency is
        // `color._stockTint(shade, transp, true)` (§4 T46).
        let def: &'static FunctionDef = if def.name == "color.new" && self.folded_tint(pos) {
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
        // The arguments of a call a function returns are read once more
        // (§4 T84): values, not series.
        let read = self.funcs.return_expr && self.in_param == 0 && !cx.lazy;
        let f: BuiltinFn = match def.name {
            "nz" if read => pine_std::core::nz_values,
            _ => def.f,
        };
        let call = Expr::Call {
            f,
            site,
            args: values,
        };
        if def.schedule == Schedule::Hoisted && !cx.lazy {
            self.loose = outer;
            let id = self.temp(call, node_id(e));
            Ok((Expr::Temp(id), ty))
        } else {
            Ok((call, ty))
        }
    }
}

/// Refuses a script that reads `strategy.*` in a statement ahead of
/// `strategy()`: on the first bar there is no account yet.
fn strategy_first(stmts: &[ast::Stmt]) -> Result<(), CompileError> {
    let declares = |s: &ast::Stmt| {
        matches!(&s.kind, AstStmt::Expr(e) if matches!(&e.kind,
            ExprKind::Call { callee, .. } if callee_name(callee).as_deref() == Some("strategy")))
    };
    let Some(at) = stmts.iter().position(declares) else {
        return Ok(());
    };
    let mut found = None;
    crate::walk::expressions(&stmts[..at], &mut |e| {
        let named = matches!(&e.kind, ExprKind::Ident { name, .. } if name == "strategy");
        found = found.or(named.then_some(e.pos));
    });
    match found {
        Some(pos) => Err(unsupported("strategy.* ahead of strategy()", pos)),
        None => Ok(()),
    }
}

/// An argument the compiler writes.
fn written(kind: ExprKind, pos: ast::Pos) -> ast::Arg {
    ast::Arg {
        name: None,
        value: ast::Expr {
            kind,
            pos,
            group_start: None,
        },
        start: pos,
    }
}

/// `ticker.standard()` is of the running symbol, `syminfo.tickerid`.
fn main_ticker(pos: ast::Pos) -> ast::Arg {
    let object = ExprKind::Ident {
        name: "syminfo".into(),
        pinets_var: false,
    };
    let member = ExprKind::Member {
        object: Box::new(written(object, pos).value),
        property: "tickerid".into(),
    };
    written(member, pos)
}

impl Lowering {
    /// Named arguments that reach the function as an object: a local of an IIFE
    /// written as one is `{text: $.let.q}`, a slot there is none of, and the
    /// function gets `undefined` (§4 T178). Refused.
    pub(crate) fn no_lost_local(&self, args: &[ast::Arg]) -> Result<(), CompileError> {
        for a in args {
            let (Some(name), Some(value)) = (&a.name, a.value.pinets_ident()) else {
                continue;
            };
            if matches!(self.lookup(&value), Some(Binding::Local { iife: true, .. })) {
                return Err(unsupported(
                    format!("\"{value}\", a local, as the named argument {}=", name.text),
                    a.start,
                ));
            }
        }
        Ok(())
    }

    /// Named arguments moved to their parameters (`namedParamsFor`), which
    /// must follow each other without a gap. `None`: there is none.
    fn positional_arguments(
        &self,
        def: &FunctionDef,
        args: &[ast::Arg],
    ) -> Result<Option<Vec<ast::Arg>>, CompileError> {
        let Some(first) = args.iter().find(|a| a.name.is_some()) else {
            return Ok(None);
        };
        let refused = || unsupported(format!("named arguments of {}()", def.name), first.start);
        // The functions whose arguments the code generator does not move.
        let object = is_clock(def.name)
            || matches!(
                def.name.split('.').next().unwrap_or(""),
                "timestamp" | "alert" | "max_bars_back" | "array" | "matrix" | "map"
            )
            || pine_vm::calendar::DateField::from_name(def.name).is_some();
        if object && !def.name.contains(".new") {
            self.no_lost_local(args)?;
        }
        // `time(p1, {session: …})`: in the order written, bound at run time.
        if is_clock(def.name) {
            let named = args.iter().filter_map(|a| a.name.as_ref());
            return match named.clone().all(|n| clock_parameter(&n.text).is_some()) {
                true => Ok(None),
                false => Err(refused()),
            };
        }
        // `timestamp({year: …})`: the binder takes the object.
        const STAMP: &[&str] = &[
            "timezone", "year", "month", "day", "hour", "minute", "second",
        ];
        let stamp = def.name == "timestamp";
        if let ([only], true) = (args, stamp) {
            if only.name.as_ref().is_some_and(|n| n.text == "dateString") {
                return Ok(Some(vec![ast::Arg {
                    name: None,
                    ..only.clone()
                }]));
            }
        }
        let space = def.name.split_once('.').map(|n| n.0);
        if matches!(space, Some("array" | "matrix" | "map"))
            && !pine_std::catalogue::takes_names(def.name)
        {
            return crate::collections::by_name(def, args, 0);
        }
        let params: &[&str] = if stamp { STAMP } else { def.params };
        if !stamp && !pine_std::catalogue::takes_names(def.name) {
            return Err(refused());
        }
        let mut bound: Vec<Option<&ast::Arg>> = vec![None; params.len()];
        for (i, arg) in args.iter().enumerate() {
            let k = match &arg.name {
                None if stamp => return Err(refused()),
                None => i,
                Some(n) => params
                    .iter()
                    .position(|p| *p == n.text)
                    .ok_or_else(refused)?,
            };
            match bound.get_mut(k) {
                Some(slot) if slot.is_none() => *slot = Some(arg),
                _ => return Err(refused()),
            }
        }
        if stamp && bound[0].is_none() {
            bound.remove(0);
        }
        let count = bound.iter().rposition(Option::is_some).map_or(0, |i| i + 1);
        // `ticker.new(p1, p2, undefined, p3)`: a setting that is left out is
        // an empty text to it.
        let left_out = |i: usize| {
            let kind = match def.kind(i) {
                Accepts::Str => ExprKind::String {
                    value: String::new(),
                    multiline: false,
                },
                Accepts::NumericOrBool => ExprKind::Bool(false),
                _ => return None,
            };
            (def.name.starts_with("ticker.") && i >= def.min_args)
                .then(|| written(kind, first.start))
        };
        bound[..count]
            .iter()
            .enumerate()
            .map(|(i, a)| match a {
                Some(a) => Ok(ast::Arg {
                    name: None,
                    ..(*a).clone()
                }),
                None => left_out(i).ok_or_else(refused),
            })
            .collect::<Result<Vec<_>, _>>()
            .map(Some)
    }

    /// `input.int(...)`, `input(...)`: the default (`pine_std::input`). The
    /// analysis has checked the arguments and written a constant default
    /// into the call; `active` is evaluated after the others.
    fn input_call(
        &mut self,
        e: &ast::Expr,
        name: &str,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Lowered, CompileError> {
        let pos = e.pos;
        // One behind a named one goes to another place in JavaScript.
        let named = args.iter().position(|a| a.name.is_some());
        if let Some(a) = named.and_then(|n| args[n..].iter().find(|a| a.name.is_none())) {
            return Err(unsupported(
                format!("a positional argument of {name}() after a named one"),
                a.start,
            ));
        }
        let front = Rc::clone(&self.front);
        let Some((index, site)) = front
            .analysis
            .sites
            .iter()
            .enumerate()
            .find(|(_, s)| s.at == pos)
        else {
            // The analysis skips the branch a constant `?:` never takes.
            if cx.lazy {
                let site = self.site(name, String::new(), Vec::new(), pos.line);
                let f: BuiltinFn = pine_std::input::unreached;
                // Its arguments are written there all the same: what they
                // read stays alive.
                let mut read = Vec::new();
                for a in args {
                    if !matches!(a.value.pinets_node().kind, ExprKind::Tuple(_)) {
                        read.push(self.ordered_argument(&a.value, cx, ArgParam::Plain)?.0);
                    }
                }
                return Ok((
                    Expr::Call {
                        f,
                        site,
                        args: read,
                    },
                    Ty::Na,
                ));
            }
            return Err(unsupported(format!("{name}() here"), pos));
        };
        if cx.header {
            return Err(unsupported(format!("{name}() in a loop header"), pos));
        }
        let function = name.strip_prefix("input.").unwrap_or("");
        let order = crate::front::inputs::positional(function);
        let mut names: Vec<&'static str> = Vec::new();
        let mut values = Vec::new();
        let mut ty = Ty::Na;
        let mut last = None;
        for (i, arg) in args.iter().enumerate() {
            let param = match &arg.name {
                Some(n) => n.text.as_str(),
                None => order.get(i).copied().unwrap_or(""),
            };
            match param {
                "active" => last = Some(&arg.value),
                "defval" => {
                    let (value, own) = self.ordered_argument(&arg.value, cx, ArgParam::Plain)?;
                    ty = own;
                    let value = match &site.inlined {
                        Some(literal) => Expr::Const(crate::front::inputs::value(literal)),
                        None => value,
                    };
                    names.push("defval");
                    values.push(value);
                }
                _ => {
                    let items = match &arg.value.pinets_node().kind {
                        ExprKind::Tuple(items) => items.iter().collect(),
                        _ => vec![&arg.value],
                    };
                    for item in items {
                        let (value, _) = self.ordered_argument(item, cx, ArgParam::Plain)?;
                        if !matches!(value, Expr::Const(_)) {
                            names.push("");
                            values.push(value);
                        }
                    }
                }
            }
        }
        if let Some(active) = last {
            let (value, _) = self.ordered_argument(active, cx, ArgParam::Plain)?;
            names.push("active");
            values.push(value);
        }
        let ty = match function {
            "int" | "time" => Ty::Int,
            "float" | "price" | "source" => Ty::Float,
            "bool" => Ty::Bool,
            "color" => Ty::Color,
            "string" | "text_area" | "session" | "symbol" | "timeframe" => Ty::Str,
            _ => ty,
        };
        let f: BuiltinFn = match function {
            "" | "source" => pine_std::input::current,
            "color" => pine_std::input::color,
            "symbol" => pine_std::input::symbol,
            _ => pine_std::input::kept,
        };
        let site = self.site(name, format!("in_{index}"), names, pos.line);
        let call = Expr::Call {
            f,
            site,
            args: values,
        };
        if cx.lazy {
            Ok((call, ty))
        } else {
            Ok((Expr::Temp(self.temp(call, node_id(e))), ty))
        }
    }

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
            // Which of the two forms: a date string, or the parts with or
            // without a time zone first.
            "timestamp" => {
                let zoned =
                    args.len() > 1 && matches!(self.static_type(&args[0].value), Some(Ty::Str));
                let parts = args.len() - usize::from(zoned);
                if args.len() > 1 && !(3..=6).contains(&parts) {
                    return Err(unsupported(
                        format!("timestamp() with {} arguments", args.len()),
                        pos,
                    ));
                }
            }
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
            _ => self.ordered_argument(e, cx, ArgParam::Plain),
        }
    }

    /// Whether `color.new(shade, transp)` is a folded tint
    /// (`color._stockTint`, §4 T46, T89): always, or where the plan of the
    /// call that runs this body names it.
    fn folded_tint(&self, pos: Pos) -> bool {
        match self.front.tints.get(&pos) {
            Some(Tint::Always) => true,
            Some(Tint::Site(site)) => self
                .funcs
                .plan
                .as_ref()
                .is_some_and(|p| p.tints.contains(site)),
            None => false,
        }
    }

    /// Whether one of these arguments asks for another dataset.
    fn requests_later(&self, args: &[ast::Arg]) -> bool {
        let mut found = false;
        for a in args {
            crate::walk::expression(&a.value, &mut |x| {
                if let ExprKind::Call { callee, .. } = &x.kind {
                    found |= self.is_hoisted_request(callee);
                }
            });
        }
        found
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
/// Whether the script names a built-in series read from the bars' calendar
/// (a variable of such a name counts too).
fn calendar_names(stmts: &[ast::Stmt]) -> bool {
    let mut found = false;
    let mut look = |e: &ast::Expr| {
        if let ExprKind::Ident { name, .. } = &e.kind {
            found |= BuiltinSeries::from_name(name).is_some_and(BuiltinSeries::needs_calendar);
        }
    };
    crate::walk::expressions(stmts, &mut look);
    // `f(x = hour) =>`.
    crate::walk::statements(stmts, &mut |s| {
        if let AstStmt::Function(f) = &s.kind {
            f.params
                .iter()
                .filter_map(|p| p.default.as_ref())
                .for_each(&mut look);
        }
    });
    found
}

/// A `var` (or `varip`) of a block whose name a block around it declares
/// without `var`, before or after: the generated JavaScript's `var` belongs
/// to the whole function and meets the other's `let` (`Identifier 'v' has
/// already been declared (7:4)`, a position of the generated text; R34).
fn var_conflict<'a>(
    stmts: &'a [ast::Stmt],
    around: &mut Vec<HashSet<&'a str>>,
) -> Option<&'a ast::Name> {
    let mut own = HashSet::new();
    let flat = crate::func::flatten(stmts);
    for s in &flat {
        match &s.kind {
            AstStmt::VarDecl(d) => {
                for d in &d.declarators {
                    if d.mode == DeclMode::Plain {
                        own.insert(d.name.text.as_str());
                    } else if around.iter().any(|b| b.contains(d.name.text.as_str())) {
                        return Some(&d.name);
                    }
                }
            }
            AstStmt::Tuple(t) => own.extend(t.names.iter().map(|n| n.text.as_str())),
            _ => {}
        }
    }
    around.push(own);
    let mut found = None;
    for s in flat {
        let blocks: Vec<&'a [ast::Stmt]> = match &s.kind {
            // A function's `var`s are its own.
            AstStmt::Function(f) => {
                found = found.or(var_conflict(&f.body, &mut Vec::new()));
                Vec::new()
            }
            // Without a discriminant a switch is a chain of `if`s.
            AstStmt::Expr(e) => match &e.pinets_node().kind {
                ExprKind::Switch(sw) if sw.discriminant.is_none() => {
                    sw.cases.iter().map(|c| c.body.as_slice()).collect()
                }
                _ => Vec::new(),
            },
            _ => crate::walk::child_blocks(s),
        };
        for b in blocks {
            found = found.or_else(|| var_conflict(b, around));
        }
    }
    around.pop();
    found
}

/// The names that `:=` gives a price series (`b := close`, `b := c ? a : 1`
/// where `a = open`), told by their names alone.
fn assigned_series(stmts: &[ast::Stmt]) -> HashSet<String> {
    fn names<'a>(e: &'a ast::Expr, out: &mut Vec<&'a str>) {
        match &e.pinets_node().kind {
            ExprKind::Ident { name, .. } => out.push(name),
            ExprKind::Ternary {
                then, otherwise, ..
            } => {
                names(then, out);
                names(otherwise, out);
            }
            _ => {}
        }
    }
    let mut given: Vec<(String, Vec<String>, bool)> = Vec::new();
    crate::walk::statements(stmts, &mut |s| {
        let mut add = |name: &str, value: &ast::Expr, assigned: bool| {
            let mut from = Vec::new();
            names(value, &mut from);
            if !from.is_empty() {
                let from = from.into_iter().map(str::to_string).collect();
                given.push((name.to_string(), from, assigned));
            }
        };
        match &s.kind {
            AstStmt::VarDecl(d) => {
                for x in &d.declarators {
                    add(&x.name.text, &x.init, false);
                }
            }
            AstStmt::Assign(a) => {
                if let ExprKind::Ident { name, .. } = &a.target.pinets_node().kind {
                    add(name, &a.value, true);
                }
            }
            _ => {}
        }
    });
    let is_series = |n: &str| BuiltinSeries::from_name(n).is_some_and(|series| !series.is_helper());
    let mut held: HashSet<&str> = HashSet::new();
    loop {
        let before = held.len();
        for (name, from, _) in &given {
            if from
                .iter()
                .any(|n| is_series(n) || held.contains(n.as_str()))
            {
                held.insert(name);
            }
        }
        if held.len() == before {
            break;
        }
    }
    let assigned = given.iter().filter(|(_, from, assigned)| {
        *assigned
            && from
                .iter()
                .any(|n| is_series(n) || held.contains(n.as_str()))
    });
    assigned.map(|(name, _, _)| name.clone()).collect()
}

fn collect_assigned(stmt: &ast::Stmt, out: &mut HashSet<String>) {
    if let AstStmt::Assign(a) = &stmt.kind {
        if let ExprKind::Ident { name, .. } = &a.target.kind {
            out.insert(name.clone());
        }
    }
}

/// Whether an expression reads a variable `name` (`label.new(...)` reads no
/// variable `label`, [`Lowering::hides`]).
fn mentions(e: &ast::Expr, name: &str) -> bool {
    let namespace = crate::front::names::RENAMED.binary_search(&name).is_ok();
    let (mut alone, mut spaces) = (Vec::new(), Vec::new());
    crate::walk::expression(e, &mut |x| match &x.kind {
        ExprKind::Ident { name: n, .. } if n == name => alone.push(node_id(x)),
        ExprKind::Member { object: o, .. } | ExprKind::Call { callee: o, .. } if namespace => {
            let o = o.pinets_node();
            if matches!(&o.kind, ExprKind::Ident { .. }) {
                spaces.push(node_id(o));
            }
        }
        _ => {}
    });
    alone.iter().any(|id| !spaces.contains(id))
}

/// A call anywhere in an expression.
pub(crate) fn has_call(e: &ast::Expr) -> bool {
    let mut found = false;
    crate::walk::expression(e, &mut |x| {
        found |= matches!(x.kind, ExprKind::Call { .. });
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

/// Refuses an object as the operand of an arithmetic operator or an order:
/// JavaScript goes through its text (`plot(close) + 33` is
/// `"[object Object]33"`). Beside a string only the string matters.
fn object_operand(a: Ty, b: Ty, at: Pos) -> Result<(), CompileError> {
    let object = |t: &Ty| {
        matches!(
            t,
            Ty::Array(_)
                | Ty::Map(..)
                | Ty::Matrix(_)
                | Ty::Udt(_)
                | Ty::Drawing(_)
                | Ty::Plot
                | Ty::Display
        )
    };
    match [a, b].into_iter().find(object) {
        Some(t) if a != Ty::Str && b != Ty::Str => Err(unsupported(
            format!("an operator on a {} value", t.name()),
            at,
        )),
        _ => Ok(()),
    }
}

/// The result type of an arithmetic operator.
pub(crate) fn arithmetic_type(op: BinOp, a: Ty, b: Ty) -> Ty {
    let (a, b) = (a.counted(), b.counted());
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
    if words.len() == 2 && matches!(words[0], "const" | "input" | "simple" | "series") {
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
        name => Ty::Drawing(Drawing::from_name(name)?),
    })
}

/// A value the lowering has no type for, declared a number or a bool.
fn loosely(declared: Ty, value: Ty) -> bool {
    value == Ty::Unknown && matches!(declared, Ty::Int | Ty::Float | Ty::Bool)
}

/// Whether a value may go to a variable declared of a type. The type
/// checks passed; the runtime keeps the value as it is (a float in an
/// `int`, `ta.change(cond)`'s number in a `bool`, §4 T37).
pub(crate) fn assignable(declared: Ty, value: Ty) -> bool {
    match declared {
        Ty::Int | Ty::Float => value.counted().is_numeric() || value == Ty::Bool,
        Ty::Bool => matches!(value, Ty::Bool | Ty::Int | Ty::Float),
        Ty::Str => matches!(value, Ty::Str | Ty::Na),
        Ty::Color => matches!(value, Ty::Color | Ty::Na),
        // Nothing looks at the type written for an array of numbers: the array
        // itself knows which it holds (§4 T92).
        Ty::Array(pine_std::Elem::Int | pine_std::Elem::Float) => {
            let numbers = |e| matches!(e, pine_std::Elem::Int | pine_std::Elem::Float);
            value == Ty::Na || matches!(value, Ty::Array(e) if numbers(e))
        }
        Ty::Array(_) | Ty::Udt(_) | Ty::Enum(_) | Ty::Map(..) | Ty::Matrix(_) | Ty::Drawing(_) => {
            value == declared || value == Ty::Na
        }
        _ => false,
    }
}

/// The type a variable declared so has with such a value: a bool in an
/// `int` stays a bool (§4 T165), which most of what takes a number refuses.
pub(crate) fn kept(declared: Ty, value: Ty) -> Ty {
    match (declared, value) {
        (Ty::Int | Ty::Float, Ty::Bool) => value,
        (Ty::Int | Ty::Float, _) if value.is_trades() => value,
        (Ty::Array(_), Ty::Array(_)) => declared.join(value),
        _ => declared,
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
