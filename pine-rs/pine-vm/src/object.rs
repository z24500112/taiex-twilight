// SPDX-License-Identifier: AGPL-3.0-only

//! Objects (DESIGN.md §1.8.6, §2.3): values with reference semantics, shared
//! by assignment, history and the carry. M2 phase 5: arrays
//! (`PineArrayObject {array, type}` of PineTS, `at` in the bundle).

use std::cell::RefCell;
use std::fmt;
use std::rc::Rc;

use crate::value::Value;

/// A shared object.
pub type ObjRef = Rc<RefCell<Object>>;

pub enum Object {
    Array(PineArray),
    /// An instance of a user-defined type (`ki` in the bundle).
    Udt(UdtObject),
    /// A map (`PineMapObject`, `So` in the bundle).
    Map(PineMap),
    /// A matrix (`PineMatrixObject`, `Ut` in the bundle).
    Matrix(PineMatrix),
    /// A label of `label.new` (`Hu` in the bundle; M2 phase 7).
    Label(Box<Label>),
    /// What `plot()` and `hline()` return: the `context.plots` entry, which
    /// `fill()` names by its key (M2 phase 7).
    Plot(PlotHandle),
    /// A table of `table.new` (`Zu` in the bundle; M3).
    Table(Box<Table>),
}

impl fmt::Debug for Object {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Object::Array(a) => write!(f, "array<{}>{:?}", a.kind.name(), a.items),
            Object::Udt(o) => write!(f, "udt{}{:?}", o.udt, o.values),
            Object::Map(m) => write!(f, "map{:?}", m.entries),
            Object::Matrix(m) => write!(f, "matrix{:?}", m.rows),
            Object::Label(l) => write!(f, "label{}", l.id),
            Object::Plot(p) => write!(f, "plot {}", p.key),
            Object::Table(t) => write!(f, "table{}", t.id),
        }
    }
}

/// A label (`Hu`, PineTS `LabelObject` with the site's v6 defaults): every
/// property is the JavaScript value the constructor or a setter stored,
/// unconverted (the model converts them, DESIGN.md §1.12.2).
#[derive(Debug, Clone)]
pub struct Label {
    /// `dX++`: the worker's label counter (a new worker per stock).
    pub id: u32,
    pub x: Value,
    pub y: Value,
    pub text: Value,
    pub xloc: Value,
    pub yloc: Value,
    pub color: Value,
    pub style: Value,
    pub textcolor: Value,
    pub size: Value,
    pub textalign: Value,
    pub tooltip: Value,
    pub text_font_family: Value,
    pub force_overlay: Value,
    pub text_formatting: Value,
    pub deleted: bool,
}

/// A table (`Zu`, PineTS `TableObject`): its properties as given, the
/// columns and rows truncated.
#[derive(Debug, Clone)]
pub struct Table {
    /// `XX++`: the worker's table counter.
    pub id: u32,
    pub position: Value,
    pub columns: f64,
    pub rows: f64,
    pub bgcolor: Value,
    pub frame_color: Value,
    pub frame_width: Value,
    pub border_color: Value,
    pub border_width: Value,
    pub force_overlay: Value,
    pub deleted: bool,
    /// By row and column.
    pub cells: Vec<Vec<Option<Box<Cell>>>>,
    /// `[startCol, startRow, endCol, endRow]`.
    pub merges: Vec<[f64; 4]>,
}

/// A cell; under another one (`merged`) it stands for that (`parent`: its
/// column and row).
#[derive(Debug, Clone)]
pub struct Cell {
    pub text: Value,
    pub width: Value,
    pub height: Value,
    pub text_color: Value,
    pub text_halign: Value,
    pub text_valign: Value,
    pub text_size: Value,
    pub bgcolor: Value,
    pub tooltip: Value,
    pub text_font_family: Value,
    pub text_formatting: Value,
    pub merged: bool,
    pub parent: Option<(f64, f64)>,
}

impl Default for Cell {
    /// `_defaultCell()`.
    fn default() -> Cell {
        Cell {
            text: Value::str(""),
            width: Value::Num(0.0),
            height: Value::Num(0.0),
            text_color: Value::str("#000000"),
            text_halign: Value::str("center"),
            text_valign: Value::str("center"),
            text_size: Value::str("normal"),
            bgcolor: Value::str(""),
            tooltip: Value::str(""),
            text_font_family: Value::str("default"),
            text_formatting: Value::str("none"),
            merged: false,
            parent: None,
        }
    }
}

/// The `context.plots` entry `plot()`/`hline()` return (`_plotKey`).
#[derive(Debug, Clone)]
pub struct PlotHandle {
    pub key: Rc<str>,
    /// Made by `hline()` (`options.style === "hline"`).
    pub hline: bool,
}

/// An object of a user-defined type: its fields in declaration order.
#[derive(Debug, Clone)]
pub struct UdtObject {
    /// The type (`Program::types`).
    pub udt: u32,
    /// The field names, shared by every object of the type.
    pub names: Rc<[Rc<str>]>,
    /// `undefined` for a field without value.
    pub values: Vec<Value>,
    /// The fields of the object's definition (`_definition`, what
    /// `toString` prints): those with a value when it was made.
    pub defined: Vec<bool>,
    /// The fields that are the object's own properties: the defined ones
    /// and those assigned since (what `copy()` passes on).
    pub own: Vec<bool>,
}

impl UdtObject {
    /// An object of these values: its definition is the fields that have one.
    pub fn new(udt: u32, names: Rc<[Rc<str>]>, values: Vec<Value>) -> UdtObject {
        let defined: Vec<bool> = values.iter().map(|v| !matches!(v, Value::Undef)).collect();
        UdtObject {
            udt,
            names,
            values,
            own: defined.clone(),
            defined,
        }
    }

    /// `copy()`: `new ki(this._fieldValues())`, the own properties.
    pub fn copy(&self) -> UdtObject {
        UdtObject {
            udt: self.udt,
            names: self.names.clone(),
            values: self.values.clone(),
            defined: self.own.clone(),
            own: self.own.clone(),
        }
    }

    pub fn into_value(self) -> Value {
        Value::Obj(Rc::new(RefCell::new(Object::Udt(self))))
    }

    /// `ki.toString()`: the fields as JSON, an object field by its own
    /// `toString()`.
    pub fn to_text(&self) -> String {
        let mut out = String::from("{");
        let mut first = true;
        for ((name, v), defined) in self.names.iter().zip(&self.values).zip(&self.defined) {
            if !defined {
                continue;
            }
            let json = match v {
                Value::Undef => continue,
                Value::Null => "null".to_string(),
                Value::Num(n) if !n.is_finite() => "null".to_string(),
                Value::Num(n) => crate::value::number_to_string(*n),
                Value::Bool(b) => b.to_string(),
                other => json_string(other.to_js_string().as_str()),
            };
            if !first {
                out.push(',');
            }
            first = false;
            out.push_str(&json_string(name));
            out.push(':');
            out.push_str(&json);
        }
        out.push('}');
        out
    }
}

/// `stockSnapshotRequestValue` (`web/pine-collections-build.ts:210-251`): what
/// a request keeps of a bar's value, objects and collections copied with
/// everything in them, one that is met twice once. Drawings stay themselves.
pub fn snapshot(value: &Value) -> Value {
    fn copy(value: &Value, seen: &mut Vec<(ObjRef, Value)>) -> Value {
        let object = match value {
            Value::Obj(object) => object,
            Value::Tuple(items) => {
                let items: Vec<Value> = items.iter().map(|v| copy(v, seen)).collect();
                return Value::Tuple(Rc::from(items));
            }
            _ => return value.clone(),
        };
        if let Some((_, known)) = seen.iter().find(|(o, _)| Rc::ptr_eq(o, object)) {
            return known.clone();
        }
        // Entered before its parts are copied: one of them may be itself.
        let empty = match &*object.borrow() {
            Object::Array(a) => PineArray::new(Vec::new(), a.kind).into_value(),
            Object::Udt(o) => o.copy().into_value(),
            Object::Map(m) => PineMap {
                entries: Vec::new(),
                key_type: Rc::clone(&m.key_type),
                value_type: Rc::clone(&m.value_type),
            }
            .into_value(),
            Object::Matrix(_) => PineMatrix::default().into_value(),
            Object::Label(_) | Object::Plot(_) | Object::Table(_) => return value.clone(),
        };
        seen.push((Rc::clone(object), empty.clone()));
        let Value::Obj(new) = &empty else {
            unreachable!("an object")
        };
        // Every borrow ends before a part is copied into: an object may hold
        // itself.
        match &*object.borrow() {
            Object::Array(a) => {
                let items = a.items.iter().map(|v| copy(v, seen)).collect();
                if let Object::Array(new) = &mut *new.borrow_mut() {
                    new.items = items;
                }
            }
            Object::Udt(o) => {
                let values = o.values.iter().map(|v| copy(v, seen)).collect();
                if let Object::Udt(new) = &mut *new.borrow_mut() {
                    new.values = values;
                }
            }
            Object::Map(m) => {
                let live = m.entries.iter().flatten();
                let entries = live
                    .map(|(k, v)| Some((k.clone(), copy(v, seen))))
                    .collect();
                if let Object::Map(new) = &mut *new.borrow_mut() {
                    new.entries = entries;
                }
            }
            Object::Matrix(m) => {
                let row = |r: &Vec<Value>| r.iter().map(|v| copy(v, seen)).collect();
                let rows = m.rows.iter().map(row).collect();
                if let Object::Matrix(new) = &mut *new.borrow_mut() {
                    new.rows = rows;
                }
            }
            Object::Label(_) | Object::Plot(_) | Object::Table(_) => {}
        }
        empty
    }
    match value {
        Value::Obj(_) | Value::Tuple(_) => copy(value, &mut Vec::new()),
        _ => value.clone(),
    }
}

/// `JSON.stringify` of a string.
fn json_string(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\u{8}' => out.push_str("\\b"),
            '\u{c}' => out.push_str("\\f"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// A JavaScript `Map` in insertion order. A deleted entry leaves a hole, so
/// a `for [k, v] in m` loop walking the slots sees what JavaScript's live
/// iterator sees (entries added during the loop, deleted ones skipped).
#[derive(Debug, Clone)]
pub struct PineMap {
    pub entries: Vec<Option<(Value, Value)>>,
    /// The type names of `map.new<K, V>` (`keyType`, `valueType`).
    pub key_type: Rc<str>,
    pub value_type: Rc<str>,
}

impl PineMap {
    /// SameValueZero, the key equality of `Map`.
    fn same_key(a: &Value, b: &Value) -> bool {
        match (a, b) {
            (Value::Num(x), Value::Num(y)) => x == y || (x.is_nan() && y.is_nan()),
            _ => a.strict_eq(b),
        }
    }

    /// The slot of a key.
    pub fn find(&self, key: &Value) -> Option<usize> {
        self.entries
            .iter()
            .position(|e| e.as_ref().is_some_and(|(k, _)| PineMap::same_key(k, key)))
    }

    pub fn len(&self) -> usize {
        self.entries.iter().filter(|e| e.is_some()).count()
    }

    pub fn is_empty(&self) -> bool {
        self.len() == 0
    }

    /// `map.set(key, value)`: in place for a present key, else appended.
    pub fn set(&mut self, key: Value, value: Value) {
        match self.find(&key) {
            Some(i) => {
                if let Some(e) = &mut self.entries[i] {
                    e.1 = value;
                }
            }
            None => self.entries.push(Some((key, value))),
        }
    }

    pub fn into_value(self) -> Value {
        Value::Obj(Rc::new(RefCell::new(Object::Map(self))))
    }
}

/// The element type an array checks pushed values against (`Xe` of the
/// bundle; `gd`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ElemKind {
    /// `""`: `array.new()` without a value, `array.from` of mixed values.
    Any,
    Bool,
    Color,
    Float,
    Int,
    Str,
}

impl ElemKind {
    /// `Xe`'s string (the type an error names).
    pub fn name(self) -> &'static str {
        match self {
            ElemKind::Any => "",
            ElemKind::Bool => "bool",
            ElemKind::Color => "color",
            ElemKind::Float => "float",
            ElemKind::Int => "int",
            ElemKind::Str => "string",
        }
    }
}

#[derive(Debug)]
pub struct PineArray {
    pub items: Vec<Value>,
    pub kind: ElemKind,
}

impl PineArray {
    pub fn new(items: Vec<Value>, kind: ElemKind) -> PineArray {
        PineArray { items, kind }
    }

    pub fn into_value(self) -> Value {
        Value::Obj(Rc::new(RefCell::new(Object::Array(self))))
    }

    /// `ab(array, x, f)`: an element as the array's printers show it: a
    /// string array's na is `""`, a number goes through `f`, any other na
    /// is `"NaN"`.
    pub fn element_text(&self, x: &Value, number: impl Fn(f64) -> String) -> String {
        if self.kind == ElemKind::Str {
            return if x.is_missing() {
                String::new()
            } else {
                x.to_js_string().as_str().to_string()
            };
        }
        match x {
            Value::Num(n) => number(*n),
            v if v.is_missing() => "NaN".to_string(),
            v => v.to_js_string().as_str().to_string(),
        }
    }

    /// `toString()`: `"[" + IV(this).join(", ") + "]"`, the elements by
    /// `formatFloat`.
    pub fn to_text(&self) -> String {
        let parts: Vec<String> = self
            .items
            .iter()
            .map(|x| self.element_text(x, pine_num::format::format_float))
            .collect();
        format!("[{}]", parts.join(", "))
    }
}

/// A matrix: rows of equal length (`Ut.matrix`, an array of arrays; the
/// bundle keeps no element type). The operations that would leave holes or
/// non-index properties in the JavaScript arrays are refused at run time.
#[derive(Debug, Clone, Default)]
pub struct PineMatrix {
    pub rows: Vec<Vec<Value>>,
}

impl PineMatrix {
    pub fn into_value(self) -> Value {
        Value::Obj(Rc::new(RefCell::new(Object::Matrix(self))))
    }

    /// The column count (`matrix[0].length`, 0 without rows).
    pub fn columns(&self) -> usize {
        self.rows.first().map_or(0, Vec::len)
    }

    /// `Ut.toString()`: the rows `"[" + row.join(", ") + "]"` on lines
    /// (JavaScript's `String` of each element, `""` for `undefined`).
    pub fn to_text(&self) -> String {
        let mut out = String::new();
        for (i, row) in self.rows.iter().enumerate() {
            if i > 0 {
                out.push('\n');
            }
            out.push('[');
            for (j, v) in row.iter().enumerate() {
                if j > 0 {
                    out.push_str(", ");
                }
                if !matches!(v, Value::Undef | Value::Null) {
                    out.push_str(v.to_js_string().as_str());
                }
            }
            out.push(']');
        }
        out
    }
}
