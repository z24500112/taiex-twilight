// SPDX-License-Identifier: AGPL-3.0-only

//! `str.format_time(time, format, timezone)` as the bundle runs it (`R_`,
//! `AQ`, `lT` of `web/dist/pine-runtime.js`; DESIGN.md §4 T109): a Java
//! `SimpleDateFormat` pattern over the proleptic Gregorian calendar, in a
//! time zone given in UTC/GMT notation or by IANA name.
//!
//! The zones the bundle resolves with `Intl` are modelled for
//! `Asia/Taipei` only, at the times its offset is +08:00 without doubt
//! (1970-01-01, where a na time lands, and from 1980 on); any other IANA
//! zone, or another time, is "not supported yet" (the compiler refuses a
//! literal one).

use pine_vm::ir::CallSite;
use pine_vm::value::JsStr;
use pine_vm::{RunError, State, Value};

use crate::string::text;

type Result = std::result::Result<Value, RunError>;

const DAY: f64 = 86_400_000.0;
/// `oT`: the first Gregorian day (1582-10-15) in days since the epoch.
const GREGORIAN: f64 = -141_427.0;
/// 1980-01-01T00:00:00Z: Taiwan has kept +08:00 without daylight time since.
const TAIPEI_SINCE: f64 = 315_532_800_000.0;
const LETTERS: &str = "GyMdkHmsSEDFwWahKzZYuXL";
const DEFAULT_FORMAT: &str = "yyyy-MM-dd'T'HH:mm:ssZ";
const MONTHS: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];
const DAYS: [&str; 7] = [
    "Sunday",
    "Monday",
    "Tuesday",
    "Wednesday",
    "Thursday",
    "Friday",
    "Saturday",
];

/// A resolved time zone (`lT`).
#[derive(Debug, Clone, PartialEq)]
pub enum Zone {
    /// A fixed offset (ms) and its short and long names.
    Fixed { ms: f64, names: [String; 2] },
    /// `Asia/Taipei` (`CST`, `Taipei Standard Time`).
    Taipei,
}

/// The outcome of resolving a zone name.
#[derive(Debug, Clone, PartialEq)]
pub enum Resolved {
    Zone(Zone),
    /// `lT` gives null: the bundle's `Incorrect \`timezone\`` error.
    Invalid,
    /// A name the bundle may resolve through `Intl`: not modelled.
    Unsupported,
}

fn gmt() -> [String; 2] {
    ["GMT".to_string(), "Greenwich Mean Time".to_string()]
}

fn pad(n: f64, width: usize) -> String {
    let s = pine_vm::value::number_to_string(n);
    if s.len() >= width {
        s
    } else {
        format!("{}{s}", "0".repeat(width - s.len()))
    }
}

/// `ri(t, e)`.
fn ri(t: f64, width: usize) -> String {
    if t < 0.0 {
        format!("-{}", pad(-t, width))
    } else {
        pad(t, width)
    }
}

/// `rE(t)`: the last two digits.
fn re(t: f64) -> String {
    format!(
        "{}{}",
        if t < 0.0 { "-" } else { "" },
        pad(t.abs() % 100.0, 2)
    )
}

/// `G0(t, e)`.
fn modulo(t: f64, e: f64) -> f64 {
    (t % e + e) % e
}

/// `lT(name)`.
pub fn resolve(name: &str) -> Resolved {
    if name == "Z" {
        return Resolved::Zone(Zone::Fixed {
            ms: 0.0,
            names: ["UTC".to_string(), "Coordinated Universal Time".to_string()],
        });
    }
    let e = match name.strip_prefix("UTC") {
        Some(rest) => format!("GMT{rest}"),
        None => name.to_string(),
    };
    if e == "GMT" || e == "UT" {
        return Resolved::Zone(Zone::Fixed {
            ms: 0.0,
            names: gmt(),
        });
    }
    if e == "Asia/Taipei" {
        return Resolved::Zone(Zone::Taipei);
    }
    // `bQ`: `(GMT|UT)[+-]` then `h`, `hh`, `h:mm`, `hhmm`, `hh:mm:ss` or
    // `hhmmss`.
    let rest = e.strip_prefix("GMT").or_else(|| e.strip_prefix("UT"));
    let Some(rest) = rest else {
        return if e.is_empty() || !e.contains(|c: char| c.is_ascii_alphabetic()) {
            Resolved::Invalid
        } else {
            Resolved::Unsupported
        };
    };
    let (sign, digits) = match rest.chars().next() {
        Some(c @ ('+' | '-')) => (c, &rest[1..]),
        _ => return Resolved::Unsupported,
    };
    let all_digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let num = |s: &str| s.parse::<f64>().unwrap_or(0.0);
    let parts: Option<(f64, f64, f64)> = {
        let colons: Vec<&str> = digits.split(':').collect();
        match colons.as_slice() {
            [h] if all_digits(h) && h.len() <= 2 => Some((num(h), 0.0, 0.0)),
            [h] if all_digits(h) && h.len() == 4 => Some((num(&h[..2]), num(&h[2..]), 0.0)),
            [h] if all_digits(h) && h.len() == 3 => Some((num(&h[..1]), num(&h[1..]), 0.0)),
            [h] if all_digits(h) && h.len() == 6 => {
                Some((num(&h[..2]), num(&h[2..4]), num(&h[4..])))
            }
            [h, m] if all_digits(h) && h.len() <= 2 && all_digits(m) && m.len() == 2 => {
                Some((num(h), num(m), 0.0))
            }
            [h, m, s]
                if all_digits(h)
                    && h.len() == 2
                    && all_digits(m)
                    && m.len() == 2
                    && all_digits(s)
                    && s.len() == 2 =>
            {
                Some((num(h), num(m), num(s)))
            }
            _ => None,
        }
    };
    // Not the notation: perhaps a name of the zone table (`Etc/...`).
    let Some((i, s, a)) = parts else {
        return Resolved::Unsupported;
    };
    let o = i * 3600.0 + s * 60.0 + a;
    if s > 59.0 || a > 59.0 || o > 18.0 * 3600.0 {
        return Resolved::Invalid;
    }
    if o == 0.0 {
        return Resolved::Zone(Zone::Fixed {
            ms: 0.0,
            names: gmt(),
        });
    }
    let mut label = format!("GMT{sign}{}:{}", pad(i, 2), pad(s, 2));
    if a != 0.0 {
        label.push(':');
        label.push_str(&pad(a, 2));
    }
    Resolved::Zone(Zone::Fixed {
        ms: if sign == '-' { -o * 1000.0 } else { o * 1000.0 },
        names: [label.clone(), label],
    })
}

/// One element of a parsed pattern (`AQ`).
#[derive(Debug, Clone, PartialEq)]
enum Part {
    Text(String),
    Field(char, usize),
}

/// `AQ(pattern)`: letters of `_Q` repeated, quoted text (`''` a quote);
/// `None` for a letter outside `_Q`, `XXXX` or an open quote.
fn parse(pattern: &str) -> Option<Vec<Part>> {
    let chars: Vec<char> = pattern.chars().collect();
    let mut parts = Vec::new();
    let mut text_run = String::new();
    let mut quoted = false;
    let mut s = 0;
    while s < chars.len() {
        let a = chars[s];
        if a == '\'' {
            if chars.get(s + 1) == Some(&'\'') {
                text_run.push('\'');
                s += 2;
            } else {
                quoted = !quoted;
                s += 1;
            }
            continue;
        }
        if !quoted && a.is_ascii_alphabetic() {
            let mut o = 1;
            while chars.get(s + o) == Some(&a) {
                o += 1;
            }
            if !LETTERS.contains(a) || (a == 'X' && o > 3) {
                return None;
            }
            if !text_run.is_empty() {
                parts.push(Part::Text(std::mem::take(&mut text_run)));
            }
            parts.push(Part::Field(a, o));
            s += o;
            continue;
        }
        text_run.push(a);
        s += 1;
    }
    if quoted {
        return None;
    }
    if !text_run.is_empty() {
        parts.push(Part::Text(text_run));
    }
    Some(parts)
}

/// `dT(y, m, d)`: days since 1970-01-01 (proleptic Gregorian).
pub(crate) fn days_from_civil(y: f64, m: f64, d: f64) -> f64 {
    let t = y - if m <= 2.0 { 1.0 } else { 0.0 };
    let n = (t / 400.0).floor();
    let i = t - n * 400.0;
    let s = ((153.0 * (m + if m > 2.0 { -3.0 } else { 9.0 }) + 2.0) / 5.0).floor() + d - 1.0;
    n * 146_097.0 + i * 365.0 + (i / 4.0).floor() - (i / 100.0).floor() + s - 719_468.0
}

/// `NQ(c)`: the civil date of a day.
/// `civil_from_days` for the other built-ins (`ta.vwap`'s sessions).
pub(crate) fn civil_from_days_pub(t: f64) -> (f64, f64, f64) {
    civil_from_days(t)
}

fn civil_from_days(t: f64) -> (f64, f64, f64) {
    let e = t + 719_468.0;
    let r = (e / 146_097.0).floor();
    let n = e - r * 146_097.0;
    let i = ((n - (n / 1460.0).floor() + (n / 36524.0).floor() - (n / 146_096.0).floor()) / 365.0)
        .floor();
    let s = n - (365.0 * i + (i / 4.0).floor() - (i / 100.0).floor());
    let a = ((5.0 * s + 2.0) / 153.0).floor();
    let o = s - ((153.0 * a + 2.0) / 5.0).floor() + 1.0;
    let l = if a < 10.0 { a + 3.0 } else { a - 9.0 };
    (i + r * 400.0 + if l <= 2.0 { 1.0 } else { 0.0 }, l, o)
}

/// `R_(time, pattern, zone)` once the pattern and the zone are known.
fn render(t: f64, parts: &[Part], zone: &Zone) -> Option<String> {
    let s = t.floor();
    let (offset, names) = match zone {
        Zone::Fixed { ms, names } => (*ms, names.clone()),
        Zone::Taipei => {
            if !(s == 0.0 || s >= TAIPEI_SINCE) || s > 8.64e15 {
                return None;
            }
            (
                28_800_000.0,
                ["CST".to_string(), "Taipei Standard Time".to_string()],
            )
        }
    };
    let l = s + offset;
    let c = (l / DAY).floor();
    if c < GREGORIAN || !c.is_finite() {
        return None;
    }
    // Beyond the range of a JavaScript date the arithmetic loses its
    // integers (the bundle prints `undefined` months): refused.
    if l.abs() > 8.64e15 {
        return None;
    }
    let u = l - c * DAY;
    let (h, p, d) = civil_from_days(c);
    if !(1.0..=12.0).contains(&p) || p.fract() != 0.0 || !(1.0..=31.0).contains(&d) {
        return None;
    }
    let f = modulo(c + 4.0, 7.0);
    let g = (u / 3_600_000.0).floor();
    let mut out = String::new();
    for part in parts {
        let (x, b) = match part {
            Part::Text(t) => {
                out.push_str(t);
                continue;
            }
            Part::Field(x, b) => (*x, *b),
        };
        match x {
            'G' => out.push_str(if h > 0.0 { "AD" } else { "BC" }),
            'y' => {
                let a = if h > 0.0 { h } else { 1.0 - h };
                out.push_str(&if b == 2 { re(a) } else { ri(a, b) });
            }
            'Y' | 'w' => {
                let a = days_from_civil(h, 1.0, 1.0);
                let v = c + (6.0 - f) >= days_from_civil(h + 1.0, 1.0, 1.0);
                if x == 'w' {
                    let week = if v {
                        1.0
                    } else {
                        ((c - a + modulo(a + 4.0, 7.0)) / 7.0).floor() + 1.0
                    };
                    out.push_str(&ri(week, b));
                } else {
                    let year = if v { h + 1.0 } else { h };
                    out.push_str(&if b == 2 { re(year) } else { ri(year, b) });
                }
            }
            'M' | 'L' => {
                let name = MONTHS[p as usize - 1];
                if b >= 4 {
                    out.push_str(name);
                } else if b == 3 {
                    out.push_str(&name[..3]);
                } else {
                    out.push_str(&ri(p, b));
                }
            }
            'W' => {
                let a = c - (d - 1.0);
                out.push_str(&ri(
                    ((d - 1.0 + modulo(a + 4.0, 7.0)) / 7.0).floor() + 1.0,
                    b,
                ));
            }
            'D' => out.push_str(&ri(c - days_from_civil(h, 1.0, 1.0) + 1.0, b)),
            'd' => out.push_str(&ri(d, b)),
            'F' => out.push_str(&ri(((d - 1.0) / 7.0).floor() + 1.0, b)),
            'E' => {
                let name = DAYS[f as usize];
                out.push_str(if b >= 4 { name } else { &name[..3] });
            }
            'u' => out.push_str(&ri(if f == 0.0 { 7.0 } else { f }, b)),
            'a' => out.push_str(if g < 12.0 { "AM" } else { "PM" }),
            'H' => out.push_str(&ri(g, b)),
            'k' => out.push_str(&ri(if g == 0.0 { 24.0 } else { g }, b)),
            'K' => out.push_str(&ri(g % 12.0, b)),
            'h' => out.push_str(&ri(if g % 12.0 == 0.0 { 12.0 } else { g % 12.0 }, b)),
            'm' => out.push_str(&ri((u / 60_000.0).floor() % 60.0, b)),
            's' => out.push_str(&ri((u / 1000.0).floor() % 60.0, b)),
            'S' => out.push_str(&ri(u % 1000.0, b)),
            'z' => out.push_str(&names[usize::from(b >= 4)]),
            'Z' | 'X' => {
                let a = (offset / 60_000.0).trunc();
                if x == 'X' && a == 0.0 {
                    out.push('Z');
                    continue;
                }
                let sign = if a < 0.0 { '-' } else { '+' };
                let hours = pad((a.abs() / 60.0).floor(), 2);
                let minutes = pad(a.abs() % 60.0, 2);
                out.push(sign);
                out.push_str(&hours);
                if x == 'Z' || b == 2 {
                    out.push_str(&minutes);
                } else if b == 3 {
                    out.push(':');
                    out.push_str(&minutes);
                }
            }
            _ => {}
        }
    }
    Some(out)
}

/// `R_(time, pattern, "UTC")` (`str.format`'s `{n,date,…}` and
/// `{n,time,…}`): the text, or the error message.
pub fn format_utc(time: f64, pattern: &str) -> std::result::Result<String, String> {
    let parts = parse(pattern).ok_or_else(|| {
        format!("Invalid `format` value for the str.format_time() function: `{pattern}`.")
    })?;
    let zone = Zone::Fixed {
        ms: 0.0,
        names: gmt(),
    };
    render(time, &parts, &zone)
        .ok_or_else(|| "not supported yet: str.format() of a date at this time at 0:0".to_string())
}

fn arg(args: &[Value], i: usize) -> Value {
    args.get(i).cloned().unwrap_or(Value::Undef)
}

fn unsupported(site: &CallSite, what: &str) -> RunError {
    RunError::new(format!(
        "not supported yet: str.format_time() {what} at {}:0",
        site.line
    ))
}

/// `str.format_time(time, format = "yyyy-MM-dd'T'HH:mm:ssZ", timezone =
/// syminfo.timezone)`: a na time is 0, a na format `""`.
pub fn format_time(state: &mut State, site: &CallSite, args: &[Value]) -> Result {
    let time = match arg(args, 0) {
        Value::Num(x) if !x.is_nan() => x,
        Value::Undef | Value::Null | Value::Num(_) => 0.0,
        other => other.to_number(),
    };
    let pattern = match arg(args, 1) {
        Value::Undef => DEFAULT_FORMAT.to_string(),
        v => text(&v).as_str().to_string(),
    };
    let zone_name = match arg(args, 2) {
        Value::Undef => {
            let own = state.syminfo.timezone.as_deref().unwrap_or("");
            match resolve(own) {
                Resolved::Zone(_) | Resolved::Unsupported if !own.is_empty() => own.to_string(),
                _ => "UTC".to_string(),
            }
        }
        v => text(&v).as_str().to_string(),
    };
    let Some(parts) = parse(&pattern) else {
        return Err(RunError::new(format!(
            "Invalid `format` value for the str.format_time() function: `{pattern}`."
        )));
    };
    let zone = match resolve(&zone_name) {
        Resolved::Zone(z) => z,
        Resolved::Invalid => {
            return Err(RunError::new(format!(
                "Incorrect `timezone` value for the str.format_time() function: \"{zone_name}\". The value must be a string in either UTC/GMT notation (e.g. \"UTC-5\", \"GMT+0530\") or an IANA time zone database name (e.g. \"America/New_York\")."
            )))
        }
        Resolved::Unsupported => return Err(unsupported(site, "in this time zone")),
    };
    match render(time, &parts, &zone) {
        Some(s) => Ok(Value::Str(JsStr::from(s))),
        None => Err(unsupported(site, "at this time")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fmt(t: f64, p: &str, z: &str) -> String {
        let Resolved::Zone(zone) = resolve(z) else {
            panic!("zone {z}")
        };
        render(t, &parse(p).expect("pattern"), &zone).expect("time")
    }

    #[test]
    fn calendar_fields() {
        // 2026-01-05T01:00:00Z, a Monday.
        let t = 1_767_574_800_000.0;
        assert_eq!(
            fmt(t, "yyyy-MM-dd HH:mm:ss.SSS", "UTC"),
            "2026-01-05 01:00:00.000"
        );
        assert_eq!(
            fmt(t, "EEE dd MMM yy a hh:mm z XXX", "Asia/Taipei"),
            "Mon 05 Jan 26 AM 09:00 CST +08:00"
        );
        assert_eq!(
            fmt(t, "EEEE MMMM D w W F u k K Z X", "UTC-3"),
            "Sunday January 4 2 2 1 7 22 10 -0300 -03"
        );
        assert_eq!(fmt(t, "zzzz G Y", "GMT+0530"), "GMT+05:30 AD 2026");
        assert_eq!(
            fmt(0.0, "yyyy-MM-dd'T'HH:mm:ssZ", "Asia/Taipei"),
            "1970-01-01T08:00:00+0800"
        );
    }

    #[test]
    fn beyond_a_date() {
        let parts = parse("yyyy-MM-dd").expect("pattern");
        let utc = Zone::Fixed {
            ms: 0.0,
            names: gmt(),
        };
        assert!(render(1e300, &parts, &utc).is_none());
        assert!(render(-1e20, &parts, &utc).is_none());
    }

    #[test]
    fn zones() {
        assert_eq!(resolve("UTC+25"), Resolved::Invalid);
        assert_eq!(resolve(""), Resolved::Invalid);
        assert_eq!(resolve("America/New_York"), Resolved::Unsupported);
        assert!(matches!(resolve("UTC+0"), Resolved::Zone(Zone::Fixed { ms, .. }) if ms == 0.0));
        assert!(parse("yyyy-MM-dd 'at' HH").is_some());
        assert!(parse("yyyy 'open").is_none());
        assert!(parse("XXXX").is_none());
        assert!(parse("yyyy-bb").is_none());
    }
}
