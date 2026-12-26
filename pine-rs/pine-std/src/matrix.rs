// SPDX-License-Identifier: AGPL-3.0-only

//! `matrix.*` as the bundle runs them in v6 (PineTS's `PineMatrixObject`,
//! `Ut` and the `ex` namespace of `web/dist/pine-runtime.js`, with
//! `web/pine-collections-build.ts`; DESIGN.md §1.8.6, §4 T108). A matrix
//! is a JavaScript array of row arrays without an element type (every
//! `matrix.new_*` is the same constructor, `sa`).
//!
//! Indices are JavaScript property keys: the range checks compare numbers
//! (`r < 0 || r >= rows`), so a fraction or na passes them and reads
//! `undefined` (a missing row is JavaScript's TypeError, a missing element
//! NaN). Writes that would add holes or non-index properties to the
//! JavaScript arrays (`swap_rows(0, 5)`, `set(0, 0.5, x)`) are refused at
//! run time. Errors: `vt` errors are their bare message; RE10053 (na) the
//! code, the bar and the line.

// The algebra keeps the bundle's index loops (the order of the sums).
#![allow(clippy::needless_range_loop)]

use pine_vm::ir::CallSite;
use pine_vm::object::{ElemKind, Object, PineArray, PineMatrix};
use pine_vm::{RunError, State, Value};

use crate::eigen;
use crate::string::SIZE_LIMIT;

type Result = std::result::Result<Value, RunError>;

fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Undef)
}

/// The matrix of a checked receiver (`Ne`, `stockCollectionReceiver`).
fn with_matrix<T>(
    state: &State,
    site: &CallSite,
    id: &Value,
    f: impl FnOnce(&mut PineMatrix) -> std::result::Result<T, RunError>,
) -> std::result::Result<T, RunError> {
    if id.is_missing() {
        return Err(pine_vm::interp::collection_na(state.idx, site));
    }
    match id {
        Value::Obj(o) => match &mut *o.borrow_mut() {
            Object::Matrix(m) => f(m),
            _ => Err(RunError::new(
                "Cannot read properties of undefined (reading 'length')",
            )),
        },
        _ => Err(RunError::new(
            "Cannot read properties of undefined (reading 'length')",
        )),
    }
}

/// A copy of the matrix of a value (a second operand: `matrix.sum(a, b)`).
fn matrix_of(v: &Value) -> Option<PineMatrix> {
    match v {
        Value::Obj(o) => match &*o.borrow() {
            Object::Matrix(m) => Some(m.clone()),
            _ => None,
        },
        _ => None,
    }
}

/// `String(x)` (a template literal's `${x}`, a property key).
fn key(x: &Value) -> String {
    x.to_js_string().as_str().to_string()
}

/// The array index `x` names when it is used as a property key of an
/// array of `len` elements: an integer (`-0` is `"0"`) below `len`.
fn index(x: &Value, len: usize) -> Option<usize> {
    match x {
        Value::Num(n) if n.fract() == 0.0 && *n >= 0.0 && *n < len as f64 => Some(*n as usize),
        _ => None,
    }
}

/// A key that is not an index of the array: a non-index property, which
/// the matrix does not model (refused at run time).
fn refused(site: &CallSite, what: &str) -> RunError {
    RunError::new(format!(
        "{}{}() {what} at {}:0",
        "not supported yet: ", site.name, site.line
    ))
}

fn plain(message: String) -> RunError {
    RunError::new(message)
}

/// `Pn(size, operation)`.
fn size_check(size: f64) -> std::result::Result<(), RunError> {
    if !size.is_finite() || size > SIZE_LIMIT {
        return Err(plain(format!(
            "The requested size exceeds the {SIZE_LIMIT} element limit."
        )));
    }
    Ok(())
}

/// `Ic(x)`: the type of an array made of a matrix's line.
fn kind_of(x: Option<&Value>) -> ElemKind {
    match x {
        Some(Value::Num(n)) if n.is_finite() && n.fract() == 0.0 => ElemKind::Int,
        Some(Value::Num(_)) => ElemKind::Float,
        Some(Value::Str(_)) => ElemKind::Str,
        Some(Value::Bool(_)) => ElemKind::Bool,
        _ => ElemKind::Any,
    }
}

/// `undefined` read as an element (`a === void 0 ? NaN : a`).
fn element(v: &Value) -> Value {
    match v {
        Value::Undef => Value::NA,
        v => v.clone(),
    }
}

fn read_error(k: &Value) -> RunError {
    RunError::new(format!(
        "Cannot read properties of undefined (reading '{}')",
        key(k)
    ))
}

fn set_error(k: &Value) -> RunError {
    RunError::new(format!(
        "Cannot set properties of undefined (setting '{}')",
        key(k)
    ))
}

/// `matrix.new_*(rows, columns, initial)` (`sa`, then `new Ut(e, r, n)`):
/// `ceil(rows)` rows of `Array(columns).fill(initial)`.
pub fn new(_: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let positive = |v: &Value| match v {
        Value::Num(n) if *n > 0.0 => *n,
        _ => 0.0,
    };
    let (rows, columns) = (arg(args, 0), arg(args, 1));
    size_check(positive(&rows) * positive(&columns))?;
    let initial = match arg(args, 2) {
        Value::Undef => Value::NA,
        v => v,
    };
    let (Value::Num(r), Value::Num(c)) = (&rows, &columns) else {
        return Ok(PineMatrix::default().into_value());
    };
    if !(*r > 0.0 && *c > 0.0) {
        return Ok(PineMatrix::default().into_value());
    }
    if c.fract() != 0.0 || *c > 4294967295.0 {
        return Err(RunError::new("Invalid array length"));
    }
    let count = r.ceil();
    if count * c > 2e6 {
        return Err(refused(site, "of this size"));
    }
    let row = vec![initial; *c as usize];
    Ok(PineMatrix {
        rows: vec![row; count as usize],
    }
    .into_value())
}

/// The range check of `get`/`set` (`r < 0 || r >= rows`, by number).
fn check(m: &PineMatrix, row: &Value, column: &Value) -> std::result::Result<(), RunError> {
    let rows = m.rows.len();
    let columns = m.columns();
    let r = row.to_number();
    if r < 0.0 || r >= rows as f64 {
        return Err(plain(format!(
            "Row index {} is out of bounds, matrix has {rows} rows.",
            key(row)
        )));
    }
    let c = column.to_number();
    if c < 0.0 || c >= columns as f64 {
        return Err(plain(format!(
            "Column index {} is out of bounds, matrix has {columns} columns.",
            key(column)
        )));
    }
    Ok(())
}

pub fn get(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let (row, column) = (arg(args, 1), arg(args, 2));
    with_matrix(state, site, &arg(args, 0), |m| {
        check(m, &row, &column)?;
        let Some(r) = index(&row, m.rows.len()) else {
            return Err(read_error(&column));
        };
        let line = &m.rows[r];
        Ok(index(&column, line.len()).map_or(Value::NA, |c| element(&line[c])))
    })
}

pub fn set(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let (row, column, value) = (arg(args, 1), arg(args, 2), arg(args, 3));
    with_matrix(state, site, &arg(args, 0), |m| {
        check(m, &row, &column)?;
        let Some(r) = index(&row, m.rows.len()) else {
            return Err(set_error(&column));
        };
        let line = &mut m.rows[r];
        let Some(c) = index(&column, line.len()) else {
            return Err(refused(site, "with a column index that is not an integer"));
        };
        line[c] = value;
        Ok(Value::Undef)
    })
}

pub fn rows(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        Ok(Value::Num(m.rows.len() as f64))
    })
}

pub fn columns(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        Ok(Value::Num(m.columns() as f64))
    })
}

pub fn elements_count(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        Ok(Value::Num((m.rows.len() * m.columns()) as f64))
    })
}

/// `row(r)`: a copy of the row, typed by its first element.
pub fn row(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let r = arg(args, 1);
    with_matrix(state, site, &arg(args, 0), |m| {
        let rows = m.rows.len();
        let n = r.to_number();
        if n < 0.0 || n >= rows as f64 {
            return Err(plain(format!(
                "Row index {} is out of bounds, matrix has {rows} rows.",
                key(&r)
            )));
        }
        let Some(i) = index(&r, rows) else {
            return Err(read_error(&Value::Num(0.0)));
        };
        let line = m.rows[i].clone();
        let kind = kind_of(line.first());
        Ok(PineArray::new(line, kind).into_value())
    })
}

/// `col(c)`: the column as an array, typed by its first element.
pub fn col(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let c = arg(args, 1);
    with_matrix(state, site, &arg(args, 0), |m| {
        let columns = m.columns();
        let n = c.to_number();
        if n < 0.0 || n >= columns as f64 {
            return Err(plain(format!(
                "Column index {} is out of bounds, matrix has {columns} columns.",
                key(&c)
            )));
        }
        let Some(i) = index(&c, columns) else {
            return Err(refused(site, "with a column index that is not an integer"));
        };
        let line: Vec<Value> = m.rows.iter().map(|r| r[i].clone()).collect();
        let kind = kind_of(line.first());
        Ok(PineArray::new(line, kind).into_value())
    })
}

/// `Array.prototype.splice`'s start: `ToIntegerOrInfinity`, from the end
/// when negative, clamped.
fn splice_start(x: &Value, len: usize) -> usize {
    let n = x.to_number();
    let n = if n.is_nan() { 0.0 } else { n.trunc() };
    let len = len as f64;
    let start = if n < 0.0 {
        (len + n).max(0.0)
    } else {
        n.min(len)
    };
    start as usize
}

/// `remove_row(r)`: `matrix.splice(r, 1)` (no range check), the removed
/// row as an array.
pub fn remove_row(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let r = arg(args, 1);
    with_matrix(state, site, &arg(args, 0), |m| {
        let start = splice_start(&r, m.rows.len());
        if start >= m.rows.len() {
            return Err(read_error(&Value::Num(0.0)));
        }
        let line = m.rows.remove(start);
        let kind = kind_of(line.first());
        Ok(PineArray::new(line, kind).into_value())
    })
}

/// `remove_col(c)`: `row.splice(c, 1)` on every row.
pub fn remove_col(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let c = arg(args, 1);
    with_matrix(state, site, &arg(args, 0), |m| {
        if m.rows.is_empty() {
            return Err(read_error(&Value::Num(0.0)));
        }
        let start = splice_start(&c, m.columns());
        if start >= m.columns() {
            return Err(refused(site, "outside the matrix"));
        }
        let line: Vec<Value> = m.rows.iter_mut().map(|r| r.remove(start)).collect();
        let kind = kind_of(line.first());
        Ok(PineArray::new(line, kind).into_value())
    })
}

/// The values of an inserted line: an array's elements, `[]` for na
/// (`if (n)`), none when not given.
fn line_values(v: &Value) -> Option<Vec<Value>> {
    match v {
        Value::Undef => None,
        Value::Obj(o) => match &*o.borrow() {
            Object::Array(a) => Some(a.elements().into_owned()),
            _ => Some(vec![v.clone()]),
        },
        v if !v.truthy() => Some(Vec::new()),
        v => Some(vec![v.clone()]),
    }
}

/// `stockMatrixInsert(index, count, values, expected, explicit, size)`.
fn insert_check(
    at: &Value,
    count: usize,
    (line, values): (&Value, &[Value]),
    expected: usize,
    explicit: bool,
    size: f64,
) -> std::result::Result<usize, RunError> {
    let i = at.to_number();
    // `Number.isInteger(true)` is false.
    let integer = matches!(at, Value::Num(_)) && i.is_finite() && i.fract() == 0.0;
    if !integer || i < 0.0 || i > count as f64 {
        return Err(plain(format!(
            "Index {} is out of bounds. Insertion requires 0 <= index <= {count}.",
            key(at)
        )));
    }
    if let Value::Obj(o) = line {
        if let Object::Array(a) = &*o.borrow() {
            a.whole()?;
        }
    }
    if explicit && expected != 0 && values.len() != expected {
        return Err(plain(format!(
            "The array size must match the {expected} existing elements along that dimension."
        )));
    }
    size_check(size)?;
    Ok(i as usize)
}

/// `add_row(r = rows, array)`: a row of the array's values (NaN past its
/// end); the first row of an empty matrix sets the column count.
pub fn add_row(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let (r, values) = (arg(args, 1), arg(args, 2));
    with_matrix(state, site, &arg(args, 0), |m| {
        let explicit = !matches!(values, Value::Undef);
        let s = line_values(&values).unwrap_or_default();
        let rows = m.rows.len();
        let a = if rows > 0 { m.columns() } else { s.len() };
        let at = if matches!(r, Value::Undef) {
            Value::Num(rows as f64)
        } else {
            r.clone()
        };
        let expected = if rows > 0 { a } else { 0 };
        let at = insert_check(
            &at,
            rows,
            (&values, &s),
            expected,
            explicit,
            ((rows + 1) * a) as f64,
        )?;
        let line: Vec<Value> = (0..a)
            .map(|c| s.get(c).cloned().unwrap_or(Value::NA))
            .collect();
        m.rows.insert(at, line);
        Ok(Value::Undef)
    })
}

/// `add_col(c = columns, array)`: one element per row (NaN past the
/// array's end); an empty matrix gets a row per element.
pub fn add_col(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let (c, values) = (arg(args, 1), arg(args, 2));
    with_matrix(state, site, &arg(args, 0), |m| {
        let explicit = !matches!(values, Value::Undef);
        let s = line_values(&values).unwrap_or_default();
        let rows = m.rows.len();
        if rows == 0 {
            let at = if matches!(c, Value::Undef) {
                Value::Num(0.0)
            } else {
                c.clone()
            };
            insert_check(&at, 0, (&values, &s), 0, explicit, s.len() as f64)?;
            for v in s {
                m.rows.push(vec![v]);
            }
            return Ok(Value::Undef);
        }
        let a = m.columns();
        let at = if matches!(c, Value::Undef) {
            Value::Num(a as f64)
        } else {
            c.clone()
        };
        let at = insert_check(
            &at,
            a,
            (&values, &s),
            rows,
            explicit,
            (rows * (a + 1)) as f64,
        )?;
        for (l, line) in m.rows.iter_mut().enumerate() {
            line.insert(at, s.get(l).cloned().unwrap_or(Value::NA));
        }
        Ok(Value::Undef)
    })
}

/// `fill(value, from_row = 0, to_row = rows, from_column = 0, to_column =
/// columns)`: the loops of `Zj`, by number.
pub fn fill(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let value = arg(args, 1);
    let bound = |i: usize, default: f64| match arg(args, i) {
        Value::Undef => default,
        v => v.to_number(),
    };
    with_matrix(state, site, &arg(args, 0), |m| {
        let o = m.rows.len() as f64;
        if o == 0.0 {
            return Ok(Value::Undef);
        }
        let l = m.columns() as f64;
        let (c, u, h, p) = (bound(2, 0.0), bound(3, o), bound(4, 0.0), bound(5, l));
        // The inner loop runs for no row: nothing happens.
        if !(h < p && h < l) {
            return Ok(Value::Undef);
        }
        let mut d = c;
        while d < u && d < o {
            let row = index(&Value::Num(d), m.rows.len());
            let mut f = h;
            while f < p && f < l {
                let Some(r) = row else {
                    return Err(set_error(&Value::Num(f)));
                };
                let Some(k) = index(&Value::Num(f), m.rows[r].len()) else {
                    return Err(refused(site, "with a column that is not an index"));
                };
                m.rows[r][k] = value.clone();
                f += 1.0;
            }
            d += 1.0;
        }
        Ok(Value::Undef)
    })
}

pub fn copy(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| Ok(m.clone().into_value()))
}

/// `transpose()`: a new matrix (none of its rows when it has no column).
pub fn transpose(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let (r, n) = (m.rows.len(), m.columns());
        if r == 0 || n == 0 {
            return Ok(PineMatrix::default().into_value());
        }
        let rows = (0..n)
            .map(|a| (0..r).map(|s| m.rows[s][a].clone()).collect())
            .collect();
        Ok(PineMatrix { rows }.into_value())
    })
}

pub fn reverse(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        m.rows.reverse();
        for r in &mut m.rows {
            r.reverse();
        }
        Ok(Value::Undef)
    })
}

/// `swap_rows(a, b)`, `swap_columns(a, b)`: in range only (else the
/// JavaScript arrays would get holes: refused).
pub fn swap_rows(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let (a, b) = (arg(args, 1), arg(args, 2));
    with_matrix(state, site, &arg(args, 0), |m| {
        let n = m.rows.len();
        let (Some(i), Some(j)) = (index(&a, n), index(&b, n)) else {
            return Err(refused(site, "outside the matrix"));
        };
        m.rows.swap(i, j);
        Ok(Value::Undef)
    })
}

pub fn swap_columns(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let (a, b) = (arg(args, 1), arg(args, 2));
    with_matrix(state, site, &arg(args, 0), |m| {
        if m.rows.is_empty() {
            return Ok(Value::Undef);
        }
        let n = m.columns();
        let (Some(i), Some(j)) = (index(&a, n), index(&b, n)) else {
            return Err(refused(site, "outside the matrix"));
        };
        for r in &mut m.rows {
            r.swap(i, j);
        }
        Ok(Value::Undef)
    })
}

/// `reshape(rows, columns)`: the elements in row order, NaN-padded or cut.
pub fn reshape(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let (r, n) = (arg(args, 1).to_number(), arg(args, 2).to_number());
    with_matrix(state, site, &arg(args, 0), |m| {
        // `for (u = 0; u < r; u++)`: no row for NaN.
        if r.is_nan() {
            m.rows.clear();
            return Ok(Value::Undef);
        }
        // `a = r * n` is NaN: the elements stay, every row is empty.
        if n.is_nan() {
            if !r.is_finite() {
                return Err(refused(site, "of this size"));
            }
            m.rows = vec![Vec::new(); r.max(0.0).ceil() as usize];
            return Ok(Value::Undef);
        }
        let a = r * n;
        if a.is_nan() || a.is_infinite() {
            return Err(refused(site, "of this size"));
        }
        // `o.length = a` of a negative or fractional size.
        if a < 0.0 || a.fract() != 0.0 {
            return Err(RunError::new("Invalid array length"));
        }
        let whole = |x: f64| x >= 0.0 && x.fract() == 0.0;
        if !whole(r) || !whole(n) {
            return Err(refused(site, "with a size that is not a whole number"));
        }
        if a > 2e6 {
            return Err(refused(site, "of this size"));
        }
        let mut all: Vec<Value> = m.rows.drain(..).flatten().collect();
        all.resize(a as usize, Value::NA);
        let n = n as usize;
        m.rows = if n == 0 {
            vec![Vec::new(); r as usize]
        } else {
            all.chunks(n).map(<[Value]>::to_vec).collect()
        };
        Ok(Value::Undef)
    })
}

/// `submatrix(from_row, to_row, from_column, to_column)`
/// (`stockMatrixRange`).
pub fn submatrix(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let rows = m.rows.len();
        let columns = m.columns();
        let get = |i: usize, default: usize| match arg(args, i) {
            Value::Undef => Value::Num(default as f64),
            v => v,
        };
        let range = |from: &Value, to: &Value, length: usize, axis: &str| {
            let (a, b) = (from.to_number(), to.to_number());
            let int = |x: f64| x.is_finite() && x.fract() == 0.0;
            if !int(a) || !int(b) || a < 0.0 || a >= b || b > length as f64 {
                return Err(plain(format!(
                    "Invalid {axis} range. Expected 0 <= from_{axis} < to_{axis} <= {length}."
                )));
            }
            Ok((a as usize, b as usize))
        };
        let (r0, r1) = range(&get(1, 0), &get(2, rows), rows, "row")?;
        let (c0, c1) = range(&get(3, 0), &get(4, columns), columns, "column")?;
        let rows = m.rows[r0..r1].iter().map(|r| r[c0..c1].to_vec()).collect();
        Ok(PineMatrix { rows }.into_value())
    })
}

/// `concat(id1, id2)`: the rows of `id2` appended to `id1` (returned).
pub fn concat(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let left = arg(args, 0);
    let right = arg(args, 1);
    // `stockCollectionReceiver(right, "matrix", "concat")`: no context,
    // the plain error (the left operand is checked first).
    if right.is_missing() {
        if left.is_missing() {
            return Err(pine_vm::interp::collection_na(state.idx, site));
        }
        return Err(plain(
            "matrix.concat() cannot use a matrix ID that is 'na'.".to_string(),
        ));
    }
    let Some(other) = matrix_of(&right) else {
        return Err(RunError::new(
            "Cannot read properties of undefined (reading 'length')",
        ));
    };
    with_matrix(state, site, &left, |m| {
        let size = other.rows.len();
        if size == 0 {
            return Ok(());
        }
        let columns = m.rows.first().map_or(other.rows[0].len(), Vec::len);
        if columns != other.rows[0].len() {
            return Err(plain(
                "matrix.concat requires equal column counts.".to_string(),
            ));
        }
        size_check(((m.rows.len() + size) * columns) as f64)?;
        m.rows.extend(other.rows.iter().cloned());
        Ok(())
    })?;
    Ok(left)
}

/// `sum(id2)`, `diff(id2)`: element by element with a matrix of the same
/// shape (`stockMatrixSameShape`), else with a number (JavaScript's `+`
/// and `-` of numbers).
fn elementwise(
    state: &State,
    site: &CallSite,
    args: &[Value],
    method: &str,
    op: fn(f64, f64) -> f64,
) -> Result {
    let other = arg(args, 1);
    // A copy first: the operand may be the receiver itself (`a.sum(a)`).
    let second = matrix_of(&other);
    // Read before the receiver is held: it may be the operand.
    let scalar = match second {
        Some(_) => f64::NAN,
        None => other.to_number(),
    };
    with_matrix(state, site, &arg(args, 0), |m| {
        if let Some(b) = &second {
            if m.rows.len() != b.rows.len()
                || m.rows.first().map(Vec::len) != b.rows.first().map(Vec::len)
            {
                return Err(plain(format!(
                    "matrix.{method} requires matrices with the same dimensions."
                )));
            }
        }
        let (n, i) = (m.rows.len(), m.columns());
        if n == 0 || i == 0 {
            return Ok(PineMatrix::default().into_value());
        }
        let rows = (0..n)
            .map(|a| {
                (0..i)
                    .map(|o| {
                        let l = m.rows[a][o].to_number();
                        let c = match &second {
                            Some(b) => match b.rows[a].get(o) {
                                None | Some(Value::Undef) => f64::NAN,
                                Some(v) => v.to_number(),
                            },
                            None => scalar,
                        };
                        Value::Num(op(l, c))
                    })
                    .collect()
            })
            .collect();
        Ok(PineMatrix { rows }.into_value())
    })
}

pub fn sum(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    elementwise(state, site, args, "sum", |a, b| a + b)
}

pub fn diff(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    elementwise(state, site, args, "diff", |a, b| a - b)
}

/// The numbers of a matrix that are not NaN, in row order.
fn numbers(m: &PineMatrix) -> Vec<f64> {
    m.rows
        .iter()
        .flatten()
        .map(Value::to_number)
        .filter(|x| !x.is_nan())
        .collect()
}

pub fn avg(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let xs = numbers(m);
        if xs.is_empty() {
            return Ok(Value::NA);
        }
        let mut total = 0.0;
        for x in &xs {
            total += x;
        }
        Ok(Value::Num(total / xs.len() as f64))
    })
}

pub fn max(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let xs = numbers(m);
        let mut best = f64::NEG_INFINITY;
        for x in &xs {
            if *x > best {
                best = *x;
            }
        }
        Ok(if xs.is_empty() {
            Value::NA
        } else {
            Value::Num(best)
        })
    })
}

pub fn min(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let xs = numbers(m);
        let mut best = f64::INFINITY;
        for x in &xs {
            if *x < best {
                best = *x;
            }
        }
        Ok(if xs.is_empty() {
            Value::NA
        } else {
            Value::Num(best)
        })
    })
}

/// A number of a numeric matrix (`undefined` is NaN).
fn num(v: &Value) -> f64 {
    v.to_number()
}

/// `trace()`: the diagonal's sum (0 without rows).
pub fn trace(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let n = m.rows.len().min(m.columns());
        let mut s = 0.0;
        for a in 0..n {
            s += num(&m.rows[a][a]);
        }
        Ok(Value::Num(s))
    })
}

/// `median()`: of the numbers that are not NaN (sorted, stable).
pub fn median(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let mut xs = numbers(m);
        if xs.is_empty() {
            return Ok(Value::NA);
        }
        xs.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
        let s = xs.len() / 2;
        Ok(Value::Num(if !xs.len().is_multiple_of(2) {
            xs[s]
        } else {
            (xs[s - 1] + xs[s]) / 2.0
        }))
    })
}

/// `mode()`: the most frequent number (SameValueZero), the smallest of a
/// tie; NaN when there is none.
pub fn mode(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let mut counts: Vec<(f64, usize)> = Vec::new();
        let (mut best, mut most) = (f64::NAN, 0usize);
        for c in numbers(m) {
            let u = match counts.iter_mut().find(|(k, _)| *k == c) {
                Some((_, n)) => {
                    *n += 1;
                    *n
                }
                None => {
                    counts.push((c, 1));
                    1
                }
            };
            if u > most {
                most = u;
                best = c;
            } else if u == most && c < best {
                best = c;
            }
        }
        Ok(Value::Num(best))
    })
}

/// The `is_*` predicates (`!== 0`, `!== 1` of numbers).
fn predicate(
    state: &State,
    site: &CallSite,
    args: &[Value],
    f: impl FnOnce(&PineMatrix, usize, usize) -> bool,
) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        Ok(Value::Bool(f(m, m.rows.len(), m.columns())))
    })
}

fn at(m: &PineMatrix, i: usize, j: usize) -> f64 {
    num(&m.rows[i][j])
}

pub fn is_square(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |_, r, n| r != 0 && r == n)
}

pub fn is_zero(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |m, r, n| {
        (0..r).all(|i| (0..n).all(|j| at(m, i, j) == 0.0))
    })
}

pub fn is_binary(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |m, r, n| {
        r != 0 && (0..r).all(|i| (0..n).all(|j| matches!(at(m, i, j), x if x == 0.0 || x == 1.0)))
    })
}

pub fn is_symmetric(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |m, r, n| {
        r != 0 && r == n && (0..r).all(|i| (0..i).all(|s| at(m, i, s) == at(m, s, i)))
    })
}

pub fn is_antisymmetric(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |m, r, n| {
        r != 0 && r == n && (0..r).all(|i| (0..n).all(|s| at(m, s, i) == -at(m, i, s)))
    })
}

pub fn is_diagonal(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |m, r, n| {
        r != 0 && r == n && (0..r).all(|i| (0..n).all(|s| i == s || at(m, i, s) == 0.0))
    })
}

pub fn is_antidiagonal(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |m, r, n| {
        r != 0 && r == n && (0..r).all(|i| (0..n).all(|s| i + s == r - 1 || at(m, i, s) == 0.0))
    })
}

pub fn is_identity(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |m, r, n| {
        r != 0
            && r == n
            && (0..r).all(|i| (0..n).all(|s| at(m, i, s) == if i == s { 1.0 } else { 0.0 }))
    })
}

pub fn is_triangular(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |m, r, n| {
        if r == 0 || r != n {
            return false;
        }
        let (mut lower, mut upper) = (true, true);
        for a in 0..r {
            for o in 0..n {
                if a > o && at(m, a, o) != 0.0 {
                    lower = false;
                }
                if a < o && at(m, a, o) != 0.0 {
                    upper = false;
                }
            }
        }
        lower || upper
    })
}

pub fn is_stochastic(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    predicate(state, site, args, |m, r, n| {
        if r == 0 {
            return false;
        }
        for i in 0..r {
            let mut s = 0.0;
            for a in 0..n {
                let o = at(m, i, a);
                if o < 0.0 {
                    return false;
                }
                s += o;
            }
            if (s - 1.0).abs() > 1e-10 {
                return false;
            }
        }
        true
    })
}

/// `sort(column = 0, order = ascending)`: the rows ordered by one column
/// (`sb`: stable, NaN last, descending the reverse).
pub fn sort(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let column = match arg(args, 1) {
        Value::Undef => Value::Num(0.0),
        v => v,
    };
    let order = arg(args, 2);
    with_matrix(state, site, &arg(args, 0), |m| {
        if m.rows.is_empty() {
            return Ok(Value::Undef);
        }
        let Some(c) = index(&column, m.columns()) else {
            return Err(refused(site, "by a column outside the matrix"));
        };
        let keys: Vec<Value> = m.rows.iter().map(|r| r[c].clone()).collect();
        let strings = keys.iter().any(|x| matches!(x, Value::Str(_)));
        let mut idx: Vec<usize> = (0..keys.len()).collect();
        idx.sort_by(|&p, &q| crate::array::compare(&keys[p], &keys[q], strings).then(p.cmp(&q)));
        let ascending = matches!(order, Value::Undef) || matches!(order, Value::Num(n) if n == 1.0);
        if !ascending {
            idx.reverse();
        }
        m.rows = idx.into_iter().map(|i| m.rows[i].clone()).collect();
        Ok(Value::Undef)
    })
}

/// The numbers of a matrix's rows (`undefined` is NaN).
fn grid(m: &PineMatrix) -> Vec<Vec<f64>> {
    m.rows.iter().map(|r| r.iter().map(num).collect()).collect()
}

fn from_grid(g: Vec<Vec<f64>>) -> PineMatrix {
    PineMatrix {
        rows: g
            .into_iter()
            .map(|r| r.into_iter().map(Value::Num).collect())
            .collect(),
    }
}

/// `new Ut(rows, columns, fill)`: no row unless both are positive.
fn filled(rows: usize, columns: usize, fill: f64) -> Vec<Vec<f64>> {
    if rows == 0 || columns == 0 {
        return Vec::new();
    }
    vec![vec![fill; columns]; rows]
}

/// `Wj`: the determinant by elimination with partial pivoting.
fn determinant(t: &[Vec<f64>]) -> f64 {
    let e = t.len();
    match e {
        0 => return 0.0,
        1 => return t[0][0],
        2 => return t[0][0] * t[1][1] - t[0][1] * t[1][0],
        _ => {}
    }
    let mut r: Vec<Vec<f64>> = t.to_vec();
    let mut n = 1.0;
    for i in 0..e {
        let mut s = i;
        for a in i + 1..e {
            if r[a][i].abs() > r[s][i].abs() {
                s = a;
            }
        }
        if r[s][i] == 0.0 {
            return 0.0;
        }
        if s != i {
            r.swap(i, s);
            n *= -1.0;
        }
        n *= r[i][i];
        for a in i + 1..e {
            let o = r[a][i] / r[i][i];
            for l in i..e {
                r[a][l] -= o * r[i][l];
            }
        }
    }
    n
}

/// `det()`: of a square matrix (`matrix.det requires a square matrix.`).
pub fn det(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        if m.rows.len() != m.columns() {
            return Err(plain("matrix.det requires a square matrix.".to_string()));
        }
        Ok(Value::Num(determinant(&grid(m))))
    })
}

/// `rank()`: Gaussian elimination, pivots above 1e-10.
pub fn rank(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let r = m.rows.len();
        if r == 0 {
            return Ok(Value::Num(0.0));
        }
        let n = m.columns();
        let mut i = grid(m);
        let mut s = 0;
        let mut a = 0;
        while a < n && s < r {
            let mut o = s;
            while o < r && i[o][a].abs() < 1e-10 {
                o += 1;
            }
            if o < r {
                i.swap(s, o);
                let l = i[s][a];
                for c in a..n {
                    i[s][c] /= l;
                }
                for c in 0..r {
                    if c != s {
                        let u = i[c][a];
                        for h in a..n {
                            i[c][h] -= u * i[s][h];
                        }
                    }
                }
                s += 1;
            }
            a += 1;
        }
        Ok(Value::Num(s as f64))
    })
}

/// The second matrix of `kron`/`mult` (`r.matrix`: a value that is not a
/// matrix is JavaScript's TypeError).
fn second(v: &Value) -> std::result::Result<PineMatrix, RunError> {
    matrix_of(v)
        .ok_or_else(|| RunError::new("Cannot read properties of undefined (reading 'length')"))
}

/// `kron(id1, id2)`: the Kronecker product.
pub fn kron(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let other = arg(args, 1);
    let b = second(&other);
    with_matrix(state, site, &arg(args, 0), |m| {
        let b = b?;
        let (n, i) = (m.rows.len(), m.columns());
        let (s, a) = (b.rows.len(), b.columns());
        let (x, y) = (grid(m), grid(&b));
        let mut c = filled(n * s, i * a, f64::NAN);
        if !c.is_empty() {
            for u in 0..n {
                for h in 0..i {
                    for d in 0..s {
                        for f in 0..a {
                            c[u * s + d][h * a + f] = x[u][h] * y[d][f];
                        }
                    }
                }
            }
        }
        Ok(from_grid(c).into_value())
    })
}

/// `mult(id1, id2)`: by a matrix (`The column count in id1 must match the
/// row or element count in id2.`), by an array (a float array), or by a
/// number.
pub fn mult(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let other = arg(args, 1);
    let by = matrix_of(&other);
    with_matrix(state, site, &arg(args, 0), |m| {
        let (n, i) = (m.rows.len(), m.columns());
        let x = grid(m);
        let mismatch = || {
            plain("The column count in id1 must match the row or element count in id2.".to_string())
        };
        if let Some(b) = by {
            let (s, a) = (b.rows.len(), b.columns());
            if i != s {
                return Err(mismatch());
            }
            size_check((n * a) as f64)?;
            let y = grid(&b);
            let mut o = filled(n, a, 0.0);
            for l in 0..o.len() {
                for c in 0..a {
                    let mut u = 0.0;
                    for h in 0..i {
                        u += x[l][h] * y[h][c];
                    }
                    o[l][c] = u;
                }
            }
            return Ok(from_grid(o).into_value());
        }
        if let Value::Obj(o) = &other {
            if let Object::Array(arr) = &*o.borrow() {
                arr.whole()?;
                let elements = arr.elements();
                if i != elements.len() {
                    return Err(mismatch());
                }
                let items: Vec<Value> = (0..n)
                    .map(|r| {
                        let mut l = 0.0;
                        for c in 0..i {
                            l += x[r][c] * num(&elements[c]);
                        }
                        Value::Num(l)
                    })
                    .collect();
                return Ok(PineArray::new(items, ElemKind::Float).into_value());
            }
        }
        let k = other.to_number();
        let mut a = filled(n, i, f64::NAN);
        for (o, row) in a.iter_mut().enumerate() {
            for (l, v) in row.iter_mut().enumerate() {
                *v = x[o][l] * k;
            }
        }
        Ok(from_grid(a).into_value())
    })
}

/// `pow(id, power)`: by squaring (`floor(power)`; a negative or infinite
/// power gives NaN, a matrix that is not square an empty one).
pub fn pow(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let power = arg(args, 1).to_number();
    with_matrix(state, site, &arg(args, 0), |m| {
        let (n, i) = (m.rows.len(), m.columns());
        if n != i {
            return Ok(PineMatrix::default().into_value());
        }
        let mut s = filled(n, i, 0.0);
        for (l, row) in s.iter_mut().enumerate() {
            row[l] = 1.0;
        }
        let mut a = grid(m);
        let mut o = power.floor();
        if !o.is_finite() || o < 0.0 {
            return Ok(from_grid(filled(n, i, f64::NAN)).into_value());
        }
        let product = |p: &[Vec<f64>], q: &[Vec<f64>]| {
            let mut c = filled(n, i, 0.0);
            for u in 0..c.len() {
                for h in 0..i {
                    let mut x = 0.0;
                    for d in 0..n {
                        x += p[u][d] * q[d][h];
                    }
                    c[u][h] = x;
                }
            }
            c
        };
        while o > 0.0 {
            if o % 2.0 == 1.0 {
                s = product(&s, &a);
            }
            a = product(&a, &a);
            o = (o / 2.0).floor();
        }
        Ok(from_grid(s).into_value())
    })
}

/// `pineMatrixInverse` (`r_`, `web/src/pine-matrix.ts`): LU with partial
/// pivoting (the first largest magnitude), forward then back substitution;
/// `None` for a zero pivot.
fn inverse(t: &[Vec<f64>]) -> Option<Vec<Vec<f64>>> {
    let e = t.len();
    let mut r: Vec<Vec<f64>> = t.to_vec();
    let mut n: Vec<Vec<f64>> = (0..e)
        .map(|o| (0..e).map(|c| if o == c { 1.0 } else { 0.0 }).collect())
        .collect();
    let mut order: Vec<usize> = (0..e).collect();
    for a in 0..e {
        let mut o = a;
        for l in a + 1..e {
            if r[l][a].abs() > r[o][a].abs() {
                o = l;
            }
        }
        if r[o][a] == 0.0 {
            return None;
        }
        if o != a {
            r.swap(a, o);
            order.swap(a, o);
            for l in 0..a {
                let x = n[a][l];
                n[a][l] = n[o][l];
                n[o][l] = x;
            }
        }
        for l in a + 1..e {
            let c = r[l][a] / r[a][a];
            n[l][a] = c;
            for u in a..e {
                r[l][u] -= c * r[a][u];
            }
        }
    }
    let mut s = vec![vec![0.0; e]; e];
    for a in 0..e {
        let mut o = vec![0.0; e];
        for l in 0..e {
            let mut c = if order[l] == a { 1.0 } else { 0.0 };
            for u in 0..l {
                c -= n[l][u] * o[u];
            }
            o[l] = c;
        }
        for l in (0..e).rev() {
            let mut c = o[l];
            for u in (l + 1..e).rev() {
                c -= r[l][u] * o[u];
            }
            o[l] = c / r[l][l];
        }
        for l in 0..e {
            s[l][a] = o[l];
        }
    }
    Some(s)
}

/// `inv()`: of a square matrix (NaN when singular), else a NaN matrix of
/// its shape.
pub fn inv(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let (r, n) = (m.rows.len(), m.columns());
        if r != n {
            return Ok(from_grid(filled(r, n, f64::NAN)).into_value());
        }
        let g = grid(m);
        let out =
            inverse(&g).unwrap_or_else(|| g.iter().map(|row| vec![f64::NAN; row.len()]).collect());
        Ok(from_grid(out).into_value())
    })
}

/// Why a decomposition gives nothing.
fn failed(site: &CallSite, failure: eigen::Failure) -> RunError {
    RunError::new(match failure {
        eigen::Failure::Diverges => "matrix eigenvalue decomposition did not converge.".to_string(),
        eigen::Failure::Endless => format!(
            "not supported yet: {}() of this matrix at {}:0",
            site.name, site.line
        ),
    })
}

/// `eigenvalues()`: an empty array for a matrix that is not square.
pub fn eigenvalues(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let values = match m.rows.len() == m.columns() {
            true => eigen::eigen(&grid(m)).map_err(|e| failed(site, e))?.0,
            false => Vec::new(),
        };
        let values = values.into_iter().map(Value::Num).collect();
        Ok(PineArray::new(values, ElemKind::Float).into_value())
    })
}

/// `eigenvectors()`: by columns; an empty matrix for one that is not square.
pub fn eigenvectors(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let vectors = match m.rows.len() == m.columns() {
            true => eigen::eigen(&grid(m)).map_err(|e| failed(site, e))?.1,
            false => Vec::new(),
        };
        Ok(from_grid(vectors).into_value())
    })
}

/// `pinv()`: the pseudo-inverse.
pub fn pinv(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    with_matrix(state, site, &arg(args, 0), |m| {
        let inverse = eigen::pseudo_inverse(&grid(m), inverse).map_err(|e| failed(site, e))?;
        Ok(from_grid(inverse).into_value())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn splice_starts() {
        assert_eq!(splice_start(&Value::Num(-1.0), 3), 2);
        assert_eq!(splice_start(&Value::Num(1.7), 3), 1);
        assert_eq!(splice_start(&Value::NA, 3), 0);
        assert_eq!(splice_start(&Value::Num(9.0), 3), 3);
    }

    #[test]
    fn indices_are_property_keys() {
        assert_eq!(index(&Value::Num(-0.0), 2), Some(0));
        assert_eq!(index(&Value::Num(1.5), 2), None);
        assert_eq!(index(&Value::NA, 2), None);
    }
}
