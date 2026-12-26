// SPDX-License-Identifier: AGPL-3.0-only

//! `line.*`, `linefill.*` and `polyline.*` (M4): PineTS's `LineHelper`,
//! `LinefillHelper` and `PolylineHelper` (`yn`, `Wu`, `ld` in the bundle) with
//! the site's collection rules (`web/pine-drawing-build.ts`).

use std::rc::Rc;

use pine_vm::ir::CallSite;
use pine_vm::object::{Line, Linefill, ObjRef, Object, Polyline};
use pine_vm::{RunError, State, Value};

use crate::args::{bind, ArgType, Passing};
use crate::drawing::{
    absent, all as every, any, arg, color, getters, live, object, or, or_default, or_missing,
    point_of, resolve_point, setters, Result, METHOD,
};

/// The two sets of parameters of `line.new` (`HX`).
pub const NEW: &[&str] = &[
    "x1",
    "y1",
    "x2",
    "y2",
    "xloc",
    "extend",
    "color",
    "style",
    "width",
    "force_overlay",
];
pub const NEW_POINTS: &[&str] = &[
    "first_point",
    "second_point",
    "xloc",
    "extend",
    "color",
    "style",
    "width",
    "force_overlay",
];

/// `WX`.
fn new_type(name: &str) -> Option<ArgType> {
    Some(match name {
        "x1" | "y1" | "x2" | "y2" | "width" => ArgType::Number,
        "xloc" | "extend" | "style" => ArgType::Str,
        "color" => ArgType::Color,
        "force_overlay" => ArgType::Boolean,
        "first_point" | "second_point" => ArgType::Point,
        _ => return None,
    })
}

/// `line.new(…)` (`yn.new`, `_createLine`).
pub fn new(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let r = bind(
        &[NEW, NEW_POINTS],
        new_type,
        &site.params,
        args,
        Passing::Plain,
    );
    let mut xloc = r.value("xloc");
    let (x1, y1, x2, y2) = match point_of(r.get("first_point")) {
        Some(first) => {
            let (x1, place) = resolve_point(&first, &xloc);
            xloc = or(xloc, place);
            let [_, _, y1] = first;
            match point_of(r.get("second_point")) {
                Some(second) => {
                    let (x2, _) = resolve_point(&second, &xloc);
                    let [_, _, y2] = second;
                    (x1, y1, x2, y2)
                }
                None => (x1, y1, Value::Num(0.0), Value::NA),
            }
        }
        None => (r.value("x1"), r.value("y1"), r.value("x2"), r.value("y2")),
    };
    let line = Line {
        id: state.drawings.lines.id(),
        x1,
        y1,
        x2,
        y2,
        xloc: or_default(xloc, "bi"),
        extend: or_default(r.value("extend"), "none"),
        color: or_default(r.value("color"), ""),
        style: or_default(r.value("style"), "style_solid"),
        width: or(r.value("width"), Value::Num(1.0)),
        force_overlay: match r.value("force_overlay") {
            Value::Undef => Value::Bool(false),
            v => v,
        },
        deleted: false,
    };
    Ok(add(state, line))
}

fn add(state: &mut State, line: Line) -> Value {
    let line = object(Object::Line(Box::new(line)));
    state.drawings.lines.add(Rc::clone(&line));
    Value::Obj(line)
}

/// `line.copy(id)`: any line, a deleted one too, as a new live one.
pub fn copy(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let Some(source) = any(args) else {
        return Ok(Value::Undef);
    };
    let copied = match &*source.borrow() {
        Object::Line(l) => (**l).clone(),
        _ => return Ok(Value::Undef),
    };
    let id = state.drawings.lines.id();
    let line = Line {
        id,
        deleted: false,
        ..copied
    };
    Ok(add(state, line))
}

/// `line.delete(id)`, with the fills of it.
pub fn delete(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    if let Some(line) = any(args) {
        state.drawings.delete_line(&line);
    }
    Ok(Value::Undef)
}

pub fn all(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    every(&state.drawings.lines)
}

setters! { Line:
    set_x1 { x1 |v| v }
    set_y1 { y1 |v| v }
    set_x2 { x2 |v| v }
    set_y2 { y2 |v| v }
    set_xy1 { x1 |v| v, y1 |v| v }
    set_xy2 { x2 |v| v, y2 |v| v }
    set_color { color |v| v }
    set_width { width |v| or(v, Value::Num(1.0)) }
    set_style { style |v| v }
    set_extend { extend |v| v }
    set_xloc { x1 |v| v, x2 |v| v, xloc |v| v }
}

getters! { Line: get_x1 x1 get_y1 y1 get_x2 x2 get_y2 y2 }

/// `set_first_point`, `set_second_point`: `r && (…)`, na does nothing.
fn set_point(args: &[Value], set: impl FnOnce(&mut Line, Value, Value)) -> Result {
    if let (Some(o), Some(point)) = (live(args), point_of(args.get(1))) {
        if let Object::Line(l) = &mut *o.borrow_mut() {
            let (x, _) = resolve_point(&point, &l.xloc);
            let [_, _, price] = point;
            set(l, x, price);
        }
    }
    Ok(Value::Undef)
}

pub fn set_first_point(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    set_point(args, |l, x, y| (l.x1, l.y1) = (x, y))
}

pub fn set_second_point(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    set_point(args, |l, x, y| (l.x2, l.y2) = (x, y))
}

/// `line.get_price(id, x)`: `y1 + (x - x1) / (x2 - x1) * (y2 - y1)`.
pub fn get_price(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let Some(o) = live(args) else {
        return Ok(absent(site, args, Value::NA));
    };
    let Object::Line(l) = &*o.borrow() else {
        return Ok(Value::NA);
    };
    if !matches!(&l.xloc, Value::Str(s) if s.as_str() == "bi") {
        return Err(RunError::builtin(
            state.idx,
            "RE10119",
            "'line.get_price' must be used with lines created using 'xloc=xloc.bar_index'.",
            "line.get_price",
            site.frame.as_ref(),
        ));
    }
    let [x1, y1, x2, y2] = [&l.x1, &l.y1, &l.x2, &l.y2].map(Value::to_number);
    let run = x2 - x1;
    Ok(Value::Num(if run == 0.0 {
        f64::NAN
    } else {
        y1 + (arg(args, 1).to_number() - x1) / run * (y2 - y1)
    }))
}

// ---------------------------------------------------------------------
// `linefill.*`.

fn line_of(v: Option<&Value>) -> Option<ObjRef> {
    match v {
        Some(Value::Obj(o)) if matches!(&*o.borrow(), Object::Line(_)) => Some(Rc::clone(o)),
        _ => None,
    }
}

/// `linefill.new(line1, line2, color)`: the live fill of the two lines gets the
/// colour; without two lines `null`.
pub fn fill_new(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let (Some(line1), Some(line2)) = (line_of(args.first()), line_of(args.get(1))) else {
        return Ok(Value::Null);
    };
    let shade = arg(args, 2);
    let fills = &mut state.drawings.linefills;
    let known = fills
        .list
        .iter()
        .position(|fill| match &mut *fill.borrow_mut() {
            Object::Linefill(f) => {
                let of =
                    |a: &ObjRef, b: &ObjRef| Rc::ptr_eq(&f.line1, a) && Rc::ptr_eq(&f.line2, b);
                let is = !f.deleted && (of(&line1, &line2) || of(&line2, &line1));
                if is {
                    f.color = shade.clone();
                }
                is
            }
            _ => false,
        });
    if let Some(at) = known {
        fills.renew(at);
        return Ok(Value::Obj(Rc::clone(&fills.list[at])));
    }
    let fill = object(Object::Linefill(Box::new(Linefill {
        id: fills.id(),
        line1,
        line2,
        color: shade,
        deleted: false,
    })));
    fills.push(Rc::clone(&fill));
    // `r = live - max; if (!(max > 0 && r <= 5)) for (…) { if (r <= 0) break; … }`:
    // a limit of na takes every one.
    let over = fills.live_count as f64 - fills.max;
    if !(fills.max > 0.0 && over <= 5.0) {
        fills.retire(if over.is_nan() { f64::INFINITY } else { over });
    }
    Ok(Value::Obj(fill))
}

pub fn fill_delete(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    if let Some(fill) = any(args) {
        state.drawings.linefills.delete(&fill);
    }
    Ok(Value::Undef)
}

/// `linefill.set_color(id, color)`.
pub fn fill_set_color(_: &mut State, _: &CallSite, args: &[Value]) -> Result {
    if let Some(o) = live(args) {
        if let Object::Linefill(f) = &mut *o.borrow_mut() {
            f.color = arg(args, 1);
        }
    }
    Ok(Value::Undef)
}

/// `linefill.get_line1(id)`: `e ? e.line1 : undefined`, of a deleted fill too;
/// as a method NaN of na.
fn fill_line(site: &CallSite, args: &[Value], line: impl Fn(&Linefill) -> &ObjRef) -> Result {
    let Some(o) = any(args) else {
        return Ok(match &*site.id == METHOD {
            true => absent(site, args, Value::NA),
            false => Value::Undef,
        });
    };
    let line = match &*o.borrow() {
        Object::Linefill(f) => Value::Obj(Rc::clone(line(f))),
        _ => Value::Undef,
    };
    Ok(line)
}

pub fn fill_get_line1(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    fill_line(site, args, |f| &f.line1)
}

pub fn fill_get_line2(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    fill_line(site, args, |f| &f.line2)
}

pub fn fill_all(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    every(&state.drawings.linefills)
}

// ---------------------------------------------------------------------
// `polyline.*`.

/// `polyline.new(points, curved, closed, xloc, line_color, fill_color,
/// line_style, line_width, force_overlay)`, `undefined` for one left out. The
/// points are copied.
pub fn poly_new(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    let points = match args.first() {
        Some(Value::Obj(o)) => match &*o.borrow() {
            Object::Array(a) => {
                let points = a.elements();
                points.iter().filter_map(|p| point_of(Some(p))).collect()
            }
            _ => Vec::new(),
        },
        _ => Vec::new(),
    };
    let shade = |i: usize, default: &str| color(or_default(arg(args, i), default), default);
    let flag = |i: usize| or_missing(arg(args, i), Value::Bool(false));
    let polyline = Polyline {
        id: state.drawings.polylines.id(),
        points,
        curved: flag(1),
        closed: flag(2),
        xloc: or(arg(args, 3), Value::str("bi")),
        line_color: shade(4, "#2962ff"),
        fill_color: shade(5, ""),
        line_style: or(arg(args, 6), Value::str("style_solid")),
        line_width: or(arg(args, 7), Value::Num(1.0)),
        force_overlay: flag(8),
        deleted: false,
    };
    let polyline = object(Object::Polyline(Box::new(polyline)));
    state.drawings.polylines.push(Rc::clone(&polyline));
    state.drawings.due = true;
    Ok(Value::Obj(polyline))
}

pub fn poly_delete(state: &mut State, _: &CallSite, args: &[Value]) -> Result {
    if let Some(polyline) = any(args) {
        state.drawings.polylines.delete(&polyline);
    }
    Ok(Value::Undef)
}

pub fn poly_all(state: &mut State, _: &CallSite, _: &[Value]) -> Result {
    every(&state.drawings.polylines)
}
