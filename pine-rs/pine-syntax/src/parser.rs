// SPDX-License-Identifier: AGPL-3.0-only
//
// Port of PineTS 0.13.1 `src/transpiler/pineToJS/parser.ts`
// (Copyright (C) 2026 LuxAlgo): the indentation-aware recursive-descent
// Pine Script parser, with the changes this site's engine makes to it at
// build time (web/pine-worker-build.ts, pine-collections-build.ts,
// pine-display-build.ts): recorded statement, argument, group and
// if/switch positions, `varip` fields, and the field-assignment error.
//
// The control flow follows PineTS function by function so that the same
// sources are accepted and every error has the same wording and position.
// PineTS lowers some constructs to JavaScript-shaped nodes while parsing;
// this port builds the Pine-level tree of `crate::ast` instead, and keeps
// the parser state PineTS's errors depend on (the tuple sizes and
// parameter names of user functions, the `_var` renaming of names shared
// with functions and types).

use std::collections::{HashMap, HashSet};

use crate::ast::*;
use crate::error::SyntaxError;
use crate::imports::read_import_statement;
use crate::token::{is_reserved_word, Token, TokenKind as K};
use crate::Limits;

type R<T> = Result<T, SyntaxError>;

const TYPE_QUALIFIERS: [&str; 3] = ["const", "simple", "series"];
const STATEMENT_KEYWORDS: [&str; 5] = ["if", "else", "for", "while", "switch"];
const ASSIGNMENT_OPERATORS: [&str; 7] = ["=", ":=", "+=", "-=", "*=", "/=", "%="];

/// PineTS `NAMESPACE_COLLISION_NAMES` (settings.ts), with the site's
/// corporate-event namespaces.
const NAMESPACE_COLLISION_NAMES: &[&str] = &[
    "ta",
    "math",
    "request",
    "array",
    "input",
    "color",
    "ticker",
    "strategy",
    "fill",
    "plot",
    "hline",
    "label",
    "line",
    "size",
    "extend",
    "display",
    "format",
    "location",
    "shape",
    "text",
    "xloc",
    "yloc",
    "linefill",
    "polyline",
    "box",
    "table",
    "map",
    "matrix",
    "chart",
    "alert",
    "barstate",
    "syminfo",
    "session",
    "timeframe",
    "log",
    "str",
    "footprint",
    "volume_row",
    "position",
    "font",
    "order",
    "currency",
    "dayofweek",
    "adjustment",
    "barmerge",
    "scale",
    "settlement_as_close",
    "earnings",
    "dividends",
    "splits",
];

/// Parse the tokens of a script, or of a library (`file`, see [`Pos::file`]),
/// within `limits`.
pub fn parse_tokens(tokens: &[Token], limits: Limits, file: u16, version6: bool) -> R<Vec<Stmt>> {
    let mut parser = Parser::new(tokens);
    parser.limits = limits;
    parser.file = file;
    parser.version6 = version6;
    parser.parse()
}

enum ForLoop {
    Range(ForRange),
    In(ForIn),
}

struct Parser<'t> {
    tokens: &'t [Token],
    pos: usize,
    // Names of user functions (collected up front, then as declared).
    function_names: HashSet<String>,
    // Names of top-level user types.
    type_names: HashSet<String>,
    // User type names also declared as variables (`fib = fib.new()`).
    type_variable_names: HashSet<String>,
    // Parameter names of the function bodies being parsed.
    param_scopes: Vec<Vec<String>>,
    // Tuple size returned by each user function; `None` when unknown or
    // when overloads disagree.
    function_tuple_arity: HashMap<String, Option<usize>>,
    // Parameter names of each user function; `None` when overloaded.
    function_param_names: HashMap<String, Option<Vec<String>>>,
    // Current recursion of the parse functions.
    depth: u32,
    // Current depth of the operator and postfix chains being built in
    // loops (`a + b + c`, `a.b.c`).
    chain: u32,
    limits: Limits,
    file: u16,
    /// The source declares version 6.
    version6: bool,
}

impl<'t> Parser<'t> {
    fn new(tokens: &'t [Token]) -> Self {
        assert!(
            tokens.last().is_some_and(|t| t.kind == K::Eof),
            "token list ends with EOF"
        );
        Parser {
            tokens,
            pos: 0,
            function_names: HashSet::new(),
            type_names: HashSet::new(),
            type_variable_names: HashSet::new(),
            param_scopes: Vec::new(),
            function_tuple_arity: HashMap::new(),
            function_param_names: HashMap::new(),
            depth: 0,
            chain: 0,
            limits: Limits::default(),
            file: 0,
            version6: false,
        }
    }

    /// One level deeper in the parser's recursion. PineTS recurses without
    /// a limit of its own until JavaScript runs out of stack; this port
    /// stops at `Limits::depth` with JavaScript's message instead of
    /// overflowing its stack (see [`crate::Limits`]).
    fn enter(&mut self) -> R<()> {
        self.depth += 1;
        if self.depth > self.limits.depth {
            return Err(Self::too_deep());
        }
        Ok(())
    }

    /// One more operator or postfix in a chain: PineTS builds these in loops,
    /// without recursion, but the tree gets one level deeper each time.
    fn chain_step(&mut self) -> R<()> {
        self.chain += 1;
        if self.chain > self.limits.chain {
            return Err(Self::too_deep());
        }
        Ok(())
    }

    #[cold]
    #[inline(never)]
    fn too_deep() -> SyntaxError {
        SyntaxError::without_position("Maximum call stack size exceeded")
    }

    // ----- Token access ------------------------------------------------

    fn tok(&self, index: usize) -> &'t Token {
        self.tokens
            .get(index)
            .unwrap_or_else(|| self.tokens.last().unwrap())
    }

    fn peek(&self) -> &'t Token {
        self.tok(self.pos)
    }

    fn peek_at(&self, offset: usize) -> &'t Token {
        self.tok(self.pos + offset)
    }

    fn advance(&mut self) -> &'t Token {
        let t = self.tok(self.pos);
        self.pos += 1;
        t
    }

    fn at(&self, kind: K) -> bool {
        self.peek().kind == kind
    }

    fn at_value(&self, kind: K, value: &str) -> bool {
        self.peek().is_value(kind, value)
    }

    fn at_keyword(&self, value: &str) -> bool {
        self.at_value(K::Keyword, value)
    }

    fn at_operator(&self, value: &str) -> bool {
        self.at_value(K::Operator, value)
    }

    fn expect(&mut self, kind: K) -> R<&'t Token> {
        let t = self.peek();
        if t.kind != kind {
            return Err(SyntaxError::at(
                format!("Expected {} but got {}", kind.name(), t.kind.name()),
                t.line,
                t.column,
                self.layout_hint(t),
            ));
        }
        Ok(self.advance())
    }

    fn expect_value(&mut self, kind: K, value: &str) -> R<&'t Token> {
        let t = self.peek();
        if t.kind != kind {
            return Err(SyntaxError::at(
                format!("Expected {} but got {}", kind.name(), t.kind.name()),
                t.line,
                t.column,
                self.layout_hint(t),
            ));
        }
        if t.value != value {
            return Err(SyntaxError::at(
                format!("Expected '{value}' but got '{}'", t.value),
                t.line,
                t.column,
                self.layout_hint(t),
            ));
        }
        Ok(self.advance())
    }

    /// Error for a token that cannot start or continue what is being parsed,
    /// explaining an unexpected INDENT or a line joined by line wrapping.
    #[cold]
    #[inline(never)]
    fn unexpected(&self, index: usize) -> SyntaxError {
        let index = index.min(self.tokens.len() - 1);
        let token = &self.tokens[index];
        if token.kind == K::Indent {
            let first = self.tokens.get(index + 1).unwrap_or(token);
            return SyntaxError::at(
                "Unexpected indentation",
                token.line,
                token.column,
                format!(
                    " - '{}' is indented as a local block, but the previous statement does not open one. A line indented by a multiple of four columns starts a new statement; to wrap a long line, indent the continuation by a number of columns that is not a multiple of four",
                    first.value
                ),
            );
        }
        let value = if token.kind == K::Newline {
            "end of line"
        } else {
            token.value.as_ref()
        };
        let column = token.wrapped.map_or(token.column, |w| w.column);
        SyntaxError::at(
            format!("Unexpected token {} '{}'", token.kind.name(), value),
            token.line,
            column,
            self.layout_hint(token),
        )
    }

    /// Suffix explaining that `token` starts a line the lexer joined onto
    /// the previous one.
    #[cold]
    #[inline(never)]
    fn layout_hint(&self, token: &Token) -> String {
        let Some(w) = token.wrapped else {
            return String::new();
        };
        let why = if !w.width.is_multiple_of(4) {
            format!(
                "is indented by {} columns, which is not a multiple of four, so it continues line {} (Pine line wrapping)",
                w.width, w.from_line
            )
        } else {
            format!(
                "continues line {}, which ends with an operator",
                w.from_line
            )
        };
        format!(
            " - line {} {why}. A statement inside a local block must be indented by four spaces or one tab per level",
            token.line
        )
    }

    /// After a complete statement the next token must start a new line,
    /// unless it is a comma continuing a statement sequence.
    fn reject_dangling_wrapped_line(&self) -> R<()> {
        let t = self.peek();
        if t.wrapped.is_some() && t.kind != K::Comma {
            return Err(self.unexpected(self.pos));
        }
        Ok(())
    }

    /// True when the current token is the first token of a new logical line.
    fn starts_new_line(&self) -> bool {
        let token = self.peek();
        if token.wrapped.is_some() || token.grouped {
            return false;
        }
        let mut i = self.pos as isize - 1;
        while i >= 0 && self.tokens[i as usize].kind == K::Dedent {
            i -= 1;
        }
        if i < 0 {
            return true;
        }
        let prev = &self.tokens[i as usize];
        prev.kind == K::Newline || prev.line != token.line
    }

    /// `line:column` of a token's first character as PineTS computes it:
    /// its column minus the length of `String(value)`.
    fn start_of(&self, token: &Token) -> Pos {
        Pos {
            line: token.line,
            column: token.column - token.value_len(),
            file: self.file,
        }
    }

    #[cold]
    #[inline(never)]
    fn reserved_name_error(&self, token: &Token) -> SyntaxError {
        let at = self.start_of(token);
        SyntaxError::at(
            format!(
                "\"{}\" cannot be used as a variable or function name.",
                token.value
            ),
            at.line,
            at.column,
            "",
        )
    }

    fn is_reserved_name(&self, token: &Token) -> bool {
        token.kind == K::Keyword || (token.kind == K::Identifier && is_reserved_word(&token.value))
    }

    /// Consume the name being declared; keywords and reserved words are
    /// rejected with TradingView's message.
    fn expect_name(&mut self) -> R<&'t Token> {
        let t = self.peek();
        if self.is_reserved_name(t) {
            return Err(self.reserved_name_error(t));
        }
        if t.kind != K::Identifier {
            return Err(SyntaxError::at(
                format!("Expected IDENTIFIER but got {}", t.kind.name()),
                t.line,
                t.column,
                "",
            ));
        }
        Ok(self.advance())
    }

    fn name(&self, token: &Token, pinets_var: bool) -> Name {
        Name {
            text: token.value.to_string(),
            pos: self.start_of(token),
            group_start: None,
            pinets_var,
        }
    }

    fn assert_declarable_name(&self, id: &Expr, start_token: &Token) -> R<()> {
        if let Some(name) = id.pinets_ident() {
            if is_reserved_word(&name) {
                return Err(self.reserved_name_error(start_token));
            }
        }
        Ok(())
    }

    /// A parameter default must be a literal or a built-in variable.
    fn assert_param_default(&self, value: &Expr, start_token: &Token) -> R<()> {
        let at = self.start_of(start_token);
        match &value.pinets_node().kind {
            ExprKind::Call { .. } => Err(SyntaxError::at(
                "The default value cannot be a function, variable or calculation.",
                at.line,
                at.column,
                "",
            )),
            ExprKind::Binary { .. } | ExprKind::Ternary { .. } | ExprKind::If(_) => {
                Err(self.not_a_default(start_token))
            }
            _ => Ok(()),
        }
    }

    /// A field's default (v6): as a parameter's, and no history.
    fn assert_field_default(&self, value: &Expr, start_token: &Token) -> R<()> {
        if !self.version6 {
            return Ok(());
        }
        self.assert_param_default(value, start_token)?;
        match &value.pinets_node().kind {
            ExprKind::Index { .. } => Err(self.not_a_default(start_token)),
            _ => Ok(()),
        }
    }

    fn not_a_default(&self, start_token: &Token) -> SyntaxError {
        let at = self.start_of(start_token);
        SyntaxError::at(
            "The default value assigned to a parameter must be either a literal value (e.g., \"5\") or a built-in variable (e.g., \"close\").",
            at.line,
            at.column,
            "",
        )
    }

    /// Tuple size returned by a call to a user function, when known.
    fn tuple_arity_of(&self, init: &Expr) -> Option<usize> {
        let ExprKind::Call { callee, .. } = &init.pinets_node().kind else {
            return None;
        };
        let name = callee.pinets_ident()?;
        self.function_tuple_arity.get(&name).copied().flatten()
    }

    /// Pine has no tuple literals outside a local block's return value.
    fn assert_not_tuple_literal(&self, init: &Expr) -> R<()> {
        let node = init.pinets_node();
        if let ExprKind::Tuple(_) = node.kind {
            return Err(SyntaxError::at(
                "Syntax error at input \"[\"",
                node.pos.line,
                node.pos.column,
                "",
            ));
        }
        Ok(())
    }

    fn assert_not_tuple_assignment(&self, id: &Expr, init: &Expr, start_token: &Token) -> R<()> {
        self.assert_not_tuple_literal(init)?;
        if let Some(name) = id.pinets_ident() {
            if self.tuple_arity_of(init).is_some() {
                let at = self.start_of(start_token);
                return Err(SyntaxError::at(
                    format!("Invalid assignment. Cannot assign a tuple to a variable \"{name}\"."),
                    at.line,
                    at.column,
                    "",
                ));
            }
        }
        Ok(())
    }

    /// `keyword = expr` at statement start: the reserved-name error.
    fn reject_reserved_assignment_target(&self) -> R<()> {
        let token = self.peek();
        let next = self.peek_at(1);
        if self.is_reserved_name(token) && next.is_value(K::Operator, "=") {
            return Err(self.reserved_name_error(token));
        }
        Ok(())
    }

    /// IDENTIFIER, or a keyword where a declared name belongs (so it can be
    /// rejected as a reserved name); statement keywords excluded.
    fn is_name_slot(&self, token: &Token) -> bool {
        if token.kind == K::Identifier {
            return true;
        }
        token.kind == K::Keyword && !STATEMENT_KEYWORDS.contains(&token.value.as_ref())
    }

    fn is_layout_token(&self) -> bool {
        self.at(K::Newline) || self.at(K::Comment)
    }

    fn skip_newlines(&mut self, allow_indent: bool) {
        while self.is_layout_token() {
            self.advance();
        }
        if allow_indent && self.at(K::Indent) {
            self.advance();
        }
    }

    // ----- Program ------------------------------------------------------

    fn parse(&mut self) -> R<Vec<Stmt>> {
        let mut body = Vec::new();
        self.collect_top_level_function_names();

        while !self.at(K::Eof) {
            self.skip_newlines(false);
            // DEDENTs at top level (from line continuations)
            if self.at(K::Dedent) {
                self.advance();
                continue;
            }
            if self.at(K::Eof) {
                break;
            }
            if let Some(stmt) = self.parse_top_level_statement()? {
                body.push(stmt);
            }
            self.skip_newlines(false);
        }
        Ok(body)
    }

    /// `import` and `export` exist only in the global scope.
    fn parse_top_level_statement(&mut self) -> R<Option<Stmt>> {
        if self.is_import_statement() {
            let token = self.peek();
            let (import, next) = read_import_statement(self.tokens, self.pos)?;
            self.pos = next;
            return Ok(Some(Stmt {
                kind: StmtKind::Import(Box::new(import)),
                line: token.line,
                start: self.start_of(token),
            }));
        }
        if self.is_export_statement() {
            let export_token = self.advance();
            let mut stmt = self.parse_statement(false)?;
            let exported = match stmt.as_mut().map(|s| &mut s.kind) {
                Some(StmtKind::Function(f)) => Some(&mut f.as_mut().exported),
                Some(StmtKind::Type(t)) => Some(&mut t.as_mut().exported),
                Some(StmtKind::Enum(e)) => Some(&mut e.as_mut().exported),
                _ => None,
            };
            let Some(exported) = exported else {
                let at = self.start_of(export_token);
                return Err(SyntaxError::at(
                    "Only functions, methods, types and enums can be exported",
                    at.line,
                    at.column,
                    "",
                ));
            };
            *exported = true;
            return Ok(stmt);
        }
        self.parse_statement(true)
    }

    fn is_import_statement(&self) -> bool {
        let next = self.peek_at(1).kind;
        self.at_keyword("import") && (next == K::Identifier || next == K::Number)
    }

    fn is_export_statement(&self) -> bool {
        let next = self.peek_at(1).kind;
        self.at_keyword("export") && (next == K::Identifier || next == K::Keyword)
    }

    /// Functions, variables and types are separate namespaces in Pine; PineTS
    /// renames variables that share a function's or type's name, so it
    /// collects the names first.
    fn collect_top_level_function_names(&mut self) {
        let mut depth: i64 = 0;
        for i in 0..self.tokens.len() {
            let t = &self.tokens[i];
            if t.kind == K::Indent {
                depth += 1;
            } else if t.kind == K::Dedent {
                depth -= 1;
            }
            let at_line_start = i == 0 || matches!(self.tokens[i - 1].kind, K::Newline | K::Dedent);
            let after_export = i > 0 && self.tokens[i - 1].is_value(K::Keyword, "export");
            if depth == 0
                && t.is_value(K::Keyword, "type")
                && i + 1 < self.tokens.len()
                && (at_line_start || after_export)
            {
                self.type_names.insert(self.tokens[i + 1].value.to_string());
            }
            if depth != 0 || !(at_line_start || after_export) || t.kind != K::Identifier {
                continue;
            }
            self.pos = i;
            if !self.is_function_declaration() {
                continue;
            }
            let has_return_type = self.peek_at(1).kind != K::LParen;
            let name = self
                .peek_at(if has_return_type { 1 } else { 0 })
                .value
                .to_string();
            self.function_names.insert(name);
        }
        self.pos = 0;

        // `<type name> =` outside brackets declares a variable of that name.
        let mut brackets: i64 = 0;
        for i in 0..self.tokens.len().saturating_sub(1) {
            let t = &self.tokens[i];
            if t.kind == K::LParen || t.kind == K::LBracket {
                brackets += 1;
            } else if t.kind == K::RParen || t.kind == K::RBracket {
                brackets -= 1;
            }
            let next = &self.tokens[i + 1];
            if brackets == 0
                && t.kind == K::Identifier
                && self.type_names.contains(t.value.as_ref())
                && next.is_value(K::Operator, "=")
            {
                self.type_variable_names.insert(t.value.to_string());
            }
        }
    }

    /// A declared variable sharing its name with a user function or type is
    /// renamed by PineTS.
    fn variable_renamed(&self, name: &str) -> bool {
        self.function_names.contains(name) || self.type_variable_names.contains(name)
    }

    fn is_current_function_param(&self, name: &str) -> bool {
        self.param_scopes
            .iter()
            .any(|frame| frame.iter().any(|p| p == name))
    }

    /// `name.new(...)` / `name.copy(...)`: type access.
    fn is_type_member_access(&self) -> bool {
        self.peek().kind == K::Dot
            && self.peek_at(1).kind == K::Identifier
            && (self.peek_at(1).value == "new" || self.peek_at(1).value == "copy")
            && self.peek_at(2).kind == K::LParen
    }

    /// `once [condition]` followed by an indented block (Pine v6), told from
    /// a variable named `once` by its shape.
    fn is_once_statement(&self) -> bool {
        if self.peek().kind != K::Identifier || self.peek().value != "once" {
            return false;
        }
        let next = self.peek_at(1);
        if next.kind == K::Comma || next.kind == K::Dot {
            return false;
        }
        if next.kind == K::Operator && ASSIGNMENT_OPERATORS.contains(&next.value.as_ref()) {
            return false;
        }
        let mut i = 1;
        let mut depth: i64 = 0;
        loop {
            let tok = self.peek_at(i);
            if tok.kind == K::Eof {
                return false;
            }
            if tok.kind == K::LParen || tok.kind == K::LBracket {
                depth += 1;
            } else if tok.kind == K::RParen || tok.kind == K::RBracket {
                depth -= 1;
            } else if depth <= 0 && (tok.kind == K::Newline || tok.kind == K::Indent) {
                break;
            } else if tok.is_value(K::Operator, "=>") {
                return false;
            }
            i += 1;
        }
        while matches!(self.peek_at(i).kind, K::Newline | K::Comment) {
            i += 1;
        }
        self.peek_at(i).kind == K::Indent
    }

    #[inline(never)]
    fn parse_once_statement(&mut self) -> R<Once> {
        self.advance(); // once
        let test = if self.at(K::Newline) || self.at(K::Indent) {
            None
        } else {
            Some(self.parse_expression()?)
        };
        self.skip_newlines(false);
        let body = self.parse_block()?;
        Ok(Once { test, body })
    }

    // ----- Statements ---------------------------------------------------

    fn parse_statement(&mut self, handle_commas: bool) -> R<Option<Stmt>> {
        self.enter()?;
        let result = self.parse_statement_inner(handle_commas);
        self.depth -= 1;
        result
    }

    #[inline(never)]
    fn parse_statement_inner(&mut self, handle_commas: bool) -> R<Option<Stmt>> {
        self.skip_newlines(false);

        let first = self.peek();
        let start_line = first.line;
        let start = self.start_of(first);

        if self.at(K::Comment) {
            self.advance();
            return Ok(None);
        }

        let kind = if self.at_keyword("enum") {
            Some(self.parse_enum_definition()?)
        } else if self.at_keyword("type") {
            Some(StmtKind::Type(Box::new(self.parse_type_definition()?)))
        } else if self.at_keyword("var") || self.at_keyword("varip") {
            Some(StmtKind::VarDecl(self.parse_var_declaration()?))
        } else if self.at_keyword("method") {
            Some(StmtKind::Function(Box::new(
                self.parse_method_declaration()?,
            )))
        } else if self.is_once_statement() {
            Some(StmtKind::Once(Box::new(self.parse_once_statement()?)))
        } else if self.is_function_declaration() {
            Some(StmtKind::Function(Box::new(
                self.parse_function_declaration()?,
            )))
        } else if self.at_keyword("if") {
            Some(StmtKind::If(Box::new(self.parse_if_statement()?)))
        } else if self.at_keyword("for") {
            Some(match self.parse_for_statement()? {
                ForLoop::Range(f) => StmtKind::ForRange(Box::new(f)),
                ForLoop::In(f) => StmtKind::ForIn(Box::new(f)),
            })
        } else if self.at_keyword("while") {
            Some(StmtKind::While(Box::new(self.parse_while_statement()?)))
        } else if self.is_import_statement() || self.is_export_statement() {
            let token = self.peek();
            let at = self.start_of(token);
            return Err(SyntaxError::at(
                format!("\"{}\" is only allowed in the global scope", token.value),
                at.line,
                at.column,
                "",
            ));
        } else if self.at_keyword("break") || self.at_keyword("continue") {
            let keyword = self.advance();
            Some(if keyword.value == "break" {
                StmtKind::Break
            } else {
                StmtKind::Continue
            })
        } else if self.is_tuple_destructuring() {
            Some(StmtKind::Tuple(Box::new(self.parse_tuple_destructuring()?)))
        } else if self.peek().kind == K::Identifier && self.is_typed_var_declaration() {
            Some(StmtKind::VarDecl(self.parse_typed_var_declaration()?))
        } else {
            None
        };

        let kind = match kind {
            Some(kind) => kind,
            None => self.parse_expression_statement(true)?,
        };
        let stmt = Stmt {
            kind,
            line: start_line,
            start,
        };

        // Statements separated by commas on the same logical line.
        if handle_commas && self.at(K::Comma) {
            let mut statements = vec![stmt];
            while self.at(K::Comma) {
                self.advance();
                self.skip_newlines(true);
                if let Some(next) = self.parse_statement(false)? {
                    statements.push(next);
                }
            }
            self.reject_dangling_wrapped_line()?;
            return Ok(Some(Stmt {
                kind: StmtKind::Sequence(statements),
                line: start_line,
                start,
            }));
        }

        self.reject_dangling_wrapped_line()?;
        Ok(Some(stmt))
    }

    /// Expression or assignment. `field_check`: the site's engine rejects
    /// `f().x := v` (only in statements parsed by `parseStatement`).
    #[inline(never)]
    fn parse_expression_statement(&mut self, field_check: bool) -> R<StmtKind> {
        self.reject_reserved_assignment_target()?;
        let start_token = self.peek();
        let expr = self.parse_expression()?;

        if self.at(K::Operator) {
            let op = self.peek().value.as_ref();
            if let Some(assign) = AssignOp::from_token(op) {
                self.advance();
                self.skip_newlines(true);
                if field_check {
                    if let ExprKind::Member { object, .. } = &expr.pinets_node().kind {
                        if let ExprKind::Call { .. } = object.pinets_node().kind {
                            let at = self.start_of(start_token);
                            return Err(SyntaxError::at(
                                "Unable to determine the object for the field assignment. Try putting the object into a separate variable before assigning values to its fields.",
                                at.line,
                                at.column,
                                "",
                            ));
                        }
                    }
                }
                let right = self.parse_expression()?;
                return self.assignment(assign, expr, right, start_token);
            }
        }
        Ok(StmtKind::Expr(expr))
    }

    /// `x = v` with a plain name declares `x`; anything else assigns.
    fn assignment(
        &self,
        op: AssignOp,
        target: Expr,
        value: Expr,
        start_token: &Token,
    ) -> R<StmtKind> {
        if op == AssignOp::Eq {
            if let ExprKind::Ident { name, pinets_var } = &target.pinets_node().kind {
                self.assert_declarable_name(&target, start_token)?;
                self.assert_not_tuple_assignment(&target, &value, start_token)?;
                let node = target.pinets_node();
                let name = Name {
                    text: name.clone(),
                    pos: node.pos,
                    group_start: node.group_start,
                    pinets_var: *pinets_var,
                };
                return Ok(StmtKind::VarDecl(VarDecl {
                    mode: DeclMode::Plain,
                    declarators: vec![Declarator {
                        mode: DeclMode::Plain,
                        name,
                        ty: None,
                        init: value,
                    }],
                }));
            }
        }
        Ok(StmtKind::Assign(Box::new(Assign { op, target, value })))
    }

    /// `[type] name(...) =>`
    fn is_function_declaration(&self) -> bool {
        let mut i = 0;
        if self.peek_at(i).kind == K::Identifier && self.is_name_slot(self.peek_at(i + 1)) {
            i += 1; // return type
        }
        if !self.is_name_slot(self.peek_at(i)) {
            return false;
        }
        i += 1;
        if self.peek_at(i).kind != K::LParen {
            return false;
        }
        i += 1;
        let mut depth = 1;
        while depth > 0 && self.peek_at(i).kind != K::Eof {
            if self.peek_at(i).kind == K::LParen {
                depth += 1;
            }
            if self.peek_at(i).kind == K::RParen {
                depth -= 1;
            }
            i += 1;
        }
        self.peek_at(i).is_value(K::Operator, "=>")
    }

    /// A type: `float`, `chart.point`, `array<float>`, `map<string, int>`,
    /// `int[]` (spelled `array<int>`).
    fn parse_type_expression(&mut self) -> R<String> {
        self.enter()?;
        let result = self.parse_type_expression_inner();
        self.depth -= 1;
        result
    }

    #[inline(never)]
    fn parse_type_expression_inner(&mut self) -> R<String> {
        let mut base = self.expect(K::Identifier)?.value.to_string();
        while self.at(K::Dot) && self.peek_at(1).kind == K::Identifier {
            self.advance();
            base.push('.');
            base.push_str(&self.advance().value);
        }

        if self.at_operator("<") {
            self.advance();
            let mut args = vec![self.parse_type_expression()?];
            while self.at(K::Comma) {
                self.advance();
                self.skip_newlines(false);
                args.push(self.parse_type_expression()?);
            }
            self.expect_value(K::Operator, ">")?;
            return Ok(format!("{base}<{}>", args.join(", ")));
        }

        if self.at(K::LBracket) && self.peek_at(1).kind == K::RBracket {
            self.advance();
            self.advance();
            return Ok(format!("array<{base}>"));
        }
        Ok(base)
    }

    /// `enum Name` and its members (`a` or `a = "Title"`).
    #[inline(never)]
    fn parse_enum_definition(&mut self) -> R<StmtKind> {
        self.expect_value(K::Keyword, "enum")?;
        let name_token = self.expect_name()?;
        let name = self.name(name_token, false);

        self.skip_newlines(false);
        self.expect(K::Indent)?;

        let mut members = Vec::new();
        while !self.at(K::Dedent) && !self.at(K::Eof) {
            self.skip_newlines(false);
            if self.at(K::Dedent) {
                break;
            }
            if self.at(K::Comment) {
                self.advance();
                continue;
            }
            let member = self.expect_name()?;
            let member = self.name(member, false);
            let mut title = None;
            if self.at_operator("=") {
                self.advance();
                title = Some(self.expect(K::String)?.value.to_string());
            }
            members.push(EnumMember {
                name: member,
                title,
            });
            self.skip_newlines(false);
        }
        if self.at(K::Dedent) {
            self.advance();
        }
        Ok(StmtKind::Enum(Box::new(EnumDef {
            name,
            members,
            exported: false,
        })))
    }

    /// `type Name` (v6) or `type Name =>` (v5) and its fields.
    #[inline(never)]
    fn parse_type_definition(&mut self) -> R<TypeDef> {
        self.expect_value(K::Keyword, "type")?;
        let name_token = self.expect_name()?;
        let name = self.name(name_token, false);

        let arrow = self.at_operator("=>");
        if arrow {
            self.advance();
        }

        self.skip_newlines(false);
        self.expect(K::Indent)?;

        let mut fields = Vec::new();
        while !self.at(K::Dedent) && !self.at(K::Eof) {
            self.skip_newlines(false);
            if self.at(K::Dedent) {
                break;
            }
            // [varip] type name [= default]
            let varip = self.at_keyword("varip");
            if varip {
                self.advance();
            }
            // `name = value`: the type is inferred from the default.
            if self.is_name_slot(self.peek()) && self.peek_at(1).is_value(K::Operator, "=") {
                let field_name = self.expect_name()?;
                let field_name = self.name(field_name, false);
                self.advance();
                self.skip_newlines(false);
                let default = self.parse_expression()?;
                fields.push(Field {
                    name: field_name,
                    ty: None,
                    default: Some(default),
                    varip,
                });
                self.skip_newlines(false);
                continue;
            }
            let field_start = self.peek();
            let ty = self.parse_type_expression()?;
            let field_name = self.expect_name()?;
            let field_name = self.name(field_name, false);
            let mut default = None;
            if self.at_operator("=") {
                self.advance();
                self.skip_newlines(false);
                let value = self.parse_expression()?;
                self.assert_field_default(&value, field_start)?;
                default = Some(value);
            }
            fields.push(Field {
                name: field_name,
                ty: Some(ty),
                default,
                varip,
            });
            self.skip_newlines(false);
        }
        if self.at(K::Dedent) {
            self.advance();
        }
        Ok(TypeDef {
            name,
            arrow,
            fields,
            exported: false,
        })
    }

    /// The generic part of a declared type after `<`: names (dotted) and
    /// commas up to `>`, spelled without spaces.
    fn read_declared_generic(&mut self, ty: &mut String) {
        self.advance(); // <
        ty.push('<');
        while !self.at_operator(">") {
            if self.at(K::Identifier) {
                ty.push_str(&self.advance().value);
                while self.at(K::Dot) && self.peek_at(1).kind == K::Identifier {
                    ty.push('.');
                    self.advance();
                    ty.push_str(&self.advance().value);
                }
            } else if self.at(K::Comma) {
                ty.push_str(&self.advance().value);
                self.skip_newlines(false);
            } else {
                break;
            }
        }
        if self.at_operator(">") {
            ty.push('>');
            self.advance();
        }
    }

    /// `var`/`varip` declaration, possibly followed by more on the line:
    /// `var int a = na, var float b = na`.
    fn parse_var_declaration(&mut self) -> R<VarDecl> {
        self.enter()?;
        let result = self.parse_var_declaration_inner();
        self.depth -= 1;
        result
    }

    #[inline(never)]
    fn parse_var_declaration_inner(&mut self) -> R<VarDecl> {
        let keyword = self.advance();
        let mode = if keyword.value == "varip" {
            DeclMode::Varip
        } else {
            DeclMode::Var
        };

        // `var const int x = 1`: the qualifier is dropped.
        if self.peek().kind == K::Identifier
            && TYPE_QUALIFIERS.contains(&self.peek().value.as_ref())
            && self.peek_at(1).kind == K::Identifier
        {
            self.advance();
        }

        let mut var_type: Option<String> = None;
        let name_token: &Token;
        if self.peek().kind == K::Identifier
            && self.peek_at(1).kind == K::LBracket
            && self.peek_at(2).kind == K::RBracket
        {
            let mut ty = self.advance().value.to_string();
            self.advance();
            ty.push_str("[]");
            self.advance();
            var_type = Some(ty);
            name_token = self.expect_name()?;
        } else if self.peek().kind == K::Identifier
            && (self.peek_at(1).kind == K::Dot
                || self.is_name_slot(self.peek_at(1))
                || self.peek_at(1).is_value(K::Operator, "<"))
        {
            let mut ty = self.advance().value.to_string();
            while self.at(K::Dot) && self.peek_at(1).kind == K::Identifier {
                self.advance();
                ty.push('.');
                ty.push_str(&self.advance().value);
            }
            if self.at(K::LBracket) && self.peek_at(1).kind == K::RBracket {
                self.advance();
                self.advance();
                ty.push_str("[]");
                var_type = Some(ty);
                name_token = self.expect_name()?;
            } else if self.at_operator("<") {
                self.read_declared_generic(&mut ty);
                var_type = Some(ty);
                name_token = self.expect_name()?;
            } else {
                var_type = Some(ty);
                name_token = self.expect_name()?;
            }
        } else if self.is_name_slot(self.peek()) {
            name_token = self.expect_name()?;
        } else if self.at_operator("=") || self.at(K::LParen) {
            // `var = close` / `var(x) => x`: the keyword used as a name.
            return Err(self.reserved_name_error(keyword));
        } else {
            let t = self.peek();
            return Err(SyntaxError::at(
                format!("Expected identifier after {}", keyword.value),
                t.line,
                t.column,
                "",
            ));
        }

        let renamed = self.variable_renamed(&name_token.value);
        let name = self.name(name_token, renamed);

        self.expect_value(K::Operator, "=")?;
        self.skip_newlines(true);
        let init = self.parse_expression()?;

        let mut declarators = vec![Declarator {
            mode,
            name,
            ty: var_type,
            init,
        }];

        // `var a = 1, var b = 2`
        while self.at(K::Comma)
            && self.peek_at(1).kind == K::Keyword
            && (self.peek_at(1).value == "var" || self.peek_at(1).value == "varip")
        {
            self.advance();
            let extra = self.parse_var_declaration()?;
            declarators.extend(extra.declarators);
        }
        Ok(VarDecl { mode, declarators })
    }

    /// `int x =`, `series float x =`, `float[] x =`, `array<float> x =`,
    /// `chart.point[] x =`, `map<string, chart.point> x =`.
    fn is_typed_var_declaration(&self) -> bool {
        let mut offset = 0;
        if self.peek_at(offset).kind != K::Identifier {
            return false;
        }
        if TYPE_QUALIFIERS.contains(&self.peek_at(offset).value.as_ref())
            && self.peek_at(offset + 1).kind == K::Identifier
        {
            offset += 1;
        }
        offset += 1;

        while self.peek_at(offset).kind == K::Dot && self.peek_at(offset + 1).kind == K::Identifier
        {
            offset += 2;
        }

        if self.peek_at(offset).kind == K::LBracket && self.peek_at(offset + 1).kind == K::RBracket
        {
            offset += 2;
            if !self.is_name_slot(self.peek_at(offset)) {
                return false;
            }
            offset += 1;
            return self.peek_at(offset).is_value(K::Operator, "=");
        }

        if self.peek_at(offset).is_value(K::Operator, "<") {
            offset += 1;
            let mut depth = 1;
            while depth > 0 && self.peek_at(offset).kind != K::Eof {
                if self.peek_at(offset).is_value(K::Operator, "<") {
                    depth += 1;
                } else if self.peek_at(offset).is_value(K::Operator, ">") {
                    depth -= 1;
                }
                offset += 1;
            }
            if !self.is_name_slot(self.peek_at(offset)) {
                return false;
            }
            offset += 1;
            return self.peek_at(offset).is_value(K::Operator, "=");
        }

        if !self.is_name_slot(self.peek_at(offset)) {
            return false;
        }
        offset += 1;
        while self.is_name_slot(self.peek_at(offset)) {
            offset += 1;
        }
        self.peek_at(offset).is_value(K::Operator, "=")
    }

    /// Typed declaration, with further `name = value` declarators sharing
    /// the type: `float a = 0.0, b = 1.0`.
    #[inline(never)]
    fn parse_typed_var_declaration(&mut self) -> R<VarDecl> {
        let mut qualifier = String::new();
        if TYPE_QUALIFIERS.contains(&self.peek().value.as_ref())
            && self.peek_at(1).kind == K::Identifier
        {
            qualifier = format!("{} ", self.advance().value);
        }
        let mut ty = self.advance().value.to_string();

        while self.at(K::Dot) && self.peek_at(1).kind == K::Identifier {
            self.advance();
            ty.push('.');
            ty.push_str(&self.advance().value);
        }

        if self.at(K::LBracket) && self.peek_at(1).kind == K::RBracket {
            self.advance();
            self.advance();
            ty.push_str("[]");
        } else if self.at_operator("<") {
            self.read_declared_generic(&mut ty);
        } else {
            // series float, simple int, ...
            while self.peek().kind == K::Identifier && self.is_name_slot(self.peek_at(1)) {
                ty.push(' ');
                ty.push_str(&self.advance().value);
            }
        }
        let ty = qualifier + &ty;

        let name_token = self.expect_name()?;
        let renamed = self.variable_renamed(&name_token.value);
        let name = self.name(name_token, renamed);

        self.expect_value(K::Operator, "=")?;
        self.skip_newlines(true);
        let init = self.parse_expression()?;

        let mut declarators = vec![Declarator {
            mode: DeclMode::Plain,
            name,
            ty: Some(ty.clone()),
            init,
        }];

        // `, name =` reuses the type; `, chart.point[] b = ...` is a separate
        // declaration left to the statement sequence.
        while self.at(K::Comma)
            && self.peek_at(1).kind == K::Identifier
            && self.peek_at(2).is_value(K::Operator, "=")
        {
            self.advance();
            self.skip_newlines(true);
            let next_token = self.expect_name()?;
            let renamed = self.variable_renamed(&next_token.value);
            let next_name = self.name(next_token, renamed);
            self.expect_value(K::Operator, "=")?;
            self.skip_newlines(true);
            let next_init = self.parse_expression()?;
            declarators.push(Declarator {
                mode: DeclMode::Plain,
                name: next_name,
                ty: Some(ty.clone()),
                init: next_init,
            });
        }
        Ok(VarDecl {
            mode: DeclMode::Plain,
            declarators,
        })
    }

    /// Parameters up to `)`: `[qualifier ...] [type] name [= default]`.
    #[inline(never)]
    fn parse_params(&mut self) -> R<Vec<Param>> {
        let mut params = Vec::new();
        while !self.at(K::RParen) {
            self.skip_newlines(false);
            if self.at(K::RParen) {
                break;
            }

            let param_start = self.peek();
            let mut param_type: Option<String> = None;
            fn join(param_type: &mut Option<String>, part: &str) {
                *param_type = Some(match param_type.take() {
                    Some(t) => format!("{t} {part}"),
                    None => part.to_string(),
                });
            }

            // Qualifiers and plain types: series float, simple int, ...
            while self.peek().kind == K::Identifier
                && self.peek_at(1).kind == K::Identifier
                && self.peek_at(2).kind != K::LParen
            {
                let part = self.advance().value.to_string();
                join(&mut param_type, &part);
            }

            // chart.point p, chart.point[] pts, lib.Type<...> x
            if self.is_dotted_param_type() {
                let part = self.parse_type_expression()?;
                join(&mut param_type, &part);
            }

            // array<float> x, map<string, float> m
            if self.peek().kind == K::Identifier && self.peek_at(1).is_value(K::Operator, "<") {
                let part = self.parse_type_expression()?;
                join(&mut param_type, &part);
            }

            // int[] x, label[] xs
            if self.peek().kind == K::Identifier
                && self.peek_at(1).kind == K::LBracket
                && self.peek_at(2).kind == K::RBracket
            {
                let part = self.parse_type_expression()?;
                join(&mut param_type, &part);
            }

            let name_token = self.expect_name()?;
            let name = self.name(name_token, false);

            let mut default = None;
            if self.at_operator("=") {
                self.advance();
                self.skip_newlines(false);
                let value = self.parse_expression()?;
                self.assert_param_default(&value, param_start)?;
                default = Some(value);
            }
            params.push(Param {
                name,
                ty: param_type,
                default,
                start: self.start_of(param_start),
            });

            if self.at(K::Comma) {
                self.advance();
            }
        }
        Ok(params)
    }

    /// Distinct parameter names in order (PineTS's parameter `Set`).
    fn param_frame(params: &[Param]) -> Vec<String> {
        let mut frame: Vec<String> = Vec::new();
        for p in params {
            if !p.name.text.is_empty() && !frame.contains(&p.name.text) {
                frame.push(p.name.text.clone());
            }
        }
        frame
    }

    #[inline(never)]
    fn parse_function_declaration(&mut self) -> R<FunctionDecl> {
        let mut return_type = None;
        if self.peek().kind == K::Identifier && self.is_name_slot(self.peek_at(1)) {
            return_type = Some(self.advance().value.to_string());
        }

        let name_token = self.expect_name()?;
        let name = self.name(name_token, false);
        self.function_names.insert(name.text.clone());

        self.expect(K::LParen)?;
        let params = self.parse_params()?;
        self.expect(K::RParen)?;
        self.skip_newlines(false);
        self.expect_value(K::Operator, "=>")?;
        self.skip_newlines(false);

        let frame = Self::param_frame(&params);
        self.param_scopes.push(frame.clone());
        let body = self.parse_function_body();
        self.param_scopes.pop();
        let (body, block) = body?;

        // The tuple size the function returns: its last statement after
        // PineTS turns it into the return value.
        let arity = match body.last().map(|s| &s.kind) {
            Some(StmtKind::Expr(e)) => match &e.pinets_node().kind {
                ExprKind::Tuple(elements) => Some(elements.len()),
                _ => self.tuple_arity_of(e),
            },
            _ => None,
        };
        let merged = match self.function_tuple_arity.get(&name.text) {
            Some(previous) if *previous != arity => None,
            _ => arity,
        };
        self.function_tuple_arity.insert(name.text.clone(), merged);
        let names = if self.function_param_names.contains_key(&name.text) {
            None
        } else {
            Some(frame)
        };
        self.function_param_names.insert(name.text.clone(), names);

        Ok(FunctionDecl {
            name,
            method: false,
            return_type,
            params,
            body,
            block,
            exported: false,
        })
    }

    /// chart.point p, chart.point[] pts, lib.Type<...> x
    fn is_dotted_param_type(&self) -> bool {
        if self.peek().kind != K::Identifier
            || self.peek_at(1).kind != K::Dot
            || self.peek_at(2).kind != K::Identifier
        {
            return false;
        }
        let mut i = 3;
        while self.peek_at(i).kind == K::Dot && self.peek_at(i + 1).kind == K::Identifier {
            i += 2;
        }
        let next = self.peek_at(i);
        if next.kind == K::LBracket {
            return self.peek_at(i + 1).kind == K::RBracket;
        }
        if next.is_value(K::Operator, "<") {
            return true;
        }
        self.is_name_slot(next)
    }

    /// `method [type] name(Type this, ...) => ...`
    #[inline(never)]
    fn parse_method_declaration(&mut self) -> R<FunctionDecl> {
        self.expect_value(K::Keyword, "method")?;

        let mut return_type = None;
        if self.peek().kind == K::Identifier
            && self.peek_at(1).kind == K::Identifier
            && self.peek_at(2).kind == K::LParen
        {
            return_type = Some(self.advance().value.to_string());
        }

        let name_token = self.expect_name()?;
        let name = self.name(name_token, false);
        self.expect(K::LParen)?;
        let params = self.parse_params()?;
        self.expect(K::RParen)?;
        self.skip_newlines(false);
        self.expect_value(K::Operator, "=>")?;
        self.skip_newlines(false);

        let frame = Self::param_frame(&params);
        self.param_scopes.push(frame);
        let body = self.parse_function_body();
        self.param_scopes.pop();
        let (body, block) = body?;

        Ok(FunctionDecl {
            name,
            method: true,
            return_type,
            params,
            body,
            block,
            exported: false,
        })
    }

    /// A single-line body or an indented block; comma sequences are
    /// flattened into the body.
    fn parse_function_body(&mut self) -> R<(Vec<Stmt>, bool)> {
        if !self.at(K::Indent) {
            return Ok((self.parse_statement_or_sequence()?, false));
        }
        self.advance(); // INDENT

        let mut statements = Vec::new();
        while !self.at(K::Dedent) && !self.at(K::Eof) {
            self.skip_newlines(false);
            if self.at(K::Dedent) {
                break;
            }
            statements.extend(self.parse_statement_or_sequence()?);
        }
        if self.at(K::Dedent) {
            self.advance();
        }
        Ok((statements, true))
    }

    fn continue_sequence(&mut self, first: Stmt) -> R<Vec<Stmt>> {
        let mut statements = vec![first];
        while self.at(K::Comma) {
            self.advance();
            self.skip_newlines(true);
            statements.extend(self.parse_statement_or_sequence()?);
        }
        Ok(statements)
    }

    /// A function-body statement, or a comma sequence of them:
    /// `mean = ta.sma(x, n), sd = ta.stdev(x, n), (x - mean) / sd`.
    fn parse_statement_or_sequence(&mut self) -> R<Vec<Stmt>> {
        self.enter()?;
        let result = self.parse_statement_or_sequence_inner();
        self.depth -= 1;
        result
    }

    #[inline(never)]
    fn parse_statement_or_sequence_inner(&mut self) -> R<Vec<Stmt>> {
        let first = self.peek();
        let line = first.line;
        let start = self.start_of(first);
        let stmt = |kind| Stmt { kind, line, start };

        if self.at_keyword("if") {
            return Ok(vec![stmt(StmtKind::If(Box::new(
                self.parse_if_statement()?,
            )))]);
        }
        if self.at_keyword("for") {
            return Ok(vec![stmt(match self.parse_for_statement()? {
                ForLoop::Range(f) => StmtKind::ForRange(Box::new(f)),
                ForLoop::In(f) => StmtKind::ForIn(Box::new(f)),
            })]);
        }
        if self.at_keyword("while") {
            return Ok(vec![stmt(StmtKind::While(Box::new(
                self.parse_while_statement()?,
            )))]);
        }
        if self.is_once_statement() {
            return Ok(vec![stmt(StmtKind::Once(Box::new(
                self.parse_once_statement()?,
            )))]);
        }
        if self.at_keyword("break") || self.at_keyword("continue") {
            let keyword = self.advance();
            return Ok(vec![stmt(if keyword.value == "break" {
                StmtKind::Break
            } else {
                StmtKind::Continue
            })]);
        }
        if self.at_keyword("var") || self.at_keyword("varip") {
            let decl = StmtKind::VarDecl(self.parse_var_declaration()?);
            return self.continue_sequence(stmt(decl));
        }
        if self.is_tuple_destructuring() {
            let decl = StmtKind::Tuple(Box::new(self.parse_tuple_destructuring()?));
            return self.continue_sequence(stmt(decl));
        }
        if self.peek().kind == K::Identifier && self.is_typed_var_declaration() {
            let decl = StmtKind::VarDecl(self.parse_typed_var_declaration()?);
            return self.continue_sequence(stmt(decl));
        }

        // assignment, assignment, ..., expression
        let mut items: Vec<Stmt> = Vec::new();
        loop {
            // A declaration or tuple destructuring after a comma starts its own sequence.
            if !items.is_empty()
                && (self.at_keyword("var")
                    || self.at_keyword("varip")
                    || self.is_tuple_destructuring()
                    || (self.peek().kind == K::Identifier && self.is_typed_var_declaration()))
            {
                items.extend(self.parse_statement_or_sequence()?);
                break;
            }

            self.reject_reserved_assignment_target()?;
            let start_token = self.peek();
            let item_line = start_token.line;
            let item_start = self.start_of(start_token);
            let expr = self.parse_expression()?;

            if self.at(K::Operator) {
                let op = self.peek().value.as_ref();
                if let Some(assign) = AssignOp::from_token(op) {
                    self.advance();
                    self.skip_newlines(true);
                    let right = self.parse_expression()?;
                    let kind = self.assignment(assign, expr, right, start_token)?;
                    items.push(Stmt {
                        kind,
                        line: item_line,
                        start: item_start,
                    });

                    if self.at(K::Comma) {
                        self.advance();
                        self.skip_newlines(false);
                        continue;
                    }
                    break;
                }
                items.push(Stmt {
                    kind: StmtKind::Expr(expr),
                    line: item_line,
                    start: item_start,
                });
                break;
            }
            items.push(Stmt {
                kind: StmtKind::Expr(expr),
                line: item_line,
                start: item_start,
            });
            if self.at(K::Comma) {
                self.advance();
                self.skip_newlines(false);
                continue;
            }
            break;
        }
        Ok(items)
    }

    fn parse_if_statement(&mut self) -> R<IfStmt> {
        self.enter()?;
        let result = self.parse_if_statement_inner();
        self.depth -= 1;
        result
    }

    #[inline(never)]
    fn parse_if_statement_inner(&mut self) -> R<IfStmt> {
        let start = self.start_of(self.peek());
        self.expect_value(K::Keyword, "if")?;
        let test = self.parse_expression()?;
        self.skip_newlines(false);

        let then = self.parse_block()?;
        let mut otherwise = None;

        // `else` may follow after blank or comment-only lines.
        self.skip_newlines(false);
        if self.at_keyword("else") {
            self.advance();
            self.skip_newlines(false);
            otherwise = Some(Box::new(if self.at_keyword("if") {
                Else::If(self.parse_if_statement()?)
            } else {
                Else::Block(self.parse_block()?)
            }));
        }
        Ok(IfStmt {
            test,
            then,
            otherwise,
            start,
        })
    }

    /// `for i = a to b [by c]`, `for x in xs`, `for [i, x] in xs`
    #[inline(never)]
    fn parse_for_statement(&mut self) -> R<ForLoop> {
        self.expect_value(K::Keyword, "for")?;

        let target = if self.at(K::LBracket) {
            self.advance();
            let mut names = Vec::new();
            while !self.at(K::RBracket) {
                self.skip_newlines(false);
                let t = self.expect(K::Identifier)?;
                names.push(self.name(t, false));
                if self.at(K::Comma) {
                    self.advance();
                }
            }
            self.expect(K::RBracket)?;
            ForTarget::Tuple(names)
        } else {
            let t = self.expect_name()?;
            ForTarget::Name(self.name(t, false))
        };

        if self.at_keyword("in") {
            self.advance();
            let iterable = self.parse_expression()?;
            self.skip_newlines(false);
            let body = self.parse_block()?;
            return Ok(ForLoop::In(ForIn {
                target,
                iterable,
                body,
            }));
        }

        let var = match target {
            ForTarget::Name(name) => name,
            ForTarget::Tuple(_) => {
                let t = self.peek();
                return Err(SyntaxError::at(
                    "Range-based for loops don't support destructuring",
                    t.line,
                    t.column,
                    "",
                ));
            }
        };
        self.expect_value(K::Operator, "=")?;
        let from = self.parse_expression()?;
        self.expect_value(K::Keyword, "to")?;
        let to = self.parse_expression()?;
        let mut step = None;
        if self.at_keyword("by") {
            self.advance();
            step = Some(self.parse_expression()?);
        }
        self.skip_newlines(false);
        let body = self.parse_block()?;
        Ok(ForLoop::Range(ForRange {
            var,
            from,
            to,
            step,
            body,
        }))
    }

    #[inline(never)]
    fn parse_while_statement(&mut self) -> R<While> {
        self.expect_value(K::Keyword, "while")?;
        let test = self.parse_expression()?;
        self.skip_newlines(false);
        let body = self.parse_block()?;
        Ok(While { test, body })
    }

    /// An indented block (or, without INDENT, one statement).
    #[inline(never)]
    fn parse_block(&mut self) -> R<Vec<Stmt>> {
        if !self.at(K::Indent) {
            // A body line at 2 or 6 columns was joined onto the header.
            self.reject_dangling_wrapped_line()?;
            return Ok(self.parse_statement(true)?.into_iter().collect());
        }

        let block_indent = self.peek().indent;
        self.advance(); // INDENT

        let mut statements = Vec::new();
        while !self.at(K::Eof) {
            self.skip_newlines(false);
            if self.at(K::Dedent) {
                if self.peek().indent < block_indent {
                    break;
                }
                // A DEDENT back to this block (or deeper).
                self.advance();
                continue;
            }
            if self.at(K::Eof) {
                break;
            }
            if let Some(stmt) = self.parse_statement(true)? {
                statements.push(stmt);
            }
        }
        if self.at(K::Dedent) && self.peek().indent < block_indent {
            self.advance();
        }
        Ok(statements)
    }

    /// `[a, b] =` ahead (also `[int a, b] =` and `:=`, rejected later).
    fn is_tuple_destructuring(&self) -> bool {
        if !self.at(K::LBracket) {
            return false;
        }
        let mut i = 1;
        loop {
            while self.peek_at(i).kind == K::Newline {
                i += 1;
            }
            if self.peek_at(i).kind != K::Identifier {
                return false;
            }
            i += 1;
            if self.peek_at(i).kind == K::Identifier {
                i += 1;
            }
            while self.peek_at(i).kind == K::Newline {
                i += 1;
            }
            if self.peek_at(i).kind == K::RBracket {
                i += 1;
                break;
            } else if self.peek_at(i).kind == K::Comma {
                i += 1;
                continue;
            } else {
                return false;
            }
        }
        while self.peek_at(i).kind == K::Newline {
            i += 1;
        }
        let t = self.peek_at(i);
        t.kind == K::Operator && (t.value == "=" || t.value == ":=")
    }

    #[inline(never)]
    fn parse_tuple_destructuring(&mut self) -> R<TupleDecl> {
        let open = self.expect(K::LBracket)?;
        let open_at = self.start_of(open);
        let mut names = Vec::new();
        let mut declared: HashSet<String> = HashSet::new();

        while !self.at(K::RBracket) {
            self.skip_newlines(false);
            // No reserved-word check on tuple targets, as on TradingView.
            let name_token = self.expect(K::Identifier)?;
            if self.at(K::Identifier) {
                // `[int a, int b] = f()`
                let t = self.peek();
                let at = self.start_of(t);
                return Err(SyntaxError::at(
                    format!("Mismatched input \"{}\" expecting set \"]\"", t.value),
                    at.line,
                    at.column,
                    "",
                ));
            }
            let text: &str = &name_token.value;
            if text != "_" && !declared.insert(text.to_string()) {
                return Err(SyntaxError::at(
                    format!("\"{text}\" is already defined"),
                    open_at.line,
                    open_at.column,
                    "",
                ));
            }
            let renamed = self.variable_renamed(text);
            names.push(self.name(name_token, renamed));
            if self.at(K::Comma) {
                self.advance();
            }
        }

        self.expect(K::RBracket)?;
        self.skip_newlines(false);
        if self.at_operator(":=") {
            let at = self.start_of(self.peek());
            return Err(SyntaxError::at(
                "Mismatched input \":=\" expecting set \"=\"",
                at.line,
                at.column,
                "",
            ));
        }
        self.expect_value(K::Operator, "=")?;
        self.skip_newlines(true);
        let init = self.parse_expression()?;

        self.assert_not_tuple_literal(&init)?;
        if let Some(arity) = self.tuple_arity_of(&init) {
            if arity != names.len() {
                return Err(SyntaxError::at(
                    format!(
                        "Syntax error: The quantities of tuple elements on each side of the assignment operator do not match. The right side has {arity} but the left side has {}.",
                        names.len()
                    ),
                    open_at.line,
                    open_at.column,
                    "",
                ));
            }
        }
        Ok(TupleDecl {
            names,
            init,
            open: open_at,
        })
    }

    // ----- Expressions --------------------------------------------------

    fn parse_expression(&mut self) -> R<Expr> {
        self.enter()?;
        let result = self.parse_ternary();
        self.depth -= 1;
        result
    }

    fn parse_ternary(&mut self) -> R<Expr> {
        let expr = self.parse_binary(0)?;
        if self.at_operator("?") {
            self.advance();
            self.skip_newlines(true);
            let consequent = self.parse_expression()?;
            self.expect(K::Colon)?;
            self.skip_newlines(true);
            let alternate = self.parse_expression()?;
            // Only local blocks return tuples.
            for branch in [&consequent, &alternate] {
                let node = branch.pinets_node();
                if let ExprKind::Tuple(_) = node.kind {
                    return Err(SyntaxError::at(
                        "Ternary operations cannot return tuples. Convert the expression into an `if` or `switch` conditional structure to return a tuple.",
                        node.pos.line,
                        node.pos.column,
                        "",
                    ));
                }
            }
            let pos = expr.pos;
            return Ok(Expr {
                kind: ExprKind::Ternary {
                    test: Box::new(expr),
                    then: Box::new(consequent),
                    otherwise: Box::new(alternate),
                },
                pos,
                group_start: None,
            });
        }
        Ok(expr)
    }

    fn binary(op: BinaryOp, left: Expr, right: Expr) -> Expr {
        let pos = left.pos;
        Expr {
            kind: ExprKind::Binary {
                op,
                left: Box::new(left),
                right: Box::new(right),
            },
            pos,
            group_start: None,
        }
    }

    /// The binary operator at the cursor and its PineTS precedence level,
    /// loosest first: `or`, `and`, `== !=`, `< > <= >=`, `+ -`, `* / %`.
    fn binary_operator(&self) -> Option<(BinaryOp, u8)> {
        let t = self.peek();
        let value: &str = &t.value;
        match t.kind {
            K::Keyword => match value {
                "or" => Some((BinaryOp::Or, 0)),
                "and" => Some((BinaryOp::And, 1)),
                _ => None,
            },
            K::Operator => {
                let op = BinaryOp::from_token(value)?;
                let level = match op {
                    BinaryOp::Eq | BinaryOp::Ne => 2,
                    BinaryOp::Lt | BinaryOp::Gt | BinaryOp::Le | BinaryOp::Ge => 3,
                    BinaryOp::Add | BinaryOp::Sub => 4,
                    _ => 5,
                };
                Some((op, level))
            }
            _ => None,
        }
    }

    /// Binary operators at `min_level` or tighter. PineTS has one function
    /// per precedence level (parseLogicalOr ... parseMultiplicative), each a
    /// left-associative loop; precedence climbing builds the same trees and
    /// consumes the tokens in the same order with fewer stack frames per
    /// nesting level. After each operator, newlines and one INDENT are
    /// skipped, as PineTS does.
    fn parse_binary(&mut self, min_level: u8) -> R<Expr> {
        let entered = self.chain;
        let mut left = self.parse_unary()?;
        while let Some((op, level)) = self.binary_operator() {
            if level < min_level {
                break;
            }
            // Each operator nests the tree one level deeper.
            self.chain_step()?;
            self.advance();
            self.skip_newlines(true);
            let right = self.parse_binary(level + 1)?;
            left = Self::binary(op, left, right);
        }
        self.chain = entered;
        Ok(left)
    }

    fn parse_unary(&mut self) -> R<Expr> {
        if self.at(K::Operator) {
            let op = match self.peek().value.as_ref() {
                "+" => Some(UnaryOp::Plus),
                "-" => Some(UnaryOp::Neg),
                "!" => Some(UnaryOp::Bang),
                _ => None,
            };
            if let Some(op) = op {
                let op_token = self.advance();
                self.skip_newlines(false);
                self.enter()?;
                let operand = self.parse_unary()?;
                self.depth -= 1;
                return Ok(Expr {
                    kind: ExprKind::Unary {
                        op,
                        operand: Box::new(operand),
                    },
                    pos: self.start_of(op_token),
                    group_start: None,
                });
            }
        }

        if self.at_keyword("not") {
            let not = self.advance();
            self.skip_newlines(false);
            self.enter()?;
            let operand = self.parse_unary()?;
            self.depth -= 1;
            return Ok(Expr {
                kind: ExprKind::Unary {
                    op: UnaryOp::Not,
                    operand: Box::new(operand),
                },
                pos: self.start_of(not),
                group_start: None,
            });
        }

        self.parse_postfix()
    }

    fn parse_postfix(&mut self) -> R<Expr> {
        let mut expr = self.parse_primary()?;
        // Each postfix wraps `expr` one level deeper.
        let entered = self.chain;

        loop {
            // Generic type arguments: array.new<float>(...)
            if self.at_operator("<") {
                // Not a generic: a comparison.
                let Some(generic) = self.scan_generic() else {
                    break;
                };
                self.chain_step()?;
                if self.at(K::LParen) {
                    expr = self.parse_call_expression(expr, Some(generic))?;
                } else {
                    let pos = expr.pos;
                    expr = Expr {
                        kind: ExprKind::Generic {
                            target: Box::new(expr),
                            generic,
                        },
                        pos,
                        group_start: None,
                    };
                }
                continue;
            } else if self.at(K::LParen) {
                // A `(` opening a new line starts a new statement.
                if self.starts_new_line() {
                    break;
                }
                self.chain_step()?;
                expr = self.parse_call_expression(expr, None)?;
            } else if self.at(K::Dot) {
                let dot = self.peek();
                let dot = self.start_of(dot);
                self.advance();
                // Method chaining across lines.
                self.skip_newlines(false);
                // Keywords are valid property names (syminfo.type).
                let prop = self.peek();
                if prop.kind != K::Identifier && prop.kind != K::Keyword {
                    return Err(Self::property_error(prop));
                }
                self.advance();
                self.chain_step()?;
                let pos = expr.pos;
                expr = Expr {
                    kind: ExprKind::Member {
                        object: Box::new(expr),
                        property: prop.value.to_string(),
                        dot,
                    },
                    pos,
                    group_start: None,
                };
            } else if self.at(K::LBracket) {
                // A `[` opening a new line is a new statement (`[a, b] = f()`).
                if self.starts_new_line() {
                    break;
                }
                self.advance();
                self.skip_newlines(false);
                self.chain_step()?;
                let index = self.parse_expression()?;
                self.expect(K::RBracket)?;
                let pos = expr.pos;
                expr = Expr {
                    kind: ExprKind::Index {
                        object: Box::new(expr),
                        index: Box::new(index),
                    },
                    pos,
                    group_start: None,
                };
            } else {
                break;
            }
        }
        self.chain = entered;
        Ok(expr)
    }

    /// After `<`: the generic argument tokens up to the matching `>` (or
    /// the end of the file), or `None` with the position restored when a
    /// token other than a name, comma, dot or angle bracket comes first.
    #[inline(never)]
    fn scan_generic(&mut self) -> Option<GenericArgs> {
        let saved = self.pos;
        self.advance();
        let mut depth = 1;
        let mut tokens = Vec::new();
        while depth > 0 && !self.at(K::Eof) {
            let t = self.peek();
            if t.is_value(K::Operator, "<") {
                depth += 1;
                tokens.push(GenericToken::Open);
            } else if t.is_value(K::Operator, ">") {
                depth -= 1;
                if depth > 0 {
                    tokens.push(GenericToken::Close);
                }
            } else if t.kind == K::Identifier {
                tokens.push(GenericToken::Name(t.value.to_string()));
            } else if t.kind == K::Comma {
                tokens.push(GenericToken::Comma);
            } else if t.kind == K::Dot {
                tokens.push(GenericToken::Dot);
            } else {
                self.pos = saved;
                return None;
            }
            self.advance();
        }
        Some(GenericArgs { tokens })
    }

    #[cold]
    #[inline(never)]
    fn property_error(prop: &Token) -> SyntaxError {
        SyntaxError::at(
            format!("Expected property name but got {}", prop.kind.name()),
            prop.line,
            prop.column,
            "",
        )
    }

    #[inline(never)]
    fn parse_call_expression(&mut self, callee: Expr, generic: Option<GenericArgs>) -> R<Expr> {
        let callee_token = self.tok(self.pos.saturating_sub(1));
        self.expect(K::LParen)?;
        let mut args: Vec<Arg> = Vec::new();
        let mut positional = 0usize;

        // Only request.*() expression and input.*() options arguments take a tuple.
        let callee_name = pinets_callee_name(&callee, generic.as_ref());
        let accepts_tuple = callee_name
            .as_deref()
            .is_some_and(|n| n == "input" || n.starts_with("request.") || n.starts_with("input."));
        let user_params: Option<Option<Vec<String>>> = callee_name
            .as_ref()
            .and_then(|n| self.function_param_names.get(n).cloned());
        let user_params: Option<Vec<String>> = user_params.flatten();

        let reject_tuple_arg = |this: &Self,
                                value: &Expr,
                                token: &Token,
                                param: Option<&str>|
         -> R<()> {
            if !matches!(value.pinets_node().kind, ExprKind::Tuple(_)) || accepts_tuple {
                return Ok(());
            }
            if let Some(param) = param {
                let at = this.start_of(callee_token);
                return Err(SyntaxError::at(
                    format!(
                        "The \"{param}\" parameter of the \"{}()\" function cannot accept a tuple as an argument. Pass a single argument to this parameter.",
                        callee_name.as_deref().unwrap_or("function")
                    ),
                    at.line,
                    at.column,
                    "",
                ));
            }
            let at = this.start_of(token);
            Err(SyntaxError::at(
                format!(
                    "Cannot call \"{}\" with a tuple argument. Only the expression parameter of request.*() functions and the options parameter of input.*() functions accept tuples.",
                    callee_name.as_deref().unwrap_or("function")
                ),
                at.line,
                at.column,
                "",
            ))
        };

        while !self.at(K::RParen) {
            self.skip_newlines(false);
            if self.at(K::RParen) {
                break;
            }
            let arg_token = self.peek();

            // name = value (the name may be a keyword: type = ...)
            if (self.peek().kind == K::Identifier || self.peek().kind == K::Keyword)
                && self.peek_at(1).is_value(K::Operator, "=")
            {
                let name_token = self.advance();
                self.advance(); // =
                self.skip_newlines(false);
                let value_token = self.peek();
                let value = self.parse_expression()?;
                let param = user_params.as_ref().map(|_| name_token.value.as_ref());
                reject_tuple_arg(self, &value, value_token, param)?;
                args.push(Arg {
                    name: Some(self.name(name_token, false)),
                    value,
                    start: self.start_of(value_token),
                });
            } else {
                let value = self.parse_expression()?;
                let param = user_params
                    .as_ref()
                    .and_then(|p| p.get(positional))
                    .map(String::as_str);
                reject_tuple_arg(self, &value, arg_token, param)?;
                args.push(Arg {
                    name: None,
                    value,
                    start: self.start_of(arg_token),
                });
                positional += 1;
            }

            if self.at(K::Comma) {
                self.advance();
            }
            self.skip_newlines(false);
        }

        self.expect(K::RParen)?;
        let pos = callee.pos;
        Ok(Expr {
            kind: ExprKind::Call {
                callee: Box::new(callee),
                generic,
                args,
            },
            pos,
            group_start: None,
        })
    }

    fn parse_primary(&mut self) -> R<Expr> {
        let token = self.peek();

        if token.kind == K::Number {
            self.advance();
            let raw = token.raw.clone().unwrap_or_default();
            let pos = Pos {
                line: token.line,
                column: token.column - js_len(&raw),
                file: self.file,
            };
            return Ok(Expr {
                kind: ExprKind::Number {
                    value: token.number,
                    raw,
                },
                pos,
                group_start: None,
            });
        }

        if token.kind == K::String {
            self.advance();
            if let Some(spelling) = &token.color_spelling {
                let pos = Pos {
                    line: token.line,
                    column: token.quote_column.unwrap_or(token.start_column),
                    file: self.file,
                };
                return Ok(Expr {
                    kind: ExprKind::Color {
                        value: token.value.to_string(),
                        spelling: spelling.clone(),
                    },
                    pos,
                    group_start: None,
                });
            }
            let (pos, multiline) = match token.quote_column {
                Some(column) => (
                    Pos {
                        line: token.line,
                        column,
                        file: self.file,
                    },
                    false,
                ),
                None => (
                    Pos {
                        line: token.start_line,
                        column: token.start_column,
                        file: self.file,
                    },
                    true,
                ),
            };
            return Ok(Expr {
                kind: ExprKind::String {
                    value: token.value.to_string(),
                    multiline,
                },
                pos,
                group_start: None,
            });
        }

        if token.kind == K::Boolean {
            self.advance();
            return Ok(Expr {
                kind: ExprKind::Bool(token.value == "true"),
                pos: self.start_of(token),
                group_start: None,
            });
        }

        // Identifiers (contextual keywords used as values arrive as identifiers).
        if token.kind == K::Identifier {
            self.advance();
            let name: &str = &token.value;
            let next = self.peek();
            let renamed = if self.function_names.contains(name)
                && next.kind != K::LParen
                && !self.is_current_function_param(name)
                // `position.top_right` after a user function `position(x)`
                && !(next.kind == K::Dot && NAMESPACE_COLLISION_NAMES.contains(&name))
                // `level.new()` after `type level` and `level(x) => ...`
                && !(next.kind == K::Dot && self.type_names.contains(name))
            {
                true
            } else {
                self.type_variable_names.contains(name)
                    && !self.is_current_function_param(name)
                    && !self.is_type_member_access()
            };
            return Ok(Expr {
                kind: ExprKind::Ident {
                    name: name.to_string(),
                    pinets_var: renamed,
                },
                pos: self.start_of(token),
                group_start: None,
            });
        }

        if token.kind == K::LBracket {
            return self.parse_array_literal();
        }

        if token.kind == K::LParen {
            let start = self.start_of(token);
            self.advance();
            self.skip_newlines(false);
            let mut expr = self.parse_expression()?;
            self.skip_newlines(false);
            self.expect(K::RParen)?;
            // PineTS has no node for the generic arguments: the group
            // belongs to the node inside them.
            expr.pinets_node_mut().group_start = Some(start);
            return Ok(expr);
        }

        if token.is_value(K::Keyword, "if") {
            return self.parse_if_expression();
        }

        if token.is_value(K::Keyword, "switch") {
            return self.parse_switch_expression();
        }

        // Loops used as values.
        if token.is_value(K::Keyword, "for") {
            let pos = self.start_of(token);
            let kind = match self.parse_for_statement()? {
                ForLoop::Range(f) => ExprKind::ForRange(Box::new(f)),
                ForLoop::In(f) => ExprKind::ForIn(Box::new(f)),
            };
            return Ok(Expr {
                kind,
                pos,
                group_start: None,
            });
        }

        if token.is_value(K::Keyword, "while") {
            let pos = self.start_of(token);
            let w = self.parse_while_statement()?;
            return Ok(Expr {
                kind: ExprKind::While(Box::new(w)),
                pos,
                group_start: None,
            });
        }

        Err(self.unexpected(self.pos))
    }

    #[inline(never)]
    fn parse_array_literal(&mut self) -> R<Expr> {
        let open = self.expect(K::LBracket)?;
        let mut elements = Vec::new();
        while !self.at(K::RBracket) {
            self.skip_newlines(false);
            if self.at(K::RBracket) {
                break;
            }
            elements.push(self.parse_expression()?);
            if self.at(K::Comma) {
                self.advance();
            }
            self.skip_newlines(false);
        }
        self.expect(K::RBracket)?;
        Ok(Expr {
            kind: ExprKind::Tuple(elements),
            pos: self.start_of(open),
            group_start: None,
        })
    }

    /// Statements up to the DEDENT closing an if-expression branch or a
    /// switch arm block; the DEDENT (or EOF) is consumed.
    #[inline(never)]
    fn parse_value_block(&mut self) -> R<Vec<Stmt>> {
        let mut statements = Vec::new();
        while !self.at(K::Dedent) && !self.at(K::Eof) {
            self.skip_newlines(false);
            if self.at(K::Dedent) {
                break;
            }
            if let Some(stmt) = self.parse_statement(true)? {
                statements.push(stmt);
            }
        }
        self.advance(); // DEDENT
        Ok(statements)
    }

    fn parse_if_expression(&mut self) -> R<Expr> {
        self.enter()?;
        let result = self.parse_if_expression_inner();
        self.depth -= 1;
        result
    }

    #[inline(never)]
    fn parse_if_expression_inner(&mut self) -> R<Expr> {
        let start = self.start_of(self.peek());
        self.expect_value(K::Keyword, "if")?;
        let test = self.parse_expression()?;
        self.skip_newlines(false);

        self.expect(K::Indent)?;
        let then = self.parse_value_block()?;

        let mut otherwise = None;
        if self.at_keyword("else") {
            self.advance();
            self.skip_newlines(false);
            if self.at_keyword("if") {
                otherwise = Some(ElseExpr::If(self.parse_if_expression()?));
            } else {
                self.expect(K::Indent)?;
                otherwise = Some(ElseExpr::Block(self.parse_value_block()?));
            }
        }
        Ok(Expr {
            kind: ExprKind::If(Box::new(IfExpr {
                test,
                then,
                otherwise,
            })),
            pos: start,
            group_start: None,
        })
    }

    #[inline(never)]
    fn parse_switch_expression(&mut self) -> R<Expr> {
        let start = self.start_of(self.peek());
        self.expect_value(K::Keyword, "switch")?;

        // `switch` without a discriminant: NEWLINE or INDENT follows.
        let mut discriminant = None;
        if !self.at(K::Newline) && !self.at(K::Indent) {
            discriminant = Some(self.parse_expression()?);
        }

        self.skip_newlines(false);
        self.expect(K::Indent)?;

        let mut cases = Vec::new();
        while !self.at(K::Dedent) && !self.at(K::Eof) {
            self.skip_newlines(false);
            if self.at(K::Dedent) {
                break;
            }

            let mut test = None;
            if !self.at_operator("=>") {
                test = Some(self.parse_expression()?);
            }
            self.expect_value(K::Operator, "=>")?;
            self.skip_newlines(false);

            let (body, block) = if self.at(K::Indent) {
                self.advance();
                (self.parse_value_block()?, true)
            } else {
                // One statement on the arm's line (an expression or `x := v`).
                (self.parse_statement(true)?.into_iter().collect(), false)
            };
            cases.push(SwitchCase { test, body, block });
            self.skip_newlines(false);
        }

        self.advance(); // DEDENT
        Ok(Expr {
            kind: ExprKind::Switch(Box::new(SwitchExpr {
                discriminant,
                cases,
            })),
            pos: start,
            group_start: None,
        })
    }
}

fn js_len(text: &str) -> i32 {
    crate::js::utf16_len(text) as i32
}
