// SPDX-License-Identifier: AGPL-3.0-only
//
// Port of PineTS 0.13.1 `src/transpiler/pineToJS/imports.ts`
// (Copyright (C) 2026 LuxAlgo): `import <user>/<library>/<version> [as <alias>]`.

use crate::ast::Import;
use crate::error::SyntaxError;
use crate::token::{Token, TokenKind};

/// The import statements of a script, from its tokens alone (PineTS
/// `scanImports`): what the engine looks at to fetch the libraries, before
/// anything is parsed. An error of the lexer is its answer.
pub fn imports(source: &str) -> Result<Vec<Import>, SyntaxError> {
    let tokens = crate::lexer::tokenize(source)?.tokens;
    let mut found = Vec::new();
    let mut depth = 0i64;
    for (i, t) in tokens.iter().enumerate() {
        match t.kind {
            TokenKind::Indent => depth += 1,
            TokenKind::Dedent => depth -= 1,
            _ => {}
        }
        if depth != 0 || !t.is_value(TokenKind::Keyword, "import") {
            continue;
        }
        let starts = i == 0
            || matches!(
                tokens[i - 1].kind,
                TokenKind::Newline | TokenKind::Dedent | TokenKind::Comment
            );
        let named = tokens
            .get(i + 1)
            .is_some_and(|t| matches!(t.kind, TokenKind::Identifier | TokenKind::Number));
        if starts && named {
            found.push(read_import_statement(&tokens, i)?.0);
        }
    }
    Ok(found)
}

fn ends_import(kind: TokenKind) -> bool {
    matches!(
        kind,
        TokenKind::Newline
            | TokenKind::Comment
            | TokenKind::Eof
            | TokenKind::Indent
            | TokenKind::Dedent
    )
}

/// Split `user/library/version`; any other shape is an error.
fn parse_import_path(path: &str) -> Option<(String, String, u64)> {
    let parts: Vec<&str> = path.split('/').collect();
    if parts.len() != 3 || parts[0].is_empty() || parts[1].is_empty() {
        return None;
    }
    let version = parts[2];
    if version.is_empty() || !version.bytes().all(|b| b.is_ascii_digit()) {
        return None;
    }
    // `Number.isSafeInteger(Number(digits))`
    let value: f64 = version.parse().ok()?;
    if value > 9007199254740991.0 {
        return None;
    }
    Some((parts[0].to_string(), parts[1].to_string(), value as u64))
}

/// Read the import statement whose `import` keyword is `tokens[start]`;
/// returns it and the index of the first token after it.
///
/// The path is rebuilt from the token texts: it holds no whitespace, and
/// user names may contain characters that lex as operators (`-`, `.`).
pub(crate) fn read_import_statement(
    tokens: &[Token],
    start: usize,
) -> Result<(Import, usize), SyntaxError> {
    let keyword = &tokens[start];
    let (line, column) = (keyword.line, keyword.column - "import".len() as i32);
    let mut i = start + 1;
    let mut path = String::new();
    while i < tokens.len()
        && !ends_import(tokens[i].kind)
        && !tokens[i].is_value(TokenKind::Keyword, "as")
    {
        let t = &tokens[i];
        i += 1;
        path.push_str(t.raw.as_deref().unwrap_or(&t.value));
    }
    if path.is_empty() {
        return Err(SyntaxError::at(
            "Missing library path after \"import\"",
            line,
            column,
            "",
        ));
    }

    let Some((user, library, version)) = parse_import_path(&path) else {
        return Err(SyntaxError::at(
            format!(
                "Invalid import path \"{path}\". Expected <user>/<library>/<version>, e.g. \"TradingView/ta/7\""
            ),
            line,
            column,
            "",
        ));
    };

    let mut alias = library.clone();
    if tokens
        .get(i)
        .is_some_and(|t| t.is_value(TokenKind::Keyword, "as"))
    {
        match tokens.get(i + 1) {
            Some(name) if name.kind == TokenKind::Identifier => alias = name.value.to_string(),
            _ => {
                return Err(SyntaxError::at(
                    "Expected an alias after \"as\"",
                    line,
                    column,
                    "",
                ))
            }
        }
        i += 2;
    }
    if i < tokens.len() && !ends_import(tokens[i].kind) {
        return Err(SyntaxError::at(
            format!("Unexpected token '{}' in import statement", tokens[i].value),
            line,
            column,
            "",
        ));
    }
    Ok((
        Import {
            path,
            user,
            library,
            version,
            alias,
        },
        i,
    ))
}
