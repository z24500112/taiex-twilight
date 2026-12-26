// SPDX-License-Identifier: AGPL-3.0-only

//! Everything between the syntax tree and the IR (DESIGN.md §2.2): source
//! normalisation, the version check, PineTS's re-association, the
//! compile-time checks this phase can meet, name resolution and static
//! types, the evaluation schedule, lowering.
//!
//! The checks and what they find come first (`front`, M2 phase 8), then
//! the lowering (user functions: `func.rs`; arrays: `collections.rs`;
//! user-defined types and enums: `udt.rs`; the stateful built-ins:
//! `ta.rs`; the outputs: `outputs.rs`). A script using anything beyond
//! them is refused with
//! [`CompileError::Unsupported`] ("not supported yet: <feature> at
//! line:column"), so the host can leave it to the JavaScript engine.

use std::collections::HashMap;
use std::fmt;
use std::rc::Rc;

use pine_syntax::ast;
use pine_vm::ir::{Declaration, Setting};
use pine_vm::Program;

mod blocks;
mod collections;
mod control;
mod cut;
mod dead;
mod drawings;
mod fallible;
mod footprints;
pub mod front;
mod func;
mod irwalk;
mod lower;
mod order;
mod outputs;
mod reassoc;
mod request;
mod same;
mod settings;
mod short;
mod slices;
mod strategy;
mod ta;
mod tables;
mod trailing;
mod udt;
mod walk;

pub use reassoc::reassociate;
pub use slices::Options;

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

/// Where the libraries a script imports come from: the host's answer to the
/// `library` read of `user`, `name` and `version`, `None` for `null`.
pub trait Library {
    fn source(&self, user: &str, name: &str, version: u64) -> Result<Option<String>, String>;
}

/// No libraries: a script with an import is refused.
pub struct NoLibraries;

impl Library for NoLibraries {
    fn source(&self, _: &str, _: &str, _: u64) -> Result<Option<String>, String> {
        Err(format!("{UNSUPPORTED}libraries at 1:1"))
    }
}

/// Compiles a script. `source` is the text the host sent.
pub fn compile(source: &str) -> Result<Program, CompileError> {
    compile_with(source, Options::default(), &NoLibraries)
}

/// [`compile`] without its last step ([`Options::short`]): the program as the analyses
/// leave it, to look at.
pub fn readable(source: &str) -> Result<Program, CompileError> {
    let options = Options {
        short: false,
        ..Options::default()
    };
    compile_with(source, options, &NoLibraries)
}

/// [`compile`] with the requests compiled as `options` say and the libraries
/// from `host`.
pub fn compile_with(
    source: &str,
    options: Options,
    host: &dyn Library,
) -> Result<Program, CompileError> {
    let sources = libraries(source, host)?;
    let parsed = parsed(source);
    if let Some(message) = sources.refused {
        // What `prepare` says of the script alone is ahead of it.
        return Err(match parsed {
            Err(CompileError::Error(_)) => CompileError::Error(message),
            Err(e) => e,
            Ok((_, tree)) => match front::alone(&tree.body).map_err(refused) {
                Ok(_) | Err(CompileError::Error(_)) => CompileError::Error(message),
                Err(e) => e,
            },
        });
    }
    let (source, mut tree) = parsed?;
    let own = own_settings(&tree.body)?;
    let front = match front::check(&tree.body, &sources.texts) {
        Ok((front, linked)) => {
            tree.body = blocks::lower(spelled(linked.unwrap_or(tree.body), &front), &front);
            Rc::new(front)
        }
        Err(fail) => return Err(refused(fail)),
    };
    // The sandbox's validation of the generated JavaScript.
    if let Some(message) = &front.undeclared {
        return Err(CompileError::Error(message.clone()));
    }
    let mut lowered = lower_settled(&tree.body, frames_on(&source), &front)?;
    #[cfg(debug_assertions)]
    {
        let differs = slices::history_differs(&lowered);
        assert!(differs.is_empty(), "history of {differs:?}");
    }
    slices::unseen(&lowered, options.any_input)?;
    let marked = dead::marked(&lowered, u32::MAX);
    dead::remove_dead_code(&mut lowered, dead::Mode::Chart, &[], &[], &marked);
    // `requirePinePlotLimit` (`web/src/pine-plot-budget.ts`).
    if front.plot_count > PLOT_LIMIT {
        return Err(CompileError::Error(format!(
            "RE10140 · The script creates too many plots ({}). The limit is {PLOT_LIMIT}.",
            front.plot_count
        )));
    }
    lowered.nested_heikin_ashi = front.nested_heikin_ashi;
    lowered.data = source.contains(pine_syntax::SEED) || slices::asks_for_data(&lowered);
    let settings = match front.linked {
        true => own.as_ref(),
        false => Some(&front.analysis.settings),
    };
    let host = settings::declaration(&source, &front.analysis.sites, settings);
    lowered.decl = Declaration {
        title: lowered.decl.title,
        shorttitle: lowered.decl.shorttitle,
        overlay: lowered.decl.overlay,
        format: lowered.decl.format,
        precision: lowered.decl.precision,
        max_drawings: lowered.decl.max_drawings,
        ..host
    };
    if !lowered.requests.is_empty() {
        let dynamic = lowered.decl.setting("dynamic_requests");
        lowered.fixed_requests = dynamic == Some(&Setting::Bool(false));
        slices::settle_objects(&mut lowered);
        slices::build(&mut lowered, options, &slices::words(&tree.body))?;
    }
    irwalk::note_calls(&mut lowered);
    if options.short {
        short::shorten(&mut lowered);
    }
    Ok(lowered)
}

/// Whether a program can be run again and again: its constants are plain values,
/// not objects a run could change.
pub fn holds_no_object(program: &Program) -> bool {
    use pine_vm::ir::Expr;
    fn plain(v: &pine_vm::Value) -> bool {
        match v {
            pine_vm::Value::Obj(_) => false,
            pine_vm::Value::Tuple(items) => items.iter().all(plain),
            _ => true,
        }
    }
    let mut found = false;
    let bodies = std::iter::once(&program.main).chain(program.functions.iter().map(|f| &f.body));
    for b in bodies {
        irwalk::body(b, &mut |e| {
            if let Expr::Const(v) | Expr::Named { value: v, .. } = e {
                found |= !plain(v);
            }
        });
    }
    let mut defaults = program.types.iter().flat_map(|t| &t.fields);
    !found
        && defaults.all(|f| f.default.as_ref().is_none_or(plain))
        && program.forming.as_ref().is_none_or(|p| holds_no_object(p))
        && requested(program, &holds_no_object)
}

/// Whether a run that goes on ([`Options::goes_on`]) has the same program: no request of
/// it leaves a request out.
pub fn goes_on_alike(program: &Program) -> bool {
    program.forming.is_none() && requested(program, &goes_on_alike)
}

/// Whether all that the requests of a program run is so.
fn requested(program: &Program, so: &dyn Fn(&Program) -> bool) -> bool {
    use pine_vm::ir::Plan;
    let programs = |plan: &Plan| match plan {
        Plan::Run(p) => so(p),
        Plan::Paths(p) => p.iter().all(|(_, p)| so(p)),
        _ => true,
    };
    program.requests.iter().all(|r| {
        programs(&r.plan)
            && r.limited.as_ref().is_none_or(programs)
            && r.direct.as_ref().is_none_or(|p| so(p))
    })
}

/// The declaration as the worker's `prepare` reports it: a type error fails
/// it, any other error of the transpilation leaves the settings at their
/// defaults and the inputs empty (the title and the overlay come from the
/// text), an error of the generated program does not show. A script this
/// engine does not support is refused as `compile` refuses it.
pub fn prepare(source: &str, host: &dyn Library) -> Result<Declaration, CompileError> {
    // `lowerPineSeeds` runs ahead of the transpilation: its error is the answer.
    pine_syntax::lower_seeds(&normalize_source(source)).map_err(CompileError::Error)?;
    let sources = libraries(source, host)?;
    let (source, mut tree) = match parsed(source) {
        // `Ob` fails: not a type error, so the scans come back empty.
        Err(CompileError::Error(_)) => {
            return Ok(settings::declaration(&normalize_source(source), &[], None))
        }
        other => other?,
    };
    if sources.refused.is_some() {
        return match front::alone(&tree.body) {
            Ok(a) => Ok(settings::declaration(&source, &a.sites, Some(&a.settings))),
            Err(front::Fail::Other(_)) => Ok(settings::declaration(&source, &[], None)),
            Err(fail) => Err(refused(fail)),
        };
    }
    let own = own_settings(&tree.body)?;
    match front::check(&tree.body, &sources.texts) {
        Ok((front, linked)) => {
            tree.body = blocks::lower(spelled(linked.unwrap_or(tree.body), &front), &front);
            let front = Rc::new(front);
            let lowered = match &front.undeclared {
                Some(message) => Err(CompileError::Error(message.clone())),
                None => lower_settled(&tree.body, frames_on(&source), &front),
            };
            match lowered {
                Ok(_) | Err(CompileError::Error(_)) => {
                    let a = &front.analysis;
                    let settings = match front.linked {
                        true => own.as_ref(),
                        false => Some(&a.settings),
                    };
                    Ok(settings::declaration(&source, &a.sites, settings))
                }
                Err(e) => Err(e),
            }
        }
        Err(front::Fail::Other(_)) => Ok(settings::declaration(&source, &[], own.as_ref())),
        Err(fail) => Err(refused(fail)),
    }
}

/// The variables that share the name of a function or a type under the names
/// PineTS gives them (`x_var`): two names from here on.
fn spelled(mut body: Vec<ast::Stmt>, front: &front::Front) -> Vec<ast::Stmt> {
    struct Spelled<'f>(&'f front::Front);
    impl walk::Edit for Spelled<'_> {
        fn name(&mut self, name: &mut String, shared: &mut bool, at: ast::Pos) {
            if std::mem::take(shared) {
                name.push_str("_var");
            }
            if self.0.renamed.contains(&at) {
                name.push_str("$own");
            }
        }
    }
    walk::edit(&mut body, &mut Spelled(front));
    body
}

/// The settings of a script with imports, read without its libraries; `None`
/// where the script alone fails a check, and for one without imports.
fn own_settings(body: &[ast::Stmt]) -> Result<Option<front::inputs::Settings>, CompileError> {
    if front::link::imports_of(body).is_empty() {
        return Ok(None);
    }
    match front::alone(body) {
        Ok(a) => Ok(Some(a.settings)),
        Err(e @ front::Fail::Unsupported(..)) => Err(refused(e)),
        Err(_) => Ok(None),
    }
}

/// The libraries of a script.
#[derive(Default)]
struct Libraries {
    texts: front::link::Sources,
    /// The script does not run: `resolveImports` fails where the run starts.
    refused: Option<String>,
}

/// `resolveImports`: the sources of the libraries a script imports and of those
/// they import, asked for in the order the JavaScript engine asks: the
/// script's, then level by level what each of them needs. It looks at the
/// tokens alone, ahead of any check, and its errors are the answer as they are.
fn libraries(source: &str, host: &dyn Library) -> Result<Libraries, CompileError> {
    let mut libraries = Libraries::default();
    let text = normalize_source(source);
    // `/^[ \t]*import[ \t]+[^\s/]+\/[^\s/]+\/\d+/m`, then the tokens.
    let written = |line: &str| {
        let line = line.trim_start_matches([' ', '\t']);
        let Some(rest) = line.strip_prefix("import") else {
            return false;
        };
        let path = rest.trim_start_matches([' ', '\t']);
        let end = path.find(pine_vm::value::is_js_space);
        let mut parts = path[..end.unwrap_or(path.len())].splitn(3, '/');
        let mut part = || parts.next().unwrap_or("");
        path.len() < rest.len()
            && !part().is_empty()
            && !part().is_empty()
            && part().starts_with(|c: char| c.is_ascii_digit())
    };
    if detect_version(&text) != Some(6) || !text.contains("import") {
        return Ok(libraries);
    }
    let text = pine_syntax::lower_seeds(&text).map_err(CompileError::Error)?;
    let lines = || text.split(['\n', '\u{2028}', '\u{2029}']);
    if !lines().any(written) {
        // `/^import\s/m`: the host is not asked, and the run needs it.
        let import = |l: &str| {
            let rest = l.strip_prefix("import").unwrap_or("");
            rest.starts_with(pine_vm::value::is_js_space)
        };
        if lines().any(import) {
            libraries.refused = match pine_syntax::imports(&text) {
                Err(e) => Some(e.text),
                Ok(list) if list.is_empty() => None,
                Ok(list) => {
                    let paths: Vec<_> = list.iter().map(|i| format!("\"{}\"", i.path)).collect();
                    Some(format!("The script imports {} but no import resolver is configured. Call pineTS.setImportResolver(...) with a resolver that returns the library sources.", paths.join(", ")))
                }
            };
        }
        return Ok(libraries);
    }
    let out = &mut libraries.texts;
    // Not a type error, though the answer comes ahead of the logs.
    let raw = |e: String| CompileError::TypeError(e);
    let mut wanted = pine_syntax::imports(&text).map_err(|e| raw(e.text))?;
    let mut failed = None;
    let mut first = true;
    while !wanted.is_empty() && failed.is_none() {
        let mut next = Vec::new();
        for i in std::mem::take(&mut wanted) {
            if out.contains_key(&i.path) {
                continue;
            }
            let answer = host.source(&i.user, &i.library, i.version);
            let answer = match answer {
                Ok(Some(text)) => pine_syntax::lower_seeds(&normalize_source(&text)).map(Some),
                other => other,
            };
            let source = match answer {
                Ok(None) if first => Err(format!(
                    "Import \"{}\" could not be resolved: the import resolver returned no source",
                    i.path
                )),
                Ok(Some(text)) => match pine_syntax::imports(&text) {
                    Ok(list) => {
                        next.extend(list);
                        Ok(Some(text))
                    }
                    Err(e) => Err(format!("Library \"{}\": {}", i.path, e.text)),
                },
                other => other,
            };
            match source {
                Ok(source) => drop(out.insert(i.path, source)),
                Err(e) => {
                    out.insert(i.path, None);
                    failed = failed.or(Some(e));
                }
            }
        }
        wanted = next;
        first = false;
    }
    match failed {
        Some(e) => Err(raw(e)),
        None => Ok(libraries),
    }
}

fn refused(fail: front::Fail) -> CompileError {
    match fail {
        front::Fail::Type(message) => CompileError::TypeError(message),
        front::Fail::Other(message) => CompileError::Error(format!("{TRANSPILE}{message}")),
        front::Fail::Unsupported(feature, at) => CompileError::Unsupported {
            feature,
            line: at.line,
            column: at.column,
        },
    }
}

/// The normalised source and its tree, for a v6 script.
fn parsed(source: &str) -> Result<(String, ast::Program), CompileError> {
    let source = normalize_source(source);
    let unsupported = |feature: String| {
        Err(CompileError::Unsupported {
            feature,
            line: 1,
            column: 1,
        })
    };
    match detect_version(&source) {
        Some(6) => {}
        Some(v) => return unsupported(format!("Pine Script version {v}")),
        None => return unsupported("a script without //@version".into()),
    }
    let source = pine_syntax::lower_seeds(&source).map_err(CompileError::Error)?;
    let tree = pine_syntax::parse(&source).map_err(|e| syntax_error(&e))?;
    Ok((source, tree))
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
    front: &Rc<front::Front>,
) -> Result<Program, CompileError> {
    let mut known: HashMap<String, pine_std::Ty> = HashMap::new();
    for _ in 0..8 {
        let (result, learnt) =
            lower::Lowering::new(known.clone(), frames, Rc::clone(front)).run(body);
        if result.is_err() || learnt == known {
            return result;
        }
        known = learnt;
    }
    Err(CompileError::Unsupported {
        feature: "variable types that do not settle".into(),
        line: 1,
        column: 1,
    })
}
