// SPDX-License-Identifier: AGPL-3.0-only

//! Reading the host's messages: numbers JSON cannot hold arrive as
//! `{"$num":"NaN"|"Infinity"|"-Infinity"|"-0"}`, a missing bar value as
//! `null` (the server turns it into NaN, `pine-screen-host.ts`).

use pine_draw::Json;
use pine_request::{Event, Events, FootprintBar};
use pine_std::footprint::Level;
use pine_vm::{Bar, BarData, SessionDay, SessionYear, Spans};
use serde_json::Value;

/// A number in the wire format (`null` and anything else: `None`).
pub fn number(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64(),
        Value::Object(o) if o.len() == 1 => match o.get("$num")?.as_str()? {
            "NaN" => Some(f64::NAN),
            "Infinity" => Some(f64::INFINITY),
            "-Infinity" => Some(f64::NEG_INFINITY),
            "-0" => Some(-0.0),
            _ => None,
        },
        _ => None,
    }
}

/// A plain value of the message as the script sees it.
pub fn value(v: &Value) -> Option<pine_vm::Value> {
    Some(match v {
        Value::Null => pine_vm::Value::Null,
        Value::Bool(b) => pine_vm::Value::Bool(*b),
        Value::String(s) => pine_vm::Value::str(s),
        v => pine_vm::Value::Num(number(Some(v))?),
    })
}

/// A year of the exchange's calendar: `[{date, open, multi_day_open?}, …]`.
pub fn calendar(v: Option<&Value>) -> Option<SessionYear> {
    let day = |text: &str| {
        let mut parts = text.splitn(3, '-').map(str::parse::<f64>);
        let mut next = || parts.next()?.ok();
        Some(pine_vm::calendar::days(next()?, next()?, next()?) as i64)
    };
    let flag = |v: Option<&Value>| v.and_then(Value::as_bool);
    v?.as_array()?
        .iter()
        .map(|d| {
            let entry = SessionDay {
                open: flag(d.get("open")),
                multi_day_open: flag(d.get("multi_day_open")),
            };
            Some((day(d.get("date")?.as_str()?)?, entry))
        })
        .collect()
}

/// A dataset of `request.financial()` and its like: `[point, …]` or `{items,
/// unit?, forecast?}` (`PineEventDataset`).
pub fn events(v: Option<&Value>) -> Option<Events> {
    let answer = v?;
    let point = |p: &Value| {
        let value = match p.get("value") {
            None | Some(Value::Null) => f64::NAN,
            value => number(value)?,
        };
        Some(Event {
            time: number(p.get("time"))?,
            value,
            open_time: number(p.get("openTime")),
            close_time: number(p.get("closeTime")),
            available_at: number(p.get("availableAt")),
            historical_open: number(p.get("historicalOpenTime")),
            historical_intraday: number(p.get("historicalIntradayTime")),
        })
    };
    let items = answer.as_array().or(answer.get("items")?.as_array())?;
    let next = answer.get("forecast").and_then(Value::as_object);
    Some(Events {
        items: items.iter().map(point).collect::<Option<_>>()?,
        unit: answer
            .get("unit")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        forecast: next
            .into_iter()
            .flatten()
            .filter_map(|(k, v)| Some((k.clone(), number(Some(v))?)))
            .collect(),
    })
}

/// The bars of a `request.footprint()` (`FootprintBar`).
pub fn footprints(v: Option<&Value>) -> Option<Vec<FootprintBar>> {
    let level = |l: &Value| {
        let get = |key: &str| number(l.get(key)).unwrap_or(f64::NAN);
        Level {
            price: get("price"),
            buy: get("buyVolume"),
            sell: get("sellVolume"),
        }
    };
    let bar = |b: &Value| {
        let levels = b.get("levels").and_then(Value::as_array);
        Some(FootprintBar {
            open_time: number(b.get("openTime"))?,
            levels: levels.into_iter().flatten().map(level).collect(),
        })
    };
    v?.as_array()?.iter().map(bar).collect()
}

/// The days of a `request.seed()` (`PineSeedBar`), and when each was known.
pub fn seed(v: Option<&Value>) -> Option<(BarData, Vec<f64>)> {
    let rows = v?.as_array()?;
    let known = |r: &Value| number(r.get("availableAt")).unwrap_or(f64::NAN);
    let bar = |r: &Value| {
        let get = |key: &str| number(r.get(key)).unwrap_or(f64::NAN);
        Some(Bar {
            time: number(r.get("openTime"))?,
            close_time: number(r.get("closeTime"))?,
            open: get("open"),
            high: get("high"),
            low: get("low"),
            close: get("close"),
            volume: get("volume"),
        })
    };
    let bars = rows.iter().map(bar).collect::<Option<_>>()?;
    Some((BarData::new(bars), rows.iter().map(known).collect()))
}

/// The message id echoed in a reply.
pub fn id(v: &Option<Value>) -> Json {
    match v {
        Some(Value::Number(n)) => Json::Num(n.as_f64().unwrap_or(f64::NAN)),
        Some(Value::String(s)) => Json::Str(s.clone()),
        _ => Json::Null,
    }
}

/// More bars than any chart or request has (a minute's bars of 20 years are
/// about 1.3 million): a longer answer is refused before it is read.
const MOST_BARS: usize = 4_000_000;

/// The bars of a chart (`request.bars`) or of a read, and how many of the last
/// ones are still forming. Two shapes:
///
/// - an array of `{time, open, high, low, close, volume, closeTime?, forming?,
///   syntheticIndex?, pendingClose?}`, as the JavaScript engine gets them;
/// - `{"columns": {"time": <base64>, "closeTime": …, "open": …, "high": …,
///   "low": …, "close": …, "volume": …}, "count": n, "forming": <base64>?}`:
///   each column its `count` numbers as 64-bit little-endian floats (na as
///   NaN), `forming` one byte a bar, left out when none is
///   (`pine-rs/tools/columns.cjs`).
///
/// A bar without its close time (which the JavaScript engine derives from
/// the session) is not supported.
pub fn bars(v: Option<&Value>) -> Result<BarData, String> {
    let (bars, forming, spans) = match v {
        Some(Value::Array(items)) => rows(items)?,
        Some(Value::Object(o)) if o.contains_key("columns") => columns(o)?,
        _ => return Err("a request without bars".into()),
    };
    let first = forming.iter().position(|f| *f).unwrap_or(bars.len());
    match forming[first..].iter().all(|f| *f) {
        true => Ok(BarData::new(bars)
            .with_forming(forming.len() - first)
            .with_spans(spans)),
        false => Err("a finished bar behind a forming one".into()),
    }
}

type Read = (Vec<Bar>, Vec<bool>, Option<Spans>);

fn rows(items: &[Value]) -> Result<Read, String> {
    let mut out = Vec::with_capacity(items.len());
    let mut forming = Vec::with_capacity(items.len());
    let mut spans = Spans::default();
    for item in items {
        let get = |key: &str| number(item.get(key)).unwrap_or(f64::NAN);
        let flag = |key: &str| item.get(key).and_then(Value::as_bool);
        let forms = flag("forming") == Some(true);
        forming.push(forms);
        let Some(time) = number(item.get("time")) else {
            return Err("a bar without its time".into());
        };
        let Some(close_time) = number(item.get("closeTime")) else {
            return Err("bars without closeTime".into());
        };
        // `barsToKlines`: a price chart's bar that is not finished has none.
        let place = number(item.get("syntheticIndex"));
        let pending = place.is_some() && flag("pendingClose").unwrap_or(forms);
        if let Some(place) = place {
            spans.closes.push(close_time);
            spans.places.push(place);
        }
        out.push(Bar {
            time,
            close_time: if pending { f64::NAN } else { close_time },
            open: get("open"),
            high: get("high"),
            low: get("low"),
            close: get("close"),
            volume: get("volume"),
        });
    }
    match spans.places.len() {
        0 => Ok((out, forming, None)),
        n if n == out.len() => Ok((out, forming, Some(spans))),
        _ => Err("bars of a price chart among others".into()),
    }
}

fn columns(o: &serde_json::Map<String, Value>) -> Result<Read, String> {
    let count = o
        .get("count")
        .and_then(Value::as_u64)
        .and_then(|n| usize::try_from(n).ok())
        .filter(|n| *n <= MOST_BARS)
        .ok_or("this many bars")?;
    let columns = o.get("columns").ok_or("a request without bars")?;
    let column = |name: &str| -> Result<Vec<f64>, String> {
        let text = columns
            .get(name)
            .and_then(Value::as_str)
            .ok_or_else(|| format!("bars without {name}"))?;
        let bytes = base64(text, count * 8).ok_or_else(|| format!("this column of {name}"))?;
        Ok(bytes
            .chunks_exact(8)
            .map(|b| f64::from_le_bytes(b.try_into().expect("eight bytes")))
            .collect())
    };
    let (time, close_time) = (column("time")?, column("closeTime")?);
    let (open, high) = (column("open")?, column("high")?);
    let (low, close) = (column("low")?, column("close")?);
    let volume = column("volume")?;
    if time.iter().chain(&close_time).any(|t| t.is_nan()) {
        return Err("a bar without its times".into());
    }
    let bars = (0..count)
        .map(|i| Bar {
            time: time[i],
            close_time: close_time[i],
            open: open[i],
            high: high[i],
            low: low[i],
            close: close[i],
            volume: volume[i],
        })
        .collect();
    let forming = match o.get("forming") {
        None | Some(Value::Null) => vec![false; count],
        Some(f) => f
            .as_str()
            .and_then(|text| base64(text, count))
            .ok_or("this column of forming")?
            .into_iter()
            .map(|b| b != 0)
            .collect(),
    };
    Ok((bars, forming, None))
}

/// Standard base64 of exactly `length` bytes.
fn base64(text: &str, length: usize) -> Option<Vec<u8>> {
    const NONE: u8 = 255;
    const DIGITS: [u8; 256] = {
        let mut table = [NONE; 256];
        let letters = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
        let mut i = 0;
        while i < letters.len() {
            table[letters[i] as usize] = i as u8;
            i += 1;
        }
        table
    };
    let bytes = text.as_bytes();
    if bytes.len() != length.div_ceil(3) * 4 {
        return None;
    }
    let digits = bytes.strip_suffix(b"==").or(bytes.strip_suffix(b"="));
    let digits = digits.unwrap_or(bytes);
    let mut out = Vec::with_capacity(length + 2);
    let mut bad = 0u8;
    for four in digits.chunks(4) {
        let mut word = 0u32;
        for (i, c) in four.iter().enumerate() {
            let d = DIGITS[*c as usize];
            bad |= d;
            word |= u32::from(d & 63) << (18 - 6 * i);
        }
        out.extend_from_slice(&word.to_be_bytes()[1..four.len().max(1)]);
    }
    (bad & 0xC0 == 0 && out.len() == length).then_some(out)
}

/// `symbolInfo` as the script reads it.
pub fn symbol(v: &Value) -> pine_request::SymbolInfo {
    let fields = v
        .as_object()
        .into_iter()
        .flatten()
        .filter_map(|(k, v)| Some((k.clone(), value(v)?)))
        .collect();
    pine_request::SymbolInfo { fields }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_of_every_length() {
        assert_eq!(base64("", 0), Some(vec![]));
        assert_eq!(base64("TQ==", 1), Some(b"M".to_vec()));
        assert_eq!(base64("TWE=", 2), Some(b"Ma".to_vec()));
        assert_eq!(base64("TWFu", 3), Some(b"Man".to_vec()));
        assert_eq!(base64("/+8A", 3), Some(vec![255, 239, 0]));
        // Another length, another alphabet.
        assert_eq!(base64("TWFu", 2), None);
        assert_eq!(base64("TW-u", 3), None);
    }

    #[test]
    fn both_shapes_of_bars() {
        let rows = serde_json::json!([
            {"time": 1.0, "closeTime": 2.0, "open": 3.0, "high": 4.0, "low": 5.0, "close": 6.0, "volume": null},
            {"time": 2.0, "closeTime": 3.0, "open": 3.5, "high": 4.0, "low": 5.0, "close": {"$num": "-0"}, "volume": 9, "forming": true},
        ]);
        let encode = |values: &[f64]| {
            const LETTERS: &[u8] =
                b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
            let bytes: Vec<u8> = values.iter().flat_map(|v| v.to_le_bytes()).collect();
            let mut out = String::new();
            for three in bytes.chunks(3) {
                let mut word = [0u8; 4];
                word[1..=three.len()].copy_from_slice(three);
                let word = u32::from_be_bytes(word);
                for i in 0..4 {
                    out.push(if i <= three.len() {
                        char::from(LETTERS[(word >> (18 - 6 * i)) as usize & 63])
                    } else {
                        '='
                    });
                }
            }
            out
        };
        let columns = serde_json::json!({"count": 2, "forming": "AAE=", "columns": {
            "time": encode(&[1.0, 2.0]), "closeTime": encode(&[2.0, 3.0]), "open": encode(&[3.0, 3.5]),
            "high": encode(&[4.0, 4.0]), "low": encode(&[5.0, 5.0]), "close": encode(&[6.0, -0.0]),
            "volume": encode(&[f64::NAN, 9.0])}});
        let (a, b) = (bars(Some(&rows)).unwrap(), bars(Some(&columns)).unwrap());
        assert!(a.forming(1) && b.forming(1) && !a.forming(0) && !b.forming(0));
        let (a, b) = (a.bars, b.bars);
        let bits = |bars: &[Bar]| -> Vec<u64> {
            bars.iter()
                .flat_map(|b| {
                    [b.time, b.close_time, b.open, b.high, b.low, b.close]
                        .map(f64::to_bits)
                        .into_iter()
                        .chain([u64::from(b.volume.is_nan())])
                })
                .collect()
        };
        assert_eq!(bits(&a), bits(&b));
        assert_eq!(b[1].volume, 9.0);
    }
}
