// SPDX-License-Identifier: AGPL-3.0-only
//
// The syntax tree of the Rust port of the PineTS 0.13.1 parser
// (Copyright (C) 2026 LuxAlgo). PineTS builds JavaScript-shaped nodes and
// lowers several constructs while parsing (range loops, `once`, implicit
// returns, if-expressions); this tree keeps the Pine constructs as written
// and every distinction PineTS makes, plus the positions PineTS and this
// site's engine record for diagnostics.
//
// Positions: `Pos` columns count UTF-16 code units from 1. Where PineTS
// records a position it is reproduced exactly, including its quirks (it
// derives a token's start from `String(value).length`, which for numbers
// and escaped strings is not always the source width).

/// A `line:column` position.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Hash)]
pub struct Pos {
    pub line: u32,
    pub column: i32,
    /// The text it is in: 0 the script, then the libraries it imports. The
    /// messages do not name it.
    pub file: u16,
}

impl Pos {
    /// A position in the script itself.
    pub fn new(line: u32, column: i32) -> Pos {
        Pos {
            line,
            column,
            file: 0,
        }
    }
}

impl std::fmt::Display for Pos {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}:{}", self.line, self.column)
    }
}

/// A parsed script.
#[derive(Debug, Clone, PartialEq)]
pub struct Program {
    pub body: Vec<Stmt>,
    /// Every `//` comment (PineTS keeps none in its tree; annotations such as
    /// `//@version=6` or `//@description` are read from here).
    pub comments: Vec<Comment>,
}

/// A `//` comment: its text after `//`, trimmed, and where `//` starts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Comment {
    pub text: String,
    pub line: u32,
    pub column: i32,
}

/// A statement.
#[derive(Debug, Clone, PartialEq)]
pub struct Stmt {
    pub kind: StmtKind,
    /// Line of the statement's first token (PineTS `_line`).
    pub line: u32,
    /// Start of the statement's first token as PineTS computes it (the
    /// site's `_stockStart`).
    ///
    /// PineTS records `_line`/`_stockStart` on statements of the global
    /// scope, of local blocks (if/for/while/once bodies, if-expression
    /// branches, switch arms) and of comma sequences, but not on the direct
    /// statements of a function body (except `_line` on an `if`); the
    /// position is kept here for all of them.
    pub start: Pos,
}

#[derive(Debug, Clone, PartialEq)]
pub enum StmtKind {
    /// An expression evaluated for its value or effect.
    Expr(Expr),
    /// `target := value`, compound assignments, and `target = value` when the
    /// target is not a plain name (`a.b = 1`).
    Assign(Box<Assign>),
    /// `x = v`, `float x = v`, `var x = v`, `varip int x = v`, ...
    VarDecl(VarDecl),
    /// `[a, b] = f()`
    Tuple(Box<TupleDecl>),
    /// Function or method declaration.
    Function(Box<FunctionDecl>),
    /// `type Name` with its fields.
    Type(Box<TypeDef>),
    /// `enum Name` with its members.
    Enum(Box<EnumDef>),
    /// `import user/library/version [as alias]`
    Import(Box<Import>),
    If(Box<IfStmt>),
    /// `for i = from to to [by step]`
    ForRange(Box<ForRange>),
    /// `for x in xs`, `for [i, x] in xs`
    ForIn(Box<ForIn>),
    While(Box<While>),
    Break,
    Continue,
    /// `once [condition]` followed by a block (Pine v6).
    Once(Box<Once>),
    /// Statements separated by commas on one logical line (`a = 1, b = 2`)
    /// inside a global or local block. Not a scope. (In a function body
    /// PineTS flattens such sequences into the body.)
    Sequence(Vec<Stmt>),
}

/// How a variable is declared.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeclMode {
    /// `x = v`, `float x = v`
    Plain,
    /// `var x = v`
    Var,
    /// `varip x = v`
    Varip,
}

impl DeclMode {
    /// PineTS's `VariableDeclaration.kind`.
    pub fn pinets_kind(self) -> &'static str {
        match self {
            DeclMode::Plain => "let",
            DeclMode::Var => "var",
            DeclMode::Varip => "varip",
        }
    }
}

/// A declared name.
#[derive(Debug, Clone, PartialEq)]
pub struct Name {
    pub text: String,
    /// Start of the name's token.
    pub pos: Pos,
    /// Start of the outermost `(` around the name (`(x) = 1`).
    pub group_start: Option<Pos>,
    /// PineTS appends `_var` to this name in its JavaScript because a user
    /// function or a user type shares it.
    pub pinets_var: bool,
}

impl Name {
    /// The name as PineTS spells it (`x` or `x_var`).
    pub fn pinets_name(&self) -> String {
        if self.pinets_var {
            format!("{}_var", self.text)
        } else {
            self.text.clone()
        }
    }
}

/// One or more declarations sharing a statement: `int a = 1, b = 2`,
/// `var x = 0, var y = 1`.
#[derive(Debug, Clone, PartialEq)]
pub struct VarDecl {
    /// Mode of the first declarator (PineTS keeps only that one).
    pub mode: DeclMode,
    pub declarators: Vec<Declarator>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Declarator {
    pub mode: DeclMode,
    pub name: Name,
    /// Declared type as PineTS spells it. In `var`/`varip` declarations:
    /// `float`, `float[]`, `chart.point[]`, `array<float>`,
    /// `map<string,float>` (qualifiers dropped); in plain typed declarations:
    /// `float`, `series float`, `const int`, `float[]`, `array<float>`.
    pub ty: Option<String>,
    pub init: Expr,
}

/// `[a, b] = init`
#[derive(Debug, Clone, PartialEq)]
pub struct TupleDecl {
    /// Targets; `_` discards an element.
    pub names: Vec<Name>,
    pub init: Expr,
    /// Start of the `[`.
    pub open: Pos,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssignOp {
    /// `=` on a target that is not a plain name.
    Eq,
    /// `:=`
    Reassign,
    Add,
    Sub,
    Mul,
    Div,
    Mod,
}

impl AssignOp {
    pub fn from_token(op: &str) -> Option<AssignOp> {
        Some(match op {
            "=" => AssignOp::Eq,
            ":=" => AssignOp::Reassign,
            "+=" => AssignOp::Add,
            "-=" => AssignOp::Sub,
            "*=" => AssignOp::Mul,
            "/=" => AssignOp::Div,
            "%=" => AssignOp::Mod,
            _ => return None,
        })
    }

    /// The source spelling.
    pub fn as_str(self) -> &'static str {
        match self {
            AssignOp::Eq => "=",
            AssignOp::Reassign => ":=",
            AssignOp::Add => "+=",
            AssignOp::Sub => "-=",
            AssignOp::Mul => "*=",
            AssignOp::Div => "/=",
            AssignOp::Mod => "%=",
        }
    }

    /// PineTS's `AssignmentExpression.operator` (`:=` becomes `=`).
    pub fn pinets_operator(self) -> &'static str {
        match self {
            AssignOp::Reassign => "=",
            other => other.as_str(),
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct Assign {
    pub op: AssignOp,
    pub target: Expr,
    pub value: Expr,
}

/// A function (`f(a, b = 1) => ...`) or method (`method m(T this) => ...`).
#[derive(Debug, Clone, PartialEq)]
pub struct FunctionDecl {
    pub name: Name,
    pub method: bool,
    pub return_type: Option<String>,
    pub params: Vec<Param>,
    /// The body; a single-line body (`f(x) => a = x, a * 2`) is flattened
    /// into statements like a block body.
    pub body: Vec<Stmt>,
    /// The body is an indented block.
    pub block: bool,
    pub exported: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Param {
    pub name: Name,
    /// Type with qualifiers as PineTS spells it: `float`, `series float`,
    /// `array<float>`, `chart.point`, `simple array<int>`.
    pub ty: Option<String>,
    pub default: Option<Expr>,
    /// Start of the parameter's first token.
    pub start: Pos,
}

/// `type Name` (v6) or `type Name =>` (v5) and its fields.
#[derive(Debug, Clone, PartialEq)]
pub struct TypeDef {
    pub name: Name,
    /// Written with the v5 `=>`.
    pub arrow: bool,
    pub fields: Vec<Field>,
    pub exported: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Field {
    pub name: Name,
    /// Declared type (`float`, `array<float>`, `chart.point`); `None` for
    /// `name = default`, whose type is inferred from the default.
    pub ty: Option<String>,
    pub default: Option<Expr>,
    pub varip: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EnumDef {
    pub name: Name,
    pub members: Vec<EnumMember>,
    pub exported: bool,
}

#[derive(Debug, Clone, PartialEq)]
pub struct EnumMember {
    pub name: Name,
    /// `member = "title"`
    pub title: Option<String>,
}

/// `import user/library/version [as alias]`
#[derive(Debug, Clone, PartialEq)]
pub struct Import {
    /// `user/library/version`
    pub path: String,
    pub user: String,
    pub library: String,
    pub version: u64,
    /// Namespace the script uses: the `as` alias, else the library name.
    pub alias: String,
}

/// `if test` block, with `else if` chains and `else` blocks.
#[derive(Debug, Clone, PartialEq)]
pub struct IfStmt {
    pub test: Expr,
    pub then: Vec<Stmt>,
    pub otherwise: Option<Box<Else>>,
    /// Start of the `if` keyword.
    pub start: Pos,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Else {
    If(IfStmt),
    Block(Vec<Stmt>),
}

/// `for var = from to to [by step]`
#[derive(Debug, Clone, PartialEq)]
pub struct ForRange {
    pub var: Name,
    pub from: Expr,
    pub to: Expr,
    pub step: Option<Expr>,
    pub body: Vec<Stmt>,
}

/// `for x in xs`, `for [i, x] in xs`
#[derive(Debug, Clone, PartialEq)]
pub struct ForIn {
    pub target: ForTarget,
    pub iterable: Expr,
    pub body: Vec<Stmt>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ForTarget {
    Name(Name),
    /// `[i, x]` (PineTS accepts any number of names)
    Tuple(Vec<Name>),
}

#[derive(Debug, Clone, PartialEq)]
pub struct While {
    pub test: Expr,
    pub body: Vec<Stmt>,
}

/// `once [test]` block
#[derive(Debug, Clone, PartialEq)]
pub struct Once {
    pub test: Option<Expr>,
    pub body: Vec<Stmt>,
}

/// An expression.
#[derive(Debug, Clone, PartialEq)]
pub struct Expr {
    pub kind: ExprKind,
    /// Start of the expression. For names, literals, unary `+ - !`, tuple
    /// literals, `if`/`switch` expressions this is the position PineTS
    /// records (`_pos` / `_stockStart`).
    pub pos: Pos,
    /// Start of the outermost `(` around the expression (the site's
    /// `_stockGroupStart`).
    pub group_start: Option<Pos>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ExprKind {
    Number {
        value: f64,
        raw: String,
    },
    String {
        value: String,
        /// Triple-quoted (PineTS records no position on these).
        multiline: bool,
    },
    Bool(bool),
    /// `#RRGGBB` / `#RRGGBBAA`.
    Color {
        /// The value the engine holds: `spelling`, normalized to upper-case
        /// `#RRGGBBAA` when the script declares `//@version=6`.
        value: String,
        spelling: String,
    },
    /// A name (`na` is a name too).
    Ident {
        name: String,
        /// PineTS appends `_var` to it (see [`Name::pinets_var`]).
        pinets_var: bool,
    },
    Unary {
        op: UnaryOp,
        operand: Box<Expr>,
    },
    Binary {
        op: BinaryOp,
        left: Box<Expr>,
        right: Box<Expr>,
    },
    /// `test ? then : otherwise`
    Ternary {
        test: Box<Expr>,
        then: Box<Expr>,
        otherwise: Box<Expr>,
    },
    /// `object.property` (the property may be a keyword: `syminfo.type`).
    Member {
        object: Box<Expr>,
        property: String,
        /// Where the `.` is (the site's `_stockDot`).
        dot: Pos,
    },
    /// `object[index]`: history reference or index.
    Index {
        object: Box<Expr>,
        index: Box<Expr>,
    },
    /// `callee<generic>(args)`
    Call {
        callee: Box<Expr>,
        generic: Option<GenericArgs>,
        args: Vec<Arg>,
    },
    /// `target<...>` not followed by `(`. PineTS skips the type arguments
    /// (`a < b, c > d` inside a call reads this way too).
    Generic {
        target: Box<Expr>,
        generic: GenericArgs,
    },
    /// `[a, b]`
    Tuple(Vec<Expr>),
    If(Box<IfExpr>),
    Switch(Box<SwitchExpr>),
    /// A loop used as a value.
    ForRange(Box<ForRange>),
    ForIn(Box<ForIn>),
    While(Box<While>),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UnaryOp {
    /// `-`
    Neg,
    /// `+`
    Plus,
    /// `!`
    Bang,
    /// `not`
    Not,
}

impl UnaryOp {
    /// PineTS's operator (`not` becomes `!`).
    pub fn pinets_operator(self) -> &'static str {
        match self {
            UnaryOp::Neg => "-",
            UnaryOp::Plus => "+",
            UnaryOp::Bang | UnaryOp::Not => "!",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BinaryOp {
    Add,
    Sub,
    Mul,
    Div,
    Mod,
    Lt,
    Gt,
    Le,
    Ge,
    Eq,
    Ne,
    And,
    Or,
}

impl BinaryOp {
    pub fn from_token(op: &str) -> Option<BinaryOp> {
        Some(match op {
            "+" => BinaryOp::Add,
            "-" => BinaryOp::Sub,
            "*" => BinaryOp::Mul,
            "/" => BinaryOp::Div,
            "%" => BinaryOp::Mod,
            "<" => BinaryOp::Lt,
            ">" => BinaryOp::Gt,
            "<=" => BinaryOp::Le,
            ">=" => BinaryOp::Ge,
            "==" => BinaryOp::Eq,
            "!=" => BinaryOp::Ne,
            _ => return None,
        })
    }

    /// PineTS's operator (`and` is `&&`, `or` is `||`).
    pub fn pinets_operator(self) -> &'static str {
        match self {
            BinaryOp::Add => "+",
            BinaryOp::Sub => "-",
            BinaryOp::Mul => "*",
            BinaryOp::Div => "/",
            BinaryOp::Mod => "%",
            BinaryOp::Lt => "<",
            BinaryOp::Gt => ">",
            BinaryOp::Le => "<=",
            BinaryOp::Ge => ">=",
            BinaryOp::Eq => "==",
            BinaryOp::Ne => "!=",
            BinaryOp::And => "&&",
            BinaryOp::Or => "||",
        }
    }
}

/// A call argument, positional or named.
#[derive(Debug, Clone, PartialEq)]
pub struct Arg {
    /// `name = value`; its position is the start of the name.
    pub name: Option<Name>,
    pub value: Expr,
    /// Start of the value's first token as PineTS computes it (the site's
    /// `_stockArgumentStart`).
    pub start: Pos,
}

/// The tokens between `<` and the matching `>` of a generic call
/// (`array.new<float>`, `map.new<string, chart.point>`), as PineTS scans
/// them: names, commas, dots and nested angle brackets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GenericArgs {
    pub tokens: Vec<GenericToken>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum GenericToken {
    Name(String),
    Comma,
    Dot,
    Open,
    Close,
}

impl GenericArgs {
    /// The type arguments, each spelled without spaces: `["string",
    /// "array<float>"]`.
    pub fn types(&self) -> Vec<String> {
        let mut out = vec![String::new()];
        let mut depth = 0;
        for token in &self.tokens {
            let last = out.last_mut().unwrap();
            match token {
                GenericToken::Name(name) => last.push_str(name),
                GenericToken::Dot => last.push('.'),
                GenericToken::Open => {
                    depth += 1;
                    last.push('<');
                }
                GenericToken::Close => {
                    depth -= 1;
                    last.push('>');
                }
                GenericToken::Comma if depth == 0 => out.push(String::new()),
                GenericToken::Comma => last.push(','),
            }
        }
        out
    }

    /// PineTS's first top-level type name (`float` in `array.new<float>`).
    pub fn first_name(&self) -> Option<&str> {
        let mut depth = 0;
        for token in &self.tokens {
            match token {
                GenericToken::Open => depth += 1,
                GenericToken::Close => depth -= 1,
                GenericToken::Name(name) if depth == 0 => return Some(name),
                _ => {}
            }
        }
        None
    }

    /// PineTS's `topLevelTypes`: the top-level names, commas and dots joined.
    pub fn top_level(&self) -> String {
        let mut out = String::new();
        let mut depth = 0;
        for token in &self.tokens {
            match token {
                GenericToken::Open => depth += 1,
                GenericToken::Close => depth -= 1,
                GenericToken::Name(name) if depth == 0 => out.push_str(name),
                GenericToken::Comma if depth == 0 => out.push(','),
                GenericToken::Dot if depth == 0 => out.push('.'),
                _ => {}
            }
        }
        out
    }
}

/// `if test` used as a value.
#[derive(Debug, Clone, PartialEq)]
pub struct IfExpr {
    pub test: Expr,
    pub then: Vec<Stmt>,
    pub otherwise: Option<ElseExpr>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum ElseExpr {
    /// `else if ...`: an [`ExprKind::If`] expression.
    If(Expr),
    Block(Vec<Stmt>),
}

/// `switch [discriminant]` with `test => ...` arms (`=> ...` is the default).
#[derive(Debug, Clone, PartialEq)]
pub struct SwitchExpr {
    pub discriminant: Option<Expr>,
    pub cases: Vec<SwitchCase>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct SwitchCase {
    pub test: Option<Expr>,
    pub body: Vec<Stmt>,
    /// The arm's body is an indented block (otherwise one statement on the
    /// arm's line).
    pub block: bool,
}

/// Known element types with a dedicated `array.new_<type>` / `matrix.new_<type>`.
pub const PINETS_KNOWN_GENERIC_TYPES: &[&str] = &[
    "float", "int", "string", "bool", "color", "line", "label", "box", "linefill", "table",
];

impl Expr {
    /// The expression PineTS sees: generic arguments not followed by a call
    /// leave no node in PineTS.
    pub fn pinets_node(&self) -> &Expr {
        let mut e = self;
        while let ExprKind::Generic { target, .. } = &e.kind {
            e = target;
        }
        e
    }

    /// Mutable [`Expr::pinets_node`].
    pub fn pinets_node_mut(&mut self) -> &mut Expr {
        match self.kind {
            ExprKind::Generic { .. } => match &mut self.kind {
                ExprKind::Generic { target, .. } => target.pinets_node_mut(),
                _ => unreachable!(),
            },
            _ => self,
        }
    }

    /// PineTS's name for an identifier (`x` or `x_var`).
    pub fn pinets_ident(&self) -> Option<String> {
        match &self.pinets_node().kind {
            ExprKind::Ident { name, pinets_var } => Some(if *pinets_var {
                format!("{name}_var")
            } else {
                name.clone()
            }),
            _ => None,
        }
    }
}

/// The property PineTS leaves on `object.new` after generic arguments:
/// `array.new<float>` and `matrix.new<int>` become `new_float` / `new_int`.
pub fn pinets_generic_property(
    object: &Expr,
    property: &str,
    generic: &GenericArgs,
) -> Option<String> {
    if property != "new" {
        return None;
    }
    let object = object.pinets_ident()?;
    if object != "array" && object != "matrix" {
        return None;
    }
    let first = generic.first_name()?;
    PINETS_KNOWN_GENERIC_TYPES
        .contains(&first)
        .then(|| format!("new_{first}"))
}

/// The dotted name PineTS gives a callee (`ta.sma`, `array.new_float`),
/// `None` unless it is built from names only. `generic` is the generic
/// argument list between the callee and the call's `(`.
pub fn pinets_callee_name(callee: &Expr, generic: Option<&GenericArgs>) -> Option<String> {
    // Generic argument lists around the node, innermost first: PineTS
    // rewrites the member's property at each one in turn.
    let mut layers: Vec<&GenericArgs> = generic.into_iter().collect();
    let mut node = callee;
    while let ExprKind::Generic { target, generic } = &node.kind {
        layers.push(generic);
        node = target;
    }
    layers.reverse();
    match &node.kind {
        ExprKind::Ident { .. } => node.pinets_ident(),
        ExprKind::Member {
            object, property, ..
        } => {
            let mut property = property.clone();
            for g in layers {
                if let Some(p) = pinets_generic_property(object, &property, g) {
                    property = p;
                }
            }
            Some(format!(
                "{}.{}",
                pinets_callee_name(object, None)?,
                property
            ))
        }
        _ => None,
    }
}
