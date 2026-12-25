// SPDX-License-Identifier: AGPL-3.0-only

//! User-defined types (M2 phase 5; DESIGN.md §1.8.6, §4 T22, T41, T87):
//! `type T` with constant defaults, `T.new(...)`, field reads and
//! assignments, `copy()`, field history.
//!
//! The generated JavaScript (probed with `tools/dump-transpiled.mjs`):
//!
//! ```text
//! $.const.glb1_P = $.init($.const.glb1_P, Type({x: ['float', 1.5], n: 'int', ...}));
//! $.var.glb1_p = $.initVar($.var.glb1_p, $.get($.const.glb1_P, 0)?.new?.($.get(close, 0)));
//! $.stockObjectReceiver($.get($.var.glb1_p, 0), "P.x").x = ...;   // typed: guarded
//! $.get($.let.glb1_r, 0).x = 5;                                     // untyped (r = q.copy())
//! $.let.glb1_r = $.init($.let.glb1_r, $.get($.let.glb1_q, 0)?.copy?.());
//! ```
//!
//! A field access is guarded (`stockObjectReceiver`: na is an error) where
//! the type checker (`front/booleans.rs`) knows the object's type, and a plain
//! JavaScript member otherwise (`undefined` of na). `T.new` keeps the
//! written arguments as values, completes the others with the defaults,
//! then makes a string field's na `""`, a number field's `undefined` NaN,
//! a bool field's na `false` (`Type.new`). The history of a field (§4 T22):
//! of a `var` object, a record of the field; of a per-bar object, the field
//! of the object stored n bars ago (as it is now).
//!
//! Not supported yet (refused): methods, objects passed to or returned by
//! functions, arrays of objects, `str.tostring` of an object, defaults that
//! are not constants, a dynamic history offset on a field.

use std::collections::HashMap;
use std::rc::Rc;

use pine_std::Ty;
use pine_syntax::ast::{self, AssignOp, ExprKind, Pos};
use pine_vm::ir::{Expr, FieldKind, Offset, SlotKind, Step, StmtKind, UdtField, UdtInfo};
use pine_vm::ops::BinOp;
use pine_vm::Value;

use crate::lower::{callee_name, literal_offset, unsupported, Binding, Cx, Lowering};
use crate::CompileError;

/// The user-defined types as the compiler sees them, after `chart.point`
/// ([`pine_vm::object::POINT`]).
pub(crate) struct Udts {
    pub by_name: HashMap<String, u32>,
    pub infos: Vec<UdtInfo>,
    /// Per type, per field: the name and its static type.
    pub fields: Vec<Vec<(String, Ty)>>,
    /// Enums by name.
    pub enums: HashMap<String, EnumInfo>,
}

/// An enum: its index, its slot (`$.let.glb1_E`, an object of titles) and
/// its members with their titles.
pub(crate) type EnumInfo = (u32, u32, Vec<(String, String)>);

impl Default for Udts {
    fn default() -> Udts {
        let names = pine_draw::drawing::POINT_FIELDS;
        let field = UdtField {
            kind: FieldKind::Other,
            default: None,
            varip: false,
        };
        let types = [Ty::Int, Ty::Int, Ty::Float];
        let typed = names.iter().map(|n| n.to_string()).zip(types);
        let known = [
            ("chart.point", pine_vm::object::POINT),
            ("footprint", pine_vm::object::FOOTPRINT),
            ("volume_row", pine_vm::object::VOLUME_ROW),
        ];
        let point = UdtInfo {
            name: Rc::from("chart.point"),
            names: names.map(Rc::from).into(),
            fields: vec![field.clone(), field.clone(), field],
        };
        // Without a field a script could name.
        let closed = |name: &str| UdtInfo {
            name: Rc::from(name),
            names: Rc::from([]),
            fields: Vec::new(),
        };
        Udts {
            by_name: known.map(|(n, id)| (n.to_string(), id)).into(),
            infos: vec![point, closed("footprint"), closed("volume_row")],
            fields: vec![typed.collect(), Vec::new(), Vec::new()],
            enums: HashMap::new(),
        }
    }
}

/// The types of `request.footprint()` and its rows (`footprints.rs`).
pub(crate) fn is_footprint(udt: u32) -> bool {
    matches!(
        udt,
        pine_vm::object::FOOTPRINT | pine_vm::object::VOLUME_ROW
    )
}

impl Udts {
    pub fn field(&self, udt: u32, name: &str) -> Option<(u32, Ty)> {
        self.fields[udt as usize]
            .iter()
            .position(|(n, _)| n == name)
            .map(|i| (i as u32, self.fields[udt as usize][i].1))
    }

    pub fn type_of(&self, udt: u32, field: u32) -> Ty {
        self.fields[udt as usize][field as usize].1
    }
}

impl Lowering {
    /// The element type a collection is made of (`array.new<T>()`).
    pub(crate) fn element_type(&self, name: &str) -> Option<pine_std::Elem> {
        match self.udts.by_name.get(name.trim()) {
            Some(&id) => Some(pine_std::Elem::Udt(id)),
            None => pine_std::Elem::from_name(name.trim()),
        }
    }

    /// A declared type: a UDT name, else [`crate::lower::annotation`].
    pub(crate) fn annotation_ty(&self, text: &str) -> Option<Ty> {
        let t = text.trim();
        let t = t
            .strip_prefix("series ")
            .or_else(|| t.strip_prefix("simple "))
            .or_else(|| t.strip_prefix("input "))
            .or_else(|| t.strip_prefix("const "))
            .unwrap_or(t)
            .trim();
        if let Some(&id) = self.udts.by_name.get(t) {
            return Some(Ty::Udt(id));
        }
        if let Some((id, _, _)) = self.udts.enums.get(t) {
            return Some(Ty::Enum(*id));
        }
        // Collections of objects of the script's types.
        let object = |name: &str| {
            self.udts
                .by_name
                .get(name.trim())
                .copied()
                .map(pine_std::Elem::Udt)
        };
        let generic = |kind: &str| {
            t.strip_prefix(kind)?
                .trim_start()
                .strip_prefix('<')?
                .strip_suffix('>')
        };
        if let Some(e) = t
            .strip_suffix("[]")
            .or_else(|| generic("array"))
            .and_then(object)
        {
            return Some(Ty::Array(e));
        }
        if let Some(e) = generic("matrix").and_then(object) {
            return Some(Ty::Matrix(e));
        }
        if let Some((k, v)) = generic("map").and_then(|g| g.split_once(',')) {
            if let (Some(k), Some(v)) = (pine_std::Elem::from_name(k.trim()), object(v)) {
                return Some(Ty::Map(k, v));
            }
        }
        crate::lower::annotation(text)
    }

    /// `type T` at the top level.
    pub(crate) fn type_declaration(
        &mut self,
        t: &ast::TypeDef,
        stmt: &ast::Stmt,
    ) -> Result<(), CompileError> {
        let pos = t.name.pos;
        if self.scopes.len() != 1 || self.funcs.current.is_some() {
            return Err(unsupported("a type declared inside a block", stmt.start));
        }
        let name = &t.name.text;
        self.check_new_name(name, pos)?;
        // The generated program looks for the built-in of that name, here or
        // where the price is meant (§4 T244).
        let taken = matches!(name.as_str(), "Type" | "math" | "plot" | "ta");
        if taken || crate::lower::PRICE_SERIES.contains(&name.as_str()) {
            return Err(unsupported(format!("a type named \"{name}\""), pos));
        }
        if self.udts.by_name.contains_key(name)
            || self.funcs.declared(name)
            || self.funcs.overloads.contains_key(name)
        {
            return Err(unsupported(format!("redeclaring \"{name}\""), pos));
        }
        let mut names: Vec<Rc<str>> = Vec::new();
        let mut fields = Vec::new();
        let mut typed = Vec::new();
        for f in &t.fields {
            let fname = &f.name.text;
            if names.iter().any(|n| &**n == fname.as_str()) {
                return Err(unsupported("a field declared twice", f.name.pos));
            }
            let default =
                match &f.default {
                    None => None,
                    Some(d) => Some(constant(d).or_else(|| self.enum_default(d)).ok_or_else(
                        || unsupported("a field default that is not a constant", d.pos),
                    )?),
                };
            let ty = match &f.ty {
                Some(text) => self.annotation_ty(text).ok_or_else(|| {
                    unsupported(format!("a field of type \"{text}\""), f.name.pos)
                })?,
                None => match &default {
                    Some((_, ty)) if *ty != Ty::Na => *ty,
                    _ => return Err(unsupported("a field without a type", f.name.pos)),
                },
            };
            let kind = match ty {
                Ty::Int | Ty::Float => FieldKind::Num,
                Ty::Str => FieldKind::Str,
                Ty::Bool => FieldKind::Bool,
                _ => FieldKind::Other,
            };
            names.push(Rc::from(fname.as_str()));
            fields.push(UdtField {
                kind,
                default: default.map(|(v, _)| v),
                varip: f.varip,
            });
            typed.push((fname.clone(), ty));
        }
        let id = self.udts.infos.len() as u32;
        self.udts.infos.push(UdtInfo {
            name: Rc::from(name.as_str()),
            names: Rc::from(names),
            fields,
        });
        self.udts.fields.push(typed);
        self.udts.by_name.insert(name.clone(), id);
        Ok(())
    }

    /// `enum E` at the top level: `$.let.glb1_E = $.init(..., {m: title})`
    /// every bar (an object; its members are read from it).
    pub(crate) fn enum_declaration(
        &mut self,
        e: &ast::EnumDef,
        stmt: &ast::Stmt,
        body: &mut pine_vm::ir::Body,
    ) -> Result<(), CompileError> {
        let pos = e.name.pos;
        if self.scopes.len() != 1 || self.funcs.current.is_some() {
            return Err(unsupported("an enum declared inside a block", stmt.start));
        }
        let name = &e.name.text;
        self.check_new_name(name, pos)?;
        // `order.a` is read of the built-in namespace: na (§4 T244).
        if crate::front::is_context_name(name) {
            return Err(unsupported(format!("an enum named \"{name}\""), pos));
        }
        if self.udts.enums.contains_key(name) || self.udts.by_name.contains_key(name) {
            return Err(unsupported(format!("redeclaring \"{name}\""), pos));
        }
        let mut members: Vec<(String, String)> = Vec::new();
        for m in &e.members {
            let title = m.title.clone().unwrap_or_else(|| m.name.text.clone());
            // CE10283: a name or title shared by two members.
            if members
                .iter()
                .any(|(n, t)| *n == m.name.text || *t == title || *n == title || *t == m.name.text)
            {
                return Err(unsupported(
                    "an enum with a repeated name or title",
                    m.name.pos,
                ));
            }
            members.push((m.name.text.clone(), title));
        }
        let slot = self.declaration_slot(&e.name, SlotKind::Let)?;
        self.finish(
            StmtKind::Init {
                slot,
                value: Expr::Tuple(Vec::new()),
            },
            stmt.line,
            body,
        );
        let id = self.udts.enums.len() as u32;
        self.udts.enums.insert(name.clone(), (id, slot, members));
        Ok(())
    }

    /// `E.m` as the default of a field: the title of a member of an enum
    /// declared before the type.
    fn enum_default(&self, d: &ast::Expr) -> Option<(Value, Ty)> {
        match self.enum_member(d)?.ok()? {
            (Expr::Cond { then, .. }, ty) => match *then {
                Expr::Const(title) => Some((title, ty)),
                _ => None,
            },
            _ => None,
        }
    }

    /// `E.m`: the member's title, read from the enum's object
    /// (`$.get($.let.glb1_E, 0).m`).
    pub(crate) fn enum_member(&self, e: &ast::Expr) -> Option<Result<(Expr, Ty), CompileError>> {
        let ExprKind::Member { object, property } = &e.kind else {
            return None;
        };
        let ExprKind::Ident { name, .. } = &object.pinets_node().kind else {
            return None;
        };
        if self.lookup(name).is_some() {
            return None;
        }
        let (id, slot, members) = self.udts.enums.get(name)?;
        let Some((_, title)) = members.iter().find(|(n, _)| n == property) else {
            return Some(Err(unsupported(format!("no member \"{property}\""), e.pos)));
        };
        // The slot is read (kept alive) and the title is the value.
        let read = Expr::Read {
            slot: *slot,
            offset: Offset::Const(0.0),
        };
        Some(Ok((
            Expr::Cond {
                test: Box::new(read),
                then: Box::new(Expr::Const(Value::str(title))),
                otherwise: Box::new(Expr::Const(Value::str(title))),
            },
            Ty::Enum(*id),
        )))
    }

    /// The type of a receiver a field access can follow: a name holding an
    /// object, its history, a field holding an object.
    pub(crate) fn udt_of(&self, e: &ast::Expr) -> Option<u32> {
        match &e.pinets_node().kind {
            ExprKind::Ident { name, .. } if self.hides(name) => match self.lookup(name)?.ty() {
                Ty::Udt(id) => Some(id),
                _ => None,
            },
            ExprKind::Index { object, .. } => match &object.pinets_node().kind {
                ExprKind::Ident { .. } => self.udt_of(object),
                _ => None,
            },
            ExprKind::Member { object, property } => {
                let owner = self.udt_of(object)?;
                match self.udts.field(owner, property)?.1 {
                    Ty::Udt(id) => Some(id),
                    _ => None,
                }
            }
            // An element of an array of objects: `a.get(i)`, `a.first()`,
            // `array.get(a, i)`, ... (untyped for the type checker: plain
            // members).
            ExprKind::Call {
                callee,
                generic,
                args,
            } => {
                const ELEMENT: &[&str] = &[
                    "get", "first", "last", "pop", "shift", "remove", "max", "min",
                ];
                // `m.get(row, column)`, `matrix.get(m, row, column)`.
                let matrix = matches!(&callee.pinets_node().kind,
                    ExprKind::Member { property, .. } if property == "get");
                let held = |e: &ast::Expr| match &e.pinets_node().kind {
                    ExprKind::Ident { name, .. } => Some(self.lookup(name)?.ty()),
                    // A collection in a field: `o.items.get(0)`.
                    ExprKind::Member { object, property } => {
                        let owner = self.udt_of(object)?;
                        Some(self.udts.field(owner, property)?.1)
                    }
                    _ => None,
                };
                let elem_of = |e: &ast::Expr| match held(e)? {
                    Ty::Array(pine_std::Elem::Udt(id)) => Some(id),
                    Ty::Matrix(pine_std::Elem::Udt(id)) if matrix => Some(id),
                    _ => None,
                };
                // A value of a map of objects: `m.get(k)`, `map.get(m, k)`.
                let value_of = |e: &ast::Expr| match held(e)? {
                    Ty::Map(_, pine_std::Elem::Udt(id)) => Some(id),
                    _ => None,
                };
                if let ExprKind::Member { object, property } = &callee.pinets_node().kind {
                    if ELEMENT.contains(&property.as_str()) {
                        if let Some(id) = elem_of(object) {
                            return Some(id);
                        }
                    }
                    if matches!(property.as_str(), "get" | "remove" | "put") {
                        if let Some(id) = value_of(object) {
                            return Some(id);
                        }
                    }
                }
                if let Some(m) = ast::pinets_callee_name(callee, generic.as_ref())
                    .as_deref()
                    .and_then(|n| n.strip_prefix("map."))
                {
                    if matches!(m, "get" | "remove" | "put") {
                        if let Some(id) = args.first().and_then(|a| value_of(&a.value)) {
                            return Some(id);
                        }
                    }
                }
                let name = ast::pinets_callee_name(callee, generic.as_ref())?;
                let m = name
                    .strip_prefix("array.")
                    .or_else(|| name.strip_prefix("matrix.").filter(|m| *m == "get"))?;
                if !ELEMENT.contains(&m) {
                    return None;
                }
                elem_of(&args.first()?.value)
            }
            _ => None,
        }
    }

    /// Whether the type checker types the receiver (`_stockObjectField`).
    pub(crate) fn guarded(&self, object: &ast::Expr) -> bool {
        self.front
            .guards
            .contains(&(object.pos, crate::front::tree::links(object) + 1))
    }

    /// `obj.f`.
    pub(crate) fn field_read(
        &mut self,
        object: &ast::Expr,
        property: &str,
        udt: u32,
        cx: Cx,
        pos: Pos,
    ) -> Result<(Expr, Ty), CompileError> {
        let (field, ty) = self
            .udts
            .field(udt, property)
            .ok_or_else(|| unsupported(format!("the field \"{property}\""), pos))?;
        let guard = self.guarded(object);
        // Inside a `param` record's expression the history `q[1]` of
        // `q[1].f` stays bare JavaScript (§4 T97).
        if self.bare_fields
            && chain_root(object).is_some_and(|r| matches!(r.kind, ExprKind::Index { .. }))
        {
            let object = self.bare_object(object)?;
            return Ok((
                Expr::Field {
                    object: Box::new(object),
                    udt,
                    field,
                    guard,
                },
                ty,
            ));
        }
        let (o, _) = self.expr(object, cx)?;
        Ok((
            Expr::Field {
                object: Box::new(o),
                udt,
                field,
                guard,
            },
            ty,
        ))
    }

    /// What a function or a method of the script gives, `T.new(…)`, or a field
    /// of one: an object whose type only its call tells.
    pub(crate) fn is_made(&self, e: &ast::Expr) -> bool {
        let Some(root) = chain_root(e) else {
            return false;
        };
        let ExprKind::Call { callee, .. } = &root.kind else {
            return false;
        };
        match &callee.pinets_node().kind {
            ExprKind::Ident { name, .. } => {
                self.funcs.declared(name) || self.funcs.overloads.contains_key(name)
            }
            ExprKind::Member { object, property } => {
                let made = property == "new"
                    && matches!(&object.pinets_node().kind, ExprKind::Ident { name, .. }
                        if self.lookup(name).is_none() && self.udts.by_name.contains_key(name));
                let copied = property == "copy" && self.udt_of(object).is_some();
                let points = matches!(
                    property.as_str(),
                    "new" | "copy" | "from_index" | "from_time" | "now"
                );
                let point = points
                    && callee_name(object).as_deref() == Some("chart.point")
                    && !self.hides("chart");
                made || copied || point || self.funcs.is_method(property)
            }
            _ => false,
        }
    }

    /// `f().q.v` as an argument itself is `na.param($.call(f, …).q)` and then
    /// `na.param($.call(f, …).q.v)`: the call runs twice, `a.pop()` takes two
    /// (§4 T198). Refused where that could be told.
    pub(crate) fn runs_once(&self, argument: &ast::Expr) -> Result<(), CompileError> {
        let node = argument.pinets_node();
        let ExprKind::Member { object, .. } = &node.kind else {
            return Ok(());
        };
        if !matches!(object.pinets_node().kind, ExprKind::Member { .. }) {
            return Ok(());
        }
        let Some(ExprKind::Call { callee, .. }) = chain_root(object).map(|r| &r.kind) else {
            return Ok(());
        };
        let pure = match &callee.pinets_node().kind {
            ExprKind::Member { property, .. } => {
                let reads = ["get", "first", "last", "max", "min", "new", "copy"];
                reads.contains(&property.as_str()) && !self.funcs.is_method(property)
            }
            _ => false,
        };
        match pure {
            true => Ok(()),
            false => Err(unsupported(
                "a field of a field of a call as an argument",
                node.pos,
            )),
        }
    }

    /// `f(x).v`: a field of what a call gives (`$.call(f, …).v`).
    pub(crate) fn made_field(
        &mut self,
        object: &ast::Expr,
        property: &str,
        cx: Cx,
        pos: Pos,
    ) -> Result<(Expr, Ty), CompileError> {
        let guard = self.guarded(object);
        let (o, Ty::Udt(udt)) = self.expr(object, cx)? else {
            return Err(unsupported("this member access", pos));
        };
        let (field, ty) = self
            .udts
            .field(udt, property)
            .ok_or_else(|| unsupported(format!("the field \"{property}\""), pos))?;
        let read = Expr::Field {
            object: Box::new(o),
            udt,
            field,
            guard,
        };
        Ok((read, ty))
    }

    /// An object the transformer leaves as bare JavaScript (§4 T97, T143):
    /// `q[1]`, `a.get(0)`, `T.new(1)` (or a field of one) whose field is a
    /// function's whole returned value; `q[1]` whose field is read inside a
    /// `param` record or is assigned. The variables it names are undeclared
    /// for the sandbox and a computed offset is a computed member; a
    /// parameter is its series object, whose `[k]` is `undefined`.
    pub(crate) fn bare_object(&mut self, e: &ast::Expr) -> Result<Expr, CompileError> {
        if let Some(message) = self.bare_error(e)? {
            self.sandbox_error(message);
            return Ok(Expr::Const(Value::Undef));
        }
        if let ExprKind::Index { object, .. } = &e.pinets_node().kind {
            if matches!(object.pinets_node().kind, ExprKind::Ident { .. }) {
                return Ok(Expr::Const(Value::Undef));
            }
        }
        Err(unsupported("an object left as bare JavaScript", e.pos))
    }

    /// What the sandbox says of a bare expression, in the order it walks.
    pub(crate) fn bare_error(&self, e: &ast::Expr) -> Result<Option<String>, CompileError> {
        let node = e.pinets_node();
        match &node.kind {
            ExprKind::Index { object, index } => {
                if !matches!(index.pinets_node().kind, ExprKind::Number { .. }) {
                    return Ok(Some("dynamic computed member access is not allowed".into()));
                }
                self.bare_error(object)
            }
            ExprKind::Member { object, .. } => self.bare_error(object),
            ExprKind::Call { callee, args, .. } => {
                if let Some(error) = self.bare_error(callee)? {
                    return Ok(Some(error));
                }
                for a in args {
                    if let Some(error) = self.bare_error(&a.value)? {
                        return Ok(Some(error));
                    }
                }
                Ok(None)
            }
            ExprKind::Ident { name, .. } => {
                let stored = match self.lookup(name) {
                    Some(Binding::Slot { slot, .. }) => !self.is_parameter(*slot),
                    Some(Binding::Local { .. }) => false,
                    None => {
                        self.udts.by_name.contains_key(name) || self.udts.enums.contains_key(name)
                    }
                };
                if !stored {
                    return Ok(None);
                }
                if self.front.javascript.contains(name.as_str()) {
                    return Err(unsupported(
                        format!("\"{name}\", also a JavaScript name, in a bare object"),
                        node.pos,
                    ));
                }
                Ok(Some(format!("Undeclared identifier \"{name}\"")))
            }
            ExprKind::Number { .. }
            | ExprKind::String { .. }
            | ExprKind::Bool(_)
            | ExprKind::Color { .. } => Ok(None),
            _ => Err(unsupported("this expression in a bare object", node.pos)),
        }
    }

    /// `obj.f[k]` (§4 T22): a `var` object's field is recorded every bar
    /// (`$.param(obj.f)`, read k back); a per-bar object's is the field of
    /// the object stored k bars ago.
    pub(crate) fn field_history(
        &mut self,
        object: &ast::Expr,
        property: &str,
        index: &ast::Expr,
        cx: Cx,
        pos: Pos,
    ) -> Result<Option<(Expr, Ty)>, CompileError> {
        let Some(udt) = self.udt_of(object) else {
            return Ok(None);
        };
        let ExprKind::Ident { name, .. } = &object.pinets_node().kind else {
            return Err(unsupported("the history of a nested field", pos));
        };
        let k = literal_offset(index, 5000)
            .ok_or_else(|| unsupported("a computed history offset on a field", pos))?;
        let Some(Binding::Slot { slot, .. }) = self.lookup(name).cloned() else {
            return Err(unsupported("the history of a local's field", pos));
        };
        if !self.js_objects.contains(name) {
            return Err(unsupported(
                "the history of a field of an object the transformer does not type",
                pos,
            ));
        }
        if self.no_records {
            return Err(unsupported("a history record in a loop header", pos));
        }
        if self.slots[slot as usize].kind == SlotKind::Var {
            let (value, ty) = self.field_read(object, property, udt, cx, pos)?;
            let (record, temp) = self.field_record(name, value);
            self.need_history(record, k as u32);
            return Ok(Some((
                Expr::RecordRead {
                    slot: record,
                    temp,
                    offset: Offset::Const(k),
                },
                ty,
            )));
        }
        let (field, ty) = self
            .udts
            .field(udt, property)
            .ok_or_else(|| unsupported(format!("the field \"{property}\""), pos))?;
        let guard = self.guarded(object);
        // `$.get(q, k)` of a global inside a function reads the copy
        // captured at entry (§4 T26, fuzzer).
        let slot = if k != 0.0 && self.captured_global(slot) {
            self.capture(pine_vm::ir::Capture::Global(slot))
                .expect("in a function")
        } else {
            slot
        };
        self.need_history(slot, k as u32);
        Ok(Some((
            Expr::Field {
                object: Box::new(Expr::Read {
                    slot,
                    offset: Offset::Const(k),
                }),
                udt,
                field,
                guard,
            },
            ty,
        )))
    }

    /// The record of a `var` object's field: of an object declared in no
    /// block, taken ahead of the statement of the body that holds the read,
    /// so whether or not the block runs; of a block's own, where it is read
    /// (§4 T97).
    fn field_record(&mut self, name: &str, value: Expr) -> (u32, u32) {
        let own = match self.funcs.current {
            Some(_) => 2,
            None => 1,
        };
        let in_block = self
            .scopes
            .iter()
            .rposition(|s| s.names.contains_key(name))
            .is_some_and(|k| k >= own);
        if in_block || self.at_body_top() {
            return self.record(value, false);
        }
        let slot = self.new_slot(format!("p{}", self.slots.len()), SlotKind::Record);
        let temp = self.new_temp();
        let step = Step::Record {
            slot,
            temp,
            expr: value,
            any: false,
        };
        match self.funcs.current {
            Some(_) => self.body_hoists.push(step),
            None => self.main_hoists.push(step),
        }
        (slot, temp)
    }

    /// `T.new(...)` and `obj.copy()`.
    pub(crate) fn udt_call(
        &mut self,
        object: &ast::Expr,
        property: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
    ) -> Result<Option<(Expr, Ty)>, CompileError> {
        if let ExprKind::Ident { name, .. } = &object.pinets_node().kind {
            if self.lookup(name).is_none() {
                if let Some(&udt) = self.udts.by_name.get(name) {
                    if property != "new" || is_footprint(udt) {
                        return Err(unsupported(format!("{name}.{property}()"), pos));
                    }
                    return self.new_call(udt, args, cx, pos).map(Some);
                }
            }
        }
        let Some(udt) = self.udt_of(object) else {
            return Ok(None);
        };
        // A user method (`method m(T this)`) is a user call.
        if property != "copy" && self.funcs.is_method(property) {
            return Ok(None);
        }
        if property != "copy" || !args.is_empty() || is_footprint(udt) {
            return Err(unsupported(
                format!("the method {property}() of an object"),
                pos,
            ));
        }
        let (o, _) = self.expr(object, cx)?;
        Ok(Some((Expr::CopyObject(Box::new(o)), Ty::Udt(udt))))
    }

    pub(crate) fn new_call(
        &mut self,
        udt: u32,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
    ) -> Result<(Expr, Ty), CompileError> {
        let fields = self.udts.fields[udt as usize].clone();
        let mut seen = vec![false; fields.len()];
        let mut lowered = Vec::with_capacity(args.len());
        let once = std::mem::take(&mut self.in_thunk);
        let mut positional = true;
        for (i, a) in args.iter().enumerate() {
            let k = match &a.name {
                None if positional => {
                    if i >= fields.len() {
                        return Err(unsupported("T.new() with too many arguments", a.start));
                    }
                    i
                }
                None => {
                    return Err(unsupported(
                        "a positional argument after a named one",
                        a.start,
                    ))
                }
                Some(n) => {
                    positional = false;
                    fields
                        .iter()
                        .position(|(f, _)| *f == n.text)
                        .ok_or_else(|| unsupported(format!("no field \"{}\"", n.text), a.start))?
                }
            };
            if seen[k] {
                return Err(unsupported("a field given twice", a.start));
            }
            seen[k] = true;
            self.no_lost_local(std::slice::from_ref(a))?;
            self.no_bare_series(&a.value)?;
            let (v, ty) = self.in_a_return(|me| {
                let made = match once {
                    true => me.factory_thunk(&a.value)?,
                    false => None,
                };
                match made {
                    Some(made) => Ok(made),
                    None => me.expr(&crate::reassoc::reassociate(&a.value), cx),
                }
            })?;
            if !fits(fields[k].1, ty) {
                return Err(unsupported(
                    format!("a {} value for a {} field", ty.name(), fields[k].1.name()),
                    a.start,
                ));
            }
            lowered.push((k as u32, v));
        }
        let _ = pos;
        if once {
            // The other arguments on every bar, the drawings on the first in
            // the order of the fields (`for(let o in r.__def__)`).
            for (_, v) in &mut lowered {
                let drawing = matches!(v, Expr::Call { site, .. }
                    if crate::drawings::is_factory(&self.sites[*site as usize].name));
                if !drawing && !matches!(v, Expr::Const(_) | Expr::Temp(_)) {
                    let e = std::mem::replace(v, Expr::Const(Value::Undef));
                    *v = Expr::Temp(self.temp(e, 0));
                }
            }
            lowered.sort_by_key(|(k, _)| *k);
        }
        Ok((Expr::New { udt, args: lowered }, Ty::Udt(udt)))
    }

    /// `obj.f := v`, `obj.f op= v`.
    pub(crate) fn field_assignment(
        &mut self,
        assign: &ast::Assign,
        object: &ast::Expr,
        property: &str,
    ) -> Result<StmtKind, CompileError> {
        let pos = assign.target.pos;
        let udt = self
            .udt_of(object)
            .ok_or_else(|| unsupported("assigning to a field or element", pos))?;
        let (field, fty) = self
            .udts
            .field(udt, property)
            .ok_or_else(|| unsupported(format!("the field \"{property}\""), pos))?;
        if self.funcs.current.is_some() {
            if let ExprKind::Ident { name, .. } = &object.pinets_node().kind {
                if let Some(Binding::Slot { slot, .. }) = self.lookup(name) {
                    if self.slots[*slot as usize].func.is_none() {
                        return Err(unsupported(
                            "assigning a field of a global inside a function",
                            pos,
                        ));
                    }
                }
            }
        }
        let guard = self.guarded(object);
        let o = if chain_root(object).is_some() {
            self.bare_object(object)?
        } else {
            self.expr(object, Cx::STATEMENT)?.0
        };
        self.no_bare_series(&assign.value)?;
        let rhs = self.value(
            &crate::reassoc::reassociate(&assign.value),
            Cx::STATEMENT,
            false,
        )?;
        if rhs.raw {
            return Err(unsupported(
                "assigning a built-in series returned by a switch, if or loop",
                assign.value.pos,
            ));
        }
        let op = match assign.op {
            AssignOp::Reassign => None,
            AssignOp::Add => Some(BinOp::Add),
            AssignOp::Sub => Some(BinOp::Sub),
            AssignOp::Mul => Some(BinOp::MulRaw),
            AssignOp::Div => Some(BinOp::Div),
            AssignOp::Mod => Some(BinOp::Rem),
            AssignOp::Eq => return Err(unsupported("`=` on a field", pos)),
        };
        let ty = match op {
            None => rhs.ty,
            Some(bin) => crate::lower::arithmetic_type(bin, fty, rhs.ty),
        };
        if !fits(fty, ty) {
            return Err(unsupported(
                format!("assigning a {} value to a {} field", ty.name(), fty.name()),
                pos,
            ));
        }
        Ok(StmtKind::SetField {
            object: o,
            udt,
            field,
            value: rhs.expr,
            guard,
            op,
            into: None,
        })
    }
}

/// Whether a value may go to a field: a field has one type, so a bool in a
/// numeric one (which JavaScript keeps, §4 T165) does not.
fn fits(field: Ty, value: Ty) -> bool {
    crate::lower::assignable(field, value) && crate::lower::kept(field, value) == field
}

/// The history or the call a chain of fields starts from (`q[1].t.a`,
/// `a.get(0).x`); `None` for a chain that starts from a name.
pub(crate) fn chain_root(e: &ast::Expr) -> Option<&ast::Expr> {
    let mut e = e.pinets_node();
    while let ExprKind::Member { object, .. } = &e.kind {
        e = object.pinets_node();
    }
    matches!(e.kind, ExprKind::Index { .. } | ExprKind::Call { .. }).then_some(e)
}

/// A constant field default: a literal (a negative number too), a colour
/// constant, `na`.
fn constant(e: &ast::Expr) -> Option<(Value, Ty)> {
    let e = e.pinets_node();
    Some(match &e.kind {
        ExprKind::Number { value, raw } => (
            Value::Num(*value),
            if raw.contains(['.', 'e', 'E']) {
                Ty::Float
            } else {
                Ty::Int
            },
        ),
        ExprKind::Unary {
            op: ast::UnaryOp::Neg,
            operand,
        } => match &operand.pinets_node().kind {
            ExprKind::Number { value, raw } => (
                Value::Num(-*value),
                if raw.contains(['.', 'e', 'E']) {
                    Ty::Float
                } else {
                    Ty::Int
                },
            ),
            _ => return None,
        },
        ExprKind::Bool(b) => (Value::Bool(*b), Ty::Bool),
        ExprKind::String { value, .. } => (Value::str(value), Ty::Str),
        ExprKind::Color { value, .. } => (Value::str(value), Ty::Color),
        ExprKind::Ident { name, .. } if name == "na" => (Value::NA, Ty::Na),
        ExprKind::Member { .. } => {
            let c = pine_std::color_constant(&callee_name(e)?)?;
            (Value::str(c), Ty::Color)
        }
        _ => return None,
    })
}

/// The names the transformer marks as objects (`markVariableAsUdtInstance`,
/// by name over the whole script): declarations annotated with a type, or
/// whose initialiser `Wp` types (`T.new(...)`, `T.copy(...)`, a call of a
/// function whose returned expressions are all of one type, a conditional
/// of two of one type). Others (`make()` returning a variable, `o.copy()`,
/// `cond ? T.new() : na`) are untyped: their field history takes another
/// form (`$.init(h, o.f, k)`, probe), refused.
pub(crate) fn js_object_names(stmts: &[ast::Stmt]) -> std::collections::HashSet<String> {
    use std::collections::{HashMap, HashSet};
    let mut types: HashSet<String> = HashSet::new();
    // Each function's last expression (its returned value).
    let mut functions: HashMap<String, Option<ast::Expr>> = HashMap::new();
    crate::walk::statements(stmts, &mut |s| match &s.kind {
        ast::StmtKind::Type(t) => {
            types.insert(t.name.text.clone());
        }
        ast::StmtKind::Function(f) if !f.method => {
            let last = match f.body.last().map(|s| &s.kind) {
                Some(ast::StmtKind::Expr(v)) => Some(v.clone()),
                _ => None,
            };
            functions.insert(f.name.text.clone(), last);
        }
        _ => {}
    });
    fn wp(
        e: &ast::Expr,
        types: &HashSet<String>,
        functions: &HashMap<String, Option<ast::Expr>>,
        depth: u32,
    ) -> Option<String> {
        if depth > 16 {
            return None;
        }
        match &e.pinets_node().kind {
            ExprKind::Call { callee, .. } => match &callee.pinets_node().kind {
                ExprKind::Member { object, property }
                    if property == "new" || property == "copy" =>
                {
                    match &object.pinets_node().kind {
                        ExprKind::Ident { name, .. } if types.contains(name) => Some(name.clone()),
                        _ => None,
                    }
                }
                ExprKind::Ident { name, .. } => {
                    let last = functions.get(name)?.as_ref()?;
                    wp(last, types, functions, depth + 1)
                }
                _ => None,
            },
            ExprKind::Ternary {
                then, otherwise, ..
            } => {
                let a = wp(then, types, functions, depth + 1)?;
                (wp(otherwise, types, functions, depth + 1)? == a).then_some(a)
            }
            _ => None,
        }
    }
    let mut out = HashSet::new();
    crate::walk::statements(stmts, &mut |s| {
        if let ast::StmtKind::VarDecl(d) = &s.kind {
            for x in &d.declarators {
                let annotated =
                    x.ty.as_deref()
                        .and_then(|t| t.split_whitespace().last())
                        .is_some_and(|t| types.contains(t));
                if annotated || wp(&x.init, &types, &functions, 0).is_some() {
                    out.insert(x.name.text.clone());
                }
            }
        }
    });
    out
}
