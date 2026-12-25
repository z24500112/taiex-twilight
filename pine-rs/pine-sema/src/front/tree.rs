// SPDX-License-Identifier: AGPL-3.0-only
//
// The shape of the tree is that of PineTS 0.13.1's parser (Copyright (C)
// 2026 LuxAlgo) with this site's build-time changes.

//! The syntax tree as the JavaScript engine's compile-time passes see it:
//! PineTS builds JavaScript-shaped nodes while parsing (range loops as `for`
//! headers, `once` as a guarded flag, implicit returns, if-expressions as
//! conditionals), and the site's checks (`web/src/pine-*.ts`) walk those
//! nodes, record notes on them (`_stock…`) and rewrite them. This module
//! rebuilds that tree from the Rust one in an arena, sharing nodes where
//! PineTS shares them, so the checks can be ported walk for walk: which
//! error a script gets depends on the order of the walk.

use std::collections::HashMap;
use std::rc::Rc;

use pine_syntax::ast::{self, DeclMode, ElseExpr, Expr, ExprKind, Pos, Stmt, StmtKind};
use pine_syntax::js_number_to_string;

pub type Id = u32;

/// `node.type`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum K {
    Program,
    ExpressionStatement,
    VariableDeclaration,
    VariableDeclarator,
    FunctionDeclaration,
    TypeDefinition,
    /// A field of a type definition (a plain object whose `type` is the
    /// field's Pine type).
    Field,
    ImportDeclaration,
    BlockStatement,
    IfStatement,
    ForStatement,
    WhileStatement,
    ReturnStatement,
    AssignmentExpression,
    UpdateExpression,
    Identifier,
    Literal,
    BinaryExpression,
    UnaryExpression,
    ConditionalExpression,
    MemberExpression,
    CallExpression,
    ArrayExpression,
    ObjectExpression,
    Property,
    ArrayPattern,
    AssignmentPattern,
    SwitchExpression,
    SwitchCase,
}

/// A literal's value.
#[derive(Debug, Clone, PartialEq)]
pub enum Lit {
    Null,
    Bool(bool),
    Num(f64),
    Str(Rc<str>),
}

/// A node. Which slots a kind uses:
///
/// | kind | `name` | `a` | `b` | `c` | `d` | `list` | the rest |
/// |---|---|---|---|---|---|---|---|
/// | declaration | kind | | | | | declarations | |
/// | declarator | | id | init | | | | |
/// | function | | id | body | | | params | |
/// | type, field | name | default | | | | fields | |
/// | block, program | | | | | | body | |
/// | if, conditional | | test | consequent | alternate | | | `stmts`, `stmts2`, `extra`: the statement branches |
/// | for | | init | test | update | body | | |
/// | while | | test | body | | | | |
/// | assignment, binary, unary, update | operator | left | right | | | | |
/// | member | | object | property | | | | |
/// | call | | callee | | | | arguments | |
/// | property | | key | value | | | | |
/// | switch | | discriminant | | | | cases | |
/// | case | | test | consequent | | | | `stmts` |
#[derive(Debug, Clone)]
pub struct Node {
    pub k: K,
    pub name: Rc<str>,
    pub lit: Lit,
    pub raw: Option<Rc<str>>,
    pub computed: bool,
    pub a: Option<Id>,
    pub b: Option<Id>,
    pub c: Option<Id>,
    pub d: Option<Id>,
    pub list: Vec<Id>,
    pub stmts: Vec<Id>,
    pub stmts2: Vec<Id>,
    pub extra: Option<Id>,
    /// `varType` of a name or a declarator, a field's `type`.
    pub var_type: Option<Rc<str>>,
    pub return_type: Option<Rc<str>>,
    pub is_method: bool,
    pub exported: bool,
    /// `_pos`, `_stockStart`, `_stockGroupStart`, `_stockArgumentStart`.
    pub pos: Option<Pos>,
    pub start: Option<Pos>,
    pub group: Option<Pos>,
    pub argument_start: Option<Pos>,
    /// `_stockDot`: the `.` of a member, or of the call a linked name stands for.
    pub dot: Option<Pos>,
    /// `_stockWritten`: `alias.name` as the script wrote a linked call.
    pub written: Option<Rc<str>>,
    /// `_stockLibrary`: a declaration of an imported library.
    pub library: bool,
    /// `_stockMapTypes`: the types of `map.new<k, v>()`.
    pub map_types: Option<Rc<str>>,
    pub color_literal: bool,
    pub color_spelling: Option<Rc<str>>,
    /// `_sequence`.
    pub sequence: bool,
    /// `_enum`.
    pub is_enum: bool,
    /// `_stockIfBlock`, `needsIIFE`.
    pub if_block: bool,
    pub needs_iife: bool,
    /// `_stockReturnsValue`, `_stockLoopResult`.
    pub returns_value: bool,
    pub loop_result: bool,
    /// `isForIn`.
    pub for_in: bool,
    /// `_stockChartMode` (`runtime.calculation.mode`).
    pub chart_mode: bool,
    /// `_stockLowerCountError`: what a `calc_bars_count` of
    /// `request.security_lower_tf()` that changes from bar to bar gets.
    #[allow(clippy::type_complexity)]
    pub count_error: Option<Rc<(String, Option<Pos>)>>,
    /// `_stockRequestMode` of a function of a library: whether it has
    /// `dynamic_requests`.
    pub request_mode: Option<bool>,
    /// `_stockImportedFunction`: a call of a library's function from outside,
    /// which an overload that is not exported does not answer.
    pub imported_call: bool,
    /// Where the Rust node it comes from starts (the key the lowering finds
    /// the notes with).
    pub at: Pos,
}

impl Node {
    pub fn new(k: K) -> Node {
        Node {
            k,
            name: Rc::from(""),
            lit: Lit::Null,
            raw: None,
            computed: false,
            a: None,
            b: None,
            c: None,
            d: None,
            list: Vec::new(),
            stmts: Vec::new(),
            stmts2: Vec::new(),
            extra: None,
            var_type: None,
            return_type: None,
            is_method: false,
            exported: false,
            pos: None,
            start: None,
            group: None,
            argument_start: None,
            dot: None,
            written: None,
            library: false,
            map_types: None,
            color_literal: false,
            color_spelling: None,
            sequence: false,
            is_enum: false,
            if_block: false,
            needs_iife: false,
            returns_value: false,
            loop_result: false,
            for_in: false,
            chart_mode: false,
            count_error: None,
            request_mode: None,
            imported_call: false,
            at: Pos::default(),
        }
    }
}

pub struct Tree {
    pub nodes: Vec<Node>,
    pub root: Id,
}

impl std::ops::Index<Id> for Tree {
    type Output = Node;
    fn index(&self, id: Id) -> &Node {
        &self.nodes[id as usize]
    }
}

impl std::ops::IndexMut<Id> for Tree {
    fn index_mut(&mut self, id: Id) -> &mut Node {
        &mut self.nodes[id as usize]
    }
}

impl Tree {
    pub fn push(&mut self, node: Node) -> Id {
        self.nodes.push(node);
        (self.nodes.len() - 1) as Id
    }

    pub fn ident(&mut self, name: &str) -> Id {
        let mut n = Node::new(K::Identifier);
        n.name = Rc::from(name);
        self.push(n)
    }

    pub fn literal(&mut self, lit: Lit) -> Id {
        let mut n = Node::new(K::Literal);
        n.lit = lit;
        self.push(n)
    }

    pub fn object(&mut self, properties: Vec<Id>) -> Id {
        let mut n = Node::new(K::ObjectExpression);
        n.list = properties;
        self.push(n)
    }

    pub fn property(&mut self, key: &str, value: Id) -> Id {
        let k = self.ident(key);
        let mut n = Node::new(K::Property);
        n.a = Some(k);
        n.b = Some(value);
        self.push(n)
    }

    /// The name of an identifier node.
    pub fn ident_name(&self, id: Option<Id>) -> Option<&str> {
        let n = &self[id?];
        (n.k == K::Identifier).then_some(&*n.name)
    }

    /// A member call's object and property names (`ta`, `sma`) when the
    /// object is a name and the property is not computed.
    pub fn member_names(&self, callee: Id) -> Option<(&str, &str)> {
        let n = &self[callee];
        if n.k != K::MemberExpression || n.computed {
            return None;
        }
        Some((self.ident_name(n.a)?, self.ident_name(n.b)?))
    }

    /// `Mo` (`dottedName`): a chain of names (`color.red`).
    pub fn dotted(&self, id: Id) -> Option<String> {
        let n = &self[id];
        match n.k {
            K::Identifier => Some(n.name.to_string()),
            K::MemberExpression if !n.computed => {
                let property = self.ident_name(n.b)?;
                let object = self.dotted(n.a?)?;
                Some(format!("{object}.{property}"))
            }
            _ => None,
        }
    }

    /// `Vn` (`startPos`).
    pub fn start_pos(&self, id: Id) -> Option<Pos> {
        let n = &self[id];
        match n.k {
            K::Identifier | K::Literal | K::UnaryExpression | K::ArrayExpression => n.pos,
            K::MemberExpression
            | K::CallExpression
            | K::BinaryExpression
            | K::ConditionalExpression => self.start_pos(n.a?),
            _ => None,
        }
    }

    /// How many members, histories and calls are written after the leftmost
    /// name: with [`Node::at`] it tells the links of a chain apart.
    pub fn links(&self, id: Id) -> u32 {
        let mut n = &self[id];
        let mut links = 0;
        while let (K::MemberExpression | K::CallExpression, Some(a)) = (n.k, n.a) {
            links += 1;
            n = &self[a];
        }
        links
    }

    /// The leftmost object of a callee's `_pos` (`j_`).
    pub fn leftmost_pos(&self, id: Id) -> Option<Pos> {
        let mut n = &self[id];
        while n.k == K::MemberExpression {
            n = &self[n.a?];
        }
        n.pos
    }

    /// `Object.entries(node)`: the child nodes in the order of the
    /// properties PineTS's constructors assign, with their key.
    /// `consequentStmts`, `alternateStmts`, `alternateExpr` are skipped, as
    /// the site's checks skip them ([`Tree::all_children`] has them).
    pub fn children(&self, id: Id) -> Vec<(&'static str, Id)> {
        let n = &self[id];
        let mut out: Vec<(&'static str, Id)> = Vec::with_capacity(4 + n.list.len());
        let one = |out: &mut Vec<(&'static str, Id)>, key: &'static str, id: Option<Id>| {
            if let Some(id) = id {
                out.push((key, id));
            }
        };
        let many = |out: &mut Vec<(&'static str, Id)>, key: &'static str, ids: &[Id]| {
            out.extend(ids.iter().map(|id| (key, *id)));
        };
        match n.k {
            K::ExpressionStatement => one(&mut out, "expression", n.a),
            K::VariableDeclarator => {
                one(&mut out, "id", n.a);
                one(&mut out, "init", n.b);
            }
            K::FunctionDeclaration => {
                one(&mut out, "id", n.a);
                many(&mut out, "params", &n.list);
                one(&mut out, "body", n.b);
            }
            K::Field => one(&mut out, "defaultValue", n.a),
            K::IfStatement | K::ConditionalExpression => {
                one(&mut out, "test", n.a);
                one(&mut out, "consequent", n.b);
                one(&mut out, "alternate", n.c);
            }
            K::ForStatement => {
                one(&mut out, "init", n.a);
                one(&mut out, "test", n.b);
                one(&mut out, "update", n.c);
                one(&mut out, "body", n.d);
            }
            K::WhileStatement => {
                one(&mut out, "test", n.a);
                one(&mut out, "body", n.b);
            }
            K::ReturnStatement | K::UpdateExpression | K::UnaryExpression => {
                one(&mut out, "argument", n.a)
            }
            K::AssignmentExpression | K::BinaryExpression | K::AssignmentPattern => {
                one(&mut out, "left", n.a);
                one(&mut out, "right", n.b);
            }
            K::MemberExpression => {
                one(&mut out, "object", n.a);
                one(&mut out, "property", n.b);
            }
            K::CallExpression => {
                one(&mut out, "callee", n.a);
                many(&mut out, "arguments", &n.list);
            }
            K::Property => {
                one(&mut out, "key", n.a);
                one(&mut out, "value", n.b);
            }
            K::SwitchExpression => {
                one(&mut out, "discriminant", n.a);
                many(&mut out, "cases", &n.list);
            }
            K::SwitchCase => {
                one(&mut out, "test", n.a);
                one(&mut out, "consequent", n.b);
                many(&mut out, "statements", &n.stmts);
            }
            K::Program | K::BlockStatement => many(&mut out, "body", &n.list),
            K::VariableDeclaration => many(&mut out, "declarations", &n.list),
            K::TypeDefinition => many(&mut out, "fields", &n.list),
            K::ArrayExpression | K::ArrayPattern => many(&mut out, "elements", &n.list),
            K::ObjectExpression => many(&mut out, "properties", &n.list),
            K::ImportDeclaration | K::Identifier | K::Literal => {}
        }
        out
    }

    /// [`Tree::children`] with the statement branches of an if-expression.
    pub fn all_children(&self, id: Id) -> Vec<(&'static str, Id)> {
        let mut out = self.children(id);
        let n = &self[id];
        if n.k == K::ConditionalExpression {
            out.extend(n.stmts.iter().map(|s| ("consequentStmts", *s)));
            out.extend(n.stmts2.iter().map(|s| ("alternateStmts", *s)));
            out.extend(n.extra.map(|s| ("alternateExpr", s)));
        }
        out
    }

    /// The argument list's trailing object (the named arguments).
    pub fn named(&self, args: &[Id]) -> Option<Id> {
        let last = *args.last()?;
        (self[last].k == K::ObjectExpression).then_some(last)
    }

    /// `property.key.name`.
    pub fn key(&self, property: Id) -> &str {
        self.ident_name(self[property].a).unwrap_or("")
    }

    /// `structuredClone(node)`: a deep copy (nodes shared inside stay
    /// shared); `map` holds the copy of every node.
    pub fn clone_deep(&mut self, id: Id, map: &mut HashMap<Id, Id>) -> Id {
        if let Some(copy) = map.get(&id) {
            return *copy;
        }
        let mut n = self[id].clone();
        let new = self.push(n.clone());
        map.insert(id, new);
        for slot in [&mut n.a, &mut n.b, &mut n.c, &mut n.d, &mut n.extra] {
            if let Some(x) = *slot {
                *slot = Some(self.clone_deep(x, map));
            }
        }
        for list in [&mut n.list, &mut n.stmts, &mut n.stmts2] {
            for x in list.iter_mut() {
                *x = self.clone_deep(*x, map);
            }
        }
        self[new] = n;
        new
    }

    pub fn build(body: &[Stmt]) -> Tree {
        let mut t = Tree {
            nodes: Vec::new(),
            root: 0,
        };
        t.root = t.add(body);
        t
    }

    /// The nodes of another text (a library): its program.
    pub fn add(&mut self, body: &[Stmt]) -> Id {
        let nodes = std::mem::take(&mut self.nodes);
        let mut b = Builder {
            t: Tree {
                nodes,
                root: self.root,
            },
            loop_values: 0,
            onces: 0,
            loops: 0,
        };
        let body: Vec<Id> = body.iter().map(|s| b.stmt(s, true)).collect();
        let mut root = Node::new(K::Program);
        root.list = body;
        let root = b.t.push(root);
        self.nodes = b.t.nodes;
        root
    }
}

#[derive(Clone)]
enum Emit {
    Return,
    /// `tmp = value` with `_stockLoopResult`.
    Assign(String),
    Statement,
}

struct Builder {
    t: Tree,
    loop_values: usize,
    onces: usize,
    loops: usize,
}

impl Builder {
    fn node(&mut self, k: K, a: Option<Id>, b: Option<Id>) -> Id {
        let mut n = Node::new(k);
        n.a = a;
        n.b = b;
        self.t.push(n)
    }

    fn op(&mut self, k: K, op: &str, a: Id, b: Option<Id>) -> Id {
        let id = self.node(k, Some(a), b);
        self.t[id].name = Rc::from(op);
        id
    }

    fn list_of(&mut self, k: K, list: Vec<Id>) -> Id {
        let mut n = Node::new(k);
        n.list = list;
        self.t.push(n)
    }

    fn declarator(&mut self, id: Id, init: Id, ty: Option<&str>) -> Id {
        let d = self.node(K::VariableDeclarator, Some(id), Some(init));
        self.t[d].var_type = ty.map(Rc::from);
        d
    }

    fn declaration(&mut self, declarations: Vec<Id>, kind: &str) -> Id {
        let id = self.list_of(K::VariableDeclaration, declarations);
        self.t[id].name = Rc::from(kind);
        id
    }

    fn conditional(&mut self, test: Id, consequent: Id, alternate: Id) -> Id {
        let id = self.node(K::ConditionalExpression, Some(test), Some(consequent));
        self.t[id].c = Some(alternate);
        id
    }

    fn statement_of(&mut self, expression: Id) -> Id {
        self.node(K::ExpressionStatement, Some(expression), None)
    }

    fn stmts(&mut self, list: &[Stmt]) -> Vec<Id> {
        list.iter().map(|s| self.stmt(s, true)).collect()
    }

    fn block(&mut self, list: &[Stmt]) -> Id {
        let body = self.stmts(list);
        self.list_of(K::BlockStatement, body)
    }

    /// `recorded`: parsed by `parseStatement`, which records `_stockStart`
    /// (not on the direct statements of a function body).
    fn stmt(&mut self, s: &Stmt, recorded: bool) -> Id {
        let id = match &s.kind {
            StmtKind::Expr(e) => {
                let e = self.expr(e);
                self.statement_of(e)
            }
            StmtKind::Assign(a) => {
                let left = self.expr(&a.target);
                let right = self.expr(&a.value);
                let e = self.op(
                    K::AssignmentExpression,
                    a.op.pinets_operator(),
                    left,
                    Some(right),
                );
                self.statement_of(e)
            }
            StmtKind::VarDecl(d) => self.var_decl(d),
            StmtKind::Tuple(t) => {
                let elements: Vec<Id> = t
                    .names
                    .iter()
                    .map(|n| {
                        let id = self.t.ident(&n.pinets_name());
                        self.t[id].at = n.pos;
                        self.t[id].pos = Some(n.pos);
                        id
                    })
                    .collect();
                let pattern = self.list_of(K::ArrayPattern, elements);
                self.t[pattern].pos = Some(t.open);
                let init = self.expr(&t.init);
                let d = self.declarator(pattern, init, None);
                self.declaration(vec![d], "const")
            }
            StmtKind::Function(f) => self.function(f),
            StmtKind::Type(t) => {
                let fields: Vec<Id> = t
                    .fields
                    .iter()
                    .map(|f| {
                        let ty = match &f.ty {
                            Some(ty) => ty.clone(),
                            None => field_type(f.default.as_ref()).to_string(),
                        };
                        let default = f.default.as_ref().map(|d| self.expr(d));
                        let id = self.node(K::Field, default, None);
                        self.t[id].name = Rc::from(f.name.text.as_str());
                        self.t[id].var_type = Some(Rc::from(ty));
                        id
                    })
                    .collect();
                let id = self.list_of(K::TypeDefinition, fields);
                self.t[id].name = Rc::from(t.name.text.as_str());
                self.t[id].exported = t.exported;
                id
            }
            StmtKind::Enum(e) => {
                let properties: Vec<Id> = e
                    .members
                    .iter()
                    .map(|m| {
                        let title = m.title.clone().unwrap_or_else(|| m.name.text.clone());
                        let value = self.t.literal(Lit::Str(Rc::from(title)));
                        let p = self.t.property(&m.name.text, value);
                        let key = self.t[p].a.expect("a key");
                        self.t[key].pos = Some(m.name.pos);
                        p
                    })
                    .collect();
                let object = self.t.object(properties);
                let name = self.t.ident(&e.name.text);
                let d = self.declarator(name, object, None);
                let d = self.declaration(vec![d], "const");
                self.t[d].is_enum = true;
                self.t[d].exported = e.exported;
                d
            }
            StmtKind::Import(i) => {
                let id = self.node(K::ImportDeclaration, None, None);
                self.t[id].name = Rc::from(i.alias.as_str());
                id
            }
            StmtKind::If(i) => self.if_stmt(i),
            StmtKind::ForRange(f) => self.for_range(f),
            StmtKind::ForIn(f) => self.for_in(f),
            StmtKind::While(w) => self.while_loop(w),
            StmtKind::Break => {
                let e = self.t.ident("break");
                self.statement_of(e)
            }
            StmtKind::Continue => {
                let e = self.t.ident("continue");
                self.statement_of(e)
            }
            StmtKind::Once(o) => self.once(o),
            StmtKind::Sequence(list) => {
                let b = self.block(list);
                self.t[b].sequence = true;
                b
            }
        };
        if matches!(s.kind, StmtKind::VarDecl(_)) {
            self.t[id].at = s.start;
        }
        if recorded && !matches!(s.kind, StmtKind::Import(_) | StmtKind::Sequence(_)) {
            self.t[id].start = Some(s.start);
        }
        id
    }

    /// The counter of a loop, a name of a `for … in`.
    fn target(&mut self, n: &ast::Name) -> Id {
        let id = self.t.ident(&n.text);
        self.t[id].pos = Some(n.pos);
        self.t[id].at = n.pos;
        id
    }

    fn var_decl(&mut self, d: &ast::VarDecl) -> Id {
        let declarations: Vec<Id> = d
            .declarators
            .iter()
            .map(|decl| {
                let id = self.t.ident(&decl.name.pinets_name());
                match &decl.ty {
                    Some(ty) => self.t[id].var_type = Some(Rc::from(ty.as_str())),
                    None if d.mode == DeclMode::Plain => {
                        // `x = v`: the declared name is the parsed identifier.
                        self.t[id].pos = Some(decl.name.pos);
                        self.t[id].group = decl.name.group_start;
                    }
                    None => {}
                }
                self.t[id].at = decl.name.pos;
                let init = self.expr(&decl.init);
                let x = self.declarator(id, init, decl.ty.as_deref());
                self.t[x].at = decl.name.pos;
                x
            })
            .collect();
        self.declaration(declarations, d.mode.pinets_kind())
    }

    fn function(&mut self, f: &ast::FunctionDecl) -> Id {
        let params: Vec<Id> = f
            .params
            .iter()
            .map(|p| {
                let id = self.t.ident(&p.name.text);
                self.t[id].var_type = p.ty.as_deref().map(Rc::from);
                self.t[id].at = p.name.pos;
                match &p.default {
                    Some(d) => {
                        let right = self.expr(d);
                        self.node(K::AssignmentPattern, Some(id), Some(right))
                    }
                    None => id,
                }
            })
            .collect();
        let mut body: Vec<Id> = f.body.iter().map(|s| self.stmt(s, false)).collect();
        if !body.is_empty() {
            self.emit_last_value(&mut body, &Emit::Return);
        }
        let id = self.t.ident(&f.name.text);
        self.t[id].is_method = f.method;
        self.t[id].return_type = f.return_type.as_deref().map(Rc::from);
        self.t[id].at = f.name.pos;
        let block = self.list_of(K::BlockStatement, body);
        let n = self.node(K::FunctionDeclaration, Some(id), Some(block));
        self.t[n].list = params;
        self.t[n].return_type = f.return_type.as_deref().map(Rc::from);
        self.t[n].exported = f.exported;
        self.t[n].at = f.name.pos;
        n
    }

    fn if_stmt(&mut self, i: &ast::IfStmt) -> Id {
        let test = self.expr(&i.test);
        let consequent = self.block(&i.then);
        let alternate = match i.otherwise.as_deref() {
            None => None,
            Some(ast::Else::If(nested)) => Some(self.if_stmt(nested)),
            Some(ast::Else::Block(b)) => Some(self.block(b)),
        };
        let id = self.node(K::IfStatement, Some(test), Some(consequent));
        self.t[id].c = alternate;
        self.t[id].start = Some(i.start);
        self.t[id].at = i.start;
        id
    }

    /// `parseForStatement` with the site's header (`rangeHeader`): `for (let
    /// i = from, [__for_read$N = to,] __for_up = i <= to[, __for_step$N =
    /// step]; …)`, the counter and a plain bound shared between the parts.
    fn for_range(&mut self, f: &ast::ForRange) -> Id {
        let var = self.target(&f.var);
        let from = self.expr(&f.from);
        let to = self.expr(&f.to);
        let step = f.step.as_ref().map(|s| self.expr(s));
        let body = self.block(&f.body);
        let n = self.loops;
        self.loops += 1;
        let up = self.t.ident(&format!("__for_up{n}"));
        let read = (!matches!(self.t[to].k, K::Identifier | K::Literal))
            .then(|| self.t.ident(&format!("__for_read${n}")));
        let bound = match read {
            Some(read) => self.node(K::CallExpression, Some(read), None),
            None => to,
        };
        let mut parts = vec![self.declarator(var, from, None)];
        if let Some(read) = read {
            parts.push(self.declarator(read, to, None));
        }
        let first = self.op(K::BinaryExpression, "<=", var, Some(bound));
        parts.push(self.declarator(up, first, None));
        let step_name = step.map(|s| {
            let name = self.t.ident(&format!("__for_step${n}"));
            parts.push(self.declarator(name, s, None));
            name
        });
        let le = self.op(K::BinaryExpression, "<=", var, Some(bound));
        let ge = self.op(K::BinaryExpression, ">=", var, Some(bound));
        let test = self.conditional(up, le, ge);
        let (add, sub) = match step_name {
            Some(step) => (
                self.op(K::AssignmentExpression, "+=", var, Some(step)),
                self.op(K::AssignmentExpression, "-=", var, Some(step)),
            ),
            None => (
                self.op(K::UpdateExpression, "++", var, None),
                self.op(K::UpdateExpression, "--", var, None),
            ),
        };
        let update = self.conditional(up, add, sub);
        let init = self.declaration(parts, "let");
        let id = self.node(K::ForStatement, Some(init), Some(test));
        self.t[id].c = Some(update);
        self.t[id].d = Some(body);
        id
    }

    fn for_in(&mut self, f: &ast::ForIn) -> Id {
        let target = match &f.target {
            ast::ForTarget::Name(n) => self.target(n),
            ast::ForTarget::Tuple(names) => {
                let elements = names.iter().map(|n| self.target(n)).collect();
                self.list_of(K::ArrayPattern, elements)
            }
        };
        let iterable = self.expr(&f.iterable);
        let body = self.block(&f.body);
        let d = self.declarator(target, iterable, None);
        let init = self.declaration(vec![d], "const");
        let id = self.node(K::ForStatement, Some(init), None);
        self.t[id].d = Some(body);
        self.t[id].for_in = true;
        id
    }

    fn while_loop(&mut self, w: &ast::While) -> Id {
        let test = self.expr(&w.test);
        let body = self.block(&w.body);
        self.node(K::WhileStatement, Some(test), Some(body))
    }

    fn once(&mut self, o: &ast::Once) -> Id {
        let test = o.test.as_ref().map(|t| self.expr(t));
        let body = self.block(&o.body);
        let flag = format!("__once_{}", self.onces);
        self.onces += 1;
        let id = self.t.ident(&flag);
        self.t[id].var_type = Some(Rc::from("bool"));
        let no = self.t.literal(Lit::Bool(false));
        let d = self.declarator(id, no, Some("bool"));
        let decl = self.declaration(vec![d], "var");
        let target = self.t.ident(&flag);
        let yes = self.t.literal(Lit::Bool(true));
        let set = self.op(K::AssignmentExpression, "=", target, Some(yes));
        let set = self.statement_of(set);
        self.t[body].list.insert(0, set);
        let run = match test {
            Some(test) => {
                let i = self.node(K::IfStatement, Some(test), Some(body));
                self.list_of(K::BlockStatement, vec![i])
            }
            None => body,
        };
        let name = self.t.ident(&flag);
        let not = self.op(K::UnaryExpression, "!", name, None);
        let guard = self.node(K::IfStatement, Some(not), Some(run));
        let b = self.list_of(K::BlockStatement, vec![decl, guard]);
        self.t[b].sequence = true;
        b
    }

    fn emit(&mut self, e: &Emit, value: Id) -> Id {
        match e {
            Emit::Return => self.node(K::ReturnStatement, Some(value), None),
            Emit::Assign(tmp) => {
                let name = self.t.ident(tmp);
                let a = self.op(K::AssignmentExpression, "=", name, Some(value));
                self.t[a].loop_result = true;
                self.statement_of(a)
            }
            Emit::Statement => self.statement_of(value),
        }
    }

    /// `return name` (or its like) after the statement that sets it.
    fn emit_name(&mut self, statements: &mut Vec<Id>, e: &Emit, name: &str) {
        let value = self.t.ident(name);
        let v = self.emit(e, value);
        statements.push(v);
    }

    /// PineTS `_emitLastValue`.
    fn emit_last_value(&mut self, statements: &mut Vec<Id>, e: &Emit) -> bool {
        let last = *statements.last().expect("statements");
        match self.t[last].k {
            K::ForStatement | K::WhileStatement => match self.capture_loop_value(statements) {
                Some(tmp) => {
                    self.emit_name(statements, e, &tmp);
                    true
                }
                None => false,
            },
            K::ExpressionStatement => {
                let expr = self.t[last].a.expect("an expression");
                let n = &self.t[expr];
                if n.k == K::Identifier && matches!(&*n.name, "break" | "continue") {
                    return false;
                }
                let target = (n.k == K::AssignmentExpression)
                    .then(|| self.t.ident_name(n.a).map(str::to_string))
                    .flatten();
                match target {
                    Some(name) => self.emit_name(statements, e, &name),
                    None => {
                        let v = self.emit(e, expr);
                        *statements.last_mut().expect("a statement") = v;
                    }
                }
                true
            }
            K::VariableDeclaration => {
                let d = *self.t[last].list.last().expect("a declarator");
                match self.t.ident_name(self.t[d].a).map(str::to_string) {
                    Some(name) => {
                        self.emit_name(statements, e, &name);
                        true
                    }
                    None => false,
                }
            }
            K::IfStatement => {
                let mut emitted = false;
                let mut branch = Some(last);
                while let Some(s) = branch {
                    self.t[s].returns_value = true;
                    let alternate = self.t[s].c;
                    let block = alternate.filter(|a| self.t[*a].k == K::BlockStatement);
                    for body in [self.t[s].b, block].into_iter().flatten() {
                        if self.t[body].list.is_empty() {
                            continue;
                        }
                        let mut list = std::mem::take(&mut self.t[body].list);
                        emitted |= self.emit_last_value(&mut list, e);
                        self.t[body].list = list;
                    }
                    branch = alternate.filter(|a| self.t[*a].k == K::IfStatement);
                }
                emitted
            }
            _ => false,
        }
    }

    /// PineTS `_captureLoopValue`.
    fn capture_loop_value(&mut self, statements: &mut Vec<Id>) -> Option<String> {
        let at = statements.len() - 1;
        let l = statements[at];
        let body = match self.t[l].k {
            K::ForStatement => self.t[l].d,
            _ => self.t[l].b,
        }?;
        if self.t[body].k != K::BlockStatement || self.t[body].list.is_empty() {
            return None;
        }
        let tmp = format!("__loopValue_{}", self.loop_values);
        self.loop_values += 1;
        let emit = Emit::Assign(tmp.clone());
        let mut list = std::mem::take(&mut self.t[body].list);
        let emitted = self.emit_last_value(&mut list, &emit);
        if emitted {
            let na = self.t.ident("na");
            let reset = self.emit(&emit, na);
            list.insert(0, reset);
        }
        self.t[body].list = list;
        if !emitted {
            return None;
        }
        let name = self.t.ident(&tmp);
        let na = self.t.ident("na");
        let d = self.declarator(name, na, None);
        let d = self.declaration(vec![d], "let");
        statements.insert(at, d);
        Some(tmp)
    }

    /// PineTS `_valueOfTrailingLoop`.
    fn value_of_trailing_loop(&mut self, statements: &mut Vec<Id>) {
        if let Some(last) = statements.last() {
            if matches!(self.t[*last].k, K::ForStatement | K::WhileStatement) {
                self.emit_last_value(statements, &Emit::Statement);
            }
        }
    }

    /// PineTS `getBlockValue`.
    fn block_value(&mut self, statements: &[Id]) -> Id {
        if let Some(last) = statements.last() {
            let n = &self.t[*last];
            match n.k {
                K::ExpressionStatement => return n.a.expect("an expression"),
                K::VariableDeclaration => return self.t[n.list[0]].a.expect("a declared name"),
                _ => {}
            }
        }
        self.t.literal(Lit::Null)
    }

    fn needs_iife(&self, consequent: &[Id], alternate: &[Id]) -> bool {
        let control = |list: &[Id]| {
            list.iter().any(|s| {
                matches!(
                    self.t[*s].k,
                    K::IfStatement | K::ForStatement | K::WhileStatement | K::BlockStatement
                )
            })
        };
        consequent.len() > 1 || alternate.len() > 1 || control(consequent) || control(alternate)
    }

    fn if_expr(&mut self, ie: &ast::IfExpr, start: Pos) -> Id {
        let test = self.expr(&ie.test);
        let mut consequent = self.stmts(&ie.then);
        self.value_of_trailing_loop(&mut consequent);
        let id = match &ie.otherwise {
            Some(ElseExpr::If(nested)) => {
                let nested = self.expr(nested);
                if self.needs_iife(&consequent, &[]) {
                    let b = self.list_of(K::BlockStatement, consequent.clone());
                    let c = self.conditional(test, b, nested);
                    self.t[c].needs_iife = true;
                    self.t[c].stmts = consequent;
                    self.t[c].extra = Some(nested);
                    c
                } else {
                    let value = self.block_value(&consequent);
                    self.conditional(test, value, nested)
                }
            }
            other => {
                let mut alternate = Vec::new();
                if let Some(ElseExpr::Block(b)) = other {
                    alternate = self.stmts(b);
                    self.value_of_trailing_loop(&mut alternate);
                }
                if self.needs_iife(&consequent, &alternate) {
                    let b = self.list_of(K::BlockStatement, consequent.clone());
                    let a = self.list_of(K::BlockStatement, alternate.clone());
                    let c = self.conditional(test, b, a);
                    self.t[c].needs_iife = true;
                    self.t[c].stmts = consequent;
                    self.t[c].stmts2 = alternate;
                    c
                } else {
                    let value = self.block_value(&consequent);
                    let other = self.block_value(&alternate);
                    self.conditional(test, value, other)
                }
            }
        };
        self.t[id].if_block = true;
        self.t[id].start = Some(start);
        id
    }

    fn switch(&mut self, sw: &ast::SwitchExpr, start: Pos) -> Id {
        let discriminant = sw.discriminant.as_ref().map(|d| self.expr(d));
        let cases: Vec<Id> = sw
            .cases
            .iter()
            .map(|c| {
                let test = c.test.as_ref().map(|t| self.expr(t));
                let mut statements = self.stmts(&c.body);
                self.value_of_trailing_loop(&mut statements);
                let consequent = self.block_value(&statements);
                let id = self.node(K::SwitchCase, test, Some(consequent));
                self.t[id].stmts = statements;
                id
            })
            .collect();
        let id = self.node(K::SwitchExpression, discriminant, None);
        self.t[id].list = cases;
        self.t[id].start = Some(start);
        id
    }

    fn call(&mut self, callee: &Expr, generic: Option<&ast::GenericArgs>, args: &[ast::Arg]) -> Id {
        let callee_id = self.expr(callee);
        let name = ast::pinets_callee_name(callee, generic);
        if let Some(g) = generic {
            self.rewrite_generic(callee_id, g);
        }
        let name = name.as_deref();
        let is_map_new = generic.is_some() && name == Some("map.new");
        let mut positional: Vec<Id> = Vec::new();
        let mut named: Vec<Id> = Vec::new();
        for arg in args {
            let value = self.expr(&arg.value);
            match &arg.name {
                Some(key) => {
                    let k = key.text.as_str();
                    if matches!(k, "calc_bars_count" | "timeframe_gaps" | "max_bars_back")
                        || name == Some("max_bars_back")
                    {
                        self.t[value].argument_start = Some(arg.start);
                    }
                    let p = self.t.property(k, value);
                    let key_id = self.t[p].a.expect("a key");
                    self.t[key_id].pos = Some(key.pos);
                    named.push(p);
                }
                None => {
                    let n = positional.len();
                    if name == Some("max_bars_back")
                        || (name == Some("indicator") && n == 6)
                        || (name == Some("strategy") && n == 9)
                        || (name == Some("request.security") && n == 7)
                        || (name == Some("request.security_lower_tf") && n == 6)
                    {
                        self.t[value].argument_start = Some(arg.start);
                    }
                    positional.push(value);
                }
            }
        }
        if !named.is_empty() {
            let o = self.t.object(named);
            positional.push(o);
        }
        if is_map_new && positional.is_empty() {
            // The site's patch: every top-level type, value type first.
            let top = generic.map(|g| g.top_level()).unwrap_or_default();
            for t in top.split(',').rev() {
                let t = self.t.literal(Lit::Str(Rc::from(t.trim())));
                positional.push(t);
            }
        }
        let id = self.node(K::CallExpression, Some(callee_id), None);
        self.t[id].list = positional;
        if is_map_new {
            self.t[id].map_types = generic.map(|g| Rc::from(g.top_level()));
        }
        id
    }

    /// `array.new<float>` → `array.new_float`.
    fn rewrite_generic(&mut self, callee: Id, generic: &ast::GenericArgs) {
        if !matches!(
            self.t.member_names(callee),
            Some(("array" | "matrix", "new"))
        ) {
            return;
        }
        if let Some(first) = generic.first_name() {
            if ast::PINETS_KNOWN_GENERIC_TYPES.contains(&first) {
                let p = self.t.ident(&format!("new_{first}"));
                self.t[callee].b = Some(p);
            }
        }
    }

    fn expr(&mut self, e: &Expr) -> Id {
        let id = match &e.kind {
            ExprKind::Number { value, raw } => {
                let id = self.t.literal(Lit::Num(*value));
                self.t[id].raw = Some(Rc::from(raw.as_str()));
                self.t[id].pos = Some(e.pos);
                id
            }
            ExprKind::String { value, multiline } => {
                let id = self.t.literal(Lit::Str(Rc::from(value.as_str())));
                if !multiline {
                    self.t[id].pos = Some(e.pos);
                }
                id
            }
            ExprKind::Bool(b) => {
                let id = self.t.literal(Lit::Bool(*b));
                self.t[id].pos = Some(e.pos);
                id
            }
            ExprKind::Color { value, spelling } => {
                let id = self.t.literal(Lit::Str(Rc::from(value.as_str())));
                self.t[id].pos = Some(e.pos);
                self.t[id].color_literal = true;
                self.t[id].color_spelling = Some(Rc::from(spelling.as_str()));
                id
            }
            ExprKind::Ident { .. } => {
                let id = self.t.ident(&e.pinets_ident().expect("a name"));
                self.t[id].pos = Some(e.pos);
                id
            }
            ExprKind::Unary { op, operand } => {
                let argument = self.expr(operand);
                let id = self.op(K::UnaryExpression, op.pinets_operator(), argument, None);
                if *op != ast::UnaryOp::Not {
                    self.t[id].pos = Some(e.pos);
                }
                id
            }
            ExprKind::Binary { op, left, right } => {
                let left = self.expr(left);
                let right = self.expr(right);
                self.op(K::BinaryExpression, op.pinets_operator(), left, Some(right))
            }
            ExprKind::Ternary {
                test,
                then,
                otherwise,
            } => {
                let test = self.expr(test);
                let then = self.expr(then);
                let otherwise = self.expr(otherwise);
                self.conditional(test, then, otherwise)
            }
            ExprKind::Member {
                object,
                property,
                dot,
            } => {
                let object = self.expr(object);
                let property = self.t.ident(property);
                let id = self.node(K::MemberExpression, Some(object), Some(property));
                self.t[id].dot = Some(*dot);
                id
            }
            ExprKind::Index { object, index } => {
                let object = self.expr(object);
                let index = self.expr(index);
                let id = self.node(K::MemberExpression, Some(object), Some(index));
                self.t[id].computed = true;
                id
            }
            ExprKind::Call {
                callee,
                generic,
                args,
            } => self.call(callee, generic.as_ref(), args),
            ExprKind::Generic { target, generic } => {
                let id = self.expr(target);
                self.rewrite_generic(id, generic);
                id
            }
            ExprKind::Tuple(elements) => {
                let elements: Vec<Id> = elements.iter().map(|x| self.expr(x)).collect();
                let id = self.list_of(K::ArrayExpression, elements);
                self.t[id].pos = Some(e.pos);
                id
            }
            ExprKind::If(ie) => self.if_expr(ie, e.pos),
            ExprKind::Switch(sw) => self.switch(sw, e.pos),
            ExprKind::ForRange(f) => self.for_range(f),
            ExprKind::ForIn(f) => self.for_in(f),
            ExprKind::While(w) => self.while_loop(w),
        };
        if let Some(g) = e.group_start {
            self.t[id].group = Some(g);
        }
        self.t[id].at = e.pos;
        id
    }
}

/// [`Tree::links`] of the Rust tree.
pub fn links(e: &Expr) -> u32 {
    let mut e = e.pinets_node();
    let mut links = 0;
    loop {
        e = match &e.kind {
            ExprKind::Member { object, .. } | ExprKind::Index { object, .. } => object,
            ExprKind::Call { callee, .. } => callee,
            _ => return links,
        }
        .pinets_node();
        links += 1;
    }
}

/// `inferFieldType`: an untyped field's type, from its default.
fn field_type(default: Option<&Expr>) -> &'static str {
    let Some(e) = default else { return "float" };
    match &e.pinets_node().kind {
        ExprKind::Unary {
            op: ast::UnaryOp::Neg | ast::UnaryOp::Plus,
            operand,
        } => field_type(Some(operand)),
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

/// JavaScript's `String(value)` of a literal.
pub fn lit_text(l: &Lit) -> String {
    match l {
        Lit::Null => "null".into(),
        Lit::Bool(b) => b.to_string(),
        Lit::Num(n) => js_number_to_string(*n),
        Lit::Str(s) => s.to_string(),
    }
}
