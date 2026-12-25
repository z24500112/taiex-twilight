// SPDX-License-Identifier: AGPL-3.0-only

//! The outputs of M2 phase 7 (DESIGN.md §1.12, §3 phase 7): `plotshape`,
//! `plotchar`, `plotarrow`, `bgcolor`, `hline`, `fill` and
//! `alertcondition` at the top level, the constants they and the drawings
//! take (`label.style_*`, `line.style_*`, `xloc.*`, `yloc.*`, `extend.*`,
//! `size.*`, `text.*`, `font.*`, `shape.*`, `location.*`,
//! `hline.style_*`, `display.*`), and the thunks of `var lb = label.new(...)`
//! (`drawings.rs` has the drawings' own functions).
//!
//! The calls pass their arguments as the transformer does: positional ones
//! first (the call site names them `""`, the binder of the bundle, `sr`,
//! binds them at run time, `pine_draw::args`), then the named ones in the
//! order written. What the JavaScript engine's front end would reject, or
//! would run through paths this engine does not model, is refused.

use pine_std::catalogue::Drawing;
use pine_std::Ty;
use pine_syntax::ast::{self, ExprKind, Pos};
use pine_vm::ir::{Expr, StmtKind};
use pine_vm::object::POINT;
use pine_vm::{BuiltinFn, Value};

use crate::drawings::is_factory;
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
        "line" => {
            let code = match member.strip_prefix("style_")? {
                "solid" => "sol",
                "dashed" => "dsh",
                "dotted" => "dot",
                "arrow_left" => "al",
                "arrow_right" => "ar",
                "arrow_both" => "ab",
                _ => return None,
            };
            return Some(("line.style", code));
        }
        "extend" => {
            let code = match member {
                "none" => "n",
                "left" => "l",
                "right" => "r",
                "both" => "b",
                _ => return None,
            };
            return Some(("extend", code));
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
    /// `true`, `false` or `display.*`.
    BoolOrDisplay,
    /// A drawing of this kind (or na).
    Drawing(Drawing),
    /// A `chart.point` (or na).
    Point,
    /// An array of points.
    Points,
    /// A plot or hline variable.
    Plot,
}

impl Kind {
    /// Whether a parameter takes a value of this type, written so.
    pub fn takes(self, ty: Ty, value: &ast::Expr) -> bool {
        match self {
            Kind::Number => matches!(ty, Ty::Int | Ty::Float | Ty::Na),
            Kind::Value => matches!(ty, Ty::Int | Ty::Float | Ty::Bool | Ty::Na),
            // `plot(lb)` takes the label's own style.
            // The bars' colour of what is no number is another (T254).
            Kind::Any => !matches!(
                ty,
                Ty::Display
                    | Ty::Drawing(_)
                    | Ty::Array(_)
                    | Ty::Map(..)
                    | Ty::Matrix(_)
                    | Ty::Udt(_)
            ),
            Kind::Condition => ty == Ty::Bool,
            Kind::Text => matches!(ty, Ty::Str | Ty::Na),
            Kind::Color => matches!(ty, Ty::Color | Ty::Str | Ty::Na),
            Kind::Drawing(kind) => ty == Ty::Drawing(kind) || ty == Ty::Na,
            Kind::Point => matches!(ty, Ty::Udt(POINT) | Ty::Na),
            Kind::Points => matches!(ty, Ty::Array(pine_std::Elem::Udt(POINT)) | Ty::Na),
            Kind::Plot => {
                matches!(&value.pinets_node().kind, ExprKind::Ident { .. }) && ty == Ty::Plot
            }
            Kind::Constant => matches!(ty, Ty::Str | Ty::Na),
            Kind::Size => ty == Ty::Str || ty.is_numeric(),
            Kind::Bool => ty == Ty::Bool,
            Kind::Display => ty == Ty::Display,
            Kind::BoolOrDisplay => matches!(ty, Ty::Bool | Ty::Display),
        }
    }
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

const BARS: &[(&str, Kind)] = &[
    ("open", Kind::Value),
    ("high", Kind::Value),
    ("low", Kind::Value),
    ("close", Kind::Value),
    ("title", Kind::Text),
    ("color", Kind::Color),
    ("editable", Kind::Bool),
    ("show_last", Kind::Number),
    ("display", Kind::Display),
    ("format", Kind::Text),
    ("precision", Kind::Number),
    ("force_overlay", Kind::Bool),
];

const CANDLES: &[(&str, Kind)] = &[
    ("open", Kind::Value),
    ("high", Kind::Value),
    ("low", Kind::Value),
    ("close", Kind::Value),
    ("title", Kind::Text),
    ("color", Kind::Color),
    ("wickcolor", Kind::Color),
    ("editable", Kind::Bool),
    ("show_last", Kind::Number),
    ("bordercolor", Kind::Color),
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

/// Told by its address, which a constant does not have to itself.
static FILL: &[(&str, Kind)] = &[
    ("plot1", Kind::Plot),
    ("plot2", Kind::Plot),
    ("color", Kind::Color),
    ("title", Kind::Text),
    ("editable", Kind::Bool),
    ("show_last", Kind::Number),
    ("fillgaps", Kind::Bool),
    ("display", Kind::Display),
];

/// `fill()`'s positional arguments between two plots or two price lines (these
/// take no `show_last`): which it is shows at run time.
const EITHER_FILL: &[(&str, Kind)] = &[
    ("plot1", Kind::Plot),
    ("plot2", Kind::Plot),
    ("color", Kind::Color),
    ("title", Kind::Text),
    ("editable", Kind::Bool),
    ("show_last", Kind::Value),
    ("fillgaps", Kind::BoolOrDisplay),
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
        "plotbar" => Output {
            name: "plotbar",
            params: BARS,
            passing: ArgParam::Dollar,
            f: p::plotbar,
            required: &["open", "high", "low", "close"],
        },
        "plotcandle" => Output {
            name: "plotcandle",
            params: CANDLES,
            passing: ArgParam::Dollar,
            f: p::plotcandle,
            required: &["open", "high", "low", "close"],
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

/// The arguments of a call: each one's name (`""` for a positional one),
/// its value, and the parameters bound.
pub(crate) type Arguments = (Vec<&'static str>, Vec<Expr>, Vec<&'static str>);

/// Whether a built-in of this phase has an effect for dead-code removal
/// (`hasEffects`: every call of a drawing's namespace or of
/// `chart.point`, the chart outputs; `label.all` is a property read).
pub fn has_effect(name: &str) -> bool {
    if Drawing::of(name).is_some() {
        return !name.ends_with(".all");
    }
    name.starts_with("chart.point.")
        || name == "drawing.receiver"
        // `hasEffects` knows no namespace `strategy`: what only reads it too.
        || name == "strategy"
        || name.starts_with("strategy.")
        || matches!(
            name,
            "plotshape"
                | "plotchar"
                | "plotarrow"
                | "plotbar"
                | "plotcandle"
                | "bgcolor"
                | "barcolor"
                | "hline"
                | "fill"
                | "alertcondition"
                | "runtime.error"
        )
}

impl Lowering {
    /// Whether `fill()` is called with the values and colours of a gradient: a
    /// named one of them, or numbers in the third and fourth places. One that
    /// is told wrongly has an argument of another type, and is refused.
    fn gradient(&self, args: &[ast::Arg]) -> bool {
        const NAMES: &[&str] = &["top_value", "bottom_value", "top_color", "bottom_color"];
        let named = |a: &ast::Arg| a.name.as_ref().is_some_and(|n| NAMES.contains(&&*n.text));
        let positional = args.iter().take_while(|a| a.name.is_none()).count();
        args.iter().any(named)
            || positional >= 4
                && !self.surely(&args[2].value, Ty::Color)
                && !self.surely(&args[3].value, Ty::Str)
    }

    /// Whether the text of an expression tells that it is a colour or a string.
    fn surely(&self, e: &ast::Expr, ty: Ty) -> bool {
        match &e.pinets_node().kind {
            ExprKind::String { .. } => ty == Ty::Str,
            ExprKind::Color { .. } => ty == Ty::Color,
            ExprKind::Ident { name, .. } => self.lookup(name).is_some_and(|b| b.ty() == ty),
            ExprKind::Member { .. } => {
                ty == Ty::Color
                    && callee_name(e).is_some_and(|n| pine_std::color_constant(&n).is_some())
            }
            ExprKind::Call { callee, .. } => {
                let name = callee_name(callee).unwrap_or_default();
                match ty {
                    Ty::Color => name.starts_with("color.") || name == "input.color",
                    _ => name.starts_with("str.to") || name == "input.string",
                }
            }
            ExprKind::Ternary {
                then, otherwise, ..
            } => self.surely(then, ty) || self.surely(otherwise, ty),
            ExprKind::Binary { left, right, .. } => self.surely(left, ty) || self.surely(right, ty),
            _ => false,
        }
    }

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
        let written = reassociate(value);
        let (e, ty) = match passing {
            Some(passing) => self.ordered_argument(&written, cx, passing)?,
            None => self.expr(&written, cx)?,
        };
        if !kind.takes(ty, value) {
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
                    let places = match std::ptr::eq(params, FILL) {
                        true => EITHER_FILL,
                        false => params,
                    };
                    let (p, k) = places.get(positional).copied().ok_or_else(|| {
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
        // `fill(hline1 = …, hline2 = …)`.
        let renamed: Vec<ast::Arg>;
        let mut args = args;
        if name == "fill" {
            if self.gradient(args) {
                out.params = GRADIENT;
                out.f = pine_draw::plot::fill_gradient;
            }
            renamed = args
                .iter()
                .cloned()
                .map(|mut a| {
                    if let Some(n) = &mut a.name {
                        n.text = n.text.replace("hline", "plot");
                    }
                    a
                })
                .collect();
            args = &renamed;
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
                    "a drawing made inside a var initialiser",
                    init.pos,
                ));
            }
            return Ok(None);
        };
        let name = callee_name(callee).unwrap_or_default();
        let space = name.split('.').next().unwrap_or("");
        let own = !is_factory(&name) || self.hides(space);
        // `T.new(line.new(…), 1)`, `linefill.new(line.new(…), l)`: thunks that
        // `$.initVar` and the drawing itself call.
        let direct = |e: &ast::Expr| {
            let ExprKind::Call { callee, args, .. } = &e.pinets_node().kind else {
                return false;
            };
            callee_name(callee).is_some_and(|n| is_factory(&n))
                && !args.iter().any(|a| factory_inside(&a.value, false))
        };
        let object = space != name
            && self.lookup(space).is_none()
            && self.udts.by_name.contains_key(space)
            && name == format!("{space}.new");
        let deep = |a: &ast::Arg| factory_inside(&a.value, false) && !direct(&a.value);
        let nested = match (own, name.as_str()) {
            (true, _) if object => args.iter().any(deep),
            (false, "linefill.new") => args.iter().any(deep),
            (true, _) => factory_inside(init, false),
            (false, _) => args.iter().any(|a| factory_inside(&a.value, false)),
        };
        if own && object && !nested && factory_inside(init, false) {
            let udt = self.udts.by_name[space];
            self.in_thunk = true;
            let made = self.new_call(udt, args, Cx::STATEMENT, init.pos);
            self.in_thunk = false;
            return made.map(Some);
        }
        if nested {
            return Err(unsupported(
                "a drawing made inside a var initialiser",
                init.pos,
            ));
        }
        match (own, name.as_str()) {
            (true, _) => Ok(None),
            (false, "table.new") => self.table_thunk(init, args).map(Some),
            (false, _) => self.drawing_thunk(init, &name, args).map(Some),
        }
    }

    /// A drawing's call without a value where the last expression of a body is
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
        if !self.void_drawing_call(e) {
            return Ok(None);
        }
        let node = e.pinets_node();
        if !self.output_statement(node, line, body)? {
            return Err(unsupported("this call of a drawing as a value", node.pos));
        }
        tails.types.push(Ty::Na);
        Ok(Some(Expr::Const(Value::Undef)))
    }

    /// An expression statement that is an output or a drawing's call.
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
            if let Some((call, _)) =
                self.drawing_method(object, property, args, Cx::STATEMENT, e.pos)?
            {
                self.finish(StmtKind::Expr(call), line, body);
                return Ok(true);
            }
        }
        let Some(name) = callee_name(callee) else {
            return Ok(false);
        };
        if self.hides(name.split('.').next().unwrap_or("")) || self.funcs.declared(&name) {
            return Ok(false);
        }
        if let Some((call, _)) = self.output_call(&name, args, e.pos, line)? {
            let id = self.temp(call, node_id(e));
            self.finish(StmtKind::Expr(Expr::Temp(id)), line, body);
            return Ok(true);
        }
        if let Some((value, _)) = self.drawing_call(e, &name, args, Cx::STATEMENT)? {
            self.finish(StmtKind::Expr(value), line, body);
            return Ok(true);
        }
        Ok(false)
    }
}

/// Whether a drawing is made (`label.new`, `line.copy`, …) in `e` outside the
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

/// Whether a drawing is made anywhere in `e`.
fn contains_factory(e: &ast::Expr) -> bool {
    let mut found = false;
    crate::walk::expression(e, &mut |x| {
        if let ExprKind::Call { callee, .. } = &x.kind {
            found |= callee_name(callee).is_some_and(|n| is_factory(&n));
        }
    });
    found
}
