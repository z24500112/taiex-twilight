// SPDX-License-Identifier: AGPL-3.0-only

//! `box.*` (M4): PineTS's `BoxHelper` (`yr` in the bundle) with the site's
//! v6 defaults and its checks of a bar index (`web/pine-drawing-build.ts`,
//! `_stockBoxX`).

use std::rc::Rc;

use pine_vm::ir::CallSite;
use pine_vm::object::{BoxDrawing, Object};
use pine_vm::value::number_to_string;
use pine_vm::{RunError, State, Value};

use crate::args::{bind, ArgType, Passing};
use crate::drawing::{
    all as every, any, arg, color, getters, live, object, or, or_default, or_missing, point_of,
    resolve_point, setters, Result,
};

/// The two sets of parameters of `box.new` (`JX`).
pub const NEW: &[&str] = &[
    "left",
    "top",
    "right",
    "bottom",
    "border_color",
    "border_width",
    "border_style",
    "extend",
    "xloc",
    "bgcolor",
    "text",
    "text_size",
    "text_color",
    "text_halign",
    "text_valign",
    "text_wrap",
    "text_font_family",
    "force_overlay",
];
pub const NEW_POINTS: &[&str] = &[
    "top_left",
    "bottom_right",
    "border_color",
    "border_width",
    "border_style",
    "extend",
    "xloc",
    "bgcolor",
    "text",
    "text_size",
    "text_color",
    "text_halign",
    "text_valign",
    "text_wrap",
    "text_font_family",
    "force_overlay",
];

/// `eZ`.
fn new_type(name: &str) -> Option<ArgType> {
    Some(match name {
        "left" | "top" | "right" | "bottom" | "border_width" => ArgType::Number,
        "top_left" | "bottom_right" => ArgType::Point,
        "border_color" | "bgcolor" | "text_color" => ArgType::Color,
        "text_size" => ArgType::Size,
        "force_overlay" => ArgType::Boolean,
        "border_style" | "extend" | "xloc" | "text" | "text_halign" | "text_valign"
        | "text_wrap" | "text_font_family" => ArgType::Str,
        _ => return None,
    })
}

/// The sides of a box.
#[derive(Clone, Copy, PartialEq)]
enum Side {
    Left,
    Right,
}

/// `_stockBoxX(mode, x, side, operation, frame)`: a bar index may not be more
/// than 500 bars past the last bar or 10,000 behind the current one.
fn check(
    state: &State,
    site: &CallSite,
    mode: &Value,
    x: Value,
    side: Side,
    operation: &str,
) -> Result {
    let by_index = matches!(mode, Value::Str(s) if matches!(s.as_str(), "bi" | "bar_index"));
    let at = match x {
        Value::Num(at) if by_index && at.is_finite() => at,
        x => return Ok(x),
    };
    let (current, last) = (state.idx as f64, state.bars.len() as f64 - 1.0);
    let error = |code: &str, message: &str| {
        RunError::builtin(state.idx, code, message, operation, site.frame.as_ref())
    };
    if at > last + 500.0 {
        return Err(error(
            "RE10020",
            "Objects positioned using xloc.bar_index cannot be drawn further than 500 bars into the future.",
        ));
    }
    if at < current - 10000.0 {
        let (name, setter) = match side {
            Side::Left => ("left", "box.set_(left*/xloc)()"),
            Side::Right => ("right", "box.set_(right*/xlock)()"),
        };
        let function = match operation {
            "box.new" => "box.new()",
            _ => setter,
        };
        return Err(error(
            "RE10026",
            &format!(
                "Bar index value of the `{name}` argument ({}) in `{function}` is too far from the current bar index. Try using `time` instead.",
                number_to_string(at)
            ),
        ));
    }
    Ok(Value::Num(at))
}

/// `box.new(…)` (`yr.new`, `_createBox`).
pub fn new(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let r = bind(
        &[NEW, NEW_POINTS],
        new_type,
        &site.params,
        args,
        Passing::Plain,
    );
    let mut xloc = r.value("xloc");
    let (left, top, right, bottom) = match point_of(r.get("top_left")) {
        Some(first) => {
            let (left, place) = resolve_point(&first, &xloc);
            xloc = or(xloc, place);
            let [_, _, top] = first;
            match point_of(r.get("bottom_right")) {
                Some(second) => {
                    let (right, _) = resolve_point(&second, &xloc);
                    let [_, _, bottom] = second;
                    (left, top, right, bottom)
                }
                None => (left, top, Value::Num(0.0), Value::NA),
            }
        }
        None => (
            r.value("left"),
            r.value("top"),
            r.value("right"),
            r.value("bottom"),
        ),
    };
    let mode = or_missing(xloc.clone(), Value::str("bi"));
    let left = check(state, site, &mode, left, Side::Left, "box.new")?;
    let right = check(state, site, &mode, right, Side::Right, "box.new")?;
    let shade =
        |name: &str, default: &str, falsy: &str| color(or_default(r.value(name), default), falsy);
    let text = |name: &str, default: &str| or(r.value(name), Value::str(default));
    let drawing = BoxDrawing {
        id: state.drawings.boxes.id(),
        left,
        top,
        right,
        bottom,
        xloc: or_default(xloc, "bi"),
        extend: or_default(r.value("extend"), "none"),
        border_color: shade("border_color", "#2962ff", "#2962ff"),
        border_style: text("border_style", "style_solid"),
        border_width: or_missing(r.value("border_width"), Value::Num(1.0)),
        bgcolor: shade("bgcolor", "#2962ff", "#2962ff"),
        text: text("text", ""),
        text_color: shade("text_color", "#ffffff", "#000000"),
        text_size: text("text_size", "auto"),
        text_halign: text("text_halign", "center"),
        text_valign: text("text_valign", "center"),
        text_wrap: text("text_wrap", "wrap_none"),
        text_font_family: text("text_font_family", "default"),
        text_formatting: Value::str("format_none"),
        force_overlay: match r.value("force_overlay") {
            Value::Undef => Value::Bool(false),
            v => v,
        },
        deleted: false,
    };
    Ok(add(state, drawing))
}

fn add(state: &mut State, drawing: BoxDrawing) -> Value {
    let drawing = object(Object::Box(Box::new(drawing)));
    state.drawings.boxes.add(Rc::clone(&drawing));
    Value::Obj(drawing)
}

/// `box.copy(id)`: any box, a deleted one too, as a new live one.
pub fn copy(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let Some(source) = any(args) else {
        return Ok(Value::Undef);
    };
    let copied = match &*source.borrow() {
        Object::Box(b) => (**b).clone(),
        _ => return Ok(Value::Undef),
    };
    let id = state.drawings.boxes.id();
    let drawing = BoxDrawing {
        id,
        deleted: false,
        ..copied
    };
    Ok(add(state, drawing))
}

pub fn delete(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    if let Some(drawing) = any(args) {
        state.drawings.boxes.delete(&drawing);
    }
    Ok(Value::Undef)
}

pub fn all(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    every(&state.drawings.boxes)
}

getters! { Box: get_left left get_right right get_top top get_bottom bottom }

setters! { Box:
    set_top { top |v| v }
    set_bottom { bottom |v| v }
    set_bgcolor { bgcolor |v| v }
    set_border_color { border_color |v| v }
    set_border_width { border_width |v| or_missing(v, Value::Num(1.0)) }
    set_border_style { border_style |v| v }
    set_extend { extend |v| v }
    set_text { text |v| or(v, Value::str("")) }
    set_text_color { text_color |v| v }
    set_text_size { text_size |v| v }
    set_text_halign { text_halign |v| v }
    set_text_valign { text_valign |v| v }
    set_text_wrap { text_wrap |v| v }
    set_text_font_family { text_font_family |v| v }
    set_text_formatting { text_formatting |v| v }
}

/// A setter of a side: the x is checked, then stored with the y beside it.
fn set_side(
    state: &State,
    site: &CallSite,
    args: &[Value],
    side: Side,
    operation: &str,
    place: impl FnOnce(&BoxDrawing) -> Option<(Value, Option<Value>)>,
) -> Result {
    let Some(o) = live(args) else {
        return Ok(Value::Undef);
    };
    if let Object::Box(b) = &mut *o.borrow_mut() {
        if let Some((x, y)) = place(b) {
            let x = check(state, site, &b.xloc, x, side, operation)?;
            let (at, beside) = match side {
                Side::Left => (&mut b.left, &mut b.top),
                Side::Right => (&mut b.right, &mut b.bottom),
            };
            *at = x;
            if let Some(y) = y {
                *beside = y;
            }
        }
    }
    Ok(Value::Undef)
}

macro_rules! sides {
    ($($name:ident $operation:literal $side:ident $corner:literal)*) => {
        $(pub fn $name(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
            let y = $corner.then(|| arg(args, 2));
            set_side(state, site, args, Side::$side, $operation, |_| Some((arg(args, 1), y)))
        })*
    };
}

sides! {
    set_left "box.set_left" Left false
    set_right "box.set_right" Right false
    set_lefttop "box.set_lefttop" Left true
    set_rightbottom "box.set_rightbottom" Right true
}

/// `set_top_left_point`, `set_bottom_right_point`: na does nothing.
fn corner(b: &BoxDrawing, args: &[Value]) -> Option<(Value, Option<Value>)> {
    let point = point_of(args.get(1))?;
    let (x, _) = resolve_point(&point, &b.xloc);
    let [_, _, price] = point;
    Some((x, Some(price)))
}

pub fn set_top_left_point(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let operation = "box.set_top_left_point";
    set_side(state, site, args, Side::Left, operation, |b| {
        corner(b, args)
    })
}

pub fn set_bottom_right_point(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let operation = "box.set_bottom_right_point";
    set_side(state, site, args, Side::Right, operation, |b| {
        corner(b, args)
    })
}

/// `box.set_xloc(id, left, right, xloc)`.
pub fn set_xloc(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let Some(o) = live(args) else {
        return Ok(Value::Undef);
    };
    let mode = arg(args, 3);
    let operation = "box.set_xloc";
    let left = check(state, site, &mode, arg(args, 1), Side::Left, operation)?;
    let right = check(state, site, &mode, arg(args, 2), Side::Right, operation)?;
    if let Object::Box(b) = &mut *o.borrow_mut() {
        (b.left, b.right, b.xloc) = (left, right, mode);
    }
    Ok(Value::Undef)
}
