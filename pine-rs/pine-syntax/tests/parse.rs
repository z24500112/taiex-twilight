// SPDX-License-Identifier: AGPL-3.0-only
//
// Tests of the Pine syntax tree for each construct, and of the errors.
// The expected messages and positions are those of the JavaScript engine's
// parser (pine-rs/tools/parse-compare.mjs --fixtures checks the fixtures in
// tests/syntax against it).

use pine_syntax::ast::*;
use pine_syntax::parse;

fn program(source: &str) -> Program {
    parse(source).unwrap_or_else(|e| panic!("{}", e.text))
}

/// The statements of `//@version=6` + `body`.
fn body(source: &str) -> Vec<Stmt> {
    program(&format!("//@version=6\n{source}")).body
}

fn only(source: &str) -> StmtKind {
    let mut stmts = body(source);
    assert_eq!(stmts.len(), 1, "{stmts:#?}");
    stmts.remove(0).kind
}

fn expr_of(source: &str) -> Expr {
    match only(source) {
        StmtKind::Expr(e) => e,
        StmtKind::VarDecl(mut d) => d.declarators.remove(0).init,
        other => panic!("{other:?}"),
    }
}

fn ident(e: &Expr) -> &str {
    match &e.kind {
        ExprKind::Ident { name, .. } => name,
        other => panic!("{other:?}"),
    }
}

fn error(source: &str) -> pine_syntax::SyntaxError {
    match parse(source) {
        Ok(p) => panic!("parsed: {p:#?}"),
        Err(e) => e,
    }
}

#[test]
fn declarations() {
    let StmtKind::VarDecl(d) = only("x = close") else {
        panic!()
    };
    assert_eq!(d.mode, DeclMode::Plain);
    assert_eq!(d.declarators[0].name.text, "x");
    assert_eq!(d.declarators[0].name.pos, Pos { line: 2, column: 1 });
    assert_eq!(d.declarators[0].ty, None);

    let StmtKind::VarDecl(d) = only("var float level = na") else {
        panic!()
    };
    assert_eq!(d.mode, DeclMode::Var);
    assert_eq!(d.declarators[0].ty.as_deref(), Some("float"));
    assert!(matches!(&d.declarators[0].init.kind, ExprKind::Ident { name, .. } if name == "na"));

    let StmtKind::VarDecl(d) = only("varip int ticks = 0") else {
        panic!()
    };
    assert_eq!(d.mode, DeclMode::Varip);

    let StmtKind::VarDecl(d) = only("var label lb = na, var line ln = na") else {
        panic!()
    };
    assert_eq!(d.declarators.len(), 2);
    assert_eq!(d.declarators[1].ty.as_deref(), Some("line"));

    let StmtKind::VarDecl(d) = only("series float a = close, b = open") else {
        panic!()
    };
    assert_eq!(d.mode, DeclMode::Plain);
    assert_eq!(d.declarators.len(), 2);
    assert_eq!(d.declarators[1].ty.as_deref(), Some("series float"));

    let StmtKind::VarDecl(d) = only("const int K = 3") else {
        panic!()
    };
    assert_eq!(d.declarators[0].ty.as_deref(), Some("const int"));
}

#[test]
fn declared_types() {
    let ty = |source: &str| match only(source) {
        StmtKind::VarDecl(d) => d.declarators[0].ty.clone().unwrap(),
        other => panic!("{other:?}"),
    };
    assert_eq!(ty("array<float> a = na"), "array<float>");
    assert_eq!(ty("map<string, int> m = na"), "map<string,int>");
    assert_eq!(
        ty("var map<string, chart.point> m = na"),
        "map<string,chart.point>"
    );
    assert_eq!(ty("matrix<float> m = na"), "matrix<float>");
    assert_eq!(ty("float[] xs = na"), "float[]");
    assert_eq!(ty("chart.point[] ps = na"), "chart.point[]");
    assert_eq!(ty("var Point p = na"), "Point");
    assert_eq!(ty("var lib.Point p = na"), "lib.Point");
}

#[test]
fn tuples_and_assignments() {
    let StmtKind::Tuple(t) = only("[a, b, _] = ta.macd(close, 12, 26, 9)") else {
        panic!()
    };
    let names: Vec<&str> = t.names.iter().map(|n| n.text.as_str()).collect();
    assert_eq!(names, ["a", "b", "_"]);
    assert_eq!(t.open, Pos { line: 2, column: 1 });

    let StmtKind::Assign(a) = only("x := x + 1") else {
        panic!()
    };
    assert_eq!(a.op, AssignOp::Reassign);
    assert_eq!(a.op.pinets_operator(), "=");
    for (source, op) in [
        ("x += 1", AssignOp::Add),
        ("x -= 1", AssignOp::Sub),
        ("x *= 2", AssignOp::Mul),
        ("x /= 2", AssignOp::Div),
        ("x %= 2", AssignOp::Mod),
        ("p.price = 1", AssignOp::Eq),
    ] {
        let StmtKind::Assign(a) = only(source) else {
            panic!("{source}")
        };
        assert_eq!(a.op, op);
    }

    // `a = 1, b = 2` on one line
    let StmtKind::Sequence(list) = only("a = 1, b := 2") else {
        panic!()
    };
    assert_eq!(list.len(), 2);
    assert!(matches!(list[1].kind, StmtKind::Assign(_)));
}

#[test]
fn functions_and_methods() {
    let StmtKind::Function(f) = only("add(a, b = 1) => a + b") else {
        panic!()
    };
    assert!(!f.method && !f.block);
    assert_eq!(f.params.len(), 2);
    assert!(f.params[1].default.is_some());
    assert!(matches!(
        f.body[0].kind,
        StmtKind::Expr(Expr {
            kind: ExprKind::Binary {
                op: BinaryOp::Add,
                ..
            },
            ..
        })
    ));

    let StmtKind::Function(f) =
        only("float scale(series float x, simple int n = 2) =>\n    y = x * n\n    y")
    else {
        panic!()
    };
    assert!(f.block);
    assert_eq!(f.return_type.as_deref(), Some("float"));
    assert_eq!(f.params[0].ty.as_deref(), Some("series float"));
    assert_eq!(f.params[1].ty.as_deref(), Some("simple int"));
    assert_eq!(f.body.len(), 2);

    let StmtKind::Function(f) = only("seq(a) => b = a * 2, c = b + 1, b + c") else {
        panic!()
    };
    assert_eq!(f.body.len(), 3, "a single-line comma sequence is flattened");

    let StmtKind::Function(f) = only("method half(array<float> self, int i) => self.get(i) / 2")
    else {
        panic!()
    };
    assert!(f.method);
    assert_eq!(f.params[0].ty.as_deref(), Some("array<float>"));

    let StmtKind::Function(f) = only("f(int[] xs, chart.point p) => xs") else {
        panic!()
    };
    assert_eq!(f.params[0].ty.as_deref(), Some("array<int>"));
    assert_eq!(f.params[1].ty.as_deref(), Some("chart.point"));
}

#[test]
fn types_enums_imports_exports() {
    let StmtKind::Type(t) = only(
        "type Point\n    float price = na\n    varip int hits = 0\n    array<float> values\n    count = 3",
    ) else {
        panic!()
    };
    assert_eq!(t.name.text, "Point");
    assert_eq!(t.fields.len(), 4);
    assert_eq!(t.fields[0].ty.as_deref(), Some("float"));
    assert!(t.fields[0].default.is_some());
    assert!(t.fields[1].varip);
    assert_eq!(t.fields[2].ty.as_deref(), Some("array<float>"));
    assert_eq!(t.fields[3].ty, None, "type inferred from the default");

    let StmtKind::Enum(e) = only("enum Side\n    long = \"Long\"\n    flat") else {
        panic!()
    };
    assert_eq!(e.members[0].title.as_deref(), Some("Long"));
    assert_eq!(e.members[1].title, None);
    assert_eq!(e.members[1].name.pos, Pos { line: 4, column: 5 });

    let StmtKind::Import(i) = only("import TradingView/ta/7 as tvta") else {
        panic!()
    };
    assert_eq!(
        (
            i.user.as_str(),
            i.library.as_str(),
            i.version,
            i.alias.as_str()
        ),
        ("TradingView", "ta", 7, "tvta")
    );
    let StmtKind::Import(i) = only("import user/lib/12") else {
        panic!()
    };
    assert_eq!(i.alias, "lib");

    let stmts = body("library(\"L\")\nexport add(float a) => a\nexport type Box\n    float top\nexport enum Mode\n    a");
    assert!(matches!(&stmts[1].kind, StmtKind::Function(f) if f.exported));
    assert!(matches!(&stmts[2].kind, StmtKind::Type(t) if t.exported));
    assert!(matches!(&stmts[3].kind, StmtKind::Enum(e) if e.exported));
}

#[test]
fn control_flow() {
    let StmtKind::If(i) =
        only("if close > open\n    a = 1\nelse if close < open\n    a = 2\nelse\n    a = 3")
    else {
        panic!()
    };
    assert_eq!(i.start, Pos { line: 2, column: 1 });
    let Some(Else::If(elif)) = i.otherwise.as_deref() else {
        panic!()
    };
    assert!(matches!(elif.otherwise.as_deref(), Some(Else::Block(b)) if b.len() == 1));

    let StmtKind::ForRange(f) =
        only("for i = 10 to 0 by 2\n    if i == 4\n        continue\n    break")
    else {
        panic!()
    };
    assert_eq!(f.var.text, "i");
    assert!(f.step.is_some());
    assert!(matches!(f.body[1].kind, StmtKind::Break));
    let StmtKind::If(inner) = &f.body[0].kind else {
        panic!()
    };
    assert!(matches!(inner.then[0].kind, StmtKind::Continue));

    let StmtKind::ForIn(f) = only("for v in xs\n    v") else {
        panic!()
    };
    assert!(matches!(&f.target, ForTarget::Name(n) if n.text == "v"));
    let StmtKind::ForIn(f) = only("for [i, v] in xs\n    v") else {
        panic!()
    };
    assert!(matches!(&f.target, ForTarget::Tuple(n) if n.len() == 2));

    let StmtKind::While(w) = only("while total > 100\n    total /= 2") else {
        panic!()
    };
    assert_eq!(w.body.len(), 1);

    let StmtKind::Once(o) = only("once close > open\n    n := 1") else {
        panic!()
    };
    assert!(o.test.is_some());
    let StmtKind::Once(o) = only("once\n    n := 1") else {
        panic!()
    };
    assert!(o.test.is_none());
}

#[test]
fn value_blocks() {
    let e = expr_of("q = if close > open\n    1\nelse if close < open\n    -1\nelse\n    0");
    assert_eq!(e.pos, Pos { line: 2, column: 5 });
    let ExprKind::If(ie) = &e.kind else { panic!() };
    let Some(ElseExpr::If(nested)) = &ie.otherwise else {
        panic!()
    };
    assert!(
        matches!(&nested.kind, ExprKind::If(n) if matches!(n.otherwise, Some(ElseExpr::Block(_))))
    );

    let e = expr_of("s = switch\n    close > open => \"up\"\n    close < open =>\n        z = 1\n        \"down\"\n    => \"flat\"");
    let ExprKind::Switch(sw) = &e.kind else {
        panic!()
    };
    assert!(sw.discriminant.is_none());
    assert_eq!(sw.cases.len(), 3);
    assert!(!sw.cases[0].block && sw.cases[1].block);
    assert!(sw.cases[2].test.is_none());

    let e = expr_of("s = switch side\n    1 => \"a\"");
    let ExprKind::Switch(sw) = &e.kind else {
        panic!()
    };
    assert!(sw.discriminant.is_some());

    let e = expr_of("r = for i = 0 to 3\n    i * 2");
    assert!(matches!(e.kind, ExprKind::ForRange(_)));
}

#[test]
fn expressions() {
    let e = expr_of("t = cond ? 1 : x == 2 ? 2 : 3");
    let ExprKind::Ternary { otherwise, .. } = &e.kind else {
        panic!()
    };
    assert!(matches!(otherwise.kind, ExprKind::Ternary { .. }));

    let e = expr_of("c = not na(x) and x > 0 or x < -1");
    let ExprKind::Binary {
        op: BinaryOp::Or,
        left,
        right,
    } = &e.kind
    else {
        panic!()
    };
    assert!(matches!(
        left.kind,
        ExprKind::Binary {
            op: BinaryOp::And,
            ..
        }
    ));
    let ExprKind::Binary { right: neg, .. } = &right.kind else {
        panic!()
    };
    assert!(matches!(
        neg.kind,
        ExprKind::Unary {
            op: UnaryOp::Neg,
            ..
        }
    ));
    let ExprKind::Binary { left: not, .. } = &left.kind else {
        panic!()
    };
    assert!(matches!(
        not.kind,
        ExprKind::Unary {
            op: UnaryOp::Not,
            ..
        }
    ));

    // history reference
    let e = expr_of("h = close[1]");
    let ExprKind::Index { object, index } = &e.kind else {
        panic!()
    };
    assert_eq!(ident(object), "close");
    assert!(matches!(index.kind, ExprKind::Number { value, .. } if value == 1.0));

    // named arguments, method call on an expression
    let e = expr_of("label.new(bar_index, high, text = \"x\", style = label.style_none).set_x(1)");
    let ExprKind::Call { callee, args, .. } = &e.kind else {
        panic!()
    };
    let ExprKind::Member { object, property } = &callee.kind else {
        panic!()
    };
    assert_eq!(property, "set_x");
    let ExprKind::Call { args: inner, .. } = &object.kind else {
        panic!()
    };
    assert_eq!(inner[2].name.as_ref().unwrap().text, "text");
    assert_eq!(
        inner[3].name.as_ref().unwrap().pos,
        Pos {
            line: 2,
            column: 40
        }
    );
    assert_eq!(args.len(), 1);

    // generic calls
    let e = expr_of("a = array.new<float>(3, 0)");
    let ExprKind::Call {
        generic: Some(g), ..
    } = &e.kind
    else {
        panic!()
    };
    assert_eq!(g.types(), ["float"]);
    let e = expr_of("m = map.new<string, array<float>>()");
    let ExprKind::Call {
        callee,
        generic: Some(g),
        ..
    } = &e.kind
    else {
        panic!()
    };
    assert_eq!(g.types(), ["string", "array<float>"]);
    assert_eq!(
        pinets_callee_name(callee, Some(g)).as_deref(),
        Some("map.new")
    );
    let e = expr_of("a = array.new<float>()");
    let ExprKind::Call {
        callee, generic, ..
    } = &e.kind
    else {
        panic!()
    };
    assert_eq!(
        pinets_callee_name(callee, generic.as_ref()).as_deref(),
        Some("array.new_float")
    );

    // parenthesized group start
    let e = expr_of("v = (close + open) / 2");
    let ExprKind::Binary { left, .. } = &e.kind else {
        panic!()
    };
    assert_eq!(left.group_start, Some(Pos { line: 2, column: 5 }));
}

#[test]
fn literals() {
    let e = expr_of("x = 1.50");
    assert!(matches!(&e.kind, ExprKind::Number { value, raw } if *value == 1.5 && raw == "1.50"));
    let e = expr_of("x = .5");
    assert!(matches!(&e.kind, ExprKind::Number { value, .. } if *value == 0.5));
    let e = expr_of("x = 2.5e-2");
    assert!(matches!(&e.kind, ExprKind::Number { value, .. } if *value == 0.025));
    let e = expr_of("x = true");
    assert!(matches!(e.kind, ExprKind::Bool(true)));
    let e = expr_of("x = 'it\\'s \"q\"\\n'");
    assert!(
        matches!(&e.kind, ExprKind::String { value, multiline: false } if value == "it's \"q\"\n")
    );
    assert_eq!(e.pos, Pos { line: 2, column: 5 });

    // Color literals keep their spelling; v6 normalizes the value.
    let e = expr_of("c = #ff0000");
    assert!(
        matches!(&e.kind, ExprKind::Color { value, spelling } if value == "#FF0000FF" && spelling == "#ff0000")
    );
    let p = program("//@version=5\nc = #ff0000");
    let StmtKind::VarDecl(d) = &p.body[0].kind else {
        panic!()
    };
    assert!(
        matches!(&d.declarators[0].init.kind, ExprKind::Color { value, .. } if value == "#ff0000")
    );

    // Triple quotes: newlines kept, a backslash ending a line stays `\n`.
    let e = expr_of("s = \"\"\"a\n  b\\\nc\"\"\"");
    assert!(
        matches!(&e.kind, ExprKind::String { value, multiline: true } if value == "a\n  b\\nc")
    );
}

#[test]
fn positions_count_utf16_units() {
    // '😀' is two UTF-16 code units, '中' one.
    let e = expr_of("a = \"😀中\" + b");
    let ExprKind::Binary { right, .. } = &e.kind else {
        panic!()
    };
    assert_eq!(
        right.pos,
        Pos {
            line: 2,
            column: 13
        }
    );
}

#[test]
fn comments_are_kept_aside() {
    let p = program("//@version=6\n// @description d\nx = 1 // trailing\n");
    let texts: Vec<&str> = p.comments.iter().map(|c| c.text.as_str()).collect();
    assert_eq!(texts, ["@version=6", "@description d", "trailing"]);
    assert_eq!((p.comments[2].line, p.comments[2].column), (3, 7));
}

#[test]
fn contextual_keywords_and_renames() {
    let stmts = body("type = 1\nmethod = 2\nt = syminfo.type");
    assert!(matches!(&stmts[0].kind, StmtKind::VarDecl(d) if d.declarators[0].name.text == "type"));
    assert!(
        matches!(&stmts[1].kind, StmtKind::VarDecl(d) if d.declarators[0].name.text == "method")
    );

    // A variable sharing a user function's name is renamed by PineTS.
    let stmts = body("f(x) => x\nf = 3\nv = f + f(2)");
    let StmtKind::VarDecl(d) = &stmts[1].kind else {
        panic!()
    };
    assert!(d.declarators[0].name.pinets_var);
    let StmtKind::VarDecl(d) = &stmts[2].kind else {
        panic!()
    };
    let ExprKind::Binary { left, right, .. } = &d.declarators[0].init.kind else {
        panic!()
    };
    assert_eq!(left.pinets_ident().as_deref(), Some("f_var"));
    let ExprKind::Call { callee, .. } = &right.kind else {
        panic!()
    };
    assert_eq!(callee.pinets_ident().as_deref(), Some("f"));
}

#[test]
fn line_wrapping() {
    let stmts = body("x = close +\n  open -\n     high\ny = (close\n    + open)\nz = math.max(1,\n     2,  // c\n     3)");
    assert_eq!(stmts.len(), 3);
}

/// Errors with the JavaScript engine's wording and position.
#[test]
fn errors() {
    let cases: &[(&str, &str)] = &[
        ("indicator(\"x\")\ns = \"abc\nplot(close)\n", "Unterminated string at 3:5"),
        ("s = \"\"\"abc\n", "Unterminated multiline string at 2:5"),
        ("c = #abcd\n", "Invalid color literal '#abcd' at 2:5"),
        (
            "if close > open\n        x = 1\n",
            "Indentation error at 3:9 - line is indented by 8 columns, but a local block must be indented by exactly one level (4 columns: four spaces or one tab) deeper than the enclosing block",
        ),
        (
            "x = 1\n    y = 2\n",
            "Unexpected indentation at 3:5 - 'y' is indented as a local block, but the previous statement does not open one. A line indented by a multiple of four columns starts a new statement; to wrap a long line, indent the continuation by a number of columns that is not a multiple of four",
        ),
        (
            "v = 0\nif close > open\n    v := 1\n      v := 2\n",
            "Unexpected token IDENTIFIER 'v' at 5:7 - line 5 is indented by 6 columns, which is not a multiple of four, so it continues line 4 (Pine line wrapping). A statement inside a local block must be indented by four spaces or one tab per level",
        ),
        ("range = 1\n", "\"range\" cannot be used as a variable or function name. at 2:1"),
        ("in = close\n", "\"in\" cannot be used as a variable or function name. at 2:1"),
        ("f() => [1, 2]\nx = f()\n", "Invalid assignment. Cannot assign a tuple to a variable \"x\". at 3:1"),
        (
            "f() => [1, 2]\n[a, b, c] = f()\n",
            "Syntax error: The quantities of tuple elements on each side of the assignment operator do not match. The right side has 2 but the left side has 3. at 3:1",
        ),
        ("x = [1, 2]\n", "Syntax error at input \"[\" at 2:5"),
        ("[a, a] = f()\n", "\"a\" is already defined at 2:1"),
        ("[int a, b] = f()\n", "Mismatched input \"a\" expecting set \"]\" at 2:6"),
        ("[a, b] := f()\n", "Mismatched input \":=\" expecting set \"=\" at 2:8"),
        (
            "f(a = math.max(1, 2)) => a\n",
            "The default value cannot be a function, variable or calculation. at 2:3",
        ),
        (
            "plot([close, open])\n",
            "Cannot call \"plot\" with a tuple argument. Only the expression parameter of request.*() functions and the options parameter of input.*() functions accept tuples. at 2:6",
        ),
        (
            "f(alpha, beta) => alpha\nv = f(1, [2, 3])\n",
            "The \"beta\" parameter of the \"f()\" function cannot accept a tuple as an argument. Pass a single argument to this parameter. at 3:5",
        ),
        ("export x = 1\n", "Only functions, methods, types and enums can be exported at 2:1"),
        (
            "import user/lib\n",
            "Invalid import path \"user/lib\". Expected <user>/<library>/<version>, e.g. \"TradingView/ta/7\" at 2:1",
        ),
        ("if true\n    import a/b/1\n", "\"import\" is only allowed in the global scope at 3:5"),
        (
            "type P\n    float v\nf() => P.new(1)\nf().v := 2\n",
            "Unable to determine the object for the field assignment. Try putting the object into a separate variable before assigning values to its fields. at 5:1",
        ),
        ("plot($close)\n", "Mismatched input \"$close\" expecting set \")\" at 2:6"),
        ("a = 1 & 2\n", "Unexpected character '&' at 2:7"),
        ("for [a, b] = 0 to 3\n    a\n", "Range-based for loops don't support destructuring at 2:13"),
        ("for i = 0 by 3\n    i\n", "Expected 'to' but got 'by' at 2:13"),
        ("a = close.(1)\n", "Expected property name but got LPAREN at 2:12"),
        ("var = close\n", "\"var\" cannot be used as a variable or function name. at 2:1"),
        ("var 1 = close\n", "Expected identifier after var at 2:6"),
        ("c = #abcdef + )\n", "Unexpected token RPAREN ')' at 2:16"),
    ];
    for (source, text) in cases {
        let e = error(&format!("//@version=6\n{source}"));
        assert_eq!(e.text, *text, "{source}");
    }
}

#[test]
fn error_parts() {
    let e = error("//@version=6\nx = 1\n    y = 2\n");
    assert_eq!((e.line, e.column), (3, 5));
    assert!(e
        .message
        .starts_with("Unexpected indentation - 'y' is indented"));

    let e = error("//@version=6\nrange = 1\n");
    assert_eq!(
        e.message,
        "\"range\" cannot be used as a variable or function name."
    );
    assert_eq!(
        e.engine_message(),
        "第 2 行，第 1 欄：\"range\" cannot be used as a variable or function name. (CE10150)"
    );

    let e = error("//@version=6\nplot($close)\n");
    assert_eq!(
        e.engine_message(),
        "第 2 行，第 6 欄：Mismatched input \"$close\" expecting set \")\" (CE10013)"
    );

    // In v5 `$` is just an unexpected character.
    let e = error("//@version=5\nplot($close)\n");
    assert_eq!(e.text, "Unexpected character '$' at 2:6");
}

/// The fixtures parse, or fail, as the JavaScript engine's parser does.
#[test]
fn fixtures() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/syntax");
    let expected_errors: &[(&str, &str)] = &[
        ("err-crlf-unterminated.pine", "Unterminated string at 5:5"),
        ("err-dollar.pine", "Mismatched input \"$close\" expecting set \")\" at 3:6"),
        ("err-expected.pine", "Expected 'to' but got 'by' at 3:13"),
        ("err-export-variable.pine", "Only functions, methods, types and enums can be exported at 3:1"),
        ("err-for-destructure.pine", "Range-based for loops don't support destructuring at 3:13"),
        ("err-function-reserved.pine", "\"text\" cannot be used as a variable or function name. at 3:1"),
        ("err-invalid-color.pine", "Invalid color literal '#abcd' at 3:5"),
        ("err-operator-continuation.pine", "Unexpected token RPAREN ')' at 5:6"),
        (
            "err-param-default-calc.pine",
            "The default value assigned to a parameter must be either a literal value (e.g., \"5\") or a built-in variable (e.g., \"close\"). at 3:3",
        ),
        (
            "err-ternary-tuple.pine",
            "Ternary operations cannot return tuples. Convert the expression into an `if` or `switch` conditional structure to return a tuple. at 4:20",
        ),
        ("err-unterminated-multiline.pine", "Unterminated multiline string at 3:5"),
        ("err-var-missing-name.pine", "Expected identifier after var at 3:6"),
    ];
    let mut seen = 0;
    for entry in std::fs::read_dir(&dir).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_str().unwrap().to_string();
        let source = std::fs::read_to_string(&path).unwrap();
        let result = parse(&source);
        if name.starts_with("err-") && name != "err-color-message.pine" {
            let e = result.expect_err(&name);
            if let Some((_, text)) = expected_errors.iter().find(|(n, _)| *n == name) {
                assert_eq!(e.text, *text, "{name}");
            }
        } else {
            result.unwrap_or_else(|e| panic!("{name}: {}", e.text));
        }
        seen += 1;
    }
    assert!(seen >= 40);
}

/// Nesting beyond the limits fails as JavaScript does when it runs out of
/// stack, instead of overflowing the Rust stack.
#[test]
fn nesting_limits() {
    // Debug builds use several times the stack of release builds.
    let run = std::thread::Builder::new()
        .stack_size(8 << 20)
        .spawn(|| {
            let deep =
                |n: usize| format!("//@version=6\nx = {}1{}\n", "(".repeat(n), ")".repeat(n));
            assert!(parse(&deep(40)).is_ok());
            let e = parse(&deep(5000)).unwrap_err();
            assert_eq!(e.text, "Maximum call stack size exceeded");
            assert_eq!((e.line, e.column), (0, 0));

            let chain = |n: usize| format!("//@version=6\nx = 1{}\n", " + 1".repeat(n));
            assert!(parse(&chain(1500)).is_ok());
            assert_eq!(
                parse(&chain(5000)).unwrap_err().text,
                "Maximum call stack size exceeded"
            );

            let limits = pine_syntax::Limits {
                depth: 10,
                chain: 10,
            };
            assert!(pine_syntax::parse_with_limits(&deep(5), limits).is_ok());
            assert!(pine_syntax::parse_with_limits(&deep(12), limits).is_err());
            assert!(pine_syntax::parse_with_limits(&chain(12), limits).is_err());
        })
        .unwrap();
    run.join().unwrap();
}
