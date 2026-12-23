// SPDX-License-Identifier: AGPL-3.0-only

//! The outputs of M2 phase 7 (DESIGN.md §1.12, §3 phase 7): `label.*`
//! (namespace calls, the method calls on a label variable, `var lb =
//! label.new(...)` thunks), `plotshape`, `plotchar`, `plotarrow`,
//! `bgcolor`, `hline`, `fill` and `alertcondition` at the top level, the
//! constants they take (`label.style_*`, `xloc.*`, `yloc.*`, `size.*`,
//! `text.*`, `font.*`, `shape.*`, `location.*`, `hline.style_*`,
//! `display.*`).
//!
//! The calls pass their arguments as the transformer does: positional ones
//! first (the call site names them `""`, the binder of the bundle, `sr`,
//! binds them at run time, `pine_draw::args`), then the named ones in the
//! order written. What the JavaScript engine's front end would reject, or
//! would run through paths this engine does not model, is refused.

use pine_std::Ty;
use pine_syntax::ast::{self, ExprKind, Pos};
use pine_vm::ir::{Expr, StmtKind};
use pine_vm::{BuiltinFn, Value};

use crate::lower::{callee_name, unsupported, ArgParam, Cx, Lowered, Lowering};
use crate::order::node_id;
use crate::reassoc::reassociate;
use crate::CompileError;

/// A constant the drawing and output built-ins take: its family and its
/// value in the bundle (`label.style_label_up` is `"lup"`, `xloc.bar_index`
/// `"bi"`, `location.abovebar` `"AboveBar"`, `display.none` the symbol the
/// binder turns into `"none"`).
pub(crate) fn drawing_constant(name: &str) -> Option<(&'static str, &'static str)> {
    let (ns, member) = name.split_once('.')?;
    let value = match ns {
        "label" => {
            let style = member.strip_prefix("style_")?;
            let code = match style {
                "label_down" => "ldn",
                "label_up" => "lup",
                "label_left" => "llf",
                "label_right" => "lrg",
                "label_lower_left" => "llwlf",
                "label_lower_right" => "llwrg",
                "label_upper_left" => "luplf",
                "label_upper_right" => "luprg",
                "label_center" => "lcn",
                "circle" => "cir",
                "square" => "sq",
                "diamond" => "dia",
                "flag" => "flg",
                "arrowup" => "aup",
                "arrowdown" => "adn",
                "cross" => "cr",
                "xcross" => "xcr",
                "triangleup" => "tup",
                "triangledown" => "tdn",
                "none" => "n",
                "text_outline" => "to",
                _ => return None,
            };
            return Some(("label.style", code));
        }
        "xloc" => match member {
            "bar_index" => "bi",
            "bar_time" => "bt",
            _ => return None,
        },
        "yloc" => match member {
            "price" => "pr",
            "abovebar" => "ab",
            "belowbar" => "bl",
            _ => return None,
        },
        "size" => match member {
            "auto" => "auto",
            "tiny" => "tiny",
            "small" => "small",
            "normal" => "normal",
            "large" => "large",
            "huge" => "huge",
            _ => return None,
        },
        "text" => {
            let (family, value) = match member {
                "align_left" => ("text.align", "left"),
                "align_center" => ("text.align", "center"),
                "align_right" => ("text.align", "right"),
                "align_top" => ("text.align", "top"),
                "align_bottom" => ("text.align", "bottom"),
                "wrap_auto" => ("text.wrap", "auto"),
                "wrap_none" => ("text.wrap", "none"),
                "format_bold" => ("text.format", "bold"),
                "format_italic" => ("text.format", "italic"),
                "format_none" => ("text.format", "none"),
                _ => return None,
            };
            return Some((family, value));
        }
        "font" => match member {
            "family_default" => "default",
            "family_monospace" => "monospace",
            _ => return None,
        },
        "shape" => match member {
            "flag" => "shape_flag",
            "arrowdown" => "shape_arrow_down",
            "arrowup" => "shape_arrow_up",
            "circle" => "shape_circle",
            "cross" => "shape_cross",
            "diamond" => "shape_diamond",
            "labeldown" => "shape_label_down",
            "labelup" => "shape_label_up",
            "square" => "shape_square",
            "triangledown" => "shape_triangle_down",
            "triangleup" => "shape_triangle_up",
            "xcross" => "shape_xcross",
            _ => return None,
        },
        "location" => match member {
            "abovebar" => "AboveBar",
            "belowbar" => "BelowBar",
            "absolute" => "Absolute",
            "bottom" => "Bottom",
            "top" => "Top",
            _ => return None,
        },
        "plot" => {
            let family = if member.starts_with("style_") {
                "plot.style"
            } else {
                "plot.linestyle"
            };
            return match pine_std::constants::constant("plot", member)? {
                pine_std::constants::Constant::Str(s) => Some((family, s)),
                pine_std::constants::Constant::Num(_) => None,
            };
        }
        "hline" => {
            let value = match member {
                "style_solid" => "solid",
                "style_dashed" => "dashed",
                "style_dotted" => "dotted",
                _ => return None,
            };
            return Some(("hline.style", value));
        }
        // `g_` of the display symbols.
        "display" => match member {
            "all" => "all",
            "none" => "none",
            "pane" => "pane",
            "price_scale" => "price_scale",
            "status_line" => "status_line",
            "data_window" => "data_window",
            "pine_screener" => "pine_screener",
            _ => return None,
        },
        _ => return None,
    };
    let family = match ns {
        "xloc" => "xloc",
        "yloc" => "yloc",
        "size" => "size",
        "font" => "font",
        "shape" => "shape",
        "location" => "location",
        _ => "display",
    };
    Some((family, value))
}

/// What a parameter accepts.
#[derive(Clone, Copy, PartialEq, Debug)]
pub(crate) enum Kind {
    /// int, float or na.
    Number,
    /// int, float, bool or na (a plotted value).
    Value,
    /// Anything (`plot()`'s series: the binder takes what it can use).
    Any,
    /// bool (a condition).
    Condition,
    /// A string or na.
    Text,
    /// A colour or na.
    Color,
    /// A string: a constant of a family, or a value that holds one.
    Constant,
    /// A `size.*` constant or a number.
    Size,
    /// `true` or `false`.
    Bool,
    /// `display.*`.
    Display,
    /// A label (or na).
    Label,
    /// A table (or na).
    Table,
    /// A plot or hline variable.
    Plot,
}

/// One built-in output or drawing function: its parameters in order.
struct Output {
    name: &'static str,
    params: &'static [(&'static str, Kind)],
    passing: ArgParam,
    f: BuiltinFn,
    /// The arguments it must have.
    required: &'static [&'static str],
}

const NEW: &[(&str, Kind)] = &[
    ("x", Kind::Number),
    ("y", Kind::Number),
    ("text", Kind::Text),
    ("xloc", Kind::Constant),
    ("yloc", Kind::Constant),
    ("color", Kind::Color),
    ("style", Kind::Constant),
    ("textcolor", Kind::Color),
    ("size", Kind::Size),
    ("textalign", Kind::Constant),
    ("tooltip", Kind::Text),
    ("text_font_family", Kind::Constant),
    ("force_overlay", Kind::Bool),
    ("text_formatting", Kind::Constant),
];

const PLOT: &[(&str, Kind)] = &[
    ("series", Kind::Any),
    ("title", Kind::Text),
    ("color", Kind::Color),
    ("linewidth", Kind::Number),
    ("style", Kind::Constant),
    ("trackprice", Kind::Bool),
    ("histbase", Kind::Number),
    ("offset", Kind::Number),
    ("join", Kind::Bool),
    ("editable", Kind::Bool),
    ("show_last", Kind::Number),
    ("display", Kind::Display),
    ("format", Kind::Text),
    ("precision", Kind::Number),
    ("force_overlay", Kind::Bool),
    ("linestyle", Kind::Constant),
];

const SHAPE: &[(&str, Kind)] = &[
    ("series", Kind::Value),
    ("title", Kind::Text),
    ("style", Kind::Constant),
    ("location", Kind::Constant),
    ("color", Kind::Color),
    ("offset", Kind::Number),
    ("text", Kind::Text),
    ("textcolor", Kind::Color),
    ("editable", Kind::Bool),
    ("size", Kind::Constant),
    ("show_last", Kind::Number),
    ("display", Kind::Display),
    ("format", Kind::Text),
    ("precision", Kind::Number),
    ("force_overlay", Kind::Bool),
];

const CHAR: &[(&str, Kind)] = &[
    ("series", Kind::Value),
    ("title", Kind::Text),
    ("char", Kind::Text),
    ("location", Kind::Constant),
    ("color", Kind::Color),
    ("offset", Kind::Number),
    ("text", Kind::Text),
    ("textcolor", Kind::Color),
    ("editable", Kind::Bool),
    ("size", Kind::Constant),
    ("show_last", Kind::Number),
    ("display", Kind::Display),
    ("format", Kind::Text),
    ("precision", Kind::Number),
    ("force_overlay", Kind::Bool),
];

const ARROW: &[(&str, Kind)] = &[
    ("series", Kind::Value),
    ("title", Kind::Text),
    ("colorup", Kind::Color),
    ("colordown", Kind::Color),
    ("offset", Kind::Number),
    ("minheight", Kind::Number),
    ("maxheight", Kind::Number),
    ("editable", Kind::Bool),
    ("show_last", Kind::Number),
    ("display", Kind::Display),
    ("format", Kind::Text),
    ("precision", Kind::Number),
    ("force_overlay", Kind::Bool),
];

const BGCOLOR: &[(&str, Kind)] = &[
    ("color", Kind::Color),
    ("offset", Kind::Number),
    ("editable", Kind::Bool),
    ("show_last", Kind::Number),
    ("title", Kind::Text),
    ("display", Kind::Display),
    ("force_overlay", Kind::Bool),
];

const HLINE: &[(&str, Kind)] = &[
    ("price", Kind::Number),
    ("title", Kind::Text),
    ("color", Kind::Color),
    ("linestyle", Kind::Constant),
    ("linewidth", Kind::Number),
    ("editable", Kind::Bool),
    ("display", Kind::Display),
];

const FILL: &[(&str, Kind)] = &[
    ("plot1", Kind::Plot),
    ("plot2", Kind::Plot),
    ("color", Kind::Color),
    ("title", Kind::Text),
    ("editable", Kind::Bool),
    ("show_last", Kind::Number),
    ("fillgaps", Kind::Bool),
    ("display", Kind::Display),
];

/// `ZQ`: `fill()` between two colours.
const GRADIENT: &[(&str, Kind)] = &[
    ("plot1", Kind::Plot),
    ("plot2", Kind::Plot),
    ("top_value", Kind::Number),
    ("bottom_value", Kind::Number),
    ("top_color", Kind::Color),
    ("bottom_color", Kind::Color),
    ("title", Kind::Text),
    ("display", Kind::Display),
    ("fillgaps", Kind::Bool),
    ("editable", Kind::Bool),
];

const ALERT: &[(&str, Kind)] = &[
    ("condition", Kind::Condition),
    ("title", Kind::Text),
    ("message", Kind::Text),
];

fn output(name: &str) -> Option<Output> {
    use pine_draw::plot as p;
    Some(match name {
        "plotshape" => Output {
            name: "plotshape",
            params: SHAPE,
            passing: ArgParam::Dollar,
            f: p::plotshape,
            required: &["series"],
        },
        "plotchar" => Output {
            name: "plotchar",
            params: CHAR,
            passing: ArgParam::Dollar,
            f: p::plotchar,
            required: &["series"],
        },
        "plotarrow" => Output {
            name: "plotarrow",
            params: ARROW,
            passing: ArgParam::Dollar,
            f: p::plotarrow,
            required: &["series"],
        },
        "bgcolor" => Output {
            name: "bgcolor",
            params: BGCOLOR,
            passing: ArgParam::Dollar,
            f: p::bgcolor,
            required: &["color"],
        },
        "barcolor" => Output {
            name: "barcolor",
            params: BGCOLOR,
            passing: ArgParam::Dollar,
            f: p::barcolor,
            required: &["color"],
        },
        "hline" => Output {
            name: "hline",
            params: HLINE,
            passing: ArgParam::Plain,
            f: p::hline,
            required: &["price"],
        },
        "fill" => Output {
            name: "fill",
            params: FILL,
            passing: ArgParam::Plain,
            f: p::fill,
            required: &["plot1", "plot2"],
        },
        "alertcondition" => Output {
            name: "alertcondition",
            params: ALERT,
            passing: ArgParam::Dollar,
            f: p::alertcondition,
            required: &["condition"],
        },
        _ => return None,
    })
}

/// The `label.*` namespace functions: parameters, implementation, whether
/// the result is a value (`Some(type)`) or the call is a statement only.
/// A `label.*` function: its parameters, its implementation and its
/// result's type (`None`: a statement only).
type LabelFunction = (&'static [(&'static str, Kind)], BuiltinFn, Option<Ty>);

/// The arguments of a call: each one's name (`""` for a positional one),
/// its value, and the parameters bound.
pub(crate) type Arguments = (Vec<&'static str>, Vec<Expr>, Vec<&'static str>);

fn label_function(name: &str) -> Option<LabelFunction> {
    use pine_draw::label as l;
    const ID: (&str, Kind) = ("id", Kind::Label);
    Some(match name {
        "label.new" => (NEW, l::new as BuiltinFn, Some(Ty::Label)),
        "label.copy" => (&[ID], l::copy, Some(Ty::Label)),
        "label.delete" => (&[ID], l::delete, None),
        "label.get_x" => (&[ID], l::get_x, Some(Ty::Float)),
        "label.get_y" => (&[ID], l::get_y, Some(Ty::Float)),
        "label.get_text" => (&[ID], l::get_text, Some(Ty::Str)),
        "label.set_x" => (&[ID, ("x", Kind::Number)], l::set_x, None),
        "label.set_y" => (&[ID, ("y", Kind::Number)], l::set_y, None),
        "label.set_xy" => (
            &[ID, ("x", Kind::Number), ("y", Kind::Number)],
            l::set_xy,
            None,
        ),
        "label.set_text" => (&[ID, ("text", Kind::Text)], l::set_text, None),
        "label.set_color" => (&[ID, ("color", Kind::Color)], l::set_color, None),
        "label.set_textcolor" => (&[ID, ("textcolor", Kind::Color)], l::set_textcolor, None),
        "label.set_size" => (&[ID, ("size", Kind::Size)], l::set_size, None),
        "label.set_style" => (&[ID, ("style", Kind::Constant)], l::set_style, None),
        "label.set_textalign" => (&[ID, ("textalign", Kind::Constant)], l::set_textalign, None),
        "label.set_tooltip" => (&[ID, ("tooltip", Kind::Text)], l::set_tooltip, None),
        "label.set_xloc" => (
            &[ID, ("x", Kind::Number), ("xloc", Kind::Constant)],
            l::set_xloc,
            None,
        ),
        "label.set_yloc" => (&[ID, ("yloc", Kind::Constant)], l::set_yloc, None),
        "label.set_text_font_family" => (
            &[ID, ("text_font_family", Kind::Constant)],
            l::set_text_font_family,
            None,
        ),
        "label.set_text_formatting" => (
            &[ID, ("text_formatting", Kind::Constant)],
            l::set_text_formatting,
            None,
        ),
        _ => return None,
    })
}

/// Whether a built-in of this phase has an effect for dead-code removal
/// (`hasEffects`: every `label.*` call, the chart outputs; `label.all` is
/// a property read).
pub fn has_effect(name: &str) -> bool {
    if name == "label.all" {
        return false;
    }
    name.starts_with("label.")
        || name.starts_with("table.")
        || matches!(
            name,
            "plotshape"
                | "plotchar"
                | "plotarrow"
                | "bgcolor"
                | "barcolor"
                | "hline"
                | "fill"
                | "alertcondition"
                | "runtime.error"
        )
}

/// Whether `fill()` is called with the values and colours of a gradient: a
/// named one of them, or numbers in the third and fourth places.
fn gradient(args: &[ast::Arg]) -> bool {
    const NAMES: &[&str] = &["top_value", "bottom_value", "top_color", "bottom_color"];
    args.iter()
        .any(|a| a.name.as_ref().is_some_and(|n| NAMES.contains(&&*n.text)))
        || args.iter().take_while(|a| a.name.is_none()).count() >= 6
}

impl Lowering {
    /// A drawing constant, unless its namespace is a variable's name.
    pub(crate) fn drawing_constant_of(
        &self,
        e: &ast::Expr,
    ) -> Option<(&'static str, &'static str)> {
        let name = callee_name(e)?;
        let ns = name.split('.').next()?;
        if self.hides(ns) {
            return None;
        }
        drawing_constant(&name)
    }

    /// Lowers one argument of an output or drawing call, after checking
    /// what it is.
    #[allow(clippy::too_many_arguments)]
    fn output_argument(
        &mut self,
        function: &str,
        param: &str,
        kind: Kind,
        value: &ast::Expr,
        cx: Cx,
        passing: ArgParam,
        pos: Pos,
    ) -> Result<Expr, CompileError> {
        let _ = pos;
        self.drawing_argument(function, param, kind, value, cx, Some(passing))
    }

    /// `passing`: how the argument is recorded; `None`: a plain value in
    /// place, of a method's call.
    pub(crate) fn drawing_argument(
        &mut self,
        function: &str,
        param: &str,
        kind: Kind,
        value: &ast::Expr,
        cx: Cx,
        passing: Option<ArgParam>,
    ) -> Result<Expr, CompileError> {
        let pos = value.pos;
        let bad = |what: &str| unsupported(format!("{function}({param}=) {what}"), pos);
        let node = value.pinets_node();
        let written = reassociate(value);
        let (e, ty) = match passing {
            Some(passing) => self.ordered_argument(&written, cx, passing)?,
            None => self.expr(&written, cx)?,
        };
        let ok = match kind {
            Kind::Number => matches!(ty, Ty::Int | Ty::Float | Ty::Na),
            Kind::Value => matches!(ty, Ty::Int | Ty::Float | Ty::Bool | Ty::Na),
            // `plot(lb)` takes the label's own style.
            Kind::Any => !matches!(ty, Ty::Display | Ty::Label | Ty::Table),
            Kind::Condition => ty == Ty::Bool,
            Kind::Text => matches!(ty, Ty::Str | Ty::Na),
            Kind::Color => matches!(ty, Ty::Color | Ty::Str | Ty::Na),
            Kind::Label => matches!(ty, Ty::Label | Ty::Na),
            Kind::Table => matches!(ty, Ty::Table | Ty::Na),
            Kind::Plot => matches!(&node.kind, ExprKind::Ident { .. }) && ty == Ty::Plot,
            Kind::Constant => matches!(ty, Ty::Str | Ty::Na),
            Kind::Size => ty == Ty::Str || ty.is_numeric(),
            Kind::Bool => ty == Ty::Bool,
            Kind::Display => ty == Ty::Display,
        };
        if !ok {
            return Err(bad(&format!("of a {} value", ty.name())));
        }
        Ok(e)
    }

    /// The arguments of an output or drawing call: positional ones first
    /// (`""`), named ones by name; each checked.
    fn output_arguments(
        &mut self,
        function: &str,
        params: &'static [(&'static str, Kind)],
        args: &[ast::Arg],
        cx: Cx,
        passing: ArgParam,
    ) -> Result<Arguments, CompileError> {
        let mut names = Vec::new();
        let mut values = Vec::new();
        let mut bound: Vec<&'static str> = Vec::new();
        let mut positional = 0;
        for arg in args {
            let (param, kind, label) = match &arg.name {
                Some(n) => {
                    let (p, k) = params
                        .iter()
                        .find(|(p, _)| *p == n.text)
                        .copied()
                        .ok_or_else(|| {
                            unsupported(format!("{function}({}=)", n.text), arg.start)
                        })?;
                    (p, k, p)
                }
                None => {
                    if names.iter().any(|n: &&str| !n.is_empty()) {
                        return Err(unsupported(
                            format!("a positional argument of {function}() after a named one"),
                            arg.start,
                        ));
                    }
                    let (p, k) = params.get(positional).copied().ok_or_else(|| {
                        unsupported(
                            format!("{function}() with {} arguments", args.len()),
                            arg.start,
                        )
                    })?;
                    positional += 1;
                    (p, k, "")
                }
            };
            if bound.contains(&param) {
                return Err(unsupported(
                    format!("{function}({param}=) twice"),
                    arg.start,
                ));
            }
            bound.push(param);
            let before = self.loose;
            let v =
                self.output_argument(function, param, kind, &arg.value, cx, passing, arg.start)?;
            let v = self.placed(v, &arg.value, cx, before);
            names.push(label);
            values.push(v);
        }
        Ok((names, values, bound))
    }

    /// `plot(...)`'s arguments: their names, values and the parameters bound.
    pub(crate) fn plot_arguments(&mut self, args: &[ast::Arg]) -> Result<Arguments, CompileError> {
        self.output_arguments("plot", PLOT, args, Cx::STATEMENT, ArgParam::Plain)
    }

    /// `plotshape(...)`, `plotchar`, `plotarrow`, `bgcolor`, `hline`,
    /// `fill`, `alertcondition`: a top-level call, returned as the hoisted
    /// call's expression (`hline` and the plots return their handle).
    pub(crate) fn output_call(
        &mut self,
        name: &str,
        args: &[ast::Arg],
        pos: Pos,
        line: u32,
    ) -> Result<Option<Lowered>, CompileError> {
        let Some(mut out) = output(name) else {
            return Ok(None);
        };
        if name == "fill" && gradient(args) {
            out.params = GRADIENT;
            out.f = pine_draw::plot::fill_gradient;
        }
        if self.scopes.len() != 1 || self.funcs.current.is_some() {
            return Err(unsupported(format!("{name}() in a block"), pos));
        }
        if !self.has_declaration() {
            return Err(unsupported(format!("{name}() before indicator()"), pos));
        }
        let (names, values, bound) =
            self.output_arguments(out.name, out.params, args, Cx::STATEMENT, out.passing)?;
        for r in out.required {
            if !bound.contains(r) {
                return Err(unsupported(format!("{name}() without {r}"), pos));
            }
        }
        let id = match name {
            "hline" | "fill" => self.next_plot_id(),
            "alertcondition" => String::new(),
            _ => self.next_bare_id(name),
        };
        let site = self.site(name, id, names, line);
        let call = Expr::Call {
            f: out.f,
            site,
            args: values,
        };
        let ty = match name {
            "hline" => Ty::Plot,
            _ => Ty::Unknown,
        };
        Ok(Some((call, ty)))
    }

    /// A `label.*` namespace call. `statement`: the call is an expression
    /// statement (a setter, `delete`); elsewhere only the functions with a
    /// value are accepted.
    pub(crate) fn label_call(
        &mut self,
        e: &ast::Expr,
        name: &str,
        args: &[ast::Arg],
        cx: Cx,
        statement: bool,
    ) -> Result<Option<Lowered>, CompileError> {
        if let Some(method) = name.strip_prefix("table.") {
            return self.table_call(e, method, args, cx, statement).map(Some);
        }
        if !name.starts_with("label.") {
            return Ok(None);
        }
        let Some((params, f, ty)) = label_function(name) else {
            return Err(unsupported(format!("{name}()"), e.pos));
        };
        if ty.is_none() && !statement {
            return Err(unsupported(format!("{name}() as a value"), e.pos));
        }
        if cx.native {
            return Err(unsupported(format!("{name}() in a loop header"), e.pos));
        }
        if name != "label.new" {
            if let Some(a) = args.iter().find(|a| a.name.is_some()) {
                return Err(unsupported(format!("named arguments of {name}()"), a.start));
            }
            if args.len() != params.len() {
                return Err(unsupported(
                    format!("{name}() with {} arguments", args.len()),
                    e.pos,
                ));
            }
        }
        let (names, values, _) = self.output_arguments(name, params, args, cx, ArgParam::Plain)?;
        // The setters and getters take their arguments by position.
        let names = if name == "label.new" {
            names
        } else {
            params.iter().map(|(p, _)| *p).collect()
        };
        let line = e.pos.line;
        let site = self.site(name, String::new(), names, line);
        let call = Expr::Call {
            f,
            site,
            args: values,
        };
        let ty = ty.unwrap_or(Ty::Unknown);
        if !cx.lazy {
            let id = self.temp(call, node_id(e));
            Ok(Some((Expr::Temp(id), ty)))
        } else {
            Ok(Some((call, ty)))
        }
    }

    /// `var lb = label.new(...)` / `label.copy(...)`: the call wrapped in a
    /// thunk, its arguments hoisted (every bar) as temporaries (§4 T21).
    pub(crate) fn factory_thunk(
        &mut self,
        init: &ast::Expr,
    ) -> Result<Option<Lowered>, CompileError> {
        let node = init.pinets_node();
        let ExprKind::Call { callee, args, .. } = &node.kind else {
            if factory_inside(init, false) {
                return Err(unsupported(
                    "label.new()/label.copy() inside a var initialiser",
                    init.pos,
                ));
            }
            return Ok(None);
        };
        let name = callee_name(callee).unwrap_or_default();
        let space = name.split('.').next().unwrap_or("");
        if !is_factory(&name) || self.hides(space) {
            if factory_inside(init, false) {
                return Err(unsupported(
                    "a drawing made inside a var initialiser",
                    init.pos,
                ));
            }
            return Ok(None);
        }
        if args.iter().any(|a| factory_inside(&a.value, false)) {
            return Err(unsupported(
                "a drawing made inside a var initialiser",
                init.pos,
            ));
        }
        if name == "table.new" {
            return self.table_thunk(init, args).map(Some);
        }
        let (params, f, ty) = label_function(&name).expect("a label factory");
        if name == "label.copy" && (args.len() != 1 || args[0].name.is_some()) {
            return Err(unsupported("label.copy() of this form", init.pos));
        }
        let (names, values, _) =
            self.output_arguments(&name, params, args, Cx::STATEMENT, ArgParam::Plain)?;
        let values = values
            .into_iter()
            .map(|v| match v {
                Expr::Const(_) | Expr::Temp(_) => v,
                v => Expr::Temp(self.temp(v, node_id(init))),
            })
            .collect();
        let names = if name == "label.new" {
            names
        } else {
            params.iter().map(|(p, _)| *p).collect()
        };
        let site = self.site(&name, String::new(), names, init.pos.line);
        Ok(Some((
            Expr::Call {
                f,
                site,
                args: values,
            },
            ty.unwrap_or(Ty::Unknown),
        )))
    }

    /// Whether `x` in `x.m(…)` is a label, and then whether the call is a
    /// plain one (`x.m(…)`, a TypeError on na) instead of `x?.m?.(…)`.
    fn label_receiver(&self, object: &ast::Expr, method: &str) -> Option<bool> {
        match &object.pinets_node().kind {
            ExprKind::Ident { name, .. } => {
                if !self.hides(name) {
                    return None;
                }
                let binding = self.lookup(name)?;
                // `for l in ls`: `l.delete()`, but `$.drawingOrNa(l).set_x(v)`.
                let local = matches!(binding, crate::lower::Binding::Local { .. });
                (binding.ty() == Ty::Label).then_some(local && matches!(method, "delete" | "copy"))
            }
            // `t.l.set_y(…)`: a field that holds a label.
            ExprKind::Member {
                object: owner,
                property: field,
            } => {
                let (_, ty) = self.udts.field(self.udt_of(owner)?, field)?;
                (ty == Ty::Label).then_some(false)
            }
            ExprKind::Call { callee, .. } if self.gives_label(object) => {
                // `ls.shift().delete()`; `array.shift(ls).delete()` is safe.
                Some(
                    callee_name(callee)
                        .is_none_or(|n| self.hides(n.split('.').next().unwrap_or(""))),
                )
            }
            _ => None,
        }
    }

    /// A label call without a value where the last expression of a body is
    /// its value: the call as a statement, then what it returns
    /// (`undefined`, which a function's call turns into na). `None`: `e` is
    /// no such call.
    pub(crate) fn void_tail(
        &mut self,
        e: &ast::Expr,
        line: u32,
        tails: &mut crate::control::Tails,
        body: &mut pine_vm::ir::Body,
    ) -> Result<Option<Expr>, CompileError> {
        if !self.void_label_call(e) {
            return Ok(None);
        }
        let node = e.pinets_node();
        if !self.output_statement(node, line, body)? {
            return Err(unsupported("this label call as a value", node.pos));
        }
        tails.types.push(Ty::Na);
        Ok(Some(Expr::Const(Value::Undef)))
    }

    /// Whether `e` is a label function or method without a value
    /// (`lb.set_x(v)`, `label.delete(lb)`).
    pub(crate) fn void_label_call(&self, e: &ast::Expr) -> bool {
        let ExprKind::Call { callee, .. } = &e.pinets_node().kind else {
            return false;
        };
        let ExprKind::Member { object, property } = &callee.pinets_node().kind else {
            return false;
        };
        let space = |space: &str| {
            matches!(&object.pinets_node().kind,
                ExprKind::Ident { name, .. } if name == space && !self.hides(name))
        };
        if crate::tables::is_void(property) && (space("table") || self.table_receiver(object)) {
            return true;
        }
        if property != "delete" && !property.starts_with("set_") {
            return false;
        }
        let namespace = space("label");
        namespace || self.label_receiver(object, property).is_some()
    }

    /// `lb.set_x(v)`, `lb.get_x()`, `lb.delete()`, `lb.copy()` on a label
    /// variable: in place, the receiver first (`$.drawingOrNa(lb)?.m?.(v)`,
    /// `$.get(lb, 0)?.delete?.()`).
    pub(crate) fn label_method(
        &mut self,
        object: &ast::Expr,
        property: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
        statement: bool,
    ) -> Result<Option<Lowered>, CompileError> {
        if self.own_method(object, property) {
            return Ok(None);
        }
        let Some(plain) = self.label_receiver(object, property) else {
            return Ok(None);
        };
        let method = pine_draw::label::Method::of(property)
            .ok_or_else(|| unsupported(format!("{property}() on a label"), pos))?;
        let value_ty = match method {
            pine_draw::label::Method::GetX | pine_draw::label::Method::GetY => Some(Ty::Float),
            pine_draw::label::Method::GetText => Some(Ty::Str),
            pine_draw::label::Method::Copy => Some(Ty::Label),
            _ => None,
        };
        if value_ty.is_none() && !statement {
            return Err(unsupported(format!("{property}() as a value"), pos));
        }
        if cx.native {
            return Err(unsupported(format!("{property}() in a loop header"), pos));
        }
        if args.iter().any(|a| a.name.is_some()) || args.len() != method.arity() {
            return Err(unsupported(
                format!("{property}() with these arguments"),
                pos,
            ));
        }
        let (mut receiver, _) = self.expr(object, cx)?;
        if plain {
            let site = self.site("label.receiver", String::new(), vec!["id"], pos.line);
            receiver = Expr::Call {
                f: pine_draw::label::receiver,
                site,
                args: vec![receiver],
            };
        }
        let qualified = format!("label.{property}");
        let params: &[(&str, Kind)] = match label_function(&qualified) {
            Some((params, _, _)) => params,
            None => &[("id", Kind::Label)],
        };
        let mut values = vec![receiver];
        for (arg, (param, kind)) in args.iter().zip(params.iter().skip(1)) {
            // Plain values in place: no `param`.
            let v =
                self.label_method_argument(&qualified, param, *kind, &arg.value, cx, arg.start)?;
            values.push(v);
        }
        let site = self.site(
            &format!("label.method.{property}"),
            String::new(),
            std::iter::once("id")
                .chain(params.iter().skip(1).map(|(p, _)| *p))
                .collect(),
            pos.line,
        );
        let call = Expr::Call {
            f: pine_draw::label::method_fn(method),
            site,
            args: values,
        };
        Ok(Some((call, value_ty.unwrap_or(Ty::Unknown))))
    }

    /// Whether a call returns a label: `label.new(…)`, an element of a label
    /// array.
    fn gives_label(&self, e: &ast::Expr) -> bool {
        let ExprKind::Call { callee, args, .. } = &e.pinets_node().kind else {
            return false;
        };
        let labels = |x: &ast::Expr| {
            matches!(&x.pinets_node().kind, ExprKind::Ident { name, .. }
                if self.lookup(name).map(|b| b.ty()) == Some(Ty::Array(pine_std::Elem::Label)))
        };
        let element = |m: &str| matches!(m, "get" | "first" | "last" | "pop" | "shift" | "remove");
        if let ExprKind::Member { object, property } = &callee.pinets_node().kind {
            if labels(object) {
                return element(property);
            }
        }
        match callee_name(callee).as_deref() {
            Some("label.new" | "label.copy") => true,
            Some(name) => {
                name.strip_prefix("array.").is_some_and(element)
                    && args.first().is_some_and(|a| labels(&a.value))
            }
            None => false,
        }
    }

    /// An argument of a label method: a plain value in place.
    fn label_method_argument(
        &mut self,
        function: &str,
        param: &str,
        kind: Kind,
        value: &ast::Expr,
        cx: Cx,
        pos: Pos,
    ) -> Result<Expr, CompileError> {
        let bad = |what: &str| unsupported(format!("{function}({param}=) {what}"), pos);
        let (e, ty) = self.expr(&reassociate(value), cx)?;
        let ok = match kind {
            Kind::Number => matches!(ty, Ty::Int | Ty::Float | Ty::Na),
            Kind::Text => matches!(ty, Ty::Str | Ty::Na),
            Kind::Color => matches!(ty, Ty::Color | Ty::Str | Ty::Na),
            Kind::Constant => matches!(ty, Ty::Str | Ty::Na),
            Kind::Size => ty == Ty::Str || ty.is_numeric(),
            _ => false,
        };
        if !ok {
            return Err(bad(&format!("of a {} value", ty.name())));
        }
        Ok(e)
    }

    /// `array.size(label.all)`: the number of live labels (`label.all` is a
    /// property read, pure).
    pub(crate) fn label_all_size(
        &mut self,
        e: &ast::Expr,
        name: &str,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Option<Lowered>, CompileError> {
        let is_all = |a: &ast::Arg| {
            a.name.is_none()
                && callee_name(a.value.pinets_node()).as_deref() == Some("label.all")
                && !self.hides("label")
        };
        if name == "array.size" && args.len() == 1 && is_all(&args[0]) {
            let site = self.site("label.all", String::new(), vec!["id"], e.pos.line);
            let call = Expr::Call {
                f: label_all_size,
                site,
                args: Vec::new(),
            };
            return Ok(Some(if cx.lazy {
                (call, Ty::Int)
            } else {
                (Expr::Temp(self.temp(call, node_id(e))), Ty::Int)
            }));
        }
        Ok(None)
    }

    /// An expression statement that is an output or a label call.
    pub(crate) fn output_statement(
        &mut self,
        e: &ast::Expr,
        line: u32,
        body: &mut pine_vm::ir::Body,
    ) -> Result<bool, CompileError> {
        let ExprKind::Call { callee, args, .. } = &e.kind else {
            return Ok(false);
        };
        if let ExprKind::Member { object, property } = &callee.pinets_node().kind {
            if let Some(call) = self.table_method(object, property, args, e.pos, true)? {
                self.finish(StmtKind::Expr(call), line, body);
                return Ok(true);
            }
        }
        let Some(name) = callee_name(callee) else {
            // `lb.set_x(...)` on a label variable.
            if let ExprKind::Member { object, property } = &callee.pinets_node().kind {
                if let Some((call, _)) =
                    self.label_method(object, property, args, Cx::STATEMENT, e.pos, true)?
                {
                    self.finish(StmtKind::Expr(call), line, body);
                    return Ok(true);
                }
            }
            return Ok(false);
        };
        if let ExprKind::Member { object, property } = &callee.pinets_node().kind {
            if let Some((call, _)) =
                self.label_method(object, property, args, Cx::STATEMENT, e.pos, true)?
            {
                self.finish(StmtKind::Expr(call), line, body);
                return Ok(true);
            }
        }
        if self.hides(name.split('.').next().unwrap_or("")) || self.funcs.declared(&name) {
            return Ok(false);
        }
        if let Some((call, _)) = self.output_call(&name, args, e.pos, line)? {
            let id = self.temp(call, node_id(e));
            self.finish(StmtKind::Expr(Expr::Temp(id)), line, body);
            return Ok(true);
        }
        if let Some((value, _)) = self.label_call(e, &name, args, Cx::STATEMENT, true)? {
            self.finish(StmtKind::Expr(value), line, body);
            return Ok(true);
        }
        Ok(false)
    }
}

/// `FACTORY_METHODS`: a `var` initialiser wraps these calls in a thunk.
fn is_factory(name: &str) -> bool {
    matches!(name, "label.new" | "label.copy" | "table.new")
}

/// `label.all.size()`'s value: the live labels.
fn label_all_size(
    state: &mut pine_vm::State,
    _site: &pine_vm::ir::CallSite,
    _args: &[Value],
) -> Result<Value, pine_vm::RunError> {
    Ok(Value::Num(state.labels.live_count as f64))
}

/// Whether a `label.new`/`label.copy` call is written in `e` outside the
/// lazy operands (`?:` branches, the right side of `and`/`or`): in a `var`
/// initialiser the transformer would wrap it in a thunk where it is.
fn factory_inside(e: &ast::Expr, lazy: bool) -> bool {
    let e = e.pinets_node();
    match &e.kind {
        ExprKind::Call { callee, args, .. } => {
            let own = !lazy && callee_name(callee).is_some_and(|n| is_factory(&n));
            own || args.iter().any(|a| factory_inside(&a.value, lazy))
        }
        ExprKind::Ternary {
            test,
            then,
            otherwise,
        } => {
            factory_inside(test, lazy)
                || factory_inside(then, true)
                || factory_inside(otherwise, true)
        }
        ExprKind::Binary { op, left, right } => {
            let logical = matches!(op, ast::BinaryOp::And | ast::BinaryOp::Or);
            factory_inside(left, lazy) || factory_inside(right, lazy || logical)
        }
        ExprKind::Unary { operand, .. } => factory_inside(operand, lazy),
        ExprKind::Index { object, index } => {
            factory_inside(object, lazy) || factory_inside(index, lazy)
        }
        ExprKind::Member { object, .. } => factory_inside(object, lazy),
        // IIFEs and anything else: be safe.
        ExprKind::If(_)
        | ExprKind::Switch(_)
        | ExprKind::ForRange(_)
        | ExprKind::While(_)
        | ExprKind::ForIn(_) => contains_factory(e),
        _ => false,
    }
}

/// Whether `label.new`/`label.copy` is written anywhere in `e`.
fn contains_factory(e: &ast::Expr) -> bool {
    let mut found = false;
    crate::walk::expression(e, &mut |x| {
        if let ExprKind::Call { callee, .. } = &x.kind {
            found |= callee_name(callee).is_some_and(|n| is_factory(&n));
        }
    });
    found
}
