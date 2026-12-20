// SPDX-License-Identifier: AGPL-3.0-only
//
// Syntax errors worded and positioned as the PineTS 0.13.1 lexer and parser
// (Copyright (C) 2026 LuxAlgo) word and position them.

use std::fmt;

/// A lexer or parser error.
///
/// PineTS embeds the position in the message text (`Unterminated string at
/// 3:7`, `Unexpected token ... at 4:1 - line 4 is indented by ...`).
/// `message` is that text without the ` at line:column` part, `line` and
/// `column` the position (columns count UTF-16 code units from 1, and are
/// PineTS's: for some errors that is just past a token, not its start, and
/// can even be below 1), `text` the complete PineTS message.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SyntaxError {
    pub message: String,
    pub line: u32,
    pub column: i32,
    /// The message exactly as the JavaScript engine's parser throws it.
    pub text: String,
    /// TradingView's error code where the site's engine attaches one.
    pub code: Option<&'static str>,
}

impl SyntaxError {
    /// `before` + ` at line:column` + `after`.
    pub(crate) fn at(
        before: impl Into<String>,
        line: u32,
        column: i32,
        after: impl Into<String>,
    ) -> Self {
        let before = before.into();
        let after = after.into();
        let text = format!("{before} at {line}:{column}{after}");
        SyntaxError {
            message: before + &after,
            line,
            column,
            text,
            code: None,
        }
    }

    /// An error JavaScript reports without a position (line and column 0).
    pub(crate) fn without_position(text: &str) -> Self {
        SyntaxError {
            message: text.to_string(),
            line: 0,
            column: 0,
            text: text.to_string(),
            code: None,
        }
    }

    pub(crate) fn with_code(mut self, code: &'static str) -> Self {
        self.code = Some(code);
        self
    }

    /// The message the site's engine shows for a `//@version=6` script
    /// (`stockPineParserMessage`): coded errors and reserved-name errors in
    /// TradingView's form `第 L 行，第 C 欄：message (CE.....)`, every other
    /// error as the parser words it.
    pub fn engine_message(&self) -> String {
        if let Some(code) = self.code {
            return format!(
                "第 {} 行，第 {} 欄：{} ({code})",
                self.line, self.column, self.message
            );
        }
        let reserved = self.message.starts_with('"')
            && self
                .message
                .ends_with("\" cannot be used as a variable or function name.")
            && self.message.len() > "\"\" cannot be used as a variable or function name.".len()
            && !self.message
                [1..self.message.len() - "\" cannot be used as a variable or function name.".len()]
                .contains('"')
            && self.column >= 0
            && self
                .text
                .ends_with(&format!(" at {}:{}", self.line, self.column));
        if reserved {
            return format!(
                "第 {} 行，第 {} 欄：{} (CE10150)",
                self.line, self.column, self.message
            );
        }
        self.text.clone()
    }
}

impl fmt::Display for SyntaxError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.text)
    }
}

impl std::error::Error for SyntaxError {}
