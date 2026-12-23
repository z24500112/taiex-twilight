// SPDX-License-Identifier: AGPL-3.0-only

//! `table.*` calls and the methods of a table variable (M3,
//! `pine-rs/DESIGN-M3.md` §M14; `pine-draw/src/table.rs`).
//!
//! ```text
//! const temp_4 = () => table.new(p1, p2, p3);                    // var t = table.new(…)
//! const temp_6 = table.cell(p8, p9, p10, p11, p17, {frame});     // hoisted
//! $.get($.var.glb1_t, 0)?.cell?.(1, 1, 'm', {frame});            // in place
//! ```
//!
//! The arguments, positional ones and then named ones, are bound to their
//! parameters here; the site names them for the implementation.

use pine_std::Ty;
use pine_syntax::ast::{self, ExprKind, Pos};
use pine_vm::ir::Expr;
use pine_vm::BuiltinFn;

use crate::lower::{unsupported, ArgParam, Cx, Lowered, Lowering};
use crate::order::node_id;
use crate::outputs::Kind;
use crate::CompileError;

/// A parameter: its name, what the implementation calls it, what it takes.
type Parameter = (&'static str, &'static str, Kind);

const fn plain(name: &'static str, kind: Kind) -> Parameter {
    (name, name, kind)
}

const ID: Parameter = plain("table_id", Kind::Table);
const COLUMN: Parameter = plain("column", Kind::Number);
const ROW: Parameter = plain("row", Kind::Number);

const NEW: &[Parameter] = &[
    plain("position", Kind::Constant),
    plain("columns", Kind::Number),
    plain("rows", Kind::Number),
    plain("bgcolor", Kind::Color),
    plain("frame_color", Kind::Color),
    plain("frame_width", Kind::Number),
    plain("border_color", Kind::Color),
    plain("border_width", Kind::Number),
    plain("force_overlay", Kind::Bool),
];

const CELL: &[Parameter] = &[
    ID,
    COLUMN,
    ROW,
    plain("text", Kind::Text),
    plain("width", Kind::Number),
    plain("height", Kind::Number),
    plain("text_color", Kind::Color),
    plain("text_halign", Kind::Constant),
    plain("text_valign", Kind::Constant),
    plain("text_size", Kind::Size),
    plain("bgcolor", Kind::Color),
    plain("tooltip", Kind::Text),
    plain("text_font_family", Kind::Constant),
    plain("text_formatting", Kind::Constant),
];

const AREA: &[Parameter] = &[
    ID,
    plain("start_column", Kind::Number),
    plain("start_row", Kind::Number),
    plain("end_column", Kind::Number),
    plain("end_row", Kind::Number),
];

/// A `table.*` function: its parameters and its implementation.
struct Function {
    params: Vec<Parameter>,
    f: BuiltinFn,
    /// It may leave out the arguments behind this many.
    required: usize,
}

fn function(name: &str) -> Option<Function> {
    use pine_draw::table as t;
    let of = |params: &[Parameter], f: BuiltinFn, required: usize| {
        Some(Function {
            params: params.to_vec(),
            f,
            required,
        })
    };
    let one = |name: &'static str, kind: Kind, f: BuiltinFn| of(&[ID, (name, "value", kind)], f, 2);
    match name {
        "new" => of(NEW, t::new, 3),
        "cell" => of(CELL, t::cell, 3),
        "merge_cells" => of(AREA, t::merge_cells, 5),
        "clear" => of(AREA, t::clear, 3),
        "delete" => of(&[ID], t::delete, 1),
        "set_position" => one("position", Kind::Constant, t::set_position),
        "set_bgcolor" => one("bgcolor", Kind::Color, t::set_bgcolor),
        "set_border_color" => one("border_color", Kind::Color, t::set_border_color),
        "set_border_width" => one("border_width", Kind::Number, t::set_border_width),
        "set_frame_color" => one("frame_color", Kind::Color, t::set_frame_color),
        "set_frame_width" => one("frame_width", Kind::Number, t::set_frame_width),
        _ => {
            let property = name.strip_prefix("cell_set_")?;
            let f = t::cell_setter(property)?;
            let (written, _, kind) = *CELL.iter().find(|p| p.0 == property)?;
            of(&[ID, COLUMN, ROW, (written, "value", kind)], f, 4)
        }
    }
}

/// The names of the functions that give nothing.
pub(crate) fn is_void(method: &str) -> bool {
    method != "new" && function(method).is_some()
}

impl Lowering {
    /// The arguments of a call in the order written, with what the
    /// implementation calls each; `skip`: the receiver takes the first
    /// parameter. `hoisted`: `table.param` records, else plain values.
    fn table_arguments(
        &mut self,
        name: &str,
        function: &Function,
        args: &[ast::Arg],
        cx: Cx,
        skip: usize,
        hoisted: bool,
    ) -> Result<(Vec<&'static str>, Vec<Expr>), CompileError> {
        let mut names: Vec<&'static str> = Vec::new();
        let mut values = Vec::new();
        let mut named = false;
        for (i, arg) in args.iter().enumerate() {
            let parameter = match &arg.name {
                Some(n) => {
                    named = true;
                    function.params.iter().position(|(p, _, _)| *p == n.text)
                }
                None if named => None,
                None => Some(i + skip),
            };
            let Some((written, bound, kind)) =
                parameter.and_then(|k| function.params.get(k)).copied()
            else {
                return Err(unsupported(
                    format!("this argument of table.{name}()"),
                    arg.start,
                ));
            };
            if names.contains(&bound) || skip == 1 && bound == "table_id" {
                return Err(unsupported(
                    format!("table.{name}({written}=) twice"),
                    arg.start,
                ));
            }
            let what = format!("table.{name}");
            let before = self.loose;
            let passing = hoisted.then_some(ArgParam::Plain);
            let v = self.drawing_argument(&what, written, kind, &arg.value, cx, passing)?;
            let v = match hoisted {
                true => self.placed(v, &arg.value, cx, before),
                false => v,
            };
            names.push(bound);
            values.push(v);
        }
        let missing = function.params[skip..function.required]
            .iter()
            .any(|(_, bound, _)| !names.contains(bound));
        if missing {
            let at = args.first().map_or(Pos::default(), |a| a.start);
            return Err(unsupported(
                format!("table.{name}() without all its arguments"),
                at,
            ));
        }
        Ok((names, values))
    }

    /// `table.*(…)`. `statement`: the call is an expression statement.
    pub(crate) fn table_call(
        &mut self,
        e: &ast::Expr,
        method: &str,
        args: &[ast::Arg],
        cx: Cx,
        statement: bool,
    ) -> Result<Lowered, CompileError> {
        let refused = |what: &str| Err(unsupported(format!("table.{method}() {what}"), e.pos));
        let Some(function) = function(method) else {
            return refused("");
        };
        if method != "new" && !statement {
            return refused("as a value");
        }
        if cx.native {
            return refused("in a loop header");
        }
        let (names, values) = self.table_arguments(method, &function, args, cx, 0, true)?;
        let site = self.site(&format!("table.{method}"), String::new(), names, e.pos.line);
        let call = Expr::Call {
            f: function.f,
            site,
            args: values,
        };
        let ty = if method == "new" {
            Ty::Table
        } else {
            Ty::Unknown
        };
        Ok(match cx.lazy {
            true => (call, ty),
            false => (Expr::Temp(self.temp(call, node_id(e))), ty),
        })
    }

    /// `var t = table.new(…)`: the call for the thunk, its arguments hoisted.
    pub(crate) fn table_thunk(
        &mut self,
        init: &ast::Expr,
        args: &[ast::Arg],
    ) -> Result<Lowered, CompileError> {
        let new = function("new").expect("a function");
        let (names, values) = self.table_arguments("new", &new, args, Cx::STATEMENT, 0, true)?;
        let values = values
            .into_iter()
            .map(|v| match v {
                Expr::Const(_) | Expr::Temp(_) => v,
                v => Expr::Temp(self.temp(v, node_id(init))),
            })
            .collect();
        let site = self.site("table.new", String::new(), names, init.pos.line);
        let call = Expr::Call {
            f: new.f,
            site,
            args: values,
        };
        Ok((call, Ty::Table))
    }

    /// Whether `x` in `x.m(…)` is a table variable or a field that holds one.
    pub(crate) fn table_receiver(&self, object: &ast::Expr) -> bool {
        match &object.pinets_node().kind {
            ExprKind::Ident { name, .. } => {
                self.hides(name) && self.lookup(name).is_some_and(|b| b.ty() == Ty::Table)
            }
            ExprKind::Member {
                object: owner,
                property: field,
            } => self
                .udt_of(owner)
                .and_then(|udt| self.udts.field(udt, field))
                .is_some_and(|(_, ty)| ty == Ty::Table),
            _ => false,
        }
    }

    /// `t.cell(…)`: `$.get(t, 0)?.cell?.(…)`, the arguments in place and only
    /// evaluated when there is a table.
    pub(crate) fn table_method(
        &mut self,
        object: &ast::Expr,
        method: &str,
        args: &[ast::Arg],
        pos: Pos,
        statement: bool,
    ) -> Result<Option<Expr>, CompileError> {
        if !self.table_receiver(object) || self.own_method(object, method) {
            return Ok(None);
        }
        let refused = |what: &str| unsupported(format!("{method}() {what} on a table"), pos);
        let function = function(method)
            .filter(|_| method != "new")
            .ok_or_else(|| refused(""))?;
        if !statement {
            return Err(refused("as a value"));
        }
        // Only these three look for named arguments themselves.
        if !matches!(method, "cell" | "clear" | "merge_cells")
            && args.iter().any(|a| a.name.is_some())
        {
            return Err(refused("with named arguments"));
        }
        let (receiver, _) = self.expr(object, Cx::STATEMENT)?;
        let (mut names, values) =
            self.table_arguments(method, &function, args, Cx::STATEMENT, 1, false)?;
        names.insert(0, "table_id");
        let site = self.site(&format!("table.{method}"), String::new(), names, pos.line);
        Ok(Some(Expr::Method {
            f: function.f,
            site,
            receiver: Box::new(receiver),
            args: values,
            optional: true,
        }))
    }
}
