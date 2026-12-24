// SPDX-License-Identifier: AGPL-3.0-only

//! `label.*` (M2 phase 7, DESIGN.md §1.12.2): PineTS's `LabelHelper` and
//! `LabelObject` (`rn` and `Hu` in the bundle) with the site's v6 defaults
//! (`web/pine-drawing-build.ts:72-78`) and collection
//! (`web/pine-worker-build.ts:709-719`). The properties keep the
//! JavaScript values the constructor or a setter stored; the model
//! converts them (`model.rs`).

use std::cell::RefCell;
use std::rc::Rc;

use pine_vm::ir::CallSite;
use pine_vm::object::{Label, Object};
use pine_vm::{RunError, State, Value};

use crate::args::{bind, ArgType, Passing};
use crate::drawing::{
    absent, all as every, getters, live, or, or_default, point_of, resolve_point, setters,
};

/// `label.new`'s first signature (`yX[0]`); the second starts with a
/// `chart.point`.
pub const NEW_PARAMS: &[&str] = &[
    "x",
    "y",
    "text",
    "xloc",
    "yloc",
    "color",
    "style",
    "textcolor",
    "size",
    "textalign",
    "tooltip",
    "text_font_family",
    "force_overlay",
    "text_formatting",
];

pub const NEW_POINT: &[&str] = &[
    "point",
    "text",
    "xloc",
    "yloc",
    "color",
    "style",
    "textcolor",
    "size",
    "textalign",
    "tooltip",
    "text_font_family",
    "force_overlay",
    "text_formatting",
];

/// `_X`.
fn new_type(name: &str) -> Option<ArgType> {
    Some(match name {
        "x" | "y" => ArgType::Number,
        "text" | "xloc" | "yloc" | "style" | "textalign" | "tooltip" | "text_font_family"
        | "text_formatting" => ArgType::Str,
        "color" | "textcolor" => ArgType::Color,
        "size" => ArgType::Size,
        "force_overlay" => ArgType::Boolean,
        "point" => ArgType::Point,
        _ => return None,
    })
}

/// `_resolve(e)`: NaN is `null` (the arguments are plain values already).
fn resolve(v: Value) -> Value {
    match v {
        Value::Num(n) if n.is_nan() => Value::Null,
        v => v,
    }
}

fn label_value(label: Label) -> Value {
    Value::Obj(Rc::new(RefCell::new(Object::Label(Box::new(label)))))
}

/// Adds a label (`_labels.push(g)`, `_enforceMaxCount()`).
fn add(state: &mut State, label: Value) -> Value {
    if let Value::Obj(o) = &label {
        state.drawings.labels.add(Rc::clone(o));
    }
    label
}

fn next_id(state: &mut State) -> u32 {
    state.drawings.labels.id()
}

/// `label.new(...)` (`rn.new`, `_createLabel`).
pub fn new(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let r = bind(
        &[NEW_PARAMS, NEW_POINT],
        new_type,
        &site.params,
        args,
        Passing::Plain,
    );
    let mut xloc = r.value("xloc");
    let (x, y) = match point_of(r.get("point")) {
        Some(point) => {
            let (x, place) = resolve_point(&point, &xloc);
            xloc = or(xloc, place);
            let [_, _, price] = point;
            (x, price)
        }
        None => (resolve(r.value("x")), resolve(r.value("y"))),
    };
    let id = next_id(state);
    let label = Label {
        id,
        x,
        y,
        text: resolve(or_default(r.value("text"), "")),
        xloc: resolve(or_default(xloc, "bi")),
        yloc: resolve(or_default(r.value("yloc"), "pr")),
        // v6: `#2962ff` with white text (`pine-drawing-build.ts:72-78`).
        color: resolve(or_default(r.value("color"), "#2962ff")),
        style: resolve(or_default(r.value("style"), "style_label_down")),
        textcolor: resolve(or_default(r.value("textcolor"), "#ffffff")),
        size: resolve(or_default(r.value("size"), "normal")),
        textalign: resolve(or_default(r.value("textalign"), "center")),
        tooltip: resolve(or_default(r.value("tooltip"), "")),
        text_font_family: resolve(or_default(r.value("text_font_family"), "default")),
        force_overlay: match r.value("force_overlay") {
            Value::Undef => Value::Bool(false),
            v => v,
        },
        // `this._resolve(f) || "none"`.
        text_formatting: {
            let v = resolve(or_default(r.value("text_formatting"), "none"));
            if v.truthy() {
                v
            } else {
                Value::str("none")
            }
        },
        deleted: false,
    };
    Ok(add(state, label_value(label)))
}

/// `Hu._clone()`: the constructor's defaults apply to `undefined`
/// properties (`""` for the colours there, not the v6 ones).
fn clone_label(l: &Label, id: u32) -> Label {
    Label {
        id,
        x: l.x.clone(),
        y: l.y.clone(),
        text: or_default(l.text.clone(), ""),
        xloc: or_default(l.xloc.clone(), "bi"),
        yloc: or_default(l.yloc.clone(), "pr"),
        color: or_default(l.color.clone(), ""),
        style: or_default(l.style.clone(), "style_label_down"),
        textcolor: or_default(l.textcolor.clone(), ""),
        size: or_default(l.size.clone(), "normal"),
        textalign: or_default(l.textalign.clone(), "center"),
        tooltip: or_default(l.tooltip.clone(), ""),
        text_font_family: or_default(l.text_font_family.clone(), "default"),
        force_overlay: match &l.force_overlay {
            Value::Undef => Value::Bool(false),
            v => v.clone(),
        },
        text_formatting: or_default(l.text_formatting.clone(), "none"),
        deleted: false,
    }
}

/// `label.copy(id)` / `id.copy()`: a falsy id gives `undefined`; any label,
/// a deleted one included, is cloned into a new live label.
pub fn copy(state: &mut State, _site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let id = args.first().cloned().unwrap_or(Value::Undef);
    if !id.truthy() {
        return Ok(Value::Undef);
    }
    let Value::Obj(o) = &id else {
        return Ok(Value::Undef);
    };
    let cloned = match &*o.borrow() {
        Object::Label(l) => Some((**l).clone()),
        _ => None,
    };
    let Some(source) = cloned else {
        // `e._clone` of something else: not a function.
        return Err(RunError::new("e._clone is not a function"));
    };
    let new_id = next_id(state);
    Ok(add(state, label_value(clone_label(&source, new_id))))
}

/// The label an argument holds, if any.
fn label_of(v: &Value) -> Option<Rc<RefCell<Object>>> {
    match v {
        Value::Obj(o) if matches!(&*o.borrow(), Object::Label(_)) => Some(Rc::clone(o)),
        _ => None,
    }
}

/// `label.delete(id)`: `e && (e._deleted = true)`.
pub fn delete(state: &mut State, _site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    if let Some(o) = args.first().and_then(label_of) {
        state.drawings.labels.delete(&o);
    }
    Ok(Value::Undef)
}

setters! { Label:
    set_x { x |v| v }
    set_y { y |v| v }
    set_xy { x |v| v, y |v| v }
    set_text { text |v| v }
    set_color { color |v| v }
    set_textcolor { textcolor |v| v }
    set_size { size |v| v }
    set_style { style |v| v }
    set_textalign { textalign |v| v }
    set_tooltip { tooltip |v| v }
    set_xloc { x resolve, xloc resolve }
    set_yloc { yloc |v| v }
    set_text_font_family { text_font_family resolve }
    set_text_formatting { text_formatting resolve }
}

/// `label.set_point(id, point)`: na does nothing.
pub fn set_point(_: &mut State, _: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    if let (Some(o), Some(point)) = (live(args), point_of(args.get(1))) {
        if let Object::Label(l) = &mut *o.borrow_mut() {
            let (x, _) = resolve_point(&point, &l.xloc);
            let [_, _, price] = point;
            (l.x, l.y) = (x, price);
        }
    }
    Ok(Value::Undef)
}

getters! { Label: get_x x get_y y }

/// `label.get_text(id)`: `""` of a na or a deleted one.
pub fn get_text(_: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let Some(o) = live(args) else {
        return Ok(absent(site, args, Value::str("")));
    };
    let text = match &*o.borrow() {
        Object::Label(l) => l.text.clone(),
        _ => Value::str(""),
    };
    Ok(text)
}

/// `label.all`: the live labels, a fresh array.
pub fn all(state: &mut State, _site: &CallSite, _args: &[Value]) -> Result<Value, RunError> {
    every(&state.drawings.labels)
}
