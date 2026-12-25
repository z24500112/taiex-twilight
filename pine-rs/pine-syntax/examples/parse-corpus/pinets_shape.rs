// SPDX-License-Identifier: AGPL-3.0-only
//
// The Rust syntax tree in the shape of the tree PineTS 0.13.1's parser
// (Copyright (C) 2026 LuxAlgo) builds, with the site engine's recorded
// positions, so the two can be compared node for node. This replays what
// PineTS does while parsing beyond recognizing the syntax: range loops as
// JavaScript `for` headers, `once` as a guarded flag, implicit returns and
// loop values in function bodies, if-expressions as conditionals,
// `array.new<float>` as `array.new_float`, the `_var` renaming.

use pine_syntax::ast::*;
use serde_json::{json, Map, Value};

#[derive(Clone, Copy, PartialEq)]
enum Ctx {
    /// Parsed by PineTS's parseStatement: records `_line` / `_stockStart`.
    Recorded,
    /// A direct statement of a function body (parseStatementOrSequence).
    Body,
}

enum Emit {
    Return,
    AssignTmp(String),
    ExprStmt,
}

#[derive(Default)]
pub struct Shaper {
    loop_values: usize,
    onces: usize,
    for_ups: usize,
}

fn pos(p: Pos) -> Value {
    Value::String(format!("{}:{}", p.line, p.column))
}

fn ident(name: &str) -> Value {
    json!({"type": "Identifier", "name": name})
}

fn literal(value: Value) -> Value {
    json!({"type": "Literal", "value": value, "raw": null})
}

fn number(value: f64) -> Value {
    serde_json::Number::from_f64(value).map_or(Value::Null, Value::Number)
}

fn set(v: &mut Value, key: &str, value: Value) {
    v.as_object_mut()
        .expect("node")
        .insert(key.to_string(), value);
}

fn kind_of(v: &Value) -> &str {
    v.get("type").and_then(Value::as_str).unwrap_or("")
}

fn declarator(id: Value, init: Value) -> Value {
    json!({"type": "VariableDeclarator", "id": id, "init": init, "varType": null})
}

fn binary(op: &str, left: &Value, right: &Value) -> Value {
    json!({"type": "BinaryExpression", "operator": op, "left": left, "right": right})
}

fn conditional(test: &Value, consequent: Value, alternate: Value) -> Value {
    json!({"type": "ConditionalExpression", "test": test, "consequent": consequent, "alternate": alternate})
}

fn assignment(op: &str, left: &Value, right: &Value) -> Value {
    json!({"type": "AssignmentExpression", "operator": op, "left": left, "right": right})
}

fn block(body: Vec<Value>) -> Value {
    json!({"type": "BlockStatement", "body": body})
}

/// Type of an untyped UDT field, from its default (PineTS inferFieldType).
fn infer_field_type(e: &Expr) -> &'static str {
    match &e.pinets_node().kind {
        ExprKind::Unary {
            op: UnaryOp::Neg | UnaryOp::Plus,
            operand,
        } => infer_field_type(operand),
        ExprKind::Bool(_) => "bool",
        ExprKind::String { .. } | ExprKind::Color { .. } => "string",
        ExprKind::Number { raw, .. } => {
            if !raw.is_empty() && raw.bytes().all(|b| b.is_ascii_digit()) {
                "int"
            } else {
                "float"
            }
        }
        ExprKind::Member { object, .. } | ExprKind::Index { object, .. }
            if object.pinets_ident().as_deref() == Some("color") =>
        {
            "color"
        }
        _ => "float",
    }
}

/// `array.new<float>` → `array.new_float` on the shaped callee.
fn rewrite_generic(callee: &mut Value, generic: &GenericArgs) {
    if kind_of(callee) != "MemberExpression" {
        return;
    }
    let property = callee["property"].get("name").and_then(Value::as_str);
    let object = callee["object"].get("name").and_then(Value::as_str);
    if property != Some("new") || !matches!(object, Some("array") | Some("matrix")) {
        return;
    }
    if let Some(first) = generic.first_name() {
        if PINETS_KNOWN_GENERIC_TYPES.contains(&first) {
            set(callee, "property", ident(&format!("new_{first}")));
        }
    }
}

impl Shaper {
    pub fn program(&mut self, program: &Program) -> Value {
        let body: Vec<Value> = program
            .body
            .iter()
            .map(|s| self.stmt(s, Ctx::Recorded))
            .collect();
        json!({"type": "Program", "body": body})
    }

    fn stmts(&mut self, list: &[Stmt], ctx: Ctx) -> Vec<Value> {
        list.iter().map(|s| self.stmt(s, ctx)).collect()
    }

    fn block(&mut self, list: &[Stmt]) -> Value {
        block(self.stmts(list, Ctx::Recorded))
    }

    fn stmt(&mut self, s: &Stmt, ctx: Ctx) -> Value {
        let mut v = match &s.kind {
            StmtKind::Expr(e) => json!({"type": "ExpressionStatement", "expression": self.expr(e)}),
            StmtKind::Assign(a) => {
                let left = self.expr(&a.target);
                let right = self.expr(&a.value);
                json!({"type": "ExpressionStatement", "expression": assignment(a.op.pinets_operator(), &left, &right)})
            }
            StmtKind::VarDecl(d) => self.var_decl(d),
            StmtKind::Tuple(t) => {
                let elements: Vec<Value> =
                    t.names.iter().map(|n| ident(&n.pinets_name())).collect();
                let init = self.expr(&t.init);
                json!({
                    "type": "VariableDeclaration",
                    "declarations": [declarator(json!({"type": "ArrayPattern", "elements": elements}), init)],
                    "kind": "const",
                })
            }
            StmtKind::Function(f) => self.function(f),
            StmtKind::Type(t) => {
                let fields: Vec<Value> = t
                    .fields
                    .iter()
                    .map(|f| {
                        let ty = match &f.ty {
                            Some(ty) => ty.clone(),
                            None => infer_field_type(f.default.as_ref().expect("inferred field default")).to_string(),
                        };
                        let default = f.default.as_ref().map_or(Value::Null, |d| self.expr(d));
                        json!({"type": ty, "name": f.name.text, "defaultValue": default, "stockVarip": f.varip})
                    })
                    .collect();
                let mut v =
                    json!({"type": "TypeDefinition", "name": t.name.text, "fields": fields});
                if t.exported {
                    set(&mut v, "exported", json!(true));
                }
                v
            }
            StmtKind::Enum(e) => {
                let properties: Vec<Value> = e
                    .members
                    .iter()
                    .map(|m| {
                        let title = m.title.clone().unwrap_or_else(|| m.name.text.clone());
                        json!({
                            "type": "Property",
                            "key": {"type": "Identifier", "name": m.name.text, "_pos": pos(m.name.pos)},
                            "value": literal(json!(title)),
                            "kind": "init", "method": false, "shorthand": false, "computed": false,
                        })
                    })
                    .collect();
                let mut v = json!({
                    "type": "VariableDeclaration",
                    "declarations": [declarator(ident(&e.name.text), json!({"type": "ObjectExpression", "properties": properties}))],
                    "kind": "const",
                    "_enum": true,
                });
                if e.exported {
                    set(&mut v, "exported", json!(true));
                }
                v
            }
            StmtKind::Import(i) => json!({
                "type": "ImportDeclaration", "path": i.path, "user": i.user, "name": i.library,
                "version": i.version, "alias": i.alias, "_line": s.line,
            }),
            StmtKind::If(i) => self.if_stmt(i),
            StmtKind::ForRange(f) => self.for_range(f, false),
            StmtKind::ForIn(f) => self.for_in(f, false),
            StmtKind::While(w) => self.while_loop(w, false),
            StmtKind::Break => json!({"type": "ExpressionStatement", "expression": ident("break")}),
            StmtKind::Continue => {
                json!({"type": "ExpressionStatement", "expression": ident("continue")})
            }
            StmtKind::Once(o) => self.once(o),
            StmtKind::Sequence(list) => {
                let body = self.stmts(list, Ctx::Recorded);
                json!({"type": "BlockStatement", "body": body, "_sequence": true})
            }
        };
        match (ctx, &s.kind) {
            (_, StmtKind::Import(_)) | (Ctx::Recorded, StmtKind::Sequence(_)) => {}
            (Ctx::Recorded, _) => {
                set(&mut v, "_line", json!(s.line));
                set(&mut v, "_stockStart", pos(s.start));
            }
            (Ctx::Body, StmtKind::If(_)) => set(&mut v, "_line", json!(s.line)),
            (Ctx::Body, _) => {}
        }
        v
    }

    fn var_decl(&mut self, d: &VarDecl) -> Value {
        let declarations: Vec<Value> = d
            .declarators
            .iter()
            .map(|decl| {
                let mut id = ident(&decl.name.pinets_name());
                match &decl.ty {
                    Some(ty) => set(&mut id, "varType", json!(ty)),
                    None if d.mode == DeclMode::Plain => {
                        // `x = v`: the declared name is the parsed identifier.
                        set(&mut id, "_pos", pos(decl.name.pos));
                        if let Some(g) = decl.name.group_start {
                            set(&mut id, "_stockGroupStart", pos(g));
                        }
                    }
                    None => {}
                }
                let init = self.expr(&decl.init);
                json!({"type": "VariableDeclarator", "id": id, "init": init, "varType": decl.ty})
            })
            .collect();
        json!({"type": "VariableDeclaration", "declarations": declarations, "kind": d.mode.pinets_kind()})
    }

    fn function(&mut self, f: &FunctionDecl) -> Value {
        let params: Vec<Value> = f
            .params
            .iter()
            .map(|p| {
                let mut id = ident(&p.name.text);
                if let Some(ty) = &p.ty {
                    set(&mut id, "varType", json!(ty));
                }
                match &p.default {
                    Some(d) => {
                        json!({"type": "AssignmentPattern", "left": id, "right": self.expr(d)})
                    }
                    None => id,
                }
            })
            .collect();
        let mut body = self.stmts(&f.body, Ctx::Body);
        if !body.is_empty() {
            self.emit_last_value(&mut body, &Emit::Return);
        }
        let mut id = ident(&f.name.text);
        if let Some(rt) = &f.return_type {
            set(&mut id, "returnType", json!(rt));
        }
        if f.method {
            set(&mut id, "isMethod", json!(true));
        }
        let mut v = json!({
            "type": "FunctionDeclaration", "id": id, "params": params, "body": block(body),
            "returnType": f.return_type,
        });
        if f.exported {
            set(&mut v, "exported", json!(true));
        }
        v
    }

    fn if_stmt(&mut self, i: &IfStmt) -> Value {
        let test = self.expr(&i.test);
        let consequent = self.block(&i.then);
        let alternate = match i.otherwise.as_deref() {
            None => Value::Null,
            Some(Else::If(nested)) => self.if_stmt(nested),
            Some(Else::Block(b)) => self.block(b),
        };
        json!({"type": "IfStatement", "test": test, "consequent": consequent, "alternate": alternate, "_stockStart": pos(i.start)})
    }

    fn for_range(&mut self, f: &ForRange, as_expr: bool) -> Value {
        let var = ident(&f.var.text);
        let start = self.expr(&f.from);
        let end = self.expr(&f.to);
        let step = f.step.as_ref().map(|s| self.expr(s));
        let body = self.block(&f.body);
        let up = ident(&format!("__for_up{}", self.for_ups));
        self.for_ups += 1;
        let init = json!({
            "type": "VariableDeclaration",
            "declarations": [declarator(var.clone(), start), declarator(up.clone(), binary("<=", &var, &end))],
            "kind": "let",
        });
        let test = conditional(&up, binary("<=", &var, &end), binary(">=", &var, &end));
        let update = match &step {
            Some(step) => conditional(
                &up,
                assignment("+=", &var, step),
                assignment("-=", &var, step),
            ),
            None => conditional(
                &up,
                json!({"type": "UpdateExpression", "operator": "++", "argument": var, "prefix": false}),
                json!({"type": "UpdateExpression", "operator": "--", "argument": var, "prefix": false}),
            ),
        };
        let mut v = json!({"type": "ForStatement", "init": init, "test": test, "update": update, "body": body});
        if as_expr {
            set(&mut v, "isExpression", json!(true));
        }
        v
    }

    fn for_in(&mut self, f: &ForIn, as_expr: bool) -> Value {
        let target = match &f.target {
            ForTarget::Name(n) => ident(&n.text),
            ForTarget::Tuple(names) => {
                let elements: Vec<Value> = names.iter().map(|n| ident(&n.text)).collect();
                json!({"type": "ArrayPattern", "elements": elements})
            }
        };
        let iterable = self.expr(&f.iterable);
        let body = self.block(&f.body);
        let init = json!({"type": "VariableDeclaration", "declarations": [declarator(target, iterable)], "kind": "const"});
        let mut v = json!({"type": "ForStatement", "init": init, "test": null, "update": null, "body": body, "isForIn": true});
        if as_expr {
            set(&mut v, "isExpression", json!(true));
        }
        v
    }

    fn while_loop(&mut self, w: &While, as_expr: bool) -> Value {
        let test = self.expr(&w.test);
        let body = self.block(&w.body);
        let mut v = json!({"type": "WhileStatement", "test": test, "body": body});
        if as_expr {
            set(&mut v, "isExpression", json!(true));
        }
        v
    }

    fn once(&mut self, o: &Once) -> Value {
        let test = o.test.as_ref().map(|t| self.expr(t));
        let mut body = self.block(&o.body);
        let flag = format!("__once_{}", self.onces);
        self.onces += 1;
        let decl = json!({
            "type": "VariableDeclaration",
            "declarations": [{"type": "VariableDeclarator", "id": {"type": "Identifier", "name": flag, "varType": "bool"},
                              "init": literal(json!(false)), "varType": "bool"}],
            "kind": "var",
        });
        body["body"].as_array_mut().unwrap().insert(
            0,
            json!({"type": "ExpressionStatement", "expression": assignment("=", &ident(&flag), &literal(json!(true)))}),
        );
        let run = match test {
            Some(test) => block(vec![
                json!({"type": "IfStatement", "test": test, "consequent": body, "alternate": null}),
            ]),
            None => body,
        };
        let guard = json!({
            "type": "IfStatement",
            "test": {"type": "UnaryExpression", "operator": "!", "argument": ident(&flag), "prefix": true},
            "consequent": run,
            "alternate": null,
        });
        json!({"type": "BlockStatement", "body": [decl, guard], "_sequence": true})
    }

    fn emit(&self, e: &Emit, value: Value) -> Value {
        match e {
            Emit::Return => json!({"type": "ReturnStatement", "argument": value}),
            Emit::AssignTmp(tmp) => {
                let mut a = assignment("=", &ident(tmp), &value);
                set(&mut a, "_stockLoopResult", json!(true));
                json!({"type": "ExpressionStatement", "expression": a})
            }
            Emit::ExprStmt => json!({"type": "ExpressionStatement", "expression": value}),
        }
    }

    /// PineTS `_emitLastValue`: route the value of the last statement into `e`.
    fn emit_last_value(&mut self, statements: &mut Vec<Value>, e: &Emit) -> bool {
        let last = statements.last().expect("statements");
        match kind_of(last) {
            "ForStatement" | "WhileStatement" => match self.capture_loop_value(statements) {
                Some(tmp) => {
                    let v = self.emit(e, ident(&tmp));
                    statements.push(v);
                    true
                }
                None => false,
            },
            "ExpressionStatement" => {
                let expr = last["expression"].clone();
                let name = expr.get("name").and_then(Value::as_str);
                if kind_of(&expr) == "Identifier"
                    && matches!(name, Some("break") | Some("continue"))
                {
                    return false;
                }
                if kind_of(&expr) == "AssignmentExpression"
                    && kind_of(&expr["left"]) == "Identifier"
                {
                    let name = expr["left"]["name"].as_str().unwrap_or("").to_string();
                    let v = self.emit(e, ident(&name));
                    statements.push(v);
                } else {
                    let v = self.emit(e, expr);
                    *statements.last_mut().unwrap() = v;
                }
                true
            }
            "VariableDeclaration" => {
                let id = &last["declarations"]
                    .as_array()
                    .and_then(|d| d.last())
                    .map(|d| d["id"].clone());
                match id {
                    Some(id) if kind_of(id) == "Identifier" => {
                        let name = id["name"].as_str().unwrap_or("").to_string();
                        let v = self.emit(e, ident(&name));
                        statements.push(v);
                        true
                    }
                    _ => false,
                }
            }
            "IfStatement" => {
                let last = statements.last_mut().unwrap();
                self.emit_if_chain(last, e)
            }
            _ => false,
        }
    }

    fn emit_if_chain(&mut self, branch: &mut Value, e: &Emit) -> bool {
        set(branch, "_stockReturnsValue", json!(true));
        let mut emitted = false;
        if let Some(body) = branch["consequent"]["body"].as_array_mut() {
            if !body.is_empty() {
                let mut list = std::mem::take(body);
                emitted = self.emit_last_value(&mut list, e) || emitted;
                branch["consequent"]["body"] = Value::Array(list);
            }
        }
        match kind_of(&branch["alternate"]) {
            "BlockStatement" => {
                if let Some(body) = branch["alternate"]["body"].as_array_mut() {
                    if !body.is_empty() {
                        let mut list = std::mem::take(body);
                        emitted = self.emit_last_value(&mut list, e) || emitted;
                        branch["alternate"]["body"] = Value::Array(list);
                    }
                }
            }
            "IfStatement" => {
                let mut alternate = branch["alternate"].take();
                emitted = self.emit_if_chain(&mut alternate, e) || emitted;
                branch["alternate"] = alternate;
            }
            _ => {}
        }
        emitted
    }

    /// PineTS `_captureLoopValue`: a temp carrying the loop body's last value.
    fn capture_loop_value(&mut self, statements: &mut Vec<Value>) -> Option<String> {
        let n = statements.len();
        let loop_node = &mut statements[n - 1];
        if kind_of(&loop_node["body"]) != "BlockStatement" {
            return None;
        }
        let mut body = loop_node["body"]["body"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if body.is_empty() {
            return None;
        }
        let tmp = format!("__loopValue_{}", self.loop_values);
        self.loop_values += 1;
        if !self.emit_last_value(&mut body, &Emit::AssignTmp(tmp.clone())) {
            return None;
        }
        let reset = self.emit(&Emit::AssignTmp(tmp.clone()), ident("na"));
        body.insert(0, reset);
        statements[n - 1]["body"]["body"] = Value::Array(body);
        statements.insert(
            n - 1,
            json!({"type": "VariableDeclaration", "declarations": [declarator(ident(&tmp), ident("na"))], "kind": "let"}),
        );
        Some(tmp)
    }

    /// PineTS `_valueOfTrailingLoop`.
    fn value_of_trailing_loop(&mut self, statements: &mut Vec<Value>) {
        if let Some(last) = statements.last() {
            if matches!(kind_of(last), "ForStatement" | "WhileStatement") {
                self.emit_last_value(statements, &Emit::ExprStmt);
            }
        }
    }

    fn block_value(statements: &[Value]) -> Value {
        let Some(last) = statements.last() else {
            return literal(Value::Null);
        };
        match kind_of(last) {
            "ExpressionStatement" => last["expression"].clone(),
            "VariableDeclaration" => {
                match last["declarations"].as_array().and_then(|d| d.first()) {
                    Some(d) => d["id"].clone(),
                    None => literal(Value::Null),
                }
            }
            _ => literal(Value::Null),
        }
    }

    fn needs_iife(consequent: &[Value], alternate: &[Value]) -> bool {
        if consequent.len() > 1 || alternate.len() > 1 {
            return true;
        }
        let control = |list: &[Value]| {
            list.iter().any(|s| {
                matches!(
                    kind_of(s),
                    "IfStatement" | "ForStatement" | "WhileStatement" | "BlockStatement"
                )
            })
        };
        control(consequent) || control(alternate)
    }

    fn if_expr(&mut self, ie: &IfExpr, start: Pos) -> Value {
        let test = self.expr(&ie.test);
        let mut consequent = self.stmts(&ie.then, Ctx::Recorded);
        self.value_of_trailing_loop(&mut consequent);
        let mut v = match &ie.otherwise {
            Some(ElseExpr::If(nested)) => {
                let nested = self.expr(nested);
                if Self::needs_iife(&consequent, &[]) {
                    json!({
                        "type": "ConditionalExpression", "test": test, "consequent": block(consequent.clone()),
                        "alternate": nested, "needsIIFE": true, "consequentStmts": consequent, "alternateExpr": nested,
                    })
                } else {
                    conditional(&test, Self::block_value(&consequent), nested)
                }
            }
            other => {
                let mut alternate = Vec::new();
                if let Some(ElseExpr::Block(b)) = other {
                    alternate = self.stmts(b, Ctx::Recorded);
                    self.value_of_trailing_loop(&mut alternate);
                }
                if Self::needs_iife(&consequent, &alternate) {
                    json!({
                        "type": "ConditionalExpression", "test": test, "consequent": block(consequent.clone()),
                        "alternate": block(alternate.clone()), "needsIIFE": true,
                        "consequentStmts": consequent, "alternateStmts": alternate,
                    })
                } else {
                    let alt = if alternate.is_empty() {
                        literal(Value::Null)
                    } else {
                        Self::block_value(&alternate)
                    };
                    conditional(&test, Self::block_value(&consequent), alt)
                }
            }
        };
        set(&mut v, "_stockIfBlock", json!(true));
        set(&mut v, "_stockStart", pos(start));
        v
    }

    fn switch(&mut self, sw: &SwitchExpr, start: Pos) -> Value {
        let discriminant = sw
            .discriminant
            .as_ref()
            .map_or(Value::Null, |d| self.expr(d));
        let cases: Vec<Value> = sw
            .cases
            .iter()
            .map(|c| {
                let test = c.test.as_ref().map_or(Value::Null, |t| self.expr(t));
                let mut statements = self.stmts(&c.body, Ctx::Recorded);
                self.value_of_trailing_loop(&mut statements);
                let consequent = Self::block_value(&statements);
                json!({"type": "SwitchCase", "test": test, "consequent": consequent, "statements": statements})
            })
            .collect();
        json!({"type": "SwitchExpression", "discriminant": discriminant, "cases": cases, "_stockStart": pos(start)})
    }

    fn call(&mut self, callee: &Expr, generic: Option<&GenericArgs>, args: &[Arg]) -> Value {
        let mut callee_v = self.expr(callee);
        let callee_name = pinets_callee_name(callee, generic);
        if let Some(g) = generic {
            rewrite_generic(&mut callee_v, g);
        }
        let is_map_new = generic.is_some()
            && kind_of(&callee_v) == "MemberExpression"
            && callee_v["property"].get("name").and_then(Value::as_str) == Some("new")
            && callee_v["object"].get("name").and_then(Value::as_str) == Some("map");

        let name = callee_name.as_deref();
        let mut positional: Vec<Value> = Vec::new();
        let mut named: Vec<Value> = Vec::new();
        for arg in args {
            let mut value = self.expr(&arg.value);
            match &arg.name {
                Some(key) => {
                    let k = key.text.as_str();
                    if matches!(k, "calc_bars_count" | "timeframe_gaps" | "max_bars_back")
                        || name == Some("max_bars_back")
                    {
                        set(&mut value, "_stockArgumentStart", pos(arg.start));
                    }
                    named.push(json!({
                        "type": "Property",
                        "key": {"type": "Identifier", "name": k, "_pos": pos(key.pos)},
                        "value": value,
                        "kind": "init", "method": false, "shorthand": false, "computed": false,
                    }));
                }
                None => {
                    let n = positional.len();
                    let marked = name == Some("max_bars_back")
                        || (name == Some("indicator") && n == 6)
                        || (name == Some("strategy") && n == 9)
                        || (name == Some("request.security") && n == 7)
                        || (name == Some("request.security_lower_tf") && n == 6);
                    if marked {
                        set(&mut value, "_stockArgumentStart", pos(arg.start));
                    }
                    positional.push(value);
                }
            }
        }
        if !named.is_empty() {
            positional.push(json!({"type": "ObjectExpression", "properties": named}));
        }
        if is_map_new && positional.is_empty() {
            let top = generic.map(|g| g.top_level()).unwrap_or_default();
            if top.split(',').nth(1) == Some("string") {
                positional.push(literal(json!("string")));
            }
        }
        json!({"type": "CallExpression", "callee": callee_v, "arguments": positional})
    }

    pub fn expr(&mut self, e: &Expr) -> Value {
        let mut v = match &e.kind {
            ExprKind::Number { value, raw } => {
                json!({"type": "Literal", "value": number(*value), "raw": raw, "_pos": pos(e.pos)})
            }
            ExprKind::String { value, multiline } => {
                let mut v = json!({"type": "Literal", "value": value, "raw": null, "_stockColorLiteral": false});
                if !multiline {
                    set(&mut v, "_pos", pos(e.pos));
                }
                v
            }
            ExprKind::Bool(b) => {
                json!({"type": "Literal", "value": b, "raw": null, "_pos": pos(e.pos)})
            }
            ExprKind::Color { value, spelling } => json!({
                "type": "Literal", "value": value, "raw": null, "_stockColorLiteral": true,
                "_stockColorSpelling": spelling, "_pos": pos(e.pos),
            }),
            ExprKind::Ident { .. } => {
                json!({"type": "Identifier", "name": e.pinets_ident().unwrap(), "_pos": pos(e.pos)})
            }
            ExprKind::Unary { op, operand } => {
                let argument = self.expr(operand);
                let mut v = json!({"type": "UnaryExpression", "operator": op.pinets_operator(), "argument": argument, "prefix": true});
                if *op != UnaryOp::Not {
                    set(&mut v, "_pos", pos(e.pos));
                }
                v
            }
            ExprKind::Binary { op, left, right } => {
                let left = self.expr(left);
                let right = self.expr(right);
                binary(op.pinets_operator(), &left, &right)
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                let test = self.expr(test);
                let then = self.expr(then);
                let otherwise = self.expr(otherwise);
                conditional(&test, then, otherwise)
            }
            ExprKind::Member {
                object, property, ..
            } => {
                let object = self.expr(object);
                json!({"type": "MemberExpression", "object": object, "property": ident(property), "computed": false})
            }
            ExprKind::Index { object, index } => {
                let object = self.expr(object);
                let index = self.expr(index);
                json!({"type": "MemberExpression", "object": object, "property": index, "computed": true})
            }
            ExprKind::Call {
                callee,
                generic,
                args,
            } => self.call(callee, generic.as_ref(), args),
            ExprKind::Generic { target, generic } => {
                let mut v = self.expr(target);
                rewrite_generic(&mut v, generic);
                v
            }
            ExprKind::Tuple(elements) => {
                let elements: Vec<Value> = elements.iter().map(|x| self.expr(x)).collect();
                json!({"type": "ArrayExpression", "elements": elements, "_pos": pos(e.pos)})
            }
            ExprKind::If(ie) => self.if_expr(ie, e.pos),
            ExprKind::Switch(sw) => self.switch(sw, e.pos),
            ExprKind::ForRange(f) => self.for_range(f, true),
            ExprKind::ForIn(f) => self.for_in(f, true),
            ExprKind::While(w) => self.while_loop(w, true),
        };
        if let Some(g) = e.group_start {
            set(&mut v, "_stockGroupStart", pos(g));
        }
        v
    }
}

/// `{message, line, column, text}` of a syntax error.
pub fn error(e: &pine_syntax::SyntaxError) -> Value {
    let mut m = Map::new();
    m.insert("message".into(), json!(e.message));
    m.insert("line".into(), json!(e.line));
    m.insert("column".into(), json!(e.column));
    m.insert("text".into(), json!(e.text));
    Value::Object(m)
}
