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
use pine_vm::object::{ElemKind, Label, Object, PineArray};
use pine_vm::{RunError, State, Value};

use crate::args::{bind, ArgType, Passing};

/// `label.new`'s first signature (`yX[0]`); the second starts with a
/// `chart.point`, which the compiler refuses but whose positions still
/// take part in the binding.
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

const POINT_PARAMS: &[&str] = &[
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

/// A JavaScript default parameter: applies to `undefined` only.
fn or_default(v: Value, default: &str) -> Value {
    match v {
        Value::Undef => Value::str(default),
        v => v,
    }
}

fn label_value(label: Label) -> Value {
    Value::Obj(Rc::new(RefCell::new(Object::Label(Box::new(label)))))
}

/// Adds a label (`_labels.push(g)`, `_enforceMaxCount()`).
fn add(state: &mut State, label: Value) -> Value {
    if let Value::Obj(o) = &label {
        state.labels.add(Rc::clone(o));
    }
    label
}

fn next_id(state: &mut State) -> u32 {
    let id = state.labels.next_id;
    state.labels.next_id += 1;
    id
}

/// `label.new(...)` (`rn.new`, `_createLabel`).
pub fn new(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    let r = bind(
        &[NEW_PARAMS, POINT_PARAMS],
        new_type,
        &site.params,
        args,
        Passing::Plain,
    );
    let id = next_id(state);
    let label = Label {
        id,
        x: resolve(r.value("x")),
        y: resolve(r.value("y")),
        text: resolve(or_default(r.value("text"), "")),
        xloc: resolve(or_default(r.value("xloc"), "bi")),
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
        state.labels.delete(&o);
    }
    Ok(Value::Undef)
}

/// A setter's property.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Prop {
    X,
    Y,
    Xy,
    Text,
    Color,
    TextColor,
    Size,
    Style,
    TextAlign,
    Tooltip,
    /// `set_xloc(id, x, xloc)`: both resolved.
    Xloc,
    Yloc,
    /// Resolved (`this._resolve(r)`).
    FontFamily,
    /// Resolved.
    Formatting,
}

impl Prop {
    pub fn of_setter(name: &str) -> Option<Prop> {
        Some(match name {
            "set_x" => Prop::X,
            "set_y" => Prop::Y,
            "set_xy" => Prop::Xy,
            "set_text" => Prop::Text,
            "set_color" => Prop::Color,
            "set_textcolor" => Prop::TextColor,
            "set_size" => Prop::Size,
            "set_style" => Prop::Style,
            "set_textalign" => Prop::TextAlign,
            "set_tooltip" => Prop::Tooltip,
            "set_xloc" => Prop::Xloc,
            "set_yloc" => Prop::Yloc,
            "set_text_font_family" => Prop::FontFamily,
            "set_text_formatting" => Prop::Formatting,
            _ => return None,
        })
    }

    /// The number of values after the id.
    pub fn arity(self) -> usize {
        match self {
            Prop::Xy | Prop::Xloc => 2,
            _ => 1,
        }
    }
}

/// `rn.set_*(e, r[, n])`: `e && !e._deleted && (e.prop = r)`.
fn set(prop: Prop, args: &[Value]) {
    let Some(o) = args.first().and_then(label_of) else {
        return;
    };
    let a = args.get(1).cloned().unwrap_or(Value::Undef);
    let b = args.get(2).cloned().unwrap_or(Value::Undef);
    let Object::Label(l) = &mut *o.borrow_mut() else {
        return;
    };
    if l.deleted {
        return;
    }
    match prop {
        Prop::X => l.x = a,
        Prop::Y => l.y = a,
        Prop::Xy => {
            l.x = a;
            l.y = b;
        }
        Prop::Text => l.text = a,
        Prop::Color => l.color = a,
        Prop::TextColor => l.textcolor = a,
        Prop::Size => l.size = a,
        Prop::Style => l.style = a,
        Prop::TextAlign => l.textalign = a,
        Prop::Tooltip => l.tooltip = a,
        Prop::Xloc => {
            l.x = resolve(a);
            l.xloc = resolve(b);
        }
        Prop::Yloc => l.yloc = a,
        Prop::FontFamily => l.text_font_family = resolve(a),
        Prop::Formatting => l.text_formatting = resolve(a),
    }
}

macro_rules! setter {
    ($name:ident, $prop:ident) => {
        pub fn $name(
            _state: &mut State,
            _site: &CallSite,
            args: &[Value],
        ) -> Result<Value, RunError> {
            set(Prop::$prop, args);
            Ok(Value::Undef)
        }
    };
}

setter!(set_x, X);
setter!(set_y, Y);
setter!(set_xy, Xy);
setter!(set_text, Text);
setter!(set_color, Color);
setter!(set_textcolor, TextColor);
setter!(set_size, Size);
setter!(set_style, Style);
setter!(set_textalign, TextAlign);
setter!(set_tooltip, Tooltip);
setter!(set_xloc, Xloc);
setter!(set_yloc, Yloc);
setter!(set_text_font_family, FontFamily);
setter!(set_text_formatting, Formatting);

/// The setter of a property.
pub fn setter(prop: Prop) -> pine_vm::BuiltinFn {
    match prop {
        Prop::X => set_x,
        Prop::Y => set_y,
        Prop::Xy => set_xy,
        Prop::Text => set_text,
        Prop::Color => set_color,
        Prop::TextColor => set_textcolor,
        Prop::Size => set_size,
        Prop::Style => set_style,
        Prop::TextAlign => set_textalign,
        Prop::Tooltip => set_tooltip,
        Prop::Xloc => set_xloc,
        Prop::Yloc => set_yloc,
        Prop::FontFamily => set_text_font_family,
        Prop::Formatting => set_text_formatting,
    }
}

/// A getter: `e && !e._deleted ? e.prop : NaN` (`""` for the text).
fn get(args: &[Value], read: impl Fn(&Label) -> Value, na: Value) -> Value {
    let Some(o) = args.first().and_then(label_of) else {
        return na;
    };
    let Object::Label(l) = &*o.borrow() else {
        return na;
    };
    if l.deleted {
        na
    } else {
        read(l)
    }
}

pub fn get_x(_state: &mut State, _site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    Ok(get(args, |l| l.x.clone(), Value::NA))
}

pub fn get_y(_state: &mut State, _site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    Ok(get(args, |l| l.y.clone(), Value::NA))
}

pub fn get_text(_state: &mut State, _site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    Ok(get(args, |l| l.text.clone(), Value::str("")))
}

/// `label.all`: the live labels, a fresh array.
pub fn all(state: &mut State, _site: &CallSite, _args: &[Value]) -> Result<Value, RunError> {
    let items = state.labels.live().into_iter().map(Value::Obj).collect();
    Ok(PineArray::new(items, ElemKind::Any).into_value())
}

/// What a method call on a label variable does
/// (`$.drawingOrNa(lb)?.set_x?.(v)`, `$.get(lb, 0)?.delete?.()`): a na
/// receiver is `NA_DRAWING`, whose getters give NaN (`""` for the text) and
/// whose setters do nothing; a label runs its method, which goes through
/// its helper (the namespace function). The receiver comes first.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Method {
    Set(Prop),
    GetX,
    GetY,
    GetText,
    /// `?.delete?.()`
    Delete,
    /// `?.copy?.()`
    Copy,
}

impl Method {
    pub fn of(name: &str) -> Option<Method> {
        if let Some(p) = Prop::of_setter(name) {
            return Some(Method::Set(p));
        }
        Some(match name {
            "get_x" => Method::GetX,
            "get_y" => Method::GetY,
            "get_text" => Method::GetText,
            "delete" => Method::Delete,
            "copy" => Method::Copy,
            _ => return None,
        })
    }

    /// The number of arguments after the receiver.
    pub fn arity(self) -> usize {
        match self {
            Method::Set(p) => p.arity(),
            _ => 0,
        }
    }
}

fn is_na(v: &Value) -> bool {
    matches!(v, Value::Undef | Value::Null) || matches!(v, Value::Num(n) if n.is_nan())
}

fn method(
    m: Method,
    state: &mut State,
    site: &CallSite,
    args: &[Value],
) -> Result<Value, RunError> {
    let receiver = args.first().cloned().unwrap_or(Value::Undef);
    match m {
        // `$.get(lb, 0)?.delete?.()`: no `drawingOrNa`; only a label has
        // the method.
        Method::Delete => delete(state, site, args),
        Method::Copy => {
            if label_of(&receiver).is_some() {
                copy(state, site, args)
            } else {
                Ok(Value::Undef)
            }
        }
        _ if is_na(&receiver) => Ok(match m {
            Method::GetText => Value::str(""),
            _ => Value::NA,
        }),
        _ if label_of(&receiver).is_none() => Ok(Value::Undef),
        Method::Set(p) => {
            set(p, args);
            Ok(Value::Undef)
        }
        Method::GetX => get_x(state, site, args),
        Method::GetY => get_y(state, site, args),
        Method::GetText => get_text(state, site, args),
    }
}

macro_rules! method_fn {
    ($name:ident, $m:expr) => {
        pub fn $name(
            state: &mut State,
            site: &CallSite,
            args: &[Value],
        ) -> Result<Value, RunError> {
            method($m, state, site, args)
        }
    };
}

method_fn!(m_set_x, Method::Set(Prop::X));
method_fn!(m_set_y, Method::Set(Prop::Y));
method_fn!(m_set_xy, Method::Set(Prop::Xy));
method_fn!(m_set_text, Method::Set(Prop::Text));
method_fn!(m_set_color, Method::Set(Prop::Color));
method_fn!(m_set_textcolor, Method::Set(Prop::TextColor));
method_fn!(m_set_size, Method::Set(Prop::Size));
method_fn!(m_set_style, Method::Set(Prop::Style));
method_fn!(m_set_textalign, Method::Set(Prop::TextAlign));
method_fn!(m_set_tooltip, Method::Set(Prop::Tooltip));
method_fn!(m_set_xloc, Method::Set(Prop::Xloc));
method_fn!(m_set_yloc, Method::Set(Prop::Yloc));
method_fn!(m_set_text_font_family, Method::Set(Prop::FontFamily));
method_fn!(m_set_text_formatting, Method::Set(Prop::Formatting));
method_fn!(m_get_x, Method::GetX);
method_fn!(m_get_y, Method::GetY);
method_fn!(m_get_text, Method::GetText);
method_fn!(m_delete, Method::Delete);
method_fn!(m_copy, Method::Copy);

/// The implementation of a method call.
/// The receiver of `a.get(0).set_text(…)`: a plain call, a TypeError of the
/// JavaScript engine on na.
pub fn receiver(_: &mut State, site: &CallSite, args: &[Value]) -> Result<Value, RunError> {
    match args {
        [Value::Obj(o)] if matches!(&*o.borrow(), Object::Label(_)) => Ok(args[0].clone()),
        _ => Err(RunError::new(format!(
            "not supported yet: a method of a na label at {}:0",
            site.line
        ))),
    }
}

pub fn method_fn(m: Method) -> pine_vm::BuiltinFn {
    match m {
        Method::Set(p) => match p {
            Prop::X => m_set_x,
            Prop::Y => m_set_y,
            Prop::Xy => m_set_xy,
            Prop::Text => m_set_text,
            Prop::Color => m_set_color,
            Prop::TextColor => m_set_textcolor,
            Prop::Size => m_set_size,
            Prop::Style => m_set_style,
            Prop::TextAlign => m_set_textalign,
            Prop::Tooltip => m_set_tooltip,
            Prop::Xloc => m_set_xloc,
            Prop::Yloc => m_set_yloc,
            Prop::FontFamily => m_set_text_font_family,
            Prop::Formatting => m_set_text_formatting,
        },
        Method::GetX => m_get_x,
        Method::GetY => m_get_y,
        Method::GetText => m_get_text,
        Method::Delete => m_delete,
        Method::Copy => m_copy,
    }
}
