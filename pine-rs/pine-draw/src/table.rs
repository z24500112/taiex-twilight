// SPDX-License-Identifier: AGPL-3.0-only

//! `table.*` (M3, `pine-rs/DESIGN-M3.md` §M14): PineTS's `TableHelper` and
//! `TableObject` (`Lr` and `Zu` in the bundle) with the site's bounds checks
//! (`web/pine-execution-build.ts:398-434, 791-799`), and the model's tables
//! (`Woe`).
//!
//! The arguments are bound by the compiler: `site.params` names each value.
//! On requested bars every one of these calls gives `null` and does nothing
//! (the `Me` decorator of the bundle); the slices leave them out
//! (`pine-sema/src/slices.rs`).

use std::cell::RefCell;
use std::rc::Rc;

use pine_vm::ir::CallSite;
use pine_vm::object::{Cell, ObjRef, Object, Table};
use pine_vm::value::number_to_string;
use pine_vm::{BuiltinFn, RunError, State, Value};

type Result<T> = std::result::Result<T, RunError>;

/// The parameters of `table.new` (`tZ`).
pub const NEW: &[&str] = &[
    "position",
    "columns",
    "rows",
    "bgcolor",
    "frame_color",
    "frame_width",
    "border_color",
    "border_width",
    "force_overlay",
];

/// `$u`: the most elements of a collection.
const MOST_CELLS: f64 = 100_000.0;

/// The value of a parameter; `undefined` where it is not given.
fn arg(site: &CallSite, args: &[Value], name: &str) -> Value {
    let at = site.params.iter().position(|p| *p == name);
    at.and_then(|i| args.get(i))
        .cloned()
        .unwrap_or(Value::Undef)
}

/// `value ?? default`.
fn or_default(v: Value, default: Value) -> Value {
    match v {
        Value::Undef | Value::Null => default,
        v => v,
    }
}

/// `value || default`.
fn or(v: Value, default: Value) -> Value {
    if v.truthy() {
        v
    } else {
        default
    }
}

/// `ln(x)`: a finite number truncated, else NaN.
fn whole(v: &Value) -> f64 {
    match v {
        Value::Num(n) if n.is_finite() => n.trunc(),
        _ => f64::NAN,
    }
}

/// `_resolveText(x)`.
fn text(v: &Value) -> Value {
    match v {
        Value::Undef | Value::Null => Value::str(""),
        Value::Num(n) if n.is_nan() => Value::str(""),
        v => Value::Str(v.to_js_string()),
    }
}

/// The live table an argument holds.
fn table_of(v: &Value) -> Option<ObjRef> {
    match v {
        Value::Obj(o) => match &*o.borrow() {
            Object::Table(t) if !t.deleted => Some(Rc::clone(o)),
            _ => None,
        },
        _ => None,
    }
}

fn with<R>(table: &ObjRef, f: impl FnOnce(&mut Table) -> R) -> Option<R> {
    match &mut *table.borrow_mut() {
        Object::Table(t) => Some(f(t)),
        _ => None,
    }
}

/// `_takePosition(t)`: another table at the same place goes.
fn take_position(state: &mut State, table: &ObjRef) {
    let Some(place) = with(table, |t| t.position.clone()) else {
        return;
    };
    let mut gone = 0;
    for other in state
        .drawings
        .tables
        .list
        .iter()
        .filter(|o| !Rc::ptr_eq(o, table))
    {
        let taken = with(other, |t| t.position.strict_eq(&place)) == Some(true);
        gone += usize::from(taken && other.borrow_mut().delete());
    }
    state.drawings.tables.live_count -= gone;
}

/// `table.new(…)`.
pub fn new(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
    let get = |name: &str| arg(site, args, name);
    let one = Value::Num(1.0);
    let columns = whole(&or(or_default(get("columns"), one.clone()), one.clone()));
    let rows = whole(&or(or_default(get("rows"), one.clone()), one));
    let text_or = |name: &str, default: &str| or(get(name), Value::str(default));
    let number = |name: &str| or(get(name), Value::Num(0.0));
    let id = state.drawings.tables.id();
    let count = |n: f64| if n > 0.0 { n } else { 0.0 };
    if count(rows) * count(columns) > MOST_CELLS {
        return Err(RunError::new(
            "The requested size exceeds the 100000 element limit.",
        ));
    }
    let table = Table {
        id,
        position: text_or("position", "top_right"),
        columns,
        rows,
        bgcolor: text_or("bgcolor", ""),
        frame_color: text_or("frame_color", ""),
        frame_width: number("frame_width"),
        border_color: text_or("border_color", ""),
        border_width: number("border_width"),
        force_overlay: or_default(get("force_overlay"), Value::Bool(false)),
        deleted: false,
        cells: (0..count(rows) as usize)
            .map(|_| (0..count(columns) as usize).map(|_| None).collect())
            .collect(),
        merges: Vec::new(),
    };
    let table = Rc::new(RefCell::new(Object::Table(Box::new(table))));
    take_position(state, &table);
    state.drawings.tables.push(Rc::clone(&table));
    Ok(Value::Obj(table))
}

/// `stockTableBounds`: whether a cell is one, an error outside the table.
fn inside(
    state: &State,
    site: &CallSite,
    operation: &str,
    size: (f64, f64),
    column: f64,
    row: f64,
) -> Result<bool> {
    if !column.is_finite() || !row.is_finite() {
        return Ok(false);
    }
    let outside = |what: &str, count: &str, at: f64, size: f64, code: &str| {
        let message = format!(
            "{what} {} is out of table bounds, number of {count} is {}.",
            number_to_string(at),
            number_to_string(size)
        );
        RunError::builtin(state.idx, code, &message, operation, site.frame.as_ref())
    };
    if column < 0.0 || column >= size.0 {
        return Err(outside("Column", "columns", column, size.0, "RE10039"));
    }
    if row < 0.0 || row >= size.1 {
        return Err(outside("Row", "rows", row, size.1, "RE10040"));
    }
    Ok(true)
}

/// `setCell`: a cell under another is that one.
fn set_cell(table: &mut Table, column: f64, row: f64, set: impl FnOnce(&mut Cell)) {
    let (mut column, mut row) = (column as usize, row as usize);
    let mut seen = Vec::new();
    while let Some(cell) = &mut table.cells[row][column] {
        let Some(parent) = cell.parent.filter(|_| cell.merged) else {
            break;
        };
        seen.push((row, column));
        let within =
            |(c, r): (f64, f64)| c >= 0.0 && c < table.columns && r >= 0.0 && r < table.rows;
        let next = (parent.1 as usize, parent.0 as usize);
        if !within(parent) || seen.contains(&next) {
            cell.merged = false;
            cell.parent = None;
            break;
        }
        (row, column) = next;
    }
    set(table.cells[row][column].get_or_insert_with(Box::default));
}

/// `table.cell(…)`.
pub fn cell(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
    let get = |name: &str| arg(site, args, name);
    let Some(table) = table_of(&get("table_id")) else {
        return Ok(Value::Undef);
    };
    let at = |name: &str| whole(&or_default(get(name), Value::Num(0.0)));
    let (column, row) = (at("column"), at("row"));
    let size = with(&table, |t| (t.columns, t.rows)).unwrap_or_default();
    if !inside(state, site, "table.cell", size, column, row)? {
        return Ok(Value::Undef);
    }
    // The parameter's default, then the one of a falsy value.
    let string = |name: &str, default: &str, falsy: &str| {
        or(
            or_default(get(name), Value::str(default)),
            Value::str(falsy),
        )
    };
    let number = |name: &str| or(get(name), Value::Num(0.0));
    with(&table, |t| {
        set_cell(t, column, row, |c| {
            c.text = text(&get("text"));
            c.width = number("width");
            c.height = number("height");
            c.text_color = string("text_color", "#363a45", "#000000");
            c.text_halign = string("text_halign", "center", "center");
            c.text_valign = string("text_valign", "center", "center");
            c.text_size = string("text_size", "auto", "normal");
            c.bgcolor = string("bgcolor", "", "");
            c.tooltip = text(&get("tooltip"));
            c.text_font_family = string("text_font_family", "default", "default");
            c.text_formatting = string("text_formatting", "none", "none");
        })
    });
    Ok(Value::Undef)
}

/// `table.clear(…)`: both corners must be in the table.
pub fn clear(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
    let get = |name: &str| arg(site, args, name);
    let Some(table) = table_of(&get("table_id")) else {
        return Ok(Value::Undef);
    };
    let zero = Value::Num(0.0);
    let from = [get("start_column"), get("start_row")].map(|v| or_default(v, zero.clone()));
    let to = [
        or_default(get("end_column"), from[0].clone()),
        or_default(get("end_row"), from[1].clone()),
    ];
    let (from, to) = (from.map(|v| whole(&v)), to.map(|v| whole(&v)));
    let size = with(&table, |t| (t.columns, t.rows)).unwrap_or_default();
    for [column, row] in [from, to] {
        if !inside(state, site, "table.clear", size, column, row)? {
            return Ok(Value::Undef);
        }
    }
    with(&table, |t| {
        for row in from[1] as usize..=to[1] as usize {
            for column in from[0] as usize..=to[0] as usize {
                t.cells[row][column] = None;
            }
        }
    });
    Ok(Value::Undef)
}

/// `table.merge_cells(…)`: no bounds are checked; what lies outside does
/// not count.
pub fn merge_cells(_: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
    let get = |name: &str| arg(site, args, name);
    let Some(table) = table_of(&get("table_id")) else {
        return Ok(Value::Undef);
    };
    let at = |name: &str| whole(&or_default(get(name), Value::Num(0.0)));
    let from = (at("start_column"), at("start_row"));
    let to = (at("end_column"), at("end_row"));
    if [from.0, from.1, to.0, to.1].iter().any(|n| n.is_nan()) {
        return Ok(Value::Undef);
    }
    with(&table, |t| {
        for (row, cells) in t.cells.iter_mut().enumerate() {
            for (column, cell) in cells.iter_mut().enumerate() {
                let (c, r) = (column as f64, row as f64);
                let within = (from.0..=to.0).contains(&c) && (from.1..=to.1).contains(&r);
                if within && (c, r) != from {
                    let cell = cell.get_or_insert_with(Box::default);
                    cell.merged = true;
                    cell.parent = Some(from);
                }
            }
        }
        t.merges.push([from.0, from.1, to.0, to.1]);
    });
    Ok(Value::Undef)
}

/// `table.delete(id)`.
pub fn delete(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
    if let Some(table) = table_of(&arg(site, args, "table_id")) {
        state.drawings.tables.delete(&table);
    }
    Ok(Value::Undef)
}

/// `table.all`: the live tables, a fresh array.
pub fn all(state: &mut State, _: &CallSite, _: &[Value]) -> Result<Value> {
    crate::drawing::all(&state.drawings.tables)
}

/// `_setCellProp`: an na column or row is 0.
fn set_property(
    state: &State,
    site: &CallSite,
    args: &[Value],
    property: &str,
    set: impl FnOnce(&mut Cell, Value),
) -> Result<Value> {
    let get = |name: &str| arg(site, args, name);
    let Some(table) = table_of(&get("table_id")) else {
        return Ok(Value::Undef);
    };
    let at = |name: &str| match or_default(get(name), Value::Num(0.0)) {
        Value::Num(n) if n.is_nan() => 0.0,
        v => whole(&v),
    };
    let (column, row) = (at("column"), at("row"));
    let size = with(&table, |t| (t.columns, t.rows)).unwrap_or_default();
    let operation = format!("table.cell_set_{property}");
    if inside(state, site, &operation, size, column, row)? {
        with(&table, |t| {
            set_cell(t, column, row, |c| set(c, get("value")))
        });
    }
    Ok(Value::Undef)
}

macro_rules! cell_setters {
    ($($function:ident $property:literal $field:ident $value:expr),* $(,)?) => {
        $(fn $function(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
            let value: fn(&Value) -> Value = $value;
            set_property(state, site, args, $property, |c, v| c.$field = value(&v))
        })*

        /// `table.cell_set_*`: each takes the table, the column, the row and
        /// a `value`.
        pub fn cell_setter(property: &str) -> Option<BuiltinFn> {
            match property {
                $($property => Some($function),)*
                _ => None,
            }
        }
    };
}

cell_setters! {
    cell_set_text "text" text text,
    cell_set_bgcolor "bgcolor" bgcolor Value::clone,
    cell_set_text_color "text_color" text_color Value::clone,
    cell_set_text_size "text_size" text_size Value::clone,
    cell_set_height "height" height Value::clone,
    cell_set_width "width" width Value::clone,
    cell_set_tooltip "tooltip" tooltip text,
    cell_set_text_halign "text_halign" text_halign Value::clone,
    cell_set_text_valign "text_valign" text_valign Value::clone,
    cell_set_text_font_family "text_font_family" text_font_family Value::clone,
    cell_set_text_formatting "text_formatting" text_formatting Value::clone,
}

/// `table.set_position(id, position)`.
pub fn set_position(state: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
    if let Some(table) = table_of(&arg(site, args, "table_id")) {
        let place = arg(site, args, "value");
        with(&table, |t| {
            if place.truthy() {
                t.position = place;
            }
        });
        take_position(state, &table);
    }
    Ok(Value::Undef)
}

macro_rules! setters {
    ($($function:ident $field:ident $default:expr),* $(,)?) => {
        $(pub fn $function(_: &mut State, site: &CallSite, args: &[Value]) -> Result<Value> {
            if let Some(table) = table_of(&arg(site, args, "table_id")) {
                let value = or(arg(site, args, "value"), $default);
                with(&table, |t| t.$field = value);
            }
            Ok(Value::Undef)
        })*
    };
}

setters! {
    set_bgcolor bgcolor Value::str(""),
    set_border_color border_color Value::str(""),
    set_border_width border_width Value::Num(0.0),
    set_frame_color frame_color Value::str(""),
    set_frame_width frame_width Value::Num(0.0),
}
