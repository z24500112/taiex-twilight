// SPDX-License-Identifier: AGPL-3.0-only

//! Everything between the syntax tree and the IR (DESIGN.md §2.2): source
//! normalisation, the version check, PineTS's re-association, the
//! compile-time checks this phase can meet, name resolution and static
//! types, the evaluation schedule, lowering.
//!
//! M2 phases 0 to 6 (user functions: `func.rs`; arrays: `collections.rs`;
//! user-defined types and enums: `udt.rs`; the stateful built-ins:
//! `ta.rs`). A script using anything beyond
//! them is refused with
//! [`CompileError::Unsupported`] ("not supported yet: <feature> at
//! line:column"), so the host can leave it to the JavaScript engine.

use std::collections::HashMap;
use std::fmt;

use pine_syntax::ast::{self, ExprKind, StmtKind};
use pine_vm::ir::Declaration;
use pine_vm::Program;

mod collections;
mod control;
mod dead;
mod fold;
mod func;
mod jstype;
mod lower;
mod order;
mod outputs;
mod reassoc;
mod ta;
mod udt;
mod walk;

pub use reassoc::reassociate;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CompileError {
    /// A feature of a later phase.
    Unsupported {
        feature: String,
        line: u32,
        column: i32,
    },
    /// A type error the JavaScript engine reports while it prepares the
    /// script (`PineTypeError`: coded `第 L 行，第 C 欄：… (CEnnnnn)`
    /// errors); the worker answers it with `error` alone.
    TypeError(String),
    /// An error of the transpilation (`Failed to transpile …`) or of the
    /// plot budget; the worker sends `logs` before it.
    Error(String),
}

impl CompileError {
    pub fn is_unsupported(&self) -> bool {
        matches!(self, CompileError::Unsupported { .. })
    }
}

/// The prefix of an [`CompileError::Unsupported`] message.
pub const UNSUPPORTED: &str = "not supported yet: ";

impl fmt::Display for CompileError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            CompileError::Unsupported {
                feature,
                line,
                column,
            } => write!(f, "{UNSUPPORTED}{feature} at {line}:{column}"),
            CompileError::TypeError(text) | CompileError::Error(text) => f.write_str(text),
        }
    }
}

/// The transpiler's prefix of a compile error (`Failed to transpile …`).
const TRANSPILE: &str = "Failed to transpile Pine Script version 6: ";

/// `lowerPineSeeds`' first step (§4 T52): CR LF and CR become LF.
pub fn normalize_source(source: &str) -> String {
    source.replace("\r\n", "\n").replace('\r', "\n")
}

/// openpinescript's `detectVersion`: the first
/// `/^\s*\/\/\s*@version\s*=\s*(\d+)\s*$/im` line.
pub fn detect_version(source: &str) -> Option<u64> {
    source
        .split(['\n', '\u{2028}', '\u{2029}'])
        .find_map(|line| {
            let s = line.trim_matches(pine_vm::value::is_js_space);
            let s = s
                .strip_prefix("//")?
                .trim_start_matches(pine_vm::value::is_js_space);
            let s = s
                .strip_prefix("@version")?
                .trim_start_matches(pine_vm::value::is_js_space);
            let s = s
                .strip_prefix('=')?
                .trim_start_matches(pine_vm::value::is_js_space);
            if s.is_empty() || !s.bytes().all(|b| b.is_ascii_digit()) {
                return None;
            }
            s.parse().ok()
        })
}

/// Compiles a script. `source` is the text the host sent.
pub fn compile(source: &str) -> Result<Program, CompileError> {
    compile_with(source, true).map(|(program, _)| program)
}

/// The declaration as the worker's `prepare` reports it. The constant
/// checks (`Division by zero`, the `math.round` precision) belong to the
/// transpilation: `prepare` does not fail on them, but its scan of the
/// declaration's settings does, and it then reports the title alone with
/// every setting at its default.
pub fn prepare(source: &str) -> Result<Declaration, CompileError> {
    let (program, constants) = compile_with(source, false)?;
    Ok(match constants {
        Ok(()) => program.decl,
        Err(_) => Declaration {
            title: program.decl.title,
            ..Declaration::default()
        },
    })
}

/// Compiles; with `constant_checks` also runs the transpilation's checks
/// (constants, plot budget) and fails on them, without it returns the
/// constant checks' outcome beside the program.
fn compile_with(
    source: &str,
    constant_checks: bool,
) -> Result<(Program, Result<(), CompileError>), CompileError> {
    let source = normalize_source(source);
    match detect_version(&source) {
        Some(6) => {}
        Some(v) => {
            return Err(CompileError::Unsupported {
                feature: format!("Pine Script version {v}"),
                line: 1,
                column: 1,
            })
        }
        None => {
            return Err(CompileError::Unsupported {
                feature: "a script without //@version".into(),
                line: 1,
                column: 1,
            })
        }
    }
    let program = pine_syntax::parse(&source).map_err(|e| syntax_error(&e))?;
    // The type checks (pine-booleans.ts, stage 3) come before the constant
    // checks (pine-request-rules.ts, stage 6): lower first.
    let (mut lowered, sandbox) = lower_settled(&program.body, frames_on(&source))?;
    // `stockValidatePineStrings` (stage 6, after the type checks): every
    // `str.repeat` of the tree, called or not (§4 T112).
    check_string_repeats(&program.body)?;
    dead::remove_dead_code(&mut lowered);
    let constants = check_constants(&program.body);
    if !constant_checks {
        return Ok((lowered, constants));
    }
    constants?;
    // The sandbox's validation of the generated JavaScript.
    if let Some(message) = sandbox {
        return Err(CompileError::Error(message));
    }
    // `requirePinePlotLimit` (`web/src/pine-plot-budget.ts`).
    if lowered.plot_count > PLOT_LIMIT {
        return Err(CompileError::Error(format!(
            "RE10140 · The script creates too many plots ({}). The limit is {PLOT_LIMIT}.",
            lowered.plot_count
        )));
    }
    Ok((lowered, Ok(())))
}

/// `this.stockBuiltinFrames` of the code generator
/// (`web/pine-execution-build.ts:267`): the source text (comments and
/// strings included) has one of these words, between JavaScript word
/// boundaries (ASCII letters, digits, `_`). Then every user call and every
/// framed built-in carries its source frame, which errors name.
pub fn frames_on(source: &str) -> bool {
    const WORDS: &[&str] = &[
        "box",
        "set_left",
        "set_right",
        "set_lefttop",
        "set_rightbottom",
        "set_top_left_point",
        "set_bottom_right_point",
        "set_xloc",
        "get_price",
        "table",
        "first",
        "set",
        "substring",
        "repeat",
        "in_seconds",
        "runtime",
        "range",
        "percentrank",
        "percentile_nearest_rank",
        "percentile_linear_interpolation",
        "pivot_point_levels",
        "mom",
        "roc",
        "change",
        "array",
        "matrix",
        "map",
    ];
    source
        .split(|c: char| !(c.is_ascii_alphanumeric() || c == '_'))
        .any(|word| {
            WORDS.contains(&word)
                || word.strip_prefix("cell_set_").is_some_and(|rest| {
                    !rest.is_empty() && rest.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                })
        })
}

/// The most plots a script may have.
const PLOT_LIMIT: u32 = 64;

/// A parser error as the worker reports it (`stockPineParserMessage`,
/// `web/pine-strings-build.ts:115-127`): a `PineTypeError` (a coded error,
/// a reserved name, the parser's own `第 L 行` errors, a field assignment on
/// a call) as the type checks report theirs, any other inside `Failed to
/// transpile …`.
fn syntax_error(e: &pine_syntax::SyntaxError) -> CompileError {
    let message = e.engine_message();
    let type_error = e.code.is_some()
        || message != e.text
        || e.text.starts_with("第 ")
        || e.message
            .starts_with("Unable to determine the object for the field assignment.");
    if type_error {
        CompileError::TypeError(message)
    } else {
        CompileError::Error(format!("{TRANSPILE}{}", e.text))
    }
}

/// Lowers the script; variable types widen with their assignments, so it
/// lowers again until they settle.
fn lower_settled(
    body: &[ast::Stmt],
    frames: bool,
) -> Result<(Program, Option<String>), CompileError> {
    let mut known: HashMap<String, pine_std::Ty> = HashMap::new();
    for _ in 0..8 {
        let (result, learnt, sandbox) = lower::Lowering::new(known.clone(), frames).run(body);
        if result.is_err() || learnt == known {
            return result.map(|p| (p, sandbox));
        }
        known = learnt;
    }
    Err(CompileError::Unsupported {
        feature: "variable types that do not settle".into(),
        line: 1,
        column: 1,
    })
}

/// `stockValidatePineStrings` (`web/pine-strings-build.ts:127-153`, §4
/// T112): the whole syntax tree is walked (functions and methods that are
/// never called, field defaults included) and every `str.repeat` call whose
/// `repeat` argument — the named one, else the second positional — is a
/// negative number literal or `-literal` is CE10039, without a position.
pub(crate) fn check_string_repeats(body: &[ast::Stmt]) -> Result<(), CompileError> {
    fn negative(args: &[ast::Arg]) -> bool {
        let repeat = args
            .iter()
            .find(|a| a.name.as_ref().is_some_and(|n| n.text == "repeat"))
            .or_else(|| args.iter().filter(|a| a.name.is_none()).nth(1))
            .map(|a| a.value.pinets_node());
        match repeat.map(|e| &e.kind) {
            Some(ExprKind::Number { value, .. }) => *value < 0.0,
            Some(ExprKind::Unary {
                op: ast::UnaryOp::Neg,
                operand,
            }) => matches!(
                operand.pinets_node().kind,
                ExprKind::Number { value, .. } if -value < 0.0
            ),
            _ => false,
        }
    }
    let mut found = false;
    let mut check = |e: &ast::Expr| {
        if let ExprKind::Call { callee, args, .. } = &e.kind {
            if let ExprKind::Member { object, property } = &callee.kind {
                if property == "repeat"
                    && matches!(&object.kind, ExprKind::Ident { name, .. } if name == "str")
                    && negative(args)
                {
                    found = true;
                }
            }
        }
    };
    walk::expressions(body, &mut check);
    // Field defaults are expressions of the tree as well.
    walk::statements(body, &mut |s| {
        if let StmtKind::Type(t) = &s.kind {
            for field in &t.fields {
                if let Some(d) = &field.default {
                    walk::expression(d, &mut check);
                }
            }
        }
    });
    if found {
        return Err(CompileError::TypeError(
            "The \"str.repeat()\" function cannot have a negative \"repeat\" value. Use a positive value in the function call. (CE10039)".into(),
        ));
    }
    Ok(())
}

/// The constant checks (`fold.rs`) over the whole tree.
fn check_constants(body: &[ast::Stmt]) -> Result<(), CompileError> {
    let mut bindings = HashMap::new();
    let mut written = Vec::new();
    let mut expressions = Vec::new();
    collect(body, &mut bindings, &mut written, &mut expressions);
    for name in written {
        if let Some(b) = bindings.get_mut(&name) {
            let b: &mut fold::Binding = b;
            b.foldable = false;
        }
    }
    let folder = fold::Folder { bindings };
    fold::check(&folder, &expressions).map_err(|m| CompileError::Error(format!("{TRANSPILE}{m}")))
}

/// Every declaration, assignment and expression of the script, nested
/// blocks included (`pine-request-rules.ts` checks every division of the
/// tree). A name declared more than once is not folded (scope resolution
/// by name being out of reach here); one declared inside a loop is, unless
/// it is assigned (`binding.loops` only grows with writes).
fn collect<'a>(
    body: &'a [ast::Stmt],
    bindings: &mut HashMap<String, fold::Binding<'a>>,
    written: &mut Vec<String>,
    expressions: &mut Vec<&'a ast::Expr>,
) {
    let mut declared: HashMap<String, usize> = HashMap::new();
    collect_in(body, bindings, written, expressions, &mut declared);
    for (name, count) in declared {
        if count > 1 {
            written.push(name);
        }
    }
}

fn collect_in<'a>(
    body: &'a [ast::Stmt],
    bindings: &mut HashMap<String, fold::Binding<'a>>,
    written: &mut Vec<String>,
    expressions: &mut Vec<&'a ast::Expr>,
    declared: &mut HashMap<String, usize>,
) {
    for stmt in body {
        let mut own: Vec<&'a ast::Expr> = Vec::new();
        match &stmt.kind {
            StmtKind::Sequence(items) => {
                collect_in(items, bindings, written, expressions, declared)
            }
            StmtKind::VarDecl(decl) => {
                for d in &decl.declarators {
                    let annotated = d.ty.as_deref().is_some_and(|t| {
                        t.split_whitespace().any(|w| w == "simple" || w == "series")
                    });
                    bindings.insert(
                        d.name.text.clone(),
                        fold::Binding {
                            initial: &d.init,
                            foldable: !annotated,
                        },
                    );
                    own.push(&d.init);
                }
            }
            StmtKind::Assign(a) => {
                if let ExprKind::Ident { name, .. } = &a.target.kind {
                    written.push(name.clone());
                }
                own.push(&a.target);
                own.push(&a.value);
            }
            StmtKind::Expr(e) => own.push(e),
            StmtKind::Tuple(t) => {
                for n in &t.names {
                    written.push(n.text.clone());
                }
                own.push(&t.init);
            }
            StmtKind::If(i) => {
                let mut next = Some(&**i);
                while let Some(s) = next {
                    own.push(&s.test);
                    collect_in(&s.then, bindings, written, expressions, declared);
                    next = match s.otherwise.as_deref() {
                        Some(ast::Else::If(inner)) => Some(inner),
                        Some(ast::Else::Block(b)) => {
                            collect_in(b, bindings, written, expressions, declared);
                            None
                        }
                        None => None,
                    };
                }
            }
            StmtKind::ForRange(f) => {
                written.push(f.var.text.clone());
                own.push(&f.from);
                own.push(&f.to);
                if let Some(s) = &f.step {
                    own.push(s);
                }
                collect_in(&f.body, bindings, written, expressions, declared);
            }
            StmtKind::While(w) => {
                own.push(&w.test);
                collect_in(&w.body, bindings, written, expressions, declared);
            }
            // `for x in a` (M2 phase 5): its body too (phase-6 fuzzer
            // `seed 6` script 213, `/ -0.0` in a `for … in` body).
            StmtKind::ForIn(f) => {
                match &f.target {
                    ast::ForTarget::Name(n) => written.push(n.text.clone()),
                    ast::ForTarget::Tuple(names) => {
                        written.extend(names.iter().map(|n| n.text.clone()))
                    }
                }
                own.push(&f.iterable);
                collect_in(&f.body, bindings, written, expressions, declared);
            }
            StmtKind::Once(o) => {
                if let Some(t) = &o.test {
                    own.push(t);
                }
                collect_in(&o.body, bindings, written, expressions, declared);
            }
            // `pine-request-rules.ts` checks function bodies too (M2 phase
            // 4, fuzzer); a parameter is never folded.
            StmtKind::Function(f) => {
                for p in &f.params {
                    written.push(p.name.text.clone());
                    if let Some(d) = &p.default {
                        own.push(d);
                    }
                }
                collect_in(&f.body, bindings, written, expressions, declared);
            }
            // Other statements are refused by the lowering.
            _ => {}
        }
        for e in own {
            expressions.push(e);
            // Statements inside if/switch/loop expressions.
            let mut blocks: Vec<&'a [ast::Stmt]> = Vec::new();
            expression_blocks(e, &mut blocks);
            for b in blocks {
                collect_in(b, bindings, written, expressions, declared);
            }
        }
        if let StmtKind::VarDecl(decl) = &stmt.kind {
            for d in &decl.declarators {
                *declared.entry(d.name.text.clone()).or_default() += 1;
            }
        }
    }
}

/// The statement blocks of if/switch/loop expressions in an expression.
fn expression_blocks<'a>(e: &'a ast::Expr, out: &mut Vec<&'a [ast::Stmt]>) {
    match &e.pinets_node().kind {
        ExprKind::If(ifx) => {
            out.push(&ifx.then);
            match &ifx.otherwise {
                Some(ast::ElseExpr::If(x)) => expression_blocks(x, out),
                Some(ast::ElseExpr::Block(b)) => out.push(b),
                None => {}
            }
        }
        ExprKind::Switch(sw) => {
            for c in &sw.cases {
                out.push(&c.body);
            }
        }
        ExprKind::ForRange(f) => out.push(&f.body),
        ExprKind::While(w) => out.push(&w.body),
        _ => {}
    }
}
