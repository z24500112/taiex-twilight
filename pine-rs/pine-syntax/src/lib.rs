// SPDX-License-Identifier: AGPL-3.0-only
//
// A port of the Pine Script lexer and parser of PineTS 0.13.1
// (Copyright (C) 2026 LuxAlgo, AGPL-3.0-only), including the changes this
// site's JavaScript engine makes to them at build time.

//! Pine Script v6 source to a syntax tree: tokens, the indentation-based
//! recursive-descent parser, positions for every diagnostic.
//!
//! The lexer and parser are a faithful port of the ones the site's
//! JavaScript engine runs (PineTS 0.13.1 with the site's build-time
//! changes): the same sources are accepted, and every error carries the
//! same message and the same line and column. `pine-rs/tools/parse-compare.mjs`
//! checks this against the JavaScript parser over the test corpus.

pub mod ast;
pub mod error;
pub mod lexer;
pub mod token;

mod imports;
mod js;
mod parser;
mod seed;

pub use error::SyntaxError;
pub use imports::imports;
pub use js::number_to_string as js_number_to_string;
pub use seed::{lower_seeds, SEED};

/// How deep a script may nest. PineTS recurses without a limit of its own
/// until JavaScript runs out of stack (`RangeError: Maximum call stack size
/// exceeded`; under Node that is after 663 nested parentheses, 2,241 nested
/// calls, 9,374 unary minus signs, ...). This port stops at these limits
/// with the same message instead of overflowing its stack.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Limits {
    /// Recursion of the parser: nested parentheses, calls, brackets,
    /// blocks, `else if` chains, ... At the default (160) a release build
    /// needs at most about 600 KiB of stack, a debug build about four times
    /// as much; the scripts of testdata/ need at most 24.
    pub depth: u32,
    /// Operators and postfixes in one chain (`a + b + c`, `a.b.c`,
    /// `f(x)(y)`): PineTS builds these in loops, but each makes the tree one
    /// level deeper, and dropping or walking the tree recurses that deep.
    /// The scripts of testdata/ need at most 112 (default 2000).
    pub chain: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Limits {
            depth: 160,
            chain: 2000,
        }
    }
}

/// Parse a Pine Script source.
pub fn parse(source: &str) -> Result<ast::Program, SyntaxError> {
    parse_with_limits(source, Limits::default())
}

/// [`parse`] with other nesting limits, for a caller that runs the parser
/// on a thread with more (or less) stack.
pub fn parse_with_limits(source: &str, limits: Limits) -> Result<ast::Program, SyntaxError> {
    parse_file(source, limits, 0)
}

/// Parses the source of a library: `file` marks its positions
/// ([`ast::Pos::file`]).
pub fn parse_library(source: &str, file: u16) -> Result<ast::Program, SyntaxError> {
    parse_file(source, Limits::default(), file)
}

fn parse_file(source: &str, limits: Limits, file: u16) -> Result<ast::Program, SyntaxError> {
    let lexed = lexer::tokenize(source)?;
    let body = parser::parse_tokens(&lexed.tokens, limits, file, lexed.version6)?;
    Ok(ast::Program {
        body,
        comments: lexed.comments,
    })
}
