// SPDX-License-Identifier: AGPL-3.0-only

//! The drawings (M2 phase 7 for labels, M4 for the others): the functions of
//! `label`, `line`, `box`, `linefill` and `polyline`, their methods, their
//! `all`, and `chart.point` (`pine-draw/src/label.rs`, `line.rs`,
//! `boxes.rs`, `drawing.rs`). Tables are in `tables.rs`.
//!
//! ```text
//! const temp_1 = line.new(p1, p2, {color: temp_0, style: p3});     // hoisted
//! const temp_2 = line.set_xy1({id: $.let.glb1_l, x: 1, y: 2});     // names bound by the function
//! $.drawingOrNa($.get($.let.glb1_l, 0))?.set_x1?.(5);              // in place
//! $.get($.let.glb1_l, 1)?.delete?.();
//! const temp_3 = polyline.new(p4, undefined, undefined, p5);       // names put in their places
//! $.let.glb1_p = $.init($.let.glb1_p, chart.point.now($.get(close, 0)));  // in place
//! ```

use pine_std::catalogue::Drawing;
use pine_std::{Elem, Ty};
use pine_syntax::ast::{self, ExprKind, Pos};
use pine_vm::ir::Expr;
use pine_vm::object::POINT;
use pine_vm::{BuiltinFn, Value};

use crate::lower::{callee_name, unsupported, ArgParam, Cx, Lowered, Lowering};
use crate::order::node_id;
use crate::outputs::Kind;
use crate::CompileError;

/// A parameter: its name and what it takes.
type Parameter = (&'static str, Kind);

/// How a function's named arguments reach their parameters.
#[derive(Clone, Copy, PartialEq)]
enum Names {
    /// The binder of the bundle, at run time (`args.rs`), of the constructors
    /// with two sets of parameters.
    AtRunTime,
    /// The code generator puts them in their places (`zm`).
    Placed,
    /// The function looks them up (`Nj`), all of them evaluated where they are
    /// written.
    LookedUp,
}

/// A function of a drawing's namespace.
struct Function {
    /// The sets of parameters, the drawing first but for constructors.
    sets: Vec<Vec<Parameter>>,
    f: BuiltinFn,
    /// What it gives (`None`: nothing).
    gives: Option<Ty>,
    names: Names,
}

const LABEL: &[Parameter] = &[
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

const LINE: &[Parameter] = &[
    ("xloc", Kind::Constant),
    ("extend", Kind::Constant),
    ("color", Kind::Color),
    ("style", Kind::Constant),
    ("width", Kind::Number),
    ("force_overlay", Kind::Bool),
];

const BOX: &[Parameter] = &[
    ("border_color", Kind::Color),
    ("border_width", Kind::Number),
    ("border_style", Kind::Constant),
    ("extend", Kind::Constant),
    ("xloc", Kind::Constant),
    ("bgcolor", Kind::Color),
    ("text", Kind::Text),
    ("text_size", Kind::Size),
    ("text_color", Kind::Color),
    ("text_halign", Kind::Constant),
    ("text_valign", Kind::Constant),
    ("text_wrap", Kind::Constant),
    ("text_font_family", Kind::Constant),
    ("force_overlay", Kind::Bool),
];

const POLYLINE: &[Parameter] = &[
    ("points", Kind::Points),
    ("curved", Kind::Bool),
    ("closed", Kind::Bool),
    ("xloc", Kind::Constant),
    ("line_color", Kind::Color),
    ("fill_color", Kind::Color),
    ("line_style", Kind::Constant),
    ("line_width", Kind::Number),
    ("force_overlay", Kind::Bool),
];

/// The two sets of a constructor: by coordinates and by points.
fn sets(
    numbers: &[&'static str],
    points: &[&'static str],
    rest: &[Parameter],
) -> Vec<Vec<Parameter>> {
    let set = |names: &[&'static str], kind: Kind| {
        let first = names.iter().map(|n| (*n, kind));
        first.chain(rest.iter().copied()).collect()
    };
    vec![set(numbers, Kind::Number), set(points, Kind::Point)]
}

fn function(kind: Drawing, name: &str) -> Option<Function> {
    use Kind::{Color, Constant, Number, Point, Size, Text};
    let new = |sets: Vec<Vec<Parameter>>, f: BuiltinFn| {
        Some(Function {
            names: match sets.len() {
                1 => Names::Placed,
                _ => Names::AtRunTime,
            },
            sets,
            f,
            gives: Some(Ty::Drawing(kind)),
        })
    };
    let member = |f: BuiltinFn, rest: &[Parameter], gives: Option<Ty>| {
        let own = [("id", Kind::Drawing(kind))];
        Some(Function {
            sets: vec![own.iter().chain(rest).copied().collect()],
            f,
            gives,
            names: Names::LookedUp,
        })
    };
    let set = |f: BuiltinFn, rest: &[Parameter]| member(f, rest, None);
    let number = |f: BuiltinFn| member(f, &[], Some(Ty::Float));
    let copy = |f: BuiltinFn| member(f, &[], Some(Ty::Drawing(kind)));
    match kind {
        Drawing::Label => {
            use pine_draw::label as l;
            match name {
                "new" => new(sets(&["x", "y"], &["point"], LABEL), l::new),
                "copy" => copy(l::copy),
                "delete" => set(l::delete, &[]),
                "get_x" => number(l::get_x),
                "get_y" => number(l::get_y),
                "get_text" => member(l::get_text, &[], Some(Ty::Str)),
                "set_x" => set(l::set_x, &[("x", Number)]),
                "set_y" => set(l::set_y, &[("y", Number)]),
                "set_xy" => set(l::set_xy, &[("x", Number), ("y", Number)]),
                "set_text" => set(l::set_text, &[("text", Text)]),
                "set_color" => set(l::set_color, &[("color", Color)]),
                "set_textcolor" => set(l::set_textcolor, &[("textcolor", Color)]),
                "set_size" => set(l::set_size, &[("size", Size)]),
                "set_style" => set(l::set_style, &[("style", Constant)]),
                "set_textalign" => set(l::set_textalign, &[("textalign", Constant)]),
                "set_tooltip" => set(l::set_tooltip, &[("tooltip", Text)]),
                "set_xloc" => set(l::set_xloc, &[("x", Number), ("xloc", Constant)]),
                "set_yloc" => set(l::set_yloc, &[("yloc", Constant)]),
                "set_point" => set(l::set_point, &[("point", Point)]),
                "set_text_font_family" => {
                    set(l::set_text_font_family, &[("text_font_family", Constant)])
                }
                "set_text_formatting" => {
                    set(l::set_text_formatting, &[("text_formatting", Constant)])
                }
                _ => None,
            }
        }
        Drawing::Line => {
            use pine_draw::line as l;
            let corners = ["first_point", "second_point"];
            let numbers = ["x1", "y1", "x2", "y2"];
            let xy = &[("x", Number), ("y", Number)];
            match name {
                "new" => new(sets(&numbers, &corners, LINE), l::new),
                "copy" => copy(l::copy),
                "delete" => set(l::delete, &[]),
                "get_x1" => number(l::get_x1),
                "get_y1" => number(l::get_y1),
                "get_x2" => number(l::get_x2),
                "get_y2" => number(l::get_y2),
                "get_price" => Some(Function {
                    names: Names::Placed,
                    ..member(l::get_price, &[("x", Number)], Some(Ty::Float))?
                }),
                "set_x1" => set(l::set_x1, &[("x", Number)]),
                "set_y1" => set(l::set_y1, &[("y", Number)]),
                "set_x2" => set(l::set_x2, &[("x", Number)]),
                "set_y2" => set(l::set_y2, &[("y", Number)]),
                "set_xy1" => set(l::set_xy1, xy),
                "set_xy2" => set(l::set_xy2, xy),
                "set_color" => set(l::set_color, &[("color", Color)]),
                "set_width" => set(l::set_width, &[("width", Number)]),
                "set_style" => set(l::set_style, &[("style", Constant)]),
                "set_extend" => set(l::set_extend, &[("extend", Constant)]),
                "set_xloc" => {
                    let place = &[("x1", Number), ("x2", Number), ("xloc", Constant)];
                    set(l::set_xloc, place)
                }
                "set_first_point" => set(l::set_first_point, &[("point", Point)]),
                "set_second_point" => set(l::set_second_point, &[("point", Point)]),
                _ => None,
            }
        }
        Drawing::Box => {
            use pine_draw::boxes as b;
            let corners = ["top_left", "bottom_right"];
            let numbers = ["left", "top", "right", "bottom"];
            match name {
                "new" => new(sets(&numbers, &corners, BOX), b::new),
                "copy" => copy(b::copy),
                "delete" => set(b::delete, &[]),
                "get_left" => number(b::get_left),
                "get_right" => number(b::get_right),
                "get_top" => number(b::get_top),
                "get_bottom" => number(b::get_bottom),
                "set_left" => set(b::set_left, &[("left", Number)]),
                "set_right" => set(b::set_right, &[("right", Number)]),
                "set_top" => set(b::set_top, &[("top", Number)]),
                "set_bottom" => set(b::set_bottom, &[("bottom", Number)]),
                "set_lefttop" => set(b::set_lefttop, &[("left", Number), ("top", Number)]),
                "set_rightbottom" => {
                    set(b::set_rightbottom, &[("right", Number), ("bottom", Number)])
                }
                "set_top_left_point" => set(b::set_top_left_point, &[("point", Point)]),
                "set_bottom_right_point" => set(b::set_bottom_right_point, &[("point", Point)]),
                "set_xloc" => {
                    let place = &[("left", Number), ("right", Number), ("xloc", Constant)];
                    set(b::set_xloc, place)
                }
                "set_bgcolor" => set(b::set_bgcolor, &[("color", Color)]),
                "set_border_color" => set(b::set_border_color, &[("color", Color)]),
                "set_border_width" => set(b::set_border_width, &[("width", Number)]),
                "set_border_style" => set(b::set_border_style, &[("style", Constant)]),
                "set_extend" => set(b::set_extend, &[("extend", Constant)]),
                "set_text" => set(b::set_text, &[("text", Text)]),
                "set_text_color" => set(b::set_text_color, &[("text_color", Color)]),
                "set_text_size" => set(b::set_text_size, &[("text_size", Size)]),
                "set_text_halign" => set(b::set_text_halign, &[("text_halign", Constant)]),
                "set_text_valign" => set(b::set_text_valign, &[("text_valign", Constant)]),
                "set_text_wrap" => set(b::set_text_wrap, &[("text_wrap", Constant)]),
                "set_text_font_family" => {
                    set(b::set_text_font_family, &[("text_font_family", Constant)])
                }
                "set_text_formatting" => {
                    set(b::set_text_formatting, &[("text_formatting", Constant)])
                }
                _ => None,
            }
        }
        Drawing::Linefill => {
            use pine_draw::line as l;
            let line = Kind::Drawing(Drawing::Line);
            let side = |f: BuiltinFn| member(f, &[], Some(Ty::Drawing(Drawing::Line)));
            match name {
                "new" => {
                    let set = vec![("line1", line), ("line2", line), ("color", Color)];
                    new(vec![set], l::fill_new)
                }
                "delete" => set(l::fill_delete, &[]),
                "set_color" => set(l::fill_set_color, &[("color", Color)]),
                "get_line1" => side(l::fill_get_line1),
                "get_line2" => side(l::fill_get_line2),
                _ => None,
            }
        }
        Drawing::Polyline => match name {
            "new" => new(vec![POLYLINE.to_vec()], pine_draw::line::poly_new),
            "delete" => set(pine_draw::line::poly_delete, &[]),
            _ => None,
        },
        Drawing::Table => None,
    }
}

/// `chart.point.*`.
fn point_function(name: &str) -> Option<Function> {
    use pine_draw::drawing as d;
    const TIME: Parameter = ("time", Kind::Number);
    const INDEX: Parameter = ("index", Kind::Number);
    const PRICE: Parameter = ("price", Kind::Number);
    let (params, f): (&[Parameter], BuiltinFn) = match name.strip_prefix("chart.point.")? {
        "new" => (&[TIME, INDEX, PRICE], d::point_new),
        "from_index" => (&[INDEX, PRICE], d::point_from_index),
        "from_time" => (&[TIME, PRICE], d::point_from_time),
        "now" => (&[PRICE], d::point_now),
        "copy" => (&[("id", Kind::Point)], d::point_copy),
        _ => return None,
    };
    Some(Function {
        sets: vec![params.to_vec()],
        f,
        gives: Some(Ty::Udt(POINT)),
        names: Names::Placed,
    })
}

/// A method that also gets its source line (`md`), with which it finds no
/// names among its arguments any more: what it stores is their object.
fn gets_frame(method: &str) -> bool {
    matches!(
        method,
        "set_left"
            | "set_right"
            | "set_lefttop"
            | "set_rightbottom"
            | "set_top_left_point"
            | "set_bottom_right_point"
            | "set_xloc"
    )
}

/// The functions whose errors name the line they were called from.
pub(crate) fn is_framed(name: &str) -> bool {
    let of_box = name.strip_prefix("box.");
    name == "line.get_price" || of_box.is_some_and(|m| m == "new" || gets_frame(m))
}

/// A function that makes, changes or deletes a drawing: on requested bars it
/// gives `null` and does nothing (the `Me` decorator of the bundle).
pub(crate) fn draws(name: &str) -> bool {
    let method = name.split_once('.').map_or("", |n| n.1);
    match Drawing::of(name) {
        Some(Drawing::Table) => method != "all",
        Some(_) => matches!(method, "new" | "copy" | "delete") || method.starts_with("set_"),
        None => false,
    }
}

/// Whether a built-in is about a drawing: its functions, `line(x)`.
pub(crate) fn is_of_drawing(name: &str) -> bool {
    Drawing::of(name).is_some() || Drawing::from_name(name).is_some() || name == "drawing.receiver"
}

/// The functions a `var` initialiser wraps in a thunk (`FACTORY_METHODS`).
pub(crate) fn is_factory(name: &str) -> bool {
    matches!(
        name,
        "label.new"
            | "label.copy"
            | "line.new"
            | "line.copy"
            | "box.new"
            | "box.copy"
            | "linefill.new"
            | "polyline.new"
            | "table.new"
    )
}

/// The drawing of a type.
fn drawing(ty: Ty) -> Option<Drawing> {
    match ty {
        Ty::Drawing(d) => Some(d),
        _ => None,
    }
}

/// Whether an object's field is reached without a `?.` that would let na pass.
fn plainly_reached(e: &Expr) -> bool {
    match e {
        Expr::Field { object, .. } => plainly_reached(object),
        Expr::Method { optional, .. } => !optional,
        Expr::CallUser { .. } | Expr::Local(_) => true,
        _ => false,
    }
}

/// The part ahead of the first dot of a callee's name (`array` of
/// `array.get`).
fn space_of(callee: &ast::Expr) -> Option<String> {
    let name = callee_name(callee)?;
    Some(name.split_once('.')?.0.to_string())
}

impl Lowering {
    /// A drawing's function, or one of `chart.point`. `None`: `name` is none.
    pub(crate) fn drawing_call(
        &mut self,
        e: &ast::Expr,
        name: &str,
        args: &[ast::Arg],
        cx: Cx,
    ) -> Result<Option<Lowered>, CompileError> {
        let (function, hoisted) = match Drawing::of(name) {
            Some(kind) => {
                let method = name.split_once('.').map_or("", |n| n.1);
                if kind == Drawing::Table {
                    return self.table_call(e, method, args, cx).map(Some);
                }
                match function(kind, method) {
                    Some(function) => (function, true),
                    None => return Err(unsupported(format!("{name}()"), e.pos)),
                }
            }
            None => match point_function(name) {
                Some(function) => (function, false),
                None => return Ok(None),
            },
        };
        if cx.header {
            return Err(unsupported(format!("{name}() in a loop header"), e.pos));
        }
        let passing = hoisted.then_some(ArgParam::Plain);
        let (names, values) = self.bound(name, &function, args, cx, passing, 0, e.pos)?;
        let site = self.site(name, String::new(), names, e.pos.line);
        let call = Expr::Call {
            f: function.f,
            site,
            args: values,
        };
        let ty = function.gives.unwrap_or(Ty::Unknown);
        Ok(Some(match hoisted && !cx.lazy {
            true => (Expr::Temp(self.temp(call, node_id(e))), ty),
            false => (call, ty),
        }))
    }

    /// `var l = line.new(…)`: the call for the thunk, its arguments hoisted.
    pub(crate) fn drawing_thunk(
        &mut self,
        init: &ast::Expr,
        name: &str,
        args: &[ast::Arg],
    ) -> Result<Lowered, CompileError> {
        let (space, method) = name.split_once('.').expect("a factory");
        let kind = Drawing::from_name(space).expect("a factory");
        let function = function(kind, method).expect("a factory");
        let passing = Some(ArgParam::Plain);
        self.in_thunk = name == "linefill.new";
        let bound = self.bound(name, &function, args, Cx::STATEMENT, passing, 0, init.pos);
        self.in_thunk = false;
        let (names, values) = bound?;
        let values = values
            .into_iter()
            .map(|v| match v {
                Expr::Const(_) | Expr::Temp(_) => v,
                // `linefill.new(line.new(…), …)`: called when it is.
                Expr::Call { site, .. } if is_factory(&self.sites[site as usize].name) => v,
                v => Expr::Temp(self.temp(v, node_id(init))),
            })
            .collect();
        let site = self.site(name, String::new(), names, init.pos.line);
        let call = Expr::Call {
            f: function.f,
            site,
            args: values,
        };
        Ok((call, Ty::Drawing(kind)))
    }

    /// The arguments of a call: of a constructor bound at run time as written,
    /// each with its name (`""` for a positional one); else one for each
    /// parameter up to the last one given, `undefined` where none is.
    /// `passing`: how each is recorded, or `None` for plain values in place.
    /// `skip`: the drawing of a method takes the first parameter.
    #[allow(clippy::too_many_arguments)]
    fn bound(
        &mut self,
        name: &str,
        function: &Function,
        args: &[ast::Arg],
        cx: Cx,
        passing: Option<ArgParam>,
        skip: usize,
        pos: Pos,
    ) -> Result<(Vec<&'static str>, Vec<Expr>), CompileError> {
        let method = name.rsplit('.').next().unwrap_or("");
        let named = args.iter().position(|a| a.name.is_some());
        if function.names != Names::Placed {
            self.no_lost_local(args)?;
        }
        if let Some(first) = named {
            if let Some(a) = args[first..].iter().find(|a| a.name.is_none()) {
                return Err(unsupported(
                    format!("a positional argument of {name}() after a named one"),
                    a.start,
                ));
            }
            // The functions of `box` get their source line too.
            if gets_frame(method) && (skip > 0 || name.starts_with("box.")) {
                return Err(unsupported(
                    format!("named arguments of {name}() of this form"),
                    args[first].start,
                ));
            }
        }
        let of = |set: usize, n: &str| function.sets[set].iter().position(|(p, _)| *p == n);
        // Which set of parameters: told by a name only one of them has, else by
        // the first argument.
        let mut set = match function.sets.len() {
            1 => Some(0),
            _ => args.iter().find_map(|a| {
                let n = &a.name.as_ref()?.text;
                match (of(0, n), of(1, n)) {
                    (Some(_), None) => Some(0),
                    (None, Some(_)) => Some(1),
                    _ => None,
                }
            }),
        };
        let mut first = None;
        if set.is_none() {
            match args.first().filter(|a| a.name.is_none()) {
                Some(a) => {
                    let v = self.bound_value(&a.value, cx, passing)?;
                    set = Some(usize::from(v.1 == Ty::Udt(POINT)));
                    first = Some(v);
                }
                None => set = Some(0),
            }
        }
        let chosen = set.unwrap_or(0);
        let params = &function.sets[chosen];
        let mut places = Vec::with_capacity(args.len());
        for (i, a) in args.iter().enumerate() {
            let at = match &a.name {
                None => Some(i + skip).filter(|k| *k < params.len()),
                Some(n) => of(chosen, &n.text).filter(|k| *k >= skip),
            };
            let what = || match &a.name {
                None => format!("{name}() with {} arguments", args.len()),
                Some(n) => format!("{name}({}=)", n.text),
            };
            let Some(at) = at else {
                return Err(unsupported(what(), a.start));
            };
            if places.contains(&at) {
                return Err(unsupported(format!("{} twice", what()), a.start));
            }
            places.push(at);
        }
        // Those the code generator puts in their places are evaluated there.
        let mut order: Vec<usize> = (0..args.len()).collect();
        if function.names == Names::Placed {
            order.sort_by_key(|i| places[*i]);
        }
        let mut values: Vec<(usize, Expr)> = Vec::with_capacity(args.len());
        for i in order {
            let a = &args[i];
            let (v, ty) = match first.take_if(|_| i == 0) {
                Some(v) => v,
                None => self.bound_value(&a.value, cx, passing)?,
            };
            let (param, kind) = params[places[i]];
            // A place on the chart is the number of the object, not a width.
            let ty = match function.names {
                Names::AtRunTime if crate::strategy::PLACES.contains(&param) => ty.counted(),
                _ => ty,
            };
            if !kind.takes(ty, &a.value) {
                return Err(unsupported(
                    format!("{name}({param}=) of a {} value", ty.name()),
                    a.value.pos,
                ));
            }
            values.push((places[i], v));
        }
        if function.names == Names::AtRunTime {
            let names = args.iter().zip(&places).map(|(a, at)| match &a.name {
                None => "",
                Some(_) => params[*at].0,
            });
            let names = names.collect();
            return Ok((names, values.into_iter().map(|v| v.1).collect()));
        }
        // A setter without its value, a polyline without its points.
        let required = match function.gives {
            Some(_) if function.names == Names::Placed && method != "get_price" => 1,
            _ => params.len(),
        };
        // `chart.point.now()` is one of no price.
        let missing = (skip..required).any(|k| !places.contains(&k));
        if missing && (!name.starts_with("chart.point.") || method == "copy") {
            return Err(unsupported(
                format!("{name}() with {} arguments", args.len()),
                pos,
            ));
        }
        if values.windows(2).any(|w| w[0].0 > w[1].0) {
            // Evaluated as written, then taken by name.
            let seen = values.iter().filter(|(_, v)| self.keeps_place(v)).count();
            if seen > 1 && (passing.is_none() || cx.lazy) {
                return Err(unsupported(
                    format!("named arguments of {name}() in this order"),
                    pos,
                ));
            }
            for (_, v) in values.iter_mut().filter(|_| seen > 1) {
                let e = std::mem::replace(v, Expr::Const(Value::Undef));
                *v = Expr::Temp(self.temp(e, 0));
            }
            values.sort_by_key(|v| v.0);
        }
        let count = values.last().map_or(skip, |v| v.0 + 1);
        let mut given = values.into_iter().peekable();
        let values = (skip..count)
            .map(|k| match given.next_if(|v| v.0 == k) {
                Some((_, v)) => v,
                None => Expr::Const(Value::Undef),
            })
            .collect();
        Ok((params[..count].iter().map(|p| p.0).collect(), values))
    }

    /// An argument of a drawing's function.
    fn bound_value(
        &mut self,
        value: &ast::Expr,
        cx: Cx,
        passing: Option<ArgParam>,
    ) -> Result<Lowered, CompileError> {
        if self.in_thunk {
            self.in_thunk = false;
            let made = self.factory_thunk(value);
            self.in_thunk = true;
            if let Some(made) = made? {
                return Ok(made);
            }
        }
        let written = crate::reassoc::reassociate(value);
        match passing {
            Some(passing) => {
                let before = self.loose;
                let (v, ty) = self.ordered_argument(&written, cx, passing)?;
                Ok((self.placed(v, value, cx, before), ty))
            }
            None => {
                self.no_bare_series(value)?;
                self.expr(&written, cx)
            }
        }
    }

    /// The drawings `line.all` and the like name.
    fn all_of(&self, name: &str) -> Option<Drawing> {
        Drawing::from_name(name.strip_suffix(".all")?).filter(|kind| !self.hides(kind.name()))
    }

    pub(crate) fn is_all_drawings(&self, e: &ast::Expr) -> bool {
        callee_name(e).is_some_and(|n| self.all_of(&n).is_some())
    }

    /// `line.all` and the like: an array of the live ones, made where it stands.
    pub(crate) fn all_drawings(&mut self, name: &str, pos: Pos) -> Option<Lowered> {
        let kind = self.all_of(name)?;
        let f: BuiltinFn = match kind {
            Drawing::Label => pine_draw::label::all,
            Drawing::Line => pine_draw::line::all,
            Drawing::Box => pine_draw::boxes::all,
            Drawing::Linefill => pine_draw::line::fill_all,
            Drawing::Polyline => pine_draw::line::poly_all,
            Drawing::Table => pine_draw::table::all,
        };
        let site = self.site(name, String::new(), Vec::new(), pos.line);
        let call = Expr::Call {
            f,
            site,
            args: Vec::new(),
        };
        Some((call, Ty::Array(Elem::Drawing(kind))))
    }

    // -----------------------------------------------------------------
    // Methods.

    /// The drawing `x` in `x.m(…)` is, as far as its text tells.
    pub(crate) fn drawing_of(&self, x: &ast::Expr) -> Option<Drawing> {
        match &x.pinets_node().kind {
            ExprKind::Ident { name, .. } if self.hides(name) => drawing(self.lookup(name)?.ty()),
            // `t.l.set_y(…)`: a field that holds one.
            ExprKind::Member {
                object: owner,
                property: field,
            } => drawing(self.udts.field(self.udt_of(owner)?, field)?.1),
            ExprKind::Index { object, .. } => self.drawing_of(object),
            ExprKind::Call { callee, args, .. } => {
                if let ExprKind::Member { object, property } = &callee.pinets_node().kind {
                    if let Some(kind) = self.element_of(object, property) {
                        return Some(kind);
                    }
                    if let Some(kind) = self.drawing_of(object) {
                        return drawing(function(kind, property)?.gives?);
                    }
                }
                let name = callee_name(callee)?;
                let (space, method) = name.split_once('.')?;
                if self.hides(space) {
                    return None;
                }
                match Drawing::from_name(space) {
                    Some(Drawing::Table) => (method == "new").then_some(Drawing::Table),
                    Some(kind) => drawing(function(kind, method)?.gives?),
                    None if matches!(space, "array" | "map" | "matrix") => {
                        self.element_of(&args.first()?.value, method)
                    }
                    None => None,
                }
            }
            _ => None,
        }
    }

    /// The drawing `xs.get(i)` and the like give: `xs` a variable or `line.all`.
    fn element_of(&self, xs: &ast::Expr, method: &str) -> Option<Drawing> {
        let of = |e: Elem| match e {
            Elem::Drawing(d) => Some(d),
            _ => None,
        };
        let ty = match &xs.pinets_node().kind {
            ExprKind::Ident { name, .. } => self.lookup(name)?.ty(),
            ExprKind::Member { object, property } => {
                match callee_name(xs).and_then(|n| self.all_of(&n)) {
                    Some(kind) => Ty::Array(Elem::Drawing(kind)),
                    None => self.udts.field(self.udt_of(object)?, property)?.1,
                }
            }
            _ => return None,
        };
        let element = |m: &str| matches!(m, "get" | "first" | "last" | "pop" | "shift" | "remove");
        match ty {
            Ty::Array(e) if element(method) => of(e),
            Ty::Map(_, e) if matches!(method, "get" | "put" | "remove") => of(e),
            Ty::Matrix(e) if method == "get" => of(e),
            _ => None,
        }
    }

    /// Whether `x.m(…)` is a plain call, a TypeError on na, and not
    /// `$.drawingOrNa(x)?.m?.(…)` or `$.get(x, 0)?.m?.(…)`; `None`: a form that
    /// is not modelled.
    fn plain_call(&self, x: &ast::Expr, method: &str, cx: Cx) -> Option<bool> {
        let stood_in = method.starts_with("get_") || method.starts_with("set_");
        Some(match &x.pinets_node().kind {
            // `for l in ls`: `l.delete()`, but `$.drawingOrNa(l).set_x(v)`.
            ExprKind::Ident { name, .. } => {
                let local = matches!(self.lookup(name)?, crate::lower::Binding::Local { .. });
                local && !stood_in
            }
            ExprKind::Member { .. } | ExprKind::Index { .. } => false,
            ExprKind::Call { callee, .. } => match &callee.pinets_node().kind {
                // `$.call(f, …)`.
                ExprKind::Ident { .. } => !(stood_in || method == "delete"),
                // A hoisted call of a namespace: `$.get(temp, 0)`.
                _ => match space_of(callee) {
                    Some(space) if !self.hides(&space) && self.drawing_of(callee).is_none() => {
                        cx.lazy || space_is_all(callee)
                    }
                    _ => true,
                },
            },
            _ => return None,
        })
    }

    /// `x.m(…)` of a drawing: in place, `x` first.
    pub(crate) fn drawing_method(
        &mut self,
        object: &ast::Expr,
        method: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
    ) -> Result<Option<Lowered>, CompileError> {
        if self.own_method(object, method) {
            return Ok(None);
        }
        let Some(kind) = self.drawing_of(object) else {
            return Ok(None);
        };
        let receiver = self.drawing_receiver(object, cx)?;
        self.method_of(receiver, kind, object, method, args, cx, pos)
            .map(Some)
    }

    /// The receiver of a method, an error on na where the call is a plain one.
    pub(crate) fn checked_receiver(
        &mut self,
        receiver: Expr,
        object: &ast::Expr,
        method: &str,
        cx: Cx,
        pos: Pos,
    ) -> Result<Expr, CompileError> {
        // `a.get(0).l.copy()`, `x.l.copy()` of a JavaScript name: plain calls;
        // `delete` of a field never is one.
        let field = matches!(object.pinets_node().kind, ExprKind::Member { .. });
        let plain = match self.plain_call(object, method, cx) {
            Some(false) if field && method == "copy" => Some(plainly_reached(&receiver)),
            plain => plain,
        };
        match plain {
            Some(true) => {
                let site = self.site("drawing.receiver", String::new(), vec!["id"], pos.line);
                Ok(Expr::Call {
                    f: pine_draw::drawing::receiver,
                    site,
                    args: vec![receiver],
                })
            }
            Some(false) => Ok(receiver),
            None => Err(unsupported(format!("{method}() of this expression"), pos)),
        }
    }

    /// The receiver of a method. The history of a hoisted call
    /// (`line.new(…)[1].delete()`) is `$.get(temp, 1)` of the drawing itself:
    /// the one just made.
    fn drawing_receiver(&mut self, x: &ast::Expr, cx: Cx) -> Result<Expr, CompileError> {
        if let ExprKind::Index { object, index } = &x.pinets_node().kind {
            if let ExprKind::Call { callee, .. } = &object.pinets_node().kind {
                let hoisted = !matches!(callee.pinets_node().kind, ExprKind::Ident { .. })
                    && space_of(callee).is_some_and(|s| !self.hides(&s))
                    && !space_is_all(callee);
                if hoisted {
                    if cx.lazy || !matches!(index.pinets_node().kind, ExprKind::Number { .. }) {
                        return Err(unsupported("the history of this drawing here", x.pos));
                    }
                    return Ok(self.expr(object, cx)?.0);
                }
            }
        }
        // `q[1].l.get_x()` is one even in a `param` (§4 T97 is of fields).
        let bare = std::mem::replace(&mut self.bare_fields, false);
        let receiver = self.expr(x, cx);
        self.bare_fields = bare;
        Ok(receiver?.0)
    }

    /// The call of a method on a receiver lowered already.
    #[allow(clippy::too_many_arguments)]
    pub(crate) fn method_of(
        &mut self,
        receiver: Expr,
        kind: Drawing,
        object: &ast::Expr,
        method: &str,
        args: &[ast::Arg],
        cx: Cx,
        pos: Pos,
    ) -> Result<Lowered, CompileError> {
        let refused = |what: String| Err(unsupported(what, pos));
        if kind == Drawing::Table {
            let receiver = self.checked_receiver(receiver, object, method, cx, pos)?;
            let call = self.table_method(receiver, method, args, pos)?;
            return Ok((call, Ty::Unknown));
        }
        let Some(function) = function(kind, method).filter(|_| method != "new") else {
            return refused(format!("{method}() on a {}", kind.name()));
        };
        if cx.header {
            return refused(format!("{method}() in a loop header"));
        }
        let receiver = self.checked_receiver(receiver, object, method, cx, pos)?;
        let name = format!("{}.{method}", kind.name());
        let (names, mut values) = self.bound(&name, &function, args, cx, None, 1, pos)?;
        values.insert(0, receiver);
        let id = pine_draw::drawing::METHOD.to_string();
        let site = self.site(&name, id, names, pos.line);
        let call = Expr::Call {
            f: function.f,
            site,
            args: values,
        };
        Ok((call, function.gives.unwrap_or(Ty::Unknown)))
    }

    /// Whether `e` is a drawing's function or method without a value
    /// (`l.set_x(v)`, `line.delete(l)`).
    pub(crate) fn void_drawing_call(&self, e: &ast::Expr) -> bool {
        let ExprKind::Call { callee, .. } = &e.pinets_node().kind else {
            return false;
        };
        let ExprKind::Member { object, property } = &callee.pinets_node().kind else {
            return false;
        };
        let space = match &object.pinets_node().kind {
            ExprKind::Ident { name, .. } if !self.hides(name) => Drawing::from_name(name),
            _ => None,
        };
        let kind = match space {
            None if self.own_method(object, property) => None,
            None => self.drawing_of(object),
            space => space,
        };
        match kind {
            Some(Drawing::Table) => crate::tables::is_void(property),
            Some(kind) => function(kind, property).is_some_and(|f| f.gives.is_none()),
            None => false,
        }
    }
}

/// `line.all.first(…)`: a call of a property's method, never hoisted.
fn space_is_all(callee: &ast::Expr) -> bool {
    callee_name(callee).is_some_and(|n| n.matches('.').count() == 2 && n.contains(".all."))
}
