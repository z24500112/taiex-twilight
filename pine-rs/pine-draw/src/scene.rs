// SPDX-License-Identifier: AGPL-3.0-only

//! The lines, boxes, fills and polylines of the model (M4): `Yoe`, `Xoe`,
//! `Koe` and `rle` of the bundle, from what `toPlotData` gives of each
//! drawing after the last bar.

use pine_vm::object::{BoxDrawing, Line, Linefill, ObjRef, Object, Polyline};
use pine_vm::outputs::Drawings;
use pine_vm::value::number_to_string;
use pine_vm::Value;

use crate::model::{coordinate, font_family, lower_str, named_size, or, Ids};
use crate::Json;

/// The model's `lines`, `boxes`, `linefills` and `polylines`.
pub(crate) struct Scene {
    pub lines: Json,
    pub boxes: Json,
    pub linefills: Json,
    pub polylines: Json,
}

pub(crate) fn scene(drawings: &Drawings, instance_id: &str, ids: &mut Ids) -> Scene {
    let mut next = |kind: &str, id: u32| {
        let id = number_to_string(f64::from(id));
        ids.next(instance_id, kind, &id)
    };
    // Those with `force_overlay` come behind the others (`__lines_overlay__`).
    let ordered = |list: &[ObjRef], forced: &dyn Fn(&Object) -> bool| {
        let (over, own): (Vec<ObjRef>, Vec<ObjRef>) =
            list.iter().cloned().partition(|o| forced(&o.borrow()));
        own.into_iter().chain(over).collect::<Vec<_>>()
    };
    let truthy = |v: &Value| v.truthy();
    let mut lines = Vec::new();
    for o in ordered(
        &drawings.lines.list,
        &|o| matches!(o, Object::Line(l) if truthy(&l.force_overlay)),
    ) {
        if let Object::Line(l) = &*o.borrow() {
            lines.extend(drawn_line(l, || next("line", l.id), true));
        }
    }
    let mut boxes = Vec::new();
    for o in ordered(
        &drawings.boxes.list,
        &|o| matches!(o, Object::Box(b) if truthy(&b.force_overlay)),
    ) {
        if let Object::Box(b) = &*o.borrow() {
            boxes.extend(drawn_box(b, || next("box", b.id)));
        }
    }
    let mut linefills = Vec::new();
    for o in ordered(
        &drawings.linefills.list,
        &|o| matches!(o, Object::Linefill(f) if overlaid(f)),
    ) {
        if let Object::Linefill(f) = &*o.borrow() {
            // A line the collection took: nothing to fill from.
            let gone = |l: &ObjRef| l.borrow().deleted() == Some(true);
            if !gone(&f.line1) && !gone(&f.line2) {
                linefills.extend(drawn_fill(f, next("linefill", f.id)));
            }
        }
    }
    let mut polylines = Vec::new();
    for o in &drawings.polylines.list {
        if let Object::Polyline(p) = &*o.borrow() {
            polylines.extend(drawn_polyline(p, || next("polyline", p.id)));
        }
    }
    Scene {
        lines: Json::Arr(lines),
        boxes: Json::Arr(boxes),
        linefills: Json::Arr(linefills),
        polylines: Json::Arr(polylines),
    }
}

fn overlaid(f: &Linefill) -> bool {
    let of = |l: &ObjRef| matches!(&*l.borrow(), Object::Line(l) if l.force_overlay.truthy());
    of(&f.line1) || of(&f.line2)
}

/// `U1`.
fn place(xloc: &Value) -> &'static str {
    let v = lower_str(xloc);
    if v == "bt" || v.contains("time") {
        "bar_time"
    } else {
        "bar_index"
    }
}

/// `cR`.
fn extension(v: &Value) -> &'static str {
    match lower_str(v).as_str() {
        "b" | "both" => "both",
        "l" | "left" => "left",
        "r" | "right" => "right",
        _ => "none",
    }
}

/// `q1("line", …)`: the site's code of a line style by its name.
fn line_style(v: &Value) -> String {
    let v = lower_str(v);
    let named = match v.as_str() {
        "sol" => "solid",
        "dsh" => "dashed",
        "dot" => "dotted",
        "al" => "arrow_left",
        "ar" => "arrow_right",
        "ab" => "arrow_both",
        other => other,
    };
    named.to_string()
}

/// `Av`.
fn dashes(v: &Value) -> &'static str {
    let v = line_style(v);
    if v.contains("dot") {
        "dotted"
    } else if v.contains("dash") {
        "dashed"
    } else {
        "solid"
    }
}

/// The arrows of a line style: at its left end, at its right end.
fn arrows(v: &Value) -> (bool, bool) {
    let v = line_style(v);
    let v = v.strip_prefix("style_").unwrap_or(&v);
    (
        matches!(v, "arrow_left" | "arrow_both"),
        matches!(v, "arrow_right" | "arrow_both"),
    )
}

/// `uR`: the colour, and whether there is none to see.
pub(crate) fn stroke(v: &Value) -> (Option<String>, bool) {
    match v {
        Value::Undef => (None, false),
        Value::Str(s) if s.is_empty() => (None, false),
        Value::Str(_) => {
            let color = or(Some(v));
            let invisible = color.is_none();
            (color, invisible)
        }
        _ => (None, true),
    }
}

/// `_v`: a line whose four coordinates are finite.
fn drawn_line(l: &Line, id: impl FnOnce() -> String, own: bool) -> Option<Json> {
    // The id is taken before the coordinates are looked at.
    let id = id();
    let [x1, y1, x2, y2] = [&l.x1, &l.y1, &l.x2, &l.y2].map(coordinate);
    let (x1, y1, x2, y2) = (x1?, y1?, x2?, y2?);
    let (color, invisible) = stroke(&l.color);
    let (left, right) = arrows(&l.style);
    let mut j = Json::obj()
        .with("id", id)
        .with("paneId", "unrouted")
        .with("xloc", place(&l.xloc))
        .with("x1", x1)
        .with("y1", y1)
        .with("x2", x2)
        .with("y2", y2)
        .with("extend", extension(&l.extend));
    if let Some(color) = color {
        j.push("color", color);
    }
    j.push("invisible", invisible);
    j.push("width", coordinate(&l.width).unwrap_or(1.0).max(1.0));
    j.push("style", dashes(&l.style));
    j.push("arrowLeft", left);
    j.push("arrowRight", right);
    j.push(
        "overlay",
        own && matches!(l.force_overlay, Value::Bool(true)),
    );
    Some(j)
}

fn drawn_box(b: &BoxDrawing, id: impl FnOnce() -> String) -> Option<Json> {
    let [left, top, right, bottom] = [&b.left, &b.top, &b.right, &b.bottom].map(coordinate);
    let (left, top, right, bottom) = (left?, top?, right?, bottom?);
    let formatting = lower_str(&b.text_formatting);
    let mut j = Json::obj()
        .with("id", id())
        .with("paneId", "unrouted")
        .with("xloc", place(&b.xloc))
        .with("left", left)
        .with("top", top)
        .with("right", right)
        .with("bottom", bottom)
        .with("extend", extension(&b.extend));
    for (key, color) in [("bgColor", &b.bgcolor), ("borderColor", &b.border_color)] {
        if let Some(c) = or(Some(color)) {
            j.push(key, c);
        }
    }
    j.push(
        "borderWidth",
        coordinate(&b.border_width).unwrap_or(1.0).max(0.0),
    );
    j.push("borderStyle", dashes(&b.border_style));
    if let Value::Str(t) = &b.text {
        if !t.is_empty() {
            j.push("text", t.as_str());
        }
    }
    if let Some(c) = or(Some(&b.text_color)) {
        j.push("textColor", c);
    }
    // `Qoe`.
    j.push(
        "textSize",
        match &b.text_size {
            Value::Num(n) if n.is_finite() => named_size(*n).to_string(),
            v => match lower_str(v).as_str() {
                s @ ("tiny" | "small" | "normal" | "large" | "huge") => s.to_string(),
                _ => "auto".to_string(),
            },
        },
    );
    let one_of = |v: &Value, sides: [&'static str; 2]| {
        let v = lower_str(v);
        sides.into_iter().find(|s| *s == v).unwrap_or("center")
    };
    j.push("hAlign", one_of(&b.text_halign, ["left", "right"]));
    j.push("vAlign", one_of(&b.text_valign, ["top", "bottom"]));
    j.push("wrap", lower_str(&b.text_wrap).contains("auto"));
    j.push("fontFamily", font_family(&b.text_font_family));
    j.push("bold", formatting.contains("bold"));
    j.push("italic", formatting.contains("italic"));
    j.push("overlay", matches!(b.force_overlay, Value::Bool(true)));
    Some(j)
}

fn drawn_fill(f: &Linefill, id: String) -> Option<Json> {
    let line = |l: &ObjRef, side: &str| match &*l.borrow() {
        Object::Line(l) => drawn_line(l, || format!("{id}:{side}"), false),
        _ => None,
    };
    let (line1, line2) = (line(&f.line1, "a")?, line(&f.line2, "b")?);
    let mut j = Json::obj()
        .with("id", id)
        .with("paneId", "unrouted")
        .with("line1", line1)
        .with("line2", line2);
    if let Some(c) = or(Some(&f.color)) {
        j.push("color", c);
    }
    let forced = |l: &ObjRef| match &*l.borrow() {
        Object::Line(l) => l.force_overlay.truthy(),
        _ => false,
    };
    j.push("overlay", forced(&f.line1) || forced(&f.line2));
    Some(j)
}

/// A polyline of two points or more: each by its time or its index, whichever
/// `xloc` asks for, else the one it has.
fn drawn_polyline(p: &Polyline, id: impl FnOnce() -> String) -> Option<Json> {
    let by = place(&p.xloc);
    let mut points = Vec::new();
    for [time, index, price] in &p.points {
        let (first, second, other) = match by {
            "bar_time" => (time, index, "bar_index"),
            _ => (index, time, "bar_time"),
        };
        let (x, xloc) = match (coordinate(first), coordinate(second)) {
            (Some(x), _) => (x, by),
            (None, Some(x)) => (x, other),
            (None, None) => continue,
        };
        if let Some(price) = coordinate(price) {
            points.push(
                Json::obj()
                    .with("xloc", xloc)
                    .with("x", x)
                    .with("price", price),
            );
        }
    }
    if points.len() < 2 {
        return None;
    }
    let (left, right) = arrows(&p.line_style);
    let is_true = |v: &Value| matches!(v, Value::Bool(true));
    let mut j = Json::obj()
        .with("id", id())
        .with("paneId", "unrouted")
        .with("points", Json::Arr(points))
        .with("curved", is_true(&p.curved))
        .with("closed", is_true(&p.closed));
    for (key, color) in [("lineColor", &p.line_color), ("fillColor", &p.fill_color)] {
        if let Some(c) = or(Some(color)) {
            j.push(key, c);
        }
    }
    j.push(
        "lineWidth",
        coordinate(&p.line_width).unwrap_or(1.0).max(1.0),
    );
    j.push("lineStyle", dashes(&p.line_style));
    j.push("arrowLeft", left);
    j.push("arrowRight", right);
    j.push("overlay", is_true(&p.force_overlay));
    Some(j)
}
