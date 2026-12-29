// SPDX-License-Identifier: AGPL-3.0-only

//! The model as the page is told it (DESIGN.md §2.14): as text a chart of minutes is
//! megabytes of it. `web/src/pine-model-patch.ts` makes the model of what is told.
//!
//! [`packed`]: the points of a long series are columns, `{"$points": {"time", "value",
//! "color"?, "colors"?}}` for `[{time, value, color?}, …]`: 64-bit floats in base64, a value
//! that is none as NaN; `time` is a number where the times are those of that list of times
//! before it in the message; `color` has 16 bits for each point, 0 for none, else the place
//! in `colors`, from 1 on.
//!
//! [`patch`]: what an update changes of the model before, which the page has:
//!
//! - `null`: the same;
//! - `{"v": value}`: another value;
//! - `{"o": {key: patch, …}}`: an object of the same keys, these with other values;
//! - `{"i": [[index, patch], …]}`: a list of the same length, these with other items;
//! - `{"a": [first, last, items]}`: a list: the `first` items of the one before, `items`,
//!   its `last` items.

use std::rc::Rc;

use crate::json::{Json, Point};

/// Bit for bit: -0 is not 0, and NaN is NaN.
fn same_number(a: f64, b: f64) -> bool {
    a.to_bits() == b.to_bits()
}

fn same_point(a: &Point, b: &Point) -> bool {
    let color = match (&a.color, &b.color) {
        (Some(a), Some(b)) => Rc::ptr_eq(a, b) || a == b,
        (a, b) => a.is_none() && b.is_none(),
    };
    let value = match (a.value, b.value) {
        (Some(a), Some(b)) => same_number(a, b),
        (a, b) => a.is_none() && b.is_none(),
    };
    color && value && same_number(a.time, b.time)
}

fn same(a: &Json, b: &Json) -> bool {
    match (a, b) {
        (Json::Num(a), Json::Num(b)) => same_number(*a, *b),
        (Json::Points(a), Json::Points(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same_point(a, b))
        }
        (Json::Arr(a), Json::Arr(b)) => {
            a.len() == b.len() && a.iter().zip(b).all(|(a, b)| same(a, b))
        }
        (Json::Obj(a), Json::Obj(b)) => {
            let same = |((k, a), (l, b)): (&(String, Json), &(String, Json))| k == l && same(a, b);
            a.len() == b.len() && a.iter().zip(b).all(same)
        }
        (a, b) => a == b,
    }
}

/// How many items are the same at the begin of both lists, and how many of the others at
/// their ends.
fn ends<T>(a: &[T], b: &[T], same: impl Fn(&T, &T) -> bool) -> (usize, usize) {
    let equal = |(a, b): &(&T, &T)| same(a, b);
    let first = a.iter().zip(b).take_while(equal).count();
    let (a, b) = (a[first..].iter().rev(), b[first..].iter().rev());
    (first, a.zip(b).take_while(equal).count())
}

fn list(first: usize, last: usize, items: Json) -> Json {
    let ends = [first, last].map(|n| Json::Num(n as f64));
    let [first, last] = ends;
    Json::obj().with("a", vec![first, last, items])
}

/// What makes `new` of `old`; `None` where they are the same.
pub fn patch(old: &Json, new: &Json) -> Option<Json> {
    match (old, new) {
        (Json::Obj(a), Json::Obj(b))
            if a.len() == b.len() && a.iter().zip(b).all(|((k, _), (l, _))| k == l) =>
        {
            let changed = |((_, a), (k, b)): (&(String, Json), &(String, Json))| {
                patch(a, b).map(|p| (k.clone(), p))
            };
            let changed: Vec<_> = a.iter().zip(b).filter_map(changed).collect();
            (!changed.is_empty()).then(|| Json::obj().with("o", Json::Obj(changed)))
        }
        (Json::Points(a), Json::Points(b)) => {
            let (first, last) = ends(a, b, same_point);
            let items = &b[first..b.len() - last];
            (a.len() != b.len() || !items.is_empty())
                .then(|| list(first, last, Json::Points(items.to_vec())))
        }
        (Json::Arr(a), Json::Arr(b)) if a.len() == b.len() => {
            let changed = |(i, (a, b)): (usize, (&Json, &Json))| {
                patch(a, b).map(|p| Json::Arr(vec![Json::Num(i as f64), p]))
            };
            let changed: Vec<_> = a.iter().zip(b).enumerate().filter_map(changed).collect();
            (!changed.is_empty()).then(|| Json::obj().with("i", changed))
        }
        (Json::Arr(a), Json::Arr(b)) => {
            let (first, last) = ends(a, b, same);
            Some(list(
                first,
                last,
                Json::Arr(b[first..b.len() - last].to_vec()),
            ))
        }
        (a, b) => (!same(a, b)).then(|| Json::obj().with("v", b.clone())),
    }
}

/// A shorter series is no longer as text.
const LONG: usize = 64;

const DIGITS: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64(bytes: impl ExactSizeIterator<Item = u8>) -> Json {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    let mut bytes = bytes.fuse();
    while let Some(a) = bytes.next() {
        let (b, c) = (bytes.next(), bytes.next());
        let of = |byte: Option<u8>| u32::from(byte.unwrap_or(0));
        let all = u32::from(a) << 16 | of(b) << 8 | of(c);
        let digit = |shift: u32| char::from(DIGITS[(all >> shift & 63) as usize]);
        out.extend([digit(18), digit(12)]);
        out.push(b.map_or('=', |_| digit(6)));
        out.push(c.map_or('=', |_| digit(0)));
    }
    Json::Str(out)
}

/// The numbers one behind the other, as the page's machine has them.
fn floats(numbers: &[f64]) -> Json {
    let bytes: Vec<u8> = numbers.iter().flat_map(|n| n.to_le_bytes()).collect();
    base64(bytes.into_iter())
}

/// The points as columns; `times`: those of the message so far. `None` where they are not
/// told so: too few, or of too many colours.
fn columns(points: &[Point], times: &mut Vec<Vec<f64>>) -> Option<Json> {
    if points.len() < LONG {
        return None;
    }
    let mut colors: Vec<Rc<str>> = Vec::new();
    let mut places: std::collections::HashMap<Rc<str>, u16> = Default::default();
    let mut painted: Vec<u8> = Vec::with_capacity(points.len() * 2);
    // Most points have the colour of the one before.
    let mut last: Option<(&Rc<str>, u16)> = None;
    for point in points {
        let place = match (&point.color, last) {
            (None, _) => 0,
            (Some(color), Some((before, place))) if Rc::ptr_eq(color, before) => place,
            (Some(color), _) => {
                let place = match places.get(color) {
                    Some(place) => *place,
                    None => {
                        let place = u16::try_from(colors.len() + 1).ok()?;
                        colors.push(Rc::clone(color));
                        places.insert(Rc::clone(color), place);
                        place
                    }
                };
                last = Some((color, place));
                place
            }
        };
        painted.extend(place.to_le_bytes());
    }
    let same = |known: &Vec<f64>| {
        let mut both = known.iter().zip(points);
        known.len() == points.len() && both.all(|(time, p)| same_number(*time, p.time))
    };
    let time = match times.iter().position(same) {
        Some(at) => Json::Num(at as f64),
        None => {
            times.push(points.iter().map(|p| p.time).collect());
            floats(&times[times.len() - 1])
        }
    };
    let values: Vec<f64> = points.iter().map(|p| p.value.unwrap_or(f64::NAN)).collect();
    let mut told = Json::obj()
        .with("time", time)
        .with("value", floats(&values));
    if !colors.is_empty() {
        let colors: Vec<Json> = colors.iter().map(|c| Json::from(&**c)).collect();
        told.push("color", base64(painted.into_iter()));
        told.push("colors", colors);
    }
    Some(Json::obj().with("$points", told))
}

/// The same with the points of its long series as columns.
pub fn packed(told: &Json) -> Json {
    fn of(json: &Json, times: &mut Vec<Vec<f64>>) -> Json {
        match json {
            Json::Points(points) => columns(points, times).unwrap_or_else(|| json.clone()),
            Json::Arr(items) => Json::Arr(items.iter().map(|item| of(item, times)).collect()),
            Json::Obj(fields) => {
                let field = |(key, value): &(String, Json)| (key.clone(), of(value, times));
                Json::Obj(fields.iter().map(field).collect())
            }
            _ => json.clone(),
        }
    }
    of(told, &mut Vec::new())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn points(values: &[f64]) -> Json {
        let point = |(i, v): (usize, &f64)| Point {
            time: i as f64,
            value: (!v.is_nan()).then_some(*v),
            color: (*v > 5.0).then(|| Rc::from("#fff")),
        };
        Json::Points(values.iter().enumerate().map(point).collect())
    }

    fn model(title: &str, values: &[f64], labels: &[&str]) -> Json {
        let series = Json::obj().with("id", "a").with("points", points(values));
        let labels: Vec<Json> = labels
            .iter()
            .map(|l| Json::obj().with("text", *l))
            .collect();
        Json::obj()
            .with("title", title)
            .with("series", vec![series])
            .with("labels", labels)
    }

    fn told(old: &Json, new: &Json) -> String {
        patch(old, new).map_or("null".into(), |p| p.to_line())
    }

    #[test]
    fn only_what_changes() {
        let old = model("t", &[1.0, 2.0, 3.0], &["x", "y", "z"]);
        assert_eq!(told(&old, &old.clone()), "null");
        // The last bar once more, and one more bar.
        let next = model("t", &[1.0, 2.0, 6.0], &["x", "y", "z"]);
        let last = r##"{"a":[2,0,[{"time":2,"value":6,"color":"#fff"}]]}"##;
        let series = format!(r#"{{"o":{{"series":{{"i":[[0,{{"o":{{"points":{last}}}}}]]}}}}}}"#);
        assert_eq!(told(&old, &next), series);
        let next = model("t", &[1.0, 2.0, 3.0, f64::NAN], &["x", "z"]);
        let last = r#"{"a":[3,0,[{"time":3,"value":null}]]}"#;
        let series = format!(r#"{{"i":[[0,{{"o":{{"points":{last}}}}}]]}}"#);
        let both = format!(r#"{{"o":{{"series":{series},"labels":{{"a":[1,1,[]]}}}}}}"#);
        assert_eq!(told(&old, &next), both);
        // One fewer, an item among others, a text.
        assert_eq!(
            told(&points(&[1.0, 2.0]), &points(&[1.0])),
            r#"{"a":[1,0,[]]}"#
        );
        let next = model("u", &[1.0, 2.0, 3.0], &["x", "w", "z"]);
        let labels = r#"{"i":[[1,{"o":{"text":{"v":"w"}}}]]}"#;
        assert_eq!(
            told(&old, &next),
            format!(r#"{{"o":{{"title":{{"v":"u"}},"labels":{labels}}}}}"#)
        );
    }

    #[test]
    fn numbers_bit_for_bit() {
        let v = |n: f64| Json::Num(n);
        assert_eq!(told(&v(0.0), &v(-0.0)), r#"{"v":{"$num":"-0"}}"#);
        assert_eq!(told(&v(f64::NAN), &v(f64::NAN)), "null");
        let list = |n: f64| Json::Arr(vec![Json::obj().with("p", n), Json::Undef]);
        assert_eq!(told(&list(f64::NAN), &list(f64::NAN)), "null");
        assert_eq!(
            told(&list(1.0), &Json::Arr(Vec::new())),
            r#"{"a":[0,0,[]]}"#
        );
        // Another set of keys is another object.
        let (a, b) = (Json::obj().with("x", 1.0), Json::obj().with("y", 1.0));
        assert_eq!(told(&a, &b), r#"{"v":{"y":1}}"#);
        assert_eq!(told(&a, &Json::Null), r#"{"v":null}"#);
    }
    #[test]
    fn long_series_as_columns() {
        let bytes = |text: &str| base64(text.bytes().collect::<Vec<_>>().into_iter());
        for (text, told) in [("", ""), ("M", "TQ=="), ("Ma", "TWE="), ("Man", "TWFu")] {
            assert_eq!(bytes(text), Json::from(told));
        }
        let short = model("t", &[1.0; LONG - 1], &[]);
        assert_eq!(packed(&short), short);
        let mut values = [1.0; LONG];
        (values[1], values[2]) = (f64::NAN, 6.0);
        let series = |values: &[f64]| Json::obj().with("points", points(values));
        let told = packed(&Json::Arr(vec![series(&values), series(&[2.0; LONG])]));
        let Json::Arr(told) = told else { panic!() };
        let of = |i: usize| {
            told[i]
                .get("points")
                .and_then(|p| p.get("$points"))
                .unwrap()
        };
        let mut painted = vec![0u8; LONG * 2];
        painted[4] = 1;
        assert_eq!(
            of(0).get("time"),
            Some(&floats(&(0..LONG).map(|i| i as f64).collect::<Vec<_>>()))
        );
        assert_eq!(of(0).get("value"), Some(&floats(&values)));
        assert_eq!(of(0).get("color"), Some(&base64(painted.into_iter())));
        assert_eq!(of(0).get("colors"), Some(&Json::Arr(vec!["#fff".into()])));
        // The times of the first, and no colours.
        assert_eq!(of(1).get("time"), Some(&Json::Num(0.0)));
        assert_eq!(of(1).get("color"), None);
    }
}
