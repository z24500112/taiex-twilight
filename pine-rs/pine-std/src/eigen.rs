// SPDX-License-Identifier: AGPL-3.0-only

//! `matrix.eigenvalues`, `eigenvectors` and `pinv` (M4): the site's
//! `web/src/pine-matrix.ts` and `pine-symmetric-eigen.ts` (adapted there from
//! Apache Commons Math 3.6.1, `TriDiagonalTransformer` and
//! `EigenDecomposition`, © 2001-2016 The Apache Software Foundation,
//! Apache-2.0), and of `ml-matrix` 6.12.1 (MIT) the decompositions they call:
//! `dc/evd.js` for a matrix that is not symmetric, `dc/svd.js` for the
//! pseudo-inverse. Every operation in the order written there.

// The loops of the originals, index by index.
#![allow(clippy::needless_range_loop)]

use std::ops::{Index, IndexMut};

type Rows = Vec<Vec<f64>>;

/// A vector and a matrix indexed as in the original, by signed numbers.
struct List(Vec<f64>);
struct Grid(Rows);

impl Index<isize> for List {
    type Output = f64;
    fn index(&self, i: isize) -> &f64 {
        &self.0[i as usize]
    }
}

impl IndexMut<isize> for List {
    fn index_mut(&mut self, i: isize) -> &mut f64 {
        &mut self.0[i as usize]
    }
}

impl Index<(isize, isize)> for Grid {
    type Output = f64;
    fn index(&self, (i, j): (isize, isize)) -> &f64 {
        &self.0[i as usize][j as usize]
    }
}

impl IndexMut<(isize, isize)> for Grid {
    fn index_mut(&mut self, (i, j): (isize, isize)) -> &mut f64 {
        &mut self.0[i as usize][j as usize]
    }
}

impl Grid {
    fn zeros(rows: isize, columns: isize) -> Grid {
        Grid(vec![vec![0.0; columns as usize]; rows as usize])
    }
}

fn list(n: isize) -> List {
    List(vec![0.0; n as usize])
}

const EPSILON: f64 = f64::EPSILON;

/// `Number.MIN_VALUE`.
const LEAST: f64 = 5e-324;

/// How many steps the iterations below may take before a script is refused:
/// the original has no limit where it does not converge.
const STEPS: u32 = 100_000;

/// Why there is no answer.
#[derive(Debug, PartialEq)]
pub enum Failure {
    /// `matrix eigenvalue decomposition did not converge.`
    Diverges,
    /// The JavaScript engine would go on for ever.
    Endless,
}

fn finite(m: &[Vec<f64>]) -> bool {
    m.iter().flatten().all(|x| x.is_finite())
}

/// `pineMatrixEigen`: the eigenvalues of a square matrix and its eigenvectors
/// by columns.
pub fn eigen(m: &[Vec<f64>]) -> Result<(Vec<f64>, Rows), Failure> {
    let size = m.len();
    if size == 0 {
        return Ok((Vec::new(), Vec::new()));
    }
    if !finite(m) {
        return Ok((vec![f64::NAN; size], vec![vec![f64::NAN; size]; size]));
    }
    let tolerance = 5.0 * size as f64 * size as f64 * EPSILON;
    let symmetric = m.iter().enumerate().all(|(i, row)| {
        row.iter().enumerate().all(|(j, value)| {
            let other = m[j][i];
            j <= i || (value - other).abs() <= value.abs().max(other.abs()) * tolerance
        })
    });
    if symmetric {
        return symmetric_eigen(m);
    }
    let n = size as isize;
    let mut h = Grid(m.to_vec());
    let mut v = Grid::zeros(n, n);
    let (mut d, mut e) = (list(n), list(n));
    orthes(n, &mut h, &mut v);
    hqr2(n, &mut e, &mut d, &mut v, &mut h)?;
    Ok((d.0, v.0))
}

struct Tridiagonal {
    values: Vec<f64>,
    off_diagonal: Vec<f64>,
    vectors: Rows,
}

fn tridiagonal(matrix: &[Vec<f64>]) -> Tridiagonal {
    let size = matrix.len();
    let mut householder = matrix.to_vec();
    let mut values = vec![0.0; size];
    let mut off_diagonal = vec![0.0; size];
    let mut projected = vec![0.0; size];
    for k in 0..size - 1 {
        let mut axis = householder[k].clone();
        values[k] = axis[k];
        let mut square = 0.0;
        for x in &axis[k + 1..] {
            square += x * x;
        }
        let edge = (if axis[k + 1] > 0.0 { -1.0 } else { 1.0 }) * f64::sqrt(square);
        off_diagonal[k] = edge;
        if edge == 0.0 {
            continue;
        }
        // Only the upper triangle, by the symmetric rank-two update.
        axis[k + 1] -= edge;
        householder[k][k + 1] = axis[k + 1];
        let coefficient = -1.0 / (edge * axis[k + 1]);
        projected[k + 1..].fill(0.0);
        for i in k + 1..size {
            let row = &householder[i];
            let mut dot = row[i] * axis[i];
            for j in i + 1..size {
                dot += row[j] * axis[j];
                projected[j] += row[j] * axis[i];
            }
            projected[i] = coefficient * (projected[i] + dot);
        }
        let mut correction = 0.0;
        for i in k + 1..size {
            correction += projected[i] * axis[i];
        }
        correction *= coefficient / 2.0;
        for i in k + 1..size {
            projected[i] -= correction * axis[i];
        }
        for i in k + 1..size {
            for j in i..size {
                householder[i][j] -= axis[i] * projected[j] + projected[i] * axis[j];
            }
        }
    }
    values[size - 1] = householder[size - 1][size - 1];

    // The transposed Householder basis, the reflectors in reverse.
    let mut basis = vec![vec![0.0; size]; size];
    for k in (1..size).rev() {
        let axis = &householder[k - 1];
        basis[k][k] = 1.0;
        if axis[k] == 0.0 {
            continue;
        }
        let edge = off_diagonal[k - 1];
        let inverse = 1.0 / (edge * axis[k]);
        let factor = 1.0 / edge;
        basis[k][k] = 1.0 + factor * axis[k];
        for i in k + 1..size {
            basis[k][i] = factor * axis[i];
        }
        for row in basis.iter_mut().skip(k + 1) {
            let mut dot = 0.0;
            for i in k + 1..size {
                dot += row[i] * axis[i];
            }
            dot *= inverse;
            row[k] = dot * axis[k];
            for i in k + 1..size {
                row[i] += dot * axis[i];
            }
        }
    }
    basis[0][0] = 1.0;
    let vectors = (0..size)
        .map(|i| basis.iter().map(|row| row[i]).collect())
        .collect();
    Tridiagonal {
        values,
        off_diagonal,
        vectors,
    }
}

/// `Math.max(...values.map(Math.abs))`: NaN where one is.
fn largest<'a>(values: impl IntoIterator<Item = &'a f64>) -> f64 {
    let sizes = values.into_iter().map(|v| v.abs());
    sizes.fold(f64::NEG_INFINITY, |a, b| match a.is_nan() || b.is_nan() {
        true => f64::NAN,
        false => a.max(b),
    })
}

fn symmetric_eigen(matrix: &[Vec<f64>]) -> Result<(Vec<f64>, Rows), Failure> {
    let unit = EPSILON / 2.0;
    let Tridiagonal {
        mut values,
        mut off_diagonal,
        mut vectors,
    } = tridiagonal(matrix);
    let size = values.len();
    let noise = unit * largest(values.iter().chain(&off_diagonal));
    for i in 0..size {
        if values[i].abs() <= noise {
            values[i] = 0.0;
        }
        if off_diagonal[i].abs() <= noise {
            off_diagonal[i] = 0.0;
        }
    }

    // Implicit QL iteration.
    for first in 0..size {
        let mut iterations = 0;
        loop {
            let mut last = first;
            while last < size - 1 {
                let magnitude = values[last].abs() + values[last + 1].abs();
                if magnitude + off_diagonal[last].abs() == magnitude {
                    break;
                }
                last += 1;
            }
            if last == first {
                break;
            }
            if iterations == 30 {
                return Err(Failure::Diverges);
            }
            let edge = off_diagonal[first];
            let mut shift = (values[first + 1] - values[first]) / (2.0 * edge);
            let mut rotation = f64::sqrt(1.0 + shift * shift);
            let divisor = if shift < 0.0 {
                shift - rotation
            } else {
                shift + rotation
            };
            shift = values[last] - values[first] + edge / divisor;
            let (mut previous, mut sin, mut cos) = (0.0, 1.0, 1.0);
            let mut index = last as isize - 1;
            while index >= first as isize {
                let i = index as usize;
                let component = sin * off_diagonal[i];
                let edge_cos = cos * off_diagonal[i];
                if f64::abs(component) >= f64::abs(shift) {
                    cos = shift / component;
                    rotation = f64::sqrt(cos * cos + 1.0);
                    off_diagonal[i + 1] = component * rotation;
                    sin = 1.0 / rotation;
                    cos *= sin;
                } else {
                    sin = component / shift;
                    rotation = f64::sqrt(sin * sin + 1.0);
                    off_diagonal[i + 1] = shift * rotation;
                    cos = 1.0 / rotation;
                    sin *= cos;
                }
                if off_diagonal[i + 1] == 0.0 {
                    values[i + 1] -= previous;
                    off_diagonal[last] = 0.0;
                    break;
                }
                shift = values[i + 1] - previous;
                rotation = (values[i] - shift) * sin + 2.0 * cos * edge_cos;
                previous = sin * rotation;
                values[i + 1] = shift + previous;
                shift = cos * rotation - edge_cos;
                for row in &mut vectors {
                    let next = row[i + 1];
                    row[i + 1] = sin * row[i] + cos * next;
                    row[i] = cos * row[i] - sin * next;
                }
                index -= 1;
            }
            iterations += 1;
            if rotation == 0.0 && index >= first as isize {
                continue;
            }
            values[first] -= previous;
            off_diagonal[first] = shift;
            off_diagonal[last] = 0.0;
        }
    }
    for i in 0..size {
        let mut greatest = i;
        for j in i + 1..size {
            if values[j] > values[greatest] {
                greatest = j;
            }
        }
        if i == greatest {
            continue;
        }
        values.swap(i, greatest);
        for row in &mut vectors {
            row.swap(i, greatest);
        }
    }
    let zero = unit * largest(&values);
    let values = values
        .into_iter()
        .map(|v| if v.abs() < zero { 0.0 } else { v })
        .collect();
    Ok((values, vectors))
}

/// The Householder reduction to Hessenberg form (`orthes`).
fn orthes(n: isize, h: &mut Grid, v: &mut Grid) {
    let mut ort = list(n);
    let (low, high) = (0, n - 1);
    for m in low + 1..=high - 1 {
        let mut scale = 0.0;
        for i in m..=high {
            scale += h[(i, m - 1)].abs();
        }
        if scale != 0.0 {
            let mut hh = 0.0;
            for i in (m..=high).rev() {
                ort[i] = h[(i, m - 1)] / scale;
                hh += ort[i] * ort[i];
            }
            let mut g = f64::sqrt(hh);
            if ort[m] > 0.0 {
                g = -g;
            }
            hh -= ort[m] * g;
            ort[m] -= g;
            for j in m..n {
                let mut f = 0.0;
                for i in (m..=high).rev() {
                    f += ort[i] * h[(i, j)];
                }
                f /= hh;
                for i in m..=high {
                    h[(i, j)] -= f * ort[i];
                }
            }
            for i in 0..=high {
                let mut f = 0.0;
                for j in (m..=high).rev() {
                    f += ort[j] * h[(i, j)];
                }
                f /= hh;
                for j in m..=high {
                    h[(i, j)] -= f * ort[j];
                }
            }
            ort[m] *= scale;
            h[(m, m - 1)] = scale * g;
        }
    }
    for i in 0..n {
        for j in 0..n {
            v[(i, j)] = if i == j { 1.0 } else { 0.0 };
        }
    }
    for m in (low + 1..=high - 1).rev() {
        if h[(m, m - 1)] != 0.0 {
            for i in m + 1..=high {
                ort[i] = h[(i, m - 1)];
            }
            for j in m..=high {
                let mut g = 0.0;
                for i in m..=high {
                    g += ort[i] * v[(i, j)];
                }
                g = g / ort[m] / h[(m, m - 1)];
                for i in m..=high {
                    v[(i, j)] += g * ort[i];
                }
            }
        }
    }
}

/// The real Schur form of a Hessenberg matrix and the eigenvectors (`hqr2`).
/// Its variables live through the whole of it, as in the original.
#[allow(clippy::many_single_char_names, unused_assignments)]
fn hqr2(nn: isize, e: &mut List, d: &mut List, v: &mut Grid, h: &mut Grid) -> Result<(), Failure> {
    let mut n = nn - 1;
    let (low, high) = (0, nn - 1);
    let eps = EPSILON;
    let (mut exshift, mut norm) = (0.0, 0.0);
    let (mut p, mut q, mut r, mut s, mut z) = (0.0, 0.0, 0.0, 0.0, 0.0);
    let (mut w, mut x, mut y);
    let mut iter = 0;
    let mut steps = 0;
    for i in 0..nn {
        for j in (i - 1).max(0)..nn {
            norm += h[(i, j)].abs();
        }
    }
    while n >= low {
        steps += 1;
        if steps > STEPS {
            return Err(Failure::Endless);
        }
        let mut l = n;
        while l > low {
            s = h[(l - 1, l - 1)].abs() + h[(l, l)].abs();
            if s == 0.0 {
                s = norm;
            }
            if h[(l, l - 1)].abs() < eps * s {
                break;
            }
            l -= 1;
        }
        if l == n {
            h[(n, n)] += exshift;
            d[n] = h[(n, n)];
            e[n] = 0.0;
            n -= 1;
            iter = 0;
        } else if l == n - 1 {
            w = h[(n, n - 1)] * h[(n - 1, n)];
            p = (h[(n - 1, n - 1)] - h[(n, n)]) / 2.0;
            q = p * p + w;
            z = f64::sqrt(f64::abs(q));
            h[(n, n)] += exshift;
            h[(n - 1, n - 1)] += exshift;
            x = h[(n, n)];
            if q >= 0.0 {
                z = if p >= 0.0 { p + z } else { p - z };
                d[n - 1] = x + z;
                d[n] = d[n - 1];
                if z != 0.0 {
                    d[n] = x - w / z;
                }
                e[n - 1] = 0.0;
                e[n] = 0.0;
                x = h[(n, n - 1)];
                s = f64::abs(x) + f64::abs(z);
                p = x / s;
                q = z / s;
                r = f64::sqrt(p * p + q * q);
                p /= r;
                q /= r;
                for j in n - 1..nn {
                    z = h[(n - 1, j)];
                    h[(n - 1, j)] = q * z + p * h[(n, j)];
                    h[(n, j)] = q * h[(n, j)] - p * z;
                }
                for i in 0..=n {
                    z = h[(i, n - 1)];
                    h[(i, n - 1)] = q * z + p * h[(i, n)];
                    h[(i, n)] = q * h[(i, n)] - p * z;
                }
                for i in low..=high {
                    z = v[(i, n - 1)];
                    v[(i, n - 1)] = q * z + p * v[(i, n)];
                    v[(i, n)] = q * v[(i, n)] - p * z;
                }
            } else {
                d[n - 1] = x + p;
                d[n] = x + p;
                e[n - 1] = z;
                e[n] = -z;
            }
            n -= 2;
            iter = 0;
        } else {
            x = h[(n, n)];
            y = 0.0;
            w = 0.0;
            if l < n {
                y = h[(n - 1, n - 1)];
                w = h[(n, n - 1)] * h[(n - 1, n)];
            }
            if iter == 10 {
                exshift += x;
                for i in low..=n {
                    h[(i, i)] -= x;
                }
                s = h[(n, n - 1)].abs() + h[(n - 1, n - 2)].abs();
                y = 0.75 * s;
                x = y;
                w = -0.4375 * s * s;
            }
            if iter == 30 {
                s = (y - x) / 2.0;
                s = s * s + w;
                if s > 0.0 {
                    s = f64::sqrt(s);
                    if y < x {
                        s = -s;
                    }
                    s = x - w / ((y - x) / 2.0 + s);
                    for i in low..=n {
                        h[(i, i)] -= s;
                    }
                    exshift += s;
                    w = 0.964;
                    y = w;
                    x = w;
                }
            }
            iter += 1;
            let mut m = n - 2;
            while m >= l {
                z = h[(m, m)];
                r = x - z;
                s = y - z;
                p = (r * s - w) / h[(m + 1, m)] + h[(m, m + 1)];
                q = h[(m + 1, m + 1)] - z - r - s;
                r = h[(m + 2, m + 1)];
                s = f64::abs(p) + f64::abs(q) + f64::abs(r);
                p /= s;
                q /= s;
                r /= s;
                if m == l {
                    break;
                }
                if h[(m, m - 1)].abs() * (f64::abs(q) + f64::abs(r))
                    < eps
                        * (f64::abs(p)
                            * (h[(m - 1, m - 1)].abs() + f64::abs(z) + h[(m + 1, m + 1)].abs()))
                {
                    break;
                }
                m -= 1;
            }
            for i in m + 2..=n {
                h[(i, i - 2)] = 0.0;
                if i > m + 2 {
                    h[(i, i - 3)] = 0.0;
                }
            }
            for k in m..=n - 1 {
                let notlast = k != n - 1;
                if k != m {
                    p = h[(k, k - 1)];
                    q = h[(k + 1, k - 1)];
                    r = if notlast { h[(k + 2, k - 1)] } else { 0.0 };
                    x = f64::abs(p) + f64::abs(q) + f64::abs(r);
                    if x != 0.0 {
                        p /= x;
                        q /= x;
                        r /= x;
                    }
                }
                if x == 0.0 {
                    break;
                }
                s = f64::sqrt(p * p + q * q + r * r);
                if p < 0.0 {
                    s = -s;
                }
                if s != 0.0 {
                    if k != m {
                        h[(k, k - 1)] = -s * x;
                    } else if l != m {
                        h[(k, k - 1)] = -h[(k, k - 1)];
                    }
                    p += s;
                    x = p / s;
                    y = q / s;
                    z = r / s;
                    q /= p;
                    r /= p;
                    for j in k..nn {
                        p = h[(k, j)] + q * h[(k + 1, j)];
                        if notlast {
                            p += r * h[(k + 2, j)];
                            h[(k + 2, j)] -= p * z;
                        }
                        h[(k, j)] -= p * x;
                        h[(k + 1, j)] -= p * y;
                    }
                    for i in 0..=n.min(k + 3) {
                        p = x * h[(i, k)] + y * h[(i, k + 1)];
                        if notlast {
                            p += z * h[(i, k + 2)];
                            h[(i, k + 2)] -= p * r;
                        }
                        h[(i, k)] -= p;
                        h[(i, k + 1)] -= p * q;
                    }
                    for i in low..=high {
                        p = x * v[(i, k)] + y * v[(i, k + 1)];
                        if notlast {
                            p += z * v[(i, k + 2)];
                            v[(i, k + 2)] -= p * r;
                        }
                        v[(i, k)] -= p;
                        v[(i, k + 1)] -= p * q;
                    }
                }
            }
        }
    }
    if norm == 0.0 {
        return Ok(());
    }
    for n in (0..nn).rev() {
        p = d[n];
        q = e[n];
        if q == 0.0 {
            let mut l = n;
            h[(n, n)] = 1.0;
            for i in (0..n).rev() {
                w = h[(i, i)] - p;
                r = 0.0;
                for j in l..=n {
                    r += h[(i, j)] * h[(j, n)];
                }
                if e[i] < 0.0 {
                    z = w;
                    s = r;
                } else {
                    l = i;
                    if e[i] == 0.0 {
                        h[(i, n)] = if w != 0.0 { -r / w } else { -r / (eps * norm) };
                    } else {
                        x = h[(i, i + 1)];
                        y = h[(i + 1, i)];
                        q = (d[i] - p) * (d[i] - p) + e[i] * e[i];
                        let t = (x * s - z * r) / q;
                        h[(i, n)] = t;
                        h[(i + 1, n)] = if f64::abs(x) > f64::abs(z) {
                            (-r - w * t) / x
                        } else {
                            (-s - y * t) / z
                        };
                    }
                    let t = h[(i, n)].abs();
                    if eps * t * t > 1.0 {
                        for j in i..=n {
                            h[(j, n)] /= t;
                        }
                    }
                }
            }
        } else if q < 0.0 {
            let mut l = n - 1;
            if h[(n, n - 1)].abs() > h[(n - 1, n)].abs() {
                h[(n - 1, n - 1)] = q / h[(n, n - 1)];
                h[(n - 1, n)] = -(h[(n, n)] - p) / h[(n, n - 1)];
            } else {
                let c = cdiv(0.0, -h[(n - 1, n)], h[(n - 1, n - 1)] - p, q);
                h[(n - 1, n - 1)] = c.0;
                h[(n - 1, n)] = c.1;
            }
            h[(n, n - 1)] = 0.0;
            h[(n, n)] = 1.0;
            for i in (0..=n - 2).rev() {
                let (mut ra, mut sa) = (0.0, 0.0);
                for j in l..=n {
                    ra += h[(i, j)] * h[(j, n - 1)];
                    sa += h[(i, j)] * h[(j, n)];
                }
                w = h[(i, i)] - p;
                if e[i] < 0.0 {
                    z = w;
                    r = ra;
                    s = sa;
                } else {
                    l = i;
                    if e[i] == 0.0 {
                        let c = cdiv(-ra, -sa, w, q);
                        h[(i, n - 1)] = c.0;
                        h[(i, n)] = c.1;
                    } else {
                        x = h[(i, i + 1)];
                        y = h[(i + 1, i)];
                        let mut vr = (d[i] - p) * (d[i] - p) + e[i] * e[i] - q * q;
                        let vi = (d[i] - p) * 2.0 * q;
                        if vr == 0.0 && vi == 0.0 {
                            vr = eps
                                * norm
                                * (f64::abs(w)
                                    + f64::abs(q)
                                    + f64::abs(x)
                                    + f64::abs(y)
                                    + f64::abs(z));
                        }
                        let c = cdiv(x * r - z * ra + q * sa, x * s - z * sa - q * ra, vr, vi);
                        h[(i, n - 1)] = c.0;
                        h[(i, n)] = c.1;
                        if f64::abs(x) > f64::abs(z) + f64::abs(q) {
                            h[(i + 1, n - 1)] = (-ra - w * h[(i, n - 1)] + q * h[(i, n)]) / x;
                            h[(i + 1, n)] = (-sa - w * h[(i, n)] - q * h[(i, n - 1)]) / x;
                        } else {
                            let c = cdiv(-r - y * h[(i, n - 1)], -s - y * h[(i, n)], z, q);
                            h[(i + 1, n - 1)] = c.0;
                            h[(i + 1, n)] = c.1;
                        }
                    }
                    let t = h[(i, n - 1)].abs().max(h[(i, n)].abs());
                    if eps * t * t > 1.0 {
                        for j in i..=n {
                            h[(j, n - 1)] /= t;
                            h[(j, n)] /= t;
                        }
                    }
                }
            }
        }
    }
    for j in (low..nn).rev() {
        for i in low..=high {
            z = 0.0;
            for k in low..=j.min(high) {
                z += v[(i, k)] * h[(k, j)];
            }
            v[(i, j)] = z;
        }
    }
    Ok(())
}

fn cdiv(xr: f64, xi: f64, yr: f64, yi: f64) -> (f64, f64) {
    if yr.abs() > yi.abs() {
        let r = yi / yr;
        let d = yr + r * yi;
        ((xr + r * xi) / d, (xi - r * xr) / d)
    } else {
        let r = yr / yi;
        let d = yi + r * yr;
        ((r * xr + xi) / d, (r * xi - xr) / d)
    }
}

fn hypotenuse(a: f64, b: f64) -> f64 {
    if a.abs() > b.abs() {
        let r = b / a;
        return a.abs() * f64::sqrt(1.0 + r * r);
    }
    if b != 0.0 {
        let r = a / b;
        return b.abs() * f64::sqrt(1.0 + r * r);
    }
    0.0
}

/// `pineMatrixPseudoInverse`: the inverse of a matrix that has one (`inverse`),
/// else by its singular values.
pub fn pseudo_inverse(
    m: &[Vec<f64>],
    inverse: impl FnOnce(&[Vec<f64>]) -> Option<Rows>,
) -> Result<Rows, Failure> {
    let columns = m.first().map_or(0, Vec::len);
    if columns == 0 {
        return Ok(Vec::new());
    }
    if !finite(m) {
        return Ok(vec![vec![f64::NAN; m.len()]; columns]);
    }
    if m.len() == columns {
        if let Some(inverse) = inverse(m).filter(|i| finite(i)) {
            return Ok(inverse);
        }
    }
    singular_inverse(m)
}

/// `new SingularValueDecomposition(m, {autoTranspose: true}).inverse()`.
#[allow(clippy::many_single_char_names, clippy::cognitive_complexity)]
fn singular_inverse(value: &[Vec<f64>]) -> Result<Rows, Failure> {
    let (mut m, mut n) = (value.len() as isize, value[0].len() as isize);
    let swapped = m < n;
    let mut a = Grid(value.to_vec());
    if swapped {
        let column = |j: usize| value.iter().map(|row| row[j]).collect();
        a = Grid((0..n as usize).map(column).collect());
        (m, n) = (n, m);
    }
    let nu = m.min(n);
    let ni = (m + 1).min(n);
    let mut s = list(ni);
    let mut u = Grid::zeros(m, nu);
    let mut v = Grid::zeros(n, n);
    let mut e = list(n);
    let mut work = list(m);
    let nct = (m - 1).min(n);
    let nrt = (n - 2).min(m).max(0);
    let mrc = nct.max(nrt);
    for k in 0..mrc {
        if k < nct {
            s[k] = 0.0;
            for i in k..m {
                s[k] = hypotenuse(s[k], a[(i, k)]);
            }
            if s[k] != 0.0 {
                if a[(k, k)] < 0.0 {
                    s[k] = -s[k];
                }
                for i in k..m {
                    a[(i, k)] /= s[k];
                }
                a[(k, k)] += 1.0;
            }
            s[k] = -s[k];
        }
        for j in k + 1..n {
            if k < nct && s[k] != 0.0 {
                let mut t = 0.0;
                for i in k..m {
                    t += a[(i, k)] * a[(i, j)];
                }
                t = -t / a[(k, k)];
                for i in k..m {
                    a[(i, j)] += t * a[(i, k)];
                }
            }
            e[j] = a[(k, j)];
        }
        if k < nct {
            for i in k..m {
                u[(i, k)] = a[(i, k)];
            }
        }
        if k < nrt {
            e[k] = 0.0;
            for i in k + 1..n {
                e[k] = hypotenuse(e[k], e[i]);
            }
            if e[k] != 0.0 {
                if e[k + 1] < 0.0 {
                    e[k] = 0.0 - e[k];
                }
                for i in k + 1..n {
                    e[i] /= e[k];
                }
                e[k + 1] += 1.0;
            }
            e[k] = -e[k];
            if k + 1 < m && e[k] != 0.0 {
                for i in k + 1..m {
                    work[i] = 0.0;
                }
                for i in k + 1..m {
                    for j in k + 1..n {
                        work[i] += e[j] * a[(i, j)];
                    }
                }
                for j in k + 1..n {
                    let t = -e[j] / e[k + 1];
                    for i in k + 1..m {
                        a[(i, j)] += t * work[i];
                    }
                }
            }
            for i in k + 1..n {
                v[(i, k)] = e[i];
            }
        }
    }
    let mut p = n.min(m + 1);
    if nct < n {
        s[nct] = a[(nct, nct)];
    }
    if m < p {
        s[p - 1] = 0.0;
    }
    if nrt + 1 < p {
        e[nrt] = a[(nrt, p - 1)];
    }
    e[p - 1] = 0.0;
    for j in nct..nu {
        for i in 0..m {
            u[(i, j)] = 0.0;
        }
        u[(j, j)] = 1.0;
    }
    for k in (0..nct).rev() {
        if s[k] != 0.0 {
            for j in k + 1..nu {
                let mut t = 0.0;
                for i in k..m {
                    t += u[(i, k)] * u[(i, j)];
                }
                t = -t / u[(k, k)];
                for i in k..m {
                    u[(i, j)] += t * u[(i, k)];
                }
            }
            for i in k..m {
                u[(i, k)] = -u[(i, k)];
            }
            u[(k, k)] += 1.0;
            for i in 0..k - 1 {
                u[(i, k)] = 0.0;
            }
        } else {
            for i in 0..m {
                u[(i, k)] = 0.0;
            }
            u[(k, k)] = 1.0;
        }
    }
    for k in (0..n).rev() {
        if k < nrt && e[k] != 0.0 {
            for j in k + 1..n {
                let mut t = 0.0;
                for i in k + 1..n {
                    t += v[(i, k)] * v[(i, j)];
                }
                t = -t / v[(k + 1, k)];
                for i in k + 1..n {
                    v[(i, j)] += t * v[(i, k)];
                }
            }
        }
        for i in 0..n {
            v[(i, k)] = 0.0;
        }
        v[(k, k)] = 1.0;
    }

    let turn = |g: &mut Grid, rows: isize, (i, j): (isize, isize), cs: f64, sn: f64| {
        for row in 0..rows {
            let t = cs * g[(row, i)] + sn * g[(row, j)];
            g[(row, j)] = -sn * g[(row, i)] + cs * g[(row, j)];
            g[(row, i)] = t;
        }
    };
    let pp = p - 1;
    let eps = EPSILON;
    let mut steps = 0;
    while p > 0 {
        steps += 1;
        if steps > STEPS {
            return Err(Failure::Endless);
        }
        let mut k = p - 2;
        while k > -1 {
            let alpha = LEAST + eps * (s[k] + s[k + 1].abs()).abs();
            if e[k].abs() <= alpha || e[k].is_nan() {
                e[k] = 0.0;
                break;
            }
            k -= 1;
        }
        let case;
        if k == p - 2 {
            case = 4;
        } else {
            let mut ks = p - 1;
            while ks > k {
                let t = (if ks != p { e[ks].abs() } else { 0.0 })
                    + (if ks != k + 1 { e[ks - 1].abs() } else { 0.0 });
                if s[ks].abs() <= eps * t {
                    s[ks] = 0.0;
                    break;
                }
                ks -= 1;
            }
            if ks == k {
                case = 3;
            } else if ks == p - 1 {
                case = 1;
            } else {
                case = 2;
                k = ks;
            }
        }
        k += 1;
        match case {
            1 => {
                let mut f = e[p - 2];
                e[p - 2] = 0.0;
                for j in (k..=p - 2).rev() {
                    let t = hypotenuse(s[j], f);
                    let (cs, sn) = (s[j] / t, f / t);
                    s[j] = t;
                    if j != k {
                        f = -sn * e[j - 1];
                        e[j - 1] *= cs;
                    }
                    turn(&mut v, n, (j, p - 1), cs, sn);
                }
            }
            2 => {
                let mut f = e[k - 1];
                e[k - 1] = 0.0;
                for j in k..p {
                    let t = hypotenuse(s[j], f);
                    let (cs, sn) = (s[j] / t, f / t);
                    s[j] = t;
                    f = -sn * e[j];
                    e[j] *= cs;
                    turn(&mut u, m, (j, k - 1), cs, sn);
                }
            }
            3 => {
                let sizes = [s[p - 1], s[p - 2], e[p - 2], s[k], e[k]];
                let scale = largest(&sizes);
                let sp = s[p - 1] / scale;
                let spm1 = s[p - 2] / scale;
                let epm1 = e[p - 2] / scale;
                let sk = s[k] / scale;
                let ek = e[k] / scale;
                let b = ((spm1 + sp) * (spm1 - sp) + epm1 * epm1) / 2.0;
                let c = sp * epm1 * (sp * epm1);
                let mut shift = 0.0;
                if b != 0.0 || c != 0.0 {
                    shift = if b < 0.0 {
                        0.0 - f64::sqrt(b * b + c)
                    } else {
                        f64::sqrt(b * b + c)
                    };
                    shift = c / (b + shift);
                }
                let mut f = (sk + sp) * (sk - sp) + shift;
                let mut g = sk * ek;
                for j in k..p - 1 {
                    let mut t = hypotenuse(f, g);
                    if t == 0.0 {
                        t = LEAST;
                    }
                    let (mut cs, mut sn) = (f / t, g / t);
                    if j != k {
                        e[j - 1] = t;
                    }
                    f = cs * s[j] + sn * e[j];
                    e[j] = cs * e[j] - sn * s[j];
                    g = sn * s[j + 1];
                    s[j + 1] *= cs;
                    turn(&mut v, n, (j, j + 1), cs, sn);
                    t = hypotenuse(f, g);
                    if t == 0.0 {
                        t = LEAST;
                    }
                    cs = f / t;
                    sn = g / t;
                    s[j] = t;
                    f = cs * e[j] + sn * s[j + 1];
                    s[j + 1] = -sn * e[j] + cs * s[j + 1];
                    g = sn * e[j + 1];
                    e[j + 1] *= cs;
                    if j < m - 1 {
                        turn(&mut u, m, (j, j + 1), cs, sn);
                    }
                }
                e[p - 2] = f;
            }
            _ => {
                if s[k] <= 0.0 {
                    s[k] = if s[k] < 0.0 { -s[k] } else { 0.0 };
                    for i in 0..=pp {
                        v[(i, k)] = -v[(i, k)];
                    }
                }
                while k < pp {
                    if s[k] >= s[k + 1] {
                        break;
                    }
                    let t = s[k];
                    s[k] = s[k + 1];
                    s[k + 1] = t;
                    if k < n - 1 {
                        for i in 0..n {
                            let t = v[(i, k + 1)];
                            v[(i, k + 1)] = v[(i, k)];
                            v[(i, k)] = t;
                        }
                    }
                    if k < m - 1 {
                        for i in 0..m {
                            let t = u[(i, k + 1)];
                            u[(i, k + 1)] = u[(i, k)];
                            u[(i, k)] = t;
                        }
                    }
                    k += 1;
                }
                p -= 1;
            }
        }
    }
    if swapped {
        std::mem::swap(&mut u, &mut v);
    }

    // `inverse()`.
    let least = EPSILON / 2.0 * m.max(n) as f64 * s[0];
    let values = s.0.len();
    let (rows, columns) = (v.0.len(), v.0[0].len());
    let mut x = vec![vec![0.0; values]; rows];
    for (i, row) in x.iter_mut().enumerate() {
        for (j, cell) in row.iter_mut().enumerate().take(columns) {
            if s.0[j].abs() > least {
                *cell = v.0[i][j] / s.0[j];
            }
        }
    }
    let product = |row: &Vec<f64>, other: &Vec<f64>| {
        let mut sum = 0.0;
        for (a, b) in row.iter().zip(other) {
            sum += a * b;
        }
        sum
    };
    Ok(x.iter()
        .map(|row| u.0.iter().map(|other| product(row, other)).collect())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decompositions() {
        let (values, vectors) = eigen(&[vec![2.0, 0.0], vec![0.0, 3.0]]).expect("values");
        assert_eq!(values, [3.0, 2.0]);
        assert_eq!(vectors.len(), 2);
        // Not symmetric: `ml-matrix`, in the order it finds them.
        let (values, _) = eigen(&[vec![1.0, 2.0], vec![0.0, 4.0]]).expect("values");
        assert_eq!(values, [1.0, 4.0]);
        let (values, _) = eigen(&[vec![f64::NAN]]).expect("values");
        assert!(values[0].is_nan());
        assert!(eigen(&[]).expect("nothing").0.is_empty());
    }

    #[test]
    fn an_iteration_without_end() {
        let (s, c) = 1.0_f64.sin_cos();
        let turn = [vec![c, -s, 0.0], vec![s, c, -s], vec![0.0, s, c]];
        assert_eq!(eigen(&turn).err(), Some(Failure::Endless));
    }

    #[test]
    fn a_pseudo_inverse() {
        // Taller than wide: of the transposed, and back.
        let p = pseudo_inverse(&[vec![2.0], vec![0.0]], |_| None).expect("a matrix");
        assert_eq!((p.len(), p[0].len()), (1, 2));
        assert!((p[0][0] - 0.5).abs() < 1e-15 && p[0][1] == 0.0);
        assert!(pseudo_inverse(&[], |_| None).expect("nothing").is_empty());
        // One that has an inverse gives that.
        let own = pseudo_inverse(&[vec![4.0]], |_| Some(vec![vec![0.25]])).expect("a matrix");
        assert_eq!(own, [[0.25]]);
    }
}
