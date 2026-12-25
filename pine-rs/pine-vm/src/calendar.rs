// SPDX-License-Identifier: AGPL-3.0-only

//! Calendar fields of an instant in a time zone (`Ll` of the bundle), for
//! `dayofmonth`, `hour`, ... and the functions of the same names.
//!
//! The bundle asks `Intl` for every zone but UTC and `UTC±h[:mm]`; modelled
//! here with the changes of the offsets as `Intl` gives them: `Asia/Taipei`'s
//! at any time, the others' from 1890 to 2040 (`zones.txt`, written by
//! `pine-rs/tools/zones.mjs`).

use std::sync::OnceLock;

/// The changes of Taipei's offset: the instant (seconds) from which the
/// minutes hold; +08:06 before the first.
const TAIPEI: &[(f64, f64)] = &[
    (-2_335_248_360.0, 480.0),
    (-1_017_820_800.0, 540.0),
    (-766_224_000.0, 480.0),
    (-745_833_600.0, 540.0),
    (-733_827_600.0, 480.0),
    (-716_889_600.0, 540.0),
    (-699_613_200.0, 480.0),
    (-683_884_800.0, 540.0),
    (-670_669_200.0, 480.0),
    (-652_348_800.0, 540.0),
    (-639_133_200.0, 480.0),
    (-620_812_800.0, 540.0),
    (-607_597_200.0, 480.0),
    (-589_276_800.0, 540.0),
    (-576_061_200.0, 480.0),
    (-562_924_800.0, 540.0),
    (-541_760_400.0, 480.0),
    (-528_710_400.0, 540.0),
    (-510_224_400.0, 480.0),
    (-497_174_400.0, 540.0),
    (-478_688_400.0, 480.0),
    (-465_638_400.0, 540.0),
    (-449_830_800.0, 480.0),
    (-434_016_000.0, 540.0),
    (-418_208_400.0, 480.0),
    (-402_480_000.0, 540.0),
    (-386_672_400.0, 480.0),
    (-370_944_000.0, 540.0),
    (-355_136_400.0, 480.0),
    (-339_408_000.0, 540.0),
    (-323_600_400.0, 480.0),
    (-302_515_200.0, 540.0),
    (-291_978_000.0, 480.0),
    (-270_979_200.0, 540.0),
    (-260_442_000.0, 480.0),
    (133_977_600.0, 540.0),
    (149_785_200.0, 480.0),
    (165_513_600.0, 540.0),
    (181_321_200.0, 480.0),
    (299_606_400.0, 540.0),
    (307_551_600.0, 480.0),
];

/// Taipei's offset (milliseconds) at an instant.
pub fn taipei_offset(time: f64) -> f64 {
    let seconds = time / 1000.0;
    let i = TAIPEI.partition_point(|(from, _)| *from <= seconds);
    let minutes = if i == 0 { 486.0 } else { TAIPEI[i - 1].1 };
    minutes * 60_000.0
}

/// Zones that are alike, and their offsets.
struct Alike {
    names: &'static str,
    text: &'static str,
    /// The first offset, and the changes: from which second on, the offset
    /// (seconds).
    changes: OnceLock<(f64, Vec<(f64, f64)>)>,
}

/// 1890-01-01 and 2040-01-01 (seconds), between which `zones.txt` holds.
const ZONES_FROM: f64 = -2_524_521_600.0;
const ZONES_TO: f64 = 2_208_988_800.0;

fn zones() -> &'static [Alike] {
    static ZONES: OnceLock<Vec<Alike>> = OnceLock::new();
    ZONES.get_or_init(|| {
        let lines = include_str!("zones.txt").lines();
        let parts = lines.filter_map(|l| l.split_once(' '));
        let zones = parts.filter(|(names, _)| *names != "#");
        let alike = |(names, text)| Alike {
            names,
            text,
            changes: OnceLock::new(),
        };
        zones.map(alike).collect()
    })
}

impl Alike {
    fn offset(&self, seconds: f64) -> f64 {
        let (first, changes) = self.changes.get_or_init(|| {
            let number = |s: &str| i64::from_str_radix(s, 36).expect("a table of zones") as f64;
            let mut numbers = self.text.split(' ').map(number);
            let first = numbers.next().expect("an offset");
            let (mut at, mut changes) = (ZONES_FROM, Vec::new());
            while let (Some(since), Some(offset)) = (numbers.next(), numbers.next()) {
                at += since;
                changes.push((at, offset));
            }
            (first, changes)
        });
        match changes.partition_point(|(from, _)| *from <= seconds) {
            0 => *first,
            i => changes[i - 1].1,
        }
    }
}

/// The zone of an IANA name, whose case does not count.
pub fn named(name: &str) -> Zone {
    if name.eq_ignore_ascii_case("Asia/Taipei") {
        return Zone::Taipei;
    }
    let is = |z: &Alike| z.names.split(',').any(|n| n.eq_ignore_ascii_case(name));
    match zones().iter().position(is) {
        Some(i) => Zone::Named(i as u16),
        None if nowhere(name) => Zone::Invalid,
        None => Zone::Unknown,
    }
}

/// A name that no version of the zone database has: `Intl` knows the zones of
/// `zones.txt`, a few older names in the regions below and three letters.
fn nowhere(name: &str) -> bool {
    const REGIONS: &[&str] = &[
        "Africa",
        "America",
        "Antarctica",
        "Arctic",
        "Asia",
        "Atlantic",
        "Australia",
        "Brazil",
        "Canada",
        "Chile",
        "Etc",
        "Europe",
        "Indian",
        "Mexico",
        "Pacific",
        "SystemV",
        "US",
    ];
    match name.split_once('/') {
        Some((region, _)) => !REGIONS.iter().any(|r| r.eq_ignore_ascii_case(region)),
        None => name.len() != 3 && name.bytes().all(|b| b.is_ascii_alphabetic()),
    }
}

/// The zone of a name written as `zones.txt` has it.
pub fn exactly(name: &str) -> Option<Zone> {
    let is = |z: &Alike| z.names.split(',').any(|n| n == name);
    let i = zones().iter().position(is)?;
    Some(Zone::Named(i as u16))
}

/// The offset (milliseconds) of a zone at an instant; `None` where it is not
/// modelled.
pub fn offset(zone: Zone, time: f64) -> Option<f64> {
    match zone {
        Zone::Fixed(offset) => Some(offset),
        Zone::Taipei => Some(taipei_offset(time)),
        Zone::Named(i) => {
            let seconds = time / 1000.0;
            let known = (ZONES_FROM..ZONES_TO).contains(&seconds);
            known.then(|| zones()[usize::from(i)].offset(seconds) * 1000.0)
        }
        Zone::Invalid | Zone::Unknown => None,
    }
}

const DAY: f64 = 86_400_000.0;
/// 0001-01-01T00:00:00Z.
const YEAR_ONE: f64 = -62_135_596_800_000.0;

#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub enum Zone {
    /// An offset in milliseconds (UTC, `UTC+8`).
    Fixed(f64),
    Taipei,
    /// A line of `zones.txt`.
    Named(u16),
    /// No such zone (`Ll` falls back to UTC, `timestamp()` refuses it).
    Invalid,
    /// Resolved by `Intl`: not modelled.
    #[default]
    Unknown,
}

/// `Ll`'s zones: `UTC`, `GMT`, `Etc/UTC`, `/^(?:UTC|GMT)([+-])(\d{1,2})(?::(\d{2}))?$/i`.
pub fn zone(name: &str) -> Zone {
    let r = crate::value::js_trim(name);
    if matches!(r, "UTC" | "GMT" | "Etc/UTC") {
        return Zone::Fixed(0.0);
    }
    let upper = r.to_ascii_uppercase();
    let fixed = || {
        let rest = upper
            .strip_prefix("UTC")
            .or_else(|| upper.strip_prefix("GMT"))?;
        let sign = match rest.chars().next()? {
            '+' => 1.0,
            '-' => -1.0,
            _ => return None,
        };
        let (h, m) = match rest[1..].split_once(':') {
            Some((h, m)) => (h, m),
            None => (&rest[1..], "00"),
        };
        let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
        if !digits(h) || h.len() > 2 || !digits(m) || m.len() != 2 {
            return None;
        }
        let (h, m): (f64, f64) = (h.parse().ok()?, m.parse().ok()?);
        Some(Zone::Fixed(sign * (h * 60.0 + m) * 60_000.0))
    };
    // `Intl` gets the name as it is written: with a space it knows none.
    fixed().unwrap_or_else(|| match r == name {
        true => named(name),
        false => Zone::Invalid,
    })
}

/// The fields of an instant (`{year, month, day, hour, minute, second,
/// dayOfWeek}`, the weekday from Sunday 0).
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Fields {
    pub year: f64,
    pub month: f64,
    pub day: f64,
    pub hour: f64,
    pub minute: f64,
    pub second: f64,
    pub weekday: f64,
}

/// The fields of `time` (milliseconds, finite); `None` where the zone is not
/// modelled at that time.
pub fn fields(time: f64, zone: Zone) -> Option<Fields> {
    let local = match zone {
        Zone::Fixed(offset) => time + offset,
        Zone::Invalid => time,
        zone => time + offset(zone, time)?,
    };
    // `new Date(t)` truncates and holds ±8.64e15.
    let local = local.trunc();
    // `Intl` writes years before 1 with an era.
    if local.abs() > 8.64e15 || local < YEAR_ONE && matches!(zone, Zone::Taipei) {
        return None;
    }
    let days = (local / DAY).floor();
    let rest = local - days * DAY;
    let (year, month, day) = civil(days);
    Some(Fields {
        year,
        month,
        day,
        hour: (rest / 3_600_000.0).floor(),
        minute: (rest / 60_000.0).floor() % 60.0,
        second: (rest / 1000.0).floor() % 60.0,
        weekday: (((days + 4.0) % 7.0) + 7.0) % 7.0,
    })
}

/// The proleptic Gregorian date of a day counted from 1970-01-01.
pub fn civil(days: f64) -> (f64, f64, f64) {
    let e = days + 719_468.0;
    let era = (e / 146_097.0).floor();
    let n = e - era * 146_097.0;
    let y = ((n - (n / 1460.0).floor() + (n / 36524.0).floor() - (n / 146_096.0).floor()) / 365.0)
        .floor();
    let s = n - (365.0 * y + (y / 4.0).floor() - (y / 100.0).floor());
    let a = ((5.0 * s + 2.0) / 153.0).floor();
    let day = s - ((153.0 * a + 2.0) / 5.0).floor() + 1.0;
    let month = if a < 10.0 { a + 3.0 } else { a - 9.0 };
    let year = y + era * 400.0 + if month <= 2.0 { 1.0 } else { 0.0 };
    (year, month, day)
}

/// `Date.UTC(year, month - 1, day)` in days.
pub fn days(year: f64, month: f64, day: f64) -> f64 {
    let t = year - if month <= 2.0 { 1.0 } else { 0.0 };
    let era = (t / 400.0).floor();
    let y = t - era * 400.0;
    let s =
        ((153.0 * (month + if month > 2.0 { -3.0 } else { 9.0 }) + 2.0) / 5.0).floor() + day - 1.0;
    era * 146_097.0 + y * 365.0 + (y / 4.0).floor() - (y / 100.0).floor() + s - 719_468.0
}

impl Fields {
    /// `nz(year, month, day)`: the ISO week.
    pub fn week(&self) -> f64 {
        let d = days(self.year, self.month, self.day);
        let weekday = if self.weekday == 0.0 {
            7.0
        } else {
            self.weekday
        };
        let thursday = d + 4.0 - weekday;
        let first = days(civil(thursday).0, 1.0, 1.0);
        ((thursday - first + 1.0) / 7.0).ceil()
    }

    /// The value of `year`, `month`, ... (`pl`).
    pub fn field(&self, name: DateField) -> f64 {
        match name {
            DateField::Year => self.year,
            DateField::Month => self.month,
            DateField::WeekOfYear => self.week(),
            DateField::DayOfMonth => self.day,
            DateField::DayOfWeek => self.weekday + 1.0,
            DateField::Hour => self.hour,
            DateField::Minute => self.minute,
            DateField::Second => self.second,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DateField {
    Year,
    Month,
    WeekOfYear,
    DayOfMonth,
    DayOfWeek,
    Hour,
    Minute,
    Second,
}

impl DateField {
    pub fn from_name(name: &str) -> Option<DateField> {
        Some(match name {
            "year" => DateField::Year,
            "month" => DateField::Month,
            "weekofyear" => DateField::WeekOfYear,
            "dayofmonth" => DateField::DayOfMonth,
            "dayofweek" => DateField::DayOfWeek,
            "hour" => DateField::Hour,
            "minute" => DateField::Minute,
            "second" => DateField::Second,
            _ => return None,
        })
    }

    pub fn name(self) -> &'static str {
        match self {
            DateField::Year => "year",
            DateField::Month => "month",
            DateField::WeekOfYear => "weekofyear",
            DateField::DayOfMonth => "dayofmonth",
            DateField::DayOfWeek => "dayofweek",
            DateField::Hour => "hour",
            DateField::Minute => "minute",
            DateField::Second => "second",
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn taipei_fields() {
        // 2026-01-05T01:00:00Z, a Monday, 09:00 in Taipei.
        let f = fields(1_767_574_800_000.0, zone("Asia/Taipei")).unwrap();
        assert_eq!((f.year, f.month, f.day), (2026.0, 1.0, 5.0));
        assert_eq!((f.hour, f.minute, f.second), (9.0, 0.0, 0.0));
        assert_eq!(f.field(DateField::DayOfWeek), 2.0);
        assert_eq!(f.week(), 2.0);
        // Daylight time in the summer of 1974 (`Intl`).
        let f = fields(144_000_000_000.0, Zone::Taipei).unwrap();
        assert_eq!((f.month, f.day, f.hour), (7.0, 26.0, 1.0));
    }

    #[test]
    fn iso_weeks() {
        let week = |y: f64, m: f64, d: f64| {
            fields(days(y, m, d) * DAY, Zone::Fixed(0.0))
                .unwrap()
                .week()
        };
        assert_eq!(week(2021.0, 1.0, 3.0), 53.0);
        assert_eq!(week(2021.0, 1.0, 4.0), 1.0);
        assert_eq!(week(2024.0, 12.0, 30.0), 1.0);
        assert_eq!(week(2026.0, 12.0, 31.0), 53.0);
    }

    #[test]
    fn zones() {
        assert_eq!(zone("UTC-3:30"), Zone::Fixed(-12_600_000.0));
        assert_eq!(zone(" gmt+8"), Zone::Fixed(28_800_000.0));
        assert_eq!(zone("GMT+0530"), Zone::Unknown);
        assert_eq!(zone("America/New_Amsterdam"), Zone::Unknown);
        assert_eq!(zone(" Asia/Taipei"), Zone::Invalid);
    }
}
