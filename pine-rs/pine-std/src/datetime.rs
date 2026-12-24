// SPDX-License-Identifier: AGPL-3.0-only

//! `str.format_time(time, format, timezone)` as the bundle runs it (`R_`,
//! `AQ`, `lT` of `web/dist/pine-runtime.js`; DESIGN.md §4 T109): a Java
//! `SimpleDateFormat` pattern over the proleptic Gregorian calendar, in a
//! time zone given in UTC/GMT notation or by IANA name.
//!
//! The bundle asks `Intl` for the offset of an IANA zone: here the tables of
//! [`pine_vm::calendar`], from 1900 (the bundle has a rule of its own for the
//! times before) to 2040. What a zone is called at a time (`z`) only for the
//! zones of [`CALLED`], from 2000 on. The rest is "not supported yet".

use pine_vm::calendar;
use pine_vm::ir::CallSite;
use pine_vm::value::JsStr;
use pine_vm::{RunError, State, Value};

use crate::string::text;

type Result = std::result::Result<Value, RunError>;

const DAY: f64 = 86_400_000.0;
/// `oT`: the first Gregorian day (1582-10-15) in days since the epoch.
const GREGORIAN: f64 = -141_427.0;
/// `sd`: 1900-01-01, before which a zone keeps its first standard time.
const ZONES_SINCE: f64 = -2_208_988_800_000.0;
/// 1967-01-01, before which `EST5EDT` and its like have rules of their own.
const POSIX_SINCE: f64 = -94_694_400_000.0;
/// 2000-01-01: since then the zones of [`CALLED`] have daylight time exactly
/// when their offset is not the standard one.
const CALLED_SINCE: f64 = 946_684_800_000.0;

/// `RQ` of the bundle for the zones people write: the standard offset in
/// minutes, the short and long names, those of daylight time.
#[rustfmt::skip]
const CALLED: &[(&str, f64, [&str; 4])] = &[
    ("America/New_York America/Toronto US/Eastern", -300.0, ["EST", "Eastern Standard Time", "EDT", "Eastern Daylight Time"]),
    ("America/Chicago US/Central", -360.0, ["CST", "Central Standard Time", "CDT", "Central Daylight Time"]),
    ("America/Denver US/Mountain", -420.0, ["MST", "Mountain Standard Time", "MDT", "Mountain Daylight Time"]),
    ("America/Los_Angeles America/Vancouver US/Pacific", -480.0, ["PST", "Pacific Standard Time", "PDT", "Pacific Daylight Time"]),
    ("Europe/London", 0.0, ["GMT", "Greenwich Mean Time", "BST", "British Summer Time"]),
    ("Europe/Paris Europe/Berlin Europe/Zurich Europe/Madrid Europe/Amsterdam Europe/Brussels Europe/Rome", 60.0, ["CET", "Central European Standard Time", "CEST", "Central European Summer Time"]),
    ("Asia/Taipei", 480.0, ["CST", "Taipei Standard Time", "CDT", "Taipei Daylight Time"]),
    ("Asia/Shanghai", 480.0, ["CST", "China Standard Time", "CDT", "China Daylight Time"]),
    ("Asia/Hong_Kong", 480.0, ["HKT", "Hong Kong Standard Time", "HKST", "Hong Kong Summer Time"]),
    ("Asia/Singapore", 480.0, ["SGT", "Singapore Standard Time", "SGST", "Singapore Summer Time"]),
    ("Asia/Tokyo", 540.0, ["JST", "Japan Standard Time", "JDT", "Japan Daylight Time"]),
    ("Asia/Seoul", 540.0, ["KST", "Korean Standard Time", "KDT", "Korean Daylight Time"]),
    ("Asia/Kolkata", 330.0, ["IST", "India Standard Time", "IDT", "India Daylight Time"]),
    ("Australia/Sydney", 600.0, ["AEST", "Australian Eastern Standard Time", "AEDT", "Australian Eastern Daylight Time"]),
];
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
    /// An IANA zone, by the name written.
    Named(calendar::Zone, String),
}

impl Zone {
    /// The offset at a time (milliseconds), where it is known.
    fn offset(&self, time: f64) -> Option<f64> {
        let (zone, name) = match self {
            Zone::Fixed { ms, .. } => return Some(*ms),
            Zone::Named(zone, name) => (*zone, name.as_str()),
        };
        let since = match name {
            "EST5EDT" | "CST6CDT" | "MST7MDT" | "PST8PDT" => POSIX_SINCE,
            _ => ZONES_SINCE,
        };
        if time < since {
            return None;
        }
        calendar::offset(zone, time)
    }

    /// What it is called at a time, in short or in full.
    fn called(&self, time: f64, offset: f64, full: bool) -> Option<&str> {
        let name = match self {
            Zone::Fixed { names, .. } => return Some(&names[usize::from(full)]),
            Zone::Named(_, name) => name,
        };
        let (_, standard, names) = CALLED
            .iter()
            .find(|(zones, ..)| zones.split(' ').any(|z| z == name))?;
        // A na time is 1970.
        if time < CALLED_SINCE && !(time == 0.0 && name == "Asia/Taipei") {
            return None;
        }
        let daylight = offset != standard * 60_000.0;
        Some(names[2 * usize::from(daylight) + usize::from(full)])
    }
}

/// The outcome of resolving a zone name.
#[derive(Debug, Clone, PartialEq)]
pub enum Resolved {
    Zone(Zone),
    /// `lT` gives null: the bundle's `Incorrect \`timezone\`` error.
    Invalid,
    /// A name the bundle resolves through `Intl`: not modelled.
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
    match e.as_str() {
        "Asia/Taipei" => return Resolved::Zone(Zone::Named(calendar::Zone::Taipei, e)),
        "Etc/UTC" => {
            return Resolved::Zone(Zone::Fixed {
                ms: 0.0,
                names: ["UTC".to_string(), "Coordinated Universal Time".to_string()],
            })
        }
        "Etc/GMT" => {
            return Resolved::Zone(Zone::Fixed {
                ms: 0.0,
                names: gmt(),
            })
        }
        // `Intl` knows these, the bundle's list does not.
        "EST" | "HST" | "MST" | "ROC" => return Resolved::Invalid,
        // Of the bundle's list, and not of `zones.txt`.
        "America/Argentina/Catamarca"
        | "America/Argentina/ComodRivadavia"
        | "America/Argentina/Cordoba"
        | "America/Argentina/Jujuy"
        | "America/Argentina/Mendoza"
        | "America/Coyhaique"
        | "Asia/Choibalsan" => return Resolved::Unsupported,
        _ => {}
    }
    if let Some(zone) = calendar::exactly(&e) {
        return Resolved::Zone(Zone::Named(zone, e));
    }
    // `bQ`: `(GMT|UT)[+-]` then `h`, `hh`, `h:mm`, `hhmm`, `hh:mm:ss` or
    // `hhmmss`.
    let rest = e.strip_prefix("GMT").or_else(|| e.strip_prefix("UT"));
    let Some(rest) = rest else {
        return Resolved::Invalid;
    };
    let (sign, digits) = match rest.chars().next() {
        Some(c @ ('+' | '-')) => (c, &rest[1..]),
        _ => return Resolved::Invalid,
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
    let Some((i, s, a)) = parts else {
        return Resolved::Invalid;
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
    let offset = zone.offset(s)?;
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
            'z' => out.push_str(zone.called(s, offset, b >= 4)?),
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
    fn named_zones() {
        let t = 1_767_574_800_000.0;
        let summer = t + 182.0 * DAY;
        assert_eq!(
            fmt(t, "yyyy-MM-dd HH:mm z Z", "America/New_York"),
            "2026-01-04 20:00 EST -0500"
        );
        assert_eq!(
            fmt(summer, "HH:mm zzzz X", "Europe/London"),
            "02:00 British Summer Time +01"
        );
        assert_eq!(fmt(t, "HH:mm XXX", "Asia/Kathmandu"), "06:45 +05:45");
        let Resolved::Zone(zone) = resolve("Asia/Kathmandu") else {
            panic!("a zone")
        };
        assert_eq!(render(t, &parse("z").expect("pattern"), &zone), None);
        assert_eq!(render(-3e12, &parse("yyyy").expect("pattern"), &zone), None);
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
        assert_eq!(resolve("America/Nowhere"), Resolved::Invalid);
        assert_eq!(resolve("asia/taipei"), Resolved::Invalid);
        assert_eq!(resolve("America/Coyhaique"), Resolved::Unsupported);
        assert_eq!(resolve("EST"), Resolved::Invalid);
        assert!(matches!(resolve("UTC+0"), Resolved::Zone(Zone::Fixed { ms, .. }) if ms == 0.0));
        assert!(parse("yyyy-MM-dd 'at' HH").is_some());
        assert!(parse("yyyy 'open").is_none());
        assert!(parse("XXXX").is_none());
        assert!(parse("yyyy-bb").is_none());
    }
}
