// SPDX-License-Identifier: AGPL-3.0-only
//
// Port of PineTS 0.13.1 `src/transpiler/pineToJS/tokens.ts`
// (Copyright (C) 2026 LuxAlgo), the tokens of the Pine Script lexer.

use std::borrow::Cow;

use crate::js;

/// Token kinds, named as PineTS names them in its error messages
/// (`Expected IDENTIFIER but got NEWLINE ...`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum TokenKind {
    Number,
    String,
    Boolean,
    Identifier,
    Keyword,
    Operator,
    LParen,
    RParen,
    LBracket,
    RBracket,
    LBrace,
    RBrace,
    Comma,
    Dot,
    Colon,
    Semicolon,
    Indent,
    Dedent,
    Newline,
    Comment,
    Eof,
}

impl TokenKind {
    /// The PineTS spelling of the kind.
    pub fn name(self) -> &'static str {
        match self {
            TokenKind::Number => "NUMBER",
            TokenKind::String => "STRING",
            TokenKind::Boolean => "BOOLEAN",
            TokenKind::Identifier => "IDENTIFIER",
            TokenKind::Keyword => "KEYWORD",
            TokenKind::Operator => "OPERATOR",
            TokenKind::LParen => "LPAREN",
            TokenKind::RParen => "RPAREN",
            TokenKind::LBracket => "LBRACKET",
            TokenKind::RBracket => "RBRACKET",
            TokenKind::LBrace => "LBRACE",
            TokenKind::RBrace => "RBRACE",
            TokenKind::Comma => "COMMA",
            TokenKind::Dot => "DOT",
            TokenKind::Colon => "COLON",
            TokenKind::Semicolon => "SEMICOLON",
            TokenKind::Indent => "INDENT",
            TokenKind::Dedent => "DEDENT",
            TokenKind::Newline => "NEWLINE",
            TokenKind::Comment => "COMMENT",
            TokenKind::Eof => "EOF",
        }
    }
}

/// Words the lexer reads as KEYWORD tokens.
pub const KEYWORDS: &[&str] = &[
    // Control flow
    "if", "else", "for", "while", "switch", "break", "continue", // Declarations
    "var", "varip", "type", // Logical operators
    "and", "or", "not", // Other
    "to", "by", "in", "as", "import", "export", "method", "enum",
];

/// Keywords TradingView treats as reserved only where they introduce a
/// declaration (`type Foo`, `method bar(...)`, `enum E`); everywhere else
/// the lexer downgrades them to identifiers.
pub const CONTEXTUAL_KEYWORDS: &[&str] = &["type", "method", "enum"];

/// Words TradingView rejects as declared names (`"text" cannot be used as a
/// variable or function name.`) although they have no syntax of their own.
pub const RESERVED_WORDS: &[&str] = &[
    "catch", "class", "do", "ellipse", "is", "polygon", "range", "return", "struct", "text",
    "throw", "try",
];

pub fn is_keyword(word: &str) -> bool {
    KEYWORDS.contains(&word)
}

pub fn is_reserved_word(word: &str) -> bool {
    RESERVED_WORDS.contains(&word)
}

/// Present on the first token of a line the lexer joined onto the previous
/// line (Pine line wrapping).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Wrap {
    /// Indentation of the joined line in columns (a tab counts four).
    pub width: u32,
    /// The line it was joined to.
    pub from_line: u32,
    /// Column of the first non-blank character of the joined line.
    pub column: i32,
}

/// A lexed token.
///
/// Positions follow PineTS: `line`/`column` are where the lexer stood when it
/// emitted the token, which for every word, number, string and operator is
/// just past its last character (columns count UTF-16 code units from 1).
/// `start_line`/`start_column` are the true first character.
#[derive(Debug, Clone, PartialEq)]
pub struct Token {
    pub kind: TokenKind,
    /// The token's value as JavaScript's `String(value)` prints it: the
    /// decoded text of a string, `true`/`false`, the shortest round-trip
    /// spelling of a number (`1e+21`, `0.5`), `""` for INDENT/DEDENT/EOF.
    pub value: Cow<'static, str>,
    /// Numeric value of a NUMBER token (`parseFloat` of `raw`).
    pub number: f64,
    /// Source spelling of a NUMBER token.
    pub raw: Option<String>,
    pub line: u32,
    pub column: i32,
    pub start_line: u32,
    pub start_column: i32,
    /// Indentation level (multiple of four columns) the token belongs to;
    /// for INDENT the new level, for DEDENT the level returned to.
    pub indent: u32,
    pub wrapped: Option<Wrap>,
    /// A `[` lexed inside `( )`, `[ ]` or `{ }`.
    pub grouped: bool,
    /// PineTS `startColumn`: column of the opening quote of a single-line
    /// string literal, or of the `#` of a color literal.
    pub quote_column: Option<i32>,
    /// A `#RRGGBB` / `#RRGGBBAA` literal: its spelling in the source. The
    /// token's `value` is the spelling, normalized to `#RRGGBBAA` upper case
    /// when the source declares `//@version=6`.
    pub color_spelling: Option<String>,
}

impl Token {
    /// Number of UTF-16 code units of `String(value)`.
    pub fn value_len(&self) -> i32 {
        js::utf16_len(&self.value) as i32
    }

    pub fn is(&self, kind: TokenKind) -> bool {
        self.kind == kind
    }

    pub fn is_value(&self, kind: TokenKind, value: &str) -> bool {
        self.kind == kind && self.value == value
    }
}
