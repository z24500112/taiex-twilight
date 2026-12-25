// SPDX-License-Identifier: AGPL-3.0-only
//
// Port of PineTS 0.13.1 `src/transpiler/pineToJS/lexer.ts`
// (Copyright (C) 2026 LuxAlgo): the Pine Script lexer with Python-style
// INDENT/DEDENT tokens, plus the changes this site's engine makes to it at
// build time (web/pine-worker-build.ts) for `//@version=6` scripts:
//   - inside a triple-quoted string a backslash at the end of a physical line
//     is kept as the two characters `\` `n`;
//   - color literals keep their spelling and are normalized to `#RRGGBBAA`;
//   - `f($x` reports TradingView's `Mismatched input "$x" expecting set ")"`.
//
// The source is lexed as UTF-16 code units, as JavaScript indexes strings,
// so columns count exactly as PineTS counts them.

use std::borrow::Cow;

use crate::ast::Comment;
use crate::error::SyntaxError;
use crate::js;
use crate::token::{Token, TokenKind, Wrap, CONTEXTUAL_KEYWORDS, KEYWORDS};

/// TradingView counts a tab as four columns when measuring indentation.
pub const TAB_WIDTH: u32 = 4;

const LF: u16 = b'\n' as u16;
const CR: u16 = b'\r' as u16;
const SP: u16 = b' ' as u16;
const TAB: u16 = b'\t' as u16;
const NUL: u16 = 0;

/// The tokens of a source, and every `//` comment in it.
#[derive(Debug, Clone)]
pub struct Lexed {
    pub tokens: Vec<Token>,
    /// All comments, including those PineTS drops (inside brackets, or on
    /// lines joined to the previous one).
    pub comments: Vec<Comment>,
    /// The source declares version 6.
    pub version6: bool,
}

/// Lex `source` as PineTS does.
pub fn tokenize(source: &str) -> Result<Lexed, SyntaxError> {
    let mut lexer = Lexer::new(source);
    lexer.run()?;
    Ok(Lexed {
        tokens: lexer.tokens,
        comments: lexer.comments,
        version6: lexer.version6,
    })
}

fn is_digit(ch: u16) -> bool {
    (b'0' as u16..=b'9' as u16).contains(&ch)
}

fn is_identifier_start(ch: u16) -> bool {
    (b'a' as u16..=b'z' as u16).contains(&ch)
        || (b'A' as u16..=b'Z' as u16).contains(&ch)
        || ch == b'_' as u16
}

fn is_identifier_char(ch: u16) -> bool {
    is_identifier_start(ch) || is_digit(ch)
}

fn is_hex(ch: u16) -> bool {
    is_digit(ch)
        || (b'A' as u16..=b'F' as u16).contains(&ch)
        || (b'a' as u16..=b'f' as u16).contains(&ch)
}

fn text(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

struct Lexer {
    source: Vec<u16>,
    pos: usize,
    line: u32,
    column: i32,
    tokens: Vec<Token>,
    indent_stack: Vec<u32>,
    at_line_start: bool,
    paren_depth: i32,
    bracket_depth: i32,
    brace_depth: i32,
    // Set when the line being lexed was joined onto the previous one; given
    // to the next token emitted.
    pending_wrap: Option<Wrap>,
    version6: bool,
    comments: Vec<Comment>,
    // Where the token being read starts.
    start_line: u32,
    start_column: i32,
}

impl Lexer {
    fn new(source: &str) -> Self {
        let source: Vec<u16> = source.encode_utf16().collect();
        let version6 = js::declares_version_6(&source);
        let capacity = source.len() / 4 + 16;
        Lexer {
            source,
            pos: 0,
            line: 1,
            column: 1,
            tokens: Vec::with_capacity(capacity),
            indent_stack: vec![0],
            at_line_start: true,
            paren_depth: 0,
            bracket_depth: 0,
            brace_depth: 0,
            pending_wrap: None,
            version6,
            comments: Vec::new(),
            start_line: 1,
            start_column: 1,
        }
    }

    fn run(&mut self) -> Result<(), SyntaxError> {
        while self.pos < self.source.len() {
            let ch = self.peek(0);

            // CRLF: skip \r, the \n is handled as the newline.
            if ch == CR {
                self.advance();
                continue;
            }

            if ch == LF {
                self.handle_newline();
                continue;
            }

            if self.at_line_start && ch != LF {
                self.handle_indentation()?;
                self.at_line_start = false;
                continue;
            }

            if ch == SP || ch == TAB {
                self.advance();
                continue;
            }

            self.start_line = self.line;
            self.start_column = self.column;

            if ch == b'/' as u16 && self.peek(1) == b'/' as u16 {
                self.read_comment();
                continue;
            }

            if ch == b'"' as u16 || ch == b'\'' as u16 {
                self.read_string()?;
                continue;
            }

            if ch == b'#' as u16 {
                self.read_color_literal()?;
                continue;
            }

            if is_digit(ch) {
                self.read_number();
                continue;
            }

            if is_identifier_start(ch) {
                self.read_identifier();
                continue;
            }

            if self.read_operator_or_punctuation() {
                continue;
            }

            // The site's engine: at the start of a call's argument list,
            // TradingView reports the whole `$name` token at its first character.
            if ch == b'$' as u16 && self.version6 {
                let n = self.tokens.len();
                let call_start = n >= 2
                    && self.tokens[n - 1].kind == TokenKind::LParen
                    && self.tokens[n - 2].kind == TokenKind::Identifier;
                if call_start && is_identifier_start(self.peek(1)) {
                    let mut end = self.pos + 2;
                    while end < self.source.len() && is_identifier_char(self.source[end]) {
                        end += 1;
                    }
                    let word = text(&self.source[self.pos..end]);
                    return Err(SyntaxError::at(
                        format!("Mismatched input \"{word}\" expecting set \")\""),
                        self.line,
                        self.column,
                        "",
                    )
                    .with_code("CE10013"));
                }
            }

            return Err(SyntaxError::at(
                format!("Unexpected character '{}'", text(&[ch])),
                self.line,
                self.column,
                "",
            ));
        }

        // Close any remaining indentation levels.
        while self.indent_stack.len() > 1 {
            self.indent_stack.pop();
            let level = self.current_indent();
            self.add_layout(TokenKind::Dedent, "", Some(level));
        }

        self.add_layout(TokenKind::Eof, "", None);
        self.resolve_contextual_keywords();
        Ok(())
    }

    /// `type`, `method` and `enum` are keywords only where they introduce a
    /// declaration: first token of a logical line (optionally after
    /// `export`) and followed by a name. Anywhere else they are identifiers.
    fn resolve_contextual_keywords(&mut self) {
        let is_layout = |t: &Token| {
            matches!(
                t.kind,
                TokenKind::Newline | TokenKind::Indent | TokenKind::Dedent | TokenKind::Comment
            )
        };
        for i in 0..self.tokens.len() {
            let t = &self.tokens[i];
            if t.kind != TokenKind::Keyword || !CONTEXTUAL_KEYWORDS.contains(&t.value.as_ref()) {
                continue;
            }
            let mut j = i as isize - 1;
            while j >= 0 && self.tokens[j as usize].kind == TokenKind::Comment {
                j -= 1;
            }
            let prev = if j >= 0 {
                Some(&self.tokens[j as usize])
            } else {
                None
            };
            let at_line_start = t.wrapped.is_none()
                && match prev {
                    None => true,
                    Some(p) => is_layout(p) || p.is_value(TokenKind::Keyword, "export"),
                };
            let next_is_name = self
                .tokens
                .get(i + 1)
                .is_some_and(|n| n.kind == TokenKind::Identifier || n.kind == TokenKind::Keyword);
            if !(at_line_start && next_is_name) {
                self.tokens[i].kind = TokenKind::Identifier;
            }
        }
    }

    fn depth_zero(&self) -> bool {
        self.paren_depth == 0 && self.bracket_depth == 0 && self.brace_depth == 0
    }

    fn handle_newline(&mut self) {
        // Inside ( ) / [ ] / { } a newline is a line continuation.
        if self.depth_zero() {
            self.add_layout(TokenKind::Newline, "\n", None);
            self.at_line_start = true;
        }
        self.advance();
        self.line += 1;
        self.column = 1;
    }

    /// Indentation at the start of a line, in columns (a tab is four). A
    /// multiple of four is a block level; anything else, or a line after one
    /// ending in an operator, comma, colon, `and` or `or`, continues the
    /// previous line.
    fn handle_indentation(&mut self) -> Result<(), SyntaxError> {
        let mut width: u32 = 0;
        while self.pos < self.source.len() {
            let ch = self.peek(0);
            if ch == SP {
                width += 1;
                self.advance();
            } else if ch == TAB {
                width += TAB_WIDTH;
                self.advance();
            } else {
                break;
            }
        }

        // Blank line: no block structure.
        let ch = self.peek(0);
        if ch == LF || ch == CR || ch == NUL {
            return Ok(());
        }

        // A comment-only line carries no block structure either.
        if ch == b'/' as u16 && self.peek(1) == b'/' as u16 {
            return Ok(());
        }

        if !width.is_multiple_of(TAB_WIDTH) || self.is_continuation_from_prev_token() {
            self.join_with_previous_line(width);
            return Ok(());
        }

        let level = width / TAB_WIDTH;
        let current = *self.indent_stack.last().expect("indent stack");

        if level > current {
            if level > current + 1 {
                let expected = (current + 1) * TAB_WIDTH;
                return Err(SyntaxError::at(
                    "Indentation error",
                    self.line,
                    self.column,
                    format!(
                        " - line is indented by {width} columns, but a local block must be indented by exactly one level ({expected} columns: four spaces or one tab) deeper than the enclosing block"
                    ),
                ));
            }
            self.indent_stack.push(level);
            self.add_layout(TokenKind::Indent, "", Some(level));
        } else if level < current {
            while self.indent_stack.len() > 1 && *self.indent_stack.last().unwrap() > level {
                self.indent_stack.pop();
                let top = self.current_indent();
                self.add_layout(TokenKind::Dedent, "", Some(top));
            }
            if self.current_indent() != level {
                return Err(SyntaxError::at(
                    "Indentation error",
                    self.line,
                    self.column,
                    " - misaligned dedent",
                ));
            }
        }
        Ok(())
    }

    /// Splice the line about to be lexed onto the previous logical line by
    /// removing the NEWLINE / COMMENT tokens between them.
    fn join_with_previous_line(&mut self, width: u32) {
        while let Some(last) = self.tokens.last() {
            if last.kind != TokenKind::Newline && last.kind != TokenKind::Comment {
                break;
            }
            self.tokens.pop();
        }
        let Some(last) = self.tokens.last() else {
            return; // first line of the file: nothing to join to
        };
        self.pending_wrap = Some(Wrap {
            width,
            from_line: last.line,
            column: self.column,
        });
    }

    /// True when the last content token requires a right-hand side: an
    /// operator other than `=>`, a comma, a colon, `and` or `or`.
    fn is_continuation_from_prev_token(&self) -> bool {
        for t in self.tokens.iter().rev() {
            match t.kind {
                TokenKind::Newline | TokenKind::Comment => continue,
                TokenKind::Operator => return t.value != "=>",
                TokenKind::Comma | TokenKind::Colon => return true,
                TokenKind::Keyword => return t.value == "and" || t.value == "or",
                _ => return false,
            }
        }
        false
    }

    fn read_comment(&mut self) {
        let (line, column) = (self.line, self.column);
        self.advance();
        self.advance();
        let begin = self.pos;
        while self.pos < self.source.len() && self.peek(0) != LF {
            self.advance();
        }
        let comment = text(&self.source[begin..self.pos.min(self.source.len())]);
        let trimmed = js::trim(&comment).to_string();
        self.comments.push(Comment {
            text: trimmed.clone(),
            line,
            column,
        });

        // Inside brackets newlines are suppressed, so a comment there is
        // pure layout.
        if !self.depth_zero() {
            return;
        }
        self.add_token(TokenKind::Comment, trimmed, None, None);
    }

    fn read_string(&mut self) -> Result<(), SyntaxError> {
        if self.peek(1) == self.peek(0) && self.peek(2) == self.peek(0) {
            return self.read_multiline_string();
        }

        let quote = self.advance();
        let start_col = self.column - 1;
        let mut value: Vec<u16> = Vec::new();

        while self.pos < self.source.len() && self.peek(0) != quote {
            if self.peek(0) == b'\\' as u16 {
                self.read_escape(quote, &mut value);
            } else {
                let ch = self.advance();
                value.push(ch);
            }
        }

        if self.peek(0) != quote {
            return Err(SyntaxError::at(
                "Unterminated string",
                self.line,
                start_col,
                "",
            ));
        }

        self.advance(); // closing quote
        self.add_token(TokenKind::String, text(&value), None, None);
        self.tokens.last_mut().unwrap().quote_column = Some(start_col);
        Ok(())
    }

    /// A backslash escape: `\n`, `\t`, `\r`, `\\`, the quote; any other
    /// character stands for itself.
    fn read_escape(&mut self, quote: u16, value: &mut Vec<u16>) {
        self.advance(); // backslash
        if self.pos >= self.source.len() {
            // JavaScript appends "undefined"; the string is unterminated anyway.
            self.pos += 1;
            self.column += 1;
            return;
        }
        let escaped = self.advance();
        let ch = match escaped {
            c if c == b'n' as u16 => LF,
            c if c == b't' as u16 => TAB,
            c if c == b'r' as u16 => CR,
            c if c == b'\\' as u16 => b'\\' as u16,
            c if c == quote => quote,
            c => c,
        };
        value.push(ch);
    }

    /// Triple-quoted string: newlines and indentation are part of the value,
    /// escapes are processed; a backslash ending a physical line stays the
    /// two characters `\n` (site engine).
    fn read_multiline_string(&mut self) -> Result<(), SyntaxError> {
        let quote = self.peek(0);
        let start_line = self.line;
        let start_col = self.column;
        self.advance();
        self.advance();
        self.advance();

        let mut value: Vec<u16> = Vec::new();
        while self.pos < self.source.len() {
            let ch = self.peek(0);
            if ch == quote && self.peek(1) == quote && self.peek(2) == quote {
                self.advance();
                self.advance();
                self.advance();
                self.add_token(TokenKind::String, text(&value), None, None);
                return Ok(());
            }
            if ch == CR {
                self.advance();
                continue;
            }
            if ch == LF {
                self.advance();
                self.line += 1;
                self.column = 1;
                value.push(LF);
                continue;
            }
            if ch == b'\\' as u16 {
                if self.peek(1) == LF {
                    self.advance();
                    self.advance();
                    self.line += 1;
                    self.column = 1;
                    value.push(b'\\' as u16);
                    value.push(b'n' as u16);
                    continue;
                }
                self.read_escape(quote, &mut value);
                continue;
            }
            let ch = self.advance();
            value.push(ch);
        }

        Err(SyntaxError::at(
            "Unterminated multiline string",
            start_line,
            start_col,
            "",
        ))
    }

    /// `#RRGGBB` or `#RRGGBBAA`, lexed as a STRING token.
    fn read_color_literal(&mut self) -> Result<(), SyntaxError> {
        let start_col = self.column;
        let mut value = String::from("#");
        self.advance();

        while self.pos < self.source.len() && value.len() < 9 {
            let ch = self.peek(0);
            if is_hex(ch) {
                self.advance();
                value.push(ch as u8 as char);
            } else {
                break;
            }
        }

        if value.len() != 7 && value.len() != 9 {
            return Err(SyntaxError::at(
                format!("Invalid color literal '{value}'"),
                self.line,
                start_col,
                "",
            ));
        }

        // The site's engine compares v6 colors by their bytes, not their spelling.
        let token_value = if self.version6 {
            color_literal_value(&value)
        } else {
            value.clone()
        };
        self.add_token(TokenKind::String, token_value, None, None);
        let token = self.tokens.last_mut().unwrap();
        token.color_spelling = Some(value);
        token.quote_column = Some(start_col);
        Ok(())
    }

    fn read_number(&mut self) {
        let mut value = String::new();
        let mut has_decimal = false;

        // `.5`
        if self.peek(0) == b'.' as u16 && is_digit(self.peek(1)) {
            has_decimal = true;
            value.push(self.advance() as u8 as char);
        }

        while self.pos < self.source.len() {
            let ch = self.peek(0);
            if is_digit(ch) {
                value.push(self.advance() as u8 as char);
            } else if ch == b'.' as u16 && !has_decimal {
                // `0.` is a valid float; `1.foo` is a member access.
                let next = self.peek(1);
                if is_digit(next) || !is_identifier_start(next) {
                    has_decimal = true;
                    value.push(self.advance() as u8 as char);
                    if !is_digit(self.peek(0)) {
                        break;
                    }
                } else {
                    break;
                }
            } else {
                break;
            }
        }

        // Scientific notation: 1e10, 1.5e-5
        if self.pos < self.source.len() {
            let ch = self.peek(0);
            if ch == b'e' as u16 || ch == b'E' as u16 {
                let next = self.peek(1);
                if is_digit(next) {
                    value.push(self.advance() as u8 as char);
                    while self.pos < self.source.len() && is_digit(self.peek(0)) {
                        value.push(self.advance() as u8 as char);
                    }
                } else if (next == b'+' as u16 || next == b'-' as u16) && is_digit(self.peek(2)) {
                    value.push(self.advance() as u8 as char);
                    value.push(self.advance() as u8 as char);
                    while self.pos < self.source.len() && is_digit(self.peek(0)) {
                        value.push(self.advance() as u8 as char);
                    }
                }
            }
        }

        let number: f64 = value.parse().unwrap_or(f64::NAN);
        self.add_token(
            TokenKind::Number,
            js::number_text(&value, number),
            None,
            Some(value),
        );
        self.tokens.last_mut().unwrap().number = number;
    }

    fn read_identifier(&mut self) {
        let begin = self.pos;
        while self.pos < self.source.len() && is_identifier_char(self.peek(0)) {
            self.advance();
        }
        let value = text(&self.source[begin..self.pos]);
        if let Some(keyword) = KEYWORDS.iter().find(|k| **k == value) {
            self.add_token(TokenKind::Keyword, *keyword, None, None);
        } else if value == "true" {
            self.add_token(TokenKind::Boolean, "true", None, None);
        } else if value == "false" {
            self.add_token(TokenKind::Boolean, "false", None, None);
        } else {
            self.add_token(TokenKind::Identifier, value, None, None);
        }
    }

    fn read_operator_or_punctuation(&mut self) -> bool {
        let ch = self.peek(0);
        let next = self.peek(1);
        const TWO: [&str; 11] = [
            "==", "!=", "<=", ">=", ":=", "+=", "-=", "*=", "/=", "%=", "=>",
        ];
        if ch < 128 && next < 128 {
            let two = [ch as u8, next as u8];
            if let Ok(two) = std::str::from_utf8(&two) {
                if let Some(op) = TWO.iter().find(|op| **op == two) {
                    let op: &'static str = op;
                    self.advance();
                    self.advance();
                    self.add_token(TokenKind::Operator, op, None, None);
                    return true;
                }
            }
        }

        const SINGLE: [&str; 10] = ["+", "-", "*", "/", "%", "<", ">", "=", "!", "?"];
        if let Some(op) = SINGLE.iter().find(|op| op.as_bytes()[0] as u16 == ch) {
            self.advance();
            self.add_token(TokenKind::Operator, *op, None, None);
            return true;
        }

        let punct = |c: u8| ch == c as u16;
        let kind = if punct(b'(') {
            self.paren_depth += 1;
            TokenKind::LParen
        } else if punct(b')') {
            self.paren_depth -= 1;
            TokenKind::RParen
        } else if punct(b'[') {
            let grouped = !self.depth_zero();
            self.bracket_depth += 1;
            self.advance();
            self.add_token(TokenKind::LBracket, "[", None, None);
            self.tokens.last_mut().unwrap().grouped = grouped;
            return true;
        } else if punct(b']') {
            self.bracket_depth -= 1;
            TokenKind::RBracket
        } else if punct(b'{') {
            self.brace_depth += 1;
            TokenKind::LBrace
        } else if punct(b'}') {
            self.brace_depth -= 1;
            TokenKind::RBrace
        } else if punct(b',') {
            TokenKind::Comma
        } else if punct(b'.') {
            // `.5`
            if is_digit(self.peek(1)) {
                self.read_number();
                return true;
            }
            TokenKind::Dot
        } else if punct(b':') {
            TokenKind::Colon
        } else if punct(b';') {
            TokenKind::Semicolon
        } else {
            return false;
        };
        let text: &'static str = match kind {
            TokenKind::LParen => "(",
            TokenKind::RParen => ")",
            TokenKind::RBracket => "]",
            TokenKind::LBrace => "{",
            TokenKind::RBrace => "}",
            TokenKind::Comma => ",",
            TokenKind::Dot => ".",
            TokenKind::Colon => ":",
            _ => ";",
        };
        self.advance();
        self.add_token(kind, text, None, None);
        true
    }

    fn peek(&self, offset: usize) -> u16 {
        self.source.get(self.pos + offset).copied().unwrap_or(NUL)
    }

    fn advance(&mut self) -> u16 {
        let ch = self.source.get(self.pos).copied().unwrap_or(NUL);
        self.pos += 1;
        self.column += 1;
        ch
    }

    fn current_indent(&self) -> u32 {
        *self.indent_stack.last().expect("indent stack")
    }

    /// A token that has no extent of its own (INDENT, DEDENT, NEWLINE, EOF).
    fn add_layout(&mut self, kind: TokenKind, value: &'static str, indent: Option<u32>) {
        self.start_line = self.line;
        self.start_column = self.column;
        self.add_token(kind, value, indent, None);
    }

    fn add_token(
        &mut self,
        kind: TokenKind,
        value: impl Into<Cow<'static, str>>,
        indent: Option<u32>,
        raw: Option<String>,
    ) {
        let token = Token {
            kind,
            value: value.into(),
            number: 0.0,
            raw,
            line: self.line,
            column: self.column,
            start_line: self.start_line,
            start_column: self.start_column,
            indent: indent.unwrap_or_else(|| self.current_indent()),
            wrapped: self.pending_wrap.take(),
            grouped: false,
            quote_column: None,
            color_spelling: None,
        };
        self.tokens.push(token);
    }
}

/// The site's engine's v6 color value: `#RRGGBB` gains `ff`, then upper case.
pub fn color_literal_value(spelling: &str) -> String {
    let full = if spelling.len() == 7 {
        format!("{spelling}ff")
    } else {
        spelling.to_string()
    };
    full.to_uppercase()
}
